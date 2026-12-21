"""While document search (Ollama embeddings) is unavailable, the chatbot may only give fixed summaries. They were
not retrieved from the documents, so they must never be reported as grounded, and the customer is told so."""

import asyncio

import pytest

from backend.rag import server


@pytest.fixture(autouse=True)
def _use_v1(monkeypatch):
    # Explicitly select v1 legacy fallback mode (promoted default is strict v2 with no legacy fallbacks).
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


def _search_down(monkeypatch):
    # A populated store (so the empty-store shortcut is skipped), no knowledge-file match, and no embeddings.
    monkeypatch.setattr(server, "get_chroma_collection", lambda: type("Col", (), {"count": lambda self: 1})())
    monkeypatch.setattr(server, "find_best_knowledge_match", lambda q: None)
    monkeypatch.setattr(server, "get_query_embedding", lambda *a, **k: None)  # document search unavailable


def _ask(monkeypatch, message):
    _search_down(monkeypatch)
    monkeypatch.setattr(server, "save_chat_history", lambda **k: {"saved": True})  # guest: nothing persisted
    resp = asyncio.run(server.chat_endpoint(server.ChatRequest(message=message)))
    return resp if isinstance(resp, dict) else resp.dict()


def test_fixed_summary_is_marked_unverified_with_a_notice(monkeypatch):
    r = _ask(monkeypatch, "What is the hourly price of a GPU on Inferxe?")
    assert r["grounded"] is False
    assert r["status"] == "static_fallback_unverified"
    assert r["response"].startswith(server.OFFLINE_SUMMARY_NOTICE)
    assert r["sources"] == []


def test_signed_in_chat_without_history_storage_is_503_not_500(monkeypatch):
    import pytest
    from fastapi import HTTPException
    from backend.database import supabase_client
    _search_down(monkeypatch)
    monkeypatch.setattr(supabase_client, "get_supabase_client", lambda: None)  # package or credentials missing
    monkeypatch.setattr(server, "save_chat_history", supabase_client.save_chat_history)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(server.chat_endpoint(server.ChatRequest(message="What is the hourly price of a GPU?", user_id="sub-a")))
    assert exc.value.status_code == 503


def test_no_match_reports_unavailable_not_grounded(monkeypatch):
    r = _ask(monkeypatch, "Which GPU provider has the lowest latency for transformer inference?")
    assert r["grounded"] is False
    assert r["status"] in ("rag_unavailable", "static_fallback_unverified", "refusal_out_of_scope")
    assert r["status"] != "grounded_local_dataset"


def test_broken_vector_store_falls_back_instead_of_500(monkeypatch):
    """If the vector store cannot be opened (package missing, files corrupt), chat still answers from the fallbacks."""
    def broken():
        raise ModuleNotFoundError("No module named 'chromadb'")
    monkeypatch.setattr(server, "get_chroma_collection", broken)
    monkeypatch.setattr(server, "find_best_knowledge_match", lambda q: None)
    monkeypatch.setattr(server, "get_query_embedding", lambda *a, **k: (_ for _ in ()).throw(AssertionError("must not embed")))
    monkeypatch.setattr(server, "save_chat_history", lambda **k: {"saved": True})
    resp = asyncio.run(server.chat_endpoint(server.ChatRequest(message="What is the hourly price of a GPU on Inferxe?")))
    r = resp if isinstance(resp, dict) else resp.dict()
    assert r["grounded"] is False and r["status"] == "static_fallback_unverified"


def test_ollama_provider_failure_never_reports_grounded_local_dataset(monkeypatch):
    """When vector retrieval succeeds but Ollama/LLM generation fails, never pretend it is a grounded AI reply."""
    chromadb = pytest.importorskip("chromadb")  # backend/requirements.txt dependency; skip like the other Chroma tests
    from chromadb.config import Settings

    client = chromadb.EphemeralClient(settings=Settings(anonymized_telemetry=False))
    col = client.create_collection(name="offline_llm_fail_test", metadata={"hnsw:space": "cosine"})
    vec = server._local_hash_embed("NVIDIA L4 specifications 24 GB GDDR6")
    col.add(
        ids=["l4_1"],
        embeddings=[vec],
        documents=["NVIDIA L4 has 24 GB GDDR6 VRAM and 72W TDP."],
        metadatas=[{
            "visibility": "public",
            "organization_id": "",
            "security_version": 1,
            "source_file": "dataset_1_nvidia_gpu_hardware_specs.json",
            "category": "gpu_hardware",
            "doc_type": "qa",
            "pricing_type": "none",
            "title": "NVIDIA L4",
        }],
    )
    monkeypatch.setattr(server, "get_chroma_collection", lambda: col)
    monkeypatch.setattr(server, "get_query_embedding", lambda q, timeout=10: vec)
    monkeypatch.setattr(server, "save_chat_history", lambda **k: {"saved": True})

    def _fail_router(**_kwargs):
        raise server.LlmProviderUnavailableError("Ollama stopped")

    monkeypatch.setattr(server, "route_chat_completion", _fail_router)
    resp = asyncio.run(server.chat_endpoint(server.ChatRequest(message="What are the specifications of NVIDIA L4?")))
    r = resp if isinstance(resp, dict) else resp.model_dump()
    assert r["grounded"] is False
    assert r["status"] == "llm_unavailable"
    assert r["sources"] == []
    assert r["response"] == server.LLM_UNAVAILABLE_MESSAGE
