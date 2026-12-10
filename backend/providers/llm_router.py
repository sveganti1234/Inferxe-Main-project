"""
Multi-provider LLM chat router for internal Port 8001 services (e.g., RAG Chatbot).

Provides a unified adapter interface so Port 8001 can route internal chat completions
through NVIDIA NIM (`NVIDIAProvider`) in production, local Ollama in offline dev, and
future external/self-hosted adapters with automatic failover.
"""

from __future__ import annotations

import json
import logging
import os
import urllib.error
import urllib.request
from abc import ABC, abstractmethod
from typing import Any, Callable, Dict, List, Optional, Sequence

from openai import (
    APIConnectionError,
    APIStatusError,
    APITimeoutError,
    AuthenticationError,
    RateLimitError,
)

from providers.nvidia.nvidia_provider import NVIDIAProvider

logger = logging.getLogger("inferxe.llm_router")


class LlmRouterError(RuntimeError):
    """Base error raised when no LLM provider could complete the request."""

    def __init__(self, message: str, *, status_code: int = 502, attempts: Optional[List[Dict[str, Any]]] = None):
        super().__init__(message)
        self.status_code = status_code
        self.attempts = attempts or []


class LlmProviderUnavailableError(LlmRouterError):
    """Raised when no LLM provider is configured or reachable."""

    def __init__(self, message: str, *, attempts: Optional[List[Dict[str, Any]]] = None):
        super().__init__(message, status_code=503, attempts=attempts)


