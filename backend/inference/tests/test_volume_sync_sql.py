"""
test_volume_sync_sql.py
=======================
Migrations 013 + 015 + 016 against a REAL local PostgreSQL: ownership, path constraint, volume capacity,
aggregate budget, replacement accounting, expiry, abort, concurrency, cascade deletes, API key scope rules
and RLS/grants.

Skipped unless INFERXE_TEST_PG_DSN points at a loopback server, e.g. a throwaway container:
  docker run -d --rm --name pg-volume-test -e POSTGRES_HOST_AUTH_METHOD=trust -p 55432:5432 postgres:17-alpine
  INFERXE_TEST_PG_DSN=postgresql://postgres@127.0.0.1:55432/postgres pytest backend/inference/tests/test_volume_sync_sql.py
A temporary database is created and dropped; nothing else on the server is touched.
"""

import json
import os
import threading
import unittest
import uuid
from pathlib import Path
from urllib.parse import urlparse

DSN = os.getenv("INFERXE_TEST_PG_DSN", "")
MIGRATIONS = Path(__file__).resolve().parents[3] / "database" / "migrations"
GB = 1_000_000_000

try:
    import psycopg2
    from psycopg2 import errors as pg_errors
except ImportError:  # pragma: no cover
    psycopg2 = None

_LOOPBACK = {"localhost", "127.0.0.1", "::1"}

STUBS = """
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
END $$;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
CREATE TABLE public.profiles (user_id TEXT PRIMARY KEY);
CREATE TABLE public.deployments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id TEXT NOT NULL REFERENCES public.profiles(user_id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'running');
CREATE TABLE public.api_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id TEXT NOT NULL, name TEXT, key_prefix TEXT, secret_hash TEXT, status TEXT DEFAULT 'active',
    created_at TIMESTAMPTZ DEFAULT now(), expires_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ);
CREATE FUNCTION public.set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = timezone('utc'::text, now()); RETURN NEW; END $$;
"""


def _skip_reason():
    if psycopg2 is None:
        return "psycopg2 not installed"
    if not DSN:
        return "INFERXE_TEST_PG_DSN not set (real PostgreSQL tests are opt-in)"
    if urlparse(DSN).hostname not in _LOOPBACK:
        return "INFERXE_TEST_PG_DSN must point at a loopback server"
    return None


P1_MIGRATIONS = ("013_persistent_storage_volumes.sql", "015_persistent_volume_files.sql", "016_api_key_scopes.sql")
P2_MIGRATIONS = P1_MIGRATIONS + ("017_persistent_volume_limits.sql",)
P2D_MIGRATIONS = P2_MIGRATIONS + ("018_persistent_volume_download_refund.sql",)


class _PgDatabase(unittest.TestCase):
    """Throwaway database with the stubs and migrations applied, plus helpers. Holds no tests itself."""

    MIGRATION_FILES = P1_MIGRATIONS

    @classmethod
    def setUpClass(cls):
        cls.dbname = f"inferxe_p1_{uuid.uuid4().hex[:10]}"
        admin = psycopg2.connect(DSN)
        admin.autocommit = True
        admin.cursor().execute(f'CREATE DATABASE "{cls.dbname}"')
        admin.close()
        cls.dsn = urlparse(DSN)._replace(path=f"/{cls.dbname}").geturl()
        conn = cls.connect()
        cur = conn.cursor()
        cur.execute(STUBS)
        for name in cls.MIGRATION_FILES * 2:
            cur.execute((MIGRATIONS / name).read_text(encoding="utf-8"))  # twice: migrations must be re-runnable
        cur.execute("INSERT INTO profiles VALUES ('alice'), ('bob'), ('carol')")
        conn.close()

    @classmethod
    def tearDownClass(cls):
        admin = psycopg2.connect(DSN)
        admin.autocommit = True
        admin.cursor().execute(f'DROP DATABASE IF EXISTS "{cls.dbname}" WITH (FORCE)')
        admin.close()

    @classmethod
    def connect(cls):
        conn = psycopg2.connect(cls.dsn)
        conn.autocommit = True
        return conn

    def setUp(self):
        self.conn = self.connect()
        self.cur = self.conn.cursor()
        self.cur.execute("DELETE FROM storage_volume_files; DELETE FROM storage_volumes;")

    def tearDown(self):
        self.conn.close()

    # helpers
    def volume(self, user="alice", capacity_gb=1, status="available"):
        self.cur.execute(
            "INSERT INTO storage_volumes (user_id, name, capacity_gb, status) VALUES (%s, %s, %s, %s) RETURNING id",
            (user, f"v-{uuid.uuid4().hex[:8]}", capacity_gb, status))
        return str(self.cur.fetchone()[0])

    def reserve(self, user, vol, path, size, budget=100 * GB, ttl=7200, grace=600, max_object=None,
                max_pending=1000, cur=None):
        cur = cur or self.cur
        cur.execute("SELECT id, object_key, status FROM storage_volume_reserve_upload("
                    "%s,%s,%s,%s,NULL,NULL,%s,%s,%s,%s,%s)",
                    (user, vol, path, size, ttl, grace, size if max_object is None else max_object, budget, max_pending))
        return dict(zip(("id", "object_key", "status"), cur.fetchone()))

    def charged(self):
        self.cur.execute("SELECT COALESCE(sum(charged_bytes), 0) FROM storage_volume_files")
        return self.cur.fetchone()[0]

    def shift_back(self, seconds):
        """Simulate time passing for the database: move every deadline into the past."""
        self.cur.execute("UPDATE storage_volume_files SET expires_at = expires_at - make_interval(secs => %s), "
                         "url_expires_at = url_expires_at - make_interval(secs => %s)", (seconds, seconds))

    def commit(self, user, vol, upload_id, size, cur=None):
        cur = cur or self.cur
        cur.execute("SELECT storage_volume_commit_upload(%s,%s,%s,%s)", (user, vol, upload_id, size))
        return cur.fetchone()[0]

    def assert_sqlstate(self, code, fn, *args, **kw):
        with self.assertRaises(psycopg2.Error) as ctx:
            fn(*args, **kw)
        self.assertEqual(ctx.exception.pgcode, code)

    def status_counts(self, vol):
        self.cur.execute("SELECT status, count(*) FROM storage_volume_files WHERE volume_id = %s GROUP BY 1", (vol,))
        return dict(self.cur.fetchall())

    def used_bytes(self, vol):
        self.cur.execute("SELECT used_bytes FROM storage_volumes WHERE id = %s", (vol,))
        return self.cur.fetchone()[0]



