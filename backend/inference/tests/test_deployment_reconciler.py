"""
Tests for Task 3 background reconciliation & automatic cleanup (`deployment_reconciler.py`).
Covers provisioning timeouts, JupyterLab startup timeouts, orphan detection/cleanup retries
with backoff, status reconciliation, concurrent cycle/worker locking, and repo contracts.
"""

import asyncio
import json
import os
import sys
import threading
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock

os.environ["INFERXE_TEST_MODE"] = "1"
os.environ.setdefault("DATABASE_URL", "sqlite:///:memory:")
BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from inference.deployment_reconciler import (  # noqa: E402
    DeploymentReconciler,
    is_reconciler_enabled,
    run_reconciliation_loop,
)
from inference.gpu_deployment_service import GpuDeploymentService  # noqa: E402
from inference.notebook_service import NOTEBOOK_CONTAINER, NOTEBOOK_IDEMPOTENCY_PREFIX, notebook_id_for_deployment  # noqa: E402
from inference.supabase_config import SupabaseSettings  # noqa: E402
from inference.supabase_deployments import SupabaseDeploymentRepository  # noqa: E402
from inference.supabase_notebooks import SupabaseNotebookRecord, SupabaseNotebookRepository, parse_supabase_timestamp  # noqa: E402
from inference.tests.test_gpu_deployments import FakeSshRepo, InMemoryDeploymentRepo  # noqa: E402
from inference.tests.test_notebook_gpu_provisioning import InMemoryNotebookRepo  # noqa: E402
from providers.base import ProviderError  # noqa: E402
from providers.registry import ProviderRegistry  # noqa: E402
from providers.types import InstanceStatusEnum  # noqa: E402


class ReconcilerDeploymentRepo(InMemoryDeploymentRepo):
    """Extends InMemoryDeploymentRepo with system-wide listing and optimistic conditional updates."""

    def __init__(self):
        super().__init__()
        self._lock = threading.Lock()

    def list_reconcilable(self, limit=200):
        with self._lock:
            return [
                dict(r)
                for r in self.rows.values()
                if r.get("provider_id") and r.get("status") in ("provisioning", "running", "stopped", "failed")
            ][:limit]

    def update_if_status(self, user_id, deployment_id, expected_statuses, fields):
        with self._lock:
            row = self.rows.get(str(deployment_id))
            if not row or row["user_id"] != user_id or row.get("status") not in set(expected_statuses):
                return None
            row.update(fields)
            return dict(row)


class ReconcilerNotebookRepo(InMemoryNotebookRepo):
    """Extends InMemoryNotebookRepo with active GPU listing and thread-safe status transitions."""

    def __init__(self, ssh):
        super().__init__(ssh)
        self._lock = threading.Lock()

    def list_active_gpu_notebooks(self, limit=200):
        with self._lock:
            return [
                r
                for r in self.rows.values()
                if r.deployment_id is not None and r.status != "terminated"
            ][:limit]


