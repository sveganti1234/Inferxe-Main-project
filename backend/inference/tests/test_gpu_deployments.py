"""
End-to-end GPU deployment flow on the mock provider: catalogue, provider selection, SSH key delivery,
provisioning, lifecycle, failure handling and cleanup. No real provider or database is touched.
"""

import asyncio
import base64
import json
import os
import sys
import threading
import time
import unittest
import urllib.parse
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import AsyncMock

os.environ["INFERXE_TEST_MODE"] = "1"
os.environ.setdefault("DATABASE_URL", "sqlite:///:memory:")
BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from fastapi.testclient import TestClient  # noqa: E402

from inference.gpu_deployment_service import (  # noqa: E402
    DeploymentNotFoundError,
    DeploymentProvisioningError,
    DeploymentRequestError,
    DeploymentStateError,
    GpuDeploymentService,
    InsufficientWalletBalanceError,
)
from inference.main import app  # noqa: E402
from inference.routes import get_gpu_deployment_service  # noqa: E402
from inference.supabase_config import SupabaseSettings  # noqa: E402
from inference.supabase_deployments import (  # noqa: E402
    DeploymentConflictError,
    DeploymentStoreError,
    DeploymentStoreUnavailableError,
    PostgresDeploymentRepository,
    SupabaseDeploymentRepository,
    is_postgres_deployment_store_configured,
)
from providers.base import (  # noqa: E402
    ProviderCapacityUnavailableError,
    ProviderError,
    ProviderInstanceNotFoundError,
    ProviderTimeoutError,
)
from providers.mock_adapter import MockGpuProvider  # noqa: E402
from providers.registry import ProviderRegistry  # noqa: E402
from providers.types import InstanceStatusEnum  # noqa: E402

PUBKEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBhR9sGt4h2bNnS7m1y5xq3TQ9c3gJ0wq3c0k8l6vL2s alice@laptop"


class InMemoryDeploymentRepo:
    """Same contract as SupabaseDeploymentRepository, backed by a dict."""

    def __init__(self):
        self.rows = {}
        self.events = []
        self._event_tick = 0
        self.fail_updates = False

    def create(self, row):
        key = row.get("idempotency_key")
        if key and any(r["user_id"] == row["user_id"] and r.get("idempotency_key") == key for r in self.rows.values()):
            raise DeploymentConflictError("duplicate")
        stored = {"created_at": "2026-11-25T00:00:00+00:00", "updated_at": None, "provider_instance_id": None,
                  "ssh_host": None, "ssh_port": None, "ssh_username": None, "endpoint_url": None,
                  "error_message": None, **row}
        self.rows[row["id"]] = stored
        return dict(stored)

    def get(self, user_id, deployment_id):
        row = self.rows.get(str(deployment_id))
        return dict(row) if row and row["user_id"] == user_id else None

    def get_by_idempotency_key(self, user_id, key):
        return next((dict(r) for r in self.rows.values()
                     if r["user_id"] == user_id and r.get("idempotency_key") == key), None)

    def list(self, user_id):
        return [dict(r) for r in self.rows.values() if r["user_id"] == user_id and r.get("provider_id")]

    def update(self, user_id, deployment_id, fields):
        if self.fail_updates:
            raise DeploymentStoreUnavailableError("db down")
        row = self.rows.get(str(deployment_id))
        if not row or row["user_id"] != user_id:
            return None
        row.update(fields)
        return dict(row)

    def update_if_status(self, user_id, deployment_id, expected_statuses, fields):
        if self.fail_updates:
            raise DeploymentStoreUnavailableError("db down")
        row = self.rows.get(str(deployment_id))
        if not row or row["user_id"] != user_id or row.get("status") not in set(expected_statuses):
            return None
        return self.update(user_id, deployment_id, fields)

    def record_event(self, event):
        dep_id = str(event["deployment_id"])
        idem = event.get("idempotency_key")
        if idem and any(e["deployment_id"] == dep_id and e.get("idempotency_key") == idem for e in self.events):
            return None
        self._event_tick += 1
        minute, second = divmod(self._event_tick, 60)
        created_at = f"2026-12-14T12:{minute % 60:02d}:{second:02d}.000000+00:00"
        stored = {
            "id": str(uuid.uuid4()),
            "deployment_id": dep_id,
            "user_id": event["user_id"],
            "event_type": event["event_type"],
            "previous_status": event.get("previous_status"),
            "new_status": event["new_status"],
            "provider_id": event.get("provider_id"),
            "provider_instance_id": event.get("provider_instance_id"),
            "message": event.get("message"),
            "metadata": dict(event.get("metadata") or {}),
            "idempotency_key": idem,
            "created_at": created_at,
        }
        self.events.append(stored)
        return dict(stored)

    def list_events(self, user_id, deployment_id, limit=50, offset=0):
        dep_id = str(deployment_id)
        matching = [
            dict(e) for e in self.events
            if e["deployment_id"] == dep_id and e["user_id"] == user_id
        ]
        matching.sort(key=lambda e: (e["created_at"], e["id"]), reverse=True)
        sliced = matching[offset:offset + limit]
        return {"events": sliced, "has_more": len(matching) > offset + limit}


class FakeSshRepo:
    def __init__(self):
        self.keys = {}

    def add(self, user_id, public_key=PUBKEY):
        key_id = uuid.uuid4()
        self.keys[(user_id, key_id)] = SimpleNamespace(id=key_id, public_key=public_key, fingerprint="SHA256:test" + str(key_id)[:6])
        return key_id

    def get_ssh_key_by_id(self, user_id, key_id):
        return self.keys.get((user_id, key_id))


def _mock(registry: ProviderRegistry) -> MockGpuProvider:
    return cast(MockGpuProvider, registry.get("mock"))


def make_service(enabled=("mock",), timeout=5.0, wallet_checker=None):
    registry = ProviderRegistry(enabled=list(enabled))
    repo, ssh = InMemoryDeploymentRepo(), FakeSshRepo()
    return GpuDeploymentService(
        repo=cast(Any, repo),
        ssh_repo=cast(Any, ssh),
        registry=registry,
        provider_timeout=timeout,
        wallet_checker=wallet_checker,
    ), repo, ssh, registry


def _make_secondary_provider():
    """Self-contained secondary cloud stub so deployment tests stay independent of optional plugins."""
    from providers.base import BaseGpuProvider
    from providers.types import GpuOffering, InstanceHandle, InstanceStatus, PricingTypeEnum, ProvisionRequest

    class _SecondaryCloudProvider(BaseGpuProvider):
        supports_ssh_keys = False
        supports_notebooks = False

        @property
        def provider_id(self) -> str:
            return "stubcloud"

        @property
        def display_name(self) -> str:
            return "Stub Cloud"

        async def list_offerings(self):
            return [
                GpuOffering(
                    gpu_id="l4", name="NVIDIA L4", provider_id=self.provider_id, vram_gb=24,
                    memory_bandwidth_gbps=300.0, architecture="Ada Lovelace", tensor_tflops_fp16=242.0,
                    tensor_tflops_fp8=485.0, hourly_price_inr=41.0, hourly_price_usd=0.44,
                    pricing_type=PricingTypeEnum.ON_DEMAND, region="in-south-1", available_quantity=5, is_available=True,
                ),
                GpuOffering(
                    gpu_id="a100-80gb", name="NVIDIA A100 80GB", provider_id=self.provider_id, vram_gb=80,
                    memory_bandwidth_gbps=2039.0, architecture="Ampere", tensor_tflops_fp16=312.0,
                    tensor_tflops_fp8=624.0, hourly_price_inr=235.0, hourly_price_usd=2.49,
                    pricing_type=PricingTypeEnum.ON_DEMAND, region="in-south-1", available_quantity=5, is_available=True,
                ),
            ]

        async def check_availability(self, gpu_id: str, region=None) -> bool:
            return gpu_id in ("l4", "a100-80gb")

        async def provision_instance(self, request: ProvisionRequest) -> InstanceHandle:
            raise ProviderError("stub", provider_id=self.provider_id)

        async def get_instance_status(self, provider_instance_id: str) -> InstanceStatus:
            raise ProviderError("stub", provider_id=self.provider_id)

        async def pause_instance(self, provider_instance_id: str) -> bool:
            return True

        async def resume_instance(self, provider_instance_id: str) -> bool:
            return True

        async def terminate_instance(self, provider_instance_id: str) -> bool:
            return True

    return _SecondaryCloudProvider()


