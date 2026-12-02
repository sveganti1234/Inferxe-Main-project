"""While document search (Ollama embeddings) is unavailable, the chatbot may only give fixed summaries. They were
not retrieved from the documents, so they must never be reported as grounded, and the customer is told so."""

import asyncio

from backend.rag import server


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
