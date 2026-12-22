"""
Phase 1 verification tests for:
1. Authenticated customer profile synchronization to PostgreSQL (`POST /api/profiles/sync`).
2. Internal service notification persistence (`POST /api/notifications/internal`) with HMAC auth & FK check.
3. Inference notification helper PostgreSQL path (`backend.inference.supabase_notifications._insert_via_postgres`).
"""

import hashlib
import hmac
import logging
import os
import sys
import time
import unittest
from pathlib import Path
from unittest.mock import patch

os.environ.setdefault("INFERXE_TEST_MODE", "1")

ROOT_DIR = Path(__file__).resolve().parents[3]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from fastapi.testclient import TestClient  # noqa: E402
from backend.notifications.main import app  # noqa: E402
from backend.notifications import service as notif_service  # noqa: E402
from backend.notifications.auth import AuthenticatedUser  # noqa: E402
from backend.inference import supabase_notifications as inf_notif  # noqa: E402


def _make_internal_headers(secret: str, ts: int | None = None) -> dict[str, str]:
    ts_val = str(int(time.time()) if ts is None else ts)
    sig = hmac.new(
        secret.encode("utf-8"),
        f"{ts_val}:inferxe-internal-notifications".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return {
        "X-Internal-Timestamp": ts_val,
        "X-Internal-Signature": sig,
    }


# 8001 writes through its SQLAlchemy engine's pool (never the notifications pool): a pooled connection
# whose driver_connection is the fake psycopg2 connection.
def _engine_over(conn):
    pooled = type("Pooled", (), {"driver_connection": conn, "close": lambda self: None})()
    return type("Engine", (), {"raw_connection": lambda self: pooled})()


class TestPhase1RoutingAndProfileSync(unittest.TestCase):
    def test_sync_customer_profile_endpoint_creates_and_updates_profile(self):
        client = TestClient(app)
        fake_user = AuthenticatedUser(
            user_id="cognito-sub-phase1",
            email="phase1.customer@example.com",
            roles=["customer"],
            claims={
                "sub": "cognito-sub-phase1",
                "email": "phase1.customer@example.com",
                "token_use": "id",
                "name": "Phase One",
            },
        )
        with patch("backend.notifications.auth.verify_cognito_jwt", return_value=fake_user), \
                patch.object(
                    notif_service.NotificationService,
                    "sync_customer_profile",
                    return_value={
                        "id": "cognito-sub-phase1",
                        "user_id": "cognito-sub-phase1",
                        "email": "phase1.customer@example.com",
                        "full_name": "Phase One",
                        "role": "customer",
                        "status": "active",
                    },
                ) as mock_sync:
            resp = client.post(
                "/api/profiles/sync",
                json={"organization": "Automatrix"},
                headers={"Authorization": "Bearer fake-id-token"},
            )
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["profile"]["user_id"], "cognito-sub-phase1")
        mock_sync.assert_called_once()
        self.assertEqual(mock_sync.call_args.kwargs["organization"], "Automatrix")

    def test_internal_notification_requires_valid_hmac_signature(self):
        client = TestClient(app)
        with patch.dict(os.environ, {"ADMIN_SESSION_SECRET": "phase1-test-internal-secret-32chars!"}):
            r_missing = client.post(
                "/api/notifications/internal",
                json={"user_id": "u1", "title": "T", "message": "M"},
            )
            self.assertEqual(r_missing.status_code, 401)

            r_bad = client.post(
                "/api/notifications/internal",
                json={"user_id": "u1", "title": "T", "message": "M"},
                headers={
                    "X-Internal-Timestamp": str(int(time.time())),
                    "X-Internal-Signature": "deadbeef",
                },
            )
            self.assertEqual(r_bad.status_code, 403)

    def test_internal_notification_refuses_missing_profile_without_bypassing_fk(self):
        secret = "phase1-test-internal-secret-32chars!"
        client = TestClient(app)

        class _FakeCursor:
            def execute(self, sql, params=None):
                pass

            def fetchone(self):
                return None

        class _FakeConn:
            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def cursor(self, **_):
                return _FakeCursor()

            def rollback(self):
                pass

        with patch.dict(os.environ, {"ADMIN_SESSION_SECRET": secret}), \
                patch.object(notif_service, "DBConnection", lambda **_: _FakeConn()):
            resp = client.post(
                "/api/notifications/internal",
                json={"user_id": "missing-user", "title": "Key Created", "message": "Test"},
                headers=_make_internal_headers(secret),
            )
        self.assertEqual(resp.status_code, 404)
        self.assertIn("missing-user", resp.json()["detail"])

    def test_inference_helper_postgres_checks_profile_and_logs_fk_absence(self):
        class _MissingProfileCursor:
            def __init__(self):
                self.queries = []
                self.connection = type("C", (), {"autocommit": False})()

            def execute(self, sql, params=None):
                self.queries.append((" ".join(sql.split()), params))

            def fetchone(self):
                return None

        class _Conn:
            def __init__(self, cur):
                self._cur = cur
                self.rolled_back = False

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def cursor(self, **_):
                return self._cur

            def rollback(self):
                self.rolled_back = True

        cur = _MissingProfileCursor()
        conn = _Conn(cur)

        with patch.object(inf_notif, "_shared_notifications_engine", return_value=_engine_over(conn)), \
                self.assertLogs("inferxe.notifications.helper", level=logging.ERROR) as cm:
            result = inf_notif.insert_customer_notification_safe(
                user_id="unsynced-user",
                title="API Key Created",
                message="Test message",
                notification_type="SECURITY_KEY",
                related_entity_id="key-1",
            )

        self.assertIsNone(result)
        self.assertTrue(conn.rolled_back)
        self.assertTrue(any("SELECT 1 FROM profiles WHERE user_id = %s" in q[0] for q in cur.queries))
        self.assertFalse(any("INSERT INTO notifications" in q[0] for q in cur.queries))
        self.assertTrue(any("notifications_user_id_fkey" in msg for msg in cm.output))

    def test_inference_helper_postgres_inserts_when_profile_exists(self):
        class _ValidProfileCursor:
            def __init__(self):
                self.queries = []
                self.connection = type("C", (), {"autocommit": False})()

            def execute(self, sql, params=None):
                self.queries.append((" ".join(sql.split()), params))

            def fetchone(self):
                return (1,)

        class _Conn:
            def __init__(self, cur):
                self._cur = cur
                self.committed = False

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def cursor(self, **_):
                return self._cur

            def commit(self):
                self.committed = True

        cur = _ValidProfileCursor()
        conn = _Conn(cur)

        with patch.object(inf_notif, "_shared_notifications_engine", return_value=_engine_over(conn)), \
                patch.object(notif_service.NotificationService, "_create_notification_internal", return_value="notif-uuid-1") as mock_create:
            result = inf_notif.insert_customer_notification_safe(
                user_id="synced-cust-1",
                title="API Key Created",
                message="Key created",
                notification_type="SECURITY_KEY",
                related_entity_id="key-1",
            )

        self.assertTrue(conn.committed)
        self.assertIsNotNone(result)
        self.assertEqual(result["id"], "notif-uuid-1")
        self.assertEqual(result["user_id"], "synced-cust-1")
        mock_create.assert_called_once()


if __name__ == "__main__":
    unittest.main()
