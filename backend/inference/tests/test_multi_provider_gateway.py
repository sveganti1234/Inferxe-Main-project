"""Multi-provider gateway: Groq, OpenRouter, Gemini, Cerebras adapters, routing, pricing/commission, and error
mapping through POST /api/v1/inference's service. No network: upstream clients are faked."""

from types import SimpleNamespace
from unittest.mock import MagicMock

import httpx
import pytest
from fastapi import HTTPException
from openai import APITimeoutError, AuthenticationError, RateLimitError

from inference.schemas import InferenceRequest
from inference.service import InferenceService
from providers import llm_router
from providers.llm_router import (
    GATEWAY_PROVIDERS,
    OpenAICompatibleChatAdapter,
    gateway_catalog,
    price_usage,
    resolve_gateway_model,
    route_chat_completion,
)

KEY_ENVS = {"groq": "GROQ_API_KEY", "openrouter": "OPENROUTER_API_KEY", "gemini": "GEMINI_API_KEY", "cerebras": "CEREBRAS_API_KEY"}
BASE_URLS = {
    "groq": "https://api.groq.com/openai/v1/",
    "openrouter": "https://openrouter.ai/api/v1/",
    "gemini": "https://generativelanguage.googleapis.com/v1beta/openai/",
    "cerebras": "https://api.cerebras.ai/v1/",
}
MODEL_FOR = {
    "groq": "groq/openai/gpt-oss-20b",
    "openrouter": "openrouter/openai/gpt-oss-20b",
    "gemini": "gemini/gemini-3.5-flash-lite",
    "cerebras": "cerebras/llama3.1-8b",
}


def _completion(model, content="hi there", prompt_tokens=12, completion_tokens=5):
    return SimpleNamespace(
        model=model,
        choices=[SimpleNamespace(message=SimpleNamespace(content=content), finish_reason="stop")],
        usage=SimpleNamespace(prompt_tokens=prompt_tokens, completion_tokens=completion_tokens, total_tokens=prompt_tokens + completion_tokens),
    )


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    for name in [*KEY_ENVS.values(), "LLM_MODEL_PRICES_JSON", "LLM_USD_INR_RATE", "LLM_INFERXE_COMMISSION_PCT"]:
        monkeypatch.delenv(name, raising=False)
    for pid in GATEWAY_PROVIDERS:
        monkeypatch.setattr(llm_router._DEFAULT_ADAPTERS[pid], "_client", None)


@pytest.fixture
def fake_upstream(monkeypatch):
    """Configure every provider key and replace each adapter's OpenAI client with a recording fake."""
    clients = {}
    for pid in GATEWAY_PROVIDERS:
        monkeypatch.setenv(KEY_ENVS[pid], f"test-{pid}-key")
        client = MagicMock()
        client.chat.completions.create.side_effect = lambda **kw: _completion(kw["model"])
        monkeypatch.setattr(llm_router._DEFAULT_ADAPTERS[pid], "_client", client)
        clients[pid] = client
    return clients


# --- each provider adapter -------------------------------------------------------------------------------

@pytest.mark.parametrize("pid", GATEWAY_PROVIDERS)
def test_provider_disabled_without_key(pid):
    adapter = llm_router._DEFAULT_ADAPTERS[pid]
    assert adapter.is_available() is False
    with pytest.raises(ValueError):
        adapter.chat_complete(messages=[{"role": "user", "content": "x"}], model="m")


@pytest.mark.parametrize("pid", GATEWAY_PROVIDERS)
def test_provider_client_uses_its_endpoint_and_key(monkeypatch, pid):
    monkeypatch.setenv(KEY_ENVS[pid], f"secret-{pid}")
    client = llm_router._DEFAULT_ADAPTERS[pid]._get_client()
    assert str(client.base_url) == BASE_URLS[pid]
    assert client.api_key == f"secret-{pid}"
    assert client.max_retries == 1


def test_placeholder_key_keeps_provider_disabled(monkeypatch):
    monkeypatch.setenv("CEREBRAS_API_KEY", "your-key-here")
    assert llm_router._DEFAULT_ADAPTERS["cerebras"].is_available() is False


