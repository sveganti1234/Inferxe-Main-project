"""
FastAPI Router for Inferxe Centralized Multi-User Notification System.
Provides endpoints for customers and administrators with full authentication,
role-based authorization, and real-time polling support.
"""

import os
import logging
from typing import Any, Dict, Literal, Optional
from decimal import Decimal
from pydantic import BaseModel, Field
from fastapi import APIRouter, Depends, HTTPException, Query, Response, status

from .auth import (
    AuthenticatedUser,
    get_current_user,
    get_verified_cognito_identity,
    require_admin_user,
    require_internal_service,
    require_superadmin_user,
)
from .service import (
    InsufficientAvailableBalanceError,
    SpendLimitReachedError,
    NotificationService,
    OrderStateConflict,
    ProfileConflictError,
    ReservationConflictError,
    ReservationFeatureDisabledError,
    ReservationNotFoundError,
    convert_wallet_amount_to_inr,
    normalize_notification_portal,
    normalize_wallet_currency,
)
from .db import PG_DB, PG_HOST, DBConnection, PoolTimeoutError, HEALTH_CHECK_POOL_WAIT_SECONDS

logger = logging.getLogger("inferxe.notifications.router")

router = APIRouter(prefix="/api", tags=["notifications"])

# ── Pydantic Request Models ──

class BroadcastRequest(BaseModel):
    title: str = Field(..., min_length=1, max_length=255)
    message: str = Field(..., min_length=1)
    target_group: Optional[str] = "all"
    idempotency_key: Optional[str] = None

class SuperAdminAdminCreatedRequest(BaseModel):
    created_admin_id: Optional[str] = Field(default=None, max_length=128)
    created_email: Optional[str] = Field(default=None, max_length=255)
    idempotency_key: Optional[str] = None

class SuperAdminAdminDeletedRequest(BaseModel):
    deleted_admin_id: Optional[str] = Field(default=None, max_length=128)
    deleted_email: Optional[str] = Field(default=None, max_length=255)
    idempotency_key: Optional[str] = None

class PriceUpdateRequest(BaseModel):
    gpu_id: str = Field(..., min_length=1)
    new_price: float = Field(..., gt=0)
    idempotency_key: Optional[str] = None
    # The saved listing's name and price before the change (from the admin listings API).
    gpu_name: Optional[str] = Field(default=None, max_length=128)
    old_price: Optional[float] = Field(default=None, gt=0)

class GpuListingCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    gpu_model: Optional[str] = Field(default=None, max_length=128)
    vram: Optional[str] = Field(default="24 GB", max_length=64)
    region: Optional[str] = Field(default="Mumbai, IN", max_length=128)
    price: float = Field(..., gt=0)
    listing_id: Optional[str] = Field(default=None, max_length=64)
    quantity: Optional[int] = Field(default=1, ge=1)
    currency: Optional[str] = Field(default="INR", max_length=16)
    billing_unit: Optional[str] = Field(default="hr", max_length=32)
    idempotency_key: Optional[str] = None

class MaintenanceRequest(BaseModel):
    gpu_model: str = Field(..., min_length=1)
    region: str = Field(..., min_length=1)
    start_time: str = Field(..., min_length=1)
    end_time: str = Field(..., min_length=1)
    reason: str = Field(..., min_length=1)
    idempotency_key: Optional[str] = None

class WalletTransactionRequest(BaseModel):
    amount: float = Field(...)
    currency: Optional[str] = Field(default="INR", max_length=16)
    status: Optional[str] = "completed"
    type: Optional[str] = None
    description: Optional[str] = "Wallet Transaction"
    idempotency_key: Optional[str] = Field(default=None, min_length=1, max_length=100)
    # Administrators only: the customer whose wallet is credited (defaults to the caller).
    target_user_id: Optional[str] = Field(default=None, min_length=1, max_length=128)
    # Required for administrator credits; recorded in the transaction and the audit history.
    reason: Optional[str] = Field(default=None, max_length=500)

# Single administrator credit ceiling (INR) to catch typing mistakes; larger credits need several entries.
MAX_ADMIN_CREDIT = 1_000_000
# Demo top-up ceiling (INR) per transaction, when WALLET_SELF_RECHARGE_ENABLED is on.
MAX_DEMO_TOPUP = 100_000

class WalletRefundRequest(BaseModel):
    original_transaction_id: str = Field(..., min_length=1, description="ID of the original debit transaction to refund")
    amount: Decimal = Field(..., gt=0, description="Refund amount (max 2 decimal places)")
    description: Optional[str] = "Wallet refund"
    idempotency_key: Optional[str] = Field(default=None, min_length=1, max_length=100)
    # The customer whose debit is refunded (refunds are administrator-only).
    target_user_id: str = Field(..., min_length=1, max_length=128)

