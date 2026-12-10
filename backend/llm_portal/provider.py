"""Model providers for the LLM portal: NVIDIA's OpenAI-compatible API, local Ollama, and a clearly labelled demo stand-in."""

import os
from typing import Dict, List, Optional

import httpx
from openai import OpenAI

from llm_portal.config import configured_models, demo_enabled, nvidia_key_configured, ollama_enabled

DEFAULT_BASE_URL = "https://integrate.api.nvidia.com/v1"


class NvidiaChatProvider:
    """Sends a conversation to an NVIDIA-hosted model."""

    def __init__(self) -> None:
        api_key = (os.getenv("NVIDIA_API_KEY") or "").strip()
        if not api_key:
            raise ValueError("NVIDIA_API_KEY is not set")
        self.model = configured_models()[0]
        # Fail fast on connect; one retry; bounded read time.
        self.client = OpenAI(
            base_url=os.getenv("NVIDIA_BASE_URL") or DEFAULT_BASE_URL,
            api_key=api_key,
            timeout=httpx.Timeout(60.0, connect=5.0),
            max_retries=1,
        )

    def chat(self, messages: List[Dict[str, str]], max_tokens: int, temperature: float, model: Optional[str] = None) -> dict:
        if not messages:
            raise ValueError("Messages cannot be empty")
        response = self.client.chat.completions.create(
            model=model or self.model,
            messages=messages,
            max_tokens=max_tokens,
            temperature=temperature,
        )
        choice = response.choices[0]
        usage = response.usage
        return {
            "provider": "nvidia",
            "model": response.model,
            "content": choice.message.content or "",
            "usage": {
                "prompt_tokens": usage.prompt_tokens if usage else 0,
                "completion_tokens": usage.completion_tokens if usage else 0,
            },
        }


class OllamaChatProvider:
    """Sends a conversation to a local Ollama instance via /api/chat."""

    def __init__(self) -> None:
        self.model = configured_models()[0]
        self.base_url = (os.getenv("OLLAMA_BASE_URL") or "http://127.0.0.1:11434").strip().rstrip("/")
        try:
            timeout_s = max(5.0, float(os.getenv("LLM_PORTAL_OLLAMA_TIMEOUT_SECONDS") or "60"))
        except ValueError:
            timeout_s = 60.0
        self.client = httpx.Client(timeout=httpx.Timeout(timeout_s, connect=5.0))

    def chat(self, messages: List[Dict[str, str]], max_tokens: int, temperature: float, model: Optional[str] = None) -> dict:
        if not messages:
            raise ValueError("Messages cannot be empty")
        target_model = (model or self.model).strip()
        resp = self.client.post(
            f"{self.base_url}/api/chat",
            json={
                "model": target_model,
                "messages": messages,
                "stream": False,
                "keep_alive": "15m",
                "options": {
                    "num_predict": max_tokens,
                    "temperature": temperature,
                },
            },
        )
        resp.raise_for_status()
        data = resp.json()
        msg = data.get("message") or {}
        content = str(msg.get("content") or "").strip()
        if not content:
            raise ValueError("Ollama returned an empty response")
        return {
            "provider": "ollama",
            "model": str(data.get("model") or target_model).strip(),
            "content": content,
            "usage": {
                "prompt_tokens": max(0, int(data.get("prompt_eval_count") or 0)),
                "completion_tokens": max(0, int(data.get("eval_count") or 0)),
            },
        }


class DemoChatProvider:
    """Returns a canned reply; no model is called. Used only in demo mode, and the reply says so."""

    def __init__(self) -> None:
        self.model = configured_models()[0]

    def chat(self, messages: List[Dict[str, str]], max_tokens: int, temperature: float, model: Optional[str] = None) -> dict:
        last_user = next((m["content"] for m in reversed(messages) if m.get("role") == "user"), "")
        reply = (
            "[Demo mode] This is a simulated reply. No model was called because the server has no "
            f"NVIDIA_API_KEY. Your message was {len(last_user)} characters long."
        )
        reply = " ".join(reply.split()[: max(1, max_tokens)])
        return {
            "provider": "demo",
            "model": model or self.model,
            "content": reply,
            "usage": {"prompt_tokens": max(1, len(last_user) // 4), "completion_tokens": len(reply.split())},
        }


_provider = None


def get_provider():
    """The process-wide provider: NVIDIA when a key is set, local Ollama when enabled, demo only when demo mode is on."""
    global _provider
    if _provider is None:
        if nvidia_key_configured():
            _provider = NvidiaChatProvider()
        elif ollama_enabled():
            _provider = OllamaChatProvider()
        elif demo_enabled():
            _provider = DemoChatProvider()
        else:
            raise ValueError("No model provider is configured")
    return _provider


def reset_provider(replacement=None) -> None:
    """Replace or clear the cached provider (tests)."""
    global _provider
    _provider = replacement
