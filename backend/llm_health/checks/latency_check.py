"""Latency threshold check for LLM providers."""

from __future__ import annotations

import asyncio
import time
from typing import Optional

from backend.llm_adapters.base import BaseLlmProvider, LlmProviderError
from backend.llm_adapters.http_client import sanitize_secret_text

from ..core.checks import BaseLlmHealthCheck
from ..core.config import LlmHealthThresholds
from ..core.types import LlmCheckResult, LlmCheckStatus


class LatencyThresholdCheck(BaseLlmHealthCheck):
    """Measure provider response latency and compare against thresholds."""

    @property
    def name(self) -> str:
        return "latency"

    async def run(
        self,
        provider: BaseLlmProvider,
        thresholds: Optional[LlmHealthThresholds] = None,
    ) -> LlmCheckResult:
        cfg = thresholds or LlmHealthThresholds.default()
        if not provider.is_configured():
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.UNAVAILABLE,
                message=f"Provider '{provider.provider_id}' is not configured.",
            )

        start = time.perf_counter()
        try:
            res = await asyncio.wait_for(
                provider.health_check(),
                timeout=cfg.check_timeout_seconds,
            )
            latency_ms = (
                res.latency_ms
                if res.latency_ms is not None
                else round((time.perf_counter() - start) * 1000.0, 2)
            )
        except asyncio.TimeoutError:
            latency_ms = round((time.perf_counter() - start) * 1000.0, 2)
            msg = f"Latency check timed out after {cfg.check_timeout_seconds:.1f}s."
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.FAILED,
                message=msg,
                latency_ms=latency_ms,
                error=msg,
            )
        except LlmProviderError as exc:
            latency_ms = round((time.perf_counter() - start) * 1000.0, 2)
            safe = sanitize_secret_text(str(exc))
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.FAILED,
                message=safe,
                latency_ms=latency_ms,
                error=safe,
            )

        if latency_ms >= cfg.critical_latency_ms:
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.FAILED,
                message=f"Latency {latency_ms:.1f}ms >= critical threshold {cfg.critical_latency_ms:.1f}ms.",
                latency_ms=latency_ms,
            )
        if latency_ms >= cfg.warning_latency_ms:
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.WARNING,
                message=f"Latency {latency_ms:.1f}ms >= warning threshold {cfg.warning_latency_ms:.1f}ms.",
                latency_ms=latency_ms,
            )
        return LlmCheckResult(
            check_name=self.name,
            status=LlmCheckStatus.PASSED,
            message=f"Latency {latency_ms:.1f}ms is within thresholds.",
            latency_ms=latency_ms,
        )
