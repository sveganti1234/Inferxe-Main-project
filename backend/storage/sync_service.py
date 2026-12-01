"""
Persistent Volume Sync service (P1 foundation, no HTTP API yet)
================================================================
Quota reservation, upload commit, replacement accounting and cleanup for non-mounted volumes.
Atomicity lives in the migration 015 SQL functions; this layer validates input, verifies actual object
sizes in storage, and deletes replaced/aborted/expired objects. Every operation is scoped by user_id.
"""

import base64
import logging
import os
import re
import unicodedata
import urllib.parse
from typing import Any, Dict, List, Optional

from inference.supabase_config import SupabaseConfigurationError
from inference.supabase_storage import (
    StorageEgressExceededError as RepoEgressExceededError,
    StorageNotFoundError as RepoNotFoundError,
    StorageQuotaExceededError as RepoQuotaExceededError,
    StorageRateLimitedError as RepoRateLimitedError,
    StorageStoreError,
    StorageStoreUnavailableError,
    StorageUploadRejectedError,
    StorageVolumeNotWritableError,
    SupabaseStorageRepository,
    get_storage_repository,
)
from storage.base import StorageProviderError, run_blocking
from storage.service import (
    StorageConflictError,
    StorageDeletionPendingError,
    StorageNotFoundError,
    StorageService,
    StorageServiceError,
    StorageServiceUnavailableError,
    StorageValidationError,
    get_default_storage_provider,
)
from storage.supabase_sync_provider import SupabaseSyncStorageProvider

logger = logging.getLogger("inferxe.storage.sync")

# Units: bytes, 1 GB = 10^9 (same as capacity_gb in migration 015).
DEFAULT_BUDGET_BYTES = 1_000_000_000      # aggregate across all volumes (Supabase Free includes 1 GB storage)
DEFAULT_MAX_FILE_BYTES = 50_000_000       # Supabase Free global file-size limit; bucket limit must not exceed it
DEFAULT_MAX_PENDING_UPLOADS = 3           # per customer, across all their volumes (1 GB / 50 MB = 20 slots in total)
DEFAULT_RESERVATIONS_PER_MINUTE = 5       # per customer (migration 017)
DEFAULT_RESERVATIONS_PER_HOUR = 30        # per customer (migration 017)
CUSTOMER_BUDGET_SHARE_PERCENT = 25        # default per-customer cap: 25% of the aggregate budget (migration 017)
UPLOAD_RESERVATION_TTL_SECONDS = 7200     # Supabase signed upload URLs are valid for 2 hours
# Added to the URL lifetime before anything is reaped: covers the delay between reserving and signing, and
# clock skew between the database and Supabase Storage.
UPLOAD_URL_GRACE_SECONDS = 600
# Supabase: standard uploads are meant for files up to 6 MB; larger ones use TUS with 6 MB chunks (6 * 1024 * 1024,
# the value Supabase's own examples require).
RESUMABLE_THRESHOLD_BYTES = 6 * 1024 * 1024
RESUMABLE_CHUNK_BYTES = 6 * 1024 * 1024
DOWNLOAD_URL_TTL_SECONDS = 60   # only the start of a download is checked, so large files still finish
MAX_DOWNLOAD_PATHS = 50
MAX_LIST_LIMIT = 1000

MAX_PATH_CHARS = 1024
MAX_SEGMENT_CHARS = 255
MAX_PATH_DEPTH = 64
# Control characters, backslash, and characters Windows cannot store (CLI targets laptops, incl. Windows):
# ':' would otherwise let 'C:x' escape the download directory on Windows.
_FORBIDDEN_PATH_CHARS = re.compile(r'[\x00-\x1f\x7f\\<>:"|?*]')
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_CONTENT_TYPE_RE = re.compile(r"^[A-Za-z0-9!#$&^_.+-]{1,127}/[A-Za-z0-9!#$&^_.+-]{1,127}$")


class StorageRateLimitedError(StorageServiceError):
    """Reservation rate limit reached (429); retry_after is in seconds."""

    def __init__(self, message: str, window: str, retry_after: int):
        super().__init__(message, status_code=429)
        self.window = window
        self.retry_after = retry_after


class StorageQuotaExceededError(StorageServiceError):
    """Upload would exceed the volume capacity (scope='volume') or the aggregate budget (scope='budget')."""

    def __init__(self, message: str, scope: str):
        super().__init__(message, status_code=409)
        self.scope = scope


