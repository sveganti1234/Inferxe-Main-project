"""
Multi-provider LLM chat router for internal Port 8001 services (e.g., RAG Chatbot).

Provides a unified adapter interface so Port 8001 can route internal chat completions
through NVIDIA NIM (`NVIDIAProvider`) in production, local Ollama in offline dev, and
future external/self-hosted adapters with automatic failover.
"""

from __future__ import annotations

import json
import logging
import math
import os
import urllib.error
import urllib.request
from abc import ABC, abstractmethod
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

import httpx
from openai import (
    APIConnectionError,
    APIStatusError,
    APITimeoutError,
    AuthenticationError,
    OpenAI,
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


def _key_configured(env_name: str) -> bool:
    key = (os.getenv(env_name) or "").strip()
    return bool(key) and "your-key-here" not in key


class OpenAICompatibleChatAdapter(BaseLlmChatAdapter):
    """Hosted provider exposing an OpenAI-compatible /chat/completions API (Groq, OpenRouter, Gemini, Cerebras).

    Disabled (is_available() False) while its API key is missing from backend/.env.
    """

    def __init__(self, provider_id: str, key_env: str, base_url_env: str, default_base_url: str) -> None:
        self.provider_id = provider_id
        self.key_env = key_env
        self.base_url_env = base_url_env
        self.default_base_url = default_base_url
        self._client: Optional[OpenAI] = None

    def is_available(self) -> bool:
        return _key_configured(self.key_env)

    def _get_client(self) -> OpenAI:
        if self._client is None:
            if not self.is_available():
                raise ValueError(f"{self.key_env} is missing from backend/.env")
            try:
                timeout_s = max(5.0, float(os.getenv("LLM_PROVIDER_TIMEOUT_SECONDS") or "60"))
            except ValueError:
                timeout_s = 60.0
            # Same budget as NVIDIAProvider: fail fast on connect, one retry, bounded read.
            self._client = OpenAI(
                base_url=(os.getenv(self.base_url_env) or self.default_base_url).strip(),
                api_key=os.getenv(self.key_env, "").strip(),
                timeout=httpx.Timeout(timeout_s, connect=5.0),
                max_retries=1,
            )
        return self._client

    def chat_complete(
        self,
        *,
        messages: List[Dict[str, str]],
        system_prompt: Optional[str] = None,
        max_tokens: int = 400,
        temperature: float = 0.2,
        model: Optional[str] = None,
    ) -> Dict[str, Any]:
        if not model:
            raise ValueError(f"A model is required for provider '{self.provider_id}'")
        chat_messages: List[Dict[str, str]] = []
        if system_prompt and system_prompt.strip():
            chat_messages.append({"role": "system", "content": system_prompt.strip()})
        for msg in messages:
            role = str(msg.get("role") or "").strip().lower()
            content = str(msg.get("content") or "").strip()
            if role in ("user", "assistant", "system") and content and not (role == "system" and system_prompt):
                chat_messages.append({"role": role, "content": content})
        if not any(m["role"] == "user" for m in chat_messages):
            raise ValueError("At least one user message is required")

        response = self._get_client().chat.completions.create(
            model=model, messages=chat_messages, max_tokens=max_tokens, temperature=temperature
        )
        if not response.choices:
            raise ValueError(f"Provider '{self.provider_id}' returned no choices")
        choice = response.choices[0]
        usage = response.usage
        prompt_tokens = int(getattr(usage, "prompt_tokens", 0) or 0)
        completion_tokens = int(getattr(usage, "completion_tokens", 0) or 0)
        total_tokens = int(getattr(usage, "total_tokens", 0) or 0)
        # Gemini leaves hidden thinking tokens out of completion_tokens but bills them as output.
        completion_tokens = max(completion_tokens, total_tokens - prompt_tokens)
        return {
            "provider": self.provider_id,
            "model": response.model or model,
            "content": (choice.message.content if choice.message else None) or "",
            "finish_reason": choice.finish_reason,
            "usage": {
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "total_tokens": prompt_tokens + completion_tokens,
            },
        }


_DEFAULT_ADAPTERS: Dict[str, BaseLlmChatAdapter] = {
    "nvidia": NvidiaChatAdapter(),
    "ollama": OllamaChatAdapter(),
    "groq": OpenAICompatibleChatAdapter("groq", "GROQ_API_KEY", "GROQ_BASE_URL", "https://api.groq.com/openai/v1"),
    "openrouter": OpenAICompatibleChatAdapter("openrouter", "OPENROUTER_API_KEY", "OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1"),
    "gemini": OpenAICompatibleChatAdapter(
        "gemini", "GEMINI_API_KEY", "GEMINI_BASE_URL", "https://generativelanguage.googleapis.com/v1beta/openai/"
    ),
    "cerebras": OpenAICompatibleChatAdapter("cerebras", "CEREBRAS_API_KEY", "CEREBRAS_BASE_URL", "https://api.cerebras.ai/v1"),
}

# Providers reached through the customer gateway by a "<provider>/<upstream model>" id. NVIDIA keeps its own
# unprefixed ids (NVIDIA_MODEL / NVIDIA_ALLOWED_MODELS) so existing clients are unaffected.
GATEWAY_PROVIDERS = ("groq", "openrouter", "gemini", "cerebras")

# Provider list prices, USD per 1M tokens (input, output). Only priced models are offered.
# shortcut: static table (checked 2026-12-10 against provider pricing pages / OpenRouter's /models API; Cerebras
# unverified); providers retire models and change prices, so override/extend via LLM_MODEL_PRICES_JSON.
DEFAULT_MODEL_PRICES_USD: Dict[str, Tuple[float, float]] = {
    "groq/openai/gpt-oss-20b": (0.17, 0.36),
    "groq/openai/gpt-oss-120b": (0.33, 0.71),
    "openrouter/openai/gpt-oss-20b": (0.03, 0.13),
    "openrouter/nvidia/nemotron-3.5-lightning:free": (0.0, 0.0),
    "gemini/gemini-3.5-flash": (1.50, 9.00),
    "gemini/gemini-3.5-flash-lite": (0.30, 2.50),
    "cerebras/llama3.1-8b": (0.10, 0.10),
    "cerebras/gpt-oss-120b": (0.35, 0.75),
}
DEFAULT_USD_INR_RATE = 85.0
DEFAULT_COMMISSION_PCT = 20.0


def _non_negative_float(name: str, default: float) -> float:
    raw = (os.getenv(name) or "").strip()
    if raw:
        try:
            value = float(raw)
            if math.isfinite(value) and value >= 0:
                return value
        except ValueError:
            pass
        logger.error("%s must be a non-negative number; using %s.", name, default)
    return default


def model_prices() -> Dict[str, Tuple[float, float]]:
    """Model id -> (input, output) USD per 1M tokens: the defaults plus LLM_MODEL_PRICES_JSON ({"id": [in, out]})."""
    prices = dict(DEFAULT_MODEL_PRICES_USD)
    raw = (os.getenv("LLM_MODEL_PRICES_JSON") or "").strip()
    if raw:
        try:
            for model_id, pair in json.loads(raw).items():
                pin, pout = float(pair[0]), float(pair[1])
                if not (math.isfinite(pin) and math.isfinite(pout) and pin >= 0 and pout >= 0):
                    raise ValueError(model_id)
                prices[str(model_id).strip()] = (pin, pout)
        except (ValueError, TypeError, KeyError, IndexError, AttributeError):
            logger.error("LLM_MODEL_PRICES_JSON is invalid; using the built-in price table only.")
            return dict(DEFAULT_MODEL_PRICES_USD)
    return prices


def resolve_gateway_model(model_id: Optional[str]) -> Optional[Tuple[BaseLlmChatAdapter, str]]:
    """(adapter, upstream model) for a priced "<provider>/<model>" gateway id, else None (NVIDIA / unknown)."""
    model_id = (model_id or "").strip()
    provider_id, _, upstream = model_id.partition("/")
    if provider_id not in GATEWAY_PROVIDERS or not upstream or model_id not in model_prices():
        return None
    return _DEFAULT_ADAPTERS[provider_id], upstream


def gateway_catalog() -> List[Dict[str, Any]]:
    """Every priced gateway model with its provider and whether that provider's key is configured."""
    return [
        {"id": model_id, "provider": model_id.partition("/")[0], "enabled": _DEFAULT_ADAPTERS[model_id.partition("/")[0]].is_available()}
        for model_id in sorted(model_prices())
        if model_id.partition("/")[0] in GATEWAY_PROVIDERS
    ]


def price_usage(model_id: str, input_tokens: int, output_tokens: int) -> Dict[str, Any]:
    """Provider cost, Inferxe commission and customer price in INR. Unpriced models (e.g. NVIDIA) cost 0."""
    pin, pout = model_prices().get((model_id or "").strip(), (0.0, 0.0))
    rate = _non_negative_float("LLM_USD_INR_RATE", DEFAULT_USD_INR_RATE)
    commission_pct = _non_negative_float("LLM_INFERXE_COMMISSION_PCT", DEFAULT_COMMISSION_PCT)
    provider_cost = (max(0, input_tokens) * pin + max(0, output_tokens) * pout) / 1_000_000 * rate
    commission = provider_cost * commission_pct / 100
    return {
        "currency": "INR",
        "priced": (model_id or "").strip() in model_prices(),
        "provider_cost": round(provider_cost, 8),
        "commission": round(commission, 8),
        "customer_cost": round(provider_cost + commission, 8),
    }


def customer_price_per_1m(model_id: str) -> Dict[str, float]:
    """Customer price (INR per 1M input / output tokens) including commission."""
    return {
        "input_inr_per_1m": price_usage(model_id, 1_000_000, 0)["customer_cost"],
        "output_inr_per_1m": price_usage(model_id, 0, 1_000_000)["customer_cost"],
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
        if provider_model and provider_model.startswith(f"{adapter.provider_id}/") and adapter.provider_id in GATEWAY_PROVIDERS:
            provider_model = provider_model[len(adapter.provider_id) + 1:]  # gateway id -> upstream id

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
