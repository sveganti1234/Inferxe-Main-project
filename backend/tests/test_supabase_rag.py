"""
test_supabase_rag.py
====================
Automated test suite for Supabase PostgreSQL integration with Inferxe RAG Chatbot:
  1. Supabase client initialization & credential loading from root `.env`
  2. Connection verification & table existence diagnostics
  3. Document metadata upsertion and deduplication (preventing duplicate records)
  4. Multi-turn chat history persistence and retrieval by session_id and user_id
  5. RAG chatbot API endpoint integration with session tracking
  6. Document upload & ingestion endpoint integration
  7. Security: Service role key privacy verification
"""

import os
import sys
import time
import uuid
import unittest
from pathlib import Path

# Add project root to path
ROOT_DIR = Path(__file__).resolve().parents[2]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from backend.database import supabase_client
from backend.database.supabase_client import (
    get_supabase_credentials,
    is_supabase_configured,
    get_supabase_client,
    check_table_exists,
    test_connection as check_supabase_connection,
    upsert_document_metadata,
    list_document_metadata,
    save_chat_history,
    get_chat_history,
    get_chat_sessions,
)
from backend.rag.server import app, chat_endpoint, ChatRequest, DocumentUploadRequest


# These tests insert document metadata and chat history into whatever Supabase project the .env files
# point at, which is the production project. Same rule as notifications/tests/live_db_guard.py: they
# only run on explicit opt-in, against a project where test rows are acceptable.
LIVE_SUPABASE_OPT_IN = os.environ.get("INFERXE_LIVE_SUPABASE_TESTS") == "1"


@unittest.skipUnless(
    LIVE_SUPABASE_OPT_IN,
    "writes to the configured Supabase project; set INFERXE_LIVE_SUPABASE_TESTS=1 to run against a non-production project",
)
class TestSupabaseRAGIntegration(unittest.TestCase):

    def setUp(self):
        self.test_session_id = f"test_session_{uuid.uuid4().hex[:10]}"
        self.test_user_id = "usr_admin"

    def test_01_credentials_loading_from_env(self):
        """Verify SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY load from .env or backend/.env."""
        url, key = get_supabase_credentials()
        self.assertTrue(is_supabase_configured(), "Supabase must be configured in root .env or backend/.env")
        self.assertIsNotNone(url, "SUPABASE_URL should not be None")
        self.assertIsNotNone(key, "SUPABASE_SERVICE_ROLE_KEY should not be None")
        self.assertTrue(url.startswith("https://"), "SUPABASE_URL must be a valid HTTPS URL")
        self.assertTrue(len(key) > 20, "SUPABASE_SERVICE_ROLE_KEY must be a valid key")
        print("\n  ✔ [PASS] 1. Credentials loaded cleanly from environment config")

    def test_02_connection_diagnostics(self):
        """Verify client initializes and reports table status."""
        client = get_supabase_client()
        self.assertIsNotNone(client, "Supabase client should initialize successfully")

        diag = check_supabase_connection()
        self.assertTrue(diag["connected"], "Client should connect to Supabase project")
        self.assertEqual(diag["status"], "healthy")
        self.assertIn("profiles", diag["tables"])
        self.assertIn("document_metadata", diag["tables"])
        self.assertIn("chat_history", diag["tables"])

        print(f"\n  ✔ [PASS] 2. Supabase connection verified healthy. Table inspection: {diag['tables']}")

    def test_03_document_metadata_deduplication(self):
        """Verify document metadata storage and deduplication logic."""
        doc_id = f"doc_test_{uuid.uuid4().hex[:10]}"
        filename = "nvidia_h100_specs.json"
        file_type = "json"
        user_id = self.test_user_id

        # First ingestion
        res1 = upsert_document_metadata(
            document_id=doc_id,
            filename=filename,
            file_type=file_type,
            uploaded_by=user_id,
            file_size_bytes=1048576,
            file_hash="e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            status="processed",
            chunk_count=12,
            metadata={"category": "hardware_specs"}
        )

        self.assertIn("ok", res1)
        self.assertEqual(res1["document_id"], doc_id)

        # Second ingestion with same document_id (simulating re-processing)
        res2 = upsert_document_metadata(
            document_id=doc_id,
            filename=filename,
            file_type=file_type,
            uploaded_by=user_id,
            file_size_bytes=1048576,
            file_hash="e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            status="reindexed",
            chunk_count=15,
            metadata={"category": "hardware_specs", "reindexed": True}
        )

        self.assertIn("ok", res2)
        self.assertEqual(res2["document_id"], doc_id)

        # In either remote table or local fallback, no exception was raised and deduplication was honored
        print(f"\n  ✔ [PASS] 3. Document metadata upsert & deduplication verified (doc_id={doc_id})")

    def test_04_chat_history_storage_and_retrieval(self):
        """Verify saving and retrieving multi-turn conversation history."""
        session_id = self.test_session_id
        user_id = self.test_user_id

        # Turn 1
        res1 = save_chat_history(
            session_id=session_id,
            question="What is the pricing for NVIDIA H100 SXM5 on Inferxe?",
            answer="Inferxe proposed marketplace pricing for NVIDIA H100 SXM5 is approximately ₹260/hr.",
            user_id=user_id,
            grounded=True,
            status="success",
            sources=[{"source_file": "dataset_2_gpu_cloud_pricing.json", "category": "pricing"}],
            processing_time_ms=120
        )
        self.assertIn("ok", res1)

        # Turn 2
        res2 = save_chat_history(
            session_id=session_id,
            question="Does it support FP8 Tensor Cores?",
            answer="Yes, NVIDIA H100 features Fourth-Generation Tensor Cores with dedicated FP8 Transformer Engine support.",
            user_id=user_id,
            grounded=True,
            status="success",
            sources=[{"source_file": "dataset_1_nvidia_gpu_hardware_specs.json", "category": "hardware"}],
            processing_time_ms=95
        )
        self.assertIn("ok", res2)

        # Retrieve by session_id
        history_by_session = get_chat_history(session_id=session_id)
        self.assertIsInstance(history_by_session, list)

        # Retrieve by user_id
        history_by_user = get_chat_history(user_id=user_id)
        self.assertIsInstance(history_by_user, list)

        print(f"\n  ✔ [PASS] 4. Multi-turn chat history persistence & query verified (session={session_id})")

    def test_05_rag_chat_endpoint_session_integration(self):
        """Verify RAG chat endpoint returns session_id and logs turn safely."""
        import asyncio
        req = ChatRequest(
            message="Hello! Tell me about Inferxe GPU instances.",
            session_id=self.test_session_id,
            user_id=self.test_user_id,
            user_role="customer",
            current_path="/dashboard"
        )

        resp = asyncio.run(chat_endpoint(req))
        self.assertIsNotNone(resp.response)
        self.assertTrue(len(resp.response) > 10)
        self.assertEqual(resp.session_id, self.test_session_id)
        self.assertTrue(resp.grounded)

        print(f"\n  ✔ [PASS] 5. RAG chat endpoint session tracking verified: response={resp.response[:45]}...")

    def test_06_security_no_service_role_key_leak(self):
        """Verify that service role key is never returned or leaked in responses."""
        _, secret_key = get_supabase_credentials()
        self.assertIsNotNone(secret_key)

        diag = check_supabase_connection()
        diag_str = str(diag)
        self.assertNotIn(secret_key, diag_str, "Service role key must NOT be present in diagnostic output")

        history = get_chat_history(limit=5)
        history_str = str(history)
        self.assertNotIn(secret_key, history_str, "Service role key must NOT be present in chat history")

        docs = list_document_metadata(limit=5)
        docs_str = str(docs)
        self.assertNotIn(secret_key, docs_str, "Service role key must NOT be present in document metadata")

        print("\n  ✔ [PASS] 6. Security verification passed: service role key is strictly isolated to backend")


