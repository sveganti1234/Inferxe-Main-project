"""
Phase 13D answerability changes (C1-C4, plus the "LLM inference" topic-word fix).

C1  soft question words (decide, range, listed) are not topics, so a full answer gets no "documentation doesn't
    mention ..." caveat.
C2  a bare "today" in a capability / "what is available" question asks what Inferxe offers, not for live data.
    Only assess() uses it; best_evidence() keeps live_data_topic(), so retrieval ranking is unchanged.
C3  a live question about the API / service / website is about service status, not "live GPU availability". Inferxe
    has no verified status page, so service-status notices say the status cannot be verified and point nowhere
    (they used to name the Contact page, which is not a status resource).
C4  certification acronyms the KB never spells out (SOC 2, ISO 27001, HIPAA) count as "certification".
C5  "LLM inference" is Inferxe's inference: "llm" in that phrase is not a separate topic, so "How much does LLM
    inference cost per token?" gets the pricing answer without a "doesn't mention 'llm'" caveat.

Unit tests need nothing running. The end-to-end block uses a temporary COPY of database/chroma_db_v2 with real
nomic-embed-text query embeddings (skipped when Ollama is not running); nothing is written to v1, v2 or Supabase.
"""
import asyncio
import os
import shutil

import pytest

from backend.rag import answerability as ans
from backend.rag import server

KB_VOCAB = {"api", "infer", "tempe", "secur", "certi", "gpu", "rent", "porta", "route", "model", "deplo"}

TEMPERATURE_ENTRY = ("Question: How do I call the Inferxe Inference API?\nAnswer: Send a POST request. Request fields: "
                     "temperature (number 0-2, optional, default 0.2). Only enabled models are accepted.")
PORTAL_ENTRY = ("Question: What is the Inferxe /llm chat portal?\nAlso asked as: How does Inferxe prompt routing work?\n"
                "Answer: Each message is routed to one of three routes, and each route uses the model the operator configured.")
SECURITY_ENTRY = ("Question: How does Inferxe handle security?\nAlso asked as: Is Inferxe secure?; Security certifications\n"
                  "Answer: No third-party security certification is claimed at this stage.")
DEPLOY_ENTRY = ("Question: Can I rent a GPU or deploy a model on Inferxe?\nAnswer: Not yet. Self-service GPU deployment "
                "is not available to customers.")


# ── C1: soft question words are not topics ─────────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("word", ["decide", "decides", "decided", "range", "ranges", "listed"])
def test_c1_soft_question_words_are_generic(word):
    assert word in ans.GENERIC_WORDS


@pytest.mark.parametrize("question, dropped", [
    ("What temperature range does the inference API accept?", "range"),
    ("How does the /llm portal decide which model to use?", "decide"),
    ("Which GPUs are listed on Inferxe?", "listed"),
])
def test_c1_soft_words_leave_key_terms(question, dropped):
    assert dropped not in ans.key_terms(question)


def test_c1_full_answer_gets_no_partial_caveat():
    a = ans.assess("What temperature range does the inference API accept?", [TEMPERATURE_ENTRY], KB_VOCAB)
    assert a.decision == "answer" and a.missing == []
    a = ans.assess("How does the /llm portal decide which model to use?", [PORTAL_ENTRY], KB_VOCAB)
    assert a.decision == "answer" and a.missing == []


@pytest.mark.parametrize("word", ["temperature", "portal", "gpus", "catalogue", "certification"])
def test_c1_topic_words_still_count(word):
    assert word not in ans.GENERIC_WORDS


# ── C2: "today" in "what is offered" questions is not live data (assess only) ──────────────────────────────────

@pytest.mark.parametrize("question", [
    "Can I rent a GPU on Inferxe today?",
    "What is available on Inferxe today?",
    "Does Inferxe support streaming today?",
    "Is there a Python SDK today?",
])
def test_c2_offered_today_questions(question):
    assert ans.asks_what_is_offered(question)


