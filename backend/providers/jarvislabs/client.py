"""
JarvisLabs.ai HTTP API Client
=============================
Handles raw authenticated REST communication with JarvisLabs Cloud API.
"""

import asyncio
import os
from typing import Any, Dict, Optional
import httpx

# Read-only calls are retried on timeouts, connection errors, 429 and 5xx (bounded, short backoff). Calls that create or
# change instances are never retried: a lost response to a create could otherwise provision and bill a second GPU.
GET_ATTEMPTS = 3
RETRY_BACKOFF_SECONDS = (0.5, 1.5)
RETRYABLE_STATUS = frozenset({429, 500, 502, 503, 504})


class JarvisLabsClient:
    """Async client for the JarvisLabs Cloud REST API."""

    def __init__(
        self,
        api_key: Optional[str] = None,
        user_id: Optional[str] = None,
        base_url: Optional[str] = None,
        timeout: float = 30.0,
        transport: Optional[httpx.AsyncBaseTransport] = None,
    ):
        self.api_key = api_key or os.getenv("JARVISLABS_API_KEY", "")
        self.user_id = user_id or os.getenv("JARVISLABS_USER_ID", "")
        self.base_url = (base_url or os.getenv("JARVISLABS_API_BASE_URL", "https://api.jarvislabs.ai/v1")).rstrip("/")
        self.timeout = timeout
        self._transport = transport

    @property
    def is_configured(self) -> bool:
        return bool(self.api_key)

    def _get_headers(self) -> Dict[str, str]:
        if not self.api_key:
            raise ValueError("JARVISLABS_API_KEY is not configured")
        return {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
            "User-Agent": "Inferxe-ControlPlane/2.0",
        }

    def _client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(timeout=self.timeout, transport=self._transport)

    async def _get(self, url: str) -> Dict[str, Any]:
        """GET with bounded retries for transient failures; other errors are raised at once."""
        headers = self._get_headers()
        for attempt in range(GET_ATTEMPTS):
            last = attempt == GET_ATTEMPTS - 1
            try:
                async with self._client() as client:
                    resp = await client.get(url, headers=headers)
                if resp.status_code in RETRYABLE_STATUS and not last:
                    await asyncio.sleep(RETRY_BACKOFF_SECONDS[min(attempt, len(RETRY_BACKOFF_SECONDS) - 1)])
                    continue
                resp.raise_for_status()
                return resp.json()
            except (httpx.TimeoutException, httpx.TransportError):
                if last:
                    raise
                await asyncio.sleep(RETRY_BACKOFF_SECONDS[min(attempt, len(RETRY_BACKOFF_SECONDS) - 1)])
        raise RuntimeError("unreachable")  # pragma: no cover

    async def get_templates(self) -> Dict[str, Any]:
        """Fetch available container templates and base images."""
        return await self._get(f"{self.base_url}/templates")

    async def get_gpu_types(self) -> Dict[str, Any]:
        """Fetch available machine configurations, GPU architectures, and live pricing."""
        return await self._get(f"{self.base_url}/gpu_types")

    async def create_instance(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Request new GPU compute instance allocation."""
        url = f"{self.base_url}/instances"
        async with self._client() as client:
            resp = await client.post(url, headers=self._get_headers(), json=payload)
            resp.raise_for_status()
            return resp.json()

    async def get_instance(self, instance_id: str) -> Dict[str, Any]:
        """Fetch real-time state, host IP, and endpoints for an instance."""
        return await self._get(f"{self.base_url}/instances/{instance_id}")

    async def pause_instance(self, instance_id: str) -> Dict[str, Any]:
        """Pause execution to halt GPU compute charges while preserving disk."""
        url = f"{self.base_url}/instances/{instance_id}/pause"
        async with self._client() as client:
            resp = await client.post(url, headers=self._get_headers())
            resp.raise_for_status()
            return resp.json()

    async def resume_instance(self, instance_id: str) -> Dict[str, Any]:
        """Resume a paused GPU instance."""
        url = f"{self.base_url}/instances/{instance_id}/resume"
        async with self._client() as client:
            resp = await client.post(url, headers=self._get_headers())
            resp.raise_for_status()
            return resp.json()

    async def destroy_instance(self, instance_id: str) -> Dict[str, Any]:
        """Permanently tear down and release GPU resources."""
        url = f"{self.base_url}/instances/{instance_id}"
        async with self._client() as client:
            resp = await client.delete(url, headers=self._get_headers())
            resp.raise_for_status()
            return resp.json()
