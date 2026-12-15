"""Unit tests for Phase 4B: LlmHealthCheckRecord SQLAlchemy model."""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

import pytest
from sqlalchemy import create_engine, inspect
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker

from backend.llm_health.models import LlmHealthCheckRecord


def _make_session():
    engine = create_engine("sqlite:///:memory:")
    LlmHealthCheckRecord.__table__.create(bind=engine)
    Session = sessionmaker(bind=engine)
    return engine, Session()


def test_model_creation_guid_json_and_timestamps() -> None:
    engine, session = _make_session()
    try:
        record = LlmHealthCheckRecord(
            provider_id="mock",
            display_name="Mock LLM Provider",
            status="healthy",
            score=100.0,
            latency_ms=1.5,
            configured=True,
            enabled=True,
            check_results=[{"check_name": "connectivity", "status": "passed"}],
            errors=[],
        )
        session.add(record)
        session.commit()
        session.refresh(record)

        assert isinstance(record.id, uuid.UUID)
        assert str(record.provider_id) == "mock"
        assert str(record.status) == "healthy"
        assert float(record.score) == 100.0  # type: ignore[arg-type]
        assert float(record.latency_ms) == 1.5  # type: ignore[arg-type]
        assert list(record.check_results) == [{"check_name": "connectivity", "status": "passed"}]  # type: ignore[arg-type]
        assert list(record.errors) == []  # type: ignore[arg-type]
        assert isinstance(record.checked_at, datetime)
    finally:
        session.close()
        engine.dispose()


def test_nullable_and_required_fields() -> None:
    engine, session = _make_session()
    try:
        # Nullable score and latency_ms allowed (e.g., UNKNOWN status)
        unknown_rec = LlmHealthCheckRecord(
            provider_id="nvidia",
            display_name="NVIDIA NIM",
            status="unknown",
            score=None,
            latency_ms=None,
            configured=False,
            enabled=True,
            check_results=[],
            errors=["Missing credentials"],
        )
        session.add(unknown_rec)
        session.commit()
        assert unknown_rec.score is None
        assert unknown_rec.latency_ms is None

        # Missing required provider_id raises IntegrityError
        bad_rec = LlmHealthCheckRecord(
            provider_id=None,
            display_name="Bad",
            status="unknown",
            configured=False,
            enabled=True,
        )
        session.add(bad_rec)
        with pytest.raises(IntegrityError):
            session.commit()
        session.rollback()
    finally:
        session.close()
        engine.dispose()


def test_multiple_history_records_and_indexes() -> None:
    engine, session = _make_session()
    try:
        t1 = datetime(2026, 12, 15, 10, 0, tzinfo=timezone.utc)
        t2 = datetime(2026, 12, 15, 10, 5, tzinfo=timezone.utc)
        session.add_all(
            [
                LlmHealthCheckRecord(
                    provider_id="nvidia",
                    display_name="NVIDIA NIM",
                    status="healthy",
                    score=100.0,
                    configured=True,
                    enabled=True,
                    checked_at=t1,
                ),
                LlmHealthCheckRecord(
                    provider_id="nvidia",
                    display_name="NVIDIA NIM",
                    status="degraded",
                    score=80.0,
                    configured=True,
                    enabled=True,
                    checked_at=t2,
                ),
            ]
        )
        session.commit()

        rows = (
            session.query(LlmHealthCheckRecord)
            .filter_by(provider_id="nvidia")
            .order_by(LlmHealthCheckRecord.checked_at.asc())
            .all()
        )
        assert len(rows) == 2
        assert [r.status for r in rows] == ["healthy", "degraded"]

        insp = inspect(engine)
        index_names = {idx["name"] for idx in insp.get_indexes("llm_health_check_history")}
        assert "ix_llm_health_check_history_provider_id" in index_names
        assert "ix_llm_health_check_history_checked_at" in index_names
    finally:
        session.close()
        engine.dispose()
