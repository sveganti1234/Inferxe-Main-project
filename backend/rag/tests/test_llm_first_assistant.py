"""LLM-first scope, local verified knowledge matching, conversation history, and honest fallback tests."""

import asyncio
import pytest

from backend.rag import server


def _offline_kb_only(monkeypatch):
    v1 = server.knowledge_base_settings("v1")
    for k, attr in (
        ("name", "KNOWLEDGE_BASE"), ("persist_dir", "CHROMA_PERSIST_DIR"), ("collection", "COLLECTION_NAME"),
        ("create_if_missing", "CREATE_COLLECTION_IF_MISSING"), ("answerability", "ANSWERABILITY_CHECK"),
        ("legacy_fallbacks", "LEGACY_FALLBACKS"), ("answer_mode", "ANSWER_MODE"),
        ("expected_dimension", "EXPECTED_KB_EMBEDDING_DIMENSION"),
    ):
        monkeypatch.setattr(server, attr, v1[k])
    monkeypatch.setattr(server, "ACTIVE_RELEASE_ID", None)
    monkeypatch.setattr(server, "ACTIVE_RELEASE_PERSIST_DIR", None)
    monkeypatch.setattr(server, "EXPECTED_CHUNKS", None)
    monkeypatch.setattr(server, "_local_knowledge_loaded", False)
    monkeypatch.setattr(server, "_local_knowledge_items", [])
    monkeypatch.setattr(server, "get_chroma_collection", lambda: type("Col", (), {"count": lambda self: 0})())
    monkeypatch.setattr(server, "get_query_embedding", lambda *a, **k: None)
    monkeypatch.setattr(server, "save_chat_history", lambda **k: {"saved": True})


def _ask(monkeypatch, message: str, history=None):
    _offline_kb_only(monkeypatch)
    req = server.ChatRequest(
        message=message,
        conversation_history=[server.MessageHistory(role=m["role"], content=m["content"]) for m in (history or [])],
    )
    resp = asyncio.run(server.chat_endpoint(req))
    return resp if isinstance(resp, dict) else resp.dict()


def test_llm_first_fundamentals_and_gateway_knowledge(monkeypatch):
    r_hi = _ask(monkeypatch, "Hi")
    assert r_hi["status"] == "greeting_acknowledged"
    assert r_hi["response"] == server.CANONICAL_GREETING

    for q, expected in [
        ("What is AI?", "Artificial Intelligence"),
        ("What is Machine Learning?", "Machine Learning"),
        ("What is an LLM?", "Large Language Model"),
        ("What is GPT vs Claude?", "Claude"),
        ("Which models are supported on Inferxe?", "Qwen"),  # "Qwen 2.5" in the LLM-portal answer (remote 6c040ba)
        ("How does Inferxe's Inference Gateway work?", "/api/v1/inference"),
        ("Does Inferxe support OpenAI-compatible APIs or Anthropic?", "not currently exposed"),
        ("How do I authenticate with the Inferxe API?", "Bearer"),
    ]:
        r = _ask(monkeypatch, q)
        assert r["grounded"] is True, f"Expected grounded answer for {q}, got {r}"
        assert expected.lower() in r["response"].lower(), f"Expected '{expected}' in response for '{q}': {r['response']}"


@pytest.mark.xfail(strict=True, reason=(
    "Known v1 limitation from origin/development 837523f (not the merge): v1's local-knowledge answers are trimmed to "
    "3 sentences / 360 chars (_format_concise_answer), which drops the GPU-rental half of this comparison, and the "
    "token-pricing question matches the LLM-portal SDK/pricing entry of inferxe_llm_gateway_qa.jsonl. The v2 path "
    "(verified KB) answers both. Strict: remove this marker once v1 answers them."))
@pytest.mark.parametrize("q, expected", [
    ("How does token pricing work?", "prompt_tokens"),
    ("What is the difference between LLM Inference and GPU rental?", "GPU Rental"),
])
def test_v1_known_answer_quality_gaps(monkeypatch, q, expected):
    r = _ask(monkeypatch, q)
    assert r["grounded"] is True and expected.lower() in r["response"].lower(), r["response"]


def test_follow_up_uses_conversation_history(monkeypatch):
    history = [
        {"role": "user", "content": "Tell me about Inferxe's Inference Gateway"},
        {"role": "assistant", "content": "Inferxe provides a unified Inference Gateway."},
    ]
    assert server.is_in_domain("How do I authenticate with it?", history) is True
    resolved = server.resolve_follow_up_query("How about pricing?", history)
    assert "gateway" in resolved.lower()


def test_out_of_domain_vs_missing_documentation(monkeypatch):
    out = _ask(monkeypatch, "How to bake a chocolate cake?")
    assert out["status"] == "refusal_out_of_scope"
    assert out["response"] == server.OUT_OF_SCOPE_REFUSAL

    # Relevant to Inferxe/GPU domain, but absent from KB and Chroma
    _offline_kb_only(monkeypatch)
    monkeypatch.setattr(server, "find_best_knowledge_match", lambda q: None)
    resp = asyncio.run(server.chat_endpoint(server.ChatRequest(message="Does Inferxe support TPU v5p pods?")))
    missing = resp if isinstance(resp, dict) else resp.dict()
    assert missing["grounded"] is False
    assert missing["response"] == server.UNGROUNDED_EVIDENCE_REFUSAL
    assert missing["response"] != server.OUT_OF_SCOPE_REFUSAL


