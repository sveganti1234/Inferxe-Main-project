"""Sign-in check for the LLM portal: a verified Cognito ID token, the same one the other portals use.

The token's signature, issuer, audience, expiry and token_use are all checked against the Cognito user pool.
If the pool is not configured or its keys cannot be fetched, the request is refused (fail closed); an unverified
token is never trusted. There is no test-mode bypass: tests replace `require_user` instead.
"""

import logging
import os
import threading
from pathlib import Path
from typing import Any, Dict, Optional

import jwt
from dotenv import dotenv_values
from fastapi import Header, HTTPException, status
from jwt import PyJWKClient, PyJWTError

logger = logging.getLogger("inferxe.llm_portal.auth")

_FRONTEND_ENV = Path(__file__).resolve().parents[2] / "frontend" / ".env"
_PLACEHOLDERS = {"", "ap-south-1_xxxxxxxxx", "your-cognito-client-id", "your-user-pool-id"}

_jwks_clients: Dict[str, PyJWKClient] = {}
_jwks_lock = threading.Lock()


def _frontend_env() -> Dict[str, Optional[str]]:
    if not _FRONTEND_ENV.is_file():
        return {}
    try:
        return dict(dotenv_values(_FRONTEND_ENV))
    except Exception:
        return {}


def _setting(primary: str, fallback: str, default: str = "") -> str:
    """COGNITO_* from the environment, else the public VITE_COGNITO_* value from the environment or frontend/.env."""
    for key in (primary, fallback):
        value = (os.getenv(key) or "").strip()
        if value:
            return value
    return (_frontend_env().get(fallback) or default or "").strip()


def cognito_settings() -> tuple:
    region = _setting("COGNITO_REGION", "VITE_COGNITO_REGION", "ap-south-1") or "ap-south-1"
    pool = _setting("COGNITO_USER_POOL_ID", "VITE_COGNITO_USER_POOL_ID")
    client = _setting("COGNITO_CLIENT_ID", "VITE_COGNITO_CLIENT_ID")
    return region, pool, client


def _jwks_client(url: str) -> PyJWKClient:
    with _jwks_lock:
        client = _jwks_clients.get(url)
        if client is None:
            client = PyJWKClient(url, cache_keys=True, lifespan=3600, timeout=5)
            _jwks_clients[url] = client
        return client


def _unauthorized(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=detail, headers={"WWW-Authenticate": "Bearer"})


def verify_token(token: str) -> Dict[str, Any]:
    region, pool, client_id = cognito_settings()
    if pool in _PLACEHOLDERS or client_id in _PLACEHOLDERS:
        logger.error("Cognito user pool / client id are not configured; refusing the request.")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Sign-in verification is not configured on this server.",
        )
    issuer = f"https://cognito-idp.{region}.amazonaws.com/{pool}"
    try:
        signing_key = _jwks_client(f"{issuer}/.well-known/jwks.json").get_signing_key_from_jwt(token)
        claims = jwt.decode(
            token,
            signing_key.key,
            algorithms=["RS256"],
            issuer=issuer,
            audience=client_id,
            options={"require": ["exp", "iat", "iss", "aud", "sub", "token_use"]},
        )
    except PyJWTError as err:
        logger.warning("Sign-in token rejected: %s", err)
        raise _unauthorized("Invalid or expired sign-in. Please sign in again.")
    except Exception as err:  # JWKS unreachable: never trust an unverified token
        logger.error("Could not fetch Cognito signing keys: %s", err)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Sign-in verification is temporarily unavailable.",
        )
    if claims.get("token_use") != "id":
        raise _unauthorized("Invalid token type. Please sign in again.")
    return claims


def require_user(authorization: Optional[str] = Header(None, alias="Authorization")) -> str:
    """The verified customer id (Cognito `sub`), or HTTP 401."""
    if not authorization:
        raise _unauthorized("Sign in to use the LLM portal.")
    parts = authorization.strip().split()
    if len(parts) != 2 or parts[0].lower() != "bearer":
        raise _unauthorized("Invalid Authorization header. Expected 'Bearer <token>'.")
    claims = verify_token(parts[1].strip())
    user_id = claims.get("sub")
    if not user_id:
        raise _unauthorized("Invalid sign-in token.")
    return str(user_id)
