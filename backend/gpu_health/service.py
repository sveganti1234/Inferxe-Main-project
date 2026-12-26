"""
GPU Health Service Layer
========================
Coordinates between the pure domain GpuHealthEngine, persistence layers
(SQLAlchemy/PostgreSQL/Supabase), and Inferexe cloud provider adapters.
"""

import asyncio
import logging
import os
import re
from typing import List, Optional, Dict, Any, Callable, Tuple
from datetime import datetime, timezone

from .core.engine import GpuHealthEngine
from .core.types import (
    HealthReport,
    DeploymentRequirement,
    ReadinessResult,
)
from .models import GpuHealthRecord

logger = logging.getLogger("inferxe.gpu_health.service")


class GpuHealthService:
    """Service facade handling health check execution, caching, persistence, and provider bridging."""

    _local_table_ready = False

    def __init__(
        self,
        engine: Optional[GpuHealthEngine] = None,
        db_session_factory=None,
        http_client_factory: Optional[Callable[[], Any]] = None,
    ):
        self.engine = engine or GpuHealthEngine()
        self._db_session_factory = db_session_factory
        self._http_client_factory = http_client_factory
        self._mock_fleet_engine: Optional[GpuHealthEngine] = None
        self._mock_lookup_engine: Optional[GpuHealthEngine] = None

    @staticmethod
    def _is_mock_fallback_allowed() -> bool:
        return (os.getenv("GPU_HEALTH_COLLECTOR") or "auto").strip().lower() != "nvidia"

    @staticmethod
    def _is_inventory_sync_enabled() -> bool:
        return (os.getenv("GPU_INVENTORY_SYNC_ENABLED") or "true").strip().lower() not in {"0", "false", "no", "off"}

    @staticmethod
    def _fetch_active_gpu_listings() -> List[Dict[str, Any]]:
        try:
            from inference.supabase_config import get_supabase_settings
            import httpx
            settings = get_supabase_settings()
            headers = {
                "apikey": settings.service_role_key,
                "Authorization": f"Bearer {settings.service_role_key}",
                "Content-Type": "application/json",
            }
            resp = httpx.get(
                settings.rest_url("gpu_listings"),
                headers=headers,
                params={"select": "id,provider_id,name,gpu_model,vram,architecture,region,quantity,status", "status": "neq.unavailable"},
                timeout=5.0,
            )
            resp.raise_for_status()
            data = resp.json()
            return data if isinstance(data, list) else []
        except Exception as exc:
            logger.warning("Failed to fetch gpu_listings for mock sync: %s", type(exc).__name__)
            return []

    @staticmethod
    def _fetch_active_deployments_by_listing() -> Optional[Dict[str, int]]:
        try:
            from inference.supabase_config import get_supabase_settings
            import httpx
            settings = get_supabase_settings()
            headers = {
                "apikey": settings.service_role_key,
                "Authorization": f"Bearer {settings.service_role_key}",
                "Content-Type": "application/json",
            }
            resp = httpx.get(
                settings.rest_url("deployments"),
                headers=headers,
                params={"select": "listing_id,status", "status": "in.(provisioning,running)", "listing_id": "not.is.null"},
                timeout=5.0,
            )
            resp.raise_for_status()
            rows = resp.json()
            counts: Dict[str, int] = {}
            if isinstance(rows, list):
                for r in rows:
                    lid = str(r.get("listing_id") or "").strip()
                    if lid:
                        counts[lid] = counts.get(lid, 0) + 1
            return counts
        except Exception as exc:
            logger.warning("Failed to fetch active deployments for mock sync: %s", type(exc).__name__)
            return None

    def _get_mock_engine(self, include_test_fixtures: bool = False) -> Optional[GpuHealthEngine]:
        """Return a reused mock fallback engine unless nvidia-only mode is forced."""
        if not self._is_mock_fallback_allowed():
            return None
        from .collectors.mock_collector import MockGpuCollector
        if include_test_fixtures:
            if self._mock_lookup_engine is None:
                self._mock_lookup_engine = GpuHealthEngine(
                    collector=MockGpuCollector(include_test_fixtures=True),
                    thresholds=self.engine.thresholds,
                )
            return self._mock_lookup_engine
        if self._mock_fleet_engine is None:
            self._mock_fleet_engine = GpuHealthEngine(
                collector=MockGpuCollector(include_test_fixtures=False),
                thresholds=self.engine.thresholds,
            )
        return self._mock_fleet_engine

    @staticmethod
    def _sanitize_error_text(text: str, max_len: int = 240) -> str:
        """Strip tokens/credentials from error strings before returning or logging."""
        if not text:
            return "Unknown database error"
        cleaned = re.sub(r"https?://[^\s]+", "[url]", text)
        cleaned = re.sub(r"(Bearer\s+)[A-Za-z0-9._\-]+", r"\1[redacted]", cleaned, flags=re.IGNORECASE)
        cleaned = re.sub(r"(sb_secret_[A-Za-z0-9._\-]+)", "[redacted]", cleaned)
        cleaned = cleaned.strip()
        if len(cleaned) > max_len:
            return cleaned[:max_len] + "..."
        return cleaned

    @staticmethod
    def _is_legacy_sql_configured() -> bool:
        try:
            from inference.database import LEGACY_SQL_CONFIGURED
            return LEGACY_SQL_CONFIGURED
        except Exception:
            return False

    def _get_supabase_config(self) -> Tuple[Optional[Any], Optional[str]]:
        """Resolve Supabase PostgREST settings if configured in environment."""
        try:
            from inference.supabase_config import get_supabase_settings, SupabaseConfigurationError
        except Exception:
            return None, None
        try:
            return get_supabase_settings(), None
        except SupabaseConfigurationError as exc:
            return None, self._sanitize_error_text(str(exc))
        except Exception as exc:
            return None, self._sanitize_error_text(str(exc))

    def _make_http_client(self):
        if self._http_client_factory is not None:
            return self._http_client_factory()
        import httpx2
        return httpx2.AsyncClient(timeout=5.0)

    def _get_db(self):
        """Retrieve SQLAlchemy session (injectable for tests or falls back to global SessionLocal)."""
        if self._db_session_factory:
            return self._db_session_factory()
        try:
            from inference.database import SessionLocal, engine, is_local_database
            # Create the table only in a local database, once per process. Shared databases (Supabase) get it from
            # database/migrations; create_all there added ORM-shaped tables and duplicate indexes (migration 014).
            if is_local_database(engine) and not GpuHealthService._local_table_ready:
                from .models import Base
                try:
                    Base.metadata.create_all(bind=engine, tables=[GpuHealthRecord.__table__], checkfirst=True)
                    GpuHealthService._local_table_ready = True
                except Exception as exc:
                    logger.warning("Could not create the local gpu_health_history table: %s", type(exc).__name__)
            return SessionLocal()
        except Exception:
            return None

    @staticmethod
    def _extract_metrics_snapshot(report: HealthReport) -> Dict[str, Any]:
        """Consolidate captured hardware telemetry from individual checks into one flat dict."""
        snapshot: Dict[str, Any] = {}
        total_vram = getattr(report.device_info, "total_vram_bytes", None)
        if total_vram is not None:
            snapshot["total_vram_bytes"] = total_vram
        for chk in report.individual_checks:
            if chk.metrics:
                for key in (
                    "total_vram_bytes",
                    "vram_used_bytes",
                    "vram_free_bytes",
                    "usage_pct",
                    "temperature_celsius",
                    "memory_temperature_celsius",
                    "fan_speed_pct",
                    "throttle_reasons",
                    "gpu_utilization_pct",
                    "memory_utilization_pct",
                    "power_draw_watts",
                    "power_limit_watts",
                    "ecc_uncorrectable_errors",
                    "ecc_correctable_errors",
                ):
                    if key in chk.metrics and chk.metrics[key] is not None:
                        snapshot[key] = chk.metrics[key]
        return snapshot

    async def list_gpus_health(self) -> List[Dict[str, Any]]:
        """List health summary for all registered / detected GPUs.
        Checks real/preferred collector first; falls back to mock collector if zero devices are found.
        """
        if self._is_inventory_sync_enabled():
            from .collectors.mock_collector import MockGpuCollector
            root_collector = self.engine.collector
            mock_collectors: List[MockGpuCollector] = []
            if isinstance(root_collector, MockGpuCollector):
                mock_collectors.append(root_collector)
            elif hasattr(root_collector, "collectors"):
                for sub in getattr(root_collector, "collectors", []):
                    if isinstance(sub, MockGpuCollector):
                        mock_collectors.append(sub)
            if mock_collectors:
                listings = self._fetch_active_gpu_listings()
                active_deps = self._fetch_active_deployments_by_listing()
                for mc in mock_collectors:
                    mc.sync_from_listings(listings, active_deployments_by_listing=active_deps)

        devices = await self.engine.detect_gpus()
        if not devices:
            mock_engine = self._get_mock_engine(include_test_fixtures=False)
            if mock_engine is not None:
                try:
                    if self._is_inventory_sync_enabled():
                        from .collectors.mock_collector import MockGpuCollector
                        if isinstance(mock_engine.collector, MockGpuCollector):
                            mock_engine.collector.sync_from_listings(
                                self._fetch_active_gpu_listings(),
                                active_deployments_by_listing=self._fetch_active_deployments_by_listing(),
                            )
                            mock_engine.invalidate_cache()
                    mock_devices = await mock_engine.detect_gpus()
                    if mock_devices:
                        devices = mock_devices
                        active_engine = mock_engine
                    else:
                        active_engine = self.engine
                except Exception:
                    active_engine = self.engine
            else:
                active_engine = self.engine
        else:
            active_engine = self.engine

        summaries = []
        for dev in devices:
            try:
                report = await active_engine.run_all_checks(dev.gpu_id)
                metrics_snapshot = self._extract_metrics_snapshot(report)
                summaries.append({
                    "gpu_id": dev.gpu_id,
                    "device_info": dev.model_dump(),
                    "overall_status": report.overall_status.value,
                    "health_score": report.health_score,
                    "availability_status": report.availability_status.value,
                    "is_deployment_ready": report.is_deployment_ready,
                    "source": report.source,
                    "metrics": metrics_snapshot,
                    "timestamp": report.timestamp.isoformat(),
                    "execution_duration_ms": report.execution_duration_ms,
                })
            except Exception as exc:
                logger.warning(f"Error generating health summary for {dev.gpu_id}: {exc}")
                source = (
                    "mock"
                    if "mock" in (dev.vendor or "").lower()
                    or dev.gpu_id.startswith("mock-")
                    or dev.gpu_id.startswith("sample-gpu-")
                    else "hardware"
                )
                summaries.append({
                    "gpu_id": dev.gpu_id,
                    "device_info": dev.model_dump(),
                    "overall_status": "unavailable",
                    "health_score": None,
                    "availability_status": "offline",
                    "is_deployment_ready": False,
                    "source": source,
                    "metrics": {"total_vram_bytes": dev.total_vram_bytes},
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                    "execution_duration_ms": 0.0,
                    "error": "Health check summary unavailable.",
                })
        return summaries

    async def get_gpu_health_report(
        self,
        gpu_id: str,
        persist: bool = False,
        timeout_seconds: Optional[float] = None,
        force_refresh: bool = False,
    ) -> HealthReport:
        """Fetch or run full health check for specific GPU and optionally persist."""
        from .core.collector import DeviceNotFoundError
        if force_refresh:
            self.engine.invalidate_cache(gpu_id)
        try:
            report = await self.engine.run_all_checks(gpu_id, timeout_seconds=timeout_seconds)
        except DeviceNotFoundError:
            if not (gpu_id.startswith("mock-") or gpu_id.startswith("sample-gpu-")):
                raise
            mock_engine = self._get_mock_engine(include_test_fixtures=True)
            if mock_engine is not None and gpu_id.startswith("mock-listing-") and self._is_inventory_sync_enabled():
                from .collectors.mock_collector import MockGpuCollector
                if isinstance(mock_engine.collector, MockGpuCollector):
                    mock_engine.collector.sync_from_listings(
                        self._fetch_active_gpu_listings(),
                        active_deployments_by_listing=self._fetch_active_deployments_by_listing(),
                    )
            if mock_engine is None:
                raise
            if force_refresh:
                mock_engine.invalidate_cache(gpu_id)
            report = await mock_engine.run_all_checks(gpu_id, timeout_seconds=timeout_seconds)
        if persist:
            await self.persist_health_report(report)
        return report

    async def check_deployment_readiness(
        self,
        gpu_id: str,
        requirement: DeploymentRequirement,
    ) -> ReadinessResult:
        """Evaluate if the GPU can accept the requested deployment."""
        from .core.collector import DeviceNotFoundError
        try:
            return await self.engine.check_deployment_readiness(gpu_id, requirement)
        except DeviceNotFoundError:
            if not (gpu_id.startswith("mock-") or gpu_id.startswith("sample-gpu-")):
                raise
            mock_engine = self._get_mock_engine(include_test_fixtures=True)
            if mock_engine is not None and gpu_id.startswith("mock-listing-") and self._is_inventory_sync_enabled():
                from .collectors.mock_collector import MockGpuCollector
                if isinstance(mock_engine.collector, MockGpuCollector):
                    mock_engine.collector.sync_from_listings(
                        self._fetch_active_gpu_listings(),
                        active_deployments_by_listing=self._fetch_active_deployments_by_listing(),
                    )
            if mock_engine is None:
                raise
            return await mock_engine.check_deployment_readiness(gpu_id, requirement)

    def _persist_via_db_sync(
        self,
        session_factory: Callable[[], Any],
        report: HealthReport,
        created_at: datetime,
        summary_msg: str,
        serialized_checks: List[Dict[str, Any]],
        metrics_snapshot: Dict[str, Any],
    ) -> Optional[str]:
        db = session_factory()
        if db is None:
            return None
        return self._persist_sqlalchemy(db, report, created_at, summary_msg, serialized_checks, metrics_snapshot)

    async def persist_health_report(self, report: HealthReport) -> Optional[str]:
        """Save a health check report to Supabase PostgREST or SQLAlchemy database history."""
        ts = report.timestamp
        if ts.tzinfo is None:
            ts = ts.replace(tzinfo=timezone.utc)
        else:
            ts = ts.astimezone(timezone.utc)

        summary_msg = f"{report.overall_status.value.upper()} (Score: {report.health_score}): {len(report.individual_checks)} checks executed."
        metrics_snapshot = self._extract_metrics_snapshot(report)
        serialized_checks = [c.model_dump(mode="json") for c in report.individual_checks]

        # 1. Explicit SQLAlchemy session factory takes precedence (used by tests and custom DB bindings).
        if self._db_session_factory is not None:
            return await asyncio.to_thread(
                self._persist_via_db_sync,
                self._db_session_factory,
                report,
                ts,
                summary_msg,
                serialized_checks,
                metrics_snapshot,
            )

        # 2. Primary production backend: Supabase PostgREST (public.gpu_health_history).
        supabase_settings, cfg_err = self._get_supabase_config()
        if supabase_settings is not None:
            payload = {
                "gpu_id": report.gpu_id,
                "vendor": report.device_info.vendor,
                "model": report.device_info.model,
                "health_status": report.overall_status.value,
                "health_score": float(report.health_score) if report.health_score is not None else None,
                "availability_status": report.availability_status.value,
                "is_deployment_ready": report.is_deployment_ready,
                "summary": summary_msg,
                "check_results": serialized_checks,
                "metrics": metrics_snapshot,
                "recommendations": report.recommendations,
                "execution_duration_ms": int(report.execution_duration_ms),
                "created_at": ts.isoformat(),
            }
            try:
                async with self._make_http_client() as client:
                    resp = await client.post(
                        supabase_settings.rest_url("gpu_health_history"),
                        headers=supabase_settings.auth_headers({"Prefer": "return=representation"}),
                        json=payload,
                    )
                if resp.status_code in (200, 201):
                    body = resp.json() if resp.content else []
                    row = body[0] if isinstance(body, list) and body else (body if isinstance(body, dict) else {})
                    record_id = str(row.get("id") or "supabase-saved")
                    report.persisted = True
                    report.persistence_error = None
                    return record_id

                err_msg = f"Supabase persistence failed (HTTP {resp.status_code}): {self._sanitize_error_text(resp.text)}"
                logger.error(f"Failed to persist GPU health report for {report.gpu_id}: {err_msg}")
                report.persisted = False
                report.persistence_error = err_msg
                return None
            except Exception as exc:
                err_msg = f"Supabase persistence error: {self._sanitize_error_text(str(exc))}"
                logger.error(f"Failed to persist GPU health report for {report.gpu_id}: {err_msg}")
                report.persisted = False
                report.persistence_error = err_msg
                return None

        # 3. Optional legacy direct SQLAlchemy backend (run blocking I/O off the event loop).
        if self._is_legacy_sql_configured():
            record_id = await asyncio.to_thread(
                self._persist_via_db_sync,
                self._get_db,
                report,
                ts,
                summary_msg,
                serialized_checks,
                metrics_snapshot,
            )
            if record_id is not None or report.persistence_error is not None:
                return record_id

        err_msg = cfg_err or "No persistent database backend configured (Supabase or PostgreSQL)."
        logger.warning(f"Skipping GPU health persistence for {report.gpu_id}: {err_msg}")
        report.persisted = False
        report.persistence_error = err_msg
        return None

    def _persist_sqlalchemy(
        self,
        db: Any,
        report: HealthReport,
        created_at: datetime,
        summary_msg: str,
        serialized_checks: List[Dict[str, Any]],
        metrics_snapshot: Dict[str, Any],
    ) -> Optional[str]:
        try:
            record = GpuHealthRecord(
                gpu_id=report.gpu_id,
                vendor=report.device_info.vendor,
                model=report.device_info.model,
                health_status=report.overall_status.value,
                health_score=report.health_score,
                availability_status=report.availability_status.value,
                is_deployment_ready=report.is_deployment_ready,
                summary=summary_msg,
                check_results=serialized_checks,
                metrics=metrics_snapshot,
                recommendations=report.recommendations,
                execution_duration_ms=int(report.execution_duration_ms),
                created_at=created_at,
            )
            db.add(record)
            db.commit()
            db.refresh(record)
            report.persisted = True
            report.persistence_error = None
            return str(record.id)
        except Exception as exc:
            err_msg = self._sanitize_error_text(str(exc))
            logger.error(f"Failed to persist GPU health report for {report.gpu_id}: {err_msg}")
            try:
                db.rollback()
            except Exception:
                pass
            report.persisted = False
            report.persistence_error = err_msg
            return None
        finally:
            try:
                db.close()
            except Exception:
                pass

    @staticmethod
    def _parse_content_range_total(header_val: Optional[str], fallback_len: int) -> int:
        if not header_val or "/" not in header_val:
            return fallback_len
        total_part = header_val.rsplit("/", 1)[-1].strip()
        if total_part.isdigit():
            return int(total_part)
        return fallback_len

    def _query_via_db_sync(
        self,
        session_factory: Callable[[], Any],
        gpu_id: Optional[str] = None,
        status: Optional[str] = None,
        limit: int = 20,
        offset: int = 0,
    ) -> Optional[Dict[str, Any]]:
        db = session_factory()
        if db is None:
            return None
        return self._query_sqlalchemy_history(db, gpu_id=gpu_id, status=status, limit=limit, offset=offset)

    async def get_health_history(
        self,
        gpu_id: Optional[str] = None,
        status: Optional[str] = None,
        limit: int = 20,
        offset: int = 0,
    ) -> Dict[str, Any]:
        """
        Query past health audit records for a specific GPU or across the entire fleet.
        Returns matching records, total count, and persistence backend status.
        """
        if self._db_session_factory is not None:
            res = await asyncio.to_thread(
                self._query_via_db_sync,
                self._db_session_factory,
                gpu_id=gpu_id,
                status=status,
                limit=limit,
                offset=offset,
            )
            if res is not None:
                return res

        supabase_settings, cfg_err = self._get_supabase_config()
        if supabase_settings is not None:
            params: Dict[str, str] = {
                "select": "*",
                "order": "created_at.desc",
                "limit": str(limit),
                "offset": str(offset),
            }
            if gpu_id:
                params["gpu_id"] = f"eq.{gpu_id}"
            if status:
                params["health_status"] = f"eq.{status.lower()}"
            try:
                async with self._make_http_client() as client:
                    resp = await client.get(
                        supabase_settings.rest_url("gpu_health_history"),
                        headers=supabase_settings.auth_headers({"Prefer": "count=exact"}),
                        params=params,
                    )
                if resp.status_code not in (200, 206):
                    err_msg = f"Supabase history query failed (HTTP {resp.status_code}): {self._sanitize_error_text(resp.text)}"
                    logger.error(err_msg)
                    return {"total": 0, "history": [], "persisted_backend": "supabase", "error": err_msg}

                rows = resp.json() if resp.content else []
                if not isinstance(rows, list):
                    rows = []
                total = self._parse_content_range_total(resp.headers.get("content-range"), len(rows))
                items = [
                    {
                        "id": str(r.get("id", "")),
                        "gpu_id": r.get("gpu_id"),
                        "vendor": r.get("vendor"),
                        "model": r.get("model"),
                        "health_status": r.get("health_status"),
                        "health_score": r.get("health_score"),
                        "availability_status": r.get("availability_status"),
                        "is_deployment_ready": bool(r.get("is_deployment_ready", False)),
                        "summary": r.get("summary") or "",
                        "check_results": r.get("check_results") or [],
                        "metrics": r.get("metrics") or {},
                        "recommendations": r.get("recommendations") or [],
                        "created_at": r.get("created_at"),
                        "execution_duration_ms": r.get("execution_duration_ms"),
                        "source": (
                            "mock"
                            if (r.get("vendor") and "mock" in str(r.get("vendor")).lower())
                            or str(r.get("gpu_id") or "").startswith("mock-")
                            or str(r.get("gpu_id") or "").startswith("sample-gpu-")
                            else "hardware"
                        ),
                    }
                    for r in rows
                ]
                return {"total": total, "history": items, "persisted_backend": "supabase", "error": None}
            except Exception as exc:
                err_msg = f"Supabase history query error: {self._sanitize_error_text(str(exc))}"
                logger.error(err_msg)
                return {"total": 0, "history": [], "persisted_backend": "supabase", "error": err_msg}

        if self._is_legacy_sql_configured():
            res = await asyncio.to_thread(
                self._query_via_db_sync,
                self._get_db,
                gpu_id=gpu_id,
                status=status,
                limit=limit,
                offset=offset,
            )
            if res is not None:
                return res

        return {
            "total": 0,
            "history": [],
            "persisted_backend": "none",
            "error": cfg_err or "No persistent database backend configured.",
        }

    def _query_sqlalchemy_history(
        self,
        db: Any,
        gpu_id: Optional[str] = None,
        status: Optional[str] = None,
        limit: int = 20,
        offset: int = 0,
    ) -> Dict[str, Any]:
        try:
            query = db.query(GpuHealthRecord)
            if gpu_id:
                query = query.filter(GpuHealthRecord.gpu_id == gpu_id)
            if status:
                query = query.filter(GpuHealthRecord.health_status == status.lower())

            total = query.count()
            records = (
                query.order_by(GpuHealthRecord.created_at.desc())
                .offset(offset)
                .limit(limit)
                .all()
            )
            items = [
                {
                    "id": str(r.id),
                    "gpu_id": r.gpu_id,
                    "vendor": r.vendor,
                    "model": r.model,
                    "health_status": r.health_status,
                    "health_score": r.health_score,
                    "availability_status": r.availability_status,
                    "is_deployment_ready": r.is_deployment_ready,
                    "summary": r.summary,
                    "check_results": r.check_results or [],
                    "metrics": r.metrics or {},
                    "recommendations": r.recommendations or [],
                    "created_at": r.created_at.isoformat() if r.created_at else None,
                    "execution_duration_ms": r.execution_duration_ms,
                    "source": (
                        "mock"
                        if (r.vendor and "mock" in r.vendor.lower())
                        or (r.gpu_id or "").startswith("mock-")
                        or (r.gpu_id or "").startswith("sample-gpu-")
                        else "hardware"
                    ),
                }
                for r in records
            ]
            return {"total": total, "history": items, "persisted_backend": "sqlalchemy", "error": None}
        except Exception as exc:
            err_msg = self._sanitize_error_text(str(exc))
            logger.error(f"Failed to retrieve health history: {err_msg}")
            return {"total": 0, "history": [], "persisted_backend": "sqlalchemy", "error": err_msg}
        finally:
            try:
                db.close()
            except Exception:
                pass


# Default singleton instance
_DEFAULT_SERVICE: Optional[GpuHealthService] = None


def get_gpu_health_service() -> GpuHealthService:
    """Return singleton service instance."""
    global _DEFAULT_SERVICE
    if _DEFAULT_SERVICE is None:
        _DEFAULT_SERVICE = GpuHealthService()
    return _DEFAULT_SERVICE
