"""Regression tests for profile-active checks and local mock port alignment."""

import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from fastapi import HTTPException
from sqlalchemy import create_engine, text

BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from inference import auth
from inference.supabase_config import SupabaseSettings, get_supabase_settings


class _FakeHttpResponse:
    def __init__(self, status_code: int, payload):
        self.status_code = status_code
        self._payload = payload

    def json(self):
        return self._payload


class AuthProfileActiveTests(unittest.TestCase):
    def setUp(self):
        auth._ACTIVE_PROFILE_CACHE.clear()

    def tearDown(self):
        auth._ACTIVE_PROFILE_CACHE.clear()

    def test_get_supabase_settings_prefers_local_mock_supabase_port(self):
        env = {
            "INFERXE_ENV": "development",
            "INFERXE_DEVELOPMENT_SUPABASE_REF": "aaaabbbbccccdddd0001",
            "INFERXE_PRODUCTION_SUPABASE_HOSTS": "ppppqqqqrrrrssss0002.supabase.co",
            "INFERXE_LOCAL_MOCK_SUPABASE": "1",
            "LOCAL_MOCK_SUPABASE_PORT": "5173",
            "ADMIN_AUTH_PORT": "5174",
            "SUPABASE_URL": "",
        }
        with patch.dict(os.environ, env, clear=False):
            settings = get_supabase_settings(auto_load=False)
        self.assertEqual(settings.url, "http://127.0.0.1:5173")

    def test_assert_profile_active_uses_sqlalchemy_engine_when_postgres_configured(self):
        fake_conn = MagicMock()
        fake_conn.execute.return_value.mappings.return_value.first.return_value = {"status": "active"}
        fake_cm = MagicMock()
        fake_cm.__enter__.return_value = fake_conn
        fake_cm.__exit__.return_value = False
        fake_engine = MagicMock()
        fake_engine.dialect = SimpleNamespace(name="postgresql")
        fake_engine.connect.return_value = fake_cm
        fake_db_mod = SimpleNamespace(LEGACY_SQL_CONFIGURED=True, engine=fake_engine)

        with patch.object(auth, "is_test_mode_enabled", return_value=False), \
             patch.dict(sys.modules, {"inference.database": fake_db_mod}):
            auth.assert_profile_active("user-1")
            # Second call hits _ACTIVE_PROFILE_CACHE without querying the DB again
            auth.assert_profile_active("user-1")

        self.assertEqual(fake_engine.connect.call_count, 1)
        sql_text = str(fake_conn.execute.call_args.args[0])
        self.assertIn("public.profiles", sql_text)

    def test_assert_profile_active_uses_rest_when_pg_fails_and_finds_active_mock_profile(self):
        fake_engine = MagicMock()
        fake_engine.dialect = SimpleNamespace(name="postgresql")
        fake_engine.connect.side_effect = RuntimeError("OperationalError: EMAXCONNSESSION")
        fake_db_mod = SimpleNamespace(LEGACY_SQL_CONFIGURED=True, engine=fake_engine)

        mock_http = MagicMock()
        mock_http.get.return_value = _FakeHttpResponse(200, [{"status": "active"}])

        env = {
            "INFERXE_ENV": "development",
            "INFERXE_DEVELOPMENT_SUPABASE_REF": "aaaabbbbccccdddd0001",
            "INFERXE_PRODUCTION_SUPABASE_HOSTS": "ppppqqqqrrrrssss0002.supabase.co",
            "INFERXE_LOCAL_MOCK_SUPABASE": "1",
            "LOCAL_MOCK_SUPABASE_PORT": "5173",
            "ADMIN_AUTH_PORT": "5174",
        }
        with patch.dict(os.environ, env, clear=False), \
             patch.dict(sys.modules, {"inference.database": fake_db_mod}), \
             patch.object(auth, "is_test_mode_enabled", return_value=False), \
             patch.object(auth, "_get_profile_http_client", return_value=mock_http):
            auth.assert_profile_active("1173fd0a-0081-7066-593c-2b03a8e700d6")

        called_url = mock_http.get.call_args.args[0]
        self.assertEqual(called_url, "http://127.0.0.1:5173/rest/v1/profiles")

    def test_assert_profile_active_returns_503_not_403_when_pg_fails_and_local_mock_is_empty(self):
        fake_engine = MagicMock()
        fake_engine.dialect = SimpleNamespace(name="postgresql")
        fake_engine.connect.side_effect = RuntimeError("OperationalError: EMAXCONNSESSION")
        fake_db_mod = SimpleNamespace(LEGACY_SQL_CONFIGURED=True, engine=fake_engine)

        mock_http = MagicMock()
        mock_http.get.return_value = _FakeHttpResponse(200, [])

        env = {
            "INFERXE_ENV": "development",
            "INFERXE_DEVELOPMENT_SUPABASE_REF": "aaaabbbbccccdddd0001",
            "INFERXE_PRODUCTION_SUPABASE_HOSTS": "ppppqqqqrrrrssss0002.supabase.co",
            "INFERXE_LOCAL_MOCK_SUPABASE": "1",
            "LOCAL_MOCK_SUPABASE_PORT": "5173",
        }
        with patch.dict(os.environ, env, clear=False), \
             patch.dict(sys.modules, {"inference.database": fake_db_mod}), \
             patch.object(auth, "is_test_mode_enabled", return_value=False), \
             patch.object(auth, "_get_profile_http_client", return_value=mock_http):
            with self.assertRaises(HTTPException) as ctx:
                auth.assert_profile_active("user-empty-mock")
        self.assertEqual(ctx.exception.status_code, 503)

    def test_assert_profile_active_returns_403_when_authoritative_store_has_no_profile(self):
        fake_db_mod = SimpleNamespace(LEGACY_SQL_CONFIGURED=False, engine=None)
        mock_http = MagicMock()
        mock_http.get.return_value = _FakeHttpResponse(200, [])

        with patch.dict(sys.modules, {"inference.database": fake_db_mod}), \
             patch.object(auth, "is_test_mode_enabled", return_value=False), \
             patch("backend.notifications.db._resolve_notifications_dsn", return_value=""), \
             patch("inference.supabase_config.get_supabase_settings", return_value=SupabaseSettings("https://example.supabase.co", "sb_secret_test")), \
             patch("inference.supabase_config.is_local_mock_supabase_enabled", return_value=False), \
             patch.object(auth, "_get_profile_http_client", return_value=mock_http):
            with self.assertRaises(HTTPException) as ctx:
                auth.assert_profile_active("missing-user")
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertIn("Finish signing in to the Inferxe console", ctx.exception.detail)

    def test_assert_profile_active_rejects_suspended_profile_immediately(self):
        fake_conn = MagicMock()
        fake_conn.execute.return_value.mappings.return_value.first.return_value = {"status": "suspended"}
        fake_cm = MagicMock()
        fake_cm.__enter__.return_value = fake_conn
        fake_cm.__exit__.return_value = False
        fake_engine = MagicMock()
        fake_engine.dialect = SimpleNamespace(name="postgresql")
        fake_engine.connect.return_value = fake_cm
        fake_db_mod = SimpleNamespace(LEGACY_SQL_CONFIGURED=True, engine=fake_engine)

        with patch.dict(sys.modules, {"inference.database": fake_db_mod}), \
             patch.object(auth, "is_test_mode_enabled", return_value=False):
            with self.assertRaises(HTTPException) as ctx:
                auth.assert_profile_active("suspended-user")
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertIn("not active", ctx.exception.detail)


if __name__ == "__main__":
    unittest.main()