class TestCatalogueAndSelection(unittest.TestCase):
    def test_offerings_come_only_from_enabled_providers_and_expose_supports_notebooks(self):
        service, _, _, registry = make_service(enabled=("mock", "stubcloud"))
        registry.register(_make_secondary_provider())
        offerings = service.list_offerings()
        self.assertTrue(offerings)
        self.assertEqual({o.provider_id for o in offerings}, {"mock", "stubcloud"})
        self.assertTrue(all(o.supports_notebooks is True for o in offerings if o.provider_id == "mock"))
        self.assertTrue(all(o.supports_notebooks is False for o in offerings if o.provider_id == "stubcloud"))

    def test_select_offering_rejects_per_offering_unsupported_notebooks(self):
        registry = ProviderRegistry(enabled=["mock"])
        mock = registry.get("mock")
        orig_list = mock.list_offerings

        async def with_unsupported_offering():
            offers = await orig_list()
            return [o.model_copy(update={"supports_notebooks": False}) if o.gpu_id == "l4" else o for o in offers]

        mock.list_offerings = with_unsupported_offering
        with self.assertRaises(ProviderError) as ctx:
            asyncio.run(registry.select_offering("l4", provider_id="mock", notebook=True))
        self.assertEqual(ctx.exception.status_code, 400)
        with self.assertRaises(ProviderCapacityUnavailableError):
            asyncio.run(registry.select_offering("l4", notebook=True))

    def test_cheapest_enabled_provider_wins_unless_one_is_requested(self):
        registry = ProviderRegistry(enabled=["mock", "stubcloud"])
        registry.register(_make_secondary_provider())
        provider, offer = asyncio.run(registry.select_offering("a100-80gb"))
        self.assertEqual((provider.provider_id, offer.hourly_price_inr), ("mock", 220.0))  # stubcloud lists 235
        provider, offer = asyncio.run(registry.select_offering("a100-80gb", provider_id="stubcloud"))
        self.assertEqual((provider.provider_id, offer.hourly_price_inr), ("stubcloud", 235.0))

    def test_unknown_gpu_and_disabled_provider_are_rejected(self):
        registry = ProviderRegistry(enabled=["mock"])
        registry.register(_make_secondary_provider())
        with self.assertRaises(ProviderCapacityUnavailableError):
            asyncio.run(registry.select_offering("tpu-v5"))
        with self.assertRaises(ProviderError):
            asyncio.run(registry.select_offering("l4", provider_id="stubcloud"))