@unittest.skipIf(_skip_reason() is not None, _skip_reason() or "")
class TestVolumeFilesSql(_PgDatabase):
    # ownership & keys
    def test_object_key_is_generated_and_ownership_enforced(self):
        vol = self.volume("alice")
        up = self.reserve("alice", vol, "data/a.bin", 10)
        self.assertEqual(up["object_key"], f"alice/{vol}/{up['id']}")
        self.assert_sqlstate("IXV01", self.reserve, "bob", vol, "x", 1)          # bob cannot reserve in alice's volume
        self.assert_sqlstate("IXV01", self.commit, "bob", vol, up["id"], 10)     # nor commit her upload
        bob_vol = self.volume("bob")
        self.assert_sqlstate("IXF01", self.commit, "bob", bob_vol, up["id"], 10)  # upload id from another volume
        with self.assertRaises(pg_errors.CheckViolation):  # keys can never point outside <user>/<volume>/<id>
            self.cur.execute("UPDATE storage_volume_files SET object_key = 'bob/evil' WHERE id = %s", (up["id"],))

    def test_path_constraint_is_defence_in_depth(self):
        vol = self.volume()
        for bad in ("../x", "/abs", "a/../b", "a//b", "a/", "a\\b", ".", "a\nb"):
            with self.assertRaises(pg_errors.CheckViolation, msg=bad):
                self.reserve("alice", vol, bad, 1)

    def test_status_gate(self):
        vol = self.volume(status="deleting")
        self.assert_sqlstate("IXV02", self.reserve, "alice", vol, "a", 1)

    # quota
    def test_volume_capacity(self):
        vol = self.volume(capacity_gb=1)
        self.reserve("alice", vol, "a", 600_000_000)
        self.assert_sqlstate("IXQ01", self.reserve, "alice", vol, "b", 500_000_000)
        self.reserve("alice", vol, "c", 400_000_000)  # exactly at capacity

    def test_aggregate_budget_spans_customers_and_counts_garbage(self):
        a, b = self.volume("alice", 5), self.volume("bob", 5)
        up = self.reserve("alice", a, "x", 700, budget=1000)
        self.assert_sqlstate("IXQ02", self.reserve, "bob", b, "y", 400, budget=1000)
        self.cur.execute("SELECT storage_volume_abort_upload('alice', %s, %s)", (a, up["id"]))
        self.assertTrue(self.cur.fetchone()[0])
        # garbage still occupies the bucket until cleanup deletes it -> budget still exhausted
        self.assert_sqlstate("IXQ02", self.reserve, "bob", b, "y", 400, budget=1000)
        # but alice's volume capacity is freed immediately
        self.cur.execute("DELETE FROM storage_volume_files WHERE status = 'garbage'")
        self.reserve("bob", b, "y", 400, budget=1000)

    def test_replacement_aggregate_counts_old_object_until_physically_deleted(self):  # D4
        vol = self.volume(capacity_gb=1)
        first = self.reserve("alice", vol, "model.bin", 100, budget=150)
        self.assertIsNone(self.commit("alice", vol, first["id"], 100)["replaced_object_key"])
        self.assertEqual(self.used_bytes(vol), 100)
        # no replacement discount in the aggregate: old 100 + new 100 > 150
        self.assert_sqlstate("IXQ02", self.reserve, "alice", vol, "model.bin", 100, budget=150)
        second = self.reserve("alice", vol, "model.bin", 100, budget=200)
        result = self.commit("alice", vol, second["id"], 100)
        self.assertEqual(result["replaced_object_key"], first["object_key"])
        self.assertEqual(result["file"]["status"], "committed")
        self.assertEqual(self.status_counts(vol), {"committed": 1, "garbage": 1})
        self.assertEqual(self.used_bytes(vol), 100)  # the customer's volume shows only the visible file
        self.assertEqual(self.charged(), 200)        # the bucket still holds both objects
        self.assert_sqlstate("IXQ02", self.reserve, "alice", vol, "other.bin", 1, budget=200)
        # only once the old object is reaped (after its URL expired) is its charge released
        self.shift_back(7200 + 601)
        self.cur.execute("SELECT id FROM storage_volume_list_reapable_garbage(10, NULL)")
        reapable = [r[0] for r in self.cur.fetchall()]
        self.assertEqual(reapable, [first["id"]])
        self.cur.execute("SELECT storage_volume_delete_garbage(%s::uuid[])", (reapable,))
        self.assertEqual(self.cur.fetchone()[0], 1)
        self.assertEqual(self.charged(), 100)
        self.reserve("alice", vol, "other.bin", 100, budget=200)

    def test_volume_capacity_keeps_replacement_discount(self):  # D4: customer view
        vol = self.volume(capacity_gb=1)
        first = self.reserve("alice", vol, "big.bin", 600_000_000)
        self.commit("alice", vol, first["id"], 600_000_000)
        self.reserve("alice", vol, "big.bin", 600_000_000)  # replacing does not need double capacity
        self.assert_sqlstate("IXQ01", self.reserve, "alice", vol, "other.bin", 500_000_000)

    def test_pending_upload_charged_at_max_object_size_until_commit(self):  # D1
        vol = self.volume(capacity_gb=5)
        for i in range(3):
            self.reserve("alice", vol, f"f{i}", 1, budget=1000, max_object=300)
        self.assertEqual(self.charged(), 900)  # 3 x 300, not 3 x 1
        self.assert_sqlstate("IXQ02", self.reserve, "alice", vol, "f3", 1, budget=1000, max_object=300)
        self.cur.execute("SELECT id FROM storage_volume_files WHERE path = 'f0'")
        self.commit("alice", vol, self.cur.fetchone()[0], 1)  # verified size replaces the worst-case charge
        self.assertEqual(self.charged(), 601)
        self.reserve("alice", vol, "f3", 1, budget=1000, max_object=300)
        self.assert_sqlstate("22023", self.reserve, "alice", vol, "x", 301, max_object=300)  # size > max_object

    def test_deadlines_are_correct_in_non_utc_sessions(self):  # D2/D5: no session-time-zone shift
        vol = self.volume()
        self.cur.execute("SET TIME ZONE 'Asia/Kolkata'")
        try:
            up = self.reserve("alice", vol, "a", 1)
            self.cur.execute("SELECT EXTRACT(EPOCH FROM url_expires_at - now()) FROM storage_volume_files WHERE id = %s",
                             (up["id"],))
            self.assertAlmostEqual(float(self.cur.fetchone()[0]), 7800, delta=5)
        finally:
            self.cur.execute("RESET TIME ZONE")

    def test_pending_reservations_capped_per_customer(self):  # D1
        a, b = self.volume("alice"), self.volume("bob")
        a2 = self.volume("alice")
        self.reserve("alice", a, "1", 1, max_pending=2)
        self.reserve("alice", a2, "2", 1, max_pending=2)  # cap spans the customer's volumes
        self.assert_sqlstate("IXQ03", self.reserve, "alice", a, "3", 1, max_pending=2)
        self.reserve("bob", b, "1", 1, max_pending=2)     # other customers unaffected
        self.cur.execute("SELECT id FROM storage_volume_files WHERE volume_id = %s", (a,))
        self.commit("alice", a, self.cur.fetchone()[0], 1)
        self.reserve("alice", a, "3", 1, max_pending=2)   # a committed upload frees its slot

    def test_abort_loop_cannot_bypass_pending_cap(self):  # F1
        vol = self.volume(capacity_gb=5)
        for i in range(2):
            up = self.reserve("alice", vol, f"loop{i}", 1, budget=1000, max_object=100, max_pending=2)
            self.cur.execute("SELECT storage_volume_abort_upload('alice', %s, %s)", (vol, up["id"]))
        # both aborted uploads still hold a charge and a live URL, so they still count
        self.assert_sqlstate("IXQ03", self.reserve, "alice", vol, "loop2", 1, budget=1000, max_object=100, max_pending=2)
        self.cur.execute("UPDATE storage_volume_files SET expires_at = now() - interval '1 second' "
                         "WHERE status = 'pending'")  # expired reservations count too
        self.assertEqual(self.charged(), 200)
        self.shift_back(7800 + 1)  # URLs expired: the slots come back
        self.reserve("alice", vol, "loop2", 1, budget=1000, max_object=100, max_pending=2)

    def test_url_expiry_is_preserved_and_gates_reaping(self):  # D2, D5
        vol = self.volume()
        up = self.reserve("alice", vol, "a", 1)
        self.cur.execute("SELECT url_expires_at - expires_at, url_expires_at - created_at FROM storage_volume_files "
                         "WHERE id = %s", (up["id"],))
        grace, lifetime = self.cur.fetchone()
        self.assertEqual((grace.total_seconds(), lifetime.total_seconds()), (600, 7800))
        self.cur.execute("SELECT url_expires_at FROM storage_volume_files WHERE id = %s", (up["id"],))
        url_expiry = self.cur.fetchone()[0]
        committed = self.reserve("alice", vol, "b", 1)
        self.commit("alice", vol, committed["id"], 1)
        aborted = self.reserve("alice", vol, "c", 1)
        self.cur.execute("SELECT storage_volume_abort_upload('alice', %s, %s)", (vol, aborted["id"]))
        # reservation expired (commit deadline passed) but the URL is inside its grace window
        self.cur.execute("UPDATE storage_volume_files SET expires_at = now() - interval '1 second' WHERE id = %s", (up["id"],))
        self.cur.execute("SELECT storage_volume_expire_reservations()")
        self.cur.execute("SELECT status, url_expires_at FROM storage_volume_files WHERE id = %s", (up["id"],))
        self.assertEqual(self.cur.fetchone(), ("garbage", url_expiry))  # status changed, URL expiry untouched
        self.cur.execute("SELECT count(*) FROM storage_volume_files WHERE url_expires_at IS NULL")
        self.assertEqual(self.cur.fetchone()[0], 0)  # preserved through commit, abort and expiry
        self.cur.execute("SELECT count(*) FROM storage_volume_list_reapable_garbage(100, NULL)")
        self.assertEqual(self.cur.fetchone()[0], 0)
        self.cur.execute("SELECT storage_volume_delete_garbage(ARRAY(SELECT id FROM storage_volume_files))")
        self.assertEqual(self.cur.fetchone()[0], 0)  # database refuses rows whose URL is live
        self.shift_back(7800 + 1)
        self.cur.execute("SELECT storage_volume_delete_garbage(ARRAY(SELECT id FROM storage_volume_files))")
        self.assertEqual(self.cur.fetchone()[0], 2)  # expired + aborted; committed rows are never deleted
        self.assertEqual(self.status_counts(vol), {"committed": 1})

    def test_live_url_expiry_per_volume(self):  # D3
        vol, other = self.volume(), self.volume()
        self.cur.execute("SELECT storage_volume_live_url_expiry('alice', %s)", (vol,))
        self.assertIsNone(self.cur.fetchone()[0])
        up = self.reserve("alice", vol, "a", 1)
        self.cur.execute("SELECT storage_volume_abort_upload('alice', %s, %s)", (vol, up["id"]))
        self.cur.execute("SELECT storage_volume_live_url_expiry('alice', %s), storage_volume_live_url_expiry('bob', %s),"
                         " storage_volume_live_url_expiry('alice', %s)", (vol, vol, other))
        live, foreign, unrelated = self.cur.fetchone()
        self.assertIsNotNone(live)  # aborted, but its URL can still write
        self.assertIsNone(foreign)
        self.assertIsNone(unrelated)
        self.shift_back(7800 + 1)
        self.cur.execute("SELECT storage_volume_live_url_expiry('alice', %s)", (vol,))
        self.assertIsNone(self.cur.fetchone()[0])

    def test_commit_rejections(self):
        vol = self.volume()
        up = self.reserve("alice", vol, "a", 10)
        self.assert_sqlstate("IXF03", self.commit, "alice", vol, up["id"], 11)
        self.cur.execute("UPDATE storage_volume_files SET expires_at = now() - interval '1 second' WHERE id = %s", (up["id"],))
        self.assert_sqlstate("IXF02", self.commit, "alice", vol, up["id"], 10)
        self.assert_sqlstate("IXF01", self.commit, "alice", vol, str(uuid.uuid4()), 10)

    def test_expire_reservations(self):
        vol = self.volume()
        old, fresh = self.reserve("alice", vol, "a", 1), self.reserve("alice", vol, "b", 1)
        self.cur.execute("UPDATE storage_volume_files SET expires_at = now() - interval '1 minute' WHERE id = %s", (old["id"],))
        self.cur.execute("SELECT storage_volume_expire_reservations()")
        self.assertEqual(self.cur.fetchone()[0], 1)
        self.assertEqual(self.status_counts(vol), {"garbage": 1, "pending": 1})
        self.assert_sqlstate("IXF01", self.commit, "alice", vol, old["id"], 1)
        self.commit("alice", vol, fresh["id"], 1)

    # concurrency
    def test_concurrent_reservations_never_exceed_budget(self):
        vols = [self.volume("alice", 10) for _ in range(20)]
        results, lock = [], threading.Lock()

        def worker(vol):
            conn = self.connect()
            try:
                self.reserve("alice", vol, "big.bin", 100_000_000, budget=GB, cur=conn.cursor())
                outcome = "ok"
            except psycopg2.Error as err:
                outcome = err.pgcode
            finally:
                conn.close()
            with lock:
                results.append(outcome)

        threads = [threading.Thread(target=worker, args=(v,)) for v in vols]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(results.count("ok"), 10)
        self.assertEqual(results.count("IXQ02"), 10)
        self.cur.execute("SELECT sum(size_bytes) FROM storage_volume_files")
        self.assertEqual(self.cur.fetchone()[0], GB)

    def test_concurrent_commits_to_same_path_leave_one_visible_file(self):
        vol = self.volume()
        ups = [self.reserve("alice", vol, "same.txt", 5) for _ in range(6)]
        errors = []

        def worker(up):
            conn = self.connect()
            try:
                self.commit("alice", vol, up["id"], 5, cur=conn.cursor())
            except psycopg2.Error as err:
                errors.append(err.pgcode)
            finally:
                conn.close()

        threads = [threading.Thread(target=worker, args=(u,)) for u in ups]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])
        self.assertEqual(self.status_counts(vol), {"committed": 1, "garbage": 5})
        self.assertEqual(self.used_bytes(vol), 5)

    # deletion
    def test_volume_delete_cascades_file_rows(self):
        vol = self.volume()
        self.commit("alice", vol, self.reserve("alice", vol, "a", 1)["id"], 1)
        self.cur.execute("DELETE FROM storage_volumes WHERE id = %s", (vol,))
        self.cur.execute("SELECT count(*) FROM storage_volume_files WHERE volume_id = %s", (vol,))
        self.assertEqual(self.cur.fetchone()[0], 0)

    # API key scopes (016)
    def test_api_key_scopes(self):
        self.cur.execute("INSERT INTO api_keys (user_id) VALUES ('carol') RETURNING scopes")
        self.assertEqual(self.cur.fetchone()[0], ["inference"])  # existing/new keys default to inference
        with self.assertRaises(pg_errors.CheckViolation):  # volume scopes must expire
            self.cur.execute("INSERT INTO api_keys (user_id, scopes) VALUES ('carol', ARRAY['volumes:read'])")
        with self.assertRaises(pg_errors.CheckViolation):  # unknown scope
            self.cur.execute("INSERT INTO api_keys (user_id, scopes) VALUES ('carol', ARRAY['admin'])")
        with self.assertRaises(pg_errors.CheckViolation):  # empty
            self.cur.execute("INSERT INTO api_keys (user_id, scopes) VALUES ('carol', ARRAY[]::text[])")
        self.cur.execute("INSERT INTO api_keys (user_id, scopes, expires_at) "
                         "VALUES ('carol', ARRAY['volumes:read','volumes:write'], now() + interval '30 days')")

    # RLS / grants
    def test_public_roles_have_no_access(self):
        for role in ("anon", "authenticated"):
            for stmt in ("SELECT 1 FROM storage_volume_files",
                         "SELECT storage_volume_expire_reservations()",
                         f"SELECT storage_volume_abort_upload('a', '{uuid.uuid4()}', '{uuid.uuid4()}')",
                         "SELECT * FROM storage_volume_list_reapable_garbage(1, NULL)",
                         "SELECT storage_volume_delete_garbage(ARRAY[]::uuid[])",
                         f"SELECT storage_volume_live_url_expiry('a', '{uuid.uuid4()}')"):
                self.cur.execute(f"SET ROLE {role}")
                with self.assertRaises(pg_errors.InsufficientPrivilege, msg=(role, stmt)):
                    self.cur.execute(stmt)
                self.cur.execute("RESET ROLE")
        self.cur.execute("SET ROLE service_role")
        self.cur.execute("SELECT storage_volume_expire_reservations()")
        self.cur.execute("RESET ROLE")


