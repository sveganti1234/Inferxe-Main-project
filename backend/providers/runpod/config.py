"""
RunPod Provider Configuration
=============================
Reads standard Inferxe provider environment variables without placing real secrets in source.
Disabled by default unless GPU_PROVIDER_RUNPOD_ENABLED=true or 'runpod' is added to GPU_PROVIDERS.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field


DEFAULT_RUNPOD_API_URL = "https://api.runpod.io/graphql"


@dataclass(frozen=True)
class RunPodConfig:
    """Configuration for connecting to RunPod GraphQL API."""

    enabled: bool = False
    api_key: str = field(default="", repr=False)
    api_url: str = DEFAULT_RUNPOD_API_URL
    connect_timeout_seconds: float = 5.0
    read_timeout_seconds: float = 20.0

    @property
    def is_configured(self) -> bool:
        return bool(self.api_key.strip() and self.api_url.strip())


def load_runpod_config() -> RunPodConfig:
    """Load RunPod configuration from environment variables."""
    raw_enabled = (os.getenv("GPU_PROVIDER_RUNPOD_ENABLED") or "false").strip().lower()
    api_key = (
        os.getenv("GPU_PROVIDER_RUNPOD_API_KEY") or os.getenv("RUNPOD_API_KEY") or ""
    ).strip()
    api_url = (os.getenv("GPU_PROVIDER_RUNPOD_API_URL") or DEFAULT_RUNPOD_API_URL).strip()
    return RunPodConfig(
        enabled=raw_enabled in ("1", "true", "yes", "on"),
        api_key=api_key,
        api_url=api_url or DEFAULT_RUNPOD_API_URL,
    )
