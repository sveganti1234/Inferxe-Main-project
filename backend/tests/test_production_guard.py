"""Runtime production guard (backend/production_guard.py) and every Python connection point that uses it.

Only fake project references are used and nothing connects: the guard refuses before any network I/O, the
SQLAlchemy engine is lazy, and the test isolation guard blocks every non-loopback connection anyway.
"""

import os
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import production_guard as g  # noqa: E402

DEV = "aaaabbbbccccdddd0001"     # fake development project
PROD = "ppppqqqqrrrrssss0002"    # fake production project
OTHER = "zzzzyyyyxxxxwwww0003"   # fake unrelated project
POOLER = "aws-0-ap-northeast-1.pooler.supabase.com"
DEV_ENV = {"INFERXE_ENV": "development", g.DEV_REF_VAR: DEV, g.PRODUCTION_HOSTS_VAR: f"{PROD}.supabase.co"}
RENDER_ENV = {"INFERXE_ENV": "production"}  # render.yaml: no guard variables
FAKE_KEY = "sb_secret_" + "f" * 32


def dev_pooler(ref=DEV, extra=""):
    return f"postgresql://postgres.{ref}:fake-password@{POOLER}:5432/postgres{extra}"


def refused(fn, *args, **kwargs):
    with pytest.raises(g.ProductionGuardError) as info:
        fn(*args, **kwargs)
    message = str(info.value)
    assert DEV not in message and PROD not in message and OTHER not in message and "fake-password" not in message
    return message


# ── REST rules ─────────────────────────────────────────────────────────────────────────────────────────
def test_rest_allows_only_the_exact_development_project():
    g.assert_rest_url_allowed(f"https://{DEV}.supabase.co", env=DEV_ENV)
    g.assert_rest_url_allowed(f"https://{DEV}.supabase.co/rest/v1/", env=DEV_ENV)
    assert "PRODUCTION" in refused(g.assert_rest_url_allowed, f"https://{PROD}.supabase.co", env=DEV_ENV)
    refused(g.assert_rest_url_allowed, f"https://{OTHER}.supabase.co", env=DEV_ENV)


@pytest.mark.parametrize("url", [
    f"https://{PROD.upper()}.supabase.co",               # case
    f"https://{PROD}.supabase.co.",                      # trailing dot
    f"https://{DEV}.supabase.co@{PROD}.supabase.co",     # userinfo trick: the real host is production
    f"https://{PROD}.supabase.co#{DEV}.supabase.co",
    f"https://{DEV}.supabase.co.evil.example",           # substring of an allowed host
    f"https://x{DEV}.supabase.co",
    f"https://{DEV}.supabase.com",
    f"http://{DEV}.supabase.co",                         # insecure
    f"https://{DEV}.supabase.co:8443",
    "https://203.0.113.10", "not a url", "", "https://%70rod.supabase.co",
])
def test_rest_rejects_production_tricks_and_malformed_hosts(url):
    refused(g.assert_rest_url_allowed, url, env=DEV_ENV)


def test_rest_loopback_mock_is_still_allowed():
    g.assert_rest_url_allowed("http://127.0.0.1:5174", env=DEV_ENV)
    g.assert_rest_url_allowed("http://localhost:5174", env=DEV_ENV)


# ── Configuration ──────────────────────────────────────────────────────────────────────────────────────
@pytest.mark.parametrize("env", [
    {"INFERXE_ENV": "development"},                                                       # nothing configured
    {"INFERXE_ENV": "development", g.DEV_REF_VAR: DEV},                                   # production list missing
    {"INFERXE_ENV": "development", g.PRODUCTION_HOSTS_VAR: f"{PROD}.supabase.co"},        # development ref missing
    {**DEV_ENV, g.DEV_REF_VAR: "short"},                                                  # invalid development ref
    {**DEV_ENV, g.PRODUCTION_HOSTS_VAR: "prod.example.com"},                              # invalid production host
    {**DEV_ENV, g.PRODUCTION_HOSTS_VAR: f"{PROD}.supabase.co,https://{OTHER}.supabase.co"},
    {**DEV_ENV, g.PRODUCTION_HOSTS_VAR: f"{DEV}.supabase.co"},                            # dev listed as production
    {g.DEV_REF_VAR: DEV},                                  # ref alone activates the guard: still needs the list
])
def test_missing_or_invalid_configuration_refuses_everything(env):
    refused(g.assert_rest_url_allowed, f"https://{DEV}.supabase.co", env=env)
    refused(g.assert_database_url_allowed, dev_pooler(), env=env)


