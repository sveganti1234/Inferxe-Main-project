"""
Base Storage Provider Interface
================================
Defines the abstract interface for persistent storage backend adapters (Cloudflare R2,
S3, MinIO, JuiceFS, or Mock).
"""

import asyncio
from abc import ABC, abstractmethod
from datetime import datetime, timezone
from typing import Any, Dict, Optional
from pydantic import BaseModel, Field


async def run_blocking(fn, *args, **kwargs):
    """Run a blocking call (Supabase HTTP via the pooled sync client) in a worker thread so the event loop keeps
    serving other requests. The pooled httpx client is thread-safe."""
    return await asyncio.to_thread(fn, *args, **kwargs)


class StorageProviderError(Exception):
    """Base exception for storage provider operations."""
    def __init__(self, message: str, provider_id: str = "", status_code: int = 500):
        super().__init__(message)
        self.message = message
        self.provider_id = provider_id
        self.status_code = status_code


class StorageProviderUnavailableError(StorageProviderError):
    """Raised when the storage provider backend is unreachable or misconfigured."""
    def __init__(self, message: str, provider_id: str = ""):
        super().__init__(message, provider_id=provider_id, status_code=503)


class StorageVolumeNotFoundError(StorageProviderError):
    """Raised when a referenced volume does not exist at the provider backend."""
    def __init__(self, message: str, provider_id: str = ""):
        super().__init__(message, provider_id=provider_id, status_code=404)


class StorageVolumeAlreadyExistsError(StorageProviderError):
    """Raised when creating a volume that already exists at the provider backend."""
    def __init__(self, message: str, provider_id: str = ""):
        super().__init__(message, provider_id=provider_id, status_code=409)


class StorageProviderVolume(BaseModel):
    """Representation of a persistent storage volume managed by a provider adapter."""
    provider_volume_ref: str = Field(..., description="Unique provider-assigned reference handle")
    volume_id: str = Field(..., description="Inferxe internal volume UUID")
    name: str = Field(..., description="Customer-assigned volume name")
    capacity_gb: int = Field(..., description="Provisioned storage capacity in gigabytes")
    region: str = Field(default="in-south-1", description="Geographic storage region")
    status: str = Field(default="available", description="Operational status of the volume")
    storage_type: str = Field(default="juicefs_r2", description="Underlying filesystem/object store type")
    used_bytes: int = Field(default=0, description="Current data usage in bytes")
    metadata: Dict[str, Any] = Field(default_factory=dict, description="Provider-specific attributes")
    created_at: datetime = Field(
        default_factory=lambda: datetime.now(timezone.utc),
        description="Timestamp when the volume was created"
    )


class BaseStorageProvider(ABC):
    """Abstract contract for persistent volume infrastructure providers."""

    # True when the provider hands out signed upload URLs that outlive database state; volume deletion must then
    # wait until every URL for the volume has expired (see StorageService.delete_volume).
    issues_upload_urls: bool = False

    @property
    @abstractmethod
    def provider_id(self) -> str:
        """Unique provider identifier (e.g. 'mock', 'juicefs_r2', 's3')."""
        ...

    @property
    @abstractmethod
    def display_name(self) -> str:
        """Human-readable provider name."""
        ...

    @abstractmethod
    async def create_volume(
        self,
        volume_id: str,
        user_id: str,
        name: str,
        capacity_gb: int,
        region: str = "in-south-1",
        metadata: Optional[Dict[str, Any]] = None,
    ) -> StorageProviderVolume:
        """Provision a new persistent volume at the underlying storage provider."""
        ...

    @abstractmethod
    async def get_volume(self, provider_volume_ref: str) -> Optional[StorageProviderVolume]:
        """Fetch details for an existing volume by provider reference handle."""
        ...

    @abstractmethod
    async def delete_volume(self, provider_volume_ref: str) -> bool:
        """Permanently delete a volume and all underlying storage allocations."""
        ...

    @abstractmethod
    async def get_volume_usage(self, provider_volume_ref: str) -> int:
        """Query currently consumed storage in bytes."""
        ...
