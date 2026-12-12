"""
Signed chat session continuity (backend/rag/session_token.py) through the real routes: POST /api/chat and
GET /api/chat/history in notifications/main.py, with signed test Cognito tokens and a fake Supabase (fixtures of
test_rag_security). Chat history is kept in memory and read back through the same user/organization/session
filters Supabase applies; nothing reaches the shared database.

The signing secret is a random per-test value set in the environment (never a product default).
"""
import base64
import json
import secrets
import types

import pytest

from backend.notifications import main
from backend.notifications.tests.test_rag_security import (  # noqa: F401  (fixtures)
    ALICE, BOB, CAROL, ORG_A, ORG_B, bearer, cognito_token, collection, env)
from backend.rag import server
from backend.rag import session_token as sessions

pytestmark = pytest.mark.skipif(not main.RAG_MOUNTED, reason="RAG routes not mounted in this environment")


@pytest.fixture
def secret(monkeypatch):
    value = secrets.token_urlsafe(48)
    monkeypatch.setenv(sessions.SECRET_ENV, value)
    monkeypatch.delenv(sessions.PREVIOUS_SECRET_ENV, raising=False)
    return value


@pytest.fixture
def chat(env, collection, secret, monkeypatch):
    """History reads filter the in-memory saved rows exactly as supabase_client.get_chat_history filters."""
    def get_chat_history(session_id=None, user_id=None, organization_id=None, limit=50):
        rows = [r for r in env["saved"]
                if (not session_id or r["session_id"] == session_id) and (not user_id or r["user_id"] == user_id)
                and (not organization_id or r["organization_id"] == organization_id)]
        return rows[-limit:]
    monkeypatch.setattr(server, "get_chat_history", get_chat_history)
    return env


def send(env, message="hi", who=None, session=None, **body):
    headers = bearer(cognito_token(who)) if who else {}
    if who:
        body.setdefault("user_role", "customer")
        body.setdefault("current_path", "/dashboard")
    if session:
        body.update(session_id=session["session_id"], session_token=session["session_token"])
    res = env["client"].post("/api/chat", headers=headers, json={"message": message, **body})
    assert res.status_code == 200, res.text
    return res.json()


def history(env, session_id=None, token=None, who=None, **params):
    headers = {**(bearer(cognito_token(who)) if who else {}), **({"X-Chat-Session-Token": token} if token else {})}
    return env["client"].get("/api/chat/history", params={**({"session_id": session_id} if session_id else {}), **params},
                             headers=headers)


def at(monkeypatch, seconds):
    monkeypatch.setattr(sessions, "time", types.SimpleNamespace(time=lambda: seconds))


# ── 1, 2: one session across messages ───────────────────────────────────────────────────────────────────────────

def test_1_guest_keeps_one_session(chat):
    first = send(chat)
    second = send(chat, session=first)
    third = send(chat, session=second)
    assert first["session_id"] == second["session_id"] == third["session_id"]
    assert first["session_token"] and first["session_expires_at"]
    assert {r["session_id"] for r in chat["saved"]} == {first["session_id"]}
    assert all(r["user_id"] is None for r in chat["saved"])


def test_2_customer_keeps_one_session(chat):
    first = send(chat, who=ALICE)
    second = send(chat, who=ALICE, session=first)
    assert first["session_id"] == second["session_id"]
    assert all((r["user_id"], r["organization_id"]) == (ALICE, ORG_A) for r in chat["saved"])


# ── 3, 4, 5: identity and organization changes start a new session ─────────────────────────────────────────────

def test_3_guest_who_signs_in_gets_a_new_session(chat):
    guest = send(chat)
    alice = send(chat, who=ALICE, session=guest)
    assert alice["session_id"] != guest["session_id"]
    rows = {r["session_id"]: r for r in chat["saved"]}
    assert rows[guest["session_id"]]["user_id"] is None and rows[alice["session_id"]]["user_id"] == ALICE


def test_4_switching_accounts_never_continues_the_other_users_session(chat):
    alice = send(chat, who=ALICE)
    bob = send(chat, who=BOB, session=alice)
    assert bob["session_id"] != alice["session_id"]
    assert [r["user_id"] for r in chat["saved"] if r["session_id"] == alice["session_id"]] == [ALICE]