def test_render_production_mode_is_unaffected():
    assert not g.is_active(RENDER_ENV) and not g.is_active({})
    g.assert_rest_url_allowed(f"https://{PROD}.supabase.co", env=RENDER_ENV)
    g.assert_database_url_allowed(dev_pooler(PROD), env=RENDER_ENV)
    g.assert_database_url_allowed(dev_pooler(PROD, "?sslmode=disable"), env=RENDER_ENV)


# ── Database rules ─────────────────────────────────────────────────────────────────────────────────────
def test_database_allows_the_development_pooler_and_direct_host():
    g.assert_database_url_allowed(dev_pooler(), env=DEV_ENV)
    g.assert_database_url_allowed(dev_pooler(extra="?sslmode=verify-full"), env=DEV_ENV)
    g.assert_database_url_allowed(f"postgresql://postgres.{DEV}:x@{POOLER}:6543/postgres", env=DEV_ENV)
    g.assert_database_url_allowed(f"postgresql://postgres:x@db.{DEV}.supabase.co:5432/postgres", env=DEV_ENV)
    g.assert_database_url_allowed("sqlite:///:memory:", env=DEV_ENV)


@pytest.mark.parametrize("url", [
    dev_pooler(PROD),                                                           # production pooler user
    dev_pooler(OTHER),                                                          # unrelated project
    f"postgresql://postgres:x@db.{PROD}.supabase.co:5432/postgres",             # production direct host
    f"postgresql://postgres.{DEV}:x@db.{PROD}.supabase.co:5432/postgres",
    f"postgresql://postgres.{PROD}:x@db.{DEV}.supabase.co:5432/postgres",
    f"postgresql://postgres:x@{POOLER}:5432/postgres",                          # pooler user without a ref
    dev_pooler(extra=f"?host=db.{PROD}.supabase.co"),                           # redirecting parameters
    dev_pooler(extra=f"?user=postgres.{PROD}"),
    dev_pooler(extra="?hostaddr=203.0.113.10"),
    dev_pooler(extra="?service=prod"),
    dev_pooler(extra="?options=-csearch_path%3Dx"),
    dev_pooler(extra="?sslmode=disable"),                                       # insecure
    dev_pooler(extra="?sslmode=prefer"),
    dev_pooler(extra="?sslmode=allow"),
    f"postgresql://postgres.{DEV}:x@{POOLER}:7777/postgres",
    f"postgresql://postgres.{DEV}:x@{POOLER}.evil.example:5432/postgres",
    f"postgresql://postgres.{DEV}:x@{POOLER},db.{PROD}.supabase.co:5432/postgres",
    f"postgresql://postgres.{DEV}:x@203.0.113.10:5432/postgres",
    "postgresql://u:x@localhost:5432/db", "postgresql://u:x@db.example.com:5432/db",
    f"postgresql://postgres.{DEV}:x@{POOLER}:5432/", "mysql://u:x@host/db",
])
def test_database_rejects_production_other_projects_redirects_and_insecure(url):
    refused(g.assert_database_url_allowed, url, env=DEV_ENV)


@pytest.mark.parametrize("var", ["PGHOST", "PGHOSTADDR", "PGUSER", "PGSERVICE", "PGSERVICEFILE", "PGOPTIONS",
                                 "PGSSLMODE", "PGPORT", "PGDATABASE"])
def test_database_rejects_redirecting_libpq_environment(var):
    refused(g.assert_database_url_allowed, dev_pooler(), env={**DEV_ENV, var: "x"})


def test_database_sslmode_absent_from_params_is_insecure():
    refused(g.assert_database_target_allowed, POOLER, f"postgres.{DEV}", 5432, "postgres", None, (), env=DEV_ENV)


# ── Connection points (each: development accepted, production refused) ───────────────────────────────
def test_supabase_settings_connection_point():
    from inference.supabase_config import get_supabase_settings
    with patch.dict(os.environ, {**DEV_ENV, "SUPABASE_URL": f"https://{DEV}.supabase.co",
                                 "SUPABASE_SERVICE_ROLE_KEY": FAKE_KEY, "INFERXE_LOCAL_MOCK_SUPABASE": ""}):
        assert get_supabase_settings(auto_load=False).url == f"https://{DEV}.supabase.co"
    with patch.dict(os.environ, {**DEV_ENV, "SUPABASE_URL": f"https://{PROD}.supabase.co",
                                 "SUPABASE_SERVICE_ROLE_KEY": FAKE_KEY, "INFERXE_LOCAL_MOCK_SUPABASE": ""}):
        refused(get_supabase_settings, auto_load=False)
    with patch.dict(os.environ, {**DEV_ENV, "SUPABASE_URL": "", "INFERXE_LOCAL_MOCK_SUPABASE": "1"}):
        assert get_supabase_settings(auto_load=False).url.startswith("http://127.0.0.1:")  # local mock preserved


