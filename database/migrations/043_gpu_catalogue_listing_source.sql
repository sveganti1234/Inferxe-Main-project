-- 043: GPU catalogue ownership (C1): listing source, listing guard and the customer catalogue view.
--
-- Depends on 042 (gpu_providers.operational_status) and, through it, 039/040. NOT APPLIED ANYWHERE.
--
-- What it does:
--   1. gpu_listings.listing_source ('platform' | 'provider'), NOT NULL DEFAULT 'platform'. Every existing listing
--      becomes 'platform' (they were all created by admins); provider_id is kept as it is.
--   2. CHECKs: listing_source values; a provider listing must name its provider; hourly_price > 0 (already added by
--      026; re-added here only when missing). quantity >= 0 already exists (baseline gpu_listings_quantity_check).
--   3. gpu_listings.provider_id FK: ON DELETE SET NULL -> ON DELETE RESTRICT (a provider with listings cannot be
--      deleted, so a provider listing can never silently become a provider-less one).
--   4. Trigger gpu_listings_guard:
--        - a new provider listing always starts 'paused' (an admin activates it);
--        - listing_source never changes (SQLSTATE IXP02);
--        - a provider listing never moves to another provider (SQLSTATE IXP03).
--   5. gpu_listings.catalogue_activated_at (timestamptz, NULL = hidden from customers). It has no default and no
--      existing row gets a value, so every listing that exists today (the 11 provider-less listings on dev included)
--      stays in the table, unchanged, but is hidden until an admin activates it (the admin listing routes set it).
--      A row inserted any other way (SQL editor, scripts) is hidden too.
--   6. View customer_gpu_catalog (security_invoker, service_role SELECT only): the single eligibility rule for the
--      customer catalogue (curated allowlist). A listing is eligible when an admin activated it, it is 'available',
--      has quantity > 0 and a price > 0, and its provider (if it names one) is onboarding-approved, operationally
--      active and not archived. A platform listing without a provider needs only the admin activation.
--      Only provider id, name, slug and region are exposed; no onboarding, owner or status fields.
--
-- Idempotency: guarded ADD COLUMN / ADD CONSTRAINT; the FK is swapped only while it is not RESTRICT;
-- CREATE OR REPLACE for the function, trigger and view (the view's column list must stay identical; later changes
-- may only append columns). One transaction; lock_timeout 5s.
--
-- Locks: ACCESS EXCLUSIVE on gpu_listings while the column is added; SHARE ROW EXCLUSIVE on gpu_providers for the
-- FK swap; NOT VALID + VALIDATE keeps the scan outside the strongest lock where PostgreSQL allows it.
--
-- Pre-check (read-only): the listings that will be hidden until an admin activates them (today: all of them).
--   SELECT l.id, l.name, l.status, l.provider_id FROM public.gpu_listings l ORDER BY l.created_at;
--
-- Rollback (listing_source and activation information is lost; export them first if provider listings exist):
--   DROP VIEW IF EXISTS public.customer_gpu_catalog;
--   ALTER TABLE public.gpu_listings DROP COLUMN IF EXISTS catalogue_activated_at;
--   DROP TRIGGER IF EXISTS gpu_listings_guard ON public.gpu_listings;
--   DROP FUNCTION IF EXISTS public.gpu_listings_guard();
--   ALTER TABLE public.gpu_listings DROP CONSTRAINT IF EXISTS gpu_listings_provider_id_fkey;
--   ALTER TABLE public.gpu_listings ADD CONSTRAINT gpu_listings_provider_id_fkey FOREIGN KEY (provider_id) REFERENCES public.gpu_providers (id) ON DELETE SET NULL;
--   ALTER TABLE public.gpu_listings DROP CONSTRAINT IF EXISTS gpu_listings_provider_listing_has_provider;
--   ALTER TABLE public.gpu_listings DROP CONSTRAINT IF EXISTS gpu_listings_listing_source_valid;
--   ALTER TABLE public.gpu_listings DROP COLUMN IF EXISTS listing_source;

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $c1$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                 AND table_name = 'gpu_providers' AND column_name = 'operational_status') THEN
    RAISE EXCEPTION '043 needs 042_provider_operational_status.sql first';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                 AND table_name = 'gpu_listings' AND column_name = 'listing_source') THEN
    ALTER TABLE public.gpu_listings ADD COLUMN listing_source text NOT NULL DEFAULT 'platform';
  END IF;
  -- No default: existing rows stay NULL (hidden) until an admin activates them.
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                 AND table_name = 'gpu_listings' AND column_name = 'catalogue_activated_at') THEN
    ALTER TABLE public.gpu_listings ADD COLUMN catalogue_activated_at timestamptz;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.gpu_listings'::regclass
                 AND conname = 'gpu_listings_listing_source_valid') THEN
    ALTER TABLE public.gpu_listings ADD CONSTRAINT gpu_listings_listing_source_valid
      CHECK (listing_source IN ('platform', 'provider'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.gpu_listings'::regclass
                 AND conname = 'gpu_listings_provider_listing_has_provider') THEN
    ALTER TABLE public.gpu_listings ADD CONSTRAINT gpu_listings_provider_listing_has_provider
      CHECK (listing_source <> 'provider' OR provider_id IS NOT NULL);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.gpu_listings'::regclass
                 AND conname = 'gpu_listings_hourly_price_positive') THEN
    ALTER TABLE public.gpu_listings ADD CONSTRAINT gpu_listings_hourly_price_positive CHECK (hourly_price > 0) NOT VALID;
    ALTER TABLE public.gpu_listings VALIDATE CONSTRAINT gpu_listings_hourly_price_positive;
  END IF;

  -- FK SET NULL -> RESTRICT, only while it is not RESTRICT ('r') already.
  IF (SELECT confdeltype FROM pg_constraint WHERE conrelid = 'public.gpu_listings'::regclass
       AND conname = 'gpu_listings_provider_id_fkey') IS DISTINCT FROM 'r' THEN
    ALTER TABLE public.gpu_listings DROP CONSTRAINT IF EXISTS gpu_listings_provider_id_fkey;
    ALTER TABLE public.gpu_listings ADD CONSTRAINT gpu_listings_provider_id_fkey
      FOREIGN KEY (provider_id) REFERENCES public.gpu_providers (id) ON DELETE RESTRICT NOT VALID;
    ALTER TABLE public.gpu_listings VALIDATE CONSTRAINT gpu_listings_provider_id_fkey;
  END IF;