class TestDeploymentReconciler(unittest.TestCase):
    def setUp(self):
        self.dep_repo = ReconcilerDeploymentRepo()
        self.ssh_repo = FakeSshRepo()
        self.registry = ProviderRegistry(enabled=["mock"])
        self.mock_provider = self.registry.get("mock")
        self.dep_service = GpuDeploymentService(
            repo=self.dep_repo,
            ssh_repo=self.ssh_repo,
            registry=self.registry,
            provider_timeout=5.0,
        )
        self.nb_repo = ReconcilerNotebookRepo(self.ssh_repo)
        self.now = datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc)

    def _make_reconciler(self, **kwargs):
        return DeploymentReconciler(
            deployments=self.dep_service,
            notebooks=self.nb_repo,
            provisioning_timeout_seconds=120.0,
            instance_provisioning_timeout_seconds=120.0,
            startup_timeout_seconds=900.0,
            orphan_grace_seconds=120.0,
            cleanup_base_backoff_seconds=30.0,
            max_cleanup_attempts=3,
            **kwargs,
        )

    def _seed_gpu_notebook(self, *, dep_status="running", nb_status="starting", created_ago=30.0, started_ago=None):
        dep = self.dep_service.create(
            user_id="alice",
            name="nb",
            model_name="notebook",
            gpu_id="l4",
            idempotency_key=f"{NOTEBOOK_IDEMPOTENCY_PREFIX}{uuid.uuid4()}",
            notebook=True,
            container=NOTEBOOK_CONTAINER,
        )
        dep_id = dep["id"]
        created_at = (self.now - timedelta(seconds=created_ago)).isoformat()
        started_at = (
            (self.now - timedelta(seconds=started_ago)).isoformat()
            if started_ago is not None
            else dep.get("started_at")
        )
        self.dep_repo.rows[dep_id]["status"] = dep_status
        self.dep_repo.rows[dep_id]["created_at"] = created_at
        self.dep_repo.rows[dep_id]["started_at"] = started_at
        inst_id = dep["provider_instance_id"]
        if dep_status == "provisioning":
            self.mock_provider._instances[inst_id] = self.mock_provider._instances[inst_id].model_copy(
                update={"status": InstanceStatusEnum.INITIALIZING}
            )
        elif dep_status == "stopped":
            self.mock_provider._instances[inst_id] = self.mock_provider._instances[inst_id].model_copy(
                update={"status": InstanceStatusEnum.STOPPED}
            )

        nb_id = notebook_id_for_deployment(dep_id)
        nb = SupabaseNotebookRecord(
            id=nb_id,
            user_id="alice",
            name="nb",
            gpu_profile="NVIDIA L4 Tensor Core",
            status=nb_status,
            runtime_type="mock",
            runtime_reference=inst_id,
            deployment_id=uuid.UUID(dep_id),
            created_at=self.now - timedelta(seconds=created_ago),
            updated_at=self.now - timedelta(seconds=created_ago),
        )
        self.nb_repo.rows[str(nb_id)] = nb
        return dep_id, str(nb_id), inst_id

    # --- 1. Provisioning timeouts ---

    def test_stuck_provisioning_placeholder_times_out_and_syncs_notebook(self):
        dep_id = str(uuid.uuid4())
        nb_id = notebook_id_for_deployment(dep_id)
        stale_ts = (self.now - timedelta(seconds=180)).isoformat()
        self.dep_repo.rows[dep_id] = {
            "id": dep_id,
            "user_id": "alice",
            "name": "stuck",
            "model_name": "notebook",
            "gpu_model": "NVIDIA L4",
            "region": "in-south-1",
            "status": "provisioning",
            "provider_id": "mock",
            "provider_instance_id": None,
            "created_at": stale_ts,
            "updated_at": stale_ts,
            "started_at": None,
            "metadata": {"workload": "notebook", "gpu_id": "l4"},
        }
        self.nb_repo.rows[str(nb_id)] = SupabaseNotebookRecord(
            id=nb_id,
            user_id="alice",
            name="stuck",
            gpu_profile="NVIDIA L4",
            status="provisioning",
            runtime_type="mock",
            deployment_id=uuid.UUID(dep_id),
        )

        report = self._make_reconciler().run_once(now=self.now)
        self.assertEqual(report.provisioning_timed_out, 1)
        self.assertEqual(report.notebooks_synced, 1)
        self.assertEqual(self.dep_repo.rows[dep_id]["status"], "failed")
        self.assertTrue(self.dep_repo.rows[dep_id]["metadata"]["reconciliation_required"])
        self.assertEqual(self.nb_repo.rows[str(nb_id)].status, "failed")

    def test_stuck_provisioning_with_provider_instance_releases_and_fails(self):
        dep_id, nb_id, inst_id = self._seed_gpu_notebook(
            dep_status="provisioning", nb_status="provisioning", created_ago=180.0
        )
        report = self._make_reconciler().run_once(now=self.now)
        self.assertEqual(report.provisioning_timed_out, 1)
        self.assertEqual(report.cleanups_succeeded, 1)
        self.assertEqual(self.dep_repo.rows[dep_id]["status"], "failed")
        self.assertFalse(self.dep_repo.rows[dep_id]["metadata"]["reconciliation_required"])
        self.assertEqual(self.mock_provider._instances[inst_id].status, InstanceStatusEnum.TERMINATED)
        self.assertEqual(self.nb_repo.rows[nb_id].status, "failed")

    def test_resumed_old_deployment_is_not_released_as_stuck_provisioning(self):
        # Created long ago, stopped, then resumed: provisioning must be timed from the resume, not created_at.
        dep_id, nb_id, inst_id = self._seed_gpu_notebook(
            dep_status="stopped", nb_status="stopped", created_ago=86400.0
        )
        self.dep_service.resume("alice", dep_id)
        self.mock_provider._instances[inst_id] = self.mock_provider._instances[inst_id].model_copy(
            update={"status": InstanceStatusEnum.INITIALIZING}
        )
        self.dep_repo.rows[dep_id]["status"] = "provisioning"
        stamp = self.dep_repo.rows[dep_id]["metadata"]["provisioning_started_at"]
        report = self._make_reconciler().run_once(now=parse_supabase_timestamp(stamp) + timedelta(seconds=30))
        self.assertEqual(report.provisioning_timed_out, 0)
        self.assertEqual(self.dep_repo.rows[dep_id]["status"], "provisioning")
        self.assertEqual(self.mock_provider._instances[inst_id].status, InstanceStatusEnum.INITIALIZING)

    def test_fresh_provisioning_within_timeout_is_preserved(self):
        dep_id, nb_id, inst_id = self._seed_gpu_notebook(
            dep_status="provisioning", nb_status="provisioning", created_ago=30.0
        )
        report = self._make_reconciler().run_once(now=self.now)
        self.assertEqual(report.provisioning_timed_out, 0)
        self.assertEqual(self.dep_repo.rows[dep_id]["status"], "provisioning")
        self.assertEqual(self.nb_repo.rows[nb_id].status, "provisioning")
        self.assertEqual(self.mock_provider._instances[inst_id].status, InstanceStatusEnum.INITIALIZING)

    # --- 2. Automatic JupyterLab startup timeout & readiness sync ---

    def test_jupyter_startup_timeout_triggers_automatically_without_api_call(self):
        dep_id, nb_id, inst_id = self._seed_gpu_notebook(
            dep_status="running", nb_status="starting", created_ago=950.0, started_ago=950.0
        )
        report = self._make_reconciler(probe=lambda _url: False).run_once(now=self.now)
        self.assertEqual(report.startup_timed_out, 1)
        self.assertEqual(report.cleanups_succeeded, 1)
        self.assertEqual(self.dep_repo.rows[dep_id]["status"], "terminated")
        self.assertEqual(self.mock_provider._instances[inst_id].status, InstanceStatusEnum.TERMINATED)
        self.assertEqual(self.nb_repo.rows[nb_id].status, "failed")

    def test_jupyter_ready_notebook_is_promoted_automatically(self):
        dep_id, nb_id, inst_id = self._seed_gpu_notebook(
            dep_status="running", nb_status="starting", created_ago=60.0, started_ago=60.0
        )
        self.mock_provider._instances[inst_id] = self.mock_provider._instances[inst_id].model_copy(
            update={"host_ip": "8.8.8.8"}
        )
        self.dep_repo.rows[dep_id]["ssh_host"] = "8.8.8.8"
        report = self._make_reconciler(probe=lambda _url: True).run_once(now=self.now)
        self.assertEqual(report.notebooks_synced, 1)
        self.assertEqual(self.nb_repo.rows[nb_id].status, "running")

    # --- 3. Orphan detection, failed cleanup retries & backoff ---

    def test_orphan_instance_cleanup_retries_with_backoff_and_exhaustion(self):
        dep = self.dep_service.create("alice", name="x", model_name="m", gpu_id="l4")
        dep_id = dep["id"]
        inst_id = dep["provider_instance_id"]
        self.dep_repo.rows[dep_id].update(
            status="failed",
            provider_instance_id=None,
            metadata={
                "orphaned_instance": True,
                "reconciliation_required": True,
                "orphaned_provider_instance_id": inst_id,
            },
        )
        real_terminate = self.mock_provider.terminate_instance
        self.mock_provider.terminate_instance = AsyncMock(side_effect=ProviderError("down", provider_id="mock"))
        reconciler = self._make_reconciler()

        # Attempt 1 fails and schedules next retry +30s later.
        r1 = reconciler.run_once(now=self.now)
        self.assertEqual(r1.cleanups_failed, 1)
        self.assertEqual(self.dep_repo.rows[dep_id]["metadata"]["cleanup_attempts"], 1)

        # Too early (+10s): skipped due to backoff.
        r_early = reconciler.run_once(now=self.now + timedelta(seconds=10))
        self.assertEqual((r_early.cleanups_failed, r_early.cleanups_succeeded), (0, 0))

        # Provider recovers at +31s: cleanup succeeds and clears orphan flags.
        self.mock_provider.terminate_instance = real_terminate
        r2 = reconciler.run_once(now=self.now + timedelta(seconds=31))
        self.assertEqual(r2.cleanups_succeeded, 1)
        self.assertFalse(self.dep_repo.rows[dep_id]["metadata"]["orphaned_instance"])
        self.assertFalse(self.dep_repo.rows[dep_id]["metadata"]["reconciliation_required"])
        self.assertEqual(self.mock_provider._instances[inst_id].status, InstanceStatusEnum.TERMINATED)

    def test_cleanup_stops_after_max_attempts_exhausted(self):
        dep = self.dep_service.create("alice", name="x", model_name="m", gpu_id="l4")
        dep_id = dep["id"]
        inst_id = dep["provider_instance_id"]
        self.dep_repo.rows[dep_id].update(
            status="failed",
            metadata={"orphaned_instance": True, "reconciliation_required": True},
        )
        spy = AsyncMock(side_effect=ProviderError("down", provider_id="mock"))
        self.mock_provider.terminate_instance = spy
        reconciler = DeploymentReconciler(
            deployments=self.dep_service,
            notebooks=self.nb_repo,
            cleanup_base_backoff_seconds=1.0,
            max_cleanup_attempts=2,
        )
        reconciler.run_once(now=self.now)
        reconciler.run_once(now=self.now + timedelta(seconds=5))
        reconciler.run_once(now=self.now + timedelta(seconds=100))
        self.assertEqual(spy.await_count, 2)
        self.assertTrue(self.dep_repo.rows[dep_id]["metadata"]["cleanup_exhausted"])

    def test_unattached_notebook_deployment_past_grace_is_cleaned_up(self):
        dep = self.dep_service.create("alice", name="orphan-nb", model_name="notebook", gpu_id="l4", notebook=True)
        dep_id = dep["id"]
        inst_id = dep["provider_instance_id"]
        self.dep_repo.rows[dep_id]["created_at"] = (self.now - timedelta(seconds=180)).isoformat()

        report = self._make_reconciler().run_once(now=self.now)
        self.assertEqual(report.orphans_detected, 1)
        self.assertEqual(report.cleanups_succeeded, 1)
        self.assertEqual(self.dep_repo.rows[dep_id]["status"], "terminated")
        self.assertEqual(self.mock_provider._instances[inst_id].status, InstanceStatusEnum.TERMINATED)

    def test_failed_notebook_retries_terminating_still_running_deployment(self):
        dep_id, nb_id, inst_id = self._seed_gpu_notebook(
            dep_status="running", nb_status="failed", created_ago=1000.0, started_ago=1000.0
        )
        report = self._make_reconciler().run_once(now=self.now)
        self.assertEqual(report.cleanups_succeeded, 1)
        self.assertEqual(self.dep_repo.rows[dep_id]["status"], "terminated")
        self.assertEqual(self.mock_provider._instances[inst_id].status, InstanceStatusEnum.TERMINATED)

    # --- 4. Notebook status reconciliation ---

    def test_notebook_status_reconciles_with_external_deployment_stop(self):
        dep_id, nb_id, _ = self._seed_gpu_notebook(dep_status="stopped", nb_status="running", created_ago=60.0)
        report = self._make_reconciler().run_once(now=self.now)
        self.assertEqual(report.notebooks_synced, 1)
        self.assertEqual(self.nb_repo.rows[nb_id].status, "stopped")

    # --- 5. Concurrency & duplicate cleanup prevention ---

    def test_overlapping_run_once_on_same_reconciler_skips_second_cycle(self):
        dep_id, nb_id, _ = self._seed_gpu_notebook(
            dep_status="running", nb_status="starting", created_ago=950.0, started_ago=950.0
        )
        entered = threading.Event()
        release = threading.Event()
        orig_terminate = self.mock_provider.terminate_instance

        async def slow_terminate(instance_id):
            entered.set()
            await asyncio.to_thread(release.wait, 2.0)
            return await orig_terminate(instance_id)

        self.mock_provider.terminate_instance = slow_terminate
        reconciler = self._make_reconciler()
        with ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(reconciler.run_once, now=self.now)
            self.assertTrue(entered.wait(timeout=2.0))
            r2 = reconciler.run_once(now=self.now)
            release.set()
            r1 = f1.result(timeout=5.0)
        self.assertTrue(r2.skipped)
        self.assertEqual(r1.cleanups_succeeded, 1)

    def test_two_concurrent_reconcilers_never_double_terminate_same_deployment(self):
        dep_id, nb_id, inst_id = self._seed_gpu_notebook(
            dep_status="running", nb_status="starting", created_ago=950.0, started_ago=950.0
        )
        orig_terminate = self.mock_provider.terminate_instance
        terminate_calls = {"n": 0}
        barrier = threading.Event()

        async def tracked_terminate(instance_id):
            terminate_calls["n"] += 1
            barrier.set()
            await asyncio.sleep(0.05)
            return await orig_terminate(instance_id)

        self.mock_provider.terminate_instance = tracked_terminate
        rec1 = self._make_reconciler()
        rec2 = self._make_reconciler()
        with ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(rec1.run_once, now=self.now)
            barrier.wait(timeout=2.0)
            f2 = pool.submit(rec2.run_once, now=self.now)
            r1, r2 = f1.result(timeout=5.0), f2.result(timeout=5.0)
        self.assertEqual(terminate_calls["n"], 1)
        self.assertEqual(r1.cleanups_succeeded + r2.cleanups_succeeded, 1)
        self.assertEqual(self.dep_repo.rows[dep_id]["status"], "terminated")

    # --- 6. Repository contracts, async loop & test-mode flag ---

    def test_repository_reconcile_queries_and_conditional_updates(self):
        calls = []

        def transport(method, url, headers, body, timeout):
            calls.append((method, url, json.loads(body) if body else None))
            return 200, {}, b"[]"

        settings = SupabaseSettings(url="https://reconcile-test.supabase.co", service_role_key="sb_secret_" + "test")
        dep_repo = SupabaseDeploymentRepository(settings=settings, transport=transport)
        nb_repo = SupabaseNotebookRepository(settings=settings, transport=transport)

        dep_repo.list_reconcilable(limit=50)
        dep_repo.update_if_status("alice", str(uuid.uuid4()), ("provisioning", "running"), {"status": "failed"})
        nb_repo.list_active_gpu_notebooks(limit=50)

        self.assertIn("status=in.(provisioning,running,stopped,failed)", calls[0][1])
        self.assertEqual(calls[1][0], "PATCH")
        self.assertIn("status=in.(provisioning,running)", calls[1][1])
        self.assertIn("deployment_id=not.is.null", calls[2][1])
        self.assertIn("status=neq.terminated", calls[2][1])

    def test_async_loop_runs_tick_and_stops_cleanly(self):
        reconciler = self._make_reconciler()
        calls = {"n": 0}
        stop_event = None

        def counted_once():
            calls["n"] += 1
            if stop_event is not None:
                stop_event.set()
            return reconciler.run_once(now=self.now)

        reconciler_wrapper = self._make_reconciler()
        reconciler_wrapper.run_once = counted_once

        async def runner():
            nonlocal stop_event
            stop_event = asyncio.Event()
            await asyncio.wait_for(run_reconciliation_loop(reconciler_wrapper, 1.0, stop_event), timeout=3.0)

        asyncio.run(runner())
        self.assertEqual(calls["n"], 1)

    def test_reconciler_disabled_in_test_mode_unless_overridden(self):
        self.assertFalse(is_reconciler_enabled())


if __name__ == "__main__":
    unittest.main()
