"""
test_volume_sync_api.py
=======================
Persistent Volume Sync P2b HTTP API: authentication (Cognito + scoped inf_ keys, write implies read, fail-closed),
cross-customer isolation (404), all six endpoints, upload-size routing (PUT < 6 MiB <= TUS on
/upload/resumable/sign), and error responses ({"detail", "code"} + Retry-After).
The real VolumeSyncService runs against a scoped in-memory repository and a fake storage provider.
"""

import base64
import json
import os
import sys
import time
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

os.environ["INFERXE_TEST_MODE"] = "1"
BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from fastapi import HTTPException
from fastapi.testclient import TestClient

from inference import auth
from inference.main import app
from inference.routes import get_storage_service
from inference.supabase_api_keys import SupabaseAPIKeyRecord, get_api_key_repository
from inference.supabase_storage import (
    StorageEgressExceededError,
    StorageNotFoundError as RepoNotFoundError,
    StorageQuotaExceededError as RepoQuotaExceededError,
    StorageRateLimitedError as RepoRateLimitedError,
    StorageUploadRejectedError,
    StorageVolumeNotWritableError,
)
from inference.volume_sync_routes import get_volume_sync_service
from inference.volume_throttle import reset_throttles
from storage.mock_provider import MockStorageProvider
from storage.service import StorageService
from storage.supabase_sync_provider import SupabaseSyncStorageProvider
from storage.sync_service import RESUMABLE_THRESHOLD_BYTES, VolumeSyncService

ALICE_VOL, UPLOAD, UPLOAD2 = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())
BASE = "/api/v1/storage/volumes"
FUTURE = (datetime.now(timezone.utc) + timedelta(days=7)).isoformat()
PAST = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()


def cognito(sub):
    enc = lambda d: base64.urlsafe_b64encode(json.dumps(d).encode()).decode().rstrip("=")  # noqa: E731
    token = ".".join([enc({"alg": "RS256", "typ": "JWT"}),
                      enc({"sub": sub, "token_use": "id", "exp": int(time.time()) + 3600}), "testsig"])
    return {"Authorization": f"Bearer {token}"}


class FakeKeyRepo:
    def __init__(self):
        self.by_hash = {}

    def add(self, raw, user="alice", **row):
        self.by_hash[auth.hash_api_key(raw)] = SupabaseAPIKeyRecord.from_row({
            "id": str(uuid.uuid4()), "user_id": user, "name": "k", "key_prefix": raw[:14], "status": "active",
            "secret_hash": auth.hash_api_key(raw), **row})
        return {"Authorization": f"Bearer {raw}"}

    def get_by_secret_hash(self, h):
        return self.by_hash.get(h)

    def update_last_used(self, **_kw):
        pass


