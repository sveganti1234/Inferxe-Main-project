"""
Data Models for LLM Provider Adapter Framework
==============================================
Standardized Pydantic data contracts for model listings, chat requests,
responses, streaming chunks, token usage, and provider health checks.
"""

from datetime import datetime, timezone
from typing import Any, Dict, List, Literal, Optional
from pydantic import BaseModel, ConfigDict, Field


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


class LlmModelInfo(BaseModel):
    """Normalized metadata for a model offered by an LLM provider."""

    model_config = ConfigDict(extra="ignore")

    model_id: str = Field(..., min_length=1, description="Provider-specific model identifier")
    canonical_name: Optional[str] = Field(default=None, description="Canonical cross-provider model name")
    provider_id: str = Field(..., min_length=1, description="Owning provider adapter identifier")
    display_name: Optional[str] = Field(default=None)
    context_window: Optional[int] = Field(default=None, ge=1)
    max_output_tokens: Optional[int] = Field(default=None, ge=1)
    input_usd_per_1m: Optional[float] = Field(default=None, ge=0.0)
    output_usd_per_1m: Optional[float] = Field(default=None, ge=0.0)
    capabilities: List[str] = Field(default_factory=list)
    tags: List[str] = Field(default_factory=list)
    enabled: bool = True


class LlmChatMessage(BaseModel):
    """Single message in an LLM conversation."""

    role: Literal["system", "user", "assistant", "tool"]
    content: str = Field(..., min_length=1)
    name: Optional[str] = None


class LlmChatRequest(BaseModel):
    """Standardized chat completion request across LLM providers."""

    model_config = ConfigDict(hide_input_in_errors=True)

    model: str = Field(..., min_length=1, description="Target model ID")
    messages: List[LlmChatMessage] = Field(..., min_length=1)
    system_prompt: Optional[str] = None
    max_tokens: Optional[int] = Field(default=None, ge=1, le=128000)
    temperature: Optional[float] = Field(default=0.2, ge=0.0, le=2.0)
    top_p: Optional[float] = Field(default=None, ge=0.0, le=1.0)
    stream: bool = False
    json_mode: bool = False
    stop: Optional[List[str]] = None
    timeout_seconds: Optional[float] = Field(default=None, gt=0.0, le=300.0)
    metadata: Dict[str, Any] = Field(default_factory=dict)


class LlmTokenUsage(BaseModel):
    """Token consumption reported by an LLM provider."""

    prompt_tokens: int = Field(default=0, ge=0)
    completion_tokens: int = Field(default=0, ge=0)
    total_tokens: int = Field(default=0, ge=0)


class LlmChatResponse(BaseModel):
    """Standardized chat completion response."""

    provider_id: str
    model: str
    content: str
    finish_reason: Optional[str] = None
    usage: LlmTokenUsage = Field(default_factory=LlmTokenUsage)
    latency_ms: Optional[float] = Field(default=None, ge=0.0)
    raw_id: Optional[str] = None
    created_at: datetime = Field(default_factory=_utc_now)


class LlmStreamChunk(BaseModel):
    """Standardized streaming delta chunk."""

    provider_id: str
    model: str
    delta: str = ""
    finish_reason: Optional[str] = None
    usage: Optional[LlmTokenUsage] = None
    is_final: bool = False


class LlmProviderHealthCheckResult(BaseModel):
    """Result of checking upstream LLM provider API connectivity and auth."""

    provider_id: str
    status: str  # connected | missing_credentials | unavailable
    ok: bool
    latency_ms: Optional[float] = Field(default=None, ge=0.0)
    message: str = ""
    checked_at: datetime = Field(default_factory=_utc_now)


class LlmProviderRegistryStatus(BaseModel):
    """Sanitized status snapshot of a registered LLM provider adapter."""

    provider_id: str
    display_name: str
    status: str
    enabled: bool
    configured: bool
    is_mock: bool = False
    capabilities: List[str] = Field(default_factory=list)
    error: Optional[str] = None
