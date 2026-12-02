"""
Admin authentication in a real browser, end to end, isolated like gateway_e2e.py (no .env files, throwaway PostgreSQL,
local Supabase mock): the built frontend (frontend/dist, run `npm --prefix frontend run build` first) is served on
127.0.0.1 with /api forwarded to the gateway, and Chrome is driven by playwright-core.

Usage: py -3.12 database/scripts/admin_browser_e2e.py <repo root> <node 24 executable> <playwright-core dir> <chrome.exe>
"""
import os, secrets, socket, subprocess, sys, time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import gateway_e2e as ge  # noqa: E402


def main():
    repo, node, playwright_core, chrome = Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
    dist = repo / "frontend" / "dist"
    assert (dist / "index.html").exists(), "build the frontend first: npm --prefix frontend run build"
    with ge.isolated_gateway(repo, node, "memory", log_name="gateway_browser.log") as gw:
        password = "E2e-" + secrets.token_urlsafe(18)
        gw.set_admin_password(password)
        web_port = ge.free_port()
        server = subprocess.Popen([node, str(Path(__file__).parent / "serve_dist.mjs"), str(dist), str(web_port), str(gw.port)])
        try:
            for _ in range(50):
                with socket.socket() as s:
                    if s.connect_ex(("127.0.0.1", web_port)) == 0:
                        break
                time.sleep(0.2)
            env = {**os.environ, "BASE_URL": f"http://127.0.0.1:{web_port}", "ADMIN_PASSWORD": password,
                   "PLAYWRIGHT_CORE": playwright_core, "CHROME": chrome}
            rc = subprocess.run([node, str(Path(__file__).parent / "admin_browser_e2e.mjs")], env=env).returncode
        finally:
            server.terminate()
            server.wait(timeout=10)
    sys.exit(rc)


if __name__ == "__main__":
    main()
