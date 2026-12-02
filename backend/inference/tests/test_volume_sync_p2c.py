"""
test_volume_sync_p2c.py
=======================
Persistent Volume Sync P2c:
  * per-credential throttling (list, commit, abort, download): 429 + Retry-After, independent groups and credentials,
    applied only after authentication and scope checks, exact under concurrency;
  * event-loop responsiveness: blocking Supabase calls run in worker threads (with a negative control proving the
    test detects a blocked loop);
  * database reservation limits unchanged (reservations are not throttled in memory).
"""

import asyncio
import os
import threading
import time
import unittest
from unittest import mock

import httpx

from inference.tests import test_volume_sync_api as api  # module import: no re-collection of its tests
from inference.volume_throttle import (
    DEFAULT_PER_MINUTE,
    MAX_TRACKED_BUCKETS,
    TokenBucketThrottle,
    per_minute,
    throttled,
)
from storage import sync_service

app, BASE, ALICE_VOL, UPLOAD, UPLOAD2 = api.app, api.BASE, api.ALICE_VOL, api.UPLOAD, api.UPLOAD2
FUTURE = api.FUTURE


class FakeClock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class TestTokenBucket(unittest.TestCase):
    def test_capacity_retry_after_and_refill(self):
        clock = FakeClock()
        t = TokenBucketThrottle(clock)
        self.assertEqual([t.acquire("list", "k", 3) for _ in range(3)], [0, 0, 0])
        self.assertEqual(t.acquire("list", "k", 3), 20)  # one token per 20 s at 3/min
        clock.now += 19
        self.assertEqual(t.acquire("list", "k", 3), 1)
        clock.now += 1
        self.assertEqual(t.acquire("list", "k", 3), 0)
        clock.now += 3600
        self.assertEqual([t.acquire("list", "k", 3) for _ in range(4)], [0, 0, 0, 20])  # capped at capacity

    def test_groups_and_keys_are_independent(self):
        t = TokenBucketThrottle(FakeClock())
        self.assertEqual(t.acquire("list", "a", 1), 0)
        self.assertGreater(t.acquire("list", "a", 1), 0)
        self.assertEqual(t.acquire("list", "b", 1), 0)
        self.assertEqual(t.acquire("download", "a", 1), 0)

    def test_limit_change_takes_effect(self):
        t = TokenBucketThrottle(FakeClock())
        t.acquire("list", "k", 1)
        self.assertGreater(t.acquire("list", "k", 1), 0)
        self.assertEqual(t.acquire("list", "k", 5), 0)  # new configuration starts a fresh bucket

    def test_exact_under_thread_concurrency(self):
        t = TokenBucketThrottle(FakeClock())
        results, barrier = [], threading.Barrier(50)

        def worker():
            barrier.wait()
            results.append(t.acquire("download", "k", 10))

        threads = [threading.Thread(target=worker) for _ in range(50)]
        for th in threads:
            th.start()
        for th in threads:
            th.join()
        self.assertEqual(results.count(0), 10)

    def test_memory_is_bounded(self):
        clock = FakeClock()
        t = TokenBucketThrottle(clock)
        for i in range(MAX_TRACKED_BUCKETS):
            t.acquire("list", f"k{i}", 60)
        clock.now += 601
        t.acquire("list", "fresh", 60)
        self.assertEqual(len(t), 1)  # idle buckets pruned once the bound is passed

    def test_configuration(self):
        self.assertEqual(per_minute("list"), DEFAULT_PER_MINUTE["list"])
        with mock.patch.dict(os.environ, {"INFERXE_VOLUME_THROTTLE_COMMIT_PER_MINUTE": "7"}):
            self.assertEqual(per_minute("commit"), 7)
        for bad in ("0", "-1", "x", "1.5"):
            with mock.patch.dict(os.environ, {"INFERXE_VOLUME_THROTTLE_ABORT_PER_MINUTE": bad}):
                with self.assertLogs("inferxe.volume_throttle", level="ERROR"):
                    self.assertEqual(per_minute("abort"), DEFAULT_PER_MINUTE["abort"])
        with self.assertRaises(ValueError):
            throttled(lambda: None, "reserve")


