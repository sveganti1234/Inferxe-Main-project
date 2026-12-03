"""
Regression tests for the 7 GPU Health Check Engine improvements:
1. Memory check safety & high VRAM warnings
2. Mock GPU readiness & offline handling distinction
3. Admin-configured minimum compute capability enforcement
4. Bounded timeout handling across collector & overall cycle
5. NvidiaGpuCollector cache TTL, driver/hardware fingerprint invalidation, and pruning
6. Supabase PostgREST & SQLAlchemy persistence + honest failure reporting
7. Strict GPU identification (listing_id, provider_id, hardware_uuid, 404 isolation)
"""

import asyncio
import json
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx2
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

_BACKEND_DIR = str(Path(__file__).resolve().parents[2])
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)

from gpu_health.checks.memory_check import MemoryCheck
from gpu_health.collectors.mock_collector import MockGpuCollector
from gpu_health.collectors.nvidia_collector import NvidiaGpuCollector
from gpu_health.core.collector import BaseGpuCollector, CollectorTimeoutError
from gpu_health.core.config import HealthThresholds
from gpu_health.core.engine import GpuHealthEngine
from gpu_health.core.evaluator import HealthEvaluator
from gpu_health.core.readiness import DeploymentReadinessChecker
from gpu_health.core.types import (
    AvailabilityStatus,
    CheckResult,
    CheckResultStatus,
    DeploymentRequirement,
    GpuDeviceInfo,
    GpuMetrics,
    HealthStatus,
    MetricCapability,
)
from gpu_health.models import Base as GpuHealthBase
from gpu_health.routes import router as gpu_health_router
from gpu_health.service import GpuHealthService
import gpu_health.routes as gpu_health_routes


class _HungCollector(BaseGpuCollector):
    """Collector simulating hung discovery, telemetry, or check execution."""

    def __init__(self, hang_detect: bool = False, hang_metrics: bool = False, step_delay: float = 0.0):
        self._hang_detect = hang_detect
        self._hang_metrics = hang_metrics
        self._step_delay = step_delay
        self._device = GpuDeviceInfo(
            gpu_id="hw-gpu-0",
            device_index=0,
            vendor="NVIDIA",
            model="NVIDIA L40S",
            total_vram_bytes=48 * 1024 ** 3,
            driver_version="550.54.15",
            runtime_version="CUDA 12.4",
            compute_capability="8.9",
            capabilities=[
                MetricCapability.ACCESSIBILITY,
                MetricCapability.DRIVER,
                MetricCapability.MEMORY_INFO,
                MetricCapability.MEMORY_ALLOCATION,
                MetricCapability.COMPUTE,
                MetricCapability.THERMAL,
                MetricCapability.UTILIZATION,
            ],
        )

    @property
    def collector_id(self) -> str:
        return "hung-test"

    @property
    def vendor_name(self) -> str:
        return "NVIDIA"

    def is_available(self) -> bool:
        return True

    async def detect_devices(self):
        if self._hang_detect:
            await asyncio.sleep(5.0)
        return [self._device]

    async def get_device_info(self, gpu_id: str):
        return self._device

    async def collect_metrics(self, gpu_id: str):
        if self._hang_metrics:
            await asyncio.sleep(5.0)
        return GpuMetrics(
            gpu_id=gpu_id,
            vram_used_bytes=4 * 1024 ** 3,
            vram_free_bytes=44 * 1024 ** 3,
            temperature_celsius=45.0,
            gpu_utilization_pct=10.0,
        )

    async def test_memory_allocation(self, gpu_id: str, size_bytes: int, timeout_seconds: float) -> bool:
        if self._step_delay > 0:
            await asyncio.sleep(self._step_delay)
        return True

    async def test_compute(self, gpu_id: str, timeout_seconds: float) -> bool:
        if self._step_delay > 0:
            await asyncio.sleep(self._step_delay)
        return True


