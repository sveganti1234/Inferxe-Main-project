"""
Wallet billing for LLM inference and GPU runtime:
- Direct Supabase RPC reservation/settlement (`WalletRpc`, `InferenceBill`, `charge_gpu_usage`)
  on migrations 025, 027, 030, and 032 (`WALLET_BILLING_ENABLED`).
- Port 8002 (`notifications`) loopback HMAC bridge with sub-paisa INR metering and
  authoritative reservation/settlement (`LLM_WALLET_BILLING_ENABLED`).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import math
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from decimal import Decimal, InvalidOperation, ROUND_CEILING, ROUND_DOWN, ROUND_HALF_UP
from typing import Any, Callable, Dict, Iterable, Optional, Sequence, Tuple

from fastapi import HTTPException, status
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from isolation_guard import is_test_process
from inference.supabase_config import SupabaseConfigurationError, SupabaseSettings, get_supabase_settings
from inference.supabase_notifications import _resolve_internal_service_secret
from providers.llm_router import (
    AUTO_MODEL,
    TAGS,
    customer_price_per_1m,
    is_free_model,
    price_usage,
    route_candidates,
)

logger = logging.getLogger("inferxe.wallet_billing")

RESERVATION_TTL_SECONDS = 900
GPU_SETTLEMENT_BUFFER_SECONDS = 86400
# Pre-038 wallet_reserve() capped every kind at 86,400s. Migration 038 raises gpu_runtime to 691,200s.
GPU_RESERVATION_MAX_TTL_SECONDS = 691200
LEGACY_WALLET_RESERVE_MAX_TTL_SECONDS = 86400
_PAISA = Decimal("0.01")
# Chat-template tokens a provider may add around each message and the reply (an upper bound, not an estimate).
_TEMPLATE_TOKENS_PER_MESSAGE = 16
_SUBPAISA_QUANT = Decimal("0.00000001")
_INTERNAL_HTTP_TIMEOUT_SECONDS = 3.0
_DEFAULT_CHARS_PER_TOKEN = 3
_DEFAULT_MAX_OUTPUT_TOKENS = 1024
_DEFAULT_BUFFER_MULTIPLIER = Decimal("1.10")
_DEFAULT_RESERVATION_TTL_SECONDS = 900
_SETTLE_MAX_RETRIES = 2
_SAFE_REF_RE = re.compile(r"^[A-Za-z0-9._:-]{1,160}$")
_CTRL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")
_pending_lock = threading.Lock()
_pending_subpaisa: Dict[str, Decimal] = {}

TransportCallable = Callable[[str, str, Dict[str, str], Optional[bytes], float], Tuple[int, Dict[str, str], bytes]]

# Database refusals -> (HTTP status, customer message). Anything else is 503: billing unavailable, nothing runs.
_REFUSALS: Dict[str, Tuple[int, str]] = {
    "IXW01": (402, "Insufficient available wallet balance for this request. Add funds and retry."),
    "IXW02": (409, "The wallet reservation for this request was not found."),
    "IXW03": (409, "This request was already completed."),
    "IXW04": (409, "The wallet reservation for this request expired."),
    "IXW05": (409, "This Idempotency-Key was already used for a different request."),
    "IXW06": (402, "Insufficient available wallet balance: part of the balance is reserved for active workloads."),
    "IXW07": (402, "Monthly spending limit reached for this account. Contact support to raise the limit."),
    "IXU01": (409, "This usage is not chargeable."),
    "IXU02": (404, "Usage record not found."),
    "IXU04": (409, "Notebook GPU billing is not enabled."),
}


def billing_enabled() -> bool:
    return os.environ.get("WALLET_BILLING_ENABLED", "").strip().lower() in ("1", "true", "yes")


class BillingError(Exception):
    def __init__(self, status_code: int, message: str, code: Optional[str] = None):
        super().__init__(message)
        self.status_code = status_code
        self.message = message
        self.code = code


def settle_amount(cost: Any) -> Decimal:
    """Customer cost in whole paise, rounded half up (the wallet's NUMERIC(14,2) rule)."""
    return max(Decimal(0), Decimal(str(cost)).quantize(_PAISA, rounding=ROUND_HALF_UP))


def max_prompt_tokens(messages: Iterable[Dict[str, Any]]) -> int:
    """An upper bound on prompt tokens: a token is at least one UTF-8 byte, plus template tokens per message."""
    msgs = list(messages)
    return sum(len(str(m.get("content") or "").encode("utf-8")) for m in msgs) + _TEMPLATE_TOKENS_PER_MESSAGE * (len(msgs) + 1)


def max_cost(price: Callable[[str, int, int], Dict[str, Any]], model_ids: Iterable[str], prompt_tokens: int,
             max_output_tokens: int) -> Decimal:
    """The most this request can cost on any endpoint it may be sent to, rounded up to the paisa."""
    worst = max((Decimal(str(price(m, prompt_tokens, max_output_tokens)["customer_cost"])) for m in model_ids), default=Decimal(0))
    return worst.quantize(_PAISA, rounding=ROUND_CEILING)


class WalletRpc:
    """PostgREST RPC to the wallet functions with the service-role key (the same settings and pool as telemetry)."""

    def __init__(self, settings: Optional[SupabaseSettings] = None, transport: Optional[TransportCallable] = None,
                 timeout: float = 10.0):
        self._settings = settings
        if transport is None:
            from inference.supabase_ssh_keys import _default_pooled_http_transport

            self._transport = _default_pooled_http_transport
        else:
            self._transport = transport
        self.timeout = timeout

    def call(self, function: str, args: Dict[str, Any]) -> Any:
        from inference.supabase_ssh_keys import _extract_sanitized_supabase_error
        try:
            settings = self._settings or get_supabase_settings()
        except SupabaseConfigurationError as err:
            raise BillingError(503, "Wallet billing is not configured on this server.") from err
        headers = settings.auth_headers(extra_headers={"Content-Type": "application/json"})
        try:
            status, _headers, body = self._transport("POST", settings.rest_url(f"rpc/{function}"), headers,
                                                     json.dumps(args).encode("utf-8"), self.timeout)
        except Exception as err:  # timeouts, connection and protocol errors
            logger.error("Wallet RPC %s failed (%s).", function, type(err).__name__)
            raise BillingError(503, "Wallet billing is temporarily unavailable. Retry shortly.") from err
        if status >= 400:
            code, _msg, _details = _extract_sanitized_supabase_error(status, body)
            refusal = _REFUSALS.get(code or "")
            logger.log(logging.INFO if refusal else logging.ERROR, "Wallet RPC %s refused (status=%s, code=%s).", function, status, code)
            if refusal:
                raise BillingError(refusal[0], refusal[1], code)
            raise BillingError(503, "Wallet billing is temporarily unavailable. Retry shortly.", code)
        try:
            data = json.loads(body.decode("utf-8")) if body else None
        except ValueError as err:
            raise BillingError(503, "Wallet billing returned an invalid response.") from err
        return data[0] if isinstance(data, list) and data else data

    def charge_usage(self, usage_id: str) -> Dict[str, Any]:
        return self.call("usage_charge", {"p_usage_id": usage_id})

    def balance_summary(self, user_id: str) -> Optional[Dict[str, Decimal]]:
        try:
            settings = self._settings or get_supabase_settings()
        except SupabaseConfigurationError:
            return None
        headers = settings.auth_headers()
        try:
            import urllib.parse
            status_w, _h, body_w = self._transport(
                "GET",
                f"{settings.rest_url('wallets')}?{urllib.parse.urlencode({'select': 'balance,currency', 'user_id': f'eq.{user_id}', 'limit': '1'})}",
                headers,
                None,
                self.timeout,
            )
            if status_w >= 400:
                return None
            rows = json.loads(body_w.decode("utf-8")) if body_w else []
            bal = Decimal(str(rows[0]["balance"])) if rows else Decimal("0.00")
            avail_raw = self.call("wallet_available_balance", {"p_user_id": user_id})
            avail = Decimal(str(avail_raw)) if avail_raw is not None else bal
            avail = min(bal, max(Decimal("0.00"), avail))
            return {
                "balance_inr": bal.quantize(_PAISA),
                "available_balance_inr": avail.quantize(_PAISA),
                "held_amount_inr": max(Decimal("0.00"), bal - avail).quantize(_PAISA),
            }
        except Exception:
            return None


def _pg_sqlstate(err: Exception) -> Optional[str]:
    orig = getattr(err, "orig", err)
    code = getattr(orig, "sqlstate", None) or getattr(orig, "pgcode", None)
    if isinstance(code, str) and code:
        return code.strip()
    return None


class PostgresWalletRpc:
    """Direct SQLAlchemy PostgreSQL execution of wallet functions (025, 027, 037)."""

    _CALL_SIGNATURES: Dict[str, Tuple[str, Tuple[Tuple[str, Optional[str]], ...]]] = {
        "wallet_reserve": (
            "SELECT reservation_id, status, amount, expires_at, available_after, created "
            "FROM public.wallet_reserve(:p_user_id, :p_reference, CAST(:p_amount AS numeric), "
            ":p_kind, :p_ttl_seconds, CAST(:p_metadata AS jsonb))",
            (
                ("p_user_id", None),
                ("p_reference", None),
                ("p_amount", None),
                ("p_kind", None),
                ("p_ttl_seconds", None),
                ("p_metadata", "json"),
            ),
        ),
        "wallet_settle": (
            "SELECT reservation_id, status, settled_amount, released_amount, transaction_id, balance_after "
            "FROM public.wallet_settle(:p_user_id, CAST(:p_reservation_id AS uuid), "
            "CAST(:p_actual_amount AS numeric), :p_description)",
            (
                ("p_user_id", None),
                ("p_reservation_id", None),
                ("p_actual_amount", None),
                ("p_description", None),
            ),
        ),
        "wallet_release": (
            "SELECT reservation_id, status, released_amount, available_after "
            "FROM public.wallet_release(:p_user_id, CAST(:p_reservation_id AS uuid), :p_reason)",
            (
                ("p_user_id", None),
                ("p_reservation_id", None),
                ("p_reason", None),
            ),
        ),
        "gpu_settle_reservation": (
            "SELECT reservation_id, status, settled_amount, released_amount, transaction_id, balance_after, usage_id, billing_status "
            "FROM public.gpu_settle_reservation(:p_user_id, CAST(:p_reservation_id AS uuid), "
            "CAST(:p_usage_id AS uuid), CAST(:p_order_id AS uuid), CAST(:p_actual_amount AS numeric), :p_description)",
            (
                ("p_user_id", None),
                ("p_reservation_id", None),
                ("p_usage_id", None),
                ("p_order_id", None),
                ("p_actual_amount", None),
                ("p_description", None),
            ),
        ),
        "gpu_release_reservation": (
            "SELECT reservation_id, status, released_amount, available_after "
            "FROM public.gpu_release_reservation(:p_user_id, CAST(:p_reservation_id AS uuid), :p_reason)",
            (
                ("p_user_id", None),
                ("p_reservation_id", None),
                ("p_reason", None),
            ),
        ),
        "usage_charge": (
            "SELECT usage_id, transaction_id, amount, balance_after "
            "FROM public.usage_charge(CAST(:p_usage_id AS uuid))",
            (("p_usage_id", None),),
        ),
        "wallet_available_balance": (
            "SELECT public.wallet_available_balance(:p_user_id) AS available",
            (("p_user_id", None),),
        ),
        "wallet_spend_limit_remaining": (
            "SELECT public.wallet_spend_limit_remaining(:p_user_id) AS available",
            (("p_user_id", None),),
        ),
    }

    def __init__(self, engine: Optional[Any] = None) -> None:
        if engine is None:
            from inference.database import engine as app_engine
            engine = app_engine
        self._engine = engine

    def call(self, function: str, args: Dict[str, Any]) -> Any:
        spec = self._CALL_SIGNATURES.get(function)
        if spec is None:
            raise BillingError(503, f"Unsupported wallet function {function}.")
        sql_str, param_specs = spec
        params: Dict[str, Any] = {}
        for pname, kind in param_specs:
            val = args.get(pname)
            if kind == "json":
                params[pname] = json.dumps(val if isinstance(val, dict) else {})
            else:
                params[pname] = val
        try:
            with self._engine.begin() as conn:
                rows = conn.execute(text(sql_str), params).mappings().all()
        except SQLAlchemyError as err:
            code = _pg_sqlstate(err)
            refusal = _REFUSALS.get(code or "")
            logger.log(
                logging.INFO if refusal else logging.ERROR,
                "Postgres wallet RPC %s failed (code=%s, err=%s).",
                function,
                code,
                type(err).__name__,
            )
            if refusal:
                raise BillingError(refusal[0], refusal[1], code) from None
            if code == "22023":
                # The database's own reason (e.g. "ttl_seconds must be 30..86400": migration 038_gpu_prepaid is missing)
                reason = getattr(getattr(getattr(err, "orig", None), "diag", None), "message_primary", None)
                logger.error("Postgres wallet RPC %s rejected its parameters: %s", function, reason or "no reason given")
                if function == "wallet_reserve":
                    raise BillingError(400, "The wallet hold for this request was refused by the billing database. "
                                            "No money was held. Please contact support.", code) from None
                raise BillingError(400, "The billing database refused this wallet operation.", code) from None
            raise BillingError(503, "Wallet billing is temporarily unavailable. Retry shortly.", code) from err
        if not rows:
            return None
        row = dict(rows[0])
        for k, v in list(row.items()):
            if isinstance(v, Decimal):
                row[k] = str(v)
            elif hasattr(v, "isoformat"):
                row[k] = v.isoformat()
            elif v is not None and k in ("reservation_id", "transaction_id", "usage_id"):
                row[k] = str(v)
        return row["available"] if "available" in row else row

    def charge_usage(self, usage_id: str) -> Dict[str, Any]:
        return self.call("usage_charge", {"p_usage_id": usage_id})

    def balance_summary(self, user_id: str) -> Optional[Dict[str, Decimal]]:
        try:
            with self._engine.connect() as conn:
                bal_row = conn.execute(
                    text("SELECT balance FROM public.wallets WHERE user_id = :uid LIMIT 1"),
                    {"uid": user_id},
                ).mappings().first()
                bal = Decimal(str(bal_row["balance"])) if bal_row and bal_row.get("balance") is not None else Decimal("0.00")
                try:
                    avail_val = conn.execute(
                        text("SELECT public.wallet_available_balance(:uid) AS available"),
                        {"uid": user_id},
                    ).scalar()
                    avail = Decimal(str(avail_val)) if avail_val is not None else bal
                except SQLAlchemyError:
                    avail = bal
                avail = min(bal, max(Decimal("0.00"), avail))
                return {
                    "balance_inr": bal.quantize(_PAISA),
                    "available_balance_inr": avail.quantize(_PAISA),
                    "held_amount_inr": max(Decimal("0.00"), bal - avail).quantize(_PAISA),
                }
        except Exception:
            return None


def get_wallet_rpc() -> Optional[Any]:
    """Return the active wallet RPC backend (direct PostgreSQL when active, else Supabase REST if configured)."""
    try:
        from inference.supabase_deployments import is_postgres_deployment_store_configured
        if is_postgres_deployment_store_configured():
            return PostgresWalletRpc()
    except Exception:
        pass
    try:
        settings = get_supabase_settings()
        return WalletRpc(settings=settings)
    except SupabaseConfigurationError:
        return None


def require_spend_headroom(rpc: Any, user_id: str) -> None:
    """Refuse (402) pay-as-you-go GPU time once the customer's monthly spending limit is used up. These runs are charged
    afterwards without a hold, so the database's check on new holds (migration 046) does not see them."""
    try:
        remaining = rpc.call("wallet_spend_limit_remaining", {"p_user_id": user_id})
    except BillingError as err:
        if err.code in ("42883", "PGRST202"):  # migration 046 is not applied yet
            logger.warning("Monthly spending limits are not enforced: migration 046 is not applied.")
            return
        raise
    if remaining is not None and Decimal(str(remaining)) <= 0:
        raise BillingError(*_REFUSALS["IXW07"], "IXW07")


def reserve_gpu_deployment(
    rpc: Any,
    *,
    user_id: str,
    reference: str,
    amount_inr: Decimal,
    ttl_seconds: int,
    metadata: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Reserve `amount_inr` from the customer's wallet for a prepaid GPU deployment.

    Uses the post-038 gpu_runtime TTL ceiling when the database supports it. If the
    database still has the pre-038 86,400s ceiling, retries once with that legacy max
    so short prepaid deploys are not blocked by \"Invalid billing parameter\".
    """
    amount = settle_amount(amount_inr)
    if amount <= 0:
        raise BillingError(400, "Reservation amount must be greater than zero.")
    requested_ttl = max(30, min(int(ttl_seconds), GPU_RESERVATION_MAX_TTL_SECONDS))
    payload = {
        "p_user_id": user_id,
        "p_reference": reference,
        "p_amount": str(amount),
        "p_kind": "gpu_runtime",
        "p_ttl_seconds": requested_ttl,
        "p_metadata": metadata or {},
    }
    try:
        row = rpc.call("wallet_reserve", payload)
    except BillingError as err:
        if (
            err.code == "22023"
            and requested_ttl > LEGACY_WALLET_RESERVE_MAX_TTL_SECONDS
        ):
            logger.warning(
                "wallet_reserve rejected gpu_runtime TTL %s (22023); "
                "retrying with legacy ceiling %s. Apply migration 038_gpu_prepaid_billing_and_coupons.sql.",
                requested_ttl,
                LEGACY_WALLET_RESERVE_MAX_TTL_SECONDS,
            )
            payload = {**payload, "p_ttl_seconds": LEGACY_WALLET_RESERVE_MAX_TTL_SECONDS}
            row = rpc.call("wallet_reserve", payload)
        else:
            raise
    if not isinstance(row, dict) or not row.get("reservation_id"):
        raise BillingError(503, "Wallet billing returned an invalid response.")
    return row


def settle_gpu_deployment(
    rpc: Any,
    *,
    user_id: str,
    reservation_id: str,
    actual_amount_inr: Decimal,
    usage_id: Optional[str] = None,
    order_id: Optional[str] = None,
    description: Optional[str] = None,
) -> Dict[str, Any]:
    """Settle a GPU wallet hold (debit actual cost, release unused balance). Falls back to wallet_settle pre-037."""
    amount = settle_amount(actual_amount_inr)
    try:
        row = rpc.call(
            "gpu_settle_reservation",
            {
                "p_user_id": user_id,
                "p_reservation_id": reservation_id,
                "p_usage_id": usage_id,
                "p_order_id": order_id,
                "p_actual_amount": str(amount),
                "p_description": description,
            },
        )
    except BillingError as err:
        if err.code == "42883" or (err.status_code == 503 and "does not exist" in str(err).lower()):
            row = rpc.call(
                "wallet_settle",
                {
                    "p_user_id": user_id,
                    "p_reservation_id": reservation_id,
                    "p_actual_amount": str(amount),
                    "p_description": description,
                },
            )
        else:
            raise
    if not isinstance(row, dict):
        raise BillingError(503, "Wallet billing returned an invalid settlement response.")
    return row


def release_gpu_deployment(
    rpc: Any,
    *,
    user_id: str,
    reservation_id: str,
    reason: Optional[str] = None,
) -> Dict[str, Any]:
    """Release a held GPU reservation cleanly (e.g. provider launch failed). Falls back to wallet_release pre-037."""
    try:
        row = rpc.call(
            "gpu_release_reservation",
            {
                "p_user_id": user_id,
                "p_reservation_id": reservation_id,
                "p_reason": reason,
            },
        )
    except BillingError as err:
        if err.code == "42883" or (err.status_code == 503 and "does not exist" in str(err).lower()):
            row = rpc.call(
                "wallet_release",
                {
                    "p_user_id": user_id,
                    "p_reservation_id": reservation_id,
                    "p_reason": reason,
                },
            )
        else:
            raise
    return row if isinstance(row, dict) else {"reservation_id": reservation_id, "status": "released"}


class InferenceBill:
    """One customer request: one hold, settled or released exactly once whatever the attempts and threads do."""

    def __init__(self, rpc: WalletRpc, user_id: str, reference: str, client_request_id: Optional[str] = None):
        self.rpc = rpc
        self.user_id = user_id
        self.reference = reference
        self.client_request_id = client_request_id
        self.reservation_id: Optional[str] = None
        self.transaction_id: Optional[str] = None
        self.charged: Decimal = Decimal(0)
        self._lock = threading.Lock()
        self._finished = False

    def reserve(self, amount: Decimal, metadata: Optional[Dict[str, Any]] = None) -> None:
        """Hold `amount` (no hold for a free request). A repeated Idempotency-Key is refused (409): the first request
        holds, or already settled, the money and its answer cannot be replayed."""
        if amount <= 0:
            return
        row = self.rpc.call("wallet_reserve", {
            "p_user_id": self.user_id, "p_reference": self.reference, "p_amount": str(amount),
            "p_kind": "llm_inference", "p_ttl_seconds": RESERVATION_TTL_SECONDS, "p_metadata": metadata or {},
        })
        if not isinstance(row, dict) or not row.get("reservation_id"):
            raise BillingError(503, "Wallet billing returned an invalid response.")
        if not row.get("created", True):
            raise BillingError(409, "A request with this Idempotency-Key is already in progress or completed.", "IXW05")
        self.reservation_id = str(row["reservation_id"])

    def finish(self, cost: Optional[Any], description: Optional[str] = None) -> Optional[str]:
        """Settle `cost` (provider-reported usage) or release the hold when cost is None or rounds to zero.
        Runs once; returns the debit's ledger transaction id, if any. A failure leaves the hold to expire (never a
        charge without a settlement) and is logged for reconciliation."""
        with self._lock:
            if self._finished or self.reservation_id is None:
                self._finished = True
                return self.transaction_id
            self._finished = True
        amount = settle_amount(cost) if cost is not None else Decimal(0)
        try:
            if amount > 0:
                row = self.rpc.call("wallet_settle", {"p_user_id": self.user_id, "p_reservation_id": self.reservation_id,
                                                      "p_actual_amount": str(amount), "p_description": description})
                self.transaction_id = str(row["transaction_id"]) if isinstance(row, dict) and row.get("transaction_id") else None
                self.charged = amount
            else:
                self.rpc.call("wallet_release", {"p_user_id": self.user_id, "p_reservation_id": self.reservation_id,
                                                 "p_reason": "no billable usage"})
        except BillingError as err:
            logger.error("Reservation %s (reference %s) was not %s (%s); it will expire uncharged.", self.reservation_id,
                         self.reference, "settled" if amount > 0 else "released", err.code or err.status_code)
        return self.transaction_id


def charge_gpu_usage(usage_id: str, rpc: Optional[WalletRpc] = None) -> Optional[str]:
    """Charge one recorded GPU run once (usage_charge). Returns the ledger transaction id, or None when the database
    refuses (unverified, notebook, zero, insufficient balance): the run stays unbilled for reconciliation."""
    try:
        row = (rpc or WalletRpc()).charge_usage(usage_id)
    except BillingError as err:
        level = logging.WARNING if err.code in ("IXW01", None) else logging.INFO
        logger.log(level, "GPU usage %s left unbilled (%s).", usage_id, err.code or err.status_code)
        return None
    return str(row["transaction_id"]) if isinstance(row, dict) and row.get("transaction_id") else None


def client_request_id_from(value: Optional[str]) -> Optional[str]:
    """The Idempotency-Key header as a client request id: 1-128 printable characters, or a 400."""
    if value is None:
        return None
    if not 1 <= len(value) <= 128 or any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise BillingError(400, "Idempotency-Key must be 1-128 printable characters.")
    return value


def _notifications_base_url() -> str:
    port = (os.environ.get("NOTIFICATIONS_PORT") or "8002").strip() or "8002"
    return f"http://127.0.0.1:{port}/api"


def _wallet_billing_enabled() -> bool:
    raw = os.environ.get("LLM_WALLET_BILLING_ENABLED", "").strip().lower()
    if raw in {"0", "false", "no", "off"}:
        return False
    if raw in {"1", "true", "yes", "on"}:
        return True
    return not is_test_process() and bool(_resolve_internal_service_secret())


def _balance_enforcement_enabled() -> bool:
    raw = os.environ.get("LLM_WALLET_ENFORCE_BALANCE", "").strip().lower()
    if raw in {"0", "false", "no", "off"}:
        return False
    if raw in {"1", "true", "yes", "on"}:
        return True
    return _wallet_billing_enabled()


def _strict_enforcement() -> bool:
    return os.environ.get("LLM_WALLET_ENFORCE_STRICT", "").strip().lower() in {"1", "true", "yes", "on"}


def _internal_headers() -> Optional[Dict[str, str]]:
    secret = _resolve_internal_service_secret()
    if not secret:
        return None
    ts = str(int(time.time()))
    sig = hmac.new(
        secret.encode("utf-8"),
        f"{ts}:inferxe-internal-notifications".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return {
        "Content-Type": "application/json",
        "X-Internal-Timestamp": ts,
        "X-Internal-Signature": sig,
    }


def _http_json(method: str, path: str, payload: Optional[Dict[str, Any]] = None) -> Tuple[int, Dict[str, Any]]:
    headers = _internal_headers()
    if not headers:
        raise RuntimeError("Internal service secret is not configured.")
    body = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        f"{_notifications_base_url()}{path}",
        data=body,
        method=method.upper(),
        headers=headers,
    )
    try:
        with urllib.request.urlopen(req, timeout=_INTERNAL_HTTP_TIMEOUT_SECONDS) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as err:
        raw = ""
        try:
            raw = err.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        parsed: Dict[str, Any] = {}
        try:
            parsed = json.loads(raw) if raw else {}
        except Exception:
            parsed = {"detail": raw}
        return err.code, parsed


def is_paid_model(model_id: str) -> bool:
    """Return True if routing/executing `model_id` can incur a non-zero INR charge."""
    clean = (model_id or "").strip()
    if not clean:
        return False
    if clean == AUTO_MODEL or clean in TAGS:
        return any(is_paid_model(candidate) for candidate in route_candidates(clean))
    if is_free_model(clean):
        return False
    prices = customer_price_per_1m(clean)
    if prices["input_inr_per_1m"] > 0 or prices["output_inr_per_1m"] > 0:
        return True
    # Model name shared across providers (e.g. "openai/gpt-oss-20b")
    if clean.count("/") == 1:
        candidates = route_candidates(clean)
        if candidates:
            return any(
                (p["input_inr_per_1m"] > 0 or p["output_inr_per_1m"] > 0)
                for p in (customer_price_per_1m(c) for c in candidates)
            )
    return False


def check_wallet_balance_for_model(
    user_id: Optional[str],
    model_id: str,
    *,
    transport: Callable[[str, str, Optional[Dict[str, Any]]], Tuple[int, Dict[str, Any]]] = _http_json,
) -> None:
    """
    Verify the customer has positive wallet balance before calling a paid LLM endpoint.
    Free/unpriced models always pass. If Port 8002 is unreachable, fails open unless strict mode is enabled.
    """
    if not user_id or not _balance_enforcement_enabled() or not is_paid_model(model_id):
        return
    try:
        status_code, body = transport("GET", f"/wallet/internal/balance/{urllib.parse.quote(user_id, safe='')}", None)
    except Exception as exc:
        logger.warning("Wallet balance check unavailable for user '%s' (%s).", user_id, type(exc).__name__)
        if _strict_enforcement():
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Billing service is temporarily unavailable. Please retry shortly.",
            )
        return

    if status_code >= 500:
        logger.warning("Wallet balance check returned %s for user '%s'.", status_code, user_id)
        if _strict_enforcement():
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Billing service is temporarily unavailable. Please retry shortly.",
            )
        return
    if status_code != 200:
        return

    try:
        balance = Decimal(str(body.get("balance", "0")))
    except (InvalidOperation, TypeError, ValueError):
        return

    if balance <= 0:
        raise HTTPException(
            status_code=status.HTTP_402_PAYMENT_REQUIRED,
            detail="Insufficient wallet credits for paid models. Add credits in LLM Portal ? Billing to continue.",
        )


def get_pending_unbilled_inr(user_id: Optional[str]) -> float:
    """Return unbilled sub-paisa INR accrued in this worker for `user_id`."""
    if not user_id:
        return 0.0
    with _pending_lock:
        val = _pending_subpaisa.get(user_id, Decimal("0"))
    return float(val.quantize(Decimal("0.00000001")))


def reset_pending_unbilled() -> None:
    """Clear in-memory sub-paisa accumulator (tests)."""
    with _pending_lock:
        _pending_subpaisa.clear()


def accrue_and_settle_llm_cost(
    *,
    user_id: Optional[str],
    request_id: str,
    model: str,
    provider: str,
    cost_inr: float,
    input_tokens: int,
    output_tokens: int,
    transport: Callable[[str, str, Optional[Dict[str, Any]]], Tuple[int, Dict[str, Any]]] = _http_json,
) -> Optional[Dict[str, Any]]:
    """
    Accrue exact sub-paisa INR cost and debit Port 8002 whenever accrued >= INR 0.01.
    Never raises so inference telemetry/responses are not disrupted by billing transient errors.
    """
    if not user_id or not _wallet_billing_enabled():
        return None
    try:
        delta = Decimal(str(cost_inr))
    except (InvalidOperation, TypeError, ValueError):
        return None
    if not delta.is_finite() or delta <= 0:
        return None

    with _pending_lock:
        total_pending = _pending_subpaisa.get(user_id, Decimal("0")) + delta
        _pending_subpaisa[user_id] = total_pending
        settle_amount = ((total_pending / _PAISA).to_integral_value(rounding=ROUND_DOWN)) * _PAISA

    if settle_amount < _PAISA:
        return {"status": "accrued", "pending_inr": float(total_pending)}

    payload = {
        "user_id": user_id,
        "amount": float(settle_amount),
        "model": model,
        "provider": provider,
        "request_id": request_id,
        "input_tokens": max(0, int(input_tokens)),
        "output_tokens": max(0, int(output_tokens)),
    }
    try:
        status_code, body = transport("POST", "/wallet/internal/llm-debit", payload)
    except Exception as exc:
        logger.warning("LLM wallet debit failed for user '%s' (%s); keeping accrued balance.", user_id, type(exc).__name__)
        return None

    if 200 <= status_code < 300:
        with _pending_lock:
            current = _pending_subpaisa.get(user_id, Decimal("0"))
            remaining = max(Decimal("0"), current - settle_amount)
            if remaining == 0:
                _pending_subpaisa.pop(user_id, None)
            else:
                _pending_subpaisa[user_id] = remaining
        return body

    logger.warning(
        "LLM wallet debit rejected for user '%s' (status=%s): %s",
        user_id,
        status_code,
        body.get("detail") if isinstance(body, dict) else "error",
    )
    return None


# -- Stage 4: Authoritative Reservation & Sub-paisa Settlement Client (Port 8002) ---------------------------------


def _int_env(name: str, default: int, min_val: int, max_val: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        parsed = int(raw)
    except ValueError:
        return default
    return max(min_val, min(max_val, parsed))


def _decimal_env(name: str, default: Decimal, min_val: Decimal, max_val: Decimal) -> Decimal:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        parsed = Decimal(raw)
    except (InvalidOperation, ValueError):
        return default
    if not parsed.is_finite():
        return default
    return max(min_val, min(max_val, parsed))


def validate_client_request_id(
    *,
    body_id: Optional[str] = None,
    header_id: Optional[str] = None,
) -> Optional[str]:
    """
    Resolve and validate an optional client idempotency key from request headers or payload.
    Raises HTTP 422 if malformed or if header and payload specify conflicting values.
    """
    b = body_id.strip() if isinstance(body_id, str) and body_id.strip() else None
    h = header_id.strip() if isinstance(header_id, str) and header_id.strip() else None
    if b and h and b != h:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Conflicting client_request_id between header and request body.",
        )
    resolved = b or h
    if resolved is None:
        return None
    if len(resolved) > 128 or _CTRL_CHAR_RE.search(resolved):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="client_request_id must be 1..128 characters without control characters.",
        )
    return resolved


def estimate_prompt_tokens(prompt_or_messages: Any) -> int:
    """
    Conservatively estimate input tokens from raw prompt text or chat messages using
    `LLM_RESERVATION_CHARS_PER_TOKEN` (default 3 chars/token) plus message framing overhead.
    """
    chars_per_tok = _int_env("LLM_RESERVATION_CHARS_PER_TOKEN", _DEFAULT_CHARS_PER_TOKEN, 1, 10)
    total_chars = 0
    msg_overhead = 0
    if isinstance(prompt_or_messages, str):
        total_chars = len(prompt_or_messages.strip())
    elif isinstance(prompt_or_messages, (list, tuple)):
        msg_overhead = 4 * len(prompt_or_messages)
        for msg in prompt_or_messages:
            if isinstance(msg, dict):
                content = msg.get("content")
                if isinstance(content, str):
                    total_chars += len(content)
            elif hasattr(msg, "content") and isinstance(msg.content, str):
                total_chars += len(msg.content)
    return max(1, math.ceil(max(1, total_chars) / chars_per_tok) + msg_overhead)


def estimate_max_llm_cost(
    *,
    model_id: str,
    prompt_or_messages: Any = "",
    max_tokens: Optional[int] = None,
    candidate_models: Optional[Sequence[str]] = None,
) -> Dict[str, Any]:
    """
    Compute a conservative maximum INR cost and whole-paisa reservation amount for an LLM call.

    When multiple provider endpoints can serve a routed request (`auto`, tag, shared canonical
    model, or explicit `candidate_models`), sizes the reservation using the highest-priced
    eligible candidate so provider failover remains covered by the single reservation.
    """
    clean_model = (model_id or "").strip()
    est_in = estimate_prompt_tokens(prompt_or_messages)
    default_max_out = _int_env("LLM_RESERVATION_DEFAULT_MAX_TOKENS", _DEFAULT_MAX_OUTPUT_TOKENS, 1, 65536)
    max_out_cap = _int_env("LLM_RESERVATION_MAX_OUTPUT_TOKENS", 16384, 1, 131072)
    eff_out = max(1, min(int(max_tokens or default_max_out), max_out_cap))

    if candidate_models:
        candidates = [str(c).strip() for c in candidate_models if str(c).strip()]
    elif not clean_model or is_free_model(clean_model):
        candidates = [clean_model] if clean_model else []
    else:
        routed = route_candidates(clean_model)
        candidates = routed if routed else [clean_model]

    if not is_paid_model(clean_model) and not any(is_paid_model(c) for c in candidates):
        return {
            "is_paid": False,
            "estimated_input_tokens": est_in,
            "estimated_output_tokens": eff_out,
            "estimated_cost_inr": 0.0,
            "reserve_amount_inr": 0.0,
            "worst_case_model": clean_model,
        }

    worst_cost = Decimal("0")
    worst_model = clean_model
    for cand in candidates:
        billed = price_usage(cand, est_in, eff_out)
        cand_cost = Decimal(str(billed.get("customer_cost", 0.0) or 0.0))
        if cand_cost > worst_cost:
            worst_cost = cand_cost
            worst_model = cand

    if worst_cost <= 0:
        return {
            "is_paid": False,
            "estimated_input_tokens": est_in,
            "estimated_output_tokens": eff_out,
            "estimated_cost_inr": 0.0,
            "reserve_amount_inr": 0.0,
            "worst_case_model": worst_model,
        }

    buffer_mult = _decimal_env(
        "LLM_RESERVATION_COST_BUFFER_MULTIPLIER",
        _DEFAULT_BUFFER_MULTIPLIER,
        Decimal("1.00"),
        Decimal("5.00"),
    )
    buffered = (worst_cost * buffer_mult).quantize(_SUBPAISA_QUANT)
    reserve_paise = max(_PAISA, buffered.quantize(_PAISA, rounding=ROUND_CEILING))
    return {
        "is_paid": True,
        "estimated_input_tokens": est_in,
        "estimated_output_tokens": eff_out,
        "estimated_cost_inr": float(buffered),
        "reserve_amount_inr": float(reserve_paise),
        "worst_case_model": worst_model,
    }


def build_reservation_reference(
    *,
    request_group_id: str,
    client_request_id: Optional[str] = None,
) -> str:
    """Build a deterministic Port 8002 reservation reference (`1..200` chars)."""
    if client_request_id:
        clean_cli = client_request_id.strip()
        if _SAFE_REF_RE.match(clean_cli):
            return f"llm:cli:{clean_cli}"
        digest = hashlib.sha256(clean_cli.encode("utf-8")).hexdigest()[:48]
        return f"llm:cli:{digest}"
    clean_grp = str(request_group_id).strip()
    return f"llm:grp:{clean_grp}"[:200]


def get_authoritative_available_balance(
    *,
    user_id: str,
    transport: Callable[[str, str, Optional[Dict[str, Any]]], Tuple[int, Dict[str, Any]]] = _http_json,
) -> Decimal:
    """
    Fetch the customer's authoritative available wallet balance (`balance - active_holds`) from Port 8002.
    Always fails closed with HTTP 503 if Port 8002 is unreachable or unhealthy.
    """
    clean_uid = (user_id or "").strip()
    if not clean_uid:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authenticated user identity is required for wallet verification.",
        )
    try:
        status_code, body = transport("GET", f"/wallet/internal/balance/{urllib.parse.quote(clean_uid, safe='')}", None)
    except Exception as exc:
        logger.error("Authoritative wallet balance lookup failed for user '%s' (%s).", clean_uid, type(exc).__name__)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Billing reservation service is temporarily unavailable. Please retry shortly.",
        )

    if status_code >= 500 or status_code != 200 or not isinstance(body, dict):
        logger.error("Authoritative wallet balance lookup returned status=%s for user '%s'.", status_code, clean_uid)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Billing reservation service is temporarily unavailable. Please retry shortly.",
        )

    raw_avail = body.get("available_balance", body.get("balance"))
    try:
        avail = Decimal(str(raw_avail))
    except (InvalidOperation, TypeError, ValueError):
        logger.error("Invalid wallet balance payload for user '%s'.", clean_uid)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Billing reservation service returned an invalid balance payload.",
        )
    if not avail.is_finite():
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Billing reservation service returned a non-finite balance.",
        )
    return avail


def reserve_for_llm_request(
    *,
    user_id: str,
    request_group_id: str,
    model_id: str,
    amount_inr: float,
    client_request_id: Optional[str] = None,
    ttl_seconds: Optional[int] = None,
    metadata: Optional[Dict[str, Any]] = None,
    transport: Callable[[str, str, Optional[Dict[str, Any]]], Tuple[int, Dict[str, Any]]] = _http_json,
) -> Dict[str, Any]:
    """
    Verify available balance and atomically create a reservation on Port 8002.
    Fails closed (HTTP 503) if Port 8002 is unreachable or disabled, HTTP 402 on insufficient
    available balance, and HTTP 409 on duplicate/conflicting `client_request_id`.
    """
    clean_uid = (user_id or "").strip()
    if not clean_uid:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Authenticated user identity is required.")

    try:
        raw_amt = Decimal(str(amount_inr))
    except (InvalidOperation, TypeError, ValueError):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid reservation amount.")
    if not raw_amt.is_finite() or raw_amt <= 0:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Reservation amount must be positive.")

    reserve_paise = max(_PAISA, raw_amt.quantize(_PAISA, rounding=ROUND_CEILING))
    avail_balance = get_authoritative_available_balance(user_id=clean_uid, transport=transport)
    if avail_balance < reserve_paise:
        raise HTTPException(
            status_code=status.HTTP_402_PAYMENT_REQUIRED,
            detail=(
                f"Insufficient available wallet credits (need INR {float(reserve_paise):.2f}, "
                f"available INR {float(avail_balance):.2f}). Add credits in LLM Portal ? Billing to continue."
            ),
        )

    ttl = ttl_seconds if ttl_seconds is not None else _int_env(
        "LLM_RESERVATION_TTL_SECONDS", _DEFAULT_RESERVATION_TTL_SECONDS, 30, 86400
    )
    reference = build_reservation_reference(
        request_group_id=request_group_id,
        client_request_id=client_request_id,
    )
    payload = {
        "user_id": clean_uid,
        "reference": reference,
        "amount": float(reserve_paise),
        "kind": "llm_inference",
        "ttl_seconds": ttl,
        "metadata": {
            **(metadata or {}),
            "request_group_id": str(request_group_id),
            "model": (model_id or "")[:160],
            **({"client_request_id": client_request_id} if client_request_id else {}),
        },
    }

    try:
        status_code, body = transport("POST", "/wallet/internal/reservations/reserve", payload)
    except Exception as exc:
        logger.error(
            "Wallet reservation request failed for user '%s' reference '%s' (%s).",
            clean_uid,
            reference,
            type(exc).__name__,
        )
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Billing reservation service is temporarily unavailable. Please retry shortly.",
        )

    if status_code == 402 and isinstance(body, dict) and body.get("detail") == "monthly_spend_limit_reached":
        raise HTTPException(status_code=status.HTTP_402_PAYMENT_REQUIRED, detail=_REFUSALS["IXW07"][1])
    if status_code == 402 or status_code == 404:
        raise HTTPException(
            status_code=status.HTTP_402_PAYMENT_REQUIRED,
            detail="Insufficient available wallet credits for paid models. Add credits in LLM Portal ? Billing to continue.",
        )
    if status_code == 409:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Duplicate client request with conflicting reservation terms.",
        )
    if status_code in (400, 422):
        detail = body.get("detail") if isinstance(body, dict) and body.get("detail") else "Invalid wallet reservation request."
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(detail))
    if status_code >= 500 or status_code not in (200, 201) or not isinstance(body, dict):
        logger.error("Wallet reservation rejected for user '%s' (status=%s).", clean_uid, status_code)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Billing reservation service is temporarily unavailable. Please retry shortly.",
        )

    res_id = str(body.get("reservation_id") or "").strip()
    try:
        uuid.UUID(res_id)
    except (ValueError, TypeError):
        logger.error("Wallet reservation returned malformed reservation_id for user '%s'.", clean_uid)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Billing reservation service returned an invalid reservation response.",
        )

    # For client_request_id retries/races, created=False means another invocation already claimed this key.
    if client_request_id and body.get("created") is False:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Duplicate client_request_id: a reservation already exists for this request.",
        )

    return {
        "reservation_id": res_id,
        "status": str(body.get("status") or "held"),
        "amount": float(body.get("amount") or float(reserve_paise)),
        "expires_at": body.get("expires_at"),
        "available_balance": float(body.get("available_balance", body.get("available_after", 0.0))),
        "created": bool(body.get("created", True)),
        "reference": reference,
    }


def settle_for_llm_request(
    *,
    user_id: str,
    reservation_id: str,
    request_key: str,
    actual_cost_inr: float,
    description: Optional[str] = None,
    max_retries: int = _SETTLE_MAX_RETRIES,
    transport: Callable[[str, str, Optional[Dict[str, Any]]], Tuple[int, Dict[str, Any]]] = _http_json,
) -> Dict[str, Any]:
    """
    Atomically settle actual LLM usage cost (or release full hold on zero cost) via Port 8002.

    Retries transient network/timeout/502/504 errors using the identical idempotent `request_key`.
    Fails closed (HTTP 503) if settlement or migration 036 is unavailable, and raises HTTP 402 if
    actual cost exceeds available unheld funds. Never silently clamps or forgives unpaid usage.
    """
    clean_uid = (user_id or "").strip()
    clean_key = (request_key or "").strip()
    if not clean_uid or not clean_key:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="user_id and request_key are required for settlement.")
    try:
        res_uuid = str(uuid.UUID(str(reservation_id).strip()))
    except (ValueError, TypeError, AttributeError):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid reservation_id for settlement.")

    try:
        cost_dec = Decimal(str(actual_cost_inr)).quantize(_SUBPAISA_QUANT)
    except (InvalidOperation, TypeError, ValueError):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid actual_cost_inr for settlement.")
    if not cost_dec.is_finite() or cost_dec < 0:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="actual_cost_inr must be non-negative.")

    payload = {
        "user_id": clean_uid,
        "reservation_id": res_uuid,
        "request_key": clean_key[:200],
        "actual_cost_inr": float(cost_dec),
        "description": (description or "")[:500] or None,
    }

    last_exc: Optional[BaseException] = None
    last_status = 0
    attempts = max(1, int(max_retries) + 1)
    for attempt in range(1, attempts + 1):
        try:
            status_code, body = transport("POST", "/wallet/internal/reservations/settle", payload)
        except Exception as exc:
            last_exc = exc
            logger.warning(
                "Wallet settlement attempt %d/%d transport error for user '%s' reservation '%s' (%s).",
                attempt,
                attempts,
                clean_uid,
                res_uuid,
                type(exc).__name__,
            )
            continue

        if status_code == 200 and isinstance(body, dict):
            return body
        if status_code in (502, 504):
            last_status = status_code
            logger.warning(
                "Wallet settlement attempt %d/%d received transient status=%s for user '%s' reservation '%s'.",
                attempt,
                attempts,
                status_code,
                clean_uid,
                res_uuid,
            )
            continue
        if status_code == 402:
            raise HTTPException(
                status_code=status.HTTP_402_PAYMENT_REQUIRED,
                detail="Actual inference cost exceeded available unheld wallet balance.",
            )
        if status_code == 404:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Wallet reservation not found for this user.",
            )
        if status_code == 409:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Wallet reservation conflict or mismatched idempotent settlement request.",
            )
        if status_code in (400, 422):
            detail = body.get("detail") if isinstance(body, dict) and body.get("detail") else "Invalid settlement parameters."
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(detail))

        # 503 (e.g. migration 036 missing) or 500 must fail closed immediately without retrying or forgiving.
        logger.error(
            "Wallet settlement failed closed (status=%s) for user '%s' reservation '%s'.",
            status_code,
            clean_uid,
            res_uuid,
        )
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Billing settlement service is unavailable. Inference cannot be completed without settlement.",
        )

    logger.error(
        "Wallet settlement exhausted %d attempts for user '%s' reservation '%s' (last_status=%s, err=%s).",
        attempts,
        clean_uid,
        res_uuid,
        last_status,
        type(last_exc).__name__ if last_exc else "none",
    )
    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="Billing settlement service is temporarily unavailable. Please retry.",
    )


def release_reservation_for_llm(
    *,
    user_id: Optional[str],
    reservation_id: Optional[str],
    reason: str,
    transport: Callable[[str, str, Optional[Dict[str, Any]]], Tuple[int, Dict[str, Any]]] = _http_json,
) -> Optional[Dict[str, Any]]:
    """
    Idempotently release a held wallet reservation after provider failure or pre-inference abort.
    Logs structured warnings if release cannot complete (never masks upstream HTTP responses).
    """
    if not user_id or not reservation_id:
        return None
    clean_uid = str(user_id).strip()
    try:
        res_uuid = str(uuid.UUID(str(reservation_id).strip()))
    except (ValueError, TypeError, AttributeError):
        return None

    payload = {
        "user_id": clean_uid,
        "reservation_id": res_uuid,
        "reason": (reason or "inference_failed")[:500],
    }
    try:
        status_code, body = transport("POST", "/wallet/internal/reservations/release", payload)
    except Exception as exc:
        logger.error(
            "Failed to release wallet reservation '%s' for user '%s' (%s).",
            res_uuid,
            clean_uid,
            type(exc).__name__,
        )
        return None

    if 200 <= status_code < 300 and isinstance(body, dict):
        return body
    if status_code in (404, 409):
        logger.info(
            "Wallet reservation release skipped (status=%s) for user '%s' reservation '%s'.",
            status_code,
            clean_uid,
            res_uuid,
        )
        return None
    logger.error(
        "Wallet reservation release returned status=%s for user '%s' reservation '%s'.",
        status_code,
        clean_uid,
        res_uuid,
    )
    return None