class DeploymentStatusRequest(BaseModel):
    deployment_id: str = Field(..., min_length=1)
    new_status: str = Field(..., min_length=1)
    gpu_name: Optional[str] = "NVIDIA H100"
    deployment_name: Optional[str] = None
    region: Optional[str] = "Mumbai, IN"
    error_message: Optional[str] = None
    idempotency_key: Optional[str] = None

class GpuRecommendationRequest(BaseModel):
    instance_id: str = Field(..., min_length=1)
    bot_permission: bool = True

class GpuAlertTriggerRequest(BaseModel):
    instance_id: str = Field(..., min_length=1)
    alert_type: str = Field(..., min_length=1)
    title: str = Field(..., min_length=1)
    message: str = Field(..., min_length=1)
    idempotency_key: Optional[str] = None


class ProfileSyncRequest(BaseModel):
    full_name: Optional[str] = Field(default=None, max_length=150)
    username: Optional[str] = Field(default=None, max_length=150)
    organization: Optional[str] = Field(default=None, max_length=255)
    phone_number: Optional[str] = Field(default=None, max_length=64)


class InternalNotificationCreateRequest(BaseModel):
    user_id: str = Field(..., min_length=1, max_length=128)
    title: str = Field(..., min_length=1, max_length=255)
    message: str = Field(..., min_length=1)
    notification_type: str = Field(default="SYSTEM_ALERT", min_length=1, max_length=64)
    related_entity_id: Optional[str] = Field(default=None, max_length=128)
    metadata: Optional[dict] = None
    idempotency_key: Optional[str] = Field(default=None, max_length=255)


class InternalLlmWalletDebitRequest(BaseModel):
    user_id: str = Field(..., min_length=1, max_length=128)
    amount: float = Field(..., gt=0)
    model: str = Field(..., min_length=1, max_length=200)
    provider: Optional[str] = Field(default=None, max_length=64)
    request_id: str = Field(..., min_length=1, max_length=128)
    input_tokens: int = Field(default=0, ge=0)
    output_tokens: int = Field(default=0, ge=0)


class InternalOrderWalletDebitRequest(BaseModel):
    user_id: str = Field(..., min_length=1, max_length=128)
    order_id: str = Field(..., pattern=r"^[0-9a-fA-F-]{36}$")
    amount: float = Field(..., gt=0)
    description: str = Field(default="GPU reservation order", min_length=1, max_length=255)


class InternalOrderCancelRequest(BaseModel):
    user_id: str = Field(..., min_length=1, max_length=128)
    order_id: str = Field(..., pattern=r"^[0-9a-fA-F-]{36}$")


class InternalWalletReserveRequest(BaseModel):
    user_id: str = Field(..., min_length=1, max_length=128)
    reference: str = Field(..., min_length=1, max_length=200)
    amount: float = Field(..., gt=0)
    kind: str = Field(default="llm_inference", min_length=1, max_length=32)
    ttl_seconds: int = Field(default=900, ge=30, le=86400)
    metadata: Optional[Dict[str, Any]] = None


class InternalWalletSettleRequest(BaseModel):
    user_id: str = Field(..., min_length=1, max_length=128)
    reservation_id: str = Field(..., min_length=1, max_length=64)
    request_key: str = Field(..., min_length=1, max_length=200)
    actual_cost_inr: float = Field(..., ge=0)
    description: Optional[str] = Field(default=None, max_length=500)


class InternalWalletReleaseRequest(BaseModel):
    user_id: str = Field(..., min_length=1, max_length=128)
    reservation_id: str = Field(..., min_length=1, max_length=64)
    reason: Optional[str] = Field(default=None, max_length=500)

# ── Profile Synchronization & Internal Notification Endpoints ──

@router.post("/profiles/sync")
def sync_customer_profile_endpoint(
    req: Optional[ProfileSyncRequest] = None,
    user: AuthenticatedUser = Depends(get_verified_cognito_identity),
):
    """
    Ensure the authenticated Cognito customer has an active row in PostgreSQL `profiles`
    before notification creation or wallet operations run.
    """
    claims = user.claims or {}
    payload = req or ProfileSyncRequest()
    full_name = (
        payload.full_name
        or claims.get("name")
        or claims.get("preferred_username")
        or str(user.email).split("@")[0]
    )
    username = payload.username or claims.get("cognito:username") or str(user.email).split("@")[0]
    phone_number = payload.phone_number or claims.get("phone_number")
    raw_auth_time = claims.get("auth_time")
    try:
        auth_time = int(raw_auth_time) if raw_auth_time is not None else None
    except (TypeError, ValueError):
        auth_time = None

    try:
        profile = NotificationService.sync_customer_profile(
            user_id=user.user_id,
            email=str(user.email),
            full_name=full_name,
            username=username,
            organization=payload.organization,
            phone_number=phone_number,
            auth_time=auth_time,
        )
        if claims.get("email_verified") in (True, "true"):
            NotificationService.grant_welcome_credit_safe(user.user_id)
        return {"ok": True, "profile": profile}
    except ProfileConflictError as pce:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=str(pce),
        )
    except PermissionError as pe:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=str(pe),
        )
    except ValueError as ve:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(ve),
        )


