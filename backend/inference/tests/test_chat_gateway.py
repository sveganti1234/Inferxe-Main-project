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


def test_stream_mid_reply_upstream_error_classifies_partial_vs_zero_output(monkeypatch):
    class MidFailAdapter(FakeAdapter):
        def __init__(self, emit_delta: bool):
            super().__init__("groq")
            self.emit_delta = emit_delta

        def chat_stream(self, **_):
            if self.emit_delta:
                yield "delta", "partial"
            else:
                yield "finish", None
            raise _rate_limited()

    monkeypatch.setitem(router._DEFAULT_ADAPTERS, "groq", MidFailAdapter(emit_delta=True))
    recorded_partial = []
    list(gw.stream(model="groq/openai/gpt-oss-20b", messages=MSGS, max_tokens=50, temperature=0.2, route="cheapest", record=lambda *a: recorded_partial.append(a)))
    assert recorded_partial and recorded_partial[0][2] == "interrupted" and recorded_partial[0][4] > 0

    monkeypatch.setitem(router._DEFAULT_ADAPTERS, "groq", MidFailAdapter(emit_delta=False))
    recorded_zero = []
    list(gw.stream(model="groq/openai/gpt-oss-20b", messages=MSGS, max_tokens=50, temperature=0.2, route="cheapest", record=lambda *a: recorded_zero.append(a)))
    assert recorded_zero and recorded_zero[0][2] == "failed" and recorded_zero[0][4] == 0


def test_billing_exposes_cost_breakdown_and_currency(monkeypatch):
    adapters(monkeypatch)
    out = call("groq/openai/gpt-oss-20b", [])
    chunks = list(gw.stream(model="groq/openai/gpt-oss-20b", messages=MSGS, max_tokens=50, temperature=0.2, route="cheapest", record=lambda *a: None))
    final_chunk = json.loads(chunks[-2][6:])
    assert out["currency"] == "INR" and out["usd_inr_rate"] > 0
    assert out["input_cost"] > 0 and out["output_cost"] > 0
    assert out["cost"] == pytest.approx(out["input_cost"] + out["output_cost"], abs=1e-8)
    assert final_chunk["currency"] == "INR" and final_chunk["usd_inr_rate"] > 0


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


# ── Stage 4: Non-Streaming Chat Reservation, Failover & Settlement ──────────────────────────────────────────