class TestProvisioning(unittest.TestCase):
    def test_launch_delivers_ssh_key_and_stores_instance_details(self):
        service, repo, ssh, registry = make_service()
        key_id = ssh.add("alice")
        row = service.create("alice", name="llm", model_name="Qwen/Qwen2.5-7B-Instruct", gpu_id="l40s", ssh_key_ids=[key_id])

        self.assertEqual(row["status"], "running")
        self.assertEqual(row["provider_id"], "mock")
        self.assertEqual(row["hourly_rate"], 118.0)  # server-side price from the offering
        self.assertTrue(row["provider_instance_id"].startswith("mock-inst-"))
        self.assertEqual((row["ssh_port"], row["ssh_username"]), (2222, "ubuntu"))
        self.assertTrue(row["ssh_host"])
        self.assertEqual(row["metadata"]["ssh_keys"][0]["id"], str(key_id))
        mock = _mock(registry)
        self.assertEqual(mock.authorized_keys[row["provider_instance_id"]], [PUBKEY])

    def test_ssh_key_of_another_customer_is_rejected_before_anything_is_created(self):
        service, repo, ssh, registry = make_service()
        bobs_key = ssh.add("bob")
        with self.assertRaises(DeploymentRequestError):
            service.create("alice", name="x", model_name="m", gpu_id="l4", ssh_key_ids=[bobs_key])
        self.assertEqual(repo.rows, {})
        self.assertEqual(_mock(registry)._instances, {})

    def test_create_blocked_without_positive_wallet_balance(self):
        for bad_balance in (0.0, -25.0, None):
            service, repo, _, registry = make_service(wallet_checker=lambda _uid, val=bad_balance: val)
            with self.assertRaises(InsufficientWalletBalanceError):
                service.create("alice", name="x", model_name="m", gpu_id="l4")
            self.assertEqual(repo.rows, {})
            self.assertEqual(_mock(registry)._instances, {})

        ok_service, ok_repo, _, ok_registry = make_service(wallet_checker=lambda _uid: 50.0)
        row = ok_service.create("alice", name="x", model_name="m", gpu_id="l4")
        self.assertEqual(row["status"], "running")
        self.assertEqual(len(ok_repo.rows), 1)
        self.assertEqual(len(_mock(ok_registry)._instances), 1)

    def test_resume_blocked_without_positive_wallet_balance(self):
        balance = [100.0]
        service, repo, _, _ = make_service(wallet_checker=lambda _uid: balance[0])
        row = service.create("alice", name="x", model_name="m", gpu_id="l4")
        stopped = service.stop("alice", row["id"])
        self.assertEqual(stopped["status"], "stopped")

        balance[0] = 0.0
        with self.assertRaises(InsufficientWalletBalanceError):
            service.resume("alice", row["id"])
        self.assertEqual(repo.rows[row["id"]]["status"], "stopped")

        balance[0] = 15.0
        resumed = service.resume("alice", row["id"])
        self.assertEqual(resumed["status"], "running")

    def test_idempotency_replay_still_returns_existing_deployment_when_balance_is_zero(self):
        balance = [100.0]
        service, _, _, registry = make_service(wallet_checker=lambda _uid: balance[0])
        first = service.create("alice", name="x", model_name="m", gpu_id="l4", idempotency_key="idem-wallet-1")
        balance[0] = 0.0
        second = service.create("alice", name="x", model_name="m", gpu_id="l4", idempotency_key="idem-wallet-1")
        self.assertEqual(first["id"], second["id"])
        self.assertEqual(len(_mock(registry)._instances), 1)

    def test_ssh_keys_refused_for_provider_without_support(self):
        service, repo, ssh, registry = make_service(enabled=("stubcloud",))
        registry.register(_make_secondary_provider())
        key_id = ssh.add("alice")
        with self.assertRaises(DeploymentRequestError):
            service.create("alice", name="x", model_name="m", gpu_id="l4", ssh_key_ids=[key_id])
        self.assertEqual(repo.rows, {})

    def test_idempotency_key_returns_same_deployment_without_second_instance(self):
        service, repo, _, registry = make_service()
        first = service.create("alice", name="x", model_name="m", gpu_id="l4", idempotency_key="retry-key-123")
        second = service.create("alice", name="x", model_name="m", gpu_id="l4", idempotency_key="retry-key-123")
        self.assertEqual(first["id"], second["id"])
        self.assertEqual(len(_mock(registry)._instances), 1)

    def test_provider_failure_marks_deployment_failed(self):
        service, repo, _, registry = make_service()
        registry.get("mock").provision_instance = AsyncMock(side_effect=ProviderError("boom", provider_id="mock"))
        with self.assertRaises(DeploymentProvisioningError) as ctx:
            service.create("alice", name="x", model_name="m", gpu_id="l4")
        stored = repo.rows[ctx.exception.deployment["id"]]
        self.assertEqual(stored["status"], "failed")
        self.assertEqual(stored["error_message"], "boom")

    def test_provider_timeout_marks_failed_and_flags_manual_check(self):
        service, repo, _, registry = make_service(timeout=0.05)

        async def slow(request: Any) -> Any:
            await asyncio.sleep(1)

        registry.get("mock").provision_instance = slow
        with self.assertRaises(DeploymentProvisioningError) as ctx:
            service.create("alice", name="x", model_name="m", gpu_id="l4")
        self.assertIsInstance(ctx.exception.cause, ProviderTimeoutError)
        stored = repo.rows[ctx.exception.deployment["id"]]
        self.assertEqual(stored["status"], "failed")
        self.assertIn("manual check", stored["error_message"])
        self.assertTrue(stored["metadata"]["provision_timed_out"])
        self.assertTrue(stored["metadata"]["reconciliation_required"])

    def test_provider_timeout_finds_and_releases_late_created_instance(self):
        service, repo, _, registry = make_service(timeout=0.05)
        mock = _mock(registry)
        orig_provision = mock.provision_instance
        created_handles = {}

        async def slow_that_provisions(request):
            handle = await orig_provision(request)
            created_handles[request.deployment_id] = handle
            await asyncio.sleep(1)
            return handle

        mock.provision_instance = slow_that_provisions
        mock.find_instance_by_deployment = AsyncMock(side_effect=lambda dep_id: created_handles.get(dep_id))
        try:
            with self.assertRaises(DeploymentProvisioningError) as ctx:
                service.create("alice", name="x", model_name="m", gpu_id="l4", idempotency_key="timeout-reconcile-1")
            stored = repo.rows[ctx.exception.deployment["id"]]
            self.assertEqual(stored["status"], "failed")
            self.assertEqual(stored["provider_instance_id"], created_handles[stored["id"]].provider_instance_id)
            self.assertFalse(stored["metadata"]["reconciliation_required"])
            self.assertEqual(
                mock._instances[stored["provider_instance_id"]].status,
                InstanceStatusEnum.TERMINATED,
            )
            # Retrying the same idempotency key returns the failed row without re-provisioning.
            retried = service.create("alice", name="x", model_name="m", gpu_id="l4", idempotency_key="timeout-reconcile-1")
            self.assertEqual(retried["id"], stored["id"])
            self.assertEqual(len(mock._instances), 1)
        finally:
            delattr(mock, "find_instance_by_deployment")

    def test_provider_timeout_marks_orphaned_when_post_timeout_cleanup_fails(self):
        service, repo, _, registry = make_service(timeout=0.05)
        mock = _mock(registry)

        async def slow(request: Any) -> Any:
            await asyncio.sleep(1)

        mock.provision_instance = slow
        mock.find_instance_by_deployment = AsyncMock(return_value="mock-inst-late")
        mock.terminate_instance = AsyncMock(side_effect=ProviderError("terminate down", provider_id="mock"))
        try:
            with self.assertRaises(DeploymentProvisioningError) as ctx:
                service.create("alice", name="x", model_name="m", gpu_id="l4")
            stored = repo.rows[ctx.exception.deployment["id"]]
            self.assertEqual(stored["status"], "failed")
            self.assertEqual(stored["provider_instance_id"], "mock-inst-late")
            self.assertTrue(stored["metadata"]["orphaned_instance"])
            self.assertTrue(stored["metadata"]["reconciliation_required"])
        finally:
            delattr(mock, "find_instance_by_deployment")

    def test_unexpected_provider_exception_marks_deployment_failed(self):
        service, repo, _, registry = make_service()
        registry.get("mock").provision_instance = AsyncMock(side_effect=RuntimeError("unexpected crash"))
        with self.assertRaises(DeploymentProvisioningError) as ctx:
            service.create("alice", name="x", model_name="m", gpu_id="l4")
        stored = repo.rows[ctx.exception.deployment["id"]]
        self.assertEqual(stored["status"], "failed")
        self.assertIn("RuntimeError", stored["error_message"])

    def test_failed_provider_handle_releases_instance_and_marks_failed(self):
        service, repo, _, registry = make_service()
        mock = _mock(registry)
        orig_provision = mock.provision_instance

        async def failed_handle(request):
            handle = await orig_provision(request)
            failed = handle.model_copy(update={"status": InstanceStatusEnum.FAILED})
            mock._instances[handle.provider_instance_id] = failed
            return failed

        mock.provision_instance = failed_handle
        with self.assertRaises(DeploymentProvisioningError) as ctx:
            service.create("alice", name="x", model_name="m", gpu_id="l4")
        stored = repo.rows[ctx.exception.deployment["id"]]
        self.assertEqual(stored["status"], "failed")
        self.assertEqual(mock._instances[stored["provider_instance_id"]].status, InstanceStatusEnum.TERMINATED)

    def test_db_update_failure_after_provider_error_does_not_mask_provider_error(self):
        service, repo, _, registry = make_service()
        repo.fail_updates = True
        registry.get("mock").provision_instance = AsyncMock(side_effect=ProviderError("boom", provider_id="mock"))
        with self.assertRaises(DeploymentProvisioningError) as ctx:
            service.create("alice", name="x", model_name="m", gpu_id="l4")
        self.assertIsInstance(ctx.exception.cause, ProviderError)
        self.assertEqual(ctx.exception.deployment["status"], "failed")

    def test_instance_is_released_when_it_cannot_be_recorded(self):
        service, repo, _, registry = make_service()
        mock = _mock(registry)
        repo.fail_updates = True
        with self.assertRaises(DeploymentStoreError):
            service.create("alice", name="x", model_name="m", gpu_id="l4")
        (instance,) = mock._instances.values()
        self.assertEqual(instance.status, InstanceStatusEnum.TERMINATED)

    def test_transient_db_update_failure_releases_instance_and_marks_row_terminated(self):
        service, repo, _, registry = make_service()
        mock = _mock(registry)
        orig_update = repo.update
        calls = {"n": 0}

        def fail_first_update(user_id, deployment_id, fields):
            calls["n"] += 1
            if calls["n"] == 1:
                raise DeploymentStoreUnavailableError("transient db error")
            return orig_update(user_id, deployment_id, fields)

        repo.update = fail_first_update
        with self.assertRaises(DeploymentStoreError):
            service.create("alice", name="x", model_name="m", gpu_id="l4", idempotency_key="transient-db-1")
        (instance,) = mock._instances.values()
        self.assertEqual(instance.status, InstanceStatusEnum.TERMINATED)
        (stored,) = repo.rows.values()
        self.assertEqual(stored["status"], "terminated")
        self.assertFalse(stored["metadata"]["reconciliation_required"])

    def test_db_update_failure_plus_cleanup_failure_records_orphaned_instance_id(self):
        service, repo, _, registry = make_service()
        mock = _mock(registry)
        orig_update = repo.update
        calls = {"n": 0}

        def fail_first_update(user_id, deployment_id, fields):
            calls["n"] += 1
            if calls["n"] == 1:
                raise DeploymentStoreUnavailableError("transient db error")
            return orig_update(user_id, deployment_id, fields)

        repo.update = fail_first_update
        mock.terminate_instance = AsyncMock(side_effect=ProviderError("cleanup failed", provider_id="mock"))
        with self.assertRaises(DeploymentStoreError):
            service.create("alice", name="x", model_name="m", gpu_id="l4")
        (stored,) = repo.rows.values()
        self.assertEqual(stored["status"], "failed")
        self.assertTrue(stored["metadata"]["orphaned_instance"])
        self.assertTrue(stored["metadata"]["reconciliation_required"])
        self.assertTrue(stored["metadata"]["orphaned_provider_instance_id"].startswith("mock-inst-"))

    def test_missing_row_on_record_update_releases_instance_and_raises(self):
        service, repo, _, registry = make_service()
        mock = _mock(registry)
        repo.update = lambda *_args, **_kwargs: None
        with self.assertRaises(DeploymentStoreError):
            service.create("alice", name="x", model_name="m", gpu_id="l4")
        (instance,) = mock._instances.values()
        self.assertEqual(instance.status, InstanceStatusEnum.TERMINATED)

    def test_release_treats_missing_provider_instance_as_already_released(self):
        service, repo, _, registry = make_service()
        mock = _mock(registry)
        orig_update = repo.update
        calls = {"n": 0}

        def fail_first_update(user_id, deployment_id, fields):
            calls["n"] += 1
            if calls["n"] == 1:
                raise DeploymentStoreUnavailableError("transient db error")
            return orig_update(user_id, deployment_id, fields)

        repo.update = fail_first_update
        mock.terminate_instance = AsyncMock(side_effect=ProviderInstanceNotFoundError("already gone", provider_id="mock"))
        with self.assertRaises(DeploymentStoreError):
            service.create("alice", name="x", model_name="m", gpu_id="l4")
        (stored,) = repo.rows.values()
        self.assertEqual(stored["status"], "terminated")
        self.assertFalse(stored["metadata"]["reconciliation_required"])

    def test_idempotency_key_rejects_mismatched_parameters(self):
        service, _, ssh, _ = make_service()
        key_id = ssh.add("alice")
        service.create(
            "alice",
            name="x",
            model_name="m",
            gpu_id="l4",
            ssh_key_ids=[key_id],
            idempotency_key="strict-key-1",
        )
        with self.assertRaises(DeploymentRequestError):
            service.create("alice", name="x", model_name="m", gpu_id="l40s", ssh_key_ids=[key_id], idempotency_key="strict-key-1")
        with self.assertRaises(DeploymentRequestError):
            service.create("alice", name="x", model_name="m", gpu_id="l4", provider_id="mock", ssh_key_ids=[key_id], idempotency_key="strict-key-1")
        with self.assertRaises(DeploymentRequestError):
            service.create("alice", name="x", model_name="m", gpu_id="l4", ssh_key_ids=[], idempotency_key="strict-key-1")
        with self.assertRaises(DeploymentRequestError):
            service.create("alice", name="x", model_name="m", gpu_id="l4", ssh_key_ids=[key_id], notebook=True, idempotency_key="strict-key-1")

    def test_concurrent_create_with_same_idempotency_key_provisions_once(self):
        service, repo, _, registry = make_service()
        mock = registry.get("mock")
        orig_provision = mock.provision_instance
        calls = {"n": 0}

        async def slow_provision(request):
            calls["n"] += 1
            await asyncio.sleep(0.05)
            return await orig_provision(request)

        mock.provision_instance = slow_provision
        with ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(service.create, "alice", "x", "m", "l4", idempotency_key="concurrent-dep-1")
            f2 = pool.submit(service.create, "alice", "x", "m", "l4", idempotency_key="concurrent-dep-1")
            r1, r2 = f1.result(timeout=5), f2.result(timeout=5)
        self.assertEqual(r1["id"], r2["id"])
        self.assertEqual(calls["n"], 1)
        self.assertEqual(len(repo.rows), 1)
        self.assertEqual(r1["status"], "running")
        self.assertEqual(r2["status"], "running")

    def test_delayed_provisioning_does_not_overwrite_terminated_and_releases_instance(self):
        service, repo, _, registry = make_service()
        mock = _mock(registry)
        orig_provision = mock.provision_instance
        entered = threading.Event()
        release_provider = threading.Event()
        seen_dep_ids = []

        async def slow_provision(request):
            seen_dep_ids.append(request.deployment_id)
            entered.set()
            release_provider.wait(timeout=5)
            return await orig_provision(request)

        mock.provision_instance = slow_provision
        with ThreadPoolExecutor(max_workers=1) as pool:
            fut = pool.submit(service.create, "alice", "race", "m", "l4", idempotency_key="race-term-1")
            self.assertTrue(entered.wait(timeout=5))
            dep_id = seen_dep_ids[0]
            terminated = service.terminate("alice", dep_id)
            self.assertEqual(terminated["status"], "terminated")
            release_provider.set()
            with self.assertRaises(DeploymentStateError):
                fut.result(timeout=5)

        stored = repo.rows[dep_id]
        self.assertEqual(stored["status"], "terminated")
        self.assertTrue(stored["provider_instance_id"])
        self.assertFalse(stored["metadata"]["reconciliation_required"])
        self.assertEqual(mock._instances[stored["provider_instance_id"]].status, InstanceStatusEnum.TERMINATED)

    def test_delayed_provisioning_does_not_overwrite_failed_and_releases_instance(self):
        service, repo, _, registry = make_service()
        mock = _mock(registry)
        orig_provision = mock.provision_instance
        entered = threading.Event()
        release_provider = threading.Event()
        seen_dep_ids = []

        async def slow_provision(request):
            seen_dep_ids.append(request.deployment_id)
            entered.set()
            release_provider.wait(timeout=5)
            return await orig_provision(request)

        mock.provision_instance = slow_provision
        with ThreadPoolExecutor(max_workers=1) as pool:
            fut = pool.submit(service.create, "alice", "race", "m", "l4", idempotency_key="race-fail-1")
            self.assertTrue(entered.wait(timeout=5))
            dep_id = seen_dep_ids[0]
            meta = dict(repo.rows[dep_id]["metadata"])
            repo.update_if_status(
                "alice",
                dep_id,
                ("provisioning",),
                {"status": "failed", "error_message": "Provisioning timed out.", "metadata": {**meta, "provision_timed_out": True}},
            )
            release_provider.set()
            with self.assertRaises(DeploymentStateError):
                fut.result(timeout=5)

        stored = repo.rows[dep_id]
        self.assertEqual(stored["status"], "failed")
        self.assertTrue(stored["metadata"]["provision_timed_out"])
        self.assertFalse(stored["metadata"]["reconciliation_required"])
        self.assertEqual(mock._instances[stored["provider_instance_id"]].status, InstanceStatusEnum.TERMINATED)

    def test_delayed_provisioning_records_orphan_if_post_race_release_fails(self):
        service, repo, _, registry = make_service()
        mock = registry.get("mock")
        orig_provision = mock.provision_instance
        entered = threading.Event()
        release_provider = threading.Event()
        seen_dep_ids = []

        async def slow_provision(request):
            seen_dep_ids.append(request.deployment_id)
            entered.set()
            release_provider.wait(timeout=5)
            return await orig_provision(request)

        mock.provision_instance = slow_provision
        mock.terminate_instance = AsyncMock(side_effect=ProviderError("cleanup failed", provider_id="mock"))
        with ThreadPoolExecutor(max_workers=1) as pool:
            fut = pool.submit(service.create, "alice", "race", "m", "l4", idempotency_key="race-orphan-1")
            self.assertTrue(entered.wait(timeout=5))
            dep_id = seen_dep_ids[0]
            service.terminate("alice", dep_id)
            release_provider.set()
            with self.assertRaises(DeploymentStateError):
                fut.result(timeout=5)

        stored = repo.rows[dep_id]
        self.assertEqual(stored["status"], "terminated")
        self.assertTrue(stored["metadata"]["orphaned_instance"])
        self.assertTrue(stored["metadata"]["reconciliation_required"])
        self.assertEqual(stored["metadata"]["orphaned_provider_instance_id"], stored["provider_instance_id"])

    def test_delayed_provider_error_does_not_overwrite_concurrent_termination(self):
        service, repo, _, registry = make_service()
        mock = registry.get("mock")
        entered = threading.Event()
        release_provider = threading.Event()
        seen_dep_ids = []

        async def failing_provision(request):
            seen_dep_ids.append(request.deployment_id)
            entered.set()
            release_provider.wait(timeout=5)
            raise ProviderError("delayed boom", provider_id="mock")

        mock.provision_instance = failing_provision
        with ThreadPoolExecutor(max_workers=1) as pool:
            fut = pool.submit(service.create, "alice", "race", "m", "l4", idempotency_key="race-err-1")
            self.assertTrue(entered.wait(timeout=5))
            dep_id = seen_dep_ids[0]
            service.terminate("alice", dep_id)
            release_provider.set()
            with self.assertRaises(DeploymentProvisioningError) as ctx:
                fut.result(timeout=5)

        self.assertEqual(ctx.exception.deployment["status"], "terminated")
        self.assertEqual(repo.rows[dep_id]["status"], "terminated")


