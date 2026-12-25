"""
Pydantic Schemas for LLM Health API Routes
==========================================
Structured request and response payloads for `/api/v1/llm/health`.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from pydantic import BaseModel, ConfigDict, Field


class LlmHealthCheckRequest(BaseModel):
    """Request payload for triggering an on-demand LLM health check."""

    include_disabled: bool = Field(default=False, description="Include disabled providers")
    include_unconfigured: bool = Field(default=True, description="Include unconfigured providers")
    persist_history: bool = Field(default=True, description="Persist check records to database")


class LlmProviderHealthSummary(BaseModel):
    """Latest persisted health summary for one LLM provider."""

    id: Optional[str] = None
    provider_id: str
    display_name: str
    status: str
    score: Optional[float] = None
    latency_ms: Optional[float] = None
    configured: bool
    enabled: bool
    check_results: List[Dict[str, Any]] = Field(default_factory=list)
    errors: List[str] = Field(default_factory=list)
    checked_at: Optional[str] = None


class LlmSystemHealthSummaryResponse(BaseModel):
    """Aggregated latest persisted health status across all LLM providers."""

    overall_status: str
    total_providers: int
    healthy_count: int
    degraded_count: int
    unhealthy_count: int
    unknown_count: int
    providers: List[LlmProviderHealthSummary] = Field(default_factory=list)


class LlmHealthHistoryResponse(BaseModel):
    """Paginated historical LLM health check records."""

    total_returned: int
    limit: int
    offset: int
    items: List[LlmProviderHealthSummary] = Field(default_factory=list)


class LlmModelHealthSummary(LlmProviderHealthSummary):
    """Persisted health record for one model (llm_model_health_check_history, migration 049)."""

    model_config = ConfigDict(protected_namespaces=())

    model_id: str


class LlmModelHealthLatestResponse(BaseModel):
    """Latest persisted health record per model."""

    total_models: int
    items: List[LlmModelHealthSummary] = Field(default_factory=list)


class LlmModelHealthHistoryResponse(BaseModel):
    """Paginated historical model-level health records."""

    total_returned: int
    limit: int
    offset: int
    items: List[LlmModelHealthSummary] = Field(default_factory=list)
