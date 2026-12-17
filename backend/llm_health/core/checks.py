"""
Base LLM Health Check Interface
===============================
Abstract base class for individual pluggable LLM health checks.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Optional

from backend.llm_adapters.base import BaseLlmProvider

from .config import LlmHealthThresholds
from .types import LlmCheckResult


class BaseLlmHealthCheck(ABC):
    """Abstract contract for an individual LLM provider health check."""

    @property
    @abstractmethod
    def name(self) -> str:
        """Unique identifier for this check (e.g. 'connectivity', 'models')."""

    @abstractmethod
    async def run(
        self,
        provider: BaseLlmProvider,
        thresholds: Optional[LlmHealthThresholds] = None,
    ) -> LlmCheckResult:
        """Execute the health check against `provider` and return an LlmCheckResult."""
