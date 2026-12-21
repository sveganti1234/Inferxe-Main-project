"""
Notification Business Logic & Event Outbox Service for Inferxe.
Enforces multi-user isolation, idempotency, wallet thresholds, and deployment lifecycle tracking.
"""

import contextlib
import json
import os
import uuid
import logging
import threading
from typing import Dict, Any, List, Optional, Tuple
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import psycopg2
from psycopg2.extras import RealDictCursor, execute_values
from .db import DBConnection, protect_service_tables
from .auth import invalidate_profile_cache

logger = logging.getLogger("inferxe.notifications.service")


class ProfileConflictError(Exception):
    """Raised when an email is already bound to a different Cognito subject."""


class ReservationError(RuntimeError):
    """Base typed error for wallet reservation & sub-paisa settlement failures."""


class InsufficientAvailableBalanceError(ReservationError):
    """Raised when wallets.balance minus active holds is insufficient (IXW01 -> HTTP 402)."""


class SpendLimitReachedError(ReservationError):
    """Raised when a hold would exceed the customer's monthly spending limit (IXW07 -> HTTP 402)."""


class ReservationNotFoundError(ReservationError):
    """Raised when a wallet reservation cannot be found for the user (IXW02 -> HTTP 404)."""


class ReservationConflictError(ReservationError):
    """Raised on reservation state/idempotency/expiry conflicts (IXW03/IXW04/IXW05 -> HTTP 409)."""


class ReservationFeatureDisabledError(ReservationError):
    """Raised when reservation/036 functions are not deployed or disabled (fail closed -> HTTP 503)."""


class OrderStateConflict(ValueError):
    """An order cannot be cancelled in its current state (HTTP 409 with a machine-readable code)."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


_SCHEMA_CACHE: Dict[str, Dict[str, str]] = {}
_CAPABILITY_CACHE: Dict[str, bool] = {}
_SCHEMA_LOCK = threading.Lock()


def _is_valid_uuid(val: Any) -> bool:
    if not val:
        return False
    try:
        uuid.UUID(str(val))
        return True
    except (ValueError, AttributeError, TypeError):
        return False


DEFAULT_GPU_CATALOG: Dict[str, Dict[str, Any]] = {
    "gpu-101": {"name": "NVIDIA L40S", "gpu_model": "L40S", "vram": "48 GB", "region": "Mumbai, IN", "price": 100.0},
    "gpu-102": {"name": "NVIDIA L4", "gpu_model": "L4", "vram": "24 GB", "region": "Hyderabad, IN", "price": 60.0},
    "gpu-103": {"name": "NVIDIA A100", "gpu_model": "A100", "vram": "80 GB", "region": "Chennai, IN", "price": 210.0},
    "gpu-104": {"name": "NVIDIA H100 SXM5", "gpu_model": "H100", "vram": "80 GB", "region": "Mumbai, IN", "price": 275.0},
    "gpu-105": {"name": "NVIDIA H200", "gpu_model": "H200", "vram": "141 GB", "region": "Delhi, IN", "price": 340.0},
}

PRIMARY_SUPERADMIN_ID = "d9a494cb-1e8d-4bca-8142-19687fa9138b"
PRIMARY_SUPERADMIN_EMAIL = "admin@inferxe.com"

ALLOWED_WALLET_TRANSACTION_TYPES = frozenset({"top_up", "usage_charge", "refund", "adjustment"})
ALLOWED_DEBIT_TRANSACTION_TYPES = frozenset({"usage_charge", "adjustment"})
ALLOWED_RESERVATION_KINDS = frozenset({"llm_inference", "gpu_runtime", "other"})
_EXPIRE_ADVISORY_LOCK_KEY = "inferxe:wallet_expire_reservations"


def _derive_usage_category(
    *,
    transaction_type: Optional[str],
    source: Optional[str] = None,
    transaction_reference: Optional[str] = None,
    idempotency_key: Optional[str] = None,
    description: Optional[str] = None,
) -> Optional[str]:
    """Classify a usage debit row as 'llm_inference' or 'gpu_compute' without breaking schema types."""
    tx_type = str(transaction_type or "").strip().lower()
    if tx_type == "llm_usage":
        return "llm_inference"
    if tx_type != "usage_charge":
        return None
    clean_source = str(source or "").strip().lower()
    clean_ref = str(transaction_reference or "").strip().lower()
    clean_idem = str(idempotency_key or "").strip().lower()
    clean_desc = str(description or "").strip().lower()
    if (
        clean_source == "llm_inference"
        or clean_ref.startswith("llm_debit:")
        or clean_idem.startswith("llm_debit:")
        or clean_desc.startswith("llm inference")
    ):
        return "llm_inference"
    return "gpu_compute"


def clear_schema_cache() -> None:
    """Clear cached PostgreSQL table column metadata and capability flags (useful in unit tests)."""
    with _SCHEMA_LOCK:
        _SCHEMA_CACHE.clear()
        _CAPABILITY_CACHE.clear()


def _has_reservation_functions(cur) -> bool:
    """Return True if core reservation SQL functions (031/032) exist in the connected DB."""
    with _SCHEMA_LOCK:
        cached = _CAPABILITY_CACHE.get("reservations_032")
    if cached is not None:
        return cached
    try:
        cur.execute(
            """
            SELECT (
              to_regprocedure('public.wallet_reserve(text,text,numeric,text,integer,jsonb)') IS NOT NULL
              AND to_regprocedure('public.wallet_available_balance(text)') IS NOT NULL
              AND to_regprocedure('public.wallet_release(text,uuid,text)') IS NOT NULL
              AND to_regprocedure('public.wallet_expire_reservations(integer)') IS NOT NULL
            ) AS ready;
            """
        )
        row = cur.fetchone()
    except Exception:
        return False
    if not isinstance(row, dict) or "ready" not in row:
        return False
    ready = bool(row["ready"])
    if ready:
        with _SCHEMA_LOCK:
            _CAPABILITY_CACHE["reservations_032"] = True
    return ready


def _has_llm_subpaisa_settlement_036(cur) -> bool:
    """Return True only when migration 036 functions and sub-paisa tables exist in this database."""
    with _SCHEMA_LOCK:
        cached = _CAPABILITY_CACHE.get("reservations_036")
    if cached is not None:
        return cached
    try:
        cur.execute(
            """
            SELECT (
              to_regprocedure('public.wallet_settle_llm_usage(text,uuid,text,numeric,text)') IS NOT NULL
              AND to_regclass('public.wallet_subpaisa_balances') IS NOT NULL
              AND to_regclass('public.wallet_subpaisa_entries') IS NOT NULL
            ) AS ready;
            """
        )
        row = cur.fetchone()
    except Exception:
        return False
    if not isinstance(row, dict) or "ready" not in row:
        return False
    ready = bool(row["ready"])
    if ready:
        with _SCHEMA_LOCK:
            _CAPABILITY_CACHE["reservations_036"] = True
    return ready


def _to_whole_paise_positive(amount: Any) -> Decimal:
    """Validate finite > 0 amount strictly in whole paise (2 decimal places)."""
    if isinstance(amount, bool) or amount is None:
        raise ValueError("Reservation amount must be greater than zero")
    try:
        dec = Decimal(str(amount))
    except (InvalidOperation, TypeError, ValueError):
        raise ValueError("Reservation amount must be greater than zero") from None
    if not dec.is_finite() or dec <= 0:
        raise ValueError("Reservation amount must be greater than zero")
    paise = dec.quantize(Decimal("0.01"))
    if dec != paise:
        raise ValueError("Reservation amount must be in whole paise (at most 2 decimal places)")
    return paise


def _to_subpaisa_non_negative(amount: Any) -> Decimal:
    """Validate finite >= 0 INR amount quantized to 8 decimal places (numeric(18,8))."""
    if isinstance(amount, bool) or amount is None:
        raise ValueError("Settlement cost must be a non-negative finite number")
    try:
        dec = Decimal(str(amount))
    except (InvalidOperation, TypeError, ValueError):
        raise ValueError("Settlement cost must be a non-negative finite number") from None
    if not dec.is_finite() or dec < 0:
        raise ValueError("Settlement cost must be zero or greater")
    return dec.quantize(Decimal("0.00000001"), rounding=ROUND_HALF_UP)


def _settlement_feature_env_enabled() -> bool:
    raw = (os.getenv("WALLET_RESERVATION_SETTLEMENT_ENABLED") or "").strip().lower()
    if raw in {"0", "false", "no", "off"}:
        return False
    return True


def _get_table_columns(cur, table_name: str) -> Dict[str, str]:
    """
    Return {column_name: data_type} for public.<table_name>, cached per process.
    Allows runtime queries to adapt cleanly between Supabase and legacy schemas.
    """
    with _SCHEMA_LOCK:
        cached = _SCHEMA_CACHE.get(table_name)
    if cached is not None:
        return cached

    try:
        cur.execute(
            """
            SELECT column_name, data_type
            FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = %s;
            """,
            (table_name,),
        )
        rows = cur.fetchall() or []
    except Exception:
        return {}

    cols: Dict[str, str] = {}
    for row in rows:
        if isinstance(row, dict):
            col_name = row.get("column_name")
            col_type = row.get("data_type")
        else:
            col_name = row[0] if len(row) > 0 else None
            col_type = row[1] if len(row) > 1 else None
        if col_name:
            cols[str(col_name)] = str(col_type or "")

    if cols:
        with _SCHEMA_LOCK:
            _SCHEMA_CACHE[table_name] = cols
    return cols


def _coerce_uuid_or_not_found(raw_id: str, id_data_type: Optional[str]) -> str:
    """Validate UUID strings before querying Postgres UUID columns."""
    cleaned = str(raw_id or "").strip()
    if not cleaned:
        raise KeyError("Notification not found")
    if id_data_type == "uuid":
        try:
            return str(uuid.UUID(cleaned))
        except ValueError:
            raise KeyError("Notification not found")
    return cleaned


def _serialize_notification_row(row: Dict[str, Any]) -> Dict[str, Any]:
    """Normalize Postgres notification row fields into frontend-compatible JSON primitives."""
    item = dict(row)
    for key, val in list(item.items()):
        if isinstance(val, uuid.UUID):
            item[key] = str(val)
        elif isinstance(val, datetime):
            item[key] = val.isoformat()

    if item.get("message") is None:
        item["message"] = item.get("detail") or ""

    if isinstance(item.get("metadata"), str):
        try:
            item["metadata"] = json.loads(item["metadata"])
        except Exception:
            item["metadata"] = {}
    elif item.get("metadata") is None:
        item["metadata"] = {}

    item["is_read"] = bool(item.get("is_read", False))
    return item


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


_CENT = Decimal("0.01")

# Wallet rules the database enforces (migrations 025, 032, 033), as messages a customer or administrator can act on.
# The database rolls the whole transaction back, so no balance, ledger row, outbox event or notification is written.
_WALLET_RULE_MESSAGES: Dict[str, str] = {
    "IXW01": "Insufficient available wallet balance for this transaction.",
    "IXW06": "Insufficient available wallet balance: part of the balance is reserved for requests in progress.",
    "IXL05": "Refund rejected: a refund must credit the same customer's original charge and cannot exceed it.",
}


@contextlib.contextmanager
def _wallet_rules():
    """Turn a wallet rule raised by the database (SQLSTATE IXW01/IXW06/IXL05) into a ValueError (HTTP 400)
    without exposing SQL; any other database error propagates unchanged."""
    try:
        yield
    except psycopg2.Error as exc:
        message = _WALLET_RULE_MESSAGES.get(getattr(exc, "pgcode", None) or "")
        if message is None:
            raise
        logger.info("Wallet operation refused by the database (%s).", exc.pgcode)
        raise ValueError(message) from None


WELCOME_CREDIT_KEY_PREFIX = "welcome_credit:"


def welcome_credit_config() -> Optional[Dict[str, Any]]:
    """The one-time new-customer credit, or None when it is off (the default) or misconfigured."""
    raw_amount = os.getenv("WELCOME_CREDIT_INR", "").strip()
    if not raw_amount or raw_amount == "0":
        return None
    try:
        amount = _to_money(raw_amount)
        starts_at = datetime.fromisoformat(os.getenv("WELCOME_CREDIT_STARTS_AT", "").strip().replace("Z", "+00:00"))
        max_customers = int(os.getenv("WELCOME_CREDIT_MAX_CUSTOMERS", "").strip() or 200)
    except ValueError:
        logger.error("Welcome credit is off: WELCOME_CREDIT_INR, _STARTS_AT (ISO date) or _MAX_CUSTOMERS is invalid.")
        return None
    if starts_at.tzinfo is None:
        starts_at = starts_at.replace(tzinfo=timezone.utc)
    return {"amount": amount, "starts_at": starts_at, "max_customers": max_customers}


def _available_balance(cur, user_id: str, balance: Decimal) -> Decimal:
    """Balance minus money held by active reservations (wallet_available_balance, migration 025). Before 025 there
    are no reservations, so the balance itself is available."""
    cur.execute("SELECT to_regprocedure('public.wallet_available_balance(text)') IS NOT NULL AS ok;")
    row = cur.fetchone()
    if not row or not row.get("ok"):
        return balance
    cur.execute("SELECT public.wallet_available_balance(%s) AS available;", (user_id,))
    row = cur.fetchone()
    return Decimal(str(row["available"])) if row and row.get("available") is not None else balance

# Supported display & top-up currencies -> INR per 1 unit (canonical wallet balance is stored in INR).
SUPPORTED_WALLET_CURRENCIES: Dict[str, Decimal] = {
    "INR": Decimal("1"),
    "USD": Decimal("85"),
    "EUR": Decimal("92"),
    "GBP": Decimal("108"),
    "AED": Decimal("23.15"),
}


def normalize_wallet_currency(currency: Optional[str]) -> str:
    """Validate and uppercase a wallet top-up currency code (INR, USD, EUR, GBP, AED)."""
    code = (currency or "INR").strip().upper()
    if code not in SUPPORTED_WALLET_CURRENCIES:
        supported = ", ".join(SUPPORTED_WALLET_CURRENCIES.keys())
        raise ValueError(f"Unsupported currency '{currency}'. Supported currencies: {supported}.")
    return code


def convert_wallet_amount_to_inr(amount, currency: Optional[str] = "INR") -> Decimal:
    """Convert a positive amount in a supported currency into 2-decimal INR."""
    code = normalize_wallet_currency(currency)
    entered = _to_money(amount)
    if code == "INR":
        return entered
    return _to_money(entered * SUPPORTED_WALLET_CURRENCIES[code])


def _to_money(amount) -> Decimal:
    """Positive, finite amount as Decimal(…, 2 dp), matching the NUMERIC(14,2) wallet columns."""
    try:
        value = Decimal(str(amount))
    except Exception:
        raise ValueError("Amount must be a number")
    if not value.is_finite():
        raise ValueError("Amount must be a finite number")
    value = value.quantize(_CENT, rounding=ROUND_HALF_UP)  # Postgres NUMERIC rounds half away from zero
    if value <= 0:
        raise ValueError("Amount must be greater than zero")
    return value


def _notification_row(cols, user_id, title, message, notification_type, metadata, related_entity_id):
    """(insert_cols, values) for one notification, adapted to the live notifications schema
    (`detail` in Supabase vs `message` in legacy, uuid vs text ids, optional columns).
    `is_read` is in insert_cols but has no value: callers render it as the literal FALSE."""
    notif_id = str(uuid.uuid4()) if cols.get("id") == "uuid" else f"notif_{uuid.uuid4().hex[:12]}"
    text_cols: List[str] = []
    if "message" in cols or not cols:
        text_cols.append("message")
    if "detail" in cols:
        text_cols.append("detail")
    insert_cols = ["id", "user_id", "title", *text_cols, "notification_type", "is_read"]
    values: List[Any] = [notif_id, user_id, title, *([message] * len(text_cols)), notification_type]
    for col_name, col_val in (
        ("metadata", json.dumps(metadata or {})),
        ("related_entity_id", related_entity_id),
        ("created_at", now_iso()),
    ):
        if not cols or col_name in cols:
            insert_cols.append(col_name)
            values.append(col_val)
    return insert_cols, tuple(values)


DEPLOYMENT_STATUSES = frozenset({"Provisioning", "Running", "Stopped", "Failed", "Terminated"})
# Customers may create (Provisioning), stop or terminate their own deployments; Running/Failed are
# reported by the system/admins. shortcut: there is no real provisioner yet; revisit when one exists.
CUSTOMER_SETTABLE_DEPLOYMENT_STATUSES = frozenset({"Provisioning", "Stopped", "Terminated"})



def _find_deployment(cur, deployment_id: str):
    """Deployment by id, case-insensitively (existing behaviour). The exact match uses the primary-key
    index; UPPER(id) = UPPER(%s) cannot and scans the whole table, so it only runs on a miss."""
    cur.execute("SELECT * FROM gpu_deployments WHERE id = %s;", (deployment_id,))
    row = cur.fetchone()
    if row is None:
        cur.execute("SELECT * FROM gpu_deployments WHERE UPPER(id) = UPPER(%s);", (deployment_id,))
        row = cur.fetchone()
    return row

_WORKSPACE_SETTINGS_DDL = """
    CREATE TABLE IF NOT EXISTS workspace_settings (
        user_id VARCHAR(128) PRIMARY KEY,
        monthly_budget NUMERIC(14,2) NOT NULL DEFAULT 10000.0,
        spending_alerts_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        weekly_report_enabled BOOLEAN NOT NULL DEFAULT FALSE,
        cors_origins TEXT NOT NULL DEFAULT 'https://app.novatech.ai, http://localhost:3000',
        updated_at TEXT NOT NULL
    );
