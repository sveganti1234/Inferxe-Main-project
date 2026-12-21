"""Apply 038_gpu_prepaid_billing_and_coupons.sql using MIGRATION_DATABASE_URL (or derived variants)."""
from __future__ import annotations

import os
import sys
from pathlib import Path
from urllib.parse import urlparse, urlunparse

import psycopg2

MIGRATION = Path(__file__).resolve().parents[1] / "migrations" / "038_gpu_prepaid_billing_and_coupons.sql"

CHECK_SQL = """
select
  coalesce((
    select pg_get_functiondef(f::oid) like '%691200%'
    from to_regprocedure('public.wallet_reserve(text,text,numeric,text,integer,jsonb)') f
    where f is not null
  ), false) as has_038_ttl,
  to_regprocedure('public.gpu_settle_reservation(text,uuid,uuid,uuid,numeric,text)') is not null as has_settle,
  to_regclass('public.coupons') is not null as has_coupons,
  exists (select 1 from pg_constraint where conname = 'wallets_balance_non_negative') as has_024,
  to_regclass('public.wallet_reservation_events') is not null as has_025,
  to_regprocedure('public.usage_charge(uuid)') is not null as has_027,
  exists (
    select 1 from pg_trigger
    where tgrelid = 'public.wallets'::regclass and tgname = 'wallets_protect_holds'
  ) as has_032
"""


def masked(url: str) -> str:
    p = urlparse(url)
    return f"{p.hostname}:{p.port or 5432}{p.path}"


def candidates(url: str, supabase_url: str) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()

    def add(u: str) -> None:
        if u and u not in seen:
            seen.add(u)
            out.append(u)

    add(url)
    p = urlparse(url)
    # Transaction pooler (PgBouncer) often has headroom when session pool is full.
    if p.port == 5432 and p.hostname and "pooler" in p.hostname:
        add(urlunparse(p._replace(netloc=f"{p.username}:{p.password}@{p.hostname}:6543")))
    # Direct DB host from public SUPABASE_URL project ref.
    if supabase_url:
        ref_host = urlparse(supabase_url).hostname or ""
        if ref_host.endswith(".supabase.co"):
            ref = ref_host.split(".")[0]
            direct = urlunparse(
                p._replace(netloc=f"{p.username}:{p.password}@db.{ref}.supabase.co:5432")
            )
            add(direct)
    return out


def connect(urls: list[str]):
    errors: list[str] = []
    for u in urls:
        try:
            conn = psycopg2.connect(u, connect_timeout=20)
            print(f"connected via {masked(u)}")
            return conn, u
        except Exception as err:  # noqa: BLE001 — try next candidate
            errors.append(f"{masked(u)}: {type(err).__name__}: {err}")
    raise SystemExit("all connection candidates failed:\n" + "\n".join(errors))


def main() -> int:
    url = (os.environ.get("MIGRATION_DATABASE_URL") or "").strip()
    supabase_url = (os.environ.get("SUPABASE_URL") or "").strip()
    if not url:
        print("Set MIGRATION_DATABASE_URL", file=sys.stderr)
        return 1
    if not MIGRATION.is_file():
        print(f"missing {MIGRATION}", file=sys.stderr)
        return 1

    conn, used = connect(candidates(url, supabase_url))
    conn.autocommit = True
    try:
        with conn.cursor() as cur:
            cur.execute(CHECK_SQL)
            row = dict(zip([d[0] for d in cur.description], cur.fetchone()))
            for k, v in row.items():
                print(f"{k}={v}")
            if row["has_038_ttl"] and row["has_settle"] and row["has_coupons"]:
                print("038 already applied; nothing to do")
                return 0
            for dep in ("has_024", "has_025", "has_027", "has_032"):
                if not row[dep]:
                    print(f"dependency missing: {dep}", file=sys.stderr)
                    return 2
            sql = MIGRATION.read_text(encoding="utf-8")
            print(f"applying {MIGRATION.name} ...")
            cur.execute(sql)
            cur.execute(CHECK_SQL)
            after = dict(zip([d[0] for d in cur.description], cur.fetchone()))
            for k, v in after.items():
                print(f"after_{k}={v}")
            ok = after["has_038_ttl"] and after["has_settle"] and after["has_coupons"]
            print("applied_ok" if ok else "applied_incomplete", masked(used))
            return 0 if ok else 3
    finally:
        conn.close()


if __name__ == "__main__":
    raise SystemExit(main())
