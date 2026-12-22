"""Unit tests for Phase 4C: LlmHealthService and SQLAlchemy persistence."""

from __future__ import annotations

import asyncio

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from backend.llm_adapters.mock import MockLlmProvider
from backend.llm_adapters.registry import LlmProviderRegistry
from backend.llm_health.core.engine import LlmHealthEngine
from backend.llm_health.core.types import LlmHealthStatus
from backend.llm_health.models import LlmHealthCheckRecord
from backend.llm_health.service import LlmHealthService


def _make_service():
    engine = create_engine("sqlite:///:memory:")
    LlmHealthCheckRecord.__table__.create(bind=engine)
    Session = sessionmaker(bind=engine)

    registry = LlmProviderRegistry(enabled=["mock"], discover_plugins=False)
    registry.register(MockLlmProvider())
    health_engine = LlmHealthEngine(registry=registry)
    service = LlmHealthService(engine=health_engine, session_factory=Session)
    return engine, service


def test_check_provider_and_system_with_persistence() -> None:
    db_engine, service = _make_service()
    try:
        report = asyncio.run(service.check_provider("mock", persist=True))
        assert report.status == LlmHealthStatus.HEALTHY

        sys_report = asyncio.run(service.check_all(persist=True))
        assert sys_report.total_providers == 1
        assert sys_report.healthy_count == 1

        history = service.get_history(provider_id="mock")
        assert len(history) == 2

        latest = service.get_latest_provider_status("mock")
        assert latest is not None
        assert latest["provider_id"] == "mock"
        assert latest["status"] == "healthy"

        all_latest = service.get_latest_all_statuses()
        assert len(all_latest) == 1
    finally:
        db_engine.dispose()


def test_history_filtering_pagination_and_empty_history() -> None:
    db_engine, service = _make_service()
    try:
        assert service.get_history() == []
        assert service.get_latest_provider_status("mock") is None

        for _ in range(3):
            asyncio.run(service.check_provider("mock", persist=True))

        page1 = service.get_history(provider_id="mock", status="healthy", limit=2, offset=0)
        page2 = service.get_history(provider_id="mock", status="healthy", limit=2, offset=2)
        assert len(page1) == 2
        assert len(page2) == 1
    finally:
        db_engine.dispose()


def test_database_failure_rollback_does_not_break_health_check() -> None:
    registry = LlmProviderRegistry(enabled=["mock"], discover_plugins=False)
    registry.register(MockLlmProvider())
    health_engine = LlmHealthEngine(registry=registry)

    class _BrokenSession:
        def add(self, obj) -> None:
            raise RuntimeError("db write failed sk-secret-1234")

        def commit(self) -> None:
            pass

        def rollback(self) -> None:
            pass

        def close(self) -> None:
            pass

    service = LlmHealthService(engine=health_engine, session_factory=lambda: _BrokenSession())  # type: ignore[arg-type, return-value]
    report = asyncio.run(service.check_provider("mock", persist=True))
    assert report.status == LlmHealthStatus.HEALTHY
    assert report.score == 100.0


def test_check_all_reports_persisted_true_on_commit_success() -> None:
    import asyncio
    from unittest.mock import MagicMock

    registry = LlmProviderRegistry()
    registry.register(MockLlmProvider(), replace=True)
    engine = LlmHealthEngine(registry=registry)
    session = MagicMock()
    service = LlmHealthService(engine=engine, session_factory=lambda: session)

    sys_report = asyncio.run(service.check_all(persist=True))
    assert sys_report.persisted is True
    assert sys_report.persistence_warning is None
    assert sys_report.healthy_count == 1
    session.commit.assert_called_once()
    session.rollback.assert_not_called()


def test_check_all_reports_persisted_false_and_rolls_back_on_commit_failure() -> None:
    import asyncio
    from unittest.mock import MagicMock

    registry = LlmProviderRegistry()
    registry.register(MockLlmProvider(), replace=True)
    engine = LlmHealthEngine(registry=registry)
    session = MagicMock()
    session.commit.side_effect = RuntimeError("EMAXCONNSESSION")
    service = LlmHealthService(engine=engine, session_factory=lambda: session)

    sys_report = asyncio.run(service.check_all(persist=True))
    assert sys_report.persisted is False
    assert sys_report.persistence_warning is not None
    assert "failed" in sys_report.persistence_warning.lower()
    assert sys_report.healthy_count == 1
    assert sys_report.providers[0].status == LlmHealthStatus.HEALTHY
    session.rollback.assert_called_once()
