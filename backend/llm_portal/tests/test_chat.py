"""LLM portal: prompt-based model routing, the signed-in chat endpoints, auth and the per-minute budget.
No network: the provider is mocked and the Cognito check is replaced (or exercised without a pool).

Run via:
  python -m pytest backend/llm_portal/tests/test_chat.py -v --tb=short
"""

import os
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

os.environ["NVIDIA_API_KEY"] = "nvapi-test-dummy-key-for-unit-testing"

BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import pytest
from fastapi.testclient import TestClient
from fastapi import HTTPException
from openai import APITimeoutError

from llm_portal.auth import require_user, verify_token
from llm_portal.main import app
from llm_portal.model_router import choose_model, classify_prompt, route_models
from llm_portal.provider import reset_provider
from llm_portal.router import reset_budget
from llm_portal.throttle import MinuteBudget

ROUTER_ENV = {
    "NVIDIA_MODEL": "org/fast",
    "NVIDIA_ALLOWED_MODELS": "org/coder, org/thinker",
    "LLM_PORTAL_MODEL_FAST": "org/fast",
    "LLM_PORTAL_MODEL_CODE": "org/coder",
    "LLM_PORTAL_MODEL_REASONING": "org/thinker",
}
BODY = {"messages": [{"role": "user", "content": "hi"}]}


@pytest.mark.parametrize("prompt, route", [
    ("hi there", "fast"),
    ("What is the capital of France?", "fast"),
    ("What is the function of the liver?", "fast"),
    ("Fix this bug in my Python script", "code"),
    ("Traceback (most recent call last):\n  File \"app.py\"", "code"),
    ("def add(a, b):\n    return a + b", "code"),
    ("```js\nconst x = 1\n```", "code"),
    ("Explain why the sky is blue step by step", "reasoning"),
    ("What is 37 * 41?", "reasoning"),
    ("Compare TCP and UDP", "reasoning"),
    ("tell me a story " * 50, "reasoning"),
])
def test_classify_prompt(prompt, route):
    assert classify_prompt(prompt) == route


def test_routes_map_to_operator_models():
    with patch.dict(os.environ, ROUTER_ENV):
        assert choose_model("hello") == ("fast", "org/fast")
        assert choose_model("write a python function") == ("code", "org/coder")
        assert choose_model("solve 2 + 2") == ("reasoning", "org/thinker")


def test_route_outside_allowed_list_uses_default():
    env = {**ROUTER_ENV, "LLM_PORTAL_MODEL_CODE": "evil/arbitrary-model"}
    with patch.dict(os.environ, env):
        default, mapping = route_models()
        assert mapping["code"] == default == "org/fast"


def test_unset_routes_use_default():
    with patch.dict(os.environ, {"NVIDIA_MODEL": "org/only", "NVIDIA_ALLOWED_MODELS": ""}):
        for name in ("LLM_PORTAL_MODEL_FAST", "LLM_PORTAL_MODEL_CODE", "LLM_PORTAL_MODEL_REASONING"):
            os.environ.pop(name, None)
        _, mapping = route_models()
        assert set(mapping.values()) == {"org/only"}


@pytest.fixture
def provider():
    fake = MagicMock()
    fake.chat.side_effect = lambda messages, **kw: {
        "provider": "nvidia", "model": kw["model"], "content": f"reply from {kw['model']}",
        "usage": {"prompt_tokens": 7, "completion_tokens": 3},
    }
    reset_provider(fake)
    reset_budget()
    yield fake
    reset_provider(None)
    reset_budget()


@pytest.fixture
def client():
    # A signed-in customer: the Cognito check is replaced here; the auth tests below use the real one.
    app.dependency_overrides[require_user] = lambda: "test-customer"
    try:
        with patch.dict(os.environ, ROUTER_ENV):
            with TestClient(app, raise_server_exceptions=False) as c:
                yield c
    finally:
        app.dependency_overrides.pop(require_user, None)


