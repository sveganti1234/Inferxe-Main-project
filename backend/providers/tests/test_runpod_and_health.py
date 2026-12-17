"""
RunPod Adapter, GPU Health Collector Bridge & Route Tests
=========================================================
Tests RunPodGpuProvider against MockTransport GraphQL stubs, verifies timeout
reconciliation via find_instance_by_deployment, confirms ProviderCatalogCollector
and GpuHealthEngine keep unsupported hardware metrics as CheckResultStatus.UNSUPPORTED,
and exercises /api/v1/gpu/providers endpoints.
"""

from __future__ import annotations

import json
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from gpu_health.collectors.composite_collector import CompositeGpuCollector  # noqa: E402
from gpu_health.collectors.mock_collector import MockGpuCollector  # noqa: E402
from gpu_health.collectors.provider_collector import ProviderCatalogCollector  # noqa: E402
from gpu_health.core.engine import GpuHealthEngine  # noqa: E402
from gpu_health.core.types import CheckResultStatus  # noqa: E402
from inference.main import app  # noqa: E402
from inference.routes import get_gpu_deployment_service  # noqa: E402
from providers.base import ProviderAuthenticationError  # noqa: E402
from providers.capabilities import ProviderCapability, ProviderStatusEnum  # noqa: E402
from providers.registry import ProviderRegistry  # noqa: E402
from providers.template.adapter import TemplateGpuProvider  # noqa: E402
from providers.template.config import TemplateProviderConfig  # noqa: E402
from providers.tests.contract import ProviderContractTestMixin  # noqa: E402
from providers.types import InstanceStatus, InstanceStatusEnum, ProvisionRequest  # noqa: E402

try:
    from providers.runpod.adapter import RunPodGpuProvider  # noqa: E402
    from providers.runpod.config import RunPodConfig  # noqa: E402

    _HAS_RUNPOD = True
except ImportError:
    RunPodGpuProvider = None  # type: ignore[assignment,misc]
    RunPodConfig = None  # type: ignore[assignment,misc]
    _HAS_RUNPOD = False


def _make_runpod_transport(state: dict) -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.headers.get("Authorization") != "Bearer rp-secret-token":
            return httpx.Response(401, json={"error": "Unauthorized token rp-secret-token"})

        body = json.loads(request.content.decode("utf-8"))
        query = body.get("query", "")
        variables = body.get("variables") or {}

        if "InferxeViewer" in query:
            return httpx.Response(200, json={"data": {"myself": {"id": "user-rp-1"}}})

        if "InferxeGpuTypes" in query:
            return httpx.Response(
                200,
                json={
                    "data": {
                        "gpuTypes": [
                            {
                                "id": "NVIDIA L40S",
                                "displayName": "L40S",
                                "memoryInGb": 48,
                                "securePrice": 1.14,
                                "communityPrice": 0.89,
                                "lowestPrice": {
                                    "minimumBidPrice": 0.59,
                                    "uninterruptablePrice": 1.14,
                                },
                            },
                            {
                                "id": "NVIDIA H100 80GB HBM3",
                                "displayName": "H100 SXM",
                                "memoryInGb": 80,
                                "securePrice": 2.99,
                                "communityPrice": 2.69,
                                "lowestPrice": {
                                    "minimumBidPrice": 1.99,
                                    "uninterruptablePrice": 2.99,
                                },
                            },
                        ]
                    }
                },
            )

        if "InferxeDeployOnDemand" in query or "InferxeDeploySpot" in query:
            inp = variables.get("input", {})
            state["deploy_calls"] += 1
            pod_id = "rp-pod-777"
            pod = {
                "id": pod_id,
                "name": inp.get("name"),
                "desiredStatus": "RUNNING",
                "costPerHr": 1.14,
                "machine": {"gpuDisplayName": "L40S"},
                "runtime": {
                    "uptimeInSeconds": 120,
                    "ports": [{"ip": "198.51.100.12", "isIpPublic": True, "privatePort": 22, "publicPort": 31022}],
                    "gpus": [{"id": "gpu0", "gpuUtilPercent": 38.0, "memoryUtilPercent": 45.0}],
                },
            }
            state["pods"][pod_id] = pod
            key = "podRentInterruptable" if "InferxeDeploySpot" in query else "podFindAndDeployOnDemand"
            return httpx.Response(200, json={"data": {key: pod}})

        if "InferxeMyPods" in query:
            return httpx.Response(200, json={"data": {"myself": {"pods": list(state["pods"].values())}}})

        if "InferxePod" in query:
            pod_id = (variables.get("input") or {}).get("podId")
            return httpx.Response(200, json={"data": {"pod": state["pods"].get(pod_id)}})

        if "InferxeStopPod" in query:
            pod_id = (variables.get("input") or {}).get("podId")
            pod = state["pods"].get(pod_id)
            if pod:
                pod["desiredStatus"] = "EXITED"
            return httpx.Response(200, json={"data": {"podStop": {"id": pod_id, "desiredStatus": "EXITED"}}})

        if "InferxeResumePod" in query:
            pod_id = (variables.get("input") or {}).get("podId")
            pod = state["pods"].get(pod_id)
            if pod:
                pod["desiredStatus"] = "RUNNING"
            return httpx.Response(200, json={"data": {"podResume": {"id": pod_id, "desiredStatus": "RUNNING"}}})

        if "InferxeTerminatePod" in query:
            pod_id = (variables.get("input") or {}).get("podId")
            state["pods"].pop(pod_id, None)
            return httpx.Response(200, json={"data": {"podTerminate": None}})

        return httpx.Response(400, json={"errors": [{"message": "Unhandled test query"}]})

    return httpx.MockTransport(handler)


