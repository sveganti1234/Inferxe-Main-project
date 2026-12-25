"""
GPU Provider Registry
=====================
Centralized registry for discovering, initializing, and managing GPU cloud provider adapters.

Adapters under `backend/providers/<name>/adapter.py` are auto-discovered dynamically at
startup so adding a new provider or deleting an optional provider folder works cleanly
without modifying core framework imports.
"""

from __future__ import annotations

import importlib
import inspect
import logging
import os
from pathlib import Path
from typing import Callable, Dict, Iterable, List, Optional, Tuple

from .base import (
    BaseGpuProvider,
    ProviderAuthenticationError,
    ProviderCapacityUnavailableError,
    ProviderError,
)
from .capabilities import ProviderStatusEnum
from .capacity_overrides import CapacityOverrides, override_key
from .http_client import sanitize_secret_text
from .mock_adapter import MockGpuProvider
from .types import (
    ContainerConfig,
    GpuOffering,
    ProviderHealthCheckResult,
    ProviderRegistryStatus,
)

DEFAULT_ENABLED_PROVIDERS = "mock"
PRODUCTION_ENV_VALUES = {"production", "prod"}  # aligned with inference.auth
_TRUTHY = {"1", "true", "yes", "on"}
_FALSY = {"0", "false", "no", "off"}
_NON_PLUGIN_DIRS = frozenset({"__pycache__", "template", "tests", "nvidia"})

logger = logging.getLogger("inferxe.providers")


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


def _enabled_from_env() -> List[str]:
    raw = os.getenv("GPU_PROVIDERS", DEFAULT_ENABLED_PROVIDERS)
    enabled: List[str] = []
    for item in raw.split(","):
        slug = item.strip().lower()
        if slug and slug not in enabled:
            enabled.append(slug)

    # Apply per-provider overrides: GPU_PROVIDER_<NAME>_ENABLED=true|false
    for key, val in os.environ.items():
        upper = key.upper()
        if upper.startswith("GPU_PROVIDER_") and upper.endswith("_ENABLED"):
            raw_slug = upper[len("GPU_PROVIDER_"):-len("_ENABLED")].strip().lower()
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
        # The mock provider fabricates instances; customers must never be sold one.
        logger.error("GPU_PROVIDERS includes 'mock' in production; mock is disabled for new deployments.")
        enabled = [p for p in enabled if p != "mock"]
    return enabled