@pytest.mark.parametrize("pid", GATEWAY_PROVIDERS)
def test_provider_response_is_normalized(fake_upstream, pid):
    adapter = llm_router._DEFAULT_ADAPTERS[pid]
    upstream = MODEL_FOR[pid].partition("/")[2]
    out = adapter.chat_complete(
        messages=[{"role": "user", "content": " hello "}, {"role": "bogus", "content": "drop"}],
        system_prompt="be brief",
        max_tokens=50,
        temperature=0.1,
        model=upstream,
    )
    assert out == {
        "provider": pid,
        "model": upstream,
        "content": "hi there",
        "finish_reason": "stop",
        "usage": {"prompt_tokens": 12, "completion_tokens": 5, "total_tokens": 17},
    }
    sent = fake_upstream[pid].chat.completions.create.call_args.kwargs
    assert sent["messages"] == [{"role": "system", "content": "be brief"}, {"role": "user", "content": "hello"}]
    assert sent["model"] == upstream and sent["max_tokens"] == 50


def test_missing_usage_is_zero_not_crash(fake_upstream):
    fake_upstream["groq"].chat.completions.create.side_effect = None
    fake_upstream["groq"].chat.completions.create.return_value = SimpleNamespace(
        model="openai/gpt-oss-20b", choices=[SimpleNamespace(message=SimpleNamespace(content=None), finish_reason="length")], usage=None
    )
    out = llm_router._DEFAULT_ADAPTERS["groq"].chat_complete(messages=[{"role": "user", "content": "x"}], model="openai/gpt-oss-20b")
    assert out["content"] == "" and out["usage"] == {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}


def test_hidden_reasoning_tokens_are_billed_as_output(fake_upstream):
    # Observed live on gemini-3.5-flash: prompt 6, completion 1, total 94 (thinking tokens only in the total).
    fake_upstream["gemini"].chat.completions.create.side_effect = None
    fake_upstream["gemini"].chat.completions.create.return_value = SimpleNamespace(
        model="gemini-3.5-flash", choices=[SimpleNamespace(message=SimpleNamespace(content="OK"), finish_reason="stop")],
        usage=SimpleNamespace(prompt_tokens=6, completion_tokens=1, total_tokens=94),
    )
    out = llm_router._DEFAULT_ADAPTERS["gemini"].chat_complete(messages=[{"role": "user", "content": "x"}], model="gemini-3.5-flash")
    assert out["usage"] == {"prompt_tokens": 6, "completion_tokens": 88, "total_tokens": 94}


# --- registration, model selection, routing -------------------------------------------------------------

def test_resolve_gateway_model():
    adapter, upstream = resolve_gateway_model("openrouter/nvidia/nemotron-3.5-lightning:free")
    assert adapter.provider_id == "openrouter" and upstream == "nvidia/nemotron-3.5-lightning:free"
    assert resolve_gateway_model("nvidia/nemotron-3.5-bolt-e4b") is None  # NVIDIA keeps its existing path
    assert resolve_gateway_model("groq/not-a-priced-model") is None
    assert resolve_gateway_model("groq/") is None
    assert resolve_gateway_model(None) is None


def test_catalog_marks_cerebras_disabled_without_key(monkeypatch):
    monkeypatch.setenv("GROQ_API_KEY", "k")
    by_id = {m["id"]: m for m in gateway_catalog()}
    assert by_id["groq/openai/gpt-oss-20b"]["enabled"] is True
    assert by_id["cerebras/llama3.1-8b"]["enabled"] is False
    assert {m["provider"] for m in by_id.values()} == set(GATEWAY_PROVIDERS)


def test_price_override_adds_model(monkeypatch):
    monkeypatch.setenv("LLM_MODEL_PRICES_JSON", '{"groq/new-model": [1, 2]}')
    assert resolve_gateway_model("groq/new-model")[1] == "new-model"


def test_invalid_price_override_falls_back(monkeypatch):
    monkeypatch.setenv("LLM_MODEL_PRICES_JSON", '{"groq/new-model": [-1, 2]}')
    assert resolve_gateway_model("groq/new-model") is None
    assert resolve_gateway_model("groq/openai/gpt-oss-20b") is not None


def test_internal_router_strips_gateway_prefix(fake_upstream):
    out = route_chat_completion(messages=[{"role": "user", "content": "q"}], model="groq/openai/gpt-oss-20b", preferred_provider="groq")
    assert out["provider"] == "groq"
    assert fake_upstream["groq"].chat.completions.create.call_args.kwargs["model"] == "openai/gpt-oss-20b"


# --- pricing and commission -----------------------------------------------------------------------------

