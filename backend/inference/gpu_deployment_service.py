"""
gpu_deployment_service.py
=========================
Provider-independent GPU deployment orchestration:
catalogue -> provider selection -> SSH key validation -> provisioning -> lifecycle (status, stop, resume, terminate).

Prices come from the provider offering on the server, never from the client. The deployment row is written
*before* the provider call so a crash can never leave an instance nobody knows about.
"""

import asyncio
import contextlib
import inspect
import logging
import math
import threading
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, Callable, Dict, Generator, List, Optional, Tuple

from inference.supabase_deployments import (
    DeploymentConflictError,
    DeploymentStoreError,
    SupabaseDeploymentRepository,
)
from inference.supabase_notifications import emit_deployment_lifecycle_notification
from inference import wallet_billing
from providers.base import BaseGpuProvider, ProviderError, ProviderInstanceNotFoundError, ProviderTimeoutError
from providers.registry import ProviderRegistry, get_registry
from providers.types import DEFAULT_SERVING_IMAGE, ContainerConfig, GpuOffering, InstanceStatusEnum, ProvisionRequest

logger = logging.getLogger("inferxe.gpu_deployments")

DEFAULT_PROVIDER_TIMEOUT_SECONDS = 60.0
ERROR_MESSAGE_MAX = 500

STATUS_FROM_PROVIDER = {
    InstanceStatusEnum.PENDING: "provisioning",
    InstanceStatusEnum.INITIALIZING: "provisioning",
    InstanceStatusEnum.RUNNING: "running",
    InstanceStatusEnum.STOPPING: "stopped",
    InstanceStatusEnum.STOPPED: "stopped",
    InstanceStatusEnum.TERMINATING: "terminated",
    InstanceStatusEnum.TERMINATED: "terminated",
    InstanceStatusEnum.FAILED: "failed",
}
ACTIVE_STATUSES = {"provisioning", "running", "stopped"}
# deployments.hourly_rate is numeric(14,4) (migration 021); larger values overflow the column.
MAX_HOURLY_RATE = 9_999_999_999.9999


def offer_hourly_rate(offer: GpuOffering) -> float:
    """The rate stored for a deployment: INR price, else USD, else the provider's original price (0 when none).
    NaN, infinite, negative or out-of-range prices are refused before anything is written."""
    rate = (
        offer.hourly_price_inr
        if offer.hourly_price_inr is not None
        else (offer.hourly_price_usd if offer.hourly_price_usd is not None else (offer.original_price or 0.0))
    )
    if isinstance(rate, bool) or not isinstance(rate, (int, float)) or not math.isfinite(rate) \
            or not 0 <= rate <= MAX_HOURLY_RATE:
        raise DeploymentRequestError("The provider returned an invalid hourly price for this offer.")
    return float(rate)


class DeploymentNotFoundError(Exception):
    pass


class DeploymentRequestError(Exception):
    """The request is invalid for this customer or provider (HTTP 400)."""


class DeploymentStateError(Exception):
    """The action is not allowed in the deployment's current state (HTTP 409)."""


class InsufficientWalletBalanceError(Exception):
    """The customer does not have positive wallet balance to start or resume a GPU deployment (HTTP 402)."""


class DeploymentProvisioningError(Exception):
    """The provider failed; the deployment row was kept and marked failed."""

    def __init__(self, deployment: Dict[str, Any], cause: ProviderError):
        super().__init__(cause.message)
        self.deployment = deployment
        self.cause = cause


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


RUN_USAGE_NAMESPACE = uuid.UUID("6f1d0c2e-9a8b-4c3d-8e7f-0a1b2c3d4e5f")  # usage id = uuid5(deployment id + run start)


def run_usage_row(prior_status: Optional[str], saved: Optional[Dict[str, Any]], *, verified: bool = True) -> Optional[Dict[str, Any]]:
    """The usage_records row for a run that has just closed: the deployment was 'running' and the saved row now has a
    stopped_at. Runtime = stopped_at - started_at; amount = hourly_rate x hours, pro rata to the second (recorded,
    not charged: billing_status 'unbilled'). verified=False when the provider could not confirm the stop time."""
    if prior_status != "running" or not saved or saved.get("status") == "running":
        return None
    try:
        started = datetime.fromisoformat(str(saved["started_at"]).replace("Z", "+00:00"))
        stopped = datetime.fromisoformat(str(saved["stopped_at"]).replace("Z", "+00:00"))
        rate = Decimal(str(saved.get("hourly_rate") or 0))
    except (KeyError, TypeError, ValueError, ArithmeticError):
        return None
    seconds = max(Decimal(0), Decimal(str((stopped - started).total_seconds())))
    return {
        "id": str(uuid.uuid5(RUN_USAGE_NAMESPACE, f"{saved['id']}:{saved['started_at']}")),
        "user_id": saved["user_id"],
        "organization_id": saved.get("organization_id"),
        "deployment_id": saved["id"],
        "gpu_model": saved.get("gpu_model"),
        "duration_seconds": float(seconds.quantize(Decimal("0.001"))),
        "amount": float((rate * seconds / 3600).quantize(Decimal("0.0001"))),
        "currency": saved.get("currency") or "INR",
        "recorded_at": saved["stopped_at"],
        "metadata": {
            "kind": "gpu_runtime", "billing_status": "unbilled", "verified": verified,
            "provider_id": saved.get("provider_id"), "provider_instance_id": saved.get("provider_instance_id"),
            "started_at": saved["started_at"], "stopped_at": saved["stopped_at"], "hourly_rate": float(rate),
            "end_status": saved.get("status"),
        },
    }


