"""One-off: print whether prepaid GPU migration 038 markers are present."""
import os
import sys

import psycopg2

url = (os.environ.get("MIGRATION_DATABASE_URL") or "").strip()
if not url:
    sys.exit("Set MIGRATION_DATABASE_URL")

sql = """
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

conn = psycopg2.connect(url, connect_timeout=20)
try:
    with conn.cursor() as cur:
        cur.execute(sql)
        row = cur.fetchone()
        cols = [d[0] for d in cur.description]
        for name, val in zip(cols, row):
            print(f"{name}={val}")
finally:
    conn.close()
