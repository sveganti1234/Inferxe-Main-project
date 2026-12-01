"""
volume_cleanup.py
=================
Persistent Volume Sync cleanup triggers (P2e). Both run VolumeSyncService.cleanup() (P1/P2a semantics unchanged:
expire reservations, reap garbage only after its upload URL expired, finish deletions waiting on URLs).

1. Scheduled: POST /api/v1/internal/storage/cleanup, called hourly by GitHub Actions.
   * 404 unless INFERXE_CLEANUP_TOKEN_SHA256 holds a 64-character hex SHA-256 of the token: the endpoint does not
     exist until an operator configures it.
   * `Authorization: Bearer <token>`: the token is hashed and compared with hmac.compare_digest (constant time).
     Only the hash is configured on the server; the token itself lives in the GitHub secret.
   * At most one run per INFERXE_VOLUME_CLEANUP_MIN_INTERVAL_SECONDS (default 60) -> 429 + Retry-After;
     a run already in progress -> 409. Batch: INFERXE_VOLUME_CLEANUP_BATCH (default 500, 1..1000).
   * Responds and logs counts only. Tokens, headers and storage keys are never logged or returned.
2. Opportunistic: after a successful volume API response (background task), when the last successful run is older
   than INFERXE_VOLUME_CLEANUP_OPPORTUNISTIC_SECONDS (default 300) and the last attempt is older than 60 s.
   It never raises: failures are logged by type only and never affect the request.
One process-wide lock prevents overlapping runs from either trigger. Cleanup is also safe across processes
(the database re-checks every deletion), so the lock is about load, not correctness.
"""

import hashlib
import hmac
import logging
import os
import re
import threading
import time
from typing import Any, Callable, Dict, Optional

from fastapi import APIRouter, BackgroundTasks, Depends, Request

from inference.volume_auth import VolumeAPIError
from storage.service import StorageServiceError
from storage.sync_service import VolumeSyncService

logger = logging.getLogger("inferxe.volume_cleanup")

TOKEN_HASH_ENV = "INFERXE_CLEANUP_TOKEN_SHA256"
_SHA256_HEX = re.compile(r"^[0-9a-f]{64}$")
DEFAULT_BATCH, MAX_BATCH = 500, 1000
DEFAULT_MIN_INTERVAL_SECONDS = 60
DEFAULT_OPPORTUNISTIC_SECONDS = 300
OPPORTUNISTIC_RETRY_SECONDS = 60
RESULT_KEYS = ("expired", "deleted", "failed", "volumes_deleted", "volumes_pending")


def _env_int(name: str, default: int, minimum: int, maximum: int) -> int:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
        if minimum <= value <= maximum:
            return value
    except ValueError:
        pass
    logger.error("%s must be an integer between %s and %s; using %s.", name, minimum, maximum, default)
    return default


class CleanupBusy(Exception):
    pass


class CleanupRunner:
    """Serialises cleanup runs in this process and remembers when they last ran."""

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self.clock = clock
        self._lock = threading.Lock()
        self.last_started: Optional[float] = None
        self.last_attempt: Optional[float] = None
        self.last_success: Optional[float] = None

    def seconds_until_allowed(self, min_interval: int) -> int:
        if self.last_started is None:
            return 0
        wait = min_interval - (self.clock() - self.last_started)
        return max(0, int(wait) + (1 if wait > int(wait) else 0))

    def opportunistic_due(self, interval: int) -> bool:
        now = self.clock()
        if self.last_attempt is not None and now - self.last_attempt < OPPORTUNISTIC_RETRY_SECONDS:
            return False
        return self.last_success is None or now - self.last_success >= interval

    async def run(self, service: VolumeSyncService, limit: int) -> Dict[str, int]:
        if not self._lock.acquire(blocking=False):
            raise CleanupBusy()
        try:
            self.last_started = self.last_attempt = self.clock()
            result = await service.cleanup(limit=limit)
            self.last_success = self.clock()
            return {k: int(result.get(k, 0)) for k in RESULT_KEYS}  # counts only, never keys or ids
        finally:
            self._lock.release()

    def reset(self) -> None:
        self.last_started = self.last_attempt = self.last_success = None


