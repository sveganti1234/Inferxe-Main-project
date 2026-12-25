"""
LLM Health Service & Persistence Layer
======================================
Integrates `LlmHealthEngine` with `LlmHealthCheckRecord` SQLAlchemy persistence.
"""

from __future__ import annotations

import logging
from typing import Any, Callable, Dict, List, Optional

from sqlalchemy import and_, func
from sqlalchemy.orm import Session

from backend.llm_adapters.http_client import sanitize_secret_text

from .core.engine import LlmHealthEngine
from .core.types import LlmModelHealthReport, LlmProviderHealthReport, LlmSystemHealthReport
from .models import LlmHealthCheckRecord, LlmModelHealthCheckRecord

logger = logging.getLogger("inferxe.llm_health.service")

try:
    from inference.database import SessionLocal as _DefaultSessionLocal
except ImportError:
    _DefaultSessionLocal = None


def _record_to_dict(record: LlmHealthCheckRecord) -> Dict[str, Any]:
    return {
        "id": str(record.id),
        "provider_id": record.provider_id,
        "display_name": record.display_name,
        "status": record.status,
        "score": record.score,
        "latency_ms": record.latency_ms,
        "configured": record.configured,
        "enabled": record.enabled,
        "check_results": list(record.check_results or []),  # type: ignore[arg-type]
        "errors": list(record.errors or []),  # type: ignore[arg-type]
        "checked_at": record.checked_at.isoformat() if record.checked_at is not None else None,
    }


def _model_record_to_dict(record: LlmModelHealthCheckRecord) -> Dict[str, Any]:
    return {**_record_to_dict(record), "model_id": record.model_id}  # type: ignore[arg-type]


# Column widths of llm_model_health_check_history (migration 049).
_MAX_PROVIDER_ID = 64
_MAX_MODEL_ID = 160
_MAX_DISPLAY_NAME = 160


