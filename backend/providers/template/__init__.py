"""Starter Template Package for New Cloud GPU Provider Adapters."""

from .adapter import TemplateGpuProvider
from .config import TemplateProviderConfig, load_template_config

__all__ = ["TemplateGpuProvider", "TemplateProviderConfig", "load_template_config"]