runner = CleanupRunner()


# ── Scheduled endpoint ───────────────────────────────────────────────────────────

def require_cleanup_token(request: Request) -> None:
    configured = os.getenv(TOKEN_HASH_ENV, "").strip().lower()
    if not _SHA256_HEX.match(configured):
        if configured:
            logger.error("%s is not a 64-character hex SHA-256; cleanup endpoint disabled.", TOKEN_HASH_ENV)
        raise VolumeAPIError(404, "not_found", "Not Found")
    headers = request.headers.getlist("authorization")
    parts = headers[0].split() if len(headers) == 1 else []
    presented = parts[1] if len(parts) == 2 and parts[0].lower() == "bearer" else ""
    digest = hashlib.sha256(presented.encode("utf-8")).hexdigest()
    if not presented or not hmac.compare_digest(digest, configured):
        raise VolumeAPIError(401, "unauthenticated", "Invalid cleanup credentials.", {"WWW-Authenticate": "Bearer"})


def get_cleanup_service() -> VolumeSyncService:
    try:
        return VolumeSyncService()
    except StorageServiceError:
        raise VolumeAPIError(503, "unavailable", "Persistent volume storage is not available.") from None


router = APIRouter(prefix="/api/v1/internal/storage", tags=["Internal"], include_in_schema=False)


@router.post("/cleanup")
async def run_scheduled_cleanup(
    _auth: None = Depends(require_cleanup_token),
    service: VolumeSyncService = Depends(get_cleanup_service),
) -> Dict[str, Any]:
    wait = runner.seconds_until_allowed(_env_int("INFERXE_VOLUME_CLEANUP_MIN_INTERVAL_SECONDS",
                                                 DEFAULT_MIN_INTERVAL_SECONDS, 1, 86400))
    if wait:
        raise VolumeAPIError(429, "rate_limited", "Cleanup ran recently.", {"Retry-After": str(wait)})
    try:
        counts = await runner.run(service, _env_int("INFERXE_VOLUME_CLEANUP_BATCH", DEFAULT_BATCH, 1, MAX_BATCH))
    except CleanupBusy:
        raise VolumeAPIError(409, "cleanup_in_progress", "A cleanup run is already in progress.") from None
    except StorageServiceError as err:
        logger.warning("Scheduled volume cleanup failed (%s).", type(err).__name__)
        raise VolumeAPIError(503, "unavailable", "Cleanup could not run; it will be retried.") from None
    logger.info("Scheduled volume cleanup: %s", counts)
    return {"ok": True, **counts}


# ── Opportunistic trigger ────────────────────────────────────────────────────────

async def run_opportunistic_cleanup() -> None:
    """Background task: never raises, so it can never affect a customer request."""
    try:
        if not runner.opportunistic_due(_env_int("INFERXE_VOLUME_CLEANUP_OPPORTUNISTIC_SECONDS",
                                                 DEFAULT_OPPORTUNISTIC_SECONDS, 60, 86400)):
            return
        counts = await runner.run(get_opportunistic_service(), _env_int(
            "INFERXE_VOLUME_CLEANUP_BATCH", DEFAULT_BATCH, 1, MAX_BATCH))
        logger.info("Opportunistic volume cleanup: %s", counts)
    except CleanupBusy:
        return
    except Exception as err:  # noqa: BLE001 - deliberately total: a background cleanup must not surface errors
        logger.warning("Opportunistic volume cleanup skipped (%s).", type(err).__name__)


def get_opportunistic_service() -> VolumeSyncService:
    return VolumeSyncService()


def schedule_opportunistic_cleanup(background_tasks: BackgroundTasks) -> None:
    """Router dependency for the volume API. FastAPI attaches background tasks to the endpoint's own response, so
    the task runs only after a successful response; requests that fail (401/403/404/429...) never trigger it."""
    background_tasks.add_task(run_opportunistic_cleanup)