@router.post("/notifications/internal", status_code=status.HTTP_201_CREATED, dependencies=[Depends(require_internal_service)])
def create_internal_notification(req: InternalNotificationCreateRequest, response: Response):
    """
    Authoritative internal notification persistence endpoint for loopback Inferxe backend services.
    Requires HMAC-SHA256 service signature, optional idempotency_key deduplication via notification_outbox,
    and an existing PostgreSQL `profiles.user_id` row.
    """
    try:
        result = NotificationService.create_customer_notification_checked(
            user_id=req.user_id,
            title=req.title,
            message=req.message,
            notification_type=req.notification_type,
            related_entity_id=req.related_entity_id,
            metadata=req.metadata,
            idempotency_key=req.idempotency_key,
        )
        if result.get("duplicate"):
            response.status_code = status.HTTP_200_OK
            return {"ok": True, "duplicate": True, "notification": None}
        return {"ok": True, "duplicate": False, "notification": result}
    except LookupError as le:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(le))
    except ValueError as ve:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(ve))


# ── Diagnostic & Health Endpoints ──

@router.get("/notifications/db-status")
def get_db_status():
    """Returns database connection status and engine details."""
    try:
        # Short wait so the probe stays fast when the pool is saturated.
        with DBConnection(autocommit=True, timeout=HEALTH_CHECK_POOL_WAIT_SECONDS) as conn:
            cur = conn.cursor()
            cur.execute("SELECT current_database(), version();")
            row = cur.fetchone()
            return {
                "status": "healthy",
                "database_engine": "PostgreSQL",
                "database_name": row[0] if row else PG_DB,
                "host": PG_HOST,
                "connected": True,
            }
    except PoolTimeoutError:
        logger.warning("PostgreSQL health check: connection pool saturated.")
        return {
            "status": "degraded",
            "database_engine": "PostgreSQL",
            "database_name": PG_DB,
            "connected": False,
            "pool_saturated": True,
            "error": "PostgreSQL connection pool is saturated.",
        }
    except Exception as e:
        logger.error("PostgreSQL health check failed (%s).", type(e).__name__)
        return {
            "status": "degraded",
            "database_engine": "PostgreSQL",
            "database_name": PG_DB,
            "connected": False,
            "error": "PostgreSQL connection failed.",
        }

# ── Customer Endpoints ──

@router.get("/notifications")
def list_notifications(
    unread_only: bool = Query(False, description="Filter for unread notifications only"),
    limit: int = Query(50, ge=1, le=200, description="Page limit"),
    offset: int = Query(0, ge=0, description="Page offset"),
    portal: Optional[Literal["all", "gpu", "llm"]] = Query(
        None,
        description="Optional portal scope ('llm', 'gpu', or 'all').",
    ),
    user: AuthenticatedUser = Depends(get_current_user),
):
    """
    Returns user-specific notifications for the authenticated user.
    Customer A can NEVER view Customer B's notifications.
    """
    normalized_portal = normalize_notification_portal(portal)
    kwargs: dict[str, Any] = {
        "user_id": user.user_id,
        "unread_only": unread_only,
        "limit": limit,
        "offset": offset,
    }
    if normalized_portal is not None:
        kwargs["portal"] = normalized_portal
    return NotificationService.get_notifications(**kwargs)

@router.get("/notifications/unread-count")
def get_unread_count(
    portal: Optional[Literal["all", "gpu", "llm"]] = Query(
        None,
        description="Optional portal scope ('llm', 'gpu', or 'all').",
    ),
    user: AuthenticatedUser = Depends(get_current_user),
):
    """Returns real-time unread count badge value for the current user."""
    normalized_portal = normalize_notification_portal(portal)
    count = (
        NotificationService.get_unread_count(user.user_id, portal=normalized_portal)
        if normalized_portal is not None
        else NotificationService.get_unread_count(user.user_id)
    )
    return {"unread_count": count}

