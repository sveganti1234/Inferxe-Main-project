"""
Retrieval regressions (Phase 8.1): "What services does Inferxe provide?" retrieved the GPU *providers* entry,
because "services" only appears there (in "Yotta Data Services") and the v2 keyword boost matched "provide" inside
"providers". The inferxe-overview entry now carries the question as an alias, and v2's keyword boost skips generic
question words ("provide", "support", "available", ...).

Unit tests need nothing running. The end-to-end block queries a temporary COPY of database/chroma_db_v2 with real
nomic-embed-text query embeddings (skipped when Ollama is not running); nothing is written to v1, v2 or Supabase.
"""
import asyncio
import json
import os
import shutil

import pytest

from backend.rag import answerability as ans
from backend.rag import server


@pytest.mark.parametrize("word", ["provide", "provides", "provided", "providing", "support", "supports", "available",
                                  "up", "now", "right"])
def test_generic_question_words_earn_no_lexical_boost_in_v2(word):
    """v2's keyword boost skips these (answerability.GENERIC_WORDS); by substring, "provide" matched "providers"."""
    assert word in ans.GENERIC_WORDS


@pytest.mark.parametrize("word", ["providers", "services", "gpu", "llm", "pricing", "notebooks"])
def test_topic_words_still_count(word):
    assert word not in ans.GENERIC_WORDS


GPU_PROVIDERS = ("Question: Which GPU cloud providers does Inferxe work with?\n"
                 "Also asked as: Is Inferxe integrated with JarvisLabs or RunPod?\nAnswer: Four AI GPU providers are integrated.")
API_MODELS = ("Question: Which model answers my Inferxe API requests?\n"
              "Also asked as: What LLM does Inferxe use?; Which AI providers are integrated?\nAnswer: NVIDIA's model.")


@pytest.mark.parametrize("question", ["Which AI providers are integrated?", "which ai providers are integrated",
                                      "  Which AI providers, are integrated ??"])
def test_a_verified_alias_wins_a_term_overlap_tie(question):
    """Both entries cover every term; the one whose alias *is* the question answers (case/punctuation ignored)."""
    assert ans.best_evidence(question, [GPU_PROVIDERS, API_MODELS]) == API_MODELS


def test_a_paraphrase_keeps_the_usual_ranking():
    assert ans.best_evidence("Which AI providers are integrated with Inferxe today?", [GPU_PROVIDERS, API_MODELS]) == GPU_PROVIDERS


def test_entry_question_forms():
    assert ans.entry_question_forms(API_MODELS) == {"which model answers my inferxe api requests", "what llm does inferxe use",
                                                     "which ai providers are integrated"}
    assert ans.entry_question_forms("no question line") == set()


def test_overview_entry_carries_the_services_alias():
    path = os.path.join(server.PROJECT_ROOT, "database", "datasets", "knowledge", "verified", "verified_knowledge_chunks.json")
    with open(path, encoding="utf-8") as f:
        chunk = next(c for c in json.load(f) if c["id"] == "vkb_inferxe-overview")
    assert "What services does Inferxe provide?" in chunk["content"].split("\n")[1]


# ── End to end on a copy of the real v2 collection ─────────────────────────────────────────────────────────────

def _ollama_ready():
    from backend.rag.tests.test_knowledge_base_v2 import _ollama_has_nomic
    return _ollama_has_nomic()


@pytest.fixture(scope="module")
def v2_copy(tmp_path_factory):
    if not _ollama_ready():
        pytest.skip("Ollama with nomic-embed-text is not running")
    from backend.rag.evaluation.run_gpu_quality_eval import resolve_v2_store_dir, use_v2_copy
    store_dir = resolve_v2_store_dir(os.path.join(server.PROJECT_ROOT, "database", "chroma_db_v2"))
    if not os.path.isdir(store_dir):
        pytest.skip("no validated v2 release or database/chroma_db_v2 found")
    saved = {attr: getattr(server, attr) for attr in ("KNOWLEDGE_BASE", "CHROMA_PERSIST_DIR", "COLLECTION_NAME", "QUERY_PREFIX",
             "DOCUMENT_PREFIX", "CREATE_COLLECTION_IF_MISSING", "MAX_DISTANCE_SPECIFIC", "MAX_DISTANCE_BROAD",
             "ANSWERABILITY_CHECK", "EMBEDDING_TIMEOUTS", "EMBEDDING_KEEP_ALIVE", "LEGACY_FALLBACKS", "ANSWER_MODE",
             "save_chat_history")}
    copy = tmp_path_factory.mktemp("v2") / "chroma_db_v2"
    shutil.copytree(store_dir, copy)
    use_v2_copy(server, str(copy))
    with open(os.path.join(server.PROJECT_ROOT, "database", "datasets", "knowledge", "verified", "inferxe_verified_kb.json"), encoding="utf-8") as f:
        kb = json.load(f)
    yield kb
    for attr, value in saved.items():
        setattr(server, attr, value)
    server._collection = server._chroma_client = None


def answered_entry(kb, question):
    res = asyncio.run(server.chat_endpoint(server.ChatRequest(message=question)))
    return res.status, [e["id"] for e in kb if e["answer"][:50] in res.response or (e.get("short_answer") or "")[:45] in res.response]


@pytest.mark.parametrize("question, expected", [
    ("What services does Inferxe provide?", {"inferxe-overview"}),
    ("What services are available on Inferxe?", {"inferxe-overview"}),
    ("Tell me about Inferxe.", {"inferxe-overview"}),
    ("Which GPU providers are supported?", {"gpu-providers"}),
    ("What GPU providers are available?", {"gpu-providers"}),
    # Phase 8.2+: LLM-provider questions reach api-models (or providers-overview in the 95-entry KB);
    # GPU-provider questions keep reaching gpu-providers.
    ("Which LLM providers does Inferxe support?", {"api-models", "providers-overview"}),
    ("Which AI providers are integrated?", {"api-models", "providers-overview"}),
    ("Does Inferxe support NVIDIA models?", {"api-models"}),
])
def test_platform_and_provider_questions_reach_the_right_entry(v2_copy, question, expected):
    status, entries = answered_entry(v2_copy, question)
    assert status == "grounded_extract" and set(entries) & expected, (status, entries)
