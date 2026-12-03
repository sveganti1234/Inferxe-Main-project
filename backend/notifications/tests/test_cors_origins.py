"""The notifications app answers CORS only for explicit origins: no *.vercel.app pattern (anyone can deploy there)."""
from fastapi.testclient import TestClient

from backend.notifications.main import app


def _preflight(origin):
    return TestClient(app).options("/api/notifications", headers={
        "Origin": origin, "Access-Control-Request-Method": "GET"})


def test_other_vercel_sites_are_not_allowed():
    for origin in ("https://attacker.vercel.app", "https://inferxe-main-project-ouf1-git-x-team.vercel.app"):
        assert _preflight(origin).headers.get("access-control-allow-origin") is None, origin


def test_local_frontend_is_allowed():
    assert _preflight("http://localhost:5173").headers.get("access-control-allow-origin") == "http://localhost:5173"