def test_stage4_chat_failover_uses_single_reservation_and_tracks_attempts(monkeypatch):
    import uuid
    from inference.supabase_config import SupabaseSettings
    from inference.supabase_telemetry import SupabaseTelemetryRepository
    from inference.tests.test_supabase_telemetry import MockSupabaseTelemetryTransport

    monkeypatch.setenv("LLM_WALLET_BILLING_ENABLED", "true")
    monkeypatch.setenv("INFERXE_INTERNAL_SERVICE_SECRET", "stage4-chat-secret")
    adapters(monkeypatch, openrouter=True, groq=False)

    telemetry_transport = MockSupabaseTelemetryTransport()
    telemetry_repo = SupabaseTelemetryRepository(
        settings=SupabaseSettings(url="https://unit.supabase.co", service_role_key="sb_secret_unit"),
        transport=telemetry_transport,
    )

    wallet_calls = []
    res_id = str(uuid.uuid4())
    wtx_id = str(uuid.uuid4())

    def wallet_transport(method, path, payload):
        wallet_calls.append((method, path, payload))
        if method == "GET" and path.startswith("/wallet/internal/balance/"):
            return 200, {"balance": 50.0, "held_amount": 0.0, "available_balance": 50.0}
        if path == "/wallet/internal/reservations/reserve":
            return 200, {
                "reservation_id": res_id,
                "status": "held",
                "amount": payload["amount"],
                "available_balance": 50.0 - payload["amount"],
                "created": True,
            }
        if path == "/wallet/internal/reservations/settle":
            return 200, {
                "reservation_id": res_id,
                "status": "settled",
                "transaction_id": wtx_id,
                "released_amount": 0.01,
                "balance": 49.99,
            }
        raise AssertionError(f"Unexpected wallet path {method} {path}")

    out = gw.complete(
        model="openai/gpt-oss-20b",
        messages=MSGS,
        max_tokens=100,
        temperature=0.2,
        route="cheapest",
        record=lambda *a: None,
        user_id="user-chat-1",
        client_request_id="chat-failover-1",
        telemetry_repo=telemetry_repo,
        wallet_transport=wallet_transport,
    )

    assert out["provider"] == "groq"
    assert out["reservation_id"] == res_id
    assert out["wallet_transaction_id"] == wtx_id
    assert [a["status"] for a in out["attempts"]] == ["failed", "success"]

    # Exactly ONE reserve and ONE settle call across the whole failover flow
    reserve_calls = [c for c in wallet_calls if c[1] == "/wallet/internal/reservations/reserve"]
    settle_calls = [c for c in wallet_calls if c[1] == "/wallet/internal/reservations/settle"]
    release_calls = [c for c in wallet_calls if c[1] == "/wallet/internal/reservations/release"]
    assert len(reserve_calls) == 1
    assert len(settle_calls) == 1
    assert len(release_calls) == 0

    # Verify both attempt telemetry rows share request_group_id, reservation_id, and client_request_id
    rows = sorted(telemetry_transport.rows.values(), key=lambda r: r["attempt_no"])
    assert len(rows) == 2
    assert rows[0]["attempt_no"] == 1 and rows[0]["status"] == "failed" and rows[0]["wallet_transaction_id"] is None
    assert rows[1]["attempt_no"] == 2 and rows[1]["status"] == "success" and rows[1]["wallet_transaction_id"] == wtx_id
    assert rows[0]["request_group_id"] == rows[1]["request_group_id"]
    assert rows[0]["reservation_id"] == res_id and rows[1]["reservation_id"] == res_id
    assert rows[0]["client_request_id"] == "chat-failover-1" and rows[1]["client_request_id"] == "chat-failover-1"

    # Duplicate client_request_id rejected before touching wallet or providers
    with pytest.raises(gw.ChatGatewayError) as dup_exc:
        gw.complete(
            model="openai/gpt-oss-20b",
            messages=MSGS,
            max_tokens=100,
            temperature=0.2,
            route="cheapest",
            record=lambda *a: None,
            user_id="user-chat-1",
            client_request_id="chat-failover-1",
            telemetry_repo=telemetry_repo,
            wallet_transport=lambda *a: (_ for _ in ()).throw(AssertionError("should not reserve duplicate")),
        )
    assert dup_exc.value.status_code == 409


def test_stage4_chat_all_providers_fail_releases_single_reservation(monkeypatch):
    import uuid

    monkeypatch.setenv("LLM_WALLET_BILLING_ENABLED", "true")
    monkeypatch.setenv("INFERXE_INTERNAL_SERVICE_SECRET", "stage4-chat-secret")
    adapters(monkeypatch, openrouter=True, groq=True)

    res_id = str(uuid.uuid4())
    paths = []

    def wallet_transport(method, path, payload):
        paths.append(path)
        if path.startswith("/wallet/internal/balance/"):
            return 200, {"balance": 20.0, "available_balance": 20.0}
        if path == "/wallet/internal/reservations/reserve":
            return 200, {"reservation_id": res_id, "status": "held", "amount": payload["amount"], "created": True}
        if path == "/wallet/internal/reservations/release":
            return 200, {"reservation_id": res_id, "status": "released", "released_amount": 0.01}
        raise AssertionError(f"Unexpected wallet path {path}")

    with pytest.raises(gw.ChatGatewayError) as err:
        gw.complete(
            model="openai/gpt-oss-20b",
            messages=MSGS,
            max_tokens=100,
            temperature=0.2,
            route="cheapest",
            record=lambda *a: None,
            user_id="user-chat-fail",
            wallet_transport=wallet_transport,
        )
    assert err.value.status_code == 429
    assert paths == [
        "/wallet/internal/balance/user-chat-fail",
        "/wallet/internal/reservations/reserve",
        "/wallet/internal/reservations/release",
    ]


