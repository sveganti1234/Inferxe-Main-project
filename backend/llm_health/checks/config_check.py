"""Configuration and credential readiness check for LLM providers."""

from __future__ import annotations

from typing import Optional

from backend.llm_adapters.base import BaseLlmProvider

from ..core.checks import BaseLlmHealthCheck
from ..core.config import LlmHealthThresholds
from ..core.types import LlmCheckResult, LlmCheckStatus


class ConfigurationCheck(BaseLlmHealthCheck):
    """Verify whether a provider is configured (and optionally enabled)."""

    def __init__(self, *, enabled: Optional[bool] = None) -> None:
        self._enabled = enabled

    @property
    def name(self) -> str:
        return "configuration"

    async def run(
        self,
        provider: BaseLlmProvider,
        thresholds: Optional[LlmHealthThresholds] = None,
    ) -> LlmCheckResult:
        if self._enabled is False:
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.UNAVAILABLE,
                message=f"Provider '{provider.provider_id}' is disabled.",
                details={"enabled": False, "configured": provider.is_configured()},
            )
        if not provider.is_configured():
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.UNAVAILABLE,
                message=f"Credentials are not configured for '{provider.provider_id}'.",
                details={"enabled": self._enabled, "configured": False},
            )
        return LlmCheckResult(
            check_name=self.name,
            status=LlmCheckStatus.PASSED,
            message=f"Provider '{provider.provider_id}' is configured.",
            details={"enabled": self._enabled, "configured": True},
        )
