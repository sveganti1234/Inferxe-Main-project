"""Service startup must not change the schema of a shared (non-local) database such as Supabase production:
a developer's .env DATABASE_URL can point there. Only local databases, or the explicit init script, may create tables."""

from unittest.mock import patch

from sqlalchemy import create_engine, inspect

from inference import database


def test_remote_database_is_not_changed_at_startup():
    remote = create_engine("postgresql+psycopg2://u:secret@db.example.supabase.co:5432/postgres")  # never connects
    with patch.object(database.Base.metadata, "create_all") as create_all:
        database.init_db(target_engine=remote)
    create_all.assert_not_called()


def test_explicit_script_may_change_a_remote_database():
    remote = create_engine("postgresql+psycopg2://u:secret@db.example.supabase.co:5432/postgres")
    with patch.object(database.Base.metadata, "create_all") as create_all, \
            patch.object(database, "protect_service_tables") as protect:
        database.init_db(target_engine=remote, allow_remote=True)
    create_all.assert_called_once()
    protect.assert_called_once()


def test_local_databases_are_still_initialised():
    import inference.models  # noqa: F401  registers the tables, as the app does
    local = create_engine("sqlite:///:memory:")
    database.init_db(target_engine=local)
    assert "inference_requests" in inspect(local).get_table_names()
    for url in ("postgresql://u:p@localhost/x", "postgresql://u:p@127.0.0.1/x", "postgresql://u:p@[::1]/x"):
        assert database.is_local_database(create_engine(url))


def test_falls_back_to_supabase_database_url_when_database_url_is_unset():
    """Render sets only SUPABASE_DATABASE_URL; GPU Health history must go there, not to in-memory SQLite."""
    supa = "postgresql://u:secret@db.example.supabase.co:5432/postgres"
    assert database.configured_database_url({"SUPABASE_DATABASE_URL": supa}) == supa
    assert database.configured_database_url({"DATABASE_URL": "postgresql://u:p@localhost/x", "SUPABASE_DATABASE_URL": supa})         == "postgresql://u:p@localhost/x"  # an explicit DATABASE_URL still wins
    assert database.configured_database_url({}) == ""  # nothing configured: in-memory SQLite, as before
    url, configured = database._normalize_optional_database_url(database.configured_database_url({"SUPABASE_DATABASE_URL": supa}))
    assert configured and not database.is_local_database(create_engine(url))  # so startup leaves its schema alone


def test_startup_call_with_a_remote_default_engine_changes_nothing():
    """main.py's lifespan calls init_db() with no arguments; the module engine is the developer's DATABASE_URL."""
    remote = create_engine("postgresql+psycopg2://u:secret@db.example.supabase.co:5432/postgres")
    with patch.object(database, "engine", remote), patch.object(database, "LEGACY_SQL_CONFIGURED", True), \
            patch.object(database.Base.metadata, "create_all") as create_all:
        database.init_db()
    create_all.assert_not_called()