class TestMemoryCheckImprovements(unittest.TestCase):
    def test_missing_memory_telemetry_returns_unavailable_without_false_zero(self):
        collector = MockGpuCollector()
        dev = GpuDeviceInfo(
            gpu_id="no-mem-gpu",
            vendor="NVIDIA",
            model="Custom GPU",
            total_vram_bytes=24 * 1024 ** 3,
            capabilities=[MetricCapability.MEMORY_INFO],
        )
        metrics = GpuMetrics(gpu_id="no-mem-gpu", vram_used_bytes=None, vram_free_bytes=None)
        res = asyncio.run(
            MemoryCheck().run(dev, metrics, collector, HealthThresholds.default())
        )
        self.assertEqual(res.status, CheckResultStatus.UNAVAILABLE)
        self.assertNotIn("0.0%", res.message)
        self.assertIsNone(res.metrics["usage_pct"])

    def test_missing_free_vram_with_used_vram_does_not_crash(self):
        collector = MockGpuCollector()
        dev = GpuDeviceInfo(
            gpu_id="used-only-gpu",
            vendor="NVIDIA",
            model="Custom GPU",
            total_vram_bytes=100 * 1024 ** 3,
            capabilities=[MetricCapability.MEMORY_INFO],
        )
        metrics = GpuMetrics(
            gpu_id="used-only-gpu",
            vram_used_bytes=87 * 1024 ** 3,
            vram_free_bytes=None,
        )
        res = asyncio.run(
            MemoryCheck().run(dev, metrics, collector, HealthThresholds.default())
        )
        self.assertEqual(res.status, CheckResultStatus.WARNING)
        self.assertIn("87.0%", res.message)
        self.assertIn("unknown", res.message.lower())

    def test_high_vram_warning_threshold_and_evaluator_flagging(self):
        collector = MockGpuCollector()
        dev = GpuDeviceInfo(
            gpu_id="high-mem-gpu",
            vendor="NVIDIA",
            model="Custom GPU",
            total_vram_bytes=100 * 1024 ** 3,
            capabilities=[MetricCapability.MEMORY_INFO],
        )
        metrics = GpuMetrics(
            gpu_id="high-mem-gpu",
            vram_used_bytes=88 * 1024 ** 3,
            vram_free_bytes=12 * 1024 ** 3,
            temperature_celsius=50.0,
        )
        thresholds = HealthThresholds.default()
        res = asyncio.run(MemoryCheck().run(dev, metrics, collector, thresholds))
        self.assertEqual(res.status, CheckResultStatus.WARNING)
        report = HealthEvaluator(thresholds).evaluate(dev, metrics, [res])
        self.assertEqual(report.overall_status, HealthStatus.WARNING)
        self.assertTrue(any("VRAM" in rec for rec in report.recommendations))


