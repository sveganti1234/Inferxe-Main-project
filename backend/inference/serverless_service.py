"""
serverless_service.py
=====================
Customer-isolated orchestration layer for Serverless GPU operations:
- Provider capability and verified profile discovery
- Endpoint create/list/get/update/pause/resume/test/delete backed by durable persistence
- Job submission, live status polling, and cancellation
- Provider-reported usage aggregation scoped strictly to customer-owned endpoints
"""

from __future__ import annotations

import inspect
import logging
import re
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from providers.base import (
    BaseGpuProvider,
    ProviderError,
    ProviderInstanceNotFoundError,
    ProviderUnsupportedOperationError,
)
from providers.capabilities import ProviderCapability
from providers.registry import ProviderRegistry, _is_production_env, get_registry
from providers.serverless import (
    ServerlessAutoscalingConfig,
    ServerlessEndpointCreateRequest,
    ServerlessEndpointEvent,
    ServerlessEndpointRecord,
    ServerlessEndpointStatus,
    ServerlessEndpointUpdateRequest,
    ServerlessJobRecord,
    ServerlessJobStatus,
    ServerlessJobSubmitRequest,
    extract_serverless_worker_and_request_counts,
    inspect_serverless_providers,
    normalize_serverless_endpoint_status,
    normalize_serverless_job_status,
)

from inference.supabase_serverless import (
    ServerlessConflictError,
    ServerlessStoreError,
    get_serverless_repository,
)

logger = logging.getLogger("inferxe.serverless_service")

_TERMINAL_JOB_STATUSES = frozenset({
    ServerlessJobStatus.COMPLETED.value,
    ServerlessJobStatus.FAILED.value,
    ServerlessJobStatus.TIMED_OUT.value,
    ServerlessJobStatus.CANCELLED.value,
})
_NON_ID_RE = re.compile(r"[^a-z0-9-]+")


class ServerlessNotFoundError(Exception):
    """Raised when an endpoint or job is missing or not owned by the caller."""


class ServerlessRequestError(Exception):
    """Raised on invalid customer serverless input or unsupported profile/region."""


class ServerlessStateError(Exception):
    """Raised when an operation is disallowed in the resource's current state."""


async def _maybe_await(value: Any) -> Any:
    if inspect.isawaitable(value):
        return await value
    return value


def _parse_dt(value: Any) -> datetime:
    if isinstance(value, datetime):
        return value
    if isinstance(value, str) and value.strip():
        try:
            return datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        except ValueError:
            pass
    return datetime.now(timezone.utc)


def _to_int_or(value: Any, default: int) -> int:
    if value is None or isinstance(value, bool):
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _to_float_or_none(value: Any) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return num if num == num else None


def _actions_for_provider(provider: Optional[BaseGpuProvider], status: ServerlessEndpointStatus) -> List[str]:
    if provider is None:
        return []
    actions: List[str] = []
    if provider.supports_capability(ProviderCapability.SERVERLESS_TEST_ENDPOINT) and status != ServerlessEndpointStatus.PAUSED:
        actions.append("test")
    if provider.supports_capability(ProviderCapability.SERVERLESS_SUBMIT_JOB) and status not in (
        ServerlessEndpointStatus.PAUSED,
        ServerlessEndpointStatus.FAILED,
        ServerlessEndpointStatus.DELETED,
    ):
        actions.append("submit_job")
    if provider.supports_capability(ProviderCapability.SERVERLESS_UPDATE_ENDPOINT):
        actions.append("update")
    if provider.supports_capability(ProviderCapability.SERVERLESS_PAUSE_RESUME_ENDPOINT):
        actions.append("resume" if status == ServerlessEndpointStatus.PAUSED else "pause")
    if provider.supports_capability(ProviderCapability.SERVERLESS_DELETE_ENDPOINT):
        actions.append("delete")
    return actions


def _row_to_endpoint_record(
    row: Dict[str, Any],
    provider: Optional[BaseGpuProvider],
    events: Optional[List[Dict[str, Any]]] = None,
) -> ServerlessEndpointRecord:
    auto_raw = row.get("autoscaling") if isinstance(row.get("autoscaling"), dict) else {}
    try:
        autoscaling = ServerlessAutoscalingConfig(**auto_raw)
    except Exception:
        autoscaling = ServerlessAutoscalingConfig()

    try:
        ep_status = ServerlessEndpointStatus(str(row.get("status") or "deploying"))
    except ValueError:
        ep_status = ServerlessEndpointStatus.DEPLOYING

    env_keys = row.get("env_var_keys")
    if not isinstance(env_keys, list):
        env_keys = []

    parsed_events: List[ServerlessEndpointEvent] = []
    for ev in events or []:
        if not isinstance(ev, dict):
            continue
        parsed_events.append(
            ServerlessEndpointEvent(
                id=str(ev.get("id") or uuid.uuid4()),
                event_type=str(ev.get("event_type") or "info"),
                message=str(ev.get("message") or ""),
                created_at=_parse_dt(ev.get("created_at")),
            )
        )

    return ServerlessEndpointRecord(
        id=str(row["id"]),
        provider_endpoint_id=row.get("provider_endpoint_id"),
        name=str(row["name"]),
        provider_id=str(row["provider_id"]),
        provider_name=str(row.get("provider_name") or row["provider_id"]),
        region=str(row["region"]),
        gpu_profile_id=str(row["gpu_profile_id"]),
        gpu_model=str(row.get("gpu_model") or row["gpu_profile_id"]),
        endpoint_url=row.get("endpoint_url"),
        status=ep_status,
        active_workers=_to_int_or(row.get("active_workers"), 0),
        min_workers=_to_int_or(row.get("min_workers"), 0),
        max_workers=_to_int_or(row.get("max_workers"), 1),
        request_count=_to_int_or(row.get("request_count"), 0),
        created_at=_parse_dt(row.get("created_at")),
        container_image=str(row["container_image"]),
        workload_config=row.get("workload_config"),
        env_var_keys=[str(k) for k in env_keys],
        autoscaling=autoscaling,
        execution_timeout_seconds=_to_int_or(row.get("execution_timeout_seconds"), 300),
        supported_actions=_actions_for_provider(provider, ep_status),
        recent_events=parsed_events,
    )


