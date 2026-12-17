"""API key hardening: optional server-secret hashing that keeps existing keys valid, expired keys marked 'expired',
and scopes / expiry chosen at creation. Fake repository and transport only; no network, no database."""
import hashlib
import json
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException

from inference import auth
from inference.supabase_api_keys import SupabaseAPIKeyRecord, SupabaseAPIKeyRepository, SupabaseAPIKeyValidationError
from inference.supabase_config import SupabaseSettings

SECRET = "s" * 40
RAW = "inf_live_" + "A" * 43


def _row(secret_hash, **over):
    now = datetime.now(timezone.utc)
    return {"id": str(uuid.uuid4()), "user_id": "user-1", "name": "k", "key_prefix": RAW[:14], "secret_hash": secret_hash,
            "status": "active", "created_at": now.isoformat(), "last_used_at": now.isoformat(), "expires_at": None,
            "revoked_at": None, **over}


class Repo:
    def __init__(self, *rows):
        self.rows = {r["secret_hash"]: r for r in rows}
        self.lookups, self.expired_marks = [], []

    def get_by_secret_hash(self, h):
        self.lookups.append(h)
        return SupabaseAPIKeyRecord.from_row(self.rows[h]) if h in self.rows else None

    def update_last_used(self, **kw):
        pass

    def mark_expired(self, **kw):
        self.expired_marks.append(kw)


@pytest.fixture(autouse=True)
def _active_profile(monkeypatch):
    monkeypatch.setattr(auth, "assert_profile_active", lambda user_id: None)
    monkeypatch.delenv(auth.API_KEY_HASH_SECRET_ENV, raising=False)


def test_without_a_secret_hashing_is_unchanged_sha256():
    assert auth.hash_api_key(RAW) == hashlib.sha256(RAW.encode()).hexdigest()
    assert auth.candidate_api_key_hashes(RAW) == [hashlib.sha256(RAW.encode()).hexdigest()]


def test_with_a_secret_new_hashes_differ_and_old_keys_still_verify(monkeypatch):
    legacy = hashlib.sha256(RAW.encode()).hexdigest()
    monkeypatch.setenv(auth.API_KEY_HASH_SECRET_ENV, SECRET)
    peppered = auth.hash_api_key(RAW)
    assert peppered != legacy and len(peppered) == 64
    assert auth.candidate_api_key_hashes(RAW) == [peppered, legacy]
    old_key = Repo(_row(legacy))  # issued before the secret was configured
    assert auth._authenticate_api_key(f"Bearer {RAW}", old_key).user_id == "user-1"
    new_key = Repo(_row(peppered))
    assert auth._authenticate_api_key(f"Bearer {RAW}", new_key).user_id == "user-1"
    assert new_key.lookups == [peppered]  # found on the first lookup


def test_a_short_secret_is_ignored(monkeypatch):
    monkeypatch.setenv(auth.API_KEY_HASH_SECRET_ENV, "too-short")
    assert auth.hash_api_key(RAW) == hashlib.sha256(RAW.encode()).hexdigest()


def test_unknown_key_is_still_refused_after_both_lookups(monkeypatch):
    monkeypatch.setenv(auth.API_KEY_HASH_SECRET_ENV, SECRET)
    repo = Repo()
    with pytest.raises(HTTPException) as err:
        auth._authenticate_api_key(f"Bearer {RAW}", repo)
    assert err.value.status_code == 401 and len(repo.lookups) == 2


def test_an_expired_key_is_refused_and_marked_expired():
    past = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
    repo = Repo(_row(auth.hash_api_key(RAW), expires_at=past))
    with pytest.raises(HTTPException) as err:
        auth._authenticate_api_key(f"Bearer {RAW}", repo)
    assert err.value.status_code == 401 and "expired" in err.value.detail
    assert [m["user_id"] for m in repo.expired_marks] == ["user-1"]


def test_a_revoked_key_is_not_marked_expired():
    repo = Repo(_row(auth.hash_api_key(RAW), status="revoked"))
    with pytest.raises(HTTPException):
        auth._authenticate_api_key(f"Bearer {RAW}", repo)
    assert repo.expired_marks == []


class Transport:
    def __init__(self):
        self.calls = []

    def __call__(self, method, url, headers, body, timeout):
        payload = json.loads(body) if body else None
        self.calls.append((method, url, payload))
        if method == "POST":
            return 201, {}, json.dumps([{**payload, "last_used_at": None, "revoked_at": None, "organization_id": None}]).encode()
        return 204, {}, b""


def _repo(t):
    return SupabaseAPIKeyRepository(settings=SupabaseSettings(url="https://keys-test.supabase.co", service_role_key="sb_secret_" + "mock"),
                                    transport=t)


def _create(repo, **kw):
    return repo.create_api_key(user_id="user-1", name="k", key_prefix=RAW[:14], secret_hash="a" * 64, **kw)


def test_scopes_and_expiry_are_stored_when_given_and_omitted_otherwise():
    t = Transport()
    soon = datetime.now(timezone.utc) + timedelta(days=7)
    _create(_repo(t), scopes=["volumes:read", "inference"], expires_at=soon)
    _create(_repo(t))
    first, second = t.calls[0][2], t.calls[1][2]
    assert first["scopes"] == ["inference", "volumes:read"] and first["expires_at"].startswith(soon.date().isoformat())
    assert "scopes" not in second and "expires_at" not in second  # works where migration 016 is not applied


@pytest.mark.parametrize("kw", [dict(scopes=["volumes:write"]), dict(scopes=["admin"]), dict(scopes=[]),
                                dict(expires_at=datetime.now(timezone.utc) - timedelta(seconds=1))])
def test_invalid_scopes_or_expiry_are_refused_before_any_write(kw):
    t = Transport()
    with pytest.raises(SupabaseAPIKeyValidationError):
        _create(_repo(t), **kw)
    assert t.calls == []


def test_mark_expired_only_touches_an_active_key_of_its_owner_whose_expiry_passed():
    t = Transport()
    key_id = uuid.uuid4()
    _repo(t).mark_expired(key_id=key_id, user_id="user-1")
    method, url, payload = t.calls[0]
    assert method == "PATCH" and payload == {"status": "expired"}
    for part in (f"id=eq.{key_id}", "user_id=eq.user-1", "status=eq.active", "expires_at=lt."):
        assert part in url
