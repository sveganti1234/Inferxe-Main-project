-- 026: explicit free models and strictly positive GPU prices.
--
-- STATUS: PROPOSED, NOT APPLIED. Approver: Anjana (database), approved 2026-12-12.
-- Needs 020 (llm_model_endpoints) and 022 (naming: new checks end in _valid / _positive, not _not_nan).
-- Additive. The only data written is the is_free column on zero-price OpenRouter catalogue models. Their prices are not touched.
-- Every seeded zero-price model is explicitly free; no paid model is changed.
--
-- A. llm_model_endpoints.is_free (boolean, default false). Two rules: a model marked free carries no price (check
--    llm_model_endpoints_is_free_valid), and a model whose prices are both 0 must be marked free (trigger
--    llm_model_endpoints_require_free_flag, SQLSTATE 23514). The second is an AFTER trigger, not a check, because
--    INSERT ... ON CONFLICT DO NOTHING evaluates checks on rows it then discards: as a check it would break re-running
--    020's seed. Prices stay >= 0 (020). The migration fails, and changes nothing, if any other zero-priced row exists.
--    Whoever adds catalogue rows (models: Divya) must set is_free for a free model.
-- B. gpu_inventory.price > 0 and gpu_listings.hourly_price > 0 (the API already requires a price above 0). The older
--    gpu_listings_hourly_price_check (>= 0) is kept. gpu_listings.hourly_price defaults to 0, so an insert must now
--    give a price. deployments.hourly_rate (a per-deployment snapshot, >= 0) is not changed.
-- C. Rollback (only if needed): ALTER TABLE public.gpu_listings DROP CONSTRAINT gpu_listings_hourly_price_positive;
--    ALTER TABLE public.gpu_inventory DROP CONSTRAINT gpu_inventory_price_positive; DROP TRIGGER
--    llm_model_endpoints_require_free_flag ON public.llm_model_endpoints; DROP FUNCTION
--    public.llm_model_endpoints_require_free_flag(); ALTER TABLE public.llm_model_endpoints DROP CONSTRAINT
--    llm_model_endpoints_is_free_valid, DROP COLUMN is_free.
--
-- One transaction; lock_timeout 5s. Safe to re-run.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.llm_model_endpoints ADD COLUMN IF NOT EXISTS is_free boolean NOT NULL DEFAULT false;
UPDATE public.llm_model_endpoints
   SET is_free = true
 WHERE input_usd_per_1m = 0 AND output_usd_per_1m = 0 AND NOT is_free;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.llm_model_endpoints'::regclass
                 AND conname = 'llm_model_endpoints_is_free_valid') THEN
    ALTER TABLE public.llm_model_endpoints ADD CONSTRAINT llm_model_endpoints_is_free_valid
      CHECK (NOT is_free OR (input_usd_per_1m = 0 AND output_usd_per_1m = 0)) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.gpu_inventory'::regclass
                 AND conname = 'gpu_inventory_price_positive') THEN
    ALTER TABLE public.gpu_inventory ADD CONSTRAINT gpu_inventory_price_positive CHECK (price > 0) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.gpu_listings'::regclass
                 AND conname = 'gpu_listings_hourly_price_positive') THEN
    ALTER TABLE public.gpu_listings ADD CONSTRAINT gpu_listings_hourly_price_positive CHECK (hourly_price > 0) NOT VALID;
  END IF;
END $$;
ALTER TABLE public.llm_model_endpoints VALIDATE CONSTRAINT llm_model_endpoints_is_free_valid;
ALTER TABLE public.gpu_inventory VALIDATE CONSTRAINT gpu_inventory_price_positive;
ALTER TABLE public.gpu_listings VALIDATE CONSTRAINT gpu_listings_hourly_price_positive;

CREATE OR REPLACE FUNCTION public.llm_model_endpoints_require_free_flag()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.input_usd_per_1m = 0 AND NEW.output_usd_per_1m = 0 AND NOT NEW.is_free THEN
    RAISE EXCEPTION 'model % has no price: mark it is_free or give it a price', NEW.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'llm_model_endpoints_require_free_flag';
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.llm_model_endpoints_require_free_flag() FROM PUBLIC, anon, authenticated;
CREATE OR REPLACE TRIGGER llm_model_endpoints_require_free_flag
  AFTER INSERT OR UPDATE OF input_usd_per_1m, output_usd_per_1m, is_free ON public.llm_model_endpoints
  FOR EACH ROW EXECUTE FUNCTION public.llm_model_endpoints_require_free_flag();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.llm_model_endpoints WHERE input_usd_per_1m = 0 AND output_usd_per_1m = 0 AND NOT is_free) THEN
    RAISE EXCEPTION 'a zero-priced model is not marked free; decide it before applying 026' USING ERRCODE = 'check_violation';
  END IF;
END $$;

COMMIT;