# ── End-to-end: real services + real SQL + fake Supabase Storage with real token semantics ──────────────────

URL_LIFETIME = 7200
SIGNING_DELAY = 30   # the URL is signed a little after the reservation row is written
BUCKET_LIMIT = 50


class UploadRefused(Exception):
    pass


def _make_fake_storage():
    import asyncio  # noqa: F401  (used by callers)
    from storage.supabase_sync_provider import SupabaseSyncStorageProvider

    class FakeSupabaseStorage(SupabaseSyncStorageProvider):
        """Object store modelling Supabase signed upload tokens (source-confirmed in P0): bound to one key,
        upsert off (write only while no object exists), reusable until expiry, capped by the bucket limit."""

        def __init__(self):
            super().__init__(bucket="persistent-volumes", transport=lambda *a: (500, {}, b""))
            self.clock, self.objects, self.tokens = 0.0, {}, {}

        def bucket_settings(self):
            return {"public": False, "file_size_limit": BUCKET_LIMIT}

        def sign_upload_url(self, object_key):
            token = uuid.uuid4().hex
            self.tokens[token] = (object_key, self.clock + SIGNING_DELAY + URL_LIFETIME)
            return f"fake://{token}"

        def upload(self, url, data: bytes):
            key, exp = self.tokens[url.removeprefix("fake://")]
            if self.clock >= exp:
                raise UploadRefused("expired")
            if len(data) > BUCKET_LIMIT:
                raise UploadRefused("too large")
            if key in self.objects:
                raise UploadRefused("exists")
            self.objects[key] = data

        def object_size(self, object_key):
            return len(self.objects[object_key]) if object_key in self.objects else None

        def remove_objects(self, object_keys):
            for k in object_keys:
                self.objects.pop(k, None)

        def _list(self, prefix, offset=0, search="", limit=1000):
            names = sorted(k[len(prefix) + 1:] for k in self.objects if k.startswith(prefix + "/"))
            return [{"id": n, "name": n, "metadata": {"size": 1}} for n in names[offset:offset + limit]]

    return FakeSupabaseStorage()


