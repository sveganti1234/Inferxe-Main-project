"""
Mock LLM Provider Adapter
=========================
Deterministic, zero-network mock LLM adapter for local development and testing.
"""

from __future__ import annotations

from typing import AsyncIterator, List, Optional

from ..base import BaseLlmProvider, LlmModelNotFoundError
from ..capabilities import LlmProviderStatusEnum
from ..types import (
    LlmChatRequest,
    LlmChatResponse,
    LlmModelInfo,
    LlmProviderHealthCheckResult,
    LlmStreamChunk,
    LlmTokenUsage,
)

_DEFAULT_MODELS: tuple[LlmModelInfo, ...] = (
    LlmModelInfo(
        model_id="mock-llm-7b",
        canonical_name="mock/llm-7b",
        provider_id="mock",
        display_name="Mock LLM 7B",
        context_window=8192,
        max_output_tokens=2048,
    ),
    LlmModelInfo(
        model_id="mock-llm-70b",
        canonical_name="mock/llm-70b",
        provider_id="mock",
        display_name="Mock LLM 70B",
        context_window=32768,
        max_output_tokens=4096,
    ),
)


class MockLlmProvider(BaseLlmProvider):
    """Deterministic in-memory LLM provider requiring no credentials or network."""

    supports_streaming = True
    supports_tool_calling = True
    supports_json_mode = True
    supports_vision = False
    supports_embeddings = False
    supports_system_prompt = True
    is_mock = True

    def __init__(self, models: Optional[List[LlmModelInfo]] = None) -> None:
        self._models = list(models) if models is not None else list(_DEFAULT_MODELS)

    @property
    def provider_id(self) -> str:
        return "mock"

    @property
    def display_name(self) -> str:
        return "Mock LLM Provider"

    def is_configured(self) -> bool:
        return True

    async def list_models(self) -> List[LlmModelInfo]:
        return list(self._models)

    def _resolve_model(self, model_id: str) -> str:
        known = {m.model_id for m in self._models}
        if model_id not in known:
            raise LlmModelNotFoundError(
                f"Mock model '{model_id}' not found.",
                provider_id=self.provider_id,
            )
        return model_id

    @staticmethod
    def _build_reply(request: LlmChatRequest) -> str:
        last_user = ""
        for msg in reversed(request.messages):
            if msg.role == "user":
                last_user = msg.content.strip()
                break
        if not last_user:
            last_user = request.messages[-1].content.strip()
        return f"[mock:{request.model}] {last_user}"

    @staticmethod
    def _estimate_usage(request: LlmChatRequest, content: str) -> LlmTokenUsage:
        prompt_tokens = sum(max(1, len(m.content.split())) for m in request.messages)
        completion_tokens = max(1, len(content.split()))
        return LlmTokenUsage(
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            total_tokens=prompt_tokens + completion_tokens,
        )

    async def chat(self, request: LlmChatRequest) -> LlmChatResponse:
        model = self._resolve_model(request.model)
        content = self._build_reply(request)
        usage = self._estimate_usage(request, content)
        return LlmChatResponse(
            provider_id=self.provider_id,
            model=model,
            content=content,
            finish_reason="stop",
            usage=usage,
            latency_ms=1.0,
        )

    async def stream_chat(self, request: LlmChatRequest) -> AsyncIterator[LlmStreamChunk]:
        model = self._resolve_model(request.model)
        content = self._build_reply(request)
        usage = self._estimate_usage(request, content)
        words = content.split(" ")
        for idx, word in enumerate(words):
            is_last = idx == len(words) - 1
            delta = word if is_last else f"{word} "
            yield LlmStreamChunk(
                provider_id=self.provider_id,
                model=model,
                delta=delta,
                finish_reason="stop" if is_last else None,
                is_final=is_last,
                usage=usage if is_last else None,
            )

    async def health_check(self) -> LlmProviderHealthCheckResult:
        return LlmProviderHealthCheckResult(
            provider_id=self.provider_id,
            ok=True,
            status=LlmProviderStatusEnum.ENABLED,
            latency_ms=1.0,
            message="Mock LLM provider is ready.",
        )


def create_provider() -> BaseLlmProvider:
    """Factory function for dynamic LlmProviderRegistry discovery."""
    return MockLlmProvider()
