"""
Customer operations need a synced profile: a Cognito account that never completed the console sign-in sync gets 403,
not a database error. (Wallet and deployment rows reference profiles in production, so letting it through ended in an
unhandled foreign-key violation, found by running the live suites on a schema built from the migrations.)
"""
from contextlib import contextmanager
from unittest.mock import patch

import pytest
from fastapi import HTTPException

from backend.notifications import auth
from backend.notifications.auth import assert_profile_active as _real_assert_profile_active  # before conftest's no-op


class _User:
    def __init__(self, token_use="id"):
        self.user_id = "cognito-sub-profile-check"
        self.claims = {"token_use": token_use}


@contextmanager
def _profile_row(row):
    class _Cursor:
        def execute(self, *_):
            pass

        def fetchone(self):
            return row

    class _Conn:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def cursor(self):
            return _Cursor()

    auth._ACTIVE_PROFILE_CACHE.clear()
    with patch("backend.notifications.db._resolve_notifications_dsn", return_value="postgresql://test@127.0.0.1/x"), \
            patch("backend.notifications.db.DBConnection", lambda **_: _Conn()):
        yield
    auth._ACTIVE_PROFILE_CACHE.clear()


def test_customer_without_profile_is_refused():
    with _profile_row(None), pytest.raises(HTTPException) as exc:
        _real_assert_profile_active(_User())
    assert exc.value.status_code == 403 and "Finish signing in" in exc.value.detail


def test_active_profile_passes_and_inactive_is_refused():
    with _profile_row(("active",)):
        _real_assert_profile_active(_User())
    for status in ("suspended", "inactive", "pending"):
        with _profile_row((status,)), pytest.raises(HTTPException) as exc:
            _real_assert_profile_active(_User())
        assert exc.value.status_code == 403


def test_admin_sessions_are_not_profile_checked():
    with _profile_row(None):
        _real_assert_profile_active(_User(token_use=None))  # HS256 admin identities carry no token_use
