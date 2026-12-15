"""
SQLAlchemy ORM Model for LLM Health Check History
=================================================
Cross-database compatible (PostgreSQL native UUID, SQLite CHAR(36) for testing).
Persists historical LLM health evaluation reports, scores, check results, and
sanitized error details.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import Boolean, Column, DateTime, Float, Index, JSON, String
from sqlalchemy.dialects.postgresql import UUID as PG_UUID
from sqlalchemy.types import CHAR, TypeDecorator

try:
    from inference.database import Base
except ImportError:
    from sqlalchemy.orm import declarative_base

    Base = declarative_base()


class GUID(TypeDecorator):
    """Platform-independent GUID type (PostgreSQL UUID / SQLite CHAR(36))."""

    impl = CHAR
    cache_ok = True

    def load_dialect_impl(self, dialect):
        if dialect.name == "postgresql":
            return dialect.type_descriptor(PG_UUID(as_uuid=True))
        return dialect.type_descriptor(CHAR(36))

    def process_bind_param(self, value, dialect):
        if value is None:
            return value
        if dialect.name == "postgresql":
            return str(value)
        if not isinstance(value, uuid.UUID):
            return str(uuid.UUID(str(value)))
        return str(value)

    def process_result_value(self, value, dialect):
        if value is None:
            return value
        if not isinstance(value, uuid.UUID):
            return uuid.UUID(str(value))
        return value


_existing_table = Base.metadata.tables.get("llm_health_check_history")

if _existing_table is not None:
    class LlmHealthCheckRecord(Base):  # type: ignore[no-redef]
        """Historical health check record for an LLM provider (reuses existing table)."""

        __table__ = _existing_table
else:
    class LlmHealthCheckRecord(Base):
        """Historical health check record for an LLM provider."""

        __tablename__ = "llm_health_check_history"

        id = Column(GUID(), primary_key=True, default=uuid.uuid4)
        provider_id = Column(String(64), nullable=False, index=True)
        display_name = Column(String(128), nullable=False)
        status = Column(String(32), nullable=False, index=True)
        score = Column(Float, nullable=True)
        latency_ms = Column(Float, nullable=True)
        configured = Column(Boolean, nullable=False, default=False)
        enabled = Column(Boolean, nullable=False, default=True)
        check_results = Column(JSON, nullable=False, default=list)
        errors = Column(JSON, nullable=False, default=list)
        checked_at = Column(
            DateTime(timezone=True),
            nullable=False,
            default=lambda: datetime.now(timezone.utc),
            index=True,
        )
