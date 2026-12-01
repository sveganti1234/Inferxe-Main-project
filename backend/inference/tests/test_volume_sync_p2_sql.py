"""
test_volume_sync_p2_sql.py
==========================
Migration 017 (Persistent Volume Sync P2a) against a REAL local PostgreSQL:
reservation rate limits (5/min, 30/h), per-customer storage cap, max 3 volumes per customer, monthly egress
accounting, maintenance records, usage views, grants; concurrency for every limit; and the whole P1 SQL suite
re-run on the post-017 schema (the replaced reserve function must keep P1 behaviour).

Opt-in like test_volume_sync_sql.py: set INFERXE_TEST_PG_DSN to a loopback PostgreSQL.
"""

import json
import threading
import unittest
import uuid

from inference.tests import test_volume_sync_sql as p1  # module import: pytest must not re-collect P1 classes here

P2_MIGRATIONS, _PgDatabase, _skip_reason = p1.P2_MIGRATIONS, p1._PgDatabase, p1._skip_reason

try:
    import psycopg2
    from psycopg2 import errors as pg_errors
except ImportError:  # pragma: no cover
    psycopg2 = None

SKIP = _skip_reason()


@unittest.skipIf(SKIP is not None, SKIP or "")
class TestVolumeFilesSqlAfter017(p1.TestVolumeFilesSql):
    """Every P1 SQL test, on the post-017 schema (015-style calls: the new limits default to off)."""

    MIGRATION_FILES = P2_MIGRATIONS

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        conn = cls.connect()
        # P1 tests create many volumes per customer on purpose; the volume cap is tested in TestP2aLimitsSql.
        conn.cursor().execute("ALTER TABLE storage_volumes DISABLE TRIGGER storage_volumes_enforce_customer_limit")
        conn.close()


