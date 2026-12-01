"""
test_volume_sync_p2e.py
=======================
Persistent Volume Sync P2e: internal cleanup endpoint, opportunistic cleanup, scheduled GitHub Actions workflow.
Real-database cleanup behaviour through the endpoint (expired reservations, expired/deleted objects, repeated and
partial runs) is in test_volume_sync_p2_sql.py::TestCleanupEndpointEndToEnd.
"""

import asyncio
import hashlib
import logging
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import httpx
import yaml
from fastapi.testclient import TestClient

from inference import volume_cleanup as vc
from inference.main import app
from inference.tests import test_volume_sync_api as api
from storage.service import StorageServiceUnavailableError

TOKEN = "cleanup-token-" + "x" * 40
TOKEN_HASH = hashlib.sha256(TOKEN.encode()).hexdigest()
URL = "/api/v1/internal/storage/cleanup"
WORKFLOW = Path(__file__).resolve().parents[3] / ".github" / "workflows" / "volume-cleanup.yml"
COUNTS = {"expired": 2, "deleted": 3, "failed": 0, "volumes_deleted": 1, "volumes_pending": 0}


class FakeClock:
    def __init__(self):
        self.now = 10_000.0

    def __call__(self):
        return self.now


class FakeCleanupService:
    def __init__(self, result=None, error=None, delay=0.0):
        self.calls, self.result, self.error, self.delay = [], result or dict(COUNTS), error, delay

    async def cleanup(self, limit=500):
        self.calls.append(limit)
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.error:
            raise self.error
        return {**self.result, "object_keys": ["alice/secret/key"]}  # extra fields must never be returned


class CleanupTestBase(unittest.TestCase):
    def setUp(self):
        vc.runner.reset()
        self.clock = FakeClock()
        patches = [mock.patch.object(vc.runner, "clock", self.clock),
                   mock.patch.dict(os.environ, {vc.TOKEN_HASH_ENV: TOKEN_HASH, "INFERXE_VOLUME_CLEANUP_BATCH": "",
                                                "INFERXE_VOLUME_CLEANUP_MIN_INTERVAL_SECONDS": ""})]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.service = FakeCleanupService()
        self.factory_calls = 0

        def factory():
            self.factory_calls += 1
            return self.service

        app.dependency_overrides[vc.get_cleanup_service] = factory
        self.addCleanup(app.dependency_overrides.clear)
        self.client = TestClient(app)

    def post(self, headers=None):
        return self.client.post(URL, headers=headers if headers is not None else {"Authorization": f"Bearer {TOKEN}"})


