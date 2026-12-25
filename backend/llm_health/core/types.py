"""
LLM Health Check Engine Core Types
==================================
Standardized Pydantic models and enums for LLM provider health monitoring.
Completely independent of GPU health types, FastAPI, and database models.
"""

from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum
from typing import Any, Dict, List, Optional

from pydantic import BaseModel, ConfigDict, Field


class LlmHealthStatus(str, Enum):
    """Overall health classification for an LLM provider or system."""

    HEALTHY = "healthy"
    DEGRADED = "degraded"
    UNHEALTHY = "unhealthy"
    UNKNOWN = "unknown"


class LlmCheckStatus(str, Enum):
    """Outcome of an individual LLM health check."""

    PASSED = "passed"
    WARNING = "warning"
    FAILED = "failed"
    UNSUPPORTED = "unsupported"
    UNAVAILABLE = "unavailable"


class LlmCheckResult(BaseModel):
    """Standardized output of a single LLM health check."""

    check_name: str
    status: LlmCheckStatus
    message: str = ""
    latency_ms: Optional[float] = None
    details: Dict[str, Any] = Field(default_factory=dict)
    error: Optional[str] = None


class LlmProviderHealthReport(BaseModel):
    """Aggregated health report for a single LLM provider."""

    provider_id: str
    display_name: str
    status: LlmHealthStatus
    score: Optional[float] = None
    configured: bool = False
    enabled: bool = True
    latency_ms: Optional[float] = None
    check_results: List[LlmCheckResult] = Field(default_factory=list)
    supported_checks: List[str] = Field(default_factory=list)
    unsupported_checks: List[str] = Field(default_factory=list)
    errors: List[str] = Field(default_factory=list)
    checked_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))


class LlmModelHealthReport(BaseModel):
    """Health report for one model of an LLM provider (persisted to llm_model_health_check_history, 049).

    provider_id is the LLM adapter registry id (e.g. 'nvidia', 'openai_compatible', 'mock').
    """

    model_config = ConfigDict(protected_namespaces=())

    provider_id: str
    model_id: str
    display_name: str
    status: LlmHealthStatus
    score: Optional[float] = None
    configured: bool = False
    enabled: bool = True
    latency_ms: Optional[float] = None
    check_results: List[LlmCheckResult] = Field(default_factory=list)
    errors: List[str] = Field(default_factory=list)
    checked_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))


class LlmSystemHealthReport(BaseModel):
    """Aggregated health report across all evaluated LLM providers."""

    overall_status: LlmHealthStatus
    total_providers: int = 0
    healthy_count: int = 0
    degraded_count: int = 0
    unhealthy_count: int = 0
    unknown_count: int = 0
    providers: List[LlmProviderHealthReport] = Field(default_factory=list)
    # Filled only when model checks were requested (include_models); provider counts above are unchanged by them.
    models: List[LlmModelHealthReport] = Field(default_factory=list)
    checked_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    persisted: Optional[bool] = None
    persistence_warning: Optional[str] = None
