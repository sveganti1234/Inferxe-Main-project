"""The inference service reads GPU capacity overrides (migration 048) through Supabase REST, blocking rows only."""

import json
import sys
import unittest
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from inference.supabase_config import SupabaseSettings  # noqa: E402
from inference.supabase_telemetry import SupabaseTelemetryRepository  # noqa: E402
from providers.capacity_overrides import CapacityOverrides  # noqa: E402


def _repo(status, body):
    calls = []

    def transport(method, url, headers, payload, timeout):
        calls.append((method, url))
        return status, {}, json.dumps(body).encode("utf-8")

    repo = SupabaseTelemetryRepository(
        settings=SupabaseSettings(url="https://unit.supabase.co", service_role_key="sb_secret_unit"), transport=transport)
    return repo, calls


class CapacityOverrideLoaderTests(unittest.TestCase):
    def test_reads_only_blocking_rows_of_the_048_table(self):
        rows = [{"provider_id": "jarvislabs", "gpu_id": "h100-sxm5", "region": "in-south-1", "status": "paused"}]
        repo, calls = _repo(200, rows)
        self.assertEqual(repo.list_capacity_overrides(), rows)
        method, url = calls[0]
        parts = urlsplit(url)
        self.assertEqual((method, parts.path), ("GET", "/rest/v1/gpu_capacity_overrides"))
        self.assertEqual(parse_qs(parts.query), {"select": ["provider_id,gpu_id,region,status"],
                                                 "status": ["in.(paused,maintenance)"]})
        self.assertEqual(CapacityOverrides(repo.list_capacity_overrides).blocked(),
                         {("jarvislabs", "h100-sxm5", "in-south-1"): "paused"})

    def test_before_048_the_missing_table_blocks_nothing(self):
        repo, _ = _repo(404, {"code": "PGRST205", "message": "Could not find the table 'public.gpu_capacity_overrides'"})
        with self.assertRaises(Exception):
            repo.list_capacity_overrides()
        with self.assertLogs("providers.capacity_overrides", level="WARNING"):
            self.assertEqual(CapacityOverrides(repo.list_capacity_overrides).blocked(), {})


if __name__ == "__main__":
    unittest.main()
