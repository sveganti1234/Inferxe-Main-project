"""
supabase_notifications.py
=========================
Resilient customer notification helper for Inferxe Inference services.
Inserts notification records into the Supabase 'notifications' table following
standard schema conventions and tenant-isolation rules.

Guarantees:
- Never raises exceptions: any database, network, or schema error is logged and suppressed
  so core business transactions (API key creation, revocation, etc.) are never interrupted.
- Strictly tenant-isolated: notification is stored only under verified user_id (Cognito sub).
- Never leaks raw secrets or private tokens in notification content or logs.
"""

import hashlib
import hmac
import json
import logging
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Optional, Sequence

logger = logging.getLogger("inferxe.notifications.helper")

_ROOT_DIR = str(Path(__file__).resolve().parents[2])
if _ROOT_DIR not in sys.path:
    sys.path.insert(0, _ROOT_DIR)

_INTERNAL_HTTP_TIMEOUT_SECONDS = 10.0
DEFAULT_LLM_HIGH_LATENCY_MS = 10_000
DEFAULT_LLM_DEDUP_WINDOW_SECONDS = 300

_LLM_NOTIF_EXECUTOR: Optional[ThreadPoolExecutor] = None
_LLM_NOTIF_LOCK = threading.Lock()
_SENSITIVE_META_KEYS = frozenset({
    "prompt",
    "prompts",
    "messages",
    "completion",
    "response",
    "api_key",
    "key_prefix",
    "api_key_prefix",
    "raw_key",
    "secret",
    "secret_key",
    "secret_hash",
    "private_key",
    "token",
    "authorization",
})
_ID_SAFE_RE = re.compile(r"[^A-Za-z0-9._:/-]+")


def get_llm_high_latency_ms() -> int:
    """Return configured high-latency threshold in ms (env LLM_HIGH_LATENCY_MS)."""
    raw = (os.environ.get("LLM_HIGH_LATENCY_MS") or "").strip()
    if raw:
        try:
            val = int(raw)
            if val >= 1:
                return val
        except ValueError:
            logger.warning("Invalid LLM_HIGH_LATENCY_MS value %r; using default %d.", raw, DEFAULT_LLM_HIGH_LATENCY_MS)
    return DEFAULT_LLM_HIGH_LATENCY_MS


def get_llm_dedup_window_seconds() -> int:
    """Return time-window bucket size (seconds) for deduplicating repeated operational LLM alerts."""
    raw = (os.environ.get("LLM_NOTIFICATION_DEDUP_WINDOW_SECONDS") or "").strip()
    if raw:
        try:
            val = int(raw)
            if val >= 1:
                return val
        except ValueError:
            pass
    return DEFAULT_LLM_DEDUP_WINDOW_SECONDS


