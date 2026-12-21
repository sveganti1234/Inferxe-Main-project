"""
Tests for Provider-Neutral Serverless Refactor & Opt-In Dev Mock Serverless Provider
=====================================================================================
Verifies:
1. Mock serverless is OFF by default (`backend_integrated == False`, mutating endpoints return 501).
2. Explicit dev opt-in (`GPU_PROVIDER_MOCK_SERVERLESS_ENABLED=true`) enables full mock lifecycle:
   profiles -> create -> edit (preserving existing secrets) -> pause/resume -> test ->
   job submit (sync success, async polling Queued->Running->Completed, failed, timed_out, queued->cancel) ->
   logs -> multi-day simulated usage & billing scoped by customer tenant -> delete.
3. Production environments (`INFERXE_ENV=production` / `APP_ENV=production` / `ENVIRONMENT=production`)
   UNCONDITIONALLY block mock serverless even if `GPU_PROVIDER_MOCK_SERVERLESS_ENABLED=true` and `GPU_PROVIDERS=mock`.
4. `inference.serverless_service` has zero direct coupling to `providers.runpod`.
"""

from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.pool import StaticPool

os.environ["INFERXE_TEST_MODE"] = "1"
os.environ.setdefault("DATABASE_URL", "sqlite:///:memory:")
BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from inference.auth import require_cognito_user  # noqa: E402
from inference.main import app  # noqa: E402
import inference.serverless_service as serverless_service_mod  # noqa: E402
from inference.serverless_routes import get_serverless_service  # noqa: E402
from inference.serverless_service import ServerlessService  # noqa: E402
from inference.supabase_serverless import PostgresServerlessRepository  # noqa: E402
from providers.capabilities import ProviderCapability  # noqa: E402
from providers.mock_adapter import MockGpuProvider  # noqa: E402
from providers.registry import ProviderRegistry  # noqa: E402


class MockServerlessGuardAndFlowTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine(
            "sqlite:///:memory:",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        self.repo = PostgresServerlessRepository(engine=self.engine)
        self.repo.ensure_sqlite_schema()
        self.current_user = "dev-user-alpha"
        app.dependency_overrides[require_cognito_user] = lambda: self.current_user

    def tearDown(self):
        app.dependency_overrides.clear()

    def _build_client(self, *, env_overrides=None):
        with patch.dict(os.environ, env_overrides or {}, clear=False):
            provider = MockGpuProvider()
            registry = ProviderRegistry(enabled=["mock"], discover_plugins=False)
            registry.register(provider, replace=True)
            service = ServerlessService(repo=self.repo, registry=registry)
            app.dependency_overrides[get_serverless_service] = lambda: service
            return TestClient(app), provider, registry

    def test_serverless_service_has_no_runpod_coupling(self):
        source = Path(serverless_service_mod.__file__).read_text(encoding="utf-8")
        self.assertNotIn("providers.runpod", source)
        self.assertNotIn("map_runpod", source)

    def test_mock_serverless_is_off_by_default(self):
        env_clean = {
            "INFERXE_ENV": "development",
            "APP_ENV": "development",
            "ENVIRONMENT": "development",
            "GPU_PROVIDER_MOCK_SERVERLESS_ENABLED": "",
        }
        with patch.dict(os.environ, env_clean, clear=False):
            client, provider, _ = self._build_client(env_overrides=env_clean)
            self.assertFalse(provider.is_serverless_enabled())
            self.assertFalse(provider.supports_capability(ProviderCapability.SERVERLESS_ENDPOINTS))

            caps = client.get("/api/v1/serverless/capabilities").json()
            self.assertFalse(caps["backend_integrated"])
            self.assertEqual(caps["supported_providers"], [])
            self.assertEqual(caps["profiles"], [])

            res = client.post(
                "/api/v1/serverless/endpoints",
                json={
                    "name": "blocked-default",
                    "provider_id": "mock",
                    "region": "in-south-1",
                    "gpu_profile_id": "mock-l4::in-south-1",
                    "container_image": "ghcr.io/inferxe/worker:v1",
                },
            )
            self.assertEqual(res.status_code, 501)

    def test_mock_serverless_always_blocked_in_production_even_with_flag(self):
        for env_key in ("INFERXE_ENV", "APP_ENV", "ENVIRONMENT"):
            with self.subTest(env_key=env_key):
                prod_env = {
                    "INFERXE_ENV": "",
                    "APP_ENV": "",
                    "ENVIRONMENT": "",
                    env_key: "production",
                    "GPU_PROVIDERS": "mock",
                    "GPU_PROVIDER_MOCK_SERVERLESS_ENABLED": "true",
                }
                with patch.dict(os.environ, prod_env, clear=False):
                    provider = MockGpuProvider(serverless_enabled=True)
                    registry = ProviderRegistry(enabled=["mock"], discover_plugins=False)
                    registry.register(provider, replace=True)
                    service = ServerlessService(repo=self.repo, registry=registry)
                    app.dependency_overrides[get_serverless_service] = lambda: service
                    client = TestClient(app)

                    self.assertFalse(provider.is_serverless_enabled())
                    caps = client.get("/api/v1/serverless/capabilities").json()
                    self.assertFalse(caps["backend_integrated"])
                    self.assertEqual(caps["supported_providers"], [])

                    create_res = client.post(
                        "/api/v1/serverless/endpoints",
                        json={
                            "name": "prod-blocked",
                            "provider_id": "mock",
                            "region": "in-south-1",
                            "gpu_profile_id": "mock-l4::in-south-1",
                            "container_image": "ghcr.io/inferxe/worker:v1",
                        },
                    )
                    self.assertIn(create_res.status_code, (501, 503))

                    usage_res = client.get("/api/v1/serverless/usage").json()
                    self.assertFalse(usage_res["backend_integrated"])
                    self.assertIsNone(usage_res["usage"])
                    self.assertEqual(usage_res["billing_history"], [])

    def test_opt_in_dev_mock_full_lifecycle_outcomes_and_isolation(self):
        dev_env = {
            "INFERXE_ENV": "development",
            "APP_ENV": "development",
            "ENVIRONMENT": "development",
            "GPU_PROVIDER_MOCK_SERVERLESS_ENABLED": "true",
        }
        with patch.dict(os.environ, dev_env, clear=False):
            client, provider, _ = self._build_client(env_overrides=dev_env)
            self.assertTrue(provider.is_serverless_enabled())

            # 1. Capabilities + profiles + scaling metrics
            caps = client.get("/api/v1/serverless/capabilities").json()
            self.assertTrue(caps["backend_integrated"])
            self.assertEqual(len(caps["supported_providers"]), 1)
            mock_meta = caps["supported_providers"][0]
            self.assertEqual(mock_meta["provider_id"], "mock")
            self.assertTrue(mock_meta["is_mock"])
            self.assertIn("gpu-utilization", mock_meta["supported_scaling_metrics"])
            self.assertGreaterEqual(len(caps["profiles"]), 3)

            # 2. Create endpoint
            ep_res = client.post(
                "/api/v1/serverless/endpoints",
                json={
                    "name": "llama-dev-ep",
                    "provider_id": "mock",
                    "region": "in-south-1",
                    "gpu_profile_id": "mock-l4::in-south-1",
                    "container_image": "ghcr.io/inferxe/worker:v1",
                    "env_vars": {"API_SECRET": "top-secret-123", "HF_TOKEN": "hf-initial-999"},
                    "min_workers": 0,
                    "max_workers": 3,
                    "autoscaling": {"metric": "gpu-utilization", "target": 75, "idle_timeout_seconds": 60},
                },
            )
            self.assertEqual(ep_res.status_code, 201, ep_res.text)
            ep = ep_res.json()["endpoint"]
            self.assertEqual(ep["status"], "active")
            self.assertIn("mock.serverless.inferxe.local", ep["endpoint_url"])
            self.assertEqual(ep["env_var_keys"], ["API_SECRET", "HF_TOKEN"])

            # 3. Update container without env_vars preserves existing mock secrets & env_var_keys
            upd_res = client.patch(
                f"/api/v1/serverless/endpoints/{ep['id']}?provider_id=mock",
                json={"max_workers": 5},
            )
            self.assertEqual(upd_res.status_code, 200)
            self.assertEqual(upd_res.json()["endpoint"]["max_workers"], 5)
            self.assertEqual(upd_res.json()["endpoint"]["env_var_keys"], ["API_SECRET", "HF_TOKEN"])
            self.assertEqual(
                provider._serverless_endpoints[ep["provider_endpoint_id"]]["env_vars"]["API_SECRET"],
                "top-secret-123",
            )

            # 3b. Updating only one env var preserves all other unchanged secrets and keys
            rot_res = client.patch(
                f"/api/v1/serverless/endpoints/{ep['id']}?provider_id=mock",
                json={"env_vars": {"HF_TOKEN": "hf-rotated-777"}},
            )
            self.assertEqual(rot_res.status_code, 200)
            self.assertEqual(rot_res.json()["endpoint"]["env_var_keys"], ["API_SECRET", "HF_TOKEN"])
            stored_env = provider._serverless_endpoints[ep["provider_endpoint_id"]]["env_vars"]
            self.assertEqual(stored_env["API_SECRET"], "top-secret-123")
            self.assertEqual(stored_env["HF_TOKEN"], "hf-rotated-777")

            # 4. Pause -> Resume -> Test probe
            self.assertEqual(client.post(f"/api/v1/serverless/endpoints/{ep['id']}/pause?provider_id=mock").status_code, 200)
            self.assertEqual(client.get(f"/api/v1/serverless/endpoints/{ep['id']}").json()["endpoint"]["status"], "paused")
            self.assertEqual(client.post(f"/api/v1/serverless/endpoints/{ep['id']}/resume?provider_id=mock").status_code, 200)
            test_res = client.post(f"/api/v1/serverless/endpoints/{ep['id']}/test?provider_id=mock")
            self.assertEqual(test_res.status_code, 200)
            self.assertEqual(test_res.json()["result"]["health"]["source"], "mock")

            # 5. Jobs: async poll Queued -> Running -> Completed, plus Fail, Timed Out, Cancelled, Logs
            j_async = client.post(
                "/api/v1/serverless/jobs?provider_id=mock",
                json={"endpoint_id": ep["id"], "payload": {"input": {"prompt": "hi"}}},
            ).json()["job"]
            self.assertEqual(j_async["status"], "Queued")
            self.assertEqual(client.get(f"/api/v1/serverless/jobs/{j_async['job_id']}").json()["job"]["status"], "Running")
            done_job = client.get(f"/api/v1/serverless/jobs/{j_async['job_id']}").json()["job"]
            self.assertEqual(done_job["status"], "Completed")
            self.assertEqual(done_job["result"]["source"], "mock")

            j_fail = client.post(
                "/api/v1/serverless/jobs?provider_id=mock",
                json={"endpoint_id": ep["id"], "payload": {"simulate": "failed"}},
            ).json()["job"]
            self.assertEqual(j_fail["status"], "Failed")
            self.assertIn("source: mock", j_fail["error"])

            j_timeout = client.post(
                "/api/v1/serverless/jobs?provider_id=mock",
                json={"endpoint_id": ep["id"], "payload": {"simulate": "timed_out"}},
            ).json()["job"]
            self.assertEqual(j_timeout["status"], "Timed Out")

            j_hold = client.post(
                "/api/v1/serverless/jobs?provider_id=mock",
                json={"endpoint_id": ep["id"], "payload": {"simulate": "stay_queued"}},
            ).json()["job"]
            self.assertEqual(j_hold["status"], "Queued")
            cancel_res = client.post(f"/api/v1/serverless/jobs/{j_hold['job_id']}/cancel?provider_id=mock")
            self.assertEqual(cancel_res.status_code, 200)
            self.assertEqual(cancel_res.json()["job"]["status"], "Cancelled")

            logs_res = client.get(f"/api/v1/serverless/jobs/{j_async['job_id']}/logs?provider_id=mock")
            self.assertEqual(logs_res.status_code, 200)
            self.assertTrue(any("[mock]" in line for line in logs_res.json()["logs"]))

            # 6. Fake multi-day usage & tenant isolation
            usage_alpha = client.get("/api/v1/serverless/usage").json()
            self.assertTrue(usage_alpha["backend_integrated"])
            self.assertGreater(usage_alpha["usage"]["gpu_consumption_seconds"], 0.0)
            self.assertGreaterEqual(len(usage_alpha["billing_history"]), 2)
            self.assertEqual(usage_alpha["endpoint_usage"][0]["source"], "mock")
            self.assertIn("[MOCK Dev Preview]", usage_alpha["billing_history"][0]["description"])

            # Another tenant must see zero endpoints/jobs/usage from dev-user-alpha
            self.current_user = "dev-user-bravo"
            self.assertEqual(client.get("/api/v1/serverless/endpoints").json()["endpoints"], [])
            self.assertEqual(client.get("/api/v1/serverless/jobs").json()["jobs"], [])
            usage_bravo = client.get("/api/v1/serverless/usage").json()
            self.assertEqual(usage_bravo["usage"]["gpu_consumption_seconds"], 0.0)
            self.assertEqual(usage_bravo["endpoint_usage"], [])
            self.assertEqual(usage_bravo["billing_history"], [])

            # 7. Delete endpoint cleanly
            self.current_user = "dev-user-alpha"
            del_res = client.delete(f"/api/v1/serverless/endpoints/{ep['id']}?provider_id=mock")
            self.assertEqual(del_res.status_code, 200)
            self.assertEqual(client.get("/api/v1/serverless/endpoints").json()["endpoints"], [])


if __name__ == "__main__":
    unittest.main()