def test_anonymous_request_is_rejected(provider):
    with patch.dict(os.environ, ROUTER_ENV):
        with TestClient(app, raise_server_exceptions=False) as c:
            post = c.post("/api/llm/chat", json=BODY)
            models = c.get("/api/llm/chat/models")
            malformed = c.post("/api/llm/chat", json=BODY, headers={"Authorization": "Token abc"})
    assert post.status_code == models.status_code == malformed.status_code == 401
    provider.chat.assert_not_called()


def test_token_is_refused_when_sign_in_is_not_configured():
    with patch.dict(os.environ, {"COGNITO_USER_POOL_ID": "", "COGNITO_CLIENT_ID": "", "VITE_COGNITO_USER_POOL_ID": "",
                                 "VITE_COGNITO_CLIENT_ID": ""}):
        with patch("llm_portal.auth._frontend_env", return_value={}):
            with pytest.raises(HTTPException) as err:
                verify_token("a.b.c")
    assert err.value.status_code == 503


def test_health_needs_no_sign_in():
    with TestClient(app) as c:
        res = c.get("/api/llm/health")
    assert res.status_code == 200
    assert res.json()["service"] == "inferxe-llm-portal-api"


def test_chat_switches_models_per_turn(client, provider):
    first = client.post("/api/llm/chat", json={"messages": [{"role": "user", "content": "hello"}]})
    assert first.status_code == 200, first.text
    assert first.json()["model"] == "org/fast"
    assert first.json()["route"] == "fast"

    history = [
        {"role": "user", "content": "hello"},
        {"role": "assistant", "content": first.json()["reply"]},
        {"role": "user", "content": "Now write a Python function that reverses a list"},
    ]
    second = client.post("/api/llm/chat", json={"messages": history})
    assert second.status_code == 200, second.text
    body = second.json()
    assert body["model"] == "org/coder"
    assert body["route"] == "code"
    assert body["usage"] == {"prompt_tokens": 7, "completion_tokens": 3, "total_tokens": 10}
    sent = provider.chat.call_args.args[0]
    assert [m["role"] for m in sent] == ["user", "assistant", "user"]


def test_last_message_must_be_user(client, provider):
    res = client.post("/api/llm/chat", json={"messages": [{"role": "assistant", "content": "hi"}]})
    assert res.status_code == 422
    provider.chat.assert_not_called()


def test_max_tokens_is_capped(client, provider):
    res = client.post("/api/llm/chat", json={**BODY, "max_tokens": 5000})
    assert res.status_code == 422
    provider.chat.assert_not_called()


def test_conversation_size_is_capped(client, provider):
    res = client.post("/api/llm/chat", json={"messages": [{"role": "user", "content": "x" * 4000}] * 5})
    assert res.status_code == 422
    provider.chat.assert_not_called()


def test_per_minute_budget(client, provider):
    with patch.dict(os.environ, {"LLM_PORTAL_PER_MINUTE": "2"}):
        codes = [client.post("/api/llm/chat", json=BODY).status_code for _ in range(3)]
    assert codes == [200, 200, 429]
    assert provider.chat.call_count == 2


def test_disabled(client, provider):
    with patch.dict(os.environ, {"LLM_PORTAL_ENABLED": "false"}):
        res = client.post("/api/llm/chat", json=BODY)
        models = client.get("/api/llm/chat/models").json()
    assert res.status_code == 503
    assert models["enabled"] is False
    provider.chat.assert_not_called()


def test_upstream_timeout_is_504(client, provider):
    provider.chat.side_effect = APITimeoutError(request=MagicMock())
    assert client.post("/api/llm/chat", json=BODY).status_code == 504


def test_no_provider_configured_is_503(client):
    reset_provider(None)
    with patch.dict(os.environ, {"NVIDIA_API_KEY": "", "LLM_PORTAL_DEMO_MODE": "false"}):
        res = client.post("/api/llm/chat", json=BODY)
        models = client.get("/api/llm/chat/models").json()
    assert res.status_code == 503
    assert models["enabled"] is False


def test_demo_mode_is_labelled_and_calls_no_model(client):
    reset_provider(None)
    with patch.dict(os.environ, {"NVIDIA_API_KEY": "", "LLM_PORTAL_DEMO_MODE": "true"}):
        res = client.post("/api/llm/chat", json=BODY)
        models = client.get("/api/llm/chat/models").json()
    reset_provider(None)
    assert res.status_code == 200
    assert res.json()["provider"] == "demo"
    assert res.json()["reply"].startswith("[Demo mode]")
    assert models["demo"] is True and models["enabled"] is True