@router.patch("/notifications/{notification_id}/read")
def mark_notification_as_read(
    notification_id: str,
    user: AuthenticatedUser = Depends(get_current_user),
):
    """
    Marks a notification as read.
    Enforces user isolation: raises 403 Forbidden if notification belongs to another user.
    """
    try:
        updated = NotificationService.mark_as_read(notification_id, user.user_id)
        return updated
    except KeyError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Notification not found.",
        )
    except PermissionError as pe:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=str(pe),
        )

@router.patch("/notifications/read-all")
def mark_all_notifications_as_read(
    portal: Optional[Literal["all", "gpu", "llm"]] = Query(
        None,
        description="Optional portal scope ('llm', 'gpu', or 'all').",
    ),
    user: AuthenticatedUser = Depends(get_current_user),
):
    """Marks unread notifications for the authenticated user as read (optionally scoped by portal)."""
    normalized_portal = normalize_notification_portal(portal)
    count = (
        NotificationService.mark_all_as_read(user.user_id, portal=normalized_portal)
        if normalized_portal is not None
        else NotificationService.mark_all_as_read(user.user_id)
    )
    return {"status": "success", "updated_count": count}

@router.delete("/notifications/{notification_id}")
def delete_notification(
    notification_id: str,
    user: AuthenticatedUser = Depends(get_current_user),
):
    """
    Deletes a notification belonging to the authenticated user.
    Enforces user isolation: raises 403 Forbidden if notification belongs to another user.
    """
    try:
        NotificationService.delete_notification(notification_id, user.user_id)
        return {"deleted": True, "id": notification_id}
    except KeyError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Notification not found.",
        )
    except PermissionError as pe:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=str(pe),
        )

# ── Admin Endpoints ──

@router.post("/notifications/broadcast")
def broadcast_announcement(
    req: BroadcastRequest,
    admin: AuthenticatedUser = Depends(require_admin_user),
):
    """Admin-only: Broadcasts platform announcement to customers."""
    result = NotificationService.process_system_announcement(
        admin_user_id=admin.user_id,
        title=req.title,
        message=req.message,
        target_group=req.target_group or "all",
        idempotency_key=req.idempotency_key,
    )
    return result

@router.post("/notifications/price-update")
@router.put("/notifications/price-update")
@router.patch("/notifications/price-update")
@router.post("/gpu/update-price")
@router.put("/gpu/update-price")
@router.patch("/gpu/update-price")
def update_gpu_price(
    req: PriceUpdateRequest,
    admin: AuthenticatedUser = Depends(require_admin_user),
):
    """
    Admin-only: Updates GPU hourly price and broadcasts notifications to customers.
    Also creates an admin audit alert for tracking.
    """
    try:
        result = NotificationService.process_gpu_price_update(
            admin_user_id=admin.user_id,
            gpu_id=req.gpu_id,
            new_price=req.new_price,
            idempotency_key=req.idempotency_key,
            gpu_name=req.gpu_name,
            old_price=req.old_price,
        )
        return result
    except Exception as exc:
        logger.error(f"Failed to update GPU price for {req.gpu_id}: {exc}", exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Price update failed: {str(exc)}",
        )

@router.post("/notifications/gpu-listing")
@router.put("/notifications/gpu-listing")
@router.patch("/notifications/gpu-listing")
def create_gpu_listing(
    req: GpuListingCreateRequest,
    admin: AuthenticatedUser = Depends(require_admin_user),
):
    """
    Admin-only: Creates a new GPU listing in inventory and records an audit notification
    for administrators in an atomic transaction.
    """
    gpu_model = req.gpu_model or req.name.replace("NVIDIA ", "").strip()
    result = NotificationService.process_gpu_listing_create(
        admin_user_id=admin.user_id,
        name=req.name,
        gpu_model=gpu_model,
        vram=req.vram or "24 GB",
        region=req.region or "Mumbai, IN",
        price=req.price,
        listing_id=req.listing_id,
        quantity=req.quantity or 1,
        currency=req.currency or "INR",
        billing_unit=req.billing_unit or "hr",
        idempotency_key=req.idempotency_key,
    )
    return result

@router.post("/notifications/superadmin/admin-created")
def notify_superadmin_admin_created(
    req: SuperAdminAdminCreatedRequest,
    user: AuthenticatedUser = Depends(require_superadmin_user),
):
    """
    Governance notification endpoint triggered when an Admin account is created.
    Restricted to authenticated Super Admin users only.
    """
    return NotificationService.process_superadmin_admin_created(
        actor_admin_id=user.user_id,
        created_admin_id=req.created_admin_id,
        created_email=req.created_email,
        idempotency_key=req.idempotency_key,
    )

