"""Focused Phase 3.1 tests for dynamic MockGpuProvider.list_offerings()."""

import asyncio
from unittest.mock import patch

from providers.mock_adapter import MockGpuProvider


def test_list_offerings_dynamic_from_gpu_listings(monkeypatch) -> None:
    monkeypatch.setenv("GPU_INVENTORY_SYNC_ENABLED", "true")
    provider = MockGpuProvider()

    sample_rows = [
        {
            "id": "11111111-1111-1111-1111-111111111111",
            "provider_id": None,
            "name": "NVIDIA B200",
            "gpu_model": "B200",
            "vram": "192GB",
            "architecture": "Blackwell",
            "region": "in-south-1",
            "quantity": 4,
            "hourly_price": 320.0,
            "currency": "INR",
            "status": "available",
        },
        {
            "id": "22222222-2222-2222-2222-222222222222",
            "provider_id": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            "name": "NVIDIA MI300X",
            "gpu_model": "MI300X",
            "vram": "192GB",
            "architecture": "CDNA3",
            "region": "us-east-1",
            "quantity": 2,
            "hourly_price": 250.0,
            "currency": "INR",
            "status": "paused",
        },
        {
            "id": "33333333-3333-3333-3333-333333333333",
            "provider_id": None,
            "name": "Retired GPU",
            "gpu_model": "V100",
            "region": "in-south-1",
            "quantity": 2,
            "hourly_price": 50.0,
            "currency": "INR",
            "status": "unavailable",
        },
        # Duplicate of B200 (same provider_id='mock', gpu_id='b200', region='in-south-1')
        {
            "id": "44444444-4444-4444-4444-444444444444",
            "provider_id": None,
            "name": "NVIDIA B200",
            "gpu_model": "B200",
            "region": "IN-SOUTH-1",
            "quantity": 1,
            "hourly_price": 300.0,
            "currency": "INR",
            "status": "available",
        },
    ]

    with patch.object(MockGpuProvider, "_fetch_active_gpu_listings", return_value=sample_rows):
        offerings = asyncio.run(provider.list_offerings())

    assert len(offerings) == 2
    b200 = offerings[0]
    assert b200.gpu_id == "b200"
    assert b200.provider_id == "mock"
    assert b200.is_available is True
    assert b200.available_quantity == 4
    assert b200.data_source == "mock"

    mi300x = offerings[1]
    assert mi300x.provider_id == "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    assert mi300x.is_available is False
    assert mi300x.available_quantity == 0


def test_list_offerings_fallback_when_supabase_unavailable_or_disabled(monkeypatch) -> None:
    provider = MockGpuProvider()

    # 1. Supabase returns empty
    monkeypatch.setenv("GPU_INVENTORY_SYNC_ENABLED", "true")
    with patch.object(MockGpuProvider, "_fetch_active_gpu_listings", return_value=[]):
        fallback = asyncio.run(provider.list_offerings())
    assert len(fallback) == 5
    assert {o.gpu_id for o in fallback} == {"l4", "l40s", "h100-sxm5", "a100-80gb", "rtx-4090"}

    # 2. Kill switch disabled
    monkeypatch.setenv("GPU_INVENTORY_SYNC_ENABLED", "false")
    disabled = asyncio.run(provider.list_offerings())
    assert len(disabled) == 5


