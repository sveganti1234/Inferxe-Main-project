"""
Short answers and conversational turns on the verified v2 knowledge base.

Unit tests need nothing running: every entry's short answer states only facts of its own full answer (the existing
claim and status checks), provider questions moved to providers-overview, and the conversational helpers (self
references, "Tell me more", questions about the assistant's answer, greetings never carried into context).
Integration tests query a temporary COPY of database/chroma_db_v2_next (the index built with short answers) with real
nomic-embed-text query embeddings, extractive mode, no LLM; skipped when the index or Ollama is missing. Chat history
is not persisted.
"""
import asyncio
import json
import os
import shutil
import urllib.request

import pytest

from backend.rag import answerability as ans

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
VERIFIED = os.path.join(ROOT, "database", "datasets", "knowledge", "verified")
KB = {e["id"]: e for e in json.load(open(os.path.join(VERIFIED, "inferxe_verified_kb.json"), encoding="utf-8"))}
NEXT_INDEX = os.path.join(ROOT, "database", "chroma_db_v2_next")
NEGATIVE = ("not", "no ", "n't", "demo", "simulated", "yet")


def _chunk(e):
    return f"Question: {e['question']}\nAnswer: {e['answer']}"


# ── Unit: the knowledge base ────────────────────────────────────────────────────────────────────────────────────────

def test_every_entry_has_a_short_answer_of_at_most_three_sentences():
    assert len(KB) == 95
    for e in KB.values():
        short = e.get("short_answer", "")
        assert short and len(short.split()) <= 45, e["id"]


@pytest.mark.parametrize("entry_id", sorted(KB))
def test_short_answer_states_only_facts_of_its_own_entry(entry_id):
    e = KB[entry_id]
    short = e["short_answer"]
    assert ans.check_answer(short, [_chunk(e)]) == [], entry_id  # no new price, GPU, provider, path or capability
    assert ans.status_problems(short, e["status"]) == [], entry_id
    if e["status"] in ("unavailable", "simulated", "demo"):
        assert any(w in short.lower() for w in NEGATIVE), entry_id  # says it is not available
    if e["status"] == "implemented_unverified":
        assert "verif" in short.lower(), entry_id  # keeps its caveat in one clause


def test_new_entries_and_provider_aliases():
    assert "tech-stack" not in KB
    for eid in ("model-access", "providers-overview", "run-llm-on-gpu", "concept-cpu-vs-gpu", "concept-model-parameters"):
        assert eid in KB
    moved = {"Which LLM providers does Inferxe support?", "Which AI providers are integrated?"}
    assert not moved & set(KB["api-models"]["aliases"])
    assert moved <= set(KB["providers-overview"]["aliases"])
    assert "Tell me about this website" in KB["inferxe-overview"]["aliases"]
    for leaked in ("React", "TypeScript", "FastAPI", "PostgreSQL", "vLLM", "Redis", "Prometheus", "Grafana",
                   "hosted backend configuration", "adapters for JarvisLabs"):
        for eid in ("inferxe-overview", "whats-available", "providers-overview", "gpu-providers", "llm-portal", "security"):
            assert leaked not in KB[eid]["answer"], (eid, leaked)


def test_unavailable_features_stay_unavailable_in_short_answers():
    for eid in ("gpu-deployments", "run-llm-on-gpu", "fine-tuning-custom-models", "inferxe-overview"):
        assert "not available" in KB[eid]["short_answer"], eid


# ── Unit: conversational helpers ────────────────────────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("text, expected", [
    ("Tell me about this website", "Tell me about Inferxe"),
    ("Is your platform free?", "Is Inferxe free?"),
    ("What does the site do?", "What does Inferxe do?"),
    ("How can I access a model from this website?", "How can I access a model from Inferxe?"),
    ("What is a GPU?", "What is a GPU?"),
])
def test_self_references_become_inferxe(text, expected):
    assert ans.normalize_self_reference(text) == expected


@pytest.mark.parametrize("text", ["Tell me more", "tell me more.", "More details", "Explain in detail", "Can you elaborate?",
                                  "Explain that further", "go on"])
def test_detail_only_requests(text):
    assert ans.is_detail_only(text) and ans.wants_detail(text)


