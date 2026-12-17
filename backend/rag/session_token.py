"""
Signed chat session tokens (HMAC-SHA256): a conversation keeps one session id across messages, and only the caller
it was issued to can continue it or read it back.

Token: base64url(JSON payload) "." base64url(HMAC-SHA256(secret, payload part)). The payload holds the token
version, session id, verified subject ("user:<id>" or "guest"), server-resolved organization ("" for none), issued-at
and expiry (absolute, 24 h: the widget keeps conversations for one day). A token only continues a session when the
signature, version, session id, subject, organization and expiry all match the current request; anything else
starts a new session. It is never an authentication credential: subject and organization come from the verified
request, and a token issued to someone else simply fails to match.

Configuration (backend environment only, never sent to the frontend):
  CHAT_SESSION_SECRET           signing secret, at least 32 characters (e.g. python -c "import secrets;
                                print(secrets.token_urlsafe(48))"). Unset or too short: continuity is off; every
                                message gets a new session, no token is issued, guest history reads are refused.
  CHAT_SESSION_SECRET_PREVIOUS  optional, during rotation: tokens it signed are still accepted, and re-signed with
                                the current secret on the next message.
"""

import base64
import hashlib
import hmac
import json
import logging
import os
import re
import time
import uuid
from typing import List, Optional, Tuple

SECRET_ENV = "CHAT_SESSION_SECRET"
PREVIOUS_SECRET_ENV = "CHAT_SESSION_SECRET_PREVIOUS"
TOKEN_VERSION = 1
SESSION_TTL_SECONDS = 24 * 60 * 60
MIN_SECRET_CHARS = 32
MIN_UNIQUE_CHARS = 8
MAX_TOKEN_CHARS = 1024
CLOCK_SKEW_SECONDS = 60
GUEST = "guest"
SESSION_ID_RE = re.compile(r"^sess_[0-9a-f]{32}$")
_PROD_STAGE_VALUES = frozenset({"prod", "production", "stage", "staging"})
_WEAK_PLACEHOLDER_MARKERS = (
    "changeme",
    "change-me",
    "your-secret",
    "your_secret",
    "replace-me",
    "replace_me",
    "placeholder",
    "default-secret",
    "default_secret",
    "inferxe-secret",
    "secret-key",
    "secret_key",
    "password",
    "example",
)

logger = logging.getLogger("inferxe.rag.sessions")


def is_production_or_staging() -> bool:
    """True when environment markers indicate staging or production deployment."""
    for var in ("INFERXE_ENV", "APP_ENV", "NODE_ENV"):
        val = (os.environ.get(var) or "").strip().lower()
        if val in _PROD_STAGE_VALUES:
            return True
    for hosting_var in ("RENDER", "VERCEL"):
        raw = (os.environ.get(hosting_var) or "").strip().lower()
        if raw and raw not in ("0", "false", "no", "off"):
            return True
    return False


def validate_secret_value(value: Optional[str], *, env_name: str = SECRET_ENV) -> Optional[str]:
    """Return a non-secret failure reason if value is weak, or None when it meets policy."""
    cleaned = (value or "").strip()
    if len(cleaned) < MIN_SECRET_CHARS:
        return f"{env_name} must be at least {MIN_SECRET_CHARS} characters."
    lowered = cleaned.lower()
    if any(marker in lowered for marker in _WEAK_PLACEHOLDER_MARKERS):
        return f"{env_name} uses a weak placeholder value."
    if len(set(cleaned)) < MIN_UNIQUE_CHARS:
        return f"{env_name} has insufficient character diversity."
    return None


def _secret(name: str) -> Optional[bytes]:
    value = os.environ.get(name, "").strip()
    if not value or validate_secret_value(value, env_name=name) is not None:
        return None
    return value.encode("utf-8")


def validate_secret_config() -> dict:
    """Inspect signing secret readiness without exposing secret material."""
    prod_or_stage = is_production_or_staging()
    raw_current = (os.environ.get(SECRET_ENV) or "").strip()
    raw_previous = (os.environ.get(PREVIOUS_SECRET_ENV) or "").strip()

    error_code: Optional[str] = None
    error: Optional[str] = None

    if raw_current:
        cur_err = validate_secret_value(raw_current, env_name=SECRET_ENV)
        if cur_err:
            error_code, error = "SessionSecretWeak", cur_err
    elif prod_or_stage:
        error_code = "SessionSecretMissing"
        error = f"{SECRET_ENV} is required in production and staging environments."

    if error is None and raw_previous:
        prev_err = validate_secret_value(raw_previous, env_name=PREVIOUS_SECRET_ENV)
        if prev_err:
            error_code, error = "SessionSecretWeak", prev_err

    return {
        "enabled": _secret(SECRET_ENV) is not None,
        "configured": bool(raw_current),
        "rotation_configured": _secret(PREVIOUS_SECRET_ENV) is not None,
        "production_or_staging": prod_or_stage,
        "policy_valid": error is None,
        "error_code": error_code,
        "error": error,
    }


