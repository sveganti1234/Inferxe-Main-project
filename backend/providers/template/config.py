"""
Starter Provider Configuration
==============================
Copy this folder to `backend/providers/<your_provider>/`, rename the symbols,
and point environment variables to your provider's credentials and API URL.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field


@dataclass(frozen=True)
class TemplateProviderConfig:
    """Environment configuration for a plug-and-play cloud GPU provider."""

    enabled: bool = False
    api_key: str = field(default="", repr=False)
    api_url: str = "https://api.example-gpu-provider.com/v1"
    connect_timeout_seconds: float = 5.0
    read_timeout_seconds: float = 20.0

    @property
    def is_configured(self) -> bool:
        return bool(self.api_key.strip() and self.api_url.strip())


def load_template_config() -> TemplateProviderConfig:
    """Load provider settings using standard GPU_PROVIDER_<NAME>_* environment variables."""
    raw_enabled = (os.getenv("GPU_PROVIDER_TEMPLATE_ENABLED") or "false").strip().lower()
    return TemplateProviderConfig(
        enabled=raw_enabled in ("1", "true", "yes", "on"),
        api_key=(os.getenv("GPU_PROVIDER_TEMPLATE_API_KEY") or "").strip(),
        api_url=(os.getenv("GPU_PROVIDER_TEMPLATE_API_URL") or "https://api.example-gpu-provider.com/v1").strip(),
    )
