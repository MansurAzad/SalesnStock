-- 0114 — Price List 360 (user chose this package 2026-12-27 after
-- the Dealer House audit; standing approval push+PR+merge+migration).
--
-- Additive only. Brand-shop Accounts page code is untouched
-- (accounts.tsx sha256 ba7e95d4…); Daily Cash is untouched.
--
-- What this adds:
-- 1) product_prices — append-only price master per product
--    (brand/model/variant, phones + accessories): dealer price,
--    retailer price, retail/MRP, minimum selling price,
--    effective_from (future-dated allowed), reason, who/when.
--    Rows are NEVER updated or deleted (trigger): the table IS the
--    immutable price history. The price in force on a date is the
--    latest row with effective_from <= that date.
-- 2) Cost masking: dealer price is visible ONLY to super_admin,
--    dealer_admin, dealer_manager, accountant, auditor, owner.
--    Direct table SELECT is limited to those roles; everyone else
--    (SR, sales, branch_manager) reads through get_price_list(),
--    which masks dealer price (and margin) server-side. Exports
--    and print are built from the same masked rows.
-- 3) Manage = super_admin + dealer_admin only (set price, bulk
--    import with dry-run preview, protection claims). Dealer
--    Manager views (incl. dealer price) but cannot change prices.
-- 4) Sale integration: retailer credit sale defaults to retailer
--    price and POS/installment/due defaults to retail price in the
--    UI; the server wrappers below enforce the minimum selling
--    price (override needs a reason, audit-logged) and record
--    price overrides. Offline queues replay through the same
--    public RPCs, so they inherit the checks; an offline sale
--    below minimum without a reason becomes a visible conflict,
--    never a silent pass.
-- 5) Price snapshot on sale_items / purchase_items /
--    transfer_items (trigger-stamped jsonb: the full effective
--    price row at that moment) so an old price stays provable.
--    Transfer cost valuation is unchanged (0112 ledger untouched).
-- 6) Price-drop protection: when the dealer price drops, stock on
--    hand (IMEI in_stock + accessory qty) x drop = claim against
--    the brand/supplier. One claim per price change (unique).
--    Approval creates a policy_accrual (price_drop policy,
--    beneficiary dealer_house, funder brand) so the existing
--    policy claim -> bank receipt -> Super Admin income
--    recognition lifecycle (0102/0103) carries it. No income is
--    recognised here. A price increase never creates a claim.
-- 7) Seed: current products.purchase_price / sale_price become
--    the initial price list effective today (Asia/Dhaka);
--    retailer price starts equal to retail price until the owner
--    sets real retailer prices. Idempotent; historical sales are
--    not touched. Stated in the UI.
-- 8) Backup: the three new tables join backup_v2_tables (101)
--    and BACKUP_SCHEMA_VERSION becomes 114; older backups restore
--    with the new tables empty.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- ------------------------------------------------------------ tables
CREATE TABLE IF NOT EXISTS public.product_prices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES public.products(id)
    ON DELETE CASCADE,
  dealer_price numeric(14,2) NOT NULL DEFAULT 0
    CHECK (dealer_price >= 0),
  retailer_price numeric(14,2) NOT NULL DEFAULT 0
    CHECK (retailer_price >= 0),
  retail_price numeric(14,2) NOT NULL DEFAULT 0
    CHECK (retail_price >= 0),
  min_price numeric(14,2) CHECK (min_price IS NULL OR min_price >= 0),
  effective_from date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  reason text,
  source text NOT NULL DEFAULT 'manual'
    CHECK (source IN ('manual','import','seed')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_product_prices_product_effective
  ON public.product_prices (product_id, effective_from DESC,
                            created_at DESC);
CREATE INDEX IF NOT EXISTS idx_product_prices_effective
  ON public.product_prices (effective_from);

CREATE TABLE IF NOT EXISTS public.price_protection_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_no text NOT NULL UNIQUE DEFAULT
    ('PP-' || to_char(now(), 'YYMMDD') || '-'
     || substr(gen_random_uuid()::text, 1, 8)),
  -- One claim per price change, ever: duplicates are impossible.
  price_change_id uuid NOT NULL UNIQUE
    REFERENCES public.product_prices(id),
  product_id uuid NOT NULL REFERENCES public.products(id),
  brand text NOT NULL,
  supplier_id uuid REFERENCES public.suppliers(id)
    ON DELETE SET NULL,
  old_dealer_price numeric(14,2) NOT NULL,
  new_dealer_price numeric(14,2) NOT NULL,
  dealer_drop numeric(14,2) NOT NULL CHECK (dealer_drop > 0),
  old_retailer_price numeric(14,2),
  new_retailer_price numeric(14,2),
  retailer_drop numeric(14,2) NOT NULL DEFAULT 0,
  -- Retailer-price drop exposure on our stock (information only;
  -- the receivable claim is the dealer-price drop).
  retailer_exposure numeric(14,2) NOT NULL DEFAULT 0,
  imei_qty integer NOT NULL DEFAULT 0 CHECK (imei_qty >= 0),
  accessory_qty integer NOT NULL DEFAULT 0
    CHECK (accessory_qty >= 0),
  total_qty integer NOT NULL DEFAULT 0 CHECK (total_qty >= 0),
  claim_amount numeric(14,2) NOT NULL DEFAULT 0
    CHECK (claim_amount >= 0),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','approved','rejected')),
  policy_accrual_id uuid REFERENCES public.policy_accruals(id)
    ON DELETE SET NULL,
  note text,
  reject_reason text,
  approved_by uuid,
  approved_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_price_protection_brand_status
  ON public.price_protection_claims (lower(brand), status);

CREATE TABLE IF NOT EXISTS public.price_protection_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id uuid NOT NULL
    REFERENCES public.price_protection_claims(id) ON DELETE CASCADE,
  branch_id uuid REFERENCES public.branches(id) ON DELETE SET NULL,
  imei_qty integer NOT NULL DEFAULT 0,
  accessory_qty integer NOT NULL DEFAULT 0,
  qty integer NOT NULL DEFAULT 0,
  amount numeric(14,2) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_price_protection_lines_claim
  ON public.price_protection_lines (claim_id);

-- Price snapshot columns (additive; old rows stay NULL = unknown).
ALTER TABLE public.sale_items
  ADD COLUMN IF NOT EXISTS price_snapshot jsonb;
ALTER TABLE public.purchase_items
  ADD COLUMN IF NOT EXISTS price_snapshot jsonb;
ALTER TABLE public.transfer_items
  ADD COLUMN IF NOT EXISTS price_snapshot jsonb;

-- ------------------------------------------------------------ helpers
-- Dealer/cost price audience (task rule): Super Admin, Dealer
-- Admin, Dealer Manager, Accountant, Auditor, Owner. SR, sales
-- and branch_manager NEVER see dealer price.
CREATE OR REPLACE FUNCTION public.price_can_see_dealer(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
     WHERE user_id = _uid
       AND role::text IN ('super_admin','dealer_admin',
         'dealer_manager','accountant','auditor','owner'))
$$;
REVOKE ALL ON FUNCTION public.price_can_see_dealer(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.price_can_manage(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
     WHERE user_id = _uid
       AND role::text IN ('super_admin','dealer_admin'))
$$;
REVOKE ALL ON FUNCTION public.price_can_manage(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.price_today()
RETURNS date LANGUAGE sql STABLE
SET search_path = public AS $$
  SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date
$$;
REVOKE ALL ON FUNCTION public.price_today()
  FROM PUBLIC, anon, authenticated;

-- The price row in force for a product on a date (latest
-- effective_from <= date; ties broken by creation time).
CREATE OR REPLACE FUNCTION public.price_effective_row(
  _product uuid, _on date)
RETURNS public.product_prices
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT pp.* FROM public.product_prices pp
   WHERE pp.product_id = _product
     AND pp.effective_from <= coalesce(_on, public.price_today())
   ORDER BY pp.effective_from DESC, pp.created_at DESC
   LIMIT 1
$$;
REVOKE ALL ON FUNCTION public.price_effective_row(uuid, date)
  FROM PUBLIC, anon, authenticated;

-- Snapshot jsonb for a product right now (full effective row).
CREATE OR REPLACE FUNCTION public.price_snapshot_for(_product uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE r public.product_prices%ROWTYPE;
BEGIN
  r := public.price_effective_row(_product, public.price_today());
  IF r.id IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object(
    'price_id', r.id, 'product_id', r.product_id,
    'dealer_price', r.dealer_price,
    'retailer_price', r.retailer_price,
    'retail_price', r.retail_price,
    'min_price', r.min_price,
    'effective_from', r.effective_from,
    'captured_on', public.price_today());
END $$;
REVOKE ALL ON FUNCTION public.price_snapshot_for(uuid)
  FROM PUBLIC, anon, authenticated;

-- Immutable history: price rows can never be edited or deleted.
-- (Backup restore/reset disables user triggers, 0089.)
CREATE OR REPLACE FUNCTION public.price_immutable_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  RAISE EXCEPTION
    'Price history is immutable — add a new price instead';
END $$;
DROP TRIGGER IF EXISTS trg_product_prices_immutable
  ON public.product_prices;
CREATE TRIGGER trg_product_prices_immutable
  BEFORE UPDATE OR DELETE ON public.product_prices
  FOR EACH ROW EXECUTE FUNCTION public.price_immutable_guard();

-- Snapshot stamping on sale/purchase/transfer lines. Universal:
-- every path that inserts a line (POS, installment, due, retailer
-- credit, offline replay, purchase, transfer) stamps the price
-- in force. Never blocks the line: no price row = NULL snapshot.
CREATE OR REPLACE FUNCTION public.price_stamp_sale_item()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_product uuid;
BEGIN
  IF NEW.price_snapshot IS NULL AND NEW.item_id IS NOT NULL THEN
    SELECT product_id INTO v_product
      FROM public.inventory_items WHERE id = NEW.item_id;
    IF v_product IS NOT NULL THEN
      NEW.price_snapshot := public.price_snapshot_for(v_product);
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_sale_items_price_snapshot
  ON public.sale_items;
CREATE TRIGGER trg_sale_items_price_snapshot
  BEFORE INSERT ON public.sale_items
  FOR EACH ROW EXECUTE FUNCTION public.price_stamp_sale_item();

CREATE OR REPLACE FUNCTION public.price_stamp_purchase_item()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_product uuid;
BEGIN
  IF NEW.price_snapshot IS NULL AND NEW.item_id IS NOT NULL THEN
    SELECT product_id INTO v_product
      FROM public.inventory_items WHERE id = NEW.item_id;
    IF v_product IS NOT NULL THEN
      NEW.price_snapshot := public.price_snapshot_for(v_product);
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_purchase_items_price_snapshot
  ON public.purchase_items;
CREATE TRIGGER trg_purchase_items_price_snapshot
  BEFORE INSERT ON public.purchase_items
  FOR EACH ROW EXECUTE FUNCTION public.price_stamp_purchase_item();

CREATE OR REPLACE FUNCTION public.price_stamp_transfer_item()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_product uuid;
BEGIN
  IF NEW.price_snapshot IS NULL AND NEW.item_id IS NOT NULL THEN
    SELECT product_id INTO v_product
      FROM public.inventory_items WHERE id = NEW.item_id;
    IF v_product IS NOT NULL THEN
      NEW.price_snapshot := public.price_snapshot_for(v_product);
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_transfer_items_price_snapshot
  ON public.transfer_items;
CREATE TRIGGER trg_transfer_items_price_snapshot
  BEFORE INSERT ON public.transfer_items
  FOR EACH ROW EXECUTE FUNCTION public.price_stamp_transfer_item();

-- ------------------------------------------------------------ RLS
ALTER TABLE public.product_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.price_protection_claims
  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.price_protection_lines
  ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS product_prices_select_dealer_audience
  ON public.product_prices;
CREATE POLICY product_prices_select_dealer_audience
  ON public.product_prices FOR SELECT TO authenticated
  USING (public.price_can_see_dealer(auth.uid()));

DROP POLICY IF EXISTS price_protection_claims_select
  ON public.price_protection_claims;
CREATE POLICY price_protection_claims_select
  ON public.price_protection_claims FOR SELECT TO authenticated
  USING (public.price_can_see_dealer(auth.uid()));

DROP POLICY IF EXISTS price_protection_lines_select
  ON public.price_protection_lines;
CREATE POLICY price_protection_lines_select
  ON public.price_protection_lines FOR SELECT TO authenticated
  USING (public.price_can_see_dealer(auth.uid()));

REVOKE ALL ON public.product_prices FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.price_protection_claims
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.price_protection_lines
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.product_prices TO authenticated;
GRANT SELECT ON public.price_protection_claims TO authenticated;
GRANT SELECT ON public.price_protection_lines TO authenticated;

-- ------------------------------------------------------------ read RPCs
-- Price list in force on a date (default today, Dhaka), optionally
-- one brand. Dealer price + margins are masked unless the caller
-- is in the dealer-price audience. Any signed-in staff role may
-- read retailer/retail/minimum prices.
CREATE OR REPLACE FUNCTION public.get_price_list(
  _on date DEFAULT NULL, _brand text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_on date := coalesce(_on, public.price_today());
  v_dealer boolean := public.price_can_see_dealer(auth.uid());
  v_rows jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.user_roles WHERE user_id = auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed to view the price list'
      USING ERRCODE = '42501';
  END IF;
  SELECT coalesce(jsonb_agg(row ORDER BY row->>'brand',
             row->>'model', row->>'variant'), '[]'::jsonb)
    INTO v_rows
    FROM (
      SELECT jsonb_build_object(
        'product_id', p.id, 'brand', p.brand, 'model', p.model,
        'variant', p.variant, 'kind', p.kind, 'sku', p.sku,
        'price_id', pp.id,
        'dealer_price', CASE WHEN v_dealer
                             THEN pp.dealer_price END,
        'retailer_price', pp.retailer_price,
        'retail_price', pp.retail_price,
        'min_price', pp.min_price,
        'effective_from', pp.effective_from,
        'source', pp.source,
        'margin_dealer_retailer', CASE WHEN v_dealer
          THEN pp.retailer_price - pp.dealer_price END,
        'margin_retailer_retail',
          pp.retail_price - pp.retailer_price,
        'has_price', pp.id IS NOT NULL) AS row
      FROM public.products p
      LEFT JOIN LATERAL (
        SELECT * FROM public.product_prices x
         WHERE x.product_id = p.id AND x.effective_from <= v_on
         ORDER BY x.effective_from DESC, x.created_at DESC
         LIMIT 1) pp ON true
      WHERE _brand IS NULL OR trim(_brand) = ''
         OR lower(trim(p.brand)) = lower(trim(_brand))
    ) s;
  RETURN jsonb_build_object('on', v_on,
    'can_see_dealer', v_dealer,
    'can_manage', public.price_can_manage(auth.uid()),
    'rows', v_rows);
END $$;
REVOKE ALL ON FUNCTION public.get_price_list(date, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_price_list(date, text)
  TO authenticated;

-- Full immutable history for one product (newest first), dealer
-- price masked for non-audience callers.
CREATE OR REPLACE FUNCTION public.price_history(_product uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_dealer boolean := public.price_can_see_dealer(auth.uid());
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.user_roles WHERE user_id = auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed to view price history'
      USING ERRCODE = '42501';
  END IF;
  RETURN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'id', pp.id, 'product_id', pp.product_id,
      'dealer_price', CASE WHEN v_dealer THEN pp.dealer_price END,
      'retailer_price', pp.retailer_price,
      'retail_price', pp.retail_price,
      'min_price', pp.min_price,
      'effective_from', pp.effective_from,
      'reason', pp.reason, 'source', pp.source,
      'created_by', pp.created_by,
      'created_by_name', pr.full_name,
      'created_at', pp.created_at)
      ORDER BY pp.effective_from DESC, pp.created_at DESC)
    FROM public.product_prices pp
    LEFT JOIN public.profiles pr ON pr.id = pp.created_by
    WHERE pp.product_id = _product), '[]'::jsonb);
END $$;
REVOKE ALL ON FUNCTION public.price_history(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.price_history(uuid)
  TO authenticated;

-- Price change register for a period (who/when/old/new/reason).
CREATE OR REPLACE FUNCTION public.price_change_register(
  _from date, _to date)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_dealer boolean := public.price_can_see_dealer(auth.uid());
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.user_roles WHERE user_id = auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed to view the price register'
      USING ERRCODE = '42501';
  END IF;
  RETURN coalesce((
    SELECT jsonb_agg(r ORDER BY r->>'effective_from' DESC,
             r->>'created_at' DESC)
    FROM (
      SELECT jsonb_build_object(
        'id', pp.id, 'product_id', pp.product_id,
        'brand', p.brand, 'model', p.model, 'variant', p.variant,
        'kind', p.kind,
        'old_dealer_price', CASE WHEN v_dealer
                                 THEN prev.dealer_price END,
        'dealer_price', CASE WHEN v_dealer
                             THEN pp.dealer_price END,
        'old_retailer_price', prev.retailer_price,
        'retailer_price', pp.retailer_price,
        'old_retail_price', prev.retail_price,
        'retail_price', pp.retail_price,
        'min_price', pp.min_price,
        'effective_from', pp.effective_from,
        'reason', pp.reason, 'source', pp.source,
        'created_by_name', pr.full_name,
        'created_at', pp.created_at,
        'protection_claim_id', pc.id,
        'protection_status', pc.status) AS r
      FROM public.product_prices pp
      JOIN public.products p ON p.id = pp.product_id
      LEFT JOIN public.profiles pr ON pr.id = pp.created_by
      LEFT JOIN public.price_protection_claims pc
        ON pc.price_change_id = pp.id
      LEFT JOIN LATERAL (
        SELECT * FROM public.product_prices x
         WHERE x.product_id = pp.product_id
           AND (x.effective_from, x.created_at)
               < (pp.effective_from, pp.created_at)
         ORDER BY x.effective_from DESC, x.created_at DESC
         LIMIT 1) prev ON true
      WHERE pp.effective_from BETWEEN _from AND _to
    ) s), '[]'::jsonb);
END $$;
REVOKE ALL ON FUNCTION public.price_change_register(date, date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.price_change_register(date, date)
  TO authenticated;

-- Alerts: changes effective today, upcoming future prices,
-- products with no price in force, pending protection claims.
-- Dealer-price figures only for the dealer audience.
CREATE OR REPLACE FUNCTION public.price_alerts()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_today date := public.price_today();
  v_dealer boolean := public.price_can_see_dealer(auth.uid());
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.user_roles WHERE user_id = auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed to view price alerts'
      USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object(
    'today', v_today,
    'can_see_dealer', v_dealer,
    'effective_today', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'price_id', pp.id, 'brand', p.brand, 'model', p.model,
        'variant', p.variant,
        'dealer_price', CASE WHEN v_dealer
                             THEN pp.dealer_price END,
        'retailer_price', pp.retailer_price,
        'retail_price', pp.retail_price)
        ORDER BY p.brand, p.model)
      FROM public.product_prices pp
      JOIN public.products p ON p.id = pp.product_id
      WHERE pp.effective_from = v_today), '[]'::jsonb),
    'upcoming', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'price_id', pp.id, 'brand', p.brand, 'model', p.model,
        'variant', p.variant, 'effective_from', pp.effective_from,
        'dealer_price', CASE WHEN v_dealer
                             THEN pp.dealer_price END,
        'retailer_price', pp.retailer_price,
        'retail_price', pp.retail_price)
        ORDER BY pp.effective_from, p.brand, p.model)
      FROM public.product_prices pp
      JOIN public.products p ON p.id = pp.product_id
      WHERE pp.effective_from > v_today), '[]'::jsonb),
    'without_price', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'product_id', p.id, 'brand', p.brand, 'model', p.model,
        'variant', p.variant, 'kind', p.kind)
        ORDER BY p.brand, p.model)
      FROM public.products p
      WHERE NOT EXISTS (
        SELECT 1 FROM public.product_prices pp
         WHERE pp.product_id = p.id
           AND pp.effective_from <= v_today)), '[]'::jsonb),
    'protection_pending', CASE WHEN v_dealer THEN coalesce((
      SELECT jsonb_build_object('count', count(*),
        'amount', coalesce(sum(claim_amount), 0))
      FROM public.price_protection_claims
      WHERE status = 'draft'), '{}'::jsonb) END,
    'protection_receivable', CASE WHEN v_dealer THEN coalesce((
      SELECT jsonb_build_object('count', count(*),
        'amount', coalesce(sum(a.amount
          - coalesce(a.settled_amount, 0)), 0))
      FROM public.price_protection_claims pc
      JOIN public.policy_accruals a ON a.id = pc.policy_accrual_id
      WHERE pc.status = 'approved'
        AND a.status NOT IN ('reversed','rejected','settled',
                             'received')), '{}'::jsonb) END);
