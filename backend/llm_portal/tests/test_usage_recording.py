"""LLM portal usage is recorded in inference_requests (one row per call, no message text). Mocked provider and a
fake telemetry repository: no network, no database."""
import os
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

os.environ.setdefault("NVIDIA_API_KEY", "nvapi-test-dummy-key-for-unit-testing")
BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import pytest
from fastapi.testclient import TestClient
from openai import APITimeoutError

from llm_portal import router as portal_router
from llm_portal.auth import require_user
from llm_portal.main import app
from llm_portal.provider import reset_provider

ENV = {"NVIDIA_MODEL": "org/fast", "NVIDIA_ALLOWED_MODELS": "org/coder", "LLM_PORTAL_MODEL_FAST": "org/fast",
       "LLM_PORTAL_MODEL_CODE": "org/coder", "LLM_PORTAL_MODEL_REASONING": "org/fast"}
SECRET_TEXT = "my private prompt 12345"


class Repo:
    def __init__(self, fail=False):
        self.rows, self.fail = [], fail

    def record_inference_request(self, **kw):
        if self.fail:
            raise RuntimeError("database down")
        self.rows.append(kw)


@pytest.fixture
def setup():
    repo, fake = Repo(), MagicMock()
    fake.chat.side_effect = lambda messages, **kw: {"provider": "nvidia", "model": kw["model"], "content": "ok",
                                                     "usage": {"prompt_tokens": 7, "completion_tokens": 3}}
    reset_provider(fake)
    portal_router.reset_budget()
    portal_router.set_telemetry_repository(repo)
    app.dependency_overrides[require_user] = lambda: "portal-user-1"
    try:
        with patch.dict(os.environ, ENV), TestClient(app, raise_server_exceptions=False) as client:
            yield client, repo, fake
    finally:
        app.dependency_overrides.pop(require_user, None)
        portal_router.set_telemetry_repository(None)
        reset_provider(None)
        portal_router.reset_budget()


def test_answered_call_is_recorded_for_the_signed_in_user_without_message_text(setup):
    client, repo, _ = setup
    res = client.post("/api/llm/chat", json={"messages": [{"role": "user", "content": SECRET_TEXT}]})
    assert res.status_code == 200
    (row,) = repo.rows
    assert (row["user_id"], row["status"], row["input_tokens"], row["output_tokens"], row["provider_name"]) == ("portal-user-1", "success", 7, 3, "nvidia")
    assert row["attempt_no"] == 1 and row["route"] == res.json()["route"] and row["currency"] == "INR"
    assert SECRET_TEXT not in repr(row)


def test_failed_call_is_recorded_as_failed_and_the_error_is_unchanged(setup):
    client, repo, fake = setup
    fake.chat.side_effect = APITimeoutError(request=MagicMock())
    res = client.post("/api/llm/chat", json={"messages": [{"role": "user", "content": "hi"}], "model": "org/coder"})
    assert res.status_code == 504
    (row,) = repo.rows
    assert (row["status"], row["input_tokens"], row["error_message"], row["requested_model"]) == ("failed", 0, "Upstream error: APITimeoutError", "org/coder")


def test_a_telemetry_failure_never_fails_the_chat(setup):
    client, _, _ = setup
    portal_router.set_telemetry_repository(Repo(fail=True))
    assert client.post("/api/llm/chat", json={"messages": [{"role": "user", "content": "hi"}]}).status_code == 200


def test_demo_replies_are_not_recorded(setup):
    client, repo, fake = setup
    fake.chat.side_effect = lambda messages, **kw: {"provider": "demo", "model": kw["model"], "content": "demo", "usage": {}}
    assert client.post("/api/llm/chat", json={"messages": [{"role": "user", "content": "hi"}]}).status_code == 200
    assert repo.rows == []
