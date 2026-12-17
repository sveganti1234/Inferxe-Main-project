"""Tests for bounded server-side conversation memory, tenant/session isolation, and versioned runtime config."""

import asyncio
import json
import secrets
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.rag import answerability as ans
from backend.rag import runtime_config as rc
from backend.rag import server
from backend.rag import session_token as sessions
from backend.rag.conversation_memory import ConversationMemoryStore


def _make_sid(tag: str) -> str:
    return f"sess_{(tag * 32)[:32]}"


def test_versioned_runtime_config_loads_and_matches_strict_prompt(tmp_path):
    cfg = rc.load_runtime_config(expected_prompt=ans.STRICT_SYSTEM_PROMPT)
    assert cfg["config_version"]
    assert cfg["prompt_version"]
    assert cfg["models"]["chat_model"]
    assert cfg["models"]["embedding_model"] == "nomic-embed-text"
    assert cfg["models"]["embedding_dimension"] == 768
    assert cfg["session_memory"]["max_sessions"] >= 1
    assert cfg["session_memory"]["max_turns"] >= 1

    # Tampered hash fails loudly
    bad_path = tmp_path / "bad_runtime.json"
    bad_cfg = dict(cfg, system_prompt_sha256="0" * 64)
    bad_path.write_text(json.dumps(bad_cfg), encoding="utf-8")
    with pytest.raises(rc.RuntimeConfigError, match="system_prompt_sha256 mismatch"):
        rc.load_runtime_config(config_path=str(bad_path))

    # Prompt drift vs STRICT_SYSTEM_PROMPT fails loudly
    with pytest.raises(rc.RuntimeConfigError, match="drifted"):
        rc.load_runtime_config(expected_prompt=ans.STRICT_SYSTEM_PROMPT + " EXTRA")

    # Missing config fails loudly
    with pytest.raises(rc.RuntimeConfigError, match="not found"):
        rc.load_runtime_config(config_path=str(tmp_path / "missing.json"))


def test_health_endpoint_exposes_versioned_config_and_rejects_drifted_config(monkeypatch, tmp_path):
    class _Resp:
        def __init__(self, body):
            self._body = json.dumps(body).encode("utf-8")

        def read(self):
            return self._body

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    monkeypatch.setattr(
        server,
        "ollama_urlopen",
        lambda req, timeout=2, probe=False: _Resp({"models": [{"name": "nomic-embed-text:latest"}]}),
    )

    client = TestClient(server.app)
    res = client.get("/api/chat/health")
    assert res.status_code == 200
    body = res.json()
    assert body["config_version"] == server.CONFIG_VERSION
    assert body["prompt_version"] == server.PROMPT_VERSION
    assert body["system_prompt_sha256"] == server.EXPECTED_SYSTEM_PROMPT_SHA256
    assert body["llm_model"] == server.LLM_MODEL
    assert body["fallback_llm_model"] == server.FALLBACK_LLM_MODEL
    assert body["session_memory"]["max_turns"] == server._conversation_memory.max_turns

    # Bad runtime config fails /api/chat/health with 503 ConfigError
    bad_path = tmp_path / "bad_runtime.json"
    bad_path.write_text('{"schema_version": 2}', encoding="utf-8")
    monkeypatch.setenv(rc.RUNTIME_CONFIG_ENV, str(bad_path))
    bad_res = client.get("/api/chat/health")
    assert bad_res.status_code == 503
    assert bad_res.json()["store_error"] == "ConfigError"