@unittest.skipIf(SKIP is not None, SKIP or "")
class TestP2aLimitsSql(_PgDatabase):
    MIGRATION_FILES = P2_MIGRATIONS

    def setUp(self):
        super().setUp()
        self.cur.execute("DELETE FROM storage_volume_egress_monthly; DELETE FROM storage_volume_maintenance;")
        self.cur.execute("INSERT INTO profiles VALUES ('dave'), ('erin') ON CONFLICT DO NOTHING")

    # helpers
    def reserve2(self, user, vol, path, size=1, per_min=None, per_hour=None, cust=None, budget=10**12,
                 max_object=None, max_pending=1000, cur=None):
        cur = cur or self.cur
        cur.execute("SELECT id, object_key FROM storage_volume_reserve_upload("
                    "%s,%s,%s,%s,NULL,NULL,7200,600,%s,%s,%s,%s,%s,%s)",
                    (user, vol, path, size, size if max_object is None else max_object, budget, max_pending,
                     per_min, per_hour, cust))
        return dict(zip(("id", "object_key"), cur.fetchone()))

    def committed_file(self, user, vol, path, size):
        up = self.reserve2(user, vol, path, size)
        self.commit(user, vol, up["id"], size)
        return up

    def charge(self, user, vol, paths, cust=10**12, total=10**12, cur=None):
        cur = cur or self.cur
        cur.execute("SELECT storage_volume_charge_download(%s, %s, %s, %s, %s)", (user, vol, paths, cust, total))
        return cur.fetchone()[0]

    def egress(self, user):
        self.cur.execute("SELECT COALESCE(sum(bytes), 0) FROM storage_volume_egress_monthly WHERE user_id = %s", (user,))
        return self.cur.fetchone()[0]

    def run_threads(self, n, fn):
        results, lock = [], threading.Lock()

        def worker(i):
            conn = self.connect()
            try:
                fn(i, conn.cursor())
                outcome = "ok"
            except psycopg2.Error as err:
                outcome = err.pgcode
            finally:
                conn.close()
            with lock:
                results.append(outcome)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(n)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        return results

    # rate limits
    def test_rate_limit_per_minute(self):
        vol, other = self.volume("alice", 5), self.volume("bob", 5)
        for i in range(5):
            up = self.reserve2("alice", vol, f"m{i}", per_min=5, per_hour=30)
            if i == 0:  # aborted reservations still count
                self.cur.execute("SELECT storage_volume_abort_upload('alice', %s, %s)", (vol, up["id"]))
        self.assert_sqlstate("IXR01", self.reserve2, "alice", vol, "m5", per_min=5, per_hour=30)
        self.reserve2("bob", other, "m0", per_min=5, per_hour=30)  # per customer
        self.cur.execute("SELECT storage_volume_reservation_retry_after('alice', 5, 30)")
        wait = self.cur.fetchone()[0]
        self.assertTrue(1 <= wait <= 60, wait)
        self.cur.execute("UPDATE storage_volume_files SET created_at = created_at - interval '61 seconds' "
                         "WHERE user_id = 'alice'")
        self.reserve2("alice", vol, "m5", per_min=5, per_hour=30)  # the window moved on

    def test_rate_limit_per_hour(self):
        vol = self.volume("alice", 5)
        for i in range(30):
            self.reserve2("alice", vol, f"h{i}", per_hour=30)
        self.assert_sqlstate("IXR02", self.reserve2, "alice", vol, "h30", per_hour=30)
        self.cur.execute("SELECT storage_volume_reservation_retry_after('alice', NULL, 30)")
        self.assertTrue(3500 <= self.cur.fetchone()[0] <= 3600)
        self.cur.execute("UPDATE storage_volume_files SET created_at = now() - interval '61 minutes' "
                         "WHERE id = (SELECT id FROM storage_volume_files WHERE user_id = 'alice' ORDER BY created_at LIMIT 1)")
        self.reserve2("alice", vol, "h30", per_hour=30)

    def test_rate_limit_holds_under_concurrency(self):
        vols = [self.volume("alice", 5)]
        results = self.run_threads(20, lambda i, cur: self.reserve2("alice", vols[0], f"c{i}", per_min=5, per_hour=30, cur=cur))
        self.assertEqual((results.count("ok"), results.count("IXR01")), (5, 15))

    def test_rate_window_correct_in_non_utc_session(self):
        vol = self.volume("alice", 5)
        self.cur.execute("SET TIME ZONE 'Asia/Kolkata'")
        try:
            for i in range(5):
                self.reserve2("alice", vol, f"tz{i}", per_min=5)
            self.assert_sqlstate("IXR01", self.reserve2, "alice", vol, "tz5", per_min=5)
        finally:
            self.cur.execute("RESET TIME ZONE")

    # per-customer storage cap
    def test_customer_cap(self):
        vol, other = self.volume("alice", 5), self.volume("bob", 5)
        first = self.reserve2("alice", vol, "a", 1, cust=250, max_object=100)
        self.reserve2("alice", vol, "b", 1, cust=250, max_object=100)
        self.assert_sqlstate("IXQ04", self.reserve2, "alice", vol, "c", 1, cust=250, max_object=100)
        self.reserve2("bob", other, "a", 1, cust=250, max_object=100)  # per customer
        self.commit("alice", vol, first["id"], 1)  # verified size replaces the worst-case charge
        self.reserve2("alice", vol, "c", 1, cust=250, max_object=100)
        # replaced versions count until physically deleted (same rule as the aggregate, D4)
        self.cur.execute("SELECT sum(charged_bytes) FROM storage_volume_files WHERE user_id = 'alice'")
        self.assertEqual(self.cur.fetchone()[0], 201)

    def test_customer_cap_holds_under_concurrency(self):
        vol = self.volume("alice", 5)
        results = self.run_threads(10, lambda i, cur: self.reserve2(
            "alice", vol, f"p{i}", 1, cust=500, max_object=100, cur=cur))
        self.assertEqual((results.count("ok"), results.count("IXQ04")), (5, 5))

    # volume count
    def test_max_three_volumes_per_customer(self):
        vols = [self.volume("dave") for _ in range(3)]
        with self.assertRaises(psycopg2.Error) as ctx:
            self.volume("dave")
        self.assertEqual(ctx.exception.pgcode, "IXV03")
        self.volume("erin")  # per customer
        self.cur.execute("UPDATE storage_volumes SET status = 'deleting' WHERE id = %s", (vols[0],))
        self.volume("dave")  # a volume being deleted no longer counts

    def test_volume_cap_holds_under_concurrency(self):
        def create(i, cur):
            cur.execute("INSERT INTO storage_volumes (user_id, name, capacity_gb) VALUES ('erin', %s, 1)", (f"cc{i}",))
        results = self.run_threads(10, create)
        self.assertEqual((results.count("ok"), results.count("IXV03")), (3, 7))

    # egress
    def test_download_charging(self):
        vol = self.volume("alice")
        self.committed_file("alice", vol, "a.bin", 100)
        self.committed_file("alice", vol, "b.bin", 50)
        pending = self.reserve2("alice", vol, "pending.bin", 999)  # uncommitted: never downloadable
        out = self.charge("alice", vol, ["a.bin", "a.bin", "b.bin", "nope.bin", "pending.bin"])
        self.assertEqual(out["charged_bytes"], 150)  # deduplicated, committed only
        self.assertEqual(sorted(f["path"] for f in out["files"]), ["a.bin", "b.bin"])
        self.assertEqual(out["missing"], ["nope.bin", "pending.bin"])
        self.assertEqual({f["object_key"] for f in out["files"]} & {pending["object_key"]}, set())
        self.assertEqual(self.egress("alice"), 150)
        self.charge("alice", vol, ["a.bin"])
        self.assertEqual(self.egress("alice"), 250)

    def test_download_budgets_refuse_without_charging(self):
        vol, other = self.volume("alice"), self.volume("bob")
        self.committed_file("alice", vol, "a.bin", 100)
        self.committed_file("bob", other, "a.bin", 100)
        self.charge("alice", vol, ["a.bin"], cust=150)
        self.assert_sqlstate("IXD01", self.charge, "alice", vol, ["a.bin"], cust=150)
        self.assertEqual(self.egress("alice"), 100)  # nothing charged on refusal
        self.assert_sqlstate("IXD02", self.charge, "bob", other, ["a.bin"], total=150)  # platform total spans customers
        self.assertEqual(self.egress("bob"), 0)
        self.assert_sqlstate("IXV01", self.charge, "bob", vol, ["a.bin"])  # another customer's volume
        self.cur.execute("UPDATE storage_volumes SET status = 'deleting' WHERE id = %s", (vol,))
        self.assert_sqlstate("IXV02", self.charge, "alice", vol, ["a.bin"])
        self.assert_sqlstate("22023", self.charge, "bob", other, [])
        self.assert_sqlstate("22023", self.charge, "bob", other, [f"p{i}" for i in range(101)])
        with self.assertRaises(psycopg2.Error) as ctx:
            self.cur.execute("SELECT storage_volume_charge_download('bob', %s, ARRAY['a.bin'], NULL, 1000)", (other,))
        self.assertEqual(ctx.exception.pgcode, "22023")  # limits are mandatory: no unlimited default

    def test_download_charging_holds_under_concurrency(self):
        vol = self.volume("alice")
        self.committed_file("alice", vol, "a.bin", 100)
        results = self.run_threads(20, lambda i, cur: self.charge("alice", vol, ["a.bin"], total=1000, cur=cur))
        self.assertEqual((results.count("ok"), results.count("IXD02")), (10, 10))
        self.assertEqual(self.egress("alice"), 1000)

    def test_only_current_month_counts(self):
        vol = self.volume("alice")
        self.committed_file("alice", vol, "a.bin", 100)
        self.cur.execute("INSERT INTO storage_volume_egress_monthly (user_id, month, bytes) "
                         "VALUES ('alice', (date_trunc('month', now() AT TIME ZONE 'UTC') - interval '1 month')::date, 10000)")
        out = self.charge("alice", vol, ["a.bin"], cust=150)
        self.assertEqual(out["customer_bytes"], 100)
        with self.assertRaises(pg_errors.CheckViolation):
            self.cur.execute("INSERT INTO storage_volume_egress_monthly (user_id, month, bytes) VALUES ('alice', '2026-11-15', 1)")

    # maintenance + usage
    def test_maintenance_records(self):
        self.cur.execute("SELECT run_count, last_result FROM storage_volume_record_maintenance('cleanup', %s::jsonb)",
                         (json.dumps({"deleted": 1}),))
        self.assertEqual(self.cur.fetchone(), (1, {"deleted": 1}))
        self.cur.execute("SELECT run_count, last_result, last_run_at > now() - interval '1 minute' "
                         "FROM storage_volume_record_maintenance('cleanup', '{\"deleted\": 2}'::jsonb)")
        self.assertEqual(self.cur.fetchone(), (2, {"deleted": 2}, True))
        with self.assertRaises(pg_errors.CheckViolation):
            self.cur.execute("SELECT storage_volume_record_maintenance('Bad Name!', '{}'::jsonb)")

    def test_usage_views(self):
        vol, bvol = self.volume("alice", 5), self.volume("bob", 5)
        self.committed_file("alice", vol, "a.bin", 100)
        self.reserve2("alice", vol, "pending.bin", 1, max_object=50)
        self.committed_file("bob", bvol, "b.bin", 10)
        self.charge("alice", vol, ["a.bin"])
        self.cur.execute("SELECT user_id, volumes, committed_bytes, unverified_charged_bytes, charged_bytes, "
                         "uncommitted_uploads, egress_bytes_this_month FROM storage_volume_usage_by_customer "
                         "ORDER BY charged_bytes DESC")
        rows = self.cur.fetchall()
        self.assertEqual(rows[0], ("alice", 1, 100, 50, 150, 1, 100))
        self.assertEqual(rows[1], ("bob", 1, 10, 0, 10, 0, 0))
        self.cur.execute("SELECT customers, volumes, committed_bytes, charged_bytes, egress_bytes_this_month "
                         "FROM storage_volume_usage_totals")
        self.assertEqual(self.cur.fetchone(), (2, 2, 110, 160, 100))

    def test_public_roles_cannot_reach_017_objects(self):
        statements = [
            "SELECT 1 FROM storage_volume_egress_monthly",
            "SELECT 1 FROM storage_volume_maintenance",
            "SELECT 1 FROM storage_volume_usage_by_customer",
            "SELECT 1 FROM storage_volume_usage_totals",
            "SELECT storage_volume_reservation_retry_after('a', 1, 1)",
            f"SELECT storage_volume_charge_download('a', '{uuid.uuid4()}', ARRAY['x'], 1, 1)",
            "SELECT storage_volume_record_maintenance('cleanup', '{}'::jsonb)",
        ]
        for role in ("anon", "authenticated"):
            for stmt in statements:
                self.cur.execute(f"SET ROLE {role}")
                with self.assertRaises(pg_errors.InsufficientPrivilege, msg=(role, stmt)):
                    self.cur.execute(stmt)
                self.cur.execute("RESET ROLE")
        self.cur.execute("SET ROLE service_role")
        for stmt in statements[:5]:
            self.cur.execute(stmt)
        self.cur.execute("RESET ROLE")

    def test_functions_are_invoker_with_fixed_search_path(self):
        self.cur.execute("""SELECT proname, prosecdef, proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                            WHERE nspname = 'public' AND proname LIKE 'storage_volume%'""")
        rows = self.cur.fetchall()
        self.assertGreaterEqual(len(rows), 11)
        for name, definer, config in rows:
            self.assertFalse(definer, name)
            self.assertIn("search_path=public, pg_temp", config or [], name)
        self.cur.execute("SELECT count(*) FROM pg_proc WHERE proname = 'storage_volume_reserve_upload'")
        self.assertEqual(self.cur.fetchone()[0], 1)  # the 015 signature was replaced, not overloaded


