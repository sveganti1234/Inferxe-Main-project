"""
RunPod Cloud GPU Provider Adapter
=================================
Implements BaseGpuProvider via RestGpuProvider + ProviderHttpClient for RunPod's
GraphQL API. Validates the plug-and-play adapter kit on a real cloud provider.

Key behaviors:
- Safe read-only GraphQL queries (`is_mutation=False`) use bounded retries.
- Launch/stop/resume/terminate mutations (`is_mutation=True`) are never retried.
- Before launching a pod, checks `find_instance_by_deployment(deployment_id)` to prevent
  duplicate creation after uncertain timeouts or retries.
- Preserves original USD pricing and only populates INR when an explicit/live FX rate exists.
- Advertises only the hardware telemetry capabilities RunPod pod runtime actually returns
  (`get_gpu_utilization`, `get_gpu_memory_usage`; NOT physical temperature/fan/ECC).
"""

from __future__ import annotations

from datetime import datetime, timezone
import time
from typing import Any, Dict, List, Mapping, Optional, Tuple

import httpx

from ..base import ProviderCapacityUnavailableError, ProviderError, ProviderInstanceNotFoundError
from ..http_client import ProviderAuthConfig, ProviderHttpClient
from ..normalization import canonical_gpu_id, normalize_gpu_offering
from ..rest_adapter import RestGpuProvider
from ..serverless import (
    ServerlessEndpointCreateRequest,
    ServerlessEndpointUpdateRequest,
    ServerlessProfile,
)
from ..types import (
    GpuOffering,
    InstanceHandle,
    InstanceStatus,
    InstanceStatusEnum,
    PricingTypeEnum,
    ProvisionRequest,
)
from .config import RunPodConfig, load_runpod_config
from .serverless import RunPodServerlessClient

_QUERY_VIEWER = "query InferxeViewer { myself { id } }"

_QUERY_GPU_TYPES = """
query InferxeGpuTypes {
  gpuTypes {
    id
    displayName
    memoryInGb
    securePrice
    communityPrice
    lowestPrice {
      minimumBidPrice
      uninterruptablePrice
    }
  }
}
"""

_QUERY_MY_PODS = """
query InferxeMyPods {
  myself {
    pods {
      id
      name
      desiredStatus
      costPerHr
      uptimeSeconds
      machine {
        gpuDisplayName
      }
      runtime {
        uptimeInSeconds
        ports {
          ip
          isIpPublic
          privatePort
          publicPort
        }
        gpus {
          id
          gpuUtilPercent
          memoryUtilPercent
        }
      }
    }
  }
}
"""

_QUERY_POD_BY_ID = """
query InferxePod($input: PodFilter) {
  pod(input: $input) {
    id
    name
    desiredStatus
    costPerHr
    machine {
      gpuDisplayName
    }
    runtime {
      uptimeInSeconds
      ports {
        ip
        isIpPublic
        privatePort
        publicPort
      }
      gpus {
        id
        gpuUtilPercent
        memoryUtilPercent
      }
    }
  }
}
"""

_MUTATION_DEPLOY_ON_DEMAND = """
mutation InferxeDeployOnDemand($input: PodFindAndDeployOnDemandInput!) {
  podFindAndDeployOnDemand(input: $input) {
    id
    name
    desiredStatus
    costPerHr
    machine {
      gpuDisplayName
    }
  }
}
"""

_MUTATION_DEPLOY_SPOT = """
mutation InferxeDeploySpot($input: PodRentInterruptableInput!) {
  podRentInterruptable(input: $input) {
    id
    name
    desiredStatus
    costPerHr
    machine {
      gpuDisplayName
    }
  }
}
"""

_MUTATION_STOP_POD = """
mutation InferxeStopPod($input: PodStopInput!) {
  podStop(input: $input) {
    id
    desiredStatus
  }
}
"""

_MUTATION_RESUME_POD = """
mutation InferxeResumePod($input: PodResumeInput!) {
  podResume(input: $input) {
    id
    desiredStatus
  }
}
"""

