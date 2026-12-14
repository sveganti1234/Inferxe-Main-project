"""
test_api_key_notifications.py
==============================
Unit and integration tests for customer notifications emitted on API key lifecycle
operations (creation and revocation) in the Python Inference Service.

Covers:
1. Successful API key creation emits a SECURITY_KEY notification for the authenticated customer.
2. The raw secret API key is never exposed in notification title, message, or metadata.
3. API key revocation emits a SECURITY_KEY notification for the authenticated owner.
4. Duplicate revocation attempts (already revoked) emit zero duplicate notifications.
5. Tenant isolation: unauthorized revocation attempts (HTTP 403) emit zero notifications.
6. Fault tolerance: failures in notification insertion do not fail or disrupt API key creation/revocation.
"""

import os
import sys
import json
import base64
import time
import uuid
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

os.environ.setdefault("DATABASE_URL", "sqlite:///:memory:")
os.environ.setdefault("NVIDIA_API_KEY", "nvapi-test-dummy-key-for-unit-testing")
os.environ.setdefault("INFERXE_TEST_MODE", "1")

BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from fastapi.testclient import TestClient  # noqa: E402
from inference.main import app  # noqa: E402
from inference.auth import generate_api_key, hash_api_key  # noqa: E402
from inference.supabase_api_keys import (  # noqa: E402
    SupabaseAPIKeyRecord,
    SupabaseAPIKeyRepository,
    get_api_key_repository,
)
from inference.supabase_notifications import insert_customer_notification_safe  # noqa: E402


def make_cognito_jwt(sub: str) -> str:
    header = base64.urlsafe_b64encode(json.dumps({"alg": "RS256", "typ": "JWT"}).encode()).decode().rstrip("=")
    payload = base64.urlsafe_b64encode(json.dumps({
        "sub": sub,
        "email": f"{sub}@example.com",
        "token_use": "id",
        "exp": int(time.time()) + 3600,
    }).encode()).decode().rstrip("=")
    return f"{header}.{payload}.mock_sig"


class FakeKeyRepo(SupabaseAPIKeyRepository):
    """In-memory key repository mimicking Supabase table operations."""
    def __init__(self):
        self.keys = {}

    def create_api_key(self, *, user_id, name, key_prefix, secret_hash, **kwargs):
        kid = uuid.uuid4()
        rec = SupabaseAPIKeyRecord(
            id=kid,
            user_id=user_id,
            name=name,
            key_prefix=key_prefix,
            secret_hash=secret_hash,
            status="active",
        )
        self.keys[str(kid)] = rec
        return rec

    def revoke_api_key(self, *, key_id, user_id):
        from inference.supabase_api_keys import APIKeyNotFoundError, APIKeyForbiddenError
        rec = self.keys.get(str(key_id))
        if not rec:
            raise APIKeyNotFoundError(f"Key {key_id} not found.")
        if rec.user_id != user_id:
            raise APIKeyForbiddenError("Key belongs to another user.")
        if rec.status == "revoked":
            return rec, True  # already revoked
        rec.status = "revoked"
        return rec, False


