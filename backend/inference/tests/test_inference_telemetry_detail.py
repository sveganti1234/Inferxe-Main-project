"""Migration 023 telemetry detail: requested model, linked failover attempts, route, cost split, currency and rate.
Synthetic transport only; no network, no database."""
import json
import uuid

import pytest

from inference import routes, supabase_telemetry
from inference.supabase_config import SupabaseSettings
from inference.supabase_telemetry import SupabaseTelemetryRepository, SupabaseTelemetryValidationError
from providers.llm_router import price_usage


class Transport:
    """Fake PostgREST: answers like inference_requests, or with PGRST204 when the payload has a 023 column."""

    def __init__(self, has_detail_columns: bool):
        self.has_detail_columns = has_detail_columns
        self.payloads = []

    def __call__(self, method, url, headers, body, timeout):
        payload = json.loads(body)
        self.payloads.append(payload)
        if not self.has_detail_columns and set(payload) & set(supabase_telemetry.DETAIL_COLUMNS):
            return 400, {}, json.dumps({"code": "PGRST204", "message": "Could not find the 'route' column"}).encode()
        return 201, {}, json.dumps([{**payload, "organization_id": None, "deployment_id": None, "api_key_id": None,
                                     "latency_ms": payload.get("latency_ms"), "error_message": None}]).encode()


@pytest.fixture(autouse=True)
def _reset_flag():
    supabase_telemetry._detail_columns_available["value"] = True
    yield
    supabase_telemetry._detail_columns_available["value"] = True


def _repo(transport):
    return SupabaseTelemetryRepository(settings=SupabaseSettings(url="https://detail-test.supabase.co", service_role_key="sb_secret_" + "mock"),
                                       transport=transport)


def _record(repo, **extra):
    return repo.record_inference_request(user_id="u-detail", model_name="groq/openai/gpt-oss-20b", provider_name="groq",
                                         input_tokens=1000, output_tokens=500, status="success", cost=0.03725137, **extra)


DETAIL = dict(requested_model="auto", request_group_id=uuid.uuid4(), attempt_no=2, route="cheapest",
              input_cost=0.01809352, output_cost=0.01915785, currency="INR", usd_inr_rate=92.55)


def test_detail_columns_are_written_when_present():
    t = Transport(has_detail_columns=True)
    _record(_repo(t), **DETAIL)
    sent = t.payloads[-1]
    assert {k: sent[k] for k in supabase_telemetry.DETAIL_COLUMNS} == {**DETAIL, "request_group_id": str(DETAIL["request_group_id"])}
    assert len(t.payloads) == 1


def test_without_migration_023_the_row_is_still_recorded_and_later_writes_skip_the_detail():
    t = Transport(has_detail_columns=False)
    repo = _repo(t)
    _record(repo, **DETAIL)
    assert len(t.payloads) == 2 and not set(t.payloads[1]) & set(supabase_telemetry.DETAIL_COLUMNS)  # retried once, without them
    _record(repo, **DETAIL)
    assert len(t.payloads) == 3 and not set(t.payloads[2]) & set(supabase_telemetry.DETAIL_COLUMNS)  # no second failed attempt


def test_without_migrations_023_and_030_history_loads_and_a_charged_request_is_saved(caplog):
    """Like the live table before 023/030: any request naming a missing column is refused (42703 read, PGRST204 write)."""
    optional = set(supabase_telemetry.DETAIL_COLUMNS + supabase_telemetry.BILLING_LINK_COLUMNS)
    rows, requests = [], []

    def transport(method, url, headers, body, timeout):
        requests.append(method)
        payload = json.loads(body) if body else {}
        if optional & set(payload):
            return 400, {}, json.dumps({"code": "PGRST204", "message": "Could not find the column"}).encode()
        if any(column in url for column in optional):
            return 400, {}, json.dumps({"code": "42703", "message": "column does not exist"}).encode()
        if method == "POST":
            rows.append(payload)
            return 201, {}, json.dumps([payload]).encode()
        return 200, {}, json.dumps(rows).encode()

    repo = _repo(transport)
    assert repo.list_user_inference_requests("u-detail") == []
    assert requests == ["GET", "GET"]  # refused once, then read without the missing columns
    tx = str(uuid.uuid4())
    repo.record_inference_request(user_id="u-detail", model_name="m", provider_name="p", status="interrupted", cost=0.5,
                                  reservation_id=uuid.uuid4(), wallet_transaction_id=tx, **DETAIL)
    assert requests == ["GET", "GET", "POST"]  # remembered: no second refused attempt
    [record] = repo.list_user_inference_requests("u-detail")
    assert (record.cost, record.status, record.wallet_transaction_id) == (0.5, "failed", None)
    assert tx in caplog.text  # the debit stays traceable to its request