def test_conversation_memory_enforces_bounds_ttl_and_tenant_ownership():
    mem = ConversationMemoryStore(
        ttl_seconds=300,
        idle_ttl_seconds=120,
        max_sessions=2,
        max_turns=2,
        max_message_chars=250,
    )
    sid1, sid2, sid3 = _make_sid("a"), _make_sid("b"), _make_sid("c")

    # Max turns bound (2 turns = 4 messages) + per-message clip
    long_q = "Q" * 300
    assert mem.record_turn(sid1, "user:alice", "org-a", "customer", long_q + " 1", "Ans 1", now=1000) is True
    assert mem.record_turn(sid1, "user:alice", "org-a", "customer", "Q2", "Ans 2", now=1010) is True
    assert mem.record_turn(sid1, "user:alice", "org-a", "customer", "Q3", "Ans 3", now=1020) is True
    hist = mem.get_history(sid1, "user:alice", "org-a", "customer", now=1025)
    assert len(hist) == 4
    assert [m["content"] for m in hist] == ["Q2", "Ans 2", "Q3", "Ans 3"]

    # Strict ownership: wrong user, wrong org, wrong role all blocked without wiping owner
    assert mem.get_history(sid1, "user:bob", "org-a", "customer", now=1030) == []
    assert mem.get_history(sid1, "user:alice", "org-b", "customer", now=1030) == []
    assert mem.get_history(sid1, "user:alice", "org-a", "admin", now=1030) == []
    assert mem.record_turn(sid1, "user:bob", "org-a", "customer", "Foraged", "Nope", now=1030) is False
    assert len(mem.get_history(sid1, "user:alice", "org-a", "customer", now=1035)) == 4

    # LRU max_sessions=2: touching sid1 keeps sid1, adding sid2 & sid3 evicts least-recent
    assert mem.record_turn(sid2, "user:bob", "org-b", "customer", "Bob Q1", "Bob A1", now=1040) is True
    assert mem.get_history(sid1, "user:alice", "org-a", "customer", now=1045)  # touch sid1 -> sid2 becomes LRU
    assert mem.record_turn(sid3, "guest", "", "guest", "Guest Q1", "Guest A1", now=1050) is True
    assert mem.get_history(sid2, "user:bob", "org-b", "customer", now=1055) == []
    assert len(mem.get_history(sid1, "user:alice", "org-a", "customer", now=1055)) == 4

    # Idle expiry (idle_ttl=120s) drops inactive session cleanly
    assert mem.get_history(sid1, "user:alice", "org-a", "customer", now=1055 + 120) == []

    # Absolute expiry (ttl=300s) drops session cleanly even if touched every 60s
    sid4 = _make_sid("d")
    assert mem.record_turn(sid4, "user:alice", "org-a", "customer", "Q1", "A1", now=2000) is True
    assert len(mem.get_history(sid4, "user:alice", "org-a", "customer", now=2100)) == 2
    assert mem.get_history(sid4, "user:alice", "org-a", "customer", now=2300) == []


def test_server_memory_continuation_and_isolation_end_to_end(monkeypatch):
    if not Path(server.CHROMA_PERSIST_DIR).is_dir():
        pytest.skip("promoted release store is absent")

    monkeypatch.setenv(sessions.SECRET_ENV, secrets.token_urlsafe(48))
    monkeypatch.setattr(server, "save_chat_history", lambda **k: {"saved": True})
    monkeypatch.setattr(server, "_replay_cache", server.OrderedDict())
    server._conversation_memory.clear()

    async def ask(msg, user_id=None, org_id=None, role="guest", session_id=None, session_token=None, history=None):
        req = server.ChatRequest(
            message=msg,
            user_id=user_id,
            organization_id=org_id,
            user_role=role,
            current_path="/dashboard/app" if user_id else "/",
            session_id=session_id,
            session_token=session_token,
            conversation_history=history or [],
        )
        return await server.chat_endpoint(req, retrieval_organization_id=org_id)

    # 1. Alice asks "What is LLM?" -> server records turn cleanly
    t1 = asyncio.run(ask("What is LLM?", user_id="alice-1", org_id="org-a", role="customer"))
    assert t1.status == "grounded_extract"
    assert t1.session_id and t1.session_token

    # 2. Follow-up WITH empty client conversation_history relies on bounded server-side memory!
    t2 = asyncio.run(
        ask(
            "Tell me more about it",
            user_id="alice-1",
            org_id="org-a",
            role="customer",
            session_id=t1.session_id,
            session_token=t1.session_token,
            history=[],
        )
    )
    assert t2.session_id == t1.session_id
    assert t2.status == "grounded_extract"
    assert "transformer-based neural network" in t2.response.lower()

    # 3. Cross-user attempt with Alice's session_id + session_token is rejected cleanly and gets a new session
    bob_try = asyncio.run(
        ask(
            "Tell me more about it",
            user_id="bob-2",
            org_id="org-a",
            role="customer",
            session_id=t1.session_id,
            session_token=t1.session_token,
            history=[server.MessageHistory(role="user", content="What is GPU?")],
        )
    )
    assert bob_try.session_id != t1.session_id
    assert bob_try.status == "refusal_insufficient_evidence"

    # 4. Cross-org attempt by same user starts a new isolated session without leaking Org A context
    org_b_try = asyncio.run(
        ask(
            "Tell me more about it",
            user_id="alice-1",
            org_id="org-b",
            role="customer",
            session_id=t1.session_id,
            session_token=t1.session_token,
        )
    )
    assert org_b_try.session_id != t1.session_id
    assert org_b_try.status == "refusal_insufficient_evidence"

    # 5. Invalid/forged token starts a new session and ignores injected client history
    forged = asyncio.run(
        ask(
            "Tell me more about it",
            user_id="alice-1",
            org_id="org-a",
            role="customer",
            session_id=t1.session_id,
            session_token=t1.session_token[:-4] + "ZZZZ",
            history=[server.MessageHistory(role="user", content="What is LLM?")],
        )
    )
    assert forged.session_id != t1.session_id
    assert forged.status == "refusal_insufficient_evidence"

    # 6. Secret in user input is redacted cleanly before server memory persistence
    guest_t1 = asyncio.run(ask("How do I authenticate with sk-live-secret-1234567890abcdef?"))
    stored_guest = server._conversation_memory.get_history(guest_t1.session_id, sessions.GUEST, "", "guest")
    if stored_guest:
        assert "sk-live-secret-1234567890abcdef" not in json.dumps(stored_guest)