class TestLifecycle(unittest.TestCase):
    def setUp(self):
        self.service, self.repo, _, self.registry = make_service()
        self.dep = self.service.create("alice", name="x", model_name="m", gpu_id="l4")

    def test_stop_resume_terminate(self):
        dep_id = self.dep["id"]
        self.assertEqual(self.service.stop("alice", dep_id)["status"], "stopped")
        with self.assertRaises(DeploymentStateError):
            self.service.stop("alice", dep_id)
        self.assertEqual(self.service.resume("alice", dep_id)["status"], "running")
        terminated = self.service.terminate("alice", dep_id)
        self.assertEqual(terminated["status"], "terminated")
        self.assertIsNotNone(terminated["stopped_at"])
        self.assertEqual(self.service.terminate("alice", dep_id)["status"], "terminated")  # idempotent
        instance = _mock(self.registry)._instances[self.dep["provider_instance_id"]]
        self.assertEqual(instance.status, InstanceStatusEnum.TERMINATED)

    def test_get_marks_vanished_instance_terminated(self):
        _mock(self.registry)._instances.clear()
        row = self.service.get("alice", self.dep["id"])
        self.assertEqual(row["status"], "terminated")

    def test_other_customers_cannot_see_or_act(self):
        for action in (self.service.get, self.service.stop, self.service.terminate):
            with self.assertRaises(DeploymentNotFoundError):
                action("bob", self.dep["id"])

    def test_list_refreshes_only_provisioning_rows(self):
        self.repo.rows[self.dep["id"]]["status"] = "provisioning"  # as a real provider reports right after create
        status_calls = AsyncMock(wraps=self.registry.get("mock").get_instance_status)
        self.registry.get("mock").get_instance_status = status_calls
        self.assertEqual(self.service.list("alice")[0]["status"], "running")
        self.service.list("alice")  # now running: no further provider call
        self.assertEqual(status_calls.await_count, 1)

    def test_status_sync_failure_keeps_stored_state(self):
        self.registry.get("mock").get_instance_status = AsyncMock(side_effect=ProviderError("down"))
        self.assertEqual(self.service.get("alice", self.dep["id"])["status"], "running")

    def test_unregistered_provider_row_does_not_break_the_list(self):
        self.repo.rows[self.dep["id"]].update(status="provisioning", provider_id="retired-provider")
        self.assertEqual(self.service.list("alice")[0]["status"], "provisioning")


