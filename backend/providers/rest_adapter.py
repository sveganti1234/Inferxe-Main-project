"""
Reusable HTTP/REST Provider Base Adapter
========================================
Optional convenience subclass of BaseGpuProvider that wires ProviderHttpClient,
TTL-cached GPU offerings, capability checks, and standardized API health probes.
"""

from __future__ import annotations

import time
from typing import Any, Dict, List, Optional

from .base import BaseGpuProvider, ProviderError
from .capabilities import ProviderStatusEnum
from .http_client import ProviderHttpClient
from .types import GpuOffering


class RestGpuProvider(BaseGpuProvider):
    """Base adapter for HTTP/GraphQL GPU cloud providers using ProviderHttpClient."""

    offerings_cache_ttl_seconds: float = 60.0
    requires_credentials_for_catalog: bool = True

    def __init__(self, client: Optional[ProviderHttpClient] = None):
        self._client = client
        self._offerings_cache: Optional[List[GpuOffering]] = None
        self._offerings_cached_at: float = 0.0

    @property
    def http(self) -> ProviderHttpClient:
        if self._client is None:
            raise ProviderError(
                f"HTTP client is not initialized for provider '{self.provider_id}'.",
                provider_id=self.provider_id,
            )
        return self._client

    def is_configured(self) -> bool:
        return self._client is not None and self._client.is_configured

    def invalidate_offerings_cache(self) -> None:
        self._offerings_cache = None
        self._offerings_cached_at = 0.0

    async def list_offerings(self) -> List[GpuOffering]:
        now = time.monotonic()
        if (
            self._offerings_cache is not None
            and (now - self._offerings_cached_at) < self.offerings_cache_ttl_seconds
        ):
            return list(self._offerings_cache)
        offerings = await self._fetch_offerings()
        self._offerings_cache = list(offerings)
        self._offerings_cached_at = now
        return offerings

    async def _fetch_offerings(self) -> List[GpuOffering]:
        """Subclasses implement live API catalog fetching and normalization."""
        raise NotImplementedError

    async def _probe_api_connectivity(self) -> bool:
        """Override with a lightweight read-only endpoint check (e.g. GET /gpus or GraphQL viewer)."""
        await self._fetch_offerings()
        return True

    async def check_api_health(self) -> Dict[str, Any]:
        """Check upstream API connectivity and credentials without conflating with GPU telemetry."""
        base = await super().check_api_health()
        if not self.is_configured():
            base["status"] = ProviderStatusEnum.MISSING_CREDENTIALS.value
            base["message"] = f"API credentials not configured for {self.display_name}."
            return base

        started = time.perf_counter()
        try:
            ok = await self._probe_api_connectivity()
            latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
            base["status"] = (
                ProviderStatusEnum.CONNECTED.value if ok else ProviderStatusEnum.UNAVAILABLE.value
            )
            base["latency_ms"] = latency_ms
            return base
        except ProviderError as err:
            latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
            base["status"] = ProviderStatusEnum.UNAVAILABLE.value
            base["latency_ms"] = latency_ms
            base["message"] = self.http.sanitize(err.message)
            return base
