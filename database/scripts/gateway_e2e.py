"""
Isolated end-to-end run of the real Render gateway (Node) and both Python workers.

Safety: runs a temporary COPY of the working tree with no .env files (no production credentials can load), a
throwaway PostgreSQL cluster on 127.0.0.1 built from the repository migrations, the local Supabase mock, HOST=127.0.0.1,
and no provider/payment keys. Everything is stopped and deleted afterwards.

Usage: py -3.12 database/scripts/gateway_e2e.py <repo root> <path to node 24 executable> [memory|supabase]
Needs PostgreSQL 15+ binaries (as test_migrations.py) and Python 3.12 with backend/requirements.txt. Logs are written
next to this script as gateway_<store>.log.
"""
import base64, contextlib, hashlib, hmac, http.client, json, os, secrets, shutil, socket, subprocess, sys, tempfile, time
from pathlib import Path

REPO = NODE = None
STORE = "memory"
results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(("  PASS " if ok else "  FAIL ") + name + (f"  [{detail}]" if detail and not ok else ""))


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def copy_tree(dst, repo=None):
    REPO = Path(repo) if repo else globals()["REPO"]
    ignore = shutil.ignore_patterns(".env", "node_modules", "venv", ".venv", "__pycache__", "*.db", "*.db-*", "chroma_db",
                                    "backups", ".pytest_cache")
    shutil.copytree(REPO / "backend", dst / "backend", ignore=ignore)
    shutil.copytree(REPO / "database", dst / "database", ignore=ignore)
    subprocess.run(["cmd", "/c", "mklink", "/J", str(dst / "backend" / "node_modules"), str(REPO / "backend" / "node_modules")],
                   check=True, capture_output=True)
    assert not list(dst.rglob(".env")), "a .env file was copied"


def request(port, method, path, body=None, headers=None, form=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=60)
    h = dict(headers or {})
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        h.setdefault("Content-Type", "application/json")
    if form is not None:
        data = form.encode()
        h["Content-Type"] = "application/x-www-form-urlencoded"
    conn.request(method, path, body=data, headers=h)
    r = conn.getresponse()
    raw = r.read()
    try:
        parsed = json.loads(raw or b"{}")
    except ValueError:
        parsed = raw.decode(errors="replace")
    out = (r.status, parsed, {k.lower(): v for k, v in r.getheaders()}, r.headers.get_all("Set-Cookie") or [])
    conn.close()
    return out


def session_cookie(set_cookies):
    for c in set_cookies:
        if c.startswith("inferxe_admin_session=") and not c.startswith("inferxe_admin_session=;"):
            return c.split(";", 1)[0].split("=", 1)[1], c
    return None, None


class Gateway:
    """A running isolated gateway: .port, .work (the temporary copy), .set_admin_password()."""

    def __init__(self, port, work, node):
        self.port, self.work, self.node = port, work, node

    def set_admin_password(self, password, admin_ids=("d9a494cb-1e8d-4bca-8142-19687fa9138b", "adm_regular_alex")):
        """Real Argon2 hash, stored through the local Supabase mock's REST API (loopback only)."""
        h = subprocess.run([self.node, "--input-type=module", "-e",
                            "import {hashPassword} from './backend/auth/adminPassword.js';"
                            f"console.log(hashPassword({json.dumps(password)}))"], cwd=self.work, capture_output=True,
                           text=True, check=True).stdout.strip()
        for admin_id in admin_ids:
            st = request(self.port, "PATCH", f"/rest/v1/admin_users?id=eq.{admin_id}", {"password_hash": h})[0]
            assert st == 200, st


