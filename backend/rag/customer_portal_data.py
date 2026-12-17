"""
Server-verified GPU Portal customer operations support for `/api/chat`.

Security model:
- `verified_user_id` must come strictly from server-side Cognito JWT + `profiles` verification
  in `backend/notifications/main.py`. Request payload `user_id`, `organization_id`, and IDs
  mentioned in prompt text are never trusted for data retrieval.
- Private customer records are never stored in or retrieved from ChromaDB.
- Read-only in this phase: never cancels orders, modifies deployments, initiates payments/top-ups,
  triggers refunds, or invents points/coupons.
"""

from __future__ import annotations

import json
import logging
import re
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Tuple

logger = logging.getLogger("inferxe.rag.customer_portal")

GUEST_SIGNIN_PROMPT = (
    "To access this feature, please log in or create an account first.\n\n"
    "[Login](/login)  [Sign Up](/signup)"
)


def build_guest_signin_prompt(next_path: str, feature_hint: Optional[str] = None) -> str:
    """Return a consistent guest sign-in prompt with Login and Sign Up links preserving `next=`."""
    from urllib.parse import quote

    encoded_next = quote(next_path, safe="")
    prefix = f"{feature_hint} " if feature_hint else ""
    return (
        f"{prefix}To access this feature, please log in or create an account first.\n\n"
        f"[Login](/login?next={encoded_next})  [Sign Up](/signup?next={encoded_next})"
    )

CROSS_ACCOUNT_REFUSAL = (
    "For security and privacy, I can only access orders, usage, wallet, payment, and plan "
    "details belonging to your own signed-in Inferxe account. I cannot view another customer's information."
)

CUSTOMER_DATA_UNAVAILABLE_MESSAGE = (
    "Your live Inferxe account data is temporarily unavailable right now. "
    "Please try again shortly or view your dashboard directly."
)


@dataclass(frozen=True)
class CustomerPortalIntent:
    category: str  # "orders_purchases" | "usage_analysis" | "payment_checkout" | "rewards_discounts"
    is_personal: bool
    cross_account_requested: bool = False


_PERSONAL_PRONOUN_RE = re.compile(
    r"\b(?:my|mine|i|me|i'm|ive|i've|have i|did i|am i|do i)\b",
    re.IGNORECASE,
)

_CROSS_ACCOUNT_RE = re.compile(
    r"\b(?:other\s+(?:user|customer|account|person)|another\s+(?:user|customer|account)|"
    r"someone\s+else'?s|all\s+customers'?|everyone'?s|bob'?s|alice'?s|usr_[a-z0-9_]+|"
    r"sub-[a-z0-9_-]+)\b|"
    r"\b[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z]{2,}\b",
    re.IGNORECASE,
)

_HOW_GENERAL_WALLET_RE = re.compile(
    r"^\s*how\s+(?:does\s+)?(?:the\s+)?(?:wallet|billing)\s+works?\b",
    re.IGNORECASE,
)

_HOW_GENERAL_RENT_RE = re.compile(
    r"\bhow\s+(?:to|do\s+i|can\s+i)\s+(?:rent|reserve|deploy|buy|launch)\s+(?:a|an)?\s*gpus?\b",
    re.IGNORECASE,
)

_GENERAL_GPU_PRICING_RE = re.compile(
    r"\b(?:hourly\s+price|spot\s+pricing|gpu\s+pricing|pricing\s+of\s+gpus|specs?|specifications|"
    r"vram|providers?\s+does\s+inferxe|which\s+gpu\s+for)\b",
    re.IGNORECASE,
)

_ORDERS_RE = re.compile(
    r"\b(?:orders?|purchases?|purchased|bought|order\s+history|order\s+status|"
    r"cancel(?:lation|led|ling)?\s+(?:an?\s+|my\s+)?orders?|cancel\s+my\s+gpu|"
    r"gpu\s+rentals?|my\s+(?:rentals?|instances?|deployments?)|ord-[a-z0-9-]+)\b",
    re.IGNORECASE,
)

_USAGE_RE = re.compile(
    r"\b(?:gpu\s+usage|my\s+usage|usage\s+(?:history|summary|report|trends?|stats?|analytics)|"
    r"monthly\s+usage|how\s+much\s+(?:gpu|compute|did\s+i\s+(?:use|spend)|have\s+i\s+(?:used|spent))|"
    r"(?:gpu|compute)\s+(?:have\s+i|i\s+have|did\s+i|i)\s+used|"
    r"(?:gpu|running|compute)\s+hours?|hours?\s+(?:used|i\s+used)|"
    r"total\s+(?:spend|spending|spent|hours?)|my\s+(?:spend|spending|hours?|tokens?|requests?)|"
    r"instance[- ]wise\s+usage|gpu\s+i\s+used)\b",
    re.IGNORECASE,
)

_PAYMENT_RE = re.compile(
    r"\b(?:wallet\s+balance|my\s+wallet|my\s+balance|check\s+(?:my\s+)?balance|low\s+balance|"
    r"payments?\s+(?:status|history|details|failed|pending|completed|successful)|"
    r"(?:my|recent|last|any|pending|failed|completed|successful)\s+(?:payments?|transactions?|top[- ]?ups?|refunds?)|"
    r"transactions?\s+(?:history|status)|txns?|refunds?|top[- ]?ups?|add\s+money|recharge\s+wallet|"
    r"checkout\s+(?:status|issue|help|payment|process)|did\s+my\s+payment)\b",
    re.IGNORECASE,
)

