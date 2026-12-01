"""
test_volume_sync.py
===================
Persistent Volume Sync P1 (no database needed):
- portable path validation / traversal rejection
- SupabaseSyncStorageProvider HTTP behaviour (prefix safety, batching, delete failures, signing)
- repository RPC calls and SQLSTATE -> error mapping
- VolumeSyncService orchestration (reserve, commit, replacement, abort, cleanup, deletion failures)
- scoped API keys (legacy compatibility, expiry rule, 401 vs 403)
SQL atomicity (quota, budget, concurrency, ownership) is covered against real Postgres in test_volume_sync_sql.py.
"""

import asyncio
import json
import os
import sys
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

from inference import auth
from inference.supabase_api_keys import SupabaseAPIKeyRecord, SupabaseAPIKeyServiceUnavailableError
from inference.supabase_config import SupabaseSettings
from inference.supabase_storage import (
    StorageEgressExceededError,
    StorageNotFoundError as RepoNotFoundError,
    StorageQuotaExceededError as RepoQuotaExceededError,
    StorageRateLimitedError as StorageRateLimitedRepoError,
    StorageStoreError,
    StorageStoreUnavailableError,
    StorageUploadRejectedError,
    SupabaseStorageRepository,
)
from storage.base import StorageProviderError, StorageProviderUnavailableError
from storage.mock_provider import MockStorageProvider
from storage.service import (
    StorageConflictError,
    StorageDeletionPendingError,
    StorageNotFoundError,
    StorageService,
    StorageServiceUnavailableError,
    StorageValidationError,
    get_default_storage_provider,
)
from storage import supabase_sync_provider
from storage.supabase_sync_provider import SupabaseSyncStorageProvider
from storage.sync_service import (
    DEFAULT_BUDGET_BYTES,
    StorageQuotaExceededError,
    StorageRateLimitedError,
    VolumeSyncService,
    normalize_volume_path,
)

SETTINGS = SupabaseSettings(url="https://test.supabase.co", service_role_key="sb_secret_test")
USER, VOL = "cust_alice", str(uuid.uuid4())
PREFIX = f"{USER}/{VOL}"


def run(coro):
    return asyncio.run(coro)


class FakeTransport:
    """Records calls; responses are popped from a queue of (status, body) or exceptions."""

    def __init__(self, responses=None):
        self.calls, self.responses = [], list(responses or [])

    def __call__(self, method, url, headers, body, timeout):
        self.calls.append({"method": method, "url": url, "headers": headers,
                           "body": json.loads(body) if body else None})
        resp = self.responses.pop(0) if self.responses else (200, [])
        if isinstance(resp, Exception):
            raise resp
        status, payload = resp
        return status, {}, json.dumps(payload).encode()


def listed(*names):
    return (200, [{"id": str(uuid.uuid4()), "name": n, "metadata": {"size": 10}} for n in names])


# ── Paths ────────────────────────────────────────────────────────────────────

class TestNormalizeVolumePath(unittest.TestCase):
    def test_valid_paths(self):
        for p in ("a.txt", "data/train.jsonl", "ckpt/step-100/model.safetensors", "dir with space/f",
                  ".hidden", "a..b", "/".join(["d"] * 64)):
            self.assertEqual(normalize_volume_path(p), p)

    def test_unicode_is_nfc_normalised(self):
        self.assertEqual(normalize_volume_path("café.txt"), "café.txt")

    def test_traversal_and_unsafe_paths_rejected(self):
        bad = ["", "/abs", "..", ".", "a/../b", "../x", "a/./b", "a//b", "a/", "a\\b", "..\\x",
               "C:x", "a:b", "a\x00b", "a\nb", "a\x7fb", "x?", "x*", "<x>", 'x"', "x|y",
               " a", "a ", "a.", "dir./f", "x" * 256, "/".join(["d"] * 65), "a" * 1025, None, 123, b"a"]
        for p in bad:
            with self.assertRaises(StorageValidationError, msg=repr(p)):
                normalize_volume_path(p)


# ── Provider ─────────────────────────────────────────────────────────────────

