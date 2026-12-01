"""
test_volume_sync_p2d.py
=======================
Persistent Volume Sync P2d: download egress protection and accounting.
  * mandatory limits fail closed (no lookup, no charge)
  * path normalisation + deduplication happen before lookup and charging (NFC/NFD, duplicates); non-canonical
    spellings are refused without a charge
  * a refused request gets no URL and no charge; all-or-nothing signing with refund on signing failure
  * repeated downloads are charged every time; 60 s attachment URLs; charge reported as an estimate
Real-database versions of these (concurrency, refunds, NFC/NFD against stored paths) are in
test_volume_sync_p2_sql.py::TestDownloadAccountingEndToEnd.
"""

import asyncio
import os
import unittest
import uuid
from unittest import mock

from inference.supabase_storage import StorageEgressExceededError, StorageStoreUnavailableError
from inference.tests import test_volume_sync_api as api
from storage.base import StorageProviderUnavailableError
from storage.service import StorageNotFoundError, StorageServiceUnavailableError, StorageValidationError
from storage.supabase_sync_provider import SupabaseSyncStorageProvider
from storage.sync_service import DOWNLOAD_URL_TTL_SECONDS, StorageDownloadBudgetError, VolumeSyncService

USER, VOL = "alice", str(uuid.uuid4())
LIMITS = {"INFERXE_VOLUME_EGRESS_BYTES_PER_CUSTOMER": "1000", "INFERXE_VOLUME_EGRESS_BYTES_TOTAL": "5000"}


def run(coro):
    return asyncio.run(coro)


def charge_result(paths, month="2026-12-01"):
    files = [{"id": str(uuid.uuid4()), "path": p, "object_key": f"{USER}/{VOL}/{i}", "size_bytes": 10 * (i + 1),
              "sha256": None} for i, p in enumerate(paths)]
    return {"month": month, "files": files, "missing": [], "charged_bytes": sum(f["size_bytes"] for f in files),
            "customer_bytes": 30, "total_bytes": 30}


class DownloadServiceBase(unittest.TestCase):
    def setUp(self):
        self.repo = mock.MagicMock()
        self.repo.charge_volume_download.side_effect = lambda u, v, paths, c, t: charge_result(paths)
        self.provider = mock.MagicMock(spec=SupabaseSyncStorageProvider)
        self.provider.sign_download_url.side_effect = lambda key, ttl, download_name=None: (
            f"https://x/object/sign/{key}?token=t&download={download_name}")
        self.svc = VolumeSyncService(repository=self.repo, provider=self.provider, budget_bytes=10**9,
                                     max_file_bytes=50_000_000, max_pending_uploads=3, reservations_per_minute=5,
                                     reservations_per_hour=30, customer_max_bytes=250_000_000)
        patcher = mock.patch.dict(os.environ, LIMITS)
        patcher.start()
        self.addCleanup(patcher.stop)

    def download(self, paths):
        return run(self.svc.request_downloads(USER, VOL, paths))


class TestMandatoryLimits(DownloadServiceBase):
    def test_missing_or_invalid_limits_fail_closed_before_any_lookup(self):
        cases = [{"INFERXE_VOLUME_EGRESS_BYTES_PER_CUSTOMER": ""}, {"INFERXE_VOLUME_EGRESS_BYTES_TOTAL": ""},
                 {"INFERXE_VOLUME_EGRESS_BYTES_PER_CUSTOMER": "", "INFERXE_VOLUME_EGRESS_BYTES_TOTAL": ""},
                 {"INFERXE_VOLUME_EGRESS_BYTES_PER_CUSTOMER": "abc"}, {"INFERXE_VOLUME_EGRESS_BYTES_TOTAL": "-1"},
                 {"INFERXE_VOLUME_EGRESS_BYTES_TOTAL": "1e9"}, {"INFERXE_VOLUME_EGRESS_BYTES_PER_CUSTOMER": "1.5"}]
        for override in cases:
            with mock.patch.dict(os.environ, override):
                with self.assertLogs("inferxe.storage.sync", level="ERROR"):
                    with self.assertRaises(StorageServiceUnavailableError, msg=override):
                        self.download(["a.bin"])
        self.repo.charge_volume_download.assert_not_called()
        self.provider.sign_download_url.assert_not_called()

    def test_zero_is_a_valid_limit_meaning_no_downloads(self):
        with mock.patch.dict(os.environ, {"INFERXE_VOLUME_EGRESS_BYTES_PER_CUSTOMER": "0"}):
            self.download(["a.bin"])
        self.assertEqual(self.repo.charge_volume_download.call_args.args[3:], (0, 5000))


class TestPathNormalisation(DownloadServiceBase):
    def test_duplicates_and_unicode_variants_are_charged_once(self):
        nfd, nfc = "data/café.bin", "data/café.bin"
        self.download(["data/a.bin", "data/a.bin", nfd, nfc, nfd])
        self.assertEqual(self.repo.charge_volume_download.call_args.args[2], ["data/a.bin", nfc])

    def test_non_canonical_spellings_are_refused_without_a_charge(self):
        for variant in ("./data/a.bin", "data//a.bin", "/data/a.bin", "data/a.bin/", "data\\a.bin",
                        "data/../data/a.bin", "data/./a.bin", "data/a.bin\x00", " data/a.bin", "data/a.bin."):
            with self.assertRaises(StorageValidationError, msg=repr(variant)):
                self.download([variant])
        self.repo.charge_volume_download.assert_not_called()

    def test_one_bad_path_refuses_the_whole_request(self):
        with self.assertRaises(StorageValidationError):
            self.download(["data/ok.bin", "../escape"])
        self.repo.charge_volume_download.assert_not_called()

    def test_request_size_bounds(self):
        for bad in ([], [f"f{i}" for i in range(51)], "data/a.bin", None):
            with self.assertRaises(StorageValidationError, msg=bad):
                self.download(bad)
        self.download(["same.bin"] * 50)  # 50 entries allowed; deduplicated to one file
        self.assertEqual(self.repo.charge_volume_download.call_args.args[2], ["same.bin"])


