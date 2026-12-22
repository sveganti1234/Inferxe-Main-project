"""Public LLM pricing endpoint (`GET /api/v1/llm/pricing`): unauthenticated, INR per 1M tokens,
real gateway pricing with commission, explicit nulls for unpriced models, no secrets exposed."""

from fastapi.testclient import TestClient

from inference.main import app
from providers import llm_router


def test_public_llm_pricing_returns_real_prices_without_auth(monkeypatch):
    monkeypatch.delenv("LLM_MODEL_PRICES_JSON", raising=False)
    monkeypatch.delenv("LLM_USD_INR_RATE", raising=False)
    monkeypatch.delenv("LLM_INFERXE_COMMISSION_PCT", raising=False)
    monkeypatch.setattr(llm_router, "_catalog_loader", None)
    monkeypatch.setitem(llm_router._catalog_cache, "rows", [])
    monkeypatch.setitem(llm_router._catalog_cache, "fetched_at", float("-inf"))

    client = TestClient(app)
    res = client.get("/api/v1/llm/pricing")
    assert res.status_code == 200

    body = res.json()
    assert body["success"] is True
    assert body["currency"] == "INR"
    assert body["unit"] == "per_1m_tokens"
    assert body["count"] == len(body["models"])
    assert body["count"] > 0

    by_id = {m["id"]: m for m in body["models"]}

    # Paid gateway model uses backend customer_price_per_1m math (INR including commission).
    llama = by_id["openrouter/meta-llama/llama-3.1-8b-instruct"]
    expected = llm_router.customer_price_per_1m("openrouter/meta-llama/llama-3.1-8b-instruct")
    assert llama["provider"] == "openrouter"
    assert llama["priced"] is True
    assert llama["free"] is False
    assert llama["input_inr_per_1m"] == expected["input_inr_per_1m"]
    assert llama["output_inr_per_1m"] == expected["output_inr_per_1m"]
    assert llama["input_inr_per_1m"] > 0
    assert llama["output_inr_per_1m"] > llama["input_inr_per_1m"]

    # Free OpenRouter model genuinely has 0 INR input/output prices and free=True.
    free_model = by_id["openrouter/nvidia/nemotron-3.5-lightning:free"]
    assert free_model["free"] is True
    assert free_model["priced"] is True
    assert free_model["input_inr_per_1m"] == 0.0
    assert free_model["output_inr_per_1m"] == 0.0

    # Ensure no internal commission/raw USD fields leak publicly.
    for row in body["models"]:
        assert "commission_pct" not in row
        assert "input_usd_per_1m" not in row
        assert "output_usd_per_1m" not in row

    # Unpriced NVIDIA models report priced=False and null prices (never fabricated 0.0).
    nvidia_rows = [m for m in body["models"] if m["provider"] == "nvidia"]
    for row in nvidia_rows:
        if not row["priced"]:
            assert row["input_inr_per_1m"] is None
            assert row["output_inr_per_1m"] is None
