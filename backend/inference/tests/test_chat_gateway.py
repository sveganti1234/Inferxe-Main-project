"""OpenAI-compatible chat gateway: same-model routing, fallback, streaming, catalogue table and provider stats."""
import json

import httpx
import pytest
from openai import RateLimitError

from inference import chat_gateway as gw
from providers import llm_router as router

KEY_ENVS = ("GROQ_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "CEREBRAS_API_KEY")
MSGS = [{"role": "user", "content": "hi there"}]


def _rate_limited():
    return RateLimitError("rate", response=httpx.Response(429, request=httpx.Request("POST", "https://x")), body=None)


class FakeAdapter:
    def __init__(self, provider_id, fail=False):
        self.provider_id, self.fail = provider_id, fail

    def is_available(self):
        return True

    def chat_complete(self, **_):
        if self.fail:
            raise _rate_limited()
        return {"content": f"hi from {self.provider_id}", "finish_reason": "stop", "usage": {"prompt_tokens": 10, "completion_tokens": 4, "total_tokens": 14}}

    def chat_stream(self, **_):
        if self.fail:
            raise _rate_limited()
        yield "delta", "hel"
        yield "delta", "lo"
        yield "finish", "stop"
        yield "usage", {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}


@pytest.fixture(autouse=True)
def env(monkeypatch):
    for name in (*KEY_ENVS, "LLM_MODEL_PRICES_JSON", "LLM_USD_INR_RATE", "LLM_INFERXE_COMMISSION_PCT"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("GROQ_API_KEY", "k")
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    router.set_catalog_loader(None)
    gw.set_stats_repository(None)
    yield
    router.set_catalog_loader(None)


def adapters(monkeypatch, groq=False, openrouter=False):
    monkeypatch.setitem(router._DEFAULT_ADAPTERS, "groq", FakeAdapter("groq", fail=groq))
    monkeypatch.setitem(router._DEFAULT_ADAPTERS, "openrouter", FakeAdapter("openrouter", fail=openrouter))


def call(model, recorded, **kw):
    return gw.complete(model=model, messages=MSGS, max_tokens=50, temperature=0.2, route=kw.get("route", "cheapest"), record=lambda *a: recorded.append(a))


def test_same_model_routes_cheapest_first_and_pins_provider(monkeypatch):
    adapters(monkeypatch)
    assert router.route_candidates("openai/gpt-oss-20b") == ["openrouter/openai/gpt-oss-20b", "groq/openai/gpt-oss-20b"]
    assert router.route_candidates("openai/gpt-oss-20b", "fastest", {"groq/openai/gpt-oss-20b": 300})[0] == "groq/openai/gpt-oss-20b"
    assert router.route_candidates("groq/openai/gpt-oss-20b") == ["groq/openai/gpt-oss-20b"]
    assert "cerebras/gpt-oss-120b" not in router.route_candidates("openai/gpt-oss-120b")  # no Cerebras key


def test_free_models_are_reachable_by_id_but_never_by_auto(monkeypatch):
    """"auto" must not hand paying traffic shared free capacity (no commission, 429s when saturated)."""
    adapters(monkeypatch)
    auto = router.route_candidates("auto")
    assert auto and not any(router.is_free_model(m) for m in auto)
    for model_id in [m for m in router.model_prices() if m.endswith(":free")]:
        assert router.route_candidates(model_id) == [model_id]


def test_tag_routes_to_paid_endpoints_built_for_it(monkeypatch):
    adapters(monkeypatch)
    reasoning = router.route_candidates("reasoning")
    assert reasoning, "a tag must route"
    tags = router.model_tags()
    assert all("reasoning" in tags[m] for m in reasoning)
    assert "openrouter/meta-llama/llama-3.1-8b-instruct" not in reasoning  # tagged fast, not reasoning
    assert router.route_candidates("reasoning")[0] == min(reasoning, key=lambda m: sum(router.customer_price_per_1m(m).values()))


def test_tags_never_route_to_free_capacity(monkeypatch):
    adapters(monkeypatch)
    for tag in router.TAGS:
        assert not any(router.is_free_model(m) for m in router.route_candidates(tag)), tag
    # ...but a free endpoint still answers when named, even though it carries the same tags.
    assert "code" in router.model_tags()["openrouter/recursive/flint-v1.1:free"]
    assert router.route_candidates("openrouter/recursive/flint-v1.1:free") == ["openrouter/recursive/flint-v1.1:free"]


def test_image_requests_only_route_to_vision_capable_endpoints(monkeypatch):
    adapters(monkeypatch)
    monkeypatch.setitem(
        router.DEFAULT_MODEL_TAGS,
        "openrouter/openai/gpt-oss-20b",
        ("vision",),
    )

    endpoints = gw._endpoints("auto", "cheapest", requires_vision=True)

    assert [endpoint[0] for endpoint in endpoints] == ["openrouter/openai/gpt-oss-20b"]


def test_image_requests_reject_models_without_vision_capability(monkeypatch):
    adapters(monkeypatch)
    with pytest.raises(gw.ChatGatewayError) as err:
        gw._endpoints("groq/openai/gpt-oss-20b", "cheapest", requires_vision=True)
    assert err.value.status_code == 422
    assert "vision-capable" in err.value.message


def test_openai_adapter_preserves_multimodal_content_parts():
    content = [
        {"type": "text", "text": "Describe this."},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,c21hbGw="}},
    ]

    assert router.OpenAICompatibleChatAdapter._chat_messages(
        [{"role": "user", "content": content}], None
    ) == [{"role": "user", "content": content}]

    assert router.OpenAICompatibleChatAdapter._chat_messages(
        [{"role": "user", "content": [{"type": "text", "text": "Read this."}]}], None
    ) == [{"role": "user", "content": "Read this."}]


def test_model_name_wins_over_a_tag(monkeypatch):
    """A model named like a tag must not hijack capability routing, nor be shadowed by it."""
    adapters(monkeypatch)
    monkeypatch.setattr(router, "DEFAULT_MODEL_PRICES_USD", {**router.DEFAULT_MODEL_PRICES_USD, "groq/code": (1.0, 1.0)})
    monkeypatch.setattr(router, "DEFAULT_MODEL_TAGS", {**router.DEFAULT_MODEL_TAGS, "openrouter/openai/gpt-oss-20b": ("code",)})
    assert router.route_candidates("code") == ["groq/code"]


def test_unknown_tag_is_404_not_503(monkeypatch):
    adapters(monkeypatch)
    with pytest.raises(gw.ChatGatewayError) as err:
        call("telepathy", [])
    assert err.value.status_code == 404


def test_catalog_llama_8b_routes_across_openrouter_and_cerebras(monkeypatch):
    adapters(monkeypatch)
    monkeypatch.setitem(router._DEFAULT_ADAPTERS, "cerebras", FakeAdapter("cerebras"))
    assert router.route_candidates("meta-llama/llama-3.1-8b-instruct") == [
        "openrouter/meta-llama/llama-3.1-8b-instruct", "cerebras/llama3.1-8b"]  # OpenRouter is cheaper


def test_falls_back_to_next_provider_and_records_both_attempts(monkeypatch):
    adapters(monkeypatch, openrouter=True)
    recorded = []
    out = call("openai/gpt-oss-20b", recorded)
    assert out["provider"] == "groq" and out["choices"][0]["message"]["content"] == "hi from groq"
    assert [a["status"] for a in out["attempts"]] == ["failed", "success"]
    assert [r[2] for r in recorded] == ["failed", "success"] and out["cost"] > 0


def test_every_provider_rate_limited_is_429_and_unknown_model_404(monkeypatch):
    adapters(monkeypatch, groq=True, openrouter=True)
    with pytest.raises(gw.ChatGatewayError) as err:
        call("openai/gpt-oss-20b", [])
    assert err.value.status_code == 429
    with pytest.raises(gw.ChatGatewayError) as err:
        call("nope/x", [])
    assert err.value.status_code == 404


def test_stream_falls_back_before_first_token_and_ends_with_usage(monkeypatch):
    adapters(monkeypatch, openrouter=True)
    recorded = []
    lines = list(gw.stream(model="openai/gpt-oss-20b", messages=MSGS, max_tokens=50, temperature=0.2, route="cheapest", record=lambda *a: recorded.append(a)))
    chunks = [json.loads(line[6:]) for line in lines if line.startswith("data: {")]
    assert "".join(c["choices"][0]["delta"].get("content", "") for c in chunks if c["choices"]) == "hello"
    assert chunks[-1]["usage"]["completion_tokens"] == 2 and chunks[-1]["provider"] == "groq"
    assert lines[-1] == "data: [DONE]\n\n" and [r[2] for r in recorded] == ["failed", "success"]


def test_stream_closed_mid_reply_still_records_usage(monkeypatch):
    adapters(monkeypatch)
    recorded = []
    events = gw.stream(model="groq/openai/gpt-oss-20b", messages=MSGS, max_tokens=50, temperature=0.2, route="cheapest", record=lambda *a: recorded.append(a))
    next(events), next(events)
    events.close()
    # The gateway reports "interrupted" with an estimate flagged unverified (8th argument): never billed; the route's
    # recorder stores it as "failed" when wallet billing is off.
    assert recorded and recorded[0][2] == "interrupted" and recorded[0][4] == 1 and recorded[0][7] is False  # "hel" -> 1 estimated token


def test_catalogue_table_disables_and_adds_offers_and_survives_outage(monkeypatch):
    adapters(monkeypatch)
    router.set_catalog_loader(lambda: [
        {"id": "openrouter/openai/gpt-oss-20b", "enabled": False},
        {"id": "groq/other", "model": "openai/gpt-oss-20b", "input_usd_per_1m": 0.01, "output_usd_per_1m": 0.01, "commission_pct": 5, "enabled": True},
    ])
    assert "openrouter/openai/gpt-oss-20b" not in router.model_prices()
    assert router.route_candidates("openai/gpt-oss-20b") == ["groq/other", "groq/openai/gpt-oss-20b"]
    router.set_catalog_loader(lambda: 1 / 0)
    assert "openrouter/openai/gpt-oss-20b" in router.model_prices()


def test_stats_per_endpoint():
    rows = [
        {"model_name": "groq/openai/gpt-oss-20b", "status": "success", "latency_ms": 1000, "output_tokens": 50},
        {"model_name": "groq/openai/gpt-oss-20b", "status": "failed", "latency_ms": 10, "output_tokens": 0},
        {"model_name": "nvidia/x", "status": "success", "latency_ms": 5, "output_tokens": 1},
    ]
    assert gw.compute_stats(rows) == {"groq/openai/gpt-oss-20b": {"requests": 2, "success_rate": 0.5, "p50_latency_ms": 1000, "output_tokens_per_sec": 50.0}}


def test_models_list_has_pinned_routed_and_auto(monkeypatch):
    adapters(monkeypatch)
    ids = [m["id"] for m in gw.list_models()["data"]]
    assert {"groq/openai/gpt-oss-20b", "openai/gpt-oss-20b", "auto"} <= set(ids)