@pytest.mark.parametrize("question", [
    "How many requests have I made today?",      # account data, not a capability question
    "Are H100s in stock today?",                 # "in stock" stays live
    "Is the inference API up right now?",        # "right now" stays live
    "Is Inferxe down today?",                    # outage question stays live
    "What is my wallet balance today?",          # own account value stays live
    "What GPUs are available now?",              # "available now" stays live
])
def test_c2_live_questions_stay_live(question):
    assert not ans.asks_what_is_offered(question)
    assert ans.live_data_topic(question) is not None


def test_c2_assess_answers_offered_today_question():
    a = ans.assess("Can I rent a GPU on Inferxe today?", [DEPLOY_ENTRY], KB_VOCAB)
    assert a.decision == "answer" and a.live_topic is None


def test_c2_assess_keeps_live_account_question():
    assert ans.assess("How many requests have I made today?", [DEPLOY_ENTRY], KB_VOCAB).decision == "live_data"


def test_c2_does_not_change_retrieval_ranking():
    # best_evidence still treats the question as live (its tie-break is skipped), exactly as before.
    assert ans.live_data_topic("Can I rent a GPU on Inferxe today?") is not None
    assert ans.live_data_topic("Which AI providers are integrated with Inferxe today?") is not None


# ── C3: live API / service questions get a service-status notice ───────────────────────────────────────────────

SERVICE_TOPIC = ("whether Inferxe's services are up", None)


@pytest.mark.parametrize("question", [
    "Is the inference API available right now?",
    "Is the Inferxe inference API up right now?",
    "Is the playground working right now?",
    "Is the website down at the moment?",
])
def test_c3_service_questions_get_service_topic(question):
    assert ans.live_data_topic(question) == SERVICE_TOPIC


@pytest.mark.parametrize("question, topic", [
    ("Is the H100 available right now?", "live GPU availability"),
    ("Which providers are online at the moment?", "which providers are active"),
    ("What's my wallet balance right now?", "your account balance"),
])
def test_c3_other_live_topics_unchanged(question, topic):
    assert ans.live_data_topic(question)[0] == topic


def test_c3_notice_wording():
    a = ans.Assessment("live_data", live_topic=ans.live_data_topic("Is the inference API available right now?"))
    notice = ans.live_data_notice(a)
    assert notice == "I can't verify live service status, so I can't tell you whether Inferxe's services are up right now."
    assert "GPU" not in notice and "Contact" not in notice and "check" not in notice


@pytest.mark.parametrize("question", ["Is Inferxe down right now?", "What is Inferxe's uptime right now?",
                                      "Is there an outage at the moment?"])
def test_c3_status_questions_name_no_status_page(question):
    # The older "live service status" topic pointed at the Contact page too; it now shares the service notice.
    topic = ans.live_data_topic(question)
    assert topic == SERVICE_TOPIC
    assert "Contact" not in ans.live_data_notice(ans.Assessment("live_data", live_topic=topic))


def test_c3_other_notices_keep_their_pointer():
    a = ans.Assessment("live_data", live_topic=ans.live_data_topic("Is the H100 available right now?"))
    assert ans.live_data_notice(a).endswith("For the latest, check the GPU marketplace (/dashboard/app/gpus).")


# ── C4: certification acronyms mean "certification" ────────────────────────────────────────────────────────────

@pytest.mark.parametrize("question", [
    "Does Inferxe have SOC 2 certification?",
    "Is Inferxe SOC2 compliant?",
    "Are you ISO 27001 certified?",
    "Is Inferxe HIPAA compliant?",
])
def test_c4_acronyms_become_certification(question):
    terms = ans.key_terms(question)
    assert "certification" in terms
    assert not {"soc", "soc2", "iso", "27001", "hipaa", "certified"} & set(terms)


