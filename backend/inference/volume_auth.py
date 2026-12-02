"""
volume_auth.py
==============
Authentication for Persistent Volume Sync routes: a Cognito ID token (dashboard) or a scoped Inferxe API key (CLI).

  * Exactly one credential: one `Authorization: Bearer <token>` header, and no `x-api-key` / `apikey` header.
  * `inf_...` tokens are API keys (P1 verification: hash lookup, status, revocation, expiry, active profile) and
    need `volumes:read` or `volumes:write`; `volumes:write` satisfies read routes. Inference-only and legacy keys
    are refused (403). Volume scopes on a key without an expiry are never granted (P1 rule).
  * Anything else goes through the existing Cognito verification unchanged. Cognito users have full volume access.
  * Every failure raises VolumeAPIError (401/403/503) and nothing is retried with the other method.
Creating and deleting volumes stays on the Cognito-only Phase 1 routes; this module is never used there.
"""

from dataclasses import dataclass
from typing import Callable, Dict, Optional

from fastapi import Depends, HTTPException, Request

from inference.auth import _authenticate_api_key, require_cognito_user
from inference.supabase_api_keys import SupabaseAPIKeyRepository, get_api_key_repository

VOLUME_SCOPES = ("volumes:read", "volumes:write")
_AMBIGUOUS_HEADERS = ("x-api-key", "apikey")


class VolumeAPIError(Exception):
    """Error response for volume routes: {"detail": ..., "code": ...} plus optional headers (main.py handler)."""

    def __init__(self, status_code: int, code: str, detail: str, headers: Optional[Dict[str, str]] = None):
        super().__init__(detail)
        self.status_code = status_code
        self.code = code
        self.detail = detail
        self.headers = headers or {}


@dataclass(frozen=True)
class VolumePrincipal:
    user_id: str
    auth_type: str              # "cognito" or "api_key"
    api_key_id: Optional[str] = None


def _from_http(err: HTTPException) -> VolumeAPIError:
    code = {401: "unauthenticated", 403: "forbidden", 503: "unavailable"}.get(err.status_code, "unauthenticated")
    detail = err.detail if isinstance(err.detail, str) else "Authentication failed."
    return VolumeAPIError(err.status_code, code, detail, dict(err.headers or {}))


def require_volume_access(scope: str) -> Callable[..., VolumePrincipal]:
    """Dependency factory: Depends(require_volume_access('volumes:read')) or ('volumes:write')."""
    if scope not in VOLUME_SCOPES:
        raise ValueError(f"Unknown volume scope: {scope}")

    def dependency(
        request: Request,
        repo: SupabaseAPIKeyRepository = Depends(get_api_key_repository),
    ) -> VolumePrincipal:
        auth_headers = request.headers.getlist("authorization")
        if len(auth_headers) != 1 or any(h in request.headers for h in _AMBIGUOUS_HEADERS):
            raise VolumeAPIError(401, "unauthenticated",
                                 "Provide exactly one credential: a single 'Authorization: Bearer <token>' header.",
                                 {"WWW-Authenticate": "Bearer"})
        authorization = auth_headers[0]
        parts = authorization.strip().split()
        if len(parts) != 2 or parts[0].lower() != "bearer" or not parts[1]:
            raise VolumeAPIError(401, "unauthenticated", "Expected 'Authorization: Bearer <token>'.",
                                 {"WWW-Authenticate": "Bearer"})
        try:
            if parts[1].startswith("inf_"):
                record = _authenticate_api_key(authorization, repo)
                allowed = record.has_scope("volumes:write") or (scope == "volumes:read" and record.has_scope("volumes:read"))
                if not allowed:
                    raise VolumeAPIError(403, "scope_missing", f"This API key is not permitted for '{scope}'.")
                return VolumePrincipal(user_id=str(record.user_id), auth_type="api_key", api_key_id=str(record.id))
            return VolumePrincipal(user_id=str(require_cognito_user(authorization)), auth_type="cognito")
        except HTTPException as err:
            raise _from_http(err) from None

    return dependency
