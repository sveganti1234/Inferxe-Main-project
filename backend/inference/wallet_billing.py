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

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from inference.supabase_config import SupabaseConfigurationError, SupabaseSettings, get_supabase_settings
from inference.supabase_ssh_keys import _default_pooled_http_transport, _extract_sanitized_supabase_error

logger = logging.getLogger("inferxe.wallet_billing")

RESERVATION_TTL_SECONDS = 900
GPU_SETTLEMENT_BUFFER_SECONDS = 86400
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
    "IXW06": (402, "Insufficient available wallet balance: part of the balance is reserved for active workloads."),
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
                raise BillingError(400, "Invalid billing parameter for wallet reservation.", code) from None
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
        return row["available"] if function == "wallet_available_balance" else row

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


def reserve_gpu_deployment(
    rpc: Any,
    *,
    user_id: str,
    reference: str,
    amount_inr: Decimal,
    ttl_seconds: int,
    metadata: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Reserve `amount_inr` from the customer's wallet for a prepaid GPU deployment."""
    amount = settle_amount(amount_inr)
    if amount <= 0:
        raise BillingError(400, "Reservation amount must be greater than zero.")
    row = rpc.call(
        "wallet_reserve",
        {
            "p_user_id": user_id,
            "p_reference": reference,
            "p_amount": str(amount),
            "p_kind": "gpu_runtime",
            "p_ttl_seconds": int(ttl_seconds),
            "p_metadata": metadata or {},
        },
    )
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
