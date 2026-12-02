"""
supabase_storage.py
===================
PostgREST repository for `public.storage_volumes` and `public.storage_attachments`.

- Service-role access only (bypasses RLS); every query is strictly filtered by caller `user_id`.
- Enforces multi-tenant isolation, unique constraints, and safe JSON serialization.
- Follows the established PostgREST pooling architecture in `supabase_deployments.py`.
"""

import json
import logging
import urllib.parse
import uuid
from typing import Any, Callable, Dict, List, Optional, Tuple, Union

from inference.supabase_config import (
    SupabaseConfigurationError,
    SupabaseSettings,
    get_supabase_settings,
)
from inference.supabase_ssh_keys import (
    _default_pooled_http_transport,
    _extract_sanitized_supabase_error,
)

logger = logging.getLogger("inferxe.supabase_storage")

TransportCallable = Callable[[str, str, Dict[str, str], Optional[bytes], float], Tuple[int, Dict[str, str], bytes]]

STORAGE_VOLUME_COLUMNS = (
    "id,user_id,name,description,status,storage_type,region,capacity_gb,used_bytes,"
    "provider_volume_ref,metadata,created_at,updated_at"
)

STORAGE_VOLUME_FILE_COLUMNS = (
    "id,volume_id,user_id,path,object_key,size_bytes,sha256,content_type,status,"
    "expires_at,committed_at,created_at,updated_at"
)

# Attachments still holding the volume mounted; must match the guard trigger in migration 013.
ACTIVE_ATTACHMENT_STATUSES = "attaching,attached,detaching"

STORAGE_ATTACHMENT_COLUMNS = (
    "id,volume_id,deployment_id,user_id,mount_path,access_mode,status,"
    "attached_at,detached_at,error_message,metadata"
)


class StorageStoreError(RuntimeError):
    """Base exception for persistent storage repository errors."""


class StorageStoreUnavailableError(StorageStoreError):
    """The storage database is unreachable, misconfigured, or returned an unexpected error."""


class StorageConflictError(StorageStoreError):
    """A volume unique constraint (e.g. name per customer, active RWO attachment) was violated."""


class StorageNotFoundError(StorageStoreError):
    """The requested volume or attachment does not exist."""


class StorageVolumeNotWritableError(StorageStoreError):
    """The volume exists but is not accepting uploads (status is not 'available')."""


class StorageQuotaExceededError(StorageStoreError):
    """A reservation would exceed the volume capacity ('volume') or the aggregate budget ('budget')."""

    def __init__(self, message: str, scope: str) -> None:
        super().__init__(message)
        self.scope = scope


class StorageRateLimitedError(StorageStoreError):
    """Reservation rate limit reached: window is 'minute' or 'hour' (migration 017)."""

    def __init__(self, message: str, window: str) -> None:
        super().__init__(message)
        self.window = window


class StorageEgressExceededError(StorageStoreError):
    """Monthly download budget reached: scope is 'customer' or 'total' (migration 017)."""

    def __init__(self, message: str, scope: str) -> None:
        super().__init__(message)
        self.scope = scope


class StorageUploadRejectedError(StorageStoreError):
    """An upload commit was refused: reason is 'not_found', 'expired' or 'size_mismatch'."""

    def __init__(self, message: str, reason: str) -> None:
        super().__init__(message)
        self.reason = reason


# Custom SQLSTATEs raised by the migration 015 functions
_VOLUME_RPC_ERRORS: Dict[str, Callable[[], StorageStoreError]] = {
    "IXV01": lambda: StorageNotFoundError("Storage volume not found."),
    "IXV02": lambda: StorageVolumeNotWritableError("Storage volume is not accepting uploads."),
    "IXQ01": lambda: StorageQuotaExceededError("Storage volume capacity exceeded.", scope="volume"),
    "IXQ02": lambda: StorageQuotaExceededError("Aggregate storage budget exceeded.", scope="budget"),
    "IXQ03": lambda: StorageQuotaExceededError("Too many uploads in progress.", scope="pending"),
    "IXQ04": lambda: StorageQuotaExceededError("Customer storage limit exceeded.", scope="customer"),
    "IXV03": lambda: StorageQuotaExceededError("Storage volume limit reached.", scope="volumes"),
    "IXR01": lambda: StorageRateLimitedError("Too many upload reservations this minute.", window="minute"),
    "IXR02": lambda: StorageRateLimitedError("Too many upload reservations this hour.", window="hour"),
    "IXD01": lambda: StorageEgressExceededError("Monthly download budget exceeded.", scope="customer"),
    "IXD02": lambda: StorageEgressExceededError("Platform monthly download budget exceeded.", scope="total"),
    "IXF01": lambda: StorageUploadRejectedError("Upload reservation not found.", reason="not_found"),
    "IXF02": lambda: StorageUploadRejectedError("Upload reservation expired.", reason="expired"),
    "IXF03": lambda: StorageUploadRejectedError("Uploaded size does not match the reservation.", reason="size_mismatch"),
}


