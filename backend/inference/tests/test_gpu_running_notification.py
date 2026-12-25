"""Regression: a GPU deployment that reaches 'running' notifies the customer once per lifecycle cycle.

Commit 288b8f1 had made emit_deployment_lifecycle_notification return None for 'running' on GPU deployments, so a
customer whose GPU came up after the create call was never told it was ready (the 'initiated' notice only says
provisioning started).
"""

import os
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")))

from inference import supabase_notifications  # noqa: E402

DEPLOYMENT = {
    "id": "dep-1234567890", "user_id": "cust-1", "name": "Train-Llama", "gpu_model": "L40S", "region": "us-east",
    "provider_id": "mock", "status": "running", "metadata": {"lifecycle_seq": 0},
}


class GpuRunningNotificationTests(unittest.TestCase):
    def _emit(self, deployment):
        with patch.object(supabase_notifications, "insert_customer_notification_safe",
                          side_effect=lambda **kw: kw) as insert:
            result = supabase_notifications.emit_deployment_lifecycle_notification(
                "running", user_id="cust-1", deployment=deployment, previous_status="provisioning")
        return result, insert

    def test_running_is_sent_with_a_ready_message_and_its_cycle_key(self):
        result, insert = self._emit(DEPLOYMENT)
        insert.assert_called_once()
        self.assertEqual(result["title"], "GPU Deployment Running")
        self.assertIn("is now running and ready to use", result["message"])
        self.assertEqual(result["metadata"]["lifecycle_event"], "running")
        self.assertEqual(result["metadata"]["previous_status"], "provisioning")
        self.assertEqual(result["idempotency_key"], "gpu_dep:dep-1234567890:0:running")

    def test_a_resumed_cycle_gets_its_own_key_so_it_is_not_deduplicated_away(self):
        resumed = {**DEPLOYMENT, "metadata": {"lifecycle_seq": 1}}
        result, _ = self._emit(resumed)
        self.assertEqual(result["idempotency_key"], "gpu_dep:dep-1234567890:1:running")

    def test_llm_model_deployments_keep_their_own_ready_notice(self):
        llm = {**DEPLOYMENT, "metadata": {"portal": "llm", "llm_model": "llama-3-8b"}}
        result, _ = self._emit(llm)
        self.assertEqual(result["notification_type"], "LLM_MODEL_DEPLOYMENT_READY")


if __name__ == "__main__":
    unittest.main()