def record_run_usage(repo: Any, prior_status: Optional[str], saved: Optional[Dict[str, Any]], *, verified: bool = True) -> None:
    """Persist the closed run's usage. Never fails the lifecycle call: an error is logged with the deployment id."""
    row = run_usage_row(prior_status, saved, verified=verified)
    recorder = getattr(repo, "record_usage", None)
    if row is None or not callable(recorder):
        return
    try:
        recorder(row)
    except Exception as err:  # noqa: BLE001
        logger.error("GPU usage for deployment %s (run from %s) was not recorded (%s).", row["deployment_id"],
                     row["metadata"]["started_at"], type(err).__name__)
        return
    if verified and wallet_billing.billing_enabled():
        # Charged once by the database (usage_charge: one-hour minimum, then pro rata). Unverified runs, notebook GPU
        # usage, zero amounts and an insufficient balance are refused and stay unbilled for reconciliation.
        wallet_billing.charge_gpu_usage(row["id"])


def _status_fields(new_status: str, row: Dict[str, Any]) -> Dict[str, Any]:
    fields: Dict[str, Any] = {"status": new_status, "last_status_sync_at": _now()}
    if new_status == "running" and row.get("status") != "running":
        fields["started_at"] = _now()
        fields["stopped_at"] = None  # a new run: the previous run's stop time no longer applies
    if new_status in ("stopped", "terminated", "failed") and row.get("status") not in ("stopped", "terminated", "failed"):
        fields["stopped_at"] = _now()
    return fields


@dataclass
class _KeyLockEntry:
    lock: threading.Lock = field(default_factory=threading.Lock)
    waiters: int = 0


class _KeyLockPool:
    """Ref-counted per-key mutexes so concurrent retries with the same idempotency key serialize without leaking memory."""

    def __init__(self) -> None:
        self._guard = threading.Lock()
        self._locks: Dict[Tuple[str, str], _KeyLockEntry] = {}

    @contextlib.contextmanager
    def acquire(self, user_id: str, key: Optional[str]) -> Generator[None, None, None]:
        if not key:
            yield
            return
        slot_key = (user_id, key)
        with self._guard:
            entry = self._locks.get(slot_key)
            if entry is None:
                entry = _KeyLockEntry()
                self._locks[slot_key] = entry
            entry.waiters += 1
            lock = entry.lock
        try:
            with lock:
                yield
        finally:
            with self._guard:
                current = self._locks.get(slot_key)
                if current is not None:
                    current.waiters -= 1
                    if current.waiters <= 0:
                        self._locks.pop(slot_key, None)


_DEPLOYMENT_KEY_LOCKS = _KeyLockPool()


def _normalize_history_event_type(event: str, *, new_status: Optional[str] = None) -> str:
    clean = str(event or "").strip().lower()
    if clean == "timed_out":
        return "failed"
    if clean in ("initiated", "provisioning", "running", "stopped", "resumed", "failed", "terminated"):
        return clean
    status = str(new_status or "").strip().lower()
    if status in ("provisioning", "running", "stopped", "failed", "terminated"):
        return status
    return "provisioning"


def record_deployment_lifecycle_event(
    repo: Any,
    event: str,
    *,
    user_id: str,
    deployment: Dict[str, Any],
    previous_status: Optional[str],
    message: Optional[str] = None,
    metadata: Optional[Dict[str, Any]] = None,
) -> Optional[Dict[str, Any]]:
    """Persist a confirmed deployment lifecycle event without masking primary operations."""
    recorder = getattr(repo, "record_event", None)
    if not callable(recorder):
        return None
    dep_id = str(deployment.get("id") or "").strip()
    if not dep_id or not user_id:
        return None
    meta = deployment.get("metadata") if isinstance(deployment.get("metadata"), dict) else {}
    seq = int(meta.get("lifecycle_seq") or 0)
    new_status = str(deployment.get("status") or "").strip() or _normalize_history_event_type(event)
    event_type = _normalize_history_event_type(event, new_status=new_status)
    prev_key = (previous_status or "none").strip() or "none"
    idempotency_key = f"dep:{dep_id}:seq:{seq}:{event_type}:{prev_key}"

    default_messages = {
        "initiated": "Deployment requested.",
        "provisioning": "Provisioning GPU instance.",
        "running": "GPU instance is running and ready.",
        "stopped": "GPU instance stopped.",
        "resumed": "GPU instance resumed.",
        "failed": "GPU deployment failed.",
        "terminated": "GPU instance terminated.",
    }
    raw_msg = message if message is not None else deployment.get("error_message")
    final_message = (
        str(raw_msg).strip()
        if isinstance(raw_msg, str) and raw_msg.strip()
        else default_messages.get(event_type, f"Deployment {event_type}.")
    )
    event_meta = {
        "lifecycle_seq": seq,
        "gpu_model": deployment.get("gpu_model"),
        "region": deployment.get("region"),
        "raw_event": str(event),
        **(metadata or {}),
    }
    try:
        return recorder({
            "deployment_id": dep_id,
            "user_id": user_id,
            "event_type": event_type,
            "previous_status": previous_status,
            "new_status": new_status,
            "provider_id": deployment.get("provider_id"),
            "provider_instance_id": deployment.get("provider_instance_id"),
            "message": final_message[:ERROR_MESSAGE_MAX],
            "metadata": event_meta,
            "idempotency_key": idempotency_key,
        })
    except DeploymentStoreError as err:
        logger.warning(
            "Failed to record lifecycle event %s for deployment %s (%s).",
            event_type,
            dep_id,
            type(err).__name__,
        )
        return None