def test_stage4_chat_blocks_early_before_provider_on_402_or_503(monkeypatch):
    called_provider = []

    class SpyAdapter(FakeAdapter):
        def chat_complete(self, **kw):
            called_provider.append(True)
            return super().chat_complete(**kw)

    monkeypatch.setenv("LLM_WALLET_BILLING_ENABLED", "true")
    monkeypatch.setenv("INFERXE_INTERNAL_SERVICE_SECRET", "stage4-chat-secret")
    monkeypatch.setitem(router._DEFAULT_ADAPTERS, "groq", SpyAdapter("groq"))

    with pytest.raises(gw.ChatGatewayError) as err_402:
        gw.complete(
            model="groq/openai/gpt-oss-20b",
            messages=MSGS,
            max_tokens=100,
            temperature=0.2,
            route="cheapest",
            record=lambda *a: None,
            user_id="user-broke",
            wallet_transport=lambda m, p, b: (200, {"balance": 10.0, "available_balance": 0.0}),
        )
    assert err_402.value.status_code == 402
    assert called_provider == []

    with pytest.raises(gw.ChatGatewayError) as err_503:
        gw.complete(
            model="groq/openai/gpt-oss-20b",
            messages=MSGS,
            max_tokens=100,
            temperature=0.2,
            route="cheapest",
            record=lambda *a: None,
            user_id="user-down",
            wallet_transport=lambda m, p, b: (_ for _ in ()).throw(ConnectionError("8002 down")),
        )
    with pytest.raises(gw.ChatGatewayError) as err_503:
        gw.complete(
            model="groq/openai/gpt-oss-20b",
            messages=MSGS,
            max_tokens=100,
            temperature=0.2,
            route="cheapest",
            record=lambda *a: None,
            user_id="user-down",
            wallet_transport=lambda m, p, b: (_ for _ in ()).throw(ConnectionError("8002 down")),
        )
    assert err_503.value.status_code == 503
    assert called_provider == []


# ── Stage 5: Streaming Reservation, Usage Tracking, Interruptions, Timeouts & Settlement ─────────────────────


def _stage5_repo_and_transport():
    import uuid
    from inference.supabase_config import SupabaseSettings
    from inference.supabase_telemetry import SupabaseTelemetryRepository
    from inference.tests.test_supabase_telemetry import MockSupabaseTelemetryTransport

    t = MockSupabaseTelemetryTransport()
    repo = SupabaseTelemetryRepository(
        settings=SupabaseSettings(url="https://unit.supabase.co", service_role_key="sb_secret_unit"),
        transport=t,
    )
    return t, repo, uuid


def test_stage5_stream_failover_under_one_reservation_and_settles_with_pending_patch(monkeypatch):
    tel_t, tel_repo, uuid = _stage5_repo_and_transport()
    monkeypatch.setenv("LLM_WALLET_BILLING_ENABLED", "true")
    monkeypatch.setenv("INFERXE_INTERNAL_SERVICE_SECRET", "stage5-secret")
    adapters(monkeypatch, openrouter=True, groq=False)

    res_id = str(uuid.uuid4())
    wtx_id = str(uuid.uuid4())
    wallet_calls = []

    def wallet_transport(method, path, payload):
        wallet_calls.append((method, path, payload))
        if path.startswith("/wallet/internal/balance/"):
            return 200, {"balance": 50.0, "available_balance": 50.0}
        if path == "/wallet/internal/reservations/reserve":
            return 200, {"reservation_id": res_id, "status": "held", "amount": payload["amount"], "created": True}
        if path == "/wallet/internal/reservations/settle":
            return 200, {"reservation_id": res_id, "status": "settled", "transaction_id": wtx_id, "balance": 49.99}
        raise AssertionError(f"Unexpected wallet call {method} {path}")

    events = gw.stream(
        model="openai/gpt-oss-20b",
        messages=MSGS,
        max_tokens=100,
        temperature=0.2,
        route="cheapest",
        record=lambda *a: None,
        user_id="u-stream-fo",
        client_request_id="stream-fo-1",
        telemetry_repo=tel_repo,
        wallet_transport=wallet_transport,
    )
    lines = list(events)
    chunks = [json.loads(line[6:]) for line in lines if line.startswith("data: {")]
    usage_chunk = chunks[-1]
    assert usage_chunk["usage"] == {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}
    assert usage_chunk["usage_estimated"] is False
    assert usage_chunk["emitted_tokens"] == 2
    assert usage_chunk["reservation_id"] == res_id
    assert usage_chunk["wallet_transaction_id"] == wtx_id

    # Exactly ONE reserve (before opening stream) and ONE settle
    assert [p for _, p, _ in wallet_calls] == [
        "/wallet/internal/balance/u-stream-fo",
        "/wallet/internal/reservations/reserve",
        "/wallet/internal/reservations/settle",
    ]
    rows = sorted(tel_t.rows.values(), key=lambda r: r["attempt_no"])
    assert len(rows) == 2
    assert rows[0]["attempt_no"] == 1 and rows[0]["status"] == "failed" and rows[0]["wallet_transaction_id"] is None
    assert rows[1]["attempt_no"] == 2 and rows[1]["status"] == "success" and rows[1]["wallet_transaction_id"] == wtx_id
    assert rows[0]["request_group_id"] == rows[1]["request_group_id"]
    assert rows[0]["reservation_id"] == res_id and rows[1]["reservation_id"] == res_id

    # Verify duplicate client_request_id rejects 409 without reserving
    with pytest.raises(gw.ChatGatewayError) as dup:
        gw.stream(
            model="openai/gpt-oss-20b",
            messages=MSGS,
            max_tokens=100,
            temperature=0.2,
            route="cheapest",
            record=lambda *a: None,
            user_id="u-stream-fo",
            client_request_id="stream-fo-1",
            telemetry_repo=tel_repo,
            wallet_transport=lambda *a: (_ for _ in ()).throw(AssertionError("should not touch wallet")),
        )
    assert dup.value.status_code == 409


