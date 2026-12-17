"""Tests for active KB release integration, strict startup/health validation, no v1 fallback,
greeting sync, and concept-vs-product / multi-turn follow-up disambiguation.
"""

import asyncio
import hashlib
import json
import os
import re
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

chromadb = pytest.importorskip("chromadb")

import index_verified_knowledge as v2  # noqa: E402
import release_kb  # noqa: E402
import verified_knowledge as vk  # noqa: E402
from backend.rag import answerability as ans  # noqa: E402
from backend.rag import server  # noqa: E402


def _fake_embed_dim(dim: int):
    def _embed(text: str):
        digest = hashlib.sha256(text.encode("utf-8")).digest()
        repeats = (dim + len(digest) - 1) // len(digest)
        return ([b / 255.0 + 0.01 for b in digest] * repeats)[:dim]

    return _embed


def _stub_ollama_tags(monkeypatch, model="nomic-embed-text:latest"):
    class _Resp:
        def __init__(self, body):
            self._body = json.dumps(body).encode("utf-8")

        def read(self):
            return self._body

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def fake_urlopen(req, timeout=2, probe=False):
        url = getattr(req, "full_url", str(req))
        if url.endswith("/api/ps"):
            return _Resp({"models": [{"name": model}]})
        raise OSError(f"unexpected URL in offline test: {url}")

    monkeypatch.setattr(server, "ollama_urlopen", fake_urlopen)


def _apply_release_settings(monkeypatch, settings):
    mapping = {
        "name": "KNOWLEDGE_BASE",
        "persist_dir": "CHROMA_PERSIST_DIR",
        "collection": "COLLECTION_NAME",
        "query_prefix": "QUERY_PREFIX",
        "document_prefix": "DOCUMENT_PREFIX",
        "create_if_missing": "CREATE_COLLECTION_IF_MISSING",
        "max_distance_specific": "MAX_DISTANCE_SPECIFIC",
        "max_distance_broad": "MAX_DISTANCE_BROAD",
        "answerability": "ANSWERABILITY_CHECK",
        "legacy_fallbacks": "LEGACY_FALLBACKS",
        "release_id": "ACTIVE_RELEASE_ID",
        "release_persist_dir": "ACTIVE_RELEASE_PERSIST_DIR",
        "kb_version": "EXPECTED_KB_VERSION",
        "embedding_model": "EXPECTED_EMBEDDING_MODEL",
        "expected_dimension": "EXPECTED_KB_EMBEDDING_DIMENSION",
        "kb_sha256": "EXPECTED_KB_SHA256",
        "chunks_sha256": "EXPECTED_CHUNKS_SHA256",
        "expected_chunks": "EXPECTED_CHUNKS",
        "config_error": "KB_CONFIG_ERROR",
    }
    for src, dst in mapping.items():
        monkeypatch.setattr(server, dst, settings.get(src))
    monkeypatch.setattr(server, "_chroma_client", None)
    monkeypatch.setattr(server, "_collection", None)
    monkeypatch.setattr(server, "ANSWER_MODE", "extractive")
    monkeypatch.setattr(server, "save_chat_history", lambda **kwargs: {"saved": True})


@pytest.fixture()
def built_validated_release(tmp_path):
    embed768 = _fake_embed_dim(768)
    releases_dir = tmp_path / "releases"
    active_cfg = tmp_path / "active_kb_release.json"
    out_dir = tmp_path / "verified"
    manifest = release_kb.build_candidate_release(
        release_id="rel-phase3-test",
        output_dir=str(out_dir),
        report_path=str(tmp_path / "report.json"),
        releases_dir=str(releases_dir),
        embed_fn=embed768,
        active_config_path=str(active_cfg),
    )
    kb_path = str(out_dir / vk.KB_FILENAME)
    chunks_path = str(out_dir / vk.CHUNKS_FILENAME)
    val = release_kb.validate_release(
        "rel-phase3-test",
        releases_dir=str(releases_dir),
        kb_path=kb_path,
        chunks_path=chunks_path,
        embed_fn=embed768,
        run_eval=False,
    )
    assert val["passed"] is True
    cfg = release_kb.promote_release(
        "rel-phase3-test",
        releases_dir=str(releases_dir),
        active_config_path=str(active_cfg),
        kb_path=kb_path,
        chunks_path=chunks_path,
        embed_fn=embed768,
    )
    return {
        "release_dir": releases_dir / "rel-phase3-test",
        "active_cfg": active_cfg,
        "cfg": cfg,
        "manifest": manifest,
        "kb_path": kb_path,
        "chunks_path": chunks_path,
        "embed768": embed768,
    }