def test_price_usage_applies_rate_and_commission(monkeypatch):
    monkeypatch.setenv("LLM_USD_INR_RATE", "100")
    monkeypatch.setenv("LLM_INFERXE_COMMISSION_PCT", "25")
    # gemini-3.5-flash: $1.50 in / $9.00 out per 1M tokens
    bill = price_usage("gemini/gemini-3.5-flash", 1_000_000, 200_000)
    assert bill["provider_cost"] == pytest.approx((1.50 + 1.80) * 100)  # 330 INR
    assert bill["commission"] == pytest.approx(82.5)
    assert bill["customer_cost"] == pytest.approx(412.5)
    assert bill["priced"] is True


def test_defaults_use_current_rate_and_15_pct():
    bill = price_usage("groq/openai/gpt-oss-20b", 1_000_000, 0)  # $0.17 per 1M input
    assert bill["provider_cost"] == pytest.approx(0.17 * 92.55)
    assert bill["customer_cost"] == pytest.approx(0.17 * 92.55 * 1.15)


def test_per_model_commission_overrides_global(monkeypatch):
    monkeypatch.setenv("LLM_INFERXE_COMMISSION_PCT", "15")
    monkeypatch.setenv("LLM_MODEL_PRICES_JSON", '{"gemini/gemini-3.5-flash": [1.5, 9, 5]}')
    assert price_usage("gemini/gemini-3.5-flash", 1_000_000, 0)["commission"] == pytest.approx(1.5 * 92.55 * 0.05)
    assert price_usage("groq/openai/gpt-oss-20b", 1_000_000, 0)["commission"] == pytest.approx(0.17 * 92.55 * 0.15)


@pytest.mark.parametrize("bad", ['[1, 2, -5]', '[1, 2, 3, 4]', '[1]'])
def test_invalid_commission_entry_falls_back(monkeypatch, bad):
    monkeypatch.setenv("LLM_MODEL_PRICES_JSON", '{"groq/new-model": %s}' % bad)
    assert resolve_gateway_model("groq/new-model") is None


def test_unpriced_model_costs_zero():
    bill = price_usage("nvidia/nemotron-3.5-bolt-e4b", 1000, 1000)
    assert bill == {"currency": "INR", "priced": False, "provider_cost": 0.0, "commission": 0.0, "customer_cost": 0.0,
                    "input_cost": 0.0, "output_cost": 0.0, "usd_inr_rate": None}  # no USD conversion for an unpriced model


def test_price_usage_returns_eight_decimal_breakdown(monkeypatch):
    monkeypatch.setenv("LLM_USD_INR_RATE", "100")
    monkeypatch.setenv("LLM_INFERXE_COMMISSION_PCT", "15")
    bill = price_usage("groq/openai/gpt-oss-20b", 1, 1)
    assert bill["currency"] == "INR"
    assert bill["usd_inr_rate"] == 100.0
    assert bill["input_cost"] > 0
    assert bill["output_cost"] > 0
    assert bill["customer_cost"] == round(bill["input_cost"] + bill["output_cost"], 8)


def test_free_model_costs_zero():
    assert price_usage("openrouter/nvidia/nemotron-3.5-lightning:free", 10_000, 10_000)["customer_cost"] == 0.0


def test_openrouter_free_pool_is_priced_at_zero():
    free = [m for m in llm_router.model_prices() if m.startswith("openrouter/") and m.endswith(":free")]
    assert len(free) >= 9, "expected the OpenRouter free pool in the built-in table"
    for model_id in free:
        assert llm_router.is_free_model(model_id)
        bill = price_usage(model_id, 10_000, 10_000)
        assert bill["priced"] is True and bill["customer_cost"] == 0.0 and bill["commission"] == 0.0


# --- unified inference service --------------------------------------------------------------------------

@pytest.fixture
def svc():
    nvidia = MagicMock()
    nvidia.model = "nvidia/nemotron-3.5-bolt-e4b"
    telemetry = MagicMock()
    return InferenceService(provider=nvidia, telemetry_repo=telemetry), nvidia, telemetry, MagicMock(id="k1", user_id="u1", organization_id=None, deployment_id=None)