def test_stage5_stream_missing_usage_chunk_and_settlement_retry(monkeypatch):
    tel_t, tel_repo, uuid = _stage5_repo_and_transport()
    monkeypatch.setenv("LLM_WALLET_BILLING_ENABLED", "true")
    monkeypatch.setenv("INFERXE_INTERNAL_SERVICE_SECRET", "stage5-secret")

    class NoUsageAdapter(FakeAdapter):
        def chat_stream(self, **_):
            yield "delta", "abcd"
            yield "delta", "efgh"
            yield "finish", "stop"

    monkeypatch.setitem(router._DEFAULT_ADAPTERS, "groq", NoUsageAdapter("groq"))
    res_id = str(uuid.uuid4())
    wtx_id = str(uuid.uuid4())
    settle_keys = []

    def wallet_transport(method, path, payload):
        if path.startswith("/wallet/internal/balance/"):
            return 200, {"balance": 50.0, "available_balance": 50.0}
        if path == "/wallet/internal/reservations/reserve":
            return 200, {"reservation_id": res_id, "status": "held", "amount": payload["amount"], "created": True}
        if path == "/wallet/internal/reservations/settle":
            settle_keys.append(payload["request_key"])
            if len(settle_keys) == 1:
                raise TimeoutError("transient settle blip")
            return 200, {"reservation_id": res_id, "status": "settled", "transaction_id": wtx_id, "balance": 49.99}
        raise AssertionError(path)

    lines = list(
        gw.stream(
            model="groq/openai/gpt-oss-20b",
            messages=MSGS,
            max_tokens=50,
            temperature=0.2,
            route="cheapest",
            record=lambda *a: None,
            user_id="u-no-usage",
            telemetry_repo=tel_repo,
            wallet_transport=wallet_transport,
        )
    )
    usage_chunk = [json.loads(line[6:]) for line in lines if line.startswith("data: {")][-1]
    assert usage_chunk["usage_estimated"] is True
    assert usage_chunk["emitted_tokens"] == 2  # "abcdefgh" -> 8 chars -> 2 tokens
    assert len(settle_keys) == 2 and settle_keys[0] == settle_keys[1]  # idempotent retry on same request_key
    row = next(iter(tel_t.rows.values()))
    assert row["status"] == "success"
    assert row["wallet_transaction_id"] == wtx_id
    assert "estimate" in (row["error_message"] or "").lower()