class TestApiKeyNotifications(unittest.TestCase):
    def setUp(self):
        self.repo = FakeKeyRepo()
        app.dependency_overrides[get_api_key_repository] = lambda: self.repo
        self.client = TestClient(app)

    def tearDown(self):
        app.dependency_overrides.clear()

    @patch("inference.routes.insert_customer_notification_safe")
    def test_create_api_key_emits_security_key_notification(self, mock_notify):
        user_id = "cust_alice_111"
        token = make_cognito_jwt(user_id)

        resp = self.client.post(
            "/api/v1/api-keys",
            json={"name": "Production Bot Key", "environment": "live"},
            headers={"Authorization": f"Bearer {token}"},
        )
        self.assertEqual(resp.status_code, 201)
        data = resp.json()
        raw_key = data["api_key"]
        key_id = data["id"]

        # Notification was emitted once
        self.assertEqual(mock_notify.call_count, 1)
        call_kwargs = mock_notify.call_args.kwargs

        # Strictly isolated to authenticated user & scoped cleanly to LLM Portal without key prefix exposure
        self.assertEqual(call_kwargs["user_id"], user_id)
        self.assertEqual(call_kwargs["notification_type"], "SECURITY_KEY")
        self.assertEqual(call_kwargs["title"], "API Key Created")
        self.assertEqual(call_kwargs["message"], "Your new API key was successfully created.")
        self.assertEqual(call_kwargs["related_entity_id"], key_id)
        self.assertEqual(call_kwargs["metadata"].get("portal"), "llm")
        self.assertEqual(call_kwargs["metadata"].get("credential_type"), "llm_api_key")
        self.assertNotIn("key_prefix", call_kwargs["metadata"])

        # Security: Raw secret key AND partial prefix are NEVER exposed in title, message, or metadata
        self.assertNotIn(raw_key, call_kwargs["title"])
        self.assertNotIn(raw_key, call_kwargs["message"])
        self.assertNotIn(raw_key, str(call_kwargs["metadata"]))
        self.assertNotIn(data["key_prefix"], call_kwargs["title"])
        self.assertNotIn(data["key_prefix"], call_kwargs["message"])
        self.assertNotIn(data["key_prefix"], str(call_kwargs["metadata"]))

    @patch("inference.routes.insert_customer_notification_safe")
    def test_revoke_api_key_emits_security_key_notification(self, mock_notify):
        user_id = "cust_alice_111"
        token = make_cognito_jwt(user_id)

        # Create key first
        create_resp = self.client.post(
            "/api/v1/api-keys",
            json={"name": "Key To Revoke", "environment": "live"},
            headers={"Authorization": f"Bearer {token}"},
        )
        self.assertEqual(create_resp.status_code, 201)
        key_id = create_resp.json()["id"]

        mock_notify.reset_mock()

        # Revoke key
        del_resp = self.client.delete(
            f"/api/v1/api-keys/{key_id}",
            headers={"Authorization": f"Bearer {token}"},
        )
        self.assertEqual(del_resp.status_code, 200)

        # Revocation notification was emitted
        self.assertEqual(mock_notify.call_count, 1)
        call_kwargs = mock_notify.call_args.kwargs
        self.assertEqual(call_kwargs["user_id"], user_id)
        self.assertEqual(call_kwargs["notification_type"], "SECURITY_KEY")
        self.assertEqual(call_kwargs["title"], "API Key Revoked")
        self.assertEqual(call_kwargs["related_entity_id"], key_id)
        self.assertIn("Key To Revoke", call_kwargs["message"])
        self.assertEqual(call_kwargs["metadata"]["action"], "revoked")
        self.assertEqual(call_kwargs["metadata"]["portal"], "llm")
        self.assertEqual(call_kwargs["metadata"]["credential_type"], "llm_api_key")

    @patch("inference.routes.insert_customer_notification_safe")
    def test_duplicate_revocation_does_not_emit_duplicate_notification(self, mock_notify):
        user_id = "cust_alice_111"
        token = make_cognito_jwt(user_id)

        # Create key
        create_resp = self.client.post(
            "/api/v1/api-keys",
            json={"name": "Key Duplicate Check", "environment": "live"},
            headers={"Authorization": f"Bearer {token}"},
        )
        key_id = create_resp.json()["id"]

        # First revocation
        r1 = self.client.delete(
            f"/api/v1/api-keys/{key_id}",
            headers={"Authorization": f"Bearer {token}"},
        )
        self.assertEqual(r1.status_code, 200)
        self.assertEqual(mock_notify.call_count, 2)  # 1 create + 1 revoke

        # Second revocation (already revoked)
        r2 = self.client.delete(
            f"/api/v1/api-keys/{key_id}",
            headers={"Authorization": f"Bearer {token}"},
        )
        self.assertEqual(r2.status_code, 200)
        self.assertEqual(r2.json()["message"], "API key is already revoked.")

        # Notification count should remain 2 (NO duplicate emitted)
        self.assertEqual(mock_notify.call_count, 2)

    @patch("inference.routes.insert_customer_notification_safe")
    def test_customer_isolation_unauthorized_revocation_emits_no_notification(self, mock_notify):
        token_alice = make_cognito_jwt("cust_alice_owner")
        token_bob = make_cognito_jwt("cust_bob_attacker")

        # Alice creates key
        create_resp = self.client.post(
            "/api/v1/api-keys",
            json={"name": "Alice Private Key", "environment": "live"},
            headers={"Authorization": f"Bearer {token_alice}"},
        )
        key_id = create_resp.json()["id"]
        mock_notify.reset_mock()

        # Bob attempts to revoke Alice's key
        del_resp = self.client.delete(
            f"/api/v1/api-keys/{key_id}",
            headers={"Authorization": f"Bearer {token_bob}"},
        )
        self.assertEqual(del_resp.status_code, 403)

        # No notification sent to either user
        self.assertEqual(mock_notify.call_count, 0)

    @patch("backend.database.supabase_client.get_supabase_client")
    def test_notification_helper_failure_does_not_break_api_key_flow(self, mock_get_client):
        # Configure client to raise network/DB error
        mock_client = MagicMock()
        mock_client.table.side_effect = RuntimeError("Database connection timed out")
        mock_get_client.return_value = mock_client

        user_id = "cust_resilience_test"
        token = make_cognito_jwt(user_id)

        # 1. Key creation succeeds despite notification error
        create_resp = self.client.post(
            "/api/v1/api-keys",
            json={"name": "Resilient Key", "environment": "live"},
            headers={"Authorization": f"Bearer {token}"},
        )
        self.assertEqual(create_resp.status_code, 201)
        key_id = create_resp.json()["id"]
        self.assertTrue(create_resp.json()["api_key"].startswith("inf_live_"))

        # 2. Key revocation succeeds despite notification error
        del_resp = self.client.delete(
            f"/api/v1/api-keys/{key_id}",
            headers={"Authorization": f"Bearer {token}"},
        )
        self.assertEqual(del_resp.status_code, 200)
        self.assertEqual(del_resp.json()["message"], "API key revoked successfully.")

    @patch("inference.routes.insert_customer_notification_safe")
    def test_ssh_key_lifecycle_tags_gpu_portal_metadata(self, mock_notify):
        from inference.supabase_ssh_keys import SupabaseSSHKeyRecord, get_ssh_key_repository

        class FakeSshRepo:
            def __init__(self):
                self.keys = {}

            def create_ssh_key(self, *, user_id, name, raw_public_key):
                kid = uuid.uuid4()
                rec = SupabaseSSHKeyRecord(
                    id=kid,
                    user_id=user_id,
                    name=name,
                    public_key=raw_public_key.strip(),
                    fingerprint="SHA256:testfingerprint123",
                )
                self.keys[str(kid)] = rec
                return rec

            def delete_ssh_key(self, *, user_id, key_id):
                rec = self.keys.get(str(key_id))
                if not rec or rec.user_id != user_id:
                    return False
                del self.keys[str(key_id)]
                return True

        ssh_repo = FakeSshRepo()
        app.dependency_overrides[get_ssh_key_repository] = lambda: ssh_repo
        user_id = "cust_gpu_ssh_1"
        token = make_cognito_jwt(user_id)
        pubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBhR9sGt4h2bNnS7m1y5xq3TQ9c3gJ0wq3c0k8l6vL2s alice@laptop"

        resp_add = self.client.post(
            "/api/v1/ssh-keys",
            json={"name": "GPU Box Key", "public_key": pubkey},
            headers={"Authorization": f"Bearer {token}"},
        )
        self.assertEqual(resp_add.status_code, 201)
        key_id = resp_add.json()["id"]
        add_kwargs = mock_notify.call_args.kwargs
        self.assertEqual(add_kwargs["notification_type"], "SECURITY_KEY")
        self.assertEqual(add_kwargs["title"], "SSH Key Added")
        self.assertEqual(add_kwargs["metadata"]["portal"], "gpu")
        self.assertEqual(add_kwargs["metadata"]["credential_type"], "ssh_key")
        self.assertEqual(add_kwargs["metadata"]["ssh_key_id"], key_id)

        mock_notify.reset_mock()
        resp_del = self.client.delete(
            f"/api/v1/ssh-keys/{key_id}",
            headers={"Authorization": f"Bearer {token}"},
        )
        self.assertEqual(resp_del.status_code, 200)
        del_kwargs = mock_notify.call_args.kwargs
        self.assertEqual(del_kwargs["notification_type"], "SECURITY_KEY")
        self.assertEqual(del_kwargs["title"], "SSH Key Deleted")
        self.assertEqual(del_kwargs["metadata"]["portal"], "gpu")
        self.assertEqual(del_kwargs["metadata"]["credential_type"], "ssh_key")
        self.assertEqual(del_kwargs["metadata"]["ssh_key_id"], key_id)

    def test_insert_helper_strips_key_prefix_and_secrets_from_metadata(self):
        captured = {}
        fake_client = MagicMock()

        def fake_table(_name):
            tbl = MagicMock()

            def fake_insert(payload):
                captured["payload"] = payload
                return tbl

            tbl.insert.side_effect = fake_insert
            tbl.execute.return_value = MagicMock(data=[captured.get("payload", {})])
            return tbl

        fake_client.table.side_effect = fake_table
        with patch("backend.notifications.db._resolve_notifications_dsn", return_value=""), \
                patch("backend.database.supabase_client.get_supabase_client", return_value=fake_client):
            insert_customer_notification_safe(
                user_id="cust-sec-1",
                title="API Key Created",
                message="Your new API key was successfully created.",
                notification_type="SECURITY_KEY",
                metadata={
                    "portal": "llm",
                    "credential_type": "llm_api_key",
                    "key_prefix": "inf_live_secret123",
                    "api_key": "inf_live_secret123_full",
                    "secret": "shh",
                },
            )
        meta_saved = captured["payload"]["metadata"]
        self.assertNotIn("key_prefix", meta_saved)
        self.assertNotIn("api_key", meta_saved)
        self.assertNotIn("secret", meta_saved)
        self.assertNotIn("inf_live_secret123", str(meta_saved))


if __name__ == "__main__":
    unittest.main()
