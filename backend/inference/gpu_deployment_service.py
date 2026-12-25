"""
gpu_deployment_service.py
=========================
Provider-independent GPU deployment orchestration:
catalogue -> provider selection -> SSH key validation -> provisioning -> lifecycle (status, stop, resume, terminate).

Prices come from the provider offering on the server, never from the client. The deployment row is written
*before* the provider call so a crash can never leave an instance nobody knows about.
"""

import asyncio
import contextlib
import inspect
import logging
import math
import os
import socket
import threading
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Callable, Dict, Generator, List, Optional, Tuple

from inference.supabase_deployments import (
    DeploymentConflictError,
    DeploymentStoreError,
    SupabaseDeploymentRepository,
)
from inference.supabase_notifications import (
    emit_deployment_lifecycle_notification,
    emit_gpu_billing_notification,
)
from inference import wallet_billing
from inference.wallet_billing import BillingError
from providers.base import BaseGpuProvider, ProviderError, ProviderInstanceNotFoundError, ProviderTimeoutError
from providers.registry import ProviderRegistry, get_registry
from providers.types import DEFAULT_SERVING_IMAGE, ContainerConfig, GpuOffering, InstanceStatusEnum, ProvisionRequest

logger = logging.getLogger("inferxe.gpu_deployments")

DEFAULT_PROVIDER_TIMEOUT_SECONDS = 60.0


def get_mock_owner_id() -> str:
    """Stable identifier for this machine/environment so remote mock reconcilers do not terminate local mock GPUs."""
    return (os.environ.get("INFERXE_MOCK_OWNER_ID") or socket.gethostname() or "local").strip()
ERROR_MESSAGE_MAX = 500
MAX_PREPAID_DURATION_HOURS = 168
GST_RATE = Decimal("0.18")
_PAISA = Decimal("0.01")

STATUS_FROM_PROVIDER = {
    InstanceStatusEnum.PENDING: "provisioning",
    InstanceStatusEnum.INITIALIZING: "provisioning",
    InstanceStatusEnum.RUNNING: "running",
    InstanceStatusEnum.STOPPING: "stopped",
    InstanceStatusEnum.STOPPED: "stopped",
    InstanceStatusEnum.TERMINATING: "terminated",
    InstanceStatusEnum.TERMINATED: "terminated",
    InstanceStatusEnum.FAILED: "failed",
}
ACTIVE_STATUSES = {"provisioning", "running", "stopped"}
# deployments.hourly_rate is numeric(14,4) (migration 021); larger values overflow the column.
MAX_HOURLY_RATE = 9_999_999_999.9999


def offer_hourly_rate(offer: GpuOffering) -> float:
    """The rate stored for a deployment: INR price, else USD, else the provider's original price (0 when none).
    NaN, infinite, negative or out-of-range prices are refused before anything is written."""
    rate = (
        offer.hourly_price_inr
        if offer.hourly_price_inr is not None
        else (offer.hourly_price_usd if offer.hourly_price_usd is not None else (offer.original_price or 0.0))
    )
    if isinstance(rate, bool) or not isinstance(rate, (int, float)) or not math.isfinite(rate) \
            or not 0 <= rate <= MAX_HOURLY_RATE:
        raise DeploymentRequestError("The provider returned an invalid hourly price for this offer.")
    return float(rate)


class DeploymentNotFoundError(Exception):
    pass


class DeploymentRequestError(Exception):
    """The request is invalid for this customer or provider (HTTP 400)."""


class DeploymentStateError(Exception):
    """The action is not allowed in the deployment's current state (HTTP 409)."""


class InsufficientWalletBalanceError(Exception):
    """The customer does not have positive wallet balance to start or resume a GPU deployment (HTTP 402)."""


class DeploymentProvisioningError(Exception):
    """The provider failed; the deployment row was kept and marked failed."""

    def __init__(self, deployment: Dict[str, Any], cause: ProviderError):
        super().__init__(cause.message)
        self.deployment = deployment
        self.cause = cause


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


RUN_USAGE_NAMESPACE = uuid.UUID("6f1d0c2e-9a8b-4c3d-8e7f-0a1b2c3d4e5f")  # usage id = uuid5(deployment id + run start)


def run_usage_row(prior_status: Optional[str], saved: Optional[Dict[str, Any]], *, verified: bool = True) -> Optional[Dict[str, Any]]:
    """The usage_records row for a run that has just closed: the deployment was 'running' and the saved row now has a
    stopped_at. Runtime = stopped_at - started_at; amount = hourly_rate x hours, pro rata to the second (recorded,
    not charged: billing_status 'unbilled'). verified=False when the provider could not confirm the stop time."""
    if prior_status != "running" or not saved or saved.get("status") == "running":
        return None
    try:
        started = datetime.fromisoformat(str(saved["started_at"]).replace("Z", "+00:00"))
        stopped = datetime.fromisoformat(str(saved["stopped_at"]).replace("Z", "+00:00"))
        rate = Decimal(str(saved.get("hourly_rate") or 0))
    except (KeyError, TypeError, ValueError, ArithmeticError):
        return None
    seconds = max(Decimal(0), Decimal(str((stopped - started).total_seconds())))
    return {
        "id": str(uuid.uuid5(RUN_USAGE_NAMESPACE, f"{saved['id']}:{saved['started_at']}")),
        "user_id": saved["user_id"],
        "organization_id": saved.get("organization_id"),
        "deployment_id": saved["id"],
        "gpu_model": saved.get("gpu_model"),
        "duration_seconds": float(seconds.quantize(Decimal("0.001"))),
        "amount": float((rate * seconds / 3600).quantize(Decimal("0.0001"))),
        "currency": saved.get("currency") or "INR",
        "recorded_at": saved["stopped_at"],
        "metadata": {
            "kind": "gpu_runtime", "billing_status": "unbilled", "verified": verified,
            "provider_id": saved.get("provider_id"), "provider_instance_id": saved.get("provider_instance_id"),
            "started_at": saved["started_at"], "stopped_at": saved["stopped_at"], "hourly_rate": float(rate),
            "end_status": saved.get("status"),
        },
    }


def _quantize_inr(val: Decimal) -> Decimal:
    return max(Decimal("0.00"), val.quantize(_PAISA, rounding=ROUND_HALF_UP))


def compute_gpu_cost_breakdown(
    hourly_rate_inr: Decimal,
    duration_seconds: Decimal,
    *,
    discount_type: Optional[str] = None,
    discount_value: Optional[Decimal] = None,
    max_discount_inr: Optional[Decimal] = None,
    quoted_flat_discount_inr: Optional[Decimal] = None,
) -> Dict[str, Decimal]:
    """Compute base cost, coupon discount, 18% GST, and total INR rounded half-up to whole paise."""
    billable_secs = max(Decimal("3600"), duration_seconds)
    base_cost = _quantize_inr(hourly_rate_inr * billable_secs / Decimal("3600"))
    discount = Decimal("0.00")
    if discount_type == "percent" and discount_value is not None and discount_value > 0:
        discount = _quantize_inr(base_cost * discount_value / Decimal("100"))
        if max_discount_inr is not None and max_discount_inr > 0:
            discount = min(discount, _quantize_inr(max_discount_inr))
    elif discount_type == "flat_inr":
        cap = quoted_flat_discount_inr if quoted_flat_discount_inr is not None else discount_value
        if cap is not None and cap > 0:
            discount = _quantize_inr(cap)
    discount = min(base_cost, discount)
    taxable = max(Decimal("0.00"), base_cost - discount)
    tax = _quantize_inr(taxable * GST_RATE)
    total = taxable + tax
    return {
        "billable_seconds": billable_secs,
        "base_cost_inr": base_cost,
        "discount_inr": discount,
        "taxable_inr": taxable,
        "tax_inr": tax,
        "total_inr": total,
    }


def _deployment_billing_meta(deployment: Dict[str, Any]) -> Dict[str, Any]:
    meta = deployment.get("metadata")
    return dict(meta) if isinstance(meta, dict) else {}


