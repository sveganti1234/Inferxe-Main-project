"""
NVIDIA NIM LLM Provider Adapter
===============================
Thin OpenAI-compatible adapter for NVIDIA NIM (`https://integrate.api.nvidia.com/v1`).

Reuses `OpenAICompatibleProvider` and `LlmHttpClient` for all HTTP transport,
authentication, retries, streaming, and secret redaction, while preserving
existing `NVIDIA_API_KEY`, `NVIDIA_BASE_URL`, and `NVIDIA_MODEL` env conventions.
"""

from __future__ import annotations

import os
from typing import Optional

import httpx

from ..base import BaseLlmProvider
from ..http_client import LlmHttpConfig
from ..openai_compatible.adapter import OpenAICompatibleProvider

DEFAULT_NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1"
DEFAULT_NVIDIA_MODEL = "nvidia/nemotron-3.5-bolt-e4b"


class NvidiaLlmProvider(OpenAICompatibleProvider):
    """NVIDIA NIM adapter inheriting OpenAI-compatible chat, streaming, and models."""

    def __init__(
        self,
        config: Optional[LlmHttpConfig] = None,
        *,
        display_name: str = "NVIDIA NIM",
        default_model: Optional[str] = None,
        transport: Optional[httpx.AsyncBaseTransport] = None,
    ) -> None:
        resolved_config = config or LlmHttpConfig.from_env(
            provider_id="nvidia",
            base_url_env="NVIDIA_BASE_URL",
            default_base_url=DEFAULT_NVIDIA_BASE_URL,
            api_key_env="NVIDIA_API_KEY",
            auth_type="bearer",
        )
        self.default_model = (
            default_model or os.getenv("NVIDIA_MODEL") or DEFAULT_NVIDIA_MODEL
        ).strip()
        super().__init__(resolved_config, display_name=display_name, transport=transport)


def create_provider() -> BaseLlmProvider:
    """Factory function for dynamic LlmProviderRegistry discovery."""
    return NvidiaLlmProvider()