class GpuDeploymentService:
    def __init__(
        self,
        repo: SupabaseDeploymentRepository,
        ssh_repo: Any,
        registry: Optional[ProviderRegistry] = None,
        provider_timeout: float = DEFAULT_PROVIDER_TIMEOUT_SECONDS,
        wallet_checker: Optional[Callable[[str], Optional[float]]] = None,
    ):
        self.repo = repo
        self.ssh_repo = ssh_repo
        self.registry = registry or get_registry()
        self.provider_timeout = provider_timeout
        self.wallet_checker = wallet_checker

    def _require_positive_wallet_balance(self, user_id: str) -> None:
        """Fail closed unless a wallet balance > 0 is confirmed when a wallet checker is wired."""
        if self.wallet_checker is None:
            return
        balance = self.wallet_checker(user_id)
        if balance is None or float(balance) <= 0:
            raise InsufficientWalletBalanceError(
                "Insufficient wallet balance. Please add funds to your wallet before deploying a GPU."
            )

    # Adapters are async; routes are sync (they run in Starlette's threadpool, which has no running event loop),
    # so each provider call gets its own short-lived loop.
    def _run(self, coro, provider_id: str = ""):
        try:
            return asyncio.run(asyncio.wait_for(coro, self.provider_timeout))
        except (asyncio.TimeoutError):
            raise ProviderTimeoutError(
                f"Provider did not respond within {self.provider_timeout:.0f}s", provider_id=provider_id
            ) from None

    # ── Catalogue & Provider Status ────────────────────────────────────────────────────────────────────
    def list_offerings(self) -> List[GpuOffering]:
        return self._run(self.registry.list_offerings())

    def list_provider_statuses(self):
        return [s.model_dump(mode="json") for s in self.registry.list_provider_statuses()]

    def check_providers_health(self):
        return [r.model_dump(mode="json") for r in self._run(self.registry.check_all_providers_health())]

    # ── Create ─────────────────────────────────────────────────────────────────────────────────────────
    @staticmethod
    def validate_idempotency_match(
        existing: Dict[str, Any],
        *,
        name: str,
        model_name: str,
        gpu_id: str,
        provider_id: Optional[str] = None,
        region: Optional[str] = None,
        ssh_key_ids: Optional[List[uuid.UUID]] = None,
        notebook: bool = False,
    ) -> None:
        """Reject reusing an idempotency key for a different workload or hardware configuration."""
        meta = existing.get("metadata") or {}
        if notebook != (meta.get("workload") == "notebook"):
            detail = (
                "This idempotency key is already used by a deployment that is not a notebook."
                if notebook
                else "This idempotency key is already used by a notebook deployment."
            )
            raise DeploymentRequestError(detail)

        existing_gpu = meta.get("gpu_id")
        if existing_gpu and existing_gpu != gpu_id:
            raise DeploymentRequestError("Idempotency key was already used with a different gpu_id.")
        if existing.get("model_name") and existing.get("model_name") != model_name:
            raise DeploymentRequestError("Idempotency key was already used with a different model_name.")
        if existing.get("name") is not None and existing.get("name") != name:
            raise DeploymentRequestError("Idempotency key was already used with a different name.")

        req_provider = provider_id.strip().lower() if isinstance(provider_id, str) and provider_id.strip() else None
        if "requested_provider_id" in meta and meta.get("requested_provider_id") != req_provider:
            raise DeploymentRequestError("Idempotency key was already used with a different provider_id.")
        if req_provider is not None and (existing.get("provider_id") or "").lower() != req_provider:
            raise DeploymentRequestError("Idempotency key was already used with a different provider_id.")

        req_region = region.strip() if isinstance(region, str) and region.strip() else None
        if "requested_region" in meta and meta.get("requested_region") != req_region:
            raise DeploymentRequestError("Idempotency key was already used with a different region.")
        if req_region is not None and existing.get("region") != req_region:
            raise DeploymentRequestError("Idempotency key was already used with a different region.")

        try:
            req_keys = [str(uuid.UUID(str(k))) for k in dict.fromkeys(ssh_key_ids or [])]
        except ValueError as err:
            raise DeploymentRequestError("Invalid SSH key identifier.") from err
        existing_keys = [k["id"] for k in (meta.get("ssh_keys") or []) if isinstance(k, dict) and k.get("id")]
        if req_keys != existing_keys:
            raise DeploymentRequestError("Idempotency key was already used with different SSH keys.")

    def create(
        self,
        user_id: str,
        name: str,
        model_name: str,
        gpu_id: str,
        provider_id: Optional[str] = None,
        region: Optional[str] = None,
        ssh_key_ids: Optional[List[uuid.UUID]] = None,
        idempotency_key: Optional[str] = None,
        notebook: bool = False,
        container: Optional[ContainerConfig] = None,
        deployment_id: Optional[str] = None,
        source_portal: Optional[str] = None,
    ) -> Dict[str, Any]:
        """container: workload-specific image/env/ports chosen by server code (notebooks). None keeps the
        provider's default model-serving setup used by normal GPU deployments.
        deployment_id: server-generated id to use for the new row, for callers that must configure the container
        with it before launch (notebooks). A retried idempotency key still returns the existing row instead."""
        with _DEPLOYMENT_KEY_LOCKS.acquire(user_id, idempotency_key):
            return self._create_locked(
                user_id=user_id,
                name=name,
                model_name=model_name,
                gpu_id=gpu_id,
                provider_id=provider_id,
                region=region,
                ssh_key_ids=ssh_key_ids,
                idempotency_key=idempotency_key,
                notebook=notebook,
                container=container,
                deployment_id=deployment_id,
                source_portal=source_portal,
            )

    def _create_locked(
        self,
        *,
        user_id: str,
        name: str,
        model_name: str,
        gpu_id: str,
        provider_id: Optional[str],
        region: Optional[str],
        ssh_key_ids: Optional[List[uuid.UUID]],
        idempotency_key: Optional[str],
        notebook: bool,
        container: Optional[ContainerConfig],
        deployment_id: Optional[str],
        source_portal: Optional[str] = None,
    ) -> Dict[str, Any]:
        if idempotency_key:
            existing = self.repo.get_by_idempotency_key(user_id, idempotency_key)
            if existing:
                self.validate_idempotency_match(
                    existing,
                    name=name,
                    model_name=model_name,
                    gpu_id=gpu_id,
                    provider_id=provider_id,
                    region=region,
                    ssh_key_ids=ssh_key_ids,
                    notebook=notebook,
                )
                return existing

        if provider_id and (notebook or container is not None):
            requested = self.registry.get(provider_id)
            missing = requested.unsupported_features(notebook=notebook, container=container)
            if missing:
                raise DeploymentRequestError(
                    f"Provider '{requested.provider_id}' does not support {', '.join(missing)}."
                )
        provider, offer = self._run(
            self.registry.select_offering(gpu_id, provider_id, region, notebook=notebook, container=container))

        keys = []
        for key_id in dict.fromkeys(ssh_key_ids or []):  # de-duplicate, keep order
            record = self.ssh_repo.get_ssh_key_by_id(user_id=user_id, key_id=key_id)
            if record is None:  # missing or owned by someone else: same answer, no enumeration
                raise DeploymentRequestError(f"SSH key {key_id} was not found.")
            keys.append(record)
        if keys and not provider.supports_ssh_keys:
            raise DeploymentRequestError(f"Provider '{provider.provider_id}' does not support SSH keys yet.")

        self._require_positive_wallet_balance(user_id)

        deployment_id = str(uuid.UUID(deployment_id)) if deployment_id else str(uuid.uuid4())
        req_provider = provider_id.strip().lower() if isinstance(provider_id, str) and provider_id.strip() else None
        req_region = region.strip() if isinstance(region, str) and region.strip() else None
        clean_source = str(source_portal or "").strip().lower()
        llm_deployment_meta = (
            {"portal": "llm", "llm_model": model_name}
            if clean_source == "llm" and not notebook
            else {}
        )
        row = {
            "id": deployment_id,
            "user_id": user_id,
            "name": name,
            "model_name": model_name,
            "gpu_model": offer.name,
            "region": offer.region,
            "status": "provisioning",
            "hourly_rate": offer_hourly_rate(offer),
            "currency": "INR" if offer.hourly_price_inr is not None else (offer.original_currency or "USD"),
            "provider_id": provider.provider_id,
            "idempotency_key": idempotency_key,
            "metadata": {
                "gpu_id": offer.gpu_id,
                "pricing_type": offer.pricing_type.value,
                "requested_provider_id": req_provider,
                "requested_region": req_region,
                "ssh_keys": [{"id": str(k.id), "fingerprint": k.fingerprint} for k in keys],
                **llm_deployment_meta,
                **({"workload": "notebook"} if notebook else {}),
                # Env values are never stored: they may carry secrets. Names are enough to audit what was sent.
                **({"container": {
                    "image": container.image,
                    "env_keys": sorted(container.env_vars),
                    "service_ports": [p.model_dump() for p in container.service_ports],
                }} if container is not None else {}),
            },
        }
        try:
            row = self.repo.create(row)
        except DeploymentConflictError:
            existing = self.repo.get_by_idempotency_key(user_id, idempotency_key) if idempotency_key else None
            if existing:  # a concurrent request with the same key won the race
                self.validate_idempotency_match(
                    existing,
                    name=name,
                    model_name=model_name,
                    gpu_id=gpu_id,
                    provider_id=provider_id,
                    region=region,
                    ssh_key_ids=ssh_key_ids,
                    notebook=notebook,
                )
                return existing
            raise

        emit_deployment_lifecycle_notification(
            "initiated",
            user_id=user_id,
            deployment=row,
            previous_status=None,
        )
        record_deployment_lifecycle_event(
            self.repo,
            "initiated",
            user_id=user_id,
            deployment=row,
            previous_status=None,
            message="Deployment requested.",
        )

        request = ProvisionRequest(
            deployment_id=deployment_id,
            customer_id=user_id,
            gpu_id=offer.gpu_id,
            provider_id=provider.provider_id,
            model_name=model_name,
            pricing_type=offer.pricing_type,
            region_preference=offer.region,
            ssh_public_keys=[k.public_key for k in keys],
            container_image=container.image if container is not None else DEFAULT_SERVING_IMAGE,
            env_vars=dict(container.env_vars) if container is not None else {},
            service_ports=list(container.service_ports) if container is not None else [],
        )
        try:
            handle = self._run(provider.provision_instance(request), provider.provider_id)
        except Exception as exc:  # noqa: BLE001 - ensure non-ProviderError crashes still transition row out of provisioning
            err = (
                exc
                if isinstance(exc, ProviderError)
                else ProviderError(
                    f"Unexpected provider failure ({type(exc).__name__})",
                    provider_id=provider.provider_id,
                )
            )
            logger.warning(
                "Provisioning failed for deployment %s on %s (%s).",
                deployment_id,
                provider.provider_id,
                type(exc).__name__,
            )
            message = err.message
            found_id: Optional[str] = None
            meta_updates: Optional[Dict[str, Any]] = None
            if isinstance(err, ProviderTimeoutError):
                found_id, released = self._reconcile_timeout(provider, deployment_id)
                if found_id and released:
                    message = f"{err.message}; instance {found_id} was found after timeout and released"
                    meta_updates = {"provision_timed_out": True, "reconciliation_required": False}
                elif found_id:
                    message = f"{err.message}; instance {found_id} was found after timeout but cleanup failed, manual check required"
                    meta_updates = {
                        "provision_timed_out": True,
                        "reconciliation_required": True,
                        "orphaned_instance": True,
                    }
                else:
                    # shortcut: the provider may still create the instance; a reconciler that lists provider instances
                    # by name (inferxe-<deployment id>) is needed when adapters lack direct lookup.
                    message += "; the provider may still create the instance, so it needs a manual check"
                    meta_updates = {"provision_timed_out": True, "reconciliation_required": True}
            failed = self._mark_failed(
                user_id,
                deployment_id,
                row,
                message,
                provider_instance_id=found_id,
                metadata_updates=meta_updates,
            )
            raise DeploymentProvisioningError(failed, err) from exc

        if handle.status == InstanceStatusEnum.FAILED:
            released = True
            if handle.provider_instance_id:
                released = self._release(provider, handle.provider_instance_id, deployment_id)
            err = ProviderError(
                f"Provider returned failed status for deployment {deployment_id}",
                provider_id=provider.provider_id,
            )
            meta_updates = None if released else {"orphaned_instance": True, "reconciliation_required": True}
            failed = self._mark_failed(
                user_id,
                deployment_id,
                row,
                err.message if released else f"{err.message}; instance cleanup failed, manual check required",
                provider_instance_id=handle.provider_instance_id,
                metadata_updates=meta_updates,
            )
            raise DeploymentProvisioningError(failed, err)

        fields = {
            **_status_fields(STATUS_FROM_PROVIDER[handle.status], row),
            "provider_instance_id": handle.provider_instance_id,
            "ssh_host": handle.host_ip,
            "ssh_port": handle.ssh_port,
            "ssh_username": handle.ssh_username,
            "endpoint_url": handle.service_url,
        }
        if handle.port_mappings:
            fields["metadata"] = {**(row.get("metadata") or {}),
                                  "port_mappings": {str(c): p for c, p in handle.port_mappings.items()}}
        try:
            updated = self._update_if_status(user_id, deployment_id, ("provisioning",), fields)
        except DeploymentStoreError:
            # The instance exists but we could not record it: release it rather than leave a billed GPU untracked.
            self._handle_record_failure(user_id, deployment_id, row, provider, handle.provider_instance_id)
            raise
        if updated is None:
            current = None
            try:
                current = self.repo.get(user_id, deployment_id)
            except DeploymentStoreError:
                pass
            if current is not None and current.get("status") != "provisioning":
                self._release_after_state_change(
                    user_id, deployment_id, current, provider, handle.provider_instance_id
                )
                raise DeploymentStateError(
                    f"Deployment {deployment_id} exited provisioning before launch completed "
                    f"(current: {current.get('status')})."
                )
            self._handle_record_failure(user_id, deployment_id, row, provider, handle.provider_instance_id)
            raise DeploymentStoreError(f"Deployment {deployment_id} was not found when recording provider instance.")

        new_status = updated.get("status")
        if new_status == "provisioning":
            record_deployment_lifecycle_event(
                self.repo,
                "provisioning",
                user_id=user_id,
                deployment=updated,
                previous_status="provisioning",
                message=f"Provisioning instance {handle.provider_instance_id} on {provider.provider_id}.",
            )
        elif new_status == "running":
            emit_deployment_lifecycle_notification(
                "running",
                user_id=user_id,
                deployment=updated,
                previous_status="provisioning",
            )
            record_deployment_lifecycle_event(
                self.repo,
                "running",
                user_id=user_id,
                deployment=updated,
                previous_status="provisioning",
            )
        elif new_status == "stopped":
            emit_deployment_lifecycle_notification(
                "stopped",
                user_id=user_id,
                deployment=updated,
                previous_status="provisioning",
            )
            record_deployment_lifecycle_event(
                self.repo,
                "stopped",
                user_id=user_id,
                deployment=updated,
                previous_status="provisioning",
            )
        elif new_status == "terminated":
            emit_deployment_lifecycle_notification(
                "terminated",
                user_id=user_id,
                deployment=updated,
                previous_status="provisioning",
            )
            record_deployment_lifecycle_event(
                self.repo,
                "terminated",
                user_id=user_id,
                deployment=updated,
                previous_status="provisioning",
            )
        return updated

    def _reconcile_timeout(self, provider: BaseGpuProvider, deployment_id: str) -> Tuple[Optional[str], bool]:
        """Best-effort lookup and release when a provider call times out and the adapter supports lookup."""
        finder = getattr(provider, "find_instance_by_deployment", None)
        if not callable(finder):
            return None, False
        try:
            found = finder(deployment_id)
            if inspect.isawaitable(found):
                found = self._run(found, provider.provider_id)
        except Exception as err:  # noqa: BLE001 - best-effort; never mask the original timeout
            logger.warning(
                "Post-timeout instance lookup failed for deployment %s on %s (%s).",
                deployment_id,
                provider.provider_id,
                type(err).__name__,
            )
            return None, False
        if not found:
            return None, False
        found_id = found if isinstance(found, str) else getattr(found, "provider_instance_id", None)
        if not found_id:
            return None, False
        return str(found_id), self._release(provider, str(found_id), deployment_id)

    def _update_if_status(
        self,
        user_id: str,
        deployment_id: str,
        expected_statuses: Tuple[str, ...],
        fields: Dict[str, Any],
        *,
        verified: bool = True,
    ) -> Optional[Dict[str, Any]]:
        """Atomically update a row only if its status still matches `expected_statuses`. A closed run's usage is
        recorded; verified=False when the provider could not confirm when the instance stopped."""
        updater = getattr(self.repo, "update_if_status", None)
        if callable(updater):
            res = updater(user_id, deployment_id, expected_statuses, fields)
        else:
            current = self.repo.get(user_id, deployment_id)
            if current is None or current.get("status") not in expected_statuses:
                return None
            res = self.repo.update(user_id, deployment_id, fields)
        if fields.get("stopped_at") and len(expected_statuses) == 1:
            record_run_usage(self.repo, expected_statuses[0], res, verified=verified)
        return res  # type: ignore[return-value]

    def _mark_failed(
        self,
        user_id: str,
        deployment_id: str,
        row: Dict[str, Any],
        message: str,
        *,
        provider_instance_id: Optional[str] = None,
        metadata_updates: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Persist failed deployment state without overwriting concurrent termination or masking provider errors."""
        fields: Dict[str, Any] = {
            **_status_fields("failed", row),
            "error_message": message[:ERROR_MESSAGE_MAX],
        }
        if provider_instance_id:
            fields["provider_instance_id"] = provider_instance_id
        if metadata_updates:
            fields["metadata"] = {**(row.get("metadata") or {}), **metadata_updates}
        try:
            updated = self._update_if_status(user_id, deployment_id, ("provisioning",), fields)
            if updated is not None:
                is_timeout = bool((metadata_updates or {}).get("provision_timed_out"))
                emit_deployment_lifecycle_notification(
                    "timed_out" if is_timeout else "failed",
                    user_id=user_id,
                    deployment=updated,
                    previous_status="provisioning",
                    error_message=message,
                )
                record_deployment_lifecycle_event(
                    self.repo,
                    "timed_out" if is_timeout else "failed",
                    user_id=user_id,
                    deployment=updated,
                    previous_status="provisioning",
                    message=message,
                    metadata={"timed_out": is_timeout},
                )
                return updated
            existing = self.repo.get(user_id, deployment_id)
            if existing is None:
                return {**row, **fields}
            # Another worker/request already transitioned the row (e.g., to 'terminated' or 'failed').
            # Preserve its terminal status while recording any discovered provider_instance_id or orphan flags.
            patch: Dict[str, Any] = {}
            if provider_instance_id and not existing.get("provider_instance_id"):
                patch["provider_instance_id"] = provider_instance_id
            if metadata_updates:
                patch["metadata"] = {**(existing.get("metadata") or {}), **metadata_updates}
            if patch and existing.get("status"):
                merged = self._update_if_status(user_id, deployment_id, (existing["status"],), patch)
                return merged or {**existing, **patch}
            return existing
        except DeploymentStoreError as db_err:
            logger.error(
                "Failed to update deployment %s to failed after provisioning error (%s); row may remain in '%s'.",
                deployment_id,
                type(db_err).__name__,
                row.get("status"),
            )
            return {**row, **fields}

    def _release_after_state_change(
        self,
        user_id: str,
        deployment_id: str,
        current: Dict[str, Any],
        provider: BaseGpuProvider,
        provider_instance_id: str,
    ) -> None:
        """Release a newly created provider instance when the deployment exited 'provisioning' mid-launch."""
        released = self._release(provider, provider_instance_id, deployment_id)
        current_status = current.get("status")
        meta = dict(current.get("metadata") or {})
        update_meta = (
            {**meta, "orphaned_instance": False, "reconciliation_required": False}
            if released
            else {
                **meta,
                "orphaned_instance": True,
                "reconciliation_required": True,
                "orphaned_provider_instance_id": provider_instance_id,
            }
        )
        fields: Dict[str, Any] = {"metadata": update_meta}
        if not current.get("provider_instance_id"):
            fields["provider_instance_id"] = provider_instance_id
        if not released and current_status == "failed":
            fields["error_message"] = (
                f"Deployment failed during launch and cleanup of instance {provider_instance_id} failed; "
                "manual cleanup required."
            )[:ERROR_MESSAGE_MAX]
        try:
            if current_status:
                self._update_if_status(user_id, deployment_id, (current_status,), fields)
        except DeploymentStoreError as db_err:
            logger.error(
                "Failed to record post-race cleanup outcome for deployment %s (%s); "
                "status=%s provider_instance_id=%s released=%s.",
                deployment_id,
                type(db_err).__name__,
                current_status,
                provider_instance_id,
                released,
            )

    def _handle_record_failure(
        self,
        user_id: str,
        deployment_id: str,
        row: Dict[str, Any],
        provider: BaseGpuProvider,
        provider_instance_id: str,
    ) -> None:
        """Release the provider instance and record the cleanup outcome so the row avoids staying in provisioning."""
        released = self._release(provider, provider_instance_id, deployment_id)
        if released:
            cleanup_fields: Dict[str, Any] = {
                **_status_fields("terminated", row),
                "error_message": "Provisioned instance was released after failing to record deployment.",
                "metadata": {**(row.get("metadata") or {}), "reconciliation_required": False},
            }
        else:
            cleanup_fields = {
                **_status_fields("failed", row),
                "error_message": (
                    f"Failed to record deployment and release instance {provider_instance_id}; "
                    "manual cleanup required."
                )[:ERROR_MESSAGE_MAX],
                "metadata": {
                    **(row.get("metadata") or {}),
                    "orphaned_instance": True,
                    "reconciliation_required": True,
                    "orphaned_provider_instance_id": provider_instance_id,
                },
            }
        try:
            saved = self._update_if_status(user_id, deployment_id, ("provisioning",), cleanup_fields)
            if saved is not None:
                emit_deployment_lifecycle_notification(
                    "terminated" if released else "failed",
                    user_id=user_id,
                    deployment=saved,
                    previous_status="provisioning",
                    error_message=cleanup_fields.get("error_message"),
                )
                record_deployment_lifecycle_event(
                    self.repo,
                    "terminated" if released else "failed",
                    user_id=user_id,
                    deployment=saved,
                    previous_status="provisioning",
                    message=cleanup_fields.get("error_message"),
                )
        except DeploymentStoreError as db_err:
            logger.error(
                "Failed to record cleanup outcome for deployment %s (%s); row may remain in '%s' "
                "(provider_instance_id=%s, released=%s).",
                deployment_id,
                type(db_err).__name__,
                row.get("status"),
                provider_instance_id,
                released,
            )

    def _release(self, provider: BaseGpuProvider, provider_instance_id: str, deployment_id: str) -> bool:
        try:
            self._run(provider.terminate_instance(provider_instance_id), provider.provider_id)
            logger.warning("Released instance %s after failing to record deployment %s.",
                           provider_instance_id, deployment_id)
            return True
        except ProviderInstanceNotFoundError:
            logger.info(
                "Instance %s (%s) for deployment %s was already absent at provider during cleanup.",
                provider_instance_id,
                provider.provider_id,
                deployment_id,
            )
            return True
        except Exception as err:  # noqa: BLE001 - must log, never mask the original failure
            logger.error("ORPHANED instance %s (%s) for deployment %s: cleanup failed (%s).",
                         provider_instance_id, provider.provider_id, deployment_id, type(err).__name__)
            return False

    # ── Read ───────────────────────────────────────────────────────────────────────────────────────────
    def list(self, user_id: str) -> List[Dict[str, Any]]:
        # Only rows still provisioning are refreshed, so the list moves on without one provider call per row.
        return [self._sync(r) if r["status"] == "provisioning" and r.get("provider_instance_id") else r
                for r in self.repo.list(user_id)]

    def _get_row(self, user_id: str, deployment_id: str) -> Dict[str, Any]:
        row = self.repo.get(user_id, deployment_id)
        if row is None or not row.get("provider_id"):
            raise DeploymentNotFoundError(deployment_id)
        return row

    def get(self, user_id: str, deployment_id: str) -> Dict[str, Any]:
        row = self._get_row(user_id, deployment_id)
        if row["status"] in ACTIVE_STATUSES and row.get("provider_instance_id"):
            return self._sync(row)
        return row

    def list_events(self, user_id: str, deployment_id: str, *, limit: int = 50, offset: int = 0) -> Dict[str, Any]:
        self._get_row(user_id, deployment_id)
        lister = getattr(self.repo, "list_events", None)
        if not callable(lister):
            return {"events": [], "has_more": False}
        return lister(user_id, deployment_id, limit=limit, offset=offset)

    def _sync(
        self,
        row: Dict[str, Any],
        fallback_status: Optional[str] = None,
        *,
        emit_notification: bool = True,
    ) -> Dict[str, Any]:
        """Refresh status and connection details from the provider. Provider errors keep the stored state."""
        prev_status = row.get("status")
        verified = True
        try:
            provider = self.registry.get(row["provider_id"])  # inside try: an unregistered provider keeps the stored row
            status = self._run(provider.get_instance_status(row["provider_instance_id"]), row["provider_id"])
        except ProviderInstanceNotFoundError:
            verified = False  # gone at the provider: when it stopped is unknown, so the run is not charged unreconciled
            fields = {**_status_fields("terminated", row), "error_message": "Instance no longer exists at the provider."}
        except ProviderError as err:
            logger.warning("Status sync failed for deployment %s (%s).", row["id"], type(err).__name__)
            if fallback_status is None:
                return row
            verified = False  # the provider did not confirm the new state: the stop time is ours, not charged unreconciled
            fields = _status_fields(fallback_status, row)
        else:
            fields = _status_fields(STATUS_FROM_PROVIDER[status.status], row)
            if status.host_ip:
                fields["ssh_host"] = status.host_ip
            if status.ssh_port:
                fields["ssh_port"] = status.ssh_port
            mappings = {str(c): p for c, p in status.port_mappings.items()}
            if mappings and mappings != (row.get("metadata") or {}).get("port_mappings"):
                fields["metadata"] = {**(row.get("metadata") or {}), "port_mappings": mappings}
            if status.error_message:
                fields["error_message"] = status.error_message[:ERROR_MESSAGE_MAX]

        new_status = fields.get("status")
        if new_status and new_status != prev_status and prev_status is not None:
            updated = self._update_if_status(row["user_id"], row["id"], (prev_status,), fields, verified=verified)
            if updated is None:
                return self.repo.get(row["user_id"], row["id"]) or row
            if emit_notification:
                self._emit_transition_notification(updated, prev_status=prev_status, repo=self.repo)
            return updated

        return self.repo.update(row["user_id"], row["id"], fields) or {**row, **fields}

    @staticmethod
    def _emit_transition_notification(
        deployment: Dict[str, Any],
        *,
        prev_status: Optional[str],
        repo: Any = None,
    ) -> None:
        new_status = deployment.get("status")
        if not new_status or new_status == prev_status:
            return
        meta = deployment.get("metadata") if isinstance(deployment.get("metadata"), dict) else {}
        if new_status == "running":
            event = "running"
        elif new_status == "stopped":
            event = "stopped"
        elif new_status == "terminated":
            event = "terminated"
        elif new_status == "failed":
            event = "timed_out" if meta.get("provision_timed_out") else "failed"
        elif new_status == "provisioning":
            event = "initiated"
        else:
            return
        uid = str(deployment.get("user_id") or "")
        emit_deployment_lifecycle_notification(
            event,
            user_id=uid,
            deployment=deployment,
            previous_status=prev_status,
            error_message=deployment.get("error_message"),
        )
        if repo is not None:
            record_deployment_lifecycle_event(
                repo,
                event,
                user_id=uid,
                deployment=deployment,
                previous_status=prev_status,
                message=deployment.get("error_message"),
                metadata={"timed_out": bool(meta.get("provision_timed_out"))} if event == "timed_out" else None,
            )

    # ── Lifecycle ──────────────────────────────────────────────────────────────────────────────────────
    def stop(self, user_id: str, deployment_id: str) -> Dict[str, Any]:
        row = self._get_row(user_id, deployment_id)
        if row["status"] != "running":
            raise DeploymentStateError(f"Only running deployments can be stopped (current: {row['status']}).")
        provider = self.registry.get(row["provider_id"])
        self._run(provider.pause_instance(row["provider_instance_id"]), provider.provider_id)
        return self._sync(row, fallback_status="stopped")

    def resume(self, user_id: str, deployment_id: str) -> Dict[str, Any]:
        row = self._get_row(user_id, deployment_id)
        if row["status"] != "stopped":
            raise DeploymentStateError(f"Only stopped deployments can be resumed (current: {row['status']}).")
        self._require_positive_wallet_balance(user_id)
        provider = self.registry.get(row["provider_id"])
        # Stamped before the provider call: the reconciler times out 'provisioning' from this, not created_at,
        # so a resumed instance is never released as stuck. Increment lifecycle_seq so post-resume transitions
        # carry a distinct outbox idempotency key.
        existing_meta = dict(row.get("metadata") or {})
        next_seq = int(existing_meta.get("lifecycle_seq") or 0) + 1
        meta = {**existing_meta, "provisioning_started_at": _now(), "lifecycle_seq": next_seq}
        row = self.repo.update(user_id, deployment_id, {"metadata": meta}) or {**row, "metadata": meta}
        self._run(provider.resume_instance(row["provider_instance_id"]), provider.provider_id)
        updated = self._sync(row, fallback_status="provisioning", emit_notification=False)
        resumed_status = updated.get("status")
        if resumed_status in ("provisioning", "running"):
            emit_deployment_lifecycle_notification(
                "resumed",
                user_id=user_id,
                deployment=updated,
                previous_status="stopped",
            )
            record_deployment_lifecycle_event(
                self.repo,
                "resumed",
                user_id=user_id,
                deployment=updated,
                previous_status="stopped",
                message=(
                    "GPU instance resumed and is running."
                    if resumed_status == "running"
                    else "GPU instance resumed and is provisioning."
                ),
            )
        elif resumed_status and resumed_status != "stopped":
            self._emit_transition_notification(updated, prev_status="stopped", repo=self.repo)
        return updated

    def terminate(self, user_id: str, deployment_id: str) -> Dict[str, Any]:
        row = self._get_row(user_id, deployment_id)
        prev_status = row["status"]
        if prev_status == "terminated":
            return row  # idempotent
        verified = True
        if row.get("provider_instance_id"):
            provider = self.registry.get(row["provider_id"])
            try:
                self._run(provider.terminate_instance(row["provider_instance_id"]), provider.provider_id)
            except ProviderInstanceNotFoundError:
                verified = False  # already gone at the provider: record it as terminated, stop time unconfirmed
        fields = _status_fields("terminated", row)
        updated = self._update_if_status(user_id, deployment_id, (prev_status,), fields, verified=verified)
        if updated is None:
            return self.repo.get(user_id, deployment_id) or {**row, **fields}
        emit_deployment_lifecycle_notification(
            "terminated",
            user_id=user_id,
            deployment=updated,
            previous_status=prev_status,
        )
        record_deployment_lifecycle_event(
            self.repo,
            "terminated",
            user_id=user_id,
            deployment=updated,
            previous_status=prev_status,
            message="GPU resources permanently released and deployment terminated.",
        )
        return updated