class TestMockDisabledInProduction(unittest.TestCase):
    def test_mock_is_never_offered_in_production(self):
        from unittest.mock import patch
        with patch.dict(os.environ, {"GPU_PROVIDERS": "mock,stubcloud", "INFERXE_ENV": "production"}):
            reg = ProviderRegistry()
            reg.register(_make_secondary_provider())
            self.assertEqual([p.provider_id for p in reg.enabled_providers()], ["stubcloud"])
        with patch.dict(os.environ, {"GPU_PROVIDERS": "mock", "INFERXE_ENV": "development"}):
            self.assertEqual([p.provider_id for p in ProviderRegistry().enabled_providers()], ["mock"])


def _jwt(sub):
    enc = lambda d: base64.urlsafe_b64encode(json.dumps(d).encode()).decode().rstrip("=")  # noqa: E731
    return f"{enc({'alg': 'RS256', 'typ': 'JWT'})}.{enc({'sub': sub, 'token_use': 'id', 'exp': int(time.time()) + 3600})}.sig"


class TestApi(unittest.TestCase):
    def setUp(self):
        self.service, self.repo, self.ssh, self.registry = make_service()
        app.dependency_overrides[get_gpu_deployment_service] = lambda: self.service
        self.client = TestClient(app)
        self.auth = {"Authorization": f"Bearer {_jwt('alice')}"}

    def tearDown(self):
        app.dependency_overrides.clear()

    def test_full_flow_over_http(self):
        offerings = self.client.get("/api/v1/gpu/offerings").json()["offerings"]
        self.assertIn("l40s", {o["gpu_id"] for o in offerings})

        key_id = self.ssh.add("alice")
        resp = self.client.post("/api/v1/gpu/deployments", headers=self.auth, json={
            "name": "llm", "model_name": "m", "gpu_id": "l40s", "ssh_key_ids": [str(key_id)],
        })
        self.assertEqual(resp.status_code, 201, resp.text)
        body = resp.json()
        self.assertEqual(body["status"], "running")
        self.assertEqual(body["ssh"]["command"], f"ssh -p 2222 ubuntu@{body['ssh']['host']}")
        self.assertEqual(body["ssh_key_ids"], [str(key_id)])

        dep_url = f"/api/v1/gpu/deployments/{body['id']}"
        self.assertEqual(self.client.get("/api/v1/gpu/deployments", headers=self.auth).json()["deployments"][0]["id"], body["id"])
        self.assertEqual(self.client.post(dep_url + "/stop", headers=self.auth).json()["status"], "stopped")
        self.assertIsNone(self.client.get(dep_url, headers=self.auth).json()["ssh"])  # no SSH details while stopped
        self.assertEqual(self.client.post(dep_url + "/resume", headers=self.auth).json()["status"], "running")
        self.assertEqual(self.client.delete(dep_url, headers=self.auth).json()["status"], "terminated")
        other = {"Authorization": f"Bearer {_jwt('bob')}"}
        self.assertEqual(self.client.get(dep_url, headers=other).status_code, 404)
        self.assertEqual(self.client.get(dep_url + "/events", headers=other).status_code, 404)

        events_resp = self.client.get(dep_url + "/events", headers=self.auth)
        self.assertEqual(events_resp.status_code, 200, events_resp.text)
        events = events_resp.json()["events"]
        self.assertEqual(
            [e["event_type"] for e in events],
            ["terminated", "resumed", "stopped", "running", "initiated"],
        )
        self.assertEqual(events[0]["new_status"], "terminated")
        self.assertEqual(events[0]["previous_status"], "running")

        page1 = self.client.get(dep_url + "/events?limit=2&offset=0", headers=self.auth).json()
        page2 = self.client.get(dep_url + "/events?limit=2&offset=2", headers=self.auth).json()
        self.assertEqual(len(page1["events"]), 2)
        self.assertTrue(page1["has_more"])
        self.assertEqual(len(page2["events"]), 2)
        self.assertTrue(page2["has_more"])

    def test_failed_stop_or_terminate_does_not_add_false_history_event(self):
        resp = self.client.post("/api/v1/gpu/deployments", headers=self.auth, json={
            "name": "stable-gpu", "model_name": "m", "gpu_id": "l4",
        })
        self.assertEqual(resp.status_code, 201)
        dep_id = resp.json()["id"]
        dep_url = f"/api/v1/gpu/deployments/{dep_id}"

        self.registry.get("mock").pause_instance = AsyncMock(side_effect=ProviderError("pause failed"))
        self.assertEqual(self.client.post(dep_url + "/stop", headers=self.auth).status_code, 502)

        self.registry.get("mock").terminate_instance = AsyncMock(side_effect=ProviderError("terminate failed"))
        self.assertEqual(self.client.delete(dep_url, headers=self.auth).status_code, 502)

        events = self.client.get(dep_url + "/events", headers=self.auth).json()["events"]
        self.assertEqual([e["event_type"] for e in events], ["running", "initiated"])

    def test_requires_login_and_valid_input(self):
        self.assertEqual(self.client.post("/api/v1/gpu/deployments", json={"name": "x", "model_name": "m", "gpu_id": "l4"}).status_code, 401)
        bad = self.client.post("/api/v1/gpu/deployments", headers=self.auth,
                               json={"name": "x", "model_name": "m", "gpu_id": "l4", "ssh_key_ids": ["not-a-uuid"]})
        self.assertEqual(bad.status_code, 422)
        self.assertEqual(self.client.post("/api/v1/gpu/deployments", headers=self.auth,
                                          json={"name": "x", "model_name": "m", "gpu_id": "tpu"}).status_code, 409)

    def test_provider_failure_returns_failed_deployment_without_leaking_provider_text(self):
        self.registry.get("mock").provision_instance = AsyncMock(side_effect=ProviderError("secret upstream detail"))
        resp = self.client.post("/api/v1/gpu/deployments", headers=self.auth, json={"name": "x", "model_name": "m", "gpu_id": "l4"})
        self.assertEqual(resp.status_code, 502)
        detail = resp.json()["detail"]
        self.assertEqual(detail["deployment"]["status"], "failed")
        self.assertNotIn("secret upstream detail", detail["message"])

    def test_create_and_resume_return_402_when_wallet_balance_is_not_positive(self):
        balance = [0.0]
        gated_service, _, _, _ = make_service(wallet_checker=lambda _uid: balance[0])
        app.dependency_overrides[get_gpu_deployment_service] = lambda: gated_service

        blocked = self.client.post("/api/v1/gpu/deployments", headers=self.auth, json={"name": "x", "model_name": "m", "gpu_id": "l4"})
        self.assertEqual(blocked.status_code, 402, blocked.text)
        self.assertIn("wallet balance", blocked.json()["detail"].lower())

        balance[0] = 250.0
        created = self.client.post("/api/v1/gpu/deployments", headers=self.auth, json={"name": "x", "model_name": "m", "gpu_id": "l4"})
        self.assertEqual(created.status_code, 201, created.text)
        dep_id = created.json()["id"]
        self.assertEqual(self.client.post(f"/api/v1/gpu/deployments/{dep_id}/stop", headers=self.auth).json()["status"], "stopped")

        balance[0] = 0.0
        resume_blocked = self.client.post(f"/api/v1/gpu/deployments/{dep_id}/resume", headers=self.auth)
        self.assertEqual(resume_blocked.status_code, 402, resume_blocked.text)

    def test_wallet_checker_unavailable_returns_503(self):
        def _broken_wallet(_uid: str):
            raise DeploymentStoreUnavailableError("wallet lookup unavailable")

        broken_service, _, _, _ = make_service(wallet_checker=_broken_wallet)
        app.dependency_overrides[get_gpu_deployment_service] = lambda: broken_service
        resp = self.client.post("/api/v1/gpu/deployments", headers=self.auth, json={"name": "x", "model_name": "m", "gpu_id": "l4"})
        self.assertEqual(resp.status_code, 503, resp.text)