_MUTATION_TERMINATE_POD = """
mutation InferxeTerminatePod($input: PodTerminateInput!) {
  podTerminate(input: $input)
}
"""


class RunPodGpuProvider(RestGpuProvider):
    """Plug-and-play cloud GPU adapter for RunPod."""

    supports_ssh_keys = False
    supports_notebooks = False
    supports_custom_images = True
    supports_exposed_ports = True
    supports_stop_gpu = True
    supports_pause_resume = True
    supports_spot_pricing = True
    supports_reconciliation = True
    # RunPod pod runtime exposes GPU & memory utilization %, not physical silicon temperature/fan/ECC
    supports_health_telemetry = False
    supports_temperature_telemetry = False
    supports_utilization_telemetry = True
    supports_memory_telemetry = True
    requires_credentials_for_catalog = True

    # Serverless GPU capability declarations (RunPod REST API v2)
    supports_serverless_profiles = True
    supports_serverless_endpoints = True
    supports_serverless_create_endpoint = True
    supports_serverless_update_endpoint = True
    supports_serverless_delete_endpoint = True
    supports_serverless_pause_resume_endpoint = True
    supports_serverless_test_endpoint = True
    supports_serverless_submit_job = True
    supports_serverless_job_status = True
    supports_serverless_cancel_job = True
    # RunPod exposes transient per-worker SSE streams rather than per-job historical log queries
    supports_serverless_logs = False
    supports_serverless_usage = True

    def __init__(
        self,
        config: Optional[RunPodConfig] = None,
        transport: Optional[httpx.AsyncBaseTransport] = None,
        serverless_transport: Optional[httpx.AsyncBaseTransport] = None,
        execution_transport: Optional[httpx.AsyncBaseTransport] = None,
    ):
        self.config = config or load_runpod_config()
        client = ProviderHttpClient(
            provider_id=self.provider_id,
            base_url=self.config.api_url,
            auth=ProviderAuthConfig(auth_type="bearer", token=self.config.api_key),
            connect_timeout=self.config.connect_timeout_seconds,
            read_timeout=self.config.read_timeout_seconds,
            transport=transport,
        )
        super().__init__(client=client)
        self._serverless_control_http = ProviderHttpClient(
            provider_id=self.provider_id,
            base_url=self.config.serverless_api_url,
            auth=ProviderAuthConfig(auth_type="bearer", token=self.config.api_key),
            connect_timeout=self.config.connect_timeout_seconds,
            read_timeout=self.config.read_timeout_seconds,
            transport=serverless_transport,
        )
        self._serverless_execution_http = ProviderHttpClient(
            provider_id=self.provider_id,
            base_url=self.config.serverless_execution_url,
            auth=ProviderAuthConfig(auth_type="bearer", token=self.config.api_key),
            connect_timeout=self.config.connect_timeout_seconds,
            read_timeout=self.config.read_timeout_seconds,
            transport=execution_transport,
        )
        self.serverless = RunPodServerlessClient(
            provider_id=self.provider_id,
            display_name=self.display_name,
            control_http=self._serverless_control_http,
            execution_http=self._serverless_execution_http,
            execution_base_url=self.config.serverless_execution_url,
        )
        self.serverless_regions: List[str] = []
        self._serverless_profiles_cache: Optional[List[ServerlessProfile]] = None
        self._serverless_profiles_cached_at: float = 0.0

    @property
    def provider_id(self) -> str:
        return "runpod"

    @property
    def display_name(self) -> str:
        return "RunPod Cloud"

    @staticmethod
    def _map_status(desired_status: Optional[str]) -> InstanceStatusEnum:
        normalized = (desired_status or "").strip().upper()
        mapping = {
            "RUNNING": InstanceStatusEnum.RUNNING,
            "CREATED": InstanceStatusEnum.INITIALIZING,
            "RESTARTING": InstanceStatusEnum.INITIALIZING,
            "EXITED": InstanceStatusEnum.STOPPED,
            "STOPPED": InstanceStatusEnum.STOPPED,
            "PAUSED": InstanceStatusEnum.STOPPED,
            "TERMINATED": InstanceStatusEnum.TERMINATED,
            "FAILED": InstanceStatusEnum.FAILED,
        }
        return mapping.get(normalized, InstanceStatusEnum.PENDING)

    @staticmethod
    def _extract_networking(pod: Dict[str, Any]) -> tuple[Optional[str], Optional[int], Dict[int, int]]:
        runtime = pod.get("runtime") or {}
        ports = runtime.get("ports") or []
        host_ip: Optional[str] = None
        ssh_port: Optional[int] = None
        mappings: Dict[int, int] = {}
        for port in ports:
            if not isinstance(port, dict):
                continue
            priv = port.get("privatePort")
            pub = port.get("publicPort")
            ip = port.get("ip")
            if ip and (port.get("isIpPublic") or host_ip is None):
                host_ip = str(ip)
            if isinstance(priv, int) and isinstance(pub, int):
                mappings[priv] = pub
                if priv == 22:
                    ssh_port = pub
        return host_ip, ssh_port, mappings

    def _pod_to_status(self, pod: Dict[str, Any]) -> InstanceStatus:
        pod_id = str(pod.get("id") or "")
        runtime = pod.get("runtime") or {}
        gpus = runtime.get("gpus") or []
        first_gpu = gpus[0] if gpus and isinstance(gpus[0], dict) else {}

        gpu_util = (
            float(first_gpu["gpuUtilPercent"])
            if first_gpu.get("gpuUtilPercent") is not None
            else None
        )
        # Note: RunPod exposes memoryUtilPercent rather than MiB/GB allocated; never treat % as GB
        status_enum = self._map_status(pod.get("desiredStatus"))
        host_ip, ssh_port, port_mappings = self._extract_networking(pod)
        uptime = int(runtime.get("uptimeInSeconds") or pod.get("uptimeSeconds") or 0)
        gpu_display = ((pod.get("machine") or {}).get("gpuDisplayName") or "").strip()

        return InstanceStatus(
            instance_id=f"inst-{pod_id[:8]}",
            provider_instance_id=pod_id,
            provider_id=self.provider_id,
            gpu_id=canonical_gpu_id(gpu_display) if gpu_display else None,
            status=status_enum,
            uptime_seconds=uptime,
            gpu_utilization_pct=gpu_util,
            memory_used_gb=None,
            temperature_celsius=None,
            power_draw_watts=None,
            service_healthy=status_enum == InstanceStatusEnum.RUNNING,
            host_ip=host_ip,
            ssh_port=ssh_port,
            port_mappings=port_mappings,
        )

    async def _probe_api_connectivity(self) -> bool:
        data = await self.http.post_graphql("", _QUERY_VIEWER, is_mutation=False)
        return bool((data.get("myself") or {}).get("id"))

    async def _fetch_offerings(self) -> List[GpuOffering]:
        data = await self.http.post_graphql("", _QUERY_GPU_TYPES, is_mutation=False)
        gpu_types = data.get("gpuTypes") or []
        caps = self.capabilities()
        offerings: List[GpuOffering] = []

        for gpu in gpu_types:
            if not isinstance(gpu, dict):
                continue
            raw_name = str(gpu.get("displayName") or gpu.get("id") or "Unknown GPU")
            provider_gpu_id = str(gpu.get("id") or raw_name)
            vram_gb = int(gpu.get("memoryInGb") or 0)
            lowest = gpu.get("lowestPrice") or {}

            on_demand_usd = (
                gpu.get("securePrice")
                or lowest.get("uninterruptablePrice")
                or gpu.get("communityPrice")
            )
            if on_demand_usd is not None and float(on_demand_usd) > 0:
                offerings.append(
                    normalize_gpu_offering(
                        provider_id=self.provider_id,
                        provider_gpu_id=provider_gpu_id,
                        raw_name=raw_name,
                        vram_gb=vram_gb,
                        price=float(on_demand_usd),
                        currency="USD",
                        region="global",
                        pricing_type=PricingTypeEnum.ON_DEMAND,
                        available_quantity=10,
                        is_available=True,
                        capabilities=caps,
                    )
                )

            spot_usd = lowest.get("minimumBidPrice")
            if spot_usd is not None and float(spot_usd) > 0:
                offerings.append(
                    normalize_gpu_offering(
                        provider_id=self.provider_id,
                        provider_gpu_id=provider_gpu_id,
                        gpu_id=canonical_gpu_id(raw_name, suffix="spot"),
                        raw_name=f"{raw_name} (Spot)",
                        vram_gb=vram_gb,
                        price=float(spot_usd),
                        currency="USD",
                        region="global",
                        pricing_type=PricingTypeEnum.SPOT,
                        available_quantity=6,
                        is_available=True,
                        capabilities=caps,
                    )
                )

        return offerings

    async def check_availability(self, gpu_id: str, region: Optional[str] = None) -> bool:
        target = (gpu_id or "").strip().lower()
        for offer in await self.list_offerings():
            if offer.gpu_id.lower() == target or (offer.provider_gpu_id or "").lower() == target:
                if region and offer.region != region:
                    continue
                if offer.is_available and offer.available_quantity > 0:
                    return True
        return False

    async def list_instances(self) -> List[InstanceStatus]:
        data = await self.http.post_graphql("", _QUERY_MY_PODS, is_mutation=False)
        pods = (data.get("myself") or {}).get("pods") or []
        return [self._pod_to_status(pod) for pod in pods if isinstance(pod, dict) and pod.get("id")]

    async def find_instance_by_deployment(self, deployment_id: str) -> Optional[InstanceHandle]:
        target_name = f"inferxe-{deployment_id}"
        data = await self.http.post_graphql("", _QUERY_MY_PODS, is_mutation=False)
        pods = (data.get("myself") or {}).get("pods") or []
        for pod in pods:
            if not isinstance(pod, dict):
                continue
            if pod.get("name") == target_name and pod.get("id"):
                host_ip, ssh_port, port_mappings = self._extract_networking(pod)
                status_enum = self._map_status(pod.get("desiredStatus"))
                gpu_display = ((pod.get("machine") or {}).get("gpuDisplayName") or "unknown").strip()
                cost = float(pod["costPerHr"]) if pod.get("costPerHr") is not None else None
                return InstanceHandle(
                    instance_id=f"inst-{deployment_id[:8]}",
                    provider_instance_id=str(pod["id"]),
                    provider_id=self.provider_id,
                    gpu_id=canonical_gpu_id(gpu_display),
                    status=status_enum,
                    host_ip=host_ip,
                    ssh_port=ssh_port,
                    service_url=f"http://{host_ip}:8000/v1" if host_ip else None,
                    port_mappings=port_mappings,
                    created_at=datetime.now(timezone.utc),
                    hourly_price_usd=cost,
                    original_price=cost,
                    original_currency="USD" if cost is not None else None,
                )
        return None

    async def provision_instance(self, request: ProvisionRequest) -> InstanceHandle:
        if request.ssh_public_keys:
            raise ProviderError(
                "RunPod adapter does not accept raw Inferxe SSH keys directly without template env configuration.",
                provider_id=self.provider_id,
                status_code=400,
            )
        self.reject_unsupported_container(request)

        # Duplicate launch reconciliation check before issuing non-idempotent launch mutation
        existing = await self.find_instance_by_deployment(request.deployment_id)
        if existing is not None and existing.status != InstanceStatusEnum.TERMINATED:
            return existing

        spec = await self.get_gpu_spec(request.gpu_id)
        if not spec or not spec.provider_gpu_id:
            raise ProviderCapacityUnavailableError(
                f"GPU type '{request.gpu_id}' is not offered by RunPod.",
                provider_id=self.provider_id,
            )

        ports_spec = ",".join(
            f"{p.container_port}/{p.protocol}" for p in request.service_ports
        ) or "8000/http"
        env_list = [{"key": k, "value": v} for k, v in request.env_vars.items()]
        pod_name = f"inferxe-{request.deployment_id}"

        base_input: Dict[str, Any] = {
            "name": pod_name,
            "imageName": request.container_image,
            "gpuTypeId": spec.provider_gpu_id,
            "gpuCount": 1,
            "containerDiskInGb": request.container_disk_gb,
            "ports": ports_spec,
            "env": env_list,
        }
        if request.pricing_type == PricingTypeEnum.SPOT:
            spot_input = {**base_input, "bidPerGpu": spec.hourly_price_usd or spec.original_price or 0.5}
            data = await self.http.post_graphql(
                "",
                _MUTATION_DEPLOY_SPOT,
                variables={"input": spot_input},
                is_mutation=True,
            )
            pod = data.get("podRentInterruptable")
        else:
            data = await self.http.post_graphql(
                "",
                _MUTATION_DEPLOY_ON_DEMAND,
                variables={"input": {**base_input, "cloudType": "SECURE"}},
                is_mutation=True,
            )
            pod = data.get("podFindAndDeployOnDemand")

        if not isinstance(pod, dict) or not pod.get("id"):
            raise ProviderError(
                f"RunPod did not return a pod ID for {pod_name}.",
                provider_id=self.provider_id,
            )

        cost = float(pod["costPerHr"]) if pod.get("costPerHr") is not None else spec.hourly_price_usd
        return InstanceHandle(
            instance_id=f"inst-{request.deployment_id[:8]}",
            provider_instance_id=str(pod["id"]),
            provider_id=self.provider_id,
            gpu_id=request.gpu_id,
            status=self._map_status(pod.get("desiredStatus") or "CREATED"),
            created_at=datetime.now(timezone.utc),
            hourly_price_inr=spec.hourly_price_inr,
            hourly_price_usd=cost,
            original_price=cost,
            original_currency="USD" if cost is not None else None,
            conversion_status=spec.conversion_status,
            exchange_rate=spec.exchange_rate,
            exchange_rate_timestamp=spec.exchange_rate_timestamp,
        )

    async def get_instance_status(self, provider_instance_id: str) -> InstanceStatus:
        data = await self.http.post_graphql(
            "",
            _QUERY_POD_BY_ID,
            variables={"input": {"podId": provider_instance_id}},
            is_mutation=False,
        )
        pod = data.get("pod")
        if not isinstance(pod, dict) or not pod.get("id"):
            raise ProviderInstanceNotFoundError(
                f"RunPod pod '{provider_instance_id}' not found.",
                provider_id=self.provider_id,
            )
        return self._pod_to_status(pod)

    async def pause_instance(self, provider_instance_id: str) -> bool:
        await self.http.post_graphql(
            "",
            _MUTATION_STOP_POD,
            variables={"input": {"podId": provider_instance_id}},
            is_mutation=True,
        )
        return True

    async def resume_instance(self, provider_instance_id: str) -> bool:
        await self.http.post_graphql(
            "",
            _MUTATION_RESUME_POD,
            variables={"input": {"podId": provider_instance_id, "gpuCount": 1}},
            is_mutation=True,
        )
        return True

    async def terminate_instance(self, provider_instance_id: str) -> bool:
        await self.http.post_graphql(
            "",
            _MUTATION_TERMINATE_POD,
            variables={"input": {"podId": provider_instance_id}},
            is_mutation=True,
        )
        return True

    # ── Serverless GPU (REST API v2) ─────────────────────────────────────────────────────────

    def invalidate_offerings_cache(self) -> None:
        super().invalidate_offerings_cache()
        self._serverless_profiles_cache = None
        self._serverless_profiles_cached_at = 0.0

    async def list_serverless_profiles(self) -> List[ServerlessProfile]:
        now = time.monotonic()
        if (
            self._serverless_profiles_cache is not None
            and (now - self._serverless_profiles_cached_at) < self.offerings_cache_ttl_seconds
        ):
            return list(self._serverless_profiles_cache)
        profiles, regions = await self.serverless.list_profiles(capabilities=self.capabilities())
        self.serverless_regions = list(regions)
        self._serverless_profiles_cache = list(profiles)
        self._serverless_profiles_cached_at = now
        return profiles

    async def create_serverless_endpoint_remote(
        self,
        request: ServerlessEndpointCreateRequest,
        *,
        external_name: str,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await self.serverless.create_endpoint(
            request,
            external_name=external_name,
            idempotency_key=idempotency_key,
        )

    async def get_serverless_endpoint_remote(
        self,
        provider_endpoint_id: str,
        *,
        include_health: bool = True,
    ) -> Dict[str, Any]:
        return await self.serverless.get_endpoint(provider_endpoint_id, include_health=include_health)

    async def list_serverless_endpoints_remote(self) -> List[Dict[str, Any]]:
        return await self.serverless.list_endpoints()

    async def update_serverless_endpoint_remote(
        self,
        provider_endpoint_id: str,
        request: ServerlessEndpointUpdateRequest,
    ) -> Dict[str, Any]:
        return await self.serverless.update_endpoint(provider_endpoint_id, request)

    async def set_serverless_worker_bounds_remote(
        self,
        provider_endpoint_id: str,
        *,
        min_workers: int,
        max_workers: int,
    ) -> Dict[str, Any]:
        return await self.serverless.set_worker_bounds(
            provider_endpoint_id,
            min_workers=min_workers,
            max_workers=max_workers,
        )

    async def delete_serverless_endpoint_remote(self, provider_endpoint_id: str) -> bool:
        return await self.serverless.delete_endpoint(provider_endpoint_id)

    async def test_serverless_endpoint_remote(self, provider_endpoint_id: str) -> Dict[str, Any]:
        return await self.serverless.test_endpoint(provider_endpoint_id)

    async def submit_serverless_job_remote(
        self,
        provider_endpoint_id: str,
        payload: Dict[str, Any],
        *,
        sync: bool = False,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await self.serverless.submit_job(
            provider_endpoint_id,
            payload,
            sync=sync,
            idempotency_key=idempotency_key,
        )

    async def get_serverless_job_status_remote(
        self,
        provider_endpoint_id: str,
        provider_job_id: str,
    ) -> Dict[str, Any]:
        return await self.serverless.get_job_status(provider_endpoint_id, provider_job_id)

    async def cancel_serverless_job_remote(
        self,
        provider_endpoint_id: str,
        provider_job_id: str,
    ) -> Dict[str, Any]:
        return await self.serverless.cancel_job(provider_endpoint_id, provider_job_id)

    serverless_scaling_metrics: tuple[str, ...] = ("queue-depth", "concurrency")

    def normalize_serverless_endpoint_status(self, raw_status: Any, *, max_workers: int = 1):
        from providers.runpod.serverless import map_runpod_endpoint_status

        return map_runpod_endpoint_status(raw_status, max_workers=max_workers)

    def normalize_serverless_job_status(self, raw_status: Any):
        from providers.runpod.serverless import map_runpod_job_status

        return map_runpod_job_status(raw_status)

    def resolve_serverless_endpoint_url(
        self,
        remote: Dict[str, Any],
        provider_endpoint_id: str,
    ) -> Optional[str]:
        return self.serverless.resolve_endpoint_url(remote, provider_endpoint_id)

    async def get_serverless_billing_remote(
        self,
        *,
        owned_endpoints: Mapping[str, Tuple[str, str]],
        last_n: int = 30,
    ) -> Dict[str, Any]:
        return await self.serverless.get_billing_report(
            owned_endpoints=owned_endpoints,
            last_n=last_n,
        )