@pytest.mark.parametrize("text, detail", [
    ("Explain the KV cache in detail", True), ("What is quantization? Step by step please", True),
    ("Which GPU has more bandwidth?", False), ("What is a GPU?", False), ("Explain LLMs", False),
])
def test_explicit_detail_requests_only(text, detail):
    assert ans.wants_detail(text) is detail
    assert not ans.is_detail_only(text)


@pytest.mark.parametrize("text, expected", [
    ("What is a GPU? Explain in detail", "What is a GPU?"),
    ("Explain the KV cache in detail", "Explain the KV cache"),
    ("Tell me more about API keys", "about API keys"),
    ("What is quantization, step by step please", "What is quantization"),
])
def test_detail_phrases_are_stripped_from_the_question(text, expected):
    assert ans.strip_detail_request(text) == expected


@pytest.mark.parametrize("text, meta", [
    ("What did you make up?", True), ("Did you make that up?", True), ("Are you sure?", True),
    ("Is that true?", True), ("Where did you get that?", True), ("Are you hallucinating?", True),
    ("What makes up the KV cache?", False), ("Is the Inference API available?", False),
])
def test_questions_about_the_assistants_answer(text, meta):
    assert ans.is_meta_question(text) is meta


def _h(*turns):
    return [{"role": "user" if i % 2 == 0 else "assistant", "content": t} for i, t in enumerate(turns)]


def test_greetings_are_not_carried_into_follow_ups():
    assert ans.resolve_follow_up("What is this?", _h("Hey", "Welcome to Inferxe!")) == "What is this?"
    assert ans.resolve_follow_up("Does it support streaming?", _h("How do I call the API?", "Send a POST...")) \
        == "How do I call the API? Does it support streaming?"


def test_previous_question_skips_greetings_detail_requests_and_meta_questions():
    history = _h("Hey", "Welcome!", "What is a GPU?", "A GPU is ...", "Tell me more", "A GPU ...", "Are you sure?", "I answer ...")
    assert ans.previous_question(history) == "What is a GPU?"
    assert ans.previous_question(_h("Hey", "Welcome!")) is None
    assert ans.previous_question([]) is None


# ── Integration: the new index ──────────────────────────────────────────────────────────────────────────────────────

server = pytest.importorskip("backend.rag.server")
SETTING_ATTRS = {"name": "KNOWLEDGE_BASE", "persist_dir": "CHROMA_PERSIST_DIR", "collection": "COLLECTION_NAME",
                 "query_prefix": "QUERY_PREFIX", "document_prefix": "DOCUMENT_PREFIX",
                 "create_if_missing": "CREATE_COLLECTION_IF_MISSING", "max_distance_specific": "MAX_DISTANCE_SPECIFIC",
                 "max_distance_broad": "MAX_DISTANCE_BROAD", "answerability": "ANSWERABILITY_CHECK",
                 "embedding_timeouts": "EMBEDDING_TIMEOUTS", "embedding_keep_alive": "EMBEDDING_KEEP_ALIVE",
                 "legacy_fallbacks": "LEGACY_FALLBACKS", "answer_mode": "ANSWER_MODE"}


def _ollama_has_nomic() -> bool:
    try:
        with urllib.request.urlopen(f"{server.OLLAMA_BASE_URL}/api/tags", timeout=2) as r:
            return any(m.get("name", "").startswith("nomic-embed-text") for m in json.load(r).get("models", []))
    except Exception:
        return False


@pytest.fixture(scope="module")
def next_copy(tmp_path_factory):
    from backend.rag.evaluation.run_gpu_quality_eval import resolve_v2_store_dir
    store_dir = resolve_v2_store_dir(NEXT_INDEX)
    if not os.path.isdir(store_dir):
        pytest.skip("no validated v2 release or database/chroma_db_v2_next found")
    if not _ollama_has_nomic():
        pytest.skip("Ollama with nomic-embed-text is not running")
    copy = tmp_path_factory.mktemp("v2next") / "chroma_db_v2_next"
    shutil.copytree(store_dir, copy)
    server.get_query_embedding("search_query: warm up", timeout=60)
    return copy


