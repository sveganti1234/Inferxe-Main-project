"""
Comprehensive Unit & Contract Tests for the GPU Provider Adapter Kit
======================================================================
Covers registration, missing credentials, auth failures, timeouts, GET-only retries,
launch reconciliation, GPU data normalization, USD<->INR FX conversion without
hardcoded rates, unsupported capabilities, secret redaction, MockGpuProvider,
TemplateGpuProvider, and production safety guards.
"""

from __future__ import annotations

import os
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

import httpx

BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from providers.base import (  # noqa: E402
    ProviderAuthenticationError,
    ProviderError,
    ProviderTimeoutError,
)
from providers.capabilities import ProviderStatusEnum  # noqa: E402
from providers.http_client import ProviderAuthConfig, ProviderHttpClient, sanitize_secret_text  # noqa: E402
from providers.mock_adapter import MockGpuProvider  # noqa: E402
from providers.normalization import (  # noqa: E402
    ExchangeRateQuote,
    convert_currency,
    normalize_gpu_offering,
)
from providers.registry import ProviderRegistry  # noqa: E402
from providers.template.adapter import TemplateGpuProvider  # noqa: E402
from providers.template.config import TemplateProviderConfig  # noqa: E402
from providers.tests.contract import ProviderContractTestMixin  # noqa: E402