@pytest.mark.parametrize("pid", GATEWAY_PROVIDERS)
def test_service_routes_each_provider_and_bills(fake_upstream, svc, pid):
    service, nvidia, telemetry, api_key = svc
    model = MODEL_FOR[pid]
    resp = service.execute_inference(request=InferenceRequest(prompt="hello", model=model, max_tokens=20), api_key=api_key)

    nvidia.generate.assert_not_called()
    assert resp.provider == pid and resp.model == model and resp.response == "hi there"
    assert resp.usage.total_tokens == 17 and resp.latency_ms is not None and resp.currency == "INR"
    expected = price_usage(model, 12, 5)["customer_cost"]
    assert resp.cost == pytest.approx(expected)

    row = telemetry.record_inference_request.call_args.kwargs
    assert row["provider_name"] == pid and row["model_name"] == model and row["status"] == "success"
    assert (row["input_tokens"], row["output_tokens"]) == (12, 5)
    assert row["cost"] == pytest.approx(expected)


def test_service_rejects_disabled_provider_without_calling_it(svc):
    service, nvidia, telemetry, api_key = svc
    with pytest.raises(HTTPException) as info:
        service.execute_inference(request=InferenceRequest(prompt="x", model="cerebras/llama3.1-8b"), api_key=api_key)
    assert info.value.status_code == 503 and "cerebras" in info.value.detail
    telemetry.record_inference_request.assert_not_called()


def test_service_unknown_prefixed_model_is_422(svc):
    service, _, _, api_key = svc
    with pytest.raises(HTTPException) as info:
        service.execute_inference(request=InferenceRequest(prompt="x", model="groq/unknown"), api_key=api_key)
    assert info.value.status_code == 422


def test_service_default_model_still_uses_nvidia(svc):
    service, nvidia, telemetry, api_key = svc
    nvidia.generate.return_value = {"provider": "nvidia", "model": "nvidia/nemotron-3.5-bolt-e4b", "content": "ok",
                                    "usage": {"prompt_tokens": 1, "completion_tokens": 1}}
    resp = service.execute_inference(request=InferenceRequest(prompt="x"), api_key=api_key)
    assert resp.provider == "nvidia" and resp.cost == 0.0
    assert telemetry.record_inference_request.call_args.kwargs["cost"] == 0.0


_REQ = httpx.Request("POST", "https://upstream.test/v1/chat/completions")


@pytest.mark.parametrize(
    "error, status_code, telemetry_status",
    [
        (RateLimitError("slow down", response=httpx.Response(429, request=_REQ), body=None), 429, "failed"),
        (APITimeoutError(request=_REQ), 504, "failed"),  # DB CHECK has no "timeout" status
        (AuthenticationError("bad key", response=httpx.Response(401, request=_REQ), body=None), 502, "failed"),
        (httpx.ConnectError("down", request=_REQ), 502, "failed"),
    ],
)
def test_service_maps_provider_errors(fake_upstream, svc, error, status_code, telemetry_status):
    service, _, telemetry, api_key = svc
    fake_upstream["groq"].chat.completions.create.side_effect = error
    with pytest.raises(HTTPException) as info:
        service.execute_inference(request=InferenceRequest(prompt="x", model="groq/openai/gpt-oss-20b"), api_key=api_key)
    assert info.value.status_code == status_code
    row = telemetry.record_inference_request.call_args.kwargs
    assert row["provider_name"] == "groq" and row["status"] == telemetry_status and row["cost"] == 0.0


def test_models_endpoint_lists_all_providers(monkeypatch):
    from inference import routes

    monkeypatch.setenv("NVIDIA_API_KEY", "nvapi-test")
    monkeypatch.setenv("GROQ_API_KEY", "k")
    body = routes.inference_models(api_key=MagicMock())
    providers = {m["provider"] for m in body["models"]}
    assert {"nvidia", *GATEWAY_PROVIDERS} <= providers
    groq = next(m for m in body["models"] if m["id"] == "groq/openai/gpt-oss-20b")
    assert groq["enabled"] is True and groq["input_inr_per_1m"] > 0
    assert next(m for m in body["models"] if m["id"] == "cerebras/llama3.1-8b")["enabled"] is False


# ── Stage 4: InferenceService Reservation, Settlement, Fail-Closed & Leak Prevention ──────────────────────────


