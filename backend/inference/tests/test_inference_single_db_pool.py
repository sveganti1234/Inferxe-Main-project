"""The inference process (8001) uses one database pool: its SQLAlchemy engine. The notifications psycopg2 pool
belongs to the notifications service (8002); opening it here took extra Supavisor Session-mode slots."""

import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from sqlalchemy import create_engine

BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from inference import auth
from inference import supabase_notifications as sn
from inference.supabase_config import SupabaseSettings

DSN = "postgresql://svc:pw@db.example.test:5432/postgres"


def _pool_must_not_open(*_args, **_kwargs):
    raise AssertionError("the notifications psycopg2 pool was opened inside the inference process")


class _Http:
    def __init__(self, rows):
        self.rows = rows

    def get(self, *_args, **_kwargs):
        return SimpleNamespace(status_code=200, json=lambda: self.rows)


class ProfileCheckTests(unittest.TestCase):
    def setUp(self):
        auth._ACTIVE_PROFILE_CACHE.clear()

    def _check(self, rows):
        with patch.dict(sys.modules, {"inference.database": SimpleNamespace(LEGACY_SQL_CONFIGURED=False, engine=None)}), \
             patch.object(auth, "is_test_mode_enabled", return_value=False), \
             patch("backend.notifications.db._resolve_notifications_dsn", return_value=DSN), \
             patch("backend.notifications.db.DBConnection", side_effect=_pool_must_not_open), \
             patch("inference.supabase_config.get_supabase_settings", return_value=SupabaseSettings("https://example.supabase.co", "sb_secret_test")), \
             patch("inference.supabase_config.is_local_mock_supabase_enabled", return_value=False), \
             patch.object(auth, "_get_profile_http_client", return_value=_Http(rows)):
            auth.assert_profile_active("user-1")

    def test_without_an_engine_the_status_comes_from_rest_not_the_notifications_pool(self):
        self._check([{"status": "active"}])  # passes, and the pool was never opened

    def test_a_suspended_profile_is_still_refused(self):
        with self.assertRaises(auth.HTTPException) as ctx:
            self._check([{"status": "suspended"}])
        self.assertEqual(ctx.exception.status_code, 403)


class NotificationFallbackTests(unittest.TestCase):
    def _shared(self, engine, dsn=DSN, legacy=True):
        with patch.dict(sys.modules, {"inference.database": SimpleNamespace(LEGACY_SQL_CONFIGURED=legacy, engine=engine)}), \
             patch("backend.notifications.db._resolve_notifications_dsn", return_value=dsn):
            return sn._shared_notifications_engine()

    def test_the_engine_is_shared_only_when_it_is_the_notifications_database(self):
        same = create_engine("postgresql+psycopg2://svc:pw@db.example.test:5432/postgres")
        self.assertIs(self._shared(same), same)
        self.assertIsNone(self._shared(create_engine("postgresql+psycopg2://svc:pw@other.example.test:5432/postgres")))
        self.assertIsNone(self._shared(create_engine("postgresql+psycopg2://other:pw@db.example.test:5432/postgres")))
        self.assertIsNone(self._shared(same, legacy=False))
        self.assertIsNone(self._shared(same, dsn=""))
        self.assertIsNone(self._shared(create_engine("sqlite:///:memory:")))

    def test_the_postgres_fallback_writes_through_the_engine_pool(self):
        cur = MagicMock()
        cur.fetchone.return_value = {"?column?": 1}
        pooled = MagicMock()
        pooled.driver_connection.cursor.return_value = cur
        engine = MagicMock()
        engine.raw_connection.return_value = pooled
        with patch.object(sn, "_shared_notifications_engine", return_value=engine), \
             patch("backend.notifications.db.DBConnection", side_effect=_pool_must_not_open), \
             patch("backend.notifications.service.NotificationService._create_notification_internal", return_value="n-1"):
            result = sn._insert_via_postgres(user_id="user-1", title="t", message="m", notification_type="SECURITY_KEY",
                                             related_entity_id=None, metadata={})
        self.assertEqual(result["id"], "n-1")
        pooled.driver_connection.commit.assert_called_once()
        pooled.close.assert_called_once()  # returned to the engine pool

    def test_a_failed_write_still_returns_the_connection(self):
        pooled = MagicMock()
        pooled.driver_connection.cursor.return_value.execute.side_effect = RuntimeError("boom")
        engine = MagicMock()
        engine.raw_connection.return_value = pooled
        with patch.object(sn, "_shared_notifications_engine", return_value=engine):
            with self.assertRaises(RuntimeError):
                sn._insert_via_postgres(user_id="user-1", title="t", message="m", notification_type="X",
                                        related_entity_id=None, metadata={})
        pooled.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