class TestChargingAndSigning(DownloadServiceBase):
    def test_repeated_downloads_are_charged_every_time(self):
        for _ in range(3):
            self.download(["data/a.bin"])
        self.assertEqual(self.repo.charge_volume_download.call_count, 3)

    def test_refused_request_gets_no_url(self):
        self.repo.charge_volume_download.side_effect = StorageEgressExceededError("x", scope="customer")
        with self.assertRaises(StorageDownloadBudgetError):
            self.download(["data/a.bin"])
        self.provider.sign_download_url.assert_not_called()
        self.repo.refund_volume_download.assert_not_called()

    def test_nothing_found_means_nothing_charged_or_signed(self):
        self.repo.charge_volume_download.side_effect = lambda u, v, p, c, t: {
            "month": "2026-12-01", "files": [], "missing": p, "charged_bytes": 0}
        with self.assertRaises(StorageNotFoundError):
            self.download(["nope.bin"])
        self.provider.sign_download_url.assert_not_called()
        self.repo.refund_volume_download.assert_not_called()

    def test_signing_failure_returns_no_urls_and_refunds_the_charge(self):
        calls = []

        def flaky(key, ttl, download_name=None):
            calls.append(key)
            if len(calls) == 2:
                raise StorageProviderUnavailableError("down")
            return "https://signed"

        self.provider.sign_download_url.side_effect = flaky
        with self.assertRaises(StorageServiceUnavailableError) as ctx:
            self.download(["a.bin", "b.bin", "c.bin"])
        self.assertIn("No download URLs were issued", ctx.exception.message)
        self.assertIn("refunded", ctx.exception.message)
        self.repo.refund_volume_download.assert_called_once_with(USER, "2026-12-01", 60)  # 10 + 20 + 30

    def test_refund_failure_is_logged_and_reported(self):
        self.provider.sign_download_url.side_effect = StorageProviderUnavailableError("down")
        self.repo.refund_volume_download.side_effect = StorageStoreUnavailableError("db down")
        with self.assertLogs("inferxe.storage.sync", level="ERROR") as logs:
            with self.assertRaises(StorageServiceUnavailableError) as ctx:
                self.download(["a.bin"])
        self.assertIn("could not be refunded", ctx.exception.message)
        self.assertIn("bytes 10", logs.output[0])

    def test_urls_are_60_second_attachments_and_charge_is_labelled_an_estimate(self):
        out = self.download(["data/model.ckpt"])
        key, ttl = self.provider.sign_download_url.call_args.args
        self.assertEqual((ttl, DOWNLOAD_URL_TTL_SECONDS, out["url_ttl_seconds"]), (60, 60, 60))
        self.assertEqual(self.provider.sign_download_url.call_args.kwargs, {"download_name": "model.ckpt"})
        self.assertEqual(out["egress"]["charged_bytes"], 10)
        self.assertTrue(out["egress"]["basis"].startswith("estimated"))


class TestDownloadApiResponses(api.ApiTestBase):
    DOWN = f"{api.BASE}/{api.ALICE_VOL}/downloads"

    def test_refused_and_failed_requests_carry_no_urls(self):
        self.repo.charge_error = StorageEgressExceededError("x", scope="total")
        res = self.call("POST", self.DOWN, self.alice, {"paths": ["data/f01.bin"]})
        self.assertEqual((res.status_code, res.json()["code"]), (409, "download_budget_total"))
        self.assertNotIn("url", res.text)
        self.repo.charge_error = None
        self.provider.sign_download_url.side_effect = StorageProviderUnavailableError("down")
        self.repo.refund_volume_download = mock.MagicMock(return_value=0)
        res = self.call("POST", self.DOWN, self.alice, {"paths": ["data/f01.bin", "data/f02.bin"]})
        self.assertEqual((res.status_code, res.json()["code"]), (503, "unavailable"))
        self.assertNotIn("https://", res.text)
        self.repo.refund_volume_download.assert_called_once()

    def test_non_canonical_path_is_422_without_charge(self):
        self.repo.charge_volume_download = mock.MagicMock()
        res = self.call("POST", self.DOWN, self.alice, {"paths": ["data//f01.bin"]})
        self.assertEqual((res.status_code, res.json()["code"]), (422, "invalid_request"))
        self.repo.charge_volume_download.assert_not_called()

    def test_downloads_disabled_until_both_limits_are_configured(self):
        with mock.patch.dict(os.environ, {"INFERXE_VOLUME_EGRESS_BYTES_TOTAL": ""}):
            with self.assertLogs("inferxe.storage.sync", level="ERROR"):
                res = self.call("POST", self.DOWN, self.alice, {"paths": ["data/f01.bin"]})
        self.assertEqual((res.status_code, res.json()["code"]), (503, "unavailable"))


if __name__ == "__main__":
    unittest.main()