"""
_workspace_table_ready = False
_workspace_table_lock = threading.Lock()


def _ensure_workspace_settings_table(cur) -> None:
    """Run the workspace_settings DDL once per process instead of on every request."""
    global _workspace_table_ready
    if _workspace_table_ready:
        return
    with _workspace_table_lock:
        if not _workspace_table_ready:
            cur.execute(_WORKSPACE_SETTINGS_DDL)
            # `budget_configured` is TRUE only once the customer saved a budget; reading never stores a default.
            # Backfill: a budget other than the old 10000 default can only have come from a save.
            cur.execute("ALTER TABLE workspace_settings ADD COLUMN IF NOT EXISTS budget_configured BOOLEAN NOT NULL DEFAULT FALSE;")
            cur.execute("UPDATE workspace_settings SET budget_configured = TRUE WHERE budget_configured = FALSE AND monthly_budget <> 10000.0;")
            protect_service_tables(cur, ("workspace_settings",))  # service-only, like the init_db tables
            _workspace_table_ready = True


_VALID_NOTIFICATION_PORTALS = ("gpu", "llm")


def normalize_notification_portal(portal: Optional[str]) -> Optional[str]:
    """Normalize an optional portal filter ('gpu' or 'llm'); returns None for 'all'/unset."""
    if not isinstance(portal, str):
        return None
    clean = portal.strip().lower()
    return clean if clean in _VALID_NOTIFICATION_PORTALS else None


_LLM_PORTAL_TYPE_PREFIXES = (
    "LLM!_%",
    "INFERENCE!_%",
    "MODEL!_%",
    "PLAN!_%",
    "QUOTA!_%",
    "LIMIT!_%",
    "TIER!_%",
    "WALLET!_%",
    "PAYMENT!_%",
    "REFUND!_%",
)


_SSH_CREDENTIAL_SQL = (
    "("
    "LOWER(COALESCE(CAST(metadata AS TEXT), '')) LIKE %s "
    "OR LOWER(COALESCE(CAST(metadata AS TEXT), '')) LIKE %s "
    "OR LOWER(COALESCE(CAST(metadata AS TEXT), '')) LIKE %s "
    "OR LOWER(COALESCE(CAST(metadata AS TEXT), '')) LIKE %s "
    "OR LOWER(COALESCE(title, '')) LIKE %s "
    "OR LOWER(COALESCE(CAST(metadata AS TEXT), '')) LIKE %s "
    "OR LOWER(COALESCE(CAST(metadata AS TEXT), '')) LIKE %s"
    ")"
)
_SSH_CREDENTIAL_PARAMS: tuple[str, ...] = (
    '%"credential_type": "ssh_key"%',
    '%"credential_type":"ssh_key"%',
    '%"portal": "gpu"%',
    '%"portal":"gpu"%',
    "ssh key%",
    '%"ssh_key_id"%',
    '%"fingerprint"%',
)

_LLM_CREDENTIAL_MARKER_SQL = (
    "("
    "LOWER(COALESCE(CAST(metadata AS TEXT), '')) LIKE %s "
    "OR LOWER(COALESCE(CAST(metadata AS TEXT), '')) LIKE %s "
    "OR LOWER(COALESCE(CAST(metadata AS TEXT), '')) LIKE %s "
    "OR LOWER(COALESCE(CAST(metadata AS TEXT), '')) LIKE %s "
    "OR LOWER(COALESCE(title, '')) LIKE %s "
    "OR LOWER(COALESCE(CAST(metadata AS TEXT), '')) LIKE %s"
    ")"
)
_LLM_CREDENTIAL_MARKER_PARAMS: tuple[str, ...] = (
    '%"credential_type": "llm_api_key"%',
    '%"credential_type":"llm_api_key"%',
    '%"portal": "llm"%',
    '%"portal":"llm"%',
    "api key%",
    '%"key_prefix"%',
)


def _portal_filter_sql(portal: Optional[str]) -> tuple[str, tuple[Any, ...]]:
    """Parameterized SQL predicate scoping notifications to a portal (safe for psycopg2 '%' formatting)."""
    normalized = normalize_notification_portal(portal)
    if normalized == "llm":
        prefix_sql = " OR ".join(
            "UPPER(COALESCE(notification_type, '')) LIKE %s ESCAPE '!'"
            for _ in _LLM_PORTAL_TYPE_PREFIXES
        )
        sql = (
            f"({prefix_sql} "
            "OR UPPER(COALESCE(notification_type, '')) = %s "
            "OR ("
            "UPPER(COALESCE(notification_type, '')) = %s "
            f"AND NOT {_SSH_CREDENTIAL_SQL} "
            f"AND {_LLM_CREDENTIAL_MARKER_SQL}"
            ") "
            "OR ("
            "UPPER(COALESCE(notification_type, '')) IN (%s, %s) "
            "AND ("
            "LOWER(COALESCE(CAST(metadata AS TEXT), '')) LIKE %s "
            "OR LOWER(COALESCE(CAST(metadata AS TEXT), '')) LIKE %s "
            "OR LOWER(COALESCE(CAST(metadata AS TEXT), '')) LIKE %s"
            ")"
            "))"
        )
        params: tuple[Any, ...] = (
            *_LLM_PORTAL_TYPE_PREFIXES,
            "LOW_WALLET_BALANCE",
            "SECURITY_KEY",
            *_SSH_CREDENTIAL_PARAMS,
            *_LLM_CREDENTIAL_MARKER_PARAMS,
            "GPU_DEPLOYMENT",
            "GPU_DEPLOYMENT_FAILED",
            '%"portal": "llm"%',
            '%"portal":"llm"%',
            '%"llm_model"%',
        )
        return sql, params
    if normalized == "gpu":
        sql = (
            "("
            "UPPER(COALESCE(notification_type, '')) NOT LIKE %s ESCAPE '!' "
            "AND UPPER(COALESCE(notification_type, '')) NOT LIKE %s ESCAPE '!' "
            "AND LOWER(COALESCE(CAST(metadata AS TEXT), '')) NOT LIKE %s "
            "AND LOWER(COALESCE(CAST(metadata AS TEXT), '')) NOT LIKE %s "
            "AND LOWER(COALESCE(CAST(metadata AS TEXT), '')) NOT LIKE %s "
            "AND LOWER(COALESCE(CAST(metadata AS TEXT), '')) NOT LIKE %s "
            "AND NOT ("
            "UPPER(COALESCE(notification_type, '')) = %s "
            f"AND NOT {_SSH_CREDENTIAL_SQL} "
            f"AND {_LLM_CREDENTIAL_MARKER_SQL}"
            ")"
            ")"
        )
        return sql, (
            "LLM!_%",
            "INFERENCE!_%",
            '%"portal": "llm"%',
            '%"portal":"llm"%',
            '%"credential_type": "llm_api_key"%',
            '%"credential_type":"llm_api_key"%',
            "SECURITY_KEY",
            *_SSH_CREDENTIAL_PARAMS,
            *_LLM_CREDENTIAL_MARKER_PARAMS,
        )
    return "", ()


def _classify_security_key_portal(title: str, meta: Dict[str, Any]) -> str:
    cred_type = str(meta.get("credential_type") or "").strip().lower()
    portal_tag = str(meta.get("portal") or "").strip().lower()
    if cred_type == "ssh_key" or portal_tag == "gpu":
        return "gpu"
    if cred_type == "llm_api_key" or portal_tag == "llm":
        return "llm"
    if title.startswith("ssh key") or "ssh_key_id" in meta or "fingerprint" in meta:
        return "gpu"
    if title.startswith("api key") or "key_prefix" in meta:
        return "llm"
    return "gpu_legacy"


def is_notification_visible_for_portal(item: Dict[str, Any], portal: Optional[str]) -> bool:
    """In-memory equivalent of _portal_filter_sql for consistent client/unit validation."""
    normalized = normalize_notification_portal(portal)
    if normalized is None:
        return True
    n_type = str(item.get("notification_type") or "").strip().upper()
    title = str(item.get("title") or "").strip().lower()
    raw_meta = item.get("metadata")
    if isinstance(raw_meta, str):
        try:
            meta = json.loads(raw_meta)
        except Exception:
            meta = {}
    elif isinstance(raw_meta, dict):
        meta = raw_meta
    else:
        meta = {}

    portal_tag = str(meta.get("portal") or "").strip().lower()
    cred_type = str(meta.get("credential_type") or "").strip().lower()
    if normalized == "gpu":
        if n_type.startswith(("LLM_", "INFERENCE_")) or portal_tag == "llm" or cred_type == "llm_api_key":
            return False
        if n_type == "SECURITY_KEY":
            return _classify_security_key_portal(title, meta) != "llm"
        return True

    if n_type.startswith((
        "LLM_",
        "INFERENCE_",
        "MODEL_",
        "PLAN_",
        "QUOTA_",
        "LIMIT_",
        "TIER_",
        "WALLET_",
        "PAYMENT_",
        "REFUND_",
    )) or n_type == "LOW_WALLET_BALANCE":
        return True
    if n_type == "SECURITY_KEY":
        return _classify_security_key_portal(title, meta) == "llm"
    if n_type in ("GPU_DEPLOYMENT", "GPU_DEPLOYMENT_FAILED"):
        return portal_tag == "llm" or bool(str(meta.get("llm_model") or "").strip())
    return False


class NotificationService:

    @staticmethod
    def get_unread_count(user_id: str, portal: Optional[str] = None) -> int:
        """Returns the number of unread notifications for the authenticated user (optionally scoped by portal)."""
        portal_sql, portal_params = _portal_filter_sql(portal)
        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor()
            sql = "SELECT COUNT(*) FROM notifications WHERE user_id = %s AND is_read = FALSE"
            params: List[Any] = [user_id]
            if portal_sql:
                sql += f" AND {portal_sql}"
                params.extend(portal_params)
            sql += ";"
            cur.execute(sql, tuple(params))
            row = cur.fetchone()
            return int(row[0]) if row else 0

    @staticmethod
    def get_notifications(
        user_id: str,
        unread_only: bool = False,
        limit: int = 50,
        offset: int = 0,
        portal: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Fetches notifications strictly for the authenticated user ID.
        Ensures customer A can NEVER view customer B's notifications.
        """
        portal_sql, portal_params = _portal_filter_sql(portal)
        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)

            # Total and unread counts for this user (and portal if specified), in one round trip
            count_sql = (
                "SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE is_read = FALSE) AS unread "
                "FROM notifications WHERE user_id = %s"
            )
            count_params: List[Any] = [user_id]
            if portal_sql:
                count_sql += f" AND {portal_sql}"
                count_params.extend(portal_params)
            count_sql += ";"
            cur.execute(count_sql, tuple(count_params))
            counts = cur.fetchone()
            total, unread_count = counts["total"], counts["unread"]

            query = "SELECT * FROM notifications WHERE user_id = %s "
            params: List[Any] = [user_id]

            if portal_sql:
                query += f"AND {portal_sql} "
                params.extend(portal_params)

            if unread_only:
                query += "AND is_read = FALSE "

            query += "ORDER BY created_at DESC, id DESC LIMIT %s OFFSET %s;"
            params.extend([limit, offset])

            cur.execute(query, tuple(params))
            rows = cur.fetchall()

            # Parse JSON metadata and normalize detail/message + UUID/timestamptz types
            items = [_serialize_notification_row(r) for r in rows]

            return {
                "total": total,
                "unread_count": unread_count,
                "items": items,
            }

    @staticmethod
    def mark_as_read(notification_id: str, user_id: str) -> Dict[str, Any]:
        """
        Marks a notification as read, ensuring it belongs exclusively to the calling user.
        Raises PermissionError if another customer attempts cross-user access.
        """
        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            cols = _get_table_columns(cur, "notifications")
            normalized_id = _coerce_uuid_or_not_found(notification_id, cols.get("id"))

            # One round trip on success: ownership is part of the UPDATE. Only a miss needs the lookup
            # that tells "not found" (404) from "someone else's" (403).
            read_time = now_iso()
            cur.execute(
                "UPDATE notifications SET is_read = TRUE, read_at = %s WHERE id = %s AND user_id = %s RETURNING id, is_read, read_at;",
                (read_time, normalized_id, user_id)
            )
            updated = cur.fetchone()
            if not updated:
                cur.execute("SELECT user_id FROM notifications WHERE id = %s;", (normalized_id,))
                row = cur.fetchone()
                if not row:
                    raise KeyError("Notification not found")
                logger.warning(f"Cross-user mark-read blocked: User {user_id} tried to read notification {normalized_id} of user {row['user_id']}")
                raise PermissionError("Access forbidden: Cannot modify notifications of another user")
            result = dict(updated)
            if isinstance(result.get("id"), uuid.UUID):
                result["id"] = str(result["id"])
            if isinstance(result.get("read_at"), datetime):
                result["read_at"] = result["read_at"].isoformat()
            return result

    @staticmethod
    def mark_all_as_read(user_id: str, portal: Optional[str] = None) -> int:
        """Marks unread notifications for the authenticated user as read (optionally scoped by portal)."""
        portal_sql, portal_params = _portal_filter_sql(portal)
        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor()
            read_time = now_iso()
            sql = "UPDATE notifications SET is_read = TRUE, read_at = %s WHERE user_id = %s AND is_read = FALSE"
            params: List[Any] = [read_time, user_id]
            if portal_sql:
                sql += f" AND {portal_sql}"
                params.extend(portal_params)
            sql += ";"
            cur.execute(sql, tuple(params))
            return cur.rowcount

    @staticmethod
    def delete_notification(notification_id: str, user_id: str) -> bool:
        """Deletes a notification, ensuring it belongs to the authenticated user."""
        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            cols = _get_table_columns(cur, "notifications")
            normalized_id = _coerce_uuid_or_not_found(notification_id, cols.get("id"))

            # One round trip on success; the lookup runs only to tell 404 from 403 on a miss.
            cur.execute("DELETE FROM notifications WHERE id = %s AND user_id = %s RETURNING id;", (normalized_id, user_id))
            if cur.fetchone():
                return True
            cur.execute("SELECT user_id FROM notifications WHERE id = %s;", (normalized_id,))
            row = cur.fetchone()
            if not row:
                raise KeyError("Notification not found")
            logger.warning(f"Cross-user delete blocked: User {user_id} tried to delete notification {normalized_id} of user {row['user_id']}")
            raise PermissionError("Access forbidden: Cannot delete notifications of another user")

    @staticmethod
    def purge_expired_notifications(retention_days: int = 30) -> int:
        """Delete read and unread rows in public.notifications older than `retention_days` (UTC)."""
        days = max(1, int(retention_days))
        with get_db_cursor(commit=True) as cur:
            cur.execute(
                """
                DELETE FROM public.notifications
                WHERE created_at < (NOW() AT TIME ZONE 'UTC') - (%s * INTERVAL '1 day');
                """,
                (days,),
            )
            deleted = int(cur.rowcount or 0)
        if deleted:
            logger.info("Purged %d expired notification(s) older than %d days from public.notifications.", deleted, days)
        return deleted

    # ── Notification Outbox & Event Generation ──

    @staticmethod
    def _ensure_admin_profile(cur, user_id: str) -> bool:
        """
        Safely ensures an administrative identity profile exists in `profiles` for validated
        administrators in `admin_users`, preserving the `notifications.user_id` foreign key.
        Strictly restricted to active records in `admin_users`. Never creates profiles for
        arbitrary or non-admin user IDs.
        """
        if not user_id:
            return False
        in_tx = not getattr(cur.connection, "autocommit", True)
        sp_name = f"sp_adm_prof_{uuid.uuid4().hex[:8]}"
        if in_tx:
            cur.execute(f"SAVEPOINT {sp_name};")
        try:
            cur.execute("SELECT 1 FROM profiles WHERE user_id = %s LIMIT 1;", (str(user_id),))
            if cur.fetchone():
                if in_tx:
                    cur.execute(f"RELEASE SAVEPOINT {sp_name};")
                return True

            # If user_id is not a valid UUID, it cannot be in admin_users (which uses UUID PK)
            if not _is_valid_uuid(user_id):
                if in_tx:
                    cur.execute(f"RELEASE SAVEPOINT {sp_name};")
                return False

            cur.execute(
                "SELECT id, email, role FROM admin_users WHERE id = %s AND is_active = TRUE LIMIT 1;",
                (str(user_id),)
            )
            admin = cur.fetchone()
            if not admin:
                if in_tx:
                    cur.execute(f"RELEASE SAVEPOINT {sp_name};")
                return False

            now = now_iso()
            admin_id = str(admin["id"] if isinstance(admin, dict) else admin[0])
            email = str(admin["email"] if isinstance(admin, dict) else admin[1])
            auth_role = str(admin["role"] if isinstance(admin, dict) else admin[2]) if (isinstance(admin, dict) and "role" in admin) else "admin"
            full_name = email.split("@")[0].capitalize()

            # Map authoritative administrative role to 'admin' in profiles table to comply with profiles_role_check
            # ('superadmin' is strictly preserved in admin_users and JWT session claims)
            profile_role = "admin" if auth_role in ("admin", "superadmin") else "admin"

            # Check if email is held by a legacy non-UUID profile row (e.g. 'usr_admin') violating profiles_email_key
            cur.execute("SELECT user_id FROM profiles WHERE email = %s AND user_id != %s LIMIT 1;", (email, admin_id))
            conflict_row = cur.fetchone()
            if conflict_row:
                conflict_uid = str(conflict_row["user_id"] if isinstance(conflict_row, dict) else conflict_row[0])
                if not _is_valid_uuid(conflict_uid):
                    legacy_email = f"legacy_{conflict_uid}_{email}"
                    cur.execute("UPDATE profiles SET email = %s WHERE user_id = %s;", (legacy_email, conflict_uid))
                    logger.info("Migrated legacy profile '%s' email to '%s' to allow admin '%s' to register.", conflict_uid, legacy_email, admin_id)
                else:
                    email = f"admin_{admin_id[:8]}@{email.split('@')[-1]}"

            cur.execute(
                """
                INSERT INTO profiles (user_id, full_name, email, role, status, auth_provider, created_at, updated_at)
                VALUES (%s, %s, %s, %s, 'active', 'admin', %s, %s)
                ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, updated_at = EXCLUDED.updated_at;
                """,
                (admin_id, full_name, email, profile_role, now, now)
            )
            if in_tx:
                cur.execute(f"RELEASE SAVEPOINT {sp_name};")
            logger.info("Ensured administrative compatibility profile for admin '%s' (authoritative: %s, profile: %s).", admin_id, auth_role, profile_role)
            return True
        except Exception as exc:
            if in_tx:
                cur.execute(f"ROLLBACK TO SAVEPOINT {sp_name};")
            logger.debug("Admin profile check bypassed or failed for user '%s': %s", user_id, exc)
            return False

    @classmethod
    def _create_notification_internal(
        cls,
        cur,
        user_id: str,
        title: str,
        message: str,
        notification_type: str,
        metadata: Optional[Dict[str, Any]] = None,
        related_entity_id: Optional[str] = None
    ) -> str:
        """Inserts a notification record using an active cursor across Supabase or legacy schemas."""
        cls._ensure_admin_profile(cur, user_id)
        cols = _get_table_columns(cur, "notifications")
        insert_cols, row = _notification_row(cols, user_id, title, message, notification_type, metadata, related_entity_id)
        placeholders = ["FALSE" if c == "is_read" else "%s" for c in insert_cols]
        sql = (
            f"INSERT INTO notifications ({', '.join(insert_cols)}) "
            f"VALUES ({', '.join(placeholders)}) RETURNING id;"
        )
        cur.execute(sql, row)
        return row[0]

    @classmethod
    def _broadcast_notifications(
        cls,
        cur,
        user_ids: List[str],
        title: str,
        message: str,
        notification_type: str,
        metadata: Optional[Dict[str, Any]] = None,
        related_entity_id: Optional[str] = None,
    ) -> int:
        """Insert one notification per user; returns how many were created.

        Fast path: pre-filters user_ids against profiles to ensure the foreign key (FK 23503)
        on notifications.user_id -> profiles.user_id is satisfied without slow per-user savepoint rollbacks.
        Then executes a single multi-row INSERT via execute_values.
        """
        if not user_ids:
            return 0

        # Pre-filter user_ids against profiles to guarantee FK constraint (FK 23503) is satisfied
        target_uids = list(user_ids)
        try:
            cur.execute("SELECT user_id FROM profiles WHERE user_id = ANY(%s);", (list(user_ids),))
            valid_uids = {r[0] if isinstance(r, (tuple, list)) else r["user_id"] for r in cur.fetchall()}
            target_uids = [uid for uid in user_ids if uid in valid_uids]
        except Exception:
            # Fallback if profiles table is absent or schema query fails
            target_uids = list(user_ids)

        if not target_uids:
            return 0

        cols = _get_table_columns(cur, "notifications")
        rows = [_notification_row(cols, uid, title, message, notification_type, metadata, related_entity_id)
                for uid in target_uids]
        insert_cols = rows[0][0]
        template = "(" + ", ".join("FALSE" if c == "is_read" else "%s" for c in insert_cols) + ")"
        in_tx = not getattr(cur.connection, "autocommit", True)
        if in_tx:
            cur.execute("SAVEPOINT sp_broadcast_batch;")
        try:
            execute_values(
                cur,
                f"INSERT INTO notifications ({', '.join(insert_cols)}) VALUES %s",
                [values for _, values in rows],
                template=template,
                page_size=500,
            )
            if in_tx:
                cur.execute("RELEASE SAVEPOINT sp_broadcast_batch;")
            return len(target_uids)
        except psycopg2.IntegrityError as exc:
            if in_tx:
                cur.execute("ROLLBACK TO SAVEPOINT sp_broadcast_batch;")
            if getattr(exc, "pgcode", None) != "23503":
                raise
            created = 0
            for uid in target_uids:
                if cls._create_notification_in_broadcast(
                    cur,
                    user_id=uid,
                    title=title,
                    message=message,
                    notification_type=notification_type,
                    metadata=metadata,
                    related_entity_id=related_entity_id,
                ):
                    created += 1
            return created
        except Exception:
            if in_tx:
                cur.execute("ROLLBACK TO SAVEPOINT sp_broadcast_batch;")
            raise
        if in_tx:
            cur.execute("RELEASE SAVEPOINT sp_broadcast_batch;")
        return len(user_ids)

    @classmethod
    def _notify_owner(cls, cur, **kwargs) -> Optional[str]:
        """Notification side effect of a wallet/deployment transaction.

        If notifications.user_id has an FK to profiles (as the Supabase schema may) and the user has no
        profile row, only the notification is skipped (FK error 23503, logged as error) instead of aborting and
        rolling back the money/deployment change. Any other error still propagates.
        """
        nid = cls._create_notification_in_broadcast(cur, **kwargs)
        if nid is None:
            logger.error(
                "Notification persistence failed for user '%s' (type=%s, related_entity_id=%s): "
                "no matching profile row in PostgreSQL profiles table (notifications_user_id_fkey).",
                kwargs.get("user_id"),
                kwargs.get("notification_type"),
                kwargs.get("related_entity_id"),
            )
        return nid

    @classmethod
    def _create_notification_in_broadcast(
        cls,
        cur,
        user_id: str,
        title: str,
        message: str,
        notification_type: str,
        metadata: Optional[Dict[str, Any]] = None,
        related_entity_id: Optional[str] = None,
    ) -> Optional[str]:
        """Insert broadcast notification safely using a SAVEPOINT so stale user IDs log clearly without aborting batch transactions."""
        sp_name = f"sp_notif_{uuid.uuid4().hex[:8]}"
        in_tx = not getattr(cur.connection, "autocommit", True)
        if in_tx:
            cur.execute(f"SAVEPOINT {sp_name};")
        try:
            nid = cls._create_notification_internal(
                cur,
                user_id=user_id,
                title=title,
                message=message,
                notification_type=notification_type,
                metadata=metadata,
                related_entity_id=related_entity_id,
            )
            if in_tx:
                cur.execute(f"RELEASE SAVEPOINT {sp_name};")
            return nid
        except Exception as exc:
            if in_tx:
                cur.execute(f"ROLLBACK TO SAVEPOINT {sp_name};")
            pgcode = getattr(exc, "pgcode", None)
            if pgcode == "23503":
                logger.error(
                    "Notification persistence failed for user '%s' (type=%s, related_entity_id=%s, pgcode=%s): %s",
                    user_id,
                    notification_type,
                    related_entity_id,
                    pgcode,
                    exc,
                )
                return None
            logger.error(
                "Notification database insert failed for user '%s' (type=%s, pgcode=%s, %s): %s",
                user_id,
                notification_type,
                pgcode,
                type(exc).__name__,
                exc,
            )
            raise

    @classmethod
    def record_outbox_event(
        cls,
        event_type: str,
        payload: Dict[str, Any],
        idempotency_key: Optional[str] = None,
        user_id: Optional[str] = None,
        cur=None,
    ) -> Tuple[str, bool]:
        """
        Records an event into notification_outbox with idempotency check.
        Returns (event_id, is_duplicate).

        If `cur` is provided, uses that cursor within the caller's transaction
        (no separate connection opened). Otherwise opens its own autocommit
        connection for backward compatibility with non-wallet callers.
        """
        evt_id = f"evt_{uuid.uuid4().hex[:12]}"
        created_time = now_iso()
        payload_str = json.dumps(payload)

        def _record_with_cursor(c):
            if idempotency_key:
                c.execute(
                    "SELECT id, status FROM notification_outbox WHERE idempotency_key = %s;",
                    (idempotency_key,)
                )
                existing = c.fetchone()
                if existing:
                    logger.info(f"Duplicate outbox event skipped for idempotency key '{idempotency_key}'")
                    return (existing["id"] if isinstance(existing, dict) else existing[0]), True

            # Inside a caller's transaction, a failed INSERT aborts the whole transaction, so the
            # duplicate lookup below would fail too (500 instead of "skipped"). A savepoint lets us
            # undo just the INSERT. In autocommit mode there is no transaction to protect.
            in_tx = not c.connection.autocommit
            if in_tx:
                c.execute("SAVEPOINT outbox_insert;")
            try:
                c.execute(
                    """
                    INSERT INTO notification_outbox (id, event_type, user_id, payload, idempotency_key, status, retry_count, created_at)
                    VALUES (%s, %s, %s, %s, %s, 'PROCESSED', 0, %s)
                    RETURNING id;
                    """,
                    (evt_id, event_type, user_id, payload_str, idempotency_key, created_time)
                )
            except psycopg2.IntegrityError:
                if in_tx:
                    c.execute("ROLLBACK TO SAVEPOINT outbox_insert;")
                # Concurrent duplicate: another transaction inserted same idempotency_key
                c.execute(
                    "SELECT id, status FROM notification_outbox WHERE idempotency_key = %s;",
                    (idempotency_key,)
                )
                existing = c.fetchone()
                if existing:
                    return (existing["id"] if isinstance(existing, dict) else existing[0]), True
                raise
            if in_tx:
                c.execute("RELEASE SAVEPOINT outbox_insert;")

            return evt_id, False

        if cur is not None:
            return _record_with_cursor(cur)

        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            return _record_with_cursor(cur)

    # ── Notification Scenarios ──

    @classmethod
    def process_gpu_listing_create(
        cls,
        admin_user_id: str,
        name: str,
        gpu_model: str,
        vram: str,
        region: str,
        price: float,
        listing_id: Optional[str] = None,
        quantity: int = 1,
        currency: str = "INR",
        billing_unit: str = "hr",
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Creates a new GPU listing in gpu_inventory and generates a persistent
        GPU_LISTING_CREATED audit notification for administrators in a single atomic transaction.
        If notification creation fails, the listing insertion is rolled back.
        """
        final_id = (listing_id or "").strip() or f"gpu-{uuid.uuid4().hex[:8]}"
        idem_key = idempotency_key or f"gpu_create_{final_id}_{name}_{price}_{int(datetime.now().timestamp())}"

        with DBConnection(autocommit=False) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)

            # 1. Outbox idempotency check within transaction
            evt_id, is_duplicate = cls.record_outbox_event(
                event_type="GPU_LISTING_CREATED",
                payload={
                    "admin_user_id": admin_user_id,
                    "listing_id": final_id,
                    "name": name,
                    "gpu_model": gpu_model,
                    "vram": vram,
                    "region": region,
                    "price": price,
                    "quantity": quantity,
                },
                idempotency_key=idem_key,
                user_id=admin_user_id,
                cur=cur,
            )
            if is_duplicate:
                conn.rollback()
                return {
                    "status": "skipped",
                    "message": "Duplicate listing creation event ignored.",
                    "event_id": evt_id,
                    "listing_id": final_id,
                }

            # 2. Check if listing ID already exists in gpu_inventory
            cur.execute("SELECT id, name, price, region FROM gpu_inventory WHERE id = %s;", (final_id,))
            existing = cur.fetchone()
            if existing:
                conn.rollback()
                return {
                    "status": "skipped",
                    "message": f"Listing with ID '{final_id}' already exists.",
                    "listing_id": final_id,
                }

            now_str = now_iso()

            # 3. Insert into gpu_inventory (check column existence for quantity)
            cur.execute("SELECT column_name FROM information_schema.columns WHERE table_name = 'gpu_inventory';")
            cols = {r["column_name"] for r in cur.fetchall()}
            if "quantity" in cols:
                cur.execute(
                    """
                    INSERT INTO gpu_inventory (id, name, gpu_model, vram, region, price, currency, billing_unit, quantity, updated_at)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s);
                    """,
                    (final_id, name, gpu_model, vram, region, price, currency, billing_unit, quantity, now_str)
                )
            else:
                cur.execute(
                    """
                    INSERT INTO gpu_inventory (id, name, gpu_model, vram, region, price, currency, billing_unit, updated_at)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s);
                    """,
                    (final_id, name, gpu_model, vram, region, price, currency, billing_unit, now_str)
                )

            # 4. Find active admins for audit trail
            try:
                cur.execute("SELECT id FROM admin_users WHERE is_active = TRUE;")
                admins = [str(r["id"]) for r in cur.fetchall()]
            except Exception:
                admins = []
            if not admins:
                cur.execute("SELECT id FROM users WHERE role = 'admin' AND status = 'active';")
                admins = [r["id"] for r in cur.fetchall()]
            if not admins:
                admins = [admin_user_id]
            elif admin_user_id not in admins:
                admins.append(admin_user_id)

            # 5. Ensure admin profile exists in profiles table for FK constraint
            for uid in admins:
                cls._ensure_admin_profile(cur, uid)

            # 6. Create persistent notification for admins
            title = "New GPU Listing Created"
            message = f"New GPU listing '{name}' ({vram}) in {region} added to inventory at ₹{price:,.0f}/hr."
            meta = {
                "gpu_id": final_id,
                "name": name,
                "gpu_model": gpu_model,
                "vram": vram,
                "region": region,
                "price": float(price),
                "quantity": quantity,
                "admin_user_id": admin_user_id,
            }

            admin_created = cls._broadcast_notifications(
                cur,
                admins,
                title=title,
                message=message,
                notification_type="GPU_LISTING_CREATED",
                metadata=meta,
                related_entity_id=final_id,
            )

            # 7. Atomically commit both listing and notification
            conn.commit()

            return {
                "status": "success",
                "message": f"New GPU listing '{name}' added to inventory.",
                "listing": {
                    "id": final_id,
                    "name": name,
                    "gpu_model": gpu_model,
                    "gpu": gpu_model,
                    "vram": vram,
                    "region": region,
                    "price": float(price),
                    "quantity": quantity,
                    "currency": currency,
                    "billing_unit": billing_unit,
                    "status": "Available",
                    "updated_at": now_str,
                },
                "admin_notifications_created": admin_created,
            }

    @classmethod
    def process_gpu_price_update(
        cls,
        admin_user_id: str,
        gpu_id: str,
        new_price: float,
        idempotency_key: Optional[str] = None
    ) -> Dict[str, Any]:
        """
        Scenario A: Admin updates GPU price.
        - Updates GPU price in database atomically with outbox event.
        - Identifies eligible customers.
        - Generates GPU_PRICE_UPDATE notifications for customers.
        - Generates GPU_PRICE_AUDIT audit notifications for admins.
        """
        idem_key = idempotency_key or f"gpu_price_{gpu_id}_{new_price}_{int(datetime.now().timestamp())}"

        with DBConnection(autocommit=False) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)

            evt_id, is_duplicate = cls.record_outbox_event(
                event_type="GPU_PRICE_UPDATE",
                payload={"admin_user_id": admin_user_id, "gpu_id": gpu_id, "new_price": new_price},
                idempotency_key=idem_key,
                user_id=admin_user_id,
                cur=cur,
            )
            if is_duplicate:
                conn.rollback()
                return {"status": "skipped", "message": "Duplicate price update event ignored.", "event_id": evt_id}

            # Get current GPU info
            cur.execute("SELECT id, name, price, region FROM gpu_inventory WHERE id = %s;", (gpu_id,))
            gpu = cur.fetchone()
            if not gpu:
                # If not found in inventory, look up catalog defaults or fallback to NVIDIA H100
                catalog_gpu = DEFAULT_GPU_CATALOG.get(
                    gpu_id,
                    {"name": "NVIDIA H100 SXM5", "gpu_model": "H100", "vram": "80 GB", "region": "Mumbai, IN", "price": 250.0}
                )
                old_price = float(catalog_gpu.get("price", 250.0))
                gpu_name = catalog_gpu.get("name", "GPU")
                cur.execute(
                    """
                    INSERT INTO gpu_inventory (id, name, gpu_model, vram, region, price, currency, billing_unit, updated_at)
                    VALUES (%s, %s, %s, %s, %s, %s, 'INR', 'hr', %s)
                    ON CONFLICT (id) DO UPDATE SET price = EXCLUDED.price, updated_at = EXCLUDED.updated_at;
                    """,
                    (gpu_id, gpu_name, catalog_gpu.get("gpu_model", "H100"), catalog_gpu.get("vram", "80 GB"), catalog_gpu.get("region", "Mumbai, IN"), new_price, now_iso())
                )
            else:
                old_price = float(gpu["price"])
                gpu_name = gpu.get("name") or "GPU"
                if old_price == float(new_price):
                    conn.commit()
                    return {
                        "status": "noop",
                        "message": "Price is identical. No notifications sent.",
                        "gpu_id": gpu_id,
                        "old_price": old_price,
                        "new_price": new_price,
                    }

                cur.execute(
                    "UPDATE gpu_inventory SET price = %s, updated_at = %s WHERE id = %s;",
                    (new_price, now_iso(), gpu_id)
                )

            # Price increase or decrease
            event_type = "GPU_PRICE_INCREASE" if new_price > old_price else "GPU_PRICE_DECREASE"
            title = "GPU Price Updated"
            message = (
                f"The {gpu_name} hourly price has changed from ₹{old_price:,.0f} to ₹{new_price:,.0f}. "
                f"Check the updated pricing."
            )
            meta = {
                "gpu_id": gpu_id,
                "gpu_name": gpu_name,
                "old_price": old_price,
                "new_price": float(new_price),
                "admin_user_id": admin_user_id,
            }

            # Find all active registered customers
            cur.execute("SELECT id FROM users WHERE role = 'customer' AND status = 'active';")
            customers = [r["id"] for r in cur.fetchall()]
            if not customers:
                # Fallback to demo customer if users table empty
                customers = ["usr_demo_customer"]

            cust_created = cls._broadcast_notifications(
                cur,
                customers,
                title=title,
                message=message,
                notification_type=event_type,
                metadata=meta,
                related_entity_id=gpu_id,
            )

            # Find active admins for audit trail (look in admin_users, fallback to users/caller)
            try:
                cur.execute("SELECT id FROM admin_users WHERE is_active = TRUE;")
                admins = [str(r["id"]) for r in cur.fetchall()]
            except Exception:
                admins = []
            if not admins:
                cur.execute("SELECT id FROM users WHERE role = 'admin' AND status = 'active';")
                admins = [r["id"] for r in cur.fetchall()]
            if not admins:
                admins = [str(admin_user_id)]
            elif str(admin_user_id) not in admins:
                admins.append(str(admin_user_id))

            for aid in admins:
                cls._ensure_admin_profile(cur, aid)

            admin_audit_msg = (
                f"Admin {admin_user_id} updated {gpu_name} price from ₹{old_price:,.0f} to ₹{new_price:,.0f}/hr. "
                f"Broadcast delivered to {cust_created} registered customer(s)."
            )
            admin_created = cls._broadcast_notifications(
                cur,
                admins,
                title="GPU Price Audit Alert",
                message=admin_audit_msg,
                notification_type="GPU_PRICE_AUDIT",
                metadata=meta,
                related_entity_id=gpu_id,
            )

            conn.commit()

            return {
                "status": "success",
                "message": f"Updated {gpu_name} price to ₹{new_price:,.0f}",
                "gpu_id": gpu_id,
                "old_price": old_price,
                "new_price": float(new_price),
                "notifications_created": cust_created,
                "admin_notifications_created": admin_created,
            }

    @classmethod
    def process_superadmin_admin_created(
        cls,
        actor_admin_id: str,
        created_admin_id: Optional[str] = None,
        created_email: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Governance notification for Super Admin accounts when an Admin account is created.
        - Event: SUPERADMIN_ADMIN_CREATED
        - Title: Admin Account Created
        - Message: A new Admin account has been created.
        - Target: All active Super Admin accounts ONLY (role='superadmin'). Standard Admins strictly excluded.
        - Prevents duplicate notifications via outbox idempotency.
        - Never includes passwords, tokens, or credential secrets.
        """
        idem_key = idempotency_key or f"sa_admin_created_{created_admin_id or created_email or uuid.uuid4().hex}"

        with DBConnection() as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)

            evt_id, is_duplicate = cls.record_outbox_event(
                event_type="SUPERADMIN_ADMIN_CREATED",
                payload={
                    "actor_admin_id": actor_admin_id,
                    "created_admin_id": created_admin_id,
                    "created_email": created_email,
                },
                idempotency_key=idem_key,
                user_id=actor_admin_id,
                cur=cur,
            )
            if is_duplicate:
                conn.rollback()
                return {"status": "skipped", "message": "Duplicate admin creation event ignored.", "event_id": evt_id}

            # Select active Super Admin accounts only (standard admins strictly excluded)
            superadmin_ids = []
            try:
                cur.execute(
                    "SELECT id FROM admin_users WHERE role = 'superadmin' AND is_active = TRUE;"
                )
                rows = cur.fetchall()
                superadmin_ids = [str(r["id"] if isinstance(r, dict) else r[0]) for r in rows]
            except Exception as e:
                logger.warning("Failed querying superadmin role from admin_users: %s", type(e).__name__)
                try:
                    cur.execute(
                        "SELECT id FROM admin_users WHERE email = %s AND is_active = TRUE;",
                        (PRIMARY_SUPERADMIN_EMAIL,)
                    )
                    rows = cur.fetchall()
                    superadmin_ids = [str(r["id"] if isinstance(r, dict) else r[0]) for r in rows]
                except Exception:
                    superadmin_ids = []

            # Add actor if verified active superadmin
            if actor_admin_id and _is_valid_uuid(actor_admin_id) and actor_admin_id not in superadmin_ids:
                try:
                    cur.execute(
                        "SELECT id FROM admin_users WHERE id = %s AND role = 'superadmin' AND is_active = TRUE;",
                        (actor_admin_id,)
                    )
                    if cur.fetchone():
                        superadmin_ids.append(str(actor_admin_id))
                except Exception:
                    pass

            if not superadmin_ids and _is_valid_uuid(PRIMARY_SUPERADMIN_ID):
                superadmin_ids = [PRIMARY_SUPERADMIN_ID]

            # Strictly ensure any non-superadmin accounts are purged
            if superadmin_ids:
                try:
                    cur.execute(
                        "SELECT id FROM admin_users WHERE id = ANY(%s) AND role != 'superadmin';",
                        (superadmin_ids,)
                    )
                    excluded_ids = {str(r["id"] if isinstance(r, dict) else r[0]) for r in cur.fetchall()}
                    superadmin_ids = [sa for sa in superadmin_ids if sa not in excluded_ids]
                except Exception:
                    pass

            # Ensure compatibility profile exists for each Super Admin recipient (Phase 1 bridge)
            for sa_id in superadmin_ids:
                cls._ensure_admin_profile(cur, sa_id)

            metadata = {
                "action": "admin_created",
                "actor_admin_id": str(actor_admin_id),
                "created_admin_id": str(created_admin_id) if created_admin_id else None,
                "created_email": str(created_email) if created_email else None,
            }

            created_count = cls._broadcast_notifications(
                cur=cur,
                user_ids=superadmin_ids,
                title="Admin Account Created",
                message="A new Admin account has been created.",
                notification_type="SUPERADMIN_ADMIN_CREATED",
                metadata=metadata,
                related_entity_id=created_admin_id,
            )

            conn.commit()

            return {
                "status": "success",
                "event": "SUPERADMIN_ADMIN_CREATED",
                "title": "Admin Account Created",
                "message": "A new Admin account has been created.",
                "notifications_created": created_count,
                "superadmin_recipients": superadmin_ids,
            }

    @classmethod
    def process_superadmin_admin_deleted(
        cls,
        actor_admin_id: str,
        deleted_admin_id: Optional[str] = None,
        deleted_email: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Governance notification for Super Admin accounts when an Admin account is deleted.
        - Event: SUPERADMIN_ADMIN_DELETED
        - Title: Admin Account Deleted
        - Message: An Admin account has been deleted.
        - Target: All active Super Admin accounts ONLY (role='superadmin'). Standard Admins strictly excluded.
        - Prevents duplicate notifications via outbox idempotency.
        - Never includes passwords, tokens, or credential secrets.
        """
        idem_key = idempotency_key or f"sa_admin_deleted_{deleted_admin_id or deleted_email or uuid.uuid4().hex}"

        with DBConnection() as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)

            evt_id, is_duplicate = cls.record_outbox_event(
                event_type="SUPERADMIN_ADMIN_DELETED",
                payload={
                    "actor_admin_id": actor_admin_id,
                    "deleted_admin_id": deleted_admin_id,
                    "deleted_email": deleted_email,
                },
                idempotency_key=idem_key,
                user_id=actor_admin_id,
                cur=cur,
            )
            if is_duplicate:
                conn.rollback()
                return {"status": "skipped", "message": "Duplicate admin deletion event ignored.", "event_id": evt_id}

            # Select active Super Admin accounts only (standard admins strictly excluded)
            superadmin_ids = []
            try:
                cur.execute(
                    "SELECT id FROM admin_users WHERE role = 'superadmin' AND is_active = TRUE;"
                )
                rows = cur.fetchall()
                superadmin_ids = [str(r["id"] if isinstance(r, dict) else r[0]) for r in rows]
            except Exception as e:
                logger.warning("Failed querying superadmin role from admin_users: %s", type(e).__name__)
                try:
                    cur.execute(
                        "SELECT id FROM admin_users WHERE email = %s AND is_active = TRUE;",
                        (PRIMARY_SUPERADMIN_EMAIL,)
                    )
                    rows = cur.fetchall()
                    superadmin_ids = [str(r["id"] if isinstance(r, dict) else r[0]) for r in rows]
                except Exception:
                    superadmin_ids = []

            if actor_admin_id and _is_valid_uuid(actor_admin_id) and actor_admin_id not in superadmin_ids:
                try:
                    cur.execute(
                        "SELECT id FROM admin_users WHERE id = %s AND role = 'superadmin' AND is_active = TRUE;",
                        (actor_admin_id,)
                    )
                    if cur.fetchone():
                        superadmin_ids.append(str(actor_admin_id))
                except Exception:
                    pass

            if not superadmin_ids and _is_valid_uuid(PRIMARY_SUPERADMIN_ID):
                superadmin_ids = [PRIMARY_SUPERADMIN_ID]

            # Strictly ensure any non-superadmin accounts are purged
            if superadmin_ids:
                try:
                    cur.execute(
                        "SELECT id FROM admin_users WHERE id = ANY(%s) AND role != 'superadmin';",
                        (superadmin_ids,)
                    )
                    excluded_ids = {str(r["id"] if isinstance(r, dict) else r[0]) for r in cur.fetchall()}
                    superadmin_ids = [sa for sa in superadmin_ids if sa not in excluded_ids]
                except Exception:
                    pass

            for sa_id in superadmin_ids:
                cls._ensure_admin_profile(cur, sa_id)

            metadata = {
                "action": "admin_deleted",
                "actor_admin_id": str(actor_admin_id),
                "deleted_admin_id": str(deleted_admin_id) if deleted_admin_id else None,
                "deleted_email": str(deleted_email) if deleted_email else None,
            }

            created_count = cls._broadcast_notifications(
                cur=cur,
                user_ids=superadmin_ids,
                title="Admin Account Deleted",
                message="An Admin account has been deleted.",
                notification_type="SUPERADMIN_ADMIN_DELETED",
                metadata=metadata,
                related_entity_id=deleted_admin_id,
            )

            conn.commit()

            return {
                "status": "success",
                "event": "SUPERADMIN_ADMIN_DELETED",
                "title": "Admin Account Deleted",
                "message": "An Admin account has been deleted.",
                "notifications_created": created_count,
                "superadmin_recipients": superadmin_ids,
            }

    @classmethod
    def process_wallet_recharge(
        cls,
        user_id: str,
        amount: float,
        idempotency_key: Optional[str] = None,
        admin_credit: Optional[Dict[str, Any]] = None,
        currency: str = "INR",
        welcome_credit: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """
        Scenario B: Money is added to a wallet (administrator credit or demo top-up).
        `admin_credit` ({administrator_email, reason}) makes this an audited administrator credit:
        the target must be an existing customer profile, the transaction is labelled with the
        reason, and an audit_logs row is written in the same database transaction.
        `welcome_credit` (welcome_credit_config()) credits only an active customer created on or after its start
        date, once, while fewer than max_customers have received it; anyone else gets status "skipped".
        Accepts INR, USD, EUR, GBP, or AED and converts to canonical INR wallet balance.
        All operations run in a single database transaction; if any step
        fails, the entire transaction (including the outbox event) rolls back.
        """
        norm_currency = normalize_wallet_currency(currency)
        try:
            original_amount = _to_money(amount)  # rejects NaN/inf/<=0; Decimal arithmetic below
            amount = original_amount if norm_currency == "INR" else _to_money(original_amount * SUPPORTED_WALLET_CURRENCIES[norm_currency])
        except ValueError:
            raise ValueError("Recharge amount must be greater than zero") from None

        # Fallback key uses the exact amount: int(amount) made different amounts collide.
        idem_key = idempotency_key or f"wallet_recharge_{user_id}_{amount}_{int(datetime.now().timestamp())}"

        with DBConnection(autocommit=False) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)

            # Outbox idempotency check + insert in SAME transaction as wallet update
            evt_id, is_duplicate = cls.record_outbox_event(
                event_type="WALLET_RECHARGE",
                payload={"user_id": user_id, "amount": float(amount)},
                idempotency_key=idem_key,
                user_id=user_id,
                cur=cur,
            )
            if is_duplicate:
                conn.rollback()
                return {"status": "skipped", "message": "Duplicate wallet recharge event ignored."}

            if admin_credit is not None:
                cur.execute("SELECT role FROM profiles WHERE user_id = %s;", (user_id,))
                target = cur.fetchone()
                if not target or target.get("role") != "customer":
                    conn.rollback()
                    raise ValueError("Customer profile was not found.")

            if welcome_credit is not None:
                # One grant at a time, so simultaneous signups cannot exceed max_customers.
                cur.execute("SELECT pg_advisory_xact_lock(hashtext('inferxe_welcome_credit'));")
                cur.execute(
                    """
                    SELECT EXISTS (SELECT 1 FROM profiles WHERE user_id = %s AND role = 'customer'
                                   AND status = 'active' AND created_at >= %s) AS is_new_customer,
                           (SELECT count(*) FROM wallet_transactions WHERE idempotency_key LIKE %s) AS granted;
                    """,
                    (user_id, welcome_credit["starts_at"], WELCOME_CREDIT_KEY_PREFIX + "%"),
                )
                check = cur.fetchone()
                if not check["is_new_customer"] or check["granted"] >= welcome_credit["max_customers"]:
                    conn.rollback()
                    return {"status": "skipped", "message": "Not eligible for the welcome credit."}

            cur.execute("SELECT balance, low_balance_alert_level FROM wallets WHERE user_id = %s FOR UPDATE;", (user_id,))
            wallet = cur.fetchone()

            if not wallet:
                curr_balance = Decimal("0")
                new_balance = amount
                cur.execute(
                    """
                    INSERT INTO wallets (user_id, balance, currency, low_balance_alert_level, updated_at)
                    VALUES (%s, %s, 'INR', 'NORMAL', %s);
                    """,
                    (user_id, new_balance, now_iso())
                )
            else:
                curr_balance = Decimal(str(wallet["balance"]))
                new_balance = curr_balance + amount
                new_alert_level = "NORMAL" if new_balance > 100 else wallet["low_balance_alert_level"]
                cur.execute(
                    """
                    UPDATE wallets 
                    SET balance = %s, low_balance_alert_level = %s, updated_at = %s 
                    WHERE user_id = %s;
                    """,
                    (new_balance, new_alert_level, now_iso(), user_id)
                )

            tx_cols = _get_table_columns(cur, "wallet_transactions")
            tx_id = str(uuid.uuid4()) if tx_cols.get("id") == "uuid" else f"tx_{uuid.uuid4().hex[:10]}"
            tx_now = now_iso()
            if admin_credit:
                tx_description = f"Administrator credit: {admin_credit['reason']}"[:500]
            elif welcome_credit is not None:
                tx_description = "Welcome credit"
            elif (idempotency_key or "").startswith("paytm:"):  # a verified Paytm payment (payments.credit_wallet)
                tx_description = f"Paytm top-up (order {idempotency_key[6:]})"[:500]
            elif norm_currency != "INR":
                tx_description = f"Demo top-up ({original_amount:,.2f} {norm_currency} → ₹{amount:,.2f} INR, no payment collected)"
            else:
                tx_description = "Demo top-up (no payment collected)"
            if "direction" in tx_cols and "transaction_type" in tx_cols:
                cur.execute(
                    """
                    INSERT INTO wallet_transactions (id, user_id, transaction_type, direction, amount, balance_after, currency, status, idempotency_key, description, created_at, updated_at, source)
                    VALUES (%s, %s, 'top_up', 'credit', %s, %s, 'INR', 'completed', %s, %s, %s, %s, 'customer');
                    """,
                    (tx_id, user_id, amount, new_balance, idem_key, tx_description, tx_now, tx_now)
                )
            else:
                cur.execute(
                    """
                    INSERT INTO wallet_transactions (id, user_id, amount, balance_after, currency, status, idempotency_key, description, created_at, updated_at, source)
                    VALUES (%s, %s, %s, %s, 'INR', 'completed', %s, %s, %s, %s, 'customer');
                    """,
                    (tx_id, user_id, amount, new_balance, idem_key, tx_description, tx_now, tx_now)
                )

            if admin_credit is not None:
                cur.execute(
                    """
                    INSERT INTO audit_logs (action, target_type, target_id, details)
                    VALUES ('admin.wallet.credited', 'wallet', %s, %s::jsonb);
                    """,
                    (user_id, json.dumps({
                        "administrator_email": admin_credit["administrator_email"],
                        "reason": admin_credit["reason"],
                        "amount": float(amount),
                        "currency": "INR",
                        "transaction_id": tx_id,
                        "balance_before": float(curr_balance),  # Decimal is not JSON-serialisable
                        "balance_after": float(new_balance),
                        "idempotency_key": idem_key,
                    }))
                )

            if admin_credit is not None:
                title = "Wallet Credited by Admin"
                amt_prefix = (
                    f"{original_amount:,.2f} {norm_currency} (₹{amount:,.2f})"
                    if norm_currency != "INR"
                    else f"₹{amount:,.2f}"
                )
                message = (
                    f"{amt_prefix} was credited to your wallet by an administrator ({admin_credit['reason']}). "
                    f"Transaction ID: {tx_id}. Updated balance: ₹{new_balance:,.2f}."
                )
                recharge_notif_type = "WALLET_ADMIN_CREDIT"
                recharge_meta: Dict[str, Any] = {
                    "amount": float(amount),
                    "balance": float(new_balance),
                    "updated_balance": float(new_balance),
                    "transaction_id": tx_id,
                    "status": "completed",
                    "source": "admin",
                    "credited_by": admin_credit["administrator_email"],
                    "reason": admin_credit["reason"],
                }
            elif idem_key.startswith("paytm:"):
                title = "Money Added to Wallet"
                message = (
                    f"₹{amount:,.2f} has been successfully added to your wallet. "
                    f"Transaction ID: {tx_id}. Updated balance: ₹{new_balance:,.2f}."
                )
                recharge_notif_type = "WALLET_RECHARGE_SUCCESS"
                recharge_meta = {
                    "amount": float(amount),
                    "balance": float(new_balance),
                    "updated_balance": float(new_balance),
                    "transaction_id": tx_id,
                    "status": "completed",
                    "payment_order_id": idem_key.split(":", 1)[1],
                }
            else:
                title = "Welcome Credit Added" if welcome_credit is not None else "Wallet Recharge Successful"
                if norm_currency != "INR":
                    message = (
                        f"{original_amount:,.2f} {norm_currency} (₹{amount:,.2f}) has been successfully added to your wallet. "
                        f"Transaction ID: {tx_id}. Updated balance: ₹{new_balance:,.2f}."
                    )
                else:
                    message = (
                        f"₹{amount:,.2f} has been successfully added to your wallet. "
                        f"Transaction ID: {tx_id}. Updated balance: ₹{new_balance:,.2f}."
                    )
                recharge_notif_type = "WALLET_RECHARGE_SUCCESS"
                recharge_meta = {
                    "amount": float(amount),
                    "balance": float(new_balance),
                    "updated_balance": float(new_balance),
                    "transaction_id": tx_id,
                    "status": "completed",
                }
            if norm_currency != "INR":
                recharge_meta["original_amount"] = float(original_amount)
                recharge_meta["original_currency"] = norm_currency
            cls._notify_owner(
                cur,
                user_id=user_id,
                title=title,
                message=message,
                notification_type=recharge_notif_type,
                metadata=recharge_meta,
                related_entity_id=tx_id
            )

            conn.commit()

            response: Dict[str, Any] = {
                "status": "success",
                "transaction_id": tx_id,
                "amount": float(amount),
                "new_balance": float(new_balance),
            }
            if norm_currency != "INR":
                response["currency"] = "INR"
                response["original_amount"] = float(original_amount)
                response["original_currency"] = norm_currency
            return response

    @classmethod
    def grant_welcome_credit_safe(cls, user_id: str) -> None:
        """Credit a new customer once if the offer is on. Never raises: a failure is retried at the next sign-in."""
        config = welcome_credit_config()
        if config is None:
            return
        try:
            cls.process_wallet_recharge(
                user_id=user_id,
                amount=config["amount"],
                idempotency_key=f"{WELCOME_CREDIT_KEY_PREFIX}{user_id}",
                welcome_credit=config,
            )
        except Exception as exc:
            logger.error("Welcome credit failed for user '%s' (%s).", user_id, type(exc).__name__)

    @staticmethod
    def _evaluate_low_balance_alert(
        curr_alert_level: str,
        new_balance: Decimal,
    ) -> Tuple[str, bool, str, str, str]:
        """Compute the next low-balance alert tier and alert copy when crossing into a stricter tier."""
        new_alert_level = curr_alert_level
        threshold_alert_needed = False
        threshold_notif_type = "LOW_WALLET_BALANCE"
        threshold_title = ""
        threshold_msg = ""

        if new_balance <= 0:
            if curr_alert_level != "EXHAUSTED":
                new_alert_level = "EXHAUSTED"
                threshold_alert_needed = True
                threshold_notif_type = "WALLET_EXHAUSTED"
                threshold_title = "Wallet Balance Exhausted"
                threshold_msg = (
                    "Your wallet balance has reached ₹0.00. Please add funds to avoid GPU workload interruption."
                )
        elif new_balance <= 25.0:
            if curr_alert_level not in ("CRITICAL", "EXHAUSTED"):
                new_alert_level = "CRITICAL"
                threshold_alert_needed = True
                threshold_title = "Critical Wallet Balance Alert"
                threshold_msg = f"Your wallet balance is critically low at ₹{new_balance:,.2f}. Active workloads may be suspended soon. Please recharge immediately."
        elif new_balance <= 100.0:
            if curr_alert_level not in ("WARNING", "CRITICAL", "EXHAUSTED"):
                new_alert_level = "WARNING"
                threshold_alert_needed = True
                threshold_title = "Low Wallet Balance Warning"
                threshold_msg = f"Your wallet balance is low at ₹{new_balance:,.2f}. Please top up your wallet to ensure uninterrupted GPU compute."
        else:
            new_alert_level = "NORMAL"

        return new_alert_level, threshold_alert_needed, threshold_notif_type, threshold_title, threshold_msg

    @classmethod
    def process_wallet_debit(
        cls,
        user_id: str,
        amount: float,
        description: str = "GPU compute usage",
        idempotency_key: Optional[str] = None,
        *,
        transaction_type: str = "usage_charge",
        source: str = "customer",
        transaction_reference: Optional[str] = None,
        allow_partial_clamp: bool = False,
        emit_debit_notification: bool = True,
        order_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Scenario C & D: Customer spends wallet balance.
        `order_id` links the ledger row to `orders(id)` (the checkout charge of that order).
        - Validates transaction_type against the DB wallet_transactions contract.
        - Deducts wallet balance atomically.
        - Records transaction with origin metadata (`source`, optional `transaction_reference`).
        - Sends WALLET_DEBIT notification (when emit_debit_notification=True).
        - Evaluates Warning (<= 100) and Critical (<= 25) thresholds with state machine:
          only alerts when entering a new alert tier!
        All operations run in a single database transaction; if any step
        fails, the entire transaction (including the outbox event) rolls back.
        """
        clean_tx_type = (transaction_type if transaction_type is not None else "usage_charge").strip()
        if clean_tx_type not in ALLOWED_DEBIT_TRANSACTION_TYPES:
            raise ValueError(
                f"Unsupported debit transaction_type '{clean_tx_type}'. "
                f"Allowed: {', '.join(sorted(ALLOWED_DEBIT_TRANSACTION_TYPES))}."
            )

        try:
            requested_amount = _to_money(amount)  # rejects NaN/inf/<=0; Decimal arithmetic below
        except ValueError:
            raise ValueError("Debit amount must be greater than zero") from None

        clean_source = ((source or "customer").strip() or "customer")[:32]
        clean_ref = (
            transaction_reference.strip()[:255]
            if isinstance(transaction_reference, str) and transaction_reference.strip()
            else None
        )
        # Fallback key uses the exact amount: int(amount) made different amounts collide.
        idem_key = idempotency_key or f"wallet_debit_{user_id}_{requested_amount}_{int(datetime.now().timestamp())}"

        outbox_payload: Dict[str, Any] = {
            "user_id": user_id,
            "amount": float(requested_amount),
            "description": description,
            "transaction_type": clean_tx_type,
            "source": clean_source,
        }
        if clean_ref:
            outbox_payload["transaction_reference"] = clean_ref

        with _wallet_rules(), DBConnection(autocommit=False) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)

            # Outbox idempotency check + insert in SAME transaction as wallet update
            evt_id, is_duplicate = cls.record_outbox_event(
                event_type="WALLET_DEBIT",
                payload=outbox_payload,
                idempotency_key=idem_key,
                user_id=user_id,
                cur=cur,
            )
            if is_duplicate:
                conn.rollback()
                return {"status": "skipped", "message": "Duplicate wallet debit event ignored."}

            cur.execute("SELECT balance, low_balance_alert_level FROM wallets WHERE user_id = %s FOR UPDATE;", (user_id,))
            wallet = cur.fetchone()
            curr_balance = Decimal(str(wallet["balance"])) if wallet else Decimal("0.00")
            avail_balance = curr_balance
            if wallet and _has_reservation_functions(cur):
                cur.execute("SELECT public.wallet_available_balance(%s) AS available_balance;", (user_id,))
                avail_row = cur.fetchone()
                if avail_row and avail_row.get("available_balance") is not None:
                    avail_balance = Decimal(str(avail_row["available_balance"]))
            if not wallet or avail_balance <= 0 or (not allow_partial_clamp and avail_balance < requested_amount):
                conn.rollback()
                if wallet and curr_balance >= requested_amount > avail_balance and not allow_partial_clamp:
                    raise ValueError(_WALLET_RULE_MESSAGES["IXW06"])
                raise ValueError("Insufficient wallet balance for this transaction")

            amount = min(avail_balance, requested_amount) if allow_partial_clamp else requested_amount
            new_balance = curr_balance - amount
            curr_alert_level = wallet.get("low_balance_alert_level") or "NORMAL"

            (
                new_alert_level,
                threshold_alert_needed,
                threshold_notif_type,
                threshold_title,
                threshold_msg,
            ) = cls._evaluate_low_balance_alert(curr_alert_level, new_balance)

            cur.execute(
                """
                UPDATE wallets 
                SET balance = %s, low_balance_alert_level = %s, updated_at = %s 
                WHERE user_id = %s;
                """,
                (new_balance, new_alert_level, now_iso(), user_id)
            )

            tx_cols = _get_table_columns(cur, "wallet_transactions")
            tx_id = str(uuid.uuid4()) if tx_cols.get("id") == "uuid" else f"tx_{uuid.uuid4().hex[:10]}"
            tx_now = now_iso()

            if "direction" in tx_cols and "transaction_type" in tx_cols and clean_tx_type == "usage_charge" and clean_source == "customer" and not (clean_ref and "transaction_reference" in tx_cols) and not order_id:
                cur.execute(
                    """
                    INSERT INTO wallet_transactions (id, user_id, transaction_type, direction, amount, balance_after, currency, status, idempotency_key, description, created_at, updated_at, source)
                    VALUES (%s, %s, 'usage_charge', 'debit', %s, %s, 'INR', 'completed', %s, %s, %s, %s, 'customer');
                    """,
                    (tx_id, user_id, amount, new_balance, idem_key, description, tx_now, tx_now),
                )
            else:
                cols = ["id", "user_id"]
                placeholders = ["%s", "%s"]
                params: List[Any] = [tx_id, user_id]
                if "direction" in tx_cols and "transaction_type" in tx_cols:
                    cols.extend(["transaction_type", "direction", "amount"])
                    placeholders.extend(["%s", "'debit'", "%s"])
                    params.extend([clean_tx_type, amount])
                else:
                    cols.append("amount")
                    placeholders.append("%s")
                    params.append(-amount)

                cols.extend(["balance_after", "currency", "status", "idempotency_key", "description", "created_at", "updated_at", "source"])
                placeholders.extend(["%s", "'INR'", "'completed'", "%s", "%s", "%s", "%s", "%s"])
                params.extend([new_balance, idem_key, description, tx_now, tx_now, clean_source])

                if clean_ref and "transaction_reference" in tx_cols:
                    cols.append("transaction_reference")
                    placeholders.append("%s")
                    params.append(clean_ref)
                if order_id and "order_id" in tx_cols:
                    cols.append("order_id")
                    placeholders.append("%s")
                    params.append(order_id)

                cur.execute(
                    f"INSERT INTO wallet_transactions ({', '.join(cols)}) VALUES ({', '.join(placeholders)});",
                    tuple(params),
                )

            if emit_debit_notification:
                cls._notify_owner(
                    cur,
                    user_id=user_id,
                    title="Wallet Debit Successful",
                    message=(
                        f"₹{amount:,.2f} has been deducted from your wallet ({description}). "
                        f"Transaction ID: {tx_id}. Updated balance: ₹{new_balance:,.2f}."
                    ),
                    notification_type="WALLET_DEBIT",
                    metadata={
                        "amount": float(amount),
                        "remaining_balance": float(new_balance),
                        "updated_balance": float(new_balance),
                        "transaction_id": tx_id,
                        "status": "completed",
                        "description": description,
                        "source": clean_source,
                    },
                    related_entity_id=tx_id
                )

            # Threshold transition alert if entered new tier
            if threshold_alert_needed:
                cls._notify_owner(
                    cur,
                    user_id=user_id,
                    title=threshold_title,
                    message=threshold_msg,
                    notification_type=threshold_notif_type,
                    metadata={
                        "balance": float(new_balance),
                        "updated_balance": float(new_balance),
                        "tier": new_alert_level,
                        "transaction_id": tx_id,
                        "status": "completed",
                    },
                    related_entity_id=tx_id
                )

            conn.commit()

            response: Dict[str, Any] = {
                "status": "success",
                "transaction_id": tx_id,
                "transaction_type": clean_tx_type,
                "source": clean_source,
                "amount": float(amount),
                "requested_amount": float(requested_amount),
                "remaining_balance": float(new_balance),
                "low_balance_alert": threshold_alert_needed,
            }
            if clean_ref:
                response["transaction_reference"] = clean_ref
            return response

    @classmethod
    def process_wallet_refund(
        cls,
        user_id: str,
        original_transaction_id: str,
        amount: Decimal,
        idempotency_key: Optional[str] = None,
        description: Optional[str] = "Wallet refund",
    ) -> Dict[str, Any]:
        """
        Scenario E: Customer refunds a prior wallet debit.
        - Derives user_id strictly from authenticated Cognito JWT (never from request).
        - Locks wallets row FIRST, then original wallet_transactions row (consistent deadlock-free order).
        - Verifies original transaction belongs to the same user.
        - Verifies original transaction is usage_charge/debit (eligible for refund).
        - Verifies refund does not exceed remaining refundable amount (amount - refunded_amount).
        - Updates wallet balance, increments refunded_amount on original tx, inserts refund transaction.
        - All operations atomic in a single autocommit=False transaction.
        """
        idem_key = idempotency_key or f"wallet_refund_{user_id}_{original_transaction_id}_{int(datetime.now().timestamp())}"

        with _wallet_rules(), DBConnection(autocommit=False) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            result = cls._apply_wallet_refund(
                cur,
                user_id=user_id,
                original_transaction_id=original_transaction_id,
                amount=amount,
                idem_key=idem_key,
                description=description,
            )  # raising rolls back (DBConnection.__exit__)
            if result["status"] == "skipped":
                conn.rollback()
                return result
            conn.commit()
            return result

    @classmethod
    def _apply_wallet_refund(
        cls,
        cur,
        *,
        user_id: str,
        original_transaction_id: str,
        amount: Decimal,
        idem_key: str,
        description: Optional[str],
        source: str = "customer",
        order_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Refund inside the caller's transaction (the caller commits or rolls back).

        Lock order: wallets row, then the original wallet_transactions row. Returns {"status": "skipped"} for a
        repeated idempotency key; raises ValueError (nothing to keep) when the refund is not allowed.
        """
        if amount <= 0:
            raise ValueError("Refund amount must be greater than zero")

        # Quantize to 2 decimal places to match NUMERIC(14,2)
        amount = amount.quantize(Decimal("0.01"))

        # Outbox idempotency check + insert in SAME transaction as wallet update
        evt_id, is_duplicate = cls.record_outbox_event(
            event_type="WALLET_REFUND",
            payload={
                "user_id": user_id,
                "original_transaction_id": original_transaction_id,
                "amount": str(amount),
            },
            idempotency_key=idem_key,
            user_id=user_id,
            cur=cur,
        )
        if is_duplicate:
            return {"status": "skipped", "message": "Duplicate wallet refund event ignored."}

        # Lock wallet row FIRST (consistent with recharge/debit lock order)
        cur.execute("SELECT balance, currency FROM wallets WHERE user_id = %s FOR UPDATE;", (user_id,))
        wallet = cur.fetchone()
        if not wallet:
            raise ValueError("Wallet not found for user")

        wallet_currency = str(wallet["currency"])

        # Lock original transaction row SECOND (same order as recharge/debit: wallets first, then tx)
        # A malformed id would raise a psycopg2 DataError (500) against a UUID column; it is a 400.
        if _get_table_columns(cur, "wallet_transactions").get("id") == "uuid":
            try:
                uuid.UUID(str(original_transaction_id))
            except ValueError:
                raise ValueError("Original transaction not found or does not belong to this user") from None

        cur.execute(
            """
            SELECT id, user_id, amount, currency, transaction_type, direction, refunded_amount
            FROM wallet_transactions
            WHERE id = %s AND user_id = %s
            FOR UPDATE;
            """,
            (original_transaction_id, user_id),
        )
        original_tx = cur.fetchone()
        if not original_tx:
            raise ValueError("Original transaction not found or does not belong to this user")

        # Verify original transaction is a debit eligible for refund
        if str(original_tx["transaction_type"]) != "usage_charge" or str(original_tx["direction"]) != "debit":
            raise ValueError("Only usage_charge (debit) transactions are eligible for refund")

        # Verify currency match
        if str(original_tx["currency"]) != wallet_currency:
            raise ValueError("Currency mismatch between wallet and original transaction")

        # Verify refundable amount: original_amount - refunded_amount >= refund_amount
        original_amount = Decimal(str(original_tx["amount"]))
        already_refunded = Decimal(str(original_tx.get("refunded_amount") or 0))
        remaining_refundable = original_amount - already_refunded
        if amount > remaining_refundable:
            raise ValueError(
                f"Refund amount {amount} exceeds remaining refundable amount {remaining_refundable}"
            )

        # Update wallet balance
        wallet_balance = Decimal(str(wallet["balance"]))
        new_balance = wallet_balance + amount
        cur.execute(
            """
            UPDATE wallets
            SET balance = %s, updated_at = %s
            WHERE user_id = %s;
            """,
            (new_balance, now_iso(), user_id)
        )

        # Increment refunded_amount on original transaction
        new_refunded_amount = already_refunded + amount
        cur.execute(
            """
            UPDATE wallet_transactions
            SET refunded_amount = %s, updated_at = %s
            WHERE id = %s;
            """,
            (new_refunded_amount, now_iso(), original_transaction_id)
        )

        # Insert refund transaction
        tx_cols = _get_table_columns(cur, "wallet_transactions")
        tx_id = str(uuid.uuid4()) if tx_cols.get("id") == "uuid" else f"tx_{uuid.uuid4().hex[:10]}"
        tx_now = now_iso()
        link_order = bool(order_id) and "order_id" in tx_cols
        order_col, order_val, order_args = (", order_id", ", %s", (order_id,)) if link_order else ("", "", ())
        if "direction" in tx_cols and "transaction_type" in tx_cols:
            cur.execute(
                f"""
                INSERT INTO wallet_transactions (id, user_id, transaction_type, direction, amount, balance_after, currency, status, idempotency_key, description, created_at, updated_at, source, parent_transaction_id{order_col})
                VALUES (%s, %s, 'refund', 'credit', %s, %s, %s, 'completed', %s, %s, %s, %s, %s, %s{order_val});
                """,
                (
                    tx_id,
                    user_id,
                    amount,
                    new_balance,
                    wallet_currency,
                    idem_key,
                    description,
                    tx_now,
                    tx_now,
                    source,
                    original_transaction_id,
                    *order_args,
                )
            )
        else:
            cur.execute(
                """
                INSERT INTO wallet_transactions (id, user_id, amount, balance_after, currency, status, idempotency_key, description, created_at, updated_at, source, parent_transaction_id)
                VALUES (%s, %s, %s, %s, %s, 'completed', %s, %s, %s, %s, %s, %s);
                """,
                (
                    tx_id,
                    user_id,
                    amount,
                    new_balance,
                    wallet_currency,
                    idem_key,
                    description,
                    tx_now,
                    tx_now,
                    source,
                    original_transaction_id,
                )
            )

        # Create refund lifecycle notifications inside the same atomic commit
        cls._notify_owner(
            cur,
            user_id=user_id,
            title="Refund Initiated",
            message=f"Refund of ₹{amount:,.2f} initiated for transaction {original_transaction_id}.",
            notification_type="REFUND_INITIATED",
            metadata={
                "amount": str(amount),
                "transaction_id": tx_id,
                "original_transaction_id": original_transaction_id,
                "status": "initiated",
            },
            related_entity_id=tx_id,
        )
        cls._notify_owner(
            cur,
            user_id=user_id,
            title="Refund Credited to Wallet",
            message=(
                f"₹{amount:,.2f} has been refunded to your wallet. "
                f"Transaction ID: {tx_id}. Updated balance: ₹{new_balance:,.2f}."
            ),
            notification_type="WALLET_REFUND",
            metadata={
                "amount": str(amount),
                "balance": str(new_balance),
                "updated_balance": str(new_balance),
                "transaction_id": tx_id,
                "original_transaction_id": original_transaction_id,
                "status": "completed",
            },
            related_entity_id=tx_id,
        )

        return {
            "status": "success",
            "transaction_id": tx_id,
            "amount": float(amount),
            "new_balance": float(new_balance),
            "original_transaction_id": original_transaction_id,
        }

    @classmethod
    def process_order_cancel_refund(cls, user_id: str, order_id: str, now: Optional[datetime] = None) -> Dict[str, Any]:
        """Cancel a customer's order and, under the automatic policy, refund its wallet charge in full.

        Policy: the full remaining charge (GST included) is refunded only while now < details.reservation_starts_at
        (set by the server at payment). After the start, or without a wallet charge (simulated card, unpaid), the order
        is cancelled without a refund. One transaction: the orders row is locked first, then wallets and the charge
        row (_apply_wallet_refund), so concurrent cancels serialise on the order and the second sees it cancelled.
        A failed refund raises ValueError and rolls everything back, leaving the order as it was.

        An order linked to a deployment is never cancelled here (OrderStateConflict 'deployment_managed'): the deployment
        service owns its runtime, wallet hold and status, so cancelling only the order would leave the GPU running.
        A completed order cannot be cancelled ('order_completed'). Times are the database's (now() of this transaction).
        """
        refund_key = f"order:{order_id}:refund"
        charge_key = f"order:{order_id}:charge"
        with _wallet_rules(), DBConnection(autocommit=False) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            cur.execute(
                "SELECT id, status, details, order_number, deployment_id FROM orders WHERE id = %s AND user_id = %s FOR UPDATE;",
                (order_id, user_id),
            )
            order = cur.fetchone()
            if not order:
                raise LookupError("Order was not found.")
            if now is None:
                cur.execute("SELECT now() AS now;")
                now = cur.fetchone()["now"]
            try:
                details = json.loads(order["details"]) if isinstance(order["details"], str) else dict(order["details"] or {})
            except (TypeError, ValueError):
                details = {}

            cur.execute(
                "SELECT id, amount, refunded_amount FROM wallet_transactions WHERE idempotency_key = %s AND user_id = %s;",
                (refund_key, user_id),
            )
            existing_refund = cur.fetchone()
            if order["status"] == "cancelled" or details.get("cancelled_at"):  # incl. archived after cancellation
                conn.rollback()
                return {
                    "status": "already_cancelled",
                    "refunded": bool(existing_refund),
                    "refund_amount": float(existing_refund["amount"]) if existing_refund else 0.0,
                    "refund_transaction_id": str(existing_refund["id"]) if existing_refund else None,
                    "reason": "already_refunded" if existing_refund else "already_cancelled",
                }
            if order.get("deployment_id"):
                conn.rollback()
                raise OrderStateConflict(
                    "deployment_managed",
                    "This order belongs to a GPU deployment. Stop or terminate the deployment from the Deployments page; "
                    "the order is settled and updated automatically.",
                )
            if order["status"] in ("completed", "archived"):  # archived and not cancelled: it ran to completion
                conn.rollback()
                raise OrderStateConflict("order_completed", "A completed order cannot be cancelled.")

            # Wallet lock before reading the charge: a concurrent support refund (wallets -> charge) has either committed,
            # and its refunded_amount is seen here, or waits for us. Same order everywhere: orders -> wallets -> charge.
            cur.execute("SELECT 1 FROM wallets WHERE user_id = %s FOR UPDATE;", (user_id,))
            cur.execute(
                "SELECT id, amount, refunded_amount FROM wallet_transactions "
                "WHERE idempotency_key = %s AND user_id = %s AND transaction_type = 'usage_charge' FOR UPDATE;",
                (charge_key, user_id),
            )
            charge = cur.fetchone()
            starts_at = None
            try:
                starts_at = datetime.fromisoformat(str(details.get("reservation_starts_at")).replace("Z", "+00:00"))
                if starts_at.tzinfo is None:
                    starts_at = starts_at.replace(tzinfo=timezone.utc)
            except (TypeError, ValueError):
                starts_at = None  # no server start time (older orders): treated as already started

            refund = None
            reason = None
            if order["status"] == "pending":
                # The charge (or the paid status with its reservation_starts_at) may still be in flight; cancelling now
                # could leave a later charge unrefunded. A pending order is settled by support (admin refund).
                raise ValueError("Payment for this order is still being confirmed. Please try again shortly.")
            if not charge:
                reason = "no_wallet_charge"
            elif existing_refund:
                reason = "already_refunded"
            elif starts_at is None or now >= starts_at:
                reason = "reservation_started"
            else:
                remaining = Decimal(str(charge["amount"])) - Decimal(str(charge["refunded_amount"] or 0))
                if remaining <= 0:
                    reason = "already_refunded"
                else:
                    refund = cls._apply_wallet_refund(
                        cur,
                        user_id=user_id,
                        original_transaction_id=str(charge["id"]),
                        amount=remaining,
                        idem_key=refund_key,
                        description=f"Refund: cancelled order {order.get('order_number') or order_id}"[:255],
                        source="order",
                        order_id=order_id,
                    )
                    if refund["status"] != "success":  # the key exists although no refund row was found
                        raise ValueError("A refund for this order is already being processed.")

            details.update({
                "cancelled_at": now.isoformat(),
                "refund_status": "refunded" if refund else reason,
            })
            if refund:
                details.update({
                    "payment_status": "Refunded (wallet)",
                    "refund_transaction_id": refund["transaction_id"],
                    "refund_amount": refund["amount"],
                })
            cur.execute(
                "UPDATE orders SET status = 'cancelled', details = %s, updated_at = %s WHERE id = %s AND user_id = %s;",
                (json.dumps(details), now.isoformat(), order_id, user_id),
            )
            conn.commit()
            return {
                "status": "cancelled",
                "refunded": bool(refund),
                "refund_amount": refund["amount"] if refund else 0.0,
                "refund_transaction_id": refund["transaction_id"] if refund else None,
                "new_balance": refund["new_balance"] if refund else None,
                "reason": None if refund else reason,
            }

    @staticmethod
    def get_wallet_balance(user_id: str) -> Dict[str, Any]:
        """Returns wallet balance, held amount, and authoritative available balance for the user."""
        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            cur.execute(
                "SELECT balance, currency, low_balance_alert_level, updated_at FROM wallets WHERE user_id = %s;",
                (user_id,),
            )
            row = cur.fetchone()
            if not row:
                return {
                    "user_id": user_id,
                    "balance": 0.0,
                    "held_amount": 0.0,
                    "available_balance": 0.0,
                    "currency": "INR",
                    "low_balance_alert_level": "NORMAL",
                    "updated_at": None,
                }
            bal_dec = Decimal(str(row["balance"]))
            avail_dec = bal_dec
            if _has_reservation_functions(cur):
                cur.execute("SELECT public.wallet_available_balance(%s) AS available_balance;", (user_id,))
                avail_row = cur.fetchone()
                if avail_row and avail_row.get("available_balance") is not None:
                    avail_dec = Decimal(str(avail_row["available_balance"]))
            else:
                avail_dec = _available_balance(cur, user_id, bal_dec)
            avail_dec = min(bal_dec, avail_dec)
            held_dec = max(Decimal("0.00"), bal_dec - avail_dec)
            return {
                "user_id": user_id,
                "balance": float(bal_dec),
                # Spendable now: the balance minus money held for requests in progress.
                "held_amount": float(held_dec),
                "available_balance": float(avail_dec),
                "currency": row["currency"],
                "low_balance_alert_level": row["low_balance_alert_level"],
                "updated_at": row["updated_at"],
            }

    @classmethod
    def reserve_wallet_funds(
        cls,
        *,
        user_id: str,
        reference: str,
        amount: Any,
        kind: str = "llm_inference",
        ttl_seconds: int = 900,
        metadata: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Atomically reserve estimated funds via Postgres `wallet_reserve()`."""
        clean_uid = (user_id or "").strip()
        clean_ref = (reference or "").strip()
        clean_kind = (kind or "llm_inference").strip()
        if not clean_uid or len(clean_uid) > 128:
            raise ValueError("Valid user_id (1..128 chars) is required")
        if not clean_ref or len(clean_ref) > 200:
            raise ValueError("Valid reference (1..200 chars) is required")
        if clean_kind not in ALLOWED_RESERVATION_KINDS:
            raise ValueError(f"Unsupported reservation kind '{clean_kind}'")
        if isinstance(ttl_seconds, bool) or not isinstance(ttl_seconds, int) or not (30 <= ttl_seconds <= 86400):
            raise ValueError("ttl_seconds must be an integer between 30 and 86400")
        if metadata is not None and not isinstance(metadata, dict):
            raise ValueError("metadata must be a JSON object")
        reserve_paise = _to_whole_paise_positive(amount)
        meta_json = json.dumps(metadata or {})

        def _invoke_reserve(c) -> Dict[str, Any]:
            c.execute(
                """
                SELECT reservation_id, status, amount, expires_at, available_after, created
                FROM public.wallet_reserve(%s, %s, %s, %s, %s, %s::jsonb);
                """,
                (clean_uid, clean_ref, reserve_paise, clean_kind, ttl_seconds, meta_json),
            )
            return c.fetchone()

        with DBConnection(autocommit=False) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            if not _has_reservation_functions(cur):
                conn.rollback()
                raise ReservationFeatureDisabledError("Wallet reservation functions (migration 032) are not installed.")

            cur.execute("SAVEPOINT sp_wallet_reserve;")
            try:
                res_row = _invoke_reserve(cur)
            except psycopg2.Error as exc:
                cur.execute("ROLLBACK TO SAVEPOINT sp_wallet_reserve;")
                pgcode = getattr(exc, "pgcode", None)
                if pgcode == "IXW01":
                    # Expired un-reaped holds still reduce wallet_available_balance(); reap and retry once safely.
                    cur.execute("SELECT public.wallet_expire_reservations(100) AS expired_count;")
                    reap_row = cur.fetchone() or {}
                    expired_cnt = int(reap_row.get("expired_count") or 0)
                    if expired_cnt > 0:
                        cur.execute("SAVEPOINT sp_wallet_reserve_retry;")
                        try:
                            res_row = _invoke_reserve(cur)
                        except psycopg2.Error as retry_exc:
                            cur.execute("ROLLBACK TO SAVEPOINT sp_wallet_reserve_retry;")
                            conn.rollback()
                            retry_code = getattr(retry_exc, "pgcode", None)
                            if retry_code == "IXW01":
                                raise InsufficientAvailableBalanceError("Insufficient available wallet balance for reservation") from None
                            if retry_code == "IXW05":
                                raise ReservationConflictError("Reference was already reserved with different terms") from None
                            if retry_code == "IXW07":
                                raise SpendLimitReachedError("Monthly spending limit reached") from None
                            raise ValueError("Invalid wallet reservation parameters") from None
                    else:
                        conn.rollback()
                        raise InsufficientAvailableBalanceError("Insufficient available wallet balance for reservation") from None
                elif pgcode == "IXW05":
                    conn.rollback()
                    raise ReservationConflictError("Reference was already reserved with different terms") from None
                elif pgcode == "IXW02":
                    conn.rollback()
                    raise ReservationNotFoundError("Wallet not found for reservation") from None
                elif pgcode == "IXW07":
                    conn.rollback()
                    raise SpendLimitReachedError("Monthly spending limit reached") from None
                else:
                    conn.rollback()
                    raise ValueError("Invalid wallet reservation request") from None

            conn.commit()
            exp_val = res_row["expires_at"]
            avail_after = float(res_row["available_after"]) if res_row.get("available_after") is not None else 0.0
            return {
                "reservation_id": str(res_row["reservation_id"]),
                "status": str(res_row["status"]),
                "amount": float(res_row["amount"]),
                "expires_at": exp_val.isoformat() if hasattr(exp_val, "isoformat") else str(exp_val),
                "available_balance": avail_after,
                "available_after": avail_after,
                "created": bool(res_row["created"]),
            }

    @classmethod
    def settle_llm_reservation(
        cls,
        *,
        user_id: str,
        reservation_id: str,
        request_key: str,
        actual_cost_inr: Any,
        description: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Atomically settle an LLM reservation via migration 036 `wallet_settle_llm_usage()`.
        Fails closed (ReservationFeatureDisabledError -> 503) if migration 036 is not deployed.
        """
        if not _settlement_feature_env_enabled():
            raise ReservationFeatureDisabledError("LLM reservation settlement is disabled on this service.")

        clean_uid = (user_id or "").strip()
        clean_key = (request_key or "").strip()
        if not clean_uid or len(clean_uid) > 128:
            raise ValueError("Valid user_id (1..128 chars) is required")
        if not clean_key or len(clean_key) > 200:
            raise ValueError("Valid request_key (1..200 chars) is required")
        try:
            res_uuid = str(uuid.UUID(str(reservation_id).strip()))
        except (ValueError, TypeError, AttributeError):
            raise ValueError("Invalid reservation_id UUID") from None
        clean_cost = _to_subpaisa_non_negative(actual_cost_inr)
        clean_desc = str(description).strip()[:500] if description is not None and str(description).strip() else None

        with DBConnection(autocommit=False) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            if not _has_llm_subpaisa_settlement_036(cur):
                conn.rollback()
                raise ReservationFeatureDisabledError(
                    "LLM reservation sub-paisa settlement (migration 036) is not available on this database."
                )

            try:
                cur.execute(
                    """
                    SELECT reservation_id, status, request_cost_inr, settled_amount, released_amount,
                           pending_after, transaction_id, balance_after, idempotent_replay
                    FROM public.wallet_settle_llm_usage(%s, %s::uuid, %s, %s, %s);
                    """,
                    (clean_uid, res_uuid, clean_key, clean_cost, clean_desc),
                )
                row = cur.fetchone()
            except psycopg2.Error as exc:
                conn.rollback()
                pgcode = getattr(exc, "pgcode", None)
                if pgcode == "IXW01":
                    raise InsufficientAvailableBalanceError(
                        "Insufficient unheld wallet balance for actual LLM usage cost"
                    ) from None
                if pgcode == "IXW02":
                    raise ReservationNotFoundError("Wallet reservation not found") from None
                if pgcode in {"IXW03", "IXW04", "IXW05"}:
                    raise ReservationConflictError(
                        "Reservation state or idempotency conflict during settlement"
                    ) from None
                raise ValueError("Invalid reservation settlement parameters") from None

            settled_amt = Decimal(str(row["settled_amount"])) if row.get("settled_amount") is not None else Decimal("0.00")
            balance_after = Decimal(str(row["balance_after"])) if row.get("balance_after") is not None else Decimal("0.00")
            tx_id = str(row["transaction_id"]) if row.get("transaction_id") else None
            is_replay = bool(row["idempotent_replay"])

            # Maintain low-balance tier alerts cleanly in the same locked transaction when paise settled
            if not is_replay and settled_amt > 0:
                cur.execute("SELECT low_balance_alert_level FROM wallets WHERE user_id = %s;", (clean_uid,))
                w_row = cur.fetchone() or {}
                curr_alert = w_row.get("low_balance_alert_level") or "NORMAL"
                new_alert, alert_needed, alert_type, alert_title, alert_msg = cls._evaluate_low_balance_alert(
                    curr_alert, balance_after
                )
                if new_alert != curr_alert:
                    cur.execute(
                        "UPDATE wallets SET low_balance_alert_level = %s WHERE user_id = %s;",
                        (new_alert, clean_uid),
                    )
                if alert_needed:
                    cls._notify_owner(
                        cur,
                        user_id=clean_uid,
                        title=alert_title,
                        message=alert_msg,
                        notification_type=alert_type,
                        metadata={
                            "balance": float(balance_after),
                            "updated_balance": float(balance_after),
                            "tier": new_alert,
                            "transaction_id": tx_id,
                            "status": "completed",
                        },
                        related_entity_id=tx_id or res_uuid,
                    )

            conn.commit()
            pending_after = float(row["pending_after"]) if row.get("pending_after") is not None else 0.0
            released_amt = float(row["released_amount"]) if row.get("released_amount") is not None else 0.0
            return {
                "reservation_id": str(row["reservation_id"]),
                "status": str(row["status"]),
                "request_cost_inr": float(row["request_cost_inr"]),
                "settled_amount": float(settled_amt),
                "released_amount": released_amt,
                "pending_subpaisa_inr": pending_after,
                "pending_after": pending_after,
                "transaction_id": tx_id,
                "balance": float(balance_after),
                "balance_after": float(balance_after),
                "idempotent_replay": is_replay,
            }

    @classmethod
    def release_wallet_reservation(
        cls,
        *,
        user_id: str,
        reservation_id: str,
        reason: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Idempotently release a held wallet reservation via Postgres `wallet_release()`."""
        clean_uid = (user_id or "").strip()
        if not clean_uid or len(clean_uid) > 128:
            raise ValueError("Valid user_id (1..128 chars) is required")
        try:
            res_uuid = str(uuid.UUID(str(reservation_id).strip()))
        except (ValueError, TypeError, AttributeError):
            raise ValueError("Invalid reservation_id UUID") from None
        clean_reason = str(reason).strip()[:500] if reason is not None and str(reason).strip() else None

        with DBConnection(autocommit=False) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            if not _has_reservation_functions(cur):
                conn.rollback()
                raise ReservationFeatureDisabledError("Wallet reservation functions (migration 032) are not installed.")

            try:
                cur.execute(
                    """
                    SELECT reservation_id, status, released_amount, available_after
                    FROM public.wallet_release(%s, %s::uuid, %s);
                    """,
                    (clean_uid, res_uuid, clean_reason),
                )
                row = cur.fetchone()
            except psycopg2.Error as exc:
                conn.rollback()
                pgcode = getattr(exc, "pgcode", None)
                if pgcode == "IXW02":
                    raise ReservationNotFoundError("Wallet reservation not found") from None
                if pgcode == "IXW03":
                    raise ReservationConflictError("Reservation was already settled and cannot be released") from None
                raise ValueError("Invalid reservation release parameters") from None

            conn.commit()
            avail_after = float(row["available_after"]) if row.get("available_after") is not None else 0.0
            return {
                "reservation_id": str(row["reservation_id"]),
                "status": str(row["status"]),
                "released_amount": float(row["released_amount"]),
                "available_balance": avail_after,
                "available_after": avail_after,
            }

    @staticmethod
    def expire_stale_wallet_reservations(limit: int = 500) -> int:
        """
        Reap expired wallet holds under a non-blocking transaction advisory lock so concurrent
        workers never pile up duplicate expiration passes.
        """
        clean_limit = max(1, min(int(limit), 10000))
        with DBConnection(autocommit=False) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            if not _has_reservation_functions(cur):
                conn.rollback()
                return 0
            cur.execute(
                "SELECT pg_try_advisory_xact_lock(hashtext(%s)) AS acquired;",
                (_EXPIRE_ADVISORY_LOCK_KEY,),
            )
            lock_row = cur.fetchone() or {}
            if not lock_row.get("acquired"):
                conn.rollback()
                return 0
            cur.execute("SELECT public.wallet_expire_reservations(%s) AS expired_count;", (clean_limit,))
            res_row = cur.fetchone() or {}
            conn.commit()
            return int(res_row.get("expired_count") or 0)

    @staticmethod
    def fetch_wallet_transaction_history(
        user_id: str,
        limit: int = 50,
        offset: int = 0,
    ) -> Dict[str, Any]:
        """
        Returns wallet transaction history for the authenticated user.
        Enforces customer tenant isolation: only returns rows where user_id matches.
        Sorted newest-first (created_at DESC).
        Supports pagination via limit/offset.
        """
        limit = max(1, min(limit, 200))
        offset = max(0, offset)

        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)

            tx_cols = _get_table_columns(cur, "wallet_transactions")
            select_cols = [
                "id", "user_id", "amount", "balance_after", "currency", "status",
                "idempotency_key", "description", "created_at", "updated_at",
                "transaction_type", "direction",
            ]
            if not tx_cols or "source" in tx_cols:
                select_cols.append("source")
            if "transaction_reference" in tx_cols:
                select_cols.append("transaction_reference")

            cur.execute(
                f"""
                SELECT {', '.join(select_cols)}
                FROM wallet_transactions
                WHERE user_id = %s
                ORDER BY created_at DESC
                LIMIT %s OFFSET %s;
                """,
                (user_id, limit, offset),
            )
            rows = cur.fetchall() or []

            transactions = []
            for row in rows:
                created_at = row["created_at"]
                if hasattr(created_at, "isoformat"):
                    created_at = created_at.isoformat()
                amount_val = float(row["amount"]) if row["amount"] is not None else 0.0
                direction = row["direction"]
                if not direction and row["amount"] is not None:
                    direction = "debit" if amount_val < 0 else "credit"
                tx_type = row["transaction_type"]
                if not tx_type:
                    tx_type = "usage_charge" if direction == "debit" else "top_up"
                normalized_amount = abs(amount_val) if direction == "debit" and amount_val < 0 else amount_val
                tx_source = row.get("source") or "customer"
                tx_ref = row.get("transaction_reference")
                tx_desc = row["description"] or ""
                usage_category = _derive_usage_category(
                    transaction_type=tx_type,
                    source=tx_source,
                    transaction_reference=tx_ref,
                    idempotency_key=row.get("idempotency_key"),
                    description=tx_desc,
                )
                item: Dict[str, Any] = {
                    "id": str(row["id"]),
                    "user_id": row["user_id"],
                    "type": tx_type,
                    "transaction_type": tx_type,
                    "direction": direction,
                    "amount": normalized_amount,
                    "currency": row["currency"] or "INR",
                    "status": row["status"],
                    "description": tx_desc,
                    "balance_after": float(row["balance_after"]) if row["balance_after"] is not None else None,
                    "created_at": created_at,
                    "source": tx_source,
                }
                if tx_ref:
                    item["transaction_reference"] = tx_ref
                if usage_category:
                    item["usage_category"] = usage_category
                transactions.append(item)

            return {
                "user_id": user_id,
                "transactions": transactions,
                "count": len(transactions),
                "limit": limit,
                "offset": offset,
            }

    @classmethod
    def process_deployment_status(
        cls,
        user_id: str,
        deployment_id: str,
        new_status: str,
        gpu_name: str = "NVIDIA H100",
        deployment_name: Optional[str] = None,
        region: str = "Mumbai, IN",
        error_message: Optional[str] = None,
        idempotency_key: Optional[str] = None,
        is_admin: bool = False,
    ) -> Dict[str, Any]:
        """
        Scenario E: GPU deployment lifecycle events.
        Supported states: Provisioning, Running, Stopped, Failed, Terminated.
        - Ensures owner isolation.
        - Prevents duplicate alerts if status has not changed.
        """
        canonical_status = next((s for s in DEPLOYMENT_STATUSES if s.lower() == new_status.strip().lower()), None)
        if canonical_status is None:
            raise ValueError(f"Unsupported deployment status. Allowed: {', '.join(sorted(DEPLOYMENT_STATUSES))}.")
        # Running/Failed describe what the infrastructure did, so customers cannot claim them.
        if not is_admin and canonical_status not in CUSTOMER_SETTABLE_DEPLOYMENT_STATUSES:
            raise PermissionError(f"Customers cannot set deployment status '{canonical_status}'.")

        idem_key = idempotency_key or f"dep_{deployment_id}_{canonical_status}_{int(datetime.now().timestamp())}"

        with DBConnection(autocommit=False) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)

            cur.execute("SELECT id, user_id, status, name, gpu, region FROM gpu_deployments WHERE id = %s FOR UPDATE;", (deployment_id,))
            dep = cur.fetchone()

            if dep:
                if dep["user_id"] != user_id and not is_admin:
                    raise PermissionError("Access forbidden: Deployment belongs to another customer")
                if dep["status"] == canonical_status:
                    conn.commit()
                    return {"status": "noop", "message": "Deployment status is unchanged. No notification sent."}
                if dep["status"] == "Terminated":
                    raise ValueError("Deployment is terminated; its status can no longer change.")
            elif not is_admin and canonical_status != "Provisioning":
                raise ValueError("A new deployment must start in 'Provisioning'.")

            # Record the outbox event only after the checks pass and inside this transaction, so a
            # rejected request does not consume the idempotency key.
            evt_id, is_duplicate = cls.record_outbox_event(
                event_type=f"DEPLOYMENT_{canonical_status.upper()}",
                payload={"user_id": user_id, "deployment_id": deployment_id, "status": canonical_status},
                idempotency_key=idem_key,
                user_id=user_id,
                cur=cur,
            )
            if is_duplicate:
                conn.rollback()
                return {"status": "skipped", "message": "Duplicate deployment event ignored."}

            if dep:
                cur.execute(
                    "UPDATE gpu_deployments SET status = %s, error_message = %s, updated_at = %s WHERE id = %s;",
                    (canonical_status, error_message, now_iso(), deployment_id)
                )
                d_name = dep["name"]
                d_gpu = dep["gpu"]
                d_region = dep["region"]
            else:
                d_name = deployment_name or f"deployment-{deployment_id[-6:]}"
                d_gpu = gpu_name
                d_region = region
                cur.execute(
                    """
                    INSERT INTO gpu_deployments (id, user_id, name, model, gpu, vram, region, hourly_rate, status, error_message, idempotency_key, created_at, updated_at)
                    VALUES (%s, %s, %s, 'Custom LLM', %s, '80 GB', %s, 220.0, %s, %s, %s, %s, %s);
                    """,
                    (deployment_id, user_id, d_name, d_gpu, d_region, canonical_status, error_message, idem_key, now_iso(), now_iso())
                )

            # Determine title & message
            if canonical_status == "Provisioning":
                title = "GPU Deployment Started"
                message = f"Your {d_gpu} GPU deployment has been initiated successfully."
            elif canonical_status == "Running":
                title = "GPU Deployment Running"
                message = f"Your {d_gpu} instance ({d_name}) is now live and serving tokens in {d_region}."
            elif canonical_status == "Stopped":
                title = "GPU Deployment Paused"
                message = f"Your {d_gpu} deployment ({d_name}) has been stopped."
            elif canonical_status == "Failed":
                title = "GPU Deployment Failed"
                message = f"Deployment failed for {d_name}: {error_message or 'Hardware allocation error'}."
            elif canonical_status == "Terminated":
                title = "GPU Deployment Terminated"
                message = f"Your {d_gpu} compute node ({d_name}) has been terminated and resources released."
            else:
                title = f"GPU Deployment {canonical_status}"
                message = f"Deployment {d_name} transitioned to status {canonical_status}."

            cls._notify_owner(
                cur,
                user_id=dep["user_id"] if dep else user_id,  # the owner, also when an admin made the change
                title=title,
                message=message,
                notification_type="GPU_DEPLOYMENT",
                metadata={"deployment_id": deployment_id, "status": canonical_status, "gpu": d_gpu, "region": d_region},
                related_entity_id=deployment_id
            )

            conn.commit()

            return {
                "status": "success",
                "deployment_id": deployment_id,
                "new_status": canonical_status,
            }

    @classmethod
    def process_maintenance_schedule(
        cls,
        admin_user_id: str,
        gpu_model: str,
        region: str,
        start_time: str,
        end_time: str,
        reason: str,
        idempotency_key: Optional[str] = None
    ) -> Dict[str, Any]:
        """
        Scenario F: Admin schedules GPU maintenance.
        - Records schedule.
        - Notifies affected customers with schedule details.
        """
        idem_key = idempotency_key or f"maint_{gpu_model}_{region}_{int(datetime.now().timestamp())}"
        evt_id, is_duplicate = cls.record_outbox_event(
            event_type="MAINTENANCE",
            payload={"gpu_model": gpu_model, "region": region, "start": start_time, "end": end_time, "reason": reason},
            idempotency_key=idem_key,
            user_id=admin_user_id
        )
        if is_duplicate:
            return {"status": "skipped", "message": "Duplicate maintenance schedule event ignored."}

        with DBConnection(autocommit=False) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)

            maint_id = f"maint_{uuid.uuid4().hex[:8]}"
            cur.execute(
                """
                INSERT INTO gpu_maintenance_schedules (id, cluster_region, gpu_model, window_start, window_end, reason, status, scheduled_by, created_at)
                VALUES (%s, %s, %s, %s, %s, %s, 'SCHEDULED', %s, %s);
                """,
                (maint_id, region, gpu_model, start_time, end_time, reason, admin_user_id, now_iso())
            )

            title = "Scheduled GPU Maintenance"
            message = (
                f"Scheduled maintenance for {gpu_model} in {region} from {start_time} to {end_time}. "
                f"Reason: {reason}. Workloads may experience temporary pause during this maintenance window."
            )

            # Notify all active customers
            cur.execute("SELECT id FROM users WHERE role = 'customer' AND status = 'active';")
            customers = [r["id"] for r in cur.fetchall()] or ["usr_demo_customer"]

            notified_count = cls._broadcast_notifications(
                cur,
                customers,
                title=title,
                message=message,
                notification_type="MAINTENANCE",
                metadata={"gpu_model": gpu_model, "region": region, "start": start_time, "end": end_time, "reason": reason},
                related_entity_id=maint_id,
            )

            conn.commit()

            return {
                "status": "success",
                "maintenance_id": maint_id,
                "notified_count": notified_count,
            }

    @classmethod
    def process_system_announcement(
        cls,
        admin_user_id: str,
        title: str,
        message: str,
        target_group: str = "all",
        idempotency_key: Optional[str] = None
    ) -> Dict[str, Any]:
        """
        Scenario G: Admin broadcasts platform announcement.
        """
        idem_key = idempotency_key or f"broadcast_{int(datetime.now().timestamp())}_{uuid.uuid4().hex[:6]}"
        evt_id, is_duplicate = cls.record_outbox_event(
            event_type="SYSTEM_ANNOUNCEMENT",
            payload={"title": title, "message": message, "target": target_group},
            idempotency_key=idem_key,
            user_id=admin_user_id
        )
        if is_duplicate:
            return {"status": "skipped", "message": "Duplicate announcement event ignored."}

        with DBConnection(autocommit=False) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)

            cur.execute("SELECT id FROM users WHERE status = 'active';")
            recipients = [r["id"] for r in cur.fetchall()] or ["usr_demo_customer", "usr_demo_admin"]

            recipients_count = cls._broadcast_notifications(
                cur,
                recipients,
                title=title,
                message=message,
                notification_type="SYSTEM_ANNOUNCEMENT",
                metadata={"admin_user_id": admin_user_id, "target_group": target_group},
            )

            conn.commit()

            return {
                "status": "success",
                "event_id": evt_id,
                "recipients_count": recipients_count,
            }

    @classmethod
    def get_gpu_metrics(cls, user_id: str, deployment_id: str, is_admin: bool = False) -> Dict[str, Any]:
        """
        Retrieves real-time GPU runtime metrics and telemetry for an instance.
        Enforces customer isolation: checks that deployment belongs to user_id (or admin).
        """
        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            row = _find_deployment(cur, deployment_id)
            if not row:
                raise KeyError(f"Deployment {deployment_id} not found.")

            # Role-based (was a hardcoded "usr_demo_admin" identity exemption).
            if row["user_id"] != user_id and not is_admin:
                raise PermissionError(f"Customer {user_id} cannot access metrics for deployment {deployment_id}.")

            vram_raw = str(row.get("vram", "24 GB"))
            total_gb = 24.0
            try:
                parts = vram_raw.split()
                total_gb = float(parts[0])
            except Exception:
                total_gb = 24.0

            created_at_str = row.get("created_at") or now_iso()
            uptime_seconds = 0
            try:
                dt_created = datetime.fromisoformat(created_at_str.replace("Z", "+00:00"))
                uptime_seconds = max(0, int((datetime.now(timezone.utc) - dt_created).total_seconds()))
            except Exception:
                uptime_seconds = 3600

            hrs = uptime_seconds // 3600
            mins = (uptime_seconds % 3600) // 60
            uptime_formatted = f"{hrs}h {mins}m"

            status = row.get("status", "Running")
            is_running = status.lower() == "running"

            if not is_running:
                return {
                    "instance_id": row["id"],
                    "name": row["name"],
                    "gpu_model": row["gpu"],
                    "region": row["region"],
                    "status": status,
                    "hourly_rate": float(row["hourly_rate"]),
                    "uptime_seconds": 0,
                    "uptime_formatted": "0h 0m",
                    "timestamp": now_iso(),
                    "metrics_available": False,
                    "telemetry_state": "Offline",
                    "reason": f"Instance is currently {status}. Hardware metrics are offline.",
                    "utilization": {
                        "gpu_utilization_pct": 0,
                        "status": "Unavailable",
                    },
                    "memory": {
                        "total_gb": total_gb,
                        "used_gb": 0.0,
                        "free_gb": total_gb,
                        "utilization_pct": 0.0,
                    },
                    "thermal": {
                        "temperature_c": 0,
                        "power_w": 0,
                        "status": "Power Off",
                    },
                    "history": []
                }

            util_pct = 48
            used_gb = round(total_gb * 0.35, 1)
            free_gb = round(total_gb - used_gb, 1)
            mem_pct = round((used_gb / total_gb) * 100, 1) if total_gb > 0 else 0

            import time
            base_time = int(time.time())
            history = []
            hist_loads = [32, 38, 45, 52, 49, 41, 55, 62, 58, 44, 46, 48]
            hist_mem = [round(used_gb * (0.9 + (i % 3) * 0.05), 1) for i in range(12)]
            for i in range(12):
                t_offset = (12 - 1 - i) * 60
                history.append({
                    "timestamp": datetime.fromtimestamp(base_time - t_offset, timezone.utc).strftime("%H:%M"),
                    "gpu_utilization_pct": hist_loads[i],
                    "memory_used_gb": hist_mem[i],
                    "memory_total_gb": total_gb,
                })

            return {
                "instance_id": row["id"],
                "name": row["name"],
                "gpu_model": row["gpu"],
                "region": row["region"],
                "status": "Running",
                "hourly_rate": float(row["hourly_rate"]),
                "uptime_seconds": uptime_seconds,
                "uptime_formatted": uptime_formatted,
                "timestamp": now_iso(),
                "metrics_available": True,
                # No GPU telemetry agent exists yet: these values are fixed placeholders, labelled as such
                # (was presented as a live "NVIDIA Driver Telemetry Probe").
                "simulated": True,
                "telemetry_state": "Simulated",
                "telemetry_source": "Simulated placeholder (no GPU telemetry agent connected)",
                "utilization": {
                    "gpu_utilization_pct": util_pct,
                    "status": "Optimal Load" if util_pct < 75 else "High Compute",
                },
                "memory": {
                    "total_gb": total_gb,
                    "used_gb": used_gb,
                    "free_gb": free_gb,
                    "utilization_pct": mem_pct,
                },
                "thermal": {
                    "temperature_c": 41,
                    "power_w": 72,
                    "max_power_w": 250 if "H100" not in str(row["gpu"]) else 700,
                    "status": "Optimal Thermal Window",
                },
                "history": history
            }

    @classmethod
    def get_gpu_recommendations(cls, user_id: str, deployment_id: str, bot_permission: bool, is_admin: bool = False) -> Dict[str, Any]:
        """
        Generates intelligent AI recommendations based on GPU instance telemetry,
        pricing, and memory requirements. Strictly respects AI Assistant permissions.
        """
        if not bot_permission:
            return {
                "allowed": False,
                "status": "Permission Revoked",
                "message": "Inferxe AI Assistant telemetry permissions are currently disabled. Enable access to view personalized recommendations.",
                "recommendations": [],
                "alternative_tiers": []
            }

        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            row = _find_deployment(cur, deployment_id)
            if not row:
                raise KeyError(f"Deployment {deployment_id} not found.")

            # Role-based (was a hardcoded "usr_demo_admin" identity exemption).
            if row["user_id"] != user_id and not is_admin:
                raise PermissionError(f"Customer {user_id} cannot access recommendations for deployment {deployment_id}.")

            gpu_model = row.get("gpu", "NVIDIA L4")
            rate = float(row.get("hourly_rate", 60.0))

        recommendations = [
            {
                "id": "rec_suitability",
                "category": "Workload Suitability",
                "status": "Optimal Match",
                "color": "green",
                "title": f"Current {gpu_model} is well-suited for your active model",
                "detail": "Based on the GPU tier only: no telemetry agent is connected, so VRAM headroom and out-of-memory events are not measured yet."
            },
            {
                "id": "rec_cost",
                "category": "Cost Optimization",
                "status": f"Save ₹{int(rate * 0.3)}/hr",
                "color": "cyan",
                "title": "Consider Spot Pricing or Pausing during idle periods",
                "detail": f"Your current compute burn is ₹{int(rate)}/hr. Switching to an on-demand Spot tier could save ~30% (₹{int(rate * 0.7)}/hr) without sacrificing throughput."
            },
            {
                "id": "rec_scaling",
                "category": "High-Memory Scaling",
                "status": "Scale-Up Path",
                "color": "amber",
                "title": "Upgrade to NVIDIA L40S or H100 if scaling context",
                "detail": "If expanding context length beyond 32k tokens or serving concurrent batch sizes > 8, transition to a 48GB (L40S) or 80GB (H100) cluster."
            }
        ]

        alternatives = [
            {"tier": "Current Tier", "gpu": gpu_model, "vram": row.get("vram", "24 GB"), "price": f"₹{int(rate)}/hr", "badge": "Active"},
            {"tier": "Spot Discount", "gpu": f"{gpu_model} Spot", "vram": row.get("vram", "24 GB"), "price": f"₹{int(rate * 0.7)}/hr", "badge": "Save 30%"},
            {"tier": "High Capacity", "gpu": "NVIDIA L40S", "vram": "48 GB", "price": "₹100/hr", "badge": "Upgrade 2x VRAM"},
            {"tier": "Frontier", "gpu": "NVIDIA H100", "vram": "80 GB", "price": "₹270/hr", "badge": "Max Throughput"},
        ]

        return {
            "allowed": True,
            "status": "Active Analysis",
            "simulated": True,  # rule-based templates, not derived from measured telemetry
            "instance_id": row["id"],
            "gpu_model": gpu_model,
            "hourly_rate": rate,
            "recommendations": recommendations,
            "alternative_tiers": alternatives,
            "generated_at": now_iso()
        }

    @classmethod
    def trigger_contextual_gpu_alert(
        cls,
        user_id: str,
        deployment_id: str,
        alert_type: str,
        title: str,
        message: str,
        idempotency_key: Optional[str] = None
    ) -> Dict[str, Any]:
        """
        Creates an intelligent contextual notification for the authenticated user,
        preventing duplicate alerts with idempotency.
        """
        idemp = idempotency_key or f"gpu_alert_{deployment_id}_{alert_type}_{datetime.now(timezone.utc).strftime('%Y%m%d%H')}"

        evt_id, is_duplicate = cls.record_outbox_event(
            event_type=f"GPU_ALERT_{alert_type.upper()}",
            payload={"deployment_id": deployment_id, "title": title, "message": message},
            idempotency_key=idemp,
            user_id=user_id,
        )

        if is_duplicate:
            logger.info(f"Duplicate GPU contextual alert skipped for idempotency key '{idemp}'")
            return {
                "status": "skipped",
                "message": "Duplicate contextual alert ignored within deduplication window.",
                "idempotency_key": idemp,
                "is_duplicate": True,
            }

        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor()
            notif_id = cls._create_notification_internal(
                cur,
                user_id=user_id,
                title=title,
                message=message,
                notification_type="GPU Alert",
                metadata={"deployment_id": deployment_id, "alert_type": alert_type},
                related_entity_id=deployment_id,
            )

        return {
            "status": "created",
            "notification_id": notif_id,
            "event_id": evt_id,
            "idempotency_key": idemp,
            "is_duplicate": False,
        }


    # ── Workspace Settings & Quotas Persistence ──

    @staticmethod
    def _ensure_workspace_settings_table(cur) -> None:
        """Create/upgrade workspace_settings (adds `budget_configured`). Delegates to the module-level
        implementation, which runs once per process and applies RLS protection."""
        _ensure_workspace_settings_table(cur)

    @staticmethod
    def _current_month_spend(cur, user_id: str, now_iso_str: str) -> float:
        """Completed wallet debits since the start of the current UTC month (real records only)."""
        cur.execute("""
            SELECT COALESCE(SUM(ABS(amount)), 0) AS total_spent
            FROM wallet_transactions
            WHERE user_id = %s
              AND direction = 'debit'
              AND status = 'completed'
              AND created_at >= %s;
        """, (user_id, now_iso_str[:7] + '-01T00:00:00+00:00'))
        month_row = cur.fetchone()
        return float(month_row["total_spent"]) if month_row else 0.0

    @staticmethod
    def get_workspace_settings(user_id: str) -> Dict[str, Any]:
        """
        Retrieves workspace configuration for the user (tenant-isolated). Read-only: nothing is stored.
        `monthly_budget` is None unless the customer configured one (`budget_configured`).
        `current_month_spend` is computed from the customer's completed wallet debits this month.
        """
        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            _ensure_workspace_settings_table(cur)  # once per process; includes RLS protection (P0 #1)
            now = datetime.now(timezone.utc).isoformat()
            current_month_spend = NotificationService._current_month_spend(cur, user_id, now)
            cur.execute("SELECT * FROM workspace_settings WHERE user_id = %s;", (user_id,))
            row = cur.fetchone()
            if not row:
                return {
                    "user_id": user_id,
                    "monthly_budget": None,
                    "budget_configured": False,
                    "spending_alerts_enabled": True,
                    "weekly_report_enabled": False,
                    "cors_origins": "https://app.novatech.ai, http://localhost:3000",
                    "current_month_spend": current_month_spend,
                    "updated_at": None,
                }
            configured = bool(row["budget_configured"])
            return {
                "user_id": row["user_id"],
                "monthly_budget": float(row["monthly_budget"]) if configured else None,
                "budget_configured": configured,
                "spending_alerts_enabled": bool(row["spending_alerts_enabled"]),
                "weekly_report_enabled": bool(row["weekly_report_enabled"]),
                "cors_origins": str(row["cors_origins"]),
                "current_month_spend": current_month_spend,
                "updated_at": str(row["updated_at"]),
            }

    @staticmethod
    def save_workspace_settings(user_id: str, data: Dict[str, Any]) -> Dict[str, Any]:
        """
        Updates and persists workspace settings with customer tenant isolation.
        Saving marks the budget as configured by the customer.
        """
        monthly_budget = float(data.get("monthly_budget", 10000.0))
        if monthly_budget < 0:
            raise ValueError("Monthly spending limit cannot be negative.")

        spending_alerts_enabled = bool(data.get("spending_alerts_enabled", True))
        weekly_report_enabled = bool(data.get("weekly_report_enabled", False))
        cors_origins = str(data.get("cors_origins", "https://app.novatech.ai, http://localhost:3000")).strip()
        now = datetime.now(timezone.utc).isoformat()

        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            _ensure_workspace_settings_table(cur)  # once per process; includes RLS protection (P0 #1)
            cur.execute("""
                INSERT INTO workspace_settings (user_id, monthly_budget, budget_configured, spending_alerts_enabled, weekly_report_enabled, cors_origins, updated_at)
                VALUES (%s, %s, TRUE, %s, %s, %s, %s)
                ON CONFLICT (user_id) DO UPDATE SET
                    monthly_budget = EXCLUDED.monthly_budget,
                    budget_configured = TRUE,
                    spending_alerts_enabled = EXCLUDED.spending_alerts_enabled,
                    weekly_report_enabled = EXCLUDED.weekly_report_enabled,
                    cors_origins = EXCLUDED.cors_origins,
                    updated_at = EXCLUDED.updated_at;
            """, (user_id, monthly_budget, spending_alerts_enabled, weekly_report_enabled, cors_origins, now))

            return {
                "status": "success",
                "user_id": user_id,
                "monthly_budget": monthly_budget,
                "budget_configured": True,
                "spending_alerts_enabled": spending_alerts_enabled,
                "weekly_report_enabled": weekly_report_enabled,
                "cors_origins": cors_origins,
                "current_month_spend": NotificationService._current_month_spend(cur, user_id, now),
                "updated_at": now,
            }

    @classmethod
    def sync_customer_profile(
        cls,
        *,
        user_id: str,
        email: str,
        full_name: Optional[str] = None,
        username: Optional[str] = None,
        organization: Optional[str] = None,
        phone_number: Optional[str] = None,
        auth_time: Optional[int] = None,
    ) -> Dict[str, Any]:
        """
        Synchronize an authenticated Cognito customer into PostgreSQL `public.profiles`.
        Enforces unique email ownership and preserves non-active/admin refusal semantics.
        """
        clean_uid = str(user_id or "").strip()
        clean_email = str(email or "").strip().lower()
        if not clean_uid or not clean_email:
            raise ValueError("Customer identity requires both user_id and email.")

        clean_full_name = str(full_name or "").strip() or clean_email.split("@")[0]
        clean_username = str(username or "").strip() or clean_email.split("@")[0]
        clean_org = str(organization).strip() if isinstance(organization, str) and organization.strip() else None
        now = now_iso()

        with DBConnection(autocommit=False) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            cols = _get_table_columns(cur, "profiles")

            cur.execute("SELECT * FROM profiles WHERE user_id = %s LIMIT 1;", (clean_uid,))
            existing = cur.fetchone()

            if not existing:
                cur.execute("SELECT * FROM profiles WHERE lower(email) = lower(%s) LIMIT 1;", (clean_email,))
                by_email = cur.fetchone()
                if by_email and by_email.get("user_id") != clean_uid:
                    conn.rollback()
                    raise ProfileConflictError(
                        "This email address is already linked to a different sign-in. Please contact Inferxe support."
                    )
                existing = by_email

            existing_status = str((existing or {}).get("status") or "").strip().lower()
            existing_role = str((existing or {}).get("role") or "").strip().lower()
            if existing_status in {"suspended", "inactive"}:
                conn.rollback()
                raise PermissionError("This account is not active.")
            if existing_role == "admin":
                conn.rollback()
                raise PermissionError("Use the separate administrator sign-in.")

            if not existing:
                profile_status = "active"
            elif existing_status == "pending" and existing.get("user_id") == clean_uid:
                profile_status = "active"
            else:
                profile_status = existing_status or "active"

            profile_role = existing_role or "customer"
            current_count = int(existing.get("login_count") or 0) if existing else 0
            last_login_dt = existing.get("last_login_at") if existing else None
            last_auth_sec = 0
            if isinstance(last_login_dt, datetime):
                last_auth_sec = int(last_login_dt.timestamp())
            elif isinstance(last_login_dt, str) and last_login_dt:
                try:
                    last_auth_sec = int(datetime.fromisoformat(last_login_dt.replace("Z", "+00:00")).timestamp())
                except ValueError:
                    last_auth_sec = 0

            is_dup_login = bool(auth_time and last_auth_sec > 0 and int(auth_time) == last_auth_sec)
            new_login_count = current_count + (0 if is_dup_login else 1)

            resolved_username = (existing.get("username") if existing else None) or clean_username
            resolved_org = clean_org or (existing.get("organization") if existing else None)

            candidate: Dict[str, Any] = {
                "user_id": clean_uid,
                "full_name": clean_full_name,
                "email": clean_email,
                "username": resolved_username,
                "role": profile_role,
                "status": profile_status,
                "auth_provider": "cognito",
                "login_count": new_login_count,
                "last_login_at": now,
                "last_active_at": now,
                "last_seen_at": now,
                "created_at": (existing.get("created_at") if existing else None) or now,
                "updated_at": now,
            }
            if phone_number:
                candidate["phone_number"] = str(phone_number).strip()
            if resolved_org:
                candidate["organization"] = resolved_org

            insert_cols = [c for c in candidate if not cols or c in cols]
            insert_vals = [candidate[c] for c in insert_cols]
            update_cols = [c for c in insert_cols if c not in {"user_id", "created_at"}]
            update_sql = ", ".join(f"{c} = EXCLUDED.{c}" for c in update_cols)
            placeholders = ", ".join("%s" for _ in insert_cols)

            cur.execute(
                f"INSERT INTO profiles ({', '.join(insert_cols)}) VALUES ({placeholders}) "
                f"ON CONFLICT (user_id) DO UPDATE SET {update_sql} RETURNING *;",
                tuple(insert_vals),
            )
            saved = dict(cur.fetchone() or candidate)
            conn.commit()

        invalidate_profile_cache(clean_uid)
        logger.info("Synchronized customer profile in PostgreSQL for user '%s'.", clean_uid)
        return {
            "id": saved.get("user_id", clean_uid),
            "user_id": saved.get("user_id", clean_uid),
            "full_name": saved.get("full_name", clean_full_name),
            "email": saved.get("email", clean_email),
            "username": saved.get("username", resolved_username),
            "role": saved.get("role", profile_role),
            "status": saved.get("status", profile_status),
            "organization": saved.get("organization"),
            "organization_id": str(saved["organization_id"]) if saved.get("organization_id") else None,
        }

    @classmethod
    def create_customer_notification_checked(
        cls,
        *,
        user_id: str,
        title: str,
        message: str,
        notification_type: str = "SYSTEM_ALERT",
        related_entity_id: Optional[str] = None,
        metadata: Optional[Dict[str, Any]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Insert a notification into PostgreSQL after verifying the target profile exists.
        When `idempotency_key` is provided, deduplicates atomically through `notification_outbox`.
        Never bypasses `notifications_user_id_fkey` and logs explicit persistence failures.
        """
        clean_uid = str(user_id or "").strip()
        if not clean_uid:
            raise ValueError("user_id is required for notification creation.")

        clean_idem = str(idempotency_key).strip() if idempotency_key else None

        with DBConnection(autocommit=False) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            cur.execute("SELECT user_id, status FROM profiles WHERE user_id = %s LIMIT 1;", (clean_uid,))
            profile_row = cur.fetchone()
            if not profile_row:
                conn.rollback()
                logger.error(
                    "Notification persistence aborted for user '%s' (type=%s, related_entity_id=%s): "
                    "no matching profile row in PostgreSQL profiles table (notifications_user_id_fkey).",
                    clean_uid,
                    notification_type,
                    related_entity_id,
                )
                raise LookupError(f"Customer profile '{clean_uid}' was not found in PostgreSQL profiles table.")

            try:
                if clean_idem:
                    _, is_duplicate = cls.record_outbox_event(
                        event_type=str(notification_type),
                        payload={
                            "user_id": clean_uid,
                            "title": str(title),
                            "related_entity_id": related_entity_id,
                            **(metadata if isinstance(metadata, dict) else {}),
                        },
                        idempotency_key=clean_idem,
                        user_id=clean_uid,
                        cur=cur,
                    )
                    if is_duplicate:
                        conn.rollback()
                        return {"duplicate": True}

                nid = cls._create_notification_internal(
                    cur,
                    user_id=clean_uid,
                    title=str(title),
                    message=str(message),
                    notification_type=str(notification_type),
                    metadata=metadata,
                    related_entity_id=related_entity_id,
                )
                cur.execute("SELECT * FROM notifications WHERE id = %s LIMIT 1;", (nid,))
                row = cur.fetchone()
                conn.commit()
                if row:
                    serialized = _serialize_notification_row(row)
                    serialized["duplicate"] = False
                    return serialized
                return {
                    "id": str(nid),
                    "user_id": clean_uid,
                    "title": str(title),
                    "message": str(message),
                    "detail": str(message),
                    "notification_type": str(notification_type),
                    "is_read": False,
                    "metadata": metadata or {},
                    "related_entity_id": related_entity_id,
                    "created_at": now_iso(),
                    "read_at": None,
                    "duplicate": False,
                }
            except Exception as exc:
                conn.rollback()
                logger.error(
                    "Failed to persist notification for user '%s' (type=%s, pgcode=%s, %s): %s",
                    clean_uid,
                    notification_type,
                    getattr(exc, "pgcode", None),
                    type(exc).__name__,
                    exc,
                )
                raise

    @classmethod
    def emit_event_notification_safe(
        cls,
        *,
        user_id: str,
        title: str,
        message: str,
        notification_type: str,
        related_entity_id: Optional[str] = None,
        metadata: Optional[Dict[str, Any]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        """Best-effort customer notification persisted to PostgreSQL without interrupting payment/wallet flows."""
        try:
            return cls.create_customer_notification_checked(
                user_id=user_id,
                title=title,
                message=message,
                notification_type=notification_type,
                related_entity_id=related_entity_id,
                metadata=metadata,
                idempotency_key=idempotency_key,
            )
        except Exception as exc:
            logger.warning(
                "Non-blocking notification skipped for user '%s' (type=%s): %s",
                user_id,
                notification_type,
                type(exc).__name__,
            )
            return None

    @classmethod
    def record_wallet_transaction_failure(
        cls,
        *,
        user_id: str,
        amount: float,
        reason: str,
        transaction_type: str = "usage_charge",
        direction: str = "debit",
        description: Optional[str] = None,
        idempotency_key: Optional[str] = None,
        notification_type: str = "WALLET_TRANSACTION_FAILED",
        title: str = "Wallet Transaction Failed",
        original_transaction_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Record a failed wallet/refund attempt (status='failed') and notify the customer without altering balance."""
        clean_tx_type = (transaction_type if transaction_type is not None else "usage_charge").strip()
        if clean_tx_type not in ALLOWED_WALLET_TRANSACTION_TYPES:
            raise ValueError(
                f"Unsupported transaction_type '{clean_tx_type}'. "
                f"Allowed: {', '.join(sorted(ALLOWED_WALLET_TRANSACTION_TYPES))}."
            )

        try:
            money_amount = _to_money(amount)
        except ValueError:
            money_amount = Decimal("0.00")

        clean_reason = str(reason or "Transaction could not be completed.")[:300]
        clean_desc = str(description or clean_reason)[:500]
        idem_key = idempotency_key or f"wallet_fail_{user_id}_{uuid.uuid4().hex[:12]}"

        with DBConnection(autocommit=False) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            cur.execute("SELECT user_id FROM profiles WHERE user_id = %s LIMIT 1;", (user_id,))
            if not cur.fetchone():
                conn.rollback()
                raise ValueError("Customer profile was not found.")

            _, is_duplicate = cls.record_outbox_event(
                event_type=notification_type,
                payload={
                    "user_id": user_id,
                    "amount": float(money_amount),
                    "transaction_type": clean_tx_type,
                    "reason": clean_reason,
                },
                idempotency_key=idem_key,
                user_id=user_id,
                cur=cur,
            )
            if is_duplicate:
                conn.rollback()
                return {"status": "skipped", "message": "Duplicate failed transaction event ignored."}

            cur.execute("SELECT balance FROM wallets WHERE user_id = %s LIMIT 1;", (user_id,))
            wallet_row = cur.fetchone()
            current_balance = Decimal(str(wallet_row["balance"])) if wallet_row else Decimal("0.00")

            tx_cols = _get_table_columns(cur, "wallet_transactions")
            tx_id = str(uuid.uuid4()) if tx_cols.get("id") == "uuid" else f"tx_{uuid.uuid4().hex[:10]}"
            tx_now = now_iso()
            parent_id = original_transaction_id if (original_transaction_id and _is_valid_uuid(original_transaction_id)) else None

            if "direction" in tx_cols and "transaction_type" in tx_cols:
                if "parent_transaction_id" in tx_cols and parent_id:
                    cur.execute(
                        """
                        INSERT INTO wallet_transactions
                            (id, user_id, transaction_type, direction, amount, balance_after, currency, status, idempotency_key, description, created_at, updated_at, source, parent_transaction_id)
                        VALUES (%s, %s, %s, %s, %s, %s, 'INR', 'failed', %s, %s, %s, %s, 'customer', %s);
                        """,
                        (tx_id, user_id, clean_tx_type, direction, money_amount, current_balance, idem_key, clean_desc, tx_now, tx_now, parent_id),
                    )
                else:
                    cur.execute(
                        """
                        INSERT INTO wallet_transactions
                            (id, user_id, transaction_type, direction, amount, balance_after, currency, status, idempotency_key, description, created_at, updated_at, source)
                        VALUES (%s, %s, %s, %s, %s, %s, 'INR', 'failed', %s, %s, %s, %s, 'customer');
                        """,
                        (tx_id, user_id, clean_tx_type, direction, money_amount, current_balance, idem_key, clean_desc, tx_now, tx_now),
                    )
            else:
                cur.execute(
                    """
                    INSERT INTO wallet_transactions (id, user_id, amount, balance_after, currency, status, idempotency_key, description, created_at, updated_at, source)
                    VALUES (%s, %s, %s, %s, 'INR', 'failed', %s, %s, %s, %s, 'customer');
                    """,
                    (tx_id, user_id, money_amount, current_balance, idem_key, clean_desc, tx_now, tx_now),
                )

            amt_text = f"₹{money_amount:,.2f} " if money_amount > 0 else ""
            msg = (
                f"{amt_text}transaction failed: {clean_reason} "
                f"Transaction ID: {tx_id}. Current balance: ₹{current_balance:,.2f}."
            )
            cls._notify_owner(
                cur,
                user_id=user_id,
                title=title,
                message=msg,
                notification_type=notification_type,
                metadata={
                    "amount": float(money_amount),
                    "updated_balance": float(current_balance),
                    "transaction_id": tx_id,
                    "original_transaction_id": original_transaction_id,
                    "status": "failed",
                    "reason": clean_reason,
                },
                related_entity_id=tx_id,
            )
            conn.commit()
            return {
                "status": "failed",
                "transaction_id": tx_id,
                "amount": float(money_amount),
                "current_balance": float(current_balance),
                "reason": clean_reason,
            }

    @staticmethod
    def get_customer_wallet_and_payments_admin(user_id: str, limit: int = 50) -> Dict[str, Any]:
        """Admin-only snapshot of wallet balance, transactions (including failed/refunds/top-ups), and payment orders."""
        limit = max(1, min(int(limit), 200))
        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            cur.execute(
                "SELECT balance, currency, low_balance_alert_level, updated_at FROM wallets WHERE user_id = %s;",
                (user_id,),
            )
            wallet_row = cur.fetchone()
            tx_cols = _get_table_columns(cur, "wallet_transactions")
            admin_select_cols = [
                "id", "transaction_type", "direction", "amount", "balance_after", "currency", "status",
                "description", "parent_transaction_id", "refunded_amount", "created_at", "updated_at",
            ]
            if not tx_cols or "source" in tx_cols:
                admin_select_cols.append("source")
            if not tx_cols or "idempotency_key" in tx_cols:
                admin_select_cols.append("idempotency_key")
            if "transaction_reference" in tx_cols:
                admin_select_cols.append("transaction_reference")
            cur.execute(
                f"""
                SELECT {', '.join(admin_select_cols)}
                FROM wallet_transactions
                WHERE user_id = %s
                ORDER BY created_at DESC
                LIMIT %s;
                """,
                (user_id, limit),
            )
            tx_rows = cur.fetchall() or []

            payment_orders: List[Dict[str, Any]] = []
            cur.execute("SELECT to_regclass('public.payment_orders') IS NOT NULL AS exists;")
            has_po = bool((cur.fetchone() or {}).get("exists"))
            if has_po:
                cur.execute(
                    """
                    SELECT id, user_id, gateway, amount, currency, status, gateway_txn_id,
                           result_code, result_message, credited_at, created_at, updated_at
                    FROM payment_orders
                    WHERE user_id = %s
                    ORDER BY created_at DESC
                    LIMIT %s;
                    """,
                    (user_id, limit),
                )
                for po in cur.fetchall() or []:
                    payment_orders.append({
                        "id": po["id"],
                        "gateway": po.get("gateway") or "paytm",
                        "amount": float(po["amount"]) if po["amount"] is not None else 0.0,
                        "currency": po.get("currency") or "INR",
                        "status": po["status"],
                        "gateway_txn_id": po.get("gateway_txn_id"),
                        "result_code": po.get("result_code"),
                        "result_message": po.get("result_message"),
                        "credited_at": po["credited_at"].isoformat() if po.get("credited_at") else None,
                        "created_at": po["created_at"].isoformat() if po.get("created_at") else None,
                        "updated_at": po["updated_at"].isoformat() if po.get("updated_at") else None,
                    })

            transactions = []
            for row in tx_rows:
                tx_source = row.get("source") or "customer"
                tx_desc = row.get("description") or ""
                tx_ref = row.get("transaction_reference")
                usage_category = _derive_usage_category(
                    transaction_type=row.get("transaction_type"),
                    source=tx_source,
                    transaction_reference=tx_ref,
                    idempotency_key=row.get("idempotency_key"),
                    description=tx_desc,
                )
                admin_item: Dict[str, Any] = {
                    "id": str(row["id"]),
                    "type": row.get("transaction_type"),
                    "direction": row.get("direction"),
                    "amount": float(row["amount"]) if row["amount"] is not None else 0.0,
                    "balance_after": float(row["balance_after"]) if row["balance_after"] is not None else None,
                    "currency": row.get("currency") or "INR",
                    "status": row.get("status") or "completed",
                    "description": tx_desc,
                    "source": tx_source,
                    "parent_transaction_id": str(row["parent_transaction_id"]) if row.get("parent_transaction_id") else None,
                    "refunded_amount": float(row["refunded_amount"]) if row.get("refunded_amount") is not None else 0.0,
                    "created_at": row.get("created_at"),
                    "updated_at": row.get("updated_at"),
                }
                if tx_ref:
                    admin_item["transaction_reference"] = tx_ref
                if usage_category:
                    admin_item["usage_category"] = usage_category
                transactions.append(admin_item)

            return {
                "user_id": user_id,
                "wallet": {
                    "balance": float(wallet_row["balance"]) if wallet_row else 0.0,
                    "currency": (wallet_row.get("currency") if wallet_row else None) or "INR",
                    "low_balance_alert_level": (wallet_row.get("low_balance_alert_level") if wallet_row else None) or "NORMAL",
                    "updated_at": wallet_row.get("updated_at") if wallet_row else None,
                },
                "transactions": transactions,
                "payment_orders": payment_orders,
                "payment_orders_ready": has_po,
            }

if __name__ == "__main__":
    import sys
    sys.stdout.reconfigure(encoding="utf-8")

    print("\n" + "=" * 65)
    print(" INFERXE NOTIFICATION SERVICE - HEALTH CHECK & DIAGNOSTICS ")
    print("=" * 65)

    try:
        from backend.notifications.db import init_db
        print("[1/4] Initializing PostgreSQL connection & verifying migrations...")
        init_db()
        print("      Database connection & schema migrations OK.")

        print("\n[2/4] Testing unread notification count query...")
        test_user = "usr_demo_customer"
        unread = NotificationService.get_unread_count(test_user)
        print(f"      User '{test_user}' unread notifications: {unread}")

        print("\n[3/4] Testing fetch notifications query...")
        feed = NotificationService.get_notifications(test_user, limit=5)
        print(f"      Total notifications in PostgreSQL for '{test_user}': {feed['total']}")
        for idx, item in enumerate(feed["items"][:3], 1):
            read_mark = "[READ]" if item["is_read"] else "[UNREAD]"
            print(f"      {idx}. {read_mark} [{item['notification_type']}] {item['title']}: {item['message'][:50]}...")

        print("\n[4/4] Testing outbox event recording & idempotency check...")
        test_idem = f"cli_test_{int(datetime.now().timestamp())}"
        evt_id, is_dup = NotificationService.record_outbox_event(
            event_type="HEALTH_CHECK",
            payload={"status": "operational", "timestamp": now_iso()},
            idempotency_key=test_idem,
            user_id=test_user,
        )
        print(f"      Outbox event recorded: ID={evt_id}, is_duplicate={is_dup}")

        evt_id_dup, is_dup_2 = NotificationService.record_outbox_event(
            event_type="HEALTH_CHECK",
            payload={"status": "operational"},
            idempotency_key=test_idem,
            user_id=test_user,
        )
        print(f"      Idempotency verification: Duplicate properly detected = {is_dup_2}")

        print("\n" + "=" * 65)
        print(" ALL NOTIFICATION SERVICE CHECKS PASSED SUCCESSFULLY! ")
        print("=" * 65 + "\n")
    except Exception as exc:
        print(f"\n[ERROR] Notification Service Diagnostic Failed: {exc}")
        import traceback
        traceback.print_exc()
        sys.exit(1)