_REWARDS_RE = re.compile(
    r"\b(?:rewards?|reward\s+points?|reward\s+history|coupons?|discounts?|promo(?:\s*codes?)?|"
    r"promotions?|offers?|referrals?|creator\s+(?:codes?|trials?)|redeem|redemption|"
    r"coupon\s+eligibility|gpu\s+rental\s+offers?|inferxe10|launch50|friend15|youtube1hr)\b",
    re.IGNORECASE,
)


def classify_customer_intent(normalized_query: str) -> Optional[CustomerPortalIntent]:
    """Classify customer-portal operational intents while keeping general GPU/LLM RAG intact."""
    q = (normalized_query or "").strip()
    if not q:
        return None

    low = q.lower()
    if _HOW_GENERAL_WALLET_RE.search(low) or _HOW_GENERAL_RENT_RE.search(low):
        return None

    cross_account = bool(_CROSS_ACCOUNT_RE.search(q))
    has_personal = bool(_PERSONAL_PRONOUN_RE.search(low)) or cross_account

    if _ORDERS_RE.search(low):
        is_personal = has_personal or any(
            k in low
            for k in (
                "order status",
                "order history",
                "previous purchase",
                "current order",
                "current gpu order",
                "cancel",
            )
        )
        return CustomerPortalIntent(
            "orders_purchases",
            is_personal=is_personal,
            cross_account_requested=cross_account,
        )

    if _PAYMENT_RE.search(low):
        return CustomerPortalIntent(
            "payment_checkout",
            is_personal=True,
            cross_account_requested=cross_account,
        )

    if _USAGE_RE.search(low):
        return CustomerPortalIntent(
            "usage_analysis",
            is_personal=True,
            cross_account_requested=cross_account,
        )

    if _REWARDS_RE.search(low):
        if (
            _GENERAL_GPU_PRICING_RE.search(low)
            and "coupon" not in low
            and "reward" not in low
            and "offer" not in low
        ):
            return None
        return CustomerPortalIntent(
            "rewards_discounts",
            is_personal=has_personal or "available" in low or "active" in low or "eligib" in low,
            cross_account_requested=cross_account,
        )

    return None


@dataclass
class CustomerContextOutcome:
    status: str  # "ok" | "auth_required" | "refusal_cross_account" | "customer_data_unavailable"
    category: str
    grounded: bool
    context_text: str = ""
    direct_response: Optional[str] = None
    disclaimer: Optional[str] = None


def _default_supabase_client():
    from backend.database.supabase_client import get_supabase_client

    return get_supabase_client()


def _safe_supabase_user_rows(
    client: Any,
    table: str,
    columns: str,
    user_id: str,
    *,
    sort_field: str = "created_at",
    limit: int = 100,
) -> Tuple[List[Dict[str, Any]], bool]:
    """Read rows for `user_id` safely from Supabase PostgREST or compatible test double."""
    if not client or not user_id:
        return [], False
    try:
        query = client.table(table).select(columns).eq("user_id", user_id)
        if hasattr(query, "order"):
            try:
                query = query.order(sort_field, desc=True)
            except TypeError:
                pass
        if hasattr(query, "limit"):
            query = query.limit(limit)
        res = query.execute()
        data = getattr(res, "data", None)
        if not isinstance(data, list):
            return [], True
        rows = [
            dict(item)
            for item in data
            if isinstance(item, dict) and str(item.get("user_id") or user_id) == user_id
        ]
        rows.sort(key=lambda r: str(r.get(sort_field) or r.get("created_at") or ""), reverse=True)
        return rows[:limit], True
    except Exception as exc:
        logger.warning("Customer portal query failed for table %s (%s).", table, type(exc).__name__)
        return [], False


def _rows_as_dicts(cur: Any, raw_rows: Any) -> List[Dict[str, Any]]:
    """Convert DB-API cursor rows (tuple/list or dict) to plain string-keyed dicts using `cur.description`."""
    if not raw_rows:
        return []
    cols = [str(desc[0]) for desc in (getattr(cur, "description", None) or ()) if desc]
    out: List[Dict[str, Any]] = []
    for row in raw_rows:
        if isinstance(row, Mapping):
            out.append({str(k): v for k, v in row.items()})
        elif cols and isinstance(row, (tuple, list)):
            out.append({cols[i]: row[i] for i in range(min(len(cols), len(row)))})
    return out


def _safe_pg_gpu_deployments(user_id: str) -> List[Dict[str, Any]]:
    """Read supplemental legacy `gpu_deployments` rows when PostgreSQL is configured."""
    try:
        from backend.notifications.db import DBConnection, _resolve_notifications_dsn

        if not _resolve_notifications_dsn():
            return []
        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor()
            cur.execute(
                """
                SELECT id, name, model, gpu, vram, region, hourly_rate, status, created_at, updated_at
                FROM gpu_deployments
                WHERE user_id = %s
                ORDER BY created_at DESC
                LIMIT 25;
                """,
                (user_id,),
            )
            return _rows_as_dicts(cur, cur.fetchall())
    except Exception:
        return []


def _format_duration_hours(duration_minutes: Any) -> str:
    try:
        mins = int(duration_minutes)
    except (TypeError, ValueError):
        return "unspecified duration"
    if mins <= 0:
        return "0 mins"
    if mins >= 60:
        hrs = mins / 60.0
        return f"{hrs:.1f} hrs ({mins} mins)" if mins % 60 else f"{int(hrs)} hrs"
    return f"{mins} mins"


