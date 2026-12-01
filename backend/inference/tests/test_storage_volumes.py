"""
test_storage_volumes.py
========================
Automated test suite for Inferxe Persistent Storage (Phase 1):
- Repository PostgREST requests, constraints, and error handling
- MockStorageProvider operations and mock data labeling (source: mock)
- StorageService lifecycle validation, capacity boundaries, and conflict guards
- Customer ownership and tenant isolation
- FastAPI HTTP API endpoints (/api/v1/storage/volumes)
"""

import asyncio
import base64
import json
import os
import sys
import time
import unittest
import unittest.mock
import uuid
from pathlib import Path

os.environ["INFERXE_TEST_MODE"] = "1"
os.environ.setdefault("DATABASE_URL", "sqlite:///:memory:")

BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from fastapi.testclient import TestClient

from inference.main import app
from inference.routes import get_storage_service
from inference.schemas import (
    StorageVolumeCreateRequest,
    StorageVolumeResponse,
    StorageVolumeListResponse,
    StorageVolumeDeleteResponse,
)
from inference.supabase_config import SupabaseSettings
from inference.supabase_storage import (
    ACTIVE_ATTACHMENT_STATUSES,
    StorageConflictError as RepoConflictError,
    StorageNotFoundError as RepoNotFoundError,
    StorageStoreError,
    StorageStoreUnavailableError,
    SupabaseStorageRepository,
    _clean_user_id,
)
from storage.base import (
    BaseStorageProvider,
    StorageProviderError,
    StorageVolumeNotFoundError,
    StorageProviderVolume,
)
from storage.mock_provider import MockStorageProvider
from storage.service import (
    StorageConflictError,
    StorageNotFoundError,
    StorageService,
    StorageValidationError,
    StorageServiceUnavailableError,
    get_default_storage_provider,
)


def _make_test_jwt(sub: str) -> str:
    """Generate a test-mode JWT with the given subject sub."""
    enc = lambda d: base64.urlsafe_b64encode(json.dumps(d).encode()).decode().rstrip("=")  # noqa: E731
    header = enc({"alg": "RS256", "typ": "JWT"})
    payload = enc({
        "sub": sub,
        "email": f"{sub}@example.com",
        "name": sub.capitalize(),
        "token_use": "id",
        "exp": int(time.time()) + 3600,
    })
    return f"{header}.{payload}.testsig"


ACTIVE = tuple(ACTIVE_ATTACHMENT_STATUSES.split(","))


class InMemoryStorageRepo:
    """In-memory stand-in for SupabaseStorageRepository for fast, isolated service tests."""

    def __init__(self):
        self.volumes = {}
        self.attachments = {}

    def create_volume(self, row):
        user_id = row["user_id"]
        name = row["name"]
        if any(v["user_id"] == user_id and v["name"] == name for v in self.volumes.values()):
            raise RepoConflictError("Volume name already exists for user.")
        stored = {
            "created_at": "2026-11-30T12:00:00+00:00",
            "updated_at": "2026-11-30T12:00:00+00:00",
            "used_bytes": 0,
            **row,
        }
        self.volumes[row["id"]] = stored
        return dict(stored)

    def get_volume(self, user_id, volume_id):
        vol = self.volumes.get(str(volume_id))
        return dict(vol) if vol and vol["user_id"] == user_id else None

    def get_volume_by_name(self, user_id, name):
        for v in self.volumes.values():
            if v["user_id"] == user_id and v["name"] == name:
                return dict(v)
        return None

    def list_volumes(self, user_id, status=None):
        out = []
        for v in self.volumes.values():
            if v["user_id"] == user_id:
                if status is None or v.get("status") == status:
                    out.append(dict(v))
        return sorted(out, key=lambda x: x.get("created_at", ""), reverse=True)

    def update_volume(self, user_id, volume_id, fields):
        vol = self.volumes.get(str(volume_id))
        if not vol or vol["user_id"] != user_id:
            return None
        vol.update(fields)
        return dict(vol)

    def delete_volume(self, user_id, volume_id):
        """Mirrors migration 013: guard trigger (409) for active attachments, ON DELETE SET NULL for history."""
        vol = self.volumes.get(str(volume_id))
        if not vol or vol["user_id"] != user_id:
            return False
        if self.get_active_attachments_for_volume(user_id, volume_id):
            raise RepoConflictError("23503 storage volume has active attachments")
        for a in self.attachments.values():
            if a["volume_id"] == str(volume_id):
                a["volume_id"] = None
        del self.volumes[str(volume_id)]
        return True

    def create_attachment(self, row):
        stored = {
            "attached_at": "2026-11-30T12:00:00+00:00",
            "detached_at": None,
            "error_message": None,
            **row,
        }
        self.attachments[row["id"]] = stored
        return dict(stored)

    def get_active_attachments_for_volume(self, user_id, volume_id):
        out = []
        for a in self.attachments.values():
            if a["volume_id"] == str(volume_id) and a["user_id"] == user_id and a["status"] in ACTIVE:
                out.append(dict(a))
        return out