class ScopedRepo:
    """In-memory stand-in for SupabaseStorageRepository: every lookup is filtered by the caller's user_id."""

    def __init__(self):
        self.owner = {ALICE_VOL: "alice"}
        self.users_seen = []
        self.pending = {
            UPLOAD: {"id": UPLOAD, "volume_id": ALICE_VOL, "user_id": "alice", "path": "data/new.bin",
                     "object_key": f"alice/{ALICE_VOL}/{UPLOAD}", "size_bytes": 5, "status": "pending"},
            UPLOAD2: {"id": UPLOAD2, "volume_id": ALICE_VOL, "user_id": "alice", "path": "data/other.bin",
                      "object_key": f"alice/{ALICE_VOL}/{UPLOAD2}", "size_bytes": 7, "status": "pending"},
        }
        self.files = [{"path": f"data/f{i:02d}.bin", "size_bytes": i, "sha256": None, "content_type": None,
                       "committed_at": "2026-12-01T00:00:00+00:00"} for i in range(5)]
        self.reserve_error = self.commit_error = self.charge_error = None
        self.listed = None

    def _own(self, user, vol):
        self.users_seen.append(user)
        return self.owner.get(vol) == user

    def get_volume(self, user, vol):
        return {"id": vol, "user_id": user} if self._own(user, vol) else None

    def list_committed_volume_files(self, user, vol, prefix, after, limit):
        self.listed = (user, vol, prefix, after, limit)
        rows = [f for f in self.files if f["path"].startswith(prefix) and (after is None or f["path"] > after)]
        return rows[:limit] if self._own(user, vol) else []

    def reserve_volume_upload(self, user, vol, path, size, sha, ct, ttl, grace, max_obj, budget, max_pending, *,
                              max_per_minute, max_per_hour, customer_max_bytes):
        self.reserve_limits = (max_per_minute, max_per_hour, customer_max_bytes)
        if not self._own(user, vol):
            raise RepoNotFoundError("Storage volume not found.")
        if self.reserve_error:
            raise self.reserve_error
        uid = str(uuid.uuid4())
        return {"id": uid, "volume_id": vol, "user_id": user, "path": path, "size_bytes": size,
                "object_key": f"{user}/{vol}/{uid}", "status": "pending", "expires_at": "2026-12-01T12:00:00+00:00"}

    def get_reservation_retry_after(self, user, per_minute, per_hour):
        return 42

    def abort_volume_upload(self, user, vol, uid):
        row = self.pending.get(uid)
        if row and row["user_id"] == user and row["volume_id"] == vol and row["status"] == "pending":
            row["status"] = "garbage"
            return True
        return False

    def get_volume_file(self, user, vol, uid):
        self.users_seen.append(user)
        row = self.pending.get(uid)
        return dict(row) if row and row["user_id"] == user and row["volume_id"] == vol else None

    def commit_volume_upload(self, user, vol, uid, actual):
        if self.commit_error:
            raise self.commit_error
        row = self.pending[uid]
        return {"file": {**row, "status": "committed", "committed_at": "2026-12-01T00:00:00+00:00"},
                "replaced_object_key": None}

    def charge_volume_download(self, user, vol, paths, customer_limit, total_limit):
        self.charge_limits = (customer_limit, total_limit)
        if not self._own(user, vol):
            raise RepoNotFoundError("Storage volume not found.")
        if self.charge_error:
            raise self.charge_error
        found = [f for f in self.files if f["path"] in paths]
        return {"month": "2026-12-01", "files": [{**f, "id": str(uuid.uuid4()), "object_key": f"{user}/{vol}/x"}
                                                 for f in found],
                "missing": [p for p in paths if p not in {f["path"] for f in found}],
                "charged_bytes": sum(f["size_bytes"] for f in found), "customer_bytes": 1, "total_bytes": 1}

    def list_reapable_volume_garbage(self, limit=500, object_keys=None):
        return []


def fake_provider():
    p = mock.MagicMock(spec=SupabaseSyncStorageProvider)
    p.bucket = "persistent-volumes"
    p.bucket_settings.return_value = {"public": False, "file_size_limit": 50_000_000}
    p.sign_upload_url.side_effect = lambda key: (
        f"https://x.supabase.co/storage/v1/object/upload/sign/persistent-volumes/{key}?token=TOK.{key[-6:]}")
    p.resumable_upload_endpoint.return_value = "https://x.supabase.co/storage/v1/upload/resumable/sign"
    p.object_size.side_effect = lambda key: 5 if key.endswith(UPLOAD) else 7
    p.sign_download_url.side_effect = lambda key, ttl, download_name=None: (
        f"https://x.supabase.co/storage/v1/object/sign/k?token=D&ttl={ttl}&download={download_name}")
    return p


class ApiTestBase(unittest.TestCase):
    def setUp(self):
        reset_throttles()  # per-credential buckets are process-wide (P2c)
        self.repo, self.provider, self.keys = ScopedRepo(), fake_provider(), FakeKeyRepo()
        self.service = VolumeSyncService(repository=self.repo, provider=self.provider, budget_bytes=10**9,
                                         max_file_bytes=50_000_000, max_pending_uploads=3,
                                         reservations_per_minute=5, reservations_per_hour=30,
                                         customer_max_bytes=250_000_000)
        list_repo = mock.MagicMock()
        list_repo.list_volumes.side_effect = lambda user_id, status=None: (
            [{"id": ALICE_VOL, "user_id": "alice", "name": "v1", "status": "available", "storage_type": "supabase_sync",
              "region": "r", "capacity_gb": 1}] if user_id == "alice" else [])
        app.dependency_overrides[get_volume_sync_service] = lambda: self.service
        app.dependency_overrides[get_storage_service] = lambda: StorageService(repository=list_repo,
                                                                              provider=MockStorageProvider())
        app.dependency_overrides[get_api_key_repository] = lambda: self.keys
        self.addCleanup(app.dependency_overrides.clear)
        for patcher in (mock.patch.object(auth, "assert_profile_active", lambda _uid: None),
                        mock.patch.dict(os.environ, {"INFERXE_VOLUME_EGRESS_BYTES_PER_CUSTOMER": "1000000000",
                                                     "INFERXE_VOLUME_EGRESS_BYTES_TOTAL": "4000000000"})):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.client = TestClient(app)
        self.alice = cognito("alice")

    def call(self, method, path, headers, body=None):
        return self.client.request(method, path, headers=headers, json=body)