def _settle_prepaid_run(
    repo: Any,
    rpc: Any,
    saved: Dict[str, Any],
    usage_row: Dict[str, Any],
    *,
    cap_to_reserved: bool = False,
) -> None:
    meta = _deployment_billing_meta(saved)
    res_id = str(saved.get("wallet_reservation_id") or meta.get("wallet_reservation_id") or "").strip()
    if not res_id or rpc is None:
        return
    user_id = str(saved.get("user_id") or "")
    dep_id = str(saved.get("id") or "")
    order_id = saved.get("order_id") or meta.get("order_id")
    quote_meta = meta.get("quote") if isinstance(meta.get("quote"), dict) else {}
    rate = Decimal(str(saved.get("hourly_rate") or quote_meta.get("hourly_rate_inr") or 0))
    raw_secs = Decimal(str(usage_row.get("duration_seconds") or 0))
    dur_hours = saved.get("duration_hours") or meta.get("duration_hours")
    if cap_to_reserved and dur_hours:
        raw_secs = min(raw_secs, Decimal(int(dur_hours) * 3600))
    coupon_meta = quote_meta.get("coupon") if isinstance(quote_meta.get("coupon"), dict) else {}
    breakdown = compute_gpu_cost_breakdown(
        rate,
        raw_secs,
        discount_type=coupon_meta.get("discount_type"),
        discount_value=Decimal(str(coupon_meta["discount_value"])) if coupon_meta.get("discount_value") is not None else None,
        max_discount_inr=Decimal(str(coupon_meta["max_discount_inr"])) if coupon_meta.get("max_discount_inr") is not None else None,
        quoted_flat_discount_inr=Decimal(str(quote_meta.get("discount_inr"))) if quote_meta.get("discount_inr") is not None else None,
    )
    actual_total = breakdown["total_inr"]
    desc = f"GPU deployment {saved.get('name') or dep_id} ({saved.get('gpu_model') or 'GPU'})"
    try:
        res = wallet_billing.settle_gpu_deployment(
            rpc,
            user_id=user_id,
            reservation_id=res_id,
            actual_amount_inr=actual_total,
            usage_id=usage_row.get("id"),
            order_id=str(order_id) if order_id else None,
            description=desc,
        )
    except Exception as err:  # noqa: BLE001 - lifecycle call must not fail after provider stop/terminate
        logger.error("Failed to settle prepaid reservation %s for deployment %s (%s).", res_id, dep_id, type(err).__name__)
        return

    tx_id = str(res["transaction_id"]) if res.get("transaction_id") else None
    settled_amt = float(Decimal(str(res.get("settled_amount") or actual_total)))
    released_amt = float(Decimal(str(res.get("released_amount") or 0)))
    bal_after = float(Decimal(str(res["balance_after"]))) if res.get("balance_after") is not None else None

    updater = getattr(repo, "update_linked_order", None)
    if callable(updater):
        try:
            updater(
                user_id,
                dep_id,
                status="completed",
                total_cost=settled_amt,
                details_patch={
                    "payment_status": "Paid & Settled",
                    "transaction_id": tx_id,
                    "actual_cost": f"₹{settled_amt:,.2f}",
                    "released_hold_amount": f"₹{released_amt:,.2f}",
                    "settled_at": _now(),
                },
            )
        except Exception as err:  # noqa: BLE001
            logger.warning("Could not update linked order on settlement for %s (%s).", dep_id, type(err).__name__)

    emit_gpu_billing_notification(
        "settled",
        user_id=user_id,
        deployment=saved,
        amount_inr=settled_amt,
        released_inr=released_amt,
        balance_after=bal_after,
        transaction_id=tx_id,
        reservation_id=res_id,
    )


def release_prepaid_hold_for_deployment(
    repo: Any,
    rpc: Any,
    deployment: Dict[str, Any],
    *,
    reason: str = "Deployment did not run",
) -> None:
    meta = _deployment_billing_meta(deployment)
    billing_mode = deployment.get("billing_mode") or meta.get("billing_mode")
    res_id = str(deployment.get("wallet_reservation_id") or meta.get("wallet_reservation_id") or "").strip()
    if billing_mode != "prepaid_hold" or not res_id or rpc is None:
        return
    user_id = str(deployment.get("user_id") or "")
    dep_id = str(deployment.get("id") or "")
    try:
        res = wallet_billing.release_gpu_deployment(rpc, user_id=user_id, reservation_id=res_id, reason=reason)
    except Exception as err:  # noqa: BLE001
        logger.warning("Could not release prepaid reservation %s for deployment %s (%s).", res_id, dep_id, type(err).__name__)
        return

    released_amt = float(Decimal(str(res.get("released_amount") or 0)))
    coupon_updater = getattr(repo, "update_coupon_redemption_status", None)
    if callable(coupon_updater):
        try:
            coupon_updater(user_id=user_id, deployment_id=dep_id, status="released")
        except Exception:
            pass
    order_updater = getattr(repo, "update_linked_order", None)
    if callable(order_updater):
        try:
            order_updater(
                user_id,
                dep_id,
                status="cancelled",
                total_cost=0.0,
                details_patch={
                    "payment_status": "Released (Cancelled)",
                    "released_hold_amount": f"₹{released_amt:,.2f}",
                    "release_reason": reason,
                },
            )
        except Exception:
            pass
    if released_amt > 0:
        emit_gpu_billing_notification(
            "released",
            user_id=user_id,
            deployment=deployment,
            released_inr=released_amt,
            reservation_id=res_id,
        )


def record_run_usage(
    repo: Any,
    prior_status: Optional[str],
    saved: Optional[Dict[str, Any]],
    *,
    verified: bool = True,
    wallet_rpc: Optional[Any] = None,
    cap_to_reserved: bool = False,
) -> None:
    """Persist the closed run's usage and settle prepaid holds or postpaid usage cleanly."""
    row = run_usage_row(prior_status, saved, verified=verified)
    recorder = getattr(repo, "record_usage", None)
    if row is None or not callable(recorder):
        return
    try:
        recorder(row)
    except Exception as err:  # noqa: BLE001
        logger.error("GPU usage for deployment %s (run from %s) was not recorded (%s).", row["deployment_id"],
                     row["metadata"]["started_at"], type(err).__name__)
        return
    meta = _deployment_billing_meta(saved or {})
    billing_mode = (saved or {}).get("billing_mode") or meta.get("billing_mode")
    if billing_mode == "prepaid_hold":
        if verified:
            rpc = wallet_rpc or wallet_billing.get_wallet_rpc()
            _settle_prepaid_run(repo, rpc, saved or {}, row, cap_to_reserved=cap_to_reserved)
        return
    if verified and wallet_billing.billing_enabled():
        # Charged once by the database (usage_charge: one-hour minimum, then pro rata). Unverified runs, notebook GPU
        # usage, zero amounts and an insufficient balance are refused and stay unbilled for reconciliation.
        wallet_billing.charge_gpu_usage(row["id"], rpc=wallet_rpc)


def _status_fields(new_status: str, row: Dict[str, Any]) -> Dict[str, Any]:
    fields: Dict[str, Any] = {"status": new_status, "last_status_sync_at": _now()}
    if new_status == "running" and row.get("status") != "running":
        fields["started_at"] = _now()
        fields["stopped_at"] = None  # a new run: the previous run's stop time no longer applies
    if new_status in ("stopped", "terminated", "failed") and row.get("status") not in ("stopped", "terminated", "failed"):
        fields["stopped_at"] = _now()
    return fields


@dataclass
class _KeyLockEntry:
    lock: threading.Lock = field(default_factory=threading.Lock)
    waiters: int = 0


class _KeyLockPool:
    """Ref-counted per-key mutexes so concurrent retries with the same idempotency key serialize without leaking memory."""

    def __init__(self) -> None:
        self._guard = threading.Lock()
        self._locks: Dict[Tuple[str, str], _KeyLockEntry] = {}

    @contextlib.contextmanager
    def acquire(self, user_id: str, key: Optional[str]) -> Generator[None, None, None]:
        if not key:
            yield
            return
        slot_key = (user_id, key)
        with self._guard:
            entry = self._locks.get(slot_key)
            if entry is None:
                entry = _KeyLockEntry()
                self._locks[slot_key] = entry
            entry.waiters += 1
            lock = entry.lock
        try:
            with lock:
                yield
        finally:
            with self._guard:
                current = self._locks.get(slot_key)
                if current is not None:
                    current.waiters -= 1
                    if current.waiters <= 0:
                        self._locks.pop(slot_key, None)


_DEPLOYMENT_KEY_LOCKS = _KeyLockPool()


def _normalize_history_event_type(event: str, *, new_status: Optional[str] = None) -> str:
    clean = str(event or "").strip().lower()
    if clean == "timed_out":
        return "failed"
    if clean in ("initiated", "provisioning", "running", "stopped", "resumed", "failed", "terminated"):
        return clean
    status = str(new_status or "").strip().lower()
    if status in ("provisioning", "running", "stopped", "failed", "terminated"):
        return status
    return "provisioning"