class TestSupabaseSyncProvider(unittest.TestCase):
    def provider(self, responses=None):
        t = FakeTransport(responses)
        return SupabaseSyncStorageProvider(settings=SETTINGS, bucket="persistent-volumes", transport=t), t

    def test_create_volume_is_prefix_only(self):
        p, t = self.provider()
        vol = run(p.create_volume(volume_id=VOL, user_id=USER, name="v", capacity_gb=1))
        self.assertEqual(vol.provider_volume_ref, PREFIX)
        self.assertEqual(vol.storage_type, "supabase_sync")
        self.assertEqual(vol.metadata["bucket"], "persistent-volumes")
        self.assertEqual(t.calls, [])

    def test_bad_refs_never_reach_storage(self):
        p, t = self.provider()
        for ref in ("", USER, f"{USER}/{VOL}/x", f"{USER}/not-a-uuid", f"/{VOL}", f"a\\b/{VOL}", None):
            with self.assertRaises(StorageProviderError, msg=repr(ref)):
                run(p.delete_volume(ref))
        self.assertEqual(t.calls, [])

    def test_delete_volume_removes_everything_under_prefix(self):
        p, t = self.provider([listed("u1", "u2"), (200, []), (200, [])])
        self.assertTrue(run(p.delete_volume(PREFIX)))
        list_call, remove_call, final_list = t.calls
        self.assertEqual(list_call["url"], "https://test.supabase.co/storage/v1/object/list/persistent-volumes")
        self.assertEqual(list_call["body"]["prefix"], PREFIX)
        self.assertEqual(remove_call["method"], "DELETE")
        self.assertEqual(remove_call["body"], {"prefixes": [f"{PREFIX}/u1", f"{PREFIX}/u2"]})
        self.assertEqual(final_list["body"]["offset"], 0)

    def test_delete_volume_failure_raises(self):
        p, _ = self.provider([listed("u1"), (500, {"error": "boom"})])
        with self.assertRaises(StorageProviderUnavailableError):
            run(p.delete_volume(PREFIX))

    def test_delete_volume_that_makes_no_progress_raises(self):
        p, t = self.provider([listed("u1"), (200, []), listed("u1")])
        with self.assertRaises(StorageProviderUnavailableError):
            run(p.delete_volume(PREFIX))
        self.assertEqual(len(t.calls), 3)

    def test_network_error_is_unavailable(self):
        p, _ = self.provider([ConnectionError("down")])
        with self.assertRaises(StorageProviderUnavailableError):
            p.object_size(f"{PREFIX}/x")

    def test_object_size_matches_exact_name_only(self):
        uid = str(uuid.uuid4())
        p, t = self.provider([(200, [
            {"id": "1", "name": uid + "x", "metadata": {"size": 1}},
            {"id": "2", "name": uid, "metadata": {"size": 42}},
        ])])
        self.assertEqual(p.object_size(f"{PREFIX}/{uid}"), 42)
        self.assertEqual(t.calls[0]["body"]["prefix"], PREFIX)
        self.assertEqual(t.calls[0]["body"]["search"], uid)
        p2, _ = self.provider([(200, [])])
        self.assertIsNone(p2.object_size(f"{PREFIX}/{uid}"))

    def test_remove_objects_batches(self):
        p, t = self.provider()
        p.remove_objects([f"{PREFIX}/{i}" for i in range(2500)])
        self.assertEqual([len(c["body"]["prefixes"]) for c in t.calls], [1000, 1000, 500])

    def test_sign_upload_never_upserts_and_returns_absolute_url(self):
        key = f"{PREFIX}/{uuid.uuid4()}"
        p, t = self.provider([(200, {"url": f"/object/upload/sign/persistent-volumes/{key}?token=abc"})])
        url = p.sign_upload_url(key)
        self.assertEqual(t.calls[0]["headers"]["x-upsert"], "false")
        self.assertEqual(t.calls[0]["url"], f"https://test.supabase.co/storage/v1/object/upload/sign/persistent-volumes/{key}")
        self.assertEqual(url, f"https://test.supabase.co/storage/v1/object/upload/sign/persistent-volumes/{key}?token=abc")

    def test_sign_download(self):
        key = f"{PREFIX}/{uuid.uuid4()}"
        p, t = self.provider([(200, {"signedURL": f"/object/sign/persistent-volumes/{key}?token=t"})])
        self.assertTrue(p.sign_download_url(key, 120).endswith("?token=t"))
        self.assertEqual(t.calls[0]["body"], {"expiresIn": 120})

    def test_bucket_settings_fail_closed_and_cached(self):  # D1
        supabase_sync_provider._bucket_settings_cache.clear()
        self.addCleanup(supabase_sync_provider._bucket_settings_cache.clear)
        p, t = self.provider([(200, {"id": "persistent-volumes", "public": False, "file_size_limit": 50_000_000})])
        self.assertEqual(p.bucket_settings(), {"public": False, "file_size_limit": 50_000_000})
        self.assertEqual(p.bucket_settings()["file_size_limit"], 50_000_000)
        self.assertEqual(len(t.calls), 1)  # cached
        self.assertEqual(t.calls[0]["url"], "https://test.supabase.co/storage/v1/bucket/persistent-volumes")
        supabase_sync_provider._bucket_settings_cache.clear()
        p2, _ = self.provider([(200, {"id": "persistent-volumes", "file_size_limit": None})])
        self.assertEqual(p2.bucket_settings(), {"public": True, "file_size_limit": None})  # missing 'public' = public

    def test_selected_only_on_explicit_opt_in(self):
        with mock.patch.dict(os.environ, {"INFERXE_STORAGE_PROVIDER": "supabase"}):
            self.assertIsInstance(get_default_storage_provider(), SupabaseSyncStorageProvider)
        with mock.patch.dict(os.environ, {"INFERXE_STORAGE_PROVIDER": ""}):
            with self.assertRaises(StorageServiceUnavailableError):
                get_default_storage_provider()


# ── Repository ───────────────────────────────────────────────────────────────