@router.post("/notifications/superadmin/admin-deleted")
def notify_superadmin_admin_deleted(
    req: SuperAdminAdminDeletedRequest,
    user: AuthenticatedUser = Depends(require_superadmin_user),
):
    """
    Governance notification endpoint triggered when an Admin account is deleted.
    Restricted to authenticated Super Admin users only.
    """
    return NotificationService.process_superadmin_admin_deleted(
        actor_admin_id=user.user_id,
        deleted_admin_id=req.deleted_admin_id,
        deleted_email=req.deleted_email,
        idempotency_key=req.idempotency_key,
    )

@router.post("/notifications/maintenance")
def schedule_maintenance(
    req: MaintenanceRequest,
    admin: AuthenticatedUser = Depends(require_admin_user),
):
    """Admin-only: Schedules GPU maintenance and notifies affected customers."""
    result = NotificationService.process_maintenance_schedule(
        admin_user_id=admin.user_id,
        gpu_model=req.gpu_model,
        region=req.region,
        start_time=req.start_time,
        end_time=req.end_time,
        reason=req.reason,
        idempotency_key=req.idempotency_key,
    )
    return result

# ── Integrated Workflow Triggers (Wallet & Deployments) ──

def _scoped_idempotency_key(user: AuthenticatedUser, operation: str, key: Optional[str]) -> Optional[str]:
    """A client-chosen key, namespaced to the caller and the operation: one caller can no longer pre-claim or collide
    with another caller's key, or with a server key such as "paytm:<order>". None keeps the service's own fallback."""
    return f"user:{user.user_id}:{operation}:{key}" if key else None


def _self_recharge_enabled() -> bool:
    """Demo "Add money": customers credit their own wallet with no payment taken (off unless set)."""
    return os.environ.get("WALLET_SELF_RECHARGE_ENABLED", "").strip().lower() in ("1", "true", "yes")


@router.post("/wallet/transactions")
def process_wallet_transaction(
    req: WalletTransactionRequest,
    user: AuthenticatedUser = Depends(get_current_user),
):
    """
    Integrated wallet endpoint:
    - Amount > 0: Recharges a wallet and generates WALLET_RECHARGE notification. Administrators credit a
      customer with an audit reason; customers can credit only their own wallet, and only as a labelled demo
      top-up when WALLET_SELF_RECHARGE_ENABLED is on (there is no payment gateway).
    - Amount < 0: Debits the caller's own wallet and generates WALLET_DEBIT and threshold notifications.
    """
    demo_topup = req.amount >= 0 and not user.is_admin
    if demo_topup and not _self_recharge_enabled():
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Wallet top-ups are not self-service yet. Please contact Inferxe support to add funds.",
        )
    if req.target_user_id and not user.is_admin:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Only administrators can act on another wallet.")
    if req.target_user_id and req.amount < 0:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="target_user_id is only supported for credits.")
    try:
        req_currency = normalize_wallet_currency(req.currency)
    except ValueError as ve:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(ve))
    admin_credit = None
    if demo_topup:
        try:
            amount_inr = float(convert_wallet_amount_to_inr(req.amount, req_currency))
        except ValueError:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Enter an amount greater than 0 and at most {MAX_DEMO_TOPUP:,}.")
        if not (0 < amount_inr <= MAX_DEMO_TOPUP):
            detail = (
                f"Enter an amount greater than 0 and at most {MAX_DEMO_TOPUP:,}."
                if req_currency == "INR"
                else f"Top-up amount exceeds the ₹{MAX_DEMO_TOPUP:,} INR equivalent ceiling."
            )
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=detail)
    elif req.amount >= 0:
        reason = (req.reason or "").strip()
        if not req.target_user_id:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Choose the customer whose wallet should be credited (target_user_id).")
        if len(reason) < 3:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Please give a reason (at least 3 characters) for the audit history.")
        try:
            amount_inr = float(convert_wallet_amount_to_inr(req.amount, req_currency))
        except ValueError:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Credit must be greater than 0 and at most {MAX_ADMIN_CREDIT:,}.")
        if not (0 < amount_inr <= MAX_ADMIN_CREDIT):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Credit must be greater than 0 and at most {MAX_ADMIN_CREDIT:,}.")
        admin_credit = {"administrator_email": user.email or user.user_id, "reason": reason}
    try:
        tx_status = (req.status or "completed").strip().lower()
        if tx_status == "failed":
            target_uid = req.target_user_id or user.user_id
            direction = "credit" if req.amount >= 0 else "debit"
            tx_type = (req.type or ("top_up" if req.amount >= 0 else "usage_charge")).strip() or "usage_charge"
            return NotificationService.record_wallet_transaction_failure(
                user_id=target_uid,
                amount=abs(req.amount),
                reason=req.reason or req.description or "Wallet transaction failed.",
                transaction_type=tx_type,
                direction=direction,
                description=req.description or "Wallet Transaction",
                idempotency_key=req.idempotency_key,
            )
        if req.amount >= 0:
            recharge_kwargs = {
                "user_id": req.target_user_id or user.user_id,
                "amount": req.amount,
                "idempotency_key": _scoped_idempotency_key(user, "credit", req.idempotency_key),
                "admin_credit": admin_credit,
            }
            if req_currency != "INR":
                recharge_kwargs["currency"] = req_currency
            result = NotificationService.process_wallet_recharge(**recharge_kwargs)
        else:
            debit_amount = abs(req.amount) if req_currency == "INR" else float(convert_wallet_amount_to_inr(abs(req.amount), req_currency))
            result = NotificationService.process_wallet_debit(
                user_id=user.user_id,
                amount=debit_amount,
                description=req.description or "GPU Compute Usage",
                idempotency_key=_scoped_idempotency_key(user, "debit", req.idempotency_key),
            )
        return result
    except ValueError as ve:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(ve))

