"""
Wallet top-ups through Paytm (JS Checkout), for the notifications service that owns the wallet.

Flow:
  1. POST /api/wallet/payments/paytm/orders (signed-in customer): records an order and calls Paytm's Initiate
     Transaction API server-side; the browser gets only the transaction token to open Paytm's checkout.
  2. Paytm posts the result to /api/wallet/payments/paytm/callback. The CHECKSUMHASH is verified, and even then the
     posted status is not trusted: the backend asks Paytm's Order Status API, and credits the wallet only for
     TXN_SUCCESS with the same merchant, order and amount. The credit uses the wallet outbox key 'paytm:<order id>',
     so repeated callbacks or status checks never credit twice.
  3. GET /api/wallet/payments/orders/{order id} (the order's owner): current status, re-checked with Paytm while pending.

Configuration (all required to enable payments; otherwise every endpoint answers 503):
  PAYTM_MID, PAYTM_MERCHANT_KEY (16, 24 or 32 characters), PAYTM_WEBSITE, PAYTM_CALLBACK_URL (https, the public
  URL of the callback route), PAYTM_ENV ("staging" default, or "production"), PAYTM_MAX_AMOUNT (INR, default 100000).

Not implemented: refunds to the original payment method (Paytm Refund API). Verify everything here against Paytm's
staging environment with a test MID before enabling it in production.
"""

import base64
import hashlib
import json
import logging
import os
import re
import secrets
import string
import urllib.parse
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from typing import Any, Callable, Dict, Optional

import httpx
from cryptography.hazmat.primitives import padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.responses import HTMLResponse
from pydantic import BaseModel

from .auth import AuthenticatedUser, get_current_user
from .db import DBConnection
from .service import NotificationService

logger = logging.getLogger("inferxe.payments")
router = APIRouter(prefix="/api/wallet/payments", tags=["payments"])

PAYTM_HOSTS = {"staging": "https://securegw-stage.paytm.in", "production": "https://securegw.paytm.in"}
_IV = b"@@@@&&&&####$$$$"  # fixed IV of Paytm's published checksum scheme (PaytmChecksum libraries)
_ORDER_ID = re.compile(r"^[A-Za-z0-9_-]{8,50}$")


# ── checksum (Paytm's published PaytmChecksum scheme: AES-CBC(sha256(body|salt) + salt)) ──────────────────────────────

def _aes(key: str, data: bytes, encrypt: bool) -> bytes:
    cipher = Cipher(algorithms.AES(key.encode("utf-8")), modes.CBC(_IV))
    if encrypt:
        padder = padding.PKCS7(128).padder()
        enc = cipher.encryptor()
        return enc.update(padder.update(data) + padder.finalize()) + enc.finalize()
    dec = cipher.decryptor()
    unpadder = padding.PKCS7(128).unpadder()
    return unpadder.update(dec.update(data) + dec.finalize()) + unpadder.finalize()


def _params_string(params: Any) -> str:
    if isinstance(params, dict):
        return "|".join("" if params[k] in (None, "null") else str(params[k]) for k in sorted(params))
    return str(params)


def generate_signature(params: Any, key: str) -> str:
    salt = "".join(secrets.choice(string.ascii_letters + string.digits) for _ in range(4))
    digest = hashlib.sha256(f"{_params_string(params)}|{salt}".encode("utf-8")).hexdigest() + salt
    return base64.b64encode(_aes(key, digest.encode("utf-8"), True)).decode("ascii")


def verify_signature(params: Any, key: str, checksum: str) -> bool:
    if isinstance(params, dict):
        params = {k: v for k, v in params.items() if k != "CHECKSUMHASH"}
    try:
        decrypted = _aes(key, base64.b64decode(checksum, validate=True), False).decode("utf-8")
    except Exception:
        return False
    salt = decrypted[-4:]
    expected = hashlib.sha256(f"{_params_string(params)}|{salt}".encode("utf-8")).hexdigest() + salt
    return len(decrypted) == 68 and secrets.compare_digest(decrypted, expected)


# ── configuration and gateway client ───────────────────────────────────────────────────────────────────────────────

@dataclass(frozen=True)
class PaytmConfig:
    mid: str
    merchant_key: str
    website: str
    callback_url: str
    host: str
    max_amount: Decimal


def load_paytm_config(env: Optional[Dict[str, str]] = None) -> Optional[PaytmConfig]:
    """The Paytm settings, or None when payments are not (correctly) configured."""
    e = os.environ if env is None else env
    mid, key, website = (e.get("PAYTM_MID") or "").strip(), (e.get("PAYTM_MERCHANT_KEY") or "").strip(), (e.get("PAYTM_WEBSITE") or "").strip()
    callback = (e.get("PAYTM_CALLBACK_URL") or "").strip()
    host = PAYTM_HOSTS.get((e.get("PAYTM_ENV") or "staging").strip().lower())
    try:
        max_amount = Decimal((e.get("PAYTM_MAX_AMOUNT") or "100000").strip())
    except InvalidOperation:
        return None
    if not (mid and website and host and len(key) in (16, 24, 32) and callback.startswith("https://") and max_amount > 0):
        return None
    return PaytmConfig(mid, key, website, callback, host, max_amount)


