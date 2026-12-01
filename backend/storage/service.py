"""
Storage Management Service
===========================
Orchestrates persistent storage operations between the database repository
and underlying storage infrastructure providers (Mock, JuiceFS, Cloudflare R2).

Features:
- Customer tenant isolation (every operation checks user_id).
- Safe lifecycle validation (attached volumes cannot be deleted).
- Bounded execution and strict error typing.
"""

import logging
import os
import re
import uuid
from typing import Any, Dict, List, Optional, Tuple

from inference.supabase_config import NON_LOCAL_ENVIRONMENTS, SupabaseConfigurationError
from inference.supabase_storage import (
    StorageConflictError as RepoConflictError,
    StorageQuotaExceededError as RepoQuotaExceededError,
    StorageNotFoundError as RepoNotFoundError,
    StorageStoreError,
    StorageStoreUnavailableError,
    SupabaseStorageRepository,
    get_storage_repository,
)
from storage.base import (
    BaseStorageProvider,
    StorageProviderError,
    StorageProviderUnavailableError,
    StorageVolumeNotFoundError as ProviderVolumeNotFoundError,
)
from storage.base import run_blocking
from storage.mock_provider import MockStorageProvider

logger = logging.getLogger("inferxe.storage_service")

# Default validation constraints
MIN_CAPACITY_GB = 1
MAX_CAPACITY_GB = 10240  # 10 TB
NAME_REGEX = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_\-\.]{0,99}$")
# Must match storage_volumes_status_check in migration 013
VOLUME_STATUSES = frozenset({"creating", "available", "attached", "in-use", "detaching", "error", "deleting"})


class StorageServiceError(Exception):
    """Base exception for storage service operations."""
    def __init__(self, message: str, status_code: int = 500):
        super().__init__(message)
        self.message = message
        self.status_code = status_code


class StorageValidationError(StorageServiceError):
    """Raised when request payload or volume constraints fail validation."""
    def __init__(self, message: str):
        super().__init__(message, status_code=422)


class StorageNotFoundError(StorageServiceError):
    """Raised when the specified storage volume is not found."""
    def __init__(self, message: str = "Storage volume not found."):
        super().__init__(message, status_code=404)


class StorageConflictError(StorageServiceError):
    """Raised when an operation conflicts with existing state (duplicate name, attached volume)."""
    def __init__(self, message: str):
        super().__init__(message, status_code=409)


class StorageDeletionPendingError(StorageConflictError):
    """The volume is marked 'deleting' but upload URLs for it are still valid; retry after `retry_after`."""
    def __init__(self, retry_after: str):
        super().__init__(f"Volume deletion is pending until outstanding upload URLs expire ({retry_after}). Retry later.")
        self.retry_after = retry_after


class StorageServiceUnavailableError(StorageServiceError):
    """Raised when the storage database or provider is temporarily unavailable."""
    def __init__(self, message: str = "Storage service is temporarily unavailable."):
        super().__init__(message, status_code=503)


# Singleton mock provider instance for local development only
_default_mock_provider = MockStorageProvider()


def get_default_storage_provider() -> BaseStorageProvider:
    """Return the configured storage provider (explicit opt-in only; unset fails closed with 503).

    INFERXE_STORAGE_PROVIDER=supabase -> Supabase Storage sync provider (private bucket, server-side credentials).
    INFERXE_STORAGE_PROVIDER=mock     -> in-memory mock, refused in production/staging.
    """
    choice = os.getenv("INFERXE_STORAGE_PROVIDER", "").strip().lower()
    if choice == "supabase":
        from storage.supabase_sync_provider import SupabaseSyncStorageProvider  # lazy: optional adapter
        return SupabaseSyncStorageProvider()
    markers = [os.getenv("INFERXE_ENV"), os.getenv("APP_ENV"), os.getenv("NODE_ENV")]
    is_non_local = any((m or "").strip().lower() in NON_LOCAL_ENVIRONMENTS for m in markers)
    if choice == "mock" and not is_non_local:
        return _default_mock_provider
    raise StorageServiceUnavailableError("Persistent storage provider is not configured.")