@contextlib.contextmanager
def isolated_gateway(repo, node, store="memory", log_name=None):
    """Start the real gateway on a .env-free copy of the tree with a throwaway PostgreSQL; always torn down."""
    work = Path(tempfile.mkdtemp(prefix="inferxe_e2e_"))
    gateway = srv = log = None
    STORE, NODE = store, node
    try:
        copy_tree(work, repo)
        sys.path.insert(0, str(work / "database" / "scripts"))
        import test_migrations as tm
        args = type("A", (), {"port": None, "host": "127.0.0.1", "user": "postgres", "pg_bin": None, "keep": False})()
        srv = tm.Server(args)
        db = tm.DB_PREFIX + "e2e"
        conn = srv.fresh_db(db)
        for m in tm.APPLIED + tm.PROPOSED:
            if m == "SEED":
                conn.cursor().execute(tm.SEED_ADMIN)
                continue
            rc, err = srv.psql_file(db, tm.MIGRATIONS / m)
            assert rc == 0, (m, err)
        conn.close()
        db_url = f"postgresql://postgres@127.0.0.1:{srv.port}/{db}?sslmode=disable"

        port, inf_port, notif_port = free_port(), free_port(), free_port()
        secret = secrets.token_hex(32)
        env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
        env.update({
            "PORT": str(port), "HOST": "127.0.0.1", "INFERENCE_PORT": str(inf_port), "NOTIFICATIONS_PORT": str(notif_port),
            "ADMIN_AUTH_PORT": str(port), "MOCK_SUPABASE_ENABLED": "true", "INFERXE_LOCAL_MOCK_SUPABASE": "1",
            "ADMIN_SESSION_SECRET": secret, "DATABASE_URL": db_url, "NOTIFICATIONS_DATABASE_URL": db_url,
            "FRONTEND_URL": "http://localhost:5173", "CORS_ALLOWED_ORIGINS": "http://localhost:5173",
            "TRUSTED_PROXY_HOPS": "1", "RATE_LIMIT_STORE": STORE, "INFERXE_PYTHON": sys.executable,
            "NODE_ENV": "development", "GPU_PROVIDERS": "", "INFERENCE_DEMO_MODE": "false",
        })
        for k in ("SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_DATABASE_URL", "NVIDIA_API_KEY", "INFERXE_ENV"):
            env.pop(k, None)
        log = open(work / "gateway.log", "w", encoding="utf-8")
        gateway = subprocess.Popen([NODE, "backend/scripts/render-gateway.mjs"], cwd=work, env=env, stdout=log,
                                   stderr=subprocess.STDOUT)
        deadline = time.time() + 120
        status = None
        while time.time() < deadline:
            try:
                status = request(port, "GET", "/healthz")[0]
                if status == 200:
                    break
            except OSError:
                pass
            time.sleep(1)
        check("gateway and both Python workers healthy", status == 200, status)
        if status != 200:
            raise RuntimeError("the isolated gateway did not become healthy (see the gateway log)")
        yield Gateway(port, work, node)

    finally:
        if gateway:
            subprocess.run(["taskkill", "/PID", str(gateway.pid), "/T", "/F"], capture_output=True)
            gateway.wait(timeout=30)
        if log:
            log.close()  # an open handle kept rmtree from deleting the work folder on Windows
        if srv:
            try:
                srv.drop_db(tm.DB_PREFIX + "e2e")
            except Exception:
                pass
            srv.close()
        log_text = (work / "gateway.log").read_text(encoding="utf-8", errors="replace") if (work / "gateway.log").exists() else ""
        (Path(__file__).parent / (log_name or f"gateway_{STORE}.log")).write_text(log_text, encoding="utf-8")
        subprocess.run(["cmd", "/c", "rmdir", str(work / "backend" / "node_modules")], capture_output=True)  # junction only
        if os.path.lexists(work / "backend" / "node_modules"):
            print(f"[cleanup] junction still present; leaving {work} for manual removal (never delete through it)")
        else:
            shutil.rmtree(work, ignore_errors=True)


