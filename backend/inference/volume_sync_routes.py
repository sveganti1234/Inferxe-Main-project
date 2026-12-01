"""
volume_sync_routes.py
=====================
Persistent Volume Sync API (P2b). Customer-facing file operations on the caller's own volumes:

  GET    /api/v1/storage/volumes/{vid}/files                  volumes:read   committed files (keyset pages)
  POST   /api/v1/storage/volumes/{vid}/uploads                volumes:write  reserve one file -> upload instruction
  POST   /api/v1/storage/volumes/{vid}/uploads/{uid}/commit   volumes:write  verify the stored size, commit
  DELETE /api/v1/storage/volumes/{vid}/uploads/{uid}          volumes:write  abort a pending upload
  POST   /api/v1/storage/volumes/{vid}/downloads              volumes:read   charge egress, 60 s attachment URLs

(GET /api/v1/storage/volumes lives with the Phase 1 routes and uses the same authentication.)
Every call passes the authenticated customer's user_id; the service and repository scope every lookup by it, so
another customer's volume, upload or file is indistinguishable from a missing one (404).
Errors: {"detail": "...", "code": "..."} with Retry-After where a retry time is known.
"""

from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Body, Depends, Query, Response, status

from inference.schemas import (
    VolumeCommitResponse,
    VolumeDownloadRequest,
    VolumeDownloadResponse,
    VolumeFileItem,
    VolumeFileListResponse,
    VolumeUploadReservationRequest,
    VolumeUploadReservationResponse,
)
from inference.volume_auth import VolumeAPIError, VolumePrincipal, require_volume_access
from inference.volume_throttle import throttled
from inference.volume_cleanup import schedule_opportunistic_cleanup
from storage.service import (
    StorageConflictError,
    StorageDeletionPendingError,
    StorageNotFoundError,
    StorageServiceError,
    StorageServiceUnavailableError,
    StorageValidationError,
)
from storage.sync_service import (
    StorageDownloadBudgetError,
    StorageFileTooLargeError,
    StorageQuotaExceededError,
    StorageRateLimitedError,
    VolumeSyncService,
)

# Successful responses may trigger an opportunistic cleanup in the background (P2e); failures never do.
router = APIRouter(prefix="/api/v1/storage/volumes", tags=["Persistent Volume Sync"],
                   dependencies=[Depends(schedule_opportunistic_cleanup)])

read_access = require_volume_access("volumes:read")
write_access = require_volume_access("volumes:write")
# Per-credential throttles, applied after authentication and scope (P2c). Reservations use the database limits.
list_access = throttled(read_access, "list")
commit_access = throttled(write_access, "commit")
abort_access = throttled(write_access, "abort")
download_access = throttled(read_access, "download")


def _seconds_until(iso: str) -> Optional[int]:
    try:
        when = datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
    except ValueError:
        return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return max(1, int((when - datetime.now(timezone.utc)).total_seconds()) + 1)


def volume_api_error(err: StorageServiceError) -> VolumeAPIError:
    """Service errors -> HTTP status + machine-readable code (most specific class first)."""
    if isinstance(err, StorageRateLimitedError):
        return VolumeAPIError(429, "rate_limited", err.message, {"Retry-After": str(max(1, int(err.retry_after)))})
    if isinstance(err, StorageDeletionPendingError):
        wait = _seconds_until(err.retry_after)
        return VolumeAPIError(409, "deletion_pending", err.message, {"Retry-After": str(wait)} if wait else None)
    if isinstance(err, StorageQuotaExceededError):
        return VolumeAPIError(409, f"quota_{err.scope}", err.message)
    if isinstance(err, StorageDownloadBudgetError):
        return VolumeAPIError(409, f"download_budget_{err.scope}", err.message)
    if isinstance(err, StorageFileTooLargeError):
        return VolumeAPIError(413, "file_too_large", err.message)
    if isinstance(err, StorageValidationError):
        return VolumeAPIError(422, "invalid_request", err.message)
    if isinstance(err, StorageNotFoundError):
        return VolumeAPIError(404, "not_found", err.message)
    if isinstance(err, StorageConflictError):
        return VolumeAPIError(409, getattr(err, "code", None) or "conflict", err.message)
    if isinstance(err, StorageServiceUnavailableError):
        return VolumeAPIError(503, "unavailable", err.message)
    return VolumeAPIError(err.status_code or 500, "error", err.message)