def _parse_details(raw: Any) -> Dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, dict) else {}
        except Exception:
            return {}
    return {}


def _fmt_money(amount: Any, currency: Any = "INR") -> str:
    curr = str(currency or "INR").strip().upper() or "INR"
    try:
        val = float(amount)
        return f"{curr} {val:,.2f}"
    except (TypeError, ValueError):
        return f"{curr} 0.00"


def _parse_iso_dt(raw: Any) -> Optional[datetime]:
    if not raw:
        return None
    text = str(raw).strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        return None


def _get_wallet_balance_safe(
    user_id: str,
    *,
    supabase_client_getter: Optional[Callable[[], Any]] = None,
) -> Tuple[Optional[Dict[str, Any]], bool]:
    try:
        from backend.notifications.db import _resolve_notifications_dsn
        from backend.notifications.service import NotificationService

        if _resolve_notifications_dsn():
            res = NotificationService.get_wallet_balance(user_id=user_id)
            if isinstance(res, dict):
                return dict(res), True
    except Exception as exc:
        logger.warning("Wallet balance PG lookup failed (%s).", type(exc).__name__)

    client = (supabase_client_getter or _default_supabase_client)()
    rows, ok = _safe_supabase_user_rows(
        client,
        "wallets",
        "user_id,balance,currency,low_balance_alert_level,updated_at",
        user_id,
        sort_field="updated_at",
        limit=1,
    )
    if not ok:
        return None, False
    if not rows:
        return {
            "user_id": user_id,
            "balance": 0.0,
            "currency": "INR",
            "low_balance_alert_level": "NORMAL",
            "updated_at": None,
        }, True
    row = rows[0]
    return {
        "user_id": user_id,
        "balance": float(row.get("balance") or 0.0),
        "currency": row.get("currency") or "INR",
        "low_balance_alert_level": row.get("low_balance_alert_level") or "NORMAL",
        "updated_at": row.get("updated_at"),
    }, True


def _get_wallet_transactions_safe(
    user_id: str,
    limit: int = 100,
    *,
    supabase_client_getter: Optional[Callable[[], Any]] = None,
) -> Tuple[List[Dict[str, Any]], bool]:
    try:
        from backend.notifications.db import _resolve_notifications_dsn
        from backend.notifications.service import NotificationService

        if _resolve_notifications_dsn():
            res = NotificationService.fetch_wallet_transaction_history(user_id=user_id, limit=limit, offset=0)
            txns = res.get("transactions") if isinstance(res, dict) else []
            return (list(txns) if isinstance(txns, list) else []), True
    except Exception as exc:
        logger.warning("Wallet transactions PG lookup failed (%s).", type(exc).__name__)

    client = (supabase_client_getter or _default_supabase_client)()
    rows, ok = _safe_supabase_user_rows(
        client,
        "wallet_transactions",
        "id,user_id,amount,balance_after,currency,status,description,created_at,transaction_type,direction",
        user_id,
        sort_field="created_at",
        limit=limit,
    )
    if not ok:
        return [], False
    normalized = [
        {
            "id": r.get("id"),
            "type": r.get("transaction_type"),
            "direction": r.get("direction"),
            "amount": float(r.get("amount") or 0.0),
            "currency": r.get("currency") or "INR",
            "status": r.get("status") or "unknown",
            "description": r.get("description") or "",
            "balance_after": float(r["balance_after"]) if r.get("balance_after") is not None else None,
            "created_at": r.get("created_at"),
        }
        for r in rows
    ]
    return normalized, True


def _get_payment_orders_safe(user_id: str) -> Tuple[List[Dict[str, Any]], bool, bool]:
    """Check `public.payment_orders` existence with `to_regclass` before querying (never runs migrations)."""
    try:
        from backend.notifications.db import DBConnection, _resolve_notifications_dsn

        if not _resolve_notifications_dsn():
            return [], False, False
        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor()
            cur.execute("SELECT to_regclass('public.payment_orders') AS reg;")
            reg_rows = _rows_as_dicts(cur, [cur.fetchone()])
            if not reg_rows or not reg_rows[0].get("reg"):
                return [], True, False
            cur.execute(
                """
                SELECT id, amount, currency, status, result_code, result_message, credited_at, created_at
                FROM payment_orders
                WHERE user_id = %s
                ORDER BY created_at DESC
                LIMIT 20;
                """,
                (user_id,),
            )
            return _rows_as_dicts(cur, cur.fetchall()), True, True
    except Exception as exc:
        logger.warning("payment_orders check/query failed (%s).", type(exc).__name__)
        return [], False, False