def test_stage4_service_reserves_pending_settles_and_avoids_double_debit(fake_upstream, monkeypatch):
    import uuid
    from inference.supabase_config import SupabaseSettings
    from inference.supabase_telemetry import SupabaseTelemetryRepository
    from inference.tests.test_supabase_telemetry import MockSupabaseTelemetryTransport

    monkeypatch.setenv("LLM_WALLET_BILLING_ENABLED", "true")
    monkeypatch.setenv("INFERXE_INTERNAL_SERVICE_SECRET", "stage4-svc-secret")
    service = InferenceService()
    tel_transport = MockSupabaseTelemetryTransport()
    repo = SupabaseTelemetryRepository(
        settings=SupabaseSettings(url="https://unit.supabase.co", service_role_key="sb_secret_unit"),
        transport=tel_transport,
    )
    api_key = SimpleNamespace(id=uuid.uuid4(), user_id="u-svc-1", organization_id=None, deployment_id=None)

    res_id = str(uuid.uuid4())
    wtx_id = str(uuid.uuid4())
    wallet_calls = []

    def wallet_transport(method, path, payload):
        wallet_calls.append((method, path, payload))
        if path.startswith("/wallet/internal/balance/"):
            return 200, {"balance": 100.0, "available_balance": 100.0}
        if path == "/wallet/internal/reservations/reserve":
            return 200, {"reservation_id": res_id, "status": "held", "amount": payload["amount"], "created": True}
        if path == "/wallet/internal/reservations/settle":
            return 200, {
                "reservation_id": res_id,
                "status": "settled",
                "transaction_id": wtx_id,
                "released_amount": 0.01,
                "balance": 99.99,
            }
        raise AssertionError(f"Unexpected wallet call {method} {path}")

    # Spy on legacy accrue_and_settle_llm_cost to guarantee NO double-debit happens
    legacy_calls = []
    monkeypatch.setattr("inference.service.accrue_and_settle_llm_cost", lambda **kw: legacy_calls.append(kw))

    resp = service.execute_inference(
        request=InferenceRequest(prompt="Explain Stage 4.", model="groq/openai/gpt-oss-20b", max_tokens=50),
        api_key=api_key,
        telemetry_repo=repo,
        client_request_id="svc-req-1",
        wallet_transport=wallet_transport,
    )
    assert resp.success is True
    assert resp.reservation_id == res_id
    assert resp.wallet_transaction_id == wtx_id
    assert legacy_calls == []
    assert [p for _, p, _ in wallet_calls] == [
        "/wallet/internal/balance/u-svc-1",
        "/wallet/internal/reservations/reserve",
        "/wallet/internal/reservations/settle",
    ]
    # Verify pending row was created (POST) then finalized (PATCH) to success with billing links
    methods = [r["method"] for r in tel_transport.requests if r["method"] in ("POST", "PATCH")]
    assert methods == ["POST", "PATCH"]
    stored = next(iter(tel_transport.rows.values()))
    assert stored["status"] == "success"
    assert stored["reservation_id"] == res_id
    assert stored["wallet_transaction_id"] == wtx_id
    assert stored["client_request_id"] == "svc-req-1"

    # Retrying identical client_request_id rejects 409 before reserving or calling provider again
    fake_upstream["groq"].chat.completions.create.reset_mock()
    with pytest.raises(HTTPException) as dup_exc:
        service.execute_inference(
            request=InferenceRequest(prompt="Explain Stage 4.", model="groq/openai/gpt-oss-20b", max_tokens=50),
            api_key=api_key,
            telemetry_repo=repo,
            client_request_id="svc-req-1",
            wallet_transport=lambda *a: (_ for _ in ()).throw(AssertionError("should not touch wallet on duplicate")),
        )
    assert dup_exc.value.status_code == 409
    assert not fake_upstream["groq"].chat.completions.create.called