def _clean_user_id(user_id: Any) -> str:
    """Validate and sanitize user_id for strict multi-tenant isolation."""
    if not isinstance(user_id, str) or not user_id.strip() or any(c in user_id for c in "\r\n\x00"):
        raise StorageStoreError("User ID is required for tenant isolation.")
    return user_id.strip()


def _clean_uuid(val: Any) -> Optional[str]:
    """Validate UUID format safely."""
    try:
        return str(uuid.UUID(str(val)))
    except (ValueError, TypeError, AttributeError):
        return None


class SupabaseStorageRepository:
    """PostgREST client for storage volumes and attachments."""

    def __init__(
        self,
        settings: Optional[SupabaseSettings] = None,
        timeout: float = 10.0,
        transport: Optional[TransportCallable] = None,
    ) -> None:
        self._settings = settings
        self.timeout = timeout
        self._transport = transport or _default_pooled_http_transport

    def _request(
        self,
        table: str,
        method: str,
        params: Union[Dict[str, str], List[Tuple[str, str]]],  # a list allows repeated filters on one column
        payload: Optional[Dict[str, Any]] = None,
        prefer: Optional[str] = None,
    ) -> Any:
        try:
            settings = self._settings or get_supabase_settings()
        except SupabaseConfigurationError as err:
            raise StorageStoreUnavailableError("Storage database is not configured.") from err

        url = f"{settings.rest_url(table)}?{urllib.parse.urlencode(params, safe='.,()')}"
        headers = settings.auth_headers(extra_headers={"Prefer": prefer} if prefer else None)
        body = json.dumps(payload).encode("utf-8") if payload is not None else None

        try:
            status_code, _headers, resp_body = self._transport(method, url, headers, body, self.timeout)
        except Exception as err:
            logger.error("Supabase storage %s %s failed (%s).", method, table, type(err).__name__)
            raise StorageStoreUnavailableError("Storage database is temporarily unavailable.") from err

        if status_code >= 400:
            pg_code, _msg, _details = _extract_sanitized_supabase_error(status_code, resp_body)
            logger.warning("Supabase storage %s %s rejected (status=%s, code=%s).", method, table, status_code, pg_code)
            if pg_code in _VOLUME_RPC_ERRORS:
                raise _VOLUME_RPC_ERRORS[pg_code]()
            if pg_code == "23505" or status_code == 409:
                raise StorageConflictError("A volume with this name already exists or attachment conflict occurred.")
            if status_code >= 500 or status_code in (401, 403):
                raise StorageStoreUnavailableError("Storage database returned an upstream error.")
            raise StorageStoreError("Storage database rejected the request.")

        if not resp_body:
            return None
        try:
            return json.loads(resp_body.decode("utf-8"))
        except Exception as err:
            raise StorageStoreUnavailableError("Received invalid response from storage database.") from err

    def _rows(self, data: Any) -> List[Dict[str, Any]]:
        if not isinstance(data, list):
            raise StorageStoreUnavailableError("Unexpected response shape from storage database.")
        return data

    # ── Storage Volumes ──────────────────────────────────────────────────

    def create_volume(self, row: Dict[str, Any]) -> Dict[str, Any]:
        """Insert a new persistent storage volume."""
        clean_user = _clean_user_id(row.get("user_id"))
        clean_row = dict(row)
        clean_row["user_id"] = clean_user
        rows = self._rows(
            self._request(
                "storage_volumes",
                "POST",
                {"select": STORAGE_VOLUME_COLUMNS},
                payload=clean_row,
                prefer="return=representation",
            )
        )
        if len(rows) != 1:
            raise StorageStoreUnavailableError("Unexpected response creating storage volume.")
        return rows[0]

    def get_volume(self, user_id: str, volume_id: str) -> Optional[Dict[str, Any]]:
        """Fetch a specific volume owned by user_id."""
        clean_id = _clean_uuid(volume_id)
        if not clean_id:
            return None
        rows = self._rows(
            self._request(
                "storage_volumes",
                "GET",
                {
                    "select": STORAGE_VOLUME_COLUMNS,
                    "id": f"eq.{clean_id}",
                    "user_id": f"eq.{_clean_user_id(user_id)}",
                    "limit": "1",
                },
            )
        )
        return rows[0] if rows else None

    def get_volume_by_name(self, user_id: str, name: str) -> Optional[Dict[str, Any]]:
        """Fetch a volume by its customer-assigned name."""
        clean_name = (name or "").strip()
        if not clean_name:
            return None
        rows = self._rows(
            self._request(
                "storage_volumes",
                "GET",
                {
                    "select": STORAGE_VOLUME_COLUMNS,
                    "name": f"eq.{clean_name}",
                    "user_id": f"eq.{_clean_user_id(user_id)}",
                    "limit": "1",
                },
            )
        )
        return rows[0] if rows else None

    def list_volumes(self, user_id: str, status: Optional[str] = None) -> List[Dict[str, Any]]:
        """List all storage volumes owned by user_id, ordered by created_at DESC."""
        params: Dict[str, str] = {
            "select": STORAGE_VOLUME_COLUMNS,
            "user_id": f"eq.{_clean_user_id(user_id)}",
            "order": "created_at.desc",
        }
        if status:
            params["status"] = f"eq.{status.strip()}"
        return self._rows(self._request("storage_volumes", "GET", params))

    def update_volume(self, user_id: str, volume_id: str, fields: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """Update fields on an existing volume owned by user_id."""
        clean_id = _clean_uuid(volume_id)
        if not clean_id:
            return None
        rows = self._rows(
            self._request(
                "storage_volumes",
                "PATCH",
                {
                    "select": STORAGE_VOLUME_COLUMNS,
                    "id": f"eq.{clean_id}",
                    "user_id": f"eq.{_clean_user_id(user_id)}",
                },
                payload=fields,
                prefer="return=representation",
            )
        )
        return rows[0] if rows else None

    def delete_volume(self, user_id: str, volume_id: str) -> bool:
        """Delete an unattached volume owned by user_id."""
        clean_id = _clean_uuid(volume_id)
        if not clean_id:
            return False
        # Request return=representation to verify whether a row was deleted
        rows = self._rows(
            self._request(
                "storage_volumes",
                "DELETE",
                {
                    "select": "id",
                    "id": f"eq.{clean_id}",
                    "user_id": f"eq.{_clean_user_id(user_id)}",
                },
                prefer="return=representation",
            )
        )
        return len(rows) > 0

    # ── Storage Attachments ──────────────────────────────────────────────

    def create_attachment(self, row: Dict[str, Any]) -> Dict[str, Any]:
        """Insert a new storage workload attachment."""
        clean_user = _clean_user_id(row.get("user_id"))
        clean_row = dict(row)
        clean_row["user_id"] = clean_user
        rows = self._rows(
            self._request(
                "storage_attachments",
                "POST",
                {"select": STORAGE_ATTACHMENT_COLUMNS},
                payload=clean_row,
                prefer="return=representation",
            )
        )
        if len(rows) != 1:
            raise StorageStoreUnavailableError("Unexpected response creating storage attachment.")
        return rows[0]

    def get_active_attachments_for_volume(self, user_id: str, volume_id: str) -> List[Dict[str, Any]]:
        """Fetch active attachments (attaching, attached, detaching) for a volume."""
        clean_id = _clean_uuid(volume_id)
        if not clean_id:
            return []
        return self._rows(
            self._request(
                "storage_attachments",
                "GET",
                {
                    "select": STORAGE_ATTACHMENT_COLUMNS,
                    "volume_id": f"eq.{clean_id}",
                    "user_id": f"eq.{_clean_user_id(user_id)}",
                    "status": f"in.({ACTIVE_ATTACHMENT_STATUSES})",
                },
            )
        )

    def get_active_attachments_for_deployment(self, user_id: str, deployment_id: str) -> List[Dict[str, Any]]:
        """Fetch active attachments for a GPU deployment."""
        clean_id = _clean_uuid(deployment_id)
        if not clean_id:
            return []
        return self._rows(
            self._request(
                "storage_attachments",
                "GET",
                {
                    "select": STORAGE_ATTACHMENT_COLUMNS,
                    "deployment_id": f"eq.{clean_id}",
                    "user_id": f"eq.{_clean_user_id(user_id)}",
                    "status": f"in.({ACTIVE_ATTACHMENT_STATUSES})",
                },
            )
        )

    def update_attachment(
        self, user_id: str, attachment_id: str, fields: Dict[str, Any]
    ) -> Optional[Dict[str, Any]]:
        """Update fields on a storage attachment."""
        clean_id = _clean_uuid(attachment_id)
        if not clean_id:
            return None
        rows = self._rows(
            self._request(
                "storage_attachments",
                "PATCH",
                {
                    "select": STORAGE_ATTACHMENT_COLUMNS,
                    "id": f"eq.{clean_id}",
                    "user_id": f"eq.{_clean_user_id(user_id)}",
                },
                payload=fields,
                prefer="return=representation",
            )
        )
        return rows[0] if rows else None


    # ── Persistent Volume Sync files (migration 015) ─────────────────────

    def _rpc(self, function: str, args: Dict[str, Any]) -> Any:
        return self._request(f"rpc/{function}", "POST", {}, payload=args)

    def reserve_volume_upload(
        self,
        user_id: str,
        volume_id: str,
        path: str,
        size_bytes: int,
        sha256: Optional[str],
        content_type: Optional[str],
        ttl_seconds: int,
        url_grace_seconds: int,
        max_object_bytes: int,
        budget_bytes: int,
        max_pending: int,
        *,
        max_per_minute: int,
        max_per_hour: int,
        customer_max_bytes: int,
    ) -> Dict[str, Any]:
        """Atomically reserve quota and create a pending file row (object key generated by the database).
        Requires migration 017. Every limit is mandatory: a missing or invalid one fails closed here, before any
        request, so no caller can reserve without the rate and storage limits."""
        for name, value, minimum in (("max_pending", max_pending, 1), ("max_per_minute", max_per_minute, 1),
                                     ("max_per_hour", max_per_hour, 1), ("customer_max_bytes", customer_max_bytes, 0),
                                     ("budget_bytes", budget_bytes, 0), ("max_object_bytes", max_object_bytes, 0)):
            if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
                raise StorageStoreError(f"Reservation limit '{name}' is missing or invalid.")
        clean_id = _clean_uuid(volume_id)
        if not clean_id:
            raise StorageNotFoundError("Storage volume not found.")
        row = self._rpc("storage_volume_reserve_upload", {
            "p_user_id": _clean_user_id(user_id),
            "p_volume_id": clean_id,
            "p_path": path,
            "p_size_bytes": size_bytes,
            "p_sha256": sha256,
            "p_content_type": content_type,
            "p_ttl_seconds": ttl_seconds,
            "p_url_grace_seconds": url_grace_seconds,
            "p_max_object_bytes": max_object_bytes,
            "p_budget_bytes": budget_bytes,
            "p_max_pending": max_pending,
            "p_max_per_minute": max_per_minute,
            "p_max_per_hour": max_per_hour,
            "p_customer_max_bytes": customer_max_bytes,
        })
        if not isinstance(row, dict) or not row.get("object_key"):
            raise StorageStoreUnavailableError("Unexpected response reserving a volume upload.")
        return row

    def commit_volume_upload(self, user_id: str, volume_id: str, upload_id: str, actual_size: int) -> Dict[str, Any]:
        """Commit a pending upload; returns {'file': row, 'replaced_object_key': key or None}."""
        clean_volume, clean_upload = _clean_uuid(volume_id), _clean_uuid(upload_id)
        if not clean_volume or not clean_upload:
            raise StorageUploadRejectedError("Upload reservation not found.", reason="not_found")
        result = self._rpc("storage_volume_commit_upload", {
            "p_user_id": _clean_user_id(user_id),
            "p_volume_id": clean_volume,
            "p_upload_id": clean_upload,
            "p_actual_size": actual_size,
        })
        if not isinstance(result, dict) or not isinstance(result.get("file"), dict):
            raise StorageStoreUnavailableError("Unexpected response committing a volume upload.")
        return result

    def abort_volume_upload(self, user_id: str, volume_id: str, upload_id: str) -> bool:
        """Turn a pending upload into garbage (its object, if any, is deleted by cleanup)."""
        clean_volume, clean_upload = _clean_uuid(volume_id), _clean_uuid(upload_id)
        if not clean_volume or not clean_upload:
            return False
        return bool(self._rpc("storage_volume_abort_upload", {
            "p_user_id": _clean_user_id(user_id),
            "p_volume_id": clean_volume,
            "p_upload_id": clean_upload,
        }))

    def expire_volume_reservations(self) -> int:
        """Turn every expired pending upload into garbage; returns how many."""
        count = self._rpc("storage_volume_expire_reservations", {})
        return int(count) if isinstance(count, int) else 0

    def get_volume_file(self, user_id: str, volume_id: str, file_id: str) -> Optional[Dict[str, Any]]:
        """Fetch one file row owned by user_id in volume_id."""
        clean_volume, clean_file = _clean_uuid(volume_id), _clean_uuid(file_id)
        if not clean_volume or not clean_file:
            return None
        rows = self._rows(self._request("storage_volume_files", "GET", {
            "select": STORAGE_VOLUME_FILE_COLUMNS,
            "id": f"eq.{clean_file}",
            "volume_id": f"eq.{clean_volume}",
            "user_id": f"eq.{_clean_user_id(user_id)}",
            "limit": "1",
        }))
        return rows[0] if rows else None

    def list_committed_volume_files(
        self, user_id: str, volume_id: str, prefix: str = "", after_path: Optional[str] = None, limit: int = 100,
    ) -> List[Dict[str, Any]]:
        """Committed files of the customer's volume, ordered by path, starting after `after_path` (keyset)."""
        clean_id = _clean_uuid(volume_id)
        if not clean_id:
            return []
        params: List[Tuple[str, str]] = [
            ("select", "path,size_bytes,sha256,content_type,committed_at"),
            ("volume_id", f"eq.{clean_id}"),
            ("user_id", f"eq.{_clean_user_id(user_id)}"),
            ("status", "eq.committed"),
        ]
        if prefix:
            # LIKE metacharacters in names are literal; volume paths never contain '\' or '*' (path rules).
            escaped = prefix.replace("%", "\\%").replace("_", "\\_")
            params.append(("path", f"like.{escaped}*"))
        if after_path:
            params.append(("path", f"gt.{after_path}"))
        params += [("order", "path.asc"), ("limit", str(max(1, min(int(limit), 1001))))]
        return self._rows(self._request("storage_volume_files", "GET", params))

    def list_reapable_volume_garbage(self, limit: int = 500, object_keys: Optional[List[str]] = None) -> List[Dict[str, Any]]:
        """Garbage rows whose upload URL has expired (database clock), optionally only the given object keys."""
        return self._rows(self._rpc("storage_volume_list_reapable_garbage", {
            "p_limit": int(limit), "p_object_keys": list(object_keys) if object_keys else None,
        }))

    def delete_volume_garbage(self, file_ids: List[str]) -> int:
        """Delete reaped garbage rows. The database refuses rows whose upload URL could still write."""
        clean_ids = [i for i in (_clean_uuid(f) for f in file_ids) if i]
        if not clean_ids:
            return 0
        count = self._rpc("storage_volume_delete_garbage", {"p_ids": clean_ids})
        return int(count) if isinstance(count, int) else 0

    def get_volume_live_url_expiry(self, user_id: str, volume_id: str) -> Optional[str]:
        """Latest still-valid upload URL expiry for the volume (ISO timestamp), or None."""
        clean_id = _clean_uuid(volume_id)
        if not clean_id:
            return None
        value = self._rpc("storage_volume_live_url_expiry", {"p_user_id": _clean_user_id(user_id), "p_volume_id": clean_id})
        return value if isinstance(value, str) and value else None

    # ── P2 limits, egress, maintenance, usage (migration 017) ───────────────

    def get_reservation_retry_after(self, user_id: str, max_per_minute: int, max_per_hour: int) -> int:
        """Seconds until the customer may reserve again under the given rate limits (0 = now)."""
        value = self._rpc("storage_volume_reservation_retry_after", {
            "p_user_id": _clean_user_id(user_id), "p_max_per_minute": max_per_minute, "p_max_per_hour": max_per_hour,
        })
        return max(0, int(value)) if isinstance(value, int) else 0

    def charge_volume_download(
        self, user_id: str, volume_id: str, paths: List[str], customer_limit_bytes: int, total_limit_bytes: int,
    ) -> Dict[str, Any]:
        """Atomically charge this month's egress for the requested committed files (nothing is charged on refusal).
        Returns {'month', 'files', 'missing', 'charged_bytes', 'customer_bytes', 'total_bytes'}."""
        clean_id = _clean_uuid(volume_id)
        if not clean_id:
            raise StorageNotFoundError("Storage volume not found.")
        result = self._rpc("storage_volume_charge_download", {
            "p_user_id": _clean_user_id(user_id), "p_volume_id": clean_id, "p_paths": list(paths),
            "p_customer_limit_bytes": customer_limit_bytes, "p_total_limit_bytes": total_limit_bytes,
        })
        if not isinstance(result, dict) or not isinstance(result.get("files"), list):
            raise StorageStoreUnavailableError("Unexpected response charging a volume download.")
        return result

    def refund_volume_download(self, user_id: str, month: str, refund_bytes: int) -> int:
        """Give back a download charge for which no URL was issued (migration 018). Returns the month's remaining
        charged bytes for the customer."""
        if isinstance(refund_bytes, bool) or not isinstance(refund_bytes, int) or refund_bytes < 0:
            raise StorageStoreError("Refund amount is invalid.")
        value = self._rpc("storage_volume_refund_download", {
            "p_user_id": _clean_user_id(user_id), "p_month": str(month), "p_bytes": refund_bytes,
        })
        return int(value) if isinstance(value, int) else 0

    def record_volume_maintenance(self, name: str, result: Dict[str, Any]) -> Dict[str, Any]:
        """Upsert the last run time and result of a maintenance task (e.g. 'cleanup')."""
        row = self._rpc("storage_volume_record_maintenance", {"p_name": name, "p_result": result})
        if not isinstance(row, dict):
            raise StorageStoreUnavailableError("Unexpected response recording maintenance.")
        return row

    def get_volume_maintenance(self, name: str) -> Optional[Dict[str, Any]]:
        rows = self._rows(self._request("storage_volume_maintenance", "GET", {
            "select": "name,last_run_at,last_result,run_count", "name": f"eq.{name}", "limit": "1",
        }))
        return rows[0] if rows else None

    def list_volume_usage_by_customer(self, limit: int = 20) -> List[Dict[str, Any]]:
        """Largest holders first (by charged bytes): the admin usage view."""
        return self._rows(self._request("storage_volume_usage_by_customer", "GET", {
            "select": "*", "order": "charged_bytes.desc,user_id.asc", "limit": str(max(1, min(int(limit), 500))),
        }))

    def get_volume_usage_totals(self) -> Dict[str, Any]:
        rows = self._rows(self._request("storage_volume_usage_totals", "GET", {"select": "*", "limit": "1"}))
        return rows[0] if rows else {}

    def list_deleting_volumes(self, limit: int = 50) -> List[Dict[str, Any]]:
        """Volumes left in 'deleting' (any customer) so cleanup can finish them."""
        return self._rows(self._request("storage_volumes", "GET", {
            "select": "id,user_id", "status": "eq.deleting", "order": "updated_at.asc", "limit": str(int(limit)),
        }))


def get_storage_repository() -> SupabaseStorageRepository:
    """FastAPI dependency providing a configured Supabase storage repository."""
    return SupabaseStorageRepository()