@pytest.fixture
def v2next(monkeypatch, next_copy):
    settings = server.knowledge_base_settings("v2")
    settings["persist_dir"] = str(next_copy)
    for key, attr in SETTING_ATTRS.items():
        monkeypatch.setattr(server, attr, settings[key])
    monkeypatch.setattr(server, "_chroma_client", None)
    monkeypatch.setattr(server, "_collection", None)
    monkeypatch.setattr(server, "save_chat_history", lambda **kwargs: {"saved": True})
    monkeypatch.setattr(server, "find_best_knowledge_match", lambda q: pytest.fail("v2 never uses the legacy store"))
    yield
    server._collection = server._chroma_client = None


def ask(message, history=()):
    hist = [server.MessageHistory(role=r, content=c) for r, c in history]
    return asyncio.run(server.chat_endpoint(server.ChatRequest(message=message, conversation_history=hist)))


def short(eid):
    return KB[eid]["short_answer"]


@pytest.mark.parametrize("question, entry_id", [
    ("What is an LLM?", "concept-llm"),
    ("What is a GPU?", "concept-gpu"),
    ("What is the difference between a CPU and a GPU?", "concept-cpu-vs-gpu"),
    ("What are model parameters and why do they matter?", "concept-model-parameters"),
    ("What is an SSH key?", "ssh-keys"),
    ("How can I access a model?", "model-access"),
    ("How can I access a model from this website?", "model-access"),
    ("Which LLM providers are supported?", "providers-overview"),
    ("Tell me about this website", "inferxe-overview"),
    ("Can I run an LLM using a GPU?", "run-llm-on-gpu"),
    ("Can I run a model using a GPU?", "run-llm-on-gpu"),
    ("Can I run an LLM using a GPU from this platform?", "run-llm-on-gpu"),
    ("How can I rent a GPU?", "gpu-deployments"),
    ("What services does Inferxe provide?", "inferxe-overview"),
    ("Can I choose the model in the API?", "api-models"),
])
def test_questions_get_the_short_answer_of_the_right_entry(v2next, question, entry_id):
    res = ask(question)
    assert res.status == "grounded_extract", (question, res.status, res.response)
    assert res.response == short(entry_id), (question, res.response)


@pytest.mark.parametrize("question", [
    "What is your tech stack?",
    "Which database do you use?",
    "How is your chatbot built?",
    "What framework is this website built with?",
    "What programming language is your backend written in?",
    "How does your RAG pipeline work?",
    "Do you use FastAPI and PostgreSQL?",
])
def test_internal_implementation_questions_redirect_safely(v2next, question):
    res = ask(question)
    assert res.status == "refusal_internal_details", (question, res.status, res.response)
    assert res.grounded is False
    assert res.sources == []
    low = res.response.lower()
    for internal in ("react", "typescript", "fastapi", "postgresql", "chromadb", "ollama", "supabase", "cognito", "uvicorn"):
        assert internal not in low, (question, internal, res.response)
    assert "inference api" in low and "llm catalog" in low


@pytest.mark.parametrize("question, expected_phrase", [
    ("I want to run an LLM", "Hosted models via API / Playground"),
    ("Which model should I choose?", "Inference API and Playground"),
    ("I want to compare models", "LLM catalog"),
    ("Which GPU is best?", "reference catalogue"),
    ("How do I use the API?", "POST /api/v1/inference"),
    ("How much does it cost?", "isn't billing"),
])
def test_customer_guidance_intents_and_followups(v2next, question, expected_phrase):
    res = ask(question)
    assert res.status == "grounded_extract", (question, res.status, res.response)
    assert res.grounded is True
    assert expected_phrase in res.response, (question, res.response)
    assert "?" in res.response  # asks a helpful follow-up question


def test_typos_and_shorthand_preserve_meaning_without_warnings(v2next):
    gpu = ask("wt is a gpu")
    assert gpu.status == "grounded_extract" and gpu.response == short("concept-gpu")
    inf = ask("wht is llm inference")
    assert inf.status == "grounded_extract" and inf.response == short("concept-inference")
    stack = ask("wt is ur tech stack")
    assert stack.status == "refusal_internal_details"


