"""GpuHealthService persists reports and reads them back; it never creates tables in a non-local database."""
import asyncio
from datetime import datetime, timezone
from unittest.mock import patch

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from gpu_health.core.types import AvailabilityStatus, GpuDeviceInfo, HealthReport, HealthStatus
from gpu_health.models import Base, GpuHealthRecord
from gpu_health.service import GpuHealthService


def _report(gpu_id="gpu-test-0", status=HealthStatus.HEALTHY):
    return HealthReport.model_construct(
        gpu_id=gpu_id,
        device_info=GpuDeviceInfo.model_construct(
            gpu_id=gpu_id,
            total_vram_bytes=0,
            vendor="test",
            model="test-model",
        ),
        overall_status=status, health_score=97.5, availability_status=AvailabilityStatus.AVAILABLE,
        is_deployment_ready=True, individual_checks=[], recommendations=["none"],
        execution_duration_ms=12.0, timestamp=datetime.now(timezone.utc))


def _service():
    engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine, tables=[GpuHealthRecord.__table__])
    return GpuHealthService(db_session_factory=sessionmaker(bind=engine))


def test_persisted_report_is_returned_by_history_with_filters():
    svc = _service()
    assert asyncio.run(svc.persist_health_report(_report("gpu-a")))
    assert asyncio.run(svc.persist_health_report(_report("gpu-b", HealthStatus.WARNING)))
    everything = asyncio.run(svc.get_health_history())
    assert everything["total"] == 2
    only_a = asyncio.run(svc.get_health_history(gpu_id="gpu-a"))
    assert only_a["total"] == 1 and only_a["history"][0]["health_score"] == 97.5
    warnings = asyncio.run(svc.get_health_history(status="WARNING"))
    assert [r["gpu_id"] for r in warnings["history"]] == ["gpu-b"]


def test_no_table_creation_against_a_non_local_database():
    import inference.database as database
    remote = create_engine("postgresql+psycopg2://u:secret@db.example.supabase.co:5432/postgres")  # never connects
    GpuHealthService._local_table_ready = False
    with patch.object(database, "engine", remote), patch.object(Base.metadata, "create_all") as create_all:
        db = GpuHealthService()._get_db()
        assert db is not None
        db.close()
    create_all.assert_not_called()
