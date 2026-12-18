"""
deployment_reconciler.py
======================
Background reconciliation and automatic cleanup for GPU deployments and GPU-backed notebooks.

Designed to run safely inside the FastAPI process (zero external broker/worker dependencies) with:
- Per-deployment locking and optimistic DB status preconditions to prevent duplicate cleanup or races.
- Exponential retry backoff with bounded attempts for failed cleanups and orphaned GPU instances.
- Automatic enforcement of provisioning timeouts, unattached-deployment orphan cleanup,
  JupyterLab startup timeouts, and notebook-to-deployment status synchronization.
"""

import asyncio
import logging
import os
import threading
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

from inference.gpu_deployment_service import (
    ACTIVE_STATUSES,
    ERROR_MESSAGE_MAX,
    DeploymentNotFoundError,
    GpuDeploymentService,
    _KeyLockPool,
    _status_fields,
    get_mock_owner_id,
    record_run_usage,
    record_deployment_lifecycle_event,
    release_prepaid_hold_for_deployment,
)
from inference.notebook_service import (
    NOTEBOOK_STARTUP_TIMEOUT_SECONDS,
    _release_deployment,
    _sync_notebook_with_deployment,
    notebook_id_for_deployment,
)
from inference.supabase_deployments import (
    DeploymentStoreError,
    SupabaseDeploymentRepository,
    get_deployment_repository,
)
from inference.supabase_notifications import (
    emit_deployment_expiry_reminder_notification,
    emit_deployment_lifecycle_notification,
)
from inference.supabase_notebooks import (
    SupabaseNotebookRecord,
    SupabaseNotebookRepository,
    parse_supabase_timestamp,
)
from inference.supabase_ssh_keys import SupabaseSSHKeyRepository

logger = logging.getLogger("inferxe.deployment_reconciler")

DEFAULT_RECONCILE_INTERVAL_SECONDS = 30.0
DEFAULT_PROVISIONING_TIMEOUT_SECONDS = 120.0  # placeholder rows with no provider instance yet
# A real instance may legitimately boot (or resume) for minutes; releasing it early destroys customer work.
DEFAULT_INSTANCE_PROVISIONING_TIMEOUT_SECONDS = 900.0
DEFAULT_ORPHAN_GRACE_SECONDS = 120.0
DEFAULT_CLEANUP_BASE_BACKOFF_SECONDS = 30.0
DEFAULT_CLEANUP_MAX_BACKOFF_SECONDS = 3600.0
DEFAULT_MAX_CLEANUP_ATTEMPTS = 10

_RECONCILE_DEPLOYMENT_LOCKS = _KeyLockPool()


@dataclass
class ReconciliationReport:
    """Counters summarizing one background reconciliation pass."""

    skipped: bool = False
    deployments_checked: int = 0
    notebooks_checked: int = 0
    provisioning_timed_out: int = 0
    startup_timed_out: int = 0
    notebooks_synced: int = 0
    orphans_detected: int = 0
    cleanups_succeeded: int = 0
    cleanups_failed: int = 0
    errors: int = 0


def _parse_ts(value: Any) -> Optional[datetime]:
    if value is None:
        return None
    try:
        return parse_supabase_timestamp(value)
    except (ValueError, TypeError):
        return None


def _needs_cleanup_retry(row: Dict[str, Any]) -> bool:
    meta = row.get("metadata") or {}
    return bool(
        meta.get("reconciliation_required")
        or meta.get("orphaned_instance")
        or meta.get("orphaned_deployment")
    )


def _backoff_ready(meta: Dict[str, Any], now: datetime, max_attempts: int) -> bool:
    if meta.get("cleanup_exhausted"):
        return False
    attempts = int(meta.get("cleanup_attempts") or 0)
    if attempts >= max_attempts:
        return False
    next_retry = _parse_ts(meta.get("cleanup_next_retry_at"))
    if next_retry is not None and now < next_retry:
        return False
    return True


def _next_retry_iso(now: datetime, attempts: int, base_backoff: float, max_backoff: float) -> str:
    delay = min(max_backoff, base_backoff * (2 ** max(0, attempts - 1)))
    return (now + timedelta(seconds=delay)).isoformat()


