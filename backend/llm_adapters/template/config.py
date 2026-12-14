"""
Starter LLM Provider Configuration
==================================
Copy this file alongside `adapter.py` when creating a new LLM provider under
`backend/llm_adapters/<your_provider>/`.

Reuses `LlmHttpConfig.from_env()` so URL validation, timeouts, retries, and
secret redaction are never duplicated.
"""

from __future__ import annotations

from ..http_client import LlmHttpConfig

DEFAULT_TEMPLATE_BASE_URL = "https://api.example.com/v1"


def load_template_config() -> LlmHttpConfig:
    """Load template provider HTTP & auth settings from environment variables."""
    return LlmHttpConfig.from_env(
        provider_id="template",
        base_url_env="TEMPLATE_LLM_BASE_URL",
        default_base_url=DEFAULT_TEMPLATE_BASE_URL,
        api_key_env="TEMPLATE_LLM_API_KEY",
        auth_type="bearer",
    )
