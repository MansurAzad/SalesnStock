-- Business rule: new products default to 12 months warranty (was 0 in 0036).
-- Existing products keep their stored value; no backfill is done here.
ALTER TABLE public.products
  ALTER COLUMN warranty_months SET DEFAULT 12;

COMMENT ON COLUMN public.products.warranty_months IS
  'Warranty duration snapshotted when a device is sold; new products default to 12 months.';
