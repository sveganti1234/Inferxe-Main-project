"""The inference engine requires SSL for shared (non-local) PostgreSQL unless the URL says otherwise.

libpq's default sslmode is "prefer", which silently falls back to an unencrypted connection."""

from unittest.mock import patch

from inference import database


def _connect_args(url):
    with patch.object(database, "create_engine") as create_engine:
        database.create_app_engine(url)
    return create_engine.call_args.kwargs["connect_args"]


def test_remote_postgres_requires_ssl_by_default():
    for url in ("postgresql://u:p@aws-0-ap-south-1.pooler.supabase.com:5432/postgres",
                "postgresql+psycopg2://u:p@db.example.supabase.co:6543/postgres",
                "postgres://u:p@db.example.supabase.co/postgres"):
        assert _connect_args(url).get("sslmode") == "require", url


def test_explicit_sslmode_in_the_url_wins():
    url = "postgresql://u:p@db.example.supabase.co:5432/postgres?sslmode=verify-full&sslrootcert=/etc/ssl/supabase.crt"
    assert "sslmode" not in _connect_args(url)  # left to the URL, which psycopg2 receives unchanged
    with patch.object(database, "create_engine") as create_engine:
        database.create_app_engine(url)
    assert create_engine.call_args.args[0].query["sslmode"] == "verify-full"


def test_local_databases_are_left_alone():
    for url in ("postgresql://u:p@localhost:5432/x", "postgresql://u:p@127.0.0.1/x", "postgresql://u:p@[::1]/x"):
        assert "sslmode" not in _connect_args(url), url
    assert "sslmode" not in _connect_args("sqlite:///:memory:")


def test_psycopg2_accepts_the_resulting_parameters():
    """The DBAPI must accept sslmode as a connect argument (parsed only; no connection is made)."""
    import psycopg2.extensions
    dsn = psycopg2.extensions.make_dsn(host="db.example.supabase.co", dbname="postgres", sslmode="require", connect_timeout=5)
    assert psycopg2.extensions.parse_dsn(dsn)["sslmode"] == "require"
