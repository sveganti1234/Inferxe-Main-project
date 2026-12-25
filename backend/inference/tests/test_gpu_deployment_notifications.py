"""
test_gpu_deployment_notifications.py
====================================
Phase 2 verification suite for GPU deployment lifecycle notifications:
1. All 7 lifecycle transitions on `deployments` (initiated, running, failed, timed_out, stopped, resumed, terminated).
2. Idempotency / duplicate-event suppression across repeated status polls, idempotent create retries, double terminate,
   reconciler passes, and 8002 notification_outbox deduplication.
3. HMAC-authenticated 8001 -> 8002 `/api/notifications/internal` delivery, missing customer profile FK refusal (404),
   and resilient fallback/no-break guarantees when notification delivery fails.
4. Customer inbox isolation & unread count verification for deployment lifecycle notifications.
"""

import hashlib
import hmac
import json
import logging
import os
import sys
import threading
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import patch

os.environ["INFERXE_TEST_MODE"] = "1"
os.environ.setdefault("DATABASE_URL", "sqlite:///:memory:")

BACKEND_DIR = Path(__file__).resolve().parents[2]
ROOT_DIR = BACKEND_DIR.parent
for p in (str(ROOT_DIR), str(BACKEND_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

from fastapi.testclient import TestClient  # noqa: E402
from inference.deployment_reconciler import DeploymentReconciler  # noqa: E402
from inference.gpu_deployment_service import (  # noqa: E402
    DeploymentProvisioningError,
    GpuDeploymentService,
)
from inference.supabase_notifications import (  # noqa: E402
    emit_deployment_lifecycle_notification,
    insert_customer_notification_safe,
)
from inference.tests.test_deployment_reconciler import ReconcilerDeploymentRepo, ReconcilerNotebookRepo  # noqa: E402
from inference.tests.test_gpu_deployments import FakeSshRepo, InMemoryDeploymentRepo  # noqa: E402
from providers.base import ProviderError, ProviderTimeoutError  # noqa: E402
from providers.mock_adapter import MockGpuProvider  # noqa: E402
from providers.registry import ProviderRegistry  # noqa: E402
from providers.types import InstanceHandle, InstanceStatus, InstanceStatusEnum  # noqa: E402

from backend.notifications import auth as notif_auth  # noqa: E402
from backend.notifications import router as notif_router  # noqa: E402
from backend.notifications import service as notif_service  # noqa: E402
from backend.notifications.main import app as notifications_app  # noqa: E402


class _MutableStatusProvider(MockGpuProvider):
    """MockGpuProvider whose reported instance status can be scripted per deployment lifecycle test."""

    def __init__(self):
        super().__init__()
        self.next_provision_status = InstanceStatusEnum.PENDING
        self.next_provision_error: Exception | None = None
        self.instance_statuses: dict[str, InstanceStatusEnum] = {}
        self.fail_on_resume = False

    async def provision_instance(self, request):
        if self.next_provision_error is not None:
            raise self.next_provision_error
        handle = await super().provision_instance(request)
        if self.next_provision_status != InstanceStatusEnum.RUNNING:
            handle = handle.model_copy(update={"status": self.next_provision_status})
            self.instance_statuses[handle.provider_instance_id] = self.next_provision_status
        else:
            self.instance_statuses[handle.provider_instance_id] = InstanceStatusEnum.RUNNING
        return handle

    async def get_instance_status(self, provider_instance_id: str) -> InstanceStatus:
        st = self.instance_statuses.get(provider_instance_id, InstanceStatusEnum.RUNNING)
        return InstanceStatus(
            instance_id=provider_instance_id,
            provider_id=self.provider_id,
            provider_instance_id=provider_instance_id,
            status=st,
            host_ip="10.0.0.8",
            ssh_port=22,
        )

    async def pause_instance(self, provider_instance_id: str) -> None:
        self.instance_statuses[provider_instance_id] = InstanceStatusEnum.STOPPED

    async def resume_instance(self, provider_instance_id: str) -> None:
        self.instance_statuses[provider_instance_id] = InstanceStatusEnum.PENDING

    async def terminate_instance(self, provider_instance_id: str) -> None:
        self.instance_statuses[provider_instance_id] = InstanceStatusEnum.TERMINATED


class _InMemoryPostgresStore:
    """Thread-safe fake PostgreSQL store backing `NotificationService` for end-to-end inbox tests."""

    def __init__(self, profiles: set[str]):
        self.profiles = set(profiles)
        self.outbox: dict[str, dict] = {}
        self.notifications: list[dict] = []
        self._lock = threading.Lock()


class TestGpuDeploymentLifecycleNotifications(unittest.TestCase):
    def _make_service(self, provider: MockGpuProvider | None = None):
        repo = ReconcilerDeploymentRepo()
        ssh_repo = FakeSshRepo()
        reg = ProviderRegistry(enabled=["mock"], discover_plugins=False)
        prov = provider or _MutableStatusProvider()
        reg.register(prov, replace=True)
        svc = GpuDeploymentService(repo=repo, ssh_repo=ssh_repo, registry=reg, provider_timeout=5.0)
        return svc, repo, ssh_repo, prov

    def test_all_seven_lifecycle_transitions_and_payload_fields(self):
        prov = _MutableStatusProvider()
        prov.next_provision_status = InstanceStatusEnum.PENDING
        svc, _, _, _ = self._make_service(prov)
        events: list[dict] = []

        def _capture(**kwargs):
            events.append(kwargs)
            return {"id": f"notif_{len(events)}", **kwargs}

        with patch("inference.supabase_notifications.insert_customer_notification_safe", side_effect=_capture):
            # 1. Initiated (stays provisioning on initial create)
            dep = svc.create(
                user_id="cust-alpha",
                name="Train-Llama",
                model_name="llama-3-8b",
                gpu_id="l40s",
                provider_id="mock",
                idempotency_key="idem-init-1",
            )
            dep_id = dep["id"]
            self.assertEqual(dep["status"], "provisioning")
            self.assertEqual([e["metadata"]["lifecycle_event"] for e in events], ["initiated"])

            # 2. Running (status poll transitions provisioning -> running): the customer is told the GPU is ready.
            prov.instance_statuses[dep["provider_instance_id"]] = InstanceStatusEnum.RUNNING
            dep = svc.get("cust-alpha", dep_id)
            self.assertEqual(dep["status"], "running")
            self.assertEqual([e["metadata"]["lifecycle_event"] for e in events], ["initiated", "running"])
            self.assertEqual(events[-1]["idempotency_key"], f"gpu_dep:{dep_id}:0:running")

            # Repeated status poll while running must NOT emit a duplicate notification
            dep_again = svc.get("cust-alpha", dep_id)
            self.assertEqual(dep_again["status"], "running")
            self.assertEqual(len(events), 2)

            # 3. Stopped (running -> stopped)
            dep = svc.stop("cust-alpha", dep_id)
            self.assertEqual(dep["status"], "stopped")
            self.assertEqual(events[-1]["metadata"]["lifecycle_event"], "stopped")

            # 4. Resumed (stopped -> provisioning, increments lifecycle_seq)
            dep = svc.resume("cust-alpha", dep_id)
            self.assertEqual(dep["status"], "provisioning")
            self.assertEqual(events[-1]["metadata"]["lifecycle_event"], "resumed")
            self.assertEqual(events[-1]["metadata"]["lifecycle_seq"], 1)

            # 5. Running again after resume: one new "ready" notification for the new cycle (cycle 1 idempotency key),
            #    and a repeated poll does not send it again
            prov.instance_statuses[dep["provider_instance_id"]] = InstanceStatusEnum.RUNNING
            dep = svc.get("cust-alpha", dep_id)
            self.assertEqual(dep["status"], "running")
            self.assertEqual(events[-1]["metadata"]["lifecycle_event"], "running")
            self.assertEqual(events[-1]["idempotency_key"], f"gpu_dep:{dep_id}:1:running")
            count_running = len(events)
            svc.get("cust-alpha", dep_id)
            self.assertEqual(len(events), count_running)

            # 6. Terminated + duplicate terminate produces NO duplicate notification
            dep = svc.terminate("cust-alpha", dep_id)
            self.assertEqual(dep["status"], "terminated")
            self.assertEqual(events[-1]["metadata"]["lifecycle_event"], "terminated")
            count_before = len(events)
            svc.terminate("cust-alpha", dep_id)
            self.assertEqual(len(events), count_before)

            # Verify required metadata & fields on every emitted notification
            for ev in events:
                self.assertEqual(ev["user_id"], "cust-alpha")
                self.assertEqual(ev["related_entity_id"], dep_id)
                self.assertEqual(ev["metadata"]["deployment_id"], dep_id)
                self.assertEqual(ev["metadata"]["deployment_name"], "Train-Llama")
                self.assertEqual(ev["metadata"]["customer_id"], "cust-alpha")
                self.assertTrue(ev["title"])
                self.assertTrue(ev["message"])
                self.assertTrue(ev["idempotency_key"])

    def test_failed_and_timed_out_transitions_and_reconciler_dedup(self):
        # A. ProviderError failure on create -> initiated + failed
        prov_fail = _MutableStatusProvider()
        prov_fail.next_provision_error = ProviderError("Insufficient H100 quota", provider_id="mock")
        svc_fail, _, _, _ = self._make_service(prov_fail)
        events_fail: list[dict] = []

        with patch("inference.supabase_notifications.insert_customer_notification_safe", side_effect=lambda **kw: events_fail.append(kw) or kw):
            with self.assertRaises(DeploymentProvisioningError):
                svc_fail.create(
                    user_id="cust-fail",
                    name="Fail-Node",
                    model_name="qwen-72b",
                    gpu_id="l40s",
                    provider_id="mock",
                )
        self.assertEqual([e["metadata"]["lifecycle_event"] for e in events_fail], ["initiated", "failed"])
        self.assertEqual(events_fail[-1]["notification_type"], "GPU_DEPLOYMENT_FAILED")
        self.assertIn("Insufficient H100 quota", events_fail[-1]["message"])

        # B. ProviderTimeoutError on create -> initiated + timed_out
        prov_to = _MutableStatusProvider()
        prov_to.next_provision_error = ProviderTimeoutError("Provider did not respond within 60s", provider_id="mock")
        svc_to, _, _, _ = self._make_service(prov_to)
        events_to: list[dict] = []

        with patch("inference.supabase_notifications.insert_customer_notification_safe", side_effect=lambda **kw: events_to.append(kw) or kw):
            with self.assertRaises(DeploymentProvisioningError):
                svc_to.create(
                    user_id="cust-to",
                    name="Timeout-Node",
                    model_name="qwen-72b",
                    gpu_id="l40s",
                    provider_id="mock",
                )
        self.assertEqual([e["metadata"]["lifecycle_event"] for e in events_to], ["initiated", "timed_out"])
        self.assertEqual(events_to[-1]["notification_type"], "GPU_DEPLOYMENT_FAILED")

        # C. DeploymentReconciler provisioning timeout -> timed_out emitted once across repeated cycles
        svc_rec, repo_rec, ssh_rec, _ = self._make_service()
        nb_repo = ReconcilerNotebookRepo(ssh_rec)
        dep_id = str(uuid.uuid4())
        stale_ts = (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat()
        repo_rec.rows[dep_id] = {
            "id": dep_id,
            "user_id": "cust-rec",
            "name": "Stuck-Node",
            "model_name": "llama-3-8b",
            "gpu_model": "NVIDIA H100",
            "region": "Mumbai, IN",
            "provider_id": "mock",
            "provider_instance_id": None,
            "status": "provisioning",
            "created_at": stale_ts,
            "updated_at": stale_ts,
            "metadata": {"gpu_id": "l40s"},
        }
        reconciler = DeploymentReconciler(svc_rec, nb_repo, provisioning_timeout_seconds=60.0)
        events_rec: list[dict] = []

        with patch("inference.supabase_notifications.insert_customer_notification_safe", side_effect=lambda **kw: events_rec.append(kw) or kw):
            reconciler.run_once()
            reconciler.run_once()  # second cycle must not duplicate
        self.assertEqual([e["metadata"]["lifecycle_event"] for e in events_rec], ["timed_out"])
        self.assertEqual(repo_rec.rows[dep_id]["status"], "failed")

    def test_idempotent_create_replay_emits_only_once(self):
        prov = _MutableStatusProvider()
        prov.next_provision_status = InstanceStatusEnum.RUNNING
        svc, _, _, _ = self._make_service(prov)
        events: list[dict] = []

        with patch("inference.supabase_notifications.insert_customer_notification_safe", side_effect=lambda **kw: events.append(kw) or kw):
            first = svc.create(
                user_id="cust-idem",
                name="Idem-Node",
                model_name="llama-3-8b",
                gpu_id="l40s",
                provider_id="mock",
                idempotency_key="same-create-key",
            )
            second = svc.create(
                user_id="cust-idem",
                name="Idem-Node",
                model_name="llama-3-8b",
                gpu_id="l40s",
                provider_id="mock",
                idempotency_key="same-create-key",
            )

        self.assertEqual(first["id"], second["id"])
        # The replayed create sends nothing new: one "initiated" and one "running" (the instance starts at once)
        self.assertEqual([e["metadata"]["lifecycle_event"] for e in events], ["initiated", "running"])

    def test_notification_service_failure_never_breaks_deployment_operations(self):
        prov = _MutableStatusProvider()
        prov.next_provision_status = InstanceStatusEnum.RUNNING
        svc, _, _, _ = self._make_service(prov)

        def _boom(**kwargs):
            raise RuntimeError("Port 8002 unavailable")

        with patch("inference.supabase_notifications.insert_customer_notification_safe", side_effect=_boom), \
                self.assertLogs("inferxe.notifications.helper", level=logging.ERROR):
            dep = svc.create(
                user_id="cust-resilient",
                name="Resilient-Node",
                model_name="llama-3-8b",
                gpu_id="l40s",
                provider_id="mock",
            )
            self.assertEqual(dep["status"], "running")
            stopped = svc.stop("cust-resilient", dep["id"])
            self.assertEqual(stopped["status"], "stopped")
            resumed = svc.resume("cust-resilient", dep["id"])
            self.assertEqual(resumed["status"], "provisioning")
            terminated = svc.terminate("cust-resilient", dep["id"])
            self.assertEqual(terminated["status"], "terminated")

    def test_port_8001_to_8002_hmac_inbox_isolation_dedup_and_missing_profile(self):
        secret = "phase2-hmac-shared-secret-32chars!!"
        store = _InMemoryPostgresStore(profiles={"cust-alice", "cust-bob"})

        def _fake_checked(*, user_id, title, message, notification_type="SYSTEM_ALERT", related_entity_id=None, metadata=None, idempotency_key=None):
            with store._lock:
                if user_id not in store.profiles:
                    raise LookupError(f"Customer profile '{user_id}' was not found in PostgreSQL profiles table.")
                if idempotency_key and idempotency_key in store.outbox:
                    return {"duplicate": True}
                if idempotency_key:
                    store.outbox[idempotency_key] = {"user_id": user_id, "event_type": notification_type}
                rec = {
                    "id": str(uuid.uuid4()),
                    "user_id": user_id,
                    "title": title,
                    "detail": message,
                    "message": message,
                    "notification_type": notification_type,
                    "is_read": False,
                    "metadata": metadata or {},
                    "related_entity_id": related_entity_id,
                    "created_at": datetime.now(timezone.utc).isoformat(),
                    "read_at": None,
                    "duplicate": False,
                }
                store.notifications.append(rec)
                return dict(rec)

        def _fake_get_notifications(user_id, unread_only=False, limit=50, offset=0):
            items = [n for n in store.notifications if n["user_id"] == user_id]
            unread = sum(1 for n in items if not n["is_read"])
            filtered = [n for n in items if not n["is_read"]] if unread_only else items
            return {"total": len(items), "unread_count": unread, "items": filtered[offset:offset + limit]}

        def _fake_unread(user_id):
            return sum(1 for n in store.notifications if n["user_id"] == user_id and not n["is_read"])

        # Spin up a tiny loopback HTTP proxy forwarding directly into FastAPI TestClient(notifications_app)
        # so urllib.request inside 8001 exercises real HTTP + HMAC auth against 8002 router!
        api_client = TestClient(notifications_app)

        class _ProxyHandler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length)
                hdrs = {k: v for k, v in self.headers.items()}
                resp = api_client.post(self.path, content=body, headers=hdrs)
                self.send_response(resp.status_code)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(resp.content)

            def log_message(self, format, *args):
                pass

        httpd = HTTPServer(("127.0.0.1", 0), _ProxyHandler)
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()

        try:
            with patch.dict(
                os.environ,
                {
                    "ADMIN_SESSION_SECRET": secret,
                    "NOTIFICATIONS_PORT": str(port),
                    "INFERXE_NOTIFICATIONS_HTTP_IN_TESTS": "1",
                },
            ), patch.object(notif_service.NotificationService, "create_customer_notification_checked", side_effect=_fake_checked), \
                    patch.object(notif_service.NotificationService, "get_notifications", side_effect=_fake_get_notifications), \
                    patch.object(notif_service.NotificationService, "get_unread_count", side_effect=_fake_unread):

                dep = {
                    "id": "dep-alice-001",
                    "user_id": "cust-alice",
                    "name": "Alice-H100",
                    "gpu_model": "NVIDIA H100",
                    "region": "Mumbai, IN",
                    "provider_id": "mock",
                    "status": "stopped",
                    "metadata": {"lifecycle_seq": 0},
                }

                # 1. Deliver event from 8001 -> 8002 via HMAC ("stopped": "running" sends no notification of its own)
                r1 = emit_deployment_lifecycle_notification(
                    "stopped",
                    user_id="cust-alice",
                    deployment=dep,
                    previous_status="running",
                )
                self.assertIsNotNone(r1)
                self.assertEqual(r1["user_id"], "cust-alice")
                self.assertEqual(r1["metadata"]["deployment_id"], "dep-alice-001")

                # 2. Same idempotency key sent again -> deduplicated (200 duplicate=True), still 1 row
                r2 = emit_deployment_lifecycle_notification(
                    "stopped",
                    user_id="cust-alice",
                    deployment=dep,
                    previous_status="running",
                )
                self.assertEqual(r2, {"duplicate": True, "idempotency_key": "gpu_dep:dep-alice-001:0:stopped"})
                self.assertEqual(len(store.notifications), 1)

                # 3. Missing profile -> 404 rejected cleanly with error logged, deployment not broken
                with self.assertLogs("inferxe.notifications.helper", level=logging.ERROR):
                    r_missing = emit_deployment_lifecycle_notification(
                        "initiated",
                        user_id="cust-no-profile",
                        deployment={**dep, "id": "dep-ghost-1", "user_id": "cust-no-profile", "status": "provisioning"},
                    )
                self.assertIsNone(r_missing)
                self.assertEqual(len(store.notifications), 1)

                # 4. Customer inbox & unread count isolation (Alice = 1, Bob = 0)
                alice_user = notif_auth.AuthenticatedUser("cust-alice", "alice@example.com", ["customer"], {"sub": "cust-alice", "token_use": "id"})
                bob_user = notif_auth.AuthenticatedUser("cust-bob", "bob@example.com", ["customer"], {"sub": "cust-bob", "token_use": "id"})

                notifications_app.dependency_overrides[notif_auth.get_current_user] = lambda: alice_user
                alice_inbox = api_client.get("/api/notifications").json()
                alice_unread = api_client.get("/api/notifications/unread-count").json()
                self.assertEqual(alice_inbox["total"], 1)
                self.assertEqual(alice_inbox["items"][0]["related_entity_id"], "dep-alice-001")
                self.assertEqual(alice_unread["unread_count"], 1)

                notifications_app.dependency_overrides[notif_auth.get_current_user] = lambda: bob_user
                bob_inbox = api_client.get("/api/notifications").json()
                bob_unread = api_client.get("/api/notifications/unread-count").json()
                self.assertEqual(bob_inbox["total"], 0)
                self.assertEqual(bob_unread["unread_count"], 0)
        finally:
            notifications_app.dependency_overrides.clear()
            httpd.shutdown()
            httpd.server_close()

    def test_notification_service_checked_deduplicates_via_outbox(self):
        class _Cur:
            def execute(self, sql, params=None):
                pass

            def fetchone(self):
                return {"user_id": "cust-alice", "status": "active"}

        class _Conn:
            def __init__(self):
                self.rolled_back = False

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def cursor(self, **_):
                return _Cur()

            def rollback(self):
                self.rolled_back = True

        conn = _Conn()
        with patch.object(notif_service, "DBConnection", lambda **_: conn), \
                patch.object(notif_service.NotificationService, "record_outbox_event", return_value=("evt_dup", True)) as mock_outbox, \
                patch.object(notif_service.NotificationService, "_create_notification_internal") as mock_insert:
            res = notif_service.NotificationService.create_customer_notification_checked(
                user_id="cust-alice",
                title="GPU Deployment Running",
                message="Duplicate",
                notification_type="GPU_DEPLOYMENT",
                related_entity_id="dep-1",
                idempotency_key="gpu_dep:dep-1:0:running",
            )

        self.assertTrue(conn.rolled_back)
        self.assertEqual(res, {"duplicate": True})
        mock_outbox.assert_called_once()
        mock_insert.assert_not_called()


if __name__ == "__main__":
    unittest.main()
