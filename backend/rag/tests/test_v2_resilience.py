"""
Embedding timeouts, retries, warm-up and failure handling per knowledge base.

v1 keeps its single 2 s attempt and its legacy fallbacks. v2 retries a transient failure, keeps the embedding model
loaded, and when the embedding service or the verified store fails it answers "temporarily unavailable": never with
legacy knowledge or a hardcoded product answer. No Ollama or real store is used (temporary Chroma directory).
"""
import asyncio
import time

import pytest

chromadb = pytest.importorskip("chromadb")

from backend.rag import server  # noqa: E402
from backend.rag.tests.test_answerability import SETTING_ATTRS  # noqa: E402


def use(monkeypatch, name, persist_dir):
    settings = server.knowledge_base_settings(name)
    settings["persist_dir"] = str(persist_dir)
    for key, attr in SETTING_ATTRS.items():
        monkeypatch.setattr(server, attr, settings[key])
    monkeypatch.setattr(server, "_chroma_client", None)
    monkeypatch.setattr(server, "_collection", None)
    monkeypatch.setattr(server, "EMBEDDING_RETRY_BACKOFF_SECONDS", 0)
    monkeypatch.setattr(server, "_ollama_down_until", 0.0)
    monkeypatch.setattr(server, "save_chat_history", lambda **kwargs: {"saved": True})
    return settings


@pytest.fixture(autouse=True)
def _reset():
    yield
    server._collection = None
    server._chroma_client = None


@pytest.fixture
def legacy_spy(monkeypatch):
    calls = []
    monkeypatch.setattr(server, "find_best_knowledge_match", lambda q: calls.append(q) or {"text": "LEGACY", "source": "x", "score": 99})
    return calls


def seed_v2(path):
    col = chromadb.PersistentClient(path=str(path)).create_collection("inferxe_knowledge_base_v2", metadata={"hnsw:space": "cosine"})
    col.add(ids=["a"], documents=["Question: What is a KV cache?\nAnswer: The KV cache stores attention keys and values."],
            metadatas=[{"visibility": "public", "organization_id": "", "security_version": 1}], embeddings=[[1.0, 0.0, 0.0]])


def chat(message):
    return asyncio.run(server.chat_endpoint(server.ChatRequest(message=message)))


def test_settings_per_knowledge_base():
    v1, v2 = server.knowledge_base_settings("v1"), server.knowledge_base_settings("v2")
    assert (v1["embedding_timeouts"], v1["embedding_keep_alive"], v1["legacy_fallbacks"]) == ((2.0,), None, True)
    assert v2["embedding_timeouts"][0] >= 4 * 1.95  # well above the measured ~1.95 s cold load
    assert len(v2["embedding_timeouts"]) == 2 and v2["embedding_keep_alive"] and v2["legacy_fallbacks"] is False


def test_v2_retries_a_transient_embedding_failure(monkeypatch, tmp_path):
    use(monkeypatch, "v2", tmp_path)
    timeouts = []
    results = iter([None, [0.1, 0.2]])
    monkeypatch.setattr(server, "get_query_embedding", lambda text, timeout=10: timeouts.append(timeout) or next(results))
    assert server.embed_query("search_query: hi") == [0.1, 0.2]
    assert timeouts == [8.0, 30.0]


def _cold_ollama(ready_at=24.0):
    """An embedding service whose model finishes loading `ready_at` seconds after the first request (the cold-disk
    load measured in the Phase 7 audit). Each attempt waits up to its timeout on a simulated clock."""
    clock = {"t": 0.0}

    def get_query_embedding(text, timeout=10):
        if clock["t"] + timeout >= ready_at:
            clock["t"] = max(clock["t"], ready_at)
            return [1.0, 0.0, 0.0]
        clock["t"] += timeout
        return None
    return get_query_embedding


def test_v2_survives_a_24_second_cold_embedding_load(monkeypatch, tmp_path):
    use(monkeypatch, "v2", tmp_path)
    monkeypatch.setattr(server, "get_query_embedding", _cold_ollama())
    assert server.embed_query("search_query: hi") == [1.0, 0.0, 0.0]
    monkeypatch.setattr(server, "EMBEDDING_TIMEOUTS", (8.0, 15.0))  # the old budget: 23 s < 24 s
    monkeypatch.setattr(server, "get_query_embedding", _cold_ollama())
    assert server.embed_query("search_query: hi") is None


def test_v2_chat_answers_after_a_cold_embedding_load(monkeypatch, tmp_path, legacy_spy):
    use(monkeypatch, "v2", tmp_path)
    seed_v2(tmp_path)
    monkeypatch.setattr(server, "get_query_embedding", _cold_ollama())
    monkeypatch.setattr(server, "_embedding_cache", server.OrderedDict())
    res = chat("What is a KV cache?")
    assert res.status != "temporarily_unavailable" and "KV cache" in res.response
    assert not legacy_spy