@unittest.skipIf(SKIP is not None, SKIP or "")
class TestCleanupEndpointEndToEnd(_PgDatabase):
    """P2e: POST /api/v1/internal/storage/cleanup running the real cleanup on the real SQL, with the fake Supabase
    storage that enforces token rules (path-bound, no overwrite, reusable until expiry)."""

    MIGRATION_FILES = p1.P2D_MIGRATIONS
    TOKEN = "e2e-cleanup-token-0123456789abcdef"

    def setUp(self):
        import asyncio
        import hashlib
        import os
        from unittest import mock
        from fastapi.testclient import TestClient
        from inference import volume_cleanup as vc
        from inference.main import app
        from storage.service import StorageService
        from storage.sync_service import VolumeSyncService
        super().setUp()
        self.run_async, self.vc, self.app = asyncio.run, vc, app
        self.store, self.repo = p1._make_fake_storage(), p1.PgRepo(self.dsn)
        self.sync = VolumeSyncService(repository=self.repo, provider=self.store, budget_bytes=10_000,
                                      max_file_bytes=p1.BUCKET_LIMIT, max_pending_uploads=5,
                                      reservations_per_minute=1000, reservations_per_hour=1000,
                                      customer_max_bytes=10_000)
        self.volumes = StorageService(repository=self.repo, provider=self.store)
        self.vol = self.volume("alice", 1)
        self.cur.execute("UPDATE storage_volumes SET provider_volume_ref = %s WHERE id = %s", (f"alice/{self.vol}", self.vol))
        vc.runner.reset()
        self.runner_clock = [50_000.0]
        for patcher in (mock.patch.object(vc.runner, "clock", lambda: self.runner_clock[0]),
                        mock.patch.dict(os.environ, {vc.TOKEN_HASH_ENV: hashlib.sha256(self.TOKEN.encode()).hexdigest()})):
            patcher.start()
            self.addCleanup(patcher.stop)
        app.dependency_overrides[vc.get_cleanup_service] = lambda: self.sync
        self.addCleanup(app.dependency_overrides.clear)
        self.client = TestClient(app)

    def advance(self, seconds):
        """Time passes for storage URLs, the database deadlines and the endpoint's rate limit."""
        self.store.clock += seconds
        self.shift_back(seconds)
        self.runner_clock[0] += seconds

    def cleanup(self):
        res = self.client.post("/api/v1/internal/storage/cleanup", headers={"Authorization": f"Bearer {self.TOKEN}"})
        self.assertEqual(res.status_code, 200, res.text)
        body = res.json()
        self.assertEqual(set(body), {"ok", *self.vc.RESULT_KEYS})  # counts only
        return body

    def rows(self):
        self.cur.execute("SELECT status, count(*) FROM storage_volume_files GROUP BY status")
        return dict(self.cur.fetchall())

    def test_expired_reservation_then_expired_url_then_nothing_left(self):
        up = self.run_async(self.sync.reserve_upload("alice", self.vol, "late.bin", 5))
        self.store.upload(up["upload_url"], b"12345")  # uploaded but never committed
        self.advance(p1.URL_LIFETIME + p1.SIGNING_DELAY + 10)  # reservation expired, URL inside its grace window
        first = self.cleanup()
        self.assertEqual((first["expired"], first["deleted"]), (1, 0))  # never reaped while the URL may still write
        self.assertIn(up["object_key"], self.store.objects)
        self.advance(600)
        second = self.cleanup()
        self.assertEqual((second["expired"], second["deleted"], second["failed"]), (0, 1, 0))
        self.assertEqual((self.store.objects, self.rows()), ({}, {}))
        self.advance(61)
        self.assertEqual({k: v for k, v in self.cleanup().items() if k != "ok"},
                         dict.fromkeys(self.vc.RESULT_KEYS, 0))  # repeated run: nothing to do

    def test_partial_failure_keeps_rows_and_the_next_run_finishes(self):
        for name in ("a.bin", "b.bin"):
            up = self.run_async(self.sync.reserve_upload("alice", self.vol, name, 1))
            self.store.upload(up["upload_url"], b"x")
            self.run_async(self.sync.abort_upload("alice", self.vol, up["id"]))
        self.advance(p1.URL_LIFETIME + 700)
        real_remove = self.store.remove_objects

        def broken(keys):
            from storage.base import StorageProviderUnavailableError
            raise StorageProviderUnavailableError("down")

        self.store.remove_objects = broken
        failed = self.cleanup()
        self.assertEqual((failed["deleted"], failed["failed"]), (0, 2))
        self.assertEqual(self.rows(), {"garbage": 2})          # tracking kept for the retry
        self.assertEqual(len(self.store.objects), 2)
        self.store.remove_objects = real_remove
        self.advance(61)
        done = self.cleanup()
        self.assertEqual((done["deleted"], done["failed"]), (2, 0))
        self.assertEqual((self.store.objects, self.rows()), ({}, {}))

    def test_pending_volume_deletion_is_finished_after_urls_expire(self):
        from storage.service import StorageDeletionPendingError
        up = self.run_async(self.sync.reserve_upload("alice", self.vol, "x.bin", 5))
        with self.assertRaises(StorageDeletionPendingError):
            self.run_async(self.volumes.delete_volume("alice", self.vol))
        self.store.upload(up["upload_url"], b"12345")  # arrives after the delete request
        self.assertEqual(self.cleanup()["volumes_pending"], 1)
        self.advance(p1.URL_LIFETIME + 700)
        self.assertEqual(self.cleanup()["volumes_deleted"], 1)
        self.cur.execute("SELECT count(*) FROM storage_volumes WHERE id = %s", (self.vol,))
        self.assertEqual((self.cur.fetchone()[0], self.store.objects), (0, {}))

    def test_rate_limit_and_maintenance_record(self):
        self.cur.execute("SELECT COALESCE(max(run_count), 0) FROM storage_volume_maintenance WHERE name = 'cleanup'")
        before = self.cur.fetchone()[0]
        self.cleanup()
        res = self.client.post("/api/v1/internal/storage/cleanup", headers={"Authorization": f"Bearer {self.TOKEN}"})
        self.assertEqual(res.status_code, 429)  # the refused run is not executed or recorded
        self.cur.execute("SELECT run_count, last_run_at > now() - interval '1 minute' FROM storage_volume_maintenance "
                         "WHERE name = 'cleanup'")
        self.assertEqual(self.cur.fetchone(), (before + 1, True))