class BaseLlmChatAdapter(ABC):
    """Abstract adapter contract for chat-completion LLM providers."""

    provider_id: str = "unknown"

    @abstractmethod
    def is_available(self) -> bool:
        """Return True if credentials or runtime configuration appear ready."""

    @abstractmethod
    def chat_complete(
        self,
        *,
        messages: List[Dict[str, str]],
        system_prompt: Optional[str] = None,
        max_tokens: int = 400,
        temperature: float = 0.2,
        model: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Execute a chat completion and return normalized provider/model/content/usage."""


class NvidiaChatAdapter(BaseLlmChatAdapter):
    """Adapter reusing the existing `NVIDIAProvider` (`https://integrate.api.nvidia.com/v1`)."""

    provider_id = "nvidia"

    def __init__(self) -> None:
        self._provider: Optional[NVIDIAProvider] = None

    def is_available(self) -> bool:
        key = (os.getenv("NVIDIA_API_KEY") or "").strip()
        return bool(key) and "your-key-here" not in key

    def _get_provider(self) -> NVIDIAProvider:
        if self._provider is None:
            self._provider = NVIDIAProvider()
        return self._provider

    def chat_complete(
        self,
        *,
        messages: List[Dict[str, str]],
        system_prompt: Optional[str] = None,
        max_tokens: int = 400,
        temperature: float = 0.2,
        model: Optional[str] = None,
    ) -> Dict[str, Any]:
        provider = self._get_provider()
        return provider.generate(
            messages=messages,
            system_prompt=system_prompt,
            max_tokens=max_tokens,
            temperature=temperature,
            model=model,
        )


class OllamaChatAdapter(BaseLlmChatAdapter):
    """Local Ollama chat adapter for offline/keyless development."""

    provider_id = "ollama"

    def __init__(
        self,
        base_url: Optional[str] = None,
        urlopen_fn: Optional[Callable[..., Any]] = None,
    ) -> None:
        self._explicit_base_url = base_url
        self._urlopen_fn = urlopen_fn

    def _base_url(self) -> str:
        return (self._explicit_base_url or os.getenv("OLLAMA_BASE_URL") or "http://127.0.0.1:11434").strip().rstrip("/")

    def is_available(self) -> bool:
        env_name = (os.getenv("INFERXE_ENV") or os.getenv("APP_ENV") or "").strip().lower()
        if env_name in ("production", "prod") and not (os.getenv("OLLAMA_BASE_URL") or "").strip():
            return False
        return bool(self._base_url())

    def chat_complete(
        self,
        *,
        messages: List[Dict[str, str]],
        system_prompt: Optional[str] = None,
        max_tokens: int = 400,
        temperature: float = 0.2,
        model: Optional[str] = None,
    ) -> Dict[str, Any]:
        target_model = (model or os.getenv("RAG_OLLAMA_MODEL") or "qwen2.5:1.5b").strip()
        payload_messages: List[Dict[str, str]] = []
        if system_prompt and system_prompt.strip():
            payload_messages.append({"role": "system", "content": system_prompt.strip()})
        for msg in messages:
            role = str(msg.get("role") or "").strip().lower()
            content = str(msg.get("content") or "").strip()
            if role in ("user", "assistant", "system") and content:
                if role == "system" and system_prompt:
                    continue
                payload_messages.append({"role": role, "content": content})

        body = json.dumps(
            {
                "model": target_model,
                "messages": payload_messages,
                "stream": False,
                "keep_alive": "15m",
                "options": {
                    "temperature": temperature,
                    "top_p": 0.9,
                    "num_predict": max_tokens,
                },
            }
        ).encode("utf-8")

        req = urllib.request.Request(
            f"{self._base_url()}/api/chat",
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        timeout_sec = float(os.getenv("RAG_OLLAMA_TIMEOUT_SECONDS") or "30")
        opener = self._urlopen_fn or urllib.request.urlopen
        with opener(req, timeout=timeout_sec) as resp:
            data = json.loads(resp.read().decode("utf-8"))

        content = str((data.get("message") or {}).get("content") or data.get("response") or "").strip()
        prompt_tokens = int(data.get("prompt_eval_count") or 0)
        completion_tokens = int(data.get("eval_count") or 0)
        return {
            "provider": "ollama",
            "model": str(data.get("model") or target_model),
            "content": content,
            "finish_reason": "stop",
            "usage": {
                "prompt_tokens": max(0, prompt_tokens),
                "completion_tokens": max(0, completion_tokens),
                "total_tokens": max(0, prompt_tokens + completion_tokens),
            },
        }


_DEFAULT_ADAPTERS: Dict[str, BaseLlmChatAdapter] = {
    "nvidia": NvidiaChatAdapter(),
    "ollama": OllamaChatAdapter(),
}


def get_adapter(provider_id: str) -> Optional[BaseLlmChatAdapter]:
    return _DEFAULT_ADAPTERS.get((provider_id or "").strip().lower())


def resolve_provider_chain(
    preferred_provider: Optional[str] = None,
    fallback_providers: Optional[Sequence[str]] = None,
    adapter_overrides: Optional[Dict[str, BaseLlmChatAdapter]] = None,
) -> List[BaseLlmChatAdapter]:
    """Build ordered list of eligible chat adapters for routing and failover."""
    order: List[str] = []
    if preferred_provider:
        order.append(preferred_provider.strip().lower())
    else:
        env_order = os.getenv("INFERXE_LLM_PROVIDER_ORDER", "nvidia,ollama")
        order.extend(p.strip().lower() for p in env_order.split(",") if p.strip())

    if fallback_providers:
        for fp in fallback_providers:
            clean = (fp or "").strip().lower()
            if clean and clean not in order:
                order.append(clean)

    seen = set()
    adapters: List[BaseLlmChatAdapter] = []
    for pid in order:
        if pid in seen:
            continue
        seen.add(pid)
        adapter = (adapter_overrides or {}).get(pid) or get_adapter(pid)
        if adapter is not None and adapter.is_available():
            adapters.append(adapter)
    return adapters


def route_chat_completion(
    *,
    messages: List[Dict[str, str]],
    system_prompt: Optional[str] = None,
    max_tokens: int = 400,
    temperature: float = 0.2,
    model: Optional[str] = None,
    preferred_provider: Optional[str] = None,
    fallback_providers: Optional[Sequence[str]] = None,
    adapter_overrides: Optional[Dict[str, BaseLlmChatAdapter]] = None,
) -> Dict[str, Any]:
    """
    Execute an internal chat completion across configured LLM adapters with automatic failover.
    """
    adapters = resolve_provider_chain(
        preferred_provider=preferred_provider,
        fallback_providers=fallback_providers,
        adapter_overrides=adapter_overrides,
    )
    if not adapters:
        raise LlmProviderUnavailableError(
            "No LLM chat provider is configured or available (set NVIDIA_API_KEY or run local Ollama)."
        )

    attempts: List[Dict[str, Any]] = []
    for adapter in adapters:
        # Provider-specific model override: only pass explicit model if it matches provider or is requested explicitly
        provider_model = model
        if provider_model and adapter.provider_id == "ollama" and "/" in provider_model and ":" not in provider_model:
            # e.g., an NVIDIA NIM id like "nvidia/nemotron-3.5-bolt-e4b" is not an Ollama tag
            provider_model = None
        if provider_model and adapter.provider_id == "nvidia" and ":" in provider_model and "/" not in provider_model:
            # e.g., an Ollama tag like "qwen2.5:3b" is not an NVIDIA NIM model id
            provider_model = None

        try:
            result = adapter.chat_complete(
                messages=messages,
                system_prompt=system_prompt,
                max_tokens=max_tokens,
                temperature=temperature,
                model=provider_model,
            )
            attempts.append({"provider": adapter.provider_id, "status": "success"})
            result["attempts"] = attempts
            return result
        except (RateLimitError, APITimeoutError, APIConnectionError, APIStatusError, AuthenticationError) as exc:
            logger.warning("LLM adapter '%s' failed (%s); trying next fallback.", adapter.provider_id, type(exc).__name__)
            attempts.append({"provider": adapter.provider_id, "status": "failed", "error": type(exc).__name__})
        except (urllib.error.URLError, TimeoutError, ConnectionError, OSError, ValueError) as exc:
            logger.warning("LLM adapter '%s' unavailable (%s); trying next fallback.", adapter.provider_id, type(exc).__name__)
            attempts.append({"provider": adapter.provider_id, "status": "failed", "error": type(exc).__name__})

    raise LlmProviderUnavailableError(
        "All configured LLM providers failed to answer the request.",
        attempts=attempts,
    )