def test_5_organization_change_starts_a_new_session(chat):
    first = send(chat, who=ALICE)
    profile = next(p for p in chat["db"].tables["profiles"] if p["user_id"] == ALICE)
    profile["organization_id"] = ORG_B
    moved = send(chat, who=ALICE, session=first)
    assert moved["session_id"] != first["session_id"]
    assert [(r["session_id"] == first["session_id"], r["organization_id"]) for r in chat["saved"]] == \
        [(True, ORG_A), (False, ORG_B)]


# ── 6, 7, 8: expired, forged, mismatched ────────────────────────────────────────────────────────────────────────

def test_6_expired_token_starts_a_new_session(chat, monkeypatch):
    at(monkeypatch, 1_900_000_000)
    first = send(chat)
    at(monkeypatch, 1_900_000_000 + sessions.SESSION_TTL_SECONDS - 1)
    assert send(chat, session=first)["session_id"] == first["session_id"]  # still valid one second before
    at(monkeypatch, 1_900_000_000 + sessions.SESSION_TTL_SECONDS)
    assert send(chat, session=first)["session_id"] != first["session_id"]


def _forge(token, **changes):
    body, sig = token.split(".")
    payload = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
    payload.update(changes)
    new_body = base64.urlsafe_b64encode(json.dumps(payload).encode()).rstrip(b"=").decode()
    return f"{new_body}.{sig}"


@pytest.mark.parametrize("mangle", [
    lambda t: _forge(t, sub="user:" + ALICE),           # claims another subject, old signature
    lambda t: _forge(t, exp=4_000_000_000),             # extends its own expiry
    lambda t: t[:-4] + ("AAAA" if not t.endswith("AAAA") else "BBBB"),  # bad signature
    lambda t: "garbage", lambda t: "a.b.c", lambda t: "." , lambda t: "x" * 1024, lambda t: t + "=",
    lambda t: base64.urlsafe_b64encode(b"[1,2]").decode() + "." + t.split(".")[1],
])
def test_7_forged_tokens_start_a_new_session(chat, mangle):
    first = send(chat)
    forged = {"session_id": first["session_id"], "session_token": mangle(first["session_token"])}
    assert send(chat, session=forged)["session_id"] != first["session_id"]


def test_7b_token_signed_with_another_secret_is_rejected(chat, monkeypatch):
    first = send(chat)
    monkeypatch.setenv(sessions.SECRET_ENV, secrets.token_urlsafe(48))
    assert send(chat, session=first)["session_id"] != first["session_id"]


def test_8_wrong_session_id_for_the_token(chat):
    a, b = send(chat), send(chat)
    mixed = {"session_id": b["session_id"], "session_token": a["session_token"]}
    result = send(chat, session=mixed)
    assert result["session_id"] not in (a["session_id"], b["session_id"])


# ── 9, 10: history endpoint ─────────────────────────────────────────────────────────────────────────────────────

def test_9_another_users_session_cannot_be_continued_or_read(chat):
    bob = send(chat, who=BOB)
    bob = send(chat, who=BOB, session=bob, message="hello")
    # Alice presents Bob's id and token: new session for her, Bob's untouched
    assert send(chat, who=ALICE, session=bob)["session_id"] != bob["session_id"]
    # Alice reads Bob's session id: her own user/org filter applies, so nothing of Bob's
    res = history(chat, session_id=bob["session_id"], who=ALICE)
    assert res.status_code == 200 and res.json()["history"] == []
    # a guest with Bob's id and token: Bob's token is a user token, never a guest credential
    assert history(chat, session_id=bob["session_id"], token=bob["session_token"]).status_code == 401
    # Bob reads his own
    own = history(chat, session_id=bob["session_id"], who=BOB).json()["history"]
    assert len(own) == 2 and all(r["user_id"] == BOB for r in own)


def test_10_guest_history_needs_the_sessions_token(chat):
    guest = send(chat)
    send(chat, session=guest)
    assert history(chat, session_id=guest["session_id"]).status_code == 401                       # no token
    other = send(chat)
    assert history(chat, session_id=guest["session_id"], token=other["session_token"]).status_code == 401  # other session
    ok = history(chat, session_id=guest["session_id"], token=guest["session_token"])
    assert ok.status_code == 200 and len(ok.json()["history"]) == 2
    assert all(r["session_id"] == guest["session_id"] for r in ok.json()["history"])
    assert history(chat, token=guest["session_token"]).status_code == 400                         # no session id