def test_supabase_client_connection_point():
    from database.supabase_client import get_supabase_credentials
    with patch.dict(os.environ, {**DEV_ENV, "SUPABASE_URL": f"https://{DEV}.supabase.co", "SUPABASE_SERVICE_ROLE_KEY": FAKE_KEY}):
        assert get_supabase_credentials()[0] == f"https://{DEV}.supabase.co"
    with patch.dict(os.environ, {**DEV_ENV, "SUPABASE_URL": f"https://{PROD}.supabase.co", "SUPABASE_SERVICE_ROLE_KEY": FAKE_KEY}):
        refused(get_supabase_credentials)


def test_notifications_database_connection_point():
    from notifications.db import get_connection_params
    base = {**DEV_ENV, "NOTIFICATIONS_DATABASE_URL": "", "DATABASE_URL": ""}
    with patch.dict(os.environ, {**base, "SUPABASE_DATABASE_URL": dev_pooler()}):
        params = get_connection_params()
        assert params["host"] == POOLER and params["sslmode"] == "require"
    with patch.dict(os.environ, {**base, "SUPABASE_DATABASE_URL": dev_pooler(PROD)}):
        refused(get_connection_params)
    with patch.dict(os.environ, {**base, "SUPABASE_DATABASE_URL": f"postgresql://postgres:x@db.{PROD}.supabase.co:5432/postgres"}):
        refused(get_connection_params)
    # A URL ?sslmode= is not passed to psycopg2 by this module, so the effective mode would be libpq's "prefer".
    with patch.dict(os.environ, {**base, "SUPABASE_DATABASE_URL": dev_pooler(extra="?sslmode=require")}):
        refused(get_connection_params)


def test_inference_engine_connection_point():
    from inference.database import create_app_engine
    with patch.dict(os.environ, DEV_ENV):
        engine = create_app_engine(dev_pooler())  # lazy: no connection is opened
        assert engine.url.host == POOLER
        engine.dispose()
        refused(create_app_engine, dev_pooler(PROD))
        refused(create_app_engine, f"postgresql://postgres:x@db.{PROD}.supabase.co:5432/postgres")
        refused(create_app_engine, dev_pooler(extra=f"?host=db.{PROD}.supabase.co"))
        create_app_engine("sqlite:///:memory:").dispose()  # local fallback still allowed


def test_inference_maintenance_engine_connection_point():
    import inference.database as db
    with patch.dict(os.environ, DEV_ENV):
        fake_engine = MagicMock()
        fake_engine.connect.side_effect = ConnectionRefusedError("never connected in tests")
        with patch.object(db, "create_engine", return_value=fake_engine) as factory:
            assert db.create_database_if_not_exists(dev_pooler()) is False  # guard passed; fake connect failed
            assert factory.call_count == 1
        with patch.object(db, "create_engine") as factory:
            refused(db.create_database_if_not_exists, dev_pooler(PROD))
            assert factory.call_count == 0  # refused before an engine existed


def test_connection_points_unchanged_in_render_production_mode():
    from inference.supabase_config import get_supabase_settings
    from notifications.db import get_connection_params
    from inference.database import create_app_engine
    with patch.dict(os.environ, {**RENDER_ENV, g.DEV_REF_VAR: "", g.PRODUCTION_HOSTS_VAR: "",
                                 "SUPABASE_URL": f"https://{PROD}.supabase.co", "SUPABASE_SERVICE_ROLE_KEY": FAKE_KEY,
                                 "INFERXE_LOCAL_MOCK_SUPABASE": "", "NOTIFICATIONS_DATABASE_URL": "", "DATABASE_URL": "",
                                 "SUPABASE_DATABASE_URL": dev_pooler(PROD)}):
        assert get_supabase_settings(auto_load=False).url == f"https://{PROD}.supabase.co"
        assert get_connection_params()["host"] == POOLER
        create_app_engine(dev_pooler(PROD)).dispose()
