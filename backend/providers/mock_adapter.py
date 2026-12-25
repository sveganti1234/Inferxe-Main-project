"""
Mock GPU Provider Adapter
=========================
Deterministic in-memory implementation of BaseGpuProvider for local testing,
offline development, and CI verification without requiring live API keys.
"""

import asyncio
import json
import os
import tempfile
import threading
import time
import uuid
from typing import Any, Dict, List, Optional
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING, Any, Dict, List, Mapping, Optional, Tuple

from .base import (
    BaseGpuProvider,
    ProviderCapacityUnavailableError,
    ProviderError,
    ProviderInstanceNotFoundError,
    ProviderUnsupportedOperationError,
)
from .capabilities import ProviderCapability

if TYPE_CHECKING:
    from .serverless import ServerlessEndpointCreateRequest, ServerlessEndpointUpdateRequest, ServerlessProfile
from .types import (
    GpuOffering,
    ProvisionRequest,
    InstanceHandle,
    InstanceStatus,
    InstanceStatusEnum,
    PricingTypeEnum,
)


def is_mock_serverless_enabled() -> bool:
    """Return True only when explicit dev opt-in is active and NOT in production."""
    from .registry import _is_production_env

    if _is_production_env():
        return False
    return os.getenv("GPU_PROVIDER_MOCK_SERVERLESS_ENABLED", "").strip().lower() in (
        "1",
        "true",
        "yes",
        "on",
    )


