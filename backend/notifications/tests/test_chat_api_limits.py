"""
Chat API hardening: the 64 KB request-body limit (enforced before JSON parsing) and server-issued session ids
(client-supplied session_id is ignored until signed session tokens exist).

Through the real POST /api/chat route (notifications/main.py) with the fixtures of test_rag_security: signed test
tokens, a fake Supabase, persistence captured in memory, an ephemeral vector store. Nothing reaches Supabase.
"""
import asyncio
import json
import re

import pytest
from fastapi.testclient import TestClient

from backend.notifications import main
from backend.notifications.tests.test_rag_security import (  # noqa: F401  (fixtures)
    ALICE, BOB, ORG_A, bearer, cognito_token, collection, env)
from backend.rag import server
from backend.rag.body_limit import CHAT_MAX_BODY_BYTES, BodySizeLimit

pytestmark = pytest.mark.skipif(not main.RAG_MOUNTED, reason="RAG routes not mounted in this environment")
SESSION_RE = re.compile(r"^sess_[0-9a-f]{32}$")


def body_of_size(size, **fields):
    """A valid JSON chat body of exactly `size` bytes (padded with trailing whitespace, which JSON allows)."""
    raw = json.dumps({"message": "hi", **fields}).encode()
    assert len(raw) <= size
    return raw + b" " * (size - len(raw))


def post_raw(client, raw, **headers):
    return client.post("/api/chat", content=raw, headers={"Content-Type": "application/json", **headers})


@pytest.fixture
def chat_env(env, collection):
    return env


# ── Request-body limit ──────────────────────────────────────────────────────────────────────────────────────────

def test_normal_widget_request_is_accepted(chat_env):
    history = [{"role": "user" if i % 2 == 0 else "assistant", "content": "x" * 1500} for i in range(4)]
    res = chat_env["client"].post("/api/chat", json={"message": "hi", "conversation_history": history})
    assert res.status_code == 200, res.text


def test_boundary_exactly_at_the_limit_is_accepted(chat_env):
    assert post_raw(chat_env["client"], body_of_size(CHAT_MAX_BODY_BYTES)).status_code == 200


def test_one_byte_over_the_limit_is_413_before_the_chat_runs(chat_env):
    res = post_raw(chat_env["client"], body_of_size(CHAT_MAX_BODY_BYTES + 1))
    assert res.status_code == 413 and "64 KB" in res.json()["detail"]
    assert chat_env["saved"] == [] and chat_env["prompts"] == []


def test_large_body_is_413(chat_env):
    history = [{"role": "assistant", "content": "for more than one " * 50_000}]
    res = chat_env["client"].post("/api/chat", json={"message": "NVL", "conversation_history": history})
    assert res.status_code == 413 and chat_env["saved"] == []