class PgRepo:
    """The subset of SupabaseStorageRepository the services use, executed directly against the real SQL."""

    def __init__(self, dsn):
        self.dsn = dsn

    def _q(self, sql, args=(), one=False):
        from psycopg2.extras import RealDictCursor
        from inference.supabase_storage import _VOLUME_RPC_ERRORS
        conn = psycopg2.connect(self.dsn)
        conn.autocommit = True
        try:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            cur.execute(sql, args)
            rows = [dict(r) for r in cur.fetchall()] if cur.description else []
            return (rows[0] if rows else None) if one else rows
        except psycopg2.Error as err:
            if err.pgcode in _VOLUME_RPC_ERRORS:
                raise _VOLUME_RPC_ERRORS[err.pgcode]() from err
            raise
        finally:
            conn.close()

    def _scalar(self, sql, args=()):
        row = self._q(sql, args, one=True)
        return next(iter(row.values())) if row else None

    # volumes (StorageService)
    def get_volume(self, user_id, volume_id):
        return self._q("SELECT * FROM storage_volumes WHERE id = %s AND user_id = %s", (volume_id, user_id), one=True)

    def get_active_attachments_for_volume(self, user_id, volume_id):
        return self._q("SELECT * FROM storage_attachments WHERE volume_id = %s AND user_id = %s "
                       "AND status IN ('attaching','attached','detaching')", (volume_id, user_id))

    def update_volume(self, user_id, volume_id, fields):
        assert set(fields) == {"status"}
        return self._q("UPDATE storage_volumes SET status = %s WHERE id = %s AND user_id = %s RETURNING *",
                       (fields["status"], volume_id, user_id), one=True)

    def delete_volume(self, user_id, volume_id):
        return bool(self._q("DELETE FROM storage_volumes WHERE id = %s AND user_id = %s RETURNING id",
                            (volume_id, user_id)))

    def get_volume_live_url_expiry(self, user_id, volume_id):
        return self._scalar("SELECT storage_volume_live_url_expiry(%s, %s)", (user_id, volume_id))

    def list_deleting_volumes(self, limit=50):
        return self._q("SELECT id, user_id FROM storage_volumes WHERE status = 'deleting' LIMIT %s", (limit,))

    # files (VolumeSyncService)
    def reserve_volume_upload(self, user_id, volume_id, path, size, sha, ct, ttl, grace, max_obj, budget, max_pending,
                              *, max_per_minute, max_per_hour, customer_max_bytes):
        return self._q("SELECT * FROM storage_volume_reserve_upload(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                       (user_id, volume_id, path, size, sha, ct, ttl, grace, max_obj, budget, max_pending,
                        max_per_minute, max_per_hour, customer_max_bytes), one=True)

    def get_reservation_retry_after(self, user_id, per_minute, per_hour):
        return self._scalar("SELECT storage_volume_reservation_retry_after(%s,%s,%s)", (user_id, per_minute, per_hour))

    def charge_volume_download(self, user_id, volume_id, paths, customer_limit, total_limit):
        return self._scalar("SELECT storage_volume_charge_download(%s, %s, %s, %s, %s)",
                            (user_id, volume_id, list(paths), customer_limit, total_limit))

    def refund_volume_download(self, user_id, month, refund_bytes):
        return self._scalar("SELECT storage_volume_refund_download(%s, %s::date, %s)", (user_id, str(month), refund_bytes))

    def record_volume_maintenance(self, name, result):
        return self._q("SELECT * FROM storage_volume_record_maintenance(%s, %s::jsonb)", (name, json.dumps(result)), one=True)

    def commit_volume_upload(self, user_id, volume_id, upload_id, actual):
        return self._scalar("SELECT storage_volume_commit_upload(%s,%s,%s,%s)", (user_id, volume_id, upload_id, actual))

    def abort_volume_upload(self, user_id, volume_id, upload_id):
        return self._scalar("SELECT storage_volume_abort_upload(%s,%s,%s)", (user_id, volume_id, upload_id))

    def expire_volume_reservations(self):
        return self._scalar("SELECT storage_volume_expire_reservations()")

    def get_volume_file(self, user_id, volume_id, file_id):
        return self._q("SELECT * FROM storage_volume_files WHERE id = %s AND volume_id = %s AND user_id = %s",
                       (file_id, volume_id, user_id), one=True)

    def list_reapable_volume_garbage(self, limit=500, object_keys=None):
        return self._q("SELECT * FROM storage_volume_list_reapable_garbage(%s, %s)", (limit, object_keys))

    def delete_volume_garbage(self, ids):
        return self._scalar("SELECT storage_volume_delete_garbage(%s::uuid[])", (list(ids),))