@router.post("/wallet/refund")
def process_wallet_refund_endpoint(
    req: WalletRefundRequest,
    user: AuthenticatedUser = Depends(get_current_user),
):
    """
    Administrator refund of a customer's usage charge (customers cannot refund their own charges).
    - Requires an administrator session; the customer is target_user_id, and the original debit must be theirs.
    - Links refund to an existing eligible debit transaction.
    - Prevents over-refunding via refunded_amount tracking.
    - Idempotent via idempotency_key.
    - All operations atomic in a single database transaction.
    """
    if not user.is_admin:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Refunds are issued by Inferxe support. Please contact support.")
    try:
        result = NotificationService.process_wallet_refund(
            user_id=req.target_user_id,
            original_transaction_id=req.original_transaction_id,
            amount=req.amount,
            idempotency_key=_scoped_idempotency_key(user, "refund", req.idempotency_key),
            description=req.description,
        )
        return result
    except ValueError as ve:
        msg = str(ve)
        if "not found" not in msg.lower():
            try:
                NotificationService.record_wallet_transaction_failure(
                    user_id=req.target_user_id,  # the customer whose refund failed, not the administrator
                    amount=float(req.amount),
                    reason=msg,
                    transaction_type="refund",
                    direction="credit",
                    description=req.description or "Wallet refund",
                    idempotency_key=f"refund_fail:{req.idempotency_key}" if req.idempotency_key else None,
                    notification_type="REFUND_FAILED",
                    title="Refund Failed",
                    original_transaction_id=req.original_transaction_id,
                )
            except Exception as rec_err:
                logger.warning("Failed to record refund failure audit/notification: %s", type(rec_err).__name__)
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=msg)


@router.get("/wallet/admin/customers/{customer_id}/overview")
def admin_get_customer_wallet_and_payments(
    customer_id: str,
    limit: int = Query(50, ge=1, le=200),
    admin: AuthenticatedUser = Depends(require_admin_user),
):
    """Admin-only: Returns customer wallet balance, transactions (including failed/refunds/top-ups), and payment orders."""
    return NotificationService.get_customer_wallet_and_payments_admin(customer_id, limit=limit)

def _wallet_response_must_not_be_cached(response: Response) -> None:
    """Balance and ledger reads are per-account and change on every top-up. A cached ₹0 must not be reused."""
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["Pragma"] = "no-cache"


@router.get("/wallet/internal/balance/{user_id}", dependencies=[Depends(require_internal_service)])
def internal_get_wallet_balance(user_id: str):
    """Internal loopback endpoint for the inference service to check a customer's INR credit balance."""
    return NotificationService.get_wallet_balance(user_id=user_id)


@router.post("/wallet/internal/llm-debit", dependencies=[Depends(require_internal_service)])
def internal_llm_wallet_debit(req: InternalLlmWalletDebitRequest):
    """
    Internal loopback endpoint for the inference gateway (8001) to settle LLM token usage
    charges against the customer's wallet atomically and idempotently.
    """
    label = f"LLM inference · {req.model}"
    if req.input_tokens or req.output_tokens:
        label = f"{label} ({req.input_tokens + req.output_tokens} tok)"
    tx_ref = f"llm_debit:{req.request_id}"
    try:
        return NotificationService.process_wallet_debit(
            user_id=req.user_id,
            amount=req.amount,
            description=label[:255],
            idempotency_key=tx_ref,
            transaction_type="usage_charge",
            source="llm_inference",
            transaction_reference=tx_ref,
            allow_partial_clamp=True,
            emit_debit_notification=False,
        )
    except ValueError as ve:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(ve))


