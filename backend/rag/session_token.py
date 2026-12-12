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
MAX_TOKEN_CHARS = 1024
CLOCK_SKEW_SECONDS = 60
GUEST = "guest"
SESSION_ID_RE = re.compile(r"^sess_[0-9a-f]{32}$")

logger = logging.getLogger("inferxe.rag.sessions")


def _secret(name: str) -> Optional[bytes]:
    value = os.environ.get(name, "").strip()
    return value.encode("utf-8") if len(value) >= MIN_SECRET_CHARS else None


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