def llm_time_bucket(window_seconds: Optional[int] = None, now: Optional[float] = None) -> int:
    win = max(1, int(window_seconds or get_llm_dedup_window_seconds()))
    ts = now if now is not None else time.time()
    return int(ts // win)


def _safe_key_part(value: Optional[str], fallback: str = "default") -> str:
    clean = _ID_SAFE_RE.sub("_", str(value or "").strip())
    return clean[:64] if clean else fallback


def _human_model_name(model_id: Optional[str]) -> str:
    raw = str(model_id or "").strip()
    if not raw:
        return "the selected model"
    return raw[:120]


def _strip_sensitive_metadata(metadata: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    clean: Dict[str, Any] = {}
    if isinstance(metadata, dict):
        for k, v in metadata.items():
            key = str(k).strip()
            if not key or key.lower() in _SENSITIVE_META_KEYS:
                continue
            clean[key] = v
    return clean


def _sanitize_llm_metadata(metadata: Optional[Dict[str, Any]], *, event: str) -> Dict[str, Any]:
    clean = _strip_sensitive_metadata(metadata)
    clean["portal"] = "llm"
    clean["llm_event"] = event
    return clean


def _get_llm_executor() -> ThreadPoolExecutor:
    global _LLM_NOTIF_EXECUTOR
    with _LLM_NOTIF_LOCK:
        if _LLM_NOTIF_EXECUTOR is None:
            _LLM_NOTIF_EXECUTOR = ThreadPoolExecutor(max_workers=2, thread_name_prefix="inferxe-llm-notif")
        return _LLM_NOTIF_EXECUTOR


def _should_dispatch_async(async_dispatch: Optional[bool]) -> bool:
    if async_dispatch is not None:
        return bool(async_dispatch)
    if os.environ.get("INFERXE_SYNC_NOTIFICATIONS") == "1":
        return False
    if os.environ.get("INFERXE_TEST_MODE") == "1":
        return False
    return True


def flush_llm_notification_dispatch() -> None:
    """Wait briefly for queued background notification dispatches (primarily useful in tests)."""
    exec_ref = _LLM_NOTIF_EXECUTOR
    if exec_ref is not None:
        exec_ref.shutdown(wait=True)
        with _LLM_NOTIF_LOCK:
            globals()["_LLM_NOTIF_EXECUTOR"] = None


def _resolve_internal_service_secret() -> str:
    return (
        os.environ.get("NOTIFICATIONS_INTERNAL_SECRET", "").strip()
        or os.environ.get("ADMIN_SESSION_SECRET", "").strip()
    )


def _notifications_internal_url() -> str:
    port = (os.environ.get("NOTIFICATIONS_PORT") or "8002").strip() or "8002"
    return f"http://127.0.0.1:{port}/api/notifications/internal"


def _send_via_internal_http_8002(
    *,
    user_id: str,
    title: str,
    message: str,
    notification_type: str,
    related_entity_id: Optional[str],
    metadata: Dict[str, Any],
    idempotency_key: Optional[str],
) -> tuple[Optional[Dict[str, Any]], bool]:
    """
    Send a notification event from port 8001 to the authoritative notification service on port 8002
    via HMAC-SHA256 authenticated POST /api/notifications/internal.
    Returns (result_or_none, allow_postgres_fallback).
    """
    secret = _resolve_internal_service_secret()
    if not secret:
        return None, True

    ts = str(int(time.time()))
    sig = hmac.new(
        secret.encode("utf-8"),
        f"{ts}:inferxe-internal-notifications".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    payload = {
        "user_id": user_id,
        "title": title,
        "message": message,
        "notification_type": notification_type,
        "related_entity_id": related_entity_id,
        "metadata": metadata,
        "idempotency_key": idempotency_key,
    }
    req = urllib.request.Request(
        _notifications_internal_url(),
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Internal-Timestamp": ts,
            "X-Internal-Signature": sig,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=_INTERNAL_HTTP_TIMEOUT_SECONDS) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            parsed = json.loads(raw) if raw else {}
            if parsed.get("duplicate"):
                return {"duplicate": True, "idempotency_key": idempotency_key}, False
            notif = parsed.get("notification")
            return (notif if isinstance(notif, dict) else parsed), False
    except urllib.error.HTTPError as http_err:
        err_body = ""
        try:
            err_body = http_err.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        if 400 <= http_err.code < 500:
            logger.error(
                "Notification service (8002) rejected notification for user '%s' (type=%s, status=%s): %s",
                user_id,
                notification_type,
                http_err.code,
                err_body or http_err.reason,
            )
            return None, False
        logger.warning(
            "Notification service (8002) returned server error %s for user '%s' (type=%s); falling back to PostgreSQL.",
            http_err.code,
            user_id,
            notification_type,
        )
        return None, True
    except Exception as exc:
        logger.warning(
            "Notification service (8002) unreachable for user '%s' (type=%s, %s); falling back to PostgreSQL.",
            user_id,
            notification_type,
            type(exc).__name__,
        )
        return None, True


def _shared_notifications_engine():
    """
    The inference SQLAlchemy engine, when it is a psycopg2 engine on the same database the notifications
    service writes to; otherwise None. This process (8001) never opens the notifications psycopg2 pool:
    a second pool here would take extra Supavisor Session-mode slots of the shared database user.
    """
    from urllib.parse import unquote, urlsplit

    from inference.database import LEGACY_SQL_CONFIGURED, engine
    from backend.notifications import db as notif_db

    if not LEGACY_SQL_CONFIGURED or engine.dialect.name != "postgresql" or engine.dialect.driver != "psycopg2":
        return None
    dsn = notif_db._resolve_notifications_dsn()
    if not dsn.startswith(("postgresql://", "postgres://")):
        return None
    target = urlsplit(dsn)
    url = engine.url
    same_database = (
        (url.host or "").lower() == (target.hostname or "").lower()
        and (url.port or 5432) == (target.port or 5432)
        and (url.database or "") == unquote(target.path.lstrip("/"))
        and (url.username or "") == unquote(target.username or "")
    )
    return engine if same_database else None


def _insert_via_postgres(
    *,
    user_id: str,
    title: str,
    message: str,
    notification_type: str,
    related_entity_id: Optional[str],
    metadata: Dict[str, Any],
    idempotency_key: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    from psycopg2.extras import RealDictCursor

    from backend.notifications.service import NotificationService

    shared_engine = _shared_notifications_engine()
    if shared_engine is None:
        return None

    # A pooled connection of the inference engine; closing it returns it to that pool, rolled back if uncommitted.
    pooled = shared_engine.raw_connection()
    try:
        conn = pooled.driver_connection
        cur = conn.cursor(cursor_factory=RealDictCursor)
        cur.execute("SELECT 1 FROM profiles WHERE user_id = %s LIMIT 1;", (user_id,))
        if cur.fetchone() is None:
            conn.rollback()
            logger.error(
                "Notification persistence aborted for user '%s' (type=%s, related_entity_id=%s): "
                "no matching profile row in PostgreSQL profiles table (notifications_user_id_fkey).",
                user_id,
                notification_type,
                related_entity_id,
            )
            return None

        if idempotency_key:
            _, is_dup = NotificationService.record_outbox_event(
                event_type=notification_type,
                payload={
                    "user_id": user_id,
                    "title": title,
                    "related_entity_id": related_entity_id,
                    **metadata,
                },
                idempotency_key=idempotency_key,
                user_id=user_id,
                cur=cur,
            )
            if is_dup:
                conn.rollback()
                return {"duplicate": True, "idempotency_key": idempotency_key}

        notif_id = NotificationService._create_notification_internal(
            cur,
            user_id=user_id,
            title=title,
            message=message,
            notification_type=notification_type,
            metadata=metadata,
            related_entity_id=related_entity_id,
        )
        conn.commit()
        return {
            "id": str(notif_id),
            "user_id": user_id,
            "title": title,
            "detail": message,
            "message": message,
            "notification_type": notification_type,
            "is_read": False,
            "related_entity_id": related_entity_id,
            "metadata": metadata,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
    finally:
        pooled.close()


def insert_customer_notification_safe(
    *,
    user_id: str,
    title: str,
    message: str,
    notification_type: str = "SECURITY_KEY",
    related_entity_id: Optional[str] = None,
    metadata: Optional[Dict[str, Any]] = None,
    idempotency_key: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """
    Safely inserts a notification for an authenticated customer via port 8002 internal HMAC API
    (with PostgreSQL direct fallback when 8002 is unreachable, or Supabase client fallback only
    when no PostgreSQL DSN is configured such as offline unit tests).
    Never raises exceptions so core business transactions are not interrupted,
    while logging explicit errors on FK or persistence failures.
    """
    clean_user_id = str(user_id or "").strip()
    if not clean_user_id:
        logger.warning("Skipping notification insertion: missing user_id.")
        return None

    clean_metadata = _strip_sensitive_metadata(metadata)
    clean_related = str(related_entity_id) if related_entity_id else None
    clean_idem = str(idempotency_key).strip() if idempotency_key else None

    use_http = (
        os.environ.get("INFERXE_TEST_MODE") != "1"
        or os.environ.get("INFERXE_NOTIFICATIONS_HTTP_IN_TESTS") == "1"
    )
    if use_http and _resolve_internal_service_secret():
        http_result, allow_pg_fallback = _send_via_internal_http_8002(
            user_id=clean_user_id,
            title=str(title),
            message=str(message),
            notification_type=str(notification_type),
            related_entity_id=clean_related,
            metadata=clean_metadata,
            idempotency_key=clean_idem,
        )
        if not allow_pg_fallback:
            return http_result

    try:
        if _shared_notifications_engine() is not None:
            return _insert_via_postgres(
                user_id=clean_user_id,
                title=str(title),
                message=str(message),
                notification_type=str(notification_type),
                related_entity_id=clean_related,
                metadata=clean_metadata,
                idempotency_key=clean_idem,
            )
    except Exception as pg_err:
        logger.error(
            "Failed to insert customer notification into PostgreSQL for user '%s' (type=%s, pgcode=%s, %s): %s",
            clean_user_id,
            notification_type,
            getattr(pg_err, "pgcode", None),
            type(pg_err).__name__,
            pg_err,
        )
        return None

    try:
        from backend.database.supabase_client import get_supabase_client
        client = get_supabase_client()
        if not client:
            logger.error("Notification client unavailable; customer notification for '%s' (%s) was not inserted.", clean_user_id, notification_type)
            return None

        notif_id = str(uuid.uuid4())
        now_utc = datetime.now(timezone.utc).isoformat()

        # Primary payload matching live Supabase notifications schema
        payload = {
            "id": notif_id,
            "user_id": clean_user_id,
            "title": str(title),
            "detail": str(message),
            "message": str(message),
            "notification_type": str(notification_type),
            "is_read": False,
            "related_entity_id": str(related_entity_id) if related_entity_id else None,
            "metadata": clean_metadata,
            "created_at": now_utc,
        }

        try:
            res = client.table("notifications").insert(payload).execute()
            if hasattr(res, "data") and res.data:
                return res.data[0] if isinstance(res.data, list) else res.data
            return payload
        except Exception as insert_err:
            # Fallback attempt: some environments or older schemas store metadata as string or omit related_entity_id
            logger.debug("Primary notification insert attempt failed (%s). Retrying with stringified metadata.", type(insert_err).__name__)
            payload_fallback = dict(payload)
            payload_fallback["metadata"] = json.dumps(clean_metadata)
            try:
                res_fallback = client.table("notifications").insert(payload_fallback).execute()
                if hasattr(res_fallback, "data") and res_fallback.data:
                    return res_fallback.data[0] if isinstance(res_fallback.data, list) else res_fallback.data
                return payload_fallback
            except Exception:
                # Minimal columns fallback
                minimal_payload = {
                    "id": notif_id,
                    "user_id": clean_user_id,
                    "title": str(title),
                    "notification_type": str(notification_type),
                    "is_read": False,
                    "created_at": now_utc,
                }
                res_min = client.table("notifications").insert(minimal_payload).execute()
                if hasattr(res_min, "data") and res_min.data:
                    return res_min.data[0] if isinstance(res_min.data, list) else res_min.data
                return minimal_payload

    except Exception as err:
        logger.error(
            "Failed to insert customer notification for user '%s' (type=%s, %s): %s",
            clean_user_id,
            notification_type,
            type(err).__name__,
            str(err),
        )
        return None


_LIFECYCLE_TEMPLATES = {
    "initiated": ("GPU Deployment Initiated", "GPU_DEPLOYMENT"),
    "running": ("GPU Deployment Running", "GPU_DEPLOYMENT"),
    "failed": ("GPU Deployment Failed", "GPU_DEPLOYMENT_FAILED"),
    "timed_out": ("GPU Deployment Timed Out", "GPU_DEPLOYMENT_FAILED"),
    "stopped": ("GPU Deployment Stopped", "GPU_DEPLOYMENT"),
    "resumed": ("GPU Deployment Resumed", "GPU_DEPLOYMENT"),
    "terminated": ("GPU Deployment Terminated", "GPU_DEPLOYMENT"),
}

_LLM_DEPLOYMENT_LIFECYCLE_TEMPLATES = {
    "initiated": ("Model Deployment Initiated", "LLM_MODEL_DEPLOYMENT_INITIATED"),
    "running": ("Model Deployment Ready", "LLM_MODEL_DEPLOYMENT_READY"),
    "failed": ("Model Deployment Failed", "LLM_MODEL_DEPLOYMENT_FAILED"),
    "timed_out": ("Model Deployment Timed Out", "LLM_MODEL_DEPLOYMENT_FAILED"),
}


def emit_deployment_lifecycle_notification(
    event: str,
    *,
    user_id: str,
    deployment: Dict[str, Any],
    previous_status: Optional[str] = None,
    error_message: Optional[str] = None,
    idempotency_key: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """
    Build and safely dispatch a customer GPU deployment lifecycle notification to port 8002 / PostgreSQL.
    LLM-originated model deployments (tagged via metadata.portal == 'llm' or metadata.llm_model) emit
    LLM_MODEL_DEPLOYMENT_* directly without firing duplicate GPU notifications.
    Never raises exceptions so GPU deployment operations cannot be interrupted by notification failures.
    """
    try:
        dep_id = str(deployment.get("id") or "").strip()
        clean_uid = str(user_id or deployment.get("user_id") or "").strip()
        if not dep_id or not clean_uid:
            logger.warning("Skipping GPU deployment notification (%s): missing deployment_id or user_id.", event)
            return None

        meta = deployment.get("metadata") if isinstance(deployment.get("metadata"), dict) else {}
        llm_model = str(meta.get("llm_model") or deployment.get("model_name") or "").strip()
        is_llm_deployment = (
            meta.get("workload") != "notebook"
            and (str(meta.get("portal") or "").strip().lower() == "llm" or bool(str(meta.get("llm_model") or "").strip()))
        )

        if is_llm_deployment and event in _LLM_DEPLOYMENT_LIFECYCLE_TEMPLATES:
            title, notif_type = _LLM_DEPLOYMENT_LIFECYCLE_TEMPLATES[event]
        else:
            title, notif_type = _LIFECYCLE_TEMPLATES.get(
                event,
                (f"GPU Deployment {event.replace('_', ' ').title()}", "GPU_DEPLOYMENT"),
            )
        dep_name = str(deployment.get("name") or f"deployment-{dep_id[:8]}").strip()
        gpu_model = str(deployment.get("gpu_model") or "GPU").strip()
        region = str(deployment.get("region") or "").strip()
        provider_id = str(deployment.get("provider_id") or "").strip()
        status_val = str(deployment.get("status") or "").strip()
        reason = str(error_message or deployment.get("error_message") or "").strip()
        cycle = int(meta.get("lifecycle_seq") or 0)

        where = f" in {region}" if region else ""
        if is_llm_deployment and event in _LLM_DEPLOYMENT_LIFECYCLE_TEMPLATES:
            model_desc = llm_model or dep_name
            if event == "initiated":
                message = f'Dedicated model deployment "{dep_name}" for {model_desc} on {gpu_model}{where} has been initiated.'
            elif event == "running":
                message = f'Model deployment "{dep_name}" ({model_desc} on {gpu_model}{where}) is now ready.'
            elif event == "failed":
                detail = f" Reason: {reason}" if reason else ""
                message = f'Model deployment "{dep_name}" ({model_desc} on {gpu_model}{where}) failed.{detail}'
            else:
                detail = f" {reason}" if reason else " Provisioning exceeded the allowed timeout."
                message = f'Model deployment "{dep_name}" ({model_desc} on {gpu_model}{where}) timed out.{detail}'
        elif event == "initiated":
            reserved_amt = (
                deployment.get("reserved_amount_inr")
                or meta.get("reserved_amount_inr")
                or (meta.get("quote") or {}).get("total_inr")
            )
            reserve_note = (
                f" ₹{float(reserved_amt):,.2f} has been reserved from your wallet."
                if reserved_amt
                else ""
            )
            message = f'GPU deployment "{dep_name}" ({gpu_model}{where}) initiated.{reserve_note} Provisioning now.'
        elif event == "running":
            # The "initiated" notice only says provisioning started; without this one a customer whose GPU comes up
            # later is never told it is ready. One per lifecycle cycle (idempotency key below), so no repeats.
            message = f'GPU deployment "{dep_name}" ({gpu_model}{where}) is now running and ready to use.'
        elif event == "failed":
            detail = f" Reason: {reason}" if reason else ""
            message = f'Deployment "{dep_name}" ({gpu_model}{where}) failed.{detail}'
        elif event == "timed_out":
            detail = f" {reason}" if reason else " Provisioning exceeded the allowed timeout."
            message = f'Deployment "{dep_name}" ({gpu_model}{where}) timed out.{detail}'
        elif event == "stopped":
            message = f'Deployment "{dep_name}" ({gpu_model}{where}) has been stopped.'
        elif event == "resumed":
            message = f'Deployment "{dep_name}" ({gpu_model}{where}) is resuming (status: {status_val or "provisioning"}).'
        elif event == "terminated":
            message = f'Deployment "{dep_name}" ({gpu_model}{where}) has been terminated and resources released.'
        else:
            message = f'Deployment "{dep_name}" ({gpu_model}{where}) transitioned to {status_val or event}.'

        resolved_idem = idempotency_key or (
            f"gpu_dep:{dep_id}:terminated"
            if event == "terminated"
            else f"gpu_dep:{dep_id}:{cycle}:{event}"
        )

        payload_meta: Dict[str, Any] = {
            "deployment_id": dep_id,
            "deployment_name": dep_name,
            "customer_id": clean_uid,
            "lifecycle_event": event,
            "status": status_val,
            "previous_status": previous_status,
            "gpu_model": gpu_model,
            "region": region or None,
            "provider_id": provider_id or None,
            "lifecycle_seq": cycle,
        }
        if is_llm_deployment:
            payload_meta["portal"] = "llm"
            if llm_model:
                payload_meta["llm_model"] = llm_model
        if reason:
            payload_meta["error_message"] = reason[:500]

        return insert_customer_notification_safe(
            user_id=clean_uid,
            title=title,
            message=message,
            notification_type=notif_type,
            related_entity_id=dep_id,
            metadata=payload_meta,
            idempotency_key=resolved_idem,
        )
    except Exception as exc:  # noqa: BLE001 - never fail deployment operations
        logger.error(
            "Unexpected error preparing deployment lifecycle notification (%s) for deployment '%s': %s",
            event,
            deployment.get("id") if isinstance(deployment, dict) else None,
            exc,
        )
        return None


def emit_deployment_expiry_reminder_notification(
    *,
    user_id: str,
    deployment: Dict[str, Any],
    reserved_until: Any,
    remaining_seconds: int = 600,
) -> Optional[Dict[str, Any]]:
    """Emit a single 10-minute GPU reservation expiry reminder notification."""
    try:
        dep_id = str(deployment.get("id") or "").strip()
        clean_uid = str(user_id or deployment.get("user_id") or "").strip()
        if not dep_id or not clean_uid:
            return None
        dep_name = str(deployment.get("name") or f"deployment-{dep_id[:8]}").strip()
        gpu_model = str(deployment.get("gpu_model") or "GPU").strip()
        mins = max(1, (int(remaining_seconds) + 59) // 60)
        expiry_iso = reserved_until.isoformat() if hasattr(reserved_until, "isoformat") else str(reserved_until)
        title = "GPU Reservation Ending Soon"
        message = (
            f"Your {gpu_model} deployment {dep_name} will automatically stop in "
            f"{mins} minute{'s' if mins != 1 else ''}. "
            "Extend your reservation to continue using this GPU."
        )
        metadata: Dict[str, Any] = {
            "portal": "gpu",
            "deployment_id": dep_id,
            "deployment_name": dep_name,
            "gpu_model": gpu_model,
            "reserved_until": expiry_iso,
            "remaining_minutes": mins,
            "event": "reservation_ending_soon",
        }
        idem = f"gpu_dep:{dep_id}:expiry_reminder:{expiry_iso}"
        return insert_customer_notification_safe(
            user_id=clean_uid,
            title=title,
            message=message,
            notification_type="GPU_DEPLOYMENT",
            related_entity_id=dep_id,
            metadata=metadata,
            idempotency_key=idem,
        )
    except Exception as exc:  # noqa: BLE001
        logger.error("Unexpected error emitting GPU expiry reminder notification: %s", exc)
        return None


def emit_llm_notification(
    event: str,
    *,
    user_id: str,
    notification_type: str,
    title: str,
    message: str,
    related_entity_id: Optional[str] = None,
    metadata: Optional[Dict[str, Any]] = None,
    idempotency_key: Optional[str] = None,
    async_dispatch: Optional[bool] = None,
) -> Optional[Dict[str, Any]]:
    """
    Shared fail-safe dispatcher for all LLM Portal notifications to port 8002 / PostgreSQL.
    Uses non-blocking background execution by default outside test mode so inference latency is never impacted.
    """
    clean_uid = str(user_id or "").strip()
    if not clean_uid:
        logger.warning("Skipping LLM notification (%s): missing verified user_id.", event)
        return None

    clean_meta = _sanitize_llm_metadata(metadata, event=event)
    clean_related = str(related_entity_id).strip() if related_entity_id else None
    clean_idem = str(idempotency_key).strip() if idempotency_key else None

    def _deliver() -> Optional[Dict[str, Any]]:
        try:
            return insert_customer_notification_safe(
                user_id=clean_uid,
                title=str(title),
                message=str(message),
                notification_type=str(notification_type),
                related_entity_id=clean_related,
                metadata=clean_meta,
                idempotency_key=clean_idem,
            )
        except Exception as exc:  # noqa: BLE001
            logger.error(
                "LLM notification dispatch failed (event=%s, type=%s, user_id=%s, %s): %s",
                event,
                notification_type,
                clean_uid,
                type(exc).__name__,
                exc,
            )
            return None

    if _should_dispatch_async(async_dispatch):
        try:
            _get_llm_executor().submit(_deliver)
            return {"queued": True, "idempotency_key": clean_idem}
        except Exception as submit_err:
            logger.warning("Async notification queue busy (%s); running inline.", type(submit_err).__name__)
    return _deliver()


def emit_llm_inference_completed_notification(
    *,
    user_id: str,
    request_id: str,
    model: str,
    provider: str,
    latency_ms: int,
    prompt_tokens: int = 0,
    completion_tokens: int = 0,
    source: str = "playground",
) -> Optional[Dict[str, Any]]:
    display_model = _human_model_name(model)
    return emit_llm_notification(
        "inference_completed",
        user_id=user_id,
        notification_type="LLM_INFERENCE_SUCCESS",
        title="Inference Completed",
        message=f"Your request using {display_model} completed successfully.",
        related_entity_id=request_id,
        metadata={
            "request_id": request_id,
            "model": display_model,
            "provider": str(provider or "").strip(),
            "latency_ms": max(0, int(latency_ms)),
            "prompt_tokens": max(0, int(prompt_tokens)),
            "completion_tokens": max(0, int(completion_tokens)),
            "source": source,
        },
        idempotency_key=f"llm_inference:{request_id}:success",
    )


def emit_llm_inference_failed_notification(
    *,
    user_id: str,
    request_id: str,
    model: Optional[str] = None,
    provider: Optional[str] = None,
    error_reason: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    display_model = _human_model_name(model)
    return emit_llm_notification(
        "inference_failed",
        user_id=user_id,
        notification_type="LLM_INFERENCE_FAILED",
        title="Inference Failed",
        message=f"Your inference request using {display_model} could not be completed. Please try again.",
        related_entity_id=request_id,
        metadata={
            "request_id": request_id,
            "model": display_model,
            "provider": str(provider or "").strip() or None,
            "reason": str(error_reason or "")[:200] or None,
        },
        idempotency_key=f"llm_inference:{request_id}:failed",
    )


def emit_llm_inference_timeout_notification(
    *,
    user_id: str,
    request_id: str,
    model: Optional[str] = None,
    provider: Optional[str] = None,
    latency_ms: Optional[int] = None,
) -> Optional[Dict[str, Any]]:
    display_model = _human_model_name(model)
    return emit_llm_notification(
        "inference_timeout",
        user_id=user_id,
        notification_type="LLM_INFERENCE_TIMEOUT",
        title="Inference Timed Out",
        message=f"Your inference request using {display_model} exceeded the allowed execution time.",
        related_entity_id=request_id,
        metadata={
            "request_id": request_id,
            "model": display_model,
            "provider": str(provider or "").strip() or None,
            "latency_ms": latency_ms,
        },
        idempotency_key=f"llm_inference:{request_id}:timeout",
    )


def emit_llm_model_unavailable_notification(
    *,
    user_id: str,
    model: str,
    reason: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    display_model = _human_model_name(model)
    bucket = llm_time_bucket()
    return emit_llm_notification(
        "model_unavailable",
        user_id=user_id,
        notification_type="LLM_MODEL_UNAVAILABLE",
        title="Model Unavailable",
        message=f'The requested model "{display_model}" is currently unavailable.',
        metadata={"model": display_model, "reason": str(reason or "")[:200] or None},
        idempotency_key=f"llm_model_unavail:{user_id}:{_safe_key_part(model)}:{bucket}",
    )


def emit_llm_provider_unavailable_notification(
    *,
    user_id: str,
    provider: Optional[str] = None,
    model: Optional[str] = None,
    reason: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    prov = str(provider or "inference provider").strip()
    display_model = _human_model_name(model)
    bucket = llm_time_bucket()
    return emit_llm_notification(
        "provider_unavailable",
        user_id=user_id,
        notification_type="LLM_PROVIDER_UNAVAILABLE",
        title="Provider Unavailable",
        message=f'Provider "{prov}" is currently unavailable for {display_model}. Please try again shortly.',
        metadata={"provider": prov, "model": display_model, "reason": str(reason or "")[:200] or None},
        idempotency_key=f"llm_provider_unavail:{user_id}:{_safe_key_part(prov)}:{bucket}",
    )


def emit_llm_provider_fallback_notification(
    *,
    user_id: str,
    model: str,
    selected_provider: str,
    failed_providers: Sequence[str],
) -> Optional[Dict[str, Any]]:
    display_model = _human_model_name(model)
    failed_clean = [str(p).strip() for p in failed_providers if str(p or "").strip()]
    bucket = llm_time_bucket()
    return emit_llm_notification(
        "provider_fallback",
        user_id=user_id,
        notification_type="LLM_PROVIDER_FALLBACK",
        title="Provider Fallback Activated",
        message=(
            "Your request was automatically routed through an alternative provider "
            f"({selected_provider}) to maintain inference availability."
        ),
        metadata={
            "model": display_model,
            "provider": str(selected_provider or "").strip(),
            "fallback_from": failed_clean,
        },
        idempotency_key=f"llm_fallback:{user_id}:{_safe_key_part(model)}:{bucket}",
    )


def emit_llm_rate_limit_notification(
    *,
    user_id: str,
    model: Optional[str] = None,
    source: str = "upstream_provider",
    provider: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    display_model = _human_model_name(model)
    bucket = llm_time_bucket()
    if source == "queue_saturation":
        title = "Inference Capacity Reached"
        message = "The inference queue is temporarily saturated. Please retry shortly."
    elif source == "customer_rate_limit":
        title = "Rate Limit Reached"
        message = "Your request rate limit was reached. Please wait briefly before retrying."
    else:
        title = "Provider Rate Limit Reached"
        message = f"Upstream rate limit reached for {display_model}. Please retry shortly."
    return emit_llm_notification(
        "rate_limit",
        user_id=user_id,
        notification_type="LLM_RATE_LIMIT",
        title=title,
        message=message,
        metadata={
            "model": display_model,
            "provider": str(provider or "").strip() or None,
            "limit_source": source,
        },
        idempotency_key=f"llm_rate_limit:{user_id}:{_safe_key_part(model)}:{_safe_key_part(source)}:{bucket}",
    )


def emit_llm_high_latency_notification(
    *,
    user_id: str,
    model: Optional[str],
    provider: Optional[str],
    latency_ms: int,
    threshold_ms: Optional[int] = None,
) -> Optional[Dict[str, Any]]:
    limit_ms = threshold_ms if threshold_ms is not None else get_llm_high_latency_ms()
    if latency_ms <= limit_ms:
        return None
    display_model = _human_model_name(model)
    bucket = llm_time_bucket()
    return emit_llm_notification(
        "high_latency",
        user_id=user_id,
        notification_type="LLM_HIGH_LATENCY",
        title="High Inference Latency",
        message=f"Your recent inference request using {display_model} took longer than expected ({latency_ms} ms).",
        metadata={
            "model": display_model,
            "provider": str(provider or "").strip() or None,
            "latency_ms": int(latency_ms),
            "threshold_ms": int(limit_ms),
        },
        idempotency_key=f"llm_latency:{user_id}:{_safe_key_part(model)}:{bucket}",
    )


def emit_gpu_billing_notification(
    event: str,
    *,
    user_id: str,
    deployment: Dict[str, Any],
    amount_inr: float = 0.0,
    released_inr: float = 0.0,
    balance_after: Optional[float] = None,
    transaction_id: Optional[str] = None,
    reservation_id: Optional[str] = None,
    duration_hours: Optional[int] = None,
) -> Optional[Dict[str, Any]]:
    """
    Notify the customer about prepaid GPU wallet holds, actual usage settlements, and unused hold releases.
    Never raises exceptions so GPU deployment operations stay isolated from notification transport failures.
    """
    try:
        dep_id = str(deployment.get("id") or "").strip()
        clean_uid = str(user_id or deployment.get("user_id") or "").strip()
        if not dep_id or not clean_uid:
            return None
        dep_name = str(deployment.get("name") or f"deployment-{dep_id[:8]}").strip()
        clean_event = str(event or "").strip().lower()
        key_entity = str(transaction_id or reservation_id or "none").strip()

        if clean_event == "held":
            # Consolidated into the initial GPU deployment notification.
            return None
        elif clean_event == "settled":
            notif_type = "WALLET_DEBIT"
            title = "Wallet Debit Successful"
            rel_note = (
                f" Unused hold of ₹{released_inr:,.2f} was released back to your available balance."
                if released_inr > 0
                else ""
            )
            bal_note = f" Updated balance: ₹{balance_after:,.2f}." if balance_after is not None else ""
            tx_note = f" Transaction ID: {transaction_id}." if transaction_id else ""
            message = (
                f'₹{amount_inr:,.2f} deducted from your wallet for GPU deployment "{dep_name}".'
                f"{tx_note}{rel_note}{bal_note}"
            )
        elif clean_event == "released":
            notif_type = "REFUND_CREDITED"
            title = "Wallet Hold Released"
            message = (
                f'₹{released_inr:,.2f} wallet reservation for GPU deployment "{dep_name}" '
                "has been released back to your available balance."
            )
        else:
            return None

        metadata: Dict[str, Any] = {
            "portal": "gpu",
            "billing_event": clean_event,
            "deployment_id": dep_id,
            "deployment_name": dep_name,
            "amount": round(float(amount_inr), 2),
            "released_amount": round(float(released_inr), 2),
            "reservation_id": reservation_id,
            "transaction_id": transaction_id,
            "status": "completed",
        }
        if balance_after is not None:
            metadata["updated_balance"] = round(float(balance_after), 2)

        return insert_customer_notification_safe(
            user_id=clean_uid,
            title=title,
            message=message,
            notification_type=notif_type,
            related_entity_id=str(transaction_id or dep_id),
            metadata=metadata,
            idempotency_key=f"gpu_billing:{dep_id}:{clean_event}:{key_entity}",
        )
    except Exception as exc:  # noqa: BLE001 - never interrupt billing/deployment calls
        logger.warning("Failed to dispatch GPU billing notification (%s): %s", event, type(exc).__name__)
        return None