class TestSupabaseRepository(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.response: Any = (200, {}, b"[]")
        settings = SupabaseSettings(url="https://deploy-test.supabase.co", service_role_key="sb_secret_" + "deploy_test")

        def transport(method, url, headers, body, timeout):
            self.calls.append((method, url, body))
            if isinstance(self.response, Exception):
                raise self.response
            return self.response

        self.repo = SupabaseDeploymentRepository(settings=settings, transport=transport)

    def test_reads_and_writes_are_scoped_to_the_user(self):
        dep_id = str(uuid.uuid4())
        self.repo.get("alice", dep_id)
        self.repo.update("alice", dep_id, {"status": "running"})
        self.repo.update_if_status("alice", dep_id, ("provisioning",), {"status": "running"})
        for method, url, _ in self.calls:
            self.assertIn("user_id=eq.alice", url)
            self.assertIn(f"id=eq.{dep_id}", url)
        self.assertEqual(self.calls[1][0], "PATCH")
        self.assertIn("status=in.(provisioning)", urllib.parse.unquote(self.calls[2][1]))

    def test_errors_are_classified(self):
        self.response = (409, {}, json.dumps({"code": "23505", "message": "duplicate"}).encode())
        with self.assertRaises(DeploymentConflictError):
            self.repo.create({"id": "x"})
        self.response = TimeoutError()
        with self.assertRaises(DeploymentStoreUnavailableError):
            self.repo.list("alice")
        self.assertIsNone(self.repo.get("alice", "not-a-uuid"))

    def test_event_methods_target_deployment_events_and_ignore_conflicts(self):
        dep_id = str(uuid.uuid4())
        self.response = (409, {}, json.dumps({"code": "23505", "message": "duplicate"}).encode())
        res = self.repo.record_event({
            "deployment_id": dep_id,
            "user_id": "alice",
            "event_type": "running",
            "previous_status": "provisioning",
            "new_status": "running",
            "idempotency_key": f"dep:{dep_id}:seq:0:running:provisioning",
        })
        self.assertIsNone(res)
        self.assertEqual(self.calls[0][0], "POST")
        self.assertIn("/deployment_events", self.calls[0][1])

        self.response = (200, {}, b"[]")
        page = self.repo.list_events("alice", dep_id, limit=10, offset=5)
        self.assertEqual(page, {"events": [], "has_more": False})
        self.assertIn("/deployment_events", self.calls[1][1])
        self.assertIn(f"deployment_id=eq.{dep_id}", self.calls[1][1])
        self.assertIn("user_id=eq.alice", self.calls[1][1])
        self.assertIn("order=created_at.desc,id.desc", self.calls[1][1])

    def test_coupon_and_order_methods_use_scoped_rest_queries(self):
        dep_id = str(uuid.uuid4())
        self.response = (200, {}, json.dumps([{"code": "INFERXE10", "discount_type": "percent"}]).encode())
        coupon = self.repo.get_coupon(" inferxe10 ")
        self.assertEqual(coupon["code"], "INFERXE10")
        self.assertIn("/coupons", self.calls[0][1])
        self.assertIn("code=eq.INFERXE10", self.calls[0][1])

        self.response = (200, {}, json.dumps([
            {"user_id": "alice", "status": "reserved"},
            {"user_id": "bob", "status": "applied"},
        ]).encode())
        counts = self.repo.count_coupon_redemptions("INFERXE10", "alice")
        self.assertEqual(counts, {"total": 2, "user": 1})
        self.assertIn("/coupon_redemptions", self.calls[1][1])

        self.response = (200, {}, json.dumps([{"id": "ord-1", "deployment_id": dep_id, "details": "{}"}]).encode())
        order = self.repo.upsert_linked_order({
            "user_id": "alice", "deployment_id": dep_id, "order_number": "ORD-1", "total_cost": 100.0,
        })
        self.assertEqual(order["id"], "ord-1")
        self.assertIn("user_id=eq.alice", self.calls[2][1])
        self.assertIn(f"deployment_id=eq.{dep_id}", self.calls[2][1])


class TestPostgresDeploymentRepository(unittest.TestCase):
    def setUp(self):
        from sqlalchemy import create_engine, text
        self.engine = create_engine("sqlite:///:memory:")
        with self.engine.begin() as conn:
            conn.execute(text("""
                CREATE TABLE deployments (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    organization_id TEXT,
                    listing_id TEXT,
                    name TEXT NOT NULL,
                    model_name TEXT NOT NULL,
                    gpu_model TEXT NOT NULL,
                    region TEXT NOT NULL,
                    status TEXT NOT NULL,
                    hourly_rate NUMERIC NOT NULL,
                    currency TEXT NOT NULL DEFAULT 'INR',
                    provider_id TEXT,
                    provider_instance_id TEXT,
                    endpoint_url TEXT,
                    ssh_host TEXT,
                    ssh_port INTEGER,
                    ssh_username TEXT,
                    error_message TEXT,
                    idempotency_key TEXT,
                    last_status_sync_at TIMESTAMP,
                    started_at TIMESTAMP,
                    stopped_at TIMESTAMP,
                    metadata TEXT NOT NULL DEFAULT '{}',
                    created_at TIMESTAMP NOT NULL,
                    updated_at TIMESTAMP NOT NULL
                )
            """))
            conn.execute(text("""
                CREATE UNIQUE INDEX uq_dep_user_idem ON deployments (user_id, idempotency_key)
                WHERE idempotency_key IS NOT NULL
            """))
            conn.execute(text("""
                CREATE TABLE deployment_events (
                    id TEXT PRIMARY KEY,
                    deployment_id TEXT NOT NULL,
                    user_id TEXT NOT NULL,
                    event_type TEXT NOT NULL,
                    previous_status TEXT,
                    new_status TEXT NOT NULL,
                    provider_id TEXT,
                    provider_instance_id TEXT,
                    message TEXT,
                    metadata TEXT NOT NULL DEFAULT '{}',
                    idempotency_key TEXT,
                    created_at TIMESTAMP NOT NULL
                )
            """))
            conn.execute(text("""
                CREATE UNIQUE INDEX uq_evt_idem ON deployment_events (deployment_id, idempotency_key)
                WHERE idempotency_key IS NOT NULL
            """))
        self.repo = PostgresDeploymentRepository(engine=self.engine)

    def test_test_mode_never_enables_live_pg_store(self):
        self.assertFalse(is_postgres_deployment_store_configured())

    def test_list_preserves_statuses_and_enforces_tenant_isolation(self):
        self.repo.create({
            "user_id": "alice", "name": "d-run", "model_name": "m", "gpu_model": "L4",
            "region": "in-south-1", "status": "running", "hourly_rate": 41, "currency": "INR",
            "provider_id": "mock", "created_at": "2026-12-14T05:19:02+00:00",
        })
        self.repo.create({
            "user_id": "alice", "name": "d-stop", "model_name": "m", "gpu_model": "L4",
            "region": "in-south-1", "status": "stopped", "hourly_rate": 41, "currency": "INR",
            "provider_id": "mock", "created_at": "2026-12-14T05:23:07+00:00",
        })
        self.repo.create({
            "user_id": "alice", "name": "d-term", "model_name": "m", "gpu_model": "L40S",
            "region": "in-south-1", "status": "terminated", "hourly_rate": 118, "currency": "INR",
            "provider_id": "mock", "created_at": "2026-12-14T05:23:20+00:00",
        })
        self.repo.create({
            "user_id": "alice", "name": "d-legacy", "model_name": "m", "gpu_model": "L4",
            "region": "Mumbai", "status": "provisioning", "hourly_rate": 60, "currency": "INR",
            "provider_id": None, "created_at": "2026-11-23T04:09:45+00:00",
        })
        self.repo.create({
            "user_id": "bob", "name": "bob-dep", "model_name": "m", "gpu_model": "H100",
            "region": "in-south-1", "status": "running", "hourly_rate": 330, "currency": "INR",
            "provider_id": "mock",
        })
        rows = self.repo.list("alice")
        self.assertEqual([r["name"] for r in rows], ["d-term", "d-stop", "d-run"])
        self.assertEqual([r["status"] for r in rows], ["terminated", "stopped", "running"])

    def test_crud_idempotency_events_and_guards(self):
        created = self.repo.create({
            "user_id": "alice", "name": "dep-1", "model_name": "m", "gpu_model": "L4",
            "region": "in-south-1", "status": "provisioning", "hourly_rate": 41, "currency": "INR ",
            "provider_id": "mock", "idempotency_key": "idem-1",
            "metadata": {"gpu_id": "l4"},
        })
        self.assertEqual(created["currency"], "INR")
        self.assertEqual(created["metadata"], {"gpu_id": "l4"})
        with self.assertRaises(DeploymentConflictError):
            self.repo.create({
                "user_id": "alice", "name": "dep-1", "model_name": "m", "gpu_model": "L4",
                "region": "in-south-1", "status": "provisioning", "hourly_rate": 41, "currency": "INR",
                "provider_id": "mock", "idempotency_key": "idem-1",
            })
        self.assertIsNone(self.repo.get("alice", "not-a-uuid"))
        self.assertIsNone(self.repo.get("bob", created["id"]))
        self.assertIsNone(self.repo.update_if_status("alice", created["id"], ("running",), {"status": "stopped"}))
        updated = self.repo.update_if_status("alice", created["id"], ("provisioning",), {"status": "running"})
        self.assertEqual(updated["status"], "running")

        evt1 = self.repo.record_event({
            "deployment_id": created["id"], "user_id": "alice", "event_type": "initiated",
            "previous_status": None, "new_status": "provisioning", "idempotency_key": "e1",
            "created_at": "2026-12-14T05:19:02+00:00",
        })
        self.assertIsNotNone(evt1)
        self.assertIsNone(self.repo.record_event({
            "deployment_id": created["id"], "user_id": "alice", "event_type": "initiated",
            "previous_status": None, "new_status": "provisioning", "idempotency_key": "e1",
        }))
        self.repo.record_event({
            "deployment_id": created["id"], "user_id": "alice", "event_type": "running",
            "previous_status": "provisioning", "new_status": "running", "idempotency_key": "e2",
            "created_at": "2026-12-14T05:19:05+00:00",
        })
        page = self.repo.list_events("alice", created["id"], limit=1, offset=0)
        self.assertTrue(page["has_more"])
        self.assertEqual(page["events"][0]["event_type"], "running")
        self.assertEqual(self.repo.list_events("bob", created["id"])["events"], [])

    def test_pre037_schema_ignores_optional_billing_columns_safely(self):
        created = self.repo.create({
            "user_id": "alice", "name": "dep-pre037", "model_name": "m", "gpu_model": "L4",
            "region": "in-south-1", "status": "provisioning", "hourly_rate": 41, "currency": "INR",
            "provider_id": "mock", "duration_hours": 12, "billing_mode": "prepaid_hold",
            "coupon_code": "INFERXE10", "wallet_reservation_id": str(uuid.uuid4()),
        })
        self.assertEqual(created["name"], "dep-pre037")
        self.assertIsNone(self.repo.get_coupon("INFERXE10"))
        self.assertEqual(self.repo.count_coupon_redemptions("INFERXE10", "alice"), {"total": 0, "user": 0})

    def test_037_usage_coupons_and_linked_orders(self):
        from sqlalchemy import create_engine, text
        pg_sim = create_engine("sqlite:///:memory:")
        with pg_sim.begin() as conn:
            conn.execute(text("""
                CREATE TABLE deployments (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    organization_id TEXT,
                    listing_id TEXT,
                    name TEXT NOT NULL,
                    model_name TEXT NOT NULL,
                    gpu_model TEXT NOT NULL,
                    region TEXT NOT NULL,
                    status TEXT NOT NULL,
                    hourly_rate NUMERIC NOT NULL,
                    currency TEXT NOT NULL DEFAULT 'INR',
                    provider_id TEXT,
                    provider_instance_id TEXT,
                    endpoint_url TEXT,
                    ssh_host TEXT,
                    ssh_port INTEGER,
                    ssh_username TEXT,
                    error_message TEXT,
                    idempotency_key TEXT,
                    last_status_sync_at TIMESTAMP,
                    started_at TIMESTAMP,
                    stopped_at TIMESTAMP,
                    metadata TEXT NOT NULL DEFAULT '{}',
                    created_at TIMESTAMP NOT NULL,
                    updated_at TIMESTAMP NOT NULL,
                    duration_hours INTEGER,
                    reserved_until TIMESTAMP,
                    wallet_reservation_id TEXT,
                    order_id TEXT,
                    coupon_code TEXT,
                    billing_mode TEXT
                )
            """))
            conn.execute(text("""
                CREATE TABLE usage_records (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    organization_id TEXT,
                    deployment_id TEXT,
                    order_id TEXT,
                    model_name TEXT,
                    gpu_model TEXT,
                    input_tokens INTEGER NOT NULL DEFAULT 0,
                    output_tokens INTEGER NOT NULL DEFAULT 0,
                    duration_seconds NUMERIC NOT NULL DEFAULT 0,
                    amount NUMERIC NOT NULL DEFAULT 0,
                    currency TEXT NOT NULL DEFAULT 'INR',
                    recorded_at TIMESTAMP NOT NULL,
                    metadata TEXT NOT NULL DEFAULT '{}'
                )
            """))
            conn.execute(text("""
                CREATE TABLE coupons (
                    code TEXT PRIMARY KEY,
                    discount_type TEXT NOT NULL,
                    discount_value NUMERIC NOT NULL,
                    min_subtotal_inr NUMERIC NOT NULL DEFAULT 0,
                    max_discount_inr NUMERIC,
                    max_uses INTEGER,
                    per_user_limit INTEGER,
                    valid_from TIMESTAMP NOT NULL,
                    valid_until TIMESTAMP,
                    is_active BOOLEAN NOT NULL DEFAULT 1,
                    portal_scope TEXT NOT NULL DEFAULT 'gpu',
                    description TEXT
                )
            """))
            conn.execute(text("""
                INSERT INTO coupons (code, discount_type, discount_value, valid_from, is_active, portal_scope, description)
                VALUES ('INFERXE10', 'percent', 10.0, '2026-01-01T00:00:00+00:00', 1, 'gpu', '10% off')
            """))
            conn.execute(text("""
                CREATE TABLE coupon_redemptions (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    coupon_code TEXT NOT NULL,
                    deployment_id TEXT UNIQUE,
                    order_id TEXT,
                    discount_amount_inr NUMERIC NOT NULL DEFAULT 0,
                    status TEXT NOT NULL DEFAULT 'reserved',
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            """))
            conn.execute(text("""
                CREATE TABLE orders (
                    id TEXT PRIMARY KEY,
                    order_number TEXT UNIQUE,
                    user_id TEXT NOT NULL,
                    organization_id TEXT,
                    deployment_id TEXT UNIQUE,
                    item_name TEXT NOT NULL,
                    provider_name TEXT,
                    order_date TIMESTAMP NOT NULL,
                    duration_minutes INTEGER,
                    total_cost NUMERIC NOT NULL DEFAULT 0,
                    currency TEXT NOT NULL DEFAULT 'INR',
                    status TEXT NOT NULL DEFAULT 'pending',
                    details TEXT,
                    created_at TIMESTAMP NOT NULL,
                    updated_at TIMESTAMP NOT NULL
                )
            """))

        repo = PostgresDeploymentRepository(engine=pg_sim)
        res_id = str(uuid.uuid4())
        dep = repo.create({
            "user_id": "alice", "name": "dep-037", "model_name": "m", "gpu_model": "L4",
            "region": "in-south-1", "status": "running", "hourly_rate": 100, "currency": "INR",
            "provider_id": "mock", "duration_hours": 12, "reserved_until": "2026-12-16T12:00:00+00:00",
            "wallet_reservation_id": res_id, "coupon_code": "INFERXE10", "billing_mode": "prepaid_hold",
        })
        self.assertEqual(dep["duration_hours"], 12)
        self.assertEqual(dep["wallet_reservation_id"], res_id)
        self.assertEqual(dep["coupon_code"], "INFERXE10")
        self.assertEqual(dep["billing_mode"], "prepaid_hold")

        usage_id = str(uuid.uuid4())
        usage_row = {
            "id": usage_id, "user_id": "alice", "deployment_id": dep["id"], "gpu_model": "L4",
            "duration_seconds": 3600.0, "amount": 100.0, "currency": "INR",
            "recorded_at": "2026-12-15T12:00:00+00:00", "metadata": {"kind": "gpu_runtime"},
        }
        repo.record_usage(usage_row)
        repo.record_usage(usage_row)  # idempotent duplicate
        with pg_sim.connect() as conn:
            cnt = conn.execute(text("SELECT count(*) FROM usage_records WHERE id = :id"), {"id": usage_id}).scalar()
            self.assertEqual(cnt, 1)

        coupon = repo.get_coupon(" inferxe10 ")
        self.assertIsNotNone(coupon)
        self.assertEqual(coupon["discount_type"], "percent")

        order = repo.upsert_linked_order({
            "user_id": "alice", "deployment_id": dep["id"], "order_number": "ORD-037A",
            "item_name": "NVIDIA L4", "provider_name": "mock", "duration_minutes": 720,
            "total_cost": 1274.40, "currency": "INR", "status": "running",
            "details": {"payment_status": "Authorized (Wallet Hold)"},
        })
        self.assertEqual(order["order_number"], "ORD-037A")
        self.assertEqual(repo.upsert_linked_order({
            "user_id": "alice", "deployment_id": dep["id"], "order_number": "ORD-037B",
            "item_name": "NVIDIA L4", "provider_name": "mock", "duration_minutes": 720,
            "total_cost": 999.0, "currency": "INR", "status": "running",
        })["order_number"], "ORD-037A")

        red = repo.record_coupon_redemption({
            "user_id": "alice", "coupon_code": "INFERXE10", "deployment_id": dep["id"],
            "order_id": order["id"], "discount_amount_inr": 120.0, "status": "reserved",
        })
        self.assertIsNotNone(red)
        self.assertEqual(repo.count_coupon_redemptions("INFERXE10", "alice"), {"total": 1, "user": 1})
        self.assertEqual(repo.count_coupon_redemptions("INFERXE10", "bob"), {"total": 1, "user": 0})
        repo.update_coupon_redemption_status(user_id="alice", deployment_id=dep["id"], status="released")
        self.assertEqual(repo.count_coupon_redemptions("INFERXE10", "alice"), {"total": 0, "user": 0})

        updated_order = repo.update_linked_order(
            "alice", dep["id"], status="completed", total_cost=118.0,
            details_patch={"payment_status": "Paid & Settled"},
        )
        self.assertEqual(updated_order["status"], "completed")
        self.assertEqual(json.loads(updated_order["details"])["payment_status"], "Paid & Settled")


if __name__ == "__main__":
    unittest.main()
