-- 027: GPU usage billing: one-hour minimum then pro rata, verification and reconciliation, notebook link.
--
-- STATUS: PROPOSED, NOT APPLIED. Approver: Anjana (database), approved 2026-12-12.
-- Needs 024 (append-only ledger) and 025 (wallet holds are respected when charging). Naming: checks end in _valid,
-- indexes do not match idx_*_fk, so 022's marker is unaffected. Additive: new nullable columns on usage_records, a
-- trigger that fills them on INSERT, and three functions. Existing columns, including amount (the application's raw
-- pro-rata figure), are never rewritten by the trigger.
-- Nothing is charged: usage_charge() has no caller until the application uses it and real charging is approved.
--
-- A. Billing policy (approved 2026-12-12), in gpu_billable_amount(hourly_rate, seconds):
--      charged seconds = greatest(seconds, 3600): under an hour is charged as one hour, then proportionally to the
--      second (no rounding up to the next hour). Amount = rate x charged seconds / 3600, rounded half-up to the paisa.
--      INR 60/h: 30 min = 60.00, 90 min = 90.00, 120 min = 120.00. (90 min plus 1.3 s = 90.02: the run was longer.)
-- B. usage_records columns: usage_kind, hourly_rate (price snapshot), started_at, stopped_at, billable_seconds,
--    billable_amount, verified, billing_status, reconciled_at, reconciliation_note, notebook_session_id,
--    wallet_transaction_id.
--      billing_status: pending_reconciliation (unverified: never charged) -> unbilled (verified, chargeable)
--                      -> billed (wallet_transaction_id set); or waived. 'billed' requires verified usage.
--    The INSERT trigger fills them from the metadata the application already writes (kind, started_at, stopped_at,
--    hourly_rate, verified; backend/inference/gpu_deployment_service.py run_usage_row) when the columns are not given,
--    links the notebook session that owns the deployment, and computes the billable figures. Unparseable metadata is
--    left as NULL instead of failing the insert.
-- C. Duplicate prevention: one usage row per GPU run (deployment_id, started_at), and one usage row per ledger
--    transaction, both enforced by unique indexes.
-- D. Functions (service_role and the owner only; SECURITY DEFINER, empty search_path):
--      gpu_billable_amount(rate, seconds)          the policy above (IMMUTABLE).
--      usage_reconcile(usage, stopped_at, outcome, note)
--          for an unverified run: confirm it ('verified': optional corrected stop time, figures recomputed, status
--          unbilled) or waive it ('waived'). Refused for billed usage (IXU03).
--      usage_charge(usage)
--          debits billable_amount once (idempotency key 'usage:<id>:charge') and marks the row billed. Refused unless
--          the row is verified and unbilled (IXU01), for notebook GPU usage (IXU04: notebook billing is not enabled),
--          or when balance minus active holds does not cover it (IXW01). Repeating it returns the same transaction.
-- E. Rollback (only if needed, and only while nothing was billed): DROP FUNCTION usage_charge(uuid),
--    usage_reconcile(uuid, timestamptz, text, text), gpu_billable_amount(numeric, numeric); DROP TRIGGER
--    usage_records_derive_billing ON usage_records; DROP FUNCTION usage_records_derive_billing(); DROP INDEX
--    usage_records_gpu_run_key, usage_records_wallet_transaction_key, usage_records_notebook_session_idx; DROP the
--    constraints usage_records_*_valid added here; DROP the 12 columns of B.
--
-- One transaction; lock_timeout 5s. Safe to re-run.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.usage_records
  ADD COLUMN IF NOT EXISTS usage_kind text,
  ADD COLUMN IF NOT EXISTS hourly_rate numeric(14, 4),
  ADD COLUMN IF NOT EXISTS started_at timestamptz,
  ADD COLUMN IF NOT EXISTS stopped_at timestamptz,
  ADD COLUMN IF NOT EXISTS billable_seconds numeric(14, 3),
  ADD COLUMN IF NOT EXISTS billable_amount numeric(14, 2),
  ADD COLUMN IF NOT EXISTS verified boolean,
  ADD COLUMN IF NOT EXISTS billing_status text,
  ADD COLUMN IF NOT EXISTS reconciled_at timestamptz,
  ADD COLUMN IF NOT EXISTS reconciliation_note text,
  ADD COLUMN IF NOT EXISTS notebook_session_id uuid REFERENCES public.notebook_sessions (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS wallet_transaction_id uuid REFERENCES public.wallet_transactions (id) ON DELETE RESTRICT;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('usage_records_usage_kind_valid', 'usage_kind IS NULL OR usage_kind IN (''gpu_runtime'', ''llm_inference'', ''storage'', ''other'')'),
    ('usage_records_hourly_rate_valid', 'hourly_rate IS NULL OR (hourly_rate >= 0 AND hourly_rate <> ''NaN''::numeric)'),
    ('usage_records_run_window_valid', 'started_at IS NULL OR stopped_at IS NULL OR stopped_at >= started_at'),
    ('usage_records_billable_valid', '(billable_seconds IS NULL OR (billable_seconds >= 0 AND billable_seconds <> ''NaN''::numeric)) '
                                     'AND (billable_amount IS NULL OR (billable_amount >= 0 AND billable_amount <> ''NaN''::numeric))'),
    ('usage_records_billing_status_valid', 'billing_status IS NULL OR billing_status IN (''pending_reconciliation'', ''unbilled'', ''billed'', ''waived'')'),
    ('usage_records_billed_valid', '(wallet_transaction_id IS NULL OR billing_status = ''billed'') '
                                   'AND (billing_status IS DISTINCT FROM ''billed'' OR (wallet_transaction_id IS NOT NULL AND verified IS TRUE))'),
    ('usage_records_unverified_not_billable_valid', 'billing_status IS DISTINCT FROM ''unbilled'' OR verified IS TRUE'),
    ('usage_records_reconciliation_note_valid', 'reconciliation_note IS NULL OR length(reconciliation_note) <= 500')
  ) v(name, def) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.usage_records'::regclass AND conname = r.name) THEN
      EXECUTE format('ALTER TABLE public.usage_records ADD CONSTRAINT %I CHECK (%s) NOT VALID', r.name, r.def);
    END IF;
    EXECUTE format('ALTER TABLE public.usage_records VALIDATE CONSTRAINT %I', r.name);
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS usage_records_gpu_run_key
  ON public.usage_records (deployment_id, started_at) WHERE deployment_id IS NOT NULL AND started_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS usage_records_wallet_transaction_key
  ON public.usage_records (wallet_transaction_id) WHERE wallet_transaction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS usage_records_notebook_session_idx
  ON public.usage_records (notebook_session_id) WHERE notebook_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS usage_records_billing_status_idx
  ON public.usage_records (billing_status, recorded_at) WHERE billing_status IN ('pending_reconciliation', 'unbilled');

