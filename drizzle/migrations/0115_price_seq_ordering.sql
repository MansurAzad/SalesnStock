-- 0115 — price row ordering fix (found by live rollback E2E
-- 2026-12-27): rows created in one transaction share created_at
-- (now() is the transaction timestamp), so ordering/tie-breaking
-- by created_at could not find the previous price row for a
-- same-day second change — a price drop then showed no old
-- price and no protection claim. A monotonic seq column now
-- breaks ties everywhere. Additive; Accounts untouched.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

CREATE SEQUENCE IF NOT EXISTS public.product_prices_seq;
ALTER TABLE public.product_prices
  ADD COLUMN IF NOT EXISTS seq bigint
    DEFAULT nextval('public.product_prices_seq');
UPDATE public.product_prices
   SET seq = nextval('public.product_prices_seq')
 WHERE seq IS NULL;
SELECT setval('public.product_prices_seq',
  coalesce((SELECT max(seq) FROM public.product_prices), 1));
CREATE INDEX IF NOT EXISTS idx_product_prices_product_seq
  ON public.product_prices (product_id, effective_from DESC, seq DESC);

CREATE OR REPLACE FUNCTION public.price_effective_row(
  _product uuid, _on date)
RETURNS public.product_prices
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT pp.* FROM public.product_prices pp
   WHERE pp.product_id = _product
     AND pp.effective_from <= coalesce(_on, public.price_today())
   ORDER BY pp.effective_from DESC, pp.seq DESC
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
         ORDER BY x.effective_from DESC, x.seq DESC
         LIMIT 1) pp ON true
      WHERE _brand IS NULL OR trim(_brand) = ''
         OR lower(trim(p.brand)) = lower(trim(_brand))
    ) s;
  RETURN jsonb_build_object('on', v_on,
    'can_see_dealer', v_dealer,
    'can_manage', public.price_can_manage(auth.uid()),
    'rows', v_rows);
END $$;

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
      ORDER BY pp.effective_from DESC, pp.seq DESC)
    FROM public.product_prices pp
    LEFT JOIN public.profiles pr ON pr.id = pp.created_by
    WHERE pp.product_id = _product), '[]'::jsonb);
END $$;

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
           AND (x.effective_from, x.seq) < (pp.effective_from, pp.seq)
         ORDER BY x.effective_from DESC, x.seq DESC
         LIMIT 1) prev ON true
      WHERE pp.effective_from BETWEEN _from AND _to
    ) s), '[]'::jsonb);
END $$;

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
         ORDER BY x.effective_from DESC, x.seq DESC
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
             ORDER BY x.effective_from DESC, x.seq DESC
             LIMIT 1) px ON true
         GROUP BY pr.brand) acc ON acc.brand = p.brand
      GROUP BY p.brand, acc.qty, acc.value
    ) s), '[]'::jsonb);
END $$;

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
     AND (x.effective_from, x.seq) < (pp.effective_from, pp.seq)
   ORDER BY x.effective_from DESC, x.seq DESC LIMIT 1;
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
         ORDER BY x.effective_from DESC, x.seq DESC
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

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_schema='public' AND table_name='product_prices'
        AND column_name='seq') THEN
    RAISE EXCEPTION '0115 NOT APPLIED: seq column missing';
  END IF;
  RAISE NOTICE '0115 guard: price seq ordering present';
END $$;
