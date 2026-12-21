"""
Shared Provider HTTP Client
===========================
Reusable async HTTP client for GPU cloud provider adapters built on httpx.

Security & safety guarantees:
- API keys, Bearer tokens, custom auth headers, and query-param tokens are never
  logged or echoed in exception messages (all redacted to '***REDACTED***').
- Read-only requests (GET/HEAD and explicitly safe GraphQL queries) use bounded retries
  with backoff on transient 429/5xx/network/timeout errors, respecting Retry-After.
- Non-idempotent mutations (POST/PUT/PATCH/DELETE and GraphQL mutations) are NEVER
  automatically retried so uncertain launches cannot cause duplicate billing.
"""

from __future__ import annotations

import asyncio
import logging
import re
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, Literal, Mapping, Optional, Sequence

import httpx

from .base import (
    ProviderAuthenticationError,
    ProviderCapacityUnavailableError,
    ProviderError,
    ProviderInstanceNotFoundError,
    ProviderQuotaExceededError,
    ProviderTimeoutError,
)

logger = logging.getLogger("inferxe.providers.http_client")

REDACTED = "***REDACTED***"
DEFAULT_RETRYABLE_STATUS_CODES = (429, 500, 502, 503, 504)
_SENSITIVE_PARAM_PATTERN = re.compile(
    r"([?&](?:api[_-]?key|token|access[_-]?token|auth|key|secret)=)([^&\s]+)",
    re.IGNORECASE,
)
_BEARER_PATTERN = re.compile(r"(Bearer\s+)[A-Za-z0-9\-._~+/=]+", re.IGNORECASE)


AuthType = Literal["bearer", "api_key_header", "custom_headers", "query_param", "none"]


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
class ProviderAuthConfig:
    """Authentication specification for a cloud provider HTTP client."""

    auth_type: AuthType = "bearer"
    token: Optional[str] = field(default=None, repr=False)
    header_name: str = "Authorization"
    query_param_name: str = "api_key"
    custom_headers: Dict[str, str] = field(default_factory=dict, repr=False)
    extra_secrets: Sequence[str] = field(default_factory=tuple, repr=False)

    @property
    def is_configured(self) -> bool:
        if self.auth_type == "none":
            return True
        if self.auth_type in ("bearer", "api_key_header", "query_param"):
            return bool(self.token and self.token.strip())
        if self.auth_type == "custom_headers":
            return bool(self.custom_headers) and all(bool(v and v.strip()) for v in self.custom_headers.values())
        return False

    def secrets(self) -> tuple[str, ...]:
        values: list[str] = []
        if self.token and self.token.strip():
            values.append(self.token.strip())
        for value in self.custom_headers.values():
            if value and value.strip():
                values.append(value.strip())
        for extra in self.extra_secrets:
            if extra and extra.strip():
                values.append(extra.strip())
        return tuple(values)