@unittest.skipIf(_skip_reason() is not None, _skip_reason() or "")
class TestUploadUrlReuseEndToEnd(_PgDatabase):
    """Regression for D1-D5: an old signed upload URL must never produce an untracked or uncharged object."""

    MIGRATION_FILES = P2_MIGRATIONS  # the services pass the 017 limits

    def setUp(self):
        super().setUp()
        import asyncio
        from storage.service import StorageService
        from storage.sync_service import VolumeSyncService
        self.run_async = asyncio.run
        self.store = _make_fake_storage()
        self.repo = PgRepo(self.dsn)
        self.sync = VolumeSyncService(repository=self.repo, provider=self.store, budget_bytes=10_000,
                                      max_file_bytes=BUCKET_LIMIT, max_pending_uploads=5,
                                      reservations_per_minute=1000, reservations_per_hour=1000,
                                      customer_max_bytes=10_000)  # P1 behaviour under test, P2 limits out of the way
        self.volumes = StorageService(repository=self.repo, provider=self.store)
        self.vol = self.volume("alice", capacity_gb=1)
        self.cur.execute("UPDATE storage_volumes SET provider_volume_ref = %s WHERE id = %s",
                         (f"alice/{self.vol}", self.vol))

    # time passes for both the fake storage and the database
    def advance(self, seconds):
        self.store.clock += seconds
        self.shift_back(seconds)

    def assert_every_object_tracked_and_charged(self):
        self.cur.execute("SELECT object_key FROM storage_volume_files")
        tracked = {r[0] for r in self.cur.fetchall()}
        untracked = set(self.store.objects) - tracked
        self.assertEqual(untracked, set(), "object in storage without a tracking row")
        stored = sum(len(v) for v in self.store.objects.values())
        self.assertLessEqual(stored, self.charged(), "stored bytes exceed charged bytes")

    def reserve_file(self, path, size):
        """Service-level reservation (validation, bucket check, signed URL) for alice's volume."""
        return self.run_async(self.sync.reserve_upload("alice", self.vol, path, size))

    def test_url_reuse_after_abort(self):
        up = self.reserve_file("a.txt", 5)
        self.assertTrue(self.run_async(self.sync.abort_upload("alice", self.vol, up["id"])))
        self.assertEqual(self.run_async(self.sync.cleanup())["deleted"], 0)  # URL still live: row kept
        self.store.upload(up["upload_url"], b"x" * 40)  # attacker reuses the aborted URL
        self.assert_every_object_tracked_and_charged()
        self.advance(URL_LIFETIME + SIGNING_DELAY + 1)
        with self.assertRaises(UploadRefused):
            self.store.upload(up["upload_url"], b"y")  # expired in storage...
        self.assert_every_object_tracked_and_charged()  # ...while the database still tracks it (grace window)
        self.advance(600)
        self.assertEqual(self.run_async(self.sync.cleanup())["deleted"], 1)
        self.assertEqual(self.store.objects, {})
        self.assertEqual(self.charged(), 0)

    def test_url_reuse_after_replacement(self):
        v1 = self.reserve_file("model.bin", 5)
        self.store.upload(v1["upload_url"], b"12345")
        self.run_async(self.sync.commit_upload("alice", self.vol, v1["id"]))
        v2 = self.reserve_file("model.bin", 6)
        self.store.upload(v2["upload_url"], b"123456")
        self.run_async(self.sync.commit_upload("alice", self.vol, v2["id"]))
        self.assertIn(v1["object_key"], self.store.objects)  # old object kept while its URL is live...
        with self.assertRaises(UploadRefused) as ctx:
            self.store.upload(v1["upload_url"], b"z" * 50)   # ...so the old URL cannot write
        self.assertEqual(str(ctx.exception), "exists")
        self.assert_every_object_tracked_and_charged()
        self.advance(URL_LIFETIME + 600 + 1)
        self.assertEqual(self.run_async(self.sync.cleanup())["deleted"], 1)
        self.assertEqual(set(self.store.objects), {v2["object_key"]})
        self.assertEqual(self.charged(), 6)
        self.assert_every_object_tracked_and_charged()

    def test_url_reuse_after_volume_deletion(self):
        up = self.reserve_file("late.bin", 5)
        from storage.service import StorageDeletionPendingError
        with self.assertRaises(StorageDeletionPendingError):
            self.run_async(self.volumes.delete_volume("alice", self.vol))
        self.assert_sqlstate("IXV02", self.reserve, "alice", self.vol, "new", 1)  # 'deleting' blocks new URLs
        self.store.upload(up["upload_url"], b"x" * 50)  # lands after the delete request
        self.assert_every_object_tracked_and_charged()
        self.assertEqual(self.run_async(self.sync.cleanup())["volumes_pending"], 1)
        self.advance(URL_LIFETIME + 600 + 1)
        out = self.run_async(self.sync.cleanup())
        self.assertEqual(out["volumes_deleted"], 1)
        self.assertEqual(self.store.objects, {})  # final prefix sweep removed the late object
        self.cur.execute("SELECT count(*) FROM storage_volumes WHERE id = %s", (self.vol,))
        self.assertEqual(self.cur.fetchone()[0], 0)
        self.assertEqual(self.charged(), 0)
        with self.assertRaises(UploadRefused):
            self.store.upload(up["upload_url"], b"again")

    def test_oversized_upload_is_charged_and_never_committed(self):  # D1
        up = self.reserve_file("tiny.txt", 1)
        self.store.upload(up["upload_url"], b"x" * BUCKET_LIMIT)  # declared 1 byte, stored 50
        self.assert_every_object_tracked_and_charged()
        from storage.service import StorageValidationError
        with self.assertRaises(StorageValidationError):
            self.run_async(self.sync.commit_upload("alice", self.vol, up["id"]))
        self.assert_every_object_tracked_and_charged()  # still charged at the bucket limit until reaped
        self.assertIn(up["object_key"], self.store.objects)

    def test_reservation_expiry_inside_grace_keeps_tracking(self):  # D5
        up = self.reserve_file("slow.bin", 5)
        self.advance(URL_LIFETIME + 10)  # commit deadline passed, URL still valid (signed SIGNING_DELAY later)
        out = self.run_async(self.sync.cleanup())
        self.assertEqual((out["expired"], out["deleted"]), (1, 0))
        self.store.upload(up["upload_url"], b"12345")  # last-moment upload through the still-valid URL
        self.assert_every_object_tracked_and_charged()
        self.advance(600)
        self.assertEqual(self.run_async(self.sync.cleanup())["deleted"], 1)
        self.assertEqual(self.store.objects, {})

    def test_reserve_abort_loop_is_capped(self):  # F1, through the real services
        from storage.sync_service import StorageQuotaExceededError
        for i in range(5):
            up = self.reserve_file(f"loop{i}", 1)
            self.assertTrue(self.run_async(self.sync.abort_upload("alice", self.vol, up["id"])))
        with self.assertRaises(StorageQuotaExceededError) as ctx:
            self.reserve_file("loop5", 1)
        self.assertEqual(ctx.exception.scope, "pending")
        self.assertEqual(self.charged(), 5 * BUCKET_LIMIT)  # one customer holds at most max_pending x max_file

    def test_pending_cap_and_budget_with_real_services(self):  # D1
        for i in range(5):
            self.reserve_file(f"f{i}", 1)
        from storage.sync_service import StorageQuotaExceededError
        with self.assertRaises(StorageQuotaExceededError) as ctx:
            self.reserve_file("f5", 1)
        self.assertEqual(ctx.exception.scope, "pending")
        self.assertEqual(self.charged(), 5 * BUCKET_LIMIT)


if __name__ == "__main__":
    unittest.main()