def test_active_release_settings_and_no_silent_v1_fallback(monkeypatch, built_validated_release):
    monkeypatch.delenv("CHROMA_V2_PERSIST_DIR", raising=False)
    settings = server.knowledge_base_settings("v2", release_config_path=str(built_validated_release["active_cfg"]))
    assert settings["release_id"] == "rel-phase3-test"
    assert Path(settings["persist_dir"]).resolve() == built_validated_release["release_dir"].resolve()
    assert settings["expected_dimension"] == 768
    assert settings["expected_chunks"] == 95
    assert settings["kb_sha256"] == built_validated_release["manifest"]["kb_sha256"]

    # Also verify no silent fallback to legacy v1 when RAG_KNOWLEDGE_BASE is unset or invalid
    monkeypatch.delenv("RAG_KNOWLEDGE_BASE", raising=False)
    monkeypatch.setenv("RAG_ACTIVE_RELEASE_PATH", str(built_validated_release["active_cfg"]))
    promoted_kb, p_err = server._init_knowledge_base_config()
    assert not p_err and promoted_kb["name"] == "v2" and promoted_kb["release_id"] == "rel-phase3-test"

    # Invalid RAG_KNOWLEDGE_BASE never falls back to legacy v1.
    monkeypatch.setenv("RAG_KNOWLEDGE_BASE", "v99")
    bad_kb, err = server._init_knowledge_base_config()
    assert err and "Unknown RAG_KNOWLEDGE_BASE" in err
    assert bad_kb["name"] == "v2"
    assert bad_kb["legacy_fallbacks"] is False
    assert bad_kb["create_if_missing"] is False


def test_api_chat_health_reports_ready_for_valid_release(monkeypatch, built_validated_release):
    monkeypatch.delenv("CHROMA_V2_PERSIST_DIR", raising=False)
    monkeypatch.setattr(server, "VERIFIED_KB_PATH", built_validated_release["kb_path"])
    monkeypatch.setattr(server, "VERIFIED_CHUNKS_PATH", built_validated_release["chunks_path"])
    settings = server.knowledge_base_settings("v2", release_config_path=str(built_validated_release["active_cfg"]))
    _apply_release_settings(monkeypatch, settings)
    _stub_ollama_tags(monkeypatch)

    client = TestClient(server.app)
    res = client.get("/api/chat/health")
    assert res.status_code == 200
    body = res.json()
    assert body["ready"] is True
    assert body["status"] == "ready"
    assert body["active_release_id"] == "rel-phase3-test"
    assert body["expected_dimension"] == 768
    assert body["actual_dimension"] == 768
    assert body["store_vectors"] == 95
    assert body["hashes_verified"] is True
    assert body["errors"] == []


def test_missing_collection_fails_validation_and_does_not_fallback(monkeypatch, tmp_path):
    missing_dir = tmp_path / "missing_release"
    monkeypatch.setenv("CHROMA_V2_PERSIST_DIR", str(missing_dir))
    settings = server.knowledge_base_settings("v2")
    _apply_release_settings(monkeypatch, settings)
    _stub_ollama_tags(monkeypatch)

    client = TestClient(server.app)
    res = client.get("/api/chat/health")
    assert res.status_code == 503
    body = res.json()
    assert body["ready"] is False
    assert body["status"] == "degraded"
    assert body["store_error"] == "FileNotFoundError"
    assert not missing_dir.exists()  # never creates empty directory

    monkeypatch.setenv("RAG_STRICT_STARTUP", "1")
    with pytest.raises(RuntimeError, match="Startup validation failed"):
        server.warm_up_vector_store()

    chat_res = asyncio.run(server.chat_endpoint(server.ChatRequest(message="What is Inferxe?")))
    assert chat_res.status == "temporarily_unavailable"


def test_dimension_mismatch_fails_health_and_blocks_retrieval(monkeypatch, tmp_path):
    embed384 = _fake_embed_dim(384)
    col_dir = tmp_path / "wrong_dim_release"
    c = chromadb.PersistentClient(path=str(col_dir))
    col = c.create_collection(
        name="inferxe_knowledge_base_v2",
        metadata={"hnsw:space": "cosine", "embedding_model": "nomic-embed-text", "document_prefix": "search_document: "},
    )
    col.add(
        ids=["vkb_inferxe-overview"],
        documents=["Question: What is Inferxe?\nAnswer: Inferxe overview."],
        metadatas=[{"visibility": "public", "organization_id": "", "security_version": 1, "entry_id": "inferxe-overview"}],
        embeddings=[embed384("search_document: Question: What is Inferxe?\nAnswer: Inferxe overview.")],
    )

    monkeypatch.setenv("CHROMA_V2_PERSIST_DIR", str(col_dir))
    settings = server.knowledge_base_settings("v2")
    _apply_release_settings(monkeypatch, settings)
    _stub_ollama_tags(monkeypatch)

    client = TestClient(server.app)
    res = client.get("/api/chat/health")
    assert res.status_code == 503
    body = res.json()
    assert body["store_error"] == "DimensionMismatch"
    assert body["actual_dimension"] == 384
    assert body["expected_dimension"] == 768

    chat_res = asyncio.run(server.chat_endpoint(server.ChatRequest(message="What is Inferxe?")))
    assert chat_res.status == "temporarily_unavailable"