class MockGpuProvider(BaseGpuProvider):
    """Deterministic in-memory GPU provider adapter."""

    supports_ssh_keys = True
    supports_notebooks = True
    supports_custom_images = True
    supports_exposed_ports = True
    supports_reconciliation = True
    supports_health_telemetry = True
    supports_temperature_telemetry = True
    supports_utilization_telemetry = True
    supports_memory_telemetry = True
    is_mock = True

    MOCK_PUBLIC_PORT_BASE = 40000
    serverless_regions = ["in-south-1", "us-east-1", "eu-west-1"]
    serverless_scaling_metrics = ("queue-depth", "concurrency", "gpu-utilization")

    def __init__(self, state_file: Optional[str] = None, serverless_enabled: Optional[bool] = None):
        self._instances: Dict[str, InstanceHandle] = {}
        self._deployment_index: Dict[str, str] = {}
        self._start_times: Dict[str, float] = {}
        # What a real host would hold in ~/.ssh/authorized_keys; lets tests assert key delivery.
        self.authorized_keys: Dict[str, List[str]] = {}
        # The container a real host would run (image, env, published ports); lets tests assert propagation.
        self.containers: Dict[str, Dict] = {}
        self._serverless_enabled_override = serverless_enabled
        self._provision_lock = asyncio.Lock()
        enabled = self.is_serverless_enabled()
        self.supports_serverless_profiles: bool = enabled
        self.supports_serverless_endpoints: bool = enabled
        self.supports_serverless_create_endpoint: bool = enabled
        self.supports_serverless_update_endpoint: bool = enabled
        self.supports_serverless_delete_endpoint: bool = enabled
        self.supports_serverless_pause_resume_endpoint: bool = enabled
        self.supports_serverless_test_endpoint: bool = enabled
        self.supports_serverless_submit_job: bool = enabled
        self.supports_serverless_job_status: bool = enabled
        self.supports_serverless_cancel_job: bool = enabled
        self.supports_serverless_logs: bool = enabled
        self.supports_serverless_usage: bool = enabled
        self._serverless_endpoints: Dict[str, Dict[str, Any]] = {}
        self._serverless_jobs: Dict[str, Dict[str, Any]] = {}
        self._serverless_logs: Dict[str, List[str]] = {}
        self._state_lock = threading.Lock()
        if state_file is not None:
            self._state_file: Optional[str] = state_file
        else:
            try:
                from isolation_guard import is_test_process
                in_test = is_test_process()
            except Exception:
                in_test = False
            self._state_file = None if in_test else os.path.join(tempfile.gettempdir(), "inferxe_mock_gpu_instances.json")
        self._load_state()

    def is_serverless_enabled(self) -> bool:
        """Mock serverless requires explicit dev opt-in and is unconditionally blocked in production."""
        from .registry import _is_production_env

        if _is_production_env():
            return False
        if self._serverless_enabled_override is not None:
            return self._serverless_enabled_override
        return is_mock_serverless_enabled()

    def _load_state(self) -> None:
        if not self._state_file or not os.path.exists(self._state_file):
            return
        try:
            with self._state_lock:
                with open(self._state_file, "r", encoding="utf-8") as fh:
                    raw = json.load(fh)
            for pid, h_data in (raw.get("instances") or {}).items():
                self._instances[pid] = InstanceHandle.model_validate(h_data)
            self._deployment_index.update({str(k): str(v) for k, v in (raw.get("deployment_index") or {}).items()})
            self._start_times.update({str(k): float(v) for k, v in (raw.get("start_times") or {}).items()})
            for eid, ep_data in (raw.get("serverless_endpoints") or {}).items():
                if isinstance(ep_data, dict):
                    self._serverless_endpoints[str(eid)] = dict(ep_data)
            for jid, j_data in (raw.get("serverless_jobs") or {}).items():
                if isinstance(j_data, dict):
                    self._serverless_jobs[str(jid)] = dict(j_data)
            for jid, lines in (raw.get("serverless_logs") or {}).items():
                if isinstance(lines, list):
                    self._serverless_logs[str(jid)] = [str(line) for line in lines]
        except Exception:
            pass

    def _persist_state(self) -> None:
        if not self._state_file:
            return
        try:
            with self._state_lock:
                existing_instances: Dict[str, Any] = {}
                existing_index: Dict[str, str] = {}
                existing_starts: Dict[str, float] = {}
                existing_sl_eps: Dict[str, Any] = {}
                existing_sl_jobs: Dict[str, Any] = {}
                existing_sl_logs: Dict[str, Any] = {}
                if os.path.exists(self._state_file):
                    try:
                        with open(self._state_file, "r", encoding="utf-8") as fh:
                            raw = json.load(fh)
                        existing_instances = dict(raw.get("instances") or {})
                        existing_index = dict(raw.get("deployment_index") or {})
                        existing_starts = dict(raw.get("start_times") or {})
                        existing_sl_eps = dict(raw.get("serverless_endpoints") or {})
                        existing_sl_jobs = dict(raw.get("serverless_jobs") or {})
                        existing_sl_logs = dict(raw.get("serverless_logs") or {})
                    except Exception:
                        pass
                existing_instances.update({pid: h.model_dump(mode="json") for pid, h in self._instances.items()})
                existing_index.update(dict(self._deployment_index))
                existing_starts.update(dict(self._start_times))
                existing_sl_eps.update(dict(self._serverless_endpoints))
                existing_sl_jobs.update(dict(self._serverless_jobs))
                existing_sl_logs.update(dict(self._serverless_logs))
                payload = {
                    "instances": existing_instances,
                    "deployment_index": existing_index,
                    "start_times": existing_starts,
                    "serverless_endpoints": existing_sl_eps,
                    "serverless_jobs": existing_sl_jobs,
                    "serverless_logs": existing_sl_logs,
                }
                tmp_path = f"{self._state_file}.tmp"
                with open(tmp_path, "w", encoding="utf-8") as fh:
                    json.dump(payload, fh)
                os.replace(tmp_path, self._state_file)
        except Exception:
            pass

    @property
    def provider_id(self) -> str:
        return "mock"

    @property
    def display_name(self) -> str:
        return "Inferxe Mock Provider"

    @staticmethod
    def _is_inventory_sync_enabled() -> bool:
        return (os.getenv("GPU_INVENTORY_SYNC_ENABLED") or "true").strip().lower() not in {"0", "false", "no", "off"}

    @staticmethod
    def _fetch_active_gpu_listings() -> List[Dict[str, Any]]:
        try:
            from inference.supabase_config import get_supabase_settings
            import httpx
            settings = get_supabase_settings()
            headers = {
                "apikey": settings.service_role_key,
                "Authorization": f"Bearer {settings.service_role_key}",
                "Content-Type": "application/json",
            }
            resp = httpx.get(
                settings.rest_url("gpu_listings"),
                headers=headers,
                params={
                    "select": "id,provider_id,name,gpu_model,vram,architecture,region,quantity,hourly_price,currency,status",
                    "status": "neq.unavailable",
                },
                timeout=5.0,
            )
            resp.raise_for_status()
            data = resp.json()
            return data if isinstance(data, list) else []
        except Exception as exc:
            import logging
            logging.getLogger(__name__).warning("Failed to fetch gpu_listings for MockGpuProvider: %s", type(exc).__name__)
            return []

    @staticmethod
    def _parse_vram_gb(vram_raw: Any) -> int:
        import re
        if isinstance(vram_raw, (int, float)) and vram_raw > 0:
            return int(vram_raw)
        m = re.search(r"(\d+)", str(vram_raw or ""))
        return int(m.group(1)) if m else 24

    def _listing_to_offering(
        self,
        row: Dict[str, Any],
        caps: Any,
        blocked_instances: int = 0,
    ) -> Optional[GpuOffering]:
        import re
        status = str(row.get("status") or "").strip().lower()
        qty = int(row.get("quantity") or 0)
        price = float(row.get("hourly_price") or 0)
        if status == "unavailable" or qty <= 0 or price <= 0:
            return None

        gpu_model = str(row.get("gpu_model") or row.get("name") or "").strip()
        if not gpu_model:
            return None
        gpu_id = re.sub(r"[^a-z0-9]+", "-", gpu_model.lower()).strip("-") or str(row.get("id") or "gpu")
        raw_provider = row.get("provider_id")
        provider_id = raw_provider.strip() if isinstance(raw_provider, str) and raw_provider.strip() else self.provider_id
        region = str(row.get("region") or "").strip() or "in-south-1"
        currency = str(row.get("currency") or "INR").strip().upper()
        is_avail = status == "available"
        effective_qty = max(0, qty - max(0, blocked_instances)) if is_avail else 0

        return GpuOffering(
            gpu_id=gpu_id,
            name=str(row.get("name") or gpu_model).strip(),
            provider_id=provider_id,
            vram_gb=self._parse_vram_gb(row.get("vram")),
            architecture=str(row.get("architecture") or "").strip() or None,
            hourly_price_inr=price if currency == "INR" else round(price * 93.0, 2),
            hourly_price_usd=price if currency == "USD" else round(price / 93.0, 2),
            pricing_type=PricingTypeEnum.ON_DEMAND,
            region=region,
            available_quantity=effective_qty,
            is_available=is_avail and effective_qty > 0,
            vendor="NVIDIA",
            model=gpu_model,
            provider_gpu_id=gpu_id,
            runtime_family="CUDA",
            original_price=price,
            original_currency=currency,
            capabilities=caps,
            data_source="mock",
        )

    async def list_offerings(self) -> List[GpuOffering]:
        """Returns dynamic gpu_listings offerings (data_source='mock'), falling back to reference fixtures."""
        caps = self.capabilities()
        if self._is_inventory_sync_enabled():
            rows = self._fetch_active_gpu_listings()
            if rows:
                from gpu_health.capacity_service import list_capacity_overrides
                blocked_by_listing: Dict[str, int] = {}
                for ov in list_capacity_overrides():
                    ov_gpu = str(ov.get("gpu_id") or "")
                    ov_status = str(ov.get("status") or "").strip().lower()
                    if ov_gpu.startswith("mock-listing-") and ov_status in ("paused", "maintenance"):
                        parts = ov_gpu[len("mock-listing-"):].rsplit("-", 1)
                        if len(parts) == 2 and parts[0]:
                            blocked_by_listing[parts[0]] = blocked_by_listing.get(parts[0], 0) + 1

                seen: set[tuple[str, str, str]] = set()
                dynamic: List[GpuOffering] = []
                for r in rows:
                    if not isinstance(r, dict):
                        continue
                    lid = str(r.get("id") or "").strip()
                    offer = self._listing_to_offering(r, caps, blocked_instances=blocked_by_listing.get(lid, 0))
                    if offer is None:
                        continue
                    key = (offer.provider_id, offer.gpu_id, offer.region.strip().lower())
                    if key in seen:
                        continue
                    seen.add(key)
                    dynamic.append(offer)
                if dynamic:
                    return dynamic
        return [
            GpuOffering(
                gpu_id="l4",
                name="NVIDIA L4 Tensor Core",
                provider_id=self.provider_id,
                vram_gb=24,
                memory_bandwidth_gbps=300.0,
                architecture="Ada Lovelace",
                tensor_tflops_fp16=242.0,
                tensor_tflops_fp8=485.0,
                hourly_price_inr=41.0,
                hourly_price_usd=0.44,
                pricing_type=PricingTypeEnum.ON_DEMAND,
                region="in-south-1",
                available_quantity=16,
                is_available=True,
                vendor="NVIDIA",
                model="L4 Tensor Core",
                provider_gpu_id="l4",
                runtime_family="CUDA",
                original_price=41.0,
                original_currency="INR",
                capabilities=caps,
                data_source="mock",
            ),
            GpuOffering(
                gpu_id="l40s",
                name="NVIDIA L40S Tensor Core",
                provider_id=self.provider_id,
                vram_gb=48,
                memory_bandwidth_gbps=864.0,
                architecture="Ada Lovelace",
                tensor_tflops_fp16=733.0,
                tensor_tflops_fp8=1466.0,
                hourly_price_inr=118.0,
                hourly_price_usd=1.25,
                pricing_type=PricingTypeEnum.ON_DEMAND,
                region="in-south-1",
                available_quantity=24,
                is_available=True,
                vendor="NVIDIA",
                model="L40S Tensor Core",
                provider_gpu_id="l40s",
                runtime_family="CUDA",
                original_price=118.0,
                original_currency="INR",
                capabilities=caps,
                data_source="mock",
            ),
            GpuOffering(
                gpu_id="h100-sxm5",
                name="NVIDIA H100 SXM5",
                provider_id=self.provider_id,
                vram_gb=80,
                memory_bandwidth_gbps=3350.0,
                architecture="Hopper",
                tensor_tflops_fp16=989.0,
                tensor_tflops_fp8=1979.0,
                hourly_price_inr=330.0,
                hourly_price_usd=3.49,
                pricing_type=PricingTypeEnum.ON_DEMAND,
                region="in-south-1",
                available_quantity=8,
                is_available=True,
                vendor="NVIDIA",
                model="H100 SXM5",
                provider_gpu_id="h100-sxm5",
                runtime_family="CUDA",
                original_price=330.0,
                original_currency="INR",
                capabilities=caps,
                data_source="mock",
            ),
            GpuOffering(
                gpu_id="a100-80gb",
                name="NVIDIA A100 PCIe 80GB",
                provider_id=self.provider_id,
                vram_gb=80,
                memory_bandwidth_gbps=2039.0,
                architecture="Ampere",
                tensor_tflops_fp16=312.0,
                tensor_tflops_fp8=624.0,
                hourly_price_inr=220.0,
                hourly_price_usd=2.60,
                pricing_type=PricingTypeEnum.ON_DEMAND,
                region="in-south-1",
                available_quantity=12,
                is_available=True,
                vendor="NVIDIA",
                model="A100 PCIe 80GB",
                provider_gpu_id="a100-80gb",
                runtime_family="CUDA",
                original_price=220.0,
                original_currency="INR",
                capabilities=caps,
                data_source="mock",
            ),
            GpuOffering(
                gpu_id="rtx-4090",
                name="NVIDIA GeForce RTX 4090",
                provider_id=self.provider_id,
                vram_gb=24,
                memory_bandwidth_gbps=1008.0,
                architecture="Ada Lovelace",
                tensor_tflops_fp16=330.0,
                tensor_tflops_fp8=660.0,
                hourly_price_inr=65.0,
                hourly_price_usd=0.75,
                pricing_type=PricingTypeEnum.ON_DEMAND,
                region="in-south-1",
                available_quantity=32,
                is_available=True,
                vendor="NVIDIA",
                model="GeForce RTX 4090",
                provider_gpu_id="rtx-4090",
                runtime_family="CUDA",
                original_price=65.0,
                original_currency="INR",
                capabilities=caps,
                data_source="mock",
            ),
        ]

    async def check_availability(self, gpu_id: str, region: Optional[str] = None) -> bool:
        offerings = await self.list_offerings()
        for off in offerings:
            if off.gpu_id == gpu_id:
                if region and off.region != region:
                    continue
                return off.is_available and off.available_quantity > 0
        return False

    @staticmethod
    def _count_db_active_deployments(gpu_model: str) -> int:
        try:
            from inference.supabase_config import get_supabase_settings
            import httpx
            settings = get_supabase_settings()
            headers = {
                "apikey": settings.service_role_key,
                "Authorization": f"Bearer {settings.service_role_key}",
                "Content-Type": "application/json",
            }
            resp = httpx.get(
                settings.rest_url("deployments"),
                headers=headers,
                params={
                    "select": "id,gpu_model,status",
                    "status": "in.(provisioning,running)",
                    "gpu_model": f"eq.{gpu_model}",
                },
                timeout=5.0,
            )
            resp.raise_for_status()
            rows = resp.json()
            return len(rows) if isinstance(rows, list) else 0
        except Exception:
            return 0

    async def provision_instance(self, request: ProvisionRequest) -> InstanceHandle:
        async with self._provision_lock:
            # Duplicate launch prevention: return already active handle for the same deployment_id
            existing_id = self._deployment_index.get(request.deployment_id)
            if existing_id and existing_id in self._instances:
                existing = self._instances[existing_id]
                if existing.status != InstanceStatusEnum.TERMINATED:
                    return existing

            offerings = await self.list_offerings()
            offering = next((o for o in offerings if o.gpu_id == request.gpu_id), None)
            if not offering or not offering.is_available or offering.available_quantity <= 0:
                raise ProviderCapacityUnavailableError(
                    f"GPU type '{request.gpu_id}' is unavailable at {self.display_name}",
                    provider_id=self.provider_id,
                )

            in_memory_active = sum(
                1
                for h in self._instances.values()
                if h.gpu_id == request.gpu_id and h.status != InstanceStatusEnum.TERMINATED
            )
            db_active = self._count_db_active_deployments(offering.model or request.gpu_id)
            if max(in_memory_active, db_active) >= offering.available_quantity:
                raise ProviderCapacityUnavailableError(
                    f"GPU capacity exhausted for '{request.gpu_id}' at {self.display_name}",
                    provider_id=self.provider_id,
                )

        provider_id_str = f"mock-inst-{uuid.uuid4().hex[:12]}"
        now = datetime.now(timezone.utc)
        mock_ip = f"10.244.{hash(provider_id_str) % 250 + 1}.42"

        handle = InstanceHandle(
            instance_id=f"inst-{uuid.uuid4().hex[:12]}",
            provider_instance_id=provider_id_str,
            provider_id=self.provider_id,
            gpu_id=request.gpu_id,
            status=InstanceStatusEnum.RUNNING,
            host_ip=mock_ip,
            ssh_port=2222,
            ssh_username="ubuntu",
            service_url=f"http://{mock_ip}:8000/v1",
            port_mappings={p.container_port: self.MOCK_PUBLIC_PORT_BASE + i for i, p in enumerate(request.service_ports)},
            created_at=now,
            hourly_price_inr=offering.hourly_price_inr,
            hourly_price_usd=offering.hourly_price_usd,
            original_price=offering.original_price,
            original_currency=offering.original_currency,
            data_source="mock",
        )

        self._instances[provider_id_str] = handle
        self._deployment_index[request.deployment_id] = provider_id_str
        self._start_times[provider_id_str] = time.time()
        self.authorized_keys[provider_id_str] = list(request.ssh_public_keys)
        self.containers[provider_id_str] = {
            "image": request.container_image,
            "env_vars": dict(request.env_vars),
            "service_ports": [p.model_copy() for p in request.service_ports],
        }
        self._persist_state()
        return handle

    async def list_instances(self) -> List[InstanceStatus]:
        self._load_state()
        statuses: List[InstanceStatus] = []
        for inst_id, handle in self._instances.items():
            if handle.status != InstanceStatusEnum.TERMINATED:
                statuses.append(await self.get_instance_status(inst_id))
        return statuses

    async def find_instance_by_deployment(self, deployment_id: str) -> Optional[InstanceHandle]:
        if deployment_id not in self._deployment_index:
            self._load_state()
        provider_instance_id = self._deployment_index.get(deployment_id)
        if not provider_instance_id:
            return None
        if provider_instance_id not in self._instances:
            self._load_state()
        return self._instances.get(provider_instance_id)

    async def get_instance_status(self, provider_instance_id: str) -> InstanceStatus:
        if provider_instance_id not in self._instances:
            self._load_state()
        if provider_instance_id not in self._instances:
            raise ProviderInstanceNotFoundError(
                f"Instance '{provider_instance_id}' not found",
                provider_id=self.provider_id
            )

        handle = self._instances[provider_instance_id]
        start_t = self._start_times.get(provider_instance_id, time.time())
        uptime = int(time.time() - start_t)

        return InstanceStatus(
            instance_id=handle.instance_id,
            provider_instance_id=provider_instance_id,
            status=handle.status,
            uptime_seconds=uptime,
            gpu_utilization_pct=42.5 if handle.status == InstanceStatusEnum.RUNNING else 0.0,
            memory_used_gb=14.2 if handle.status == InstanceStatusEnum.RUNNING else 0.0,
            temperature_celsius=65.0 if handle.status == InstanceStatusEnum.RUNNING else 35.0,
            power_draw_watts=185.0 if handle.status == InstanceStatusEnum.RUNNING else 20.0,
            service_healthy=handle.status == InstanceStatusEnum.RUNNING,
            host_ip=handle.host_ip,
            ssh_port=handle.ssh_port,
            port_mappings=dict(handle.port_mappings),
            gpu_id=handle.gpu_id,
            provider_id=self.provider_id,
            data_source="mock",
        )

    async def pause_instance(self, provider_instance_id: str) -> bool:
        if provider_instance_id not in self._instances:
            self._load_state()
        if provider_instance_id not in self._instances:
            raise ProviderInstanceNotFoundError(f"Instance '{provider_instance_id}' not found", provider_id=self.provider_id)
        handle = self._instances[provider_instance_id]
        self._instances[provider_instance_id] = handle.model_copy(update={"status": InstanceStatusEnum.STOPPED})
        self._persist_state()
        return True

    async def resume_instance(self, provider_instance_id: str) -> bool:
        if provider_instance_id not in self._instances:
            self._load_state()
        if provider_instance_id not in self._instances:
            raise ProviderInstanceNotFoundError(f"Instance '{provider_instance_id}' not found", provider_id=self.provider_id)
        handle = self._instances[provider_instance_id]
        self._instances[provider_instance_id] = handle.model_copy(update={"status": InstanceStatusEnum.RUNNING})
        self._persist_state()
        return True

    async def terminate_instance(self, provider_instance_id: str) -> bool:
        if provider_instance_id not in self._instances:
            self._load_state()
        if provider_instance_id not in self._instances:
            raise ProviderInstanceNotFoundError(f"Instance '{provider_instance_id}' not found", provider_id=self.provider_id)
        handle = self._instances[provider_instance_id]
        self._instances[provider_instance_id] = handle.model_copy(update={"status": InstanceStatusEnum.TERMINATED})
        self._persist_state()
        return True

    # --- Opt-in Development Mock Serverless Support (OFF by default, blocked in production) ---

    _MOCK_SERVERLESS_PROFILE_CATALOG = (
        ("mock-l4::in-south-1", "NVIDIA L4 Tensor Core", "Ada Lovelace", 24, "FP8 485 TFLOPS / 300 GB/s", "in-south-1", 0.015),
        ("mock-a10g::us-east-1", "NVIDIA A10G", "Ampere", 24, "FP16 125 TFLOPS / 600 GB/s", "us-east-1", 0.022),
        ("mock-l40s::in-south-1", "NVIDIA L40S", "Ada Lovelace", 48, "FP8 1466 TFLOPS / 864 GB/s", "in-south-1", 0.040),
        ("mock-h100-sxm::us-east-1", "NVIDIA H100 SXM", "Hopper", 80, "FP8 3958 TFLOPS / 3.35 TB/s", "us-east-1", 0.095),
        ("mock-l40s::eu-west-1", "NVIDIA L40S", "Ada Lovelace", 48, "FP8 1466 TFLOPS / 864 GB/s", "eu-west-1", 0.042),
    )

    def _require_mock_serverless(self, operation: str, capability: ProviderCapability) -> None:
        if not self.is_serverless_enabled():
            raise ProviderUnsupportedOperationError(
                operation=operation,
                provider_id=self.provider_id,
                message="Mock serverless provider is disabled or blocked in this environment.",
                capability=capability.value,
            )

    def _mock_profile_rate(self, profile_id: str) -> tuple[str, float]:
        for pid, model, _arch, _vram, _specs, _region, rate_inr in self._MOCK_SERVERLESS_PROFILE_CATALOG:
            if pid == profile_id:
                return model, rate_inr
        return "Simulated GPU", 0.02

    def _require_mock_endpoint(self, provider_endpoint_id: str) -> Dict[str, Any]:
        if provider_endpoint_id not in self._serverless_endpoints:
            self._load_state()
        ep = self._serverless_endpoints.get(provider_endpoint_id)
        if ep is None or ep.get("status") == "DELETED":
            raise ProviderInstanceNotFoundError(
                f"Mock serverless endpoint '{provider_endpoint_id}' not found",
                provider_id=self.provider_id,
            )
        return ep

    async def list_serverless_profiles(self) -> List["ServerlessProfile"]:
        self._require_mock_serverless("list_serverless_profiles", ProviderCapability.SERVERLESS_PROFILES)
        from .serverless import ServerlessProfile

        caps = self.capabilities()
        profiles: List[ServerlessProfile] = []
        for profile_id, gpu_model, arch, vram_gb, compute_specs, region, pps in self._MOCK_SERVERLESS_PROFILE_CATALOG:
            profiles.append(
                ServerlessProfile(
                    profile_id=profile_id,
                    gpu_model=gpu_model,
                    vram_gb=vram_gb,
                    provider_id=self.provider_id,
                    provider_name=self.display_name,
                    region=region,
                    currency="INR",
                    price_per_second=pps,
                    price_per_hour_equiv=round(pps * 3600.0, 2),
                    available=True,
                    availability_note="Simulated mock profile (dev/test only — source: mock)",
                    capabilities=caps,
                )
            )
        return profiles

    async def create_serverless_endpoint_remote(
        self,
        request: "ServerlessEndpointCreateRequest",
        *,
        external_name: str,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        self._require_mock_serverless("create_serverless_endpoint", ProviderCapability.SERVERLESS_CREATE_ENDPOINT)
        if request.autoscaling.metric not in self.serverless_scaling_metrics:
            raise ProviderError(
                f"Unsupported autoscaling metric '{request.autoscaling.metric}' for mock provider.",
                provider_id=self.provider_id,
                status_code=400,
            )
        self._load_state()
        if idempotency_key:
            for existing in self._serverless_endpoints.values():
                if existing.get("idempotency_key") == idempotency_key and existing.get("status") != "DELETED":
                    return dict(existing)

        ep_id = f"mock-ep-{uuid.uuid4().hex[:10]}"
        running = min(request.max_workers, max(0, request.min_workers))
        status = "READY" if request.max_workers > 0 else "PAUSED"
        record: Dict[str, Any] = {
            "id": ep_id,
            "name": external_name,
            "profile_id": request.gpu_profile_id,
            "region": request.region,
            "container_image": request.container_image,
            "workload_config": request.workload_config,
            "env_vars": dict(request.env_vars),
            "workers": {"min": request.min_workers, "max": request.max_workers},
            "autoscaling": request.autoscaling.model_dump(),
            "execution_timeout_seconds": request.execution_timeout_seconds,
            "status": status,
            "endpoint_url": f"https://mock.serverless.inferxe.local/v1/{ep_id}/run",
            "idempotency_key": idempotency_key,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "source": "mock",
            "_health": {
                "workers": {"running": running, "ready": running, "idle": running},
                "jobs": {"completed": 0, "failed": 0, "inProgress": 0, "inQueue": 0},
            },
        }
        self._serverless_endpoints[ep_id] = record
        self._persist_state()
        return dict(record)

    async def list_serverless_endpoints_remote(self) -> List[Dict[str, Any]]:
        self._require_mock_serverless("list_serverless_endpoints", ProviderCapability.SERVERLESS_ENDPOINTS)
        self._load_state()
        return [dict(ep) for ep in self._serverless_endpoints.values() if ep.get("status") != "DELETED"]

    async def get_serverless_endpoint_remote(
        self,
        provider_endpoint_id: str,
        *,
        include_health: bool = True,
    ) -> Dict[str, Any]:
        self._require_mock_serverless("get_serverless_endpoint", ProviderCapability.SERVERLESS_ENDPOINTS)
        ep = self._require_mock_endpoint(provider_endpoint_id)
        payload = dict(ep)
        if not include_health:
            payload.pop("_health", None)
        return payload

    async def update_serverless_endpoint_remote(
        self,
        provider_endpoint_id: str,
        request: "ServerlessEndpointUpdateRequest",
    ) -> Dict[str, Any]:
        self._require_mock_serverless("update_serverless_endpoint", ProviderCapability.SERVERLESS_UPDATE_ENDPOINT)
        ep = self._require_mock_endpoint(provider_endpoint_id)
        if request.autoscaling is not None and request.autoscaling.metric not in self.serverless_scaling_metrics:
            raise ProviderError(
                f"Unsupported autoscaling metric '{request.autoscaling.metric}' for mock provider.",
                provider_id=self.provider_id,
                status_code=400,
            )
        if request.container_image is not None:
            ep["container_image"] = request.container_image
        if request.workload_config is not None:
            ep["workload_config"] = request.workload_config
        if request.env_vars is not None:
            merged_env = dict(ep.get("env_vars") or {})
            for k, v in request.env_vars.items():
                merged_env[k] = v
            ep["env_vars"] = merged_env
        workers = dict(ep.get("workers") or {"min": 0, "max": 1})
        if request.min_workers is not None:
            workers["min"] = request.min_workers
        if request.max_workers is not None:
            workers["max"] = request.max_workers
        ep["workers"] = workers
        if request.autoscaling is not None:
            ep["autoscaling"] = request.autoscaling.model_dump()
        if request.execution_timeout_seconds is not None:
            ep["execution_timeout_seconds"] = request.execution_timeout_seconds
        if ep.get("status") != "PAUSED":
            ep["status"] = "PAUSED" if workers["max"] == 0 else "READY"
        self._serverless_endpoints[provider_endpoint_id] = ep
        self._persist_state()
        return dict(ep)

    async def set_serverless_worker_bounds_remote(
        self,
        provider_endpoint_id: str,
        *,
        min_workers: int,
        max_workers: int,
    ) -> Dict[str, Any]:
        self._require_mock_serverless(
            "set_serverless_worker_bounds",
            ProviderCapability.SERVERLESS_PAUSE_RESUME_ENDPOINT,
        )
        ep = self._require_mock_endpoint(provider_endpoint_id)
        ep["workers"] = {"min": min_workers, "max": max_workers}
        ep["status"] = "PAUSED" if max_workers == 0 else "READY"
        health = dict(ep.get("_health") or {})
        active = min(max_workers, max(0, min_workers))
        health["workers"] = {"running": active, "ready": active, "idle": active}
        ep["_health"] = health
        self._serverless_endpoints[provider_endpoint_id] = ep
        self._persist_state()
        return dict(ep)

    async def test_serverless_endpoint_remote(self, provider_endpoint_id: str) -> Dict[str, Any]:
        self._require_mock_serverless("test_serverless_endpoint", ProviderCapability.SERVERLESS_TEST_ENDPOINT)
        ep = self._require_mock_endpoint(provider_endpoint_id)
        health = dict(ep.get("_health") or {"workers": {"running": 1, "ready": 1, "idle": 0}, "jobs": {"completed": 0, "failed": 0, "inProgress": 0, "inQueue": 0}})
        return {
            "status": ep.get("status", "READY"),
            "source": "mock",
            "workers": dict(health.get("workers") or {}),
            "jobs": dict(health.get("jobs") or {}),
        }

    async def delete_serverless_endpoint_remote(self, provider_endpoint_id: str) -> bool:
        self._require_mock_serverless("delete_serverless_endpoint", ProviderCapability.SERVERLESS_DELETE_ENDPOINT)
        ep = self._require_mock_endpoint(provider_endpoint_id)
        ep["status"] = "DELETED"
        ep["_health"] = {"workers": {"running": 0, "ready": 0, "idle": 0}, "jobs": dict((ep.get("_health") or {}).get("jobs") or {})}
        self._serverless_endpoints[provider_endpoint_id] = ep
        self._persist_state()
        return True

    def _adjust_ep_job_counters(self, provider_endpoint_id: str, old_status: Optional[str], new_status: str) -> None:
        ep = self._serverless_endpoints.get(provider_endpoint_id)
        if not ep:
            return
        health = dict(ep.get("_health") or {})
        jobs = dict(health.get("jobs") or {"completed": 0, "failed": 0, "inProgress": 0, "inQueue": 0})
        if old_status == "IN_QUEUE":
            jobs["inQueue"] = max(0, int(jobs.get("inQueue", 0)) - 1)
        elif old_status == "IN_PROGRESS":
            jobs["inProgress"] = max(0, int(jobs.get("inProgress", 0)) - 1)

        if new_status == "IN_QUEUE":
            jobs["inQueue"] = int(jobs.get("inQueue", 0)) + 1
        elif new_status == "IN_PROGRESS":
            jobs["inProgress"] = int(jobs.get("inProgress", 0)) + 1
        elif new_status == "COMPLETED":
            jobs["completed"] = int(jobs.get("completed", 0)) + 1
        elif new_status in ("FAILED", "TIMED_OUT", "CANCELLED"):
            jobs["failed"] = int(jobs.get("failed", 0)) + 1

        health["jobs"] = jobs
        if new_status == "IN_PROGRESS":
            health["workers"] = {"running": 1, "ready": 1, "idle": 0}
        elif new_status in ("COMPLETED", "FAILED", "TIMED_OUT", "CANCELLED"):
            min_w = int((ep.get("workers") or {}).get("min", 0))
            health["workers"] = {"running": 0, "ready": min_w, "idle": min_w}
        ep["_health"] = health

    @staticmethod
    def _extract_simulate_mode(payload: Dict[str, Any]) -> str:
        raw = payload.get("simulate") or payload.get("mock_outcome")
        if not raw and isinstance(payload.get("input"), dict):
            raw = payload["input"].get("simulate") or payload["input"].get("mock_outcome")
        return str(raw or "").strip().lower()

    def _finalize_mock_job(self, job: Dict[str, Any], outcome: str) -> None:
        now_str = datetime.now(timezone.utc).strftime("%H:%M:%S")
        logs = self._serverless_logs.setdefault(job["id"], [])
        old_status = job.get("status")
        if outcome in ("fail", "failed", "error", "async_fail"):
            job["status"] = "FAILED"
            job["executionTime"] = 980
            job["output"] = None
            job["error"] = "Simulated worker inference failure (source: mock)."
            logs.append(f"[{now_str}] [mock] [ERROR] Worker raised simulated inference failure.")
        elif outcome in ("timeout", "timed_out", "async_timeout"):
            job["status"] = "TIMED_OUT"
            job["executionTime"] = 30000
            job["output"] = None
            job["error"] = "Simulated execution timeout exceeded (source: mock)."
            logs.append(f"[{now_str}] [mock] [WARN] Worker exceeded execution timeout limit.")
        else:
            job["status"] = "COMPLETED"
            job["executionTime"] = 1240
            job["error"] = None
            job["output"] = {
                "source": "mock",
                "endpoint_id": job["endpoint_id"],
                "message": "Simulated serverless inference completed (source: mock).",
                "echo": job.get("payload"),
            }
            logs.append(f"[{now_str}] [mock] [INFO] Job finished cleanly in 1.24s.")
        self._adjust_ep_job_counters(job["endpoint_id"], old_status, job["status"])

    async def submit_serverless_job_remote(
        self,
        provider_endpoint_id: str,
        payload: Dict[str, Any],
        *,
        sync: bool = False,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        self._require_mock_serverless("submit_serverless_job", ProviderCapability.SERVERLESS_SUBMIT_JOB)
        ep = self._require_mock_endpoint(provider_endpoint_id)
        if ep.get("status") == "PAUSED":
            raise ProviderError("Cannot submit job to a paused mock endpoint.", provider_id=self.provider_id, status_code=400)

        if idempotency_key:
            for existing in self._serverless_jobs.values():
                if existing.get("idempotency_key") == idempotency_key:
                    return dict(existing)

        job_id = f"mock-job-{uuid.uuid4().hex[:12]}"
        now_iso = datetime.now(timezone.utc).isoformat()
        now_str = datetime.now(timezone.utc).strftime("%H:%M:%S")
        simulate = self._extract_simulate_mode(payload if isinstance(payload, dict) else {})
        job: Dict[str, Any] = {
            "id": job_id,
            "endpoint_id": provider_endpoint_id,
            "payload": payload,
            "simulate": simulate,
            "poll_count": 0,
            "status": "IN_QUEUE",
            "executionTime": None,
            "output": None,
            "error": None,
            "idempotency_key": idempotency_key,
            "submitted_at": now_iso,
            "source": "mock",
        }
        self._serverless_logs[job_id] = [
            f"[{now_str}] [mock] [INFO] Job {job_id} accepted for endpoint {provider_endpoint_id} (source: mock)."
        ]
        self._adjust_ep_job_counters(provider_endpoint_id, None, "IN_QUEUE")

        if simulate in ("fail", "failed", "error"):
            self._finalize_mock_job(job, "failed")
        elif simulate in ("timeout", "timed_out"):
            self._finalize_mock_job(job, "timeout")
        elif sync or simulate in ("success", "complete", "completed"):
            self._finalize_mock_job(job, "completed")
        # Otherwise remains IN_QUEUE and progresses IN_QUEUE -> IN_PROGRESS -> terminal on polls (unless simulate == 'stay_queued').

        self._serverless_jobs[job_id] = job
        self._persist_state()
        return dict(job)

    async def get_serverless_job_status_remote(
        self,
        provider_endpoint_id: str,
        provider_job_id: str,
    ) -> Dict[str, Any]:
        self._require_mock_serverless("get_serverless_job_status", ProviderCapability.SERVERLESS_JOB_STATUS)
        self._require_mock_endpoint(provider_endpoint_id)
        if provider_job_id not in self._serverless_jobs:
            self._load_state()
        job = self._serverless_jobs.get(provider_job_id)
        if job is None:
            raise ProviderInstanceNotFoundError(
                f"Mock serverless job '{provider_job_id}' not found",
                provider_id=self.provider_id,
            )

        status = job.get("status")
        simulate = str(job.get("simulate") or "")
        if status not in ("COMPLETED", "FAILED", "TIMED_OUT", "CANCELLED") and simulate not in ("queued", "hold", "stay_queued"):
            job["poll_count"] = int(job.get("poll_count") or 0) + 1
            now_str = datetime.now(timezone.utc).strftime("%H:%M:%S")
            logs = self._serverless_logs.setdefault(provider_job_id, [])
            if status == "IN_QUEUE":
                job["status"] = "IN_PROGRESS"
                self._adjust_ep_job_counters(provider_endpoint_id, "IN_QUEUE", "IN_PROGRESS")
                logs.append(f"[{now_str}] [mock] [INFO] Worker started executing simulated job.")
            elif status == "IN_PROGRESS":
                self._finalize_mock_job(job, simulate or "completed")
            self._serverless_jobs[provider_job_id] = job
            self._persist_state()
        return dict(job)

    async def cancel_serverless_job_remote(
        self,
        provider_endpoint_id: str,
        provider_job_id: str,
    ) -> Dict[str, Any]:
        self._require_mock_serverless("cancel_serverless_job", ProviderCapability.SERVERLESS_CANCEL_JOB)
        self._require_mock_endpoint(provider_endpoint_id)
        if provider_job_id not in self._serverless_jobs:
            self._load_state()
        job = self._serverless_jobs.get(provider_job_id)
        if job is None:
            raise ProviderInstanceNotFoundError(
                f"Mock serverless job '{provider_job_id}' not found",
                provider_id=self.provider_id,
            )
        old_status = job.get("status")
        if old_status not in ("COMPLETED", "FAILED", "TIMED_OUT", "CANCELLED"):
            job["status"] = "CANCELLED"
            self._adjust_ep_job_counters(provider_endpoint_id, old_status, "CANCELLED")
            now_str = datetime.now(timezone.utc).strftime("%H:%M:%S")
            self._serverless_logs.setdefault(provider_job_id, []).append(
                f"[{now_str}] [mock] [WARN] Job cancelled by customer."
            )
            self._serverless_jobs[provider_job_id] = job
            self._persist_state()
        return dict(job)

    async def get_serverless_job_logs(self, *, user_id: str, job_id: str) -> List[str]:
        self._require_mock_serverless("get_serverless_job_logs", ProviderCapability.SERVERLESS_LOGS)
        if job_id not in self._serverless_logs:
            self._load_state()
        return list(self._serverless_logs.get(job_id) or [])

    async def get_serverless_billing_remote(
        self,
        *,
        owned_endpoints: Mapping[str, Tuple[str, str]],
        last_n: int = 30,
    ) -> Dict[str, Any]:
        self._require_mock_serverless("get_serverless_billing", ProviderCapability.SERVERLESS_USAGE)
        self._load_state()
        endpoint_usage: List[Dict[str, Any]] = []
        billing_history: List[Dict[str, Any]] = []
        total_gpu_seconds = 0.0
        total_exec_seconds = 0.0
        today = datetime.now(timezone.utc)

        for provider_ep_id, (local_ep_id, ep_name) in owned_endpoints.items():
            ep = self._serverless_endpoints.get(provider_ep_id) or {}
            profile_id = str(ep.get("profile_id") or "")
            gpu_model, rate_inr = self._mock_profile_rate(profile_id)

            matching_jobs = [
                j for j in self._serverless_jobs.values()
                if j.get("endpoint_id") == provider_ep_id
            ]
            ep_exec_sec = sum(
                float(j.get("executionTime") or 0.0) / 1000.0
                for j in matching_jobs
                if j.get("executionTime") is not None
            )
            ep_reqs = len(matching_jobs)
            # When an owned mock endpoint has no jobs yet, provide tiny deterministic dev sample telemetry clearly marked mock.
            is_sample_baseline = False
            if ep_reqs == 0 and ep.get("status") != "DELETED":
                is_sample_baseline = True
                ep_exec_sec = 42.5
                ep_reqs = 3

            ep_gpu_sec = round(ep_exec_sec * 1.15, 3)
            ep_worker_hours = round(ep_gpu_sec / 3600.0, 4)
            ep_cost = round(ep_gpu_sec * rate_inr, 2)

            total_gpu_seconds += ep_gpu_sec
            total_exec_seconds += ep_exec_sec

            endpoint_usage.append(
                {
                    "record_id": f"mock-usage-{local_ep_id}",
                    "endpoint_id": local_ep_id,
                    "endpoint_name": ep_name,
                    "gpu_profile_id": profile_id or None,
                    "gpu_model": gpu_model,
                    "provider_id": self.provider_id,
                    "provider_name": self.display_name,
                    "usage_period": today.strftime("%Y-%m-%d"),
                    "recorded_at": today.isoformat(),
                    "gpu_consumption_seconds": ep_gpu_sec,
                    "execution_duration_seconds": round(ep_exec_sec, 3),
                    "worker_hours": ep_worker_hours,
                    "requests": ep_reqs,
                    "cost": ep_cost,
                    "currency": "INR",
                    "source": "mock",
                }
            )

            split_factors = (0.4, 0.6)
            for idx, factor in enumerate(split_factors):
                day_dt = today - timedelta(days=(1 - idx))
                day_amount = round(ep_cost * factor, 2)
                billing_history.append(
                    {
                        "id": f"mock-bill-{local_ep_id}-{idx}",
                        "period_label": day_dt.strftime("%Y-%m-%d"),
                        "endpoint_name": ep_name,
                        "description": (
                            f"[MOCK Dev Preview] Simulated serverless compute ({gpu_model})"
                            + (" — baseline preview" if is_sample_baseline else "")
                        ),
                        "amount": day_amount,
                        "currency": "INR",
                        "recorded_at": day_dt.isoformat(),
                        "source": "mock",
                    }
                )

        if len(billing_history) > max(1, last_n):
            billing_history = billing_history[-last_n:]

        return {
            "source": "mock",
            "gpu_consumption_seconds": round(total_gpu_seconds, 3),
            "execution_duration_seconds": round(total_exec_seconds, 3),
            "worker_hours": round(total_gpu_seconds / 3600.0, 4),
            "storage_charge": 0.0 if endpoint_usage else None,
            "network_charge": 0.0 if endpoint_usage else None,
            "currency": "INR" if endpoint_usage else None,
            "endpoint_usage": endpoint_usage,
            "billing_history": billing_history,
        }