CREATE OR REPLACE FUNCTION public.gpu_billable_amount(p_hourly_rate numeric, p_seconds numeric)
RETURNS numeric
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = ''
AS $$
BEGIN
  IF p_hourly_rate = 'NaN'::numeric OR p_seconds = 'NaN'::numeric OR p_hourly_rate < 0 OR p_seconds < 0 THEN
    RAISE EXCEPTION 'rate and duration must be zero or positive numbers' USING ERRCODE = '22023';
  END IF;
  RETURN round(p_hourly_rate * greatest(p_seconds, 3600) / 3600, 2);
END
$$;

CREATE OR REPLACE FUNCTION public.usage_records_derive_billing()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  meta jsonb := coalesce(NEW.metadata, '{}'::jsonb);
BEGIN
  IF NEW.usage_kind IS NULL AND meta->>'kind' IN ('gpu_runtime', 'llm_inference', 'storage', 'other') THEN
    NEW.usage_kind := meta->>'kind';
  END IF;
  IF NEW.usage_kind IS DISTINCT FROM 'gpu_runtime' THEN
    RETURN NEW;
  END IF;
  BEGIN
    NEW.started_at := coalesce(NEW.started_at, (meta->>'started_at')::timestamptz);
    NEW.stopped_at := coalesce(NEW.stopped_at, (meta->>'stopped_at')::timestamptz);
  EXCEPTION WHEN others THEN
    NULL;  -- unparseable times stay NULL rather than losing the usage row
  END;
  BEGIN
    NEW.hourly_rate := coalesce(NEW.hourly_rate, (meta->>'hourly_rate')::numeric);
  EXCEPTION WHEN others THEN
    NULL;
  END;
  BEGIN
    NEW.verified := coalesce(NEW.verified, (meta->>'verified')::boolean, false);
  EXCEPTION WHEN others THEN
    NEW.verified := coalesce(NEW.verified, false);
  END;
  IF NEW.notebook_session_id IS NULL AND NEW.deployment_id IS NOT NULL THEN
    SELECT s.id INTO NEW.notebook_session_id FROM public.notebook_sessions s
     WHERE s.deployment_id = NEW.deployment_id ORDER BY s.created_at DESC LIMIT 1;
  END IF;
  IF NEW.hourly_rate IS NOT NULL AND NEW.hourly_rate >= 0 AND NEW.hourly_rate <> 'NaN'::numeric
     AND NEW.duration_seconds IS NOT NULL AND NEW.duration_seconds >= 0 THEN
    NEW.billable_seconds := coalesce(NEW.billable_seconds, greatest(NEW.duration_seconds, 3600));
    NEW.billable_amount := coalesce(NEW.billable_amount, public.gpu_billable_amount(NEW.hourly_rate, NEW.duration_seconds));
  END IF;
  -- Unverified usage is never chargeable until reconciled, whatever the metadata says.
  NEW.billing_status := coalesce(NEW.billing_status,
                                 CASE WHEN NEW.verified THEN 'unbilled' ELSE 'pending_reconciliation' END);
  IF NOT NEW.verified AND NEW.billing_status = 'unbilled' THEN
    NEW.billing_status := 'pending_reconciliation';
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE TRIGGER usage_records_derive_billing
  BEFORE INSERT ON public.usage_records FOR EACH ROW EXECUTE FUNCTION public.usage_records_derive_billing();