def main():
    global REPO, NODE, STORE
    REPO, NODE = Path(sys.argv[1]), sys.argv[2]
    STORE = sys.argv[3] if len(sys.argv) > 3 else "memory"
    print(f"### setup ({STORE} rate-limit store)")
    try:
        with isolated_gateway(REPO, NODE, STORE) as gw:
            port = gw.port
            # ── admin authentication against the mock (real Argon2 hashes, real sessions) ─────────────────────────────
            print("### admin authentication")
            pw = "E2e-" + secrets.token_urlsafe(18)
            gw.set_admin_password(pw)

            def login(email, password, xff="203.0.113.10"):
                return request(port, "POST", "/api/admin/login", {"email": email, "password": password},
                               {"X-Forwarded-For": xff})

            st, body, _, _ = login("admin@inferxe.com", "wrong-password")
            check("wrong admin password refused", st == 401, st)
            st, body, _, cookies = login("admin@inferxe.com", pw)
            sup, sup_cookie_line = session_cookie(cookies)
            check("superadmin login 200", st == 200 and body.get("ok"), st)
            check("login JSON carries no token", "token" not in body and (sup or "x") not in json.dumps(body))
            check("session cookie HttpOnly; SameSite=Lax; Path=/api",
                  sup and all(a in sup_cookie_line for a in ("HttpOnly", "SameSite=Lax", "Path=/api")), sup_cookie_line)
            st, body, _, cookies = login("alex.chen@inferxe.internal", pw, "203.0.113.11")
            adm, _ = session_cookie(cookies)
            check("admin login 200, no token in JSON", st == 200 and "token" not in body, st)

            C = lambda tok: {"Cookie": f"inferxe_admin_session={tok}"}
            st, body, _, _ = request(port, "POST", "/api/admin/verify", {}, C(sup))
            check("cookie-only verify: superadmin role from the database", st == 200 and body.get("user", {}).get("role") == "superadmin", (st, body))
            check("superadmin route allowed for superadmin (cookie)", request(port, "GET", "/api/superadmin/admins", None, C(sup))[0] == 200)
            check("superadmin route refused for admin (403)", request(port, "GET", "/api/superadmin/admins", None, C(adm))[0] == 403)
            check("superadmin route without credentials 401", request(port, "GET", "/api/superadmin/admins")[0] == 401)

            # ── GPU Health (inference worker) ────────────────────────────────────────────────────────────────────────
            print("### GPU Health authorization (inference worker)")
            st = request(port, "GET", "/api/v1/gpu/health", None, C(adm))[0]
            check("GPU Health read with admin cookie: not 401/403", st not in (401, 403), st)
            check("GPU Health write with cookie but no X-Inferxe-Admin: 403",
                  request(port, "POST", "/api/v1/gpu/health/gpu-0/check", {"persist_history": False}, C(adm))[0] == 403)
            st = request(port, "POST", "/api/v1/gpu/health/gpu-0/check", {"persist_history": False}, {**C(adm), "X-Inferxe-Admin": "1"})[0]
            check("GPU Health write with cookie + X-Inferxe-Admin: authorized (not 401/403)", st not in (401, 403), st)
            check("GPU Health without credentials 401", request(port, "GET", "/api/v1/gpu/health")[0] == 401)
            now = int(time.time())
            hdr = base64.urlsafe_b64encode(json.dumps({"alg": "HS256", "typ": "JWT"}).encode()).rstrip(b"=")
            pl = base64.urlsafe_b64encode(json.dumps({"sub": "adm_regular_alex", "sid": "x", "sv": 1, "role": "superadmin",
                                                      "iat": now, "exp": now + 600}).encode()).rstrip(b"=")
            forged = (hdr + b"." + pl + b"." + base64.urlsafe_b64encode(hmac.new(b"not-the-secret-" * 3, hdr + b"." + pl,
                      hashlib.sha256).digest()).rstrip(b"=")).decode()
            check("forged admin cookie refused by GPU Health (401)", request(port, "GET", "/api/v1/gpu/health", None, C(forged))[0] == 401)
            check("forged admin cookie refused by Node admin verify (401)", request(port, "POST", "/api/admin/verify", {}, C(forged))[0] == 401)
            check("forged Bearer customer token refused by GPU Health",
                  request(port, "GET", "/api/v1/gpu/health", None, {"Authorization": "Bearer a.b.c"})[0] == 401)

            # ── notifications worker: admin cookie ───────────────────────────────────────────────────────────────────
            print("### notifications worker (admin cookie + CSRF header)")
            st = request(port, "GET", "/api/notifications", None, C(adm))[0]
            check("notifications GET with admin cookie: authenticated (not 401/403)", st not in (401, 403), st)
            credit = {"amount": 10, "target_user_id": "cust-e2e", "reason": "e2e check"}
            check("admin wallet credit via cookie without X-Inferxe-Admin: 403",
                  request(port, "POST", "/api/wallet/transactions", credit, C(adm))[0] == 403)
            st = request(port, "POST", "/api/wallet/transactions", credit, {**C(adm), "X-Inferxe-Admin": "1"})[0]
            check("admin wallet credit via cookie + header: passes auth (not 401/403)", st not in (401, 403), st)

            # ── logout revokes everywhere ───────────────────────────────────────────────────────────────────────────
            print("### logout")
            st, _, _, cookies = request(port, "POST", "/api/admin/logout", {}, C(adm))
            check("admin logout 200 and clears the cookie", st == 200 and any(c.startswith("inferxe_admin_session=;") or "Max-Age=0" in c for c in cookies), (st, cookies))
            check("revoked session refused: Node verify", request(port, "POST", "/api/admin/verify", {}, C(adm))[0] == 401)
            check("revoked session refused: GPU Health", request(port, "GET", "/api/v1/gpu/health", None, C(adm))[0] == 401)
            check("revoked session refused: notifications", request(port, "GET", "/api/notifications", None, C(adm))[0] == 401)

            # ── customer routes ──────────────────────────────────────────────────────────────────────────────────────
            print("### customer routes")
            for path in ("/api/customer/profile", "/api/customer/workspace", "/api/wallet/balance", "/api/v1/recommend/decisions", "/api/v1/usage"):
                st = request(port, "GET", path)[0]
                check(f"{path} without credentials refused", st in (401, 403), st)
                st = request(port, "GET", path, None, {"Authorization": "Bearer forged.token.value"})[0]
                check(f"{path} with a forged token refused", st in (401, 403), st)
            check("signed upload URL without credentials refused",
                  request(port, "POST", "/api/customer/storage/signed-url", {"bucket": "workspace-files", "path": "x/y", "action": "upload", "size_bytes": 5})[0] in (401, 403))
            check("Paytm order without credentials refused",
                  request(port, "POST", "/api/wallet/payments/paytm/orders", {"amount": "10"})[0] in (401, 403, 503))
            st = request(port, "POST", "/api/wallet/payments/paytm/callback", form="ORDERID=IXWforged000001&STATUS=TXN_SUCCESS")[0]
            check("Paytm callback without configuration answers 503 (payments off)", st == 503, st)

            # ── CORS ────────────────────────────────────────────────────────────────────────────────────────────────
            print("### CORS")
            _, _, h1, _ = request(port, "OPTIONS", "/api/customer/profile", None, {"Origin": "http://localhost:5173", "Access-Control-Request-Method": "GET"})
            check("allowed origin gets credentialed CORS", h1.get("access-control-allow-origin") == "http://localhost:5173")
            _, _, h2, _ = request(port, "OPTIONS", "/api/customer/profile", None, {"Origin": "https://attacker.vercel.app", "Access-Control-Request-Method": "GET"})
            check("other vercel.app origin gets no CORS", "access-control-allow-origin" not in h2, h2.get("access-control-allow-origin"))

            # ── rate limiting ───────────────────────────────────────────────────────────────────────────────────────
            print("### rate limiting")
            statuses = [login("nobody@example.test", "x", f"10.{i}.0.1, 198.51.100.77")[0] for i in range(22)]
            check("admin login limited at request 21 despite a new spoofed X-Forwarded-For each time",
                  statuses[:20].count(429) == 0 and statuses[20] == 429, statuses)
            check("another client is unaffected", login("nobody@example.test", "x", "198.51.100.78")[0] != 429)
            check("health checks are never limited", all(request(port, "GET", "/healthz")[0] == 200 for _ in range(30)))
            st = request(port, "POST", "/api/chat", {"message": "What is Inferxe?", "user_role": "guest"})[0]
            check("guest chat answers (fallback without vector store/Ollama is acceptable): not 5xx", st < 500, st)
    except RuntimeError as err:
        print(f"  FAIL {err}")
        results.append(("setup", False))
    passed = sum(ok for _, ok in results)
    print(f"\n{passed} passed, {len(results) - passed} failed")
    sys.exit(1 if passed != len(results) else 0)


if __name__ == "__main__":
    main()