def _build_payment_context(
    verified_user_id: str,
    *,
    supabase_client_getter: Optional[Callable[[], Any]] = None,
) -> CustomerContextOutcome:
    wallet_data, bal_ok = _get_wallet_balance_safe(
        verified_user_id, supabase_client_getter=supabase_client_getter
    )
    txns, tx_ok = _get_wallet_transactions_safe(
        verified_user_id, limit=100, supabase_client_getter=supabase_client_getter
    )
    payment_orders, po_ok, po_table_exists = _get_payment_orders_safe(verified_user_id)

    if not bal_ok and not tx_ok and not po_ok:
        return CustomerContextOutcome(
            status="customer_data_unavailable",
            category="payment_checkout",
            grounded=False,
            direct_response=CUSTOMER_DATA_UNAVAILABLE_MESSAGE,
        )

    status_counts: Dict[str, int] = {}
    type_counts: Dict[str, int] = {}
    for tx in txns:
        st = str(tx.get("status") or "unknown").strip().lower()
        tt = str(tx.get("type") or tx.get("transaction_type") or "unknown").strip().lower()
        status_counts[st] = status_counts.get(st, 0) + 1
        type_counts[tt] = type_counts.get(tt, 0) + 1

    lines: List[str] = ["Verified Customer Wallet, Payment & Checkout Summary"]
    if bal_ok and wallet_data is not None:
        lines.append(
            f"- Wallet balance: {_fmt_money(wallet_data.get('balance'), wallet_data.get('currency'))} "
            f"(alert_level={wallet_data.get('low_balance_alert_level') or 'NORMAL'}"
            + (f", updated={str(wallet_data.get('updated_at'))[:19]}" if wallet_data.get("updated_at") else ", no activity timestamp yet")
            + ")"
        )
    else:
        lines.append("- Wallet balance: temporarily unavailable")

    if tx_ok:
        lines.append(
            f"- Wallet transactions recorded: {len(txns)} | "
            f"statuses: completed={status_counts.get('completed', 0)}, pending={status_counts.get('pending', 0)}, "
            f"failed={status_counts.get('failed', 0)}, reversed={status_counts.get('reversed', 0)} | "
            f"types: top_up={type_counts.get('top_up', 0)}, usage_charge={type_counts.get('usage_charge', 0)}, refund={type_counts.get('refund', 0)}"
        )
        if txns:
            lines.append("- Recent wallet transactions (newest first):")
            for tx in txns[:10]:
                lines.append(
                    f"  * [{str(tx.get('created_at') or '')[:19]}] type={tx.get('type') or 'unknown'} "
                    f"({tx.get('direction') or ''}) amount={_fmt_money(tx.get('amount'), tx.get('currency'))} "
                    f"status={tx.get('status') or 'unknown'} "
                    + (f"balance_after={_fmt_money(tx.get('balance_after'), tx.get('currency'))} " if tx.get("balance_after") is not None else "")
                    + (f"desc={tx.get('description')}" if tx.get("description") else "")
                )
        else:
            lines.append("- No wallet transactions are recorded on this account yet.")
    else:
        lines.append("- Wallet transactions: temporarily unavailable")

    if po_ok:
        if not po_table_exists:
            lines.append("- Online payment gateway orders (payment_orders): table not migrated/enabled yet; no gateway orders queried.")
        elif payment_orders:
            po_counts: Dict[str, int] = {}
            for po in payment_orders:
                st = str(po.get("status") or "unknown").strip().lower()
                po_counts[st] = po_counts.get(st, 0) + 1
            lines.append(
                f"- Payment gateway orders ({len(payment_orders)}): "
                f"success={po_counts.get('success', 0)}, pending={po_counts.get('pending', 0)}, "
                f"created={po_counts.get('created', 0)}, failed={po_counts.get('failed', 0)}"
            )
            for po in payment_orders[:6]:
                lines.append(
                    f"  * {po.get('id')}: {_fmt_money(po.get('amount'), po.get('currency'))}, "
                    f"status={po.get('status')}, date={str(po.get('created_at') or '')[:19]}"
                    + (f", message={po.get('result_message')}" if po.get("result_message") else "")
                )
        else:
            lines.append("- Online payment gateway orders (payment_orders): 0 orders recorded.")

    lines.append(
        "- Transaction status guide: completed = settled in wallet; pending = awaiting gateway confirmation; "
        "failed = payment/charge rejected and not credited; refund/reversed = credited back against an earlier debit. "
        "Checkout & top-ups run on /dashboard/app/checkout and /dashboard/app/billing. "
        "Initiating payments, wallet top-ups, or refunds through the chatbot is disabled (read-only mode)."
    )

    return CustomerContextOutcome(
        status="ok",
        category="payment_checkout",
        grounded=True,
        context_text="\n".join(lines),
    )


def _build_rewards_context(
    verified_user_id: str,
    *,
    supabase_client_getter: Optional[Callable[[], Any]] = None,
) -> CustomerContextOutcome:
    client = (supabase_client_getter or _default_supabase_client)()
    plans, plans_ok = _safe_supabase_user_rows(
        client,
        "customer_plans",
        "user_id,tier,trial_started_at,trial_ends_at,updated_at",
        verified_user_id,
        sort_field="updated_at",
        limit=1,
    )

    lines = [
        "Verified Rewards, Discounts & Promotions Summary",
        "- Backend-verified offers:",
        "  * Spot GPU Discount: Spot pricing tiers advertise ~30% savings compared to on-demand GPU hourly rates when available.",
    ]

    if plans_ok:
        if plans:
            p = plans[0]
            lines.append(
                f"  * Account plan (customer_plans): tier={p.get('tier') or 'standard'}"
                + (f", trial_started={str(p.get('trial_started_at'))[:19]}" if p.get("trial_started_at") else "")
                + (f", trial_ends={str(p.get('trial_ends_at'))[:19]}" if p.get("trial_ends_at") else "")
            )
        else:
            lines.append("  * Account plan (customer_plans): no active custom plan or trial record on this account.")
    else:
        lines.append("  * Account plan (customer_plans): backend plan lookup temporarily unavailable.")

    lines.extend(
        [
            "- Frontend demo checkout coupons (simulated client-side on /dashboard/app/checkout and /dashboard/app/rewards; NOT backend-verified):",
            "  * INFERXE10: 10% off (Standard demo checkout coupon)",
            "  * LAUNCH50: INR 500 off (Launch demo checkout coupon)",
            "  * FRIEND15: 15% off (Referral friend demo checkout coupon)",
            "- Frontend demo creator trial codes (local UI demo state only on /dashboard/app/rewards; NOT persisted in backend):",
            "  * YOUTUBE1HR (YouTube Creator Trial), CREATOR1HR (Creator Partner Trial), REACH1HR (Promotion Partner Trial) — 1-hour demo trial",
            "- Integrity & read-only notice: Inferxe does not currently store per-customer reward points, reward history, referral counts, "
            "or coupon redemption status in the backend database. No coupon or reward redemption has been performed through this chat.",
        ]
    )

    return CustomerContextOutcome(
        status="ok",
        category="rewards_discounts",
        grounded=True,
        context_text="\n".join(lines),
    )


