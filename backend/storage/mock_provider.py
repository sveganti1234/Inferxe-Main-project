"""
Mock Storage Provider Adapter
==============================
Deterministic in-memory implementation of BaseStorageProvider for development,
local testing, and CI verification without requiring live Cloudflare R2 / S3 credentials.

Adheres to Core Directive 5: Strict Metric Integrity:
All returned volumes and metadata are explicitly labeled with source='mock'.
"""

import uuid
from datetime import datetime, timezone
from typing import Any, Dict, Optional

from .base import (
    BaseStorageProvider,
    StorageProviderVolume,
    StorageVolumeNotFoundError,
)


class MockStorageProvider(BaseStorageProvider):
    """Deterministic in-memory storage provider adapter."""

    def __init__(self) -> None:
        self._volumes: Dict[str, StorageProviderVolume] = {}

    @property
    def provider_id(self) -> str:
        return "mock"

    @property
    def display_name(self) -> str:
        return "Inferxe Mock Persistent Storage"

    async def create_volume(
        self,
        volume_id: str,
        user_id: str,
        name: str,
        capacity_gb: int,
        region: str = "in-south-1",
        metadata: Optional[Dict[str, Any]] = None,
    ) -> StorageProviderVolume:
        """Create a mock persistent volume stored in memory."""
        clean_meta = dict(metadata or {})
        clean_meta["source"] = "mock"
        clean_meta["mock_created_at"] = datetime.now(timezone.utc).isoformat()
        clean_meta["user_id"] = user_id

        provider_ref = f"vol-mock-{uuid.uuid4().hex[:12]}"
        volume = StorageProviderVolume(
            provider_volume_ref=provider_ref,
            volume_id=volume_id,
            name=name,
            capacity_gb=capacity_gb,
            region=region,
            status="available",
            storage_type="mock",
            used_bytes=0,
            metadata=clean_meta,
            created_at=datetime.now(timezone.utc),
        )
        self._volumes[provider_ref] = volume
        return volume

    async def get_volume(self, provider_volume_ref: str) -> Optional[StorageProviderVolume]:
        """Retrieve a mock volume by its provider reference handle."""
        return self._volumes.get(provider_volume_ref)

    async def delete_volume(self, provider_volume_ref: str) -> bool:
        """Delete a mock volume from in-memory registry."""
        if provider_volume_ref in self._volumes:
            del self._volumes[provider_volume_ref]
            return True
        return False

    async def get_volume_usage(self, provider_volume_ref: str) -> int:
        """Return simulated consumed storage bytes."""
        vol = self._volumes.get(provider_volume_ref)
        if not vol:
            raise StorageVolumeNotFoundError(
                f"Mock volume '{provider_volume_ref}' not found.",
                provider_id=self.provider_id,
            )
        return vol.used_bytes

    def reset(self) -> None:
        """Helper to clear in-memory state between tests."""
        self._volumes.clear()