def test_stage5_stream_partial_failure_disconnect_and_timeout_handling(monkeypatch):
    from openai import APITimeoutError

    tel_t, tel_repo, uuid = _stage5_repo_and_transport()
    monkeypatch.setenv("LLM_WALLET_BILLING_ENABLED", "true")
    monkeypatch.setenv("INFERXE_INTERNAL_SERVICE_SECRET", "stage5-secret")

    # 1. Partial output followed by mid-stream timeout -> interrupted + settles partial usage
    class PartialTimeoutAdapter(FakeAdapter):
        def __init__(self):
            super().__init__("groq")
            self.closed = False

        def chat_stream(self, **_):
            try:
                yield "delta", "half-answer"
                raise APITimeoutError(request=router.httpx.Request("POST", "https://x"))
            finally:
                self.closed = True

    monkeypatch.setitem(router._DEFAULT_ADAPTERS, "groq", PartialTimeoutAdapter())
    res_1 = str(uuid.uuid4())
    wtx_1 = str(uuid.uuid4())
    calls_1 = []

    def wt_1(m, p, b):
        calls_1.append((p, b))
        if p.startswith("/wallet/internal/balance/"):
            return 200, {"balance": 10.0, "available_balance": 10.0}
        if p == "/wallet/internal/reservations/reserve":
            return 200, {"reservation_id": res_1, "status": "held", "amount": b["amount"], "created": True}
        if p == "/wallet/internal/reservations/settle":
            return 200, {"reservation_id": res_1, "status": "settled", "transaction_id": wtx_1}
        raise AssertionError(p)

    lines = list(
        gw.stream(
            model="groq/openai/gpt-oss-20b",
            messages=MSGS,
            max_tokens=50,
            temperature=0.2,
            route="cheapest",
            record=lambda *a: None,
            user_id="u-partial-to",
            telemetry_repo=tel_repo,
            wallet_transport=wt_1,
        )
    )
    err_ev = json.loads(lines[-2][6:])
    assert err_ev["error"]["type"] == "timeout_error"
    assert [p for p, _ in calls_1] == [
        "/wallet/internal/balance/u-partial-to",
        "/wallet/internal/reservations/reserve",
        "/wallet/internal/reservations/settle",
    ]
    row_1 = next(iter(tel_t.rows.values()))
    assert row_1["status"] == "interrupted" and row_1["wallet_transaction_id"] == wtx_1 and row_1["output_tokens"] > 0

    # 2. Client disconnect after partial output closes upstream stream and settles known usage as interrupted
    upstream_closed = []

    class InfiniteAdapter(FakeAdapter):
        def chat_stream(self, **_):
            def _gen():
                try:
                    yield "delta", "hel"
                    yield "delta", "lo world"
                finally:
                    upstream_closed.append(True)

            return _gen()

    monkeypatch.setitem(router._DEFAULT_ADAPTERS, "groq", InfiniteAdapter("groq"))
    res_2 = str(uuid.uuid4())
    wtx_2 = str(uuid.uuid4())
    calls_2 = []

    def wt_2(m, p, b):
        calls_2.append(p)
        if p.startswith("/wallet/internal/balance/"):
            return 200, {"balance": 10.0, "available_balance": 10.0}
        if p == "/wallet/internal/reservations/reserve":
            return 200, {"reservation_id": res_2, "status": "held", "amount": b["amount"], "created": True}
        if p == "/wallet/internal/reservations/settle":
            return 200, {"reservation_id": res_2, "status": "settled", "transaction_id": wtx_2}
        raise AssertionError(p)

    ev_iter = gw.stream(
        model="groq/openai/gpt-oss-20b",
        messages=MSGS,
        max_tokens=50,
        temperature=0.2,
        route="cheapest",
        record=lambda *a: None,
        user_id="u-disc",
        telemetry_repo=tel_repo,
        wallet_transport=wt_2,
    )
    next(ev_iter)
    next(ev_iter)  # "hel" emitted
    ev_iter.close()
    assert upstream_closed == [True]
    assert "/wallet/internal/reservations/settle" in calls_2
    disc_rows = [r for r in tel_t.rows.values() if r["user_id"] == "u-disc"]
    assert len(disc_rows) == 1 and disc_rows[0]["status"] == "interrupted" and disc_rows[0]["wallet_transaction_id"] == wtx_2

    # 3. Pre-output timeout on all providers releases hold cleanly (no leak, 504)
    class PreTimeoutAdapter(FakeAdapter):
        def chat_stream(self, **_):
            if True:
                raise APITimeoutError(request=router.httpx.Request("POST", "https://x"))
            yield

    monkeypatch.setitem(router._DEFAULT_ADAPTERS, "groq", PreTimeoutAdapter("groq"))
    res_3 = str(uuid.uuid4())
    calls_3 = []

    def wt_3(m, p, b):
        calls_3.append(p)
        if p.startswith("/wallet/internal/balance/"):
            return 200, {"balance": 10.0, "available_balance": 10.0}
        if p == "/wallet/internal/reservations/reserve":
            return 200, {"reservation_id": res_3, "status": "held", "amount": b["amount"], "created": True}
        if p == "/wallet/internal/reservations/release":
            return 200, {"reservation_id": res_3, "status": "released", "released_amount": 0.01}
        raise AssertionError(p)

    with pytest.raises(gw.ChatGatewayError) as to_exc:
        gw.stream(
            model="groq/openai/gpt-oss-20b",
            messages=MSGS,
            max_tokens=50,
            temperature=0.2,
            route="cheapest",
            record=lambda *a: None,
            user_id="u-pre-to",
            telemetry_repo=tel_repo,
            wallet_transport=wt_3,
        )
    assert to_exc.value.status_code == 504
    assert calls_3 == [
        "/wallet/internal/balance/u-pre-to",
        "/wallet/internal/reservations/reserve",
        "/wallet/internal/reservations/release",
    ]