class TestComputeCapabilityAndMockReadiness(unittest.TestCase):
    def test_compute_capability_rejects_below_minimum_and_missing(self):
        engine = GpuHealthEngine(collector=MockGpuCollector())
        req_high = DeploymentRequirement(required_vram_bytes=8 * 1024 ** 3, min_compute_capability="9.0")

        # sample-gpu-101 is L40S (compute capability 8.9) -> rejected for >= 9.0
        res_l40s = asyncio.run(engine.check_deployment_readiness("sample-gpu-101", req_high))
        self.assertFalse(res_l40s.is_ready)
        self.assertIn("compute_capability", res_l40s.missing_requirements)
        self.assertTrue(res_l40s.is_mock)
        self.assertEqual(res_l40s.source, "mock")

        # sample-gpu-104 is H100 (compute capability 9.0) -> accepted for >= 9.0
        res_h100 = asyncio.run(engine.check_deployment_readiness("sample-gpu-104", req_high))
        self.assertTrue(res_h100.is_ready)
        self.assertTrue(res_h100.is_mock)

        # mock-gpu-minimal has None compute_capability -> rejected when requirement asks for >= 8.0
        req_8 = DeploymentRequirement(required_vram_bytes=1 * 1024 ** 3, min_compute_capability="8.0")
        res_minimal = asyncio.run(engine.check_deployment_readiness("mock-gpu-minimal", req_8))
        self.assertFalse(res_minimal.is_ready)
        self.assertIn("compute_capability", res_minimal.missing_requirements)

    def test_hardware_vs_mock_readiness_source_distinction(self):
        dev = GpuDeviceInfo(
            gpu_id="nvidia-gpu-0",
            vendor="NVIDIA",
            model="NVIDIA H100 PCIe",
            total_vram_bytes=80 * 1024 ** 3,
            driver_version="550.54.15",
            runtime_version="CUDA 12.4",
            compute_capability="9.0",
        )
        metrics = GpuMetrics(
            gpu_id="nvidia-gpu-0",
            vram_used_bytes=4 * 1024 ** 3,
            vram_free_bytes=76 * 1024 ** 3,
            temperature_celsius=40.0,
        )
        checks = [
            CheckResult(
                check_name="memory",
                status=CheckResultStatus.PASSED,
                message="VRAM healthy: 76.0 GB free",
                metrics={"vram_free_bytes": 76 * 1024 ** 3, "vram_used_bytes": 4 * 1024 ** 3},
            ),
            CheckResult(
                check_name="thermal",
                status=CheckResultStatus.PASSED,
                message="Core temperature normal at 40.0°C",
                metrics={"temperature_celsius": 40.0},
            ),
        ]
        report = HealthEvaluator().evaluate(dev, metrics, checks)
        checker = DeploymentReadinessChecker()
        res = checker.evaluate_readiness(
            report,
            DeploymentRequirement(required_vram_bytes=16 * 1024 ** 3, min_compute_capability="8.0"),
        )
        self.assertTrue(res.is_ready)
        self.assertFalse(res.is_mock)
        self.assertEqual(res.source, "hardware")
        self.assertFalse(any("[Mock Readiness]" in r for r in res.reasons))

    def test_unhealthy_and_busy_mock_gpus_are_not_ready(self):
        engine = GpuHealthEngine(collector=MockGpuCollector())
        req = DeploymentRequirement(required_vram_bytes=4 * 1024 ** 3)
        for gpu_id in ("sample-gpu-103", "sample-gpu-105", "mock-gpu-1", "mock-gpu-critical"):
            res = asyncio.run(engine.check_deployment_readiness(gpu_id, req))
            self.assertFalse(res.is_ready, msg=f"{gpu_id} must not be marked ready")
            self.assertTrue(res.is_mock)


class TestTimeoutAndCacheImprovements(unittest.TestCase):
    def test_detect_and_collect_metrics_timeout_raise_typed_error(self):
        eng_detect = GpuHealthEngine(
            collector=_HungCollector(hang_detect=True),
            thresholds=HealthThresholds(check_timeout_seconds=0.1),
        )
        with self.assertRaises(CollectorTimeoutError):
            asyncio.run(eng_detect.detect_gpus())

        eng_metrics = GpuHealthEngine(
            collector=_HungCollector(hang_metrics=True),
            thresholds=HealthThresholds(check_timeout_seconds=0.1),
        )
        with self.assertRaises(CollectorTimeoutError):
            asyncio.run(eng_metrics.collect_metrics("hw-gpu-0"))

        report = asyncio.run(eng_metrics.run_all_checks("hw-gpu-0", timeout_seconds=0.1))
        self.assertEqual(report.overall_status, HealthStatus.CRITICAL)
        self.assertFalse(report.is_deployment_ready)
        self.assertEqual(report.individual_checks[0].check_name, "telemetry_collection")

    def test_overall_timeout_bounds_sequential_checks(self):
        collector = _HungCollector(step_delay=0.15)
        engine = GpuHealthEngine(
            collector=collector,
            thresholds=HealthThresholds(check_timeout_seconds=0.5, overall_timeout_seconds=0.2),
        )
        report = asyncio.run(engine.run_all_checks("hw-gpu-0", timeout_seconds=0.5, overall_timeout_seconds=0.2))
        self.assertLess(report.execution_duration_ms, 1000.0)
        self.assertTrue(any("overall cycle timeout" in c.message.lower() for c in report.individual_checks))

    def test_nvidia_collector_cache_ttl_and_driver_invalidation(self):
        collector = NvidiaGpuCollector(cache_ttl_seconds=60.0)
        collector._smi_path = "mock-nvidia-smi"

        smi_calls = 0
        runtime_calls = 0
        current_rows = [
            ["0", "NVIDIA L40S", "49152", "550.54.15", "0000:01:00.0", "0", "0", "GPU-uuid-1", "8.9"],
        ]
        current_runtime = "CUDA 12.4"

        def fake_smi(fields):
            nonlocal smi_calls
            smi_calls += 1
            return list(current_rows)

        def fake_runtime():
            nonlocal runtime_calls
            if collector._runtime_checked:
                return collector._cached_runtime_version
            collector._runtime_checked = True
            runtime_calls += 1
            collector._cached_runtime_version = current_runtime
            return current_runtime

        with (
            patch.object(collector, "_run_smi_query", side_effect=fake_smi),
            patch.object(collector, "_detect_cuda_runtime_version", side_effect=fake_runtime),
            patch.object(collector, "_has_cuda_execution", return_value=False),
        ):
            info1 = asyncio.run(collector.get_device_info("nvidia-gpu-0"))
            info2 = asyncio.run(collector.get_device_info("nvidia-gpu-0"))
            self.assertEqual(smi_calls, 1)
            self.assertEqual(runtime_calls, 1)
            self.assertEqual(info1.compute_capability, "8.9")
            self.assertEqual(info2.hardware_uuid, "GPU-uuid-1")

            # Simulate driver/runtime upgrade + explicit cache invalidation
            current_rows = [
                ["0", "NVIDIA L40S", "49152", "560.10.01", "0000:01:00.0", "0", "0", "GPU-uuid-1", "8.9"],
            ]
            current_runtime = "CUDA 12.6"
            collector.invalidate_cache()
            info3 = asyncio.run(collector.get_device_info("nvidia-gpu-0"))
            self.assertEqual(smi_calls, 2)
            self.assertEqual(runtime_calls, 2)
            self.assertEqual(info3.driver_version, "560.10.01")
            self.assertEqual(info3.runtime_version, "CUDA 12.6")


