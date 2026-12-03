"""
Cognito ID-token verification, offline: the same token matrix against both Python verifiers, on their production
paths (real RS256 signatures; test mode off). The inference service fetches keys through PyJWKClient, replaced here by
an in-memory JWKS; the notifications service uses a key registered for the test. No network.

What still needs a staging user pool (documented in docs/BACKEND_INTEGRATION_READINESS_REPORT.md): real sign-up,
email verification, hosted login, refresh-token rotation and the live JWKS endpoint.
"""

import os
import time
import uuid
from unittest import mock

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import HTTPException

from inference import auth as inference_auth
from backend.notifications import auth as notifications_auth

REGION, POOL, CLIENT = "ap-south-1", "ap-south-1_TestPool1", "test-client-id-123"
ISSUER = f"https://cognito-idp.{REGION}.amazonaws.com/{POOL}"
KID = f"matrix-{uuid.uuid4().hex[:6]}"
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
OTHER_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
PUBLIC_PEM = KEY.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)
notifications_auth.register_test_key(KID, PUBLIC_PEM.decode())


def claims(**overrides):
    now = int(time.time())
    base = {"sub": "cust-1", "email": "c@example.test", "token_use": "id", "iss": ISSUER, "aud": CLIENT,
            "iat": now, "exp": now + 600, "auth_time": now}
    base.update(overrides)
    return {k: v for k, v in base.items() if v is not None}


def sign(payload, key=KEY, kid=KID, alg="RS256"):
    return jwt.encode(payload, key, algorithm=alg, headers={"kid": kid})


def access_token():
    c = claims(token_use="access", aud=None)
    c["client_id"] = CLIENT
    return sign(c)


REJECTED = {
    "expired": lambda: sign(claims(exp=int(time.time()) - 120)),
    "wrong issuer": lambda: sign(claims(iss="https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_Other")),
    "wrong audience": lambda: sign(claims(aud="another-app-client")),
    "access token": access_token,
    "signed by another key": lambda: sign(claims(), key=OTHER_KEY),
    "unknown kid": lambda: sign(claims(), kid="not-a-known-kid"),
    "alg none": lambda: jwt.encode(claims(), None, algorithm="none", headers={"kid": KID}),
    "missing exp": lambda: sign(claims(exp=None)),
    "truncated signature": lambda: sign(claims())[:-10],
    "garbage": lambda: "not.a.jwt",
}


class _Jwks:
    """In-memory stand-in for PyJWKClient with the user pool's single signing key."""

    def get_signing_key_from_jwt(self, token):
        kid = jwt.get_unverified_header(token).get("kid")
        if kid != KID:
            raise jwt.PyJWKClientError(f'Unable to find a signing key that matches: "{kid}"')
        return mock.Mock(key=KEY.public_key())


@pytest.fixture
def inference_verifier():
    with mock.patch.object(inference_auth, "test_mode_enabled", return_value=False), \
            mock.patch.object(inference_auth, "get_cognito_runtime_config", return_value=(REGION, POOL, CLIENT)), \
            mock.patch.object(inference_auth, "_get_jwks_client", return_value=_Jwks()):
        yield inference_auth.verify_cognito_jwt


@pytest.fixture
def notifications_verifier():
    with mock.patch.object(notifications_auth, "COGNITO_ISSUER", ISSUER), \
            mock.patch.object(notifications_auth, "COGNITO_CLIENT_ID", CLIENT), \
            mock.patch.dict(os.environ, {"ADMIN_SESSION_SECRET": "test-only-admin-session-secret-of-adequate-length"}),             mock.patch.object(notifications_auth, "get_jwks_client", return_value=_Jwks()):  # unknown kids: no network
        yield notifications_auth.verify_cognito_jwt


def test_inference_accepts_a_valid_id_token(inference_verifier):
    assert inference_verifier(sign(claims()))["sub"] == "cust-1"


def test_notifications_accepts_a_valid_id_token_as_a_customer(notifications_verifier):
    user = notifications_verifier(sign(claims(**{"custom:role": "admin", "cognito:groups": ["superadmin"]})))
    assert user.user_id == "cust-1" and user.is_admin is False


@pytest.mark.parametrize("case", sorted(REJECTED))
def test_inference_rejects(inference_verifier, case):
    with pytest.raises(HTTPException) as info:
        inference_verifier(REJECTED[case]())
    assert info.value.status_code == 401, case


@pytest.mark.parametrize("case", sorted(REJECTED))
def test_notifications_rejects(notifications_verifier, case):
    with pytest.raises(HTTPException) as info:
        notifications_verifier(REJECTED[case]())
    assert info.value.status_code == 401, case


def test_rs256_public_key_used_as_hs256_secret_is_rejected(inference_verifier, notifications_verifier):
    # Algorithm confusion: an attacker signs HS256 using the (public) RSA key as the HMAC secret. Built by hand
    # because PyJWT refuses to create such a token.
    import base64, hashlib, hmac, json

    def b64(data):
        return base64.urlsafe_b64encode(data).rstrip(b"=").decode()
    signing_input = f"{b64(json.dumps({'alg': 'HS256', 'typ': 'JWT', 'kid': KID}).encode())}.{b64(json.dumps(claims()).encode())}"
    forged = f"{signing_input}.{b64(hmac.new(PUBLIC_PEM, signing_input.encode(), hashlib.sha256).digest())}"
    for verify in (inference_verifier, notifications_verifier):
        with pytest.raises(HTTPException) as info:
            verify(forged)
        assert info.value.status_code == 401


def test_inference_fails_closed_when_the_jwks_cannot_be_fetched():
    broken = mock.Mock()
    broken.get_signing_key_from_jwt.side_effect = ConnectionError("cognito unreachable")
    with mock.patch.object(inference_auth, "test_mode_enabled", return_value=False), \
            mock.patch.object(inference_auth, "get_cognito_runtime_config", return_value=(REGION, POOL, CLIENT)), \
            mock.patch.object(inference_auth, "_get_jwks_client", return_value=broken):
        with pytest.raises(HTTPException) as info:
            inference_auth.verify_cognito_jwt(sign(claims()))
    assert info.value.status_code == 503


def test_inference_fails_closed_without_pool_configuration():
    with mock.patch.object(inference_auth, "test_mode_enabled", return_value=False), \
            mock.patch.object(inference_auth, "get_cognito_runtime_config", return_value=(REGION, "", "")), \
            mock.patch.dict(os.environ, {"COGNITO_USER_POOL_ID": "", "COGNITO_CLIENT_ID": ""}):
        with pytest.raises(HTTPException) as info:
            inference_auth.verify_cognito_jwt(sign(claims()))
    assert info.value.status_code == 503
