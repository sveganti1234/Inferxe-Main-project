"""
RunPod Serverless REST API v2 Client & Normalization Helpers
============================================================
Implements RunPod's official REST API v2 (`https://api.runpod.io/v2` control plane
and `https://api.runpod.ai/v2` execution data plane) strictly separate from RunPod's
Dedicated Pod GraphQL integration.

Design & integrity rules:
- Reuses `ProviderHttpClient` for Bearer auth, timeouts, redaction, GET retries, and non-retried mutations.
- Never fabricates GPU profiles, prices, endpoint IDs, job results, or billing numbers.
- Exposes per-job log retrieval as unsupported (`SERVERLESS_LOGS = False`) because RunPod REST v2
  streams transient worker SSE logs rather than providing historical per-job stdout/stderr queries.
"""

from __future__ import annotations

import re
from typing import Any, Dict, List, Mapping, Optional, Tuple

from ..base import ProviderError
from ..http_client import ProviderHttpClient
from ..serverless import (
    ServerlessEndpointCreateRequest,
    ServerlessEndpointStatus,
    ServerlessEndpointUpdateRequest,
    ServerlessJobStatus,
    ServerlessProfile,
)

_SLUG_RE = re.compile(r"[^a-z0-9]+")

_ENDPOINT_STATUS_MAP: Dict[str, ServerlessEndpointStatus] = {
    "READY": ServerlessEndpointStatus.ACTIVE,
    "ACTIVE": ServerlessEndpointStatus.ACTIVE,
    "RUNNING": ServerlessEndpointStatus.ACTIVE,
    "QUEUED": ServerlessEndpointStatus.QUEUED,
    "DEPLOYING": ServerlessEndpointStatus.DEPLOYING,
    "INITIALIZING": ServerlessEndpointStatus.DEPLOYING,
    "PROVISIONING": ServerlessEndpointStatus.DEPLOYING,
    "SCALING": ServerlessEndpointStatus.SCALING,
    "PAUSED": ServerlessEndpointStatus.PAUSED,
    "IDLE": ServerlessEndpointStatus.ACTIVE,
    "DEGRADED": ServerlessEndpointStatus.DEGRADED,
    "FAILED": ServerlessEndpointStatus.FAILED,
    "ERROR": ServerlessEndpointStatus.FAILED,
    "DELETED": ServerlessEndpointStatus.DELETED,
    "TERMINATED": ServerlessEndpointStatus.DELETED,
}

_JOB_STATUS_MAP: Dict[str, ServerlessJobStatus] = {
    "IN_QUEUE": ServerlessJobStatus.QUEUED,
    "QUEUED": ServerlessJobStatus.QUEUED,
    "STARTING": ServerlessJobStatus.STARTING,
    "THROTTLED": ServerlessJobStatus.QUEUED,
    "IN_PROGRESS": ServerlessJobStatus.RUNNING,
    "RUNNING": ServerlessJobStatus.RUNNING,
    "COMPLETED": ServerlessJobStatus.COMPLETED,
    "FAILED": ServerlessJobStatus.FAILED,
    "TIMED_OUT": ServerlessJobStatus.TIMED_OUT,
    "TIMEOUT": ServerlessJobStatus.TIMED_OUT,
    "CANCELLED": ServerlessJobStatus.CANCELLED,
    "CANCELED": ServerlessJobStatus.CANCELLED,
}


def _slugify(value: str) -> str:
    return _SLUG_RE.sub("-", (value or "").strip().lower()).strip("-") or "gpu"


def _to_float(value: Any) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return num if num == num else None  # reject NaN


def _to_int(value: Any, default: int = 0) -> int:
    if value is None or isinstance(value, bool):
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def extract_pool_from_profile_id(profile_id: str) -> str:
    clean = (profile_id or "").strip()
    if "::" in clean:
        return clean.split("::", 1)[0].strip() or clean
    return clean


def map_scaling_config(metric: str, target: int) -> Dict[str, Any]:
    clean_metric = (metric or "").strip().lower()
    if clean_metric == "queue-depth":
        return {"type": "QUEUE_DELAY", "queueDelay": int(target)}
    if clean_metric == "concurrency":
        return {"type": "REQUEST_COUNT", "requestCount": int(target)}
    raise ProviderError(
        "RunPod Serverless supports 'queue-depth' (QUEUE_DELAY) or 'concurrency' (REQUEST_COUNT) autoscaling metrics.",
        provider_id="runpod",
        status_code=400,
    )