def test_list_offerings_individual_instance_and_parent_listing_priority(monkeypatch) -> None:
    monkeypatch.setenv("GPU_INVENTORY_SYNC_ENABLED", "true")
    provider = MockGpuProvider()
    lid = "db8a25c2-4bc2-4a2d-b11d-8c464cbe197c"
    listing = {
        "id": lid,
        "provider_id": "55b29af2-4cfb-423d-9726-415ebb7769de",
        "name": "NVIDIA H100 SXM5",
        "gpu_model": "H100 SXM5",
        "vram": "80GB",
        "region": "Hyderabad, IN",
        "quantity": 4,
        "hourly_price": 330.0,
        "currency": "INR",
        "status": "available",
    }

    # 1. One instance individually paused -> 3 available
    overrides = [{"gpu_id": f"mock-listing-{lid}-2", "status": "paused"}]
    with (
        patch.object(MockGpuProvider, "_fetch_active_gpu_listings", return_value=[listing]),
        patch("gpu_health.capacity_service.list_capacity_overrides", return_value=overrides),
    ):
        res = asyncio.run(provider.list_offerings())
    assert res[0].available_quantity == 3
    assert res[0].is_available is True

    # 2. Parent listing paused -> 0 available even if only 1 instance was paused
    listing["status"] = "paused"
    with (
        patch.object(MockGpuProvider, "_fetch_active_gpu_listings", return_value=[listing]),
        patch("gpu_health.capacity_service.list_capacity_overrides", return_value=overrides),
    ):
        res_paused = asyncio.run(provider.list_offerings())
    assert res_paused[0].available_quantity == 0
    assert res_paused[0].is_available is False

    # 3. Parent listing reactivated -> 3 available (individual pause preserved)
    listing["status"] = "available"
    with (
        patch.object(MockGpuProvider, "_fetch_active_gpu_listings", return_value=[listing]),
        patch("gpu_health.capacity_service.list_capacity_overrides", return_value=overrides),
    ):
        res_re = asyncio.run(provider.list_offerings())
    assert res_re[0].available_quantity == 3
    assert res_re[0].is_available is True


def test_list_offerings_null_provider_platform_scope_overrides(monkeypatch) -> None:
    monkeypatch.setenv("GPU_INVENTORY_SYNC_ENABLED", "true")
    provider = MockGpuProvider()
    lid = "fac4a3f4-9664-48a7-8dfe-6de145fcbbd9"
    listing = {
        "id": lid,
        "provider_id": None,
        "name": "GB200 / GB300 (Mock)",
        "gpu_model": "GB200",
        "vram": "192GB",
        "region": "default",
        "quantity": 4,
        "hourly_price": 450.0,
        "currency": "INR",
        "status": "available",
    }

    # 1. Individual Pause + Individual Maintenance under 'platform' scope -> 2 available
    overrides = [
        {"provider_id": "platform", "gpu_id": f"mock-listing-{lid}-0", "status": "paused"},
        {"provider_id": "platform", "gpu_id": f"mock-listing-{lid}-1", "status": "maintenance"},
    ]
    with (
        patch.object(MockGpuProvider, "_fetch_active_gpu_listings", return_value=[listing]),
        patch("gpu_health.capacity_service.list_capacity_overrides", return_value=overrides),
    ):
        res = asyncio.run(provider.list_offerings())
    assert res[0].available_quantity == 2
    assert res[0].is_available is True

    # 2. Restore one instance to Available -> 3 available
    overrides[0]["status"] = "available"
    with (
        patch.object(MockGpuProvider, "_fetch_active_gpu_listings", return_value=[listing]),
        patch("gpu_health.capacity_service.list_capacity_overrides", return_value=overrides),
    ):
        res_restored = asyncio.run(provider.list_offerings())
    assert res_restored[0].available_quantity == 3

    # 3. Parent listing Paused -> 0 available; Reactivated -> 3 available
    listing["status"] = "paused"
    with (
        patch.object(MockGpuProvider, "_fetch_active_gpu_listings", return_value=[listing]),
        patch("gpu_health.capacity_service.list_capacity_overrides", return_value=overrides),
    ):
        assert asyncio.run(provider.list_offerings())[0].available_quantity == 0

    listing["status"] = "available"
    with (
        patch.object(MockGpuProvider, "_fetch_active_gpu_listings", return_value=[listing]),
        patch("gpu_health.capacity_service.list_capacity_overrides", return_value=overrides),
    ):
        assert asyncio.run(provider.list_offerings())[0].available_quantity == 3
