"""Model-level LLM health (llm_model_health_check_history, migration 049): engine, persistence and admin routes.

Mock-based only: no provider credentials or network. Provider ids are LLM adapter registry ids ('mock' here).
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from typing import Generator, List

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from backend.llm_adapters.base import LlmUnavailableError
from backend.llm_adapters.mock import MockLlmProvider
from backend.llm_adapters.registry import LlmProviderRegistry
from backend.llm_adapters.types import LlmChatRequest, LlmChatResponse, LlmModelInfo
from backend.llm_health.core.config import LlmHealthThresholds
from backend.llm_health.core.engine import LlmHealthEngine
from backend.llm_health.core.types import LlmCheckStatus, LlmHealthStatus, LlmModelHealthReport
from backend.llm_health.models import LlmHealthCheckRecord, LlmModelHealthCheckRecord
from backend.llm_health.routes import get_db, router as llm_health_router
from backend.llm_health.service import LlmHealthService, get_llm_health_service


class CountingMock(MockLlmProvider):
    """The mock adapter, recording chat calls (a chat call is paid inference on a real provider)."""

    def __init__(self, models: List[LlmModelInfo] | None = None) -> None:
        super().__init__(models)
        self.chat_requests: List[LlmChatRequest] = []

    async def chat(self, request: LlmChatRequest) -> LlmChatResponse:
        self.chat_requests.append(request)
        return await super().chat(request)


class ListingDown(CountingMock):
    async def list_models(self) -> List[LlmModelInfo]:
        raise LlmUnavailableError("upstream 503 Bearer sk-secret-1234", provider_id="mock")


def _models(n: int) -> List[LlmModelInfo]:
    return [LlmModelInfo(model_id=f"m-{i}", provider_id="mock", display_name=f"Model {i}") for i in range(n)]


def _engine(provider: CountingMock, *, enabled: bool = True, **thresholds) -> LlmHealthEngine:
    registry = LlmProviderRegistry(enabled=["mock"] if enabled else [], discover_plugins=False)
    registry.register(provider)
    return LlmHealthEngine(registry=registry, thresholds=LlmHealthThresholds(**thresholds))


def run(coro):
    return asyncio.run(coro)


# ── Engine ────────────────────────────────────────────────────────────────────


def test_listing_check_is_the_default_and_never_calls_chat() -> None:
    provider = CountingMock()
    reports = run(_engine(provider).check_models("mock"))
    assert [(r.provider_id, r.model_id, r.status) for r in reports] == [
        ("mock", "mock-llm-7b", LlmHealthStatus.HEALTHY),
        ("mock", "mock-llm-70b", LlmHealthStatus.HEALTHY),
    ]
    assert all([c.check_name for c in r.check_results] == ["availability"] for r in reports)
    assert all(r.score == 100.0 and r.latency_ms is not None for r in reports)
    assert provider.chat_requests == []


def test_probe_only_when_enabled_is_one_token_and_bounded_by_the_model_limit() -> None:
    provider = CountingMock(_models(5))
    reports = run(_engine(provider, model_probe_enabled=True, max_models_per_provider=2).check_models("mock"))
    assert [r.model_id for r in reports] == ["m-0", "m-1"]
    assert [c.check_name for c in reports[0].check_results] == ["availability", "probe"]
    assert [(r.model, r.max_tokens) for r in provider.chat_requests] == [("m-0", 1), ("m-1", 1)]

    # An explicit per-call probe=False wins over the threshold, and explicit ids obey the same limit.
    provider.chat_requests.clear()
    run(_engine(provider, model_probe_enabled=True, max_models_per_provider=2).check_models(
        "mock", ["m-0", "m-1", "m-2"], probe=False))
    assert provider.chat_requests == []


def test_unlisted_model_is_unhealthy_and_is_never_probed() -> None:
    provider = CountingMock()
    [report] = run(_engine(provider, model_probe_enabled=True).check_models("mock", ["gone-model"]))
    assert report.status == LlmHealthStatus.UNHEALTHY
    assert report.check_results[0].status == LlmCheckStatus.FAILED
    assert report.errors and "not listed" in report.errors[0]
    assert provider.chat_requests == []


def test_listing_failure_is_reported_per_requested_model_with_secrets_removed() -> None:
    provider = ListingDown()
    engine = _engine(provider)
    assert run(engine.check_models("mock")) == []  # nothing listed: the provider-level report records the outage
    [report] = run(engine.check_models("mock", ["mock-llm-7b"]))
    assert report.status == LlmHealthStatus.UNHEALTHY
    assert "sk-secret-1234" not in " ".join(report.errors)


def test_unknown_disabled_and_unconfigured_providers_are_handled() -> None:
    assert run(_engine(CountingMock()).check_models("no-such-provider")) == []
    disabled = _engine(CountingMock(), enabled=False)
    assert run(disabled.check_models("mock")) == []
    [unknown] = run(disabled.check_models("mock", ["mock-llm-7b"]))
    assert (unknown.status, unknown.score, unknown.enabled) == (LlmHealthStatus.UNKNOWN, None, False)


def test_a_slow_probe_degrades_the_model() -> None:
    class Slow(CountingMock):
        async def chat(self, request: LlmChatRequest) -> LlmChatResponse:
            response = await super().chat(request)
            return response.model_copy(update={"latency_ms": 2000.0})

    [report, _] = run(_engine(Slow(), model_probe_enabled=True).check_models("mock"))
    assert report.status == LlmHealthStatus.DEGRADED
    assert report.latency_ms == 2000.0  # the probe's latency is the model's latency


def test_check_all_adds_models_only_when_asked_and_keeps_provider_counts() -> None:
    engine = _engine(CountingMock())
    plain = run(engine.check_all())
    assert plain.models == []
    with_models = run(engine.check_all(include_models=True))
    assert [m.model_id for m in with_models.models] == ["mock-llm-7b", "mock-llm-70b"]
    assert (with_models.total_providers, with_models.healthy_count) == (plain.total_providers, plain.healthy_count)


def test_threshold_validation_rejects_a_zero_model_limit() -> None:
    with pytest.raises(ValueError):
        LlmHealthThresholds(max_models_per_provider=0)


# ── Service + routes (in-memory SQLite stands in for the 049 table) ────────────


def _app(provider: CountingMock):
    db_engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    LlmHealthCheckRecord.__table__.create(bind=db_engine)
    LlmModelHealthCheckRecord.__table__.create(bind=db_engine)
    SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=db_engine)

    def _override_db() -> Generator[Session, None, None]:
        db = SessionLocal()
        try:
            yield db
        finally:
            db.close()

    service = LlmHealthService(engine=_engine(provider), session_factory=SessionLocal)
    app = FastAPI()
    app.include_router(llm_health_router)
    app.dependency_overrides[get_db] = _override_db
    app.dependency_overrides[get_llm_health_service] = lambda: service
    return TestClient(app), service, db_engine, SessionLocal


def test_routes_check_with_models_persist_and_return_latest_and_history() -> None:
    client, _, db_engine, SessionLocal = _app(CountingMock())
    try:
        plain = client.post("/api/v1/llm/health/check")
        assert plain.status_code == 200 and plain.json()["models"] == []
        assert client.get("/api/v1/llm/health/models").json() == {"total_models": 0, "items": []}

        for _ in range(2):
            res = client.post("/api/v1/llm/health/check?include_models=true")
            assert res.status_code == 200
            assert res.json()["persisted"] is True
            assert [m["model_id"] for m in res.json()["models"]] == ["mock-llm-7b", "mock-llm-70b"]

        latest = client.get("/api/v1/llm/health/models").json()
        assert latest["total_models"] == 2
        assert {(i["provider_id"], i["model_id"], i["status"]) for i in latest["items"]} == {
            ("mock", "mock-llm-7b", "healthy"), ("mock", "mock-llm-70b", "healthy")}
        assert all(i["check_results"][0]["check_name"] == "availability" for i in latest["items"])

        history = client.get("/api/v1/llm/health/models/history?provider_id=mock&model_id=mock-llm-7b").json()
        assert history["total_returned"] == 2
        assert client.get("/api/v1/llm/health/models/history?limit=1").json()["total_returned"] == 1
        assert client.get("/api/v1/llm/health/models/history?status=unhealthy").json()["total_returned"] == 0
        assert client.get("/api/v1/llm/health/models/history?limit=0").status_code == 422
        assert client.get("/api/v1/llm/health/models?provider_id=other").json()["total_models"] == 0

        with SessionLocal() as s:
            assert s.query(LlmModelHealthCheckRecord).count() == 4
            assert s.query(LlmHealthCheckRecord).count() == 3  # provider-level history keeps working
    finally:
        db_engine.dispose()


def test_latest_is_the_newest_record_per_model() -> None:
    _, service, db_engine, _ = _app(CountingMock())
    try:
        old = datetime.now(timezone.utc) - timedelta(hours=1)
        for status, at in ((LlmHealthStatus.UNHEALTHY, old), (LlmHealthStatus.HEALTHY, old + timedelta(minutes=30))):
            service.persist_model_report(LlmModelHealthReport(
                provider_id="mock", model_id="mock-llm-7b", display_name="Mock 7B", status=status,
                configured=True, enabled=True, checked_at=at))
        [latest] = service.get_latest_model_statuses()
        assert latest["status"] == "healthy"
        assert [r["status"] for r in service.get_model_history(model_id="mock-llm-7b")] == ["healthy", "unhealthy"]
    finally:
        db_engine.dispose()


def test_persistence_failures_do_not_fail_the_check_and_overlong_ids_are_skipped() -> None:
    client, service, db_engine, _ = _app(CountingMock())
    try:
        too_long = LlmModelHealthReport(provider_id="mock", model_id="x" * 161, display_name="x",
                                        status=LlmHealthStatus.HEALTHY, configured=True, enabled=True)
        assert service.persist_model_report(too_long) is None
        LlmModelHealthCheckRecord.__table__.drop(bind=db_engine)  # the table vanishing mid-run (e.g. 049 missing)
        res = client.post("/api/v1/llm/health/check?include_models=true")
        assert res.status_code == 200
        assert res.json()["persisted"] is False
        assert res.json()["persistence_warning"]
    finally:
        db_engine.dispose()


def test_model_health_routes_are_admin_only_in_the_real_app() -> None:
    from backend.inference.main import app as main_app

    client = TestClient(main_app)
    for method, path in (("get", "/api/v1/llm/health/models"), ("get", "/api/v1/llm/health/models/history"),
                         ("post", "/api/v1/llm/health/check?include_models=true")):
        assert getattr(client, method)(path).status_code in (401, 403), path
