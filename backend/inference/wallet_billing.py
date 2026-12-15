"""
Wallet billing for LLM inference and GPU runtime, on the database functions of migrations 025, 027, 030 and 032.

LLM request (one InferenceBill per customer request, shared by every failover attempt):
  1. reserve the maximum possible cost before any provider call (wallet_reserve; IXW01 -> HTTP 402, nothing runs);
  2. after the answer, settle the cost of the provider-reported tokens once (wallet_settle: one usage_charge debit,
     the unused part of the hold is released by the same call);
  3. no answer, or no provider-reported usage: release the hold (wallet_release). Nothing is charged.
GPU run: after a verified run is recorded in usage_records, charge it once (usage_charge: one-hour minimum, then
pro rata; unverified runs, notebook GPU usage and zero amounts are refused by the database and left unbilled).

Off unless WALLET_BILLING_ENABLED is set (1/true/yes): with it on, a customer with no available balance can no
longer run paid inference. Free models (price 0) are never reserved or charged.
"""

import json
import logging
import os
import threading
from decimal import ROUND_CEILING, ROUND_HALF_UP, Decimal
from typing import Any, Callable, Dict, Iterable, Optional, Tuple

from inference.supabase_config import SupabaseConfigurationError, SupabaseSettings, get_supabase_settings
from inference.supabase_ssh_keys import _default_pooled_http_transport, _extract_sanitized_supabase_error

logger = logging.getLogger("inferxe.wallet_billing")

RESERVATION_TTL_SECONDS = 900
_PAISA = Decimal("0.01")
# Chat-template tokens a provider may add around each message and the reply (an upper bound, not an estimate).
_TEMPLATE_TOKENS_PER_MESSAGE = 16

TransportCallable = Callable[[str, str, Dict[str, str], Optional[bytes], float], Tuple[int, Dict[str, str], bytes]]

# Database refusals -> (HTTP status, customer message). Anything else is 503: billing unavailable, nothing runs.
_REFUSALS: Dict[str, Tuple[int, str]] = {
    "IXW01": (402, "Insufficient available wallet balance for this request. Add funds and retry."),
    "IXW02": (409, "The wallet reservation for this request was not found."),
    "IXW03": (409, "This request was already completed."),
    "IXW04": (409, "The wallet reservation for this request expired."),
    "IXW05": (409, "This Idempotency-Key was already used for a different request."),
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
        self._transport = transport or _default_pooled_http_transport
        self.timeout = timeout

    def call(self, function: str, args: Dict[str, Any]) -> Any:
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
