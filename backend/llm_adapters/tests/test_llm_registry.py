"""Unit tests for LlmProviderRegistry and dynamic plugin discovery."""

from __future__ import annotations

import importlib
import sys
from pathlib import Path
from typing import List

import pytest

from backend.llm_adapters.base import BaseLlmProvider, LlmProviderError
from backend.llm_adapters.capabilities import LlmProviderStatusEnum
from backend.llm_adapters.registry import LlmProviderRegistry, get_llm_registry
from backend.llm_adapters.types import (
    LlmChatRequest,
    LlmChatResponse,
    LlmModelInfo,
    LlmProviderHealthCheckResult,
    LlmTokenUsage,
)


class _FakeLlmProvider(BaseLlmProvider):
    """Minimal in-memory BaseLlmProvider for registry unit tests."""

    def __init__(
        self,
        provider_id: str = "fake",
        display_name: str = "Fake Provider",
        *,
        configured: bool = True,
    ) -> None:
        self._provider_id = provider_id
        self._display_name = display_name
        self._configured = configured

    @property
    def provider_id(self) -> str:
        return self._provider_id

    @property
    def display_name(self) -> str:
        return self._display_name

    def is_configured(self) -> bool:
        return self._configured

    async def list_models(self) -> List[LlmModelInfo]:
        return [
            LlmModelInfo(
                model_id=f"{self._provider_id}-model",
                provider_id=self._provider_id,
                display_name=f"{self._display_name} Model",
            )
        ]

    async def chat(self, request: LlmChatRequest) -> LlmChatResponse:
        return LlmChatResponse(
            provider_id=self._provider_id,
            model=request.model,
            content="ok",
            usage=LlmTokenUsage(prompt_tokens=1, completion_tokens=1, total_tokens=2),
        )

    async def health_check(self) -> LlmProviderHealthCheckResult:
        return LlmProviderHealthCheckResult(
            provider_id=self._provider_id,
            ok=self._configured,
            status=(
                LlmProviderStatusEnum.ENABLED
                if self._configured
                else LlmProviderStatusEnum.MISSING_CREDENTIALS
            ),
        )


def test_register_lookup_and_multiple_providers() -> None:
    registry = LlmProviderRegistry(enabled=["alpha", "beta"], discover_plugins=False)
    alpha = _FakeLlmProvider("alpha", "Alpha", configured=True)
    beta = _FakeLlmProvider("beta", "Beta", configured=True)

    registry.register(alpha)
    registry.register(beta)

    assert registry.get("alpha") is alpha
    assert registry.get("beta") is beta
    assert [p.provider_id for p in registry.list_all()] == ["alpha", "beta"]
    assert [p.provider_id for p in registry.list_enabled()] == ["alpha", "beta"]
    assert [p.provider_id for p in registry.list_configured()] == ["alpha", "beta"]
    assert registry.is_available("alpha") is True
    assert registry.is_available("beta") is True


def test_get_unknown_provider_raises_404() -> None:
    registry = LlmProviderRegistry(enabled=[], discover_plugins=False)
    with pytest.raises(LlmProviderError) as exc_info:
        registry.get("nonexistent")
    assert exc_info.value.status_code == 404


def test_duplicate_provider_prevention() -> None:
    registry = LlmProviderRegistry(enabled=["dup"], discover_plugins=False)
    first = _FakeLlmProvider("dup", "First")
    second = _FakeLlmProvider("dup", "Second")

    registry.register(first)
    with pytest.raises(LlmProviderError) as exc_info:
        registry.register(second)
    assert exc_info.value.status_code == 409
    assert registry.get("dup") is first

    registry.register(second, replace=True)
    assert registry.get("dup") is second


def test_missing_credentials_graceful_handling() -> None:
    registry = LlmProviderRegistry(enabled=["unconf"], discover_plugins=False)
    unconf = _FakeLlmProvider("unconf", "Unconfigured", configured=False)
    registry.register(unconf)

    assert registry.is_available("unconf") is False
    assert registry.list_configured() == []
    statuses = {s.provider_id: s for s in registry.list_statuses()}
    assert statuses["unconf"].status == LlmProviderStatusEnum.MISSING_CREDENTIALS
    assert statuses["unconf"].configured is False
    assert statuses["unconf"].enabled is True