@unittest.skipIf(SKIP is not None, SKIP or "")
class TestDownloadAccountingEndToEnd(_PgDatabase):
    """P2d: the real VolumeSyncService on the real 017/018 SQL; only URL signing is faked."""

    MIGRATION_FILES = p1.P2D_MIGRATIONS
    LIMITS = {"INFERXE_VOLUME_EGRESS_BYTES_PER_CUSTOMER": "10000", "INFERXE_VOLUME_EGRESS_BYTES_TOTAL": "100000"}

    def setUp(self):
        import asyncio
        import os
        from unittest import mock
        from storage.supabase_sync_provider import SupabaseSyncStorageProvider
        from storage.sync_service import VolumeSyncService
        super().setUp()
        self.cur.execute("DELETE FROM storage_volume_egress_monthly")
        self.run_async, self.mock = asyncio.run, mock
        self.provider = mock.MagicMock(spec=SupabaseSyncStorageProvider)
        self.provider.sign_download_url.side_effect = lambda key, ttl, download_name=None: f"https://s/{key}?ttl={ttl}"
        self.sync = VolumeSyncService(repository=p1.PgRepo(self.dsn), provider=self.provider, budget_bytes=10**9,
                                      max_file_bytes=50_000_000, max_pending_uploads=3, reservations_per_minute=1000,
                                      reservations_per_hour=1000, customer_max_bytes=10**9)
        patcher = mock.patch.dict(os.environ, self.LIMITS)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.vol = self.volume("alice")
        for path, size in (("data/a.bin", 100), ("data/café.bin", 50)):  # stored NFC, as the service writes
            self.commit("alice", self.vol, self.reserve("alice", self.vol, path, size)["id"], size)

    def download(self, paths, user="alice", vol=None):
        return self.run_async(self.sync.request_downloads(user, vol or self.vol, paths))

    def egress(self, user="alice"):
        self.cur.execute("SELECT COALESCE(sum(bytes), 0) FROM storage_volume_egress_monthly WHERE user_id = %s", (user,))
        return self.cur.fetchone()[0]

    def test_repeated_downloads_are_charged_each_time(self):
        for expected in (100, 200, 300):
            self.download(["data/a.bin"])
            self.assertEqual(self.egress(), expected)

    def test_duplicates_and_nfd_spelling_charge_once_against_the_stored_file(self):
        out = self.download(["data/café.bin", "data/café.bin", "data/a.bin", "data/a.bin"])
        self.assertEqual(sorted(f["path"] for f in out["files"]), ["data/a.bin", "data/café.bin"])
        self.assertEqual((out["egress"]["charged_bytes"], self.egress()), (150, 150))

    def test_budget_exhaustion_refuses_without_url_or_charge(self):
        from storage.sync_service import StorageDownloadBudgetError
        with self.mock.patch.dict("os.environ", {"INFERXE_VOLUME_EGRESS_BYTES_PER_CUSTOMER": "150"}):
            self.download(["data/a.bin"])
            calls = self.provider.sign_download_url.call_count
            with self.assertRaises(StorageDownloadBudgetError):
                self.download(["data/a.bin"])
        self.assertEqual(self.egress(), 100)
        self.assertEqual(self.provider.sign_download_url.call_count, calls)  # no URL for the refused request

    def test_other_customers_volume_and_missing_limits_charge_nothing(self):
        from storage.service import StorageNotFoundError, StorageServiceUnavailableError
        with self.assertRaises(StorageNotFoundError):
            self.download(["data/a.bin"], user="bob")
        with self.mock.patch.dict("os.environ", {"INFERXE_VOLUME_EGRESS_BYTES_TOTAL": ""}):
            with self.assertLogs("inferxe.storage.sync", level="ERROR"):
                with self.assertRaises(StorageServiceUnavailableError):
                    self.download(["data/a.bin"])
        self.assertEqual((self.egress("alice"), self.egress("bob")), (0, 0))
        self.provider.sign_download_url.assert_not_called()

    def test_concurrent_downloads_respect_the_platform_limit_exactly(self):
        import threading
        from storage.sync_service import StorageDownloadBudgetError
        results, lock = [], threading.Lock()

        def worker():
            try:
                self.download(["data/a.bin"])
                outcome = "ok"
            except StorageDownloadBudgetError:
                outcome = "refused"
            with lock:
                results.append(outcome)

        with self.mock.patch.dict("os.environ", {"INFERXE_VOLUME_EGRESS_BYTES_TOTAL": "1000"}):
            threads = [threading.Thread(target=worker) for _ in range(20)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
        self.assertEqual((results.count("ok"), results.count("refused")), (10, 10))
        self.assertEqual(self.egress(), 1000)
        self.assertEqual(self.provider.sign_download_url.call_count, 10)  # URLs only for charged requests

    def test_signing_failure_refunds_exactly(self):
        from storage.base import StorageProviderUnavailableError
        from storage.service import StorageServiceUnavailableError
        self.download(["data/a.bin"])  # 100 already charged this month
        self.provider.sign_download_url.side_effect = StorageProviderUnavailableError("down")
        with self.assertRaises(StorageServiceUnavailableError) as ctx:
            self.download(["data/a.bin", "data/café.bin"])
        self.assertIn("refunded", ctx.exception.message)
        self.assertEqual(self.egress(), 100)  # the failed request's 150 came back, the earlier 100 stays

    def test_refund_rules(self):
        self.download(["data/a.bin"])
        self.cur.execute("SELECT month FROM storage_volume_egress_monthly WHERE user_id = 'alice'")
        month = self.cur.fetchone()[0]
        self.cur.execute("SELECT storage_volume_refund_download('alice', %s, 1000)", (month,))
        self.assertEqual(self.cur.fetchone()[0], 0)  # never below zero
        self.cur.execute("SELECT storage_volume_refund_download('alice', '2026-01-01', 5)")
        self.assertEqual(self.cur.fetchone()[0], 0)  # no row for that month: nothing to refund
        for args in (("alice", "2026-12-15", 5), ("alice", str(month), -1), (None, str(month), 1)):
            with self.assertRaises(psycopg2.Error) as err:
                self.cur.execute("SELECT storage_volume_refund_download(%s, %s::date, %s)", args)
            self.assertEqual(err.exception.pgcode, "22023", args)
        for role in ("anon", "authenticated"):
            self.cur.execute(f"SET ROLE {role}")
            with self.assertRaises(pg_errors.InsufficientPrivilege):
                self.cur.execute("SELECT storage_volume_refund_download('alice', '2026-12-01', 1)")
            self.cur.execute("RESET ROLE")

    def test_urls_requested_with_60_second_lifetime(self):
        out = self.download(["data/a.bin"])
        self.assertTrue(out["files"][0]["url"].endswith("?ttl=60"))


if __name__ == "__main__":
    unittest.main()
