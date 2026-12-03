"""
Administrator authorization for inference-service routes that act on platform infrastructure (GPU Health).

Reuses the notifications service's verifier, so there is one implementation of the admin-session rules: the HS256
signature with ADMIN_SESSION_SECRET, then admin_sessions / admin_users in Supabase (revocation, expiry, active
account, session version). Roles come from the database, never from token claims; Cognito tokens are always
customers. The token comes from `Authorization: Bearer` or, failing that, the HttpOnly admin session cookie (HS256
only; writes also need `X-Inferxe-Admin: 1`), exactly as in the notifications service.
"""

from fastapi import HTTPException, Request, status

try:
    from notifications import auth as session_auth
except ImportError:  # imported as backend.inference.* (repository-root test runs)
    from backend.notifications import auth as session_auth

ADMIN_SESSION_COOKIE = session_auth.ADMIN_SESSION_COOKIE


def require_admin_session(request: Request) -> "session_auth.AuthenticatedUser":
    """FastAPI dependency: a verified admin or superadmin session. 401 without valid credentials, 403 for customers."""
    scheme, _, value = (request.headers.get("authorization") or "").strip().partition(" ")
    token = value.strip() if scheme.lower() == "bearer" else ""
    token = token or session_auth.admin_session_cookie_token(request)
    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Administrator authentication required.",
            headers={"WWW-Authenticate": "Bearer"},
        )
    user = session_auth.verify_cognito_jwt(token)
    if not user.is_admin:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Administrator access required.")
    return user