class TestRepositoryVolumeFiles(unittest.TestCase):
    def repo(self, responses=None):
        t = FakeTransport(responses)
        return SupabaseStorageRepository(settings=SETTINGS, transport=t), t

    def test_reserve_calls_rpc(self):
        row = {"id": str(uuid.uuid4()), "object_key": f"{PREFIX}/x"}
        r, t = self.repo([(200, row)])
        self.assertEqual(r.reserve_volume_upload(USER, VOL, "a.txt", 5, None, None, 7200, 600, 50, 10**9, 3, max_per_minute=5, max_per_hour=30, customer_max_bytes=10**12), row)
        self.assertEqual(t.calls[0]["method"], "POST")
        self.assertTrue(t.calls[0]["url"].startswith("https://test.supabase.co/rest/v1/rpc/storage_volume_reserve_upload"))
        body = t.calls[0]["body"]
        self.assertEqual((body["p_user_id"], body["p_ttl_seconds"], body["p_url_grace_seconds"]), (USER, 7200, 600))
        self.assertEqual((body["p_max_object_bytes"], body["p_budget_bytes"], body["p_max_pending"]), (50, 10**9, 3))

    def test_sqlstate_mapping(self):
        cases = {
            "IXV01": (RepoNotFoundError, None), "IXQ01": (RepoQuotaExceededError, "volume"),
            "IXQ02": (RepoQuotaExceededError, "budget"), "IXQ03": (RepoQuotaExceededError, "pending"),
            "IXF02": (StorageUploadRejectedError, "expired"), "IXF03": (StorageUploadRejectedError, "size_mismatch"),
        }
        for code, (exc, detail) in cases.items():
            r, _ = self.repo([(400, {"code": code, "message": "x"})])
            with self.assertRaises(exc, msg=code) as ctx:
                r.reserve_volume_upload(USER, VOL, "a", 1, None, None, 7200, 600, 1, 1, 1, max_per_minute=5, max_per_hour=30, customer_max_bytes=10**12)
            if detail:
                self.assertEqual(getattr(ctx.exception, "scope", None) or ctx.exception.reason, detail)

    def test_invalid_ids_short_circuit(self):
        r, t = self.repo()
        with self.assertRaises(RepoNotFoundError):
            r.reserve_volume_upload(USER, "not-a-uuid", "a", 1, None, None, 7200, 600, 1, 1, 1, max_per_minute=5, max_per_hour=30, customer_max_bytes=10**12)
        self.assertIsNone(r.get_volume_file(USER, VOL, "x"))
        self.assertEqual(r.delete_volume_garbage(["bad"]), 0)
        self.assertIsNone(r.get_volume_live_url_expiry(USER, "bad"))
        self.assertEqual(t.calls, [])

    def test_reaping_uses_database_side_functions(self):
        r, t = self.repo([(200, []), (200, 1), (200, "2026-12-01T10:00:00+00:00"), (200, [])])
        r.list_reapable_volume_garbage(limit=5, object_keys=[f"{PREFIX}/a"])
        self.assertIn("/rpc/storage_volume_list_reapable_garbage", t.calls[0]["url"])
        self.assertEqual(t.calls[0]["body"], {"p_limit": 5, "p_object_keys": [f"{PREFIX}/a"]})
        fid = str(uuid.uuid4())
        self.assertEqual(r.delete_volume_garbage([fid]), 1)
        self.assertIn("/rpc/storage_volume_delete_garbage", t.calls[1]["url"])
        self.assertEqual(t.calls[1]["body"], {"p_ids": [fid]})
        self.assertEqual(r.get_volume_live_url_expiry(USER, VOL), "2026-12-01T10:00:00+00:00")
        r.list_deleting_volumes(limit=7)
        self.assertIn("status=eq.deleting", t.calls[3]["url"])


# ── Service orchestration ────────────────────────────────────────────────────

def make_service(**kw):
    repo = mock.MagicMock()
    repo.list_deleting_volumes.return_value = []
    repo.list_reapable_volume_garbage.return_value = []
    provider = mock.MagicMock(spec=SupabaseSyncStorageProvider)
    provider.bucket_settings.return_value = {"public": False, "file_size_limit": kw.get("bucket_limit", 50_000_000)}
    svc = VolumeSyncService(repository=repo, provider=provider, budget_bytes=kw.get("budget", 10**9),
                            max_file_bytes=kw.get("max_file", 50_000_000), max_pending_uploads=kw.get("max_pending", 10))
    return svc, repo, provider


def pending_row(**over):
    uid = str(uuid.uuid4())
    return {"id": uid, "volume_id": VOL, "user_id": USER, "path": "a.txt", "object_key": f"{PREFIX}/{uid}",
            "size_bytes": 5, "status": "pending", **over}