class TestSupabasePersistenceAndIdentification(unittest.TestCase):
    def test_supabase_postgrest_persistence_success_and_history_query(self):
        stored_rows = []

        def handler(request: httpx2.Request) -> httpx2.Response:
            if request.method == "POST" and str(request.url).endswith("/rest/v1/gpu_health_history"):
                payload = json.loads(request.content.decode("utf-8"))
                saved = {"id": "11111111-1111-1111-1111-111111111111", **payload}
                stored_rows.append(saved)
                return httpx2.Response(201, json=[saved])
            if request.method == "GET" and "/rest/v1/gpu_health_history" in str(request.url):
                return httpx2.Response(
                    200,
                    headers={"content-range": f"0-{max(len(stored_rows) - 1, 0)}/{len(stored_rows)}"},
                    json=stored_rows,
                )
            return httpx2.Response(404, json={"message": "not found"})

        transport = httpx2.MockTransport(handler)
        service = GpuHealthService(
            engine=GpuHealthEngine(collector=MockGpuCollector()),
            http_client_factory=lambda: httpx2.AsyncClient(transport=transport),
        )

        with patch.dict(
            os.environ,
            {
                "SUPABASE_URL": "https://example.supabase.co",
                "SUPABASE_SERVICE_ROLE_KEY": "sb_secret_test_key_1234567890",
            },
        ):
            report = asyncio.run(service.get_gpu_health_report("sample-gpu-104", persist=True))
            self.assertTrue(report.persisted)
            self.assertIsNone(report.persistence_error)
            self.assertEqual(len(stored_rows), 1)
            self.assertIn("temperature_celsius", stored_rows[0]["metrics"])
            self.assertIsNotNone(stored_rows[0]["created_at"])

            hist = asyncio.run(service.get_health_history(gpu_id="sample-gpu-104"))
            self.assertEqual(hist["persisted_backend"], "supabase")
            self.assertIsNone(hist["error"])
            self.assertEqual(hist["total"], 1)
            self.assertEqual(hist["history"][0]["gpu_id"], "sample-gpu-104")

    def test_supabase_persistence_failure_is_reported_honestly(self):
        def failing_handler(request: httpx2.Request) -> httpx2.Response:
            return httpx2.Response(500, json={"message": "relation gpu_health_history failed"})

        transport = httpx2.MockTransport(failing_handler)
        service = GpuHealthService(
            engine=GpuHealthEngine(collector=MockGpuCollector()),
            http_client_factory=lambda: httpx2.AsyncClient(transport=transport),
        )

        with patch.dict(
            os.environ,
            {
                "SUPABASE_URL": "https://secret.supabase.co",
                "SUPABASE_SERVICE_ROLE_KEY": "sb_secret_should_not_leak",
            },
        ):
            report = asyncio.run(service.get_gpu_health_report("sample-gpu-101", persist=True))
            self.assertFalse(report.persisted)
            self.assertIsNotNone(report.persistence_error)
            self.assertIn("HTTP 500", report.persistence_error or "")
            self.assertNotIn("sb_secret_should_not_leak", report.persistence_error or "")

            hist = asyncio.run(service.get_health_history())
            self.assertEqual(hist["persisted_backend"], "supabase")
            self.assertIsNotNone(hist["error"])
            self.assertEqual(hist["history"], [])

    def test_sqlalchemy_history_stores_timestamps_and_metrics(self):
        db_engine = create_engine(
            "sqlite:///:memory:",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        GpuHealthBase.metadata.create_all(bind=db_engine)
        SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=db_engine)

        service = GpuHealthService(
            engine=GpuHealthEngine(collector=MockGpuCollector()),
            db_session_factory=SessionLocal,
        )
        report = asyncio.run(service.get_gpu_health_report("sample-gpu-102", persist=True))
        self.assertTrue(report.persisted)
        hist = asyncio.run(service.get_health_history(gpu_id="sample-gpu-102"))
        self.assertEqual(hist["persisted_backend"], "sqlalchemy")
        self.assertEqual(hist["total"], 1)
        self.assertEqual(hist["history"][0]["metrics"].get("temperature_celsius"), 41.0)
        self.assertIsNotNone(hist["history"][0]["created_at"])

    def test_routes_enforce_compute_cap_and_prevent_unknown_gpu_fallback(self):
        app = FastAPI()
        app.include_router(gpu_health_router)
        svc = GpuHealthService(engine=GpuHealthEngine(collector=MockGpuCollector()))
        orig = gpu_health_routes.get_gpu_health_service
        gpu_health_routes.get_gpu_health_service = lambda: svc
        try:
            client = TestClient(app)
            # 1. Sample marketplace IDs resolve to distinct models & compute capability
            resp = client.get("/api/v1/gpu/health")
            self.assertEqual(resp.status_code, 200)
            by_id = {item["gpu_id"]: item for item in resp.json()["items"]}
            self.assertIn("sample-gpu-101", by_id)
            self.assertIn("sample-gpu-102", by_id)
            self.assertEqual(by_id["sample-gpu-101"]["device_info"]["model"], "NVIDIA L40S")
            self.assertEqual(by_id["sample-gpu-102"]["device_info"]["model"], "NVIDIA L4")
            self.assertEqual(by_id["sample-gpu-104"]["device_info"]["compute_capability"], "9.0")

            # 2. Readiness rejects L40S (8.9) when admin requires >= 9.0
            r_reject = client.post(
                "/api/v1/gpu/health/sample-gpu-101/readiness",
                json={
                    "required_vram_bytes": 8 * 1024 ** 3,
                    "min_compute_capability": "9.0",
                },
            )
            self.assertEqual(r_reject.status_code, 200)
            self.assertFalse(r_reject.json()["is_ready"])
            self.assertTrue(r_reject.json()["is_mock"])

            # 3. Unknown real UUID strictly returns 404 (never falls back to another GPU)
            r_404 = client.get("/api/v1/gpu/health/550e8400-e29b-41d4-a716-446655440000")
            self.assertEqual(r_404.status_code, 404)
        finally:
            gpu_health_routes.get_gpu_health_service = orig

    def test_missing_free_vram_never_fabricates_total_vram_as_free(self):
        dev = GpuDeviceInfo(
            gpu_id="hw-gpu-nomem",
            vendor="NVIDIA",
            model="Custom GPU",
            total_vram_bytes=80 * 1024 ** 3,
            compute_capability="9.0",
        )
        # Case 1: Both vram_free_bytes and vram_used_bytes are missing -> must reject when VRAM > 0 is required
        metrics_missing = GpuMetrics(gpu_id="hw-gpu-nomem", vram_used_bytes=None, vram_free_bytes=None)
        report_missing = HealthEvaluator().evaluate(dev, metrics_missing, [])
        res_missing = DeploymentReadinessChecker().evaluate_readiness(
            report_missing,
            DeploymentRequirement(required_vram_bytes=16 * 1024 ** 3),
        )
        self.assertFalse(res_missing.is_ready)
        self.assertIn("vram_capacity", res_missing.missing_requirements)
        self.assertIsNone(res_missing.current_vram_available_bytes)

        # Case 2: Only vram_used_bytes present -> evaluator detects critical VRAM BUSY state
        metrics_used_only = GpuMetrics(gpu_id="hw-gpu-nomem", vram_used_bytes=78 * 1024 ** 3, vram_free_bytes=None)
        report_used_only = HealthEvaluator().evaluate(dev, metrics_used_only, [])
        self.assertEqual(report_used_only.availability_status, AvailabilityStatus.BUSY)

    def test_list_gpus_timeout_returns_504(self):
        app = FastAPI()
        app.include_router(gpu_health_router)
        svc = GpuHealthService(
            engine=GpuHealthEngine(
                collector=_HungCollector(hang_detect=True),
                thresholds=HealthThresholds(check_timeout_seconds=0.1),
            )
        )
        orig = gpu_health_routes.get_gpu_health_service
        gpu_health_routes.get_gpu_health_service = lambda: svc
        try:
            client = TestClient(app)
            r = client.get("/api/v1/gpu/health")
            self.assertEqual(r.status_code, 504)
        finally:
            gpu_health_routes.get_gpu_health_service = orig

    def test_throttle_parser_ignores_benign_app_clocks_bits(self):
        self.assertEqual(NvidiaGpuCollector._parse_throttle_reasons("0x1"), [])
        self.assertEqual(NvidiaGpuCollector._parse_throttle_reasons("0x2"), [])
        self.assertEqual(NvidiaGpuCollector._parse_throttle_reasons("0x3"), [])
        self.assertEqual(NvidiaGpuCollector._parse_throttle_reasons("0x6"), ["SW_POWER_CAP"])
        self.assertEqual(NvidiaGpuCollector._parse_throttle_reasons("0x202"), ["THROTTLE_MASK_0x200"])

    def test_smi_timeout_raises_collector_timeout_and_forced_nvidia_blocks_mock_fallback(self):
        import subprocess

        collector = NvidiaGpuCollector(command_timeout_seconds=0.2)
        collector._smi_path = "mock-nvidia-smi"

        with patch("subprocess.run", side_effect=subprocess.TimeoutExpired(cmd="nvidia-smi", timeout=0.2)):
            with self.assertRaises(CollectorTimeoutError):
                asyncio.run(collector.detect_devices())

        # When GPU_HEALTH_COLLECTOR=nvidia is explicitly forced, service must NOT fall back to mock GPUs
        broken_nvidia = NvidiaGpuCollector()
        broken_nvidia._smi_path = "mock-nvidia-smi"
        svc = GpuHealthService(engine=GpuHealthEngine(collector=broken_nvidia))
        app = FastAPI()
        app.include_router(gpu_health_router)
        orig = gpu_health_routes.get_gpu_health_service
        gpu_health_routes.get_gpu_health_service = lambda: svc
        try:
            with (
                patch.dict(os.environ, {"GPU_HEALTH_COLLECTOR": "nvidia"}),
                patch("subprocess.run", side_effect=OSError("driver crashed")),
            ):
                client = TestClient(app)
                resp = client.get("/api/v1/gpu/health")
                self.assertEqual(resp.status_code, 503)
                resp_mock = client.get("/api/v1/gpu/health/sample-gpu-101")
                self.assertEqual(resp_mock.status_code, 503)

            # And when NVIDIA collector works normally under GPU_HEALTH_COLLECTOR=nvidia, mock IDs strictly return 404
            healthy_nvidia = NvidiaGpuCollector()
            healthy_nvidia._smi_path = "mock-nvidia-smi"
            healthy_svc = GpuHealthService(engine=GpuHealthEngine(collector=healthy_nvidia))
            gpu_health_routes.get_gpu_health_service = lambda: healthy_svc
            with (
                patch.dict(os.environ, {"GPU_HEALTH_COLLECTOR": "nvidia"}),
                patch.object(
                    healthy_nvidia,
                    "_run_smi_query",
                    return_value=[["0", "NVIDIA L40S", "49152", "550.54", "0000:01:00.0", "0", "0", "GPU-1", "8.9"]],
                ),
                patch.object(healthy_nvidia, "_detect_cuda_runtime_version", return_value="CUDA 12.4"),
            ):
                client = TestClient(app)
                resp_mock_404 = client.get("/api/v1/gpu/health/sample-gpu-101")
                self.assertEqual(resp_mock_404.status_code, 404)
        finally:
            gpu_health_routes.get_gpu_health_service = orig

    def test_supabase_preserves_null_health_score_and_captures_power_limit(self):
        captured_payloads = []

        def handler(request: httpx2.Request) -> httpx2.Response:
            payload = json.loads(request.content.decode("utf-8"))
            captured_payloads.append(payload)
            return httpx2.Response(201, json=[{"id": "22222222-2222-2222-2222-222222222222", **payload}])

        transport = httpx2.MockTransport(handler)
        svc = GpuHealthService(http_client_factory=lambda: httpx2.AsyncClient(transport=transport))

        # Case 1: UNKNOWN GPU with zero supported metrics -> health_score must remain None (NULL), never 0.0
        unknown_dev = GpuDeviceInfo(gpu_id="unknown-dev", vendor="Custom", model="Custom GPU", total_vram_bytes=0, capabilities=[])
        report_unknown = HealthEvaluator().evaluate(unknown_dev, GpuMetrics(gpu_id="unknown-dev"), [])
        self.assertIsNone(report_unknown.health_score)

        # Case 2: Valid power_limit_watts captured in utilization check propagates into persisted metrics snapshot
        pwr_dev = GpuDeviceInfo(
            gpu_id="pwr-gpu",
            vendor="NVIDIA",
            model="Custom GPU",
            total_vram_bytes=16 * 1024 ** 3,
            capabilities=[MetricCapability.UTILIZATION],
        )
        pwr_metrics = GpuMetrics(
            gpu_id="pwr-gpu",
            gpu_utilization_pct=20.0,
            memory_utilization_pct=10.0,
            power_draw_watts=120.0,
            power_limit_watts=300.0,
        )
        from gpu_health.checks.utilization_check import UtilizationCheck
        util_res = asyncio.run(UtilizationCheck().run(pwr_dev, pwr_metrics, MockGpuCollector(), HealthThresholds.default()))
        report_pwr = HealthEvaluator().evaluate(pwr_dev, pwr_metrics, [util_res])

        with patch.dict(
            os.environ,
            {
                "SUPABASE_URL": "https://example.supabase.co",
                "SUPABASE_SERVICE_ROLE_KEY": "sb_secret_test_key_1234567890",
            },
        ):
            asyncio.run(svc.persist_health_report(report_unknown))
            asyncio.run(svc.persist_health_report(report_pwr))

        self.assertEqual(len(captured_payloads), 2)
        self.assertIsNone(captured_payloads[0]["health_score"])
        self.assertEqual(captured_payloads[1]["metrics"].get("power_limit_watts"), 300.0)

    def test_mock_fallback_engine_is_reused_across_requests(self):
        svc = GpuHealthService(engine=GpuHealthEngine(collector=MockGpuCollector(include_test_fixtures=False)))
        with patch.dict(os.environ, {"GPU_HEALTH_COLLECTOR": "auto"}):
            asyncio.run(svc.get_gpu_health_report("mock-gpu-0"))
            first_ref = svc._mock_lookup_engine
            asyncio.run(svc.check_deployment_readiness("mock-gpu-0", DeploymentRequirement(required_vram_bytes=4 * 1024 ** 3)))
            self.assertIs(svc._mock_lookup_engine, first_ref)
            self.assertIsNotNone(first_ref)


if __name__ == "__main__":
    unittest.main()
