"""Demo (simulated) inference: used only when INFERENCE_DEMO_MODE is on and no NVIDIA key is set."""

import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from inference.service import (  # noqa: E402
    DemoProvider,
    InferenceService,
    OllamaInferenceProvider,
    demo_inference_enabled,
    inference_ollama_enabled,
)
from providers.nvidia.nvidia_provider import NVIDIAProvider  # noqa: E402


def test_demo_enabled_only_without_real_key(monkeypatch):
    monkeypatch.delenv("NVIDIA_API_KEY", raising=False)
    monkeypatch.setenv("INFERENCE_DEMO_MODE", "true")
    assert demo_inference_enabled()
    monkeypatch.setenv("INFERENCE_DEMO_MODE", "false")
    assert not demo_inference_enabled()
    monkeypatch.setenv("INFERENCE_DEMO_MODE", "true")
    monkeypatch.setenv("NVIDIA_API_KEY", "nvapi-real-looking-key")
    assert not demo_inference_enabled()


def test_service_uses_demo_provider_and_parses_its_result(monkeypatch):
    monkeypatch.delenv("NVIDIA_API_KEY", raising=False)
    monkeypatch.setenv("INFERENCE_DEMO_MODE", "1")
    service = InferenceService()
    provider = service.provider
    assert isinstance(provider, DemoProvider) and not isinstance(provider, NVIDIAProvider)
    result = provider.generate(prompt="hello world", max_tokens=5)
    provider_name, _model, text, prompt_tokens, completion_tokens, total = InferenceService._parse_provider_result(
        result, resolved_model=provider.model
    )
    assert provider_name == "demo"
    assert len(text.split()) == 5 == completion_tokens
    assert total == prompt_tokens + completion_tokens


def test_service_uses_ollama_provider_when_enabled(monkeypatch):
    from unittest.mock import MagicMock, patch

    monkeypatch.delenv("NVIDIA_API_KEY", raising=False)
    monkeypatch.setenv("INFERENCE_DEMO_MODE", "true")
    monkeypatch.setenv("INFERENCE_OLLAMA_ENABLED", "true")
    monkeypatch.setenv("INFERENCE_OLLAMA_MODEL", "qwen2.5:1.5b")

    assert inference_ollama_enabled()
    assert not demo_inference_enabled()

    service = InferenceService()
    provider = service.provider
    assert isinstance(provider, OllamaInferenceProvider)

    fake_resp = MagicMock()
    fake_resp.json.return_value = {
        "model": "qwen2.5:1.5b",
        "message": {"role": "assistant", "content": "Ollama works on inference API."},
        "prompt_eval_count": 6,
        "eval_count": 5,
    }
    fake_resp.raise_for_status.return_value = None

    with patch("inference.service.httpx.Client.post", return_value=fake_resp) as mock_post:
        result = provider.generate(prompt="say hi", max_tokens=32, temperature=0.2)
    provider_name, model_name, text, prompt_tokens, completion_tokens, total = InferenceService._parse_provider_result(
        result, resolved_model=provider.model
    )
    assert provider_name == "ollama"
    assert model_name == "qwen2.5:1.5b"
    assert text == "Ollama works on inference API."
    assert prompt_tokens == 6 and completion_tokens == 5 and total == 11
    mock_post.assert_called_once()
