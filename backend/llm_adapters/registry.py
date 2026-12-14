"""
LLM Provider Registry
=====================
Centralized registry for discovering, initializing, and managing LLM provider adapters.

Adapters under `backend/llm_adapters/<name>/adapter.py` are auto-discovered dynamically
so adding a new provider or removing an optional provider folder works cleanly without
modifying core framework imports.
"""

from __future__ import annotations

import importlib
import inspect
import logging
import os
from pathlib import Path
from typing import Callable, Dict, Iterable, List, Optional

from .base import BaseLlmProvider, LlmProviderError
from .capabilities import LlmProviderStatusEnum
from .types import LlmProviderRegistryStatus

DEFAULT_ENABLED_PROVIDERS = "mock"
PRODUCTION_ENV_VALUES = {"production", "prod"}
_TRUTHY = {"1", "true", "yes", "on"}
_FALSY = {"0", "false", "no", "off"}
_NON_PLUGIN_DIRS = frozenset({"__pycache__", "template", "tests"})

logger = logging.getLogger("inferxe.llm_adapters.registry")


def _is_production_env() -> bool:
    env_name = (
        os.getenv("INFERXE_ENV") or os.getenv("APP_ENV") or os.getenv("ENVIRONMENT") or ""
    ).strip().lower()
    return env_name in PRODUCTION_ENV_VALUES


def _known_env_secrets() -> tuple[str, ...]:
    secrets: List[str] = []
    for key, val in os.environ.items():
        upper = key.upper()
        if val and any(tok in upper for tok in ("API_KEY", "TOKEN", "SECRET", "PASSWORD")):
            secrets.append(val)
    return tuple(secrets)


def _sanitize_secret_text(text: str, secrets: Iterable[str] = ()) -> str:
    cleaned = text or ""
    for secret in secrets:
        if secret and len(secret) >= 4:
            cleaned = cleaned.replace(secret, "[REDACTED]")
    return cleaned


def _enabled_from_env() -> List[str]:
    raw = os.getenv("LLM_PROVIDERS", DEFAULT_ENABLED_PROVIDERS)
    enabled: List[str] = []
    for item in raw.split(","):
        slug = item.strip().lower()
        if slug and slug not in enabled:
            enabled.append(slug)

    for key, val in os.environ.items():
        upper = key.upper()
        if upper.startswith("LLM_PROVIDER_") and upper.endswith("_ENABLED"):
            raw_slug = upper[len("LLM_PROVIDER_"):-len("_ENABLED")].strip().lower()
            no_underscore = raw_slug.replace("_", "")
            hyphenated = raw_slug.replace("_", "-")
            norm_val = (val or "").strip().lower()
            candidates = {raw_slug, hyphenated, no_underscore}
            if norm_val in _TRUTHY:
                chosen = raw_slug if "_" not in raw_slug else hyphenated
                if chosen not in enabled and not any(c in enabled for c in candidates):
                    enabled.append(chosen)
            elif norm_val in _FALSY:
                enabled = [p for p in enabled if p not in candidates]

    if _is_production_env() and "mock" in enabled:
        logger.error("LLM_PROVIDERS includes 'mock' in production; mock is disabled.")
        enabled = [p for p in enabled if p != "mock"]
    return enabled


