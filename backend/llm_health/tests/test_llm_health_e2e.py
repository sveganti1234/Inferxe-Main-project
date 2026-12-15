"""End-to-end integration tests: LLM Adapter -> Health Engine -> Service -> API -> DB."""

from __future__ import annotations

from typing import Generator

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from backend.llm_adapters.http_client import LlmHttpConfig
from backend.llm_adapters.mock import MockLlmProvider
from backend.llm_adapters.nvidia import DEFAULT_NVIDIA_BASE_URL, DEFAULT_NVIDIA_MODEL, NvidiaLlmProvider
from backend.llm_adapters.registry import LlmProviderRegistry
from backend.llm_health.core.engine import LlmHealthEngine
from backend.llm_health.models import LlmHealthCheckRecord
from backend.llm_health.routes import get_db, router as llm_health_router
from backend.llm_health.service import LlmHealthService, get_llm_health_service


def _make_e2e_client(nvidia_handler):
    db_engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    LlmHealthCheckRecord.__table__.create(bind=db_engine)
    SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=db_engine)

    def _override_db() -> Generator[Session, None, None]:
        db = SessionLocal()
        try:
            yield db
        finally:
            db.close()

    registry = LlmProviderRegistry(enabled=["mock", "nvidia"], discover_plugins=False)
    registry.register(MockLlmProvider())
    nv_cfg = LlmHttpConfig(
        provider_id="nvidia",
        base_url=DEFAULT_NVIDIA_BASE_URL,
        api_key="nvapi-e2e-secret-9999",
        max_retries=0,
    )
    registry.register(NvidiaLlmProvider(nv_cfg, transport=httpx.MockTransport(nvidia_handler)))

    service = LlmHealthService(
        engine=LlmHealthEngine(registry=registry),
        session_factory=SessionLocal,
    )

    app = FastAPI()
    app.include_router(llm_health_router)
    app.dependency_overrides[get_db] = _override_db
    app.dependency_overrides[get_llm_health_service] = lambda: service
    return TestClient(app), db_engine


def test_e2e_healthy_and_multiple_history_records() -> None:
    client, db_engine = _make_e2e_client(
        lambda r: httpx.Response(200, json={"data": [{"id": DEFAULT_NVIDIA_MODEL}]})
    )
    try:
        res1 = client.post("/api/v1/llm/health/check", json={"persist_history": True})
        assert res1.status_code == 200
        body1 = res1.json()
        assert body1["overall_status"] == "healthy"
        assert body1["healthy_count"] == 2

        res2 = client.post("/api/v1/llm/health/check", json={"persist_history": True})
        assert res2.status_code == 200

        hist = client.get("/api/v1/llm/health/history?provider_id=nvidia").json()
        assert hist["total_returned"] == 2
        assert hist["items"][0]["checked_at"] >= hist["items"][1]["checked_at"]
    finally:
        db_engine.dispose()


def test_e2e_failure_scenarios_and_secret_redaction() -> None:
    # 401 invalid credentials
    c401, db1 = _make_e2e_client(
        lambda r: httpx.Response(401, json={"error": "bad nvapi-e2e-secret-9999"})
    )
    try:
        res = c401.post("/api/v1/llm/health/check", json={"persist_history": True})
        assert res.status_code == 200
        assert res.json()["unhealthy_count"] == 1
        assert "nvapi-e2e-secret-9999" not in res.text

        nv_latest = c401.get("/api/v1/llm/health/providers/nvidia").json()
        assert nv_latest["status"] == "unhealthy"
        assert "nvapi-e2e-secret-9999" not in " ".join(nv_latest["errors"])
    finally:
        db1.dispose()

    # 503 unavailable
    c503, db2 = _make_e2e_client(lambda r: httpx.Response(503, json={"error": "down"}))
    try:
        res = c503.post("/api/v1/llm/health/check", json={"persist_history": True})
        assert res.json()["unhealthy_count"] == 1
    finally:
        db2.dispose()

    # Timeout
    def _timeout(r: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("timed out", request=r)

    cto, db3 = _make_e2e_client(_timeout)
    try:
        res = cto.post("/api/v1/llm/health/check", json={"persist_history": True})
        assert res.json()["unhealthy_count"] == 1
    finally:
        db3.dispose()