def test_chunked_body_without_content_length_is_counted(chat_env):
    def stream(*parts, padding=0):  # a generator body: sent chunked, with no Content-Length
        yield from parts
        for _ in range(padding // 4096):
            yield b" " * 4096
    headers = {"Content-Type": "application/json"}
    small = chat_env["client"].post("/api/chat", content=stream(b'{"message": "hi"}'), headers=headers)
    assert small.status_code == 200
    saved_before = len(chat_env["saved"])
    big = chat_env["client"].post("/api/chat", content=stream(b'{"message": "hi"}', padding=CHAT_MAX_BODY_BYTES + 8192),
                                  headers=headers)
    assert big.status_code == 413 and len(chat_env["saved"]) == saved_before


def test_malformed_json_under_the_limit_is_422_not_500(chat_env):
    for raw in (b'{"message": ', b"not json", b'{"message": 5}', b"[]", b""):
        res = post_raw(chat_env["client"], raw)
        assert res.status_code == 422, (raw, res.status_code, res.text)
    assert chat_env["saved"] == []


def test_413_keeps_cors_headers_for_allowed_origins(chat_env):
    res = post_raw(chat_env["client"], body_of_size(CHAT_MAX_BODY_BYTES + 1), Origin="http://localhost:5173")
    assert res.status_code == 413
    assert res.headers.get("access-control-allow-origin") == "http://localhost:5173"


def test_other_routes_are_not_limited(chat_env):
    """Only POST /api/chat: document uploads keep their own limits and auth (401 here, not 413)."""
    res = chat_env["client"].post("/api/documents/upload", json={"filename": "a.txt", "content": "x" * 100_000})
    assert res.status_code in (401, 403), res.status_code
    assert chat_env["client"].get("/api/chat/history").status_code != 413


def test_standalone_rag_app_has_the_same_limit(chat_env):
    client = TestClient(server.app, raise_server_exceptions=False)
    assert post_raw(client, body_of_size(CHAT_MAX_BODY_BYTES + 1)).status_code == 413


def _asgi(declared, chunks_):
    """Runs the middleware alone with a hand-made request; returns (status, app_was_called, body_seen_by_app)."""
    seen = {}

    async def app(scope, receive, send):
        msg = await receive()
        seen["body"] = msg["body"]
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    messages = [{"type": "http.request", "body": c, "more_body": i < len(chunks_) - 1} for i, c in enumerate(chunks_)]
    sent = []

    async def receive():
        return messages.pop(0) if messages else {"type": "http.disconnect"}

    async def send(message):
        sent.append(message)

    headers = [] if declared is None else [(b"content-length", declared)]
    scope = {"type": "http", "path": "/api/chat", "method": "POST", "headers": headers}
    asyncio.run(BodySizeLimit(app, max_bytes=100)(scope, receive, send))
    return sent[0]["status"], "body" in seen, seen.get("body")


def test_understated_content_length_is_still_counted():
    assert _asgi(b"10", [b"x" * 60, b"x" * 60])[:2] == (413, False)


def test_invalid_content_length_is_400():
    assert _asgi(b"abc", [b"{}"])[:2] == (400, False)


def test_accepted_body_reaches_the_app_unchanged():
    assert _asgi(b"40", [b"a" * 20, b"b" * 20]) == (200, True, b"a" * 20 + b"b" * 20)


# ── Session ids: server-issued only ─────────────────────────────────────────────────────────────────────────────

def _alice(client, **body):
    return client.post("/api/chat", headers=bearer(cognito_token(ALICE)),
                       json={"message": "hi", "user_role": "customer", "current_path": "/dashboard", **body})


def test_server_issues_well_formed_session_ids(chat_env):
    ids = {chat_env["client"].post("/api/chat", json={"message": "hi"}).json()["session_id"] for _ in range(3)}
    assert len(ids) == 3 and all(SESSION_RE.match(i) for i in ids)


@pytest.mark.parametrize("forged", [
    "sess_" + "a" * 32,                      # well formed, but not the caller's
    "sess_" + "f" * 10_000,                  # oversized
    "../../chat_history?user_id=x", "sess_ABC", "", " ", "sess_" + "0" * 31 + "' OR 1=1 --",
])
def test_client_supplied_session_id_is_ignored(chat_env, forged):
    res = chat_env["client"].post("/api/chat", json={"message": "hi", "session_id": forged})
    assert res.status_code == 200
    issued = res.json()["session_id"]
    assert issued != forged and SESSION_RE.match(issued)
    assert chat_env["saved"][-1]["session_id"] == issued


@pytest.mark.parametrize("bad_type", [123, {"id": "sess_x"}, ["sess_x"]])
def test_session_id_of_the_wrong_type_is_422_not_500(chat_env, bad_type):
    res = chat_env["client"].post("/api/chat", json={"message": "hi", "session_id": bad_type})
    assert res.status_code == 422 and chat_env["saved"] == []


def test_cross_user_session_id_cannot_join_another_users_session(chat_env):
    """Alice (and a guest) send Bob's real session id: their turns are stored under new ids, as themselves."""
    bob = chat_env["client"].post("/api/chat", headers=bearer(cognito_token(BOB)),
                                  json={"message": "hi", "user_role": "customer", "current_path": "/dashboard"})
    bob_session = bob.json()["session_id"]
    alice = _alice(chat_env["client"], session_id=bob_session)
    guest = chat_env["client"].post("/api/chat", json={"message": "hi", "session_id": bob_session})
    assert alice.status_code == guest.status_code == 200
    rows = {r["session_id"]: r for r in chat_env["saved"]}
    assert [r["user_id"] for r in chat_env["saved"] if r["session_id"] == bob_session] == ["sub-bob-org-b"]
    assert rows[alice.json()["session_id"]]["user_id"] == ALICE and rows[alice.json()["session_id"]]["organization_id"] == ORG_A
    assert rows[guest.json()["session_id"]]["user_id"] is None


def test_user_and_organization_checks_are_unchanged(chat_env):
    from backend.notifications.tests.test_rag_security import ORG_B
    assert chat_env["client"].post("/api/chat", json={"message": "hi", "user_id": BOB}).status_code == 401
    assert _alice(chat_env["client"], organization_id=ORG_B).status_code == 403
    assert chat_env["client"].post("/api/chat", json={"message": "hi", "user_role": "customer",
                                                     "current_path": "/dashboard"}).status_code == 401
