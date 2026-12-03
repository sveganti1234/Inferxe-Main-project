"""
Starter GPU Provider Adapter Template
=====================================
Copy this folder to add a new cloud GPU provider (e.g. Lambda Cloud, Vast.ai, AWS).
All HTTP retries, secret redaction, currency conversion, and registration are handled
by the shared modules in `backend/providers/`. You only implement field mapping and
the provider's API endpoints.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

import httpx

from ..base import ProviderError
from ..http_client import ProviderAuthConfig, ProviderHttpClient
from ..normalization import normalize_gpu_offering
from ..rest_adapter import RestGpuProvider
from ..types import (
    GpuOffering,
    InstanceHandle,
    InstanceStatus,
    InstanceStatusEnum,
    PricingTypeEnum,
    ProvisionRequest,
)
from .config import TemplateProviderConfig, load_template_config


class TemplateGpuProvider(RestGpuProvider):
    """Copy and rename this class for your cloud provider."""

    # 1. Declare what this provider actually supports (do not claim unsupported features)
    supports_ssh_keys = True
    supports_notebooks = False
    supports_custom_images = True
    supports_exposed_ports = True
    supports_stop_gpu = True
    supports_pause_resume = False  # Example: set True only if provider supports pause/resume
    supports_spot_pricing = False
    supports_reconciliation = True
    supports_health_telemetry = False
    supports_temperature_telemetry = False
    supports_utilization_telemetry = False
    supports_memory_telemetry = False

    def __init__(
        self,
        config: Optional[TemplateProviderConfig] = None,
        transport: Optional[httpx.AsyncBaseTransport] = None,
    ):
        self.config = config or load_template_config()
        client = ProviderHttpClient(
            provider_id=self.provider_id,
            base_url=self.config.api_url,
            auth=ProviderAuthConfig(auth_type="bearer", token=self.config.api_key),
            connect_timeout=self.config.connect_timeout_seconds,
            read_timeout=self.config.read_timeout_seconds,
            transport=transport,
        )
        super().__init__(client=client)

    @property
    def provider_id(self) -> str:
        # 2. Change to your lowercase provider slug (used in GPU_PROVIDERS / GPU_PROVIDER_<NAME>_ENABLED)
        return "template"

    @property
    def display_name(self) -> str:
        return "Example GPU Cloud"

    async def _probe_api_connectivity(self) -> bool:
        # 3. Call a lightweight read-only endpoint to verify connectivity & auth
        await self.http.get("/gpus")
        return True

    async def _fetch_offerings(self) -> List[GpuOffering]:
        # 4. Call the provider's GPU catalog endpoint and normalize each entry
        payload = await self.http.get("/gpus")
        raw_items = payload.get("data", []) if isinstance(payload, dict) else []

        caps = self.capabilities()
        offerings: List[GpuOffering] = []
        for item in raw_items:
            raw_name = str(item.get("name") or item.get("gpu_type") or "Unknown GPU")
            vram_gb = int(item.get("vram_gb") or 0)
            hourly_price = float(item.get("price_per_hour") or 0.0)
            currency = str(item.get("currency") or "USD")
            region = str(item.get("region") or "us-east-1")
            available_qty = int(item.get("available_count") or 0)

            offerings.append(
                normalize_gpu_offering(
                    provider_id=self.provider_id,
                    provider_gpu_id=str(item.get("id") or raw_name),
                    raw_name=raw_name,
                    vram_gb=vram_gb,
                    price=hourly_price,
                    currency=currency,
                    region=region,
                    architecture=item.get("architecture"),  # Keep None when provider does not supply it
                    memory_bandwidth_gbps=item.get("memory_bandwidth_gbps"),
                    pricing_type=PricingTypeEnum.ON_DEMAND,
                    available_quantity=available_qty,
                    is_available=available_qty > 0,
                    capabilities=caps,
                )
            )
        return offerings

    async def check_availability(self, gpu_id: str, region: Optional[str] = None) -> bool:
        for offer in await self.list_offerings():
            if offer.gpu_id == gpu_id and (region is None or offer.region == region):
                if offer.is_available and offer.available_quantity > 0:
                    return True
        return False

    async def find_instance_by_deployment(self, deployment_id: str) -> Optional[InstanceHandle]:
        # 5. Query existing instances tagged with inferxe-<deployment_id> before retrying launches
        payload = await self.http.get("/instances", params={"name": f"inferxe-{deployment_id}"})
        items = payload.get("instances", []) if isinstance(payload, dict) else []
        if not items:
            return None
        inst = items[0]
        return InstanceHandle(
            instance_id=f"inst-{deployment_id[:8]}",
            provider_instance_id=str(inst["id"]),
            provider_id=self.provider_id,
            gpu_id=str(inst.get("gpu_id") or "unknown"),
            status=InstanceStatusEnum.INITIALIZING,
            host_ip=inst.get("ip"),
            ssh_port=inst.get("ssh_port"),
            created_at=datetime.now(timezone.utc),
            hourly_price_usd=float(inst["hourly_price"]) if inst.get("hourly_price") is not None else None,
        )

    async def provision_instance(self, request: ProvisionRequest) -> InstanceHandle:
        self.reject_unsupported_container(request)
        # Check for an already-created instance before submitting a new launch
        existing = await self.find_instance_by_deployment(request.deployment_id)
        if existing is not None:
            return existing

        body: Dict[str, Any] = {
            "name": f"inferxe-{request.deployment_id}",
            "gpu_id": request.gpu_id,
            "region": request.region_preference,
            "image": request.container_image,
            "ssh_public_keys": request.ssh_public_keys,
        }
        # POST uses zero automatic retries and attaches Idempotency-Key
        res = await self.http.post("/instances", json_body=body, idempotency_key=request.deployment_id)
        inst_id = str(res.get("id") or "")
        if not inst_id:
            raise ProviderError(
                f"{self.display_name} did not return an instance ID.",
                provider_id=self.provider_id,
            )
        return InstanceHandle(
            instance_id=f"inst-{request.deployment_id[:8]}",
            provider_instance_id=inst_id,
            provider_id=self.provider_id,
            gpu_id=request.gpu_id,
            status=InstanceStatusEnum.INITIALIZING,
            host_ip=res.get("ip"),
            ssh_port=res.get("ssh_port"),
            created_at=datetime.now(timezone.utc),
        )

    async def get_instance_status(self, provider_instance_id: str) -> InstanceStatus:
        res = await self.http.get(f"/instances/{provider_instance_id}")
        raw_status = str(res.get("status") or "").lower()
        status_map = {
            "creating": InstanceStatusEnum.INITIALIZING,
            "pending": InstanceStatusEnum.PENDING,
            "running": InstanceStatusEnum.RUNNING,
            "stopped": InstanceStatusEnum.STOPPED,
            "terminated": InstanceStatusEnum.TERMINATED,
            "error": InstanceStatusEnum.FAILED,
        }
        return InstanceStatus(
            instance_id=f"inst-{provider_instance_id[:8]}",
            provider_instance_id=provider_instance_id,
            provider_id=self.provider_id,
            status=status_map.get(raw_status, InstanceStatusEnum.PENDING),
            host_ip=res.get("ip"),
            ssh_port=res.get("ssh_port"),
            service_healthy=raw_status == "running",
        )

    async def pause_instance(self, provider_instance_id: str) -> bool:
        self.require_capability("pause_gpu", operation="pause_instance")
        await self.http.post(f"/instances/{provider_instance_id}/pause")
        return True

    async def resume_instance(self, provider_instance_id: str) -> bool:
        self.require_capability("resume_gpu", operation="resume_instance")
        await self.http.post(f"/instances/{provider_instance_id}/resume")
        return True

    async def terminate_instance(self, provider_instance_id: str) -> bool:
        await self.http.delete(f"/instances/{provider_instance_id}")
        return True