class TestMockProviderContract(ProviderContractTestMixin, unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.provider = MockGpuProvider()
        self.contract_gpu_id = "l40s"

    async def test_mock_tagged_and_reconciles_duplicate_launches(self) -> None:
        offerings = await self.provider.list_offerings()
        self.assertTrue(all(o.data_source == "mock" for o in offerings))

        dep_id = "22222222-2222-4222-8222-222222222222"
        req = self._build_contract_request(dep_id)
        h1 = await self.provider.provision_instance(req)
        h2 = await self.provider.provision_instance(req)
        self.assertEqual(h1.provider_instance_id, h2.provider_instance_id)

        found = await self.provider.find_instance_by_deployment(dep_id)
        self.assertIsNotNone(found)
        assert found is not None
        self.assertEqual(found.provider_instance_id, h1.provider_instance_id)


class TestTemplateProviderContract(ProviderContractTestMixin, unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        state = {"terminated": False, "created": False}

        def handler(request: httpx.Request) -> httpx.Response:
            path = request.url.path
            if request.method == "GET" and path.endswith("/gpus"):
                return httpx.Response(
                    200,
                    json={
                        "data": [
                            {
                                "id": "gpu-l40s",
                                "name": "NVIDIA L40S",
                                "vram_gb": 48,
                                "price_per_hour": 1.15,
                                "currency": "USD",
                                "region": "us-east-1",
                                "available_count": 4,
                            }
                        ]
                    },
                )
            if request.method == "GET" and path.endswith("/instances"):
                return httpx.Response(200, json={"instances": []})
            if request.method == "POST" and path.endswith("/instances"):
                state["created"] = True
                return httpx.Response(201, json={"id": "tmpl-123", "ip": "192.0.2.10", "ssh_port": 22})
            if request.method == "GET" and path.endswith("/instances/tmpl-123"):
                return httpx.Response(200, json={"id": "tmpl-123", "status": "running", "ip": "192.0.2.10"})
            if request.method == "DELETE" and path.endswith("/instances/tmpl-123"):
                state["terminated"] = True
                return httpx.Response(200, json={"deleted": True})
            return httpx.Response(404, json={"error": "not found"})

        cfg = TemplateProviderConfig(enabled=True, api_key="tmpl-secret-key", api_url="https://api.template.test/v1")
        self.provider = TemplateGpuProvider(config=cfg, transport=httpx.MockTransport(handler))
        self.contract_gpu_id = "l40s"


class TestSharedHttpClientSecurityAndRetries(unittest.IsolatedAsyncioTestCase):
    async def test_secret_redaction_and_auth_error_masking(self) -> None:
        secret = "sk-live-very-secret-token-99999"

        def handler(request: httpx.Request) -> httpx.Response:
            self.assertEqual(request.headers.get("Authorization"), f"Bearer {secret}")
            return httpx.Response(401, json={"error": f"Rejected Bearer {secret} on ?api_key={secret}"})

        client = ProviderHttpClient(
            provider_id="testcloud",
            base_url="https://api.testcloud.example",
            auth=ProviderAuthConfig(auth_type="bearer", token=secret),
            transport=httpx.MockTransport(handler),
        )
        with self.assertRaises(ProviderAuthenticationError) as ctx:
            await client.get("/v1/gpus")
        self.assertNotIn(secret, ctx.exception.message)
        self.assertIn("***REDACTED***", ctx.exception.message)

    async def test_query_param_and_custom_header_auth_redacted(self) -> None:
        masked = sanitize_secret_text("GET https://api.x/v1/list?api_key=abc12345&foo=bar", ("abc12345",))
        self.assertNotIn("abc12345", masked)
        self.assertIn("api_key=***REDACTED***", masked)

        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.params.get("token") != "q-secret":
                return httpx.Response(403, json={"error": "forbidden"})
            if request.headers.get("X-Custom-Tenant") != "tenant-1":
                return httpx.Response(403, json={"error": "missing tenant"})
            return httpx.Response(200, json={"ok": True})

        q_client = ProviderHttpClient(
            provider_id="qcloud",
            base_url="https://api.qcloud.example",
            auth=ProviderAuthConfig(auth_type="query_param", token="q-secret", query_param_name="token"),
            default_headers={"X-Custom-Tenant": "tenant-1"},
            transport=httpx.MockTransport(handler),
        )
        res = await q_client.get("/ping")
        self.assertTrue(res["ok"])

    async def test_get_retries_on_429_and_503_but_post_never_retries(self) -> None:
        get_calls = {"n": 0}
        post_calls = {"n": 0}

        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "GET":
                get_calls["n"] += 1
                if get_calls["n"] == 1:
                    return httpx.Response(429, headers={"Retry-After": "0"}, json={"error": "rate limited"})
                if get_calls["n"] == 2:
                    return httpx.Response(503, json={"error": "temporary unavailable"})
                return httpx.Response(200, json={"gpus": ["h100"]})
            if request.method == "POST":
                post_calls["n"] += 1
                self.assertEqual(request.headers.get("Idempotency-Key"), "dep-idemp-1")
                return httpx.Response(503, json={"error": "upstream timeout"})
            return httpx.Response(404)

        client = ProviderHttpClient(
            provider_id="retrycloud",
            base_url="https://api.retrycloud.example",
            auth=ProviderAuthConfig(auth_type="api_key_header", header_name="X-API-Key", token="rk-123"),
            max_get_retries=3,
            retry_backoff_seconds=(0.0, 0.0),
            transport=httpx.MockTransport(handler),
        )
        with patch("providers.http_client.asyncio.sleep", return_value=None):
            data = await client.get("/gpus")
        self.assertEqual(data["gpus"], ["h100"])
        self.assertEqual(get_calls["n"], 3)

        with self.assertRaises(ProviderError):
            await client.post("/instances", json_body={"gpu": "h100"}, idempotency_key="dep-idemp-1")
        self.assertEqual(post_calls["n"], 1)  # POST must strictly never retry

    async def test_timeout_maps_to_provider_timeout_error_without_retrying_post(self) -> None:
        calls = {"n": 0}

        def handler(request: httpx.Request) -> httpx.Response:
            calls["n"] += 1
            raise httpx.ReadTimeout("socket read timed out", request=request)

        client = ProviderHttpClient(
            provider_id="slowcloud",
            base_url="https://api.slowcloud.example",
            auth=ProviderAuthConfig(auth_type="bearer", token="tok-123"),
            transport=httpx.MockTransport(handler),
        )
        with self.assertRaises(ProviderTimeoutError):
            await client.post("/instances", json_body={"gpu": "l4"}, idempotency_key="dep-slow-1")
        self.assertEqual(calls["n"], 1)


class TestNormalizationAndCurrencyConversion(unittest.TestCase):
    def test_missing_specs_stay_null_and_unavailable_fx_not_hardcoded(self) -> None:
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("INFERXE_USD_TO_INR_RATE", None)
            offer = normalize_gpu_offering(
                provider_id="cloudx",
                raw_name="AMD Instinct MI300X",
                vram_gb=192,
                price=2.99,
                currency="USD",
                region="eu-west-1",
            )
        self.assertEqual(offer.vendor, "AMD")
        self.assertEqual(offer.runtime_family, "ROCm")
        self.assertEqual(offer.gpu_id, "mi300x")
        self.assertIsNone(offer.memory_bandwidth_gbps)
        self.assertIsNone(offer.architecture)
        self.assertIsNone(offer.tensor_tflops_fp16)
        self.assertEqual(offer.original_price, 2.99)
        self.assertEqual(offer.original_currency, "USD")
        self.assertEqual(offer.hourly_price_usd, 2.99)
        self.assertIsNone(offer.hourly_price_inr)
        self.assertEqual(offer.conversion_status, "unavailable")
        self.assertIsNone(offer.exchange_rate)
        self.assertIsNone(offer.exchange_rate_timestamp)

    def test_explicit_fx_quote_converts_usd_and_inr_with_timestamp(self) -> None:
        ts = datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc)
        quote = ExchangeRateQuote(usd_to_inr=85.5, timestamp=ts, source="test-fx")
        usd_converted = convert_currency(2.0, "USD", fx_quote=quote)
        self.assertEqual(usd_converted.conversion_status, "available")
        self.assertEqual(usd_converted.hourly_price_usd, 2.0)
        self.assertEqual(usd_converted.hourly_price_inr, 171.0)
        self.assertEqual(usd_converted.exchange_rate, 85.5)
        self.assertEqual(usd_converted.exchange_rate_timestamp, ts)

        inr_converted = convert_currency(171.0, "INR", fx_quote=quote)
        self.assertEqual(inr_converted.conversion_status, "available")
        self.assertEqual(inr_converted.hourly_price_usd, 2.0)


class TestProviderRegistryManagement(unittest.IsolatedAsyncioTestCase):
    async def test_duplicate_registration_prevented_and_safe_init_failure(self) -> None:
        reg = ProviderRegistry(enabled=["mock"])
        with self.assertRaises(ProviderError) as ctx:
            reg.register(MockGpuProvider())
        self.assertEqual(ctx.exception.status_code, 409)

        def broken_factory():
            raise RuntimeError("broken provider with secret sk-fail-12345")

        with patch.dict(os.environ, {"TEST_BROKEN_API_KEY": "sk-fail-12345"}):
            ok = reg.register_safely("brokencloud", broken_factory)
        self.assertFalse(ok)
        broken_status = reg.get_provider_status("brokencloud")
        self.assertEqual(broken_status.status, ProviderStatusEnum.INITIALIZATION_FAILED.value)
        self.assertNotIn("sk-fail-12345", broken_status.message or "")

    async def test_missing_credentials_provider_skipped_gracefully(self) -> None:
        cfg = TemplateProviderConfig(enabled=True, api_key="", api_url="https://api.template.test/v1")
        tmpl = TemplateGpuProvider(config=cfg)
        reg = ProviderRegistry(enabled=["mock", "template"])
        reg.register(tmpl)

        statuses = {s.provider_id: s for s in reg.list_provider_statuses()}
        self.assertEqual(statuses["template"].status, ProviderStatusEnum.MISSING_CREDENTIALS.value)
        self.assertEqual(statuses["mock"].status, ProviderStatusEnum.ENABLED.value)

        # list_offerings must still succeed using mock while skipping unconfigured template
        offerings = await reg.list_offerings()
        self.assertTrue(len(offerings) >= 5)
        self.assertTrue(all(o.provider_id == "mock" for o in offerings))

        health_list = await reg.check_all_providers_health()
        by_id = {h.provider_id: h for h in health_list}
        self.assertEqual(by_id["template"].status, ProviderStatusEnum.MISSING_CREDENTIALS.value)
        self.assertEqual(by_id["mock"].status, ProviderStatusEnum.CONNECTED.value)

    def test_env_enable_disable_and_production_mock_block(self) -> None:
        with patch.dict(
            os.environ,
            {
                "GPU_PROVIDERS": "cloudx,mock",
                "GPU_PROVIDER_MOCK_ENABLED": "true",
                "INFERXE_ENV": "production",
            },
        ):
            reg = ProviderRegistry(discover_plugins=False)
            self.assertNotIn("mock", [p.provider_id for p in reg.enabled_providers()])
            with self.assertRaises(ProviderError):
                reg.enable_provider("mock")

        reg2 = ProviderRegistry(enabled=["mock"], discover_plugins=False)
        reg2.disable_provider("mock")
        self.assertEqual(reg2.get_provider_status("mock").status, ProviderStatusEnum.DISABLED.value)

        # Lazy import compatibility check on providers package when optional adapters are removed/present
        import providers
        with self.assertRaises(AttributeError):
            _ = providers.NonExistentProviderAdapter  # type: ignore[attr-defined]


if __name__ == "__main__":
    unittest.main()
