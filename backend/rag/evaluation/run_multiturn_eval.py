"""
run_multiturn_eval.py
=====================
Multi-turn regression for the v2 extractive pipeline: backend/rag/evaluation/multiturn_questions.jsonl (variant and
model clarifications answered with short replies, follow-up comparisons, pricing follow-ups, topic changes, ambiguous
replies, guest and signed-in callers, forged history). Written before the Phase 3 changes.

Each conversation is played turn by turn; the pipeline's own replies become the history of the next turn, and the
history sent is the last 4 messages, as the chat widget sends. Turns with expect "any" are set-up turns and are not
scored.

Isolation as in run_gpu_quality_eval: a temporary COPY of database/chroma_db_v2, history saving is a no-op (nothing
reaches Supabase), extractive mode never calls the LLM. Needs Ollama with nomic-embed-text.

Usage (repository root): python -m backend.rag.evaluation.run_multiturn_eval [results.json]
"""

import asyncio
import json
import os
import shutil
import sys
import tempfile

from backend.rag.evaluation.run_gpu_quality_eval import STORE, check, load_answers, use_v2_copy

QUESTIONS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "multiturn_questions.jsonl")


def play(server, conv):
    history, out = [list(m) for m in conv["history"]], []
    signed_in = conv["role"] != "guest"
    for turn in conv["turns"]:
        req = server.ChatRequest(
            message=turn["q"], conversation_history=[server.MessageHistory(role=r, content=c) for r, c in history[-4:]],
            user_role=conv["role"], current_path="/dashboard/app" if signed_in else "/",
            user_id="eval-user" if signed_in else None)
        resp = asyncio.run(server.chat_endpoint(req, retrieval_organization_id=conv["org"]))
        out.append((turn, resp))
        history += [["user", turn["q"]], ["assistant", resp.response]]
    return out


def main(out_path=None):
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    from backend.rag import server
    with open(QUESTIONS, encoding="utf-8") as f:
        convs = [json.loads(line) for line in f if line.strip()]
    answers = load_answers()
    results = []
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:  # Chroma keeps files open on Windows
        copy = os.path.join(tmp, "chroma_db_v2")
        shutil.copytree(STORE, copy)
        use_v2_copy(server, copy)
        for conv in convs:
            for i, (turn, resp) in enumerate(play(server, conv), 1):
                scored = turn["expect"] != "any"
                ok, reason = check(turn, resp.status, resp.response, answers) if scored else (True, "")
                results.append({"id": f"{conv['id']}.{i}", "category": conv["category"], "role": conv["role"],
                                "q": turn["q"], "expect": turn["expect"], "scored": scored, "status": resp.status,
                                "passed": ok, "reason": reason, "response": resp.response})
        server._collection = server._chroma_client = None
    scored = [r for r in results if r["scored"]]
    for r in results:
        mark = "   " if not r["scored"] else ("ok " if r["passed"] else "XX ")
        print(f"{mark} {r['id']:<8} [{r['expect']:<7}] {r['q'][:40]:<42} {r['status']:<30} {r['reason']}")
    print(f"passed {sum(r['passed'] for r in scored)}/{len(scored)} scored turns")
    if out_path:
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(results, f, indent=1, ensure_ascii=False)
    return results


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else None)
