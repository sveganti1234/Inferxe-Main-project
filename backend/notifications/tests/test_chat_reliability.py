"""
Chat reliability (Phase 8) through the real routes in notifications/main.py, with the fixtures of test_rag_security
(signed test tokens, fake Supabase, in-memory persistence, ephemeral store):

  * a retried message (same client request_id) is answered from the first attempt, never processed or stored twice,
    and a request id never returns another caller's answer;
  * signed-in history persistence stays mandatory: a failed save is an error (and is not cached, so a retry runs
    again), while a guest's failed save does not cost the answer;
  * GET /api/chat/health reports readiness without secrets.
"""
import secrets

import pytest

from backend.notifications import main
from backend.notifications.tests.test_rag_security import (  # noqa: F401  (fixtures)
    ALICE, BOB, ORG_A, bearer, cognito_token, collection, env)
from backend.rag import server
from backend.rag import session_token as sessions

pytestmark = pytest.mark.skipif(not main.RAG_MOUNTED, reason="RAG routes not mounted in this environment")
RID = "0f8b2c1e-7a4d-4e1b-9c3a-5d6e7f8a9b0c"


@pytest.fixture
def chat(env, collection, monkeypatch):
    monkeypatch.setenv(sessions.SECRET_ENV, secrets.token_urlsafe(48))
    monkeypatch.setattr(server, "_replay_cache", server.OrderedDict())
    return env


def send(env, who=None, **body):
    headers = bearer(cognito_token(who)) if who else {}
    if who:
        body.setdefault("user_role", "customer")
        body.setdefault("current_path", "/dashboard")
    return env["client"].post("/api/chat", headers=headers, json={"message": "hi", **body})


# ── Retry safety ────────────────────────────────────────────────────────────────────────────────────────────────

def test_retry_with_the_same_request_id_is_answered_once(chat):
    first = send(chat, request_id=RID)
    again = send(chat, request_id=RID)
    assert first.status_code == again.status_code == 200
    assert again.json() == first.json()          # same answer, same session
    assert len(chat["saved"]) == 1               # stored once


def test_signed_in_retry_is_stored_once(chat):
    first = send(chat, who=ALICE, request_id=RID)
    again = send(chat, who=ALICE, request_id=RID)
    assert again.json() == first.json() and len(chat["saved"]) == 1
    assert chat["saved"][0]["user_id"] == ALICE


def test_a_request_id_never_returns_another_callers_answer(chat):
    alice = send(chat, who=ALICE, request_id=RID).json()
    bob = send(chat, who=BOB, request_id=RID).json()
    guest = send(chat, request_id=RID).json()
    assert len({alice["session_id"], bob["session_id"], guest["session_id"]}) == 3
    assert [r["user_id"] for r in chat["saved"]] == [ALICE, "sub-bob-org-b", None]


def test_different_or_malformed_request_ids_are_processed_normally(chat):
    send(chat, request_id=RID)
    send(chat, request_id=RID.replace("0f", "1f"))
    for bad in ("short", "has space in it here", "x" * 65, "../../etc"):
        res = send(chat, request_id=bad)
        assert res.status_code in (200, 422)
    assert len(chat["saved"]) >= 3  # none of these were treated as replays of each other


def test_replays_expire(chat, monkeypatch):
    send(chat, request_id=RID)
    monkeypatch.setattr(server, "REPLAY_TTL_SECONDS", 0)
    send(chat, request_id=RID)
    assert len(chat["saved"]) == 2


# ── Persistence failures ───────────────────────────────────────────────────────────────────────────────────────

def test_guest_answer_survives_a_failed_history_save(chat, monkeypatch):
    monkeypatch.setattr(server, "save_chat_history", lambda **kw: {"saved": False, "error": "insert failed"})
    res = send(chat)
    assert res.status_code == 200 and res.json()["response"]


@pytest.mark.parametrize("save_result, status, phrase", [
    ({"saved": False, "error": "insert failed"}, 500, "persist chat history"),
    ({"saved": False, "unavailable": True, "error": "not configured"}, 503, "storage is unavailable"),
])
def test_signed_in_history_persistence_stays_mandatory(chat, monkeypatch, save_result, status, phrase):
    monkeypatch.setattr(server, "save_chat_history", lambda **kw: save_result)
    res = send(chat, who=ALICE, request_id=RID)
    assert res.status_code == status and phrase in res.json()["detail"]
    assert "insert failed" not in res.text and "not configured" not in res.text  # cause logged, not returned
    # a failed save is not cached: the retry is processed (and saved) once storage is back
    saved = []
    monkeypatch.setattr(server, "save_chat_history", lambda **kw: saved.append(kw) or {"saved": True})
    assert send(chat, who=ALICE, request_id=RID).status_code == 200 and len(saved) == 1


def test_identity_lookup_without_database_is_503(chat, monkeypatch):
    monkeypatch.setattr(main, "get_supabase_client", lambda: None)
    res = send(chat, who=ALICE)
    assert res.status_code == 503


# ── Readiness ──────────────────────────────────────────────────────────────────────────────────────────────────

def test_chat_health_reports_readiness_without_secrets(chat, monkeypatch):
    monkeypatch.setattr(server, "ollama_urlopen", lambda *a, **k: (_ for _ in ()).throw(OSError("down")))
    res = chat["client"].get("/api/chat/health")
    assert res.status_code == 200
    body = res.json()
    assert set(body) == {"status", "knowledge_base", "answer_mode", "store_vectors", "store_error",
                         "embedding_service_reachable", "embedding_model_loaded", "session_continuity"}
    assert body["embedding_service_reachable"] is False and body["status"] == "degraded"
    assert body["session_continuity"] is True
    assert sessions.SECRET_ENV.lower() not in res.text.lower() and len(res.text) < 400


def test_chat_health_with_a_broken_store(chat, monkeypatch):
    monkeypatch.setattr(server, "get_chroma_collection", lambda: (_ for _ in ()).throw(RuntimeError("no store")))
    body = chat["client"].get("/api/chat/health").json()
    assert body["status"] == "degraded" and body["store_vectors"] is None and body["store_error"] == "RuntimeError"