class ProviderHttpClient:
    """Shared async HTTP transport for GPU provider adapters."""

    def __init__(
        self,
        *,
        provider_id: str,
        base_url: str,
        auth: Optional[ProviderAuthConfig] = None,
        connect_timeout: float = 5.0,
        read_timeout: float = 20.0,
        write_timeout: float = 15.0,
        pool_timeout: float = 5.0,
        max_get_retries: int = 3,
        retry_backoff_seconds: Sequence[float] = (0.5, 1.5),
        max_retry_after_seconds: float = 10.0,
        default_headers: Optional[Mapping[str, str]] = None,
        transport: Optional[httpx.AsyncBaseTransport] = None,
    ):
        self.provider_id = provider_id
        self.base_url = base_url.rstrip("/")
        self.auth = auth or ProviderAuthConfig(auth_type="none")
        self.timeout = httpx.Timeout(
            connect=connect_timeout,
            read=read_timeout,
            write=write_timeout,
            pool=pool_timeout,
        )
        self.max_get_retries = max(1, max_get_retries)
        self.retry_backoff_seconds = tuple(retry_backoff_seconds) or (0.5,)
        self.max_retry_after_seconds = max(0.0, max_retry_after_seconds)
        self.default_headers = dict(default_headers or {})
        self.transport = transport

    @property
    def is_configured(self) -> bool:
        return bool(self.base_url) and self.auth.is_configured

    def sanitize(self, text: str) -> str:
        return sanitize_secret_text(text, self.auth.secrets())

    def _build_headers(
        self,
        extra_headers: Optional[Mapping[str, str]] = None,
        idempotency_key: Optional[str] = None,
        idempotency_header: str = "Idempotency-Key",
    ) -> Dict[str, str]:
        headers: Dict[str, str] = {
            "Accept": "application/json",
            "User-Agent": "Inferxe-GPU-AdapterKit/1.0",
            **self.default_headers,
        }
        if self.auth.auth_type == "bearer" and self.auth.token:
            headers[self.auth.header_name or "Authorization"] = f"Bearer {self.auth.token.strip()}"
        elif self.auth.auth_type == "api_key_header" and self.auth.token:
            headers[self.auth.header_name] = self.auth.token.strip()
        elif self.auth.auth_type == "custom_headers":
            headers.update(self.auth.custom_headers)

        if idempotency_key:
            headers[idempotency_header] = idempotency_key
        if extra_headers:
            headers.update(extra_headers)
        return headers

    def _build_params(self, params: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
        merged = dict(params or {})
        if self.auth.auth_type == "query_param" and self.auth.token:
            merged[self.auth.query_param_name] = self.auth.token.strip()
        return merged

    def _client(self) -> httpx.AsyncClient:
        kwargs: Dict[str, Any] = {
            "base_url": self.base_url,
            "timeout": self.timeout,
        }
        if self.transport is not None:
            kwargs["transport"] = self.transport
        return httpx.AsyncClient(**kwargs)

    def _require_configured(self) -> None:
        if not self.is_configured:
            raise ProviderAuthenticationError(
                f"Credentials are not configured for provider '{self.provider_id}'.",
                provider_id=self.provider_id,
            )

    def _retry_delay(self, attempt_index: int, response: Optional[httpx.Response] = None) -> float:
        if response is not None and response.status_code == 429:
            retry_after = response.headers.get("Retry-After")
            if retry_after:
                try:
                    parsed = float(retry_after)
                    if parsed >= 0:
                        return min(parsed, self.max_retry_after_seconds)
                except ValueError:
                    pass
        idx = min(attempt_index, len(self.retry_backoff_seconds) - 1)
        return self.retry_backoff_seconds[idx]

    def map_http_error(self, err: httpx.HTTPStatusError) -> ProviderError:
        """Convert an httpx HTTPStatusError into a sanitized Inferxe ProviderError."""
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
            return ProviderAuthenticationError(
                f"{self.provider_id} authentication failed ({code}): {safe_msg}",
                provider_id=self.provider_id,
            )
        if code == 404:
            return ProviderInstanceNotFoundError(
                f"{self.provider_id} resource not found (404): {safe_msg}",
                provider_id=self.provider_id,
            )
        if code == 429:
            return ProviderQuotaExceededError(
                f"{self.provider_id} quota or rate limit exceeded (429): {safe_msg}",
                provider_id=self.provider_id,
            )
        if code in (503, 507):
            return ProviderCapacityUnavailableError(
                f"{self.provider_id} capacity unavailable ({code}): {safe_msg}",
                provider_id=self.provider_id,
            )
        if code == 504:
            return ProviderTimeoutError(
                f"{self.provider_id} upstream gateway timed out (504): {safe_msg}",
                provider_id=self.provider_id,
            )
        return ProviderError(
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
        idempotency_key: Optional[str] = None,
        idempotency_header: str = "Idempotency-Key",
        allow_retry: Optional[bool] = None,
        require_auth: bool = True,
    ) -> Any:
        """
        Execute an HTTP request and parse JSON safely.

        IMPORTANT: Retries are strictly limited to GET/HEAD unless `allow_retry=True` is explicitly
        passed for a proven read-only query. POST/PUT/PATCH/DELETE are never automatically retried.
        """
        verb = method.upper()
        if require_auth:
            self._require_configured()

        # Non-idempotent methods MUST NOT be automatically retried even if caller mistakenly asks for it
        is_mutating = verb not in ("GET", "HEAD", "OPTIONS")
        # Strictly forbid retries on mutating HTTP verbs unless explicitly invoked by read-only GraphQL query helper
        attempts = self.max_get_retries if (not is_mutating and allow_retry is not False) else 1
        if is_mutating and allow_retry is True and headers and headers.get("X-Inferxe-ReadOnly-Query") == "true":
            attempts = self.max_get_retries
        elif is_mutating:
            attempts = 1

        req_headers = self._build_headers(
            extra_headers={k: v for k, v in (headers or {}).items() if k != "X-Inferxe-ReadOnly-Query"},
            idempotency_key=idempotency_key,
            idempotency_header=idempotency_header,
        )
        req_params = self._build_params(params)

        async with self._client() as client:
            for attempt in range(attempts):
                try:
                    resp = await client.request(
                        verb,
                        path,
                        params=req_params or None,
                        json=json_body,
                        headers=req_headers,
                    )
                except httpx.TimeoutException as exc:
                    if attempt < attempts - 1:
                        delay = self._retry_delay(attempt)
                        logger.warning(
                            "%s %s %s timed out (%s/%s); retrying in %.2fs.",
                            self.provider_id,
                            verb,
                            path,
                            attempt + 1,
                            attempts,
                            delay,
                        )
                        await asyncio.sleep(delay)
                        continue
                    safe_detail = self.sanitize(str(exc))
                    raise ProviderTimeoutError(
                        f"{self.provider_id} request timed out: {safe_detail or 'timeout'}",
                        provider_id=self.provider_id,
                    ) from exc
                except httpx.TransportError as exc:
                    if attempt < attempts - 1:
                        delay = self._retry_delay(attempt)
                        logger.warning(
                            "%s %s %s transport error (%s/%s); retrying in %.2fs.",
                            self.provider_id,
                            verb,
                            path,
                            attempt + 1,
                            attempts,
                            delay,
                        )
                        await asyncio.sleep(delay)
                        continue
                    safe_detail = self.sanitize(str(exc))
                    raise ProviderError(
                        f"{self.provider_id} network error: {safe_detail or type(exc).__name__}",
                        provider_id=self.provider_id,
                        status_code=502,
                    ) from exc

                if resp.status_code in DEFAULT_RETRYABLE_STATUS_CODES and attempt < attempts - 1:
                    delay = self._retry_delay(attempt, resp)
                    logger.warning(
                        "%s %s %s returned %s (%s/%s); retrying in %.2fs.",
                        self.provider_id,
                        verb,
                        path,
                        resp.status_code,
                        attempt + 1,
                        attempts,
                        delay,
                    )
                    await asyncio.sleep(delay)
                    continue

                try:
                    resp.raise_for_status()
                except httpx.HTTPStatusError as exc:
                    raise self.map_http_error(exc) from exc

                if not resp.content:
                    return {}
                return resp.json()

        raise ProviderError(f"{self.provider_id} request exhausted retries", provider_id=self.provider_id, status_code=502)

    async def get(
        self,
        path: str,
        *,
        params: Optional[Mapping[str, Any]] = None,
        headers: Optional[Mapping[str, str]] = None,
        require_auth: bool = True,
    ) -> Any:
        return await self.request_json("GET", path, params=params, headers=headers, require_auth=require_auth)

    async def post(
        self,
        path: str,
        *,
        params: Optional[Mapping[str, Any]] = None,
        json_body: Optional[Any] = None,
        headers: Optional[Mapping[str, str]] = None,
        idempotency_key: Optional[str] = None,
        idempotency_header: str = "Idempotency-Key",
        require_auth: bool = True,
    ) -> Any:
        return await self.request_json(
            "POST",
            path,
            params=params,
            json_body=json_body,
            headers=headers,
            idempotency_key=idempotency_key,
            idempotency_header=idempotency_header,
            allow_retry=False,
            require_auth=require_auth,
        )

    async def patch(
        self,
        path: str,
        *,
        params: Optional[Mapping[str, Any]] = None,
        json_body: Optional[Any] = None,
        headers: Optional[Mapping[str, str]] = None,
        idempotency_key: Optional[str] = None,
        idempotency_header: str = "Idempotency-Key",
        require_auth: bool = True,
    ) -> Any:
        return await self.request_json(
            "PATCH",
            path,
            params=params,
            json_body=json_body,
            headers=headers,
            idempotency_key=idempotency_key,
            idempotency_header=idempotency_header,
            allow_retry=False,
            require_auth=require_auth,
        )

    async def delete(
        self,
        path: str,
        *,
        params: Optional[Mapping[str, Any]] = None,
        headers: Optional[Mapping[str, str]] = None,
        require_auth: bool = True,
    ) -> Any:
        return await self.request_json(
            "DELETE",
            path,
            params=params,
            headers=headers,
            allow_retry=False,
            require_auth=require_auth,
        )

    async def post_graphql(
        self,
        path: str,
        query: str,
        *,
        variables: Optional[Dict[str, Any]] = None,
        is_mutation: bool = False,
        headers: Optional[Mapping[str, str]] = None,
        require_auth: bool = True,
    ) -> Dict[str, Any]:
        """
        Execute a GraphQL query or mutation.
        - Read-only queries (`is_mutation=False`) opt into safe retries.
        - Mutations (`is_mutation=True`) are strictly single-attempt (never retried).
        """
        payload: Dict[str, Any] = {"query": query}
        if variables is not None:
            payload["variables"] = variables

        req_headers = dict(headers or {})
        if not is_mutation:
            req_headers["X-Inferxe-ReadOnly-Query"] = "true"

        body = await self.request_json(
            "POST",
            path,
            json_body=payload,
            headers=req_headers,
            allow_retry=(not is_mutation),
            require_auth=require_auth,
        )
        if not isinstance(body, dict):
            raise ProviderError(f"{self.provider_id} returned non-object GraphQL response.", provider_id=self.provider_id)
        errors = body.get("errors")
        if errors:
            messages = "; ".join(str(e.get("message") or e) for e in errors if isinstance(e, dict)) or str(errors)
            safe_msg = self.sanitize(messages)[:400]
            lowered = safe_msg.lower()
            if "unauthorized" in lowered or "unauthenticated" in lowered or "invalid api key" in lowered:
                raise ProviderAuthenticationError(safe_msg, provider_id=self.provider_id)
            if "not found" in lowered:
                raise ProviderInstanceNotFoundError(safe_msg, provider_id=self.provider_id)
            if "insufficient" in lowered or "quota" in lowered or "limit" in lowered:
                raise ProviderQuotaExceededError(safe_msg, provider_id=self.provider_id)
            if "no available" in lowered or "capacity" in lowered or "out of stock" in lowered:
                raise ProviderCapacityUnavailableError(safe_msg, provider_id=self.provider_id)
            raise ProviderError(f"{self.provider_id} GraphQL error: {safe_msg}", provider_id=self.provider_id, status_code=502)
        return body.get("data") or {}