def test_v2_worst_case_wait_stays_inside_the_widget_timeout():
    settings = server.knowledge_base_settings("v2")
    worst = sum(settings["embedding_timeouts"]) + server.EMBEDDING_RETRY_BACKOFF_SECONDS
    assert 24 < settings["embedding_timeouts"][-1] and worst < 90 - 30  # leaves the widget (90 s) ample margin


def test_v1_makes_a_single_two_second_attempt(monkeypatch, tmp_path):
    use(monkeypatch, "v1", tmp_path)
    timeouts = []
    monkeypatch.setattr(server, "get_query_embedding", lambda text, timeout=10: timeouts.append(timeout) or None)
    assert server.embed_query("hi") is None and timeouts == [2.0]


def test_no_retry_when_ollama_refused_the_connection(monkeypatch, tmp_path):
    use(monkeypatch, "v2", tmp_path)
    calls = []

    def refused(text, timeout=10):
        calls.append(timeout)
        server._ollama_down_until = time.monotonic() + 30  # what ollama_urlopen records for a refused connection
        return None

    monkeypatch.setattr(server, "get_query_embedding", refused)
    assert server.embed_query("search_query: hi") is None and calls == [8.0]


@pytest.mark.parametrize("kb, keep_alive", [("v2", "30m"), ("v1", None)])
def test_keep_alive_is_sent_only_for_v2(monkeypatch, tmp_path, kb, keep_alive):
    use(monkeypatch, kb, tmp_path)
    # v1 embeds with its index manifest's provider (local_hash today): compare against v1's Ollama provider explicitly
    monkeypatch.setenv("RAG_EMBEDDING_PROVIDER", "ollama")
    sent = {}

    class Resp:
        def read(self):
            return b'{"embedding": [0.5]}'

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def capture(req, timeout, probe=False):
        import json
        sent.update(json.loads(req.data.decode("utf-8")))
        return Resp()

    monkeypatch.setattr(server, "ollama_urlopen", capture)
    assert server._fetch_query_embedding("x", timeout=1) == [0.5]
    assert sent.get("keep_alive") == keep_alive


def test_v2_embedding_failure_is_temporarily_unavailable(monkeypatch, tmp_path, legacy_spy):
    use(monkeypatch, "v2", tmp_path)
    seed_v2(tmp_path)
    monkeypatch.setattr(server, "get_query_embedding", lambda text, timeout=10: None)
    res = chat("How much does an H100 cost per hour?")
    assert res.status == "temporarily_unavailable" and res.response == server.TEMPORARILY_UNAVAILABLE_MESSAGE
    assert not res.grounded and "₹" not in res.response and not legacy_spy  # no legacy match, no static price summary


def test_v2_missing_store_is_temporarily_unavailable(monkeypatch, tmp_path, legacy_spy):
    use(monkeypatch, "v2", tmp_path / "missing")
    res = chat("What is a KV cache?")
    assert res.status == "temporarily_unavailable" and not legacy_spy


def test_v2_store_query_failure_is_temporarily_unavailable(monkeypatch, tmp_path, legacy_spy):
    use(monkeypatch, "v2", tmp_path)

    class BrokenCollection:
        def count(self):
            return 5

        def query(self, **kwargs):
            raise RuntimeError("index corrupted")

    monkeypatch.setattr(server, "get_chroma_collection", lambda: BrokenCollection())
    monkeypatch.setattr(server, "get_query_embedding", lambda text, timeout=10: [1.0, 0.0, 0.0])
    res = chat("What is a KV cache?")
    assert res.status == "temporarily_unavailable" and not legacy_spy


def test_v1_embedding_failure_keeps_its_legacy_fallback(monkeypatch, tmp_path, legacy_spy):
    use(monkeypatch, "v1", tmp_path)
    monkeypatch.setattr(server, "get_query_embedding", lambda text, timeout=10: None)
    res = chat("What is a KV cache?")
    assert res.status == "grounded_local_dataset" and legacy_spy  # unchanged v1 behaviour


@pytest.mark.parametrize("kb, warms_embedding", [("v2", True), ("v1", False)])
def test_warm_up_loads_the_embedding_model_only_for_v2(monkeypatch, tmp_path, kb, warms_embedding):
    use(monkeypatch, kb, tmp_path)
    if kb == "v2":
        seed_v2(tmp_path)
    calls = []
    monkeypatch.setattr(server, "get_query_embedding", lambda text, timeout=10: calls.append((text, timeout)) or [0.1])
    assert server.warm_up_vector_store() is True
    assert (calls == [("search_query: warm up", 60)]) is warms_embedding