def test_stage5_stream_settle_503_preserves_hold_and_precheck_blocks_402_503(monkeypatch):
    called_stream = []

    class SpyAdapter(FakeAdapter):
        def chat_stream(self, **kw):
            called_stream.append(True)
            return super().chat_stream(**kw)

    monkeypatch.setenv("LLM_WALLET_BILLING_ENABLED", "true")
    monkeypatch.setenv("INFERXE_INTERNAL_SERVICE_SECRET", "stage5-secret")
    monkeypatch.setitem(router._DEFAULT_ADAPTERS, "groq", SpyAdapter("groq"))

    # 402 insufficient balance -> upstream never called
    with pytest.raises(gw.ChatGatewayError) as e402:
        gw.stream(
            model="groq/openai/gpt-oss-20b",
            messages=MSGS,
            max_tokens=50,
            temperature=0.2,
            route="cheapest",
            record=lambda *a: None,
            user_id="u-s-402",
            wallet_transport=lambda m, p, b: (200, {"balance": 5.0, "available_balance": 0.0}),
        )
    assert e402.value.status_code == 402
    assert called_stream == []

    # 503 unavailable wallet on precheck -> upstream never called
    with pytest.raises(gw.ChatGatewayError) as e503:
        gw.stream(
            model="groq/openai/gpt-oss-20b",
            messages=MSGS,
            max_tokens=50,
            temperature=0.2,
            route="cheapest",
            record=lambda *a: None,
            user_id="u-s-503",
            wallet_transport=lambda m, p, b: (_ for _ in ()).throw(ConnectionError("8002 down")),
        )
    assert e503.value.status_code == 503
    assert called_stream == []

    # Settlement returns 503 (e.g. migration 036 missing) -> fails closed, does NOT call release
    tel_t, tel_repo, uuid = _stage5_repo_and_transport()
    res_id = str(uuid.uuid4())
    seen = []

    def settle_503(m, p, b):
        seen.append(p)
        if p.startswith("/wallet/internal/balance/"):
            return 200, {"balance": 10.0, "available_balance": 10.0}
        if p == "/wallet/internal/reservations/reserve":
            return 200, {"reservation_id": res_id, "status": "held", "amount": b["amount"], "created": True}
        if p == "/wallet/internal/reservations/settle":
            return 503, {"detail": "migration 036 missing"}
        if p == "/wallet/internal/reservations/release":
            raise AssertionError("Must NOT release reservation when stream settlement fails closed")
        raise AssertionError(p)

    lines = list(
        gw.stream(
            model="groq/openai/gpt-oss-20b",
            messages=MSGS,
            max_tokens=50,
            temperature=0.2,
            route="cheapest",
            record=lambda *a: None,
            user_id="u-s-settle503",
            telemetry_repo=tel_repo,
            wallet_transport=settle_503,
        )
    )
    err_chunk = json.loads(lines[-2][6:])
    assert err_chunk["error"]["type"] == "billing_error"
    assert err_chunk["error"]["code"] == 503
    assert "/wallet/internal/reservations/release" not in seen
    row = next(iter(tel_t.rows.values()))
    assert row["reservation_id"] == res_id and row["wallet_transaction_id"] is None