# (method, path, json body, scope needed, success status)
ENDPOINTS = [
    ("GET", BASE, None, "read", 200),
    ("GET", f"{BASE}/{ALICE_VOL}/files", None, "read", 200),
    ("POST", f"{BASE}/{ALICE_VOL}/uploads", {"path": "data/x.bin", "size_bytes": 5}, "write", 201),
    ("POST", f"{BASE}/{ALICE_VOL}/uploads/{UPLOAD}/commit", None, "write", 200),
    ("DELETE", f"{BASE}/{ALICE_VOL}/uploads/{UPLOAD2}", None, "write", 204),
    ("POST", f"{BASE}/{ALICE_VOL}/downloads", {"paths": ["data/f01.bin"]}, "read", 200),
]


class TestAuthentication(ApiTestBase):
    def test_cognito_user_can_use_all_six_endpoints(self):
        for method, path, body, _scope, ok in ENDPOINTS:
            self.setUp()
            res = self.call(method, path, self.alice, body)
            self.assertEqual(res.status_code, ok, (method, path, res.text))

    def test_read_key_reads_but_cannot_write(self):
        for method, path, body, scope, ok in ENDPOINTS:
            self.setUp()
            headers = self.keys.add("inf_live_read0001", scopes=["volumes:read"], expires_at=FUTURE)
            res = self.call(method, path, headers, body)
            if scope == "read":
                self.assertEqual(res.status_code, ok, (method, path, res.text))
            else:
                self.assertEqual((res.status_code, res.json()["code"]), (403, "scope_missing"), (method, path))

    def test_write_key_implies_read(self):
        for method, path, body, _scope, ok in ENDPOINTS:
            self.setUp()
            headers = self.keys.add("inf_live_write001", scopes=["volumes:write"], expires_at=FUTURE)
            self.assertEqual(self.call(method, path, headers, body).status_code, ok, (method, path))

    def test_keys_without_volume_scope_are_refused(self):
        cases = {
            "inf_live_infer001": {"scopes": ["inference"], "expires_at": FUTURE},
            "inf_live_legacy01": {},                                           # read before migration 016
            "inf_live_noexpiry": {"scopes": ["volumes:read", "volumes:write"]},  # volume scopes need an expiry
            "inf_live_infnoexp": {"scopes": ["inference"]},                      # inference key, never expires
            "inf_live_mixnoexp": {"scopes": ["inference", "volumes:read", "volumes:write"]},  # mixed, no expiry
        }
        for raw, row in cases.items():
            headers = self.keys.add(raw, **row)
            for method, path, body, _scope, _ok in ENDPOINTS:
                res = self.call(method, path, headers, body)
                self.assertEqual((res.status_code, res.json()["code"]), (403, "scope_missing"), (raw, method, path))

    def test_invalid_credentials_fail_closed(self):
        revoked = self.keys.add("inf_live_revoked1", scopes=["volumes:write"], expires_at=FUTURE, revoked_at=PAST)
        expired = self.keys.add("inf_live_expired1", scopes=["volumes:write"], expires_at=PAST)
        bad = [
            {},                                                    # no credential
            {"Authorization": "Token abc"},                        # wrong scheme
            {"Authorization": "Bearer"},                           # empty
            {"Authorization": "Bearer not-a-jwt"},                 # not a valid Cognito token
            {"Authorization": "Bearer inf_live_unknown0"},         # unknown key
            revoked, expired,
            {**self.alice, "x-api-key": "inf_live_write001"},      # ambiguous: two credential headers
            {**self.alice, "apikey": "anything"},
        ]
        for headers in bad:
            for method, path, body, _scope, _ok in ENDPOINTS:
                res = self.call(method, path, headers, body)
                self.assertEqual(res.status_code, 401, (headers.keys(), method, path, res.text))
                self.assertEqual(res.json()["code"], "unauthenticated")
        res = self.client.get(f"{BASE}/{ALICE_VOL}/files",
                              headers=[("Authorization", self.alice["Authorization"]), ("Authorization", "Bearer x")])
        self.assertEqual(res.status_code, 401)  # two Authorization headers

    def test_suspended_profile_is_forbidden(self):
        def suspended(_uid):
            raise HTTPException(status_code=403, detail="Account suspended.")
        with mock.patch.object(auth, "assert_profile_active", suspended):
            res = self.call("GET", f"{BASE}/{ALICE_VOL}/files", self.alice)
        self.assertEqual((res.status_code, res.json()["code"]), (403, "forbidden"))

    def test_api_keys_cannot_create_or_delete_volumes(self):
        headers = self.keys.add("inf_live_write002", scopes=["volumes:read", "volumes:write"], expires_at=FUTURE)
        self.assertEqual(self.call("POST", BASE, headers, {"name": "v2", "capacity_gb": 1}).status_code, 401)
        self.assertEqual(self.call("DELETE", f"{BASE}/{ALICE_VOL}", headers).status_code, 401)

    def test_unauthenticated_beats_feature_off(self):
        app.dependency_overrides.pop(get_volume_sync_service)
        with mock.patch.dict(os.environ, {"INFERXE_STORAGE_PROVIDER": ""}):
            self.assertEqual(self.call("GET", f"{BASE}/{ALICE_VOL}/files", {}).status_code, 401)
            res = self.call("GET", f"{BASE}/{ALICE_VOL}/files", self.alice)
        self.assertEqual((res.status_code, res.json()["code"]), (503, "unavailable"))


