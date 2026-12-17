"""Connectivity health check reusing BaseLlmProvider.health_check()."""

from __future__ import annotations

import asyncio
import time
from typing import Optional

from backend.llm_adapters.base import (
    BaseLlmProvider,
    LlmAuthenticationError,
    LlmProviderError,
    LlmTimeoutError,
    LlmUnavailableError,
)
from backend.llm_adapters.capabilities import LlmProviderStatusEnum
from backend.llm_adapters.http_client import sanitize_secret_text

from ..core.checks import BaseLlmHealthCheck
from ..core.config import LlmHealthThresholds
from ..core.types import LlmCheckResult, LlmCheckStatus


class ConnectivityHealthCheck(BaseLlmHealthCheck):
    """Execute `provider.health_check()` within configured timeout."""

    @property
    def name(self) -> str:
        return "connectivity"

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
            if res.status == LlmProviderStatusEnum.MISSING_CREDENTIALS:
                return LlmCheckResult(
                    check_name=self.name,
                    status=LlmCheckStatus.UNAVAILABLE,
                    message=sanitize_secret_text(res.message or "Missing credentials."),
                    latency_ms=latency_ms,
                )
            if res.ok:
                return LlmCheckResult(
                    check_name=self.name,
                    status=LlmCheckStatus.PASSED,
                    message=sanitize_secret_text(res.message or "Provider is reachable."),
                    latency_ms=latency_ms,
                )
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.FAILED,
                message=sanitize_secret_text(res.message or "Provider health check failed."),
                latency_ms=latency_ms,
                error=sanitize_secret_text(res.message or "health_check returned ok=False"),
            )
        except asyncio.TimeoutError:
            latency_ms = round((time.perf_counter() - start) * 1000.0, 2)
            msg = f"Connectivity check timed out after {cfg.check_timeout_seconds:.1f}s."
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.FAILED,
                message=msg,
                latency_ms=latency_ms,
                error=msg,
            )
        except LlmAuthenticationError as exc:
            latency_ms = round((time.perf_counter() - start) * 1000.0, 2)
            safe = sanitize_secret_text(str(exc))
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.FAILED,
                message="Authentication failed.",
                latency_ms=latency_ms,
                error=safe,
            )
        except (LlmTimeoutError, LlmUnavailableError, LlmProviderError) as exc:
            latency_ms = round((time.perf_counter() - start) * 1000.0, 2)
            safe = sanitize_secret_text(str(exc))
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.FAILED,
                message=safe,
                latency_ms=latency_ms,
                error=safe,
            )
        except Exception as exc:  # noqa: BLE001
            latency_ms = round((time.perf_counter() - start) * 1000.0, 2)
            safe = sanitize_secret_text(str(exc) or type(exc).__name__)
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.FAILED,
                message="Unexpected connectivity error.",
                latency_ms=latency_ms,
                error=safe,
            )