class TestMockStorageProvider(unittest.TestCase):
    """Verify MockStorageProvider conforms to BaseStorageProvider contract and rules."""

    def setUp(self):
        self.provider = MockStorageProvider()

    def test_create_and_get_volume(self):
        async def _run():
            vol_id = str(uuid.uuid4())
            vol = await self.provider.create_volume(
                volume_id=vol_id,
                user_id="usr_alice",
                name="dataset-cache",
                capacity_gb=50,
                region="in-south-1",
            )
            self.assertIsInstance(vol, StorageProviderVolume)
            self.assertTrue(vol.provider_volume_ref.startswith("vol-mock-"))
            self.assertEqual(vol.name, "dataset-cache")
            self.assertEqual(vol.capacity_gb, 50)
            self.assertEqual(vol.metadata.get("source"), "mock")  # Rule: strict metric integrity

            fetched = await self.provider.get_volume(vol.provider_volume_ref)
            self.assertIsNotNone(fetched)
            self.assertEqual(fetched.volume_id, vol_id)

        asyncio.run(_run())

    def test_delete_volume(self):
        async def _run():
            vol = await self.provider.create_volume(
                volume_id=str(uuid.uuid4()),
                user_id="usr_alice",
                name="temp-vol",
                capacity_gb=10,
            )
            self.assertTrue(await self.provider.delete_volume(vol.provider_volume_ref))
            self.assertIsNone(await self.provider.get_volume(vol.provider_volume_ref))
            self.assertFalse(await self.provider.delete_volume("nonexistent-ref"))

        asyncio.run(_run())