class TestIsolation(ApiTestBase):
    def test_other_customers_resources_are_404(self):
        bob = cognito("bob")
        bob_key = self.keys.add("inf_live_bobwrite", user="bob", scopes=["volumes:write"], expires_at=FUTURE)
        for headers in (bob, bob_key):
            for method, path, body, _scope, _ok in ENDPOINTS[1:]:
                self.setUp()
                headers = headers if headers is bob else self.keys.add("inf_live_bobwrite", user="bob",
                                                                         scopes=["volumes:write"], expires_at=FUTURE)
                res = self.call(method, path, headers, body)
                self.assertEqual((res.status_code, res.json()["code"]), (404, "not_found"), (method, path, res.text))
                self.assertEqual(set(self.repo.users_seen), {"bob"})  # never queried as alice
                self.assertEqual(self.repo.pending[UPLOAD2]["status"], "pending")
        res = self.call("GET", BASE, bob)
        self.assertEqual(res.json()["volumes"], [])


class TestEndpoints(ApiTestBase):
    def test_list_files_pagination_prefix_and_validation(self):
        res = self.call("GET", f"{BASE}/{ALICE_VOL}/files?prefix=data/&limit=2", self.alice)
        body = res.json()
        self.assertEqual([f["path"] for f in body["files"]], ["data/f00.bin", "data/f01.bin"])
        self.assertEqual(self.repo.listed, ("alice", ALICE_VOL, "data/", None, 3))
        res2 = self.call("GET", f"{BASE}/{ALICE_VOL}/files?limit=2&cursor={body['next_cursor']}", self.alice)
        self.assertEqual([f["path"] for f in res2.json()["files"]], ["data/f02.bin", "data/f03.bin"])
        last = self.call("GET", f"{BASE}/{ALICE_VOL}/files?limit=10", self.alice).json()
        self.assertIsNone(last["next_cursor"])
        for query in ("prefix=../x", "prefix=/abs", "cursor=!!!", "limit=0", "limit=1001"):
            res = self.call("GET", f"{BASE}/{ALICE_VOL}/files?{query}", self.alice)
            self.assertEqual(res.status_code, 422, query)

    def test_upload_size_routing(self):
        small = self.call("POST", f"{BASE}/{ALICE_VOL}/uploads", self.alice,
                          {"path": "a.bin", "size_bytes": RESUMABLE_THRESHOLD_BYTES - 1, "content_type": "text/plain"})
        self.assertEqual(small.status_code, 201, small.text)
        up = small.json()["upload"]
        self.assertEqual((up["method"], up["headers"]), ("PUT", {"Content-Type": "text/plain"}))
        self.assertIn("/storage/v1/object/upload/sign/persistent-volumes/", up["url"])

        big = self.call("POST", f"{BASE}/{ALICE_VOL}/uploads", self.alice,
                        {"path": "b.bin", "size_bytes": RESUMABLE_THRESHOLD_BYTES})
        tus = big.json()["upload"]
        self.assertEqual(tus["method"], "tus")
        self.assertEqual(tus["endpoint"], "https://x.supabase.co/storage/v1/upload/resumable/sign")
        object_name = tus["metadata"]["objectName"]
        self.assertTrue(object_name.startswith(f"alice/{ALICE_VOL}/"))
        self.assertEqual(tus["headers"], {"x-signature": f"TOK.{object_name[-6:]}", "Tus-Resumable": "1.0.0"})
        self.assertEqual((tus["metadata"]["bucketName"], tus["chunk_size"]), ("persistent-volumes", 6 * 1024 * 1024))
        self.assertIsNone(tus.get("url"))

    def test_reserve_uses_mandatory_limits_and_returns_upload_id(self):
        res = self.call("POST", f"{BASE}/{ALICE_VOL}/uploads", self.alice, {"path": "c.bin", "size_bytes": 1})
        self.assertEqual(self.repo.reserve_limits, (5, 30, 250_000_000))
        self.assertTrue(uuid.UUID(res.json()["upload_id"]))

    def test_commit_and_abort(self):
        res = self.call("POST", f"{BASE}/{ALICE_VOL}/uploads/{UPLOAD}/commit", self.alice)
        self.assertEqual(res.json()["file"]["path"], "data/new.bin")
        self.assertEqual(self.call("DELETE", f"{BASE}/{ALICE_VOL}/uploads/{UPLOAD2}", self.alice).status_code, 204)
        res = self.call("DELETE", f"{BASE}/{ALICE_VOL}/uploads/{UPLOAD2}", self.alice)  # already aborted
        self.assertEqual((res.status_code, res.json()["code"]), (404, "not_found"))
        res = self.call("DELETE", f"{BASE}/{ALICE_VOL}/uploads/not-a-uuid", self.alice)
        self.assertEqual(res.status_code, 404)

    def test_downloads(self):
        res = self.call("POST", f"{BASE}/{ALICE_VOL}/downloads", self.alice,
                        {"paths": ["data/f01.bin", "data/f01.bin", "data/nope.bin"]})
        body = res.json()
        self.assertEqual([f["path"] for f in body["files"]], ["data/f01.bin"])  # deduplicated
        self.assertEqual(body["missing"], ["data/nope.bin"])
        self.assertIn("download=f01.bin", body["files"][0]["url"])  # attachment, never rendered inline
        self.assertEqual(body["url_ttl_seconds"], 60)
        self.assertEqual(self.repo.charge_limits, (1_000_000_000, 4_000_000_000))
        res = self.call("POST", f"{BASE}/{ALICE_VOL}/downloads", self.alice, {"paths": ["data/nope.bin"]})
        self.assertEqual((res.status_code, res.json()["code"]), (404, "not_found"))
        for bad in ({"paths": []}, {"paths": [f"f{i}" for i in range(51)]}, {"paths": ["../etc"]}, {"paths": "x"}):
            self.assertEqual(self.call("POST", f"{BASE}/{ALICE_VOL}/downloads", self.alice, bad).status_code, 422, bad)