def test_gpu_recommendation_by_model_size_and_context_followups(v2next):
    rec = ask("Which GPU should I choose for a 70B model?")
    assert rec.status == "grounded_extract"
    assert "H100 SXM" in rec.response and "H100 NVL" in rec.response and "H200 SXM" in rec.response
    assert "2x H100 SXM" in rec.response and "FP8" in rec.response
    assert "for example 7B" not in rec.response

    more = ask("Tell me more.", [("user", "Which GPU should I choose for a 70B model?"), ("assistant", rec.response)])
    assert more.status == "grounded_extract"
    assert "70B-class" in more.response and "H200 SXM" in more.response and "A100 80GB SXM" in more.response
    assert "JarvisLabs" not in more.response

    ask_size = ask("Which GPU is best?")
    size_follow = ask("70B", [("user", "Which GPU is best?"), ("assistant", ask_size.response)])
    assert size_follow.status == "grounded_extract" and "70B-class" in size_follow.response and "H100 SXM" in size_follow.response

    unknown_size = ask("Which GPU should I choose for a 405B model?")
    assert unknown_size.status == "refusal_insufficient_evidence"


def test_pricing_guidance_followup_for_named_gpu(v2next):
    first = ask("How much does it cost?")
    assert "isn't billing" in first.response
    follow = ask("What about the L40S?", [("user", "How much does it cost?"), ("assistant", first.response)])
    assert follow.status == "grounded_extract"
    assert "L40S" in follow.response and "₹100/hr" in follow.response

    rental = ask("How can I rent a GPU?")
    price_follow = ask("What about its pricing?", [("user", "How can I rent a GPU?"), ("assistant", rental.response)])
    assert price_follow.status == "grounded_extract"
    assert "isn't billing" in price_follow.response
    assert "NVIDIA A30" not in price_follow.response

    run_llm = ask("I want to run an LLM")
    run_more = ask("Tell me more.", [("user", "I want to run an LLM"), ("assistant", run_llm.response)])
    assert run_more.status == "grounded_extract"
    assert "POST /api/v1/inference" in run_more.response
    assert "120" in run_more.response and "4096" in run_more.response
    assert "/llm is a chat portal" not in run_more.response
    assert ask("I want to run an LLM. Tell me more.").response == run_more.response


def test_detail_requests_return_the_full_verified_answer(v2next):
    first = ask("How can I access a model?")
    assert first.response == short("model-access")
    more = ask("Tell me more", [("user", "How can I access a model?"), ("assistant", first.response)])
    assert more.status == "grounded_extract" and more.response == KB["model-access"]["answer"]
    detailed = ask("What is a GPU? Explain in detail")
    assert detailed.response == KB["concept-gpu"]["answer"]


def test_tell_me_more_without_a_previous_question_is_not_answered(v2next):
    res = ask("Tell me more", [("user", "Hey"), ("assistant", "Welcome!")])
    assert res.status.startswith("refusal"), res.status


def test_meta_questions_get_the_fixed_reply_without_retrieval(v2next, monkeypatch):
    monkeypatch.setattr(server, "embed_query", lambda *_a, **_k: pytest.fail("nothing may be retrieved"))
    for q in ("What did you make up?", "Are you sure?"):
        res = ask(q, [("user", "What is a GPU?"), ("assistant", short("concept-gpu"))])
        assert res.status == "meta_acknowledged" and res.response == ans.META_REPLY


def test_conversation_with_greeting_meta_and_detail(v2next):
    history, replies = [], []
    for q in ["Hey", "Tell me about this website", "What is your tech stack?", "What did you make up?",
              "How can I access a model from this website?", "Tell me more"]:
        res = ask(q, history)
        replies.append((q, res.status, res.response))
        history += [("user", q), ("assistant", res.response)]
    statuses = [s for _, s, _ in replies]
    assert statuses == ["greeting_acknowledged", "grounded_extract", "refusal_internal_details", "meta_acknowledged",
                        "grounded_extract", "grounded_extract"], replies
    assert replies[1][2] == short("inferxe-overview")
    assert "internal technology stack" in replies[2][2]
    assert replies[4][2] == short("model-access")
    assert replies[5][2] == KB["model-access"]["answer"]


@pytest.mark.parametrize("question", ["Does Inferxe offer free unlimited GPUs for students?",
                                      "Does the Inferxe API support webhooks?"])
def test_unsupported_questions_are_still_refused(v2next, question):
    res = ask(question)
    assert res.status.startswith("refusal"), (question, res.status, res.response)


def test_normal_answers_are_short(v2next):
    for q in ["What is an LLM?", "How can I rent a GPU?", "Which LLM providers are supported?", "What is a GPU?"]:
        assert len(ask(q).response.split()) <= 45, q