class TestStorageService(unittest.TestCase):
    """Verify business logic, validation, lifecycle, and customer isolation in StorageService."""

    def setUp(self):
        self.repo = InMemoryStorageRepo()
        self.provider = MockStorageProvider()
        self.service = StorageService(repository=self.repo, provider=self.provider)

    def test_create_volume_success(self):
        async def _run():
            res = await self.service.create_volume(
                user_id="cust_alice",
                name="training-checkpoints",
                capacity_gb=100,
                description="Llama-3 checkpoints",
                region="in-south-1",
            )
            self.assertEqual(res["name"], "training-checkpoints")
            self.assertEqual(res["capacity_gb"], 100)
            self.assertEqual(res["user_id"], "cust_alice")
            self.assertEqual(res["status"], "available")
            self.assertTrue(res["provider_volume_ref"].startswith("vol-mock-"))

        asyncio.run(_run())

    def test_create_volume_validation_errors(self):
        async def _run():
            # Blank name
            with self.assertRaises(StorageValidationError):
                await self.service.create_volume(user_id="cust_alice", name="", capacity_gb=50)

            # Invalid characters
            with self.assertRaises(StorageValidationError):
                await self.service.create_volume(user_id="cust_alice", name="bad name with spaces!", capacity_gb=50)

            # Capacity too small (<1)
            with self.assertRaises(StorageValidationError):
                await self.service.create_volume(user_id="cust_alice", name="test-vol", capacity_gb=0)

            # Capacity too large (>10240)
            with self.assertRaises(StorageValidationError):
                await self.service.create_volume(user_id="cust_alice", name="test-vol", capacity_gb=20000)

        asyncio.run(_run())

    def test_duplicate_name_conflict_per_customer(self):
        async def _run():
            await self.service.create_volume(user_id="cust_alice", name="my-data", capacity_gb=50)

            # Same customer cannot create duplicate name
            with self.assertRaises(StorageConflictError):
                await self.service.create_volume(user_id="cust_alice", name="my-data", capacity_gb=100)

            # Different customer CAN use the same name (tenant isolation)
            other_vol = await self.service.create_volume(user_id="cust_bob", name="my-data", capacity_gb=25)
            self.assertEqual(other_vol["user_id"], "cust_bob")

        asyncio.run(_run())

    def test_customer_isolation_on_get_and_list(self):
        async def _run():
            v1 = await self.service.create_volume(user_id="cust_alice", name="alice-vol", capacity_gb=10)
            v2 = await self.service.create_volume(user_id="cust_bob", name="bob-vol", capacity_gb=20)

            # Alice sees only alice-vol
            alice_vols = await self.service.list_volumes("cust_alice")
            self.assertEqual(len(alice_vols), 1)
            self.assertEqual(alice_vols[0]["id"], v1["id"])

            # Bob sees only bob-vol
            bob_vols = await self.service.list_volumes("cust_bob")
            self.assertEqual(len(bob_vols), 1)
            self.assertEqual(bob_vols[0]["id"], v2["id"])

            # Alice cannot fetch Bob's volume
            with self.assertRaises(StorageNotFoundError):
                await self.service.get_volume("cust_alice", v2["id"])

        asyncio.run(_run())

    def test_delete_volume_unattached_success(self):
        async def _run():
            vol = await self.service.create_volume(user_id="cust_alice", name="delete-me", capacity_gb=10)
            self.assertTrue(await self.service.delete_volume("cust_alice", vol["id"]))

            # Subsequent fetch raises 404
            with self.assertRaises(StorageNotFoundError):
                await self.service.get_volume("cust_alice", vol["id"])

        asyncio.run(_run())

    def test_delete_volume_attached_conflict(self):
        async def _run():
            vol = await self.service.create_volume(user_id="cust_alice", name="attached-vol", capacity_gb=50)

            # Simulate active attachment
            self.repo.create_attachment({
                "id": str(uuid.uuid4()),
                "volume_id": vol["id"],
                "deployment_id": str(uuid.uuid4()),
                "user_id": "cust_alice",
                "mount_path": "/mnt/storage",
                "access_mode": "ReadWriteOnce",
                "status": "attached",
            })

            # Deleting an attached volume must raise 409 Conflict
            with self.assertRaises(StorageConflictError):
                await self.service.delete_volume("cust_alice", vol["id"])
            # ...and neither provider storage nor the volume status is touched
            self.assertIsNotNone(await self.provider.get_volume(vol["provider_volume_ref"]))
            self.assertEqual(self.repo.volumes[vol["id"]]["status"], "available")

        asyncio.run(_run())

    def _attach(self, volume_id, status, user_id="cust_alice"):
        att_id = str(uuid.uuid4())
        self.repo.create_attachment({
            "id": att_id, "volume_id": volume_id, "deployment_id": str(uuid.uuid4()), "user_id": user_id,
            "mount_path": "/mnt/storage", "access_mode": "ReadWriteOnce", "status": status,
        })
        return att_id

    def test_every_active_attachment_status_blocks_delete(self):
        async def _run():
            for i, status in enumerate(("attaching", "attached", "detaching")):
                vol = await self.service.create_volume(user_id="cust_alice", name=f"busy-{i}", capacity_gb=10)
                self._attach(vol["id"], status)
                with self.assertRaises(StorageConflictError, msg=status):
                    await self.service.delete_volume("cust_alice", vol["id"])
                self.assertIn(vol["id"], self.repo.volumes)

        asyncio.run(_run())

    def test_finished_attachments_do_not_block_delete_and_history_is_kept(self):
        async def _run():
            vol = await self.service.create_volume(user_id="cust_alice", name="was-mounted", capacity_gb=10)
            detached = self._attach(vol["id"], "detached")
            failed = self._attach(vol["id"], "failed")

            self.assertTrue(await self.service.delete_volume("cust_alice", vol["id"]))
            self.assertNotIn(vol["id"], self.repo.volumes)
            self.assertIsNone(await self.provider.get_volume(vol["provider_volume_ref"]))
            # history rows survive, unlinked from the deleted volume
            for att_id in (detached, failed):
                self.assertIn(att_id, self.repo.attachments)
                self.assertIsNone(self.repo.attachments[att_id]["volume_id"])

        asyncio.run(_run())

    def test_provider_delete_failure_is_recoverable(self):
        async def _run():
            vol = await self.service.create_volume(user_id="cust_alice", name="flaky", capacity_gb=10)
            real_delete = self.provider.delete_volume

            async def outage(ref):
                raise StorageProviderError("provider down")

            self.provider.delete_volume = outage
            with self.assertRaises(StorageServiceUnavailableError):
                await self.service.delete_volume("cust_alice", vol["id"])
            # Row kept as a 'deleting' tombstone, physical data untouched
            self.assertEqual(self.repo.volumes[vol["id"]]["status"], "deleting")
            self.assertIsNotNone(await self.provider.get_volume(vol["provider_volume_ref"]))

            # Retry after the outage completes the deletion
            self.provider.delete_volume = real_delete
            self.assertTrue(await self.service.delete_volume("cust_alice", vol["id"]))
            self.assertNotIn(vol["id"], self.repo.volumes)
            self.assertIsNone(await self.provider.get_volume(vol["provider_volume_ref"]))

        asyncio.run(_run())

    def test_retry_when_provider_data_already_gone(self):
        async def _run():
            vol = await self.service.create_volume(user_id="cust_alice", name="half-done", capacity_gb=10)
            # Simulate a crash after step 2: data gone, row still 'deleting'
            self.repo.volumes[vol["id"]]["status"] = "deleting"
            await self.provider.delete_volume(vol["provider_volume_ref"])

            async def not_found(ref):
                raise StorageVolumeNotFoundError("gone")

            self.provider.delete_volume = not_found
            self.assertTrue(await self.service.delete_volume("cust_alice", vol["id"]))
            self.assertNotIn(vol["id"], self.repo.volumes)

        asyncio.run(_run())

    def test_attachment_race_maps_db_guard_to_conflict(self):
        async def _run():
            vol = await self.service.create_volume(user_id="cust_alice", name="raced", capacity_gb=10)
            self._attach(vol["id"], "attached")
            active = self.repo.get_active_attachments_for_volume("cust_alice", vol["id"])
            # 1st call (service ownership check) sees none; 2nd (fake DB guard trigger) sees the new attachment
            with unittest.mock.patch.object(self.repo, "get_active_attachments_for_volume", side_effect=[[], active]):
                with self.assertRaises(StorageConflictError):
                    await self.service.delete_volume("cust_alice", vol["id"])
            self.assertEqual(self.repo.volumes[vol["id"]]["status"], "deleting")

        asyncio.run(_run())

    def test_create_rollback_failure_does_not_mask_db_error(self):
        async def _run():
            def db_down(row):
                raise StorageStoreUnavailableError("db down")

            async def provider_down(ref):
                raise StorageProviderError("provider down too")

            self.repo.create_volume = db_down
            self.provider.delete_volume = provider_down
            with self.assertLogs("inferxe.storage_service", level="ERROR") as logs:
                with self.assertRaises(StorageServiceUnavailableError):
                    await self.service.create_volume(user_id="cust_alice", name="orphan", capacity_gb=10)
            self.assertIn("ORPHANED", logs.output[0])

        asyncio.run(_run())

    def test_list_status_filter_validation(self):
        async def _run():
            await self.service.create_volume(user_id="cust_alice", name="v1", capacity_gb=10)
            self.assertEqual(len(await self.service.list_volumes("cust_alice", status="available")), 1)
            self.assertEqual(len(await self.service.list_volumes("cust_alice", status="deleting")), 0)
            for bad in ("bogus", "", "available,deleting", "AVAILABLE"):
                with self.assertRaises(StorageValidationError, msg=bad):
                    await self.service.list_volumes("cust_alice", status=bad)

        asyncio.run(_run())

    def test_cross_customer_delete_is_404_and_keeps_volume(self):
        async def _run():
            vol = await self.service.create_volume(user_id="cust_alice", name="alice-only", capacity_gb=10)
            with self.assertRaises(StorageNotFoundError):
                await self.service.delete_volume("cust_bob", vol["id"])
            self.assertEqual((await self.service.get_volume("cust_alice", vol["id"]))["id"], vol["id"])

        asyncio.run(_run())