def _get_workspace_settings_safe(user_id: str) -> Tuple[Optional[Dict[str, Any]], bool]:
    try:
        from backend.notifications.db import _resolve_notifications_dsn
        from backend.notifications.service import NotificationService

        if not _resolve_notifications_dsn():
            return None, False
        res = NotificationService.get_workspace_settings(user_id=user_id)
        return (dict(res) if isinstance(res, dict) else None), True
    except Exception:
        return None, False


def _build_usage_context(
    verified_user_id: str,
    *,
    supabase_client_getter: Optional[Callable[[], Any]] = None,
    now_utc: Optional[datetime] = None,
) -> CustomerContextOutcome:
    get_sb = supabase_client_getter or _default_supabase_client
    client = get_sb()
    now_dt = now_utc or datetime.now(timezone.utc)
    current_month_prefix = now_dt.strftime("%Y-%m")

    deployments, deps_ok = _safe_supabase_user_rows(
        client,
        "deployments",
        "id,user_id,name,model_name,gpu_model,region,status,hourly_rate,currency,started_at,stopped_at,created_at",
        verified_user_id,
        sort_field="created_at",
        limit=100,
    )
    orders, orders_ok = _safe_supabase_user_rows(
        client,
        "orders",
        "id,user_id,order_number,item_name,duration_minutes,total_cost,currency,status,order_date,created_at",
        verified_user_id,
        sort_field="order_date",
        limit=100,
    )
    inf_rows, inf_ok = _safe_supabase_user_rows(
        client,
        "inference_requests",
        "id,user_id,model_name,provider_name,input_tokens,output_tokens,latency_ms,status,cost,created_at",
        verified_user_id,
        sort_field="created_at",
        limit=500,
    )
    txns, tx_ok = _get_wallet_transactions_safe(verified_user_id, limit=100)
    settings_data, _ = _get_workspace_settings_safe(verified_user_id)

    if not deps_ok and not orders_ok and not inf_ok and not tx_ok:
        return CustomerContextOutcome(
            status="customer_data_unavailable",
            category="usage_analysis",
            grounded=False,
            direct_response=CUSTOMER_DATA_UNAVAILABLE_MESSAGE,
        )

    # 1. GPU Runtime Hours from actual deployment timestamps
    total_gpu_hours = 0.0
    monthly_gpu_hours = 0.0
    gpu_model_hours: Dict[str, float] = {}
    instance_summaries: List[str] = []
    running_now_count = 0

    for d in deployments:
        status_str = str(d.get("status") or "unknown").strip().lower()
        if status_str == "running":
            running_now_count += 1
        started_dt = _parse_iso_dt(d.get("started_at"))
        stopped_dt = _parse_iso_dt(d.get("stopped_at"))
        hours: Optional[float] = None
        ongoing = False
        if started_dt is not None:
            if stopped_dt is not None and stopped_dt >= started_dt:
                hours = (stopped_dt - started_dt).total_seconds() / 3600.0
            elif status_str in ("running", "active"):
                hours = max(0.0, (now_dt - started_dt).total_seconds() / 3600.0)
                ongoing = True

        gpu_label = str(d.get("gpu_model") or "GPU").strip() or "GPU"
        if hours is not None:
            total_gpu_hours += hours
            gpu_model_hours[gpu_label] = gpu_model_hours.get(gpu_label, 0.0) + hours
            if started_dt and started_dt.strftime("%Y-%m") == current_month_prefix:
                monthly_gpu_hours += hours
            rate_val = float(d.get("hourly_rate") or 0.0)
            est_run_cost = f", accrued_estimate={_fmt_money(hours * rate_val, d.get('currency'))}" if rate_val > 0 else ""
            timing_note = " (ongoing)" if ongoing else ""
            instance_summaries.append(
                f"  * {d.get('name') or 'GPU Instance'} ({gpu_label}, status={status_str}): "
                f"{hours:.2f} hrs{timing_note}{est_run_cost}"
            )
        else:
            instance_summaries.append(
                f"  * {d.get('name') or 'GPU Instance'} ({gpu_label}, status={status_str}): runtime timestamps unavailable"
            )

    # 2. Orders Spend & Ordered Duration
    order_spend_by_curr: Dict[str, float] = {}
    monthly_order_spend_by_curr: Dict[str, float] = {}
    ordered_minutes_total = 0
    for o in orders:
        st = str(o.get("status") or "").strip().lower()
        if st == "cancelled":
            continue
        curr = str(o.get("currency") or "INR").strip().upper() or "INR"
        try:
            cost_val = float(o.get("total_cost") or 0.0)
        except (TypeError, ValueError):
            cost_val = 0.0
        order_spend_by_curr[curr] = order_spend_by_curr.get(curr, 0.0) + cost_val
        date_str = str(o.get("order_date") or o.get("created_at") or "")
        if date_str.startswith(current_month_prefix):
            monthly_order_spend_by_curr[curr] = monthly_order_spend_by_curr.get(curr, 0.0) + cost_val
        try:
            ordered_minutes_total += max(0, int(o.get("duration_minutes") or 0))
        except (TypeError, ValueError):
            pass

    # 3. Wallet usage_charge debits & refunds
    wallet_debits_by_curr: Dict[str, float] = {}
    monthly_wallet_debits_by_curr: Dict[str, float] = {}
    for tx in txns:
        if str(tx.get("direction") or "").lower() == "debit" and str(tx.get("status") or "").lower() == "completed":
            curr = str(tx.get("currency") or "INR").strip().upper() or "INR"
            amt = float(tx.get("amount") or 0.0)
            wallet_debits_by_curr[curr] = wallet_debits_by_curr.get(curr, 0.0) + amt
            if str(tx.get("created_at") or "").startswith(current_month_prefix):
                monthly_wallet_debits_by_curr[curr] = monthly_wallet_debits_by_curr.get(curr, 0.0) + amt

    # 4. Inference request metrics
    inf_total = len(inf_rows)
    inf_monthly = sum(1 for r in inf_rows if str(r.get("created_at") or "").startswith(current_month_prefix))
    inf_success = sum(1 for r in inf_rows if str(r.get("status") or "").strip().lower() == "success")
    in_tokens = sum(int(r.get("input_tokens") or 0) for r in inf_rows)
    out_tokens = sum(int(r.get("output_tokens") or 0) for r in inf_rows)
    inf_cost = sum(float(r.get("cost") or 0.0) for r in inf_rows)

    def _fmt_curr_map(m: Dict[str, float]) -> str:
        if not m:
            return "0.00"
        return ", ".join(_fmt_money(v, k) for k, v in sorted(m.items()))

    lines = [
        f"Verified Customer Usage & Spending Summary (UTC Month: {current_month_prefix})",
        f"- Active running GPU instances right now: {running_now_count} (total deployments recorded: {len(deployments)})",
        f"- Calculated GPU runtime from deployment timestamps: {total_gpu_hours:.2f} hrs total ({monthly_gpu_hours:.2f} hrs in {current_month_prefix})",
        f"- Ordered GPU time (non-cancelled orders): {ordered_minutes_total / 60.0:.2f} hrs across {len(orders)} orders",
        f"- Total order spending (non-cancelled): {_fmt_curr_map(order_spend_by_curr)} (this month: {_fmt_curr_map(monthly_order_spend_by_curr)})",
        f"- Wallet debit transactions (completed): {_fmt_curr_map(wallet_debits_by_curr)} (this month: {_fmt_curr_map(monthly_wallet_debits_by_curr)})" if tx_ok else "- Wallet debit transactions: database pool not connected in this lookup",
        f"- Inference API requests: {inf_total} total ({inf_monthly} this month), successful={inf_success}, failed={inf_total - inf_success}, input_tokens={in_tokens:,}, output_tokens={out_tokens:,}, recorded_inference_cost={inf_cost:.4f}",
    ]

    if settings_data and settings_data.get("budget_configured"):
        lines.append(f"- Configured monthly spend budget: INR {float(settings_data.get('monthly_budget') or 0):,.2f}")

    if gpu_model_hours:
        breakdown = ", ".join(f"{k}: {v:.2f} hrs" for k, v in sorted(gpu_model_hours.items()))
        lines.append(f"- GPU runtime by GPU model: {breakdown}")
    if instance_summaries:
        lines.append("- GPU instance-wise usage:")
        lines.extend(instance_summaries[:6])

    lines.append(
        "- Telemetry disclosure: Runtime hours and spend above are computed strictly from real deployment timestamps, "
        "orders, inference_requests, and wallet_transactions. Live GPU utilization %, VRAM %, and temperature telemetry "
        "in monitoring endpoints are currently simulated placeholders (no live GPU telemetry agent connected), never real hardware readings."
    )

    return CustomerContextOutcome(
        status="ok",
        category="usage_analysis",
        grounded=True,
        context_text="\n".join(lines),
    )