@unittest.skipUnless(_HAS_RUNPOD, "Optional runpod provider plugin is not installed.")
class TestRunPodAdapterContract(ProviderContractTestMixin, unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.state = {"pods": {}, "deploy_calls": 0}
        assert RunPodConfig is not None and RunPodGpuProvider is not None
        cfg = RunPodConfig(enabled=True, api_key="rp-secret-token")
        os.environ.pop("INFERXE_USD_TO_INR_RATE", None)
        self.provider = RunPodGpuProvider(config=cfg, transport=_make_runpod_transport(self.state))
        self.contract_gpu_id = "l40s"

    async def test_usd_pricing_without_hardcoded_fx_and_reconciliation(self) -> None:
        offerings = await self.provider.list_offerings()
        l40s = next(o for o in offerings if o.gpu_id == "l40s")
        self.assertEqual(l40s.original_price, 1.14)
        self.assertEqual(l40s.original_currency, "USD")
        self.assertEqual(l40s.conversion_status, "unavailable")
        self.assertIsNone(l40s.hourly_price_inr)
        self.assertIsNone(l40s.architecture)

        # Capabilities must declare only telemetry RunPod supports (utilization, not temperature)
        self.assertTrue(self.provider.supports_capability(ProviderCapability.GET_GPU_UTILIZATION))
        self.assertFalse(self.provider.supports_capability(ProviderCapability.GET_GPU_TEMPERATURE))

        dep_id = "33333333-3333-4333-8333-333333333333"
        req = ProvisionRequest(
            deployment_id=dep_id,
            customer_id="cust-rp",
            gpu_id="l40s",
            provider_id="runpod",
            model_name="Qwen/Qwen2.5-7B-Instruct",
        )
        handle1 = await self.provider.provision_instance(req)
        self.assertEqual(self.state["deploy_calls"], 1)

        # Re-submitting same deployment_id reconciles via find_instance_by_deployment instead of launching again
        handle2 = await self.provider.provision_instance(req)
        self.assertEqual(handle1.provider_instance_id, handle2.provider_instance_id)
        self.assertEqual(self.state["deploy_calls"], 1)

    async def test_unconfigured_runpod_reports_missing_credentials_and_masks_bad_token(self) -> None:
        assert RunPodConfig is not None and RunPodGpuProvider is not None
        no_key_provider = RunPodGpuProvider(config=RunPodConfig(enabled=True, api_key=""))
        health = await no_key_provider.check_api_health()
        self.assertEqual(health["status"], ProviderStatusEnum.MISSING_CREDENTIALS.value)
        with self.assertRaises(ProviderAuthenticationError):
            await no_key_provider.list_offerings()

        bad_key_provider = RunPodGpuProvider(
            config=RunPodConfig(enabled=True, api_key="wrong-key-999"),
            transport=_make_runpod_transport({"pods": {}, "deploy_calls": 0}),
        )
        with self.assertRaises(ProviderAuthenticationError) as ctx:
            await bad_key_provider.list_offerings()
        self.assertNotIn("wrong-key-999", ctx.exception.message)


class TestProviderHealthEngineIntegration(unittest.IsolatedAsyncioTestCase):
    async def test_provider_collector_and_composite_preserve_unsupported_sensors(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "GET" and request.url.path.endswith("/gpus"):
                return httpx.Response(
                    200,
                    json={
                        "data": [
                            {
                                "id": "l40s",
                                "name": "NVIDIA L40S",
                                "vram_gb": 48,
                                "price_per_hour": 1.14,
                                "currency": "USD",
                                "region": "us-east-1",
                                "available_count": 4,
                            }
                        ]
                    },
                )
            return httpx.Response(404)

        class _TelemetryProvider(TemplateGpuProvider):
            supports_utilization_telemetry = True

            @property
            def provider_id(self) -> str:
                return "cloudx"

            async def list_instances(self) -> list[InstanceStatus]:
                return [
                    InstanceStatus(
                        instance_id="inst-777",
                        provider_instance_id="cx-pod-777",
                        provider_id=self.provider_id,
                        gpu_id="l40s",
                        status=InstanceStatusEnum.RUNNING,
                        uptime_seconds=300,
                        gpu_utilization_pct=40.0,
                        temperature_celsius=None,
                        service_healthy=True,
                    )
                ]

        cfg = TemplateProviderConfig(enabled=True, api_key="cx-secret", api_url="https://api.cloudx.test/v1")
        cloud_provider = _TelemetryProvider(config=cfg, transport=httpx.MockTransport(handler))

        reg = ProviderRegistry(enabled=["cloudx"], discover_plugins=False)
        reg.register(cloud_provider)

        collector = ProviderCatalogCollector(registry=reg)
        self.assertTrue(collector.is_available())
        devices = await collector.detect_devices()
        self.assertEqual(len(devices), 1)
        self.assertEqual(devices[0].gpu_id, "cloudx:cx-pod-777")

        # Run GpuHealthEngine without duplicating health logic:
        # utilization is evaluated as PASSED; thermal/compute/driver remain UNSUPPORTED
        engine = GpuHealthEngine(collector=collector)
        report = await engine.run_all_checks("cloudx:cx-pod-777")
        checks_by_name = {c.check_name: c for c in report.individual_checks}
        self.assertEqual(checks_by_name["utilization"].status, CheckResultStatus.PASSED)
        self.assertEqual(checks_by_name["thermal"].status, CheckResultStatus.UNSUPPORTED)
        self.assertEqual(checks_by_name["compute"].status, CheckResultStatus.UNSUPPORTED)
        self.assertEqual(checks_by_name["driver"].status, CheckResultStatus.UNSUPPORTED)
        self.assertIn("thermal", report.unsupported_metrics)

        # Composite collector merges mock + provider cleanly
        composite = CompositeGpuCollector([MockGpuCollector(include_test_fixtures=False), collector])
        merged = await composite.detect_devices()
        merged_ids = {d.gpu_id for d in merged}
        self.assertIn("cloudx:cx-pod-777", merged_ids)
        self.assertGreaterEqual(len(merged_ids), 6)


class TestProviderStatusRoutes(unittest.TestCase):
    def test_gpu_providers_and_health_endpoints_never_leak_secrets(self) -> None:
        with patch.dict(
            os.environ,
            {
                "GPU_PROVIDERS": "mock,template",
                "GPU_PROVIDER_TEMPLATE_ENABLED": "true",
                "GPU_PROVIDER_TEMPLATE_API_KEY": "",
            },
            clear=False,
        ):
            reg = ProviderRegistry(discover_plugins=False)
            reg.register(TemplateGpuProvider(config=TemplateProviderConfig(enabled=True, api_key="")))
            from inference.gpu_deployment_service import GpuDeploymentService
            from inference.tests.test_gpu_deployments import FakeSshRepo, InMemoryDeploymentRepo

            svc = GpuDeploymentService(
                repo=InMemoryDeploymentRepo(),  # type: ignore[arg-type]
                ssh_repo=FakeSshRepo(),  # type: ignore[arg-type]
                registry=reg,
            )
            app.dependency_overrides[get_gpu_deployment_service] = lambda: svc
            try:
                client = TestClient(app)
                # Administrators only: anonymous callers cannot make the server call provider APIs.
                self.assertEqual(client.get("/api/v1/gpu/providers").status_code, 401)
                self.assertEqual(client.get("/api/v1/gpu/providers/health").status_code, 401)
                from inference.admin_auth import require_admin_session
                app.dependency_overrides[require_admin_session] = lambda: object()
                resp = client.get("/api/v1/gpu/providers")
                self.assertEqual(resp.status_code, 200, resp.text)
                providers = {p["provider_id"]: p for p in resp.json()["providers"]}
                self.assertEqual(providers["mock"]["status"], "enabled")
                self.assertEqual(providers["template"]["status"], "missing_credentials")

                health_resp = client.get("/api/v1/gpu/providers/health")
                self.assertEqual(health_resp.status_code, 200, health_resp.text)
                h_by_id = {p["provider_id"]: p for p in health_resp.json()["providers"]}
                self.assertEqual(h_by_id["mock"]["status"], "connected")
                self.assertEqual(h_by_id["template"]["status"], "missing_credentials")
            finally:
                app.dependency_overrides.clear()


if __name__ == "__main__":
    unittest.main()
