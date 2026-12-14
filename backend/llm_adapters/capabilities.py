"""
LLM Provider Capabilities & Lifecycle Statuses
==============================================
Canonical capability flags and provider registration/health statuses shared
across LLM provider adapters, health checks, and API routes.
"""

from enum import Enum
from typing import Optional
from pydantic import BaseModel


class LlmCapability(str, Enum):
    """Granular operations and features an LLM provider adapter may support."""

    LIST_MODELS = "list_models"
    CHAT_COMPLETION = "chat_completion"
    STREAMING = "streaming"
    TOOL_CALLING = "tool_calling"
    JSON_MODE = "json_mode"
    VISION = "vision"
    EMBEDDINGS = "embeddings"
    SYSTEM_PROMPT = "system_prompt"
    CHECK_API_HEALTH = "check_api_health"


class LlmProviderStatusEnum(str, Enum):
    """Operational and configuration status of an LLM provider adapter."""

    ENABLED = "enabled"
    DISABLED = "disabled"
    MISSING_CREDENTIALS = "missing_credentials"
    INITIALIZATION_FAILED = "initialization_failed"
    CONNECTED = "connected"
    UNAVAILABLE = "unavailable"


class LlmUnsupportedOperationResponse(BaseModel):
    """Standardized payload returned when an LLM provider does not support an operation."""

    supported: bool = False
    status: str = "not_supported"
    provider_id: str
    operation: str
    message: str
    capability: Optional[str] = None
