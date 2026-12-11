"""Settings for the LLM portal service, all read from the environment at call time.

  NVIDIA_API_KEY            model provider key (shared with backend/.env)
  NVIDIA_BASE_URL           provider endpoint (default: NVIDIA's OpenAI-compatible API)
  NVIDIA_MODEL              default model
  NVIDIA_ALLOWED_MODELS     comma-separated extra models the portal may use
  LLM_PORTAL_ENABLED        false turns chat off (default true)
  LLM_PORTAL_DEMO_MODE      simulated replies, used only while no NVIDIA key is set
  LLM_PORTAL_PER_MINUTE     process-wide chat budget per minute (default 30)
  LLM_PORTAL_MAX_CONCURRENCY  simultaneous model calls (default 8)
  LLM_PORTAL_QUEUE_SECONDS  how long a request may wait for a free slot (default 2)
"""

import logging
import os
from typing import FrozenSet, Tuple

logger = logging.getLogger("inferxe.llm_portal")

DEFAULT_MODEL = "nvidia/nemotron-3.5-bolt-e4b"
DEFAULT_PER_MINUTE = 30
DEFAULT_CONCURRENCY = 8
DEFAULT_QUEUE_SECONDS = 2

_FALSE = ("0", "false", "no", "off")
_TRUE = ("1", "true", "yes", "on")


DEFAULT_OLLAMA_MODEL = "qwen2.5:1.5b"


def ollama_enabled() -> bool:
    """Local Ollama chat mode when opted in and no NVIDIA API key is configured."""
    flag = (os.getenv("LLM_PORTAL_OLLAMA_ENABLED") or "").strip().lower() in _TRUE
    return flag and not nvidia_key_configured()


def configured_models() -> Tuple[str, FrozenSet[str]]:
    """(default model, models the portal may use). Clients never choose a model id."""
    if ollama_enabled():
        default = (os.getenv("LLM_PORTAL_OLLAMA_MODEL") or DEFAULT_OLLAMA_MODEL).strip()
        extra = {m.strip() for m in (os.getenv("LLM_PORTAL_OLLAMA_ALLOWED_MODELS") or "").split(",") if m.strip()}
        return default, frozenset({default} | extra)
    default = (os.getenv("NVIDIA_MODEL") or DEFAULT_MODEL).strip()
    extra = {m.strip() for m in (os.getenv("NVIDIA_ALLOWED_MODELS") or "").split(",") if m.strip()}
    return default, frozenset({default} | extra)


def nvidia_key_configured() -> bool:
    key = (os.getenv("NVIDIA_API_KEY") or "").strip()
    return bool(key) and "your-key-here" not in key


def demo_enabled() -> bool:
    """Simulated replies only when the flag is on AND no real or Ollama provider is active."""
    flag = (os.getenv("LLM_PORTAL_DEMO_MODE") or "").strip().lower() in _TRUE
    return flag and not nvidia_key_configured() and not ollama_enabled()


def chat_enabled() -> bool:
    return (os.getenv("LLM_PORTAL_ENABLED") or "true").strip().lower() not in _FALSE


def _positive_int(name: str, default: int) -> int:
    raw = (os.getenv(name) or "").strip()
    if raw:
        try:
            value = int(raw)
            if value >= 1:
                return value
        except ValueError:
            pass
        logger.error("%s must be an integer >= 1; using %d.", name, default)
    return default


def per_minute_budget() -> int:
    return _positive_int("LLM_PORTAL_PER_MINUTE", DEFAULT_PER_MINUTE)


def max_concurrency() -> int:
    return _positive_int("LLM_PORTAL_MAX_CONCURRENCY", DEFAULT_CONCURRENCY)


def queue_seconds() -> int:
    return _positive_int("LLM_PORTAL_QUEUE_SECONDS", DEFAULT_QUEUE_SECONDS)
