"""Optional model-listing health check based on provider capabilities."""

from __future__ import annotations

import asyncio
import time
from typing import Optional

from backend.llm_adapters.base import (
    BaseLlmProvider,
    LlmProviderError,
    LlmUnsupportedOperationError,
)
from backend.llm_adapters.capabilities import LlmCapability
from backend.llm_adapters.http_client import sanitize_secret_text

from ..core.checks import BaseLlmHealthCheck
from ..core.config import LlmHealthThresholds
from ..core.types import LlmCheckResult, LlmCheckStatus


class ModelListingCheck(BaseLlmHealthCheck):
    """Verify model listing when the provider supports LIST_MODELS."""

    @property
    def name(self) -> str:
        return "models"

    async def run(
        self,
        provider: BaseLlmProvider,
        thresholds: Optional[LlmHealthThresholds] = None,
    ) -> LlmCheckResult:
        if not provider.supports(LlmCapability.LIST_MODELS):
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.UNSUPPORTED,
                message=f"Provider '{provider.provider_id}' does not support model listing.",
            )
        if not provider.is_configured():
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.UNAVAILABLE,
                message=f"Provider '{provider.provider_id}' is not configured.",
            )

        cfg = thresholds or LlmHealthThresholds.default()
        start = time.perf_counter()
        try:
            models = await asyncio.wait_for(
                provider.list_models(),
                timeout=cfg.check_timeout_seconds,
            )
            latency_ms = round((time.perf_counter() - start) * 1000.0, 2)
            if not isinstance(models, list) or len(models) == 0:
                return LlmCheckResult(
                    check_name=self.name,
                    status=LlmCheckStatus.WARNING,
                    message=f"Provider '{provider.provider_id}' returned no models.",
                    latency_ms=latency_ms,
                    details={"model_count": 0},
                )
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.PASSED,
                message=f"Listed {len(models)} model(s).",
                latency_ms=latency_ms,
                details={"model_count": len(models)},
            )
        except LlmUnsupportedOperationError as exc:
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.UNSUPPORTED,
                message=sanitize_secret_text(str(exc)),
            )
        except asyncio.TimeoutError:
            latency_ms = round((time.perf_counter() - start) * 1000.0, 2)
            msg = f"Model listing timed out after {cfg.check_timeout_seconds:.1f}s."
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
        except Exception as exc:  # noqa: BLE001
            latency_ms = round((time.perf_counter() - start) * 1000.0, 2)
            safe = sanitize_secret_text(str(exc) or type(exc).__name__)
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.FAILED,
                message="Unexpected model listing error.",
                latency_ms=latency_ms,
                error=safe,
            )
