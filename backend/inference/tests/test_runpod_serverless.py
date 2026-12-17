"""
Comprehensive Tests for RunPod Serverless Integration (`/api/v1/serverless/*`)
============================================================================
Uses `httpx.MockTransport` and in-memory SQLite (`PostgresServerlessRepository`)
to exercise real end-to-end RunPod REST API v2 request/response mapping without
making paid cloud calls:

- Capability discovery (`RunPodGpuProvider` sets `SERVERLESS_LOGS = False`)
- Dedicated GPU offerings/provisioning remain unaffected
- Verified profile discovery & rejection of unverified/unavailable profiles
- Endpoint create, idempotency deduplication, failure handling, get/sync, update, pause/resume, test, delete
- Customer ownership isolation across two tenants (`cust-alpha` vs `cust-bravo`)
- Job submit, status sync (`IN_QUEUE` -> `IN_PROGRESS` -> `COMPLETED`), cancel, and 501 for logs
- Provider-reported usage/billing filtering strictly by customer-owned endpoints
- Provider API failures, timeouts, rate limits (429), and secret redaction
"""

from __future__ import annotations

import json
import os
import sys
import unittest
from pathlib import Path
from typing import Any, Dict

import httpx
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.pool import StaticPool

os.environ["INFERXE_TEST_MODE"] = "1"
os.environ.setdefault("DATABASE_URL", "sqlite:///:memory:")
BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from inference.auth import require_cognito_user  # noqa: E402
from inference.gpu_deployment_service import GpuDeploymentService  # noqa: E402
from inference.main import app  # noqa: E402
from inference.routes import get_gpu_deployment_service  # noqa: E402
from inference.serverless_routes import get_serverless_service  # noqa: E402
from inference.serverless_service import ServerlessService  # noqa: E402
from inference.supabase_serverless import PostgresServerlessRepository  # noqa: E402
from providers.base import ProviderAuthenticationError  # noqa: E402
from providers.capabilities import ProviderCapability  # noqa: E402
from providers.registry import ProviderRegistry  # noqa: E402
from providers.runpod.adapter import RunPodGpuProvider  # noqa: E402
from providers.runpod.config import RunPodConfig  # noqa: E402


class _DummyDeployRepo:
    def list_deployments(self, _user_id):
        return []


