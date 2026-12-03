"""assert_profile_active reuses one pooled HTTP client and still fails closed."""
import unittest
from unittest.mock import MagicMock, patch

from fastapi import HTTPException

import inference.auth as auth


class _Settings:
    def rest_url(self, table):
        return f"http://127.0.0.1:9/rest/v1/{table}"

    def auth_headers(self):
        return {"apikey": "test-only"}


def _response(status_code, rows):
    resp = MagicMock()
    resp.status_code = status_code
    resp.json.return_value = rows
    return resp


class TestProfileStatusClient(unittest.TestCase):
    def setUp(self):
        auth._ACTIVE_PROFILE_CACHE.clear()
        auth._profile_http_client = None
        patches = [
            patch.object(auth, "is_test_mode_enabled", return_value=False),
            patch("inference.supabase_config.get_supabase_settings", return_value=_Settings()),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(setattr, auth, "_profile_http_client", None)
        self.addCleanup(auth._ACTIVE_PROFILE_CACHE.clear)

    def test_one_client_serves_repeated_lookups(self):
        fake = MagicMock(is_closed=False)
        fake.get.return_value = _response(200, [{"status": "active"}])
        with patch("httpx2.Client", return_value=fake) as factory:
            auth.assert_profile_active("user-a")
            auth.assert_profile_active("user-b")
        self.assertEqual(factory.call_count, 1)
        self.assertEqual(fake.get.call_count, 2)

    def test_suspended_profile_is_rejected(self):
        fake = MagicMock(is_closed=False)
        fake.get.return_value = _response(200, [{"status": "suspended"}])
        with patch("httpx2.Client", return_value=fake):
            with self.assertRaises(HTTPException) as ctx:
                auth.assert_profile_active("user-c")
        self.assertEqual(ctx.exception.status_code, 403)

    def test_missing_profile_is_rejected(self):
        # Never synced through the console: 403, not a later foreign-key error on profile-linked rows.
        fake = MagicMock(is_closed=False)
        fake.get.return_value = _response(200, [])
        with patch("httpx2.Client", return_value=fake):
            with self.assertRaises(HTTPException) as ctx:
                auth.assert_profile_active("user-no-profile")
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertNotIn("user-no-profile", auth._ACTIVE_PROFILE_CACHE)

    def test_lookup_failure_fails_closed(self):
        fake = MagicMock(is_closed=False)
        fake.get.side_effect = RuntimeError("network down")
        with patch("httpx2.Client", return_value=fake):
            with self.assertRaises(HTTPException) as ctx:
                auth.assert_profile_active("user-d")
        self.assertEqual(ctx.exception.status_code, 503)


    def test_dev_fallback_flag_is_ignored_on_a_production_host(self):
        """A stray ADMIN_DEV_FALLBACK on a deployed host must not turn a failed status lookup into a pass."""
        fake = MagicMock(is_closed=False)
        fake.get.side_effect = RuntimeError("network down")
        for marker in ({"INFERXE_ENV": "production"}, {"APP_ENV": "staging"}, {"NODE_ENV": "production"}):
            auth._ACTIVE_PROFILE_CACHE.clear()
            env = {"ADMIN_DEV_FALLBACK": "true", "INFERXE_ENV": "", "APP_ENV": "", "NODE_ENV": "", **marker}
            with patch.dict("os.environ", env), patch("httpx2.Client", return_value=fake):
                with self.assertRaises(HTTPException) as ctx:
                    auth.assert_profile_active("user-e")
            self.assertEqual(ctx.exception.status_code, 503, marker)

    def test_dev_fallback_still_works_locally(self):
        fake = MagicMock(is_closed=False)
        fake.get.side_effect = RuntimeError("network down")
        env = {"ADMIN_DEV_FALLBACK": "true", "INFERXE_ENV": "", "APP_ENV": "", "NODE_ENV": "development"}
        with patch.dict("os.environ", env), patch("httpx2.Client", return_value=fake):
            auth.assert_profile_active("user-f")  # no exception: local development keeps working without Supabase


if __name__ == "__main__":
    unittest.main()
