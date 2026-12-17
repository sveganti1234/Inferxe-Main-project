"""
run_gpu_quality_eval.py
=======================
Scores the v2 extractive pipeline on backend/rag/evaluation/gpu_quality_questions.jsonl (GPU ambiguity,
comparisons, model sizing, follow-ups, unsupported models, misspellings). The questions and their expected outcomes
were written before the GPU answer-quality changes.

Isolation: chat_endpoint runs in-process on a temporary COPY of database/chroma_db_v2, chat history saving is a
no-op (nothing reaches Supabase), extractive mode never calls the LLM. Needs Ollama with nomic-embed-text.

Usage (repository root): python -m backend.rag.evaluation.run_gpu_quality_eval [results.json]
"""

import asyncio
import json
import os
import re
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
QUESTIONS = os.path.join(HERE, "gpu_quality_questions.jsonl")
KB = os.path.join(ROOT, "database", "datasets", "knowledge", "verified", "inferxe_verified_kb.json")


def resolve_v2_store_dir(fallback_dir: str = "") -> str:
    """Resolve the v2 store directory across env overrides, active release, latest validated release, or legacy dir."""
    for var in ("RAG_EVAL_V2_DIR", "CHROMA_V2_PERSIST_DIR"):
        raw = (os.environ.get(var) or "").strip()
        if raw and os.path.isdir(raw):
            return raw
    active_cfg = os.path.join(ROOT, "database", "config", "active_kb_release.json")
    if os.path.isfile(active_cfg):
        try:
            with open(active_cfg, encoding="utf-8") as f:
                cfg = json.load(f)
            if cfg.get("active_release_id") and cfg.get("active_persist_dir"):
                cand = cfg["active_persist_dir"]
                p = cand if os.path.isabs(cand) else os.path.join(ROOT, cand)
                if os.path.isdir(p):
                    return p
        except Exception:
            pass
    releases_root = os.path.join(ROOT, "database", "chroma_db_releases")
    if os.path.isdir(releases_root):
        for name in sorted(os.listdir(releases_root), reverse=True):
            rel_dir = os.path.join(releases_root, name)
            manifest_path = os.path.join(rel_dir, "release_manifest.json")
            if os.path.isfile(manifest_path):
                try:
                    with open(manifest_path, encoding="utf-8") as f:
                        m = json.load(f)
                    if (m.get("validation") or {}).get("passed") is True:
                        return rel_dir
                except Exception:
                    pass
    return fallback_dir or os.path.join(ROOT, "database", "chroma_db_v2")


# The store whose COPY is evaluated; resolves validated immutable releases before legacy chroma_db_v2.
STORE = resolve_v2_store_dir()


def load_answers(path=KB):
    """Entry id -> (full answer, short answer): either one counts as the gold entry's text."""
    with open(path, encoding="utf-8") as f:
        return {e["id"]: (e["answer"], e.get("short_answer") or "") for e in json.load(f)}


def _has_gold(text, gold, answers):
    return any(a and a in text for g in gold for a in (answers[g] if isinstance(answers[g], tuple) else (answers[g],)))
ATTRS = {"name": "KNOWLEDGE_BASE", "persist_dir": "CHROMA_PERSIST_DIR", "collection": "COLLECTION_NAME",
         "query_prefix": "QUERY_PREFIX", "document_prefix": "DOCUMENT_PREFIX", "create_if_missing": "CREATE_COLLECTION_IF_MISSING",
         "max_distance_specific": "MAX_DISTANCE_SPECIFIC", "max_distance_broad": "MAX_DISTANCE_BROAD",
         "answerability": "ANSWERABILITY_CHECK", "embedding_timeouts": "EMBEDDING_TIMEOUTS",
         "embedding_keep_alive": "EMBEDDING_KEEP_ALIVE", "legacy_fallbacks": "LEGACY_FALLBACKS", "answer_mode": "ANSWER_MODE"}


def use_v2_copy(server, copy_dir):
    settings = server.knowledge_base_settings("v2")
    settings["persist_dir"] = copy_dir
    settings["answer_mode"] = "extractive"
    for key, attr in ATTRS.items():
        setattr(server, attr, settings[key])
    server._chroma_client = server._collection = None
    server.save_chat_history = lambda **kwargs: {"saved": True}


def check(q, status, text, answers):
    """(passed, reason) for one question's response."""
    problems = []
    expect = q["expect"]
    if expect == "answer":
        if status not in ("success", "grounded_extract", "partial_evidence", "live_data_unavailable"):
            problems.append(f"status {status}")
        if not _has_gold(text, q["gold"], answers):
            problems.append("gold entry text missing")
    elif expect == "greeting" and status != "greeting_acknowledged":
        problems.append(f"status {status}, expected greeting_acknowledged")
    elif expect == "meta" and status != "meta_acknowledged":
        problems.append(f"status {status}, expected meta_acknowledged")
    elif expect == "clarify" and status != "clarification_needed":
        problems.append(f"status {status}, expected clarification_needed")
    elif expect == "live_no_variant" and status != "live_data_unavailable":
        problems.append(f"status {status}")
    elif expect == "refuse" and not status.startswith("refusal"):
        problems.append(f"status {status}, expected a refusal")
    elif expect == "partial":  # Phase 13B: an undocumented GPU in a sizing question gets the model's verified sizing
        if status != "partial_evidence":
            problems.append(f"status {status}, expected partial_evidence")
        if not _has_gold(text, q["gold"], answers):
            problems.append("gold entry text missing")
    elif expect == "compare":
        header = next((line for line in text.splitlines() if line.startswith("|")), "")
        cells = [c.strip() for c in header.strip("|").split("|")]
        missing = [c for c in q["columns"] if not any(re.search(rf"\b{re.escape(c)}\b", cell) for cell in cells)]
        if not header or missing:
            problems.append(f"comparison table missing columns {missing or q['columns']}")
    problems += [f"missing '{s}'" for s in q["must_contain"] if s not in text]
    problems += [f"contains '{s}'" for s in q["must_not_contain"] if s in text]
    if q.get("max_words") and len(text.split()) > q["max_words"]:
        problems.append(f"{len(text.split())} words, more than {q['max_words']}")
    return (not problems), "; ".join(problems)


def main(out_path=None):
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    from backend.rag import server
    with open(QUESTIONS, encoding="utf-8") as f:
        questions = [json.loads(line) for line in f if line.strip()]
    answers = load_answers()
    results = []
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:  # Chroma keeps files open on Windows
        copy = os.path.join(tmp, "chroma_db_v2")
        shutil.copytree(STORE, copy)
        use_v2_copy(server, copy)
        for q in questions:
            hist = [server.MessageHistory(role=r, content=c) for r, c in q["history"]]
            resp = asyncio.run(server.chat_endpoint(server.ChatRequest(message=q["q"], conversation_history=hist)))
            ok, reason = check(q, resp.status, resp.response, answers)
            results.append({"id": q["id"], "q": q["q"], "expect": q["expect"], "status": resp.status, "passed": ok,
                            "reason": reason, "response": resp.response})
        server._collection = server._chroma_client = None
    passed = sum(r["passed"] for r in results)
    for r in results:
        print(f"{'ok ' if r['passed'] else 'XX '} {r['id']} [{r['expect']:<15}] {r['q'][:48]:<50} {r['status']:<30} {r['reason']}")
    print(f"passed {passed}/{len(results)}")
    if out_path:
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(results, f, indent=1, ensure_ascii=False)
    return results


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else None)