Transport = Callable[[str, Dict[str, Any]], Dict[str, Any]]


def _http_post(url: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    resp = httpx.post(url, json=payload, timeout=httpx.Timeout(15.0, connect=5.0))
    resp.raise_for_status()
    return resp.json()


class PaytmClient:
    def __init__(self, config: PaytmConfig, transport: Optional[Transport] = None):
        self.config, self._transport = config, transport

    def _post(self, url: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        return (self._transport or _http_post)(url, payload)

    def _signed(self, body: Dict[str, Any]) -> Dict[str, Any]:
        return {"body": body, "head": {"signature": generate_signature(json.dumps(body, separators=(",", ":")), self.config.merchant_key)}}

    def initiate(self, order_id: str, amount: Decimal, customer_id: str) -> str:
        """Paytm Initiate Transaction API; returns the transaction token for JS Checkout."""
        body = {
            "requestType": "Payment", "mid": self.config.mid, "websiteName": self.config.website, "orderId": order_id,
            "callbackUrl": self.config.callback_url, "txnAmount": {"value": f"{amount:.2f}", "currency": "INR"},
            "userInfo": {"custId": customer_id},
        }
        query = urllib.parse.urlencode({"mid": self.config.mid, "orderId": order_id})
        data = self._post(f"{self.config.host}/theia/api/v1/initiateTransaction?{query}", self._signed(body))
        result = (data.get("body") or {}).get("resultInfo") or {}
        token = (data.get("body") or {}).get("txnToken")
        if result.get("resultStatus") != "S" or not token:
            raise PaymentGatewayError(f"initiate refused ({result.get('resultCode', 'unknown')})")
        return token

    def order_status(self, order_id: str) -> Dict[str, Any]:
        """Paytm Order Status API: the authoritative result of a payment."""
        body = {"mid": self.config.mid, "orderId": order_id}
        data = self._post(f"{self.config.host}/v3/order/status", self._signed(body))
        result = data.get("body")
        if not isinstance(result, dict):
            raise PaymentGatewayError("unexpected order status response")
        return result


class PaymentGatewayError(Exception):
    pass


# ── storage ─────────────────────────────────────────────────────────────────────────────────────────────────────────

class PaymentOrderStore:
    """public.payment_orders (migration 018)."""

    COLUMNS = "id, user_id, amount, currency, status, gateway_txn_id, result_code, result_message, credited_at, created_at, updated_at"

    def create(self, order_id: str, user_id: str, amount: Decimal) -> None:
        with DBConnection() as conn:
            conn.cursor().execute(
                "INSERT INTO payment_orders (id, user_id, amount) VALUES (%s, %s, %s);", (order_id, user_id, amount))

    def get(self, order_id: str) -> Optional[Dict[str, Any]]:
        from psycopg2.extras import RealDictCursor
        with DBConnection() as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            cur.execute(f"SELECT {self.COLUMNS} FROM payment_orders WHERE id = %s;", (order_id,))
            return cur.fetchone()

    def update(self, order_id: str, **fields: Any) -> None:
        allowed = {"status", "gateway_txn_id", "result_code", "result_message", "credited_at"}
        if not fields or not set(fields) <= allowed:  # column names are interpolated below: never rely on assert (-O)
            raise ValueError("unsupported payment order update")
        sets = ", ".join(f"{k} = %s" for k in fields)
        with DBConnection() as conn:
            conn.cursor().execute(
                f"UPDATE payment_orders SET {sets}, updated_at = now() WHERE id = %s AND status <> 'success';",
                (*fields.values(), order_id))


def credit_wallet(user_id: str, amount: Decimal, order_id: str) -> Dict[str, Any]:
    return NotificationService.process_wallet_recharge(user_id=user_id, amount=float(amount), idempotency_key=f"paytm:{order_id}")


# ── settlement ──────────────────────────────────────────────────────────────────────────────────────────────────────

def settle(order: Dict[str, Any], client: PaytmClient, store: PaymentOrderStore, credit: Callable = credit_wallet) -> str:
    """Ask Paytm for the order's result and apply it; returns the order's status. Safe to repeat."""
    if order["status"] in ("success", "failed"):
        return order["status"]
    try:
        result = client.order_status(order["id"])
    except Exception as err:  # network or gateway trouble: stay pending, try again later
        logger.warning("Paytm order status unavailable for %s: %s", order["id"], type(err).__name__)
        return order["status"]
    info = result.get("resultInfo") or {}
    outcome, code = info.get("resultStatus"), str(info.get("resultCode") or "")[:40]
    message = str(info.get("resultMsg") or "")[:200]
    try:
        paid = Decimal(str(result.get("txnAmount")))
    except InvalidOperation:
        paid = None
    if outcome == "TXN_SUCCESS":
        txn_id = str(result.get("txnId") or "")
        if result.get("mid") != client.config.mid or result.get("orderId") != order["id"] or paid != Decimal(order["amount"]) or not txn_id:
            logger.error("Paytm success for order %s does not match it (merchant, order or amount); not credited.", order["id"])
            store.update(order["id"], status="failed", result_code="MISMATCH", result_message="Payment details did not match the order.")
            return "failed"
        credit(order["user_id"], Decimal(order["amount"]), order["id"])  # idempotent per order
        store.update(order["id"], status="success", gateway_txn_id=txn_id, result_code=code, result_message=message,
                     credited_at=datetime.now(timezone.utc))
        return "success"
    if outcome == "TXN_FAILURE":
        store.update(order["id"], status="failed", result_code=code, result_message=message)
        return "failed"
    store.update(order["id"], status="pending", result_code=code, result_message=message)
    return "pending"


# ── routes ──────────────────────────────────────────────────────────────────────────────────────────────────────────

def get_paytm_client() -> PaytmClient:
    config = load_paytm_config()
    if config is None:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="Online payments are not available yet.")
    return PaytmClient(config)


def get_order_store() -> PaymentOrderStore:
    return PaymentOrderStore()


class CreateOrderRequest(BaseModel):
    amount: Decimal


def _public(order: Dict[str, Any]) -> Dict[str, Any]:
    return {"order_id": order["id"], "amount": str(order["amount"]), "currency": order.get("currency") or "INR",
            "status": order["status"]}


@router.post("/paytm/orders", status_code=201)
def create_paytm_order(
    req: CreateOrderRequest,
    user: AuthenticatedUser = Depends(get_current_user),
    client: PaytmClient = Depends(get_paytm_client),
    store: PaymentOrderStore = Depends(get_order_store),
):
    if user.is_admin:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Administrators credit wallets from the customer page.")
    amount = req.amount.quantize(Decimal("0.01"))
    if not (Decimal("1.00") <= amount <= client.config.max_amount) or amount != req.amount:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST,
                            detail=f"Enter an amount from 1 to {client.config.max_amount:,} with at most 2 decimals.")
    order_id = f"IXW{uuid.uuid4().hex[:24]}"
    store.create(order_id, user.user_id, amount)
    try:
        token = client.initiate(order_id, amount, user.user_id)
    except Exception as err:
        logger.error("Paytm initiate failed for %s: %s", order_id, type(err).__name__)
        store.update(order_id, status="failed", result_code="INITIATE_FAILED", result_message="Could not start the payment.")
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="The payment could not be started. Please try again.")
    return {"order_id": order_id, "amount": f"{amount:.2f}", "currency": "INR", "mid": client.config.mid,
            "txn_token": token, "checkout_host": client.config.host}


