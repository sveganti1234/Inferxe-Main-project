"""Version-controlled prompt, model, retrieval, and session-memory configuration loader."""

import hashlib
import json
import os
from typing import Any, Dict, Optional

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
DEFAULT_RUNTIME_CONFIG_PATH = os.path.join(REPO_ROOT, "database", "config", "rag_runtime_config.json")
RUNTIME_CONFIG_ENV = "RAG_RUNTIME_CONFIG_PATH"


class RuntimeConfigError(Exception):
    """Raised when rag_runtime_config.json is missing, malformed, or fails integrity checks."""


def resolve_config_path(config_path: Optional[str] = None) -> str:
    return (config_path or os.environ.get(RUNTIME_CONFIG_ENV) or DEFAULT_RUNTIME_CONFIG_PATH).strip()


def load_runtime_config(
    config_path: Optional[str] = None,
    expected_prompt: Optional[str] = None,
) -> Dict[str, Any]:
    """Load and validate version-controlled RAG runtime configuration."""
    path = resolve_config_path(config_path)
    if not path or not os.path.isfile(path):
        raise RuntimeConfigError(f"Runtime config file not found: {path}")

    try:
        with open(path, "r", encoding="utf-8") as f:
            cfg = json.load(f)
    except Exception as exc:
        raise RuntimeConfigError(f"Failed to parse runtime config ({type(exc).__name__}): {exc}") from exc

    if not isinstance(cfg, dict) or cfg.get("schema_version") != 1:
        raise RuntimeConfigError("Runtime config must be a JSON object with schema_version == 1.")

    for key in ("config_version", "prompt_version", "system_prompt", "system_prompt_sha256", "models", "retrieval", "session_memory"):
        if not cfg.get(key):
            raise RuntimeConfigError(f"Runtime config missing required field: {key}")

    prompt_text = str(cfg["system_prompt"])
    prompt_sha = hashlib.sha256(prompt_text.encode("utf-8")).hexdigest()
    if prompt_sha != str(cfg["system_prompt_sha256"]).strip().lower():
        raise RuntimeConfigError(
            f"system_prompt_sha256 mismatch in runtime config: computed {prompt_sha[:12]} != {str(cfg['system_prompt_sha256'])[:12]}"
        )
    if expected_prompt is not None and prompt_text != expected_prompt:
        raise RuntimeConfigError("Runtime config system_prompt drifted from active STRICT_SYSTEM_PROMPT.")

    models = cfg["models"]
    retrieval = cfg["retrieval"]
    memory = cfg["session_memory"]
    if not isinstance(models, dict) or not isinstance(retrieval, dict) or not isinstance(memory, dict):
        raise RuntimeConfigError("models, retrieval, and session_memory must be JSON objects.")

    for field in ("chat_model", "fallback_chat_model", "embedding_model"):
        if not str(models.get(field) or "").strip():
            raise RuntimeConfigError(f"Runtime config models.{field} must be non-empty.")

    _require_positive_int(models.get("embedding_dimension"), "models.embedding_dimension", minimum=1)
    _require_positive_int(retrieval.get("top_k"), "retrieval.top_k", minimum=1)
    _require_positive_int(memory.get("ttl_seconds"), "session_memory.ttl_seconds", minimum=60)
    _require_positive_int(memory.get("idle_ttl_seconds"), "session_memory.idle_ttl_seconds", minimum=60)
    _require_positive_int(memory.get("max_sessions"), "session_memory.max_sessions", minimum=1)
    _require_positive_int(memory.get("max_turns"), "session_memory.max_turns", minimum=1)
    _require_positive_int(memory.get("max_message_chars"), "session_memory.max_message_chars", minimum=200)
    return cfg


def _require_positive_int(value: Any, label: str, minimum: int = 1) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise RuntimeConfigError(f"Runtime config {label} must be an integer >= {minimum} (got {value!r}).")
    return value