def map_runpod_endpoint_status(raw_status: Any, *, max_workers: Optional[int] = None) -> ServerlessEndpointStatus:
    if max_workers is not None and max_workers == 0:
        return ServerlessEndpointStatus.PAUSED
    norm = str(raw_status or "").strip().upper()
    return _ENDPOINT_STATUS_MAP.get(norm, ServerlessEndpointStatus.DEPLOYING if norm else ServerlessEndpointStatus.ACTIVE)


def map_runpod_job_status(raw_status: Any) -> ServerlessJobStatus:
    norm = str(raw_status or "").strip().upper()
    return _JOB_STATUS_MAP.get(norm, ServerlessJobStatus.QUEUED)


def normalize_runpod_serverless_catalog(
    raw: Any,
    *,
    provider_id: str,
    provider_name: str,
    capabilities: List[str],
) -> Tuple[List[ServerlessProfile], List[str]]:
    """Normalize `GET /v2/catalog/gpus?include=AVAILABILITY&product=SERVERLESS` into ServerlessProfile items."""
    items = raw.get("gpus") if isinstance(raw, dict) else raw
    if not isinstance(items, list):
        return [], []

    profiles: List[ServerlessProfile] = []
    regions_seen: List[str] = []
    seen_profile_ids: set[str] = set()

    for entry in items:
        if not isinstance(entry, dict):
            continue
        raw_gpu_id = str(entry.get("id") or "").strip()
        gpu_model = str(entry.get("displayName") or entry.get("name") or raw_gpu_id).strip()
        if not gpu_model:
            continue

        pool_id = str(entry.get("pool") or raw_gpu_id or gpu_model).strip()
        vram_gb = _to_int(entry.get("memory") or entry.get("memoryInGb"), default=0)

        price_block = entry.get("price") if isinstance(entry.get("price"), dict) else {}
        hourly_srv = _to_float(price_block.get("serverless"))
        if hourly_srv is not None and hourly_srv > 0:
            price_per_hour_equiv = round(hourly_srv, 4)
            price_per_second = round(hourly_srv / 3600.0, 6)
        else:
            price_per_hour_equiv = None
            price_per_second = None

        dcs = entry.get("dataCenters") or entry.get("datacenters") or []
        dc_ids: List[str] = []
        primary_dc: Optional[str] = None
        any_dc_available = False
        if isinstance(dcs, list):
            for dc in dcs:
                if isinstance(dc, dict) and dc.get("id"):
                    dc_id = str(dc["id"]).strip()
                    if dc_id and dc_id not in dc_ids:
                        dc_ids.append(dc_id)
                    if dc_id and dc_id not in regions_seen:
                        regions_seen.append(dc_id)
                    dc_avail = str(dc.get("availability") or "").strip().upper()
                    if dc_avail and dc_avail not in ("UNAVAILABLE", "NONE", "FALSE"):
                        any_dc_available = True
                        if primary_dc is None:
                            primary_dc = dc_id
                elif isinstance(dc, str) and dc.strip():
                    dc_id = dc.strip()
                    if dc_id not in dc_ids:
                        dc_ids.append(dc_id)
                    if dc_id not in regions_seen:
                        regions_seen.append(dc_id)

        top_avail = entry.get("availability")
        if isinstance(top_avail, bool):
            is_available = top_avail
        elif top_avail is not None:
            is_available = str(top_avail).strip().upper() not in ("UNAVAILABLE", "NONE", "FALSE", "0")
        else:
            is_available = any_dc_available

        region = primary_dc or (dc_ids[0] if dc_ids else "global")
        candidate_profile_id = f"{pool_id}::{_slugify(raw_gpu_id or gpu_model)}"
        if candidate_profile_id in seen_profile_ids:
            candidate_profile_id = f"{pool_id}::{_slugify(raw_gpu_id or gpu_model)}-{len(seen_profile_ids) + 1}"
        seen_profile_ids.add(candidate_profile_id)

        notes: List[str] = []
        if isinstance(top_avail, str) and top_avail.strip():
            notes.append(f"Availability: {top_avail.strip()}")
        if len(dc_ids) > 1:
            notes.append(f"Regions: {', '.join(dc_ids[:6])}" + ("..." if len(dc_ids) > 6 else ""))

        profiles.append(
            ServerlessProfile(
                profile_id=candidate_profile_id,
                gpu_model=gpu_model,
                vram_gb=vram_gb,
                provider_id=provider_id,
                provider_name=provider_name,
                region=region,
                currency="USD",
                price_per_second=price_per_second,
                price_per_hour_equiv=price_per_hour_equiv,
                available=is_available,
                availability_note=" · ".join(notes) if notes else None,
                capabilities=list(capabilities),
            )
        )

    return profiles, regions_seen