def test_disabled_provider_via_env_and_method(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LLM_PROVIDERS", "alpha,beta")
    monkeypatch.setenv("LLM_PROVIDER_BETA_ENABLED", "false")

    registry = LlmProviderRegistry(discover_plugins=False)
    alpha = _FakeLlmProvider("alpha", "Alpha", configured=True)
    beta = _FakeLlmProvider("beta", "Beta", configured=True)
    registry.register(alpha)
    registry.register(beta)

    assert registry.is_available("alpha") is True
    assert registry.is_available("beta") is False
    assert [p.provider_id for p in registry.list_enabled()] == ["alpha"]

    registry.disable_provider("alpha")
    assert registry.is_available("alpha") is False
    registry.enable_provider("alpha")
    assert registry.is_available("alpha") is True


def test_invalid_provider_implementation_handled_safely() -> None:
    registry = LlmProviderRegistry(enabled=["bad"], discover_plugins=False)

    class _NotAProvider:
        pass

    ok = registry.register_safely("bad", lambda: _NotAProvider())  # type: ignore[arg-type, return-value]
    assert ok is False
    assert registry.is_available("bad") is False

    statuses = {s.provider_id: s for s in registry.list_statuses()}
    assert statuses["bad"].status == LlmProviderStatusEnum.INITIALIZATION_FAILED
    assert statuses["bad"].error is not None


def test_dynamic_plugin_discovery_and_import_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pkg_name = "tmp_llm_plugins_pkg"
    pkg_dir = tmp_path / pkg_name
    pkg_dir.mkdir()
    (pkg_dir / "__init__.py").write_text("", encoding="utf-8")

    # Valid plugin: plugins/good_llm/adapter.py
    good_dir = pkg_dir / "good_llm"
    good_dir.mkdir()
    (good_dir / "__init__.py").write_text("", encoding="utf-8")
    (good_dir / "adapter.py").write_text(
        """
from typing import List
from backend.llm_adapters.base import BaseLlmProvider
from backend.llm_adapters.capabilities import LlmProviderStatusEnum
from backend.llm_adapters.types import (
    LlmChatRequest,
    LlmChatResponse,
    LlmModelInfo,
    LlmProviderHealthCheckResult,
)

class GoodLlmAdapter(BaseLlmProvider):
    @property
    def provider_id(self) -> str:
        return "good_llm"
    @property
    def display_name(self) -> str:
        return "Good LLM"
    def is_configured(self) -> bool:
        return True
    async def list_models(self) -> List[LlmModelInfo]:
        return []
    async def chat(self, request: LlmChatRequest) -> LlmChatResponse:
        return LlmChatResponse(provider_id="good_llm", model=request.model, content="hi")
    async def health_check(self) -> LlmProviderHealthCheckResult:
        return LlmProviderHealthCheckResult(
            provider_id="good_llm",
            ok=True,
            status=LlmProviderStatusEnum.ENABLED,
        )

def create_provider() -> BaseLlmProvider:
    return GoodLlmAdapter()
""",
        encoding="utf-8",
    )

    # Broken plugin: plugins/broken_llm/adapter.py (raises with secret value)
    broken_dir = pkg_dir / "broken_llm"
    broken_dir.mkdir()
    (broken_dir / "__init__.py").write_text("", encoding="utf-8")
    (broken_dir / "adapter.py").write_text(
        'raise RuntimeError("boom secret-xyz-123")\n',
        encoding="utf-8",
    )

    monkeypatch.setenv("OPENAI_API_KEY", "secret-xyz-123")
    monkeypatch.syspath_prepend(str(tmp_path))
    importlib.invalidate_caches()

    try:
        registry = LlmProviderRegistry(
            enabled=["good_llm", "broken_llm"],
            discover_plugins=True,
            plugins_root=pkg_dir,
            package_name=pkg_name,
        )
        assert registry.is_available("good_llm") is True
        assert registry.get("good_llm").display_name == "Good LLM"
        assert registry.is_available("broken_llm") is False

        statuses = {s.provider_id: s for s in registry.list_statuses()}
        assert statuses["good_llm"].status == LlmProviderStatusEnum.ENABLED
        assert statuses["broken_llm"].status == LlmProviderStatusEnum.INITIALIZATION_FAILED
        assert statuses["broken_llm"].error is not None
        assert "secret-xyz-123" not in statuses["broken_llm"].error
        assert "[REDACTED]" in statuses["broken_llm"].error
    finally:
        for mod_name in list(sys.modules):
            if mod_name == pkg_name or mod_name.startswith(f"{pkg_name}."):
                sys.modules.pop(mod_name, None)


def test_mock_provider_registration_and_production_block(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("INFERXE_ENV", "development")
    dev_registry = LlmProviderRegistry(enabled=["mock"], discover_plugins=False)
    mock_provider = _FakeLlmProvider("mock", "Mock LLM", configured=True)
    dev_registry.register(mock_provider)
    assert dev_registry.is_available("mock") is True

    monkeypatch.setenv("INFERXE_ENV", "production")
    prod_registry = LlmProviderRegistry(enabled=["mock"], discover_plugins=False)
    prod_registry.register(_FakeLlmProvider("mock", "Mock LLM", configured=True))
    assert prod_registry.is_available("mock") is False
    with pytest.raises(LlmProviderError) as exc_info:
        prod_registry.enable_provider("mock")
    assert exc_info.value.status_code == 400


def test_get_llm_registry_singleton() -> None:
    reg1 = get_llm_registry()
    reg2 = get_llm_registry()
    assert reg1 is reg2