def test_models_endpoint_lists_routes(client, provider):
    body = client.get("/api/llm/chat/models").json()
    assert body["enabled"] is True
    assert body["routes"] == {"fast": "org/fast", "code": "org/coder", "reasoning": "org/thinker"}


def test_minute_budget_window():
    now = [0.0]
    budget = MinuteBudget(clock=lambda: now[0])
    assert [budget.acquire(2) for _ in range(2)] == [None, None]
    assert budget.acquire(2) is not None
    now[0] = 61.0
    assert budget.acquire(2) is None


def test_marketplace_lists_allowed_models_default_first(client, provider):
    assert client.get("/api/llm/chat/models").json()["models"] == ["org/fast", "org/coder", "org/thinker"]


def test_chat_pinned_to_selected_model(client, provider):
    res = client.post("/api/llm/chat", json={**BODY, "model": "org/thinker"})
    assert res.status_code == 200, res.text
    assert res.json()["model"] == "org/thinker"
    assert res.json()["route"] == "selected"
    assert provider.chat.call_args.kwargs["model"] == "org/thinker"


def test_chat_refuses_model_outside_allowed_list(client, provider):
    res = client.post("/api/llm/chat", json={**BODY, "model": "evil/arbitrary-model"})
    assert res.status_code == 422
    provider.chat.assert_not_called()


def test_ollama_mode_is_enabled_and_calls_ollama(client):
    reset_provider(None)
    fake_resp = MagicMock()
    fake_resp.json.return_value = {
        "model": "qwen2.5:1.5b",
        "message": {"role": "assistant", "content": "Hello from local Ollama."},
        "prompt_eval_count": 9,
        "eval_count": 5,
    }
    fake_resp.raise_for_status.return_value = None

    with patch.dict(
        os.environ,
        {
            "NVIDIA_API_KEY": "",
            "LLM_PORTAL_DEMO_MODE": "true",
            "LLM_PORTAL_OLLAMA_ENABLED": "true",
            "LLM_PORTAL_OLLAMA_MODEL": "qwen2.5:1.5b",
            "LLM_PORTAL_OLLAMA_ALLOWED_MODELS": "llama3.2:3b",
        },
    ):
        with patch("llm_portal.provider.httpx.Client.post", return_value=fake_resp) as mock_post:
            res = client.post("/api/llm/chat", json=BODY)
            models = client.get("/api/llm/chat/models").json()
    reset_provider(None)
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["provider"] == "ollama"
    assert body["model"] == "qwen2.5:1.5b"
    assert body["reply"] == "Hello from local Ollama."
    assert body["usage"] == {"prompt_tokens": 9, "completion_tokens": 5, "total_tokens": 14}
    assert models["enabled"] is True and models["demo"] is False
    assert models["default_model"] == "qwen2.5:1.5b"
    assert "llama3.2:3b" in models["models"]
    mock_post.assert_called_once()


def test_ollama_unreachable_returns_502(client):
    import httpx

    reset_provider(None)
    with patch.dict(
        os.environ,
        {
            "NVIDIA_API_KEY": "",
            "LLM_PORTAL_OLLAMA_ENABLED": "true",
            "LLM_PORTAL_OLLAMA_MODEL": "qwen2.5:1.5b",
        },
    ):
        with patch("llm_portal.provider.httpx.Client.post", side_effect=httpx.ConnectError("connection refused")):
            res = client.post("/api/llm/chat", json=BODY)
    reset_provider(None)
    assert res.status_code == 502


def test_customer_rate_limit_applies_before_the_model_is_called(client, provider):
    from inference import user_limits
    user_limits.reset_rate_limits()
    with patch.object(user_limits, "_fetch_limit", return_value=1):
        body = {"messages": [{"role": "user", "content": "hi"}]}
        assert [client.post("/api/llm/chat", json=body).status_code for _ in range(2)] == [200, 429]
    user_limits.reset_rate_limits()
