"""Model providers for the LLM portal: NVIDIA's OpenAI-compatible API, and a clearly labelled demo stand-in."""

import os
from typing import Dict, List, Optional

import httpx
from openai import OpenAI

from llm_portal.config import configured_models, demo_enabled, nvidia_key_configured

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
    """The process-wide provider: real when a key is set, demo only when demo mode is on, otherwise an error."""
    global _provider
    if _provider is None:
        if nvidia_key_configured():
            _provider = NvidiaChatProvider()
        elif demo_enabled():
            _provider = DemoChatProvider()
        else:
            raise ValueError("No model provider is configured")
    return _provider


def reset_provider(replacement=None) -> None:
    """Replace or clear the cached provider (tests)."""
    global _provider
    _provider = replacement