@router.post("/wallet/internal/order-debit", dependencies=[Depends(require_internal_service)])
def internal_order_wallet_debit(req: InternalOrderWalletDebitRequest):
    """
    Internal loopback endpoint for the customer API (Express) to charge a checkout order to the wallet.
    The amount is the server's own quote; one charge per order (idempotency key order:<id>:charge).
    """
    key = f"order:{req.order_id.lower()}:charge"
    try:
        result = NotificationService.process_wallet_debit(
            user_id=req.user_id,
            amount=req.amount,
            description=req.description,
            idempotency_key=key,
            transaction_type="usage_charge",
            source="order",
            transaction_reference=f"order:{req.order_id.lower()}",
            order_id=req.order_id.lower(),
        )
    except ValueError as ve:
        # insufficient (or held) balance: a definite refusal, nothing was charged
        raise HTTPException(status_code=status.HTTP_402_PAYMENT_REQUIRED, detail=str(ve))
    if result.get("status") == "skipped":  # a retry of an order that was already charged: report that charge
        with DBConnection() as conn:
            cur = conn.cursor()
            cur.execute("SELECT id FROM wallet_transactions WHERE idempotency_key = %s AND user_id = %s;", (key, req.user_id))
            row = cur.fetchone()
        if not row:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="A charge for this order is already in progress.")
        return {"status": "success", "transaction_id": str(row[0]), "duplicate": True}
    return result


@router.post("/wallet/internal/order-cancel", dependencies=[Depends(require_internal_service)])
def internal_order_cancel(req: InternalOrderCancelRequest):
    """
    Internal loopback endpoint for the customer API (Express) to cancel an order. A wallet charge is refunded in full
    (key order:<id>:refund) only before the order's reservation starts; the cancel and the refund are one transaction.
    """
    try:
        return NotificationService.process_order_cancel_refund(user_id=req.user_id, order_id=req.order_id.lower())
    except LookupError as le:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(le))
    except OrderStateConflict as oc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail={"code": oc.code, "message": str(oc)})
    except ValueError as ve:
        # nothing was changed: the order keeps its status and the wallet its balance
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(ve))


@router.post("/wallet/internal/reservations/reserve", dependencies=[Depends(require_internal_service)])
def internal_wallet_reserve(req: InternalWalletReserveRequest):
    """Internal HMAC-protected endpoint to atomically reserve wallet funds via `wallet_reserve()`."""
    try:
        return NotificationService.reserve_wallet_funds(
            user_id=req.user_id,
            reference=req.reference,
            amount=req.amount,
            kind=req.kind,
            ttl_seconds=req.ttl_seconds,
            metadata=req.metadata,
        )
    except SpendLimitReachedError:
        raise HTTPException(status_code=status.HTTP_402_PAYMENT_REQUIRED, detail="monthly_spend_limit_reached")
    except InsufficientAvailableBalanceError as exc:
        raise HTTPException(status_code=status.HTTP_402_PAYMENT_REQUIRED, detail=str(exc))
    except ReservationConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except ReservationNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    except ReservationFeatureDisabledError as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc))
    except ValueError as ve:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(ve))


@router.post("/wallet/internal/reservations/settle", dependencies=[Depends(require_internal_service)])
def internal_wallet_settle(req: InternalWalletSettleRequest):
    """Internal HMAC-protected endpoint to atomically settle a reservation via `wallet_settle_llm_usage()`."""
    try:
        return NotificationService.settle_llm_reservation(
            user_id=req.user_id,
            reservation_id=req.reservation_id,
            request_key=req.request_key,
            actual_cost_inr=req.actual_cost_inr,
            description=req.description,
        )
    except InsufficientAvailableBalanceError as exc:
        raise HTTPException(status_code=status.HTTP_402_PAYMENT_REQUIRED, detail=str(exc))
    except ReservationNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    except ReservationConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except ReservationFeatureDisabledError as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc))
    except ValueError as ve:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(ve))


@router.post("/wallet/internal/reservations/release", dependencies=[Depends(require_internal_service)])
def internal_wallet_release(req: InternalWalletReleaseRequest):
    """Internal HMAC-protected endpoint to idempotently release a held reservation via `wallet_release()`."""
    try:
        return NotificationService.release_wallet_reservation(
            user_id=req.user_id,
            reservation_id=req.reservation_id,
            reason=req.reason,
        )
    except ReservationNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    except ReservationConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except ReservationFeatureDisabledError as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc))
    except ValueError as ve:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(ve))