class TestErrorResponses(ApiTestBase):
    def reserve(self, size=5, path="x.bin"):
        return self.call("POST", f"{BASE}/{ALICE_VOL}/uploads", self.alice, {"path": path, "size_bytes": size})

    def test_rate_limit_is_429_with_retry_after(self):
        self.repo.reserve_error = RepoRateLimitedError("x", window="minute")
        res = self.reserve()
        self.assertEqual((res.status_code, res.json()["code"], res.headers["Retry-After"]), (429, "rate_limited", "42"))

    def test_quota_and_state_errors(self):
        cases = [
            (RepoQuotaExceededError("x", scope="customer"), 409, "quota_customer"),
            (RepoQuotaExceededError("x", scope="budget"), 409, "quota_budget"),
            (RepoQuotaExceededError("x", scope="pending"), 409, "quota_pending"),
            (StorageVolumeNotWritableError("x"), 409, "volume_not_writable"),
        ]
        for err, status, code in cases:
            self.repo.reserve_error = err
            res = self.reserve()
            self.assertEqual((res.status_code, res.json()["code"]), (status, code))

    def test_validation_and_size(self):
        self.assertEqual(self.reserve(size=50_000_001).json()["code"], "file_too_large")
        self.assertEqual(self.reserve(size=50_000_001).status_code, 413)
        self.provider.bucket_settings.return_value = {"public": False, "file_size_limit": 10}
        self.assertEqual((self.reserve(size=11).status_code, self.reserve(size=11).json()["code"]), (413, "file_too_large"))
        res = self.reserve(path="../escape")
        self.assertEqual((res.status_code, res.json()["code"]), (422, "invalid_request"))
        self.assertEqual(self.call("POST", f"{BASE}/{ALICE_VOL}/uploads", self.alice,
                                   {"path": "a", "size_bytes": "5"}).status_code, 422)  # strict int
        self.assertEqual(self.call("POST", f"{BASE}/{ALICE_VOL}/uploads", self.alice,
                                   {"path": "a", "size_bytes": 5, "owner": "bob"}).status_code, 422)  # extra field

    def test_misconfigured_bucket_is_503(self):
        self.provider.bucket_settings.return_value = {"public": True, "file_size_limit": 10}
        with self.assertLogs("inferxe.storage.sync", level="ERROR"):
            res = self.reserve()
        self.assertEqual((res.status_code, res.json()["code"]), (503, "unavailable"))

    def test_commit_errors(self):
        self.provider.object_size.side_effect = lambda key: None
        res = self.call("POST", f"{BASE}/{ALICE_VOL}/uploads/{UPLOAD}/commit", self.alice)
        self.assertEqual((res.status_code, res.json()["code"]), (409, "upload_not_received"))
        self.provider.object_size.side_effect = lambda key: 5
        self.repo.commit_error = StorageUploadRejectedError("x", reason="expired")
        res = self.call("POST", f"{BASE}/{ALICE_VOL}/uploads/{UPLOAD}/commit", self.alice)
        self.assertEqual((res.status_code, res.json()["code"]), (409, "reservation_expired"))
        self.repo.commit_error = StorageUploadRejectedError("x", reason="size_mismatch")
        res = self.call("POST", f"{BASE}/{ALICE_VOL}/uploads/{UPLOAD}/commit", self.alice)
        self.assertEqual((res.status_code, res.json()["code"]), (422, "invalid_request"))

    def test_download_budget_and_missing_configuration(self):
        self.repo.charge_error = StorageEgressExceededError("x", scope="customer")
        res = self.call("POST", f"{BASE}/{ALICE_VOL}/downloads", self.alice, {"paths": ["data/f01.bin"]})
        self.assertEqual((res.status_code, res.json()["code"]), (409, "download_budget_customer"))
        self.repo.charge_error = None
        for missing in ("INFERXE_VOLUME_EGRESS_BYTES_PER_CUSTOMER", "INFERXE_VOLUME_EGRESS_BYTES_TOTAL"):
            with mock.patch.dict(os.environ, {missing: ""}):
                with self.assertLogs("inferxe.storage.sync", level="ERROR"):
                    res = self.call("POST", f"{BASE}/{ALICE_VOL}/downloads", self.alice, {"paths": ["data/f01.bin"]})
            self.assertEqual((res.status_code, res.json()["code"]), (503, "unavailable"), missing)


if __name__ == "__main__":
    unittest.main()