def _row_to_job_record(
    row: Dict[str, Any],
    provider: Optional[BaseGpuProvider],
) -> ServerlessJobRecord:
    try:
        job_status = ServerlessJobStatus(str(row.get("status") or "Queued"))
    except ValueError:
        job_status = ServerlessJobStatus.QUEUED

    return ServerlessJobRecord(
        job_id=str(row.get("provider_job_id") or row["id"]),
        provider_job_id=row.get("provider_job_id"),
        endpoint_id=str(row["endpoint_id"]),
        endpoint_name=str(row.get("endpoint_name") or ""),
        provider_id=row.get("provider_id"),
        submitted_at=_parse_dt(row.get("submitted_at")),
        duration_seconds=_to_float_or_none(row.get("duration_seconds")),
        status=job_status,
        result=row.get("result"),
        error=row.get("error"),
        logs_supported=bool(provider and provider.supports_capability(ProviderCapability.SERVERLESS_LOGS)),
    )


def _extract_worker_and_request_counts(
    provider: Optional[BaseGpuProvider],
    remote: Dict[str, Any],
    fallback_active: int = 0,
    fallback_reqs: int = 0,
) -> Tuple[int, int]:
    if provider is not None:
        return provider.extract_serverless_worker_and_request_counts(
            remote,
            fallback_active=fallback_active,
            fallback_reqs=fallback_reqs,
        )
    return extract_serverless_worker_and_request_counts(
        remote,
        fallback_active=fallback_active,
        fallback_reqs=fallback_reqs,
    )


def _normalize_endpoint_status(
    provider: Optional[BaseGpuProvider],
    raw_status: Any,
    *,
    max_workers: int = 1,
) -> ServerlessEndpointStatus:
    if provider is not None:
        return provider.normalize_serverless_endpoint_status(raw_status, max_workers=max_workers)
    return normalize_serverless_endpoint_status(raw_status, max_workers=max_workers)


def _normalize_job_status(
    provider: Optional[BaseGpuProvider],
    raw_status: Any,
) -> ServerlessJobStatus:
    if provider is not None:
        return provider.normalize_serverless_job_status(raw_status)
    return normalize_serverless_job_status(raw_status)


def _resolve_endpoint_url(
    provider: Optional[BaseGpuProvider],
    remote: Dict[str, Any],
    provider_endpoint_id: str,
) -> Optional[str]:
    if provider is not None:
        return provider.resolve_serverless_endpoint_url(remote, provider_endpoint_id)
    if isinstance(remote, dict):
        url = remote.get("endpoint_url") or remote.get("url")
        return str(url) if url else None
    return None


def _make_external_name(user_id: str, name: str) -> str:
    clean_user = _NON_ID_RE.sub("", (user_id or "usr").lower())[:8] or "usr"
    clean_name = _NON_ID_RE.sub("-", (name or "ep").lower()).strip("-") or "ep"
    return f"inf-{clean_user}-{clean_name}"[:63].rstrip("-")