class StorageService:
    """Domain service for managing customer persistent volumes."""

    def __init__(
        self,
        repository: Optional[SupabaseStorageRepository] = None,
        provider: Optional[BaseStorageProvider] = None,
    ) -> None:
        self.repository = repository or get_storage_repository()
        self.provider = provider or get_default_storage_provider()

    def _validate_volume_creation(self, name: str, capacity_gb: int) -> Tuple[str, int]:
        clean_name = (name or "").strip()
        if not clean_name:
            raise StorageValidationError("Volume name is required.")
        if not NAME_REGEX.match(clean_name):
            raise StorageValidationError(
                "Volume name must start with an alphanumeric character and contain only "
                "alphanumerics, underscores, hyphens, and dots (max 100 characters)."
            )
        if not isinstance(capacity_gb, int) or capacity_gb < MIN_CAPACITY_GB or capacity_gb > MAX_CAPACITY_GB:
            raise StorageValidationError(
                f"Volume capacity must be an integer between {MIN_CAPACITY_GB} and {MAX_CAPACITY_GB} GB."
            )
        return clean_name, capacity_gb

    async def create_volume(
        self,
        user_id: str,
        name: str,
        capacity_gb: int,
        description: Optional[str] = None,
        region: str = "in-south-1",
        storage_type: str = "juicefs_r2",
    ) -> Dict[str, Any]:
        """Create and provision a new persistent volume."""
        clean_name, valid_capacity = self._validate_volume_creation(name, capacity_gb)
        volume_id = str(uuid.uuid4())

        # Check for duplicate name for this customer
        try:
            existing = await run_blocking(self.repository.get_volume_by_name, user_id, clean_name)
            if existing:
                raise StorageConflictError(f"A volume named '{clean_name}' already exists.")
        except (StorageStoreUnavailableError, SupabaseConfigurationError) as err:
            raise StorageServiceUnavailableError() from err

        # Provision storage at provider layer
        try:
            provider_vol = await self.provider.create_volume(
                volume_id=volume_id,
                user_id=user_id,
                name=clean_name,
                capacity_gb=valid_capacity,
                region=region,
                metadata={
                    "description": description or "",
                    "requested_storage_type": storage_type,
                },
            )
        except StorageProviderUnavailableError as err:
            raise StorageServiceUnavailableError("Storage infrastructure provider is unavailable.") from err
        except StorageProviderError as err:
            raise StorageServiceError(f"Failed to provision storage volume: {err.message}", status_code=err.status_code) from err

        # Persist record in database
        row_payload = {
            "id": volume_id,
            "user_id": user_id,
            "name": clean_name,
            "description": description.strip() if description else None,
            "status": "available",
            "storage_type": provider_vol.storage_type,
            "region": region,
            "capacity_gb": valid_capacity,
            "used_bytes": provider_vol.used_bytes,
            "provider_volume_ref": provider_vol.provider_volume_ref,
            "metadata": provider_vol.metadata,
        }

        try:
            created_row = await run_blocking(self.repository.create_volume, row_payload)
            return created_row
        except RepoConflictError as err:
            await self._discard_unrecorded_volume(provider_vol.provider_volume_ref, volume_id)
            raise StorageConflictError(f"A volume named '{clean_name}' already exists.") from err
        except RepoQuotaExceededError as err:  # IXV03: volume count limit (migration 017)
            await self._discard_unrecorded_volume(provider_vol.provider_volume_ref, volume_id)
            raise StorageConflictError("Storage volume limit reached. Delete a volume before creating another.") from err
        except (StorageStoreUnavailableError, StorageStoreError) as err:
            await self._discard_unrecorded_volume(provider_vol.provider_volume_ref, volume_id)
            raise StorageServiceUnavailableError() from err

    async def _discard_unrecorded_volume(self, provider_ref: str, volume_id: str) -> None:
        """Roll back provider storage whose DB insert failed; a failure here must not mask the original error."""
        try:
            await self.provider.delete_volume(provider_ref)
        except Exception as err:  # noqa: BLE001 - any provider failure leaves an orphan; log it for reconciliation
            # No DB row points at this storage: only provider-side reconciliation (metadata volume_id) finds it.
            logger.error("ORPHANED provider volume %s (volume %s) after failed DB insert: %s", provider_ref, volume_id, err)

    async def list_volumes(self, user_id: str, status: Optional[str] = None) -> List[Dict[str, Any]]:
        """List all volumes owned by user_id, optionally filtered by a known volume status."""
        if status is not None and status not in VOLUME_STATUSES:
            raise StorageValidationError(
                f"Unsupported status '{status}'. Allowed: {', '.join(sorted(VOLUME_STATUSES))}."
            )
        try:
            return await run_blocking(self.repository.list_volumes, user_id=user_id, status=status)
        except (StorageStoreUnavailableError, SupabaseConfigurationError) as err:
            raise StorageServiceUnavailableError() from err
        except StorageStoreError as err:
            raise StorageServiceError(str(err)) from err

    async def get_volume(self, user_id: str, volume_id: str) -> Dict[str, Any]:
        """Fetch volume details by volume_id."""
        try:
            volume = await run_blocking(self.repository.get_volume, user_id=user_id, volume_id=volume_id)
            if not volume:
                raise StorageNotFoundError(f"Storage volume '{volume_id}' not found.")

            # Attach active workload attachments if any exist
            attachments = await run_blocking(self.repository.get_active_attachments_for_volume, user_id=user_id, volume_id=volume_id)
            result = dict(volume)
            result["active_attachments"] = attachments
            return result
        except StorageNotFoundError:
            raise
        except (StorageStoreUnavailableError, SupabaseConfigurationError) as err:
            raise StorageServiceUnavailableError() from err
        except StorageStoreError as err:
            raise StorageServiceError(str(err)) from err

    async def delete_volume(self, user_id: str, volume_id: str) -> bool:
        """Safely delete an unattached persistent volume.

        Tombstone protocol, so every failure is recoverable by calling delete_volume again:
          1. mark the row status='deleting' (it stays visible, and attach must refuse non-'available' volumes);
          2. delete the physical data at the provider; on failure the row stays 'deleting' and 503 is returned;
          3. delete the row (detached attachment history is kept with volume_id=NULL).
        A crash between any two steps leaves a 'deleting' row: a retry (customer or a GC sweep over
        status='deleting' rows) resumes it, and a provider 'not found' counts as already deleted.
        """
        # Ownership check (404 for other customers' volumes); also loads active attachments
        volume = await self.get_volume(user_id, volume_id)
        active_attachments = volume.get("active_attachments") or []
        if active_attachments:
            raise StorageConflictError(
                f"Cannot delete volume '{volume.get('name')}' while actively attached to "
                f"{len(active_attachments)} GPU workload(s). Detach volume first."
            )

        try:
            if volume.get("status") != "deleting":
                await run_blocking(self.repository.update_volume, user_id, volume_id, {"status": "deleting"})
            # Signed upload URLs can still create objects under the prefix after any sweep, so the final sweep
            # and record deletion wait until the last URL for this volume has expired ('deleting' blocks new ones).
            live_until = (await run_blocking(self.repository.get_volume_live_url_expiry, user_id, volume_id)
                          if self.provider.issues_upload_urls else None)
        except (StorageStoreUnavailableError, SupabaseConfigurationError) as err:
            raise StorageServiceUnavailableError() from err
        except StorageStoreError as err:
            raise StorageServiceError(str(err)) from err
        if live_until:
            raise StorageDeletionPendingError(live_until)

        provider_ref = volume.get("provider_volume_ref")
        if provider_ref:
            try:
                await self.provider.delete_volume(provider_ref)
            except ProviderVolumeNotFoundError:
                logger.info("Provider volume %s already gone; finishing delete of %s.", provider_ref, volume_id)
            except StorageProviderError as err:
                logger.error(
                    "Provider delete failed for volume %s (ref %s, user %s); left in 'deleting' for retry: %s",
                    volume_id, provider_ref, user_id, err,
                )
                raise StorageServiceUnavailableError(
                    "Volume deletion is pending: storage provider is unavailable. Retry the delete later."
                ) from err

        try:
            deleted = await run_blocking(self.repository.delete_volume, user_id, volume_id)
        except RepoConflictError as err:
            # Guard trigger: an attachment became active after the check above (attach must refuse 'deleting')
            logger.error("Volume %s got an active attachment while 'deleting'; physical data already removed.", volume_id)
            raise StorageConflictError(
                f"Cannot delete volume '{volume.get('name')}' while it has active workload attachments."
            ) from err
        except (StorageStoreUnavailableError, SupabaseConfigurationError) as err:
            raise StorageServiceUnavailableError() from err
        except StorageStoreError as err:
            raise StorageServiceError(str(err)) from err
        if not deleted:
            raise StorageNotFoundError(f"Storage volume '{volume_id}' not found.")
        return True
