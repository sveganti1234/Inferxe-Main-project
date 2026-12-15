"""
Tests for portal-specific notification filtering across port 8002 API and NotificationService.
"""

import json
import os
import re
import sqlite3
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

os.environ.setdefault("INFERXE_TEST_MODE", "1")

ROOT_DIR = Path(__file__).resolve().parents[3]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from fastapi.testclient import TestClient  # noqa: E402
from backend.notifications.main import app  # noqa: E402
from backend.notifications import auth as notif_auth  # noqa: E402
from backend.notifications import service as notif_service  # noqa: E402
from backend.notifications.service import (  # noqa: E402
    NotificationService,
    is_notification_visible_for_portal,
    normalize_notification_portal,
)


class _SqliteRowCursor:
    def __init__(self, sqlite_cur: sqlite3.Cursor, as_dict: bool):
        self._cur = sqlite_cur
        self._as_dict = as_dict

    @property
    def rowcount(self) -> int:
        return self._cur.rowcount

    def execute(self, sql: str, params=()):
        # Enforce psycopg2 compatibility: zero bare '%' outside '%s', exact placeholder-to-param match
        self.assert_psycopg2_safe(sql, params)
        q = sql.replace("%s", "?")
        q = q.replace(
            "COUNT(*) FILTER (WHERE is_read = FALSE)",
            "SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END)",
        )
        self._cur.execute(q, params)

    @staticmethod
    def assert_psycopg2_safe(sql: str, params):
        bare_percents = re.findall(r"%(?!s)", sql)
        if bare_percents:
            raise AssertionError(f"Unescaped '%' found in psycopg2 SQL template: {sql}")
        placeholder_count = sql.count("%s")
        if placeholder_count != len(params):
            raise AssertionError(f"Placeholder count {placeholder_count} != param count {len(params)}")
        # Verify Python %-formatting (how psycopg2 renders queries with tuples) succeeds without IndexError
        rendered = sql % tuple(repr(p) for p in params)
        assert rendered

    def fetchone(self):
        row = self._cur.fetchone()
        if row is None:
            return None
        if self._as_dict:
            cols = [d[0] for d in self._cur.description]
            return dict(zip(cols, row))
        return tuple(row)

    def fetchall(self):
        rows = self._cur.fetchall()
        if not self._as_dict:
            return [tuple(r) for r in rows]
        cols = [d[0] for d in self._cur.description]
        return [dict(zip(cols, r)) for r in rows]


class _SqliteConnCtx:
    def __init__(self, sqlite_conn: sqlite3.Connection, autocommit: bool = True):
        self._conn = sqlite_conn
        self._autocommit = autocommit

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        if exc_type is None:
            self._conn.commit()
        else:
            self._conn.rollback()

    def cursor(self, cursor_factory=None):
        return _SqliteRowCursor(self._conn.cursor(), as_dict=cursor_factory is not None)