def test_10b_session_token_never_replaces_authentication(chat):
    alice = send(chat, who=ALICE)
    # Alice's token without her bearer token: treated as a guest, and a user token is not a guest token
    assert history(chat, session_id=alice["session_id"], token=alice["session_token"]).status_code == 401
    assert history(chat, user_id=ALICE, token=alice["session_token"]).status_code == 401
    # and it does not make the chat route treat the caller as Alice
    guest = send(chat, session=alice)
    assert guest["session_id"] != alice["session_id"] and chat["saved"][-1]["user_id"] is None


def test_10c_history_pagination_is_capped(chat):
    guest = send(chat)
    assert history(chat, session_id=guest["session_id"], token=guest["session_token"], limit=101).status_code == 422
    assert history(chat, session_id=guest["session_id"], token=guest["session_token"], limit=0).status_code == 422
    assert history(chat, session_id=guest["session_id"], token=guest["session_token"], limit=100).status_code == 200
    assert chat["client"].get("/api/chat/sessions", params={"limit": 1000},
                              headers=bearer(cognito_token(ALICE))).status_code == 422


# ── 11: reset (the widget drops its id and token) ───────────────────────────────────────────────────────────────

def test_11_reset_starts_a_new_session(chat):
    first = send(chat)
    assert send(chat)["session_id"] != first["session_id"]  # no id/token sent after a reset


# ── 12: rotation and version ────────────────────────────────────────────────────────────────────────────────────

def test_12_rotation_keeps_sessions_and_resigns(chat, monkeypatch, secret):
    first = send(chat)
    monkeypatch.setenv(sessions.SECRET_ENV, secrets.token_urlsafe(48))
    monkeypatch.setenv(sessions.PREVIOUS_SECRET_ENV, secret)
    rotated = send(chat, session=first)
    assert rotated["session_id"] == first["session_id"]
    assert rotated["session_token"] != first["session_token"]          # re-signed with the new secret
    assert rotated["session_expires_at"] == first["session_expires_at"]  # same absolute expiry
    monkeypatch.delenv(sessions.PREVIOUS_SECRET_ENV)
    assert send(chat, session=rotated)["session_id"] == first["session_id"]  # new token stands alone
    assert send(chat, session=first)["session_id"] != first["session_id"]    # old token now retired


def test_12b_unknown_token_version_is_rejected(chat, monkeypatch):
    first = send(chat)
    monkeypatch.setattr(sessions, "TOKEN_VERSION", 2)  # server moved on: version-1 tokens no longer continue
    assert send(chat, session=first)["session_id"] != first["session_id"]


def test_12c_without_a_secret_continuity_is_off(chat, monkeypatch):
    monkeypatch.delenv(sessions.SECRET_ENV)
    first = send(chat)
    assert first["session_token"] is None and first["session_expires_at"] is None
    assert send(chat, session={"session_id": first["session_id"], "session_token": "x"})["session_id"] != first["session_id"]
    assert history(chat, session_id=first["session_id"], token="x").status_code == 401


def test_12d_short_secret_is_not_used(chat, monkeypatch):
    monkeypatch.setenv(sessions.SECRET_ENV, "too-short")
    assert send(chat)["session_token"] is None


# ── Unit: token contents ────────────────────────────────────────────────────────────────────────────────────────

def test_payload_has_the_required_fields(secret):
    token, exp = sessions.issue("sess_" + "a" * 32, ALICE, ORG_A, now=1_000)
    body = token.split(".")[0]
    payload = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
    assert payload == {"v": 1, "sid": "sess_" + "a" * 32, "sub": f"user:{ALICE}", "org": ORG_A, "iat": 1_000,
                       "exp": 1_000 + sessions.SESSION_TTL_SECONDS}
    assert exp == payload["exp"] and secret not in token


def test_carol_without_organization_is_bound_to_no_organization(chat):
    first = send(chat, who=CAROL)
    assert send(chat, who=CAROL, session=first)["session_id"] == first["session_id"]
    assert chat["saved"][-1]["organization_id"] is None