class StorageDownloadBudgetError(StorageServiceError):
    """Monthly download budget reached: scope 'customer' or 'total' (409; resets next month)."""

    def __init__(self, message: str, scope: str):
        super().__init__(message, status_code=409)
        self.scope = scope


class StorageFileTooLargeError(StorageValidationError):
    """Declared size above the bucket's file size limit (413)."""

    def __init__(self, message: str):
        super().__init__(message)
        self.status_code = 413


def normalize_path_prefix(raw: Any) -> str:
    """'' or a listing prefix: a valid volume path, optionally ending in '/' (e.g. 'checkpoints/')."""
    if raw in (None, ""):
        return ""
    if not isinstance(raw, str):
        raise StorageValidationError("prefix must be a string.")
    trailing = raw.endswith("/")
    body = normalize_volume_path(raw[:-1] if trailing else raw)
    return body + ("/" if trailing else "")


def normalize_volume_path(raw: Any) -> str:
    """Return the canonical relative POSIX path for a volume file, or raise StorageValidationError.

    Rules: relative, '/'-separated, NFC-normalised, no empty/'.'/'..' segments, no control characters,
    backslashes or Windows-forbidden characters, no leading/trailing spaces or trailing dots in a segment.
    """
    if not isinstance(raw, str):
        raise StorageValidationError("File path must be a string.")
    path = unicodedata.normalize("NFC", raw)
    if not path or len(path) > MAX_PATH_CHARS:
        raise StorageValidationError(f"File path must be 1 to {MAX_PATH_CHARS} characters.")
    if path.startswith("/"):
        raise StorageValidationError("File path must be relative (no leading '/').")
    if _FORBIDDEN_PATH_CHARS.search(path):
        raise StorageValidationError('File path contains a forbidden character (control, \\ < > : " | ? *).')
    segments = path.split("/")
    if len(segments) > MAX_PATH_DEPTH:
        raise StorageValidationError(f"File path is deeper than {MAX_PATH_DEPTH} levels.")
    for seg in segments:
        if seg in ("", ".", ".."):
            raise StorageValidationError("File path must not contain empty, '.' or '..' segments.")
        if len(seg) > MAX_SEGMENT_CHARS:
            raise StorageValidationError(f"Each path segment must be at most {MAX_SEGMENT_CHARS} characters.")
        if seg != seg.strip(" ") or seg.endswith("."):
            raise StorageValidationError("Path segments must not start/end with spaces or end with '.'.")
    return path


def _env_bytes(name: str, default: int) -> int:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        value = -1
    if value < 0:
        logger.error("%s must be a non-negative integer number of bytes.", name)
        raise StorageServiceUnavailableError("Persistent volume storage is misconfigured.")
    return value


def _conflict(message: str, code: str) -> StorageConflictError:
    """409 with a machine-readable code for the API (`code` attribute)."""
    err = StorageConflictError(message)
    err.code = code
    return err


def _required_env_bytes(name: str) -> int:
    """A byte limit with no default: unset or invalid fails closed (503)."""
    value = _env_bytes(name, -1)
    if value < 0:
        logger.error("%s is not configured; refusing the operation.", name)
        raise StorageServiceUnavailableError("Persistent volume downloads are not configured.")
    return value


def _service_error(err: Exception) -> StorageServiceError:
    if isinstance(err, RepoNotFoundError):
        return StorageNotFoundError("Storage volume not found.")
    if isinstance(err, StorageVolumeNotWritableError):
        return _conflict("Storage volume is not accepting uploads.", "volume_not_writable")
    if isinstance(err, RepoQuotaExceededError):
        return StorageQuotaExceededError(str(err), scope=err.scope)
    if isinstance(err, RepoEgressExceededError):
        return StorageDownloadBudgetError(str(err), scope=err.scope)
    if isinstance(err, StorageUploadRejectedError):
        if err.reason == "not_found":
            return StorageNotFoundError("Upload not found.")
        if err.reason == "expired":
            return _conflict("Upload reservation expired; request a new upload.", "reservation_expired")
        return StorageValidationError("Uploaded file size does not match the declared size.")
    if isinstance(err, (StorageStoreUnavailableError, SupabaseConfigurationError)):
        return StorageServiceUnavailableError()
    return StorageServiceError(str(err))