END $$;
REVOKE ALL ON FUNCTION public.price_alerts() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.price_alerts() TO authenticated;

-- Stock valuation at dealer price (dealer audience only).
CREATE OR REPLACE FUNCTION public.stock_valuation_at_dealer_price()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF NOT public.price_can_see_dealer(auth.uid()) THEN
    RAISE EXCEPTION
      'Only dealer-price roles can see stock valuation at dealer price'
      USING ERRCODE = '42501';
  END IF;
  RETURN coalesce((
    SELECT jsonb_agg(r ORDER BY r->>'brand')
    FROM (
      SELECT jsonb_build_object(
        'brand', p.brand,
        'imei_qty', count(ii.id),
        'imei_value', coalesce(sum(pp.dealer_price), 0),
        'accessory_qty', coalesce(acc.qty, 0),
        'accessory_value', coalesce(acc.value, 0),
        'total_value', coalesce(sum(pp.dealer_price), 0)
          + coalesce(acc.value, 0)) AS r
      FROM public.products p
      LEFT JOIN public.inventory_items ii
        ON ii.product_id = p.id AND ii.status = 'in_stock'
      LEFT JOIN LATERAL (
        SELECT * FROM public.product_prices x
         WHERE x.product_id = p.id
           AND x.effective_from <= public.price_today()
         ORDER BY x.effective_from DESC, x.created_at DESC
         LIMIT 1) pp ON true
      LEFT JOIN (
        SELECT pr.brand,
               sum(s.qty_on_hand) AS qty,
               sum(s.qty_on_hand * coalesce(px.dealer_price, 0))
                 AS value
          FROM public.accessory_stock s
          JOIN public.products pr ON pr.id = s.product_id
          LEFT JOIN LATERAL (
            SELECT * FROM public.product_prices x
             WHERE x.product_id = pr.id
               AND x.effective_from <= public.price_today()
             ORDER BY x.effective_from DESC, x.created_at DESC
             LIMIT 1) px ON true
         GROUP BY pr.brand) acc ON acc.brand = p.brand
      GROUP BY p.brand, acc.qty, acc.value
    ) s), '[]'::jsonb);
