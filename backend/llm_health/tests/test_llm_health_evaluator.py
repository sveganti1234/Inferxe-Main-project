"""Unit tests for Phase 3C: LlmHealthEvaluator and scoring."""

from __future__ import annotations

from backend.llm_health import (
    LlmCheckResult,
    LlmCheckStatus,
    LlmHealthEvaluator,
    LlmHealthStatus,
    LlmHealthThresholds,
)


def test_all_checks_passing_healthy_100() -> None:
    evaluator = LlmHealthEvaluator()
    report = evaluator.evaluate(
        provider_id="mock",
        display_name="Mock LLM",
        check_results=[
            LlmCheckResult(check_name="configuration", status=LlmCheckStatus.PASSED),
            LlmCheckResult(check_name="connectivity", status=LlmCheckStatus.PASSED, latency_ms=12.5),
            LlmCheckResult(check_name="models", status=LlmCheckStatus.PASSED, latency_ms=15.0),
            LlmCheckResult(check_name="latency", status=LlmCheckStatus.PASSED, latency_ms=12.5),
        ],
    )
    assert report.status == LlmHealthStatus.HEALTHY
    assert report.score == 100.0
    assert report.latency_ms == 12.5
    assert report.errors == []


def test_warning_produces_degraded_status() -> None:
    evaluator = LlmHealthEvaluator(LlmHealthThresholds(warning_penalty=20.0, failure_penalty=50.0))
    report = evaluator.evaluate(
        provider_id="openai",
        display_name="OpenAI",
        check_results=[
            LlmCheckResult(check_name="configuration", status=LlmCheckStatus.PASSED),
            LlmCheckResult(check_name="connectivity", status=LlmCheckStatus.PASSED, latency_ms=1800.0),
            LlmCheckResult(check_name="latency", status=LlmCheckStatus.WARNING, latency_ms=1800.0),
        ],
    )
    assert report.status == LlmHealthStatus.DEGRADED
    assert report.score == 80.0


def test_critical_failure_produces_unhealthy_and_sanitizes_secret() -> None:
    evaluator = LlmHealthEvaluator()
    report = evaluator.evaluate(
        provider_id="nvidia",
        display_name="NVIDIA NIM",
        check_results=[
            LlmCheckResult(check_name="configuration", status=LlmCheckStatus.PASSED),
            LlmCheckResult(
                check_name="connectivity",
                status=LlmCheckStatus.FAILED,
                error="401 Bearer nvapi-secret-xyz",
            ),
        ],
    )
    assert report.status == LlmHealthStatus.UNHEALTHY
    assert report.score == 50.0
    assert len(report.errors) == 1
    assert "nvapi-secret-xyz" not in report.errors[0]


def test_missing_credentials_and_empty_results_produce_unknown() -> None:
    evaluator = LlmHealthEvaluator()

    unconf = evaluator.evaluate(
        provider_id="nvidia",
        display_name="NVIDIA NIM",
        configured=False,
        check_results=[
            LlmCheckResult(check_name="configuration", status=LlmCheckStatus.UNAVAILABLE),
        ],
    )
    assert unconf.status == LlmHealthStatus.UNKNOWN
    assert unconf.score is None

    empty = evaluator.evaluate(
        provider_id="nvidia",
        display_name="NVIDIA NIM",
        check_results=[],
    )
    assert empty.status == LlmHealthStatus.UNKNOWN
    assert empty.score is None


def test_unsupported_and_unavailable_checks_do_not_reduce_score() -> None:
    evaluator = LlmHealthEvaluator()
    report = evaluator.evaluate(
        provider_id="custom",
        display_name="Custom",
        check_results=[
            LlmCheckResult(check_name="configuration", status=LlmCheckStatus.PASSED),
            LlmCheckResult(check_name="connectivity", status=LlmCheckStatus.PASSED, latency_ms=10.0),
            LlmCheckResult(check_name="models", status=LlmCheckStatus.UNSUPPORTED),
            LlmCheckResult(check_name="extra", status=LlmCheckStatus.UNAVAILABLE),
        ],
    )
    assert report.status == LlmHealthStatus.HEALTHY
    assert report.score == 100.0
    assert set(report.unsupported_checks) == {"models", "extra"}


def test_score_boundaries_and_duplicate_failure_deduplication() -> None:
    evaluator = LlmHealthEvaluator(LlmHealthThresholds(warning_penalty=20.0, failure_penalty=60.0))
    report = evaluator.evaluate(
        provider_id="custom",
        display_name="Custom",
        check_results=[
            LlmCheckResult(check_name="connectivity", status=LlmCheckStatus.FAILED, error="err1"),
            LlmCheckResult(check_name="connectivity", status=LlmCheckStatus.FAILED, error="err2"),
            LlmCheckResult(check_name="models", status=LlmCheckStatus.FAILED, error="err3"),
        ],
    )
    # 100 - 60 (connectivity once) - 60 (models) = -20 -> clamped to 0.0
    assert report.score == 0.0
    assert report.status == LlmHealthStatus.UNHEALTHY