CREATE OR REPLACE FUNCTION public.usage_reconcile(
  p_usage_id uuid, p_stopped_at timestamptz DEFAULT NULL, p_outcome text DEFAULT 'verified', p_note text DEFAULT NULL)
RETURNS TABLE (usage_id uuid, billing_status text, verified boolean, duration_seconds numeric, billable_amount numeric)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v public.usage_records%ROWTYPE;
  v_stop timestamptz;
  v_seconds numeric;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('verified', 'waived') THEN
    RAISE EXCEPTION 'outcome must be verified or waived' USING ERRCODE = '22023';
  END IF;
  IF p_note IS NOT NULL AND length(p_note) > 500 THEN
    RAISE EXCEPTION 'note too long' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v FROM public.usage_records u WHERE u.id = p_usage_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'usage record not found' USING ERRCODE = 'IXU02';
  END IF;
  IF v.billing_status = 'billed' THEN
    RAISE EXCEPTION 'usage was already billed' USING ERRCODE = 'IXU03';
  END IF;
  IF p_outcome = 'waived' THEN
    UPDATE public.usage_records u SET billing_status = 'waived', reconciled_at = now(), reconciliation_note = p_note WHERE u.id = v.id;
  ELSE
    v_stop := coalesce(p_stopped_at, v.stopped_at);
    IF v.started_at IS NULL OR v_stop IS NULL OR v_stop < v.started_at OR v.hourly_rate IS NULL THEN
      RAISE EXCEPTION 'start, stop and hourly rate are needed to verify usage' USING ERRCODE = 'IXU01';
    END IF;
    v_seconds := round(extract(epoch FROM v_stop - v.started_at), 3);
    UPDATE public.usage_records u
       SET stopped_at = v_stop, duration_seconds = v_seconds,
           amount = round(v.hourly_rate * v_seconds / 3600, 4),
           billable_seconds = greatest(v_seconds, 3600), billable_amount = public.gpu_billable_amount(v.hourly_rate, v_seconds),
           verified = true, billing_status = 'unbilled', reconciled_at = now(), reconciliation_note = p_note
     WHERE u.id = v.id;
  END IF;
  RETURN QUERY SELECT u.id, u.billing_status, u.verified, u.duration_seconds, u.billable_amount
                 FROM public.usage_records u WHERE u.id = v.id;