class TestVolumeSyncService(unittest.TestCase):
    def test_reserve_validates_before_touching_storage(self):
        svc, repo, provider = make_service(max_file=100, bucket_limit=100)
        for kwargs in ({"path": "../etc/passwd", "size_bytes": 1}, {"path": "a", "size_bytes": 101},
                       {"path": "a", "size_bytes": -1}, {"path": "a", "size_bytes": True},
                       {"path": "a", "size_bytes": 1, "sha256": "xyz"},
                       {"path": "a", "size_bytes": 1, "content_type": "text/plain\r\nX: y"}):
            with self.assertRaises(StorageValidationError, msg=kwargs):
                run(svc.reserve_upload(USER, VOL, **kwargs))
        repo.reserve_volume_upload.assert_not_called()
        provider.sign_upload_url.assert_not_called()

    def test_reserve_charges_max_file_size_and_passes_limits(self):  # D1, D2/D5
        svc, repo, provider = make_service(budget=4000, max_file=1000, bucket_limit=800, max_pending=3)
        row = pending_row()
        repo.reserve_volume_upload.return_value = row
        provider.sign_upload_url.return_value = "https://signed"
        out = run(svc.reserve_upload(USER, VOL, "data/x.bin", 5, sha256="A" * 64, content_type="application/octet-stream"))
        self.assertEqual(out["upload_url"], "https://signed")
        args = repo.reserve_volume_upload.call_args.args
        self.assertEqual(args[:6], (USER, VOL, "data/x.bin", 5, "a" * 64, "application/octet-stream"))
        # ttl, url grace, charge per pending upload (configured max >= bucket limit), budget, per-user pending cap
        self.assertEqual(args[6:], (7200, 600, 1000, 4000, 3))
        provider.sign_upload_url.assert_called_once_with(row["object_key"])

    def test_bucket_must_be_private_and_bounded_by_configured_max(self):  # D1
        for bucket in ({"public": True, "file_size_limit": 10}, {"public": False, "file_size_limit": None},
                       {"public": False, "file_size_limit": 101}):
            svc, repo, provider = make_service(max_file=100)
            provider.bucket_settings.return_value = bucket
            with self.assertLogs("inferxe.storage.sync", level="ERROR"):
                with self.assertRaises(StorageServiceUnavailableError, msg=bucket):
                    run(svc.reserve_upload(USER, VOL, "a", 1))
            repo.reserve_volume_upload.assert_not_called()

    def test_declared_size_above_bucket_limit_rejected(self):  # D1
        svc, repo, _ = make_service(max_file=100, bucket_limit=40)
        with self.assertRaises(StorageValidationError):
            run(svc.reserve_upload(USER, VOL, "a", 41))
        repo.reserve_volume_upload.assert_not_called()

    def test_reserve_quota_errors_surface_with_scope(self):
        for scope in ("volume", "budget", "pending"):
            svc, repo, _ = make_service()
            repo.reserve_volume_upload.side_effect = RepoQuotaExceededError("x", scope=scope)
            with self.assertRaises(StorageQuotaExceededError) as ctx:
                run(svc.reserve_upload(USER, VOL, "a", 1))
            self.assertEqual(ctx.exception.scope, scope)

    def test_reserve_releases_reservation_when_signing_fails(self):
        svc, repo, provider = make_service()
        row = pending_row()
        repo.reserve_volume_upload.return_value = row
        provider.sign_upload_url.side_effect = StorageProviderUnavailableError("down")
        with self.assertRaises(StorageServiceUnavailableError):
            run(svc.reserve_upload(USER, VOL, "a", 1))
        repo.abort_volume_upload.assert_called_once_with(USER, VOL, row["id"])

    def test_commit_other_users_upload_is_not_found(self):
        svc, repo, provider = make_service()
        repo.get_volume_file.return_value = None  # repository filters by user_id
        with self.assertRaises(StorageNotFoundError):
            run(svc.commit_upload("cust_bob", VOL, str(uuid.uuid4())))
        provider.object_size.assert_not_called()
        repo.commit_volume_upload.assert_not_called()

    def test_commit_requires_object_in_storage(self):
        svc, repo, provider = make_service()
        repo.get_volume_file.return_value = pending_row()
        provider.object_size.return_value = None
        with self.assertRaises(StorageConflictError):
            run(svc.commit_upload(USER, VOL, str(uuid.uuid4())))
        repo.commit_volume_upload.assert_not_called()

    def test_replaced_object_reaped_only_when_its_url_expired(self):  # D2, D4
        svc, repo, provider = make_service()
        row = pending_row()
        repo.get_volume_file.return_value = row
        provider.object_size.return_value = 5
        old_key, old_id = f"{PREFIX}/{uuid.uuid4()}", str(uuid.uuid4())
        repo.commit_volume_upload.return_value = {"file": {**row, "status": "committed"}, "replaced_object_key": old_key}
        repo.list_reapable_volume_garbage.return_value = [{"id": old_id, "object_key": old_key}]  # URL expired
        repo.delete_volume_garbage.return_value = 1
        self.assertEqual(run(svc.commit_upload(USER, VOL, row["id"]))["status"], "committed")
        repo.commit_volume_upload.assert_called_once_with(USER, VOL, row["id"], 5)
        repo.list_reapable_volume_garbage.assert_called_once_with(limit=500, object_keys=[old_key])
        provider.remove_objects.assert_called_once_with([old_key])
        repo.delete_volume_garbage.assert_called_once_with([old_id])

    def test_replaced_object_with_live_url_is_kept(self):  # D2: the old object blocks reuse of its URL
        svc, repo, provider = make_service()
        row = pending_row()
        repo.get_volume_file.return_value = row
        provider.object_size.return_value = 5
        repo.commit_volume_upload.return_value = {"file": row, "replaced_object_key": f"{PREFIX}/old"}
        repo.list_reapable_volume_garbage.return_value = []  # database: URL still live
        run(svc.commit_upload(USER, VOL, row["id"]))
        provider.remove_objects.assert_not_called()
        repo.delete_volume_garbage.assert_not_called()

    def test_replaced_object_deletion_failure_keeps_garbage_row(self):
        svc, repo, provider = make_service()
        row = pending_row()
        repo.get_volume_file.return_value = row
        provider.object_size.return_value = 5
        repo.commit_volume_upload.return_value = {"file": row, "replaced_object_key": f"{PREFIX}/old"}
        repo.list_reapable_volume_garbage.return_value = [{"id": str(uuid.uuid4()), "object_key": f"{PREFIX}/old"}]
        provider.remove_objects.side_effect = StorageProviderUnavailableError("down")
        with self.assertLogs("inferxe.storage.sync", level="WARNING"):
            run(svc.commit_upload(USER, VOL, row["id"]))  # commit still succeeds
        repo.delete_volume_garbage.assert_not_called()  # row stays 'garbage' for cleanup()

    def test_abort_keeps_row_and_object_while_url_live(self):  # D2
        svc, repo, provider = make_service()
        row = pending_row()
        repo.get_volume_file.return_value = row
        repo.abort_volume_upload.return_value = True
        self.assertTrue(run(svc.abort_upload(USER, VOL, row["id"])))
        repo.list_reapable_volume_garbage.assert_called_once_with(limit=500, object_keys=[row["object_key"]])
        provider.remove_objects.assert_not_called()
        repo.delete_volume_garbage.assert_not_called()

    def test_size_mismatch_aborts_but_keeps_object_until_url_expires(self):  # D1, D2
        svc, repo, provider = make_service()
        row = pending_row()
        repo.get_volume_file.return_value = row
        provider.object_size.return_value = 999
        repo.commit_volume_upload.side_effect = StorageUploadRejectedError("x", reason="size_mismatch")
        repo.abort_volume_upload.return_value = True
        with self.assertRaises(StorageValidationError):
            run(svc.commit_upload(USER, VOL, row["id"]))
        repo.abort_volume_upload.assert_called_once_with(USER, VOL, row["id"])
        provider.remove_objects.assert_not_called()  # still charged at max_file_bytes until reaped

    def test_expired_reservation_is_conflict(self):
        svc, repo, provider = make_service()
        repo.get_volume_file.return_value = pending_row()
        provider.object_size.return_value = 5
        repo.commit_volume_upload.side_effect = StorageUploadRejectedError("x", reason="expired")
        with self.assertRaises(StorageConflictError):
            run(svc.commit_upload(USER, VOL, str(uuid.uuid4())))

    def test_database_outage_is_503(self):
        svc, repo, _ = make_service()
        repo.reserve_volume_upload.side_effect = StorageStoreUnavailableError("down")
        with self.assertRaises(StorageServiceUnavailableError):
            run(svc.reserve_upload(USER, VOL, "a", 1))

    def test_cleanup_reaps_objects_then_rows(self):
        svc, repo, provider = make_service()
        repo.expire_volume_reservations.return_value = 2
        rows = [{"id": str(uuid.uuid4()), "object_key": f"{PREFIX}/{i}"} for i in range(3)]
        repo.list_reapable_volume_garbage.return_value = rows
        repo.delete_volume_garbage.return_value = 3
        self.assertEqual(run(svc.cleanup()), {"expired": 2, "deleted": 3, "failed": 0,
                                              "volumes_deleted": 0, "volumes_pending": 0})
        provider.remove_objects.assert_called_once_with([r["object_key"] for r in rows])

    def test_cleanup_storage_failure_keeps_rows_for_retry(self):
        svc, repo, provider = make_service()
        repo.expire_volume_reservations.return_value = 0
        repo.list_reapable_volume_garbage.return_value = [{"id": str(uuid.uuid4()), "object_key": f"{PREFIX}/x"}]
        provider.remove_objects.side_effect = StorageProviderUnavailableError("down")
        with self.assertLogs("inferxe.storage.sync", level="WARNING"):
            out = run(svc.cleanup())
        self.assertEqual((out["deleted"], out["failed"]), (0, 1))
        repo.delete_volume_garbage.assert_not_called()

    def test_cleanup_finishes_deletions_only_after_urls_expire(self):  # D3
        svc, repo, provider = make_service()
        repo.expire_volume_reservations.return_value = 0
        repo.list_deleting_volumes.return_value = [{"id": VOL, "user_id": USER}]
        repo.get_volume.return_value = {"id": VOL, "user_id": USER, "name": "v", "status": "deleting",
                                        "provider_volume_ref": PREFIX}
        repo.get_active_attachments_for_volume.return_value = []
        repo.get_volume_live_url_expiry.return_value = "2026-12-01T10:10:00+00:00"
        self.assertEqual(run(svc.cleanup())["volumes_pending"], 1)
        provider.delete_volume.assert_not_called()
        repo.delete_volume.assert_not_called()

        repo.get_volume_live_url_expiry.return_value = None
        repo.delete_volume.return_value = True
        self.assertEqual(run(svc.cleanup())["volumes_deleted"], 1)
        provider.delete_volume.assert_awaited_once_with(PREFIX)  # final prefix sweep before the record
        repo.delete_volume.assert_called_once_with(USER, VOL)

    def test_requires_supabase_provider(self):
        with self.assertRaises(StorageServiceUnavailableError):
            VolumeSyncService(repository=mock.MagicMock(), provider=MockStorageProvider())

    def test_configuration(self):
        repo, provider = mock.MagicMock(), mock.MagicMock(spec=SupabaseSyncStorageProvider)
        env = {"INFERXE_VOLUME_STORAGE_BUDGET_BYTES": "", "INFERXE_VOLUME_MAX_PENDING_UPLOADS": ""}
        with mock.patch.dict(os.environ, env):
            svc = VolumeSyncService(repo, provider)
            self.assertEqual((svc.budget_bytes, svc.max_pending_uploads), (DEFAULT_BUDGET_BYTES, 3))
        with mock.patch.dict(os.environ, {**env, "INFERXE_VOLUME_STORAGE_BUDGET_BYTES": "400000000",
                                          "INFERXE_VOLUME_MAX_PENDING_UPLOADS": "2"}):
            svc = VolumeSyncService(repo, provider)
            self.assertEqual((svc.budget_bytes, svc.max_pending_uploads), (400_000_000, 2))
        for name, bad in (("INFERXE_VOLUME_STORAGE_BUDGET_BYTES", "-1"), ("INFERXE_VOLUME_STORAGE_BUDGET_BYTES", "1GB"),
                          ("INFERXE_VOLUME_STORAGE_BUDGET_BYTES", "1e9"), ("INFERXE_VOLUME_MAX_PENDING_UPLOADS", "0")):
            with mock.patch.dict(os.environ, {**env, name: bad}):
                with self.assertRaises(StorageServiceUnavailableError, msg=(name, bad)):
                    VolumeSyncService(repo, provider)


