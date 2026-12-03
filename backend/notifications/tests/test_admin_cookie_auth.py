"""
Admin session cookie support (docs/proposals/admin-session-cookie-migration.md, phase 1).

The notifications dependencies accept the HttpOnly `inferxe_admin_session` cookie when no Bearer token is sent:
HS256 admin sessions only, verified exactly like a Bearer admin token (signature, then admin_sessions /
admin_users), and state-changing requests also need `X-Inferxe-Admin: 1`. Bearer authentication is unchanged.
"""

import time
import uuid

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

from backend.notifications import auth
from backend.notifications.tests.admin_session_fixture import db_backed_admins

_KID = f"cookie-test-{uuid.uuid4().hex[:6]}"
_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
auth.register_test_key(_KID, _KEY.public_key().public_bytes(
    serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo).decode())

app = FastAPI()


@app.get("/admin")
def admin_read(user: auth.AuthenticatedUser = Depends(auth.require_admin_user)):
    return {"user": user.user_id}


@app.post("/admin")
def admin_write(user: auth.AuthenticatedUser = Depends(auth.require_admin_user)):
    return {"user": user.user_id}


@app.post("/optional")
def optional(user=Depends(auth.get_optional_user)):
    return {"user": user.user_id if user else None}


def cognito_token():
    now = int(time.time())
    return jwt.encode({"sub": "cust-1", "email": "c@example.test", "token_use": "id", "iss": auth.COGNITO_ISSUER,
                       "aud": auth.COGNITO_CLIENT_ID or "test-client-id", "iat": now, "exp": now + 600},
                      _KEY, algorithm="RS256", headers={"kid": _KID})


@pytest.fixture
def admins(monkeypatch):
    monkeypatch.setattr(auth, "assert_profile_active", lambda user: None)  # profile status is tested elsewhere
    with db_backed_admins() as store:
        yield store


def request(method, path, cookie=None, headers=None):
    client = TestClient(app)
    if cookie:
        client.cookies.set(auth.ADMIN_SESSION_COOKIE, cookie)
    return getattr(client, method)(path, headers=headers or {})


def test_cookie_authenticates_admin_reads(admins):
    token = admins.issue(admins.add_admin("adm-1", "ops@example.test"))
    res = request("get", "/admin", cookie=token)
    assert res.status_code == 200 and res.json() == {"user": "adm-1"}


def test_cookie_write_needs_csrf_header(admins):
    token = admins.issue(admins.add_admin("adm-1", "ops@example.test"))
    assert request("post", "/admin", cookie=token).status_code == 403
    assert request("post", "/admin", cookie=token, headers={"X-Inferxe-Admin": "0"}).status_code == 403
    assert request("post", "/admin", cookie=token, headers={"X-Inferxe-Admin": "1"}).status_code == 200


def test_cognito_token_in_cookie_is_rejected(admins):
    assert request("get", "/admin", cookie=cognito_token()).status_code == 401
    assert request("post", "/optional", cookie=cognito_token(), headers={"X-Inferxe-Admin": "1"}).status_code == 401


def test_revoked_and_forged_cookie_sessions_are_rejected(admins):
    token = admins.issue(admins.add_admin("adm-1", "ops@example.test"))
    admins.revoke_all("adm-1")
    assert request("get", "/admin", cookie=token).status_code == 401
    now = int(time.time())
    forged = jwt.encode({"sub": "adm-1", "sid": "s", "sv": 1, "role": "superadmin", "iat": now, "exp": now + 60},
                        "attacker-secret-of-adequate-length-0123456789", algorithm="HS256")
    assert request("get", "/admin", cookie=forged).status_code == 401
    assert request("get", "/admin", cookie="garbage").status_code == 401


def test_bearer_still_works_and_wins_over_cookie(admins):
    token = admins.issue(admins.add_admin("adm-1", "ops@example.test"))
    assert request("post", "/admin", headers={"Authorization": f"Bearer {token}"}).status_code == 200
    # A Bearer customer token is used even when an admin cookie is present: no silent upgrade to admin.
    res = request("get", "/admin", cookie=token, headers={"Authorization": f"Bearer {cognito_token()}"})
    assert res.status_code == 403


def test_optional_user_reads_cookie_and_stays_anonymous_without_credentials(admins):
    token = admins.issue(admins.add_admin("adm-1", "ops@example.test"))
    assert request("post", "/optional", cookie=token, headers={"X-Inferxe-Admin": "1"}).json() == {"user": "adm-1"}
    assert request("post", "/optional").json() == {"user": None}


def test_no_credentials_is_401():
    assert request("get", "/admin").status_code == 401