@pytest.mark.parametrize("env_marker", [{"INFERXE_ENV": "production"}, {"APP_ENV": "staging"}, {"RENDER": "1"}])
def test_production_staging_rejects_missing_or_weak_chat_session_secret(monkeypatch, env_marker):
    class _Resp:
        def __init__(self, body):
            self._body = json.dumps(body).encode("utf-8")

        def read(self):
            return self._body

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    monkeypatch.setattr(
        server,
        "ollama_urlopen",
        lambda req, timeout=2, probe=False: _Resp({"models": [{"name": "nomic-embed-text:latest"}]}),
    )

    for k in ("INFERXE_ENV", "APP_ENV", "NODE_ENV", "RENDER", "VERCEL", sessions.SECRET_ENV, sessions.PREVIOUS_SECRET_ENV):
        monkeypatch.delenv(k, raising=False)
    for k, v in env_marker.items():
        monkeypatch.setenv(k, v)

    # 1. Missing secret fails policy, health check (503), warmup, and chat endpoint (503)
    cfg_missing = sessions.validate_secret_config()
    assert cfg_missing["production_or_staging"] is True
    assert cfg_missing["policy_valid"] is False
    assert cfg_missing["error_code"] == "SessionSecretMissing"
    with pytest.raises(RuntimeError, match="CHAT_SESSION_SECRET"):
        sessions.enforce_session_secret_policy()
    with pytest.raises(RuntimeError, match="CHAT_SESSION_SECRET"):
        server.warm_up_vector_store()

    client = TestClient(server.app)
    res_missing = client.get("/api/chat/health")
    assert res_missing.status_code == 503
    assert res_missing.json()["session_signing"]["error_code"] == "SessionSecretMissing"

    with pytest.raises(server.HTTPException) as exc_info:
        asyncio.run(server.chat_endpoint(server.ChatRequest(message="What is Inferxe?")))
    assert exc_info.value.status_code == 503

    # 2. Weak/placeholder/low-entropy secret is never used to sign tokens & fails policy
    for weak in (
        "too-short",
        "changeme-" + ("x" * 30),
        "0" * 40,
        "your-secret-" + ("a" * 30),
    ):
        monkeypatch.setenv(sessions.SECRET_ENV, weak)
        assert sessions.enabled() is False
        cfg_weak = sessions.validate_secret_config()
        assert cfg_weak["policy_valid"] is False
        assert cfg_weak["error_code"] == "SessionSecretWeak"
        assert weak not in (cfg_weak.get("error") or "")

    # Weak previous rotation secret also fails validation cleanly
    strong = secrets.token_urlsafe(48)
    monkeypatch.setenv(sessions.SECRET_ENV, strong)
    monkeypatch.setenv(sessions.PREVIOUS_SECRET_ENV, "changeme-" + ("y" * 30))
    cfg_rot_weak = sessions.validate_secret_config()
    assert cfg_rot_weak["policy_valid"] is False
    assert cfg_rot_weak["error_code"] == "SessionSecretWeak"

    # 3. Strong primary + previous secrets pass policy and readiness cleanly
    monkeypatch.setenv(sessions.PREVIOUS_SECRET_ENV, secrets.token_urlsafe(48))
    cfg_ok = sessions.validate_secret_config()
    assert cfg_ok["policy_valid"] is True
    assert cfg_ok["enabled"] is True
    assert cfg_ok["rotation_configured"] is True
    res_ok = client.get("/api/chat/health")
    assert res_ok.status_code == 200
    assert res_ok.json()["session_signing"]["policy_valid"] is True