class RunPodServerlessClient:
    """Typed async RunPod Serverless v2 operations backed by shared ProviderHttpClient instances."""

    def __init__(
        self,
        *,
        provider_id: str,
        display_name: str,
        control_http: ProviderHttpClient,
        execution_http: ProviderHttpClient,
        execution_base_url: str,
    ) -> None:
        self.provider_id = provider_id
        self.display_name = display_name
        self.control_http = control_http
        self.execution_http = execution_http
        self.execution_base_url = execution_base_url.rstrip("/")

    async def list_profiles(self, *, capabilities: List[str]) -> Tuple[List[ServerlessProfile], List[str]]:
        raw = await self.control_http.get(
            "/catalog/gpus",
            params={"include": "AVAILABILITY", "product": "SERVERLESS"},
        )
        return normalize_runpod_serverless_catalog(
            raw,
            provider_id=self.provider_id,
            provider_name=self.display_name,
            capabilities=capabilities,
        )

    async def create_endpoint(
        self,
        request: ServerlessEndpointCreateRequest,
        *,
        external_name: str,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        pool_id = extract_pool_from_profile_id(request.gpu_profile_id)
        scaling = map_scaling_config(request.autoscaling.metric, request.autoscaling.target)
        body: Dict[str, Any] = {
            "name": external_name,
            "image": request.container_image,
            "type": "QUEUE",
            "gpu": {"pools": [pool_id], "count": 1},
            "workers": {
                "min": request.min_workers,
                "max": request.max_workers,
                "idleTimeout": request.autoscaling.idle_timeout_seconds,
            },
            "scaling": scaling,
            "timeout": int(request.execution_timeout_seconds) * 1000,
        }
        if request.env_vars:
            body["env"] = dict(request.env_vars)
        if request.region and request.region.strip().lower() != "global":
            body["dataCenterIds"] = [request.region.strip()]

        data = await self.control_http.post(
            "/serverless",
            json_body=body,
            idempotency_key=idempotency_key,
        )
        if not isinstance(data, dict) or not data.get("id"):
            raise ProviderError(
                "RunPod did not return a serverless endpoint ID.",
                provider_id=self.provider_id,
                status_code=502,
            )
        return data

    async def list_endpoints(self) -> List[Dict[str, Any]]:
        data = await self.control_http.get("/serverless")
        if isinstance(data, list):
            return [row for row in data if isinstance(row, dict)]
        if isinstance(data, dict):
            rows = data.get("endpoints") or data.get("data") or []
            if isinstance(rows, list):
                return [row for row in rows if isinstance(row, dict)]
        return []

    async def get_endpoint(self, provider_endpoint_id: str, *, include_health: bool = True) -> Dict[str, Any]:
        data = await self.control_http.get(f"/serverless/{provider_endpoint_id}")
        if not isinstance(data, dict) or not data.get("id"):
            raise ProviderError(
                f"RunPod returned invalid details for endpoint '{provider_endpoint_id}'.",
                provider_id=self.provider_id,
                status_code=502,
            )
        result = dict(data)
        if include_health:
            try:
                health = await self.execution_http.get(f"/{provider_endpoint_id}/health")
                if isinstance(health, dict):
                    result["_health"] = health
            except ProviderError:
                pass
        return result

    async def update_endpoint(
        self,
        provider_endpoint_id: str,
        request: ServerlessEndpointUpdateRequest,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {}
        if request.container_image is not None:
            body["image"] = request.container_image
        if request.env_vars is not None:
            body["env"] = dict(request.env_vars)

        workers: Dict[str, Any] = {}
        if request.min_workers is not None:
            workers["min"] = request.min_workers
        if request.max_workers is not None:
            workers["max"] = request.max_workers
        if request.autoscaling is not None:
            workers["idleTimeout"] = request.autoscaling.idle_timeout_seconds
            body["scaling"] = map_scaling_config(request.autoscaling.metric, request.autoscaling.target)
        if workers:
            body["workers"] = workers
        if request.execution_timeout_seconds is not None:
            body["timeout"] = int(request.execution_timeout_seconds) * 1000

        data = await self.control_http.patch(f"/serverless/{provider_endpoint_id}", json_body=body)
        if not isinstance(data, dict):
            return {"id": provider_endpoint_id}
        return data

    async def set_worker_bounds(
        self,
        provider_endpoint_id: str,
        *,
        min_workers: int,
        max_workers: int,
    ) -> Dict[str, Any]:
        data = await self.control_http.patch(
            f"/serverless/{provider_endpoint_id}",
            json_body={"workers": {"min": int(min_workers), "max": int(max_workers)}},
        )
        return data if isinstance(data, dict) else {"id": provider_endpoint_id}

    async def delete_endpoint(self, provider_endpoint_id: str) -> bool:
        await self.control_http.delete(f"/serverless/{provider_endpoint_id}")
        return True

    async def test_endpoint(self, provider_endpoint_id: str) -> Dict[str, Any]:
        health = await self.execution_http.get(f"/{provider_endpoint_id}/health")
        return health if isinstance(health, dict) else {"status": "ok"}

    async def submit_job(
        self,
        provider_endpoint_id: str,
        payload: Dict[str, Any],
        *,
        sync: bool = False,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        route = "runsync" if sync else "run"
        body = payload if "input" in payload and len(payload) == 1 else {"input": payload}
        data = await self.execution_http.post(
            f"/{provider_endpoint_id}/{route}",
            json_body=body,
            idempotency_key=idempotency_key,
        )
        if not isinstance(data, dict) or not data.get("id"):
            raise ProviderError(
                "RunPod did not return a job ID on submission.",
                provider_id=self.provider_id,
                status_code=502,
            )
        return data

    async def get_job_status(self, provider_endpoint_id: str, provider_job_id: str) -> Dict[str, Any]:
        data = await self.execution_http.get(f"/{provider_endpoint_id}/status/{provider_job_id}")
        if not isinstance(data, dict):
            raise ProviderError("RunPod returned an invalid job status payload.", provider_id=self.provider_id, status_code=502)
        return data

    async def cancel_job(self, provider_endpoint_id: str, provider_job_id: str) -> Dict[str, Any]:
        data = await self.execution_http.post(f"/{provider_endpoint_id}/cancel/{provider_job_id}")
        return data if isinstance(data, dict) else {"id": provider_job_id, "status": "CANCELLED"}

    async def get_billing_report(
        self,
        *,
        owned_endpoints: Mapping[str, Tuple[str, str]],
        last_n: int = 30,
    ) -> Dict[str, Any]:
        """Fetch RunPod `/v2/billing/serverless` filtered strictly to `owned_endpoints` ({provider_ep_id: (id, name)})."""
        if not owned_endpoints:
            return {
                "gpu_consumption_seconds": 0.0,
                "execution_duration_seconds": 0.0,
                "worker_hours": 0.0,
                "storage_charge": None,
                "network_charge": None,
                "currency": "USD",
                "endpoint_usage": [],
                "billing_history": [],
            }

        data = await self.control_http.get(
            "/billing/serverless",
            params={"bucketSize": "day", "lastN": max(1, min(int(last_n), 90))},
        )
        records = data.get("records") if isinstance(data, dict) else (data if isinstance(data, list) else [])
        if not isinstance(records, list):
            records = []

        total_gpu_sec = 0.0
        total_exec_sec = 0.0
        total_worker_hours = 0.0
        total_disk_amt: Optional[float] = None
        total_network_amt: Optional[float] = None

        per_ep: Dict[str, Dict[str, Any]] = {}
        billing_history: List[Dict[str, Any]] = []

        for idx, rec in enumerate(records):
            if not isinstance(rec, dict):
                continue
            rp_ep_id = str(rec.get("serverlessId") or rec.get("endpointId") or rec.get("id") or "").strip()
            if not rp_ep_id or rp_ep_id not in owned_endpoints:
                continue

            inferxe_id, ep_name = owned_endpoints[rp_ep_id]
            gpu_sec = _to_float(rec.get("gpuSeconds") or rec.get("gpuTimeSeconds")) or 0.0
            exec_sec = _to_float(rec.get("executionTimeSeconds"))
            if exec_sec is None:
                exec_ms = _to_float(rec.get("executionTime"))
                exec_sec = (exec_ms / 1000.0) if exec_ms is not None else gpu_sec
            wh = _to_float(rec.get("workerHours"))
            if wh is None and gpu_sec > 0:
                wh = gpu_sec / 3600.0
            wh_val = wh or 0.0

            disk_amt = _to_float(rec.get("diskAmount"))
            net_amt = _to_float(rec.get("networkAmount"))
            tot_amt = _to_float(rec.get("totalAmount") if rec.get("totalAmount") is not None else rec.get("gpuAmount"))

            total_gpu_sec += gpu_sec
            total_exec_sec += exec_sec
            total_worker_hours += wh_val
            if disk_amt is not None:
                total_disk_amt = round((total_disk_amt or 0.0) + disk_amt, 4)
            if net_amt is not None:
                total_network_amt = round((total_network_amt or 0.0) + net_amt, 4)

            bucket = per_ep.setdefault(
                inferxe_id,
                {
                    "endpoint_id": inferxe_id,
                    "endpoint_name": ep_name,
                    "gpu_consumption_seconds": 0.0,
                    "execution_duration_seconds": 0.0,
                    "worker_hours": 0.0,
                    "requests": 0,
                    "cost": None,
                    "currency": "USD",
                },
            )
            bucket["gpu_consumption_seconds"] = round(bucket["gpu_consumption_seconds"] + gpu_sec, 3)
            bucket["execution_duration_seconds"] = round(bucket["execution_duration_seconds"] + exec_sec, 3)
            bucket["worker_hours"] = round(bucket["worker_hours"] + wh_val, 4)
            req_cnt = _to_int(rec.get("requests") or rec.get("requestCount"), default=0)
            bucket["requests"] += req_cnt
            if tot_amt is not None:
                bucket["cost"] = round((bucket["cost"] or 0.0) + tot_amt, 4)

            start_t = str(rec.get("startTime") or "")
            end_t = str(rec.get("endTime") or start_t)
            if tot_amt is not None:
                billing_history.append(
                    {
                        "id": f"rp-{rp_ep_id}-{start_t or idx}",
                        "period_label": f"{start_t[:10]} -> {end_t[:10]}" if start_t else "RunPod period",
                        "endpoint_name": ep_name,
                        "description": f"RunPod Serverless compute/storage ({rp_ep_id})",
                        "amount": round(tot_amt, 4),
                        "currency": "USD",
                        "recorded_at": end_t or start_t,
                    }
                )

        return {
            "gpu_consumption_seconds": round(total_gpu_sec, 3),
            "execution_duration_seconds": round(total_exec_sec, 3),
            "worker_hours": round(total_worker_hours, 4),
            "storage_charge": total_disk_amt,
            "network_charge": total_network_amt,
            "currency": "USD",
            "endpoint_usage": list(per_ep.values()),
            "billing_history": billing_history,
        }

    def resolve_endpoint_url(self, data: Mapping[str, Any], provider_endpoint_id: str) -> str:
        urls = data.get("requestUrls")
        if isinstance(urls, Mapping):
            run_url = urls.get("run")
            if isinstance(run_url, str) and run_url.strip():
                return run_url.strip()
        if isinstance(data.get("endpointUrl"), str) and data["endpointUrl"].strip():
            return str(data["endpointUrl"]).strip()
        return f"{self.execution_base_url}/{provider_endpoint_id}/run"