END
$$;

CREATE OR REPLACE FUNCTION public.usage_charge(p_usage_id uuid)
RETURNS TABLE (usage_id uuid, transaction_id uuid, amount numeric, balance_after numeric)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v public.usage_records%ROWTYPE;
  v_user text;
  v_balance numeric;
  v_held numeric;
  v_new numeric;
  v_tx uuid;
  v_notebook boolean;
  v_now text := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"');
BEGIN
  SELECT u.user_id INTO v_user FROM public.usage_records u WHERE u.id = p_usage_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'usage record not found' USING ERRCODE = 'IXU02';
  END IF;
  SELECT w.balance INTO v_balance FROM public.wallets w WHERE w.user_id = v_user FOR UPDATE;
  SELECT * INTO v FROM public.usage_records u WHERE u.id = p_usage_id FOR UPDATE;
  IF v.billing_status = 'billed' THEN
    SELECT t.balance_after INTO v_new FROM public.wallet_transactions t WHERE t.id = v.wallet_transaction_id;
    RETURN QUERY SELECT v.id, v.wallet_transaction_id, v.billable_amount, v_new;
    RETURN;
  END IF;
  IF v.billing_status IS DISTINCT FROM 'unbilled' OR v.verified IS NOT TRUE OR v.billable_amount IS NULL OR v.billable_amount <= 0 THEN
    RAISE EXCEPTION 'usage is not chargeable (status %, verified %)', v.billing_status, v.verified USING ERRCODE = 'IXU01';
  END IF;
  v_notebook := v.notebook_session_id IS NOT NULL OR EXISTS (
    SELECT 1 FROM public.deployments d WHERE d.id = v.deployment_id AND d.metadata->>'workload' = 'notebook');
  IF v_notebook THEN
    RAISE EXCEPTION 'notebook GPU billing is not enabled' USING ERRCODE = 'IXU04';
  END IF;
  SELECT coalesce(sum(r.amount), 0) INTO v_held FROM public.wallet_reservations r WHERE r.user_id = v_user AND r.status = 'held';
  IF v_balance IS NULL OR v_balance - v_held < v.billable_amount THEN
    RAISE EXCEPTION 'insufficient wallet balance' USING ERRCODE = 'IXW01',
      DETAIL = format('available %s, charge %s', coalesce(v_balance - v_held, 0), v.billable_amount);
  END IF;
  v_new := v_balance - v.billable_amount;
  UPDATE public.wallets w SET balance = v_new, updated_at = v_now WHERE w.user_id = v_user;
  INSERT INTO public.wallet_transactions (user_id, transaction_type, direction, amount, currency, status, description,
                                          balance_after, idempotency_key, source, updated_at)
  VALUES (v_user, 'usage_charge', 'debit', v.billable_amount, 'INR', 'completed',
          format('GPU runtime %s (%s s billed)', coalesce(v.gpu_model, ''), v.billable_seconds),
          v_new, 'usage:' || v.id::text || ':charge', 'usage', v_now)
  RETURNING id INTO v_tx;
  UPDATE public.usage_records u SET billing_status = 'billed', wallet_transaction_id = v_tx WHERE u.id = v.id;
  RETURN QUERY SELECT v.id, v_tx, v.billable_amount, v_new;
END
$$;

REVOKE ALL ON FUNCTION public.gpu_billable_amount(numeric, numeric), public.usage_records_derive_billing(),
  public.usage_reconcile(uuid, timestamptz, text, text), public.usage_charge(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gpu_billable_amount(numeric, numeric), public.usage_reconcile(uuid, timestamptz, text, text),
  public.usage_charge(uuid) TO service_role;

COMMIT;