class LlmHealthService:
    """Service layer coordinating LLM health checks and history persistence."""

    def __init__(
        self,
        engine: Optional[LlmHealthEngine] = None,
        session_factory: Optional[Callable[[], Session]] = None,
    ) -> None:
        self.engine = engine or LlmHealthEngine()
        self._session_factory = session_factory or _DefaultSessionLocal

    def _open_session(self, db: Optional[Session]) -> tuple[Optional[Session], bool]:
        if db is not None:
            return db, False
        if self._session_factory is not None:
            return self._session_factory(), True
        return None, False

    def persist_report(
        self,
        report: LlmProviderHealthReport,
        *,
        db: Optional[Session] = None,
    ) -> Optional[LlmHealthCheckRecord]:
        """Persist a single `LlmProviderHealthReport` without failing the caller."""
        session, owns_session = self._open_session(db)
        if session is None:
            return None
        try:
            record = LlmHealthCheckRecord(
                provider_id=report.provider_id,
                display_name=report.display_name,
                status=report.status.value,
                score=report.score,
                latency_ms=report.latency_ms,
                configured=report.configured,
                enabled=report.enabled,
                check_results=[r.model_dump() for r in report.check_results],
                errors=[sanitize_secret_text(e) for e in report.errors],
                checked_at=report.checked_at,
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record
        except Exception as exc:  # noqa: BLE001
            session.rollback()
            logger.warning(
                "Failed to persist LLM health record for '%s': %s",
                report.provider_id,
                sanitize_secret_text(str(exc)),
            )
            return None
        finally:
            if owns_session:
                session.close()

    def persist_model_report(
        self,
        report: LlmModelHealthReport,
        *,
        db: Optional[Session] = None,
    ) -> Optional[LlmModelHealthCheckRecord]:
        """Persist one model-level report to llm_model_health_check_history without failing the caller."""
        if len(report.provider_id) > _MAX_PROVIDER_ID or len(report.model_id) > _MAX_MODEL_ID:
            # Truncating would file the record under another id; skip it instead.
            logger.warning("Not saving LLM model health for an id longer than the history columns allow.")
            return None
        session, owns_session = self._open_session(db)
        if session is None:
            return None
        try:
            record = LlmModelHealthCheckRecord(
                provider_id=report.provider_id,
                model_id=report.model_id,
                display_name=(report.display_name or report.model_id)[:_MAX_DISPLAY_NAME],
                status=report.status.value,
                score=report.score,
                latency_ms=report.latency_ms,
                configured=report.configured,
                enabled=report.enabled,
                check_results=[r.model_dump() for r in report.check_results],
                errors=[sanitize_secret_text(e) for e in report.errors],
                checked_at=report.checked_at,
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record
        except Exception as exc:  # noqa: BLE001
            try:
                session.rollback()
            except Exception:  # noqa: BLE001 - the original error is the one worth logging
                pass
            logger.warning(
                "Failed to persist LLM model health record for '%s': %s",
                report.provider_id,
                sanitize_secret_text(str(exc)),
            )
            return None
        finally:
            if owns_session:
                session.close()

    async def check_provider(
        self,
        provider_id: str,
        *,
        persist: bool = True,
        db: Optional[Session] = None,
    ) -> LlmProviderHealthReport:
        report = await self.engine.check_provider(provider_id)
        if persist:
            self.persist_report(report, db=db)
        return report

    async def check_models(
        self,
        provider_id: str,
        *,
        model_ids: Optional[List[str]] = None,
        probe: Optional[bool] = None,
        persist: bool = True,
        db: Optional[Session] = None,
    ) -> List[LlmModelHealthReport]:
        reports = await self.engine.check_models(provider_id, model_ids, probe=probe)
        if persist:
            for report in reports:
                self.persist_model_report(report, db=db)
        return reports

    async def check_all(
        self,
        *,
        include_disabled: bool = False,
        include_unconfigured: bool = True,
        include_models: bool = False,
        persist: bool = True,
        db: Optional[Session] = None,
    ) -> LlmSystemHealthReport:
        engine_kwargs: Dict[str, Any] = {
            "include_disabled": include_disabled,
            "include_unconfigured": include_unconfigured,
        }
        if include_models:  # only passed when asked, so engines without model support keep working
            engine_kwargs["include_models"] = True
        sys_report = await self.engine.check_all(**engine_kwargs)
        if persist:
            if not sys_report.providers and not sys_report.models:
                sys_report.persisted = True
            else:
                all_persisted = True
                for report in sys_report.providers:
                    if self.persist_report(report, db=db) is None:
                        all_persisted = False
                for model_report in sys_report.models:
                    if self.persist_model_report(model_report, db=db) is None:
                        all_persisted = False
                sys_report.persisted = all_persisted
                if not all_persisted:
                    sys_report.persistence_warning = (
                        "Health check completed, but saving history to the database failed."
                    )
        return sys_report

    def get_latest_provider_status(
        self,
        provider_id: str,
        *,
        db: Optional[Session] = None,
    ) -> Optional[Dict[str, Any]]:
        session, owns_session = self._open_session(db)
        if session is None:
            return None
        try:
            row = (
                session.query(LlmHealthCheckRecord)
                .filter(LlmHealthCheckRecord.provider_id == provider_id)
                .order_by(LlmHealthCheckRecord.checked_at.desc())
                .first()
            )
            return _record_to_dict(row) if row is not None else None
        finally:
            if owns_session:
                session.close()

    def get_latest_all_statuses(
        self,
        *,
        db: Optional[Session] = None,
    ) -> List[Dict[str, Any]]:
        session, owns_session = self._open_session(db)
        if session is None:
            return []
        try:
            rows = (
                session.query(LlmHealthCheckRecord)
                .order_by(LlmHealthCheckRecord.checked_at.desc())
                .all()
            )
            latest: Dict[str, Dict[str, Any]] = {}
            for row in rows:
                pid = str(row.provider_id)
                if pid not in latest:
                    latest[pid] = _record_to_dict(row)
            return list(latest.values())
        finally:
            if owns_session:
                session.close()

    def get_history(
        self,
        *,
        provider_id: Optional[str] = None,
        status: Optional[str] = None,
        limit: int = 50,
        offset: int = 0,
        db: Optional[Session] = None,
    ) -> List[Dict[str, Any]]:
        session, owns_session = self._open_session(db)
        if session is None:
            return []
        try:
            query = session.query(LlmHealthCheckRecord)
            if provider_id:
                query = query.filter(LlmHealthCheckRecord.provider_id == provider_id)
            if status:
                query = query.filter(LlmHealthCheckRecord.status == status)
            rows = (
                query.order_by(LlmHealthCheckRecord.checked_at.desc())
                .offset(max(0, offset))
                .limit(max(1, min(limit, 500)))
                .all()
            )
            return [_record_to_dict(r) for r in rows]
        finally:
            if owns_session:
                session.close()

    def get_latest_model_statuses(
        self,
        *,
        provider_id: Optional[str] = None,
        db: Optional[Session] = None,
    ) -> List[Dict[str, Any]]:
        """Latest record per (provider_id, model_id), ordered by provider then model (049's provider/model/time index)."""
        session, owns_session = self._open_session(db)
        if session is None:
            return []
        try:
            M = LlmModelHealthCheckRecord
            latest = session.query(M.provider_id, M.model_id, func.max(M.checked_at).label("checked_at"))
            if provider_id:
                latest = latest.filter(M.provider_id == provider_id)
            latest_sq = latest.group_by(M.provider_id, M.model_id).subquery()
            rows = (
                session.query(M)
                .join(latest_sq, and_(
                    M.provider_id == latest_sq.c.provider_id,
                    M.model_id == latest_sq.c.model_id,
                    M.checked_at == latest_sq.c.checked_at,
                ))
                .order_by(M.provider_id, M.model_id, M.id)
                .all()
            )
            seen: set = set()
            items: List[Dict[str, Any]] = []
            for row in rows:  # two records with the same timestamp: keep one
                key = (row.provider_id, row.model_id)
                if key not in seen:
                    seen.add(key)
                    items.append(_model_record_to_dict(row))
            return items
        finally:
            if owns_session:
                session.close()

    def get_model_history(
        self,
        *,
        provider_id: Optional[str] = None,
        model_id: Optional[str] = None,
        status: Optional[str] = None,
        limit: int = 50,
        offset: int = 0,
        db: Optional[Session] = None,
    ) -> List[Dict[str, Any]]:
        session, owns_session = self._open_session(db)
        if session is None:
            return []
        try:
            M = LlmModelHealthCheckRecord
            query = session.query(M)
            if provider_id:
                query = query.filter(M.provider_id == provider_id)
            if model_id:
                query = query.filter(M.model_id == model_id)
            if status:
                query = query.filter(M.status == status)
            rows = (
                query.order_by(M.checked_at.desc())
                .offset(max(0, offset))
                .limit(max(1, min(limit, 500)))
                .all()
            )
            return [_model_record_to_dict(r) for r in rows]
        finally:
            if owns_session:
                session.close()


_default_service: Optional[LlmHealthService] = None


def get_llm_health_service() -> LlmHealthService:
    """Return the process-wide default LlmHealthService."""
    global _default_service
    if _default_service is None:
        _default_service = LlmHealthService()
    return _default_service