END $$;
REVOKE ALL ON FUNCTION public.stock_valuation_at_dealer_price()
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.stock_valuation_at_dealer_price()
  TO authenticated;

-- ------------------------------------------------------------ write RPCs
-- Internal insert shared by set/import. Syncs the catalogue
-- columns (products.purchase_price / sale_price) when the new
-- row is the one in force today, so every existing screen that
-- reads the catalogue stays consistent. A future-dated row does
-- not touch the catalogue until it takes effect (price RPCs
-- always compute the effective row, so POS/retailer defaults
-- are still correct on the day).
CREATE OR REPLACE FUNCTION public.price_insert_row(
  _product uuid, _dealer numeric, _retailer numeric,
  _retail numeric, _min numeric, _effective date,
  _reason text, _source text)
RETURNS public.product_prices
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  r public.product_prices%ROWTYPE;
  cur public.product_prices%ROWTYPE;
BEGIN
  INSERT INTO public.product_prices (
    product_id, dealer_price, retailer_price, retail_price,
    min_price, effective_from, reason, source, created_by)
  VALUES (_product, coalesce(_dealer, 0), coalesce(_retailer, 0),
    coalesce(_retail, 0), _min,
    coalesce(_effective, public.price_today()),
    nullif(trim(coalesce(_reason, '')), ''), _source, auth.uid())
  RETURNING * INTO r;
  cur := public.price_effective_row(_product, public.price_today());
  IF cur.id = r.id THEN
    UPDATE public.products
       SET purchase_price = r.dealer_price,
           sale_price = r.retail_price
     WHERE id = _product;
  END IF;
  RETURN r;
