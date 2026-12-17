"""
isolated_chat_server.py
=======================
The real chat backend (backend/notifications/main.py: POST /api/chat with its auth, guest and organization rules,
then the v2 RAG pipeline) on a loopback port, for end-to-end tests of the chat widget that must not touch shared
data:

  * the process is a test process for backend/isolation_guard.py: the project .env files are never loaded,
    every Supabase/database credential is blank, and outbound network is limited to loopback (Ollama);
  * chat history is recorded and read back in memory (GET /__isolated/saved, GET /api/chat/history), never in Supabase;
  * the app's startup (database migration) is replaced by a no-op;
  * the knowledge base is a temporary COPY of database/chroma_db_v2, extractive mode (no LLM);
  * session tokens are signed with a random secret made for this process only (kept in its memory, never written),
    so conversation continuity can be tested without configuring CHAT_SESSION_SECRET.

Signed-in chat needs Cognito, which is off-loopback and therefore blocked: guests only. Signed-in flows are covered
by backend/notifications/tests/test_chat_history_forgery.py (signed test tokens, fake Supabase).

Usage (repository root):  python -m backend.rag.evaluation.isolated_chat_server [port]     (default 8012)
Then point a dev frontend at it:  NOTIFICATIONS_PORT=8012 npx vite --port 5180 --strictPort   (in frontend/)
"""

import os
import sys

os.environ["PYTEST_CURRENT_TEST"] = "isolated_chat_server"  # isolation_guard: test process, no project .env
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")))
import isolation_guard  # noqa: E402

isolation_guard.install_guard()

import secrets  # noqa: E402
import shutil  # noqa: E402
import tempfile  # noqa: E402
from contextlib import asynccontextmanager  # noqa: E402

SAVED = []


def build_app(copy_dir):
    from backend.database import supabase_client
    from backend.notifications import main
    from backend.rag import server, session_token
    from backend.rag.evaluation.run_gpu_quality_eval import use_v2_copy

    if supabase_client.is_supabase_configured() or any(os.environ.get(v) for v in isolation_guard.CREDENTIAL_VARS):
        raise SystemExit("refusing to start: database or Supabase credentials are present")
    if not main.RAG_MOUNTED:
        raise SystemExit("refusing to start: the chat routes did not mount")
    use_v2_copy(server, copy_dir)
    if not session_token.enabled():  # test-only, per process: this stack never serves real users
        os.environ[session_token.SECRET_ENV] = secrets.token_urlsafe(48)
    server.save_chat_history = lambda **record: SAVED.append(record) or {"saved": True}

    def get_chat_history(session_id=None, user_id=None, organization_id=None, limit=50):
        # the filters supabase_client.get_chat_history applies, on the in-memory records
        rows = [r for r in SAVED if (not session_id or r["session_id"] == session_id)
                and (not user_id or r["user_id"] == user_id) and (not organization_id or r["organization_id"] == organization_id)]
        return [{k: r.get(k) for k in ("session_id", "question", "answer", "user_id", "organization_id", "status")} for r in rows[-limit:]]
    server.get_chat_history = get_chat_history
    main.get_supabase_client = lambda: None

    @asynccontextmanager
    async def no_shared_database(_app):
        yield

    main.app.router.lifespan_context = no_shared_database

    @main.app.middleware("http")
    async def isolation_marker(request, call_next):
        # Harnesses (lib/testSafety.js assertIsolatedServer, widgetLive.test.tsx) refuse servers without it.
        response = await call_next(request)
        response.headers["X-Inferxe-Data-Isolation"] = "isolated"
        return response

    @main.app.get("/__isolated/saved", include_in_schema=False)
    def saved():
        return {"count": len(SAVED), "records": [
            {k: r.get(k) for k in ("session_id", "question", "user_id", "organization_id", "status")} for r in SAVED]}

    return main.app


def run(port=8012):
    import uvicorn
    from backend.rag.evaluation.run_gpu_quality_eval import ROOT
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:  # Chroma keeps files open on Windows
        copy = os.path.join(tmp, "chroma_db_v2")
        shutil.copytree(os.path.join(ROOT, "database", "chroma_db_v2"), copy)
        uvicorn.run(build_app(copy), host="127.0.0.1", port=port, log_level="warning")


if __name__ == "__main__":
    run(int(sys.argv[1]) if len(sys.argv) > 1 else 8012)