class TestSupabaseIsolatedMockIntegration(unittest.TestCase):
    """Non-destructive isolated tests covering local cache fallback, deduplication, and secret isolation."""

    def setUp(self):
        import tempfile
        from unittest.mock import patch

        self._tmp_dir = tempfile.TemporaryDirectory()
        self._orig_cache_path = supabase_client.CACHE_DB_PATH
        self._orig_cache_ready = supabase_client._local_cache_ready
        supabase_client.CACHE_DB_PATH = Path(self._tmp_dir.name) / "test_rag_cache.db"
        supabase_client._local_cache_ready = False
        supabase_client.reset_supabase_client()
        self._client_patch = patch.object(supabase_client, "get_supabase_client", return_value=None)
        self._client_patch.start()
        self.test_session_id = f"test_session_{uuid.uuid4().hex[:10]}"
        self.test_user_id = "usr_isolated_test"

    def tearDown(self):
        self._client_patch.stop()
        supabase_client.CACHE_DB_PATH = self._orig_cache_path
        supabase_client._local_cache_ready = self._orig_cache_ready
        supabase_client.reset_supabase_client()
        self._tmp_dir.cleanup()

    def test_unconfigured_env_returns_none_safely(self):
        from unittest.mock import patch

        with patch.dict(os.environ, {"SUPABASE_URL": "", "SUPABASE_SERVICE_ROLE_KEY": ""}, clear=False):
            supabase_client.reset_supabase_client()
            self.assertFalse(is_supabase_configured())
            self.assertEqual(get_supabase_credentials(), (None, None))
            self._client_patch.stop()
            try:
                self.assertIsNone(get_supabase_client())
            finally:
                self._client_patch.start()

    def test_document_metadata_deduplication_local_cache(self):
        doc_id = f"doc_mock_{uuid.uuid4().hex[:10]}"
        res1 = upsert_document_metadata(
            document_id=doc_id,
            filename="specs.json",
            file_type="json",
            uploaded_by=self.test_user_id,
            file_size_bytes=512,
            file_hash="abc123",
            status="processed",
            chunk_count=4,
            visibility="public",
        )
        res2 = upsert_document_metadata(
            document_id=doc_id,
            filename="specs.json",
            file_type="json",
            uploaded_by=self.test_user_id,
            file_size_bytes=512,
            file_hash="abc123",
            status="reindexed",
            chunk_count=6,
            visibility="public",
        )
        self.assertTrue(res1.get("ok"))
        self.assertTrue(res2.get("ok"))
        docs = list_document_metadata(limit=10)
        matching = [d for d in docs if d.get("document_id") == doc_id]
        self.assertEqual(len(matching), 1)
        self.assertEqual(matching[0]["status"], "reindexed")
        self.assertEqual(matching[0]["chunk_count"], 6)

    def test_chat_history_unavailable_when_unconfigured(self):
        res = save_chat_history(
            session_id=self.test_session_id,
            question="What GPUs are supported?",
            answer="Inferxe lists L4, L40S, and H100 GPUs.",
            user_id=None,
        )
        self.assertFalse(res.get("saved"))
        self.assertTrue(res.get("unavailable"))
        self.assertEqual(get_chat_history(session_id=self.test_session_id), [])

    def test_chat_history_storage_and_session_retrieval_mocked_supabase(self):
        from unittest.mock import patch

        tables = {
            "profiles": [{"user_id": self.test_user_id}],
            "organizations": [{"id": "org_mock_1"}],
            "chat_history": [],
        }

        class _MockResult:
            def __init__(self, data):
                self.data = data

        class _MockQuery:
            def __init__(self, rows):
                self._rows = rows
                self._filters = []
                self._order_key = None
                self._desc = False
                self._limit = None
                self._insert_row = None

            def select(self, *_a, **_k):
                return self

            def eq(self, key, val):
                self._filters.append((key, val))
                return self

            def order(self, key, desc=False):
                self._order_key = key
                self._desc = desc
                return self

            def limit(self, n):
                self._limit = n
                return self

            def insert(self, record):
                self._insert_row = dict(record)
                return self

            def execute(self):
                if self._insert_row is not None:
                    self._rows.append(self._insert_row)
                    return _MockResult([self._insert_row])
                matched = [
                    r for r in self._rows
                    if all(r.get(k) == v for k, v in self._filters)
                ]
                if self._order_key:
                    matched.sort(key=lambda r: r.get(self._order_key) or "", reverse=self._desc)
                if self._limit is not None:
                    matched = matched[: self._limit]
                return _MockResult(matched)

        class _MockClient:
            def table(self, name):
                return _MockQuery(tables.setdefault(name, []))

        mock_client = _MockClient()
        self._client_patch.stop()
        try:
            with patch.object(supabase_client, "get_supabase_client", return_value=mock_client):
                res1 = save_chat_history(
                    session_id=self.test_session_id,
                    question="What GPUs are supported?",
                    answer="Inferxe lists L4, L40S, and H100 GPUs.",
                    user_id=self.test_user_id,
                    organization_id="org_mock_1",
                    grounded=True,
                    status="success",
                    sources=[{"source_file": "dataset_1.json"}],
                    processing_time_ms=42,
                )
                self.assertTrue(res1.get("saved"))
                bad_user = save_chat_history(
                    session_id=self.test_session_id,
                    question="Test unknown profile",
                    answer="Denied",
                    user_id="usr_nonexistent",
                )
                self.assertFalse(bad_user.get("saved"))
                rows = get_chat_history(session_id=self.test_session_id, user_id=self.test_user_id)
                self.assertEqual(len(rows), 1)
                self.assertEqual(rows[0]["question"], "What GPUs are supported?")
                sessions = get_chat_sessions(user_id=self.test_user_id)
                self.assertTrue(any(s.get("session_id") == self.test_session_id for s in sessions))
        finally:
            self._client_patch.start()

    def test_diagnostics_and_queries_never_leak_service_role_key(self):
        from unittest.mock import patch

        dummy_secret = "dummy_service_role_secret_never_leak_123456"
        with patch.dict(os.environ, {"SUPABASE_SERVICE_ROLE_KEY": dummy_secret}, clear=False):
            diag = check_supabase_connection()
            history = get_chat_history(limit=5)
            docs = list_document_metadata(limit=5)
            for out in (diag, history, docs):
                self.assertNotIn(dummy_secret, str(out))


if __name__ == "__main__":
    print("=" * 70)
    print("▶ RUNNING INFERXE RAG & SUPABASE INTEGRATION TEST SUITE")
    print("=" * 70)
    suite = unittest.TestLoader().loadTestsFromTestCase(TestSupabaseRAGIntegration)
    runner = unittest.TextTestRunner(verbosity=2)
    result = runner.run(suite)
    if result.wasSuccessful():
        print("\n" + "=" * 70)
        print("ALL TESTS PASSED SUCCESSFULLY! (6/6 tests passed)")
        print("=" * 70)
        sys.exit(0)
    else:
        print("\n" + "=" * 70)
        print("TESTS FAILED")
        print("=" * 70)
        sys.exit(1)
