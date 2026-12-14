"""Generic OpenAI-Compatible LLM provider adapter package."""

from .adapter import OpenAICompatibleProvider, create_provider

__all__ = ["OpenAICompatibleProvider", "create_provider"]