def test_stage4_service_releases_reservation_on_provider_failure_and_avoids_early_leaks(fake_upstream, monkeypatch):
    import uuid
    from inference.supabase_config import SupabaseSettings
    from inference.supabase_telemetry import SupabaseTelemetryRepository
    from inference.tests.test_supabase_telemetry import MockSupabaseTelemetryTransport

    monkeypatch.setenv("LLM_WALLET_BILLING_ENABLED", "true")
    monkeypatch.setenv("INFERXE_INTERNAL_SERVICE_SECRET", "stage4-svc-secret")
    service = InferenceService()
    tel_transport = MockSupabaseTelemetryTransport()
    repo = SupabaseTelemetryRepository(
        settings=SupabaseSettings(url="https://unit.supabase.co", service_role_key="sb_secret_unit"),
        transport=tel_transport,
    )
    api_key = SimpleNamespace(id=uuid.uuid4(), user_id="u-svc-fail", organization_id=None, deployment_id=None)

    # 1. Early validation / unsupported model failure -> ZERO wallet calls (no leak)
    early_calls = []
    with pytest.raises(HTTPException) as bad_model:
        service.execute_inference(
            request=InferenceRequest(prompt="hi", model="groq/does-not-exist"),
            api_key=api_key,
            telemetry_repo=repo,
            wallet_transport=lambda m, p, b: early_calls.append(p) or (200, {}),
        )
    assert bad_model.value.status_code == 422
    assert early_calls == []

    # 2. Provider timeout -> pending telemetry finalized to "failed" + reservation released
    res_id = str(uuid.uuid4())
    wallet_calls = []

    def release_transport(method, path, payload):
        wallet_calls.append((path, payload))
        if path.startswith("/wallet/internal/balance/"):
            return 200, {"balance": 20.0, "available_balance": 20.0}
        if path == "/wallet/internal/reservations/reserve":
            return 200, {"reservation_id": res_id, "status": "held", "amount": payload["amount"], "created": True}
        if path == "/wallet/internal/reservations/release":
            return 200, {"reservation_id": res_id, "status": "released", "released_amount": 0.01}
        raise AssertionError(f"Unexpected wallet call {method} {path}")

    fake_upstream["groq"].chat.completions.create.side_effect = APITimeoutError(request=_REQ)
    with pytest.raises(HTTPException) as to_exc:
        service.execute_inference(
            request=InferenceRequest(prompt="timeout me", model="groq/openai/gpt-oss-20b"),
            api_key=api_key,
            telemetry_repo=repo,
            wallet_transport=release_transport,
        )
    assert to_exc.value.status_code == 504
    assert [p for p, _ in wallet_calls] == [
        "/wallet/internal/balance/u-svc-fail",
        "/wallet/internal/reservations/reserve",
        "/wallet/internal/reservations/release",
    ]
    assert wallet_calls[2][1]["reason"] == "provider_timeout"
    row = next(iter(tel_transport.rows.values()))
    assert row["status"] == "failed"
    assert row["reservation_id"] == res_id
    assert row["wallet_transaction_id"] is None


def test_stage4_service_settle_503_fails_closed_without_releasing_hold(fake_upstream, monkeypatch):
    import uuid
    from inference.supabase_config import SupabaseSettings
    from inference.supabase_telemetry import SupabaseTelemetryRepository
    from inference.tests.test_supabase_telemetry import MockSupabaseTelemetryTransport

    monkeypatch.setenv("LLM_WALLET_BILLING_ENABLED", "true")
    monkeypatch.setenv("INFERXE_INTERNAL_SERVICE_SECRET", "stage4-svc-secret")
    service = InferenceService()
    tel_transport = MockSupabaseTelemetryTransport()
    repo = SupabaseTelemetryRepository(
        settings=SupabaseSettings(url="https://unit.supabase.co", service_role_key="sb_secret_unit"),
        transport=tel_transport,
    )
    api_key = SimpleNamespace(id=uuid.uuid4(), user_id="u-svc-503", organization_id=None, deployment_id=None)
    res_id = str(uuid.uuid4())
    seen_paths = []

    def fail_settle_transport(method, path, payload):
        seen_paths.append(path)
        if path.startswith("/wallet/internal/balance/"):
            return 200, {"balance": 20.0, "available_balance": 20.0}
        if path == "/wallet/internal/reservations/reserve":
            return 200, {"reservation_id": res_id, "status": "held", "amount": payload["amount"], "created": True}
        if path == "/wallet/internal/reservations/settle":
            return 503, {"detail": "migration 036 not deployed"}
        if path == "/wallet/internal/reservations/release":
            raise AssertionError("Must NOT release reservation when settlement fails closed!")
        raise AssertionError(f"Unexpected wallet call {path}")

    with pytest.raises(HTTPException) as exc:
        service.execute_inference(
            request=InferenceRequest(prompt="test 503", model="groq/openai/gpt-oss-20b"),
            api_key=api_key,
            telemetry_repo=repo,
            wallet_transport=fail_settle_transport,
        )
    assert exc.value.status_code == 503
    assert "/wallet/internal/reservations/release" not in seen_paths
    row = next(iter(tel_transport.rows.values()))
    assert row["status"] == "success"
    assert row["reservation_id"] == res_id
    assert row["wallet_transaction_id"] is None
