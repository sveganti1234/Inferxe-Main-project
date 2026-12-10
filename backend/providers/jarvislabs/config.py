"""
JarvisLabs Provider Configuration
=================================
Loads JarvisLabs credentials and endpoint settings using either Inferxe's standard
GPU_PROVIDER_JARVISLABS_* variables or legacy JARVISLABS_* environment variables.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field

DEFAULT_JARVISLABS_API_URL = "https://api.jarvislabs.ai/v1"


@dataclass(frozen=True)
class JarvisLabsConfig:
    """Configuration for connecting to JarvisLabs Cloud REST API."""

    enabled: bool = False
    api_key: str = field(default="", repr=False)
    user_id: str = field(default="", repr=False)
    api_url: str = DEFAULT_JARVISLABS_API_URL
    connect_timeout_seconds: float = 5.0
    read_timeout_seconds: float = 30.0

    @property
    def is_configured(self) -> bool:
        return bool(self.api_key.strip() and self.api_url.strip())


def load_jarvislabs_config() -> JarvisLabsConfig:
    """Load JarvisLabs configuration from environment variables."""
    raw_enabled = (os.getenv("GPU_PROVIDER_JARVISLABS_ENABLED") or "false").strip().lower()
    api_key = (
        os.getenv("GPU_PROVIDER_JARVISLABS_API_KEY") or os.getenv("JARVISLABS_API_KEY") or ""
    ).strip()
    user_id = (
        os.getenv("GPU_PROVIDER_JARVISLABS_USER_ID") or os.getenv("JARVISLABS_USER_ID") or ""
    ).strip()
    api_url = (
        os.getenv("GPU_PROVIDER_JARVISLABS_API_URL")
        or os.getenv("JARVISLABS_API_BASE_URL")
        or DEFAULT_JARVISLABS_API_URL
    ).strip()
    return JarvisLabsConfig(
        enabled=raw_enabled in ("1", "true", "yes", "on"),
        api_key=api_key,
        user_id=user_id,
        api_url=api_url or DEFAULT_JARVISLABS_API_URL,
    )
