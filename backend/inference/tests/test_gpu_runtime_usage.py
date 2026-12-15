"""GPU runtime usage: a closed run (running -> stopped/terminated/failed) writes one usage_records row with runtime,
hourly rate and pro-rata amount, marked unbilled. In-memory repository and the mock provider; no network, no database."""
import json
import sys
import uuid
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import pytest  # noqa: E402

from inference.gpu_deployment_service import record_run_usage, run_usage_row  # noqa: E402
from inference.supabase_config import SupabaseSettings  # noqa: E402
from inference.supabase_deployments import SupabaseDeploymentRepository  # noqa: E402
from inference.tests.test_gpu_deployments import InMemoryDeploymentRepo, _mock, make_service  # noqa: E402

SAVED = {"id": str(uuid.uuid4()), "user_id": "alice", "organization_id": None, "gpu_model": "L4", "status": "stopped",
         "hourly_rate": 60, "currency": "INR", "provider_id": "mock", "provider_instance_id": "i-1",
         "started_at": "2026-12-11T10:00:00+00:00", "stopped_at": "2026-12-11T11:30:00+00:00"}


class UsageRepo(InMemoryDeploymentRepo):
    def __init__(self, fail=False):
        super().__init__()
        self.usage, self.fail = {}, fail

    def record_usage(self, row):
        if self.fail:
            raise RuntimeError("usage table down")
        self.usage.setdefault(row["id"], row)  # same id: ignored, like resolution=ignore-duplicates


def test_a_closed_run_is_priced_pro_rata_and_unbilled():
    row = run_usage_row("running", SAVED)
    assert (row["duration_seconds"], row["amount"], row["currency"], row["deployment_id"]) == (5400.0, 90.0, "INR", SAVED["id"])
    assert row["metadata"]["billing_status"] == "unbilled" and row["metadata"]["verified"] is True
    assert row["id"] == run_usage_row("running", dict(SAVED))["id"]  # deterministic: a repeat write is a no-op
    assert run_usage_row("running", {**SAVED, "started_at": "2026-12-11T12:00:00+00:00"})["id"] != row["id"]  # next run


@pytest.mark.parametrize("prior, saved", [
    ("provisioning", SAVED),                    # never ran (an old started_at from a previous run must not count)
    ("stopped", SAVED),                         # already closed
    ("running", {**SAVED, "status": "running"}),
    ("running", {**SAVED, "started_at": None}),
    ("running", None),                          # the conditional update did not apply
])
def test_nothing_is_recorded_unless_a_running_deployment_just_stopped(prior, saved):
    assert run_usage_row(prior, saved) is None


def test_sub_cent_rates_keep_four_decimals():
    row = run_usage_row("running", {**SAVED, "hourly_rate": 0.165, "stopped_at": "2026-12-11T10:01:00+00:00"})
    assert row["amount"] == 0.0028  # 0.165 / 60


def _service(repo):
    service, _, _, registry = make_service()
    service.repo = repo
    return service, registry


def test_stop_then_terminate_after_resume_records_two_runs():
    repo = UsageRepo()
    service, _ = _service(repo)
    dep = service.create("alice", name="x", model_name="m", gpu_id="l4")
    service.stop("alice", dep["id"])
    service.resume("alice", dep["id"])
    service.terminate("alice", dep["id"])
    service.terminate("alice", dep["id"])  # idempotent: no third row
    rows = list(repo.usage.values())
    assert len(rows) == 2 and all(r["user_id"] == "alice" and r["deployment_id"] == dep["id"] for r in rows)
    assert [r["metadata"]["end_status"] for r in rows] == ["stopped", "terminated"]
    assert all(r["metadata"]["verified"] for r in rows)


def test_an_instance_gone_at_the_provider_is_recorded_unverified():
    repo = UsageRepo()
    service, registry = _service(repo)
    dep = service.create("alice", name="x", model_name="m", gpu_id="l4")
    _mock(registry)._instances.clear()
    assert service.get("alice", dep["id"])["status"] == "terminated"
    (row,) = repo.usage.values()
    assert row["metadata"]["verified"] is False


def test_a_stop_the_provider_did_not_confirm_is_recorded_unverified():
    from unittest.mock import AsyncMock
    from providers.base import ProviderError
    repo = UsageRepo()
    service, registry = _service(repo)
    dep = service.create("alice", name="x", model_name="m", gpu_id="l4")
    _mock(registry).get_instance_status = AsyncMock(side_effect=ProviderError("status down", provider_id="mock"))
    assert service.stop("alice", dep["id"])["status"] == "stopped"  # fallback status: our clock, not the provider's
    (row,) = repo.usage.values()
    assert row["metadata"]["verified"] is False


def test_a_new_run_clears_the_previous_stop_time():
    repo = UsageRepo()
    service, _ = _service(repo)
    dep = service.create("alice", name="x", model_name="m", gpu_id="l4")
    service.stop("alice", dep["id"])
    assert service.resume("alice", dep["id"])["stopped_at"] is None


def test_a_reconciler_clean_up_stop_is_recorded_unverified():
    from inference.deployment_reconciler import _conditional_update
    repo = UsageRepo()
    service, _ = _service(repo)
    dep = service.create("alice", name="x", model_name="m", gpu_id="l4")
    _conditional_update(repo, "alice", dep["id"], ("running",), {"status": "terminated", "stopped_at": "2099-01-01T00:00:00+00:00"})
    (row,) = repo.usage.values()
    assert row["metadata"]["verified"] is False


def test_a_usage_write_failure_never_fails_the_lifecycle_call():
    service, _ = _service(UsageRepo(fail=True))
    dep = service.create("alice", name="x", model_name="m", gpu_id="l4")
    assert service.stop("alice", dep["id"])["status"] == "stopped"


def test_a_repository_without_usage_support_is_skipped():
    record_run_usage(InMemoryDeploymentRepo(), "running", SAVED)  # no record_usage method: nothing to do, no error


def test_the_supabase_repository_posts_to_usage_records_ignoring_duplicates():
    calls = []

    def transport(method, url, headers, body, timeout):
        calls.append((method, url, headers.get("Prefer"), json.loads(body)))
        return 201, {}, b""

    repo = SupabaseDeploymentRepository(settings=SupabaseSettings(url="https://usage-test.supabase.co", service_role_key="sb_secret_" + "mock"),
                                        transport=transport)
    row = run_usage_row("running", SAVED)
    repo.record_usage(row)
    method, url, prefer, body = calls[0]
    assert method == "POST" and "/rest/v1/usage_records" in url and prefer == "resolution=ignore-duplicates,return=minimal"
    assert body["id"] == row["id"]