class TestDefaultStorageProvider(unittest.TestCase):
    """The mock provider must never back production storage."""

    def _provider_with_env(self, **env):
        keys = ("INFERXE_STORAGE_PROVIDER", "INFERXE_ENV", "APP_ENV", "NODE_ENV")
        with unittest.mock.patch.dict(os.environ, {k: "" for k in keys}):
            os.environ.update(env)
            return get_default_storage_provider()

    def test_unconfigured_fails_closed(self):
        with self.assertRaises(StorageServiceUnavailableError):
            self._provider_with_env()

    def test_mock_refused_in_production(self):
        for marker in ("INFERXE_ENV", "APP_ENV", "NODE_ENV"):
            with self.assertRaises(StorageServiceUnavailableError):
                self._provider_with_env(INFERXE_STORAGE_PROVIDER="mock", **{marker: "production"})

    def test_mock_allowed_on_explicit_local_opt_in(self):
        self.assertIsInstance(self._provider_with_env(INFERXE_STORAGE_PROVIDER="mock"), MockStorageProvider)

    def test_api_returns_503_when_unconfigured(self):
        with unittest.mock.patch.dict(os.environ, {"INFERXE_STORAGE_PROVIDER": ""}):
            res = TestClient(app).get(
                "/api/v1/storage/volumes",
                headers={"Authorization": f"Bearer {_make_test_jwt('alice')}"},
            )
        self.assertEqual(res.status_code, 503, res.text)


