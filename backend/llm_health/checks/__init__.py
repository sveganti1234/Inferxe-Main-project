"""Standard pluggable LLM health checks."""

from __future__ import annotations

from typing import List

from ..core.checks import BaseLlmHealthCheck
from .config_check import ConfigurationCheck
from .connectivity_check import ConnectivityHealthCheck
from .latency_check import LatencyThresholdCheck
from .models_check import ModelListingCheck


def get_standard_llm_checks() -> List[BaseLlmHealthCheck]:
    """Return the default ordered list of LLM health checks."""
    return [
        ConfigurationCheck(),
        ConnectivityHealthCheck(),
        ModelListingCheck(),
        LatencyThresholdCheck(),
    ]


__all__ = [
    "ConfigurationCheck",
    "ConnectivityHealthCheck",
    "LatencyThresholdCheck",
    "ModelListingCheck",
    "get_standard_llm_checks",
]