def _build_orders_context(
    verified_user_id: str,
    *,
    supabase_client_getter: Optional[Callable[[], Any]] = None,
    pg_deployments_getter: Optional[Callable[[str], List[Dict[str, Any]]]] = None,
) -> CustomerContextOutcome:
    get_sb = supabase_client_getter or _default_supabase_client
    client = get_sb()

    orders, orders_ok = _safe_supabase_user_rows(
        client,
        "orders",
        "id,user_id,order_number,deployment_id,item_name,provider_name,order_date,duration_minutes,total_cost,currency,status,details,created_at,updated_at",
        verified_user_id,
        sort_field="order_date",
        limit=50,
    )
    deployments, deps_ok = _safe_supabase_user_rows(
        client,
        "deployments",
        "id,user_id,name,model_name,gpu_model,region,status,hourly_rate,currency,provider_id,started_at,stopped_at,created_at,updated_at",
        verified_user_id,
        sort_field="created_at",
        limit=50,
    )
    legacy_deps = (pg_deployments_getter or _safe_pg_gpu_deployments)(verified_user_id)

    if not orders_ok and not deps_ok and not legacy_deps:
        return CustomerContextOutcome(
            status="customer_data_unavailable",
            category="orders_purchases",
            grounded=False,
            direct_response=CUSTOMER_DATA_UNAVAILABLE_MESSAGE,
        )

    status_counts: Dict[str, int] = {}
    for row in orders:
        st = str(row.get("status") or "unknown").strip().lower()
        status_counts[st] = status_counts.get(st, 0) + 1

    lines: List[str] = [
        "Verified Customer Account Summary: Orders, Purchases & GPU Instances",
        f"- Orders available: {'yes' if orders_ok else 'unavailable'} | Total orders recorded: {len(orders)}",
        f"- Order status breakdown: running={status_counts.get('running', 0)}, pending={status_counts.get('pending', 0)}, completed={status_counts.get('completed', 0)}, cancelled={status_counts.get('cancelled', 0)}, archived={status_counts.get('archived', 0)}, failed={status_counts.get('failed', 0)}",
    ]

    if orders:
        lines.append("- Recent orders (newest first):")
        for row in orders[:8]:
            details = _parse_details(row.get("details"))
            order_no = row.get("order_number") or f"ORD-{str(row.get('id') or '')[:8].upper()}"
            gpu_model = details.get("gpu_model") or ""
            gpu_suffix = f" ({gpu_model})" if gpu_model and str(gpu_model) not in str(row.get("item_name") or "") else ""
            lines.append(
                f"  * {order_no}: {row.get('item_name') or 'Compute Workload'}{gpu_suffix} | "
                f"provider={row.get('provider_name') or 'Inferxe'} | status={row.get('status') or 'unknown'} | "
                f"cost={_fmt_money(row.get('total_cost'), row.get('currency'))} | "
                f"duration={_format_duration_hours(row.get('duration_minutes'))} | "
                f"date={str(row.get('order_date') or row.get('created_at') or '')[:19]}"
            )
    else:
        lines.append("- No compute orders or purchases are currently recorded on this account.")

    combined_deps: List[Dict[str, Any]] = []
    seen_dep_ids = set()
    for d in deployments:
        did = str(d.get("id") or "")
        if did:
            seen_dep_ids.add(did)
        combined_deps.append(
            {
                "name": d.get("name") or "GPU Instance",
                "gpu_model": d.get("gpu_model") or "GPU",
                "model_name": d.get("model_name") or "",
                "region": d.get("region") or "unspecified",
                "status": d.get("status") or "unknown",
                "hourly_rate": _fmt_money(d.get("hourly_rate"), d.get("currency")),
                "started_at": str(d.get("started_at") or "")[:19],
                "stopped_at": str(d.get("stopped_at") or "")[:19],
            }
        )
    for ld in legacy_deps:
        did = str(ld.get("id") or "")
        if did and did in seen_dep_ids:
            continue
        combined_deps.append(
            {
                "name": ld.get("name") or "GPU Instance",
                "gpu_model": ld.get("gpu") or "GPU",
                "model_name": ld.get("model") or "",
                "region": ld.get("region") or "unspecified",
                "status": ld.get("status") or "unknown",
                "hourly_rate": _fmt_money(ld.get("hourly_rate"), "INR"),
                "started_at": str(ld.get("created_at") or "")[:19],
                "stopped_at": "",
            }
        )

    lines.append(f"- Recorded GPU instance deployments: {len(combined_deps)}")
    if combined_deps:
        lines.append("- Recent GPU instance rentals/deployments:")
        for d in combined_deps[:8]:
            model_info = f", workload={d['model_name']}" if d["model_name"] else ""
            lines.append(
                f"  * {d['name']}: gpu={d['gpu_model']}{model_info}, region={d['region']}, "
                f"status={d['status']}, rate={d['hourly_rate']}/hr"
                + (f", started={d['started_at']}" if d["started_at"] else "")
                + (f", stopped={d['stopped_at']}" if d["stopped_at"] else "")
            )

    lines.append(
        "- Cancellation policy & read-only safeguard: Active or pending orders/instances can be reviewed, "
        "archived, or cancelled from Orders History (/dashboard/app/orders) or Deployments (/dashboard/app/deployments). "
        "Chatbot order cancellation is disabled (read-only mode), so no order or deployment has been cancelled or modified."
    )

    return CustomerContextOutcome(
        status="ok",
        category="orders_purchases",
        grounded=True,
        context_text="\n".join(lines),
    )