class TestSupabaseStorageRepository(unittest.TestCase):
    """Verify PostgREST HTTP transport logic and query construction."""

    def setUp(self):
        self.calls = []
        self.response = (200, {}, b"[]")
        settings = SupabaseSettings(url="https://test.supabase.co", service_role_key="sb_secret_test")

        def transport(method, url, headers, body, timeout):
            self.calls.append((method, url, body))
            if isinstance(self.response, Exception):
                raise self.response
            return self.response

        self.repo = SupabaseStorageRepository(settings=settings, transport=transport)

    def test_tenant_isolation_guard(self):
        with self.assertRaises(StorageStoreError):
            _clean_user_id("")
        with self.assertRaises(StorageStoreError):
            _clean_user_id("user\ninjection")

    def test_create_volume_request(self):
        vol_id = str(uuid.uuid4())
        ret_row = {
            "id": vol_id, "user_id": "cust_1", "name": "vol1", "capacity_gb": 10,
            "status": "available", "storage_type": "juicefs_r2", "region": "in-south-1",
            "used_bytes": 0, "provider_volume_ref": "ref1", "metadata": {},
            "created_at": "2026-11-30T12:00:00Z", "updated_at": "2026-11-30T12:00:00Z",
        }
        self.response = (201, {}, json.dumps([ret_row]).encode())

        created = self.repo.create_volume(ret_row)
        self.assertEqual(created["id"], vol_id)
        method, url, body = self.calls[0]
        self.assertEqual(method, "POST")
        self.assertIn("/rest/v1/storage_volumes", url)
        self.assertIn("select=", url)

    def test_conflict_error_mapping(self):
        # 409 or 23505 duplicate key
        self.response = (409, {}, b'{"code": "23505", "message": "duplicate key value"}')
        with self.assertRaises(RepoConflictError):
            self.repo.create_volume({"id": str(uuid.uuid4()), "user_id": "cust_1", "name": "dup"})


