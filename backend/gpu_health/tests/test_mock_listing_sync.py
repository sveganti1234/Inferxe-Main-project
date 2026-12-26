"""Focused Phase 2 tests for MockGpuCollector.sync_from_listings and GpuHealthService."""

from unittest.mock import patch

from gpu_health.collectors.mock_collector import MockGpuCollector
from gpu_health.service import GpuHealthService


def test_sync_from_listings_null_and_non_null_providers_and_quantity() -> None:
    collector = MockGpuCollector(include_test_fixtures=True)
    initial_fixture_count = len(collector._devices)

    listings = [
        {
            "id": "11111111-1111-1111-1111-111111111111",
            "provider_id": None,
            "name": "Platform B200",
            "gpu_model": "B200",
            "vram": "192GB",
            "architecture": "Blackwell",
            "quantity": 3,
            "status": "available",
        },
        {
            "id": "22222222-2222-2222-2222-222222222222",
            "provider_id": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            "name": "Provider MI300X",
            "gpu_model": "MI300X",
            "vram": "192GB",
            "architecture": "CDNA3",
            "quantity": 2,
            "status": "paused",
        },
    ]

    res1 = collector.sync_from_listings(listings, active_deployments_by_listing={})
    assert res1 == {"added": 5, "removed": 0, "active": 5}
    assert len(collector._devices) == initial_fixture_count + 5
    assert "mock-listing-11111111-1111-1111-1111-111111111111-0" in collector._devices
    assert "mock-listing-11111111-1111-1111-1111-111111111111-2" in collector._devices
    assert "mock-listing-22222222-2222-2222-2222-222222222222-1" in collector._devices
    # Existing fixtures preserved
    assert "mock-gpu-0" in collector._devices
    assert "sample-gpu-101" in collector._devices

    # Idempotent repeated sync
    res2 = collector.sync_from_listings(listings, active_deployments_by_listing={})
    assert res2 == {"added": 0, "removed": 0, "active": 5}

    # Quantity increase (3 -> 4) and decrease (2 -> 1)
    listings[0]["quantity"] = 4
    listings[1]["quantity"] = 1
    res3 = collector.sync_from_listings(listings, active_deployments_by_listing={})
    assert res3 == {"added": 1, "removed": 1, "active": 5}
    assert "mock-listing-11111111-1111-1111-1111-111111111111-3" in collector._devices
    assert "mock-listing-22222222-2222-2222-2222-222222222222-1" not in collector._devices

    # Retired listing ('unavailable') removes its simulated nodes when no active deployments
    listings[0]["status"] = "unavailable"
    res4 = collector.sync_from_listings(listings, active_deployments_by_listing={})
    assert res4 == {"added": 0, "removed": 4, "active": 1}


def test_active_deployments_protect_simulated_instances_and_fail_safe() -> None:
    collector = MockGpuCollector(include_test_fixtures=False)
    lid = "44444444-4444-4444-4444-444444444444"
    collector.sync_from_listings(
        [{"id": lid, "provider_id": None, "gpu_model": "H100", "quantity": 4, "status": "available"}],
        active_deployments_by_listing={},
    )
    assert sum(1 for k in collector._devices if k.startswith(f"mock-listing-{lid}-")) == 4

    # 1. Deployment query failure (None) must NOT prune existing simulated instances
    res_fail = collector.sync_from_listings([], active_deployments_by_listing=None)
    assert res_fail["removed"] == 0
    assert sum(1 for k in collector._devices if k.startswith(f"mock-listing-{lid}-")) == 4

    # 2. Unavailable listing with 2 active deployments protects -0 and -1
    res_unavail = collector.sync_from_listings([], active_deployments_by_listing={lid: 2})
    assert res_unavail["removed"] == 2
    assert f"mock-listing-{lid}-0" in collector._devices
    assert f"mock-listing-{lid}-1" in collector._devices

    # 3. Active deployments exceeding max_nodes_per_listing still keeps all active instances
    res_cap = collector.sync_from_listings(
        [{"id": lid, "provider_id": None, "gpu_model": "H100", "quantity": 1, "status": "available"}],
        max_nodes_per_listing=1,
        active_deployments_by_listing={lid: 3},
    )
    assert f"mock-listing-{lid}-2" in collector._devices


def test_per_instance_health_isolation() -> None:
    collector = MockGpuCollector(include_test_fixtures=False)
    collector.sync_from_listings([
        {"id": "33333333-3333-3333-3333-333333333333", "provider_id": None, "gpu_model": "H100", "quantity": 2, "status": "available"}
    ])
    # Mark only instance -0 as failing allocation; -1 remains healthy
    collector._allocation_failures["mock-listing-33333333-3333-3333-3333-333333333333-0"] = True
    assert collector._allocation_failures.get("mock-listing-33333333-3333-3333-3333-333333333333-1", False) is False


def test_inventory_sync_kill_switch(monkeypatch) -> None:
    monkeypatch.setenv("GPU_INVENTORY_SYNC_ENABLED", "false")
    assert GpuHealthService._is_inventory_sync_enabled() is False
    monkeypatch.setenv("GPU_INVENTORY_SYNC_ENABLED", "true")
    assert GpuHealthService._is_inventory_sync_enabled() is True
