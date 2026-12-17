"""
Unit tests for Serverless GPU capability inspection and API boundary (`/api/v1/serverless/*`).
Verifies that:
- Existing Dedicated GPU providers do not claim serverless capabilities by default.
- Unauthenticated calls are refused.
- Unsupported serverless create/update/delete/job calls return HTTP 501 `not_supported` cleanly.
- A capability-enabled test adapter exposes profiles/endpoints cleanly through the separation boundary.
"""

from __future__ import annotations

import os
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

os.environ["INFERXE_TEST_MODE"] = "1"
os.environ.setdefault("DATABASE_URL", "sqlite:///:memory:")
BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from fastapi.testclient import TestClient  # noqa: E402

from inference.auth import require_cognito_user  # noqa: E402
from inference.gpu_deployment_service import GpuDeploymentService  # noqa: E402
from inference.main import app  # noqa: E402
from inference.routes import get_gpu_deployment_service  # noqa: E402
from providers.mock_adapter import MockGpuProvider  # noqa: E402
from providers.registry import ProviderRegistry  # noqa: E402
from providers.serverless import (  # noqa: E402
    ServerlessEndpointRecord,
    ServerlessEndpointStatus,
    ServerlessProfile,
)


class _DummyDeployRepo:
    def list_deployments(self, _user_id):
        return []


class _ServerlessCapableTestProvider(MockGpuProvider):
    supports_serverless_profiles = True
    supports_serverless_endpoints = True
    supports_serverless_create_endpoint = True
    supports_serverless_delete_endpoint = True
    supports_serverless_usage = True
    serverless_regions = ["in-south-1"]

    async def list_serverless_profiles(self):
        return [
            ServerlessProfile(
                profile_id="srv-l40s",
                gpu_model="NVIDIA L40S",
                vram_gb=48,
                provider_id=self.provider_id,
                provider_name=self.display_name,
                region="in-south-1",
                currency="INR",
                price_per_second=0.032,
                price_per_hour_equiv=115.2,
                available=True,
                capabilities=self.capabilities(),
            )
        ]

    async def list_serverless_endpoints(self, *, user_id: str):
        return [
            ServerlessEndpointRecord(
                id="ep-test-1",
                name="embed-prod",
                provider_id=self.provider_id,
                provider_name=self.display_name,
                region="in-south-1",
                gpu_profile_id="srv-l40s",
                gpu_model="NVIDIA L40S",
                endpoint_url="https://mock.inferxe.test/serverless/ep-test-1",
                status=ServerlessEndpointStatus.ACTIVE,
                active_workers=1,
                min_workers=0,
                max_workers=4,
                request_count=12,
                created_at=datetime.now(timezone.utc),
                container_image="ghcr.io/example/worker:v1",
                env_var_keys=["MODEL_ID"],
                supported_actions=["pause", "resume", "delete"],
            )
        ]

    async def get_serverless_usage(self, *, user_id: str):
        return {
            "gpu_consumption_seconds": 120.5,
            "execution_duration_seconds": 120.5,
            "worker_hours": 0.0335,
            "storage_charge": 0.0,
            "network_charge": 0.0,
            "currency": "INR",
            "endpoint_usage": [],
            "billing_history": [],
        }


class ServerlessRoutesTests(unittest.TestCase):
    def tearDown(self):
        app.dependency_overrides.clear()

    def _mount_service(self, registry: ProviderRegistry):
        service = GpuDeploymentService(repo=_DummyDeployRepo(), ssh_repo=object(), registry=registry)
        app.dependency_overrides[get_gpu_deployment_service] = lambda: service
        app.dependency_overrides[require_cognito_user] = lambda: "user-123"
        return TestClient(app)

    def test_requires_authentication(self):
        app.dependency_overrides.clear()
        client = TestClient(app)
        res = client.get("/api/v1/serverless/capabilities")
        self.assertIn(res.status_code, (401, 403))

    def test_dedicated_providers_declare_no_serverless_support_by_default(self):
        registry = ProviderRegistry(enabled=["mock"], discover_plugins=False)
        client = self._mount_service(registry)

        caps = client.get("/api/v1/serverless/capabilities")
        self.assertEqual(caps.status_code, 200)
        body = caps.json()
        self.assertFalse(body["backend_integrated"])
        self.assertEqual(body["supported_providers"], [])
        self.assertEqual(body["profiles"], [])

        eps = client.get("/api/v1/serverless/endpoints")
        self.assertEqual(eps.status_code, 200)
        self.assertFalse(eps.json()["backend_integrated"])
        self.assertEqual(eps.json()["endpoints"], [])

        jobs = client.get("/api/v1/serverless/jobs")
        self.assertEqual(jobs.status_code, 200)
        self.assertEqual(jobs.json()["jobs"], [])

        usage = client.get("/api/v1/serverless/usage")
        self.assertEqual(usage.status_code, 200)
        self.assertFalse(usage.json()["backend_integrated"])
        self.assertIsNone(usage.json()["usage"])

    def test_create_endpoint_returns_501_not_supported_when_provider_lacks_serverless(self):
        registry = ProviderRegistry(enabled=["mock"], discover_plugins=False)
        client = self._mount_service(registry)

        res = client.post(
            "/api/v1/serverless/endpoints",
            json={
                "name": "my-worker-1",
                "provider_id": "mock",
                "region": "in-south-1",
                "gpu_profile_id": "l40s",
                "container_image": "ghcr.io/example/worker:latest",
                "min_workers": 0,
                "max_workers": 2,
                "execution_timeout_seconds": 300,
            },
        )
        self.assertEqual(res.status_code, 501)
        data = res.json()
        self.assertFalse(data["supported"])
        self.assertEqual(data["status"], "not_supported")
        self.assertEqual(data["capability"], "serverless_create_endpoint")

    def test_capable_serverless_provider_exposes_only_verified_profiles_endpoints_and_usage(self):
        registry = ProviderRegistry(enabled=["mock"], discover_plugins=False)
        registry.register(_ServerlessCapableTestProvider(), replace=True)
        client = self._mount_service(registry)

        caps = client.get("/api/v1/serverless/capabilities")
        self.assertEqual(caps.status_code, 200)
        body = caps.json()
        self.assertTrue(body["backend_integrated"])
        self.assertEqual(len(body["supported_providers"]), 1)
        self.assertEqual(body["profiles"][0]["profile_id"], "srv-l40s")

        eps = client.get("/api/v1/serverless/endpoints")
        self.assertEqual(eps.status_code, 200)
        self.assertEqual(eps.json()["endpoints"][0]["name"], "embed-prod")

        usage = client.get("/api/v1/serverless/usage")
        self.assertEqual(usage.status_code, 200)
        self.assertTrue(usage.json()["backend_integrated"])
        self.assertEqual(usage.json()["usage"]["gpu_consumption_seconds"], 120.5)

        # Pause/resume was NOT declared on _ServerlessCapableTestProvider -> must refuse with 501
        pause = client.post("/api/v1/serverless/endpoints/ep-test-1/pause?provider_id=mock")
        self.assertEqual(pause.status_code, 501)
        self.assertEqual(pause.json()["status"], "not_supported")


if __name__ == "__main__":
    unittest.main()