class TestVolumeDeletionWithSupabaseProvider(unittest.TestCase):
    def setUp(self):
        self.repo = mock.MagicMock()
        self.repo.get_volume.return_value = {"id": VOL, "user_id": USER, "name": "v", "status": "available",
                                             "provider_volume_ref": PREFIX}
        self.repo.get_active_attachments_for_volume.return_value = []
        self.repo.get_volume_live_url_expiry.return_value = None

    def test_live_upload_urls_keep_volume_deleting(self):  # D3
        self.repo.get_volume_live_url_expiry.return_value = "2026-12-01T10:10:00+00:00"
        t = FakeTransport()
        svc = StorageService(repository=self.repo, provider=SupabaseSyncStorageProvider(settings=SETTINGS, transport=t))
        with self.assertRaises(StorageDeletionPendingError) as ctx:
            run(svc.delete_volume(USER, VOL))
        self.assertEqual(ctx.exception.status_code, 409)
        self.repo.update_volume.assert_called_once_with(USER, VOL, {"status": "deleting"})
        self.assertEqual(t.calls, [])  # no sweep yet: a later upload could land after it
        self.repo.delete_volume.assert_not_called()

    def test_mock_provider_skips_url_check(self):
        svc = StorageService(repository=self.repo, provider=MockStorageProvider())
        self.repo.delete_volume.return_value = True
        self.assertTrue(run(svc.delete_volume(USER, VOL)))
        self.repo.get_volume_live_url_expiry.assert_not_called()

    def test_storage_failure_keeps_volume_deleting_and_retry_finishes(self):
        t = FakeTransport([listed("a"), (503, {})])
        svc = StorageService(repository=self.repo, provider=SupabaseSyncStorageProvider(settings=SETTINGS, transport=t))
        with self.assertLogs("inferxe.storage_service", level="ERROR"):
            with self.assertRaises(StorageServiceUnavailableError):
                run(svc.delete_volume(USER, VOL))
        self.repo.update_volume.assert_called_once_with(USER, VOL, {"status": "deleting"})
        self.repo.delete_volume.assert_not_called()

        self.repo.get_volume.return_value = {**self.repo.get_volume.return_value, "status": "deleting"}
        t.responses = [listed("a"), (200, []), (200, [])]
        self.repo.delete_volume.return_value = True
        self.assertTrue(run(svc.delete_volume(USER, VOL)))
        self.repo.delete_volume.assert_called_once_with(USER, VOL)


