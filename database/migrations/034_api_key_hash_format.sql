-- 034: API key hashes must be 64 hexadecimal characters (SHA-256 or HMAC-SHA256 digests), so a plaintext key can
--      never be stored in api_keys.secret_hash.
--
-- Approver: Anjana (database), 2026-12-12, under the final completion task. Needs only the baseline api_keys table.
-- Naming: the check ends in _valid; no index, so 022's marker is unaffected.
-- Evidence (2026-12-12): every writer stores a hex digest: backend/inference/auth.py hash_api_key (hexdigest),
--   backend/api/supabaseApi.js hashApiKeySecret (digest('hex')), and backend/inference/supabase_api_keys.py refuses
--   anything else (SHA256_HEX_RE = ^[0-9a-fA-F]{64}$). This check mirrors that validator exactly (either case), so no
--   current writer is affected. api_keys held 0 rows on inferxe_Development.
-- A. Fails, and changes nothing, if a stored hash does not match.
-- B. CHECK api_keys_secret_hash_valid (secret_hash ~ '^[0-9a-fA-F]{64}$'), added NOT VALID then validated.
-- C. Rollback (only if needed): ALTER TABLE public.api_keys DROP CONSTRAINT api_keys_secret_hash_valid;
--
-- One transaction; lock_timeout 5s. Safe to re-run.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM public.api_keys WHERE secret_hash !~ '^[0-9a-fA-F]{64}$';
  IF n > 0 THEN
    RAISE EXCEPTION '034: % api_keys row(s) have a secret_hash that is not a 64-character hex digest; nothing was changed', n
      USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.api_keys'::regclass AND conname = 'api_keys_secret_hash_valid') THEN
    ALTER TABLE public.api_keys ADD CONSTRAINT api_keys_secret_hash_valid CHECK (secret_hash ~ '^[0-9a-fA-F]{64}$') NOT VALID;
    ALTER TABLE public.api_keys VALIDATE CONSTRAINT api_keys_secret_hash_valid;
  END IF;
END
$$;

COMMIT;
