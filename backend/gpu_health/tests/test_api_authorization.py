"""
GPU Health authorization: every route is for verified admin or superadmin sessions only.

Real HS256 admin-session tokens and real RS256 Cognito tokens (signed by a key registered for the test) go through
the production verifier in notifications/auth.py; only the Supabase admin_sessions / admin_users lookup is replaced
by the in-memory stand-in from admin_session_fixture.py.
"""

import os
import time
import unittest
import uuid
from unittest import mock

import jwt
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient

from inference.main import app
from inference.admin_auth import session_auth, ADMIN_SESSION_COOKIE
from gpu_health.service import get_gpu_health_service
from gpu_health.collectors.mock_collector import MockGpuCollector
from gpu_health.core.engine import GpuHealthEngine
from backend.notifications.tests.admin_session_fixture import AdminSessionStore, TEST_ADMIN_SESSION_SECRET

_KID = f"gpu-health-authz-{uuid.uuid4().hex[:6]}"
_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
session_auth.register_test_key(_KID, _KEY.public_key().public_bytes(
    serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo).decode())

ROUTES = [
    ("get", "/api/v1/gpu/health"),
    ("get", "/api/v1/gpu/health/history"),
    ("get", "/api/v1/gpu/health/mock-gpu-0"),
    ("post", "/api/v1/gpu/health/mock-gpu-0/check"),
    ("post", "/api/v1/gpu/health/mock-gpu-0/readiness"),
    ("get", "/api/v1/gpu/health/mock-gpu-0/history"),
]
READINESS = {"required_vram_bytes": 1024, "required_runtime": "cuda", "min_health_score": 0.0,
             "max_acceptable_temp_celsius": 100.0, "allow_shared": True}


def cognito_token(extra=None, key=_KEY, kid=_KID):
    now = int(time.time())
    claims = {"sub": "cust-1", "email": "cust-1@example.test", "token_use": "id", "iss": session_auth.COGNITO_ISSUER,
              "aud": session_auth.COGNITO_CLIENT_ID or "test-client-id", "iat": now, "exp": now + 600}
    claims.update(extra or {})
    return jwt.encode(claims, key, algorithm="RS256", headers={"kid": kid})


