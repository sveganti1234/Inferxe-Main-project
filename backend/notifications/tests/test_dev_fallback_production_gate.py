"""A failed account-status lookup is a pass only in local development, never on a production/staging host."""
from unittest.mock import patch

import pytest
from fastapi import HTTPException

from backend.notifications import auth
from backend.notifications.auth import assert_profile_active as _real_assert_profile_active  # captured before conftest's autouse no-op


class _User:
    user_id = "cognito-sub-dev-gate"
    claims = {"token_use": "id"}


def _lookup_fails():
    return patch("backend.notifications.db._resolve_notifications_dsn", side_effect=RuntimeError("database down"))


@pytest.mark.parametrize("marker", [{"INFERXE_ENV": "production"}, {"APP_ENV": "staging"}, {"NODE_ENV": "production"}])
@pytest.mark.parametrize("flag", [{"ADMIN_DEV_FALLBACK": "true"}, {"INFERXE_LOCAL_MOCK_SUPABASE": "1"}])
def test_dev_flags_are_ignored_on_production_hosts(marker, flag):
    auth._ACTIVE_PROFILE_CACHE.clear()
    env = {"INFERXE_ENV": "", "APP_ENV": "", "NODE_ENV": "", "ADMIN_DEV_FALLBACK": "", "INFERXE_LOCAL_MOCK_SUPABASE": "",
           **flag, **marker}
    with patch.dict("os.environ", env), _lookup_fails():
        with pytest.raises(HTTPException) as exc:
            _real_assert_profile_active(_User())
    assert exc.value.status_code == 503


def test_local_development_fallback_still_works():
    auth._ACTIVE_PROFILE_CACHE.clear()
    env = {"INFERXE_ENV": "", "APP_ENV": "", "NODE_ENV": "development", "ADMIN_DEV_FALLBACK": "true"}
    with patch.dict("os.environ", env), _lookup_fails():
        _real_assert_profile_active(_User())  # no exception
    auth._ACTIVE_PROFILE_CACHE.clear()