def enforce_session_secret_policy() -> None:
    """Fail startup cleanly when production/staging runs with a missing or weak signing secret."""
    status = validate_secret_config()
    if status["production_or_staging"] and not status["policy_valid"]:
        raise RuntimeError(status["error"] or f"Invalid {SECRET_ENV} configuration for production/staging.")


def enabled() -> bool:
    return _secret(SECRET_ENV) is not None


def subject_for(user_id: Optional[str]) -> str:
    return f"user:{user_id}" if user_id else GUEST


def new_session_id() -> str:
    return f"sess_{uuid.uuid4().hex}"


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _sign(secret: bytes, body: str) -> bytes:
    return hmac.new(secret, body.encode("ascii"), hashlib.sha256).digest()


def issue(session_id: str, user_id: Optional[str], organization_id: Optional[str],
          now: Optional[int] = None, issued_at: Optional[int] = None, expires_at: Optional[int] = None) -> Tuple[str, int]:
    """(token, expiry epoch seconds). Requires CHAT_SESSION_SECRET."""
    secret = _secret(SECRET_ENV)
    if secret is None:
        raise RuntimeError(f"{SECRET_ENV} is not configured")
    iat = issued_at if issued_at is not None else int(now if now is not None else time.time())
    exp = expires_at if expires_at is not None else iat + SESSION_TTL_SECONDS
    payload = {"v": TOKEN_VERSION, "sid": session_id, "sub": subject_for(user_id), "org": organization_id or "",
               "iat": iat, "exp": exp}
    body = _b64(json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8"))
    return f"{body}.{_b64(_sign(secret, body))}", exp


def verify(token: Optional[str], session_id: Optional[str], user_id: Optional[str], organization_id: Optional[str],
           now: Optional[int] = None) -> Optional[Tuple[dict, bool]]:
    """(payload, signed with the current secret) when the token continues this session for this caller, else None."""
    if not token or not session_id or len(token) > MAX_TOKEN_CHARS or not SESSION_ID_RE.match(session_id):
        return None
    body, dot, sig = token.partition(".")
    if not dot or not body or not sig or not sig.isascii() or not body.isascii():
        return None
    secrets: List[Tuple[bytes, bool]] = [(s, current) for s, current in
                                         ((_secret(SECRET_ENV), True), (_secret(PREVIOUS_SECRET_ENV), False)) if s]
    signed_current = None
    for secret, current in secrets:
        # constant-time, on the canonical encoding: one valid spelling per token (no extra padding variants)
        if hmac.compare_digest(_b64(_sign(secret, body)), sig):
            signed_current = current
            break
    if signed_current is None:
        return None
    try:
        payload = json.loads(_unb64(body))
    except (ValueError, TypeError):
        return None
    if not isinstance(payload, dict):
        return None
    t = int(now if now is not None else time.time())
    iat, exp = payload.get("iat"), payload.get("exp")
    if not (payload.get("v") == TOKEN_VERSION and payload.get("sid") == session_id
            and payload.get("sub") == subject_for(user_id) and payload.get("org") == (organization_id or "")
            and isinstance(iat, int) and isinstance(exp, int) and not isinstance(iat, bool)
            and iat <= t + CLOCK_SKEW_SECONDS and t < exp and exp - iat <= SESSION_TTL_SECONDS):
        return None
    return payload, signed_current


def resolve(session_id: Optional[str], token: Optional[str], user_id: Optional[str],
            organization_id: Optional[str], now: Optional[int] = None) -> Tuple[str, Optional[str], Optional[int], bool]:
    """(session id, token, expiry, continued) for a chat request. Continues the session only for a valid token
    issued to this subject and organization; otherwise a new session (never someone else's)."""
    if not enabled():
        return new_session_id(), None, None, False
    checked = verify(token, session_id, user_id, organization_id, now)
    if checked:
        payload, current = checked
        if current:
            return session_id, token, payload["exp"], True
        token, exp = issue(session_id, user_id, organization_id, issued_at=payload["iat"], expires_at=payload["exp"])
        return session_id, token, exp, True  # rotated: same session and expiry, current secret
    if token or session_id:
        logger.info("Chat session not continued (missing, invalid, expired or not this caller's token): new session.")
    sid = new_session_id()
    token, exp = issue(sid, user_id, organization_id, now=now)
    return sid, token, exp, False
