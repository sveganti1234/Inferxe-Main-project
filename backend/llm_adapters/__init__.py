"""
Inferxe Reusable LLM Adapter Core
=================================
Provider-independent interfaces, capability flags, typed exceptions, and
standardized Pydantic schemas for LLM providers.
"""

from .base import (
    BaseLlmProvider,
    LlmAuthenticationError,
    LlmModelNotFoundError,
    LlmProviderError,
    LlmQuotaExceededError,
    LlmRateLimitError,
    LlmTimeoutError,
    LlmUnavailableError,
    LlmUnsupportedOperationError,
)
from .capabilities import (
    LlmCapability,
    LlmProviderStatusEnum,
    LlmUnsupportedOperationResponse,
)
from .http_client import LlmAuthType, LlmHttpClient, LlmHttpConfig, sanitize_secret_text
from .registry import LlmProviderRegistry, get_llm_registry
from .types import (
    LlmChatMessage,
    LlmChatRequest,
    LlmChatResponse,
    LlmModelInfo,
    LlmProviderHealthCheckResult,
    LlmProviderRegistryStatus,
    LlmStreamChunk,
    LlmTokenUsage,
)

__all__ = [
    "BaseLlmProvider",
    "LlmAuthenticationError",
    "LlmCapability",
    "LlmAuthType",
    "LlmChatMessage",
    "LlmChatRequest",
    "LlmChatResponse",
    "LlmHttpClient",
    "LlmHttpConfig",
    "LlmModelInfo",
    "LlmModelNotFoundError",
    "LlmProviderError",
    "LlmProviderHealthCheckResult",
    "LlmProviderRegistryStatus",
    "LlmProviderRegistry",
    "LlmProviderStatusEnum",
    "get_llm_registry",
    "sanitize_secret_text",
    "LlmQuotaExceededError",
    "LlmRateLimitError",
    "LlmStreamChunk",
    "LlmTimeoutError",
    "LlmTokenUsage",
    "LlmUnavailableError",
    "LlmUnsupportedOperationError",
    "LlmUnsupportedOperationResponse",
]