def test_hash_and_model_mismatch_fail_health_and_chat(monkeypatch, built_validated_release):
    monkeypatch.delenv("CHROMA_V2_PERSIST_DIR", raising=False)
    monkeypatch.setattr(server, "VERIFIED_KB_PATH", built_validated_release["kb_path"])
    monkeypatch.setattr(server, "VERIFIED_CHUNKS_PATH", built_validated_release["chunks_path"])
    settings = server.knowledge_base_settings("v2", release_config_path=str(built_validated_release["active_cfg"]))
    settings["kb_sha256"] = "0" * 64
    _apply_release_settings(monkeypatch, settings)
    _stub_ollama_tags(monkeypatch)

    client = TestClient(server.app)
    res = client.get("/api/chat/health")
    assert res.status_code == 503
    body = res.json()
    assert body["store_error"] == "HashMismatch"
    assert body["hashes_verified"] is False

    chat_res = asyncio.run(server.chat_endpoint(server.ChatRequest(message="What is Inferxe?")))
    assert chat_res.status == "temporarily_unavailable"

    # Also verify embedding_model mismatch failure cleanly.
    settings["kb_sha256"] = built_validated_release["manifest"]["kb_sha256"]
    settings["embedding_model"] = "all-minilm"
    _apply_release_settings(monkeypatch, settings)
    res_model = client.get("/api/chat/health")
    assert res_model.status_code == 503
    assert res_model.json()["store_error"] == "EmbeddingModelMismatch"


def test_greeting_synchronized_between_backend_and_frontend(monkeypatch, tmp_path):
    verified_chat_ts = (Path(server.PROJECT_ROOT) / "frontend" / "src" / "lib" / "verifiedChat.ts").read_text(encoding="utf-8")
    chat_store_ts = (Path(server.PROJECT_ROOT) / "frontend" / "src" / "lib" / "chatStore.ts").read_text(encoding="utf-8")
    assert server.CANONICAL_GREETING in chat_store_ts
    m = re.search(r"export const VERIFIED_GREETING\s*=\s*(.+?)\n\nexport const ASSISTANT_UNAVAILABLE", verified_chat_ts, re.S)
    assert m
    joined = "".join(re.findall(r'"([^"]*)"', m.group(1)))
    assert joined == server.CANONICAL_GREETING

    for mode in ("v1", "v2"):
        settings = server.knowledge_base_settings(mode)
        if mode == "v2":
            settings["persist_dir"] = str(tmp_path / "unused")
        _apply_release_settings(monkeypatch, settings)
        resp = asyncio.run(server.chat_endpoint(server.ChatRequest(message="Hey")))
        assert resp.status == "greeting_acknowledged"
        assert resp.response == server.CANONICAL_GREETING


def test_concept_vs_product_and_detail_followup_disambiguation():
    kb = {e["id"]: e for e in json.loads(Path(v2.DEFAULT_KB_PATH).read_text(encoding="utf-8"))}
    chunks = {c["metadata"]["entry_id"]: c["content"] for c in json.loads(Path(v2.CHUNKS_PATH).read_text(encoding="utf-8"))}

    # 1. "Tell me more about it" recognizes follow-up detail request
    assert ans.is_detail_only("Tell me more about it") is True
    assert ans.is_detail_only("tell me more about that") is True
    history = [
        {"role": "user", "content": "What is LLM?"},
        {"role": "assistant", "content": kb["concept-llm"]["short_answer"]},
    ]
    assert ans.previous_question(history) == "What is LLM?"
    assert ans.normalize_self_reference(ans.strip_detail_request("Tell me more about this website")) == "Inferxe"
    assert ans.normalize_self_reference("Tell me about this website") == "Tell me about Inferxe"

    # 2. Pure concept vs product portal disambiguation
    llm_docs = [chunks["llm-portal"], chunks["concept-llm"], chunks["inferxe-overview"]]
    assert "large language model" in ans.best_evidence("LLM", llm_docs).lower()
    assert "large language model" in ans.best_evidence("What is LLM?", llm_docs).lower()
    assert "/llm" in ans.best_evidence("What is /llm?", llm_docs).lower()
    assert "/llm" in ans.best_evidence("How does the llm portal work?", llm_docs).lower()

    # 3. GPU concept vs rental capability
    gpu_docs = [chunks["gpu-deployments"], chunks["concept-gpu"], chunks["gpu-catalogue-list"]]
    assert "what is a gpu" in ans.best_evidence("GPU", gpu_docs).lower()
    assert "what is a gpu" in ans.best_evidence("What is a GPU?", gpu_docs).lower()
    assert "rent a gpu" in ans.best_evidence("Can I use a GPU?", gpu_docs).lower()

    # 4. "define" does not fail answerability as an undocumented term
    verdict = ans.assess("Define large language model", [chunks["concept-llm"]], ans.vocabulary([chunks["concept-llm"]]))
    assert verdict.decision == "answer"