@router.get("/wallet/balance")
def get_wallet_balance(
    response: Response,
    user: AuthenticatedUser = Depends(get_current_user),
):
    """Returns the wallet balance for the authenticated user from the central wallets table."""
    _wallet_response_must_not_be_cached(response)
    return NotificationService.get_wallet_balance(user_id=user.user_id)

@router.get("/wallet/transactions/history")
def get_wallet_transaction_history(
    response: Response,
    limit: int = Query(50, ge=1, le=200, description="Page limit"),
    offset: int = Query(0, ge=0, description="Page offset"),
    user: AuthenticatedUser = Depends(get_current_user),
):
    """
    Returns the wallet transaction history for the authenticated user.
    Customer A can NEVER view Customer B's transactions.
    Supports pagination (limit/offset) and newest-first sorting.
    """
    _wallet_response_must_not_be_cached(response)
    return NotificationService.fetch_wallet_transaction_history(
        user_id=user.user_id,
        limit=limit,
        offset=offset,
    )

@router.post("/deployments/status")
def update_deployment_status(
    req: DeploymentStatusRequest,
    user: AuthenticatedUser = Depends(get_current_user),
):
    """
    Integrated GPU deployment status endpoint:
    - Updates deployment state.
    - Notifies the deployment owner only.
    - Prevents duplicate alerts if status has not changed.
    """
    try:
        result = NotificationService.process_deployment_status(
            user_id=user.user_id,
            deployment_id=req.deployment_id,
            new_status=req.new_status,
            gpu_name=req.gpu_name or "NVIDIA H100",
            deployment_name=req.deployment_name,
            region=req.region or "Mumbai, IN",
            error_message=req.error_message,
            idempotency_key=req.idempotency_key,
            is_admin=user.is_admin,
        )
        return result
    except PermissionError as pe:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(pe))
    except ValueError as ve:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(ve))



# ── Stage 2: GPU Runtime Monitoring & AI Intelligence Endpoints ──

@router.get("/gpu/metrics")
def get_gpu_runtime_metrics(
    instance_id: str = Query(..., description="GPU deployment instance ID"),
    user: AuthenticatedUser = Depends(get_current_user),
):
    """
    Retrieves real-time GPU runtime metrics and telemetry for an instance.
    Enforces customer isolation: checks that deployment belongs to user.user_id.
    """
    try:
        return NotificationService.get_gpu_metrics(user.user_id, instance_id, is_admin=user.is_admin)
    except KeyError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Deployment instance '{instance_id}' not found.")
    except PermissionError as pe:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(pe))

@router.post("/gpu/recommendations")
def get_gpu_recommendations(
    req: GpuRecommendationRequest,
    user: AuthenticatedUser = Depends(get_current_user),
):
    """
    Generates intelligent AI recommendations based on GPU instance telemetry,
    pricing, and memory requirements. Strictly respects AI Assistant permissions.
    """
    try:
        return NotificationService.get_gpu_recommendations(user.user_id, req.instance_id, req.bot_permission, is_admin=user.is_admin)
    except KeyError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Deployment instance '{req.instance_id}' not found.")
    except PermissionError as pe:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(pe))

@router.post("/gpu/alerts/trigger")
def trigger_contextual_gpu_alert(
    req: GpuAlertTriggerRequest,
    user: AuthenticatedUser = Depends(get_current_user),
):
    """
    Creates an intelligent contextual notification for the authenticated user,
    preventing duplicate alerts with idempotency.
    """
    return NotificationService.trigger_contextual_gpu_alert(
        user_id=user.user_id,
        deployment_id=req.instance_id,
        alert_type=req.alert_type,
        title=req.title,
        message=req.message,
        idempotency_key=req.idempotency_key,
    )


# ── Workspace Settings Endpoints ──

class WorkspaceSettingsUpdateRequest(BaseModel):
    monthly_budget: float = Field(..., ge=0)
    spending_alerts_enabled: Optional[bool] = True
    weekly_report_enabled: Optional[bool] = False
    cors_origins: Optional[str] = "https://app.novatech.ai, http://localhost:3000"

@router.get("/workspace/settings")
def get_workspace_settings(user: AuthenticatedUser = Depends(get_current_user)):
    """
    Returns workspace budget, alert thresholds, and security preferences.
    """
    return NotificationService.get_workspace_settings(user.user_id)

@router.post("/workspace/settings")
def save_workspace_settings(
    req: WorkspaceSettingsUpdateRequest,
    user: AuthenticatedUser = Depends(get_current_user),
):
    """
    Updates workspace configuration with customer tenant isolation.
    """
    try:
        return NotificationService.save_workspace_settings(user.user_id, req.dict())
    except ValueError as ve:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(ve))
