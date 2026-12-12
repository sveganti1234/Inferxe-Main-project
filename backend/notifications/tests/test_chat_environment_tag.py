"""Chat history rows record which environment wrote them (metadata.environment), so audits can separate test,
development and production rows. Real /api/chat route, fake Supabase (fixtures of test_rag_security)."""
import pytest

from backend.notifications import main
from backend.notifications.tests.test_rag_security import collection, env  # noqa: F401  (fixtures)

pytestmark = pytest.mark.skipif(not main.RAG_MOUNTED, reason="RAG routes not mounted in this environment")


def test_chat_rows_record_the_environment(env, collection):
    res = env["client"].post("/api/chat", json={"message": "What is Inferxe?"})
    assert res.status_code == 200, res.text
    meta = env["saved"][-1]["metadata"]
    assert meta["environment"] == "test"
    assert meta["user_role"] == "guest" and meta["current_path"] == "/"