END
$c1$;

CREATE INDEX IF NOT EXISTS idx_gpu_listings_provider_id_fk ON public.gpu_listings (provider_id);

CREATE OR REPLACE FUNCTION public.gpu_listings_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.listing_source = 'provider' THEN
      NEW.status := 'paused';                  -- provider listings start paused; an admin activates them
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.listing_source IS DISTINCT FROM OLD.listing_source THEN
    RAISE EXCEPTION USING ERRCODE = 'IXP02', MESSAGE = 'gpu_listings.listing_source cannot change';
  END IF;
  IF OLD.listing_source = 'provider' AND NEW.provider_id IS DISTINCT FROM OLD.provider_id THEN
    RAISE EXCEPTION USING ERRCODE = 'IXP03', MESSAGE = 'a provider listing cannot move to another provider';
  END IF;
  RETURN NEW;
END
$fn$;

REVOKE ALL ON FUNCTION public.gpu_listings_guard() FROM PUBLIC;

CREATE OR REPLACE TRIGGER gpu_listings_guard
  BEFORE INSERT OR UPDATE OF listing_source, provider_id ON public.gpu_listings
  FOR EACH ROW EXECUTE FUNCTION public.gpu_listings_guard();

CREATE OR REPLACE VIEW public.customer_gpu_catalog WITH (security_invoker = true) AS
SELECT l.id, l.provider_id, l.listing_source, l.name, l.gpu_model, l.vram, l.architecture, l.bandwidth, l.tflops,
       l.region, l.quantity, l.hourly_price, l.currency, l.status, l.created_at, l.updated_at,
       p.name AS provider_name, p.slug AS provider_slug, p.region AS provider_region
  FROM public.gpu_listings l
  LEFT JOIN public.gpu_providers p ON p.id = l.provider_id
 WHERE l.catalogue_activated_at IS NOT NULL
   AND l.status = 'available'
   AND l.quantity > 0
   AND l.hourly_price > 0
   AND COALESCE(CASE l.listing_source
         WHEN 'provider' THEN p.id IS NOT NULL AND p.onboarding_status = 'approved'
                              AND p.operational_status = 'active' AND p.archived_at IS NULL
         WHEN 'platform' THEN l.provider_id IS NULL
                              OR (p.onboarding_status = 'approved' AND p.operational_status = 'active'
                                  AND p.archived_at IS NULL)
       END, false);

REVOKE ALL ON TABLE public.customer_gpu_catalog FROM PUBLIC;
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.customer_gpu_catalog FROM anon;
    REVOKE ALL ON FUNCTION public.gpu_listings_guard() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.customer_gpu_catalog FROM authenticated;
    REVOKE ALL ON FUNCTION public.gpu_listings_guard() FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON TABLE public.customer_gpu_catalog FROM service_role;
    GRANT SELECT ON TABLE public.customer_gpu_catalog TO service_role;
  END IF;
END
$grants$;

COMMIT;