def _make_runpod_serverless_transports(state: Dict[str, Any]):
    def check_auth(request: httpx.Request) -> httpx.Response | None:
        if request.headers.get("Authorization") != f"Bearer {state['api_key']}":
            return httpx.Response(401, json={"error": f"Unauthorized header {request.headers.get('Authorization')}"})
        return None

    def control_handler(request: httpx.Request) -> httpx.Response:
        unauth = check_auth(request)
        if unauth is not None:
            return unauth

        path = request.url.path
        if state.get("force_timeout_path") == path:
            raise httpx.ReadTimeout("upstream timeout", request=request)
        if state.get("force_429_path") == path:
            return httpx.Response(429, headers={"Retry-After": "0"}, json={"error": "rate limit exceeded"})
        if state.get("force_create_fail") and request.method == "POST" and path == "/v2/serverless":
            return httpx.Response(500, json={"error": "upstream provisioning error"})

        if request.method == "GET" and path == "/v2/catalog/gpus":
            return httpx.Response(
                200,
                json={
                    "gpus": [
                        {
                            "id": "NVIDIA L40S",
                            "name": "L40S",
                            "pool": "ADA_48_PRO",
                            "memory": 48,
                            "price": {"secure": 1.14, "serverless": 1.44},
                            "availability": "HIGH",
                            "dataCenters": [
                                {"id": "US-KS-2", "name": "US Kansas 2", "availability": "HIGH"},
                                {"id": "EU-RO-1", "name": "EU Romania 1", "availability": "MEDIUM"},
                            ],
                        },
                        {
                            "id": "NVIDIA H200 SXM",
                            "name": "H200",
                            "pool": "HOPPER_141",
                            "memory": 141,
                            "price": {"serverless": None},
                            "availability": "UNAVAILABLE",
                            "dataCenters": [{"id": "US-TX-3", "availability": "UNAVAILABLE"}],
                        },
                    ]
                },
            )

        if request.method == "POST" and path == "/v2/serverless":
            body = json.loads(request.content.decode("utf-8"))
            state["create_calls"] += 1
            ep_id = f"rp-ep-{state['create_calls']}"
            rec = {
                "id": ep_id,
                "name": body["name"],
                "image": body["image"],
                "type": body.get("type", "QUEUE"),
                "status": "READY",
                "gpu": body.get("gpu", {}),
                "workers": body.get("workers", {}),
                "scaling": body.get("scaling", {}),
                "timeout": body.get("timeout"),
                "dataCenterIds": body.get("dataCenterIds", []),
                "env": body.get("env", {}),
                "requestUrls": {"run": f"https://api.runpod.ai/v2/{ep_id}/run"},
            }
            state["endpoints"][ep_id] = rec
            return httpx.Response(201, json=rec)

        if request.method == "GET" and path == "/v2/serverless":
            return httpx.Response(200, json=list(state["endpoints"].values()))

        if path.startswith("/v2/serverless/"):
            ep_id = path.split("/")[3]
            ep = state["endpoints"].get(ep_id)
            if request.method == "GET":
                if not ep:
                    return httpx.Response(404, json={"error": "Endpoint not found"})
                return httpx.Response(200, json=ep)
            if request.method == "PATCH":
                if not ep:
                    return httpx.Response(404, json={"error": "Endpoint not found"})
                patch = json.loads(request.content.decode("utf-8"))
                state["patch_calls"].append((ep_id, patch))
                if "image" in patch:
                    ep["image"] = patch["image"]
                if "workers" in patch:
                    ep["workers"] = {**ep.get("workers", {}), **patch["workers"]}
                if "scaling" in patch:
                    ep["scaling"] = patch["scaling"]
                if "timeout" in patch:
                    ep["timeout"] = patch["timeout"]
                return httpx.Response(200, json=ep)
            if request.method == "DELETE":
                if not ep:
                    return httpx.Response(404, json={"error": "Endpoint not found"})
                state["endpoints"].pop(ep_id, None)
                state["deleted_endpoints"].append(ep_id)
                return httpx.Response(200, json={"deleted": True})

        if request.method == "GET" and path == "/v2/billing/serverless":
            return httpx.Response(200, json={"records": list(state["billing_records"])})

        return httpx.Response(404, json={"error": f"Unhandled control route {path}"})

    def execution_handler(request: httpx.Request) -> httpx.Response:
        unauth = check_auth(request)
        if unauth is not None:
            return unauth

        parts = [p for p in request.url.path.split("/") if p]
        # /v2/{ep_id}/health | /run | /runsync | /status/{job_id} | /cancel/{job_id}
        if len(parts) < 3 or parts[0] != "v2":
            return httpx.Response(404, json={"error": "Invalid execution path"})

        ep_id, op = parts[1], parts[2]
        if op == "health" and request.method == "GET":
            return httpx.Response(
                200,
                json={
                    "workers": {"running": 1, "ready": 1, "idle": 0},
                    "jobs": {"completed": 4, "failed": 0, "inProgress": 1, "inQueue": 0},
                },
            )

        if op in ("run", "runsync") and request.method == "POST":
            body = json.loads(request.content.decode("utf-8"))
            state["job_calls"] += 1
            job_id = f"rp-job-{state['job_calls']}"
            rec = {
                "id": job_id,
                "endpointId": ep_id,
                "status": "COMPLETED" if op == "runsync" else "IN_QUEUE",
                "output": {"echo": body.get("input")} if op == "runsync" else None,
                "executionTime": 1420 if op == "runsync" else None,
            }
            state["jobs"][job_id] = rec
            return httpx.Response(200, json=rec)

        if op == "status" and len(parts) == 4 and request.method == "GET":
            job_id = parts[3]
            rec = state["jobs"].get(job_id)
            if not rec:
                return httpx.Response(404, json={"error": "Job not found"})
            # Simulate transition IN_QUEUE -> COMPLETED on poll when requested
            if rec["status"] == "IN_QUEUE" and state.get("advance_jobs"):
                rec["status"] = "COMPLETED"
                rec["output"] = {"tokens": 42, "text": "done"}
                rec["executionTime"] = 2500
            return httpx.Response(200, json=rec)

        if op == "cancel" and len(parts) == 4 and request.method == "POST":
            job_id = parts[3]
            rec = state["jobs"].get(job_id)
            if not rec:
                return httpx.Response(404, json={"error": "Job not found"})
            rec["status"] = "CANCELLED"
            return httpx.Response(200, json={"id": job_id, "status": "CANCELLED"})

        return httpx.Response(404, json={"error": f"Unhandled exec route {request.url.path}"})

    return httpx.MockTransport(control_handler), httpx.MockTransport(execution_handler)


class RunPodServerlessIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.state: Dict[str, Any] = {
            "api_key": "rp-live-secret-xyz",
            "create_calls": 0,
            "job_calls": 0,
            "endpoints": {},
            "jobs": {},
            "patch_calls": [],
            "deleted_endpoints": [],
            "billing_records": [
                {
                    "serverlessId": "rp-ep-1",
                    "startTime": "2026-12-15T00:00:00Z",
                    "endTime": "2026-12-16T00:00:00Z",
                    "gpuSeconds": 180.0,
                    "executionTime": 150000,
                    "workerHours": 0.05,
                    "gpuAmount": 0.072,
                    "diskAmount": 0.01,
                    "networkAmount": 0.0,
                    "totalAmount": 0.082,
                    "requests": 12,
                },
                {
                    # Belongs to another customer (rp-ep-2) -> must NOT leak to cust-alpha!
                    "serverlessId": "rp-ep-2",
                    "startTime": "2026-12-15T00:00:00Z",
                    "endTime": "2026-12-16T00:00:00Z",
                    "gpuSeconds": 9999.0,
                    "workerHours": 2.77,
                    "totalAmount": 99.99,
                    "requests": 500,
                },
            ],
            "advance_jobs": False,
        }
        ctrl_t, exec_t = _make_runpod_serverless_transports(self.state)
        self.provider = RunPodGpuProvider(
            config=RunPodConfig(enabled=True, api_key="rp-live-secret-xyz"),
            serverless_transport=ctrl_t,
            execution_transport=exec_t,
        )
        self.registry = ProviderRegistry(enabled=["runpod", "mock"], discover_plugins=False)
        self.registry.register(self.provider, replace=True)

        self.engine = create_engine(
            "sqlite:///:memory:",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        self.repo = PostgresServerlessRepository(engine=self.engine)
        self.repo.ensure_sqlite_schema()
        self.service = ServerlessService(repo=self.repo, registry=self.registry)

        self.current_user = "cust-alpha"
        deploy_service = GpuDeploymentService(repo=_DummyDeployRepo(), ssh_repo=object(), registry=self.registry)
        app.dependency_overrides[get_gpu_deployment_service] = lambda: deploy_service
        app.dependency_overrides[get_serverless_service] = lambda: self.service
        app.dependency_overrides[require_cognito_user] = lambda: self.current_user
        self.client = TestClient(app)

    def tearDown(self):
        app.dependency_overrides.clear()

    def test_capabilities_profiles_and_dedicated_isolation(self):
        # Dedicated provider mock stays non-serverless
        mock_prov = self.registry.get("mock")
        self.assertFalse(mock_prov.supports_capability(ProviderCapability.SERVERLESS_ENDPOINTS))

        # RunPod exposes serverless operations except logs (transient worker SSE only)
        self.assertTrue(self.provider.supports_capability(ProviderCapability.SERVERLESS_CREATE_ENDPOINT))
        self.assertTrue(self.provider.supports_capability(ProviderCapability.SERVERLESS_USAGE))
        self.assertFalse(self.provider.supports_capability(ProviderCapability.SERVERLESS_LOGS))

        res = self.client.get("/api/v1/serverless/capabilities")
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertTrue(body["backend_integrated"])
        rp_view = next(p for p in body["supported_providers"] if p["provider_id"] == "runpod")
        self.assertIn("US-KS-2", rp_view["regions"])
        self.assertIn("EU-RO-1", rp_view["regions"])

        profiles = body["profiles"]
        self.assertEqual(len(profiles), 2)
        l40s = next(p for p in profiles if "L40S" in p["gpu_model"])
        self.assertEqual(l40s["price_per_hour_equiv"], 1.44)
        self.assertEqual(l40s["price_per_second"], 0.0004)
        self.assertTrue(l40s["available"])
        h200 = next(p for p in profiles if "H200" in p["gpu_model"])
        self.assertFalse(h200["available"])
        self.assertIsNone(h200["price_per_second"])

    def test_full_endpoint_lifecycle_pause_resume_jobs_usage_and_isolation(self):
        # 1. Create endpoint for cust-alpha with idempotency key
        payload = {
            "name": "llama-worker-a",
            "provider_id": "runpod",
            "region": "US-KS-2",
            "gpu_profile_id": "ADA_48_PRO::nvidia-l40s",
            "container_image": "ghcr.io/inferxe/worker:v1",
            "workload_config": '{"model": "Qwen/Qwen2.5-7B-Instruct"}',
            "env_vars": {"MODEL_ID": "Qwen/Qwen2.5-7B-Instruct", "HF_TOKEN": "hf_secret_123"},
            "min_workers": 1,
            "max_workers": 4,
            "autoscaling": {"metric": "queue-depth", "target": 3, "idle_timeout_seconds": 60},
            "execution_timeout_seconds": 300,
            "idempotency_key": "idem-ep-alpha-1",
        }
        create_res = self.client.post("/api/v1/serverless/endpoints", json=payload)
        self.assertEqual(create_res.status_code, 201)
        ep = create_res.json()["endpoint"]
        self.assertEqual(ep["provider_endpoint_id"], "rp-ep-1")
        self.assertEqual(ep["endpoint_url"], "https://api.runpod.ai/v2/rp-ep-1/run")
        self.assertEqual(ep["env_var_keys"], ["HF_TOKEN", "MODEL_ID"])
        self.assertEqual(self.state["create_calls"], 1)

        # Verify raw secret env var is never stored in DB row
        raw_row = self.repo.get_endpoint("cust-alpha", ep["id"])
        self.assertNotIn("hf_secret_123", json.dumps(raw_row))

        # Re-submitting same idempotency_key returns existing without creating duplicate RunPod endpoint
        dup_res = self.client.post("/api/v1/serverless/endpoints", json=payload)
        self.assertEqual(dup_res.status_code, 201)
        self.assertEqual(dup_res.json()["endpoint"]["id"], ep["id"])
        self.assertEqual(self.state["create_calls"], 1)

        # 2. Switch user -> cust-bravo creates rp-ep-2 & cannot inspect/modify/delete cust-alpha's endpoint
        self.current_user = "cust-bravo"
        self.assertEqual(self.client.get(f"/api/v1/serverless/endpoints/{ep['id']}").status_code, 404)
        self.assertEqual(
            self.client.patch(
                f"/api/v1/serverless/endpoints/{ep['id']}?provider_id=runpod",
                json={"max_workers": 2},
            ).status_code,
            404,
        )
        self.assertEqual(
            self.client.post(f"/api/v1/serverless/endpoints/{ep['id']}/pause?provider_id=runpod").status_code,
            404,
        )
        self.assertEqual(
            self.client.delete(f"/api/v1/serverless/endpoints/{ep['id']}?provider_id=runpod").status_code,
            404,
        )
        self.assertEqual(
            self.client.post(
                "/api/v1/serverless/jobs?provider_id=runpod",
                json={"endpoint_id": ep["id"], "payload": {"prompt": "steal"}},
            ).status_code,
            404,
        )

        # Create cust-bravo's endpoint rp-ep-2
        bravo_res = self.client.post(
            "/api/v1/serverless/endpoints",
            json={**payload, "name": "bravo-worker", "idempotency_key": "idem-ep-bravo-1"},
        )
        self.assertEqual(bravo_res.status_code, 201)
        self.assertEqual(bravo_res.json()["endpoint"]["provider_endpoint_id"], "rp-ep-2")

        # 3. Switch back to cust-alpha: test, update, pause, resume
        self.current_user = "cust-alpha"
        detail = self.client.get(f"/api/v1/serverless/endpoints/{ep['id']}").json()["endpoint"]
        self.assertEqual(detail["active_workers"], 2)  # running(1) + ready(1) + idle(0)
        self.assertEqual(detail["request_count"], 5)

        test_res = self.client.post(f"/api/v1/serverless/endpoints/{ep['id']}/test?provider_id=runpod")
        self.assertEqual(test_res.status_code, 200)
        self.assertIn("workers", test_res.json()["result"]["health"])

        patch_res = self.client.patch(
            f"/api/v1/serverless/endpoints/{ep['id']}?provider_id=runpod",
            json={"max_workers": 6},
        )
        self.assertEqual(patch_res.status_code, 200)
        self.assertEqual(patch_res.json()["endpoint"]["max_workers"], 6)

        pause_res = self.client.post(f"/api/v1/serverless/endpoints/{ep['id']}/pause?provider_id=runpod")
        self.assertEqual(pause_res.status_code, 200)
        self.assertEqual(pause_res.json()["result"]["status"], "paused")
        self.assertEqual(self.state["endpoints"]["rp-ep-1"]["workers"], {"min": 0, "max": 0, "idleTimeout": 60})

        # Cannot submit jobs while paused
        paused_job = self.client.post(
            "/api/v1/serverless/jobs?provider_id=runpod",
            json={"endpoint_id": ep["id"], "payload": {"prompt": "hi"}},
        )
        self.assertEqual(paused_job.status_code, 409)

        # Resume restores min=1, max=6!
        resume_res = self.client.post(f"/api/v1/serverless/endpoints/{ep['id']}/resume?provider_id=runpod")
        self.assertEqual(resume_res.status_code, 200)
        self.assertEqual(self.state["endpoints"]["rp-ep-1"]["workers"]["min"], 1)
        self.assertEqual(self.state["endpoints"]["rp-ep-1"]["workers"]["max"], 6)

        # 4. Submit async job, poll completion, test logs 501, submit 2nd job and cancel
        sub_res = self.client.post(
            "/api/v1/serverless/jobs?provider_id=runpod",
            json={"endpoint_id": ep["id"], "payload": {"prompt": "hello"}, "idempotency_key": "job-idem-1"},
        )
        self.assertEqual(sub_res.status_code, 201)
        job = sub_res.json()["job"]
        self.assertEqual(job["job_id"], "rp-job-1")
        self.assertEqual(job["status"], "Queued")
        self.assertFalse(job["logs_supported"])

        # Logs return honest 501 not_supported
        logs_res = self.client.get(f"/api/v1/serverless/jobs/{job['job_id']}/logs?provider_id=runpod")
        self.assertEqual(logs_res.status_code, 501)
        self.assertEqual(logs_res.json()["status"], "not_supported")

        # Advance job status and poll
        self.state["advance_jobs"] = True
        poll_res = self.client.get(f"/api/v1/serverless/jobs/{job['job_id']}")
        self.assertEqual(poll_res.status_code, 200)
        self.assertEqual(poll_res.json()["job"]["status"], "Completed")
        self.assertEqual(poll_res.json()["job"]["duration_seconds"], 2.5)
        self.assertEqual(poll_res.json()["job"]["result"]["text"], "done")

        # Submit another job and cancel it
        self.state["advance_jobs"] = False
        sub2 = self.client.post(
            "/api/v1/serverless/jobs?provider_id=runpod",
            json={"endpoint_id": ep["id"], "payload": {"prompt": "cancel me"}},
        ).json()["job"]
        cancel_res = self.client.post(f"/api/v1/serverless/jobs/{sub2['job_id']}/cancel?provider_id=runpod")
        self.assertEqual(cancel_res.status_code, 200)
        self.assertEqual(cancel_res.json()["job"]["status"], "Cancelled")

        # 5. Usage endpoint must ONLY include cust-alpha's rp-ep-1 (NOT rp-ep-2's $99.99!)
        usage_res = self.client.get("/api/v1/serverless/usage")
        self.assertEqual(usage_res.status_code, 200)
        u_data = usage_res.json()
        self.assertTrue(u_data["backend_integrated"])
        self.assertEqual(u_data["usage"]["gpu_consumption_seconds"], 180.0)
        self.assertEqual(u_data["usage"]["storage_charge"], 0.01)
        self.assertEqual(len(u_data["endpoint_usage"]), 1)
        self.assertEqual(u_data["endpoint_usage"][0]["endpoint_id"], ep["id"])

        # 6. Delete endpoint removes it from active list and calls RunPod DELETE
        del_res = self.client.delete(f"/api/v1/serverless/endpoints/{ep['id']}?provider_id=runpod")
        self.assertEqual(del_res.status_code, 200)
        self.assertIn("rp-ep-1", self.state["deleted_endpoints"])
        self.assertEqual(self.client.get("/api/v1/serverless/endpoints").json()["endpoints"], [])

    def test_provider_failures_validation_and_secret_masking(self):
        # Unsupported scaling metric rejected cleanly with HTTP 400 and marks endpoint failed
        bad_metric = self.client.post(
            "/api/v1/serverless/endpoints",
            json={
                "name": "bad-metric-ep",
                "provider_id": "runpod",
                "region": "US-KS-2",
                "gpu_profile_id": "ADA_48_PRO::nvidia-l40s",
                "container_image": "ghcr.io/inferxe/worker:v1",
                "autoscaling": {"metric": "gpu-utilization", "target": 80, "idle_timeout_seconds": 60},
            },
        )
        self.assertEqual(bad_metric.status_code, 400)

        # Provider timeout returns 504 without claiming deployed
        self.state["force_timeout_path"] = "/v2/serverless"
        to_res = self.client.post(
            "/api/v1/serverless/endpoints",
            json={
                "name": "timeout-ep",
                "provider_id": "runpod",
                "region": "US-KS-2",
                "gpu_profile_id": "ADA_48_PRO::nvidia-l40s",
                "container_image": "ghcr.io/inferxe/worker:v1",
            },
        )
        self.assertEqual(to_res.status_code, 504)
        self.state["force_timeout_path"] = None

        # Upstream 500 returns 502 and marks DB row failed instead of active
        self.state["force_create_fail"] = True
        fail_res = self.client.post(
            "/api/v1/serverless/endpoints",
            json={
                "name": "failed-ep",
                "provider_id": "runpod",
                "region": "US-KS-2",
                "gpu_profile_id": "ADA_48_PRO::nvidia-l40s",
                "container_image": "ghcr.io/inferxe/worker:v1",
            },
        )
        self.assertEqual(fail_res.status_code, 502)
        eps = self.client.get("/api/v1/serverless/endpoints").json()["endpoints"]
        self.assertEqual(eps[0]["status"], "failed")
        self.assertIsNone(eps[0]["provider_endpoint_id"])
        self.state["force_create_fail"] = False

        # Wrong API key -> 401 and never leaks raw secret in error detail
        self.state["api_key"] = "different-real-key"
        unauth_res = self.client.post(
            "/api/v1/serverless/endpoints",
            json={
                "name": "unauth-ep",
                "provider_id": "runpod",
                "region": "US-KS-2",
                "gpu_profile_id": "ADA_48_PRO::nvidia-l40s",
                "container_image": "ghcr.io/inferxe/worker:v1",
            },
        )
        self.assertEqual(unauth_res.status_code, 401)
        self.assertNotIn("rp-live-secret-xyz", unauth_res.text)
        self.assertNotIn("different-real-key", unauth_res.text)

        # Provider rate limit (429) maps cleanly to HTTP 429
        self.state["api_key"] = "rp-live-secret-xyz"
        self.state["force_429_path"] = "/v2/serverless"
        rate_res = self.client.post(
            "/api/v1/serverless/endpoints",
            json={
                "name": "rate-ep",
                "provider_id": "runpod",
                "region": "US-KS-2",
                "gpu_profile_id": "ADA_48_PRO::nvidia-l40s",
                "container_image": "ghcr.io/inferxe/worker:v1",
            },
        )
        self.assertEqual(rate_res.status_code, 429)


if __name__ == "__main__":
    unittest.main()