class GpuHealthAuthorizationTest(unittest.TestCase):

    def setUp(self):
        self.store = AdminSessionStore()
        for patcher in (mock.patch.dict(os.environ, {"ADMIN_SESSION_SECRET": TEST_ADMIN_SESSION_SECRET}),
                        mock.patch.object(session_auth, "_verify_admin_session_in_supabase", self.store.verify)):
            patcher.start()
            self.addCleanup(patcher.stop)
        app.dependency_overrides.clear()
        self.client = TestClient(app)
        service = get_gpu_health_service()
        original_engine = service.engine
        service.engine = GpuHealthEngine(collector=MockGpuCollector())
        self.addCleanup(setattr, service, "engine", original_engine)
        self.admin = self.store.issue(self.store.add_admin("adm-1", "ops@example.test", "admin"))
        self.superadmin = self.store.issue(self.store.add_admin("sup-1", "root@example.test", "superadmin"))

    def call(self, method, url, headers=None, cookies=None):
        kwargs = {"headers": headers or {}}
        if method == "post":
            kwargs["json"] = READINESS if url.endswith("/readiness") else {"persist_history": False}
        self.client.cookies.clear()
        for name, value in (cookies or {}).items():
            self.client.cookies.set(name, value)
        return getattr(self.client, method)(url, **kwargs)

    def assert_all(self, expected, headers=None, cookies=None):
        for method, url in ROUTES:
            with self.subTest(method=method, url=url):
                self.assertEqual(self.call(method, url, headers, cookies).status_code, expected, url)

    def test_guest_gets_401(self):
        self.assert_all(401)

    def test_customer_gets_403(self):
        self.assert_all(403, {"Authorization": f"Bearer {cognito_token()}"})

    def test_customer_role_claims_never_escalate(self):
        for claims in ({"custom:role": "admin"}, {"role": "superadmin"}, {"cognito:groups": ["admin", "superadmin"]}):
            with self.subTest(claims=claims):
                self.assert_all(403, {"Authorization": f"Bearer {cognito_token(claims)}"})

    def test_admin_and_superadmin_allowed(self):
        self.assert_all(200, {"Authorization": f"Bearer {self.admin}"})
        self.assert_all(200, {"Authorization": f"Bearer {self.superadmin}"})

    def test_forged_and_malformed_tokens_get_401(self):
        other_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        now = int(time.time())
        forged = [
            "not-a-jwt",
            "admin-dev-token",
            cognito_token(key=other_key),                      # wrong signing key, known kid
            jwt.encode({"sub": "adm-1", "sid": "x", "sv": 1, "role": "superadmin", "iat": now, "exp": now + 60},
                       "wrong-secret-of-adequate-length-0123456789", algorithm="HS256"),
            jwt.encode({"sub": "adm-1", "role": "admin", "iat": now, "exp": now + 60},  # no sid / sv
                       TEST_ADMIN_SESSION_SECRET, algorithm="HS256"),
            jwt.encode({"sub": "cust-1", "role": "admin"}, None, algorithm="none"),
        ]
        for token in forged:
            with self.subTest(token=token[:24]):
                self.assert_all(401, {"Authorization": f"Bearer {token}"})

    def test_role_claim_in_admin_token_is_not_trusted(self):
        # A valid session for a database role outside admin/superadmin is refused, whatever the token claims.
        self.store.add_admin("ops-2", "ops2@example.test", "customer")
        token = self.store.issue("ops-2", token_role="superadmin")
        self.assert_all(401, {"Authorization": f"Bearer {token}"})

    def test_revoked_expired_and_deactivated_sessions_get_401(self):
        self.store.revoke_all("adm-1")
        self.assert_all(401, {"Authorization": f"Bearer {self.admin}"})
        expired = self.store.issue("sup-1", db_session_expires_in=-10)
        self.assert_all(401, {"Authorization": f"Bearer {expired}"})
        self.store.deactivate("sup-1")
        self.assert_all(401, {"Authorization": f"Bearer {self.superadmin}"})

    def test_cookie_session_reads_and_needs_csrf_header_for_writes(self):
        cookies = {ADMIN_SESSION_COOKIE: self.admin}
        self.assertEqual(self.call("get", "/api/v1/gpu/health", cookies=cookies).status_code, 200)
        self.assertEqual(self.call("post", "/api/v1/gpu/health/mock-gpu-0/check", cookies=cookies).status_code, 403)
        ok = self.call("post", "/api/v1/gpu/health/mock-gpu-0/check", {"X-Inferxe-Admin": "1"}, cookies)
        self.assertEqual(ok.status_code, 200)

    def test_customer_token_in_cookie_is_refused(self):
        cookies = {ADMIN_SESSION_COOKIE: cognito_token()}
        self.assertEqual(self.call("get", "/api/v1/gpu/health", cookies=cookies).status_code, 401)

    def test_revoked_cookie_session_is_refused(self):
        self.store.revoke_all("adm-1")
        cookies = {ADMIN_SESSION_COOKIE: self.admin}
        self.assertEqual(self.call("get", "/api/v1/gpu/health", cookies=cookies).status_code, 401)

    def test_internal_errors_are_not_exposed(self):
        service = get_gpu_health_service()
        with mock.patch.object(service, "get_gpu_health_report", side_effect=RuntimeError("secret-dsn://user:pw@host")):
            res = self.call("post", "/api/v1/gpu/health/mock-gpu-0/check", {"Authorization": f"Bearer {self.admin}"})
        self.assertEqual(res.status_code, 500)
        self.assertNotIn("secret-dsn", res.text)


if __name__ == "__main__":
    unittest.main()
