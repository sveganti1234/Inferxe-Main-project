"""
Reusable LLM Provider Adapter Template
======================================
Copy this directory (`backend/llm_adapters/template/`) to
`backend/llm_adapters/<your_provider>/` when implementing a new LLM provider.

`LlmProviderRegistry` skips the `template/` directory automatically, so this
blueprint is never registered as a live runtime provider.
"""

from __future__ import annotations

import logging
from typing import AsyncIterator, List, Optional

import httpx

from ..base import BaseLlmProvider, LlmAuthenticationError
from ..capabilities import LlmProviderStatusEnum
from ..http_client import LlmHttpClient, LlmHttpConfig
from .config import load_template_config
from ..types import (
    LlmChatRequest,
    LlmChatResponse,
    LlmModelInfo,
    LlmProviderHealthCheckResult,
    LlmStreamChunk,
    LlmTokenUsage,
)

logger = logging.getLogger("inferxe.llm_adapters.template")


class TemplateLlmProvider(BaseLlmProvider):
    """Reference blueprint implementing BaseLlmProvider."""

    # Declare supported capabilities using BaseLlmProvider class flags.
    supports_streaming = True
    supports_tool_calling = False
    supports_json_mode = True
    supports_vision = False
    supports_embeddings = False
    supports_system_prompt = True
    is_mock = False

    def __init__(
        self,
        config: Optional[LlmHttpConfig] = None,
        *,
        transport: Optional[httpx.AsyncBaseTransport] = None,
    ) -> None:
        # Read configuration from environment variables when not injected.
        self._config = config or load_template_config()
        # Share LlmHttpClient for auth headers, retries, timeouts, and secret redaction.
        self._http = LlmHttpClient(self._config, transport=transport)

    @property
    def provider_id(self) -> str:
        return self._config.provider_id

    @property
    def display_name(self) -> str:
        return "Template LLM Provider"

    def is_configured(self) -> bool:
        return self._http.is_configured

    async def aclose(self) -> None:
        await self._http.aclose()

    def _require_configured(self) -> None:
        if not self.is_configured():
            raise LlmAuthenticationError(
                f"Credentials are not configured for '{self.provider_id}'.",
                provider_id=self.provider_id,
            )

    async def list_models(self) -> List[LlmModelInfo]:
        # In a real adapter, call: data = await self._http.get_json("/models")
        return [
            LlmModelInfo(
                model_id="template-chat-1",
                canonical_name=f"{self.provider_id}/chat-1",
                provider_id=self.provider_id,
                display_name="Template Chat 1",
                context_window=8192,
                max_output_tokens=2048,
            )
        ]

    async def chat(self, request: LlmChatRequest) -> LlmChatResponse:
        self._require_configured()
        # In a real adapter, call:
        # data = await self._http.post_json("/chat/completions", json_body={...})
        logger.debug("TemplateLlmProvider.chat called for model=%s", request.model)
        last_user = next(
            (m.content for m in reversed(request.messages) if m.role == "user"),
            request.messages[-1].content,
        )
        return LlmChatResponse(
            provider_id=self.provider_id,
            model=request.model,
            content=f"[template:{request.model}] {last_user}",
            finish_reason="stop",
            usage=LlmTokenUsage(prompt_tokens=0, completion_tokens=0, total_tokens=0),
            latency_ms=1.0,
        )

    async def stream_chat(self, request: LlmChatRequest) -> AsyncIterator[LlmStreamChunk]:
        self._require_configured()
        # In a real adapter, stream SSE lines via self._http._create_client().stream(...)
        yield LlmStreamChunk(
            provider_id=self.provider_id,
            model=request.model,
            delta=f"[template:{request.model}] ",
            is_final=False,
        )
        yield LlmStreamChunk(
            provider_id=self.provider_id,
            model=request.model,
            delta="stream-ok",
            finish_reason="stop",
            is_final=True,
        )

    async def health_check(self) -> LlmProviderHealthCheckResult:
        if not self.is_configured():
            return LlmProviderHealthCheckResult(
                provider_id=self.provider_id,
                ok=False,
                status=LlmProviderStatusEnum.MISSING_CREDENTIALS,
                message=f"Credentials are not configured for '{self.provider_id}'.",
            )
        return LlmProviderHealthCheckResult(
            provider_id=self.provider_id,
            ok=True,
            status=LlmProviderStatusEnum.ENABLED,
            latency_ms=1.0,
            message="Template provider is configured.",
        )


def create_provider() -> BaseLlmProvider:
    """Factory function used by LlmProviderRegistry dynamic discovery."""
    return TemplateLlmProvider()
