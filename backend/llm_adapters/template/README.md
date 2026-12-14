# Inferxe LLM Provider Adapter Template

## 1. Why This Template Exists
This directory provides a standardized blueprint for adding new LLM providers under `backend/llm_adapters/<provider_name>/` without duplicating HTTP transport, retry logic, secret redaction, or registry boilerplate.

## 2. How to Create a New Provider Adapter
1. Copy `backend/llm_adapters/template/` to `backend/llm_adapters/<provider_name>/`.
2. Rename `TemplateLlmProvider` to `<ProviderName>LlmProvider`.
3. Update `provider_id`, `display_name`, environment variable names, and HTTP endpoints.
4. Add unit tests under `backend/llm_adapters/tests/test_<provider_name>_adapter.py`.

## 3. Required Files
- `backend/llm_adapters/<provider_name>/__init__.py`
- `backend/llm_adapters/<provider_name>/config.py` (with `load_<provider_name>_config() -> LlmHttpConfig`)
- `backend/llm_adapters/<provider_name>/adapter.py` (with `create_provider() -> BaseLlmProvider`)

## 4. Required Interface Methods
Every adapter must inherit from `BaseLlmProvider` (`backend/llm_adapters/base.py`) and implement:
- `provider_id` (property)
- `display_name` (property)
- `is_configured() -> bool`
- `async list_models() -> List[LlmModelInfo]`
- `async chat(request: LlmChatRequest) -> LlmChatResponse`
- `async stream_chat(request: LlmChatRequest) -> AsyncIterator[LlmStreamChunk]`
- `async health_check() -> LlmProviderHealthCheckResult`

## 5. Configuration & Environment Variables
Put provider-specific environment loading in `config.py` using `LlmHttpConfig.from_env(...)` so credentials are read from environment variables and never hardcoded or duplicated:
```python
def load_my_provider_config() -> LlmHttpConfig:
    return LlmHttpConfig.from_env(
        provider_id="my_provider",
        base_url_env="MY_PROVIDER_BASE_URL",
        default_base_url="https://api.example.com/v1",
        api_key_env="MY_PROVIDER_API_KEY",
        auth_type="bearer",
    )
```

## 6. Declaring Capabilities
Set class-level boolean flags on your `BaseLlmProvider` subclass:
- `supports_streaming`, `supports_tool_calling`, `supports_json_mode`, `supports_vision`, `supports_embeddings`, `supports_system_prompt`.

## 7. Using the Shared HTTP Client
Wrap `self._config` with `LlmHttpClient(self._config, transport=transport)` and call `self._http.get_json(...)` / `self._http.post_json(...)`. `LlmHttpClient` handles auth headers, timeouts, bounded retries, `Retry-After`, and `httpx` cleanup.

## 8. Adding the Provider to the Registry
`LlmProviderRegistry` auto-discovers `backend/llm_adapters/<provider_name>/adapter.py` (excluding `template/`, `tests/`, and `__pycache__/`). Enable it via:
- `LLM_PROVIDERS=mock,my_provider`
- `LLM_PROVIDER_MY_PROVIDER_ENABLED=true`

## 9. Writing Unit Tests
Use `httpx.MockTransport` (never make real external API calls in unit tests) to verify:
- `list_models()`, `chat()`, `stream_chat()`, `health_check()`
- Missing credentials (`is_configured() == False`, `LlmAuthenticationError`)
- Error mapping (`401`, `429`, `5xx`, timeouts) and secret redaction.

## 10. Error Handling & Secret Protection
- Raise Phase 1 typed exceptions (`LlmAuthenticationError`, `LlmRateLimitError`, `LlmModelNotFoundError`, `LlmTimeoutError`, `LlmUnavailableError`, `LlmProviderError`).
- Never log `api_key` or `Authorization` headers; sanitize any upstream error text with `self._http.sanitize(...)`.
