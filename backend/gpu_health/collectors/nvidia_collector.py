"""
NVIDIA Hardware Telemetry Collector
===================================
Queries live physical NVIDIA hardware telemetry using nvidia-smi or NVML.
Strictly returns real hardware data. If no NVIDIA hardware or tooling is present,
is_available() returns False and detection gracefully returns empty list.
"""

import os
import shutil
import subprocess
import asyncio
import time
from typing import List, Dict, Optional
from datetime import datetime, timezone

try:
    from gpu_health.core.collector import (
        BaseGpuCollector,
        CollectorTimeoutError,
        CollectorUnavailableError,
        DeviceNotFoundError,
    )
    from gpu_health.core.types import (
        GpuDeviceInfo,
        GpuMetrics,
        MetricCapability,
    )
except ImportError:
    from ..core.collector import (  # type: ignore
        BaseGpuCollector,
        CollectorTimeoutError,
        CollectorUnavailableError,
        DeviceNotFoundError,
    )
    from ..core.types import (  # type: ignore
        GpuDeviceInfo,
        GpuMetrics,
        MetricCapability,
    )


class NvidiaGpuCollector(BaseGpuCollector):
    """Production telemetry collector for NVIDIA GPU hardware."""

    def __init__(self, cache_ttl_seconds: float = 30.0, command_timeout_seconds: float = 5.0):
        self._smi_path: Optional[str] = shutil.which("nvidia-smi")
        self._cache_ttl_seconds: float = max(float(cache_ttl_seconds), 0.0)
        self._command_timeout_seconds: float = max(float(command_timeout_seconds), 0.1)
        self._cached_devices: Dict[str, GpuDeviceInfo] = {}
        self._last_detect_monotonic: Optional[float] = None
        self._cached_driver_fingerprint: Optional[str] = None
        self._cached_runtime_version: Optional[str] = None
        self._runtime_checked: bool = False

    def invalidate_cache(self, gpu_id: Optional[str] = None) -> None:
        """Invalidate cached device metadata and runtime detection state."""
        self._last_detect_monotonic = None
        self._runtime_checked = False
        self._cached_runtime_version = None
        if gpu_id is None:
            self._cached_devices.clear()
            self._cached_driver_fingerprint = None
        else:
            self._cached_devices.pop(gpu_id, None)

    def _is_cache_valid(self) -> bool:
        """Return True if cached device metadata is within the configured TTL."""
        if self._last_detect_monotonic is None or self._cache_ttl_seconds <= 0:
            return False
        return (time.monotonic() - self._last_detect_monotonic) < self._cache_ttl_seconds

    @property
    def collector_id(self) -> str:
        return "nvidia"

    @property
    def vendor_name(self) -> str:
        return "NVIDIA"

    def is_available(self) -> bool:
        """True only if nvidia-smi executable exists on system PATH."""
        return self._smi_path is not None

    @staticmethod
    def _has_cuda_execution() -> bool:
        """Return True only if an actual CUDA execution runtime (e.g. PyTorch CUDA) is available."""
        try:
            import torch
            return bool(torch.cuda.is_available())
        except Exception:
            return False

    def _detect_cuda_runtime_version(self) -> Optional[str]:
        """Extract CUDA version string (e.g. 'CUDA 13.5') from `nvidia-smi` output."""
        if self._runtime_checked:
            return self._cached_runtime_version
        self._runtime_checked = True
        if not self._smi_path:
            return None
        try:
            import re
            res = subprocess.run(
                [self._smi_path],
                capture_output=True,
                text=True,
                check=False,
                timeout=self._command_timeout_seconds,
            )
            output = res.stdout or ""
            match = re.search(r"CUDA(?:\s+UMD)?\s+Version:\s*([0-9]+(?:\.[0-9]+)*)", output, re.IGNORECASE)
            if match:
                self._cached_runtime_version = f"CUDA {match.group(1)}"
        except (subprocess.SubprocessError, OSError):
            self._cached_runtime_version = None
        return self._cached_runtime_version

    @staticmethod
    def _parse_float(val: Optional[str]) -> Optional[float]:
        if val is None:
            return None
        cleaned = val.strip()
        if not cleaned or cleaned.startswith("["):
            return None
        try:
            return float(cleaned)
        except (ValueError, TypeError):
            return None

    @staticmethod
    def _parse_int(val: Optional[str]) -> Optional[int]:
        if val is None:
            return None
        cleaned = val.strip()
        if not cleaned or cleaned.startswith("["):
            return None
        try:
            return int(float(cleaned))
        except (ValueError, TypeError):
            return None

    @staticmethod
    def _parse_throttle_reasons(val: Optional[str]) -> List[str]:
        if not val:
            return []
        cleaned = val.strip()
        if not cleaned or cleaned.startswith("["):
            return []
        try:
            mask = int(cleaned, 16) if cleaned.lower().startswith("0x") else int(cleaned)
        except ValueError:
            return []
        if mask == 0:
            return []
        reasons: List[str] = []
        # Standard NVML clocks_event_reasons bitmask flags
        bit_map = [
            (0x0000000000000001, "GPU_IDLE"),
            (0x0000000000000002, "APPLICATIONS_CLOCKS_SETTING"),
            (0x0000000000000004, "SW_POWER_CAP"),
            (0x0000000000000008, "HW_SLOWDOWN"),
            (0x0000000000000010, "SYNC_BOOST"),
            (0x0000000000000020, "SW_THERMAL_SLOWDOWN"),
            (0x0000000000000040, "HW_THERMAL_SLOWDOWN"),
            (0x0000000000000080, "HW_POWER_BRAKE_SLOWDOWN"),
        ]
        for bit, label in bit_map:
            if (mask & bit) and label not in ("GPU_IDLE", "APPLICATIONS_CLOCKS_SETTING"):
                reasons.append(label)
        # Ignore benign non-throttling bits (0x1 = GPU_IDLE, 0x2 = APPLICATIONS_CLOCKS_SETTING)
        active_non_benign = mask & ~0x0000000000000003
        if not reasons and active_non_benign != 0:
            reasons.append(f"THROTTLE_MASK_{hex(active_non_benign)}")
        return reasons

    def _run_smi_query(self, query_fields: List[str], timeout_seconds: Optional[float] = None) -> List[List[str]]:
        """Synchronously execute nvidia-smi query and parse CSV rows."""
        if not self._smi_path:
            raise CollectorUnavailableError("nvidia-smi utility is not found on PATH.", collector_id=self.collector_id)

        timeout = max(float(timeout_seconds or self._command_timeout_seconds), 0.1)
        cmd = [
            self._smi_path,
            f"--query-gpu={','.join(query_fields)}",
            "--format=csv,noheader,nounits",
        ]
        try:
            res = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                check=True,
                timeout=timeout,
            )
            rows = []
            for line in res.stdout.strip().splitlines():
                if line.strip():
                    parts = [p.strip() for p in line.split(",")]
                    rows.append(parts)
            return rows
        except subprocess.TimeoutExpired as exc:
            raise CollectorTimeoutError(
                f"nvidia-smi query timed out after {timeout:.1f}s.",
                collector_id=self.collector_id,
            ) from exc
        except (subprocess.SubprocessError, OSError) as exc:
            raise CollectorUnavailableError(f"nvidia-smi query failed: {exc}", collector_id=self.collector_id)

    async def detect_devices(self) -> List[GpuDeviceInfo]:
        """Discover live NVIDIA GPUs via nvidia-smi."""
        if not self.is_available():
            self.invalidate_cache()
            return []

        loop = asyncio.get_running_loop()
        fields = [
            "index",
            "name",
            "memory.total",
            "driver_version",
            "pci.bus_id",
            "ecc.errors.uncorrected.volatile.total",
            "ecc.errors.corrected.volatile.total",
            "uuid",
            "compute_cap",
        ]

        try:
            rows = await loop.run_in_executor(None, self._run_smi_query, fields)
        except CollectorTimeoutError:
            self.invalidate_cache()
            raise
        except Exception:
            self.invalidate_cache()
            if (os.getenv("GPU_HEALTH_COLLECTOR") or "").strip().lower() == "nvidia":
                raise
            return []

        fingerprint = "|".join(
            f"{r[0]}:{r[1] if len(r) > 1 else ''}:{r[3] if len(r) > 3 else ''}:{r[7] if len(r) > 7 else ''}:{r[8] if len(r) > 8 else ''}"
            for r in rows
            if len(r) >= 5
        )
        if fingerprint != self._cached_driver_fingerprint or self._cached_runtime_version is None:
            self._runtime_checked = False
            self._cached_runtime_version = None
            self._cached_driver_fingerprint = fingerprint

        runtime_ver = await loop.run_in_executor(None, self._detect_cuda_runtime_version)
        cuda_exec_ok = self._has_cuda_execution()

        devices: List[GpuDeviceInfo] = []
        new_cache: Dict[str, GpuDeviceInfo] = {}
        for row in rows:
            if len(row) < 5:
                continue
            idx_str, name, mem_total_mb_str, driver_ver, bus_id = row[:5]
            ecc_uncorr_raw = row[5] if len(row) > 5 else None
            ecc_corr_raw = row[6] if len(row) > 6 else None
            uuid_raw = row[7].strip() if len(row) > 7 and row[7] else None
            compute_cap_raw = row[8].strip() if len(row) > 8 and row[8] else None
            hardware_uuid = uuid_raw if (uuid_raw and not uuid_raw.startswith("[")) else None
            compute_capability = (
                compute_cap_raw
                if (compute_cap_raw and not compute_cap_raw.startswith("["))
                else None
            )
            try:
                idx = int(idx_str)
                mem_mb = float(mem_total_mb_str)
                total_bytes = int(mem_mb * 1024 * 1024)
            except ValueError:
                continue

            gpu_id = f"nvidia-gpu-{idx}"
            caps = [
                MetricCapability.ACCESSIBILITY,
                MetricCapability.DRIVER,
                MetricCapability.MEMORY_INFO,
                MetricCapability.THERMAL,
                MetricCapability.UTILIZATION,
                MetricCapability.POWER,
            ]
            if cuda_exec_ok:
                caps.extend([MetricCapability.MEMORY_ALLOCATION, MetricCapability.COMPUTE])
            if (
                self._parse_int(ecc_uncorr_raw) is not None
                or self._parse_int(ecc_corr_raw) is not None
            ):
                caps.append(MetricCapability.ECC_ERRORS)

            info = GpuDeviceInfo(
                gpu_id=gpu_id,
                device_index=idx,
                vendor="NVIDIA",
                model=name,
                total_vram_bytes=total_bytes,
                driver_version=driver_ver,
                runtime_version=runtime_ver,
                compute_capability=compute_capability,
                hardware_uuid=hardware_uuid,
                pci_bus_id=bus_id,
                capabilities=caps,
            )
            new_cache[gpu_id] = info
            devices.append(info)

        self._cached_devices = new_cache
        self._last_detect_monotonic = time.monotonic()
        return devices

    async def get_device_info(self, gpu_id: str) -> GpuDeviceInfo:
        if gpu_id not in self._cached_devices or not self._is_cache_valid():
            await self.detect_devices()
        if gpu_id not in self._cached_devices:
            raise DeviceNotFoundError(f"NVIDIA device '{gpu_id}' not found.", collector_id=self.collector_id)
        return self._cached_devices[gpu_id]

    async def collect_metrics(self, gpu_id: str) -> GpuMetrics:
        info = await self.get_device_info(gpu_id)
        idx = info.device_index

        fields = [
            "index",
            "memory.used",
            "memory.free",
            "temperature.gpu",
            "utilization.gpu",
            "utilization.memory",
            "power.draw",
            "power.limit",
            "fan.speed",
            "ecc.errors.uncorrected.volatile.total",
            "ecc.errors.corrected.volatile.total",
            "clocks_event_reasons.active",
        ]

        loop = asyncio.get_running_loop()
        rows = await loop.run_in_executor(None, self._run_smi_query, fields)

        matched_row = None
        for r in rows:
            if r and self._parse_int(r[0]) == idx:
                matched_row = r
                break

        if matched_row is None:
            self.invalidate_cache(gpu_id)
            raise DeviceNotFoundError(
                f"Telemetry row for index {idx} not returned by nvidia-smi.",
                collector_id=self.collector_id,
            )

        used_mb = self._parse_float(matched_row[1]) if len(matched_row) > 1 else None
        free_mb = self._parse_float(matched_row[2]) if len(matched_row) > 2 else None
        temp_c = self._parse_float(matched_row[3]) if len(matched_row) > 3 else None
        util_gpu = self._parse_float(matched_row[4]) if len(matched_row) > 4 else None
        util_mem = self._parse_float(matched_row[5]) if len(matched_row) > 5 else None
        power_w = self._parse_float(matched_row[6]) if len(matched_row) > 6 else None
        power_limit_w = self._parse_float(matched_row[7]) if len(matched_row) > 7 else None
        fan_pct = self._parse_float(matched_row[8]) if len(matched_row) > 8 else None
        ecc_uncorr = self._parse_int(matched_row[9]) if len(matched_row) > 9 else None
        ecc_corr = self._parse_int(matched_row[10]) if len(matched_row) > 10 else None
        throttle_reasons = self._parse_throttle_reasons(matched_row[11] if len(matched_row) > 11 else None)

        return GpuMetrics(
            gpu_id=gpu_id,
            vram_used_bytes=int(used_mb * 1024 * 1024) if used_mb is not None else None,
            vram_free_bytes=int(free_mb * 1024 * 1024) if free_mb is not None else None,
            temperature_celsius=temp_c,
            gpu_utilization_pct=util_gpu,
            memory_utilization_pct=util_mem,
            power_draw_watts=power_w,
            power_limit_watts=power_limit_w,
            fan_speed_pct=fan_pct,
            ecc_uncorrectable_errors=ecc_uncorr,
            ecc_correctable_errors=ecc_corr,
            throttle_reasons=throttle_reasons,
            timestamp=datetime.now(timezone.utc),
        )

    async def test_memory_allocation(self, gpu_id: str, size_bytes: int, timeout_seconds: float) -> bool:
        """Attempt a safe bounded micro-allocation via CUDA runtime. Never reports True without CUDA."""
        info = await self.get_device_info(gpu_id)
        if not self._has_cuda_execution():
            return False

        def _alloc_sync() -> bool:
            import torch
            if not torch.cuda.is_available():
                return False
            dev = torch.device(f"cuda:{info.device_index}")
            elements = max(int(size_bytes / 4), 1)
            t = torch.empty(elements, dtype=torch.float32, device=dev)
            torch.cuda.synchronize(dev)
            del t
            torch.cuda.empty_cache()
            return True

        loop = asyncio.get_running_loop()
        try:
            return await asyncio.wait_for(
                loop.run_in_executor(None, _alloc_sync),
                timeout=max(timeout_seconds, 0.1),
            )
        except Exception:
            return False

    async def test_compute(self, gpu_id: str, timeout_seconds: float) -> bool:
        """Attempt a safe bounded matrix multiply on CUDA device. Never reports True without CUDA."""
        info = await self.get_device_info(gpu_id)
        if not self._has_cuda_execution():
            return False

        def _compute_sync() -> bool:
            import torch
            if not torch.cuda.is_available():
                return False
            dev = torch.device(f"cuda:{info.device_index}")
            a = torch.ones((128, 128), dtype=torch.float32, device=dev)
            b = torch.matmul(a, a)
            torch.cuda.synchronize(dev)
            del a, b
            torch.cuda.empty_cache()
            return True

        loop = asyncio.get_running_loop()
        try:
            return await asyncio.wait_for(
                loop.run_in_executor(None, _compute_sync),
                timeout=max(timeout_seconds, 0.1),
            )
        except Exception:
            return False
