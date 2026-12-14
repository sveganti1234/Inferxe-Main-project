"""
Shared LLM Provider HTTP Client & Configuration
===============================================
Reusable async HTTP transport and configuration for LLM provider adapters,
built on httpx and following the Inferxe GPU Provider HTTP client architecture.

Security & safety guarantees:
- API keys, Bearer tokens, custom auth headers, and query-param tokens are never
  logged, stored in repr, or echoed in exception messages (redacted to '***REDACTED***').
- Read-only requests (GET/HEAD) use bounded retries with exponential backoff on
  transient 429/500/502/503/504/network/timeout errors, respecting Retry-After.
- Non-idempotent mutations (POST/PUT/PATCH/DELETE) are NEVER automatically retried
  unless explicitly marked `retry_safe=True`.
- Authentication (401/403) and invalid-request (400/404/422) errors are never retried.
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, Literal, Mapping, Optional, Sequence

import httpx

from .base import (
    LlmAuthenticationError,
    LlmModelNotFoundError,
    LlmProviderError,
    LlmQuotaExceededError,
    LlmRateLimitError,
    LlmTimeoutError,
    LlmUnavailableError,
)

logger = logging.getLogger("inferxe.llm_adapters.http_client")

REDACTED = "***REDACTED***"
DEFAULT_RETRYABLE_STATUS_CODES = (429, 500, 502, 503, 504)
_SENSITIVE_PARAM_PATTERN = re.compile(
    r"([?&](?:api[_-]?key|token|access[_-]?token|auth|key|secret)=)([^&\s]+)",
    re.IGNORECASE,
)
_BEARER_PATTERN = re.compile(r"(Bearer\s+)[A-Za-z0-9\-._~+/=]+", re.IGNORECASE)

LlmAuthType = Literal["bearer", "api_key_header", "custom_headers", "query_param", "none"]


def sanitize_secret_text(text: str, secrets: Iterable[Optional[str]] = ()) -> str:
    """Mask known secrets and common auth headers/query parameters in text."""
    if not text:
        return ""
    masked = text
    for secret in secrets:
        if secret and len(secret) >= 3:
            masked = masked.replace(secret, REDACTED)
    masked = _BEARER_PATTERN.sub(rf"\1{REDACTED}", masked)
    masked = _SENSITIVE_PARAM_PATTERN.sub(rf"\1{REDACTED}", masked)
    return masked


@dataclass
class LlmHttpConfig:
    """Reusable HTTP and authentication configuration for an LLM provider."""

    provider_id: str
    base_url: str
    api_key: Optional[str] = field(default=None, repr=False)
    auth_type: LlmAuthType = "bearer"
    auth_header_name: str = "Authorization"
    auth_scheme: str = "Bearer"
    query_param_name: str = "api_key"
    custom_headers: Dict[str, str] = field(default_factory=dict, repr=False)
    extra_secrets: Sequence[str] = field(default_factory=tuple, repr=False)
    timeout_seconds: float = 30.0
    connect_timeout_seconds: float = 5.0
    max_retries: int = 2
    retry_backoff_seconds: Sequence[float] = (0.5, 1.5)
    max_retry_after_seconds: float = 10.0
    organization_id: Optional[str] = None
    project_id: Optional[str] = None
    organization_header_name: str = "OpenAI-Organization"
    project_header_name: str = "OpenAI-Project"
    default_headers: Dict[str, str] = field(default_factory=dict)

    def __post_init__(self) -> None:
        self.provider_id = (self.provider_id or "").strip().lower()
        if not self.provider_id:
            raise LlmProviderError("LlmHttpConfig requires a non-empty provider_id.", status_code=400)
        self.base_url = (self.base_url or "").strip().rstrip("/")
        if not self.base_url or not (
            self.base_url.startswith("http://") or self.base_url.startswith("https://")
        ):
            raise LlmProviderError(
                f"Invalid base_url for provider '{self.provider_id}': must start with http:// or https://.",
                provider_id=self.provider_id,
                status_code=400,
            )
        if self.timeout_seconds <= 0 or self.connect_timeout_seconds <= 0:
            raise LlmProviderError(
                f"Timeouts must be positive for provider '{self.provider_id}'.",
                provider_id=self.provider_id,
                status_code=400,
            )
        if self.max_retries < 0:
            raise LlmProviderError(
                f"max_retries cannot be negative for provider '{self.provider_id}'.",
                provider_id=self.provider_id,
                status_code=400,
            )
        self.retry_backoff_seconds = tuple(self.retry_backoff_seconds) or (0.5,)
        self.max_retry_after_seconds = max(0.0, float(self.max_retry_after_seconds))

    @property
    def is_configured(self) -> bool:
        if self.auth_type == "none":
            return True
        if self.auth_type in ("bearer", "api_key_header", "query_param"):
            return bool(self.api_key and self.api_key.strip())
        if self.auth_type == "custom_headers":
            return bool(self.custom_headers) and all(
                bool(v and v.strip()) for v in self.custom_headers.values()
            )
        return False

    def secrets(self) -> tuple[str, ...]:
        values: list[str] = []
        if self.api_key and self.api_key.strip():
            values.append(self.api_key.strip())
        for value in self.custom_headers.values():
            if value and value.strip():
                values.append(value.strip())
        for extra in self.extra_secrets:
            if extra and extra.strip():
                values.append(extra.strip())
        return tuple(values)

    @classmethod
    def from_env(
        cls,
        *,
        provider_id: str,
        base_url_env: str,
        default_base_url: str = "",
        api_key_env: Optional[str] = None,
        auth_type: LlmAuthType = "bearer",
        timeout_seconds: float = 30.0,
        max_retries: int = 2,
        organization_env: Optional[str] = None,
        project_env: Optional[str] = None,
    ) -> "LlmHttpConfig":
        """Build an LlmHttpConfig from environment variables without hardcoding secrets."""
        base_url = (os.getenv(base_url_env) or default_base_url).strip()
        api_key = os.getenv(api_key_env) if api_key_env else None
        org_id = os.getenv(organization_env) if organization_env else None
        proj_id = os.getenv(project_env) if project_env else None
        return cls(
            provider_id=provider_id,
            base_url=base_url,
            api_key=api_key,
            auth_type=auth_type,
            timeout_seconds=timeout_seconds,
            max_retries=max_retries,
            organization_id=org_id,
            project_id=proj_id,
        )


class LlmHttpClient:
    """Shared async HTTP transport for LLM provider adapters."""

    def __init__(
        self,
        config: LlmHttpConfig,
        *,
        transport: Optional[httpx.AsyncBaseTransport] = None,
    ) -> None:
        self.config = config
        self.provider_id = config.provider_id
        self.base_url = config.base_url
        self.timeout = httpx.Timeout(
            timeout=config.timeout_seconds,
            connect=min(config.connect_timeout_seconds, config.timeout_seconds),
        )
        self.transport = transport
        self._client_instance: Optional[httpx.AsyncClient] = None

    @property
    def is_configured(self) -> bool:
        return self.config.is_configured

    def sanitize(self, text: str) -> str:
        return sanitize_secret_text(text, self.config.secrets())

    def _create_client(self) -> httpx.AsyncClient:
        kwargs: Dict[str, Any] = {
            "base_url": self.base_url,
            "timeout": self.timeout,
        }
        if self.transport is not None:
            kwargs["transport"] = self.transport
        return httpx.AsyncClient(**kwargs)

    async def __aenter__(self) -> "LlmHttpClient":
        if self._client_instance is None or self._client_instance.is_closed:
            self._client_instance = self._create_client()
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        """Close the underlying httpx.AsyncClient if open."""
        if self._client_instance is not None and not self._client_instance.is_closed:
            await self._client_instance.aclose()
        self._client_instance = None

    def _build_headers(self, extra_headers: Optional[Mapping[str, str]] = None) -> Dict[str, str]:
        headers: Dict[str, str] = {
            "Accept": "application/json",
            "User-Agent": "Inferxe-LLM-AdapterKit/1.0",
            **self.config.default_headers,
        }
        if self.config.auth_type == "bearer" and self.config.api_key:
            scheme = (self.config.auth_scheme or "Bearer").strip()
            headers[self.config.auth_header_name or "Authorization"] = (
                f"{scheme} {self.config.api_key.strip()}"
            )
        elif self.config.auth_type == "api_key_header" and self.config.api_key:
            headers[self.config.auth_header_name] = self.config.api_key.strip()
        elif self.config.auth_type == "custom_headers":
            headers.update(self.config.custom_headers)

        if self.config.organization_id and self.config.organization_header_name:
            headers[self.config.organization_header_name] = self.config.organization_id
        if self.config.project_id and self.config.project_header_name:
            headers[self.config.project_header_name] = self.config.project_id
        if extra_headers:
            headers.update(extra_headers)
        return headers

    def _build_params(self, params: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
        merged = dict(params or {})
        if self.config.auth_type == "query_param" and self.config.api_key:
            merged[self.config.query_param_name] = self.config.api_key.strip()
        return merged

    def _require_configured(self) -> None:
        if not self.is_configured:
            raise LlmAuthenticationError(
                f"Credentials are not configured for LLM provider '{self.provider_id}'.",
                provider_id=self.provider_id,
            )

    def _retry_delay(self, attempt_index: int, response: Optional[httpx.Response] = None) -> float:
        if response is not None and response.status_code == 429:
            retry_after = response.headers.get("Retry-After")
            if retry_after:
                try:
                    parsed = float(retry_after)
                    if parsed >= 0:
                        return min(parsed, self.config.max_retry_after_seconds)
                except ValueError:
                    pass
        idx = min(attempt_index, len(self.config.retry_backoff_seconds) - 1)
        return self.config.retry_backoff_seconds[idx]

    def map_http_error(self, err: httpx.HTTPStatusError) -> LlmProviderError:
        """Convert an httpx HTTPStatusError into a sanitized Inferxe LlmProviderError."""
        code = err.response.status_code
        raw_body = ""
        try:
            data = err.response.json()
            if isinstance(data, dict):
                raw_body = str(data.get("error") or data.get("message") or data.get("detail") or data)
            else:
                raw_body = str(data)
        except Exception:
            raw_body = err.response.text or ""

        safe_msg = self.sanitize(raw_body)[:400] or f"HTTP {code}"
        if code in (401, 403):
            return LlmAuthenticationError(
                f"{self.provider_id} authentication failed ({code}): {safe_msg}",
                provider_id=self.provider_id,
            )
        if code == 402:
            return LlmQuotaExceededError(
                f"{self.provider_id} quota exceeded (402): {safe_msg}",
                provider_id=self.provider_id,
            )
        if code == 404:
            return LlmModelNotFoundError(
                f"{self.provider_id} resource or model not found (404): {safe_msg}",
                provider_id=self.provider_id,
            )
        if code == 429:
            return LlmRateLimitError(
                f"{self.provider_id} rate limit exceeded (429): {safe_msg}",
                provider_id=self.provider_id,
            )
        if code == 503:
            return LlmUnavailableError(
                f"{self.provider_id} service unavailable (503): {safe_msg}",
                provider_id=self.provider_id,
            )
        if code == 504:
            return LlmTimeoutError(
                f"{self.provider_id} upstream gateway timed out (504): {safe_msg}",
                provider_id=self.provider_id,
            )
        return LlmProviderError(
            f"{self.provider_id} API error ({code}): {safe_msg}",
            provider_id=self.provider_id,
            status_code=code,
        )

    async def request_json(
        self,
        method: str,
        path: str,
        *,
        params: Optional[Mapping[str, Any]] = None,
        json_body: Optional[Any] = None,
        headers: Optional[Mapping[str, str]] = None,
        retry_safe: Optional[bool] = None,
    ) -> Any:
        """Execute an async JSON HTTP request with bounded retries and secret redaction."""
        self._require_configured()
        upper_method = method.upper()
        allow_retry = retry_safe if retry_safe is not None else upper_method in ("GET", "HEAD")
        max_attempts = (1 + self.config.max_retries) if allow_retry else 1

        req_headers = self._build_headers(headers)
        req_params = self._build_params(params)

        owns_client = self._client_instance is None or self._client_instance.is_closed
        client = self._create_client() if owns_client else self._client_instance
        assert client is not None

        try:
            for attempt in range(max_attempts):
                try:
                    response = await client.request(
                        upper_method,
                        path,
                        params=req_params or None,
                        json=json_body,
                        headers=req_headers,
                    )
                    if (
                        response.status_code in DEFAULT_RETRYABLE_STATUS_CODES
                        and allow_retry
                        and attempt < max_attempts - 1
                    ):
                        delay = self._retry_delay(attempt, response)
                        logger.warning(
                            "Retrying %s %s for '%s' after HTTP %s in %.2fs",
                            upper_method,
                            path,
                            self.provider_id,
                            response.status_code,
                            delay,
                        )
                        await asyncio.sleep(delay)
                        continue
                    response.raise_for_status()
                    if not response.content:
                        return None
                    return response.json()
                except httpx.HTTPStatusError as exc:
                    raise self.map_http_error(exc) from exc
                except httpx.TimeoutException as exc:
                    if allow_retry and attempt < max_attempts - 1:
                        await asyncio.sleep(self._retry_delay(attempt))
                        continue
                    raise LlmTimeoutError(
                        f"{self.provider_id} request timed out: {self.sanitize(str(exc))}",
                        provider_id=self.provider_id,
                    ) from exc
                except httpx.RequestError as exc:
                    if allow_retry and attempt < max_attempts - 1:
                        await asyncio.sleep(self._retry_delay(attempt))
                        continue
                    raise LlmUnavailableError(
                        f"{self.provider_id} network error: {self.sanitize(str(exc))}",
                        provider_id=self.provider_id,
                    ) from exc
        finally:
            if owns_client:
                await client.aclose()

    async def get_json(
        self,
        path: str,
        *,
        params: Optional[Mapping[str, Any]] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> Any:
        return await self.request_json("GET", path, params=params, headers=headers, retry_safe=True)

    async def post_json(
        self,
        path: str,
        *,
        json_body: Optional[Any] = None,
        params: Optional[Mapping[str, Any]] = None,
        headers: Optional[Mapping[str, str]] = None,
        retry_safe: bool = False,
    ) -> Any:
        return await self.request_json(
            "POST",
            path,
            params=params,
            json_body=json_body,
            headers=headers,
            retry_safe=retry_safe,
        )
