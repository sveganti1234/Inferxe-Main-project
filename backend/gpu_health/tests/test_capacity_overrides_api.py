"""Tests for GPU Capacity Allocation service and API routes."""

from __future__ import annotations

from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from gpu_health.capacity_service import get_blocking_capacity_status, upsert_capacity_override
from gpu_health.routes import router as gpu_health_router


def _make_client() -> TestClient:
    app = FastAPI()
    app.include_router(gpu_health_router)
    return TestClient(app)


def test_get_capacity_overrides_and_history() -> None:
    client = _make_client()
    sample_overrides = [
        {
            "id": "11111111-1111-1111-1111-111111111111",
            "provider_id": "runpod",
            "gpu_id": "h100-sxm",
            "region": "us-east-1",
            "status": "paused",
            "version": 2,
        }
    ]
    sample_history = [
        {
            "id": "22222222-2222-2222-2222-222222222222",
            "provider_id": "runpod",
            "gpu_id": "h100-sxm",
            "region": "us-east-1",
            "previous_status": "available",
            "new_status": "paused",
        }
    ]
    with patch("gpu_health.routes.list_capacity_overrides", return_value=sample_overrides), patch(
        "gpu_health.routes.list_capacity_history", return_value=sample_history
    ):
        r1 = client.get("/api/v1/gpu/health/capacity")
        assert r1.status_code == 200
        assert r1.json()["count"] == 1
        assert r1.json()["items"][0]["status"] == "paused"

        r2 = client.get("/api/v1/gpu/health/capacity/history?limit=10&offset=0")
        assert r2.status_code == 200
        assert r2.json()["count"] == 1
        assert r2.json()["items"][0]["new_status"] == "paused"


def test_put_capacity_override_validation_and_conflict() -> None:
    client = _make_client()
    r_bad = client.put(
        "/api/v1/gpu/health/capacity",
        json={
            "provider_id": "runpod",
            "gpu_id": "h100-sxm-spot",
            "region": "us-east-1",
            "status": "paused",
        },
    )
    assert r_bad.status_code == 400

    with patch("gpu_health.routes.upsert_capacity_override", return_value={"status": "maintenance", "version": 3}):
        r_ok = client.put(
            "/api/v1/gpu/health/capacity",
            json={
                "provider_id": "runpod",
                "gpu_id": "h100-sxm",
                "region": "us-east-1",
                "status": "maintenance",
                "expected_version": 2,
            },
        )
        assert r_ok.status_code == 200
        assert r_ok.json()["override"]["status"] == "maintenance"

    with patch("gpu_health.capacity_service._supabase_headers_and_base", return_value=("https://x.supabase.co/rest/v1", {})), patch(
        "gpu_health.capacity_service.httpx.patch"
    ) as mock_patch:
        mock_patch.return_value.status_code = 200
        mock_patch.return_value.raise_for_status = lambda: None
        mock_patch.return_value.json = lambda: []
        try:
            upsert_capacity_override(
                provider_id="runpod",
                gpu_id="h100-sxm",
                region="us-east-1",
                status="paused",
                updated_by="admin@inferxe.com",
                expected_version=99,
            )
            assert False, "Expected CapacityConflictError"
        except Exception as exc:
            assert "conflict" in str(exc).lower()


def test_get_blocking_capacity_status_spot_normalization() -> None:
    rows = [
        {"provider_id": "runpod", "gpu_id": "h100-sxm", "region": "us-east-1", "status": "paused"},
        {"provider_id": "jarvislabs", "gpu_id": "l4", "region": "India (Noida)", "status": "available"},
    ]
    with patch("gpu_health.capacity_service.list_capacity_overrides", return_value=rows):
        assert get_blocking_capacity_status("runpod", "h100-sxm-spot", "us-east-1") == "paused"
        assert get_blocking_capacity_status("jarvislabs", "l4", "India (Noida)") is None


def test_canonical_offer_key_preserves_null_provider_and_spot_distinction() -> None:
    from gpu_health.capacity_service import canonical_offer_key

    # Preserves None provider_id and normalizes NULL/whitespace regions to ''
    assert canonical_offer_key(None, "NVIDIA H100 SXM5", None) == (None, "nvidia-h100-sxm5", "")
    assert canonical_offer_key("  ", "NVIDIA H100 SXM5", "   ") == (None, "nvidia-h100-sxm5", "")
    # Does not merge -spot and non-spot identities
    assert canonical_offer_key("runpod", "h100-sxm-spot", "US-East-1") != canonical_offer_key("runpod", "h100-sxm", "us-east-1")


def test_upsert_capacity_override_rejects_null_provider_id() -> None:
    import pytest
    from gpu_health.capacity_service import CapacityValidationError

    with pytest.raises(CapacityValidationError, match="provider_id"):
        upsert_capacity_override(
            provider_id="",
            gpu_id="h100-sxm",
            region="us-east-1",
            status="paused",
            updated_by="admin@inferxe.com",
        )