def record_deployment_lifecycle_event(
    repo: Any,
    event: str,
    *,
    user_id: str,
    deployment: Dict[str, Any],
    previous_status: Optional[str],
    message: Optional[str] = None,
    metadata: Optional[Dict[str, Any]] = None,
) -> Optional[Dict[str, Any]]:
    """Persist a confirmed deployment lifecycle event without masking primary operations."""
    recorder = getattr(repo, "record_event", None)
    if not callable(recorder):
        return None
    dep_id = str(deployment.get("id") or "").strip()
    if not dep_id or not user_id:
        return None
    meta = deployment.get("metadata") if isinstance(deployment.get("metadata"), dict) else {}
    seq = int(meta.get("lifecycle_seq") or 0)
    new_status = str(deployment.get("status") or "").strip() or _normalize_history_event_type(event)
    event_type = _normalize_history_event_type(event, new_status=new_status)
    prev_key = (previous_status or "none").strip() or "none"
    idempotency_key = f"dep:{dep_id}:seq:{seq}:{event_type}:{prev_key}"

    default_messages = {
        "initiated": "Deployment requested.",
        "provisioning": "Provisioning GPU instance.",
        "running": "GPU instance is running and ready.",
        "stopped": "GPU instance stopped.",
        "resumed": "GPU instance resumed.",
        "failed": "GPU deployment failed.",
        "terminated": "GPU instance terminated.",
    }
    raw_msg = message if message is not None else deployment.get("error_message")
    final_message = (
        str(raw_msg).strip()
        if isinstance(raw_msg, str) and raw_msg.strip()
        else default_messages.get(event_type, f"Deployment {event_type}.")
    )
    event_meta = {
        "lifecycle_seq": seq,
        "gpu_model": deployment.get("gpu_model"),
        "region": deployment.get("region"),
        "raw_event": str(event),
        **(metadata or {}),
    }
    try:
        return recorder({
            "deployment_id": dep_id,
            "user_id": user_id,
            "event_type": event_type,
            "previous_status": previous_status,
            "new_status": new_status,
            "provider_id": deployment.get("provider_id"),
            "provider_instance_id": deployment.get("provider_instance_id"),
            "message": final_message[:ERROR_MESSAGE_MAX],
            "metadata": event_meta,
            "idempotency_key": idempotency_key,
        })
    except DeploymentStoreError as err:
        logger.warning(
            "Failed to record lifecycle event %s for deployment %s (%s).",
            event_type,
            dep_id,
            type(err).__name__,
        )
        return None