@router.post("/paytm/callback", response_class=HTMLResponse)
async def paytm_callback(
    request: Request,
    client: PaytmClient = Depends(get_paytm_client),
    store: PaymentOrderStore = Depends(get_order_store),
):
    """Browser redirect / server notification from Paytm. Unauthenticated: trusted only after the checks above."""
    raw = (await request.body())[:16 * 1024].decode("utf-8", errors="replace")
    form = {k: v[0] for k, v in urllib.parse.parse_qs(raw, keep_blank_values=True).items()}
    checksum = form.get("CHECKSUMHASH", "")
    order_id = form.get("ORDERID", "")
    if not checksum or not _ORDER_ID.match(order_id) or not verify_signature(form, client.config.merchant_key, checksum):
        logger.warning("Paytm callback rejected: missing or invalid checksum.")
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid payment callback.")
    order = store.get(order_id)
    if order is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown payment order.")
    outcome = settle(order, client, store)
    message = {"success": "Payment received. Your wallet has been credited.", "failed": "The payment did not go through.",
               }.get(outcome, "Your payment is being confirmed. Check your wallet in a few minutes.")
    return HTMLResponse(f"<!doctype html><meta charset=utf-8><title>Inferxe payment</title><p>{message}</p>"
                        f"<p><a href=\"/dashboard/app/billing\">Back to billing</a></p>")


@router.get("/orders/{order_id}")
def get_payment_order(
    order_id: str,
    user: AuthenticatedUser = Depends(get_current_user),
    store: PaymentOrderStore = Depends(get_order_store),
):
    order = store.get(order_id) if _ORDER_ID.match(order_id) else None
    if order is None or order["user_id"] != user.user_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Payment order not found.")
    if order["status"] in ("created", "pending"):
        config = load_paytm_config()
        if config is not None:
            order = {**order, "status": settle(order, PaytmClient(config), store)}
    return _public(order)
