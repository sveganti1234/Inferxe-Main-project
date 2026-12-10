"""Inference routes accept a customer API key (unchanged) or the LLM portal's verified Cognito session."""

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from inference import auth


def test_jwt_is_verified_as_a_cognito_session(monkeypatch):
    seen = {}
    monkeypatch.setattr(auth, "require_cognito_user", lambda header: seen.setdefault("header", header) and "user-42")
    monkeypatch.setattr(auth, "verify_customer_api_key", lambda *a: pytest.fail("API key path must not run for a JWT"))

    caller = auth.verify_inference_caller("Bearer aaa.bbb.ccc", repo=None)

    assert seen["header"] == "Bearer aaa.bbb.ccc"
    assert (caller.user_id, caller.id, caller.organization_id, caller.deployment_id) == ("user-42", None, None, None)


def test_rejected_session_is_not_retried_as_an_api_key(monkeypatch):
    def reject(_):
        raise HTTPException(status_code=401, detail="Invalid or unverified Cognito token")

    monkeypatch.setattr(auth, "require_cognito_user", reject)
    monkeypatch.setattr(auth, "verify_customer_api_key", lambda *a: pytest.fail("must fail closed"))
    with pytest.raises(HTTPException) as err:
        auth.verify_inference_caller("Bearer forged.jwt.token", repo=None)
    assert err.value.status_code == 401


@pytest.mark.parametrize("header", ["Bearer inf_live_abc-DEF_123456789", None, "Token a.b.c", "Bearer a.b"])
def test_everything_else_takes_the_api_key_path(monkeypatch, header):
    key = SimpleNamespace(user_id="key-owner")
    monkeypatch.setattr(auth, "require_cognito_user", lambda h: pytest.fail("not a session token"))
    monkeypatch.setattr(auth, "verify_customer_api_key", lambda h, repo: key)
    assert auth.verify_inference_caller(header, repo=None) is key


def test_generated_keys_never_look_like_a_jwt():
    for _ in range(200):
        assert "." not in auth.generate_api_key()[0]