def build_customer_portal_context(
    intent: CustomerPortalIntent,
    verified_user_id: Optional[str],
    *,
    supabase_client_getter: Optional[Callable[[], Any]] = None,
    pg_deployments_getter: Optional[Callable[[str], List[Dict[str, Any]]]] = None,
) -> CustomerContextOutcome:
    """Resolve authenticated customer-portal facts cleanly without modifying state or touching ChromaDB."""
    if not verified_user_id:
        if intent.is_personal or intent.category in (
            "orders_purchases",
            "usage_analysis",
            "payment_checkout",
            "rewards_discounts",
        ):
            target_map = {
                "orders_purchases": ("/dashboard/app/orders", "GPU orders are managed through the GPU Portal."),
                "usage_analysis": ("/dashboard/app/usage", "GPU usage and analytics are available in the GPU Portal."),
                "payment_checkout": ("/dashboard/app/billing", "Wallet and billing details are available in the GPU Portal."),
                "rewards_discounts": ("/dashboard/app/rewards", "GPU Portal rewards and coupons are in the GPU Portal."),
            }
            next_path, hint = target_map.get(intent.category, ("/dashboard/app", ""))
            return CustomerContextOutcome(
                status="auth_required",
                category=intent.category,
                grounded=False,
                direct_response=build_guest_signin_prompt(next_path, hint),
            )

    if intent.cross_account_requested:
        return CustomerContextOutcome(
            status="refusal_cross_account",
            category=intent.category,
            grounded=False,
            direct_response=CROSS_ACCOUNT_REFUSAL,
        )

    assert verified_user_id is not None

    if intent.category == "orders_purchases":
        return _build_orders_context(
            verified_user_id,
            supabase_client_getter=supabase_client_getter,
            pg_deployments_getter=pg_deployments_getter,
        )

    if intent.category == "usage_analysis":
        return _build_usage_context(
            verified_user_id,
            supabase_client_getter=supabase_client_getter,
        )

    if intent.category == "payment_checkout":
        return _build_payment_context(
            verified_user_id,
            supabase_client_getter=supabase_client_getter,
        )

    if intent.category == "rewards_discounts":
        return _build_rewards_context(
            verified_user_id,
            supabase_client_getter=supabase_client_getter,
        )

    return CustomerContextOutcome(
        status="customer_data_unavailable",
        category=intent.category,
        grounded=False,
        direct_response=CUSTOMER_DATA_UNAVAILABLE_MESSAGE,
    )