class TestThrottledEndpoints(api.ApiTestBase):
    LIMITS = {f"INFERXE_VOLUME_THROTTLE_{g.upper()}_PER_MINUTE": "3" for g in DEFAULT_PER_MINUTE}

    def setUp(self):
        super().setUp()
        patcher = mock.patch.dict(os.environ, self.LIMITS)
        patcher.start()
        self.addCleanup(patcher.stop)

    def exhaust(self, method, path, headers, body=None, expected=200):
        for _ in range(3):
            res = self.call(method, path, headers, body)
            self.assertEqual(res.status_code, expected, res.text)
        return self.call(method, path, headers, body)

    def assert_throttled(self, res):
        self.assertEqual((res.status_code, res.json()["code"]), (429, "rate_limited"), res.text)
        self.assertTrue(1 <= int(res.headers["Retry-After"]) <= 60)

    def test_each_group_is_throttled_with_retry_after(self):
        files = f"{BASE}/{ALICE_VOL}/files"
        self.assert_throttled(self.exhaust("GET", files, self.alice))
        self.assert_throttled(self.call("GET", BASE, self.alice))  # volume list shares the 'list' bucket
        down = f"{BASE}/{ALICE_VOL}/downloads"
        self.assert_throttled(self.exhaust("POST", down, self.alice, {"paths": ["data/f01.bin"]}))
        # commit / abort: requests count even when the resource answer is 404
        commit = f"{BASE}/{ALICE_VOL}/uploads/{UPLOAD}/commit"
        self.assertEqual(self.call("POST", commit, self.alice).status_code, 200)
        missing = f"{BASE}/{ALICE_VOL}/uploads/00000000-0000-0000-0000-000000000000"
        self.assertEqual(self.call("POST", missing + "/commit", self.alice).status_code, 404)
        self.assertEqual(self.call("POST", missing + "/commit", self.alice).status_code, 404)
        self.assert_throttled(self.call("POST", missing + "/commit", self.alice))
        for _ in range(3):
            self.assertEqual(self.call("DELETE", missing, self.alice).status_code, 404)
        self.assert_throttled(self.call("DELETE", missing, self.alice))

    def test_groups_credentials_and_reservations_are_independent(self):
        files = f"{BASE}/{ALICE_VOL}/files"
        self.assert_throttled(self.exhaust("GET", files, self.alice))
        key = self.keys.add("inf_live_ownkey01", user="alice", scopes=["volumes:write"], expires_at=FUTURE)
        self.assertEqual(self.call("GET", files, key).status_code, 200)  # same customer, different credential
        self.assertEqual(self.call("POST", f"{BASE}/{ALICE_VOL}/downloads", self.alice,
                                   {"paths": ["data/f01.bin"]}).status_code, 200)  # other group
        for i in range(5):  # reservations: database limits only, not this throttle
            res = self.call("POST", f"{BASE}/{ALICE_VOL}/uploads", self.alice, {"path": f"r{i}.bin", "size_bytes": 1})
            self.assertEqual(res.status_code, 201, res.text)

    def test_rejected_credentials_never_consume_tokens(self):
        files = f"{BASE}/{ALICE_VOL}/files"
        for headers in ({}, {"Authorization": "Bearer not-a-jwt"}, {"Authorization": "Bearer inf_live_unknown0"},
                        {**self.alice, "x-api-key": "x"}):
            for _ in range(5):
                self.assertEqual(self.call("GET", files, headers).status_code, 401)
        read_key = self.keys.add("inf_live_readonly", user="alice", scopes=["volumes:read"], expires_at=FUTURE)
        commit = f"{BASE}/{ALICE_VOL}/uploads/{UPLOAD}/commit"
        for _ in range(5):  # scope failure is 403, never 429: throttling runs after the scope check
            self.assertEqual(self.call("POST", commit, read_key).status_code, 403)
        for _ in range(3):
            self.assertEqual(self.call("GET", files, self.alice).status_code, 200)

    def test_exact_under_concurrent_requests(self):
        async def burst():
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                return await asyncio.gather(*(client.get(f"{BASE}/{ALICE_VOL}/files", headers=self.alice)
                                              for _ in range(20)))

        statuses = [r.status_code for r in asyncio.run(burst())]
        self.assertEqual((statuses.count(200), statuses.count(429)), (3, 17))


class TestEventLoopResponsiveness(api.ApiTestBase):
    """A slow Supabase call must not stall other requests (the backend runs one worker on Render)."""

    SLOW_SECONDS = 0.8

    def setUp(self):
        super().setUp()
        original = self.repo.list_committed_volume_files

        def slow_listing(*args, **kwargs):
            time.sleep(self.SLOW_SECONDS)  # blocking, like the pooled sync HTTP client
            return original(*args, **kwargs)

        self.repo.list_committed_volume_files = slow_listing

    def measure(self):
        async def scenario():
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                t0 = time.perf_counter()
                slow = asyncio.create_task(client.get(f"{BASE}/{ALICE_VOL}/files", headers=self.alice))
                await asyncio.sleep(0.1)  # the slow request is now inside the storage call
                fast = await asyncio.gather(*(client.get("/") for _ in range(5)))
                # measured from when the fast requests were due: a blocked loop delays even the sleep above
                fast_elapsed = time.perf_counter() - (t0 + 0.1)
                return (await slow).status_code, [r.status_code for r in fast], fast_elapsed

        return asyncio.run(scenario())

    def test_other_requests_are_served_while_storage_is_slow(self):
        slow_status, fast_statuses, fast_elapsed = self.measure()
        self.assertEqual(slow_status, 200)
        self.assertEqual(fast_statuses, [200] * 5)
        self.assertLess(fast_elapsed, self.SLOW_SECONDS / 2)

    def test_negative_control_detects_a_blocked_loop(self):
        async def inline(fn, *args, **kwargs):  # what the code did before P2c
            return fn(*args, **kwargs)

        with mock.patch.object(sync_service, "run_blocking", inline):
            _slow, _fast, fast_elapsed = self.measure()
        self.assertGreaterEqual(fast_elapsed, self.SLOW_SECONDS / 2)


if __name__ == "__main__":
    unittest.main()
