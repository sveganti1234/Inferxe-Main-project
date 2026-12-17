"""
Abstract Base LLM Provider Adapter
==================================
Defines the contract that every LLM provider adapter must implement,
mirroring the Inferxe GPU Provider Adapter architecture.
"""

from abc import ABC, abstractmethod
from typing import Any, AsyncIterator, Dict, List, Optional

from .capabilities import LlmCapability, LlmUnsupportedOperationResponse
from .types import (
    LlmChatRequest,
    LlmChatResponse,
    LlmModelInfo,
    LlmProviderHealthCheckResult,
    LlmStreamChunk,
)


class LlmProviderError(Exception):
    """Base exception for LLM provider operations."""

    def __init__(self, message: str, provider_id: str = "", status_code: int = 500):
        super().__init__(message)
        self.message = message
        self.provider_id = provider_id
        self.status_code = status_code


class LlmAuthenticationError(LlmProviderError):
    """Raised when provider API credentials are invalid or missing."""

    def __init__(self, message: str, provider_id: str = ""):
        super().__init__(message, provider_id=provider_id, status_code=401)


class LlmRateLimitError(LlmProviderError):
    """Raised when upstream provider rate limits requests (HTTP 429)."""

    def __init__(self, message: str, provider_id: str = ""):
        super().__init__(message, provider_id=provider_id, status_code=429)


class LlmQuotaExceededError(LlmProviderError):
    """Raised when account budget or token quota is exhausted."""

    def __init__(self, message: str, provider_id: str = ""):
        super().__init__(message, provider_id=provider_id, status_code=402)


class LlmModelNotFoundError(LlmProviderError):
    """Raised when the requested model does not exist at the provider."""

    def __init__(self, message: str, provider_id: str = ""):
        super().__init__(message, provider_id=provider_id, status_code=404)


class LlmTimeoutError(LlmProviderError):
    """Raised when a provider call does not finish within the allowed time."""

    def __init__(self, message: str, provider_id: str = ""):
        super().__init__(message, provider_id=provider_id, status_code=504)


class LlmUnavailableError(LlmProviderError):
    """Raised when the upstream provider service is unreachable or unhealthy."""

    def __init__(self, message: str, provider_id: str = ""):
        super().__init__(message, provider_id=provider_id, status_code=503)


class LlmUnsupportedOperationError(LlmProviderError):
    """Raised when a provider does not support a requested operation or capability."""

    def __init__(
        self,
        operation: str,
        provider_id: str = "",
        message: Optional[str] = None,
        capability: Optional[str] = None,
    ):
        resolved = message or f"Provider '{provider_id or 'unknown'}' does not support '{operation}'."
        super().__init__(resolved, provider_id=provider_id, status_code=501)
        self.operation = operation
        self.capability = capability

    def to_response(self) -> Dict[str, Any]:
        """Return a standardized 'not_supported' payload."""
        return LlmUnsupportedOperationResponse(
            provider_id=self.provider_id,
            operation=self.operation,
            message=self.message,
            capability=self.capability,
        ).model_dump()


class BaseLlmProvider(ABC):
    """Abstract interface defining required operations for LLM provider adapters."""

    supports_streaming: bool = False
    supports_tool_calling: bool = False
    supports_json_mode: bool = False
    supports_vision: bool = False
    supports_embeddings: bool = False
    supports_system_prompt: bool = True
    is_mock: bool = False

    @property
    @abstractmethod
    def provider_id(self) -> str:
        """Unique lowercase slug identifying this provider (e.g. 'openai', 'anthropic')."""

    @property
    @abstractmethod
    def display_name(self) -> str:
        """Human-readable provider name."""

    def is_configured(self) -> bool:
        """Whether required credentials/configuration are available for authenticated calls."""
        return True

    def capabilities(self) -> List[str]:
        """Return the sorted list of canonical LlmCapability values supported by this adapter."""
        caps = {
            LlmCapability.LIST_MODELS.value,
            LlmCapability.CHAT_COMPLETION.value,
            LlmCapability.CHECK_API_HEALTH.value,
        }
        if self.supports_streaming:
            caps.add(LlmCapability.STREAMING.value)
        if self.supports_tool_calling:
            caps.add(LlmCapability.TOOL_CALLING.value)
        if self.supports_json_mode:
            caps.add(LlmCapability.JSON_MODE.value)
        if self.supports_vision:
            caps.add(LlmCapability.VISION.value)
        if self.supports_embeddings:
            caps.add(LlmCapability.EMBEDDINGS.value)
        if self.supports_system_prompt:
            caps.add(LlmCapability.SYSTEM_PROMPT.value)
        return sorted(caps)

    def supports(self, capability: LlmCapability | str) -> bool:
        """Check whether this adapter supports a given capability."""
        target = capability.value if isinstance(capability, LlmCapability) else str(capability)
        return target in self.capabilities()

    def require_capability(self, capability: LlmCapability, operation: str) -> None:
        """Raise LlmUnsupportedOperationError if `capability` is not supported."""
        if not self.supports(capability):
            raise LlmUnsupportedOperationError(
                operation=operation,
                provider_id=self.provider_id,
                capability=capability.value,
            )

    @abstractmethod
    async def list_models(self) -> List[LlmModelInfo]:
        """List available models from this provider."""

    @abstractmethod
    async def chat(self, request: LlmChatRequest) -> LlmChatResponse:
        """Execute a non-streaming chat completion."""

    async def stream_chat(self, request: LlmChatRequest) -> AsyncIterator[LlmStreamChunk]:
        """Execute a streaming chat completion when `supports_streaming` is True."""
        self.require_capability(LlmCapability.STREAMING, "stream_chat")
        raise LlmUnsupportedOperationError(
            operation="stream_chat",
            provider_id=self.provider_id,
            capability=LlmCapability.STREAMING.value,
        )
        yield  # pragma: no cover

    @abstractmethod
    async def health_check(self) -> LlmProviderHealthCheckResult:
        """Verify provider API connectivity and credential validity."""
