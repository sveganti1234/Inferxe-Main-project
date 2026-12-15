"""Unit tests for Phase 4D: FastAPI LLM Health API endpoints."""

from __future__ import annotations

from typing import Generator

from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from backend.llm_adapters.base import BaseLlmProvider, LlmAuthenticationError
from backend.llm_adapters.capabilities import LlmProviderStatusEnum
from backend.llm_adapters.mock import MockLlmProvider
from backend.llm_adapters.registry import LlmProviderRegistry
from backend.llm_adapters.types import (
    LlmChatRequest,
    LlmChatResponse,
    LlmModelInfo,
    LlmProviderHealthCheckResult,
)
from backend.llm_health.core.engine import LlmHealthEngine
from backend.llm_health.models import LlmHealthCheckRecord
from backend.llm_health.routes import get_db, router as llm_health_router
from backend.llm_health.service import LlmHealthService, get_llm_health_service


class _AuthFailProvider(BaseLlmProvider):
    @property
    def provider_id(self) -> str:
        return "broken"

    @property
    def display_name(self) -> str:
        return "Broken LLM"

    async def list_models(self) -> list[LlmModelInfo]:
        return []

    async def chat(self, request: LlmChatRequest) -> LlmChatResponse:
        return LlmChatResponse(provider_id="broken", model=request.model, content="")

    async def health_check(self) -> LlmProviderHealthCheckResult:
        raise LlmAuthenticationError("401 Bearer sk-secret-9999", provider_id="broken")


def _build_test_app(*, include_broken: bool = False):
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

    enabled = ["mock", "broken"] if include_broken else ["mock"]
    registry = LlmProviderRegistry(enabled=enabled, discover_plugins=False)
    registry.register(MockLlmProvider())
    if include_broken:
        registry.register(_AuthFailProvider())

    service = LlmHealthService(
        engine=LlmHealthEngine(registry=registry),
        session_factory=SessionLocal,
    )

    app = FastAPI()
    app.include_router(llm_health_router)
    app.dependency_overrides[get_db] = _override_db
    app.dependency_overrides[get_llm_health_service] = lambda: service
    return app, db_engine


def test_empty_health_and_404_unknown_provider() -> None:
    app, db_engine = _build_test_app()
    try:
        client = TestClient(app)
        res = client.get("/api/v1/llm/health/")
        assert res.status_code == 200
        body = res.json()
        assert body["overall_status"] == "unknown"
        assert body["total_providers"] == 0

        res404 = client.get("/api/v1/llm/health/providers/unknown")
        assert res404.status_code == 404
    finally:
        db_engine.dispose()


def test_post_check_get_latest_and_history_filters() -> None:
    app, db_engine = _build_test_app(include_broken=True)
    try:
        client = TestClient(app)

        # Persist=False does not write history
        res_no_persist = client.post(
            "/api/v1/llm/health/check",
            json={"persist_history": False},
        )
        assert res_no_persist.status_code == 200
        assert client.get("/api/v1/llm/health/history").json()["total_returned"] == 0

        # Persist=True writes history and redacts secrets
        res_check = client.post(
            "/api/v1/llm/health/check",
            json={"persist_history": True},
        )
        assert res_check.status_code == 200
        check_body = res_check.json()
        assert check_body["total_providers"] == 2
        assert check_body["healthy_count"] == 1
        assert check_body["unhealthy_count"] == 1
        assert "sk-secret-9999" not in res_check.text

        # GET / returns latest persisted
        res_latest = client.get("/api/v1/llm/health/")
        assert res_latest.status_code == 200
        assert res_latest.json()["total_providers"] == 2

        # GET /providers/mock
        res_mock = client.get("/api/v1/llm/health/providers/mock")
        assert res_mock.status_code == 200
        assert res_mock.json()["status"] == "healthy"

        # GET /history with filters and pagination
        res_hist = client.get("/api/v1/llm/health/history?provider_id=mock&status=healthy&limit=1&offset=0")
        assert res_hist.status_code == 200
        hist_body = res_hist.json()
        assert hist_body["total_returned"] == 1
        assert hist_body["items"][0]["provider_id"] == "mock"

        # Invalid pagination
        assert client.get("/api/v1/llm/health/history?limit=0").status_code == 422
        assert client.get("/api/v1/llm/health/history?offset=-1").status_code == 422
    finally:
        db_engine.dispose()


def test_admin_auth_required_when_mounted_with_require_admin_session() -> None:
    from backend.inference.main import app as main_app

    client = TestClient(main_app)
    res = client.get("/api/v1/llm/health/")
    assert res.status_code in (401, 403)