class LlmProviderRegistry:
    """Registry managing LLM provider adapters."""

    def __init__(
        self,
        enabled: Optional[Iterable[str]] = None,
        *,
        discover_plugins: bool = True,
        plugins_root: Optional[Path] = None,
        package_name: Optional[str] = None,
    ):
        self._providers: Dict[str, BaseLlmProvider] = {}
        self._init_errors: Dict[str, str] = {}
        self._enabled: List[str] = (
            [p.strip().lower() for p in enabled if p.strip()]
            if enabled is not None
            else _enabled_from_env()
        )
        if _is_production_env() and "mock" in self._enabled:
            self._enabled = [p for p in self._enabled if p != "mock"]

        if discover_plugins:
            self._discover_optional_adapters(
                plugins_root=plugins_root or Path(__file__).resolve().parent,
                package_name=package_name or (__package__ or "llm_adapters"),
            )

    def _discover_optional_adapters(self, *, plugins_root: Path, package_name: str) -> None:
        """Auto-discover plug-and-play LLM provider subpackages under `<plugins_root>/*/adapter.py`."""
        if not plugins_root.is_dir():
            return

        for entry in sorted(plugins_root.iterdir(), key=lambda p: p.name.lower()):
            if not entry.is_dir() or entry.name.startswith((".", "_")) or entry.name in _NON_PLUGIN_DIRS:
                continue
            adapter_file = entry / "adapter.py"
            if not adapter_file.is_file():
                continue
            module_name = f"{package_name}.{entry.name}.adapter"
            try:
                module = importlib.import_module(module_name)
            except Exception as exc:  # noqa: BLE001 - faulty plugin must not crash startup
                safe_err = _sanitize_secret_text(str(exc) or type(exc).__name__, _known_env_secrets())
                self._init_errors[entry.name.lower()] = safe_err
                logger.warning("Failed to import LLM provider plugin '%s': %s", entry.name, safe_err)
                continue

            for _, obj in inspect.getmembers(module, inspect.isclass):
                if (
                    issubclass(obj, BaseLlmProvider)
                    and obj is not BaseLlmProvider
                    and not inspect.isabstract(obj)
                    and obj.__module__ == module.__name__
                ):
                    self.register_safely(entry.name.lower(), obj)

    def register_safely(self, provider_id: str, factory: Callable[[], BaseLlmProvider]) -> bool:
        """Instantiate and register a provider without letting initialization errors crash startup."""
        clean_id = (provider_id or "").strip().lower()
        try:
            instance = factory()
            if not isinstance(instance, BaseLlmProvider):
                raise LlmProviderError(
                    f"Provider '{clean_id}' must inherit from BaseLlmProvider.",
                    provider_id=clean_id,
                    status_code=400,
                )
            resolved_id = (instance.provider_id or clean_id).strip().lower()
            self.register(instance)
            self._init_errors.pop(clean_id, None)
            self._init_errors.pop(resolved_id, None)
            return True
        except Exception as exc:  # noqa: BLE001
            safe_err = _sanitize_secret_text(str(exc) or type(exc).__name__, _known_env_secrets())
            self._init_errors[clean_id] = safe_err
            logger.warning("Failed to initialize LLM provider '%s': %s", clean_id, safe_err)
            return False

    def register(self, provider: BaseLlmProvider, *, replace: bool = False) -> None:
        """Register an LLM provider adapter, preventing accidental duplicate registration."""
        if not isinstance(provider, BaseLlmProvider):
            raise LlmProviderError("Provider must inherit from BaseLlmProvider.", status_code=400)
        clean_id = (provider.provider_id or "").strip().lower()
        if not clean_id:
            raise LlmProviderError("Provider must define a non-empty provider_id.", status_code=400)
        if clean_id in self._providers and not replace:
            raise LlmProviderError(
                f"LLM Provider '{clean_id}' is already registered.",
                provider_id=clean_id,
                status_code=409,
            )
        self._providers[clean_id] = provider
        self._init_errors.pop(clean_id, None)

    def enable_provider(self, provider_id: str) -> None:
        clean_id = (provider_id or "").strip().lower()
        if clean_id not in self._providers:
            raise LlmProviderError(
                f"LLM Provider '{provider_id}' is not registered.",
                provider_id=provider_id,
                status_code=400,
            )
        if clean_id == "mock" and _is_production_env():
            raise LlmProviderError(
                "Mock LLM provider cannot be enabled in production.",
                provider_id="mock",
                status_code=400,
            )
        if clean_id not in self._enabled:
            self._enabled.append(clean_id)

    def disable_provider(self, provider_id: str) -> None:
        clean_id = (provider_id or "").strip().lower()
        self._enabled = [p for p in self._enabled if p != clean_id]

    def get(self, provider_id: str) -> BaseLlmProvider:
        clean_id = (provider_id or "").strip().lower()
        if clean_id in self._providers:
            return self._providers[clean_id]
        raise LlmProviderError(
            f"LLM Provider '{provider_id}' is not registered.",
            provider_id=clean_id,
            status_code=404,
        )

    def list_all(self) -> List[BaseLlmProvider]:
        return list(self._providers.values())

    def list_enabled(self) -> List[BaseLlmProvider]:
        return [
            self._providers[pid]
            for pid in self._enabled
            if pid in self._providers
        ]

    def list_configured(self) -> List[BaseLlmProvider]:
        return [
            p for p in self.list_enabled()
            if p.is_configured()
        ]

    def is_available(self, provider_id: str) -> bool:
        clean_id = (provider_id or "").strip().lower()
        if clean_id not in self._enabled or clean_id not in self._providers:
            return False
        return bool(self._providers[clean_id].is_configured())

    def list_statuses(self) -> List[LlmProviderRegistryStatus]:
        statuses: List[LlmProviderRegistryStatus] = []
        seen = set()
        for pid, provider in sorted(self._providers.items()):
            seen.add(pid)
            enabled = pid in self._enabled
            configured = bool(provider.is_configured())
            if not enabled:
                status_val = LlmProviderStatusEnum.DISABLED.value
            elif not configured:
                status_val = LlmProviderStatusEnum.MISSING_CREDENTIALS.value
            else:
                status_val = LlmProviderStatusEnum.ENABLED.value
            statuses.append(
                LlmProviderRegistryStatus(
                    provider_id=pid,
                    display_name=provider.display_name,
                    status=status_val,
                    enabled=enabled,
                    configured=configured,
                    is_mock=bool(provider.is_mock),
                    capabilities=provider.capabilities(),
                )
            )
        for pid, err in sorted(self._init_errors.items()):
            if pid in seen:
                continue
            statuses.append(
                LlmProviderRegistryStatus(
                    provider_id=pid,
                    display_name=pid,
                    status=LlmProviderStatusEnum.INITIALIZATION_FAILED.value,
                    enabled=pid in self._enabled,
                    configured=False,
                    is_mock=False,
                    capabilities=[],
                    error=err,
                )
            )
        return statuses


_default_registry: Optional[LlmProviderRegistry] = None


def get_llm_registry() -> LlmProviderRegistry:
    """Return the process-wide default LlmProviderRegistry."""
    global _default_registry
    if _default_registry is None:
        _default_registry = LlmProviderRegistry()
    return _default_registry