def get_volume_sync_service() -> VolumeSyncService:
    """503 when the feature is off (INFERXE_STORAGE_PROVIDER != supabase) or misconfigured."""
    try:
        return VolumeSyncService()
    except StorageServiceError as err:
        raise volume_api_error(err) from None


@router.get("/{volume_id}/files", response_model=VolumeFileListResponse, summary="List files in a volume")
async def list_volume_files(
    volume_id: str,
    prefix: str = Query("", max_length=1025),
    cursor: Optional[str] = Query(None, max_length=2048),
    limit: int = Query(100, ge=1, le=1000),
    principal: VolumePrincipal = Depends(list_access),
    service: VolumeSyncService = Depends(get_volume_sync_service),
):
    try:
        page = await service.list_files(principal.user_id, volume_id, prefix, cursor, limit)
    except StorageServiceError as err:
        raise volume_api_error(err) from None
    return VolumeFileListResponse(files=[VolumeFileItem.from_row(r) for r in page["files"]],
                                  next_cursor=page["next_cursor"])


@router.post("/{volume_id}/uploads", response_model=VolumeUploadReservationResponse,
             status_code=status.HTTP_201_CREATED, summary="Reserve one file upload")
async def reserve_volume_upload(
    volume_id: str,
    req: VolumeUploadReservationRequest,
    principal: VolumePrincipal = Depends(write_access),
    service: VolumeSyncService = Depends(get_volume_sync_service),
):
    try:
        row = await service.reserve_upload(principal.user_id, volume_id, req.path, req.size_bytes,
                                           sha256=req.sha256, content_type=req.content_type)
    except StorageServiceError as err:
        raise volume_api_error(err) from None
    return VolumeUploadReservationResponse(
        upload_id=str(row["id"]), path=str(row["path"]), size_bytes=int(row["size_bytes"]),
        expires_at=str(row["expires_at"]) if row.get("expires_at") else None, upload=row["upload"])


@router.post("/{volume_id}/uploads/{upload_id}/commit", response_model=VolumeCommitResponse,
             summary="Commit an uploaded file")
async def commit_volume_upload(
    volume_id: str,
    upload_id: str,
    principal: VolumePrincipal = Depends(commit_access),
    service: VolumeSyncService = Depends(get_volume_sync_service),
):
    try:
        file_row = await service.commit_upload(principal.user_id, volume_id, upload_id)
    except StorageServiceError as err:
        raise volume_api_error(err) from None
    return VolumeCommitResponse(file=VolumeFileItem.from_row(file_row))


@router.delete("/{volume_id}/uploads/{upload_id}", status_code=status.HTTP_204_NO_CONTENT,
               summary="Abort a pending upload")
async def abort_volume_upload(
    volume_id: str,
    upload_id: str,
    principal: VolumePrincipal = Depends(abort_access),
    service: VolumeSyncService = Depends(get_volume_sync_service),
):
    try:
        aborted = await service.abort_upload(principal.user_id, volume_id, upload_id)
    except StorageServiceError as err:
        raise volume_api_error(err) from None
    if not aborted:
        raise VolumeAPIError(404, "not_found", "Pending upload not found.")
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/{volume_id}/downloads", response_model=VolumeDownloadResponse, summary="Get download URLs")
async def request_volume_downloads(
    volume_id: str,
    req: VolumeDownloadRequest = Body(...),
    principal: VolumePrincipal = Depends(download_access),
    service: VolumeSyncService = Depends(get_volume_sync_service),
):
    try:
        result = await service.request_downloads(principal.user_id, volume_id, req.paths)
    except StorageServiceError as err:
        raise volume_api_error(err) from None
    return VolumeDownloadResponse(**result)
