"""
Generic OpenAI-Compatible LLM Provider Adapter
==============================================
Reusable adapter for any LLM provider exposing an OpenAI-compatible REST API
(`/models` and `/chat/completions`, including SSE streaming).
"""

from __future__ import annotations

import json
import time
from typing import Any, AsyncIterator, Dict, List, Optional

import httpx

from ..base import (
    BaseLlmProvider,
    LlmProviderError,
    LlmTimeoutError,
    LlmUnavailableError,
)
from ..capabilities import LlmProviderStatusEnum
from ..http_client import LlmHttpClient, LlmHttpConfig
from ..types import (
    LlmChatRequest,
    LlmChatResponse,
    LlmModelInfo,
    LlmProviderHealthCheckResult,
    LlmStreamChunk,
    LlmTokenUsage,
)


class OpenAICompatibleProvider(BaseLlmProvider):
    """Generic async adapter for OpenAI-compatible chat & model APIs."""

    supports_streaming = True
    supports_tool_calling = False
    supports_json_mode = True
    supports_vision = False
    supports_embeddings = False
    supports_system_prompt = True
    is_mock = False

    def __init__(
        self,
        config: Optional[LlmHttpConfig] = None,
        *,
        display_name: Optional[str] = None,
        transport: Optional[httpx.AsyncBaseTransport] = None,
    ) -> None:
        self._config = config or LlmHttpConfig.from_env(
            provider_id="openai_compatible",
            base_url_env="OPENAI_COMPATIBLE_BASE_URL",
            default_base_url="https://api.openai.com/v1",
            api_key_env="OPENAI_COMPATIBLE_API_KEY",
            auth_type="bearer",
            organization_env="OPENAI_COMPATIBLE_ORG_ID",
            project_env="OPENAI_COMPATIBLE_PROJECT_ID",
        )
        self._display_name = display_name or f"OpenAI-Compatible ({self._config.provider_id})"
        self._http = LlmHttpClient(self._config, transport=transport)

    @property
    def provider_id(self) -> str:
        return self._config.provider_id

    @property
    def display_name(self) -> str:
        return self._display_name

    def is_configured(self) -> bool:
        return self._http.is_configured

    async def aclose(self) -> None:
        await self._http.aclose()

    def _build_chat_payload(self, request: LlmChatRequest, *, stream: bool) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "model": request.model,
            "messages": [{"role": m.role, "content": m.content} for m in request.messages],
            "stream": stream,
        }
        if request.temperature is not None:
            payload["temperature"] = request.temperature
        if request.max_tokens is not None:
            payload["max_tokens"] = request.max_tokens
        if request.top_p is not None:
            payload["top_p"] = request.top_p
        if request.stop:
            payload["stop"] = list(request.stop)
        if request.json_mode:
            payload["response_format"] = {"type": "json_object"}
        return payload

    @staticmethod
    def _parse_usage(raw_usage: Any) -> Optional[LlmTokenUsage]:
        if not isinstance(raw_usage, dict):
            return None
        prompt_tokens = int(raw_usage.get("prompt_tokens") or 0)
        completion_tokens = int(raw_usage.get("completion_tokens") or 0)
        total_tokens = int(raw_usage.get("total_tokens") or (prompt_tokens + completion_tokens))
        return LlmTokenUsage(
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            total_tokens=total_tokens,
        )

    async def list_models(self) -> List[LlmModelInfo]:
        data = await self._http.get_json("/models")
        if not isinstance(data, dict) or not isinstance(data.get("data"), list):
            raise LlmProviderError(
                f"{self.provider_id} returned malformed /models response.",
                provider_id=self.provider_id,
                status_code=502,
            )
        models: List[LlmModelInfo] = []
        for item in data["data"]:
            if not isinstance(item, dict) or not item.get("id"):
                continue
            model_id = str(item["id"])
            models.append(
                LlmModelInfo(
                    model_id=model_id,
                    provider_id=self.provider_id,
                    display_name=str(item.get("display_name") or model_id),
                )
            )
        return models

    async def chat(self, request: LlmChatRequest) -> LlmChatResponse:
        start = time.perf_counter()
        payload = self._build_chat_payload(request, stream=False)
        try:
            data = await self._http.post_json("/chat/completions", json_body=payload)
        except ValueError as exc:
            raise LlmProviderError(
                f"{self.provider_id} returned invalid JSON: {self._http.sanitize(str(exc))}",
                provider_id=self.provider_id,
                status_code=502,
            ) from exc

        if not isinstance(data, dict) or not isinstance(data.get("choices"), list) or not data["choices"]:
            raise LlmProviderError(
                f"{self.provider_id} returned malformed /chat/completions response.",
                provider_id=self.provider_id,
                status_code=502,
            )

        choice = data["choices"][0]
        if not isinstance(choice, dict) or not isinstance(choice.get("message"), dict):
            raise LlmProviderError(
                f"{self.provider_id} returned malformed choice payload.",
                provider_id=self.provider_id,
                status_code=502,
            )

        content = choice["message"].get("content")
        if content is None:
            content = ""
        latency_ms = round((time.perf_counter() - start) * 1000.0, 2)
        return LlmChatResponse(
            provider_id=self.provider_id,
            model=str(data.get("model") or request.model),
            content=str(content),
            finish_reason=choice.get("finish_reason"),
            usage=self._parse_usage(data.get("usage")) or LlmTokenUsage(),
            latency_ms=latency_ms,
        )

    async def stream_chat(self, request: LlmChatRequest) -> AsyncIterator[LlmStreamChunk]:
        self._http._require_configured()
        payload = self._build_chat_payload(request, stream=True)
        headers = self._http._build_headers()
        params = self._http._build_params()

        client = self._http._create_client()
        try:
            async with client.stream(
                "POST",
                "/chat/completions",
                params=params or None,
                json=payload,
                headers=headers,
            ) as response:
                try:
                    response.raise_for_status()
                except httpx.HTTPStatusError as exc:
                    await response.aread()
                    raise self._http.map_http_error(exc) from exc

                async for raw_line in response.aiter_lines():
                    line = raw_line.strip()
                    if not line or not line.startswith("data:"):
                        continue
                    data_str = line[5:].strip()
                    if data_str == "[DONE]":
                        yield LlmStreamChunk(
                            provider_id=self.provider_id,
                            model=request.model,
                            delta="",
                            finish_reason="stop",
                            is_final=True,
                        )
                        return
                    try:
                        chunk_data = json.loads(data_str)
                    except json.JSONDecodeError as exc:
                        raise LlmProviderError(
                            f"{self.provider_id} returned invalid SSE JSON: {self._http.sanitize(str(exc))}",
                            provider_id=self.provider_id,
                            status_code=502,
                        ) from exc

                    choices = chunk_data.get("choices") if isinstance(chunk_data, dict) else None
                    if not isinstance(choices, list) or not choices:
                        continue
                    choice = choices[0]
                    if not isinstance(choice, dict):
                        continue
                    delta_obj = choice.get("delta") or {}
                    delta_text = str(delta_obj.get("content") or "") if isinstance(delta_obj, dict) else ""
                    finish_reason = choice.get("finish_reason")
                    usage = self._parse_usage(chunk_data.get("usage"))
                    yield LlmStreamChunk(
                        provider_id=self.provider_id,
                        model=str(chunk_data.get("model") or request.model),
                        delta=delta_text,
                        finish_reason=finish_reason,
                        is_final=finish_reason is not None,
                        usage=usage,
                    )
        except httpx.TimeoutException as exc:
            raise LlmTimeoutError(
                f"{self.provider_id} stream timed out: {self._http.sanitize(str(exc))}",
                provider_id=self.provider_id,
            ) from exc
        except httpx.RequestError as exc:
            raise LlmUnavailableError(
                f"{self.provider_id} stream network error: {self._http.sanitize(str(exc))}",
                provider_id=self.provider_id,
            ) from exc
        finally:
            await client.aclose()

    async def health_check(self) -> LlmProviderHealthCheckResult:
        if not self.is_configured():
            return LlmProviderHealthCheckResult(
                provider_id=self.provider_id,
                ok=False,
                status=LlmProviderStatusEnum.MISSING_CREDENTIALS,
                message=f"Credentials are not configured for '{self.provider_id}'.",
            )
        start = time.perf_counter()
        try:
            models = await self.list_models()
            latency_ms = round((time.perf_counter() - start) * 1000.0, 2)
            return LlmProviderHealthCheckResult(
                provider_id=self.provider_id,
                ok=True,
                status=LlmProviderStatusEnum.ENABLED,
                latency_ms=latency_ms,
            )
        except LlmProviderError as exc:
            latency_ms = round((time.perf_counter() - start) * 1000.0, 2)
            return LlmProviderHealthCheckResult(
                provider_id=self.provider_id,
                ok=False,
                status=LlmProviderStatusEnum.UNAVAILABLE,
                latency_ms=latency_ms,
                message=self._http.sanitize(str(exc)),
            )


def create_provider() -> BaseLlmProvider:
    """Factory function for dynamic LlmProviderRegistry discovery."""
    return OpenAICompatibleProvider()
