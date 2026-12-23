"""GET /api/v1/admin/llm/models: administrators get every integrated model (NVIDIA and free ones included); others get 401."""
import sys
from pathlib import Path
from unittest.mock import patch

BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from fastapi.testclient import TestClient  # noqa: E402
from inference.admin_auth import require_admin_session  # noqa: E402
from inference.main import app  # noqa: E402

CATALOG = {"object": "list", "currency": "INR", "data": [
    {"id": "groq/openai/gpt-oss-20b", "owned_by": "groq", "enabled": True, "free": False, "input_inr_per_1m": 9.0, "output_inr_per_1m": 45.0},
    {"id": "openrouter/google/gemma-4-31b-it:free", "owned_by": "openrouter", "enabled": True, "free": True, "input_inr_per_1m": 0.0, "output_inr_per_1m": 0.0},
    {"id": "reasoning", "owned_by": "inferxe-router", "enabled": True, "providers": ["groq/openai/gpt-oss-20b"]},
    {"id": "auto", "owned_by": "inferxe-router", "enabled": True, "providers": ["groq/openai/gpt-oss-20b"]},
    {"id": "nvidia/nemotron-3.5-bolt-e4b", "owned_by": "nvidia", "enabled": False, "input_inr_per_1m": 0.0, "output_inr_per_1m": 0.0},
]}


def test_admin_gets_every_model_but_not_routed_names():
    app.dependency_overrides[require_admin_session] = lambda: object()
    try:
        with patch("inference.routes.chat_gateway.list_models", return_value=CATALOG):
            body = TestClient(app).get("/api/v1/admin/llm/models").json()
    finally:
        app.dependency_overrides.clear()
    assert [m["id"] for m in body["models"]] == [
        "groq/openai/gpt-oss-20b", "openrouter/google/gemma-4-31b-it:free", "nvidia/nemotron-3.5-bolt-e4b"]
    nvidia = body["models"][2]
    assert (nvidia["provider"], nvidia["enabled"], nvidia["free"]) == ("nvidia", False, False)
    assert body["models"][1]["free"] is True


def test_without_an_admin_session_it_is_refused():
    assert TestClient(app).get("/api/v1/admin/llm/models").status_code == 401