class TestCleanupEndpoint(CleanupTestBase):
    def test_not_configured_is_404_even_with_a_token(self):
        for value in ("", "abc", "G" * 64, TOKEN):  # unset, malformed, not hex, the raw token instead of its hash
            with mock.patch.dict(os.environ, {vc.TOKEN_HASH_ENV: value}):
                res = self.post()
            self.assertEqual(res.status_code, 404, value)
        self.assertEqual(self.service.calls, [])

    def test_missing_and_invalid_tokens_are_401_before_any_work(self):
        bad = [{}, {"Authorization": "Bearer"}, {"Authorization": f"Token {TOKEN}"}, {"Authorization": "Bearer wrong"},
               {"Authorization": f"Bearer {TOKEN}x"}, {"Authorization": f"Bearer {TOKEN_HASH}"}]
        for headers in bad:
            res = self.post(headers)
            self.assertEqual((res.status_code, res.json()["code"]), (401, "unauthenticated"), headers)
        res = self.client.post(URL, headers=[("Authorization", f"Bearer {TOKEN}"), ("Authorization", "Bearer x")])
        self.assertEqual(res.status_code, 401)
        self.assertEqual((self.factory_calls, self.service.calls), (0, []))

    def test_valid_token_runs_cleanup_and_returns_counts_only(self):
        res = self.post()
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json(), {"ok": True, **COUNTS})
        self.assertNotIn("secret", res.text)
        self.assertEqual(self.service.calls, [500])

    def test_constant_time_comparison_of_hashes(self):
        real = vc.hmac.compare_digest
        with mock.patch.object(vc.hmac, "compare_digest", side_effect=real) as spy:
            self.post()
            self.post({"Authorization": "Bearer wrong"})
        self.assertEqual(spy.call_count, 2)
        for args, _ in spy.call_args_list:
            self.assertEqual([len(a) for a in args], [64, 64])  # hex digests, never the raw token
            self.assertNotIn(TOKEN, args)

    def test_tokens_and_headers_never_logged(self):
        root = logging.getLogger()
        records = []
        handler = logging.Handler()
        handler.emit = lambda record: records.append(record.getMessage())
        root.addHandler(handler)
        old_level = root.level
        root.setLevel(logging.DEBUG)
        try:
            self.post()
            self.post({"Authorization": "Bearer wrong-but-sensitive"})
            self.service.error = StorageServiceUnavailableError("db down")
            self.clock.now += 61
            self.post()
        finally:
            root.removeHandler(handler)
            root.setLevel(old_level)
        text = "\n".join(records)
        for secret in (TOKEN, TOKEN_HASH, "wrong-but-sensitive", "Bearer", "alice/secret/key"):
            self.assertNotIn(secret, text)

    def test_rate_limited_runs(self):
        self.assertEqual(self.post().status_code, 200)
        res = self.post()
        self.assertEqual((res.status_code, res.json()["code"]), (429, "rate_limited"))
        self.assertEqual(res.headers["Retry-After"], "60")
        self.clock.now += 59.5
        self.assertEqual(self.post().headers["Retry-After"], "1")
        self.clock.now += 1
        self.assertEqual(self.post().status_code, 200)
        self.assertEqual(len(self.service.calls), 2)

    def test_overlapping_run_is_409(self):
        self.assertTrue(vc.runner._lock.acquire(blocking=False))  # a run in progress (e.g. opportunistic)
        try:
            res = self.post()
        finally:
            vc.runner._lock.release()
        self.assertEqual((res.status_code, res.json()["code"]), (409, "cleanup_in_progress"))
        self.assertEqual(self.service.calls, [])

    def test_concurrent_requests_run_cleanup_once(self):
        self.service.delay = 0.3

        async def burst():
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as client:
                return await asyncio.gather(*(client.post(URL, headers={"Authorization": f"Bearer {TOKEN}"})
                                              for _ in range(5)))

        statuses = sorted(r.status_code for r in asyncio.run(burst()))
        self.assertEqual(statuses.count(200), 1)
        self.assertTrue(all(s in (200, 409, 429) for s in statuses), statuses)
        self.assertEqual(len(self.service.calls), 1)

    def test_batch_size_is_bounded(self):
        for value, expected in (("50", 50), ("1000", 1000), ("1001", 500), ("0", 500), ("x", 500)):
            vc.runner.reset()
            with mock.patch.dict(os.environ, {"INFERXE_VOLUME_CLEANUP_BATCH": value}):
                self.post()
            self.assertEqual(self.service.calls[-1], expected, value)

    def test_cleanup_failure_is_503_and_not_a_success(self):
        self.service.error = StorageServiceUnavailableError("db down")
        res = self.post()
        self.assertEqual((res.status_code, res.json()["code"]), (503, "unavailable"))
        self.assertNotIn("db down", res.text)
        self.assertIsNone(vc.runner.last_success)

    def test_feature_off_is_503_only_after_authentication(self):
        app.dependency_overrides.pop(vc.get_cleanup_service)
        with mock.patch.dict(os.environ, {"INFERXE_STORAGE_PROVIDER": ""}):
            self.assertEqual(self.post({"Authorization": "Bearer wrong"}).status_code, 401)
            res = self.post()
        self.assertEqual((res.status_code, res.json()["code"]), (503, "unavailable"))


class TestOpportunisticCleanup(api.ApiTestBase):
    FILES = f"{api.BASE}/{api.ALICE_VOL}/files"

    def setUp(self):
        super().setUp()
        vc.runner.reset()
        self.clock = FakeClock()
        self.bg = FakeCleanupService()
        for p in (mock.patch.object(vc.runner, "clock", self.clock),
                  mock.patch.object(vc, "get_opportunistic_service", lambda: self.bg)):
            p.start()
            self.addCleanup(p.stop)

    def test_runs_after_a_successful_request_when_due(self):
        self.assertEqual(self.call("GET", self.FILES, self.alice).status_code, 200)
        self.assertEqual(self.bg.calls, [500])
        self.assertIsNotNone(vc.runner.last_success)

    def test_not_rerun_until_the_interval_passes(self):
        self.call("GET", self.FILES, self.alice)
        self.clock.now += 299
        self.call("GET", self.FILES, self.alice)
        self.assertEqual(len(self.bg.calls), 1)
        self.clock.now += 2  # 301 s since the last success
        self.call("GET", self.FILES, self.alice)
        self.assertEqual(len(self.bg.calls), 2)

    def test_failed_requests_never_trigger_cleanup(self):
        bob = api.cognito("bob")
        for method, path, headers, body in (("GET", self.FILES, {}, None),                    # 401
                                            ("GET", self.FILES, bob, None),                   # 404
                                            ("GET", f"{self.FILES}?prefix=../x", self.alice, None),  # 422
                                            ("POST", f"{api.BASE}/{api.ALICE_VOL}/uploads", self.alice,
                                             {"path": "a", "size_bytes": "5"})):               # 422 (body)
            self.assertGreaterEqual(self.call(method, path, headers, body).status_code, 400)
        self.assertEqual(self.bg.calls, [])

    def test_cleanup_failure_never_breaks_the_request(self):
        self.bg.error = RuntimeError("storage exploded: alice/secret/key")
        with self.assertLogs("inferxe.volume_cleanup", level="WARNING") as logs:
            res = self.call("GET", self.FILES, self.alice)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(logs.output, ["WARNING:inferxe.volume_cleanup:Opportunistic volume cleanup skipped (RuntimeError)."])
        self.assertIsNone(vc.runner.last_success)
        self.call("GET", self.FILES, self.alice)  # within 60 s of the failed attempt: no hammering
        self.assertEqual(len(self.bg.calls), 1)
        self.clock.now += 61
        self.bg.error = None
        self.call("GET", self.FILES, self.alice)
        self.assertEqual(len(self.bg.calls), 2)

    def test_service_construction_failure_is_swallowed(self):
        with mock.patch.object(vc, "get_opportunistic_service", side_effect=StorageServiceUnavailableError()):
            with self.assertLogs("inferxe.volume_cleanup", level="WARNING"):
                self.assertEqual(self.call("GET", self.FILES, self.alice).status_code, 200)

    def test_skipped_while_another_run_holds_the_lock(self):
        self.assertTrue(vc.runner._lock.acquire(blocking=False))
        try:
            self.assertEqual(self.call("GET", self.FILES, self.alice).status_code, 200)
        finally:
            vc.runner._lock.release()
        self.assertEqual(self.bg.calls, [])