class ProviderRegistry:
    """Registry managing GPU provider adapters.

    Every registered provider stays reachable through get() so existing instances can always be
    stopped or terminated; only enabled, configured providers serve new deployments.
    """

    def __init__(self, enabled: Optional[Iterable[str]] = None, *, discover_plugins: bool = True):
        self._providers: Dict[str, BaseGpuProvider] = {}
        self._init_errors: Dict[str, str] = {}
        self._enabled: List[str] = (
            [p.strip().lower() for p in enabled if p.strip()]
            if enabled is not None
            else _enabled_from_env()
        )
        if _is_production_env() and "mock" in self._enabled:
            self._enabled = [p for p in self._enabled if p != "mock"]

        # Admin capacity overrides (migration 048); installed by the inference service, None = nothing blocked.
        self._capacity_overrides: Optional[CapacityOverrides] = None

        self.register_safely("mock", MockGpuProvider)
        if discover_plugins:
            self._discover_optional_adapters()

    def _discover_optional_adapters(self) -> None:
        """Auto-discover plug-and-play provider subpackages under `backend/providers/*/adapter.py`."""
        providers_root = Path(__file__).resolve().parent
        package_name = __package__ or "providers"

        for entry in sorted(providers_root.iterdir(), key=lambda p: p.name.lower()):
            if not entry.is_dir() or entry.name.startswith((".", "_")) or entry.name in _NON_PLUGIN_DIRS:
                continue
            adapter_file = entry / "adapter.py"
            if not adapter_file.is_file():
                continue
            module_name = f"{package_name}.{entry.name}.adapter"
            try:
                module = importlib.import_module(module_name)
            except Exception as exc:  # noqa: BLE001 - faulty or incomplete plugin must not break startup
                safe_err = sanitize_secret_text(str(exc) or type(exc).__name__, _known_env_secrets())
                self._init_errors[entry.name.lower()] = safe_err
                logger.warning("Failed to import GPU provider plugin '%s': %s", entry.name, safe_err)
                continue

            for _, obj in inspect.getmembers(module, inspect.isclass):
                if (
                    issubclass(obj, BaseGpuProvider)
                    and obj is not BaseGpuProvider
                    and not inspect.isabstract(obj)
                    and obj.__module__ == module.__name__
                ):
                    self.register_safely(entry.name.lower(), obj)

    def register_safely(self, provider_id: str, factory: Callable[[], BaseGpuProvider]) -> bool:
        """Instantiate and register a provider without letting initialization errors crash startup."""
        clean_id = (provider_id or "").strip().lower()
        try:
            instance = factory()
            resolved_id = (instance.provider_id or clean_id).strip().lower()
            self.register(instance)
            self._init_errors.pop(clean_id, None)
            self._init_errors.pop(resolved_id, None)
            return True
        except Exception as exc:  # noqa: BLE001 - faulty optional provider must not break backend boot
            safe_err = sanitize_secret_text(str(exc) or type(exc).__name__, _known_env_secrets())
            self._init_errors[clean_id] = safe_err
            logger.warning("Failed to initialize GPU provider '%s': %s", clean_id, safe_err)
            return False

    def register(self, provider: BaseGpuProvider, *, replace: bool = False) -> None:
        """Register a provider adapter, preventing accidental duplicate registration."""
        clean_id = (provider.provider_id or "").strip().lower()
        if not clean_id:
            raise ProviderError("Provider must define a non-empty provider_id.", status_code=400)
        if clean_id in self._providers and not replace:
            raise ProviderError(
                f"GPU Provider '{clean_id}' is already registered.",
                provider_id=clean_id,
                status_code=409,
            )
        self._providers[clean_id] = provider
        self._init_errors.pop(clean_id, None)

    def enable_provider(self, provider_id: str) -> None:
        """Enable a registered provider for offerings and provisioning."""
        clean_id = (provider_id or "").strip().lower()
        if clean_id not in self._providers:
            raise ProviderError(
                f"GPU Provider '{provider_id}' is not registered.",
                provider_id=provider_id,
                status_code=400,
            )
        if clean_id == "mock" and _is_production_env():
            raise ProviderError(
                "Mock GPU provider cannot be enabled in production.",
                provider_id="mock",
                status_code=400,
            )
        if clean_id not in self._enabled:
            self._enabled.append(clean_id)

    def disable_provider(self, provider_id: str) -> None:
        """Disable a provider for new offerings/deployments (existing instance lookup stays intact)."""
        clean_id = (provider_id or "").strip().lower()
        self._enabled = [p for p in self._enabled if p != clean_id]

    def set_capacity_overrides(self, overrides: Optional[CapacityOverrides]) -> None:
        """Install (or remove, with None) the admin capacity overrides that offer listing and selection obey."""
        self._capacity_overrides = overrides

    def _blocked_offers(self):
        return self._capacity_overrides.blocked() if self._capacity_overrides is not None else {}

    def get(self, provider_id: str) -> BaseGpuProvider:
        """Retrieve a provider adapter by its slug."""
        clean_id = (provider_id or "").strip().lower()
        if clean_id in self._providers:
            return self._providers[clean_id]
        raise ProviderError(
            f"GPU Provider '{provider_id}' is not registered. Available: {list(self._providers.keys())}",
            provider_id=provider_id,
            status_code=400,
        )

    def list_providers(self) -> List[str]:
        """List registered provider IDs."""
        return list(self._providers.keys())

    def enabled_providers(self) -> List[BaseGpuProvider]:
        """Registered providers marked enabled (never returns mock in production)."""
        in_prod = _is_production_env()
        return [
            self._providers[p]
            for p in self._enabled
            if p in self._providers and not (in_prod and self._providers[p].is_mock)
        ]

    def get_provider_status(self, provider_id: str) -> ProviderRegistryStatus:
        """Return sanitized registration & configuration status for a provider."""
        clean_id = (provider_id or "").strip().lower()
        if clean_id in self._init_errors:
            return ProviderRegistryStatus(
                provider_id=clean_id,
                display_name=clean_id,
                status=ProviderStatusEnum.INITIALIZATION_FAILED.value,
                enabled=False,
                configured=False,
                message=self._init_errors[clean_id],
            )
        provider = self.get(clean_id)
        is_enabled = clean_id in self._enabled and not (
            _is_production_env() and provider.is_mock
        )
        configured = provider.is_configured()
        if not is_enabled:
            status_val = ProviderStatusEnum.DISABLED.value
            msg = "Provider is disabled."
        elif not configured:
            status_val = ProviderStatusEnum.MISSING_CREDENTIALS.value
            msg = "Provider enabled but API credentials are not configured."
        else:
            status_val = ProviderStatusEnum.ENABLED.value
            msg = "Provider enabled and configured."
        return ProviderRegistryStatus(
            provider_id=provider.provider_id,
            display_name=provider.display_name,
            status=status_val,
            enabled=is_enabled,
            configured=configured,
            is_mock=provider.is_mock is True,
            capabilities=provider.capabilities(),
            message=msg,
        )

    def list_provider_statuses(self) -> List[ProviderRegistryStatus]:
        """Return sanitized statuses for all registered and failed-init providers."""
        seen = list(self._providers.keys()) + [
            pid for pid in self._init_errors if pid not in self._providers
        ]
        return [self.get_provider_status(pid) for pid in seen]

    async def check_all_providers_health(self) -> List[ProviderHealthCheckResult]:
        """Probe API connectivity and credential readiness across registered providers."""
        results: List[ProviderHealthCheckResult] = []
        for status_entry in self.list_provider_statuses():
            pid = status_entry.provider_id
            if status_entry.status == ProviderStatusEnum.INITIALIZATION_FAILED.value:
                results.append(
                    ProviderHealthCheckResult(
                        provider_id=pid,
                        display_name=status_entry.display_name,
                        status=ProviderStatusEnum.UNAVAILABLE.value,
                        configured=False,
                        message=status_entry.message,
                    )
                )
                continue
            provider = self._providers[pid]
            if not status_entry.enabled:
                results.append(
                    ProviderHealthCheckResult(
                        provider_id=provider.provider_id,
                        display_name=provider.display_name,
                        status=ProviderStatusEnum.DISABLED.value,
                        configured=status_entry.configured,
                        capabilities=status_entry.capabilities,
                        data_source="mock" if provider.is_mock else "provider",
                        message="Provider is disabled.",
                    )
                )
                continue
            if not status_entry.configured:
                results.append(
                    ProviderHealthCheckResult(
                        provider_id=provider.provider_id,
                        display_name=provider.display_name,
                        status=ProviderStatusEnum.MISSING_CREDENTIALS.value,
                        configured=False,
                        capabilities=status_entry.capabilities,
                        data_source="mock" if provider.is_mock else "provider",
                        message="API credentials not configured.",
                    )
                )
                continue
            raw = await provider.check_api_health()
            results.append(ProviderHealthCheckResult(**raw))
        return results

    @staticmethod
    def _offering_sort_key(offer: GpuOffering) -> Tuple[float, float]:
        inr = offer.hourly_price_inr if offer.hourly_price_inr is not None else float("inf")
        usd = offer.hourly_price_usd if offer.hourly_price_usd is not None else float("inf")
        return (inr, usd)

    async def list_offerings(self) -> List[GpuOffering]:
        """Normalized catalogue across enabled providers (skips unconfigured/unavailable gracefully)."""
        offerings: List[GpuOffering] = []
        blocked = self._blocked_offers()
        for provider in self.enabled_providers():
            if not provider.is_configured() and provider.requires_credentials_for_catalog:
                logger.info(
                    "Skipping GPU offerings for '%s': credentials not configured.",
                    provider.provider_id,
                )
                continue
            provider_supports_notebooks = not provider.unsupported_features(notebook=True)
            caps = provider.capabilities()
            try:
                provider_offerings = await provider.list_offerings()
            except ProviderError as exc:
                logger.warning(
                    "Skipping unavailable offerings from '%s': %s",
                    provider.provider_id,
                    sanitize_secret_text(exc.message, _known_env_secrets()),
                )
                continue
            for offer in provider_offerings:
                offer_supports_notebooks = provider_supports_notebooks and (offer.supports_notebooks is not False)
                resolved_offer_id = offer.offer_id or (
                    f"{offer.provider_id}:{offer.gpu_id}:{offer.region}:{offer.pricing_type.value}"
                )
                update = {
                    "offer_id": resolved_offer_id,
                    "provider_name": offer.provider_name or provider.display_name,
                    "supports_notebooks": offer_supports_notebooks,
                    "capabilities": offer.capabilities or caps,
                    "data_source": "mock" if provider.is_mock else offer.data_source,
                    # Only the registry sets this (an adapter cannot mark its own offers); None = no admin block.
                    "admin_capacity_status": blocked.get(override_key(offer)),
                }
                if update["admin_capacity_status"]:  # paused / maintenance: listed, never offered as available
                    update.update(is_available=False, available_quantity=0)
                offerings.append(offer.model_copy(update=update))
        return offerings

    async def select_offering(
        self,
        gpu_id: str,
        provider_id: Optional[str] = None,
        region: Optional[str] = None,
        notebook: bool = False,
        container: Optional[ContainerConfig] = None,
        offer_id: Optional[str] = None,
        pricing_type: Optional[str] = None,
    ) -> Tuple[BaseGpuProvider, GpuOffering]:
        """Pick the provider for a GPU: the requested offer/provider, else the cheapest enabled available provider."""
        clean_offer_id = (offer_id or "").strip() or None
        clean_pricing_type = (pricing_type or "").strip().lower() or None
        candidates = self.enabled_providers()
        if provider_id:
            clean = provider_id.strip().lower()
            candidates = [p for p in candidates if p.provider_id == clean]
            if not candidates:
                raise ProviderError(
                    f"GPU Provider '{provider_id}' is not enabled",
                    provider_id=provider_id,
                    status_code=400,
                )
            if not candidates[0].is_configured() and candidates[0].requires_credentials_for_catalog:
                raise ProviderAuthenticationError(
                    f"GPU Provider '{provider_id}' is missing required API credentials.",
                    provider_id=candidates[0].provider_id,
                )
            if notebook or container is not None:
                missing = candidates[0].unsupported_features(notebook=notebook, container=container)
                if missing:
                    raise ProviderError(
                        f"{candidates[0].display_name} does not support {', '.join(missing)}",
                        provider_id=candidates[0].provider_id,
                        status_code=400,
                    )
        else:
            candidates = [
                p for p in candidates
                if p.is_configured() or not p.requires_credentials_for_catalog
            ]
            if notebook or container is not None:
                candidates = [p for p in candidates if not p.unsupported_features(notebook=notebook, container=container)]

        best: Optional[Tuple[BaseGpuProvider, GpuOffering]] = None
        unsupported_match = False
        blocked_match = False
        blocked = self._blocked_offers()
        for provider in candidates:
            provider_supports_notebooks = not provider.unsupported_features(notebook=True)
            try:
                provider_offerings = await provider.list_offerings()
            except ProviderError as exc:
                if provider_id:
                    raise
                logger.warning(
                    "Skipping provider '%s' during offering selection: %s",
                    provider.provider_id,
                    sanitize_secret_text(exc.message, _known_env_secrets()),
                )
                continue
            for offer in provider_offerings:
                if offer.gpu_id != gpu_id or not offer.is_available or offer.available_quantity <= 0:
                    continue
                if region and offer.region != region:
                    continue
                resolved_offer_id = offer.offer_id or (
                    f"{offer.provider_id}:{offer.gpu_id}:{offer.region}:{offer.pricing_type.value}"
                )
                if clean_offer_id and resolved_offer_id != clean_offer_id:
                    continue
                if clean_pricing_type and offer.pricing_type.value.lower() != clean_pricing_type:
                    continue
                if override_key(offer) in blocked:
                    blocked_match = True
                    continue
                if notebook and (not provider_supports_notebooks or offer.supports_notebooks is False):
                    unsupported_match = True
                    continue
                resolved = offer.model_copy(
                    update={
                        "offer_id": resolved_offer_id,
                        "provider_name": offer.provider_name or provider.display_name,
                        "supports_notebooks": provider_supports_notebooks and (offer.supports_notebooks is not False),
                    }
                )
                if best is None or self._offering_sort_key(resolved) < self._offering_sort_key(best[1]):
                    best = (provider, resolved)
        if best is None:
            if provider_id and unsupported_match:
                raise ProviderError(
                    f"GPU '{gpu_id}' on provider '{provider_id}' does not support notebook workloads",
                    provider_id=provider_id,
                    status_code=400,
                )
            if blocked_match:
                raise ProviderCapacityUnavailableError(
                    f"GPU '{gpu_id}' is paused or under maintenance by an administrator; it cannot be selected"
                )
            raise ProviderCapacityUnavailableError(f"No enabled provider currently offers GPU '{gpu_id}'")
        return best


# Global singleton instance
_GLOBAL_REGISTRY = ProviderRegistry()


def get_registry() -> ProviderRegistry:
    return _GLOBAL_REGISTRY


def get_provider(provider_id: str = "mock") -> BaseGpuProvider:
    """Convenience getter for the global provider registry."""
    return _GLOBAL_REGISTRY.get(provider_id)


def list_available_providers() -> List[str]:
    """Return all currently registered provider slugs."""
    return _GLOBAL_REGISTRY.list_providers()