class TestStorageApiEndpoints(unittest.TestCase):
    """End-to-end FastAPI endpoint tests over HTTP client."""

    def setUp(self):
        self.repo = InMemoryStorageRepo()
        self.provider = MockStorageProvider()
        self.service = StorageService(repository=self.repo, provider=self.provider)
        app.dependency_overrides[get_storage_service] = lambda: self.service
        self.client = TestClient(app)
        self.auth_alice = {"Authorization": f"Bearer {_make_test_jwt('alice')}"}
        self.auth_bob = {"Authorization": f"Bearer {_make_test_jwt('bob')}"}

    def tearDown(self):
        app.dependency_overrides.clear()

    def test_unauthenticated_requests_fail_401(self):
        # No token
        res = self.client.post("/api/v1/storage/volumes", json={"name": "v", "capacity_gb": 10})
        self.assertEqual(res.status_code, 401)

        res = self.client.get("/api/v1/storage/volumes")
        self.assertEqual(res.status_code, 401)

    def test_full_crud_volume_lifecycle(self):
        # 1. POST /api/v1/storage/volumes -> 201 Created
        create_res = self.client.post(
            "/api/v1/storage/volumes",
            headers=self.auth_alice,
            json={
                "name": "models-cache",
                "capacity_gb": 100,
                "description": "Pre-downloaded HuggingFace weights",
                "region": "in-south-1",
            },
        )
        self.assertEqual(create_res.status_code, 201, create_res.text)
        created = create_res.json()
        self.assertEqual(created["name"], "models-cache")
        self.assertEqual(created["capacity_gb"], 100)
        self.assertEqual(created["status"], "available")
        self.assertEqual(created["user_id"], "alice")
        vol_id = created["id"]

        # 2. GET /api/v1/storage/volumes -> 200 OK
        list_res = self.client.get("/api/v1/storage/volumes", headers=self.auth_alice)
        self.assertEqual(list_res.status_code, 200)
        list_body = list_res.json()
        self.assertTrue(list_body["success"])
        self.assertEqual(list_body["count"], 1)
        self.assertEqual(list_body["volumes"][0]["id"], vol_id)

        # 3. GET /api/v1/storage/volumes/{volume_id} -> 200 OK
        get_res = self.client.get(f"/api/v1/storage/volumes/{vol_id}", headers=self.auth_alice)
        self.assertEqual(get_res.status_code, 200)
        get_body = get_res.json()
        self.assertEqual(get_body["id"], vol_id)
        self.assertEqual(get_body["active_attachments"], [])

        # 4. Cross-customer isolation: Bob cannot view Alice's volume
        bob_get = self.client.get(f"/api/v1/storage/volumes/{vol_id}", headers=self.auth_bob)
        self.assertEqual(bob_get.status_code, 404)
        self.assertEqual(self.client.delete(f"/api/v1/storage/volumes/{vol_id}", headers=self.auth_bob).status_code, 404)
        self.assertEqual(self.client.get("/api/v1/storage/volumes", headers=self.auth_bob).json()["count"], 0)

        # 5. DELETE /api/v1/storage/volumes/{volume_id} -> 200 OK
        del_res = self.client.delete(f"/api/v1/storage/volumes/{vol_id}", headers=self.auth_alice)
        self.assertEqual(del_res.status_code, 200)
        self.assertTrue(del_res.json()["success"])

        # 6. Subsequent GET -> 404 Not Found
        self.assertEqual(self.client.get(f"/api/v1/storage/volumes/{vol_id}", headers=self.auth_alice).status_code, 404)

    def test_validation_and_conflict_handling(self):
        # Invalid capacity
        res = self.client.post(
            "/api/v1/storage/volumes",
            headers=self.auth_alice,
            json={"name": "test", "capacity_gb": 0},
        )
        self.assertEqual(res.status_code, 422)

        # Create initial volume
        self.client.post(
            "/api/v1/storage/volumes",
            headers=self.auth_alice,
            json={"name": "shared-name", "capacity_gb": 20},
        )

        # Duplicate name -> 409 Conflict
        dup_res = self.client.post(
            "/api/v1/storage/volumes",
            headers=self.auth_alice,
            json={"name": "shared-name", "capacity_gb": 50},
        )
        self.assertEqual(dup_res.status_code, 409)

    def test_status_filter_rejects_unknown_values_with_422(self):
        self.client.post("/api/v1/storage/volumes", headers=self.auth_alice, json={"name": "f1", "capacity_gb": 5})
        ok = self.client.get("/api/v1/storage/volumes?status=available", headers=self.auth_alice)
        self.assertEqual(ok.status_code, 200)
        self.assertEqual(ok.json()["count"], 1)

        for bad in ("bogus", "available,deleting", "eq.available"):
            res = self.client.get("/api/v1/storage/volumes", params={"status": bad}, headers=self.auth_alice)
            self.assertEqual(res.status_code, 422, bad)
            self.assertIn("Unsupported status", res.json()["detail"])


if __name__ == "__main__":
    unittest.main()