class TestWorkflowSecurity(unittest.TestCase):
    def setUp(self):
        self.text = WORKFLOW.read_text(encoding="utf-8")
        self.wf = yaml.safe_load(self.text)
        self.triggers = self.wf.get("on", self.wf.get(True))  # PyYAML reads the key `on` as True
        self.job = self.wf["jobs"]["cleanup"]
        self.script = self.job["steps"][0]["run"]

    def test_triggers_hourly_and_manual_only(self):
        self.assertEqual(self.triggers["schedule"], [{"cron": "17 * * * *"}])
        self.assertIn("workflow_dispatch", self.triggers)
        self.assertEqual(set(self.triggers), {"schedule", "workflow_dispatch"})  # no PR / push triggers

    def test_minimal_permissions_concurrency_and_timeout(self):
        self.assertEqual(self.wf["permissions"], {})
        self.assertNotIn("permissions", self.job)
        self.assertEqual(self.wf["concurrency"], {"group": "volume-cleanup", "cancel-in-progress": False})
        self.assertLessEqual(self.job["timeout-minutes"], 15)
        self.assertTrue(all("uses" not in step for step in self.job["steps"]))  # no third-party actions, no checkout

    def test_dedicated_secret_and_variable(self):
        env = self.job["steps"][0]["env"]
        self.assertEqual(env, {"TOKEN": "${{ secrets.INFERXE_CLEANUP_TOKEN }}", "URL": "${{ vars.INFERXE_CLEANUP_URL }}"})
        self.assertEqual(self.text.count("secrets."), 1)

    def test_script_never_prints_sensitive_data(self):
        code = "\n".join(l for l in self.script.splitlines() if not l.strip().startswith("#")) + "\n"  # executable lines
        for forbidden in ("set -x", "--verbose", " -v ", "--trace", "--include", " -i ", "--dump-header",
                          "--show-error", "echo \"$TOKEN", "echo \"$URL", "cat "):
            self.assertNotIn(forbidden, code, forbidden)
        for required in ("--output /dev/null", "--max-time 120", "--retry 3", "--retry-delay 30",
                         "--retry-max-time 300", "--silent", '--config "$cfg"', "umask 077", 'cfg="$(mktemp)"',
                         "trap 'rm -f \"$cfg\"' EXIT", "trap 'exit 129' HUP", "trap 'exit 130' INT",
                         "trap 'exit 143' TERM"):
            self.assertIn(required, code, required)
        echoes = [line for line in code.splitlines() if "echo" in line]
        self.assertTrue(all("$TOKEN" not in line and "URL" not in line for line in echoes), echoes)
        # the token is used in exactly two places: the character check and the builtin printf into the config file
        token_lines = [line.strip() for line in code.splitlines() if "$TOKEN" in line]
        self.assertEqual(len(token_lines), 3, token_lines)  # emptiness check, character check, printf
        self.assertTrue(token_lines[2].startswith("printf 'header = \"Authorization: Bearer %s\"\\n' \"$TOKEN\" > \"$cfg\""))
        curl_line = next(line for line in code.splitlines() if "curl " in line)
        curl_block = code[code.index(curl_line):code.index('|| code="000"')]
        self.assertNotIn("TOKEN", curl_block)
        self.assertNotIn("Authorization", curl_block)
        self.assertNotIn("--header", curl_block)
        # trap and file are set up before the token is written, and cleanup is registered before any write
        self.assertLess(code.index("umask 077"), code.index('cfg="$(mktemp)"'))
        self.assertLess(code.index("trap 'rm -f"), code.index("printf 'header"))

    # Stub curl: records its arguments and the state of the --config file it was given, then answers per STUB_CODE.
    STUB = r'''#!/usr/bin/env bash
cfg=""; prev=""
for a in "$@"; do [ "$prev" = "--config" ] && cfg="$a"; prev="$a"; done
{
  printf 'ARGS:%s\n' "$*"
  printf 'CFG:%s\n' "$cfg"
  if [ -n "$cfg" ] && [ -f "$cfg" ]; then
    printf 'MODE:%s\n' "$(stat -c %a "$cfg")"
    grep -qxF "header = \"Authorization: Bearer $EXPECT_TOKEN\"" "$cfg" && printf 'HEADER:ok\n'
  fi
} >> "$STUB_LOG"
case "$STUB_CODE" in
  fail) printf 000; exit 7 ;;        # curl failure (DNS, refused, --max-time timeout -> exit 28)
  timeout) printf 000; exit 28 ;;
  interrupt) kill -TERM "$PPID"; printf 200 ;;  # the runner cancels the job while curl is running
  *) printf '%s' "$STUB_CODE" ;;
esac
'''

    @unittest.skipIf(shutil.which("bash") is None, "bash not available")
    def test_script_behaviour_with_a_stub_curl(self):
        cases = [  # (token, url, stub behaviour, expected exit code, expected output)
            ("", "https://h/c", "200", 0, "not configured"),
            (TOKEN, "", "200", 0, "not configured"),
            (TOKEN, "https://h/c", "200", 0, "Cleanup ran."),
            (TOKEN, "https://h/c", "409", 0, "skipped"),
            (TOKEN, "https://h/c", "429", 0, "skipped"),
            (TOKEN, "https://h/c", "503", 1, "failed (HTTP 503)"),
            (TOKEN, "https://h/c", "fail", 1, "failed (HTTP 000)"),
            # hardening cases: curl timeout, interruption, and a token that could break the config syntax
            (TOKEN, "https://h/c", "timeout", 1, "failed (HTTP 000)"),
            (TOKEN, "https://h/c", "interrupt", 143, ""),
            ('bad"token\nheader = "X: 1', "https://h/c", "200", 1, "unsupported characters"),
        ]
        bash = shutil.which("bash")
        with tempfile.TemporaryDirectory() as tmp:
            stub = Path(tmp) / "curl"
            stub.write_text(self.STUB, encoding="utf-8", newline="\n")
            stub.chmod(0o755)
            script = Path(tmp) / "step.sh"
            script.write_text(self.script, encoding="utf-8", newline="\n")
            for index, (token, url, behaviour, exit_code, expected) in enumerate(cases):
                log = Path(tmp) / f"stub-{index}.log"  # one evidence log per case
                env = {**os.environ, "TOKEN": token, "URL": url, "STUB_CODE": behaviour, "STUB_LOG": str(log),
                       "EXPECT_TOKEN": token, "PATH": f"{tmp}{os.pathsep}{os.environ.get('PATH', '')}"}
                proc = subprocess.run([bash, str(script)], env=env, capture_output=True, text=True, timeout=30)
                out = proc.stdout + proc.stderr
                case = (behaviour, token[:4], url)
                self.assertEqual(proc.returncode, exit_code, (case, out))
                self.assertIn(expected, out, case)
                self.assertNotIn(TOKEN, out)                  # never printed
                self.assertNotIn("Authorization", out)
                self.assertNotIn("https://h/c", out)
                evidence = log.read_text(encoding="utf-8") if log.exists() else ""
                if not token or not url or "unsupported" in expected:
                    self.assertEqual(evidence, "", case)      # curl never ran, no file was written
                    continue
                self.assertNotIn(token, evidence.split("CFG:")[0])  # not in curl's arguments
                self.assertIn("HEADER:ok", evidence, case)    # the header reached curl through the file
                self.assertIn("MODE:600", evidence, case)     # owner-only while it existed
                cfg = evidence.split("CFG:")[1].splitlines()[0]
                self.assertTrue(cfg, case)
                cfg_path = subprocess.run([bash, "-c", f'cygpath -w "{cfg}" 2>/dev/null || printf %s "{cfg}"'],
                                          capture_output=True, text=True).stdout.strip()
                self.assertFalse(Path(cfg_path).exists(), (case, "config file left behind"))


if __name__ == "__main__":
    unittest.main()