# ── P2a: migration 017 repository methods + service wiring ───────────────────

class TestP2aRepository(unittest.TestCase):
    def repo(self, responses=None):
        t = FakeTransport(responses)
        return SupabaseStorageRepository(settings=SETTINGS, transport=t), t

    def test_reserve_always_sends_the_mandatory_limits(self):
        row = {"id": str(uuid.uuid4()), "object_key": f"{PREFIX}/x"}
        r, t = self.repo([(200, row)])
        r.reserve_volume_upload(USER, VOL, "a", 1, None, None, 7200, 600, 50, 10**9, 3,
                                max_per_minute=5, max_per_hour=30, customer_max_bytes=250)
        body = t.calls[0]["body"]
        self.assertEqual((body["p_max_per_minute"], body["p_max_per_hour"], body["p_customer_max_bytes"]), (5, 30, 250))

    def test_reserve_refuses_missing_or_invalid_limits_before_any_request(self):
        r, t = self.repo()
        base = (USER, VOL, "a", 1, None, None, 7200, 600, 50, 10**9, 3)
        with self.assertRaises(TypeError):  # cannot be omitted
            r.reserve_volume_upload(*base)
        good = {"max_per_minute": 5, "max_per_hour": 30, "customer_max_bytes": 250}
        for key, bad in (("max_per_minute", None), ("max_per_minute", 0), ("max_per_hour", None),
                         ("max_per_hour", True), ("customer_max_bytes", None), ("customer_max_bytes", -1)):
            with self.assertRaises(StorageStoreError, msg=(key, bad)):
                r.reserve_volume_upload(*base, **{**good, key: bad})
        with self.assertRaises(StorageStoreError):
            r.reserve_volume_upload(USER, VOL, "a", 1, None, None, 7200, 600, 50, 10**9, None, **good)  # max_pending
        self.assertEqual(t.calls, [])

    def test_017_sqlstate_mapping(self):
        cases = {"IXR01": (StorageRateLimitedRepoError, "window", "minute"),
                 "IXR02": (StorageRateLimitedRepoError, "window", "hour"),
                 "IXQ04": (RepoQuotaExceededError, "scope", "customer"),
                 "IXV03": (RepoQuotaExceededError, "scope", "volumes"),
                 "IXD01": (StorageEgressExceededError, "scope", "customer"),
                 "IXD02": (StorageEgressExceededError, "scope", "total")}
        for code, (exc, attr, value) in cases.items():
            r, _ = self.repo([(400, {"code": code, "message": "x"})])
            with self.assertRaises(exc, msg=code) as ctx:
                r.charge_volume_download(USER, VOL, ["a"], 1, 1)
            self.assertEqual(getattr(ctx.exception, attr), value)

    def test_new_rpc_calls(self):
        r, t = self.repo([(200, 17), (200, {"files": [], "missing": ["a"], "charged_bytes": 0}),
                          (200, {"name": "cleanup", "run_count": 1}), (200, [{"name": "cleanup"}]),
                          (200, [{"user_id": USER}]), (200, [{"customers": 1}])])
        self.assertEqual(r.get_reservation_retry_after(USER, 5, 30), 17)
        self.assertEqual(t.calls[0]["body"], {"p_user_id": USER, "p_max_per_minute": 5, "p_max_per_hour": 30})
        self.assertEqual(r.charge_volume_download(USER, VOL, ["a"], 100, 1000)["missing"], ["a"])
        self.assertIn("/rpc/storage_volume_charge_download", t.calls[1]["url"])
        self.assertEqual(t.calls[1]["body"]["p_customer_limit_bytes"], 100)
        self.assertEqual(r.record_volume_maintenance("cleanup", {"deleted": 1})["run_count"], 1)
        self.assertEqual(r.get_volume_maintenance("cleanup")["name"], "cleanup")
        self.assertEqual(r.list_volume_usage_by_customer(limit=5)[0]["user_id"], USER)
        self.assertIn("order=charged_bytes.desc", t.calls[4]["url"])
        self.assertEqual(r.get_volume_usage_totals()["customers"], 1)

    def test_invalid_volume_id_never_reaches_database(self):
        r, t = self.repo()
        with self.assertRaises(RepoNotFoundError):
            r.charge_volume_download(USER, "not-a-uuid", ["a"], 1, 1)
        self.assertEqual(t.calls, [])