@pytest.mark.parametrize("bad", [dict(attempt_no=0), dict(attempt_no=True), dict(input_cost=float("nan")), dict(output_cost=-1),
                                 dict(currency="inr"), dict(usd_inr_rate=0), dict(usd_inr_rate=float("inf")), dict(request_group_id="x")])
def test_invalid_detail_is_refused_before_any_write(bad):
    t = Transport(has_detail_columns=True)
    with pytest.raises(SupabaseTelemetryValidationError):
        _record(_repo(t), **bad)
    assert t.payloads == []


def test_price_split_adds_up_and_rate_only_for_priced_models():
    for i, o in [(1000, 500), (0, 700), (333, 0), (1, 1), (10**7, 3)]:
        bill = price_usage("groq/openai/gpt-oss-20b", i, o)
        assert round(bill["input_cost"] + bill["output_cost"], 8) == bill["customer_cost"]
        assert bill["input_cost"] >= 0 and bill["output_cost"] >= 0 and bill["usd_inr_rate"] > 0
    assert price_usage("nvidia/unpriced", 10, 10)["usd_inr_rate"] is None


def test_failover_attempts_share_a_group_and_count_up(monkeypatch):
    calls = []
    monkeypatch.setattr(routes.inference_service, "_record_telemetry", lambda **kw: calls.append(kw))
    record = routes._telemetry_recorder(object(), object(), requested_model="openai/gpt-oss-20b", route="fastest")
    record("groq", "groq/openai/gpt-oss-20b", "failed", 0, 0, 12, "Upstream error: RateLimitError")
    record("cerebras", "cerebras/gpt-oss-120b", "success", 10, 5, 40, None)
    other = routes._telemetry_recorder(object(), object(), requested_model="auto", route="cheapest")
    other("groq", "groq/x", "success", 1, 1, 1, None)
    assert [c["attempt_no"] for c in calls] == [1, 2, 1]
    assert calls[0]["request_group_id"] == calls[1]["request_group_id"] != calls[2]["request_group_id"]
    assert {c["requested_model"] for c in calls[:2]} == {"openai/gpt-oss-20b"} and calls[0]["route"] == "fastest"
    assert len({c["request_id"] for c in calls}) == 3  # each attempt keeps its own row id


def test_service_passes_split_currency_and_rate(monkeypatch):
    from inference.service import InferenceService
    seen = {}

    class Repo:
        def record_inference_request(self, **kw):
            seen.update(kw)

    svc = InferenceService.__new__(InferenceService)
    svc._record_telemetry(telemetry_repo=Repo(), api_key=type("K", (), {"user_id": "u", "id": None, "organization_id": None})(),
                          model="groq/openai/gpt-oss-20b", status="success", prompt_tokens=1000, completion_tokens=500,
                          latency_ms=5, provider_name="groq", requested_model="auto", attempt_no=1)
    bill = price_usage("groq/openai/gpt-oss-20b", 1000, 500)
    assert (seen["cost"], seen["input_cost"], seen["output_cost"], seen["currency"], seen["usd_inr_rate"]) == \
        (bill["customer_cost"], bill["input_cost"], bill["output_cost"], "INR", bill["usd_inr_rate"])
    assert seen["requested_model"] == "auto" and seen["attempt_no"] == 1
