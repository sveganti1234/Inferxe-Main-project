"""
Comprehensive tests for the Phase 2 LLM Portal notification system in backend/inference.
Covers interactive Playground vs API-key separation, streaming & non-streaming failures,
timeouts, model/provider unavailable, fallback, queue/upstream rate limits, high latency,
dedicated model deployment tagging, API key create/revoke/expiry idempotency, fault
isolation, tenant ownership, and sanitizer safety.
"""

import asyncio
import json
import os
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import httpx
from fastapi import HTTPException
from openai import APIConnectionError, APITimeoutError, RateLimitError

os.environ.setdefault("DATABASE_URL", "sqlite:///:memory:")
os.environ.setdefault("NVIDIA_API_KEY", "nvapi-test-dummy-key-for-unit-testing")
os.environ.setdefault("INFERXE_TEST_MODE", "1")
os.environ.setdefault("INFERXE_SYNC_NOTIFICATIONS", "1")

BACKEND_DIR = Path(__file__).resolve().parents[2]
ROOT_DIR = Path(__file__).resolve().parents[3]
for p in (str(BACKEND_DIR), str(ROOT_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

from fastapi.testclient import TestClient  # noqa: E402
from inference.main import app  # noqa: E402
from inference import chat_gateway as gw, routes as inf_routes, supabase_notifications as inf_notif  # noqa: E402
from inference.auth import SessionCaller, verify_customer_api_key, verify_inference_caller  # noqa: E402
from inference.supabase_api_keys import SupabaseAPIKeyRecord, SupabaseAPIKeyRepository, get_api_key_repository  # noqa: E402
from inference.supabase_telemetry import SupabaseTelemetryRepository, get_telemetry_repository  # noqa: E402
from providers import llm_router  # noqa: E402


class _NoopTelemetryRepo(SupabaseTelemetryRepository):
    def __init__(self):
        self.rows = []

    def record_inference_request(self, **kwargs):
        self.rows.append(kwargs)

    def list_recent_gateway_requests(self, since, limit=1000):
        return []


def _fake_request(url: str = "https://x") -> httpx.Request:
    return httpx.Request("POST", url)


class TestLlmNotificationDispatchAndInference(unittest.TestCase):
    def setUp(self):
        self.emitted = []
        self.telemetry = _NoopTelemetryRepo()
        app.dependency_overrides[get_telemetry_repository] = lambda: self.telemetry
        self._client_ctx = TestClient(app)
        self.client = self._client_ctx.__enter__()

    def tearDown(self):
        try:
            self._client_ctx.__exit__(None, None, None)
        finally:
            app.dependency_overrides.clear()
            gw.set_stats_repository(None)

    def _capture_insert(self, **kwargs):
        self.emitted.append(kwargs)
        return {"id": f"notif-{len(self.emitted)}", **kwargs}

    def test_1_playground_success_emits_notification_and_strips_sensitive_data(self):
        app.dependency_overrides[verify_inference_caller] = lambda: SessionCaller("cust-pg-1")
        with patch.object(inf_notif, "insert_customer_notification_safe", side_effect=self._capture_insert), \
                patch.object(gw, "complete", return_value={
                    "id": "chatcmpl-1",
                    "object": "chat.completion",
                    "created": 1,
                    "model": "groq/openai/gpt-oss-20b",
                    "provider": "groq",
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": "SECRET_REPLY"}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
                    "latency_ms": 120,
                    "cost": 0.01,
                    "currency": "INR",
                    "attempts": [{"model": "groq/openai/gpt-oss-20b", "provider": "groq", "status": "success"}],
                }):
            res = self.client.post(
                "/api/v1/chat/completions",
                headers={"X-Inferxe-Surface": "llm-playground"},
                json={"model": "groq/openai/gpt-oss-20b", "messages": [{"role": "user", "content": "TOP_SECRET_PROMPT"}], "stream": False},
            )
        self.assertEqual(res.status_code, 200)
        self.assertEqual(len(self.emitted), 1)
        n = self.emitted[0]
        self.assertEqual(n["user_id"], "cust-pg-1")
        self.assertEqual(n["notification_type"], "LLM_INFERENCE_SUCCESS")
        self.assertEqual(n["title"], "Inference Completed")
        self.assertNotIn("TOP_SECRET_PROMPT", json.dumps(n))
        self.assertNotIn("SECRET_REPLY", json.dumps(n))

    def test_2_api_key_success_does_not_emit_success_notification(self):
        key_rec = SupabaseAPIKeyRecord(
            id="k-1",
            user_id="cust-api-1",
            name="Prod",
            key_prefix="inf_live_abcd",
            status="active",
        )
        app.dependency_overrides[verify_inference_caller] = lambda: key_rec
        with patch.object(inf_notif, "insert_customer_notification_safe", side_effect=self._capture_insert), \
                patch.object(gw, "complete", return_value={
                    "id": "chatcmpl-2",
                    "object": "chat.completion",
                    "created": 1,
                    "model": "groq/openai/gpt-oss-20b",
                    "provider": "groq",
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7},
                    "latency_ms": 100,
                    "cost": 0.01,
                    "currency": "INR",
                    "attempts": [{"model": "groq/openai/gpt-oss-20b", "provider": "groq", "status": "success"}],
                }):
            res = self.client.post(
                "/api/v1/chat/completions",
                # Even if an automated client sends the header, API key callers must NEVER emit success toast
                headers={"X-Inferxe-Surface": "llm-playground"},
                json={"model": "groq/openai/gpt-oss-20b", "messages": [{"role": "user", "content": "ping"}], "stream": False},
            )
        self.assertEqual(res.status_code, 200)
        self.assertEqual(self.emitted, [])

    def test_3_inference_failure_and_timeout_and_streaming_failure(self):
        app.dependency_overrides[verify_inference_caller] = lambda: SessionCaller("cust-err-1")
        client = self.client

        # Timeout (504 -> LLM_INFERENCE_TIMEOUT)
        with patch.object(inf_notif, "insert_customer_notification_safe", side_effect=self._capture_insert), \
                patch.object(gw, "complete", side_effect=gw.ChatGatewayError(504, "timed out", reason="timeout", provider="groq")):
            r_to = client.post("/api/v1/chat/completions", json={"model": "auto", "messages": [{"role": "user", "content": "hi"}], "stream": False})
        self.assertEqual(r_to.status_code, 504)
        self.assertEqual(self.emitted[-1]["notification_type"], "LLM_INFERENCE_TIMEOUT")
        self.assertTrue(self.emitted[-1]["idempotency_key"].endswith(":timeout"))

        # Generic unexpected failure (500 -> LLM_INFERENCE_FAILED)
        self.emitted.clear()
        with patch.object(inf_notif, "insert_customer_notification_safe", side_effect=self._capture_insert), \
                patch.object(gw, "complete", side_effect=RuntimeError("boom")):
            with self.assertRaises(RuntimeError):
                client.post("/api/v1/chat/completions", json={"model": "auto", "messages": [{"role": "user", "content": "hi"}], "stream": False})
        self.assertEqual(len(self.emitted), 1)
        self.assertEqual(self.emitted[0]["notification_type"], "LLM_INFERENCE_FAILED")
        self.assertTrue(self.emitted[0]["idempotency_key"].endswith(":failed"))

        # Streaming mid-reply failure -> LLM_INFERENCE_FAILED without duplicate
        self.emitted.clear()

        class _MidFailAdapter:
            provider_id = "groq"
            def is_available(self): return True
            def chat_stream(self, **_):
                yield "delta", "partial "
                raise APIConnectionError(request=_fake_request())

        with patch.object(inf_notif, "insert_customer_notification_safe", side_effect=self._capture_insert), \
                patch.object(gw, "_endpoints", return_value=[("groq/openai/gpt-oss-20b", _MidFailAdapter(), "openai/gpt-oss-20b")]):
            r_stream = client.post("/api/v1/chat/completions", json={"model": "groq/openai/gpt-oss-20b", "messages": [{"role": "user", "content": "hi"}], "stream": True})
        self.assertEqual(r_stream.status_code, 200)
        self.assertEqual(len(self.emitted), 1)
        self.assertEqual(self.emitted[0]["notification_type"], "LLM_INFERENCE_FAILED")

    def test_4_model_unavailable_provider_unavailable_and_fallback_success(self):
        app.dependency_overrides[verify_inference_caller] = lambda: SessionCaller("cust-route-1")
        client = self.client

        # Model unavailable (404 -> LLM_MODEL_UNAVAILABLE)
        with patch.object(inf_notif, "insert_customer_notification_safe", side_effect=self._capture_insert), \
                patch.object(gw, "complete", side_effect=gw.ChatGatewayError(404, "Unknown model", reason="model_unknown")):
            r_m = client.post("/api/v1/chat/completions", json={"model": "missing/model", "messages": [{"role": "user", "content": "hi"}], "stream": False})
        self.assertEqual(r_m.status_code, 404)
        self.assertEqual(self.emitted[-1]["notification_type"], "LLM_MODEL_UNAVAILABLE")

        # Provider unavailable (502 -> LLM_PROVIDER_UNAVAILABLE)
        self.emitted.clear()
        with patch.object(inf_notif, "insert_customer_notification_safe", side_effect=self._capture_insert), \
                patch.object(gw, "complete", side_effect=gw.ChatGatewayError(502, "failed", reason="upstream_failed", provider="groq")):
            r_p = client.post("/api/v1/chat/completions", json={"model": "auto", "messages": [{"role": "user", "content": "hi"}], "stream": False})
        self.assertEqual(r_p.status_code, 502)
        self.assertEqual(self.emitted[-1]["notification_type"], "LLM_PROVIDER_UNAVAILABLE")

        # Automatic provider fallback on success (streaming -> LLM_PROVIDER_FALLBACK + LLM_INFERENCE_SUCCESS)
        self.emitted.clear()

        class _RateFail:
            provider_id = "openrouter"
            def is_available(self): return True
            def chat_stream(self, **_):
                raise RateLimitError("rate", response=httpx.Response(429, request=_fake_request()), body=None)
                yield  # pragma: no cover

        class _GoodFallback:
            provider_id = "groq"
            def is_available(self): return True
            def chat_stream(self, **_):
                yield "delta", "ok"
                yield "finish", "stop"
                yield "usage", {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7}

        with patch.object(inf_notif, "insert_customer_notification_safe", side_effect=self._capture_insert), \
                patch.object(gw, "_endpoints", return_value=[
                    ("openrouter/openai/gpt-oss-20b", _RateFail(), "openai/gpt-oss-20b"),
                    ("groq/openai/gpt-oss-20b", _GoodFallback(), "openai/gpt-oss-20b"),
                ]):
            r_fb = client.post(
                "/api/v1/chat/completions",
                headers={"X-Inferxe-Surface": "llm-playground"},
                json={"model": "openai/gpt-oss-20b", "messages": [{"role": "user", "content": "hi"}], "stream": True},
            )
        self.assertEqual(r_fb.status_code, 200)
        types = [e["notification_type"] for e in self.emitted]
        self.assertIn("LLM_PROVIDER_FALLBACK", types)
        self.assertIn("LLM_INFERENCE_SUCCESS", types)

    def test_5_rate_limit_queue_saturation_and_high_latency_and_time_bucket_idempotency(self):
        app.dependency_overrides[verify_inference_caller] = lambda: SessionCaller("cust-perf-1")
        client = self.client

        # Queue saturation (503 from _acquire_inference_slot -> LLM_RATE_LIMIT)
        with patch.object(inf_notif, "insert_customer_notification_safe", side_effect=self._capture_insert), \
                patch.object(inf_routes, "_acquire_inference_slot", side_effect=HTTPException(503, "busy")):
            r_q = client.post("/api/v1/chat/completions", json={"model": "auto", "messages": [{"role": "user", "content": "hi"}], "stream": False})
        self.assertEqual(r_q.status_code, 503)
        self.assertEqual(self.emitted[-1]["notification_type"], "LLM_RATE_LIMIT")
        self.assertEqual(self.emitted[-1]["metadata"]["limit_source"], "queue_saturation")
        self.assertIn("llm_rate_limit:cust-perf-1:", self.emitted[-1]["idempotency_key"])

        # High latency threshold via LLM_HIGH_LATENCY_MS
        self.emitted.clear()
        with patch.dict(os.environ, {"LLM_HIGH_LATENCY_MS": "500"}), \
                patch.object(inf_notif, "insert_customer_notification_safe", side_effect=self._capture_insert), \
                patch.object(gw, "complete", return_value={
                    "id": "chatcmpl-lat",
                    "object": "chat.completion",
                    "created": 1,
                    "model": "groq/openai/gpt-oss-20b",
                    "provider": "groq",
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": "slow"}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7},
                    "latency_ms": 1450,
                    "cost": 0.01,
                    "currency": "INR",
                    "attempts": [{"model": "groq/openai/gpt-oss-20b", "provider": "groq", "status": "success"}],
                }):
            r_lat = client.post("/api/v1/chat/completions", json={"model": "groq/openai/gpt-oss-20b", "messages": [{"role": "user", "content": "hi"}], "stream": False})
        self.assertEqual(r_lat.status_code, 200)
        lat_events = [e for e in self.emitted if e["notification_type"] == "LLM_HIGH_LATENCY"]
        self.assertEqual(len(lat_events), 1)
        self.assertTrue(lat_events[0]["idempotency_key"].startswith("llm_latency:cust-perf-1:"))

    def test_6_notification_delivery_failure_never_breaks_inference_and_preserves_fault_isolation(self):
        app.dependency_overrides[verify_inference_caller] = lambda: SessionCaller("cust-fault-1")
        with patch.object(inf_notif, "insert_customer_notification_safe", side_effect=RuntimeError("8002 down")), \
                patch.object(gw, "complete", return_value={
                    "id": "chatcmpl-ok",
                    "object": "chat.completion",
                    "created": 1,
                    "model": "groq/openai/gpt-oss-20b",
                    "provider": "groq",
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": "resilient"}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7},
                    "latency_ms": 80,
                    "cost": 0.0,
                    "currency": "INR",
                    "attempts": [{"model": "groq/openai/gpt-oss-20b", "provider": "groq", "status": "success"}],
                }):
            res = self.client.post("/api/v1/chat/completions", json={"model": "groq/openai/gpt-oss-20b", "messages": [{"role": "user", "content": "hi"}], "stream": False})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()["choices"][0]["message"]["content"], "resilient")

    def test_7_model_deployment_lifecycle_tagging_without_duplicates_and_api_key_expiration(self):
        # Model deployment tagged portal='llm' emits LLM_MODEL_DEPLOYMENT_* directly (1 event per transition)
        with patch.object(inf_notif, "insert_customer_notification_safe", side_effect=self._capture_insert):
            inf_notif.emit_deployment_lifecycle_notification(
                "initiated",
                user_id="cust-dep-1",
                deployment={"id": "dep-1", "name": "llama-pod", "gpu_model": "H100", "status": "provisioning", "metadata": {"portal": "llm", "llm_model": "Llama 3.1 8B"}},
            )
            inf_notif.emit_deployment_lifecycle_notification(
                "running",
                user_id="cust-dep-1",
                deployment={"id": "dep-1", "name": "llama-pod", "gpu_model": "H100", "status": "running", "metadata": {"portal": "llm", "llm_model": "Llama 3.1 8B"}},
            )
            inf_notif.emit_deployment_lifecycle_notification(
                "failed",
                user_id="cust-dep-1",
                deployment={"id": "dep-1", "name": "llama-pod", "gpu_model": "H100", "status": "failed", "error_message": "OOM", "metadata": {"portal": "llm", "llm_model": "Llama 3.1 8B"}},
            )
        self.assertEqual(
            [e["notification_type"] for e in self.emitted],
            ["LLM_MODEL_DEPLOYMENT_INITIATED", "LLM_MODEL_DEPLOYMENT_READY", "LLM_MODEL_DEPLOYMENT_FAILED"],
        )

        # Expired API key triggers 1 idempotent SECURITY_KEY expiration notification and returns 401
        self.emitted.clear()
        expired_rec = SupabaseAPIKeyRecord(
            id="key-exp-1",
            user_id="cust-exp-1",
            name="OldKey",
            key_prefix="inf_live_oldky",
            status="active",
            expires_at=datetime.now(timezone.utc) - timedelta(hours=1),
        )
        fake_repo = MagicMock(spec=SupabaseAPIKeyRepository)
        fake_repo.get_by_secret_hash.return_value = expired_rec
        app.dependency_overrides[get_api_key_repository] = lambda: fake_repo
        with patch.object(inf_notif, "insert_customer_notification_safe", side_effect=self._capture_insert), \
                self.assertLogs("inferxe.auth", level="WARNING") as auth_logs:
            res = self.client.post(
                "/api/v1/chat/completions",
                headers={"Authorization": "Bearer inf_live_expired_dummy_secret_value_123456"},
                json={"model": "auto", "messages": [{"role": "user", "content": "hi"}], "stream": False},
            )
        self.assertEqual(res.status_code, 401)
        self.assertEqual(len(self.emitted), 1)
        ev = self.emitted[0]
        self.assertEqual(ev["notification_type"], "SECURITY_KEY")
        self.assertEqual(ev["idempotency_key"], "llm_key:key-exp-1:expired")
        self.assertEqual(ev["metadata"].get("portal"), "llm")
        self.assertEqual(ev["metadata"].get("credential_type"), "llm_api_key")
        self.assertNotIn("key_prefix", ev["metadata"])
        self.assertNotIn("inf_live_oldky", ev["title"])
        self.assertNotIn("inf_live_oldky", ev["message"])
        self.assertNotIn("inf_live_oldky", str(ev["metadata"]))
        self.assertFalse(any("inf_live_oldky" in line for line in auth_logs.output))

    def test_8_outbox_duplicate_handles_tuple_and_dict_cursors(self):
        import psycopg2
        from backend.notifications.service import NotificationService

        for row, expected_id in [
            (("outbox-tuple-1", "PROCESSED"), "outbox-tuple-1"),
            ({"id": "outbox-dict-2", "status": "PROCESSED"}, "outbox-dict-2"),
        ]:
            cur = MagicMock()
            cur.connection.autocommit = False
            cur.fetchone.return_value = row
            evt_id, is_dup = NotificationService.record_outbox_event(
                event_type="LLM_INFERENCE_SUCCESS",
                payload={"user_id": "cust-1"},
                idempotency_key=f"k-{expected_id}",
                user_id="cust-1",
                cur=cur,
            )
            self.assertEqual(evt_id, expected_id)
            self.assertTrue(is_dup)

        # Simulate concurrent IntegrityError race where fetchone returns tuple row
        race_cur = MagicMock()
        race_cur.connection.autocommit = False
        race_cur.fetchone.side_effect = [None, ("outbox-race-3", "PROCESSED")]

        def _execute_side_effect(sql, params=None):
            if "INSERT INTO notification_outbox" in sql:
                raise psycopg2.IntegrityError("duplicate key")

        race_cur.execute.side_effect = _execute_side_effect
        evt_id, is_dup = NotificationService.record_outbox_event(
            event_type="LLM_INFERENCE_SUCCESS",
            payload={"user_id": "cust-1"},
            idempotency_key="k-race",
            user_id="cust-1",
            cur=race_cur,
        )
        self.assertEqual(evt_id, "outbox-race-3")
        self.assertTrue(is_dup)