class TestP2aService(unittest.TestCase):
    def test_defaults_and_overrides(self):
        repo, provider = mock.MagicMock(), mock.MagicMock(spec=SupabaseSyncStorageProvider)
        env = {"INFERXE_VOLUME_RESERVATIONS_PER_MINUTE": "", "INFERXE_VOLUME_RESERVATIONS_PER_HOUR": "",
               "INFERXE_VOLUME_MAX_BYTES_PER_CUSTOMER": ""}
        with mock.patch.dict(os.environ, env):
            svc = VolumeSyncService(repo, provider, budget_bytes=1_000_000_000)
            self.assertEqual((svc.reservations_per_minute, svc.reservations_per_hour, svc.customer_max_bytes),
                             (5, 30, 250_000_000))  # 25% of the budget
        with mock.patch.dict(os.environ, {**env, "INFERXE_VOLUME_RESERVATIONS_PER_MINUTE": "2",
                                          "INFERXE_VOLUME_MAX_BYTES_PER_CUSTOMER": "60000000"}):
            svc = VolumeSyncService(repo, provider, budget_bytes=10**9)
            self.assertEqual((svc.reservations_per_minute, svc.customer_max_bytes), (2, 60_000_000))
        for name, bad in (("INFERXE_VOLUME_RESERVATIONS_PER_MINUTE", "0"), ("INFERXE_VOLUME_RESERVATIONS_PER_HOUR", "x"),
                          ("INFERXE_VOLUME_MAX_BYTES_PER_CUSTOMER", "-1")):
            with mock.patch.dict(os.environ, {**env, name: bad}):
                with self.assertRaises(StorageServiceUnavailableError, msg=(name, bad)):
                    VolumeSyncService(repo, provider, budget_bytes=10**9)

    def test_reserve_passes_limits(self):
        svc, repo, provider = make_service(budget=400_000_000)
        repo.reserve_volume_upload.return_value = pending_row()
        provider.sign_upload_url.return_value = "https://signed"
        run(svc.reserve_upload(USER, VOL, "a", 1))
        kwargs = repo.reserve_volume_upload.call_args.kwargs
        self.assertEqual(kwargs, {"max_per_minute": 5, "max_per_hour": 30, "customer_max_bytes": 100_000_000})

    def test_limits_that_can_never_fit_one_upload_are_refused(self):
        repo, provider = mock.MagicMock(), mock.MagicMock(spec=SupabaseSyncStorageProvider)
        env = {"INFERXE_VOLUME_MAX_BYTES_PER_CUSTOMER": ""}
        bad = [
            {"budget_bytes": 150_000_000},                                  # default cap 37.5 MB < 50 MB charge
            {"budget_bytes": 10**9, "customer_max_bytes": 49_999_999},     # explicit cap below one charge
            {"budget_bytes": 40_000_000, "customer_max_bytes": 60_000_000},  # budget below one charge
        ]
        with mock.patch.dict(os.environ, env):
            for kwargs in bad:
                with self.assertLogs("inferxe.storage.sync", level="ERROR"):
                    with self.assertRaises(StorageServiceUnavailableError, msg=kwargs):
                        VolumeSyncService(repo, provider, max_file_bytes=50_000_000, **kwargs)
            ok = VolumeSyncService(repo, provider, max_file_bytes=50_000_000, budget_bytes=200_000_000)
            self.assertEqual(ok.customer_max_bytes, 50_000_000)  # smallest working staging budget

    def test_rate_limited_reservation_is_429_with_retry_after(self):
        svc, repo, _ = make_service()
        repo.reserve_volume_upload.side_effect = StorageRateLimitedRepoError("x", window="minute")
        repo.get_reservation_retry_after.return_value = 42
        with self.assertRaises(StorageRateLimitedError) as ctx:
            run(svc.reserve_upload(USER, VOL, "a", 1))
        self.assertEqual((ctx.exception.status_code, ctx.exception.retry_after, ctx.exception.window), (429, 42, "minute"))
        repo.get_reservation_retry_after.side_effect = StorageStoreUnavailableError("down")
        with self.assertRaises(StorageRateLimitedError) as ctx:
            run(svc.reserve_upload(USER, VOL, "a", 1))
        self.assertEqual(ctx.exception.retry_after, 60)  # safe fallback

    def test_customer_cap_surfaces_as_quota(self):
        svc, repo, _ = make_service()
        repo.reserve_volume_upload.side_effect = RepoQuotaExceededError("x", scope="customer")
        with self.assertRaises(StorageQuotaExceededError) as ctx:
            run(svc.reserve_upload(USER, VOL, "a", 1))
        self.assertEqual((ctx.exception.scope, ctx.exception.status_code), ("customer", 409))

    def test_cleanup_records_run_and_tolerates_recording_failure(self):
        svc, repo, _ = make_service()
        repo.expire_volume_reservations.return_value = 1
        out = run(svc.cleanup())
        repo.record_volume_maintenance.assert_called_once_with("cleanup", out)
        repo.record_volume_maintenance.side_effect = StorageStoreUnavailableError("down")
        with self.assertLogs("inferxe.storage.sync", level="WARNING"):
            self.assertEqual(run(svc.cleanup())["expired"], 1)

    def test_volume_limit_on_create_is_409_and_rolls_back_provider(self):
        repo = mock.MagicMock()
        repo.get_volume_by_name.return_value = None
        repo.create_volume.side_effect = RepoQuotaExceededError("x", scope="volumes")
        provider = MockStorageProvider()
        svc = StorageService(repository=repo, provider=provider)
        with self.assertRaises(StorageConflictError) as ctx:
            run(svc.create_volume(USER, "fourth", 1))
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(provider._volumes, {})  # provider-side volume discarded