END $$;
REVOKE ALL ON FUNCTION public.price_insert_row(
  uuid, numeric, numeric, numeric, numeric, date, text, text)
  FROM PUBLIC, anon, authenticated;

-- Stock-on-hand protection figures for one price change.
CREATE OR REPLACE FUNCTION public.price_protection_figures(
  _price_change uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  pp public.product_prices%ROWTYPE;
  prev public.product_prices%ROWTYPE;
  p public.products%ROWTYPE;
  v_imei integer; v_acc integer;
  v_dealer_drop numeric; v_retailer_drop numeric;
BEGIN
  SELECT * INTO pp FROM public.product_prices
   WHERE id = _price_change;
  IF NOT FOUND THEN RAISE EXCEPTION 'Price change not found'; END IF;
  SELECT * INTO p FROM public.products WHERE id = pp.product_id;
  SELECT * INTO prev FROM public.product_prices x
   WHERE x.product_id = pp.product_id
     AND (x.effective_from, x.created_at)
         < (pp.effective_from, pp.created_at)
   ORDER BY x.effective_from DESC, x.created_at DESC LIMIT 1;
  v_dealer_drop := greatest(
    coalesce(prev.dealer_price, pp.dealer_price)
      - pp.dealer_price, 0);
  v_retailer_drop := greatest(
    coalesce(prev.retailer_price, pp.retailer_price)
      - pp.retailer_price, 0);
  SELECT count(*) INTO v_imei FROM public.inventory_items
   WHERE product_id = pp.product_id AND status = 'in_stock';
  SELECT coalesce(sum(qty_on_hand), 0) INTO v_acc
    FROM public.accessory_stock WHERE product_id = pp.product_id;
  RETURN jsonb_build_object(
    'price_change_id', pp.id, 'product_id', pp.product_id,
    'brand', p.brand, 'model', p.model, 'variant', p.variant,
    'kind', p.kind, 'effective_from', pp.effective_from,
    'old_dealer_price', prev.dealer_price,
    'new_dealer_price', pp.dealer_price,
    'dealer_drop', v_dealer_drop,
    'old_retailer_price', prev.retailer_price,
    'new_retailer_price', pp.retailer_price,
    'retailer_drop', v_retailer_drop,
    'imei_qty', v_imei, 'accessory_qty', v_acc,
    'total_qty', v_imei + v_acc,
    'claim_amount', v_dealer_drop * (v_imei + v_acc),
    'retailer_exposure', v_retailer_drop * (v_imei + v_acc),
    'claim_exists', EXISTS (
      SELECT 1 FROM public.price_protection_claims
       WHERE price_change_id = pp.id));
END $$;
REVOKE ALL ON FUNCTION public.price_protection_figures(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.price_protection_preview(
  _price_change uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF NOT public.price_can_see_dealer(auth.uid()) THEN
    RAISE EXCEPTION
      'Only dealer-price roles can preview price protection'
      USING ERRCODE = '42501';
  END IF;
  RETURN public.price_protection_figures(_price_change);
END $$;
REVOKE ALL ON FUNCTION public.price_protection_preview(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.price_protection_preview(uuid)
  TO authenticated;

-- Set one product's price (Super Admin / Dealer Admin only).
CREATE OR REPLACE FUNCTION public.set_product_price(
  _product uuid, _dealer numeric, _retailer numeric,
  _retail numeric, _min numeric, _effective_from date,
  _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  p public.products%ROWTYPE;
  prev public.product_prices%ROWTYPE;
  r public.product_prices%ROWTYPE;
BEGIN
  IF NOT public.price_can_manage(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can change prices'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO p FROM public.products WHERE id = _product;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  IF coalesce(_dealer, 0) < 0 OR coalesce(_retailer, 0) < 0
     OR coalesce(_retail, 0) < 0 OR coalesce(_min, 0) < 0 THEN
    RAISE EXCEPTION 'Prices cannot be negative';
  END IF;
  IF coalesce(_dealer, 0) = 0 AND coalesce(_retailer, 0) = 0
     AND coalesce(_retail, 0) = 0 THEN
    RAISE EXCEPTION 'Enter at least one price above zero';
  END IF;
  IF _min IS NOT NULL AND _retail IS NOT NULL
     AND _retail > 0 AND _min > _retail THEN
    RAISE EXCEPTION
      'Minimum selling price cannot be above the retail price';
  END IF;
  prev := public.price_effective_row(
    _product, coalesce(_effective_from, public.price_today()));
  r := public.price_insert_row(_product, _dealer, _retailer,
    _retail, _min, _effective_from, _reason, 'manual');
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'set_product_price', jsonb_build_object(
    'product_id', _product, 'brand', p.brand, 'model', p.model,
    'variant', p.variant, 'price_id', r.id,
    'old_dealer_price', prev.dealer_price,
    'dealer_price', r.dealer_price,
    'old_retailer_price', prev.retailer_price,
    'retailer_price', r.retailer_price,
    'old_retail_price', prev.retail_price,
    'retail_price', r.retail_price, 'min_price', r.min_price,
    'effective_from', r.effective_from, 'reason', _reason));
  RETURN jsonb_build_object('price_id', r.id,
    'product_id', _product, 'effective_from', r.effective_from,
    'protection', public.price_protection_figures(r.id));
END $$;
REVOKE ALL ON FUNCTION public.set_product_price(
  uuid, numeric, numeric, numeric, numeric, date, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_product_price(
  uuid, numeric, numeric, numeric, numeric, date, text)
  TO authenticated;

-- Bulk import (Excel/CSV/paste parsed in the UI into rows).
-- Dry-run = preview + validation only, nothing written.
-- Rows: [{brand, model, variant, dealer_price, retailer_price,
--         retail_price, min_price}]
-- Duplicate product rows in one file are a conflict error.
CREATE OR REPLACE FUNCTION public.bulk_import_prices(
  _rows jsonb, _effective_from date, _reason text,
  _dry_run boolean DEFAULT true)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_effective date := coalesce(_effective_from,
                               public.price_today());
  v_results jsonb := '[]'::jsonb;
  v_errors integer := 0;
  v_ok integer := 0;
  v_applied integer := 0;
  rec record;
  p public.products%ROWTYPE;
  prev public.product_prices%ROWTYPE;
  r public.product_prices%ROWTYPE;
  v_err text;
  v_seen text[] := ARRAY[]::text[];
  v_key text;
BEGIN
  IF NOT public.price_can_manage(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can import prices'
      USING ERRCODE = '42501';
  END IF;
  IF _rows IS NULL OR jsonb_typeof(_rows) <> 'array'
     OR jsonb_array_length(_rows) = 0 THEN
    RAISE EXCEPTION 'No price rows to import';
  END IF;
  IF jsonb_array_length(_rows) > 2000 THEN
    RAISE EXCEPTION 'Import at most 2000 rows at a time';
  END IF;
  FOR rec IN
    SELECT (elem->>'brand') AS brand, (elem->>'model') AS model,
           (elem->>'variant') AS variant,
           nullif(elem->>'dealer_price', '')::numeric AS dealer,
           nullif(elem->>'retailer_price', '')::numeric
             AS retailer,
           nullif(elem->>'retail_price', '')::numeric AS retail,
           nullif(elem->>'min_price', '')::numeric AS min_price,
           ordinality AS n
      FROM jsonb_array_elements(_rows) WITH ORDINALITY AS t(elem, ordinality)
  LOOP
    v_err := NULL; p := NULL;
    v_key := lower(trim(coalesce(rec.brand, ''))) || '|'
      || lower(trim(coalesce(rec.model, ''))) || '|'
      || lower(trim(coalesce(rec.variant, '')));
    IF trim(coalesce(rec.brand, '')) = ''
       OR trim(coalesce(rec.model, '')) = '' THEN
      v_err := 'Brand and model are required';
    ELSIF v_key = ANY (v_seen) THEN
      v_err := 'Duplicate row for this product in the file';
    ELSIF coalesce(rec.dealer, 0) < 0
       OR coalesce(rec.retailer, 0) < 0
       OR coalesce(rec.retail, 0) < 0
       OR coalesce(rec.min_price, 0) < 0 THEN
      v_err := 'Prices cannot be negative';
    ELSIF coalesce(rec.dealer, 0) = 0
      AND coalesce(rec.retailer, 0) = 0
      AND coalesce(rec.retail, 0) = 0 THEN
      v_err := 'Enter at least one price above zero';
    ELSE
      SELECT * INTO p FROM public.products
       WHERE lower(trim(brand)) = lower(trim(rec.brand))
         AND lower(trim(model)) = lower(trim(rec.model))
         AND lower(trim(coalesce(variant, '')))
             = lower(trim(coalesce(rec.variant, '')))
       ORDER BY created_at LIMIT 1;
      IF p.id IS NULL THEN
        v_err := 'Product not found — add the product first';
      END IF;
    END IF;
    v_seen := v_seen || v_key;
    IF v_err IS NOT NULL THEN
      v_errors := v_errors + 1;
      v_results := v_results || jsonb_build_object(
        'row', rec.n, 'brand', rec.brand, 'model', rec.model,
        'variant', rec.variant, 'ok', false, 'error', v_err);
    ELSE
      v_ok := v_ok + 1;
      prev := public.price_effective_row(p.id, v_effective);
      IF NOT coalesce(_dry_run, true) THEN
        r := public.price_insert_row(p.id, rec.dealer,
          rec.retailer, rec.retail, rec.min_price, v_effective,
          _reason, 'import');
        v_applied := v_applied + 1;
      END IF;
      v_results := v_results || jsonb_build_object(
        'row', rec.n, 'brand', p.brand, 'model', p.model,
        'variant', p.variant, 'product_id', p.id, 'ok', true,
        'old_dealer_price', prev.dealer_price,
        'dealer_price', rec.dealer,
        'old_retailer_price', prev.retailer_price,
        'retailer_price', rec.retailer,
        'old_retail_price', prev.retail_price,
        'retail_price', rec.retail, 'min_price', rec.min_price,
        'dealer_drop', greatest(
          coalesce(prev.dealer_price, rec.dealer)
            - coalesce(rec.dealer, 0), 0));
    END IF;
  END LOOP;
  IF NOT coalesce(_dry_run, true) THEN
    IF v_errors > 0 THEN
      RAISE EXCEPTION
        'Import stopped: % row(s) have errors — fix and preview again',
        v_errors;
    END IF;
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'bulk_import_prices', jsonb_build_object(
      'rows', jsonb_array_length(_rows), 'applied', v_applied,
      'effective_from', v_effective, 'reason', _reason));
  END IF;
  RETURN jsonb_build_object('dry_run', coalesce(_dry_run, true),
    'effective_from', v_effective, 'ok', v_ok,
    'errors', v_errors, 'applied', v_applied,
    'results', v_results);
END $$;
REVOKE ALL ON FUNCTION public.bulk_import_prices(
  jsonb, date, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_import_prices(
  jsonb, date, text, boolean) TO authenticated;

-- ------------------------------------------------- price protection
CREATE OR REPLACE FUNCTION public.create_price_protection_claim(
  _price_change uuid, _supplier uuid DEFAULT NULL,
  _note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  f jsonb := public.price_protection_figures(_price_change);
  v_claim uuid; v_no text;
BEGIN
  IF NOT public.price_can_manage(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can create price protection claims'
      USING ERRCODE = '42501';
  END IF;
  IF (f->>'dealer_drop')::numeric <= 0 THEN
    RAISE EXCEPTION
      'No dealer price drop on this change — nothing to claim';
  END IF;
  IF (f->>'total_qty')::integer <= 0 THEN
    RAISE EXCEPTION 'No stock on hand for this model';
  END IF;
  IF (f->>'claim_exists')::boolean THEN
    RAISE EXCEPTION
      'A price protection claim already exists for this price change';
  END IF;
  INSERT INTO public.price_protection_claims (
    price_change_id, product_id, brand, supplier_id,
    old_dealer_price, new_dealer_price, dealer_drop,
    old_retailer_price, new_retailer_price, retailer_drop,
    retailer_exposure, imei_qty, accessory_qty, total_qty,
    claim_amount, note, created_by)
  VALUES (_price_change, (f->>'product_id')::uuid, f->>'brand',
    _supplier, (f->>'old_dealer_price')::numeric,
    (f->>'new_dealer_price')::numeric,
    (f->>'dealer_drop')::numeric,
    nullif(f->>'old_retailer_price', '')::numeric,
    nullif(f->>'new_retailer_price', '')::numeric,
    (f->>'retailer_drop')::numeric,
    (f->>'retailer_exposure')::numeric,
    (f->>'imei_qty')::integer, (f->>'accessory_qty')::integer,
    (f->>'total_qty')::integer, (f->>'claim_amount')::numeric,
    nullif(trim(coalesce(_note, '')), ''), auth.uid())
  RETURNING id, claim_no INTO v_claim, v_no;
  -- Per-branch stock lines (the proof behind the total).
  INSERT INTO public.price_protection_lines (
    claim_id, branch_id, imei_qty, accessory_qty, qty, amount)
  SELECT v_claim, branch_id, imei_qty, accessory_qty,
         imei_qty + accessory_qty,
         (imei_qty + accessory_qty)
           * (f->>'dealer_drop')::numeric
    FROM (
      SELECT coalesce(ii.branch_id, acc.branch_id) AS branch_id,
             coalesce(ii.qty, 0) AS imei_qty,
             coalesce(acc.qty, 0) AS accessory_qty
        FROM (
          SELECT branch_id, count(*)::integer AS qty
            FROM public.inventory_items
           WHERE product_id = (f->>'product_id')::uuid
             AND status = 'in_stock' GROUP BY branch_id) ii
        FULL JOIN (
          SELECT branch_id, sum(qty_on_hand)::integer AS qty
            FROM public.accessory_stock
           WHERE product_id = (f->>'product_id')::uuid
           GROUP BY branch_id) acc
          ON acc.branch_id = ii.branch_id) s
   WHERE imei_qty + accessory_qty > 0;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'create_price_protection_claim',
    jsonb_build_object('claim', v_claim, 'claim_no', v_no,
      'brand', f->>'brand', 'model', f->>'model',
      'dealer_drop', f->'dealer_drop',
      'total_qty', f->'total_qty',
      'claim_amount', f->'claim_amount'));
  RETURN jsonb_build_object('id', v_claim, 'claim_no', v_no,
    'claim_amount', (f->>'claim_amount')::numeric,
    'total_qty', (f->>'total_qty')::integer, 'status', 'draft');
END $$;
REVOKE ALL ON FUNCTION public.create_price_protection_claim(
  uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_price_protection_claim(
  uuid, uuid, text) TO authenticated;

-- Approval books the receivable into the policy module: a
-- price_drop policy (inactive, so it never auto-accrues on
-- sales) + one dealer_house accrual funded by the brand. From
-- there the existing lifecycle carries it: policy claim ->
-- bank receipt -> Super Admin income recognition (0102/0103).
CREATE OR REPLACE FUNCTION public.approve_price_protection_claim(
  _claim uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  c public.price_protection_claims%ROWTYPE;
  v_policy uuid; v_accrual uuid; v_branch uuid;
BEGIN
  IF NOT public.price_can_manage(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can approve price protection claims'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO c FROM public.price_protection_claims
   WHERE id = _claim FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Claim not found'; END IF;
  IF c.status <> 'draft' THEN
    RAISE EXCEPTION 'This claim is already %', c.status;
  END IF;
  SELECT id INTO v_branch FROM public.branches
   WHERE is_dealer_house ORDER BY created_at LIMIT 1;
  IF v_branch IS NULL THEN
    SELECT branch_id INTO v_branch
      FROM public.price_protection_lines
     WHERE claim_id = _claim AND branch_id IS NOT NULL
     ORDER BY qty DESC LIMIT 1;
  END IF;
  IF v_branch IS NULL THEN
    RAISE EXCEPTION 'No dealer house branch found for the accrual';
  END IF;
  SELECT id INTO v_policy FROM public.policy_master
   WHERE policy_type = 'price_drop'
     AND lower(trim(brand)) = lower(trim(c.brand))
     AND name = 'Price protection'
   ORDER BY created_at LIMIT 1;
  IF v_policy IS NULL THEN
    INSERT INTO public.policy_master (
      name, brand, policy_type, beneficiary, funder, active,
      sale_types, note, created_by)
    VALUES ('Price protection', c.brand, 'price_drop',
      'dealer_house', 'brand', false, ARRAY['none'],
      'Auto-created by Price List 360 (0114) for price-drop '
      || 'protection claims. Inactive: never accrues on sales.',
      auth.uid())
    RETURNING id INTO v_policy;
  END IF;
  INSERT INTO public.policy_accruals (
    policy_id, branch_id, brand, beneficiary, funder, amount,
    sale_date, note, created_by)
  VALUES (v_policy, v_branch, c.brand, 'dealer_house', 'brand',
    c.claim_amount, public.price_today(),
    'Price protection ' || c.claim_no || ': dealer price drop '
    || c.dealer_drop || ' x ' || c.total_qty || ' pcs stock',
    auth.uid())
  RETURNING id INTO v_accrual;
  UPDATE public.price_protection_claims
     SET status = 'approved', policy_accrual_id = v_accrual,
         approved_by = auth.uid(), approved_at = now(),
         updated_at = now()
   WHERE id = _claim;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'approve_price_protection_claim',
    jsonb_build_object('claim', _claim, 'claim_no', c.claim_no,
      'claim_amount', c.claim_amount, 'accrual', v_accrual));
  RETURN jsonb_build_object('id', _claim, 'status', 'approved',
    'policy_accrual_id', v_accrual,
    'claim_amount', c.claim_amount);
END $$;
REVOKE ALL ON FUNCTION public.approve_price_protection_claim(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_price_protection_claim(uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.reject_price_protection_claim(
  _claim uuid, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE c public.price_protection_claims%ROWTYPE;
BEGIN
  IF NOT public.price_can_manage(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can reject price protection claims'
      USING ERRCODE = '42501';
  END IF;
  IF trim(coalesce(_reason, '')) = '' THEN
    RAISE EXCEPTION 'Give a reason for rejecting this claim';
  END IF;
  SELECT * INTO c FROM public.price_protection_claims
   WHERE id = _claim FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Claim not found'; END IF;
  IF c.status <> 'draft' THEN
    RAISE EXCEPTION
      'Only a draft claim can be rejected (this one is %)', c.status;
  END IF;
  UPDATE public.price_protection_claims
     SET status = 'rejected', reject_reason = trim(_reason),
         updated_at = now()
   WHERE id = _claim;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'reject_price_protection_claim',
    jsonb_build_object('claim', _claim, 'claim_no', c.claim_no,
      'reason', trim(_reason)));
  RETURN jsonb_build_object('id', _claim, 'status', 'rejected');
END $$;
REVOKE ALL ON FUNCTION public.reject_price_protection_claim(
  uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reject_price_protection_claim(
  uuid, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.list_price_protection_claims()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF NOT public.price_can_see_dealer(auth.uid()) THEN
    RAISE EXCEPTION
      'Only dealer-price roles can see price protection claims'
      USING ERRCODE = '42501';
  END IF;
  RETURN coalesce((
    SELECT jsonb_agg(r ORDER BY r->>'created_at' DESC)
    FROM (
      SELECT jsonb_build_object(
        'id', c.id, 'claim_no', c.claim_no, 'brand', c.brand,
        'model', p.model, 'variant', p.variant,
        'supplier_id', c.supplier_id, 'supplier_name', s.name,
        'old_dealer_price', c.old_dealer_price,
        'new_dealer_price', c.new_dealer_price,
        'dealer_drop', c.dealer_drop,
        'retailer_drop', c.retailer_drop,
        'retailer_exposure', c.retailer_exposure,
        'imei_qty', c.imei_qty, 'accessory_qty', c.accessory_qty,
        'total_qty', c.total_qty, 'claim_amount', c.claim_amount,
        'status', c.status, 'note', c.note,
        'reject_reason', c.reject_reason,
        'policy_accrual_id', c.policy_accrual_id,
        'accrual_status', a.status,
        'accrual_settled', a.settled_amount,
        'policy_claim_id', a.claim_id,
        'policy_claim_no', pc.claim_no,
        'policy_claim_status', pc.status,
        'income_recognized_at', a.income_recognized_at,
        'created_at', c.created_at,
        'lines', coalesce((
          SELECT jsonb_agg(jsonb_build_object(
            'branch_id', l.branch_id, 'branch_name', b.name,
            'imei_qty', l.imei_qty,
            'accessory_qty', l.accessory_qty, 'qty', l.qty,
            'amount', l.amount) ORDER BY b.name)
          FROM public.price_protection_lines l
          LEFT JOIN public.branches b ON b.id = l.branch_id
          WHERE l.claim_id = c.id), '[]'::jsonb)) AS r
      FROM public.price_protection_claims c
      JOIN public.products p ON p.id = c.product_id
      LEFT JOIN public.suppliers s ON s.id = c.supplier_id
      LEFT JOIN public.policy_accruals a
        ON a.id = c.policy_accrual_id
      LEFT JOIN public.policy_claims pc ON pc.id = a.claim_id
    ) s), '[]'::jsonb);
END $$;
REVOKE ALL ON FUNCTION public.list_price_protection_claims()
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_price_protection_claims()
  TO authenticated;

-- ------------------------------------------------- sale integration
-- Minimum-price + override check shared by the sale wrappers.
-- _kind: 'retailer' compares against retailer price, 'retail'
-- against retail price. Below minimum without a reason is
-- rejected server-side; overrides are audit-logged by the
-- wrapper after the sale exists.
CREATE OR REPLACE FUNCTION public.price_check_sale_items(
  _items jsonb, _reason text, _kind text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  rec record;
  pp public.product_prices%ROWTYPE;
  v_list numeric;
  v_overrides jsonb := '[]'::jsonb;
BEGIN
  IF _items IS NULL OR jsonb_typeof(_items) <> 'array' THEN
    RETURN '[]'::jsonb;
  END IF;
  FOR rec IN
    SELECT (elem->>'item_id')::uuid AS item_id,
           nullif(elem->>'price', '')::numeric AS price
      FROM jsonb_array_elements(_items) AS elem
     WHERE nullif(elem->>'item_id', '') IS NOT NULL
  LOOP
    SELECT pr.* INTO pp
      FROM public.inventory_items ii
      JOIN LATERAL (
        SELECT * FROM public.product_prices x
         WHERE x.product_id = ii.product_id
           AND x.effective_from <= public.price_today()
         ORDER BY x.effective_from DESC, x.created_at DESC
         LIMIT 1) pr ON true
     WHERE ii.id = rec.item_id;
    IF pp.id IS NULL THEN CONTINUE; END IF;
    v_list := CASE WHEN _kind = 'retailer'
                   THEN pp.retailer_price ELSE pp.retail_price END;
    IF pp.min_price IS NOT NULL AND pp.min_price > 0
       AND coalesce(rec.price, 0) < pp.min_price
       AND trim(coalesce(_reason, '')) = '' THEN
      RAISE EXCEPTION
        'Below minimum selling price (%): give an override reason',
        pp.min_price;
    END IF;
    IF v_list > 0 AND coalesce(rec.price, 0) <> v_list THEN
      v_overrides := v_overrides || jsonb_build_object(
        'item_id', rec.item_id, 'product_id', pp.product_id,
        'list_price', v_list, 'sold_price', rec.price,
        'min_price', pp.min_price,
        'below_minimum', pp.min_price IS NOT NULL
          AND coalesce(rec.price, 0) < pp.min_price);
    END IF;
  END LOOP;
  RETURN v_overrides;
END $$;
REVOKE ALL ON FUNCTION public.price_check_sale_items(
  jsonb, text, text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.price_audit_overrides(
  _sale uuid, _overrides jsonb, _kind text, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF _overrides IS NOT NULL
     AND jsonb_array_length(_overrides) > 0 THEN
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'price_override', jsonb_build_object(
      'sale_id', _sale, 'kind', _kind, 'reason', _reason,
      'lines', _overrides));
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.price_audit_overrides(
  uuid, jsonb, text, text) FROM PUBLIC, anon, authenticated;

-- Wrap create_sale (POS cash / installment / due / offline
-- replay all pass through it) and create_retailer_credit_sale.
-- Rename-once guards keep the migration idempotent.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'create_sale_0114_inner') THEN
    ALTER FUNCTION public.create_sale(
      uuid, uuid, jsonb, numeric, numeric, text, text, integer,
      text) RENAME TO create_sale_0114_inner;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'create_retailer_credit_sale_0114_inner')
  THEN
    ALTER FUNCTION public.create_retailer_credit_sale(
      uuid, jsonb, numeric, text, text, text)
      RENAME TO create_retailer_credit_sale_0114_inner;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.create_sale_0114_inner(
  uuid, uuid, jsonb, numeric, numeric, text, text, integer, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION
  public.create_retailer_credit_sale_0114_inner(
  uuid, jsonb, numeric, text, text, text)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.create_sale(
  _branch uuid, _customer uuid, _items jsonb, _discount numeric,
  _paid numeric, _method text, _sale_type text, _months integer,
  _discount_reason text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_overrides jsonb; v_sale uuid;
BEGIN
  v_overrides := public.price_check_sale_items(
    _items, _discount_reason, 'retail');
  v_sale := public.create_sale_0114_inner(_branch, _customer,
    _items, _discount, _paid, _method, _sale_type, _months,
    _discount_reason);
  PERFORM public.price_audit_overrides(
    v_sale, v_overrides, 'retail', _discount_reason);
  RETURN v_sale;
END $$;
REVOKE ALL ON FUNCTION public.create_sale(
  uuid, uuid, jsonb, numeric, numeric, text, text, integer, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_sale(
  uuid, uuid, jsonb, numeric, numeric, text, text, integer, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.create_retailer_credit_sale(
  _assignment uuid, _items jsonb, _paid numeric, _method text,
  _override_reason text, _note text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_overrides jsonb; v jsonb;
BEGIN
  v_overrides := public.price_check_sale_items(
    _items, _override_reason, 'retailer');
  v := public.create_retailer_credit_sale_0114_inner(
    _assignment, _items, _paid, _method, _override_reason, _note);
  PERFORM public.price_audit_overrides(
    (v->>'sale_id')::uuid, v_overrides, 'retailer',
    _override_reason);
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION public.create_retailer_credit_sale(
  uuid, jsonb, numeric, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_retailer_credit_sale(
  uuid, jsonb, numeric, text, text, text) TO authenticated;

-- ------------------------------------------------------------ seed
-- Initial price list from the current catalogue, effective
-- today (Dhaka). Retailer price starts = retail price (owner
-- sets real retailer prices in the Price List page). Historical
-- sales are untouched. Idempotent: only products with no price
-- row at all are seeded.
INSERT INTO public.product_prices (
  product_id, dealer_price, retailer_price, retail_price,
  min_price, effective_from, reason, source, created_by)
SELECT p.id, coalesce(p.purchase_price, 0),
       coalesce(p.sale_price, 0), coalesce(p.sale_price, 0),
       NULL, public.price_today(),
       'Initial price list seeded from current product prices '
       || '(0114). Retailer price starts equal to retail price.',
       'seed', NULL
  FROM public.products p
 WHERE NOT EXISTS (
   SELECT 1 FROM public.product_prices pp
    WHERE pp.product_id = p.id);

-- ------------------------------------------------- backup allowlist
-- 101 tables (98 + product_prices + price_protection_claims +
-- price_protection_lines). FK order: product_prices after
-- products; claims after product_prices/products/suppliers/
-- policy_accruals; lines after claims/branches.
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'customer_due_obligations', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'chat_conversation_members', 'chat_call_signals'] $$;

-- ------------------------------------------------------------ guard
DO $$
DECLARE v_count integer;
BEGIN
  SELECT count(*) INTO v_count
    FROM unnest(public.backup_v2_tables()) AS t;
  IF v_count <> 101 THEN
    RAISE EXCEPTION '0114 NOT APPLIED: backup tables % <> 101',
      v_count;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('get_price_list', 'set_product_price',
          'bulk_import_prices', 'create_price_protection_claim',
          'approve_price_protection_claim', 'price_alerts',
          'create_sale_0114_inner',
          'create_retailer_credit_sale_0114_inner')
      GROUP BY n.nspname HAVING count(*) = 8) THEN
    RAISE EXCEPTION '0114 NOT APPLIED: missing 0114 RPCs';
  END IF;
  IF has_function_privilege('anon',
       'public.set_product_price(uuid,numeric,numeric,numeric,numeric,date,text)',
       'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.create_sale_0114_inner(uuid,uuid,jsonb,numeric,numeric,text,text,integer,text)',
       'EXECUTE') THEN
    RAISE EXCEPTION '0114 NOT APPLIED: privileges wrong';
  END IF;
  RAISE NOTICE '0114 guard: price list 360 present, backup 101 tables';
END $$;