class VolumeSyncService:
    """Domain service for Persistent Volume Sync (file-level transfers to customer volumes)."""

    def __init__(
        self,
        repository: Optional[SupabaseStorageRepository] = None,
        provider: Optional[SupabaseSyncStorageProvider] = None,
        budget_bytes: Optional[int] = None,
        max_file_bytes: Optional[int] = None,
        max_pending_uploads: Optional[int] = None,
        reservations_per_minute: Optional[int] = None,
        reservations_per_hour: Optional[int] = None,
        customer_max_bytes: Optional[int] = None,
    ) -> None:
        self.repository = repository or get_storage_repository()
        self.provider = provider or get_default_storage_provider()
        if not isinstance(self.provider, SupabaseSyncStorageProvider):
            raise StorageServiceUnavailableError("Persistent volume sync requires INFERXE_STORAGE_PROVIDER=supabase.")
        self.budget_bytes = budget_bytes if budget_bytes is not None else _env_bytes(
            "INFERXE_VOLUME_STORAGE_BUDGET_BYTES", DEFAULT_BUDGET_BYTES)
        self.max_file_bytes = max_file_bytes if max_file_bytes is not None else _env_bytes(
            "INFERXE_VOLUME_MAX_FILE_BYTES", DEFAULT_MAX_FILE_BYTES)
        self.max_pending_uploads = max_pending_uploads if max_pending_uploads is not None else _env_bytes(
            "INFERXE_VOLUME_MAX_PENDING_UPLOADS", DEFAULT_MAX_PENDING_UPLOADS)
        if self.max_pending_uploads < 1:
            raise StorageServiceUnavailableError("Persistent volume storage is misconfigured.")
        self.reservations_per_minute = reservations_per_minute if reservations_per_minute is not None else _env_bytes(
            "INFERXE_VOLUME_RESERVATIONS_PER_MINUTE", DEFAULT_RESERVATIONS_PER_MINUTE)
        self.reservations_per_hour = reservations_per_hour if reservations_per_hour is not None else _env_bytes(
            "INFERXE_VOLUME_RESERVATIONS_PER_HOUR", DEFAULT_RESERVATIONS_PER_HOUR)
        if self.reservations_per_minute < 1 or self.reservations_per_hour < 1:
            raise StorageServiceUnavailableError("Persistent volume storage is misconfigured.")
        self.customer_max_bytes = customer_max_bytes if customer_max_bytes is not None else _env_bytes(
            "INFERXE_VOLUME_MAX_BYTES_PER_CUSTOMER", self.budget_bytes * CUSTOMER_BUDGET_SHARE_PERCENT // 100)
        # Every pending upload is charged max_file_bytes, so a smaller budget or customer cap refuses all uploads.
        if self.budget_bytes < self.max_file_bytes or self.customer_max_bytes < self.max_file_bytes:
            logger.error("Volume budget (%s) and per-customer cap (%s) must each be >= INFERXE_VOLUME_MAX_FILE_BYTES (%s).",
                         self.budget_bytes, self.customer_max_bytes, self.max_file_bytes)
            raise StorageServiceUnavailableError("Persistent volume storage is misconfigured.")

    def _retry_after(self, user_id: str) -> int:
        """Seconds until the customer's next reservation fits the rate limits (60 if it cannot be determined)."""
        try:
            return max(1, self.repository.get_reservation_retry_after(
                user_id, self.reservations_per_minute, self.reservations_per_hour))
        except (StorageStoreError, SupabaseConfigurationError):
            return 60

    def _upload_size_limit(self) -> int:
        """Largest object a signed upload URL can store: the bucket's own limit, which must be set, no larger than
        INFERXE_VOLUME_MAX_FILE_BYTES (the amount each pending upload is charged), and on a private bucket."""
        try:
            bucket = self.provider.bucket_settings()
        except StorageProviderError as err:
            raise StorageServiceUnavailableError("Storage is temporarily unavailable.") from err
        limit = bucket.get("file_size_limit")
        if bucket.get("public") or limit is None or limit > self.max_file_bytes:
            logger.error("Volume bucket must be private with a file size limit <= INFERXE_VOLUME_MAX_FILE_BYTES "
                         "(public=%s, limit=%s, max=%s); uploads refused.", bucket.get("public"), limit, self.max_file_bytes)
            raise StorageServiceUnavailableError("Persistent volume storage is misconfigured.")
        return limit

    async def reserve_upload(
        self,
        user_id: str,
        volume_id: str,
        path: str,
        size_bytes: int,
        sha256: Optional[str] = None,
        content_type: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Reserve quota for one file and return the pending row plus its single-object signed upload URL."""
        clean_path = normalize_volume_path(path)
        if isinstance(size_bytes, bool) or not isinstance(size_bytes, int) or size_bytes < 0:
            raise StorageValidationError("size_bytes must be a non-negative integer.")
        if size_bytes > self.max_file_bytes:
            raise StorageFileTooLargeError(f"File exceeds the maximum size of {self.max_file_bytes} bytes.")
        clean_sha = None
        if sha256 is not None:
            clean_sha = sha256.strip().lower() if isinstance(sha256, str) else ""
            if not _SHA256_RE.match(clean_sha):
                raise StorageValidationError("sha256 must be 64 hexadecimal characters.")
        if content_type is not None and (not isinstance(content_type, str) or not _CONTENT_TYPE_RE.match(content_type)):
            raise StorageValidationError("content_type must look like 'type/subtype'.")
        bucket_limit = await run_blocking(self._upload_size_limit)
        if size_bytes > bucket_limit:
            raise StorageFileTooLargeError(f"File exceeds the maximum size of {bucket_limit} bytes.")

        try:
            # Charged at max_file_bytes until commit verifies the real size: the signed URL could store that much.
            row = await run_blocking(self.repository.reserve_volume_upload,
                user_id, volume_id, clean_path, size_bytes, clean_sha, content_type,
                UPLOAD_RESERVATION_TTL_SECONDS, UPLOAD_URL_GRACE_SECONDS, self.max_file_bytes,
                self.budget_bytes, self.max_pending_uploads,
                max_per_minute=self.reservations_per_minute, max_per_hour=self.reservations_per_hour,
                customer_max_bytes=self.customer_max_bytes)
        except RepoRateLimitedError as err:
            raise StorageRateLimitedError(str(err), err.window, await run_blocking(self._retry_after, user_id)) from err
        except (StorageStoreError, SupabaseConfigurationError) as err:
            raise _service_error(err) from err

        try:
            upload_url = await run_blocking(self.provider.sign_upload_url, row["object_key"])
        except StorageProviderError as err:
            # Release the reservation: nothing can be uploaded without the URL.
            try:
                await run_blocking(self.repository.abort_volume_upload, user_id, volume_id, row["id"])
            except (StorageStoreError, SupabaseConfigurationError):
                logger.warning("Could not abort reservation %s after signing failed; it expires on its own.", row["id"])
            raise StorageServiceUnavailableError("Storage is temporarily unavailable.") from err
        return {**row, "upload_url": upload_url, "upload": self._upload_instruction(row, upload_url, content_type)}

    def _upload_instruction(self, row: Dict[str, Any], upload_url: str, content_type: Optional[str]) -> Dict[str, Any]:
        """How the client sends the bytes: one PUT below 6 MB, otherwise TUS on /upload/resumable/sign with the same
        single-object token (path-bound, 2 h, never overwrites) in x-signature on every request."""
        ctype = content_type or "application/octet-stream"
        if row["size_bytes"] < RESUMABLE_THRESHOLD_BYTES:
            return {"method": "PUT", "url": upload_url, "headers": {"Content-Type": ctype}}
        token = urllib.parse.parse_qs(urllib.parse.urlparse(upload_url).query).get("token", [""])[0]
        if not token:
            raise StorageServiceUnavailableError("Storage is temporarily unavailable.")
        return {
            "method": "tus",
            "endpoint": self.provider.resumable_upload_endpoint(),
            "headers": {"x-signature": token, "Tus-Resumable": "1.0.0"},
            "metadata": {"bucketName": self.provider.bucket, "objectName": row["object_key"], "contentType": ctype},
            "chunk_size": RESUMABLE_CHUNK_BYTES,
        }

    async def list_files(self, user_id: str, volume_id: str, prefix: Any = "", cursor: Optional[str] = None,
                         limit: int = 100) -> Dict[str, Any]:
        """Committed files of the customer's own volume, by path, keyset-paginated (opaque cursor)."""
        clean_prefix = normalize_path_prefix(prefix)
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= MAX_LIST_LIMIT:
            raise StorageValidationError(f"limit must be between 1 and {MAX_LIST_LIMIT}.")
        after = None
        if cursor:
            try:
                after = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)).decode("utf-8")
                after = normalize_volume_path(after)
            except (ValueError, UnicodeDecodeError, StorageValidationError):
                raise StorageValidationError("Invalid cursor.") from None
        try:
            if not await run_blocking(self.repository.get_volume, user_id, volume_id):
                raise StorageNotFoundError("Storage volume not found.")
            rows = await run_blocking(self.repository.list_committed_volume_files, user_id, volume_id, clean_prefix, after, limit + 1)
        except (StorageStoreError, SupabaseConfigurationError) as err:
            raise _service_error(err) from err
        next_cursor = None
        if len(rows) > limit:
            rows = rows[:limit]
            next_cursor = base64.urlsafe_b64encode(rows[-1]["path"].encode("utf-8")).decode().rstrip("=")
        return {"files": rows, "next_cursor": next_cursor}

    async def request_downloads(self, user_id: str, volume_id: str, paths: Any) -> Dict[str, Any]:
        """Download URLs for committed files of the customer's own volume.

        1. Paths are normalised (NFC, portable rules) and deduplicated before anything else; malformed or
           non-canonical spellings are refused (422) with no lookup and no charge.
        2. Both monthly limits are mandatory: unset/invalid -> 503 with no lookup and no charge.
        3. One atomic database charge (017) covers every found file. A refusal charges nothing, issues no URL.
        4. All-or-nothing signing: if any URL cannot be signed, none is returned and the charge is refunded (018).
        The charge is an estimate (file size per issued URL), not measured egress: a URL can be fetched more than
        once, or partially, within its 60 seconds. Supabase's usage dashboard remains the measured figure."""
        if not isinstance(paths, list) or not 1 <= len(paths) <= MAX_DOWNLOAD_PATHS:
            raise StorageValidationError(f"paths must list 1 to {MAX_DOWNLOAD_PATHS} files.")
        clean = list(dict.fromkeys(normalize_volume_path(p) for p in paths))  # dedupe after normalising
        customer_limit = _required_env_bytes("INFERXE_VOLUME_EGRESS_BYTES_PER_CUSTOMER")
        total_limit = _required_env_bytes("INFERXE_VOLUME_EGRESS_BYTES_TOTAL")
        try:
            charged = await run_blocking(self.repository.charge_volume_download, user_id, volume_id, clean,
                                         customer_limit, total_limit)
        except (StorageStoreError, SupabaseConfigurationError) as err:
            raise _service_error(err) from err
        if not charged["files"]:  # nothing found -> nothing was charged
            raise StorageNotFoundError("None of the requested files exist in this volume.")
        try:
            files = await run_blocking(self._sign_downloads, charged["files"])
        except StorageProviderError as err:
            refunded = await self._refund_download(user_id, charged)
            raise StorageServiceUnavailableError(
                "Storage is temporarily unavailable. No download URLs were issued"
                + ("; the download charge was refunded." if refunded else "; the download charge could not be refunded.")
            ) from err
        return {"files": files, "missing": charged.get("missing", []), "url_ttl_seconds": DOWNLOAD_URL_TTL_SECONDS,
                "egress": {"month": charged.get("month"),
                           "charged_bytes": charged.get("charged_bytes"),
                           "customer_bytes": charged.get("customer_bytes"),
                           "customer_limit_bytes": customer_limit,
                           "basis": "estimated: file size per issued URL, not measured egress"}}

    def _sign_downloads(self, files: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """Sign every URL or raise: a partial list is never returned."""
        return [{"path": f["path"], "size_bytes": f["size_bytes"], "sha256": f.get("sha256"),
                 "url": self.provider.sign_download_url(f["object_key"], DOWNLOAD_URL_TTL_SECONDS,
                                                        download_name=f["path"].rsplit("/", 1)[-1])}
                for f in files]

    async def _refund_download(self, user_id: str, charged: Dict[str, Any]) -> bool:
        amount, month = int(charged.get("charged_bytes") or 0), charged.get("month")
        if amount == 0:
            return True
        try:
            await run_blocking(self.repository.refund_volume_download, user_id, month, amount)
            return True
        except (StorageStoreError, SupabaseConfigurationError) as err:
            # Over-count (the safe direction) that needs manual review: who, which month, how much.
            logger.error("Download refund failed for user %s month %s bytes %s (%s); charge kept.",
                         user_id, month, amount, type(err).__name__)
            return False

    async def commit_upload(self, user_id: str, volume_id: str, upload_id: str) -> Dict[str, Any]:
        """Make an uploaded file visible, replacing any committed file at the same path."""
        try:
            row = await run_blocking(self.repository.get_volume_file, user_id, volume_id, upload_id)
        except (StorageStoreError, SupabaseConfigurationError) as err:
            raise _service_error(err) from err
        if not row or row.get("status") != "pending":
            raise StorageNotFoundError("Upload not found.")

        try:
            actual_size = await run_blocking(self.provider.object_size, row["object_key"])
        except StorageProviderError as err:
            raise StorageServiceUnavailableError("Storage is temporarily unavailable.") from err
        if actual_size is None:
            raise _conflict("Upload has not been received by storage yet.", "upload_not_received")

        try:
            result = await run_blocking(self.repository.commit_volume_upload, user_id, volume_id, upload_id, actual_size)
        except StorageUploadRejectedError as err:
            if err.reason == "size_mismatch":
                # The object may be larger than reserved: release it now instead of waiting for expiry.
                await self.abort_upload(user_id, volume_id, upload_id)
            raise _service_error(err) from err
        except (StorageStoreError, SupabaseConfigurationError) as err:
            raise _service_error(err) from err

        replaced_key = result.get("replaced_object_key")
        if replaced_key:
            # Usually reaped now (its URL expired long ago). If the URL is still live, the old object stays in
            # place, which also blocks reuse of that URL (upsert is off), and cleanup() reaps it after expiry.
            await run_blocking(self._reap_garbage, object_keys=[replaced_key])
        return result["file"]

    async def abort_upload(self, user_id: str, volume_id: str, upload_id: str) -> bool:
        """Cancel a pending upload. Its row and any object stay (charged) until the upload URL expires."""
        try:
            row = await run_blocking(self.repository.get_volume_file, user_id, volume_id, upload_id)
            aborted = bool(row) and await run_blocking(self.repository.abort_volume_upload, user_id, volume_id, upload_id)
        except (StorageStoreError, SupabaseConfigurationError) as err:
            raise _service_error(err) from err
        if aborted:
            await run_blocking(self._reap_garbage, object_keys=[row["object_key"]])
        return aborted

    def _reap_garbage(self, limit: int = 500, object_keys: Optional[List[str]] = None) -> Dict[str, int]:
        """Delete garbage objects whose upload URL has expired, then their rows (database clock decides).
        Objects go first: if that fails the rows stay and the next run retries."""
        rows: List[Dict[str, Any]] = []
        try:
            rows = self.repository.list_reapable_volume_garbage(limit=limit, object_keys=object_keys)
            if not rows:
                return {"deleted": 0, "failed": 0}
            self.provider.remove_objects([r["object_key"] for r in rows])
            deleted = self.repository.delete_volume_garbage([r["id"] for r in rows])
        except (StorageProviderError, StorageStoreError, SupabaseConfigurationError) as err:
            logger.warning("Volume garbage reaping deferred for %d row(s) (%s).", len(rows), type(err).__name__)
            return {"deleted": 0, "failed": len(rows)}
        return {"deleted": deleted, "failed": len(rows) - deleted}

    async def cleanup(self, limit: int = 500) -> Dict[str, int]:
        """Expire stale reservations, reap garbage whose URLs expired, and finish volume deletions that were
        waiting for their upload URLs to expire. Safe to rerun."""
        try:
            expired = await run_blocking(self.repository.expire_volume_reservations)
            deleting = await run_blocking(self.repository.list_deleting_volumes, limit=50)
        except (StorageStoreError, SupabaseConfigurationError) as err:
            raise _service_error(err) from err
        reaped = await run_blocking(self._reap_garbage, limit=limit)

        volumes = StorageService(repository=self.repository, provider=self.provider)
        finished = pending = 0
        for vol in deleting:
            try:
                await volumes.delete_volume(vol["user_id"], vol["id"])  # final prefix sweep, then the record
                finished += 1
            except StorageDeletionPendingError:
                pending += 1
            except StorageServiceError as err:
                logger.warning("Volume %s deletion not finished (%s); will retry.", vol["id"], type(err).__name__)
                pending += 1
        result = {"expired": expired, "deleted": reaped["deleted"], "failed": reaped["failed"],
                  "volumes_deleted": finished, "volumes_pending": pending}
        try:
            await run_blocking(self.repository.record_volume_maintenance, "cleanup", result)  # feeds the staleness alert (P2f)
        except (StorageStoreError, SupabaseConfigurationError) as err:
            logger.warning("Could not record cleanup run (%s).", type(err).__name__)
        return result