class TestPortalNotificationFiltering(unittest.TestCase):
    def setUp(self):
        self.conn = sqlite3.connect(":memory:", check_same_thread=False)
        self.conn.execute(
            """
            CREATE TABLE notifications (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                title TEXT NOT NULL,
                message TEXT NOT NULL,
                notification_type TEXT NOT NULL,
                is_read BOOLEAN NOT NULL DEFAULT 0,
                metadata TEXT DEFAULT '{}',
                related_entity_id TEXT,
                created_at TEXT NOT NULL,
                read_at TEXT
            );
            """
        )
        rows = [
            ("n-llm-ok", "cust-1", "Inference Completed", "Done", "LLM_INFERENCE_SUCCESS", 0, "{}", "2026-12-14T10:10:00Z"),
            ("n-llm-fb", "cust-1", "Provider Fallback", "Switched", "LLM_PROVIDER_FALLBACK", 0, "{}", "2026-12-14T10:09:00Z"),
            ("n-llm-quota", "cust-1", "Quota Warning", "80% used", "LLM_QUOTA_WARNING", 0, "{}", "2026-12-14T10:08:00Z"),
            ("n-key", "cust-1", "API Key Created", "Your new API key was successfully created.", "SECURITY_KEY", 0, '{"portal":"llm","credential_type":"llm_api_key","action":"created"}', "2026-12-14T10:07:00Z"),
            ("n-key-rev", "cust-1", "API Key Revoked", "API key revoked.", "SECURITY_KEY", 0, '{"portal":"llm","credential_type":"llm_api_key","action":"revoked"}', "2026-12-14T10:06:45Z"),
            ("n-key-legacy", "cust-1", "API Key Expired", "Legacy expired key", "SECURITY_KEY", 0, '{"key_prefix":"inf_live_old"}', "2026-12-14T10:06:30Z"),
            ("n-ssh", "cust-1", "SSH Key Added", "ssh-ed25519", "SECURITY_KEY", 0, '{"portal":"gpu","credential_type":"ssh_key","fingerprint":"SHA256:abc"}', "2026-12-14T10:06:00Z"),
            ("n-ssh-legacy-del", "cust-1", "SSH Key Deleted", "SSH public key was permanently deleted.", "SECURITY_KEY", 0, '{"key_id":"ssh-legacy-1","action":"deleted"}', "2026-12-14T10:05:30Z"),
            ("n-wal", "cust-1", "Wallet Recharged", "+1000", "WALLET_RECHARGE_SUCCESS", 0, "{}", "2026-12-14T10:05:00Z"),
            ("n-pay", "cust-1", "Payment Successful", "Paid", "PAYMENT_SUCCESS", 0, "{}", "2026-12-14T10:04:00Z"),
            ("n-gpu-dep", "cust-1", "GPU Deployment Running", "H100 ready", "GPU_DEPLOYMENT", 0, '{"gpu_model":"H100"}', "2026-12-14T10:03:00Z"),
            ("n-llm-dep", "cust-1", "Model Deployment Ready", "vLLM up", "GPU_DEPLOYMENT", 0, '{"portal": "llm", "llm_model": "llama-3"}', "2026-12-14T10:02:30Z"),
            ("n-gpu-price", "cust-1", "GPU Price Updated", "Changed", "GPU_PRICE_INCREASE", 0, "{}", "2026-12-14T10:02:00Z"),
            ("n-maint", "cust-1", "Scheduled Maintenance", "Cluster", "MAINTENANCE", 0, "{}", "2026-12-14T10:01:00Z"),
            ("n-other", "cust-2", "Inference Completed", "User 2", "LLM_INFERENCE_SUCCESS", 0, "{}", "2026-12-14T10:11:00Z"),
        ]
        self.conn.executemany(
            "INSERT INTO notifications (id, user_id, title, message, notification_type, is_read, metadata, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            rows,
        )
        self.conn.commit()

    def tearDown(self):
        self.conn.close()

    def test_portal_visibility_rules(self):
        self.assertIsNone(normalize_notification_portal("all"))
        self.assertEqual(normalize_notification_portal("LLM"), "llm")
        self.assertEqual(normalize_notification_portal("gpu"), "gpu")

        # LLM portal includes LLM, API key, wallet/payment, and LLM-tagged model deployments; excludes GPU-only & SSH
        self.assertTrue(is_notification_visible_for_portal({"notification_type": "LLM_RATE_LIMIT"}, "llm"))
        self.assertTrue(is_notification_visible_for_portal({"notification_type": "MODEL_UNAVAILABLE"}, "llm"))
        self.assertTrue(is_notification_visible_for_portal({"notification_type": "PAYMENT_SUCCESS"}, "llm"))
        self.assertTrue(is_notification_visible_for_portal({"notification_type": "WALLET_DEBIT"}, "llm"))
        # Security & access notifications MUST partition strictly between portals (never in both)
        self.assertTrue(is_notification_visible_for_portal({"notification_type": "SECURITY_KEY", "title": "API Key Created", "metadata": {"portal": "llm", "credential_type": "llm_api_key"}}, "llm"))
        self.assertFalse(is_notification_visible_for_portal({"notification_type": "SECURITY_KEY", "title": "API Key Created", "metadata": {"portal": "llm", "credential_type": "llm_api_key"}}, "gpu"))
        self.assertTrue(is_notification_visible_for_portal({"notification_type": "SECURITY_KEY", "title": "API Key Created"}, "llm"))
        self.assertFalse(is_notification_visible_for_portal({"notification_type": "SECURITY_KEY", "title": "API Key Created"}, "gpu"))
        self.assertTrue(is_notification_visible_for_portal({"notification_type": "SECURITY_KEY", "title": "API Key Revoked"}, "llm"))
        self.assertFalse(is_notification_visible_for_portal({"notification_type": "SECURITY_KEY", "title": "API Key Revoked"}, "gpu"))
        self.assertTrue(is_notification_visible_for_portal({"notification_type": "SECURITY_KEY", "title": "API Key Expired", "metadata": {"key_prefix": "inf_live_old"}}, "llm"))
        self.assertFalse(is_notification_visible_for_portal({"notification_type": "SECURITY_KEY", "title": "API Key Expired", "metadata": {"key_prefix": "inf_live_old"}}, "gpu"))

        self.assertTrue(is_notification_visible_for_portal({"notification_type": "GPU_DEPLOYMENT", "metadata": {"portal": "llm"}}, "llm"))

        self.assertFalse(is_notification_visible_for_portal({"notification_type": "GPU_DEPLOYMENT", "metadata": {"gpu_model": "H100"}}, "llm"))
        self.assertFalse(is_notification_visible_for_portal({"notification_type": "GPU_DEPLOYMENT_FAILED"}, "llm"))
        self.assertFalse(is_notification_visible_for_portal({"notification_type": "GPU_PRICE_INCREASE"}, "llm"))
        self.assertFalse(is_notification_visible_for_portal({"notification_type": "MAINTENANCE"}, "llm"))
        self.assertFalse(is_notification_visible_for_portal({"notification_type": "SECURITY_KEY", "title": "SSH Key Added", "metadata": {"portal": "gpu", "credential_type": "ssh_key", "fingerprint": "abc"}}, "llm"))
        self.assertFalse(is_notification_visible_for_portal({"notification_type": "SECURITY_KEY", "title": "SSH Key Deleted", "metadata": {"key_id": "k1", "action": "deleted"}}, "llm"))
        self.assertFalse(is_notification_visible_for_portal({"notification_type": "SECURITY_KEY", "title": "Account Security Notice"}, "llm"))

        # GPU portal keeps all GPU, wallet, payment, maintenance & SSH key items; hides LLM_* & API keys
        self.assertTrue(is_notification_visible_for_portal({"notification_type": "GPU_DEPLOYMENT"}, "gpu"))
        self.assertTrue(is_notification_visible_for_portal({"notification_type": "MAINTENANCE"}, "gpu"))
        self.assertTrue(is_notification_visible_for_portal({"notification_type": "WALLET_RECHARGE_SUCCESS"}, "gpu"))
        self.assertTrue(is_notification_visible_for_portal({"notification_type": "SECURITY_KEY", "title": "SSH Key Added", "metadata": {"portal": "gpu", "credential_type": "ssh_key"}}, "gpu"))
        self.assertTrue(is_notification_visible_for_portal({"notification_type": "SECURITY_KEY", "title": "SSH Key Deleted", "metadata": {"key_id": "k1", "action": "deleted"}}, "gpu"))
        self.assertFalse(is_notification_visible_for_portal({"notification_type": "LLM_INFERENCE_SUCCESS"}, "gpu"))

    def test_sql_portal_filtering_unread_counts_and_scoped_mark_all(self):
        def fake_db(autocommit=True):
            return _SqliteConnCtx(self.conn, autocommit=autocommit)

        with patch.object(notif_service, "DBConnection", side_effect=fake_db):
            llm_feed = NotificationService.get_notifications("cust-1", portal="llm")
            llm_ids = {i["id"] for i in llm_feed["items"]}
            self.assertEqual(
                llm_ids,
                {"n-llm-ok", "n-llm-fb", "n-llm-quota", "n-key", "n-key-rev", "n-key-legacy", "n-wal", "n-pay", "n-llm-dep"},
            )
            self.assertEqual(llm_feed["total"], 9)
            self.assertEqual(llm_feed["unread_count"], 9)
            self.assertEqual(NotificationService.get_unread_count("cust-1", portal="llm"), 9)

            gpu_feed = NotificationService.get_notifications("cust-1", portal="gpu")
            gpu_ids = {i["id"] for i in gpu_feed["items"]}
            self.assertEqual(
                gpu_ids,
                {"n-ssh", "n-ssh-legacy-del", "n-wal", "n-pay", "n-gpu-dep", "n-gpu-price", "n-maint"},
            )
            self.assertNotIn("n-key", gpu_ids)
            self.assertNotIn("n-key-rev", gpu_ids)
            self.assertNotIn("n-key-legacy", gpu_ids)
            self.assertEqual(NotificationService.get_unread_count("cust-1", portal="gpu"), 7)

            # Marking all read inside LLM portal only marks LLM-visible rows, leaving GPU-only & SSH rows unread!
            updated = NotificationService.mark_all_as_read("cust-1", portal="llm")
            self.assertEqual(updated, 9)
            self.assertEqual(NotificationService.get_unread_count("cust-1", portal="llm"), 0)
            self.assertEqual(NotificationService.get_unread_count("cust-1", portal="gpu"), 5)

            remaining_unread = self.conn.execute(
                "SELECT id FROM notifications WHERE user_id = 'cust-1' AND is_read = 0"
            ).fetchall()
            self.assertEqual({r[0] for r in remaining_unread}, {"n-ssh", "n-ssh-legacy-del", "n-gpu-dep", "n-gpu-price", "n-maint"})
            # User 2 untouched
            self.assertEqual(NotificationService.get_unread_count("cust-2", portal="llm"), 1)

    def test_mark_all_gpu_leaves_llm_api_keys_unread(self):
        def fake_db(autocommit=True):
            return _SqliteConnCtx(self.conn, autocommit=autocommit)

        with patch.object(notif_service, "DBConnection", side_effect=fake_db):
            updated_gpu = NotificationService.mark_all_as_read("cust-1", portal="gpu")
            self.assertEqual(updated_gpu, 7)
            self.assertEqual(NotificationService.get_unread_count("cust-1", portal="gpu"), 0)
            self.assertEqual(NotificationService.get_unread_count("cust-1", portal="llm"), 7)

    def test_router_passes_portal_scope_cleanly_over_http(self):
        client = TestClient(app)
        user = notif_auth.AuthenticatedUser(user_id="cust-1", email="c1@example.com", roles=["customer"], claims={"sub": "cust-1"})

        def fake_db(autocommit=True):
            return _SqliteConnCtx(self.conn, autocommit=autocommit)

        app.dependency_overrides[notif_auth.get_current_user] = lambda: user
        try:
            with patch.object(notif_service, "DBConnection", side_effect=fake_db):
                r_llm = client.get("/api/notifications?portal=llm")
                self.assertEqual(r_llm.status_code, 200)
                self.assertEqual(r_llm.json()["unread_count"], 9)
                self.assertNotIn("n-gpu-dep", {i["id"] for i in r_llm.json()["items"]})
                self.assertNotIn("n-ssh", {i["id"] for i in r_llm.json()["items"]})

                r_gpu = client.get("/api/notifications?portal=gpu")
                self.assertEqual(r_gpu.status_code, 200)
                self.assertEqual(r_gpu.json()["unread_count"], 7)
                gpu_http_ids = {i["id"] for i in r_gpu.json()["items"]}
                self.assertIn("n-ssh", gpu_http_ids)
                self.assertNotIn("n-key", gpu_http_ids)
                self.assertNotIn("n-key-legacy", gpu_http_ids)

                r_cnt = client.get("/api/notifications/unread-count?portal=llm")
                self.assertEqual(r_cnt.status_code, 200)
                self.assertEqual(r_cnt.json()["unread_count"], 9)

                r_read = client.patch("/api/notifications/read-all?portal=llm")
                self.assertEqual(r_read.status_code, 200)
                self.assertEqual(r_read.json()["updated_count"], 9)

                r_gpu_cnt = client.get("/api/notifications/unread-count?portal=gpu")
                self.assertEqual(r_gpu_cnt.status_code, 200)
                self.assertEqual(r_gpu_cnt.json()["unread_count"], 5)

                r_bad = client.get("/api/notifications?portal=unknown")
                self.assertEqual(r_bad.status_code, 422)
        finally:
            app.dependency_overrides.pop(notif_auth.get_current_user, None)