def test_c4_security_entry_answers_soc2_question():
    a = ans.assess("Does Inferxe have SOC 2 certification?", [SECURITY_ENTRY], KB_VOCAB)
    assert a.decision == "answer", (a.decision, a.missing)
    assert ans.best_evidence("Does Inferxe have SOC 2 certification?", [DEPLOY_ENTRY, SECURITY_ENTRY]) == SECURITY_ENTRY


def test_c4_kb_still_never_states_the_acronyms():
    # The fix is query-side only: the validator's ban on certification claims stays in force.
    assert any("soc" in pattern for pattern, _ in ans.BANNED_CLAIMS)  # answerability shares the validator's list


# ── C5: "LLM inference" is not a separate "llm" topic ──────────────────────────────────────────────────────────

PRICING_ENTRY = ("Question: What does inference cost on Inferxe?\nAlso asked as: Am I charged per token?; How much does "
                 "inference cost per token?\nAnswer: Inference pricing isn't configured yet; requests are recorded with "
                 "their token usage but without a cost.")


@pytest.mark.parametrize("question, terms", [
    ("How much does LLM inference cost per token on Inferxe?", ["inference", "cost", "per", "token"]),
    ("What is LLM inference?", ["inference"]),
    ("Is LLMs inference billed?", ["inference", "billed"]),
])
def test_c5_llm_inference_phrase(question, terms):
    assert ans.key_terms(question) == terms


@pytest.mark.parametrize("question, kept", [
    ("What is the LLM portal?", "llm"),
    ("Which LLM providers does Inferxe support?", "llm"),
    ("What is in the LLM catalog?", "llm"),
])
def test_c5_other_llm_questions_keep_llm(question, kept):
    assert kept in ans.key_terms(question)


def test_c5_pricing_answer_without_caveat():
    a = ans.assess("How much does LLM inference cost per token on Inferxe?", [PRICING_ENTRY], KB_VOCAB)
    assert a.decision == "answer" and a.missing == []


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
    yield
    for attr, value in saved.items():
        setattr(server, attr, value)
    server._collection = server._chroma_client = None


def chat(question):
    res = asyncio.run(server.chat_endpoint(server.ChatRequest(message=question)))
    return res.status, res.response


@pytest.mark.parametrize("question, status, needles", [
    ("How does the /llm portal decide which model to use?", "grounded_extract", ("/llm is a chat portal",)),        # C1
    ("What temperature range does the inference API accept?", "grounded_extract", ("temperature (number 0-2", "/api/v1/inference")),  # C1
    ("Can I rent a GPU on Inferxe today?", "grounded_extract", ("Not yet. Self-service GPU deployment", "Self-service GPU rental and deployment are not available yet.")),  # C2
    ("What is available on Inferxe today?", "grounded_extract", ("Here is the honest picture", "Today you can sign up, create API keys")),  # C2
    ("Does Inferxe have SOC 2 certification?", "grounded_extract", ("No third-party security certification",)),     # C4
])
def test_e2e_phase13d_answers(v2_copy, question, status, needles):
    got_status, response = chat(question)
    assert got_status == status and any(n in response for n in needles), (got_status, response[:200])
    assert "doesn't mention" not in response and "can't see live data" not in response


def test_e2e_c3_service_notice(v2_copy):
    status, response = chat("Is the inference API available right now?")
    assert status == "live_data_unavailable"
    assert response.startswith("I can't verify live service status, so I can't tell you whether Inferxe's services are up")
    assert "GPU availability" not in response and "check the Contact page" not in response


def test_e2e_c5_per_token_cost(v2_copy):
    status, response = chat("How much does LLM inference cost per token on Inferxe?")
    assert status == "grounded_extract", (status, response[:200])
    assert (
        response.startswith("Inference pricing isn't configured yet")
        or response.startswith("Inference isn't charged yet")
    ) and "doesn't mention" not in response


def test_e2e_live_questions_unchanged(v2_copy):
    assert chat("How many requests have I made today?")[0] == "live_data_unavailable"
    assert chat("Which providers are online at the moment?")[0] == "live_data_unavailable"