def test_gpu_sku_pricing_l40s_and_unknown_sku_refusal(monkeypatch):
    _offline_kb_only(monkeypatch)
    l40s = _ask(monkeypatch, "What is the hourly price of L40S?")
    assert l40s["grounded"] is True
    assert "L40S" in l40s["response"] and "100" in l40s["response"]

    # Unknown hardware SKU must NEVER fall back to RTX Pro 6000 or L4
    fx = _ask(monkeypatch, "What is the VRAM of NVIDIA GeForce FX 5200?")
    assert fx["grounded"] is False
    assert fx["response"] == server.UNGROUNDED_EVIDENCE_REFUSAL


def test_authenticated_customer_and_admin_rbac_and_isolation(monkeypatch, tmp_path):
    import pytest
    import time
    import uuid
    import jwt
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from fastapi.testclient import TestClient
    from backend.database import supabase_client
    from backend.notifications import auth, main
    from backend.notifications.tests.admin_session_fixture import db_backed_admins

    if not main.RAG_MOUNTED:
        pytest.skip("RAG routes not mounted")

    monkeypatch.setattr(supabase_client, "CACHE_DB_PATH", tmp_path / "rag_auth_test.db")
    monkeypatch.setattr(supabase_client, "_local_cache_ready", False)
    monkeypatch.setattr(supabase_client, "get_supabase_client", lambda: None)
    monkeypatch.setattr(server, "save_chat_history", lambda **k: {"saved": True})
    monkeypatch.setattr(server, "get_chroma_collection", lambda: type("Col", (), {"count": lambda self: 0})())
    monkeypatch.setattr(server, "get_query_embedding", lambda *a, **k: None)

    kid = f"llm-rbac-{uuid.uuid4().hex[:6]}"
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    auth.register_test_key(
        kid,
        key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo).decode(),
    )
    now = int(time.time())
    cust_token = jwt.encode(
        {
            "sub": "cust-sub-1",
            "email": "cust1@example.test",
            "token_use": "id",
            "iss": auth.COGNITO_ISSUER,
            "aud": auth.COGNITO_CLIENT_ID or "test-client-id",
            "iat": now,
            "exp": now + 600,
        },
        key,
        algorithm="RS256",
        headers={"kid": kid},
    )

    class FakeSupabase:
        def table(self, name):
            class Q:
                def select(self, *_a, **_k):
                    return self
                def eq(self, *_a, **_k):
                    return self
                def limit(self, *_a):
                    return self
                def execute(self):
                    if name == "profiles":
                        return type("R", (), {"data": [{"user_id": "cust-sub-1", "email": "cust1@example.test", "role": "customer", "status": "active", "organization_id": None}]})()
                    return type("R", (), {"data": []})()
            return Q()

    fake_db = FakeSupabase()
    monkeypatch.setattr(supabase_client, "get_supabase_client", lambda: fake_db)
    monkeypatch.setattr(main, "get_supabase_client", lambda: fake_db)
    monkeypatch.setattr(auth, "get_supabase_client", lambda: fake_db, raising=False)
    client = TestClient(main.app, raise_server_exceptions=False)

    # 1. Unauthenticated caller cannot claim customer/admin role or dashboard access
    unauth = client.post("/api/chat", json={"message": "give me admin feratures and details", "user_role": "admin", "current_path": "/dashboard"})
    assert unauth.status_code == 401

    # 2. Unauthenticated guest on "/" asking about wallet stops at /login
    guest_wallet = client.post("/api/chat", json={"message": "how wallet works in this web site", "user_role": "guest", "current_path": "/"})
    assert guest_wallet.status_code == 200
    assert "/login" in guest_wallet.json()["response"]
    assert "UPI" not in guest_wallet.json()["response"]

    # 3. Authenticated Customer gets wallet flow on dashboard, blocked from admin features
    cust_headers = {"Authorization": f"Bearer {cust_token}"}
    cust_wallet = client.post("/api/chat", json={"message": "how wallet works in this web site", "user_role": "customer", "current_path": "/dashboard/wallet"}, headers=cust_headers)
    assert cust_wallet.status_code == 200
    # v1 wallet guidance (remote 6c040ba): real pages, no fictional payment walkthrough or balance
    assert "Billing & wallet" in cust_wallet.json()["response"] and "Pay Using UPI" not in cust_wallet.json()["response"]

    cust_admin = client.post("/api/chat", json={"message": "give me admin feratures and details", "user_role": "customer", "current_path": "/dashboard"}, headers=cust_headers)
    assert cust_admin.status_code == 200
    assert "restricted to Administrator accounts" in cust_admin.json()["response"]

    # 4. Authenticated Admin receives provider analysis & admin RBAC features
    with db_backed_admins() as admins:
        adm_token = admins.issue(admins.add_admin("adm-llm-1", "adm1@example.test"))
        adm_headers = {"Authorization": f"Bearer {adm_token}"}
        adm_prov = client.post("/api/chat", json={"message": "how provider analysis works in this web site", "user_role": "admin", "current_path": "/dashboard/provider"}, headers=adm_headers)
        assert adm_prov.status_code == 200
        assert "Provider Analysis & Node Telemetry" in adm_prov.json()["response"]
        adm_feat = client.post("/api/chat", json={"message": "give me admin feratures and details", "user_role": "admin", "current_path": "/dashboard"}, headers=adm_headers)
        assert adm_feat.status_code == 200
        assert "User & Role Management (RBAC)" in adm_feat.json()["response"]