class GpuDeploymentService:
    def __init__(
        self,
        repo: SupabaseDeploymentRepository,
        ssh_repo: Any,
        registry: Optional[ProviderRegistry] = None,
        provider_timeout: float = DEFAULT_PROVIDER_TIMEOUT_SECONDS,
        wallet_checker: Optional[Callable[[str], Optional[float]]] = None,
        wallet_rpc: Optional[Any] = None,
    ):
        self.repo = repo
        self.ssh_repo = ssh_repo
        self.registry = registry or get_registry()
        self.provider_timeout = provider_timeout
        self.wallet_checker = wallet_checker
        self._wallet_rpc = wallet_rpc

    def _require_positive_wallet_balance(self, user_id: str) -> None:
        """Fail closed unless a wallet balance > 0 is confirmed when a wallet checker is wired."""
        if self.wallet_checker is None:
            return
        balance = self.wallet_checker(user_id)
        if balance is None or float(balance) <= 0:
            raise InsufficientWalletBalanceError(
                "Insufficient wallet balance. Please add funds to your wallet before deploying a GPU."
            )
        rpc = self._active_wallet_rpc()
        if rpc is not None:
            wallet_billing.require_spend_headroom(rpc, user_id)

    def _active_wallet_rpc(self) -> Optional[Any]:
        if self._wallet_rpc is not None:
            return self._wallet_rpc
        return wallet_billing.get_wallet_rpc()

    def _parse_utc(self, value: Any) -> Optional[datetime]:
        if not value:
            return None
        try:
            dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
            return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)
        except ValueError:
            return None

    def _validate_and_compute_quote(
        self,
        *,
        user_id: str,
        offer: GpuOffering,
        duration_hours: int,
        coupon_code: Optional[str] = None,
    ) -> Dict[str, Any]:
        if not isinstance(duration_hours, int) or isinstance(duration_hours, bool) or not 1 <= duration_hours <= MAX_PREPAID_DURATION_HOURS:
            raise DeploymentRequestError(f"duration_hours must be between 1 and {MAX_PREPAID_DURATION_HOURS} hours.")
        if offer.hourly_price_inr is None or not math.isfinite(float(offer.hourly_price_inr)) or offer.hourly_price_inr < 0:
            raise DeploymentRequestError("INR pricing is unavailable for this GPU offering right now.")

        rate_inr = Decimal(str(offer.hourly_price_inr)).quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP)
        duration_secs = Decimal(duration_hours * 3600)
        base_only = _quantize_inr(rate_inr * Decimal(duration_hours))

        clean_coupon = (coupon_code or "").strip().upper() or None
        applied_coupon: Optional[Dict[str, Any]] = None
        discount_type: Optional[str] = None
        discount_value: Optional[Decimal] = None
        max_discount_inr: Optional[Decimal] = None

        if clean_coupon:
            getter = getattr(self.repo, "get_coupon", None)
            coupon_row = getter(clean_coupon) if callable(getter) else None
            if not coupon_row:
                raise DeploymentRequestError(f"Invalid or expired coupon code '{clean_coupon}'.")
            if not coupon_row.get("is_active", True):
                raise DeploymentRequestError(f"Coupon code '{clean_coupon}' is no longer active.")
            scope = str(coupon_row.get("portal_scope") or "gpu").strip().lower()
            if scope not in ("gpu", "all"):
                raise DeploymentRequestError(f"Coupon code '{clean_coupon}' cannot be used for GPU deployments.")
            now_dt = datetime.now(timezone.utc)
            valid_from = self._parse_utc(coupon_row.get("valid_from"))
            valid_until = self._parse_utc(coupon_row.get("valid_until"))
            if valid_from and now_dt < valid_from:
                raise DeploymentRequestError(f"Coupon code '{clean_coupon}' is not active yet.")
            if valid_until and now_dt > valid_until:
                raise DeploymentRequestError(f"Coupon code '{clean_coupon}' has expired.")
            min_sub = Decimal(str(coupon_row.get("min_subtotal_inr") or 0))
            if base_only < min_sub:
                raise DeploymentRequestError(
                    f"Coupon code '{clean_coupon}' requires a minimum compute subtotal of ₹{min_sub:,.2f}."
                )
            counter = getattr(self.repo, "count_coupon_redemptions", None)
            counts = counter(clean_coupon, user_id) if callable(counter) else {"total": 0, "user": 0}
            max_uses = coupon_row.get("max_uses")
            if max_uses is not None and counts.get("total", 0) >= int(max_uses):
                raise DeploymentRequestError(f"Coupon code '{clean_coupon}' has reached its redemption limit.")
            per_user = coupon_row.get("per_user_limit")
            if per_user is not None and counts.get("user", 0) >= int(per_user):
                raise DeploymentRequestError(f"You have already used coupon code '{clean_coupon}'.")

            discount_type = str(coupon_row.get("discount_type") or "")
            discount_value = Decimal(str(coupon_row.get("discount_value") or 0))
            max_discount_inr = (
                Decimal(str(coupon_row["max_discount_inr"]))
                if coupon_row.get("max_discount_inr") is not None
                else None
            )
            applied_coupon = {
                "code": str(coupon_row["code"]),
                "discount_type": discount_type,
                "discount_value": float(discount_value),
                "max_discount_inr": float(max_discount_inr) if max_discount_inr is not None else None,
                "description": coupon_row.get("description"),
            }

        breakdown = compute_gpu_cost_breakdown(
            rate_inr,
            duration_secs,
            discount_type=discount_type,
            discount_value=discount_value,
            max_discount_inr=max_discount_inr,
        )

        resolved_offer_id = offer.offer_id or (
            f"{offer.provider_id}:{offer.gpu_id}:{offer.region}:{offer.pricing_type.value}"
        )
        return {
            "offer_id": resolved_offer_id,
            "gpu_id": offer.gpu_id,
            "gpu_model": offer.name,
            "provider_id": offer.provider_id,
            "provider_name": offer.provider_name or offer.provider_id,
            "region": offer.region,
            "pricing_type": offer.pricing_type.value,
            "hourly_rate_inr": float(rate_inr),
            "currency": "INR",
            "duration_hours": int(duration_hours),
            "base_cost_inr": float(breakdown["base_cost_inr"]),
            "discount_inr": float(breakdown["discount_inr"]),
            "coupon": applied_coupon,
            "taxable_inr": float(breakdown["taxable_inr"]),
            "tax_rate": 0.18,
            "tax_inr": float(breakdown["tax_inr"]),
            "total_inr": float(breakdown["total_inr"]),
            "_total_decimal": breakdown["total_inr"],
            "_discount_decimal": breakdown["discount_inr"],
        }

    def quote(
        self,
        *,
        user_id: str,
        gpu_id: str,
        offer_id: Optional[str] = None,
        provider_id: Optional[str] = None,
        region: Optional[str] = None,
        pricing_type: Optional[str] = None,
        duration_hours: int = 24,
        coupon_code: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Compute server-authoritative pricing, coupon discount, GST, and wallet availability."""
        _provider, offer = self._run(
            self.registry.select_offering(
                gpu_id,
                provider_id,
                region,
                offer_id=offer_id,
                pricing_type=pricing_type,
            )
        )
        q = self._validate_and_compute_quote(
            user_id=user_id,
            offer=offer,
            duration_hours=duration_hours,
            coupon_code=coupon_code,
        )
        total_dec: Decimal = q.pop("_total_decimal")
        q.pop("_discount_decimal", None)

        rpc = self._active_wallet_rpc()
        summary = rpc.balance_summary(user_id) if rpc is not None and hasattr(rpc, "balance_summary") else None
        if summary is not None:
            avail = summary["available_balance_inr"]
            q["wallet_balance_inr"] = float(summary["balance_inr"])
            q["available_balance_inr"] = float(avail)
            q["held_amount_inr"] = float(summary["held_amount_inr"])
            q["sufficient_balance"] = avail >= total_dec
        else:
            q["wallet_balance_inr"] = None
            q["available_balance_inr"] = None
            q["held_amount_inr"] = None
            q["sufficient_balance"] = None
        return q

    # Adapters are async; routes are sync (they run in Starlette's threadpool, which has no running event loop),
    # so each provider call gets its own short-lived loop.
    def _run(self, coro, provider_id: str = ""):
        try:
            return asyncio.run(asyncio.wait_for(coro, self.provider_timeout))
        except (asyncio.TimeoutError):
            raise ProviderTimeoutError(
                f"Provider did not respond within {self.provider_timeout:.0f}s", provider_id=provider_id
            ) from None

    # ── Catalogue & Provider Status ────────────────────────────────────────────────────────────────────
    def list_offerings(self) -> List[GpuOffering]:
        return self._run(self.registry.list_offerings())

    def list_provider_statuses(self):
        return [s.model_dump(mode="json") for s in self.registry.list_provider_statuses()]

    def check_providers_health(self):
        return [r.model_dump(mode="json") for r in self._run(self.registry.check_all_providers_health())]

    # ── Create ─────────────────────────────────────────────────────────────────────────────────────────
    @staticmethod
    def validate_idempotency_match(
        existing: Dict[str, Any],
        *,
        name: str,
        model_name: str,
        gpu_id: str,
        provider_id: Optional[str] = None,
        region: Optional[str] = None,
        ssh_key_ids: Optional[List[uuid.UUID]] = None,
        notebook: bool = False,
        duration_hours: Optional[int] = None,
        coupon_code: Optional[str] = None,
        offer_id: Optional[str] = None,
    ) -> None:
        """Reject reusing an idempotency key for a different workload or hardware configuration."""
        meta = existing.get("metadata") or {}
        if notebook != (meta.get("workload") == "notebook"):
            detail = (
                "This idempotency key is already used by a deployment that is not a notebook."
                if notebook
                else "This idempotency key is already used by a notebook deployment."
            )
            raise DeploymentRequestError(detail)

        existing_gpu = meta.get("gpu_id")
        if existing_gpu and existing_gpu != gpu_id:
            raise DeploymentRequestError("Idempotency key was already used with a different gpu_id.")
        if existing.get("model_name") and existing.get("model_name") != model_name:
            raise DeploymentRequestError("Idempotency key was already used with a different model_name.")
        if existing.get("name") is not None and existing.get("name") != name:
            raise DeploymentRequestError("Idempotency key was already used with a different name.")

        req_provider = provider_id.strip().lower() if isinstance(provider_id, str) and provider_id.strip() else None
        if "requested_provider_id" in meta and meta.get("requested_provider_id") != req_provider:
            raise DeploymentRequestError("Idempotency key was already used with a different provider_id.")
        if req_provider is not None and (existing.get("provider_id") or "").lower() != req_provider:
            raise DeploymentRequestError("Idempotency key was already used with a different provider_id.")

        req_region = region.strip() if isinstance(region, str) and region.strip() else None
        if "requested_region" in meta and meta.get("requested_region") != req_region:
            raise DeploymentRequestError("Idempotency key was already used with a different region.")
        if req_region is not None and existing.get("region") != req_region:
            raise DeploymentRequestError("Idempotency key was already used with a different region.")

        existing_dur = existing.get("duration_hours") if existing.get("duration_hours") is not None else meta.get("duration_hours")
        if (existing_dur is not None or duration_hours is not None) and existing_dur != duration_hours:
            raise DeploymentRequestError("Idempotency key was already used with a different duration_hours.")
        existing_coupon = (existing.get("coupon_code") or meta.get("coupon_code") or "").strip().upper() or None
        req_coupon = (coupon_code or "").strip().upper() or None
        if existing_coupon != req_coupon:
            raise DeploymentRequestError("Idempotency key was already used with a different coupon_code.")
        existing_offer_id = meta.get("offer_id")
        req_offer_id = (offer_id or "").strip() or None
        if req_offer_id and existing_offer_id and existing_offer_id != req_offer_id:
            raise DeploymentRequestError("Idempotency key was already used with a different offer_id.")

        try:
            req_keys = [str(uuid.UUID(str(k))) for k in dict.fromkeys(ssh_key_ids or [])]
        except ValueError as err:
            raise DeploymentRequestError("Invalid SSH key identifier.") from err
        existing_keys = [k["id"] for k in (meta.get("ssh_keys") or []) if isinstance(k, dict) and k.get("id")]
        if req_keys != existing_keys:
            raise DeploymentRequestError("Idempotency key was already used with different SSH keys.")

    def create(
        self,
        user_id: str,
        name: str,
        model_name: str,
        gpu_id: str,
        provider_id: Optional[str] = None,
        region: Optional[str] = None,
        ssh_key_ids: Optional[List[uuid.UUID]] = None,
        idempotency_key: Optional[str] = None,
        notebook: bool = False,
        container: Optional[ContainerConfig] = None,
        deployment_id: Optional[str] = None,
        source_portal: Optional[str] = None,
        offer_id: Optional[str] = None,
        pricing_type: Optional[str] = None,
        duration_hours: Optional[int] = None,
        coupon_code: Optional[str] = None,
    ) -> Dict[str, Any]:
        """container: workload-specific image/env/ports chosen by server code (notebooks). None keeps the
        provider's default model-serving setup used by normal GPU deployments.
        deployment_id: server-generated id to use for the new row, for callers that must configure the container
        with it before launch (notebooks). A retried idempotency key still returns the existing row instead."""
        with _DEPLOYMENT_KEY_LOCKS.acquire(user_id, idempotency_key):
            return self._create_locked(
                user_id=user_id,
                name=name,
                model_name=model_name,
                gpu_id=gpu_id,
                provider_id=provider_id,
                region=region,
                ssh_key_ids=ssh_key_ids,
                idempotency_key=idempotency_key,
                notebook=notebook,
                container=container,
                deployment_id=deployment_id,
                source_portal=source_portal,
                offer_id=offer_id,
                pricing_type=pricing_type,
                duration_hours=duration_hours,
                coupon_code=coupon_code,
            )

    def _create_locked(
        self,
        *,
        user_id: str,
        name: str,
        model_name: str,
        gpu_id: str,
        provider_id: Optional[str],
        region: Optional[str],
        ssh_key_ids: Optional[List[uuid.UUID]],
        idempotency_key: Optional[str],
        notebook: bool,
        container: Optional[ContainerConfig],
        deployment_id: Optional[str],
        source_portal: Optional[str] = None,
        offer_id: Optional[str] = None,
        pricing_type: Optional[str] = None,
        duration_hours: Optional[int] = None,
        coupon_code: Optional[str] = None,
    ) -> Dict[str, Any]:
        if idempotency_key:
            existing = self.repo.get_by_idempotency_key(user_id, idempotency_key)
            if existing:
                self.validate_idempotency_match(
                    existing,
                    name=name,
                    model_name=model_name,
                    gpu_id=gpu_id,
                    provider_id=provider_id,
                    region=region,
                    ssh_key_ids=ssh_key_ids,
                    notebook=notebook,
                    duration_hours=duration_hours,
                    coupon_code=coupon_code,
                    offer_id=offer_id,
                )
                return existing

        if notebook and duration_hours is not None:
            raise DeploymentRequestError("Prepaid duration reservations are not supported for notebooks.")

        from gpu_health.capacity_service import get_blocking_capacity_status

        blocked_status = get_blocking_capacity_status(provider_id, gpu_id, region)
        if blocked_status is not None:
            raise DeploymentConflictError(
                f"GPU '{gpu_id}' on provider '{provider_id}' in '{region}' is currently {blocked_status} by administrator."
            )

        if provider_id and (notebook or container is not None):
            requested = self.registry.get(provider_id)
            missing = requested.unsupported_features(notebook=notebook, container=container)
            if missing:
                raise DeploymentRequestError(
                    f"Provider '{requested.provider_id}' does not support {', '.join(missing)}."
                )
        provider, offer = self._run(
            self.registry.select_offering(
                gpu_id,
                provider_id,
                region,
                notebook=notebook,
                container=container,
                offer_id=offer_id,
                pricing_type=pricing_type,
            )
        )

        keys = []
        for key_id in dict.fromkeys(ssh_key_ids or []):  # de-duplicate, keep order
            record = self.ssh_repo.get_ssh_key_by_id(user_id=user_id, key_id=key_id)
            if record is None:  # missing or owned by someone else: same answer, no enumeration
                raise DeploymentRequestError(f"SSH key {key_id} was not found.")
            keys.append(record)
        if keys and not provider.supports_ssh_keys:
            raise DeploymentRequestError(f"Provider '{provider.provider_id}' does not support SSH keys yet.")

        if duration_hours is None:
            self._require_positive_wallet_balance(user_id)

        deployment_id = str(uuid.UUID(deployment_id)) if deployment_id else str(uuid.uuid4())
        req_provider = provider_id.strip().lower() if isinstance(provider_id, str) and provider_id.strip() else None
        req_region = region.strip() if isinstance(region, str) and region.strip() else None
        clean_source = str(source_portal or "").strip().lower()
        llm_deployment_meta = (
            {"portal": "llm", "llm_model": model_name}
            if clean_source == "llm" and not notebook
            else {}
        )

        resolved_offer_id = offer.offer_id or f"{provider.provider_id}:{offer.gpu_id}:{offer.region}:{offer.pricing_type.value}"
        prepaid_quote: Optional[Dict[str, Any]] = None
        reservation_id: Optional[str] = None
        reserved_until_iso: Optional[str] = None
        billing_mode: Optional[str] = None
        clean_coupon = (coupon_code or "").strip().upper() or None
        wallet_rpc = self._active_wallet_rpc()

        if duration_hours is not None:
            prepaid_quote = self._validate_and_compute_quote(
                user_id=user_id,
                offer=offer,
                duration_hours=duration_hours,
                coupon_code=clean_coupon,
            )
            total_hold: Decimal = prepaid_quote.pop("_total_decimal")
            discount_dec: Decimal = prepaid_quote.pop("_discount_decimal")
            if wallet_rpc is None:
                raise BillingError(503, "Wallet billing service is unavailable to authorize this reservation.")
            ttl_seconds = int(duration_hours) * 3600 + wallet_billing.GPU_SETTLEMENT_BUFFER_SECONDS
            hold_ref = f"gpu:{idempotency_key}" if idempotency_key else f"gpu:{deployment_id}"
            hold_row = wallet_billing.reserve_gpu_deployment(
                wallet_rpc,
                user_id=user_id,
                reference=hold_ref,
                amount_inr=total_hold,
                ttl_seconds=ttl_seconds,
                metadata={
                    "deployment_id": deployment_id,
                    "offer_id": resolved_offer_id,
                    "duration_hours": int(duration_hours),
                    "coupon_code": clean_coupon,
                    "hourly_rate_inr": prepaid_quote["hourly_rate_inr"],
                },
            )
            reservation_id = str(hold_row["reservation_id"])
            reserved_until_iso = (datetime.now(timezone.utc) + timedelta(hours=int(duration_hours))).isoformat()
            billing_mode = "prepaid_hold"
            prepaid_quote["_discount_decimal"] = discount_dec

        rate_value = prepaid_quote["hourly_rate_inr"] if prepaid_quote else offer_hourly_rate(offer)
        currency_value = "INR" if prepaid_quote else ("INR" if offer.hourly_price_inr is not None else (offer.original_currency or "USD"))
        row_meta: Dict[str, Any] = {
            "gpu_id": offer.gpu_id,
            "offer_id": resolved_offer_id,
            "pricing_type": offer.pricing_type.value,
            "requested_provider_id": req_provider,
            "requested_region": req_region,
            "ssh_keys": [{"id": str(k.id), "fingerprint": k.fingerprint} for k in keys],
            **({"mock_owner_id": get_mock_owner_id()} if provider.provider_id == "mock" else {}),
            **llm_deployment_meta,
            **({"workload": "notebook"} if notebook else {}),
            # Env values are never stored: they may carry secrets. Names are enough to audit what was sent.
            **({"container": {
                "image": container.image,
                "env_keys": sorted(container.env_vars),
                "service_ports": [p.model_dump() for p in container.service_ports],
            }} if container is not None else {}),
        }
        if prepaid_quote is not None:
            discount_for_redemption = float(prepaid_quote.pop("_discount_decimal", Decimal("0.00")))
            row_meta.update({
                "billing_mode": "prepaid_hold",
                "duration_hours": int(duration_hours or 0),
                "reserved_until": reserved_until_iso,
                "wallet_reservation_id": reservation_id,
                "coupon_code": clean_coupon,
                "quote": prepaid_quote,
            })
        else:
            discount_for_redemption = 0.0

        row: Dict[str, Any] = {
            "id": deployment_id,
            "user_id": user_id,
            "name": name,
            "model_name": model_name,
            "gpu_model": offer.name,
            "region": offer.region,
            "status": "provisioning",
            "hourly_rate": rate_value,
            "currency": currency_value,
            "provider_id": provider.provider_id,
            "idempotency_key": idempotency_key,
            "metadata": row_meta,
        }
        if duration_hours is not None:
            row.update({
                "duration_hours": int(duration_hours),
                "reserved_until": reserved_until_iso,
                "wallet_reservation_id": reservation_id,
                "coupon_code": clean_coupon,
                "billing_mode": billing_mode,
            })

        try:
            row = self.repo.create(row)
        except DeploymentConflictError:
            existing = self.repo.get_by_idempotency_key(user_id, idempotency_key) if idempotency_key else None
            if existing:  # a concurrent request with the same key won the race
                self.validate_idempotency_match(
                    existing,
                    name=name,
                    model_name=model_name,
                    gpu_id=gpu_id,
                    provider_id=provider_id,
                    region=region,
                    ssh_key_ids=ssh_key_ids,
                    notebook=notebook,
                    duration_hours=duration_hours,
                    coupon_code=coupon_code,
                    offer_id=offer_id,
                )
                return existing
            if reservation_id and wallet_rpc is not None:
                try:
                    wallet_billing.release_gpu_deployment(wallet_rpc, user_id=user_id, reservation_id=reservation_id, reason="deployment conflict")
                except Exception:
                    pass
            raise
        except Exception:
            if reservation_id and wallet_rpc is not None:
                try:
                    wallet_billing.release_gpu_deployment(wallet_rpc, user_id=user_id, reservation_id=reservation_id, reason="deployment creation failed")
                except Exception:
                    pass
            raise

        if clean_coupon and prepaid_quote is not None:
            rec_redemption = getattr(self.repo, "record_coupon_redemption", None)
            if callable(rec_redemption):
                try:
                    rec_redemption({
                        "user_id": user_id,
                        "coupon_code": clean_coupon,
                        "deployment_id": deployment_id,
                        "discount_amount_inr": discount_for_redemption,
                        "status": "reserved",
                    })
                except Exception as err:  # noqa: BLE001
                    logger.warning("Could not record coupon redemption for %s (%s).", deployment_id, type(err).__name__)

        emit_deployment_lifecycle_notification(
            "initiated",
            user_id=user_id,
            deployment=row,
            previous_status=None,
        )
        record_deployment_lifecycle_event(
            self.repo,
            "initiated",
            user_id=user_id,
            deployment=row,
            previous_status=None,
            message="Deployment requested.",
        )

        request = ProvisionRequest(
            deployment_id=deployment_id,
            customer_id=user_id,
            gpu_id=offer.gpu_id,
            provider_id=provider.provider_id,
            model_name=model_name,
            pricing_type=offer.pricing_type,
            region_preference=offer.region,
            ssh_public_keys=[k.public_key for k in keys],
            container_image=container.image if container is not None else DEFAULT_SERVING_IMAGE,
            env_vars=dict(container.env_vars) if container is not None else {},
            service_ports=list(container.service_ports) if container is not None else [],
        )
        try:
            handle = self._run(provider.provision_instance(request), provider.provider_id)
        except Exception as exc:  # noqa: BLE001 - ensure non-ProviderError crashes still transition row out of provisioning
            err = (
                exc
                if isinstance(exc, ProviderError)
                else ProviderError(
                    f"Unexpected provider failure ({type(exc).__name__})",
                    provider_id=provider.provider_id,
                )
            )
            logger.warning(
                "Provisioning failed for deployment %s on %s (%s).",
                deployment_id,
                provider.provider_id,
                type(exc).__name__,
            )
            message = err.message
            found_id: Optional[str] = None
            meta_updates: Optional[Dict[str, Any]] = None
            if isinstance(err, ProviderTimeoutError):
                found_id, released = self._reconcile_timeout(provider, deployment_id)
                if found_id and released:
                    message = f"{err.message}; instance {found_id} was found after timeout and released"
                    meta_updates = {"provision_timed_out": True, "reconciliation_required": False}
                elif found_id:
                    message = f"{err.message}; instance {found_id} was found after timeout but cleanup failed, manual check required"
                    meta_updates = {
                        "provision_timed_out": True,
                        "reconciliation_required": True,
                        "orphaned_instance": True,
                    }
                else:
                    # shortcut: the provider may still create the instance; a reconciler that lists provider instances
                    # by name (inferxe-<deployment id>) is needed when adapters lack direct lookup.
                    message += "; the provider may still create the instance, so it needs a manual check"
                    meta_updates = {"provision_timed_out": True, "reconciliation_required": True}
            failed = self._mark_failed(
                user_id,
                deployment_id,
                row,
                message,
                provider_instance_id=found_id,
                metadata_updates=meta_updates,
            )
            raise DeploymentProvisioningError(failed, err) from exc

        if handle.status == InstanceStatusEnum.FAILED:
            released = True
            if handle.provider_instance_id:
                released = self._release(provider, handle.provider_instance_id, deployment_id)
            err = ProviderError(
                f"Provider returned failed status for deployment {deployment_id}",
                provider_id=provider.provider_id,
            )
            meta_updates = None if released else {"orphaned_instance": True, "reconciliation_required": True}
            failed = self._mark_failed(
                user_id,
                deployment_id,
                row,
                err.message if released else f"{err.message}; instance cleanup failed, manual check required",
                provider_instance_id=handle.provider_instance_id,
                metadata_updates=meta_updates,
            )
            raise DeploymentProvisioningError(failed, err)

        fields = {
            **_status_fields(STATUS_FROM_PROVIDER[handle.status], row),
            "provider_instance_id": handle.provider_instance_id,
            "ssh_host": handle.host_ip,
            "ssh_port": handle.ssh_port,
            "ssh_username": handle.ssh_username,
            "endpoint_url": handle.service_url,
        }
        if duration_hours is not None and STATUS_FROM_PROVIDER[handle.status] == "running":
            resolved_until = (datetime.now(timezone.utc) + timedelta(hours=int(duration_hours))).isoformat()
            fields["reserved_until"] = resolved_until
            fields["metadata"] = {
                **(row.get("metadata") or {}),
                "reserved_until": resolved_until,
                **({"port_mappings": {str(c): p for c, p in handle.port_mappings.items()}} if handle.port_mappings else {}),
            }
        elif handle.port_mappings:
            fields["metadata"] = {**(row.get("metadata") or {}),
                                  "port_mappings": {str(c): p for c, p in handle.port_mappings.items()}}
        try:
            updated = self._update_if_status(user_id, deployment_id, ("provisioning",), fields)
        except DeploymentStoreError:
            # The instance exists but we could not record it: release it rather than leave a billed GPU untracked.
            self._handle_record_failure(user_id, deployment_id, row, provider, handle.provider_instance_id)
            raise
        if updated is None:
            current = None
            try:
                current = self.repo.get(user_id, deployment_id)
            except DeploymentStoreError:
                pass
            if current is not None and current.get("status") != "provisioning":
                self._release_after_state_change(
                    user_id, deployment_id, current, provider, handle.provider_instance_id
                )
                raise DeploymentStateError(
                    f"Deployment {deployment_id} exited provisioning before launch completed "
                    f"(current: {current.get('status')})."
                )
            self._handle_record_failure(user_id, deployment_id, row, provider, handle.provider_instance_id)
            raise DeploymentStoreError(f"Deployment {deployment_id} was not found when recording provider instance.")

        new_status = updated.get("status")
        if new_status == "provisioning":
            record_deployment_lifecycle_event(
                self.repo,
                "provisioning",
                user_id=user_id,
                deployment=updated,
                previous_status="provisioning",
                message=f"Provisioning instance {handle.provider_instance_id} on {provider.provider_id}.",
            )
        elif new_status == "running":
            emit_deployment_lifecycle_notification(
                "running",
                user_id=user_id,
                deployment=updated,
                previous_status="provisioning",
            )
            record_deployment_lifecycle_event(
                self.repo,
                "running",
                user_id=user_id,
                deployment=updated,
                previous_status="provisioning",
            )
        elif new_status == "stopped":
            emit_deployment_lifecycle_notification(
                "stopped",
                user_id=user_id,
                deployment=updated,
                previous_status="provisioning",
            )
            record_deployment_lifecycle_event(
                self.repo,
                "stopped",
                user_id=user_id,
                deployment=updated,
                previous_status="provisioning",
            )
        elif new_status == "terminated":
            emit_deployment_lifecycle_notification(
                "terminated",
                user_id=user_id,
                deployment=updated,
                previous_status="provisioning",
            )
            record_deployment_lifecycle_event(
                self.repo,
                "terminated",
                user_id=user_id,
                deployment=updated,
                previous_status="provisioning",
            )
            release_prepaid_hold_for_deployment(self.repo, wallet_rpc, updated, reason="Provider returned terminated")
            return updated

        if prepaid_quote is not None:
            updated = self._finalize_prepaid_launch(user_id=user_id, deployment=updated, quote=prepaid_quote,
                                                    reservation_id=reservation_id, offer=offer, provider=provider,
                                                    wallet_rpc=wallet_rpc)
        return updated

    def _finalize_prepaid_launch(
        self,
        *,
        user_id: str,
        deployment: Dict[str, Any],
        quote: Dict[str, Any],
        reservation_id: Optional[str],
        offer: GpuOffering,
        provider: BaseGpuProvider,
        wallet_rpc: Optional[Any],
    ) -> Dict[str, Any]:
        dep_id = str(deployment["id"])
        dur_h = int(quote["duration_hours"])
        total_inr = float(quote["total_inr"])
        coupon_code = (quote.get("coupon") or {}).get("code") if isinstance(quote.get("coupon"), dict) else None
        order_number = f"ORD-{dep_id[:8].upper()}"
        upserter = getattr(self.repo, "upsert_linked_order", None)
        created_order: Optional[Dict[str, Any]] = None
        if callable(upserter):
            try:
                created_order = upserter({
                    "order_number": order_number,
                    "user_id": user_id,
                    "deployment_id": dep_id,
                    "item_name": f"{offer.name} ({offer.vram_gb} GB)",
                    "provider_name": offer.provider_name or provider.display_name or provider.provider_id,
                    "duration_minutes": dur_h * 60,
                    "total_cost": total_inr,
                    "currency": "INR",
                    "status": "running",
                    "details": {
                        "gpu_model": offer.name,
                        "workload": "Dedicated GPU Instance",
                        "datacenter": offer.region,
                        "duration": f"{dur_h} hours",
                        "estimated_cost": f"₹{total_inr:,.2f}",
                        "payment_method": "Prepaid Wallet",
                        "payment_status": "Authorized (Wallet Hold)",
                        "price_source": "server_quote",
                        "wallet_reservation_id": reservation_id,
                        "coupon_applied": coupon_code,
                        "quote_breakdown": quote,
                    },
                })
            except Exception as err:  # noqa: BLE001
                logger.warning("Could not create linked order for deployment %s (%s).", dep_id, type(err).__name__)
        if created_order and created_order.get("id"):
            order_id = str(created_order["id"])
            updated_meta = {**(_deployment_billing_meta(deployment)), "order_id": order_id}
            try:
                patched = self.repo.update(user_id, dep_id, {"order_id": order_id, "metadata": updated_meta})
                if patched:
                    deployment = patched
            except Exception:
                pass
            if coupon_code:
                cup = getattr(self.repo, "update_coupon_redemption_status", None)
                if callable(cup):
                    try:
                        cup(user_id=user_id, deployment_id=dep_id, status="reserved", order_id=order_id)
                    except Exception:
                        pass
        emit_gpu_billing_notification(
            "held",
            user_id=user_id,
            deployment=deployment,
            amount_inr=total_inr,
            reservation_id=reservation_id,
            duration_hours=dur_h,
        )
        return deployment

    def _reconcile_timeout(self, provider: BaseGpuProvider, deployment_id: str) -> Tuple[Optional[str], bool]:
        """Best-effort lookup and release when a provider call times out and the adapter supports lookup."""
        finder = getattr(provider, "find_instance_by_deployment", None)
        if not callable(finder):
            return None, False
        try:
            found = finder(deployment_id)
            if inspect.isawaitable(found):
                found = self._run(found, provider.provider_id)
        except Exception as err:  # noqa: BLE001 - best-effort; never mask the original timeout
            logger.warning(
                "Post-timeout instance lookup failed for deployment %s on %s (%s).",
                deployment_id,
                provider.provider_id,
                type(err).__name__,
            )
            return None, False
        if not found:
            return None, False
        found_id = found if isinstance(found, str) else getattr(found, "provider_instance_id", None)
        if not found_id:
            return None, False
        return str(found_id), self._release(provider, str(found_id), deployment_id)

    def _update_if_status(
        self,
        user_id: str,
        deployment_id: str,
        expected_statuses: Tuple[str, ...],
        fields: Dict[str, Any],
        *,
        verified: bool = True,
    ) -> Optional[Dict[str, Any]]:
        """Atomically update a row only if its status still matches `expected_statuses`. A closed run's usage is
        recorded; verified=False when the provider could not confirm when the instance stopped."""
        updater = getattr(self.repo, "update_if_status", None)
        if callable(updater):
            res = updater(user_id, deployment_id, expected_statuses, fields)
        else:
            current = self.repo.get(user_id, deployment_id)
            if current is None or current.get("status") not in expected_statuses:
                return None
            res = self.repo.update(user_id, deployment_id, fields)
        if fields.get("stopped_at") and len(expected_statuses) == 1:
            record_run_usage(
                self.repo,
                expected_statuses[0],
                res,
                verified=verified,
                wallet_rpc=self._active_wallet_rpc(),
            )
        return res  # type: ignore[return-value]

    def _mark_failed(
        self,
        user_id: str,
        deployment_id: str,
        row: Dict[str, Any],
        message: str,
        *,
        provider_instance_id: Optional[str] = None,
        metadata_updates: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Persist failed deployment state without overwriting concurrent termination or masking provider errors."""
        fields: Dict[str, Any] = {
            **_status_fields("failed", row),
            "error_message": message[:ERROR_MESSAGE_MAX],
        }
        if provider_instance_id:
            fields["provider_instance_id"] = provider_instance_id
        if metadata_updates:
            fields["metadata"] = {**(row.get("metadata") or {}), **metadata_updates}
        try:
            updated = self._update_if_status(user_id, deployment_id, ("provisioning",), fields)
            if updated is not None:
                is_timeout = bool((metadata_updates or {}).get("provision_timed_out"))
                emit_deployment_lifecycle_notification(
                    "timed_out" if is_timeout else "failed",
                    user_id=user_id,
                    deployment=updated,
                    previous_status="provisioning",
                    error_message=message,
                )
                record_deployment_lifecycle_event(
                    self.repo,
                    "timed_out" if is_timeout else "failed",
                    user_id=user_id,
                    deployment=updated,
                    previous_status="provisioning",
                    message=message,
                    metadata={"timed_out": is_timeout},
                )
                if not bool((metadata_updates or {}).get("reconciliation_required")):
                    release_prepaid_hold_for_deployment(
                        self.repo,
                        self._active_wallet_rpc(),
                        updated,
                        reason="GPU provisioning failed before running",
                    )
                return updated
            existing = self.repo.get(user_id, deployment_id)
            if existing is None:
                return {**row, **fields}
            # Another worker/request already transitioned the row (e.g., to 'terminated' or 'failed').
            # Preserve its terminal status while recording any discovered provider_instance_id or orphan flags.
            patch: Dict[str, Any] = {}
            if provider_instance_id and not existing.get("provider_instance_id"):
                patch["provider_instance_id"] = provider_instance_id
            if metadata_updates:
                patch["metadata"] = {**(existing.get("metadata") or {}), **metadata_updates}
            if patch and existing.get("status"):
                merged = self._update_if_status(user_id, deployment_id, (existing["status"],), patch)
                return merged or {**existing, **patch}
            return existing
        except DeploymentStoreError as db_err:
            logger.error(
                "Failed to update deployment %s to failed after provisioning error (%s); row may remain in '%s'.",
                deployment_id,
                type(db_err).__name__,
                row.get("status"),
            )
            return {**row, **fields}

    def _release_after_state_change(
        self,
        user_id: str,
        deployment_id: str,
        current: Dict[str, Any],
        provider: BaseGpuProvider,
        provider_instance_id: str,
    ) -> None:
        """Release a newly created provider instance when the deployment exited 'provisioning' mid-launch."""
        released = self._release(provider, provider_instance_id, deployment_id)
        current_status = current.get("status")
        meta = dict(current.get("metadata") or {})
        update_meta = (
            {**meta, "orphaned_instance": False, "reconciliation_required": False}
            if released
            else {
                **meta,
                "orphaned_instance": True,
                "reconciliation_required": True,
                "orphaned_provider_instance_id": provider_instance_id,
            }
        )
        fields: Dict[str, Any] = {"metadata": update_meta}
        if not current.get("provider_instance_id"):
            fields["provider_instance_id"] = provider_instance_id
        if not released and current_status == "failed":
            fields["error_message"] = (
                f"Deployment failed during launch and cleanup of instance {provider_instance_id} failed; "
                "manual cleanup required."
            )[:ERROR_MESSAGE_MAX]
        try:
            if current_status:
                self._update_if_status(user_id, deployment_id, (current_status,), fields)
        except DeploymentStoreError as db_err:
            logger.error(
                "Failed to record post-race cleanup outcome for deployment %s (%s); "
                "status=%s provider_instance_id=%s released=%s.",
                deployment_id,
                type(db_err).__name__,
                current_status,
                provider_instance_id,
                released,
            )

    def _handle_record_failure(
        self,
        user_id: str,
        deployment_id: str,
        row: Dict[str, Any],
        provider: BaseGpuProvider,
        provider_instance_id: str,
    ) -> None:
        """Release the provider instance and record the cleanup outcome so the row avoids staying in provisioning."""
        released = self._release(provider, provider_instance_id, deployment_id)
        if released:
            cleanup_fields: Dict[str, Any] = {
                **_status_fields("terminated", row),
                "error_message": "Provisioned instance was released after failing to record deployment.",
                "metadata": {**(row.get("metadata") or {}), "reconciliation_required": False},
            }
        else:
            cleanup_fields = {
                **_status_fields("failed", row),
                "error_message": (
                    f"Failed to record deployment and release instance {provider_instance_id}; "
                    "manual cleanup required."
                )[:ERROR_MESSAGE_MAX],
                "metadata": {
                    **(row.get("metadata") or {}),
                    "orphaned_instance": True,
                    "reconciliation_required": True,
                    "orphaned_provider_instance_id": provider_instance_id,
                },
            }
        try:
            saved = self._update_if_status(user_id, deployment_id, ("provisioning",), cleanup_fields)
            if saved is not None:
                emit_deployment_lifecycle_notification(
                    "terminated" if released else "failed",
                    user_id=user_id,
                    deployment=saved,
                    previous_status="provisioning",
                    error_message=cleanup_fields.get("error_message"),
                )
                record_deployment_lifecycle_event(
                    self.repo,
                    "terminated" if released else "failed",
                    user_id=user_id,
                    deployment=saved,
                    previous_status="provisioning",
                    message=cleanup_fields.get("error_message"),
                )
        except DeploymentStoreError as db_err:
            logger.error(
                "Failed to record cleanup outcome for deployment %s (%s); row may remain in '%s' "
                "(provider_instance_id=%s, released=%s).",
                deployment_id,
                type(db_err).__name__,
                row.get("status"),
                provider_instance_id,
                released,
            )

    def _release(self, provider: BaseGpuProvider, provider_instance_id: str, deployment_id: str) -> bool:
        try:
            self._run(provider.terminate_instance(provider_instance_id), provider.provider_id)
            logger.warning("Released instance %s after failing to record deployment %s.",
                           provider_instance_id, deployment_id)
            return True
        except ProviderInstanceNotFoundError:
            logger.info(
                "Instance %s (%s) for deployment %s was already absent at provider during cleanup.",
                provider_instance_id,
                provider.provider_id,
                deployment_id,
            )
            return True
        except Exception as err:  # noqa: BLE001 - must log, never mask the original failure
            logger.error("ORPHANED instance %s (%s) for deployment %s: cleanup failed (%s).",
                         provider_instance_id, provider.provider_id, deployment_id, type(err).__name__)
            return False

    # ── Read ───────────────────────────────────────────────────────────────────────────────────────────
    def list(self, user_id: str) -> List[Dict[str, Any]]:
        # Only rows still provisioning are refreshed, so the list moves on without one provider call per row.
        return [self._sync(r) if r["status"] == "provisioning" and r.get("provider_instance_id") else r
                for r in self.repo.list(user_id)]

    def _get_row(self, user_id: str, deployment_id: str) -> Dict[str, Any]:
        row = self.repo.get(user_id, deployment_id)
        if row is None or not row.get("provider_id"):
            raise DeploymentNotFoundError(deployment_id)
        return row

    def get(self, user_id: str, deployment_id: str) -> Dict[str, Any]:
        row = self._get_row(user_id, deployment_id)
        if row["status"] in ACTIVE_STATUSES and row.get("provider_instance_id"):
            return self._sync(row)
        return row

    def list_events(self, user_id: str, deployment_id: str, *, limit: int = 50, offset: int = 0) -> Dict[str, Any]:
        self._get_row(user_id, deployment_id)
        lister = getattr(self.repo, "list_events", None)
        if not callable(lister):
            return {"events": [], "has_more": False}
        return lister(user_id, deployment_id, limit=limit, offset=offset)

    def _sync(
        self,
        row: Dict[str, Any],
        fallback_status: Optional[str] = None,
        *,
        emit_notification: bool = True,
    ) -> Dict[str, Any]:
        """Refresh status and connection details from the provider. Provider errors keep the stored state."""
        prev_status = row.get("status")
        verified = True
        try:
            provider = self.registry.get(row["provider_id"])  # inside try: an unregistered provider keeps the stored row
            status = self._run(provider.get_instance_status(row["provider_instance_id"]), row["provider_id"])
        except ProviderInstanceNotFoundError:
            owner_id = _deployment_billing_meta(row).get("mock_owner_id")
            if row["provider_id"] == "mock" and owner_id and owner_id != get_mock_owner_id() and fallback_status is None:
                return row  # a mock GPU exists only on the machine that created it: missing here does not mean gone
            verified = False  # gone at the provider: when it stopped is unknown, so the run is not charged unreconciled
            fields = {**_status_fields("terminated", row), "error_message": "Instance no longer exists at the provider."}
        except ProviderError as err:
            logger.warning("Status sync failed for deployment %s (%s).", row["id"], type(err).__name__)
            if fallback_status is None:
                return row
            verified = False  # the provider did not confirm the new state: the stop time is ours, not charged unreconciled
            fields = _status_fields(fallback_status, row)
        else:
            fields = _status_fields(STATUS_FROM_PROVIDER[status.status], row)
            if status.host_ip:
                fields["ssh_host"] = status.host_ip
            if status.ssh_port:
                fields["ssh_port"] = status.ssh_port
            mappings = {str(c): p for c, p in status.port_mappings.items()}
            if mappings and mappings != (row.get("metadata") or {}).get("port_mappings"):
                fields["metadata"] = {**(row.get("metadata") or {}), "port_mappings": mappings}
            if status.error_message:
                fields["error_message"] = status.error_message[:ERROR_MESSAGE_MAX]

        new_status = fields.get("status")
        if new_status and new_status != prev_status and prev_status is not None:
            updated = self._update_if_status(row["user_id"], row["id"], (prev_status,), fields, verified=verified)
            if updated is None:
                return self.repo.get(row["user_id"], row["id"]) or row
            if not verified and new_status in ("terminated", "failed"):
                release_prepaid_hold_for_deployment(
                    self.repo,
                    self._active_wallet_rpc(),
                    updated,
                    reason="provider_instance_missing",
                )
            if emit_notification:
                self._emit_transition_notification(updated, prev_status=prev_status, repo=self.repo)
            return updated

        return self.repo.update(row["user_id"], row["id"], fields) or {**row, **fields}

    @staticmethod
    def _emit_transition_notification(
        deployment: Dict[str, Any],
        *,
        prev_status: Optional[str],
        repo: Any = None,
    ) -> None:
        new_status = deployment.get("status")
        if not new_status or new_status == prev_status:
            return
        meta = deployment.get("metadata") if isinstance(deployment.get("metadata"), dict) else {}
        if new_status == "running":
            event = "running"
        elif new_status == "stopped":
            event = "stopped"
        elif new_status == "terminated":
            event = "terminated"
        elif new_status == "failed":
            event = "timed_out" if meta.get("provision_timed_out") else "failed"
        elif new_status == "provisioning":
            event = "initiated"
        else:
            return
        uid = str(deployment.get("user_id") or "")
        emit_deployment_lifecycle_notification(
            event,
            user_id=uid,
            deployment=deployment,
            previous_status=prev_status,
            error_message=deployment.get("error_message"),
        )
        if repo is not None:
            record_deployment_lifecycle_event(
                repo,
                event,
                user_id=uid,
                deployment=deployment,
                previous_status=prev_status,
                message=deployment.get("error_message"),
                metadata={"timed_out": bool(meta.get("provision_timed_out"))} if event == "timed_out" else None,
            )

    # ── Lifecycle ──────────────────────────────────────────────────────────────────────────────────────
    def stop(self, user_id: str, deployment_id: str) -> Dict[str, Any]:
        row = self._get_row(user_id, deployment_id)
        if row["status"] != "running":
            raise DeploymentStateError(f"Only running deployments can be stopped (current: {row['status']}).")
        provider = self.registry.get(row["provider_id"])
        self._run(provider.pause_instance(row["provider_instance_id"]), provider.provider_id)
        return self._sync(row, fallback_status="stopped")

    def resume(self, user_id: str, deployment_id: str) -> Dict[str, Any]:
        row = self._get_row(user_id, deployment_id)
        if row["status"] != "stopped":
            raise DeploymentStateError(f"Only stopped deployments can be resumed (current: {row['status']}).")
        meta_check = _deployment_billing_meta(row)
        if (row.get("billing_mode") or meta_check.get("billing_mode")) == "prepaid_hold":
            raise DeploymentStateError(
                "Prepaid GPU reservations are settled when stopped and cannot be resumed. Launch a new deployment from the GPU Marketplace."
            )
        self._require_positive_wallet_balance(user_id)
        provider = self.registry.get(row["provider_id"])
        # Stamped before the provider call: the reconciler times out 'provisioning' from this, not created_at,
        # so a resumed instance is never released as stuck. Increment lifecycle_seq so post-resume transitions
        # carry a distinct outbox idempotency key.
        existing_meta = dict(row.get("metadata") or {})
        next_seq = int(existing_meta.get("lifecycle_seq") or 0) + 1
        meta = {**existing_meta, "provisioning_started_at": _now(), "lifecycle_seq": next_seq}
        row = self.repo.update(user_id, deployment_id, {"metadata": meta}) or {**row, "metadata": meta}
        self._run(provider.resume_instance(row["provider_instance_id"]), provider.provider_id)
        updated = self._sync(row, fallback_status="provisioning", emit_notification=False)
        resumed_status = updated.get("status")
        if resumed_status in ("provisioning", "running"):
            emit_deployment_lifecycle_notification(
                "resumed",
                user_id=user_id,
                deployment=updated,
                previous_status="stopped",
            )
            record_deployment_lifecycle_event(
                self.repo,
                "resumed",
                user_id=user_id,
                deployment=updated,
                previous_status="stopped",
                message=(
                    "GPU instance resumed and is running."
                    if resumed_status == "running"
                    else "GPU instance resumed and is provisioning."
                ),
            )
        elif resumed_status and resumed_status != "stopped":
            self._emit_transition_notification(updated, prev_status="stopped", repo=self.repo)
        return updated

    def terminate(self, user_id: str, deployment_id: str) -> Dict[str, Any]:
        row = self._get_row(user_id, deployment_id)
        prev_status = row["status"]
        if prev_status == "terminated":
            return row  # idempotent
        verified = True
        if row.get("provider_instance_id"):
            provider = self.registry.get(row["provider_id"])
            try:
                self._run(provider.terminate_instance(row["provider_instance_id"]), provider.provider_id)
            except ProviderInstanceNotFoundError:
                verified = False  # already gone at the provider: record it as terminated, stop time unconfirmed
        fields = _status_fields("terminated", row)
        updated = self._update_if_status(user_id, deployment_id, (prev_status,), fields, verified=verified)
        if updated is None:
            return self.repo.get(user_id, deployment_id) or {**row, **fields}
        if prev_status == "provisioning":
            release_prepaid_hold_for_deployment(
                self.repo,
                self._active_wallet_rpc(),
                updated,
                reason="Deployment terminated before running",
            )
        emit_deployment_lifecycle_notification(
            "terminated",
            user_id=user_id,
            deployment=updated,
            previous_status=prev_status,
        )
        record_deployment_lifecycle_event(
            self.repo,
            "terminated",
            user_id=user_id,
            deployment=updated,
            previous_status=prev_status,
            message="GPU resources permanently released and deployment terminated.",
        )
        return updated