# ── Scoped API keys ──────────────────────────────────────────────────────────

def key_row(**over):
    return {"id": str(uuid.uuid4()), "user_id": USER, "name": "k", "key_prefix": "inf_live_abcd",
            "status": "active", "secret_hash": "a" * 64, **over}


FUTURE = (datetime.now(timezone.utc) + timedelta(days=7)).isoformat()
PAST = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()


class FakeKeyRepo:
    def __init__(self, record):
        self.record = record

    def get_by_secret_hash(self, _h):
        return self.record

    def update_last_used(self, **_kw):
        pass


class TestApiKeyScopes(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.object(auth, "assert_profile_active", lambda _uid: None)
        patcher.start()
        self.addCleanup(patcher.stop)

    def check(self, dependency, **row):
        return dependency("Bearer inf_live_secret", FakeKeyRepo(SupabaseAPIKeyRecord.from_row(key_row(**row))))

    def test_record_scopes_parsing(self):
        legacy = SupabaseAPIKeyRecord.from_row(key_row())  # read before migration 016
        self.assertIsNone(legacy.scopes)
        self.assertEqual(legacy.effective_scopes, {"inference"})
        rec = SupabaseAPIKeyRecord.from_row(key_row(scopes=["volumes:read", "volumes:write", "bogus"], expires_at=FUTURE))
        self.assertEqual(rec.effective_scopes, {"volumes:read", "volumes:write"})
        no_expiry = SupabaseAPIKeyRecord.from_row(key_row(scopes=["inference", "volumes:write"]))
        self.assertEqual(no_expiry.effective_scopes, {"inference"})  # volume scopes require expiry
        for bad in ("inference", [1], {"a": 1}):
            with self.assertRaises(SupabaseAPIKeyServiceUnavailableError):
                SupabaseAPIKeyRecord.from_row(key_row(scopes=bad))

    def test_inference_auth_unchanged_for_legacy_and_inference_keys(self):
        self.assertIsNotNone(self.check(auth.verify_customer_api_key))
        self.assertIsNotNone(self.check(auth.verify_customer_api_key, scopes=["inference"]))

    def test_volume_only_key_cannot_run_inference(self):
        with self.assertRaises(HTTPException) as ctx:
            self.check(auth.verify_customer_api_key, scopes=["volumes:read"], expires_at=FUTURE)
        self.assertEqual(ctx.exception.status_code, 403)

    def test_volume_scopes(self):
        read, write = auth.require_api_key_scope("volumes:read"), auth.require_api_key_scope("volumes:write")
        self.assertIsNotNone(self.check(read, scopes=["volumes:read"], expires_at=FUTURE))
        self.assertIsNotNone(self.check(write, scopes=["volumes:write"], expires_at=FUTURE))
        cases = [  # (dependency, row, expected status)
            (write, {"scopes": ["volumes:read"], "expires_at": FUTURE}, 403),
            (read, {"scopes": ["inference"]}, 403),
            (read, {}, 403),                                                # legacy key
            (write, {"scopes": ["volumes:write"]}, 403),                    # no expiry
            (write, {"scopes": ["volumes:write"], "expires_at": PAST}, 401),
            (write, {"scopes": ["volumes:write"], "expires_at": FUTURE, "revoked_at": PAST}, 401),
            (write, {"scopes": ["volumes:write"], "expires_at": FUTURE, "status": "inactive"}, 401),
        ]
        for dep, row, expected in cases:
            with self.assertRaises(HTTPException, msg=row) as ctx:
                self.check(dep, **row)
            self.assertEqual(ctx.exception.status_code, expected, row)

    def test_unknown_scope_rejected_at_definition(self):
        with self.assertRaises(ValueError):
            auth.require_api_key_scope("admin")


if __name__ == "__main__":
    unittest.main()