class ServerlessService:
    """Orchestrates capability-gated Serverless GPU APIs with durable tenant isolation."""

    def __init__(
        self,
        *,
        repo: Optional[Any] = None,
        registry: Optional[ProviderRegistry] = None,
    ) -> None:
        self.repo = repo if repo is not None else get_serverless_repository()
        self.registry = registry if registry is not None else get_registry()

    def _require_provider(
        self,
        provider_id: str,
        capability: ProviderCapability,
        operation: str,
    ) -> BaseGpuProvider:
        try:
            provider = self.registry.get(provider_id)
            status_info = self.registry.get_provider_status(provider_id)
        except ProviderError as err:
            raise ServerlessNotFoundError(err.message) from err
        if not status_info.enabled or not status_info.configured:
            raise ProviderError(
                f"Provider '{provider.display_name}' is not enabled or configured for serverless requests.",
                provider_id=provider.provider_id,
                status_code=503,
            )
        if _is_production_env() and getattr(provider, "is_mock", False):
            raise ProviderUnsupportedOperationError(
                operation=operation,
                provider_id=provider.provider_id,
                message="Mock serverless provider is blocked in production environments.",
                capability=capability.value,
            )
        provider.require_capability(capability, operation=operation)
        return provider

    def _safe_provider(self, provider_id: str) -> Optional[BaseGpuProvider]:
        try:
            provider = self.registry.get(provider_id)
        except ProviderError:
            return None
        if _is_production_env() and getattr(provider, "is_mock", False):
            return None
        return provider

    async def get_capabilities(self) -> Dict[str, Any]:
        providers = inspect_serverless_providers(self.registry)
        supported_providers = [p for p in providers if p.supports_serverless and p.enabled and p.configured]

        profiles: List[Dict[str, Any]] = []
        provider_regions_map: Dict[str, List[str]] = {}
        catalog_warnings: List[str] = []

        for p_view in supported_providers:
            provider = self._safe_provider(p_view.provider_id)
            if provider is None or not provider.supports_capability(ProviderCapability.SERVERLESS_PROFILES):
                continue
            loader = getattr(provider, "list_serverless_profiles", None)
            if not callable(loader):
                continue
            try:
                loaded = await _maybe_await(loader())
            except ProviderError as err:
                logger.warning("Failed to load serverless profiles from %s: %s", p_view.provider_id, err.message)
                catalog_warnings.append(f"{p_view.display_name}: {err.message}")
                continue
            regions: List[str] = list(getattr(provider, "serverless_regions", []) or [])
            for item in loaded or []:
                dumped = item.model_dump(mode="json") if hasattr(item, "model_dump") else dict(item)
                profiles.append(dumped)
                reg = str(dumped.get("region") or "").strip()
                if reg and reg not in regions:
                    regions.append(reg)
            provider_regions_map[p_view.provider_id] = regions

        for view_list in (providers, supported_providers):
            for p_view in view_list:
                if p_view.provider_id in provider_regions_map:
                    p_view.regions = provider_regions_map[p_view.provider_id]

        res: Dict[str, Any] = {
            "success": True,
            "backend_integrated": len(supported_providers) > 0,
            "supported_providers": [p.model_dump(mode="json") for p in supported_providers],
            "providers": [p.model_dump(mode="json") for p in providers],
            "profiles": profiles,
        }
        if catalog_warnings:
            res["warnings"] = catalog_warnings
        return res

    async def list_endpoints(self, user_id: str) -> Dict[str, Any]:
        providers = [
            p
            for p in inspect_serverless_providers(self.registry)
            if p.supports_serverless and p.enabled and p.configured
        ]
        endpoints: List[Dict[str, Any]] = []
        seen_remote_providers: set[str] = set()

        for p_view in providers:
            provider = self._safe_provider(p_view.provider_id)
            if provider is None or not provider.supports_capability(ProviderCapability.SERVERLESS_ENDPOINTS):
                continue
            direct_loader = getattr(provider, "list_serverless_endpoints", None)
            if callable(direct_loader):
                # Backward-compatible hook for in-memory contract mock providers
                rows = await _maybe_await(direct_loader(user_id=user_id))
                for row in rows or []:
                    endpoints.append(row.model_dump(mode="json") if hasattr(row, "model_dump") else dict(row))
            elif callable(getattr(provider, "create_serverless_endpoint_remote", None)):
                seen_remote_providers.add(p_view.provider_id)

        if seen_remote_providers:
            db_rows = self.repo.list_endpoints(user_id, include_deleted=False)
            remote_index_by_provider: Dict[str, Dict[str, Dict[str, Any]]] = {}
            for pid in seen_remote_providers:
                provider = self._safe_provider(pid)
                remote_lister = getattr(provider, "list_serverless_endpoints_remote", None) if provider else None
                if callable(remote_lister) and any(r.get("provider_id") == pid for r in db_rows):
                    try:
                        remote_list = await _maybe_await(remote_lister())
                        remote_index_by_provider[pid] = {
                            str(item["id"]): item
                            for item in (remote_list or [])
                            if isinstance(item, dict) and item.get("id")
                        }
                    except ProviderError as err:
                        logger.warning("Best-effort endpoint sync skipped for %s: %s", pid, err.message)

            for row in db_rows:
                provider = self._safe_provider(row["provider_id"])
                rp_id = row.get("provider_endpoint_id")
                remote = remote_index_by_provider.get(row["provider_id"], {}).get(str(rp_id or ""))
                if remote:
                    w_cfg = remote.get("workers") if isinstance(remote.get("workers"), dict) else {}
                    max_w = _to_int_or(w_cfg.get("max"), _to_int_or(row.get("max_workers"), 1))
                    synced_status = _normalize_endpoint_status(provider, remote.get("status"), max_workers=max_w)
                    # Preserve local 'paused' status when upstream reports max=0
                    new_status_str = "paused" if row.get("status") == "paused" and max_w == 0 else synced_status.value
                    ep_url = _resolve_endpoint_url(provider, remote, str(rp_id)) or row.get("endpoint_url")
                    if new_status_str != row.get("status") or (ep_url and ep_url != row.get("endpoint_url")):
                        updated = self.repo.update_endpoint(
                            user_id,
                            row["id"],
                            {
                                "status": new_status_str,
                                "endpoint_url": ep_url or row.get("endpoint_url"),
                                "last_status_sync_at": datetime.now(timezone.utc).isoformat(),
                            },
                        )
                        if updated:
                            row = updated
                events = self.repo.list_events(user_id, row["id"], limit=10)
                endpoints.append(_row_to_endpoint_record(row, provider, events).model_dump(mode="json"))

        return {
            "success": True,
            "backend_integrated": len(providers) > 0,
            "supported_providers": [p.provider_id for p in providers],
            "endpoints": endpoints,
        }

    async def get_endpoint(self, user_id: str, endpoint_id: str) -> Dict[str, Any]:
        row = self.repo.get_endpoint(user_id, endpoint_id)
        if row is None:
            raise ServerlessNotFoundError("Serverless endpoint not found.")
        provider = self._safe_provider(row["provider_id"])
        rp_id = row.get("provider_endpoint_id")
        if provider and rp_id and callable(getattr(provider, "get_serverless_endpoint_remote", None)):
            try:
                remote = await _maybe_await(provider.get_serverless_endpoint_remote(str(rp_id), include_health=True))
                w_cfg = remote.get("workers") if isinstance(remote.get("workers"), dict) else {}
                max_w = _to_int_or(w_cfg.get("max"), _to_int_or(row.get("max_workers"), 1))
                synced_status = _normalize_endpoint_status(provider, remote.get("status"), max_workers=max_w).value
                if row.get("status") == "paused" and max_w == 0:
                    synced_status = "paused"
                active_w, req_cnt = _extract_worker_and_request_counts(
                    provider,
                    remote,
                    fallback_active=_to_int_or(row.get("active_workers"), 0),
                    fallback_reqs=_to_int_or(row.get("request_count"), 0),
                )
                ep_url = _resolve_endpoint_url(provider, remote, str(rp_id)) or row.get("endpoint_url")
                updated = self.repo.update_endpoint(
                    user_id,
                    row["id"],
                    {
                        "status": synced_status,
                        "endpoint_url": ep_url or row.get("endpoint_url"),
                        "active_workers": active_w,
                        "request_count": req_cnt,
                        "last_status_sync_at": datetime.now(timezone.utc).isoformat(),
                    },
                )
                if updated:
                    row = updated
            except ProviderError as err:
                logger.warning("Could not refresh endpoint %s from provider: %s", endpoint_id, err.message)

        events = self.repo.list_events(user_id, row["id"], limit=25)
        return _row_to_endpoint_record(row, provider, events).model_dump(mode="json")

    async def create_endpoint(self, user_id: str, request: ServerlessEndpointCreateRequest) -> Dict[str, Any]:
        provider = self._require_provider(
            request.provider_id,
            ProviderCapability.SERVERLESS_CREATE_ENDPOINT,
            "create_serverless_endpoint",
        )
        remote_creator = getattr(provider, "create_serverless_endpoint_remote", None)
        if not callable(remote_creator):
            direct_creator = getattr(provider, "create_serverless_endpoint", None)
            if not callable(direct_creator):
                raise ProviderUnsupportedOperationError(
                    operation="create_serverless_endpoint",
                    provider_id=request.provider_id,
                    capability=ProviderCapability.SERVERLESS_CREATE_ENDPOINT.value,
                )
            created = await _maybe_await(direct_creator(user_id=user_id, request=request))
            return created.model_dump(mode="json") if hasattr(created, "model_dump") else created

        if request.idempotency_key:
            existing = self.repo.get_endpoint_by_idempotency_key(user_id, request.idempotency_key)
            if existing is not None:
                if existing.get("provider_endpoint_id") and existing.get("status") != "failed":
                    events = self.repo.list_events(user_id, existing["id"], limit=10)
                    return _row_to_endpoint_record(existing, provider, events).model_dump(mode="json")
                raise ServerlessRequestError(
                    "This idempotency key already belongs to an unsuccessful or incomplete endpoint request."
                )

        # Verify profile strictly against provider's live serverless catalog
        verified_profiles = await _maybe_await(provider.list_serverless_profiles())
        matched_profile = next(
            (p for p in verified_profiles if p.profile_id == request.gpu_profile_id),
            None,
        )
        if matched_profile is None:
            raise ServerlessRequestError(
                f"GPU profile '{request.gpu_profile_id}' is not a verified serverless profile on {provider.display_name}."
            )
        if not matched_profile.available:
            raise ServerlessRequestError(
                f"GPU profile '{matched_profile.gpu_model}' is currently unavailable for serverless deployment."
            )

        known_regions = set(getattr(provider, "serverless_regions", []) or [])
        if matched_profile.region:
            known_regions.add(matched_profile.region)
        clean_region = request.region.strip()
        if clean_region.lower() != "global" and known_regions and clean_region not in known_regions:
            raise ServerlessRequestError(
                f"Region '{clean_region}' is not offered for serverless deployment on {provider.display_name}."
            )

        ep_row_id = str(uuid.uuid4())
        now_iso = datetime.now(timezone.utc).isoformat()
        try:
            row = self.repo.create_endpoint(
                {
                    "id": ep_row_id,
                    "user_id": user_id,
                    "name": request.name.strip(),
                    "provider_id": provider.provider_id,
                    "provider_name": provider.display_name,
                    "provider_endpoint_id": None,
                    "region": clean_region,
                    "gpu_profile_id": matched_profile.profile_id,
                    "gpu_model": matched_profile.gpu_model,
                    "endpoint_url": None,
                    "status": ServerlessEndpointStatus.DEPLOYING.value,
                    "active_workers": 0,
                    "min_workers": request.min_workers,
                    "max_workers": request.max_workers,
                    "saved_min_workers": request.min_workers,
                    "saved_max_workers": request.max_workers,
                    "request_count": 0,
                    "container_image": request.container_image,
                    "workload_config": request.workload_config,
                    "env_var_keys": sorted(request.env_vars.keys()),
                    "autoscaling": request.autoscaling.model_dump(),
                    "execution_timeout_seconds": request.execution_timeout_seconds,
                    "idempotency_key": request.idempotency_key,
                    "created_at": now_iso,
                    "updated_at": now_iso,
                }
            )
        except ServerlessConflictError:
            if request.idempotency_key:
                existing = self.repo.get_endpoint_by_idempotency_key(user_id, request.idempotency_key)
                if existing and existing.get("provider_endpoint_id"):
                    events = self.repo.list_events(user_id, existing["id"], limit=10)
                    return _row_to_endpoint_record(existing, provider, events).model_dump(mode="json")
            raise

        external_name = _make_external_name(user_id, request.name)
        try:
            remote = await _maybe_await(
                remote_creator(
                    request,
                    external_name=external_name,
                    idempotency_key=request.idempotency_key,
                )
            )
        except ProviderError as err:
            self.repo.update_endpoint(
                user_id,
                row["id"],
                {
                    "status": ServerlessEndpointStatus.FAILED.value,
                    "error_message": err.message[:400],
                    "last_status_sync_at": datetime.now(timezone.utc).isoformat(),
                },
            )
            self.repo.record_event(user_id, row["id"], "failed", f"Provider rejected endpoint creation: {err.message[:250]}")
            raise

        rp_id = str(remote["id"])
        ep_url = _resolve_endpoint_url(provider, remote, rp_id)
        status_enum = _normalize_endpoint_status(provider, remote.get("status"), max_workers=request.max_workers)
        updated = self.repo.update_endpoint(
            user_id,
            row["id"],
            {
                "provider_endpoint_id": rp_id,
                "endpoint_url": ep_url,
                "status": status_enum.value,
                "last_status_sync_at": datetime.now(timezone.utc).isoformat(),
            },
        )
        saved_row = updated or row
        ev = self.repo.record_event(
            user_id,
            saved_row["id"],
            "created",
            f"Serverless endpoint confirmed by {provider.display_name} ({rp_id}).",
        )
        return _row_to_endpoint_record(saved_row, provider, [ev] if ev else []).model_dump(mode="json")

    async def update_endpoint(
        self,
        user_id: str,
        endpoint_id: str,
        provider_id: str,
        request: ServerlessEndpointUpdateRequest,
    ) -> Dict[str, Any]:
        provider = self._require_provider(
            provider_id,
            ProviderCapability.SERVERLESS_UPDATE_ENDPOINT,
            "update_serverless_endpoint",
        )
        row = self.repo.get_endpoint(user_id, endpoint_id)
        if row is None or row["provider_id"] != provider_id:
            raise ServerlessNotFoundError("Serverless endpoint not found.")
        updater = getattr(provider, "update_serverless_endpoint_remote", None)
        if not callable(updater) or not row.get("provider_endpoint_id"):
            raise ProviderUnsupportedOperationError(
                operation="update_serverless_endpoint",
                provider_id=provider_id,
                capability=ProviderCapability.SERVERLESS_UPDATE_ENDPOINT.value,
            )

        effective_min = request.min_workers if request.min_workers is not None else _to_int_or(row.get("min_workers"), 0)
        effective_max = request.max_workers if request.max_workers is not None else _to_int_or(row.get("max_workers"), 1)
        if effective_max < effective_min:
            raise ServerlessRequestError("max_workers must be greater than or equal to min_workers.")

        remote = await _maybe_await(updater(str(row["provider_endpoint_id"]), request))
        fields: Dict[str, Any] = {
            "last_status_sync_at": datetime.now(timezone.utc).isoformat(),
        }
        if request.container_image is not None:
            fields["container_image"] = request.container_image
        if request.workload_config is not None:
            fields["workload_config"] = request.workload_config
        if request.env_vars is not None:
            existing_keys = {str(k) for k in (row.get("env_var_keys") or []) if k}
            fields["env_var_keys"] = sorted(existing_keys | {str(k) for k in request.env_vars.keys() if k})
        if request.min_workers is not None:
            fields["min_workers"] = request.min_workers
            fields["saved_min_workers"] = request.min_workers
        if request.max_workers is not None:
            fields["max_workers"] = request.max_workers
            fields["saved_max_workers"] = request.max_workers
        if request.autoscaling is not None:
            fields["autoscaling"] = request.autoscaling.model_dump()
        if request.execution_timeout_seconds is not None:
            fields["execution_timeout_seconds"] = request.execution_timeout_seconds
        if isinstance(remote, dict) and remote.get("status"):
            fields["status"] = _normalize_endpoint_status(provider, remote.get("status"), max_workers=effective_max).value

        updated = self.repo.update_endpoint(user_id, row["id"], fields) or row
        self.repo.record_event(user_id, row["id"], "updated", "Updated serverless endpoint configuration.")
        events = self.repo.list_events(user_id, row["id"], limit=25)
        return _row_to_endpoint_record(updated, provider, events).model_dump(mode="json")

    async def run_endpoint_action(
        self,
        user_id: str,
        endpoint_id: str,
        provider_id: str,
        action: str,
    ) -> Dict[str, Any]:
        cap = (
            ProviderCapability.SERVERLESS_TEST_ENDPOINT
            if action == "test"
            else ProviderCapability.SERVERLESS_PAUSE_RESUME_ENDPOINT
        )
        op = f"{action}_serverless_endpoint"
        provider = self._require_provider(provider_id, cap, op)
        row = self.repo.get_endpoint(user_id, endpoint_id)
        if row is None or row["provider_id"] != provider_id:
            raise ServerlessNotFoundError("Serverless endpoint not found.")
        rp_id = row.get("provider_endpoint_id")
        if not rp_id:
            raise ServerlessStateError("Endpoint has no confirmed provider endpoint ID.")

        if action == "test":
            tester = getattr(provider, "test_serverless_endpoint_remote", None)
            if not callable(tester):
                raise ProviderUnsupportedOperationError(operation=op, provider_id=provider_id, capability=cap.value)
            health = await _maybe_await(tester(str(rp_id)))
            active_w, req_cnt = _extract_worker_and_request_counts(
                provider,
                {"_health": health},
                fallback_active=_to_int_or(row.get("active_workers"), 0),
                fallback_reqs=_to_int_or(row.get("request_count"), 0),
            )
            self.repo.update_endpoint(
                user_id,
                row["id"],
                {
                    "active_workers": active_w,
                    "request_count": req_cnt,
                    "last_status_sync_at": datetime.now(timezone.utc).isoformat(),
                },
            )
            self.repo.record_event(user_id, row["id"], "tested", "Endpoint readiness probe succeeded.")
            return {"endpoint_id": row["id"], "provider_endpoint_id": rp_id, "health": health}

        setter = getattr(provider, "set_serverless_worker_bounds_remote", None)
        if not callable(setter):
            raise ProviderUnsupportedOperationError(operation=op, provider_id=provider_id, capability=cap.value)

        if action == "pause":
            saved_min = _to_int_or(row.get("saved_min_workers"), _to_int_or(row.get("min_workers"), 0))
            saved_max = _to_int_or(row.get("saved_max_workers"), _to_int_or(row.get("max_workers"), 1))
            if row.get("status") != "paused":
                saved_min = _to_int_or(row.get("min_workers"), 0)
                saved_max = max(1, _to_int_or(row.get("max_workers"), 1))
            await _maybe_await(setter(str(rp_id), min_workers=0, max_workers=0))
            updated = self.repo.update_endpoint(
                user_id,
                row["id"],
                {
                    "status": ServerlessEndpointStatus.PAUSED.value,
                    "active_workers": 0,
                    "saved_min_workers": saved_min,
                    "saved_max_workers": saved_max,
                    "last_status_sync_at": datetime.now(timezone.utc).isoformat(),
                },
            ) or row
            self.repo.record_event(user_id, row["id"], "paused", "Endpoint scaled workers to 0 (paused).")
            return {"endpoint_id": row["id"], "status": updated["status"]}

        # resume
        target_min = _to_int_or(row.get("saved_min_workers"), _to_int_or(row.get("min_workers"), 0))
        target_max = max(1, _to_int_or(row.get("saved_max_workers"), _to_int_or(row.get("max_workers"), 1)))
        await _maybe_await(setter(str(rp_id), min_workers=target_min, max_workers=target_max))
        updated = self.repo.update_endpoint(
            user_id,
            row["id"],
            {
                "status": ServerlessEndpointStatus.ACTIVE.value,
                "min_workers": target_min,
                "max_workers": target_max,
                "last_status_sync_at": datetime.now(timezone.utc).isoformat(),
            },
        ) or row
        self.repo.record_event(
            user_id,
            row["id"],
            "resumed",
            f"Endpoint resumed with worker bounds {target_min}–{target_max}.",
        )
        return {"endpoint_id": row["id"], "status": updated["status"]}

    async def delete_endpoint(self, user_id: str, endpoint_id: str, provider_id: str) -> None:
        provider = self._require_provider(
            provider_id,
            ProviderCapability.SERVERLESS_DELETE_ENDPOINT,
            "delete_serverless_endpoint",
        )
        direct_del = getattr(provider, "delete_serverless_endpoint", None)
        if callable(direct_del):
            await _maybe_await(direct_del(user_id=user_id, endpoint_id=endpoint_id))
            return
        deleter = getattr(provider, "delete_serverless_endpoint_remote", None)
        if not callable(deleter):
            raise ProviderUnsupportedOperationError(
                operation="delete_serverless_endpoint",
                provider_id=provider_id,
                capability=ProviderCapability.SERVERLESS_DELETE_ENDPOINT.value,
            )
        row = self.repo.get_endpoint(user_id, endpoint_id)
        if row is None or row["provider_id"] != provider_id:
            raise ServerlessNotFoundError("Serverless endpoint not found.")

        if row.get("provider_endpoint_id"):
            try:
                await _maybe_await(deleter(str(row["provider_endpoint_id"])))
            except ProviderInstanceNotFoundError:
                pass
        self.repo.update_endpoint(
            user_id,
            row["id"],
            {
                "status": ServerlessEndpointStatus.DELETED.value,
                "active_workers": 0,
                "last_status_sync_at": datetime.now(timezone.utc).isoformat(),
            },
        )
        self.repo.record_event(user_id, row["id"], "deleted", "Serverless endpoint deleted at provider.")

    async def _sync_job_row(self, user_id: str, row: Dict[str, Any], provider: Optional[BaseGpuProvider]) -> Dict[str, Any]:
        if (
            row.get("status") in _TERMINAL_JOB_STATUSES
            or not provider
            or not provider.supports_capability(ProviderCapability.SERVERLESS_JOB_STATUS)
            or not row.get("provider_endpoint_id")
            or not row.get("provider_job_id")
        ):
            return row
        status_fetcher = getattr(provider, "get_serverless_job_status_remote", None)
        if not callable(status_fetcher):
            return row
        try:
            remote = await _maybe_await(
                status_fetcher(str(row["provider_endpoint_id"]), str(row["provider_job_id"]))
            )
        except ProviderError as err:
            logger.warning("Job status sync skipped for %s: %s", row.get("provider_job_id"), err.message)
            return row

        mapped_status = _normalize_job_status(provider, remote.get("status")).value
        exec_ms = _to_float_or_none(remote.get("executionTime"))
        duration = round(exec_ms / 1000.0, 3) if exec_ms is not None else _to_float_or_none(row.get("duration_seconds"))
        updates: Dict[str, Any] = {"status": mapped_status}
        if duration is not None:
            updates["duration_seconds"] = duration
        if "output" in remote and remote.get("output") is not None:
            updates["result"] = remote.get("output")
        if remote.get("error"):
            updates["error"] = str(remote["error"])[:1000]
        return self.repo.update_job(user_id, row["id"], updates) or row

    async def list_jobs(self, user_id: str, endpoint_id: Optional[str] = None) -> Dict[str, Any]:
        providers = [
            p
            for p in inspect_serverless_providers(self.registry)
            if p.supports_serverless and p.enabled and p.configured
        ]
        jobs: List[Dict[str, Any]] = []
        has_remote = False
        for p_view in providers:
            provider = self._safe_provider(p_view.provider_id)
            if provider is None or not provider.supports_capability(ProviderCapability.SERVERLESS_JOB_STATUS):
                continue
            direct_loader = getattr(provider, "list_serverless_jobs", None)
            if callable(direct_loader):
                rows = await _maybe_await(direct_loader(user_id=user_id, endpoint_id=endpoint_id))
                for row in rows or []:
                    jobs.append(row.model_dump(mode="json") if hasattr(row, "model_dump") else dict(row))
            elif callable(getattr(provider, "submit_serverless_job_remote", None)):
                has_remote = True

        if has_remote:
            if endpoint_id:
                owned_ep = self.repo.get_endpoint(user_id, endpoint_id, include_deleted=True)
                if owned_ep is None:
                    raise ServerlessNotFoundError("Serverless endpoint not found.")
                db_rows = self.repo.list_jobs(user_id, endpoint_id=owned_ep["id"])
            else:
                db_rows = self.repo.list_jobs(user_id)

            synced_count = 0
            for row in db_rows:
                provider = self._safe_provider(row["provider_id"])
                if row.get("status") not in _TERMINAL_JOB_STATUSES and synced_count < 20:
                    row = await self._sync_job_row(user_id, row, provider)
                    synced_count += 1
                jobs.append(_row_to_job_record(row, provider).model_dump(mode="json"))

        return {
            "success": True,
            "backend_integrated": len(providers) > 0,
            "jobs": jobs,
        }

    async def get_job(self, user_id: str, job_id: str) -> Dict[str, Any]:
        row = self.repo.get_job(user_id, job_id)
        if row is None:
            raise ServerlessNotFoundError("Serverless job not found.")
        provider = self._safe_provider(row["provider_id"])
        row = await self._sync_job_row(user_id, row, provider)
        return _row_to_job_record(row, provider).model_dump(mode="json")

    async def submit_job(
        self,
        user_id: str,
        provider_id: str,
        request: ServerlessJobSubmitRequest,
    ) -> Dict[str, Any]:
        provider = self._require_provider(
            provider_id,
            ProviderCapability.SERVERLESS_SUBMIT_JOB,
            "submit_serverless_job",
        )
        submitter = getattr(provider, "submit_serverless_job_remote", None)
        if not callable(submitter):
            raise ProviderUnsupportedOperationError(
                operation="submit_serverless_job",
                provider_id=provider_id,
                capability=ProviderCapability.SERVERLESS_SUBMIT_JOB.value,
            )
        ep = self.repo.get_endpoint(user_id, request.endpoint_id)
        if ep is None or ep["provider_id"] != provider_id:
            raise ServerlessNotFoundError("Serverless endpoint not found.")
        if ep.get("status") in ("paused", "deleted"):
            raise ServerlessStateError(f"Cannot submit job while endpoint is {ep.get('status')}.")
        if not ep.get("provider_endpoint_id"):
            raise ServerlessStateError("Endpoint is not ready for job execution.")

        if request.idempotency_key:
            existing = self.repo.get_job_by_idempotency_key(user_id, request.idempotency_key)
            if existing is not None:
                return _row_to_job_record(existing, provider).model_dump(mode="json")

        remote = await _maybe_await(
            submitter(
                str(ep["provider_endpoint_id"]),
                request.payload,
                sync=request.sync,
                idempotency_key=request.idempotency_key,
            )
        )
        now_iso = datetime.now(timezone.utc).isoformat()
        exec_ms = _to_float_or_none(remote.get("executionTime"))
        job_row = self.repo.create_job(
            {
                "id": str(uuid.uuid4()),
                "user_id": user_id,
                "endpoint_id": ep["id"],
                "provider_id": provider.provider_id,
                "provider_endpoint_id": str(ep["provider_endpoint_id"]),
                "provider_job_id": str(remote["id"]),
                "endpoint_name": ep["name"],
                "status": _normalize_job_status(provider, remote.get("status")).value,
                "submitted_at": now_iso,
                "duration_seconds": round(exec_ms / 1000.0, 3) if exec_ms is not None else None,
                "result": remote.get("output"),
                "error": str(remote["error"])[:1000] if remote.get("error") else None,
                "idempotency_key": request.idempotency_key,
                "created_at": now_iso,
                "updated_at": now_iso,
            }
        )
        self.repo.update_endpoint(
            user_id,
            ep["id"],
            {"request_count": _to_int_or(ep.get("request_count"), 0) + 1},
        )
        return _row_to_job_record(job_row, provider).model_dump(mode="json")

    async def cancel_job(self, user_id: str, job_id: str, provider_id: str) -> Dict[str, Any]:
        provider = self._require_provider(
            provider_id,
            ProviderCapability.SERVERLESS_CANCEL_JOB,
            "cancel_serverless_job",
        )
        row = self.repo.get_job(user_id, job_id)
        if row is None or row["provider_id"] != provider_id:
            raise ServerlessNotFoundError("Serverless job not found.")
        canceller = getattr(provider, "cancel_serverless_job_remote", None)
        if not callable(canceller) or not row.get("provider_endpoint_id") or not row.get("provider_job_id"):
            raise ProviderUnsupportedOperationError(
                operation="cancel_serverless_job",
                provider_id=provider_id,
                capability=ProviderCapability.SERVERLESS_CANCEL_JOB.value,
            )
        await _maybe_await(canceller(str(row["provider_endpoint_id"]), str(row["provider_job_id"])))
        updated = self.repo.update_job(user_id, row["id"], {"status": ServerlessJobStatus.CANCELLED.value}) or row
        return _row_to_job_record(updated, provider).model_dump(mode="json")

    async def get_job_logs(self, user_id: str, job_id: str, provider_id: str) -> List[str]:
        provider = self._require_provider(
            provider_id,
            ProviderCapability.SERVERLESS_LOGS,
            "get_serverless_job_logs",
        )
        fetcher = getattr(provider, "get_serverless_job_logs", None)
        if not callable(fetcher):
            raise ProviderUnsupportedOperationError(
                operation="get_serverless_job_logs",
                provider_id=provider_id,
                capability=ProviderCapability.SERVERLESS_LOGS.value,
            )
        row = self.repo.get_job(user_id, job_id)
        if row is None or row["provider_id"] != provider_id:
            raise ServerlessNotFoundError("Serverless job not found.")
        logs = await _maybe_await(fetcher(user_id=user_id, job_id=str(row.get("provider_job_id") or job_id)))
        return list(logs or [])

    async def get_usage(self, user_id: str) -> Dict[str, Any]:
        providers = [
            p
            for p in inspect_serverless_providers(self.registry)
            if p.supports_serverless and p.enabled and p.configured
        ]
        usage_providers = [p for p in providers if ProviderCapability.SERVERLESS_USAGE.value in p.supported_operations]

        if not usage_providers:
            return {
                "success": True,
                "backend_integrated": False,
                "usage": None,
                "endpoint_usage": [],
                "billing_history": [],
            }

        endpoint_usage: List[Dict[str, Any]] = []
        billing_history: List[Dict[str, Any]] = []
        gpu_seconds = 0.0
        exec_seconds = 0.0
        worker_hours = 0.0
        storage_charge: Optional[float] = None
        network_charge: Optional[float] = None
        currency: Optional[str] = None

        all_user_endpoints = None
        for p_view in usage_providers:
            provider = self._safe_provider(p_view.provider_id)
            if provider is None:
                continue

            direct_fetcher = getattr(provider, "get_serverless_usage", None)
            remote_billing = getattr(provider, "get_serverless_billing_remote", None)
            if callable(direct_fetcher):
                report = await _maybe_await(direct_fetcher(user_id=user_id))
            elif callable(remote_billing):
                if all_user_endpoints is None:
                    all_user_endpoints = self.repo.list_endpoints(user_id, include_deleted=True)
                owned_map = {
                    str(ep["provider_endpoint_id"]): (str(ep["id"]), str(ep["name"]))
                    for ep in all_user_endpoints
                    if ep.get("provider_id") == p_view.provider_id and ep.get("provider_endpoint_id")
                }
                report = await _maybe_await(remote_billing(owned_endpoints=owned_map))
            else:
                continue

            if not isinstance(report, dict):
                continue
            gpu_seconds += float(report.get("gpu_consumption_seconds") or 0.0)
            exec_seconds += float(report.get("execution_duration_seconds") or 0.0)
            worker_hours += float(report.get("worker_hours") or 0.0)
            if report.get("storage_charge") is not None:
                storage_charge = (storage_charge or 0.0) + float(report["storage_charge"])
            if report.get("network_charge") is not None:
                network_charge = (network_charge or 0.0) + float(report["network_charge"])
            if not currency and report.get("currency"):
                currency = str(report["currency"])
            endpoint_usage.extend(report.get("endpoint_usage") or [])
            billing_history.extend(report.get("billing_history") or [])

        return {
            "success": True,
            "backend_integrated": True,
            "usage": {
                "gpu_consumption_seconds": round(gpu_seconds, 3),
                "execution_duration_seconds": round(exec_seconds, 3),
                "worker_hours": round(worker_hours, 4),
                "storage_charge": storage_charge,
                "network_charge": network_charge,
                "currency": currency,
            },
            "endpoint_usage": endpoint_usage,
            "billing_history": billing_history,
        }