def _conditional_update(
    repo: Any,
    user_id: str,
    deployment_id: str,
    expected_statuses: Iterable[str],
    fields: Dict[str, Any],
    *,
    verified: bool = False,
    wallet_rpc: Optional[Any] = None,
    cap_to_reserved: bool = False,
) -> Optional[Dict[str, Any]]:
    expected = tuple(expected_statuses)
    updater = getattr(repo, "update_if_status", None)
    if callable(updater):
        saved = updater(user_id, deployment_id, expected, fields)
    else:
        current = repo.get(user_id, deployment_id)
        if current is None or current.get("status") not in set(expected):
            return None
        saved = repo.update(user_id, deployment_id, fields)
    if fields.get("stopped_at") and len(expected) == 1:
        # Clean-up transitions (stuck, orphaned, released): unverified unless explicitly verified (e.g. reserved_until expiry).
        record_run_usage(repo, expected[0], saved, verified=verified, wallet_rpc=wallet_rpc, cap_to_reserved=cap_to_reserved)
    return saved


class DeploymentReconciler:
    """Periodic reconciler for timed-out GPU deployments, orphaned instances, and stale notebooks."""

    def __init__(
        self,
        deployments: GpuDeploymentService,
        notebooks: SupabaseNotebookRepository,
        *,
        provisioning_timeout_seconds: float = DEFAULT_PROVISIONING_TIMEOUT_SECONDS,
        instance_provisioning_timeout_seconds: float = DEFAULT_INSTANCE_PROVISIONING_TIMEOUT_SECONDS,
        startup_timeout_seconds: float = NOTEBOOK_STARTUP_TIMEOUT_SECONDS,
        orphan_grace_seconds: float = DEFAULT_ORPHAN_GRACE_SECONDS,
        cleanup_base_backoff_seconds: float = DEFAULT_CLEANUP_BASE_BACKOFF_SECONDS,
        cleanup_max_backoff_seconds: float = DEFAULT_CLEANUP_MAX_BACKOFF_SECONDS,
        max_cleanup_attempts: int = DEFAULT_MAX_CLEANUP_ATTEMPTS,
        probe: Optional[Callable[[str], bool]] = None,
    ) -> None:
        self.deployments = deployments
        self.notebooks = notebooks
        self.provisioning_timeout_seconds = float(provisioning_timeout_seconds)
        self.instance_provisioning_timeout_seconds = float(instance_provisioning_timeout_seconds)
        self.startup_timeout_seconds = float(startup_timeout_seconds)
        self.orphan_grace_seconds = float(orphan_grace_seconds)
        self.cleanup_base_backoff_seconds = float(cleanup_base_backoff_seconds)
        self.cleanup_max_backoff_seconds = float(cleanup_max_backoff_seconds)
        self.max_cleanup_attempts = max(1, int(max_cleanup_attempts))
        self.probe = probe
        self._cycle_lock = threading.Lock()

    def run_once(self, *, now: Optional[datetime] = None) -> ReconciliationReport:
        """Execute a single non-overlapping reconciliation pass."""
        if not self._cycle_lock.acquire(blocking=False):
            return ReconciliationReport(skipped=True)
        try:
            current_time = now or datetime.now(timezone.utc)
            if current_time.tzinfo is None:
                current_time = current_time.replace(tzinfo=timezone.utc)
            return self._run_cycle(current_time)
        finally:
            self._cycle_lock.release()

    def _run_cycle(self, now: datetime) -> ReconciliationReport:
        report = ReconciliationReport()
        latest_deployments: Dict[str, Dict[str, Any]] = {}

        try:
            dep_rows = self.deployments.repo.list_reconcilable()
        except Exception as err:  # noqa: BLE001
            logger.error("Reconciler failed listing deployments (%s).", type(err).__name__)
            report.errors += 1
            dep_rows = []

        for row in dep_rows:
            dep_id = str(row.get("id") or "")
            if not dep_id:
                continue
            if row.get("status") == "failed" and not _needs_cleanup_retry(row):
                continue
            report.deployments_checked += 1
            try:
                with _RECONCILE_DEPLOYMENT_LOCKS.acquire("reconcile", dep_id):
                    fresh = self.deployments.repo.get(row["user_id"], dep_id)
                    if fresh is None:
                        continue
                    updated = self._reconcile_deployment(fresh, now, report)
                    latest_deployments[dep_id] = updated
            except Exception as err:  # noqa: BLE001
                logger.warning("Reconciler error on deployment %s (%s).", dep_id, type(err).__name__)
                report.errors += 1

        try:
            nb_rows = self.notebooks.list_active_gpu_notebooks()
        except Exception as err:  # noqa: BLE001
            logger.error("Reconciler failed listing active GPU notebooks (%s).", type(err).__name__)
            report.errors += 1
            nb_rows = []

        for nb in nb_rows:
            if nb.deployment_id is None or nb.status == "terminated":
                continue
            report.notebooks_checked += 1
            dep_id = str(nb.deployment_id)
            try:
                with _RECONCILE_DEPLOYMENT_LOCKS.acquire("reconcile", dep_id):
                    self._reconcile_notebook(nb, latest_deployments.get(dep_id), now, report)
            except Exception as err:  # noqa: BLE001
                logger.warning("Reconciler error on notebook %s (%s).", nb.id, type(err).__name__)
                report.errors += 1

        return report

    def _reconcile_deployment(
        self,
        row: Dict[str, Any],
        now: datetime,
        report: ReconciliationReport,
    ) -> Dict[str, Any]:
        status = row.get("status")
        meta = row.get("metadata") or {}

        # 1. Retry pending orphan / failed-cleanup rows with exponential backoff.
        if _needs_cleanup_retry(row):
            if status == "terminated" and not meta.get("orphaned_instance"):
                return self._clear_reconciliation_flag(row)
            if not _backoff_ready(meta, now, self.max_cleanup_attempts):
                return row
            return self._retry_cleanup(row, now, report)

        # 2. Detect stuck 'provisioning' deployments beyond timeout.
        if status == "provisioning":
            return self._reconcile_provisioning(row, now, report)

        # 3. Refresh active deployments & enforce reserved_until expiry / unattached notebook cleanup.
        if status in ACTIVE_STATUSES and row.get("provider_instance_id"):
            if row.get("provider_id") == "mock":
                owner_id = (row.get("metadata") or {}).get("mock_owner_id")
                if owner_id and owner_id != get_mock_owner_id():
                    return row
            try:
                row = self.deployments.get(row["user_id"], row["id"])
            except DeploymentNotFoundError:
                return row

        reserved_until = _parse_ts(row.get("reserved_until") or (row.get("metadata") or {}).get("reserved_until"))
        if row.get("status") in ACTIVE_STATUSES and reserved_until is not None and now >= reserved_until:
            return self._expire_reserved_deployment(row, now, report)

        if row.get("status") == "running" and reserved_until is not None:
            remaining_sec = (reserved_until - now).total_seconds()
            expiry_iso = reserved_until.isoformat()
            meta = dict(row.get("metadata") or {})
            if 0 < remaining_sec <= 600 and meta.get("expiry_reminder_sent_for") != expiry_iso:
                emit_deployment_expiry_reminder_notification(
                    user_id=row["user_id"],
                    deployment=row,
                    reserved_until=reserved_until,
                    remaining_seconds=int(remaining_sec),
                )
                try:
                    self.deployments.repo.update_deployment(
                        row["user_id"],
                        row["id"],
                        {"metadata": {**meta, "expiry_reminder_sent_for": expiry_iso}},
                    )
                except Exception as exc:
                    logger.warning("Could not persist expiry_reminder_sent_for on %s: %s", row["id"], exc)

        if (
            row.get("status") in ACTIVE_STATUSES
            and (row.get("metadata") or {}).get("workload") == "notebook"
            and self._is_older_than(row, now, self.orphan_grace_seconds, fields=("created_at", "updated_at"))
        ):
            nb_id = notebook_id_for_deployment(row["id"])
            existing_nb = self.notebooks.get_notebook_by_id(
                user_id=row["user_id"],
                notebook_id=nb_id,
                resolve_ssh_key=False,
            )
            if existing_nb is None:
                report.orphans_detected += 1
                return self._cleanup_unattached_notebook_deployment(row, now, report)

        return row

    def _reconcile_provisioning(
        self,
        row: Dict[str, Any],
        now: datetime,
        report: ReconciliationReport,
    ) -> Dict[str, Any]:
        user_id = row["user_id"]
        dep_id = row["id"]
        provider_instance_id = row.get("provider_instance_id")

        if provider_instance_id:
            try:
                row = self.deployments.get(user_id, dep_id)
            except DeploymentNotFoundError:
                return row
            if row.get("status") != "provisioning":
                return row
            # Resumed instances re-enter 'provisioning' long after created_at; time them from the resume.
            anchor_row = {"provisioning_started_at": (row.get("metadata") or {}).get("provisioning_started_at"),
                          "created_at": row.get("created_at")}
            if not self._is_older_than(
                anchor_row,
                now,
                self.instance_provisioning_timeout_seconds,
                fields=("provisioning_started_at", "created_at"),
            ):
                return row
        elif not self._is_older_than(
            row,
            now,
            self.provisioning_timeout_seconds,
            fields=("created_at", "last_status_sync_at", "updated_at"),
        ):
            return row

        report.provisioning_timed_out += 1
        meta = dict(row.get("metadata") or {})

        if not provider_instance_id:
            provider = self._safe_provider(row.get("provider_id"))
            if provider is not None:
                found_id, released = self.deployments._reconcile_timeout(provider, dep_id)
                if found_id and released:
                    report.cleanups_succeeded += 1
                    return self._finish_timeout_cleanup(
                        row,
                        target_status="failed",
                        provider_instance_id=found_id,
                        message="Provisioning timed out; discovered provider instance was released.",
                        metadata={**meta, "provision_timed_out": True, "reconciliation_required": False},
                    )
                if found_id:
                    report.orphans_detected += 1
                    report.cleanups_failed += 1
                    attempts = int(meta.get("cleanup_attempts") or 0) + 1
                    return self._finish_timeout_cleanup(
                        row,
                        target_status="failed",
                        provider_instance_id=found_id,
                        message="Provisioning timed out and cleanup of discovered instance failed.",
                        metadata={
                            **meta,
                            "provision_timed_out": True,
                            "orphaned_instance": True,
                            "reconciliation_required": True,
                            "cleanup_attempts": attempts,
                            "cleanup_next_retry_at": _next_retry_iso(
                                now, attempts, self.cleanup_base_backoff_seconds, self.cleanup_max_backoff_seconds
                            ),
                        },
                    )

            return self._finish_timeout_cleanup(
                row,
                target_status="failed",
                message=(
                    f"Deployment remained in provisioning beyond {self.provisioning_timeout_seconds:.0f}s; "
                    "manual provider check may be required."
                ),
                metadata={**meta, "provision_timed_out": True, "reconciliation_required": True},
            )

        # Provider instance ID exists and stayed in 'provisioning' beyond timeout -> release it.
        provider = self._safe_provider(row.get("provider_id"))
        released = self.deployments._release(provider, provider_instance_id, dep_id) if provider else False
        if released:
            report.cleanups_succeeded += 1
            return self._finish_timeout_cleanup(
                row,
                target_status="failed",
                message=(
                    f"GPU stayed in provisioning beyond {self.instance_provisioning_timeout_seconds:.0f}s and was released."
                ),
                metadata={
                    **meta,
                    "provision_timed_out": True,
                    "reconciliation_required": False,
                },
            )

        report.orphans_detected += 1
        report.cleanups_failed += 1
        attempts = int(meta.get("cleanup_attempts") or 0) + 1
        return self._finish_timeout_cleanup(
            row,
            target_status="failed",
            message=(
                f"GPU stayed in provisioning beyond {self.instance_provisioning_timeout_seconds:.0f}s "
                "and cleanup failed; will retry."
            ),
            metadata={
                **meta,
                "provision_timed_out": True,
                "orphaned_instance": True,
                "reconciliation_required": True,
                "cleanup_attempts": attempts,
                "cleanup_next_retry_at": _next_retry_iso(
                    now, attempts, self.cleanup_base_backoff_seconds, self.cleanup_max_backoff_seconds
                ),
            },
        )

    def _retry_cleanup(
        self,
        row: Dict[str, Any],
        now: datetime,
        report: ReconciliationReport,
    ) -> Dict[str, Any]:
        user_id = row["user_id"]
        dep_id = row["id"]
        meta = dict(row.get("metadata") or {})
        provider = self._safe_provider(row.get("provider_id"))
        target_instance_id = row.get("provider_instance_id") or meta.get("orphaned_provider_instance_id")
        attempts = int(meta.get("cleanup_attempts") or 0) + 1

        if provider is None:
            return self._record_cleanup_retry_failure(row, meta, attempts, now, "Provider is not registered.")

        if target_instance_id:
            released = self.deployments._release(provider, target_instance_id, dep_id)
            if released:
                report.cleanups_succeeded += 1
                next_status = "failed" if row.get("status") == "failed" else "terminated"
                updated_meta = {
                    **meta,
                    "orphaned_instance": False,
                    "orphaned_deployment": False,
                    "reconciliation_required": False,
                    "cleanup_attempts": attempts,
                    "cleanup_completed_at": now.isoformat(),
                }
                fields: Dict[str, Any] = {
                    **_status_fields(next_status, row),
                    "metadata": updated_meta,
                    "error_message": (
                        f"Cleaned up orphaned instance {target_instance_id} during reconciliation."
                    )[:ERROR_MESSAGE_MAX],
                }
                if not row.get("provider_instance_id") and target_instance_id:
                    fields["provider_instance_id"] = target_instance_id
                saved = _conditional_update(self.deployments.repo, user_id, dep_id, (row["status"],), fields)
                if saved is not None and saved.get("status") != row.get("status"):
                    evt_name = "terminated" if saved.get("status") == "terminated" else "failed"
                    emit_deployment_lifecycle_notification(
                        evt_name,
                        user_id=user_id,
                        deployment=saved,
                        previous_status=row.get("status"),
                        error_message=saved.get("error_message"),
                    )
                    record_deployment_lifecycle_event(
                        self.deployments.repo,
                        evt_name,
                        user_id=user_id,
                        deployment=saved,
                        previous_status=row.get("status"),
                        message=saved.get("error_message"),
                    )
                if saved is not None and not saved.get("started_at"):
                    release_prepaid_hold_for_deployment(
                        self.deployments.repo,
                        self.deployments._active_wallet_rpc(),
                        saved,
                        reason="Orphaned instance released during reconciliation",
                    )
                return saved or {**row, **fields}

            report.cleanups_failed += 1
            return self._record_cleanup_retry_failure(
                row,
                meta,
                attempts,
                now,
                f"Cleanup retry {attempts} failed for instance {target_instance_id}.",
            )

        # No instance ID yet (e.g., previous 60s timeout): re-check adapter lookup if supported.
        finder = getattr(provider, "find_instance_by_deployment", None)
        if not callable(finder):
            updated_meta = {**meta, "cleanup_exhausted": True}
            saved = _conditional_update(
                self.deployments.repo,
                user_id,
                dep_id,
                (row["status"],),
                {"metadata": updated_meta},
            )
            return saved or {**row, "metadata": updated_meta}

        found_id, released = self.deployments._reconcile_timeout(provider, dep_id)
        if found_id and released:
            report.cleanups_succeeded += 1
            updated_meta = {
                **meta,
                "orphaned_instance": False,
                "orphaned_deployment": False,
                "reconciliation_required": False,
                "cleanup_attempts": attempts,
                "cleanup_completed_at": now.isoformat(),
            }
            fields = {
                **_status_fields("failed" if row.get("status") == "failed" else "terminated", row),
                "provider_instance_id": found_id,
                "metadata": updated_meta,
                "error_message": f"Found and released instance {found_id} after timeout.",
            }
            saved = _conditional_update(self.deployments.repo, user_id, dep_id, (row["status"],), fields)
            if saved is not None and saved.get("status") != row.get("status"):
                evt_name = "terminated" if saved.get("status") == "terminated" else "failed"
                emit_deployment_lifecycle_notification(
                    evt_name,
                    user_id=user_id,
                    deployment=saved,
                    previous_status=row.get("status"),
                    error_message=saved.get("error_message"),
                )
                record_deployment_lifecycle_event(
                    self.deployments.repo,
                    evt_name,
                    user_id=user_id,
                    deployment=saved,
                    previous_status=row.get("status"),
                    message=saved.get("error_message"),
                )
            if saved is not None and not saved.get("started_at"):
                release_prepaid_hold_for_deployment(
                    self.deployments.repo,
                    self.deployments._active_wallet_rpc(),
                    saved,
                    reason="Timed-out provisioning instance released during reconciliation",
                )
            return saved or {**row, **fields}

        report.cleanups_failed += 1
        if found_id:
            meta["orphaned_instance"] = True
            meta["orphaned_provider_instance_id"] = found_id
        return self._record_cleanup_retry_failure(
            row,
            meta,
            attempts,
            now,
            "Timeout reconciliation lookup/cleanup did not succeed yet.",
        )

    def _cleanup_unattached_notebook_deployment(
        self,
        row: Dict[str, Any],
        now: datetime,
        report: ReconciliationReport,
    ) -> Dict[str, Any]:
        user_id = row["user_id"]
        dep_id = row["id"]
        meta = dict(row.get("metadata") or {})
        provider = self._safe_provider(row.get("provider_id"))
        instance_id = row.get("provider_instance_id")

        released = (
            self.deployments._release(provider, instance_id, dep_id)
            if (provider is not None and instance_id)
            else True
        )
        if released:
            report.cleanups_succeeded += 1
            fields = {
                **_status_fields("terminated", row),
                "error_message": "Orphaned GPU deployment without notebook session was terminated.",
                "metadata": {
                    **meta,
                    "orphaned_deployment": False,
                    "reconciliation_required": False,
                    "cleanup_completed_at": now.isoformat(),
                },
            }
            saved = _conditional_update(self.deployments.repo, user_id, dep_id, (row["status"],), fields)
            if saved is not None and saved.get("status") != row.get("status"):
                emit_deployment_lifecycle_notification(
                    "terminated",
                    user_id=user_id,
                    deployment=saved,
                    previous_status=row.get("status"),
                    error_message=saved.get("error_message"),
                )
                record_deployment_lifecycle_event(
                    self.deployments.repo,
                    "terminated",
                    user_id=user_id,
                    deployment=saved,
                    previous_status=row.get("status"),
                    message=saved.get("error_message"),
                )
            return saved or {**row, **fields}

        report.cleanups_failed += 1
        attempts = int(meta.get("cleanup_attempts") or 0) + 1
        return self._record_cleanup_retry_failure(
            row,
            {**meta, "orphaned_deployment": True, "orphaned_instance": True},
            attempts,
            now,
            f"Orphaned deployment cleanup failed for instance {instance_id}.",
        )

    def _reconcile_notebook(
        self,
        notebook: SupabaseNotebookRecord,
        cached_deployment: Optional[Dict[str, Any]],
        now: datetime,
        report: ReconciliationReport,
    ) -> None:
        dep_id = str(notebook.deployment_id)
        deployment = cached_deployment
        if deployment is None:
            try:
                deployment = self.deployments.get(notebook.user_id, dep_id)
            except DeploymentNotFoundError:
                return

        # Retry GPU release when notebook already entered 'failed' (e.g., startup timeout) while GPU kept running.
        if (
            notebook.status == "failed"
            and deployment.get("status") in ACTIVE_STATUSES
            and deployment.get("provider_instance_id")
            and _backoff_ready(deployment.get("metadata") or {}, now, self.max_cleanup_attempts)
        ):
            _release_deployment(
                self.deployments,
                notebook.user_id,
                dep_id,
                reason="retrying cleanup for failed notebook deployment",
            )
            after = self.deployments.repo.get(notebook.user_id, dep_id)
            if after is not None and after.get("status") == "terminated":
                report.cleanups_succeeded += 1
                self._clear_reconciliation_flag(after)
            else:
                report.cleanups_failed += 1
                target = after or deployment
                meta = dict(target.get("metadata") or {})
                attempts = int(meta.get("cleanup_attempts") or 0) + 1
                self._record_cleanup_retry_failure(
                    target,
                    {**meta, "orphaned_deployment": True},
                    attempts,
                    now,
                    f"Failed notebook cleanup retry {attempts} did not terminate deployment {dep_id}.",
                )
            return

        before_status = notebook.status
        dep_before_status = deployment.get("status")
        synced = _sync_notebook_with_deployment(
            self.notebooks,
            notebook.user_id,
            notebook,
            self.deployments,
            deployment=deployment,
            probe=self.probe,
            now=now,
            startup_timeout=self.startup_timeout_seconds,
            check_readiness=True,
        )
        if synced.status != before_status:
            report.notebooks_synced += 1
            if before_status == "starting" and synced.status == "failed":
                report.startup_timed_out += 1
                after = self.deployments.repo.get(notebook.user_id, dep_id)
                if after is not None and after.get("status") == "terminated":
                    report.cleanups_succeeded += 1
                elif after is not None and dep_before_status in ACTIVE_STATUSES:
                    report.cleanups_failed += 1
                    meta = dict(after.get("metadata") or {})
                    attempts = int(meta.get("cleanup_attempts") or 0) + 1
                    self._record_cleanup_retry_failure(
                        after,
                        {**meta, "orphaned_deployment": True},
                        attempts,
                        now,
                        f"Startup timeout cleanup failed for deployment {dep_id}.",
                    )

    def _expire_reserved_deployment(
        self,
        row: Dict[str, Any],
        now: datetime,
        report: ReconciliationReport,
    ) -> Dict[str, Any]:
        """Auto-terminate a fixed-duration prepaid deployment once reserved_until elapses and settle usage."""
        user_id = row["user_id"]
        dep_id = row["id"]
        prev_status = str(row.get("status") or "")
        meta = dict(row.get("metadata") or {})
        provider = self._safe_provider(row.get("provider_id"))
        instance_id = row.get("provider_instance_id")

        released = (
            self.deployments._release(provider, instance_id, dep_id)
            if (provider is not None and instance_id)
            else True
        )
        if not released:
            report.cleanups_failed += 1
            attempts = int(meta.get("cleanup_attempts") or 0) + 1
            return self._record_cleanup_retry_failure(
                row,
                {**meta, "reservation_expired": True, "orphaned_instance": True},
                attempts,
                now,
                f"Reserved duration ended but failed to release instance {instance_id}.",
            )

        report.cleanups_succeeded += 1
        fields: Dict[str, Any] = {
            **_status_fields("terminated", row),
            "stopped_at": now.isoformat() if prev_status == "running" else row.get("stopped_at"),
            "error_message": "Reserved GPU duration ended; deployment terminated and settled.",
            "metadata": {
                **meta,
                "reservation_expired": True,
                "reconciliation_required": False,
                "cleanup_completed_at": now.isoformat(),
            },
        }
        saved = _conditional_update(
            self.deployments.repo,
            user_id,
            dep_id,
            (prev_status,),
            fields,
            verified=(prev_status == "running"),
            wallet_rpc=self.deployments._active_wallet_rpc(),
            cap_to_reserved=True,
        )
        if saved is not None and saved.get("status") != prev_status:
            if prev_status == "provisioning":
                release_prepaid_hold_for_deployment(
                    self.deployments.repo,
                    self.deployments._active_wallet_rpc(),
                    saved,
                    reason="Reservation window expired before running",
                )
            emit_deployment_lifecycle_notification(
                "terminated",
                user_id=user_id,
                deployment=saved,
                previous_status=prev_status,
                error_message=saved.get("error_message"),
            )
            record_deployment_lifecycle_event(
                self.deployments.repo,
                "terminated",
                user_id=user_id,
                deployment=saved,
                previous_status=prev_status,
                message=saved.get("error_message"),
            )
        return saved or {**row, **fields}

    def _finish_timeout_cleanup(
        self,
        row: Dict[str, Any],
        *,
        target_status: str,
        message: str,
        metadata: Dict[str, Any],
        provider_instance_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        fields: Dict[str, Any] = {
            **_status_fields(target_status, row),
            "error_message": message[:ERROR_MESSAGE_MAX],
            "metadata": metadata,
        }
        if provider_instance_id and not row.get("provider_instance_id"):
            fields["provider_instance_id"] = provider_instance_id
        saved = _conditional_update(
            self.deployments.repo,
            row["user_id"],
            row["id"],
            (row["status"],),
            fields,
        )
        if saved is not None and saved.get("status") != row.get("status"):
            event = "timed_out" if metadata.get("provision_timed_out") else "failed"
            if target_status == "terminated":
                event = "terminated"
            emit_deployment_lifecycle_notification(
                event,
                user_id=row["user_id"],
                deployment=saved,
                previous_status=row.get("status"),
                error_message=message,
            )
            record_deployment_lifecycle_event(
                self.deployments.repo,
                event,
                user_id=row["user_id"],
                deployment=saved,
                previous_status=row.get("status"),
                message=message,
                metadata={"timed_out": event == "timed_out"},
            )
            if row.get("status") == "provisioning" and not bool(metadata.get("reconciliation_required")):
                release_prepaid_hold_for_deployment(
                    self.deployments.repo,
                    self.deployments._active_wallet_rpc(),
                    saved,
                    reason="Provisioning timed out cleanly",
                )
        return saved or {**row, **fields}

    def _record_cleanup_retry_failure(
        self,
        row: Dict[str, Any],
        meta: Dict[str, Any],
        attempts: int,
        now: datetime,
        message: str,
    ) -> Dict[str, Any]:
        exhausted = attempts >= self.max_cleanup_attempts
        updated_meta = {
            **meta,
            "reconciliation_required": True,
            "cleanup_attempts": attempts,
            "cleanup_exhausted": exhausted,
            "cleanup_next_retry_at": (
                None
                if exhausted
                else _next_retry_iso(
                    now,
                    attempts,
                    self.cleanup_base_backoff_seconds,
                    self.cleanup_max_backoff_seconds,
                )
            ),
        }
        if exhausted:
            logger.error(
                "Cleanup exhausted after %d attempts for deployment %s; manual intervention required.",
                attempts,
                row["id"],
            )
        fields: Dict[str, Any] = {
            "metadata": updated_meta,
            "error_message": message[:ERROR_MESSAGE_MAX],
            "last_status_sync_at": now.isoformat(),
        }
        saved = _conditional_update(
            self.deployments.repo,
            row["user_id"],
            row["id"],
            (row["status"],),
            fields,
        )
        if saved is not None and saved.get("status") != row.get("status"):
            event = "timed_out" if metadata.get("provision_timed_out") else "failed"
            if target_status == "terminated":
                event = "terminated"
            emit_deployment_lifecycle_notification(
                event,
                user_id=row["user_id"],
                deployment=saved,
                previous_status=row.get("status"),
                error_message=message,
            )
            record_deployment_lifecycle_event(
                self.deployments.repo,
                event,
                user_id=row["user_id"],
                deployment=saved,
                previous_status=row.get("status"),
                message=message,
                metadata={"timed_out": event == "timed_out"},
            )
        return saved or {**row, **fields}

    def _clear_reconciliation_flag(self, row: Dict[str, Any]) -> Dict[str, Any]:
        meta = {**(row.get("metadata") or {}), "reconciliation_required": False, "orphaned_deployment": False}
        saved = _conditional_update(
            self.deployments.repo,
            row["user_id"],
            row["id"],
            (row["status"],),
            {"metadata": meta},
        )
        return saved or {**row, "metadata": meta}

    def _safe_provider(self, provider_id: Optional[str]):
        if not provider_id:
            return None
        try:
            return self.deployments.registry.get(provider_id)
        except Exception:  # noqa: BLE001
            return None

    @staticmethod
    def _is_older_than(
        row: Dict[str, Any],
        now: datetime,
        threshold_seconds: float,
        *,
        fields: Tuple[str, ...] = ("started_at", "created_at", "updated_at", "last_status_sync_at"),
    ) -> bool:
        anchor = None
        for key in fields:
            anchor = _parse_ts(row.get(key))
            if anchor is not None:
                break
        if anchor is None:
            return False
        return (now - anchor).total_seconds() > threshold_seconds


def is_reconciler_enabled() -> bool:
    """Enable background reconciliation by default in live serving, disabled in test mode unless requested."""
    override = os.getenv("DEPLOYMENT_RECONCILER_ENABLED")
    if override is not None and override.strip():
        return override.strip().lower() in ("1", "true", "yes", "on")
    if os.getenv("INFERXE_TEST_MODE", "").strip().lower() in ("1", "true", "yes"):
        return False
    return True


def get_reconciler_interval_seconds() -> float:
    raw = os.getenv("DEPLOYMENT_RECONCILER_INTERVAL_SECONDS", str(DEFAULT_RECONCILE_INTERVAL_SECONDS)).strip()
    try:
        return max(1.0, float(raw))
    except ValueError:
        return DEFAULT_RECONCILE_INTERVAL_SECONDS


def build_default_reconciler() -> DeploymentReconciler:
    """Construct the default background reconciler wired to authoritative deployment storage."""
    dep_service = GpuDeploymentService(
        repo=get_deployment_repository(),
        ssh_repo=SupabaseSSHKeyRepository(),
    )
    nb_repo = SupabaseNotebookRepository()
    return DeploymentReconciler(deployments=dep_service, notebooks=nb_repo)


async def run_reconciliation_loop(
    reconciler: DeploymentReconciler,
    interval_seconds: float,
    stop_event: asyncio.Event,
) -> None:
    """Periodic asyncio loop running synchronous reconciliation ticks off the event loop."""
    interval = max(1.0, float(interval_seconds))
    logger.info("Background deployment reconciler started (interval=%.1fs).", interval)
    try:
        while not stop_event.is_set():
            try:
                await asyncio.to_thread(reconciler.run_once)
            except Exception as err:  # noqa: BLE001 - never terminate background loop on transient failure
                logger.error("Background reconciliation tick failed (%s).", type(err).__name__)
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=interval)
            except asyncio.TimeoutError:
                continue
    except asyncio.CancelledError:
        pass
    finally:
        logger.info("Background deployment reconciler stopped.")