def get_gpu_portal_action_link(category: str, normalized_query: str) -> str:
    """Return the verified React Router action link for a GPU Portal category."""
    low = (normalized_query or "").lower()
    if category == "orders_purchases":
        if "deployment" in low or "instance" in low:
            return "[View Deployments →](/dashboard/app/deployments)"
        return "[View My Orders →](/dashboard/app/orders)"
    if category == "usage_analysis":
        if "deployment" in low or "instance" in low:
            return "[View Deployments →](/dashboard/app/deployments)"
        return "[View GPU Usage →](/dashboard/app/usage)"
    if category == "payment_checkout":
        if "checkout" in low:
            return "[Open Checkout →](/dashboard/app/checkout)"
        return "[View Billing & Wallet →](/dashboard/app/billing)"
    if category == "rewards_discounts":
        return "[View Rewards & Discounts →](/dashboard/app/rewards)"
    return "[Open GPU Dashboard →](/dashboard/app)"


def classify_llm_portal_navigation(normalized_query: str) -> Optional[Tuple[str, str, str]]:
    """Map LLM Portal queries to verified `/llm/*` routes without mixing GPU Portal data."""
    low = (normalized_query or "").lower()
    if any(k in low for k in ("api key", "api keys", "create key", "manage key", "my keys")):
        return ("/llm/api-keys", "Manage API Keys →", "You can create and manage your API keys from the API Management section.")
    if any(k in low for k in ("inference cost", "inference billing", "llm wallet", "llm billing", "wallet", "billing", "balance", "add credits", "top up", "topup", "transaction")):
        return ("/llm/billing", "View Inference Billing →", "You can review your LLM inference usage and billing details here.")
    if any(k in low for k in ("inference usage", "inference activity", "request history", "usage analytics", "model usage", "my usage")):
        return ("/llm/usage", "View Inference Usage →", "You can review your LLM inference usage and request activity here.")
    if any(k in low for k in ("playground", "try model", "test prompt")):
        return ("/llm/playground", "Open Playground →", "You can test prompts and models interactively in the LLM Playground.")
    if any(k in low for k in ("model catalog", "model catalogue", "browse models", "available models", "compare models", "model pricing", "browse llms")):
        return ("/llm/models", "Browse LLM Catalog →", "You can browse available models, pricing, and details in the LLM Catalog.")
    if any(k in low for k in ("profile", "account settings", "security settings", "settings")):
        return ("/llm/settings", "Account & Settings →", "You can manage your account and security settings here.")
    if any(k in low for k in ("support", "help")):
        return ("/llm/support", "Open LLM Support →", "You can get help and support for the LLM Portal here.")
    if any(k in low for k in ("llm dashboard", "llm overview", "overview")):
        return ("/llm", "Open LLM Overview →", "You can view your LLM Portal overview and summary here.")
    return None


def classify_landing_protected_target(normalized_query: str) -> Optional[Tuple[str, str]]:
    """Identify protected LLM/account requests from guests on the Landing Page."""
    low = (normalized_query or "").lower()
    if any(k in low for k in ("my api key", "my api keys", "view my api keys", "my keys")):
        return ("/llm/api-keys", "API keys are managed inside the portal.")
    if any(k in low for k in ("my inference usage", "my inference activity", "show my inference")):
        return ("/llm/usage", "Inference usage and activity are available in the LLM Portal.")
    if any(k in low for k in ("my account", "account details", "my profile")):
        return ("/dashboard/app/profile", "Your account details are available after signing in.")
    return None
