"""
LLM Health Check Thresholds & Configuration
=========================================
Configurable timeouts, latency thresholds, and scoring parameters.
"""

from __future__ import annotations

from pydantic import BaseModel, model_validator


class LlmHealthThresholds(BaseModel):
    """Configurable thresholds and scoring weights for LLM health evaluation."""

    check_timeout_seconds: float = 10.0
    warning_latency_ms: float = 1500.0
    critical_latency_ms: float = 5000.0
    check_interval_seconds: float = 60.0
    warning_penalty: float = 20.0
    failure_penalty: float = 50.0
    # Model-level checks: the listing check (free) always runs; the one-token chat probe is paid inference, so it
    # runs only when explicitly enabled, and never for more than max_models_per_provider models per provider.
    model_probe_enabled: bool = False
    max_models_per_provider: int = 25

    @model_validator(mode="after")
    def _validate_thresholds(self) -> "LlmHealthThresholds":
        if self.max_models_per_provider < 1:
            raise ValueError("max_models_per_provider must be at least 1.")
        if self.check_timeout_seconds <= 0:
            raise ValueError("check_timeout_seconds must be positive.")
        if self.warning_latency_ms <= 0 or self.critical_latency_ms <= 0:
            raise ValueError("Latency thresholds must be positive.")
        if self.warning_latency_ms >= self.critical_latency_ms:
            raise ValueError("warning_latency_ms must be less than critical_latency_ms.")
        if self.check_interval_seconds <= 0:
            raise ValueError("check_interval_seconds must be positive.")
        if self.warning_penalty < 0 or self.failure_penalty < 0:
            raise ValueError("Scoring penalties cannot be negative.")
        return self

    @classmethod
    def default(cls) -> "LlmHealthThresholds":
        return cls()
