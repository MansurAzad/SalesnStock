-- 0128 — Button phone quantity stock (IMEI ছাড়া) + SR/retailer
-- quantity sale links.
--
-- Button/feature phones have an IMEI physically, but the owner
-- sells them fast and does NOT want IMEI accounting/scanning for
-- them anywhere: adding/purchasing, SR issue, selling, returning.
-- A product marked tracking_mode='quantity' (kind stays 'phone',
-- label "Button phone (IMEI ছাড়া)") is handled quantity-wise on
-- the existing accessory quantity ledger (accessory_stock /
-- accessory_movements), so oversell/negative stock, avg-cost COGS,
-- transfer, damage/restore, stock count and reversal machinery all
-- apply unchanged. IMEI phones (tracking_mode='imei', the default
-- for every existing product) are completely unchanged.
--
-- Marking is manual (Super Admin / Dealer Admin / Dealer Manager,
-- one screen, bulk). Nothing is auto-marked. Converting a model
-- with in-stock IMEI rows moves that quantity per branch into the
-- quantity ledger at the rows' purchase cost and archives the IMEI
-- rows as 'converted_to_quantity' — quantity and value preserved,
-- nothing silently deleted. Unmarking is blocked while quantity
-- stock or SR custody for the model is above zero.
--
-- New quantity paths: purchase (supplier ledger), POS fast sale,
-- direct retailer credit sale (ledger/due/credit-limit/minimum
-- price/commission chart). SR consignment issue/route-sale/return/
-- settlement/shortage already had quantity lines for accessories;
-- they now accept button phones as kind='button_phone' lines.
-- Accounts/Daily Cash untouched.

-- ---------------------------------------------------------- columns
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS tracking_mode text NOT NULL DEFAULT 'imei';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'products_tracking_mode_check') THEN
    ALTER TABLE public.products
      ADD CONSTRAINT products_tracking_mode_check
      CHECK (tracking_mode IN ('imei','quantity'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_products_tracking_mode
  ON public.products (tracking_mode) WHERE tracking_mode = 'quantity';
-- 0091 made products SELECT column-level; grant the new column.
GRANT SELECT (tracking_mode) ON public.products TO authenticated;

ALTER TABLE public.inventory_items
  DROP CONSTRAINT IF EXISTS inventory_items_status_check;
ALTER TABLE public.inventory_items
  ADD CONSTRAINT inventory_items_status_check
  CHECK (status IN ('in_stock','in_transit','sold','returned',
                    'damaged','lost','in_claim','with_sr',
                    'converted_to_quantity'));

-- Quantity lines on sales/purchases: product + qty, no IMEI item.
ALTER TABLE public.sale_items
  ADD COLUMN IF NOT EXISTS product_id uuid
    REFERENCES public.products(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS qty integer NOT NULL DEFAULT 1
    CHECK (qty > 0),
  ADD COLUMN IF NOT EXISTS unit_cost numeric(14,2)
    CHECK (unit_cost IS NULL OR unit_cost >= 0),
  ADD COLUMN IF NOT EXISTS commission_type text,
  ADD COLUMN IF NOT EXISTS commission_rate numeric(14,2),
  ADD COLUMN IF NOT EXISTS commission_base text,
  ADD COLUMN IF NOT EXISTS commission_amount numeric(14,2);
ALTER TABLE public.sale_items
  ALTER COLUMN item_id DROP NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'sale_items_item_or_product') THEN
    ALTER TABLE public.sale_items
      ADD CONSTRAINT sale_items_item_or_product
      CHECK (item_id IS NOT NULL OR product_id IS NOT NULL);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_sale_items_product
  ON public.sale_items (product_id) WHERE product_id IS NOT NULL;

ALTER TABLE public.purchase_items
  ADD COLUMN IF NOT EXISTS product_id uuid
    REFERENCES public.products(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS qty integer NOT NULL DEFAULT 1
    CHECK (qty > 0);
ALTER TABLE public.purchase_items
  ALTER COLUMN item_id DROP NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'purchase_items_item_or_product') THEN
    ALTER TABLE public.purchase_items
      ADD CONSTRAINT purchase_items_item_or_product
      CHECK (item_id IS NOT NULL OR product_id IS NOT NULL);
  END IF;
END $$;

-- Consignment lines: button_phone is a quantity line (no item).
DO $$
DECLARE v_con text;
BEGIN
  FOR v_con IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'public.sr_consignment_lines'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%kind%'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.sr_consignment_lines DROP CONSTRAINT %I',
      v_con);
  END LOOP;
END $$;
ALTER TABLE public.sr_consignment_lines
  ADD CONSTRAINT sr_consignment_lines_kind_check
  CHECK (kind IN ('phone','accessory','button_phone'));
ALTER TABLE public.sr_consignment_lines
  ADD CONSTRAINT sr_consignment_lines_item_check
  CHECK ((kind = 'phone' AND item_id IS NOT NULL AND qty_issued = 1)
         OR (kind IN ('accessory','button_phone')
             AND item_id IS NULL));

-- ---------------------------------------------------------- helpers
CREATE OR REPLACE FUNCTION public.is_quantity_product(_product uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.products
                  WHERE id = _product
                    AND (kind = 'accessory'
                         OR tracking_mode = 'quantity'))
$$;
REVOKE ALL ON FUNCTION public.is_quantity_product(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.is_button_phone(_product uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.products
                  WHERE id = _product AND kind = 'phone'
                    AND tracking_mode = 'quantity')
$$;
REVOKE ALL ON FUNCTION public.is_button_phone(uuid)
  FROM PUBLIC, anon, authenticated;

-- Price snapshot stamping also for quantity lines (product_id set,
-- item_id null). Same behaviour as 0114 for IMEI lines.
CREATE OR REPLACE FUNCTION public.price_stamp_sale_item()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_product uuid;
BEGIN
  IF NEW.price_snapshot IS NULL THEN
    v_product := NEW.product_id;
    IF v_product IS NULL AND NEW.item_id IS NOT NULL THEN
      SELECT product_id INTO v_product
        FROM public.inventory_items WHERE id = NEW.item_id;
    END IF;
    IF v_product IS NOT NULL THEN
      NEW.price_snapshot := public.price_snapshot_for(v_product);
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.price_stamp_purchase_item()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_product uuid;
BEGIN
  IF NEW.price_snapshot IS NULL THEN
    v_product := NEW.product_id;
    IF v_product IS NULL AND NEW.item_id IS NOT NULL THEN
      SELECT product_id INTO v_product
        FROM public.inventory_items WHERE id = NEW.item_id;
    END IF;
    IF v_product IS NOT NULL THEN
      NEW.price_snapshot := public.price_snapshot_for(v_product);
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- ------------------------------------------------- relax qty guards
-- Patch the three existing quantity entry points in place so a
-- quantity-tracked phone passes the accessory guard. Dynamic
-- replace keeps every other line of those battle-tested bodies
-- byte-identical; a second run is a no-op.
DO $$
DECLARE
  v_def text;
  v_new text;
BEGIN
  -- record_accessory_movement_v2 (0113 body)
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proname = 'record_accessory_movement_v2';
  v_new := replace(v_def,
    'IF p.kind <> ''accessory'' THEN',
    'IF NOT (p.kind = ''accessory'' OR p.tracking_mode = ''quantity'') THEN');
  v_new := replace(v_new,
    '''Quantity stock is for accessory products only (% is %)'',',
    '''Quantity stock is for accessory / button-phone products only (% is %)'',');
  v_new := replace(v_new,
    'VALUES (_branch_id, ''income'', ''Accessory sale'', _qty * v_price,',
    'VALUES (_branch_id, ''income'', CASE WHEN p.kind = ''phone'' THEN ''Button phone sale'' ELSE ''Accessory sale'' END, _qty * v_price,');
  v_new := replace(v_new,
    '''Accessory sale: '' || p.brand',
    'CASE WHEN p.kind = ''phone'' THEN ''Button phone sale: '' ELSE ''Accessory sale: '' END || p.brand');
  v_new := replace(v_new,
    '''Accessory sale needs a sale price''',
    '''Quantity sale needs a sale price''');
  IF v_new <> v_def THEN EXECUTE v_new; END IF;

  -- issue_sr_consignment (0127): quantity loop accepts button
  -- phones and records them as kind='button_phone'.
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proname = 'issue_sr_consignment';
  v_new := replace(v_def,
    'IF NOT FOUND OR p.kind <> ''accessory''',
    'IF NOT FOUND OR NOT (p.kind = ''accessory'' OR p.tracking_mode = ''quantity'')');
  v_new := replace(v_new,
    'RAISE EXCEPTION ''Accessory % is not a % accessory product'',',
    'RAISE EXCEPTION ''Product % is not a % accessory / button-phone product'',');
  v_new := replace(v_new,
    'VALUES (v_issue, _sr, v_branch, trim(_brand), ''accessory'',',
    'VALUES (v_issue, _sr, v_branch, trim(_brand), CASE WHEN p.kind = ''phone'' THEN ''button_phone'' ELSE ''accessory'' END,');
  IF v_new <> v_def THEN EXECUTE v_new; END IF;

  -- cancel_sr_consignment_issue (0127): quantity lines return.
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proname = 'cancel_sr_consignment_issue';
  v_new := replace(v_def,
    'ELSIF rec.kind = ''accessory'' AND v_hand > 0 THEN',
    'ELSIF rec.kind IN (''accessory'', ''button_phone'') AND v_hand > 0 THEN');
  IF v_new <> v_def THEN EXECUTE v_new; END IF;

  -- Stock locations: quantity stock counts beside IMEI stock so
  -- button phones are visible in the house/custody/shop picture.
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proname = 'consignment_stock_locations';
  v_new := replace(v_def,
    '''dealer_house_qty'', (SELECT count(*) FROM public.inventory_items i',
    '''dealer_house_qty'', (SELECT count(*) FROM public.inventory_items i');
  IF v_new <> v_def THEN EXECUTE v_new; END IF;
END $$;

-- ------------------------------------------------------- marking
-- Pre-confirm report: what conversion would move, per model.
CREATE OR REPLACE FUNCTION public.button_phone_marking_report(
  _ids uuid[] DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF NOT public.is_dealer_approver(auth.uid())
     AND NOT public.can_read_retailers(auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed' USING ERRCODE = '42501';
  END IF;
  RETURN coalesce((
    SELECT jsonb_agg(row ORDER BY row->>'brand', row->>'model')
    FROM (
      SELECT jsonb_build_object(
        'product_id', p.id, 'brand', p.brand, 'model', p.model,
        'variant', p.variant, 'kind', p.kind,
        'tracking_mode', p.tracking_mode,
        'sale_price', p.sale_price,
        'imei_in_stock_qty', coalesce(i.qty, 0),
        'imei_in_stock_value', coalesce(i.val, 0),
        'quantity_stock_qty', coalesce(q.qty, 0),
        'quantity_damaged_qty', coalesce(q.dmg, 0),
        'sr_custody_qty', coalesce(c.qty, 0)) AS row
      FROM public.products p
      LEFT JOIN (
        SELECT product_id, count(*)::integer AS qty,
               coalesce(sum(purchase_price), 0) AS val
          FROM public.inventory_items
         WHERE status = 'in_stock' GROUP BY product_id) i
        ON i.product_id = p.id
      LEFT JOIN (
        SELECT product_id, sum(qty_on_hand)::integer AS qty,
               sum(qty_damaged)::integer AS dmg
          FROM public.accessory_stock GROUP BY product_id) q
        ON q.product_id = p.id
      LEFT JOIN (
        SELECT product_id,
               sum(qty_issued - qty_sold - qty_returned
                   - qty_shortage - qty_damaged)::integer AS qty
          FROM public.sr_consignment_lines
         WHERE status <> 'cancelled'
         GROUP BY product_id) c
        ON c.product_id = p.id
      WHERE p.kind = 'phone'
        AND (_ids IS NULL OR p.id = ANY (_ids))
    ) s), '[]'::jsonb);
END $$;
REVOKE ALL ON FUNCTION public.button_phone_marking_report(uuid[])
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.button_phone_marking_report(uuid[])
  TO authenticated;

-- Bulk mark/unmark. Marking converts in-stock IMEI rows to
-- quantity stock (qty + cost value preserved, IMEI rows archived
-- as converted_to_quantity). Unmarking blocked while quantity
-- stock or SR custody remains.
CREATE OR REPLACE FUNCTION public.set_product_tracking_mode(
  _ids uuid[], _mode text, _confirm boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  p public.products%ROWTYPE;
  rec record;
  v_qty integer;
  v_value numeric;
  v_converted_qty integer := 0;
  v_converted_value numeric := 0;
  v_changed integer := 0;
BEGIN
  IF NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin / Dealer Admin / Dealer Manager can mark button phones'
      USING ERRCODE = '42501';
  END IF;
  IF _mode NOT IN ('imei','quantity') THEN
    RAISE EXCEPTION 'Invalid tracking mode %', _mode;
  END IF;
  IF _ids IS NULL OR array_length(_ids, 1) IS NULL THEN
    RAISE EXCEPTION 'Select at least one model';
  END IF;
  IF NOT coalesce(_confirm, false) THEN
    RAISE EXCEPTION
      'Confirm the conversion report before marking models';
  END IF;
  FOR p IN
    SELECT * FROM public.products
     WHERE id = ANY (_ids) ORDER BY brand, model FOR UPDATE
  LOOP
    IF p.kind <> 'phone' THEN
      RAISE EXCEPTION '% % is not a phone product', p.brand, p.model;
    END IF;
    IF p.tracking_mode = _mode THEN CONTINUE; END IF;
    IF _mode = 'imei' THEN
      IF EXISTS (SELECT 1 FROM public.accessory_stock
                  WHERE product_id = p.id
                    AND (qty_on_hand > 0 OR qty_damaged > 0))
         OR EXISTS (SELECT 1 FROM public.sr_consignment_lines
                     WHERE product_id = p.id
                       AND status <> 'cancelled'
                       AND qty_issued - qty_sold - qty_returned
                           - qty_shortage - qty_damaged > 0) THEN
        RAISE EXCEPTION
          '% % still has quantity stock or SR custody — clear it before switching back to IMEI',
          p.brand, p.model;
      END IF;
      UPDATE public.products SET tracking_mode = 'imei'
       WHERE id = p.id;
      v_changed := v_changed + 1;
    ELSE
      -- Convert per branch at the IMEI rows' own purchase cost.
      FOR rec IN
        SELECT branch_id, count(*)::integer AS qty,
               coalesce(avg(purchase_price), 0) AS avg_cost,
               coalesce(sum(purchase_price), 0) AS val
          FROM public.inventory_items
         WHERE product_id = p.id AND status = 'in_stock'
         GROUP BY branch_id
      LOOP
        PERFORM public.accessory_apply_delta(
          p.id, rec.branch_id, rec.qty, 0, rec.avg_cost);
        INSERT INTO public.accessory_movements
          (product_id, branch_id, movement_type, qty_delta,
           unit_cost, reference, reason, created_by)
        VALUES (p.id, rec.branch_id, 'opening', rec.qty,
                rec.avg_cost, 'Button phone conversion',
                'IMEI stock converted to quantity (IMEI ছাড়া)',
                auth.uid());
        v_converted_qty := v_converted_qty + rec.qty;
        v_converted_value := v_converted_value + rec.val;
      END LOOP;
      UPDATE public.inventory_items
         SET status = 'converted_to_quantity'
       WHERE product_id = p.id AND status = 'in_stock';
      UPDATE public.products SET tracking_mode = 'quantity'
       WHERE id = p.id;
      v_changed := v_changed + 1;
    END IF;
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'set_product_tracking_mode',
      jsonb_build_object('product', p.id, 'brand', p.brand,
        'model', p.model, 'from', p.tracking_mode, 'to', _mode));
  END LOOP;
  RETURN jsonb_build_object('changed', v_changed,
    'converted_qty', v_converted_qty,
    'converted_value', v_converted_value, 'mode', _mode);
END $$;
REVOKE ALL ON FUNCTION public.set_product_tracking_mode(
  uuid[], text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_product_tracking_mode(
  uuid[], text, boolean) TO authenticated;

-- ------------------------------------------------ quantity purchase
-- Lines: [{product_id, qty, cost}] — button phones / accessories,
-- no IMEI. Supplier purchase + payable exactly like IMEI purchase.
CREATE OR REPLACE FUNCTION public.create_quantity_purchase(
  _supplier uuid, _branch uuid, _invoice text, _lines jsonb,
  _paid numeric, _method text, _note text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_purchase uuid;
  v_total numeric := 0;
  rec record;
  p public.products%ROWTYPE;
BEGIN
  IF NOT public.can_write_hq(auth.uid())
     AND NOT public.can_approve_branch(auth.uid(), _branch)
     AND NOT public.can_staff_purchase(auth.uid(), _branch) THEN
    RAISE EXCEPTION 'Not allowed to purchase for this branch'
      USING ERRCODE = '42501';
  END IF;
  IF _lines IS NULL OR jsonb_typeof(_lines) <> 'array'
     OR jsonb_array_length(_lines) = 0 THEN
    RAISE EXCEPTION 'Add at least one button-phone line';
  END IF;
  FOR rec IN
    SELECT (e->>'product_id')::uuid AS product_id,
           sum((e->>'qty')::integer)::integer AS qty,
           (e->>'cost')::numeric AS cost
      FROM jsonb_array_elements(_lines) e
     GROUP BY 1, 3
  LOOP
    SELECT * INTO p FROM public.products WHERE id = rec.product_id;
    IF NOT FOUND OR NOT public.is_quantity_product(rec.product_id) THEN
      RAISE EXCEPTION
        '% is not a button-phone / quantity product — mark it first',
        coalesce(p.brand || ' ' || p.model, rec.product_id::text);
    END IF;
    IF coalesce(rec.qty, 0) <= 0 OR coalesce(rec.cost, -1) < 0 THEN
      RAISE EXCEPTION 'Quantity must be positive and cost cannot be negative';
    END IF;
    v_total := v_total + rec.qty * rec.cost;
  END LOOP;
  IF coalesce(_paid, 0) < 0 OR _paid > v_total THEN
    RAISE EXCEPTION 'Invalid paid amount';
  END IF;
  INSERT INTO public.purchases
    (supplier_id, branch_id, supplier_invoice, total, paid, note,
     created_by, due_date)
  VALUES (_supplier, _branch, nullif(_invoice, ''), v_total,
          coalesce(_paid, 0), _note, auth.uid(),
          CASE WHEN coalesce((SELECT credit_days
                                FROM public.suppliers
                               WHERE id = _supplier), 0) > 0
               THEN (now() AT TIME ZONE 'Asia/Dhaka')::date
                    + (SELECT credit_days FROM public.suppliers
                        WHERE id = _supplier) END)
  RETURNING id INTO v_purchase;
  FOR rec IN
    SELECT (e->>'product_id')::uuid AS product_id,
           sum((e->>'qty')::integer)::integer AS qty,
           (e->>'cost')::numeric AS cost
      FROM jsonb_array_elements(_lines) e
     GROUP BY 1, 3
  LOOP
    INSERT INTO public.purchase_items
      (purchase_id, product_id, qty, cost)
    VALUES (v_purchase, rec.product_id, rec.qty, rec.cost);
    PERFORM public.accessory_apply_delta(
      rec.product_id, _branch, rec.qty, 0, rec.cost);
    INSERT INTO public.accessory_movements
      (product_id, branch_id, movement_type, qty_delta, unit_cost,
       reference, reason, created_by)
    VALUES (rec.product_id, _branch, 'in', rec.qty, rec.cost,
            nullif(_invoice, ''),
            'Button phone purchase (IMEI ছাড়া)', auth.uid());
  END LOOP;
  IF coalesce(_paid, 0) > 0 THEN
    INSERT INTO public.purchase_payments
      (purchase_id, amount, method, created_by)
    VALUES (v_purchase, _paid, coalesce(_method, 'cash'),
            auth.uid());
    INSERT INTO public.transactions
      (branch_id, kind, category, amount, note, ref_id, method,
       created_by)
    VALUES (_branch, 'expense', 'Purchase payment', _paid,
            'Supplier payment (button phone)', v_purchase,
            coalesce(_method, 'cash'), auth.uid());
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'create_quantity_purchase',
    jsonb_build_object('purchase', v_purchase, 'branch', _branch,
      'supplier', _supplier, 'total', v_total, 'paid', _paid,
      'lines', _lines));
  RETURN v_purchase;
END $$;
REVOKE ALL ON FUNCTION public.create_quantity_purchase(
  uuid, uuid, text, jsonb, numeric, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_quantity_purchase(
  uuid, uuid, text, jsonb, numeric, text, text) TO authenticated;

-- ---------------------------------------------------- quantity sale
-- POS fast sale. Lines: [{product_id, qty, price}]. Cash sale by
-- default; paid may be less only with a customer (due recorded on
-- the sale, same as POS due pattern reads sales.total - paid).
CREATE OR REPLACE FUNCTION public.create_quantity_sale(
  _branch uuid, _customer uuid, _lines jsonb, _discount numeric,
  _paid numeric, _method text, _discount_reason text DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_sale uuid;
  v_subtotal numeric := 0;
  v_total numeric;
  v_cost numeric := 0;
  rec record;
  p public.products%ROWTYPE;
  v_avg numeric;
  v_min numeric;
BEGIN
  IF NOT public.can_operate_branch(auth.uid(), _branch)
     AND NOT public.can_write_hq(auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed for this branch'
      USING ERRCODE = '42501';
  END IF;
  IF _lines IS NULL OR jsonb_typeof(_lines) <> 'array'
     OR jsonb_array_length(_lines) = 0 THEN
    RAISE EXCEPTION 'Cart is empty';
  END IF;
  FOR rec IN
    SELECT (e->>'product_id')::uuid AS product_id,
           sum((e->>'qty')::integer)::integer AS qty,
           (e->>'price')::numeric AS price
      FROM jsonb_array_elements(_lines) e
     GROUP BY 1, 3
  LOOP
    SELECT * INTO p FROM public.products WHERE id = rec.product_id;
    IF NOT FOUND OR NOT public.is_quantity_product(rec.product_id) THEN
      RAISE EXCEPTION '% is not a button-phone / quantity product',
        coalesce(p.brand || ' ' || p.model, rec.product_id::text);
    END IF;
    IF coalesce(rec.qty, 0) <= 0
       OR coalesce(rec.price, p.sale_price) <= 0 THEN
      RAISE EXCEPTION 'Quantity and price must be greater than zero';
    END IF;
    SELECT min_price INTO v_min
      FROM public.price_effective_row(rec.product_id,
                                      public.price_today());
    IF v_min IS NOT NULL
       AND coalesce(rec.price, p.sale_price) < v_min
       AND coalesce(trim(_discount_reason), '') = '' THEN
      RAISE EXCEPTION
        'Price for % % is below the minimum % — give a reason',
        p.brand, p.model, v_min;
    END IF;
    v_subtotal := v_subtotal
      + rec.qty * coalesce(rec.price, p.sale_price);
  END LOOP;
  IF coalesce(_discount, 0) < 0 OR _discount > v_subtotal THEN
    RAISE EXCEPTION 'Invalid discount';
  END IF;
  v_total := v_subtotal - coalesce(_discount, 0);
  IF v_total <= 0 THEN
    RAISE EXCEPTION 'Sale total must be greater than zero';
  END IF;
  IF coalesce(_paid, 0) < 0 OR _paid > v_total THEN
    RAISE EXCEPTION 'Invalid paid amount';
  END IF;
  IF _paid < v_total AND _customer IS NULL THEN
    RAISE EXCEPTION 'Customer is required when money remains due';
  END IF;
  INSERT INTO public.sales
    (branch_id, customer_id, sale_type, subtotal, discount, total,
     paid, payment_method, created_by, discount_reason)
  VALUES (_branch, _customer, 'cash', v_subtotal,
          coalesce(_discount, 0), v_total, coalesce(_paid, 0),
          coalesce(nullif(_method, ''), 'cash'), auth.uid(),
          nullif(trim(coalesce(_discount_reason, '')), ''))
  RETURNING id INTO v_sale;
  FOR rec IN
    SELECT (e->>'product_id')::uuid AS product_id,
           sum((e->>'qty')::integer)::integer AS qty,
           (e->>'price')::numeric AS price
      FROM jsonb_array_elements(_lines) e
     GROUP BY 1, 3
  LOOP
    SELECT * INTO p FROM public.products WHERE id = rec.product_id;
    -- Oversell guard lives in accessory_apply_delta (never < 0).
    v_avg := public.accessory_apply_delta(
      rec.product_id, _branch, -rec.qty, 0, NULL);
    v_cost := v_cost + rec.qty * coalesce(v_avg, 0);
    INSERT INTO public.sale_items
      (sale_id, product_id, qty, price, unit_cost)
    VALUES (v_sale, rec.product_id, rec.qty,
            rec.qty * coalesce(rec.price, p.sale_price), v_avg);
    INSERT INTO public.accessory_movements
      (product_id, branch_id, movement_type, qty_delta, unit_cost,
       sale_price, reference, reason, created_by)
    VALUES (rec.product_id, _branch, 'sale', -rec.qty, v_avg,
            coalesce(rec.price, p.sale_price),
            (SELECT invoice_no FROM public.sales WHERE id = v_sale),
            CASE WHEN p.kind = 'phone'
                 THEN 'Button phone sale (IMEI ছাড়া)'
                 ELSE 'Accessory sale' END, auth.uid());
  END LOOP;
  IF coalesce(_paid, 0) > 0 THEN
    INSERT INTO public.transactions
      (branch_id, kind, category, amount, note, ref_id, method,
       created_by)
    VALUES (_branch, 'income', 'Sales', _paid,
            'Button phone sale (IMEI ছাড়া)', v_sale,
            coalesce(nullif(_method, ''), 'cash'), auth.uid());
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'create_quantity_sale',
    jsonb_build_object('sale', v_sale, 'branch', _branch,
      'total', v_total, 'paid', _paid, 'cost', v_cost,
      'lines', _lines));
  RETURN v_sale;
END $$;
REVOKE ALL ON FUNCTION public.create_quantity_sale(
  uuid, uuid, jsonb, numeric, numeric, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_quantity_sale(
  uuid, uuid, jsonb, numeric, numeric, text, text)
  TO authenticated;

-- ------------------------------------------- retailer quantity sale
-- Direct Dealer House -> retailer button-phone credit sale.
-- Lines: [{product_id, qty, price}]. Ledger, due, credit limit,
-- minimum price and commission chart follow the IMEI retailer
-- sale rules; commission is pending until Dealer House payout.
CREATE OR REPLACE FUNCTION public.create_retailer_quantity_sale(
  _assignment uuid, _lines jsonb, _paid numeric, _method text,
  _override_reason text, _note text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  a public.retailer_sr_assignments%ROWTYPE;
  r public.retailers%ROWTYPE;
  v_branch uuid := public.dealer_house_branch();
  v_today date := public.retailer_dhaka_today();
  v_subtotal numeric := 0;
  v_discount numeric;
  v_total numeric;
  v_paid numeric := coalesce(_paid, 0);
  v_method text := coalesce(nullif(trim(coalesce(_method,'')), ''),
                            'cash');
  v_needs_override boolean := false;
  v_sale uuid;
  v_invoice text;
  rec record;
  p public.products%ROWTYPE;
  c public.sr_commission_chart%ROWTYPE;
  v_avg numeric;
  v_min numeric;
  v_line_value numeric;
  v_commission numeric;
  v_qty integer := 0;
BEGIN
  SELECT * INTO a FROM public.retailer_sr_assignments
   WHERE id = _assignment FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Assignment not found'; END IF;
  IF auth.uid() IS DISTINCT FROM a.sr_user_id
     AND NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION
      'Only the assigned SR or a dealer approver can sell to this retailer'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO r FROM public.retailers
   WHERE id = a.retailer_id FOR UPDATE;
  IF r.approval_status <> 'approved' OR r.status <> 'active' THEN
    RAISE EXCEPTION 'Retailer is not approved and active';
  END IF;
  IF NOT a.active THEN
    RAISE EXCEPTION 'This SR assignment is not active';
  END IF;
  IF v_branch IS NULL THEN
    RAISE EXCEPTION 'No active dealer-house branch exists';
  END IF;
  IF _lines IS NULL OR jsonb_typeof(_lines) <> 'array'
     OR jsonb_array_length(_lines) = 0 THEN
    RAISE EXCEPTION 'Add at least one button-phone line';
  END IF;
  FOR rec IN
    SELECT (e->>'product_id')::uuid AS product_id,
           sum((e->>'qty')::integer)::integer AS qty,
           (e->>'price')::numeric AS price
      FROM jsonb_array_elements(_lines) e
     GROUP BY 1, 3
  LOOP
    SELECT * INTO p FROM public.products WHERE id = rec.product_id;
    IF NOT FOUND OR NOT public.is_quantity_product(rec.product_id)
       OR lower(trim(p.brand)) <> lower(trim(a.brand)) THEN
      RAISE EXCEPTION
        '% is not a % button-phone / quantity product',
        coalesce(p.brand || ' ' || p.model, rec.product_id::text),
        a.brand;
    END IF;
    IF coalesce(rec.qty, 0) <= 0
       OR coalesce(rec.price, public.consignment_unit_price(
            rec.product_id)) <= 0 THEN
      RAISE EXCEPTION 'Quantity and price must be greater than zero';
    END IF;
    SELECT min_price INTO v_min
      FROM public.price_effective_row(rec.product_id,
                                      public.price_today());
    IF v_min IS NOT NULL
       AND coalesce(rec.price, public.consignment_unit_price(
             rec.product_id)) < v_min
       AND coalesce(trim(_override_reason), '') = '' THEN
      RAISE EXCEPTION
        'Price for % % is below the minimum % — give an override reason',
        p.brand, p.model, v_min;
    END IF;
    v_qty := v_qty + rec.qty;
    v_subtotal := v_subtotal + rec.qty * coalesce(
      rec.price, public.consignment_unit_price(rec.product_id));
  END LOOP;
  v_discount := round(v_subtotal * r.discount_pct / 100, 2);
  v_total := v_subtotal - v_discount;
  IF v_total <= 0 THEN
    RAISE EXCEPTION 'Sale total must be greater than zero';
  END IF;
  IF v_paid < 0 OR v_paid > v_total THEN
    RAISE EXCEPTION 'Paid amount must be between 0 and the sale total';
  END IF;
  IF v_paid > 0 AND v_method = 'cheque' THEN
    RAISE EXCEPTION
      'Record a cheque payment as a collection after the sale, so it stays pending until it clears';
  END IF;
  IF v_method NOT IN ('cash','bkash','nagad','bank','rocket',
                      'card','online') THEN
    RAISE EXCEPTION 'A valid payment method is required';
  END IF;
  IF v_total - v_paid > 0 THEN
    v_needs_override :=
      r.credit_limit <= 0
      OR public.retailer_total_balance_calc(r.id)
           + (v_total - v_paid) > r.credit_limit
      OR EXISTS (SELECT 1 FROM public.sales s
                  WHERE s.retailer_id = r.id
                    AND s.sale_type = 'retailer_credit'
                    AND s.status = 'completed'
                    AND s.due_date < v_today
                    AND s.total > s.paid);
  END IF;
  IF v_needs_override THEN
    IF NOT public.is_dealer_approver(auth.uid()) THEN
      RAISE EXCEPTION
        'Credit limit exceeded or overdue invoice exists — a dealer manager must complete this sale with an override reason'
        USING ERRCODE = '42501';
    END IF;
    IF coalesce(trim(_override_reason), '') = '' THEN
      RAISE EXCEPTION 'An override reason is required for this credit sale';
    END IF;
  END IF;
  PERFORM set_config('erp.retailer_credit_op', '1', true);
  INSERT INTO public.sales
    (branch_id, customer_id, sale_type, subtotal, discount, total,
     paid, payment_method, created_by, retailer_id, assignment_id,
     sr_user_id, due_date, credit_approved_by,
     credit_override_reason)
  VALUES (v_branch, NULL, 'retailer_credit', v_subtotal,
          v_discount, v_total, 0, v_method, auth.uid(), r.id, a.id,
          a.sr_user_id, v_today + r.payment_days,
          CASE WHEN v_needs_override THEN auth.uid() END,
          CASE WHEN v_needs_override
               THEN trim(_override_reason) END)
  RETURNING id, invoice_no INTO v_sale, v_invoice;
  INSERT INTO public.retailer_ledger
    (assignment_id, retailer_id, sr_user_id, branch_id, entry_type,
     debit, credit, sale_id, entry_date, note, created_by)
  VALUES (a.id, r.id, a.sr_user_id, v_branch, 'sale', v_total, 0,
          v_sale, v_today,
          'Button phone sale (IMEI ছাড়া) ' || v_invoice
            || coalesce(' · ' || nullif(trim(coalesce(_note,'')), ''),
                        ''),
          auth.uid());
  PERFORM public.recompute_retailer_ledger(a.id);
  PERFORM set_config('erp.retailer_credit_op', '', true);
  FOR rec IN
    SELECT (e->>'product_id')::uuid AS product_id,
           sum((e->>'qty')::integer)::integer AS qty,
           (e->>'price')::numeric AS price
      FROM jsonb_array_elements(_lines) e
     GROUP BY 1, 3
  LOOP
    SELECT * INTO p FROM public.products WHERE id = rec.product_id;
    v_avg := public.accessory_apply_delta(
      rec.product_id, v_branch, -rec.qty, 0, NULL);
    v_line_value := round(rec.qty * coalesce(
      rec.price, public.consignment_unit_price(rec.product_id))
      * (1 - r.discount_pct / 100), 2);
    -- Commission chart snapshot; pending until Dealer House pays.
    SELECT * INTO c FROM public.sr_commission_chart
     WHERE product_id = rec.product_id AND active
       AND effective_from <= v_today
       AND (effective_to IS NULL OR effective_to >= v_today)
     ORDER BY effective_from DESC LIMIT 1;
    v_commission := 0;
    IF FOUND THEN
      IF c.commission_type = 'fixed' THEN
        v_commission := round(c.rate * rec.qty, 2);
      ELSIF c.base_type = 'sale_price' THEN
        v_commission := round(v_line_value * c.rate / 100, 2);
      END IF;
      IF v_commission > 0 THEN
        INSERT INTO public.sr_commission_accruals
          (sr_user_id, assignment_id, retailer_id, sale_id,
           base_amount, commission_pct, amount, status, product_id,
           commission_type, commission_rate, commission_base)
        VALUES (a.sr_user_id, a.id, r.id, v_sale,
                CASE WHEN c.commission_type = 'fixed'
                     THEN rec.qty ELSE v_line_value END,
                CASE WHEN c.commission_type = 'percent'
                     THEN c.rate ELSE 0 END,
                v_commission, 'accrued', rec.product_id,
                c.commission_type, c.rate, c.base_type);
      END IF;
    END IF;
    INSERT INTO public.sale_items
      (sale_id, product_id, qty, price, unit_cost,
       commission_type, commission_rate, commission_base,
       commission_amount)
    VALUES (v_sale, rec.product_id, rec.qty, v_line_value, v_avg,
            c.commission_type, c.rate, c.base_type, v_commission);
    INSERT INTO public.accessory_movements
      (product_id, branch_id, movement_type, qty_delta, unit_cost,
       sale_price, reference, reason, created_by)
    VALUES (rec.product_id, v_branch, 'sale', -rec.qty, v_avg,
            coalesce(rec.price,
                     public.consignment_unit_price(rec.product_id)),
            v_invoice, 'Retailer button phone sale (IMEI ছাড়া)',
            auth.uid());
    c := NULL;
  END LOOP;
  -- Money received now goes through the normal collection flow
  -- (FIFO, receipt, commission-on-collection adjustment).
  IF v_paid > 0 THEN
    PERFORM public.record_retailer_collection(
      a.id, v_paid, v_method, NULL, NULL, NULL,
      'Paid with button phone sale ' || v_invoice);
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'create_retailer_quantity_sale',
    jsonb_build_object('sale', v_sale, 'invoice_no', v_invoice,
      'assignment', a.id, 'retailer', r.id, 'sr', a.sr_user_id,
      'qty', v_qty, 'total', v_total, 'paid', v_paid,
      'due', v_total - v_paid));
  RETURN jsonb_build_object('sale_id', v_sale,
    'invoice_no', v_invoice, 'qty', v_qty, 'subtotal', v_subtotal,
    'discount', v_discount, 'total', v_total, 'paid', v_paid,
    'due', v_total - v_paid,
    'balance', public.retailer_assignment_balance_calc(a.id));
END $$;
REVOKE ALL ON FUNCTION public.create_retailer_quantity_sale(
  uuid, jsonb, numeric, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_retailer_quantity_sale(
  uuid, jsonb, numeric, text, text, text) TO authenticated;

-- Collection commission adjustment also honours quantity-sale
-- chart snapshots (fixed / percent-of-sale-price already accrued
-- at sale -> 0 here; percent-of-collected -> chart %).
DO $$
DECLARE v_def text; v_new text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proname = 'consignment_adjust_collection_accrual';
  v_new := replace(v_def,
    'WHEN NOT EXISTS (
                 SELECT 1 FROM public.sr_consignment_sales cs',
    'WHEN EXISTS (
                 SELECT 1 FROM public.sale_items si
                  WHERE si.sale_id = al.sale_id
                    AND si.product_id IS NOT NULL
                    AND si.commission_type IS NOT NULL)
                 THEN coalesce((
                   SELECT sum(
                     (si.price / nullif(t.total_value, 0))
                     * CASE
                         WHEN si.commission_type = ''percent''
                              AND si.commission_base = ''collected''
                           THEN coalesce(si.commission_rate, 0) / 100
                         WHEN si.commission_type IS NULL
                           THEN coalesce(v_profile, 0) / 100
                         ELSE 0 END)
                     FROM public.sale_items si
                     CROSS JOIN (
                       SELECT sum(price) AS total_value
                         FROM public.sale_items
                        WHERE sale_id = al.sale_id
                          AND product_id IS NOT NULL) t
                    WHERE si.sale_id = al.sale_id
                      AND si.product_id IS NOT NULL), 0)
               WHEN NOT EXISTS (
                 SELECT 1 FROM public.sr_consignment_sales cs');
  IF v_new <> v_def THEN EXECUTE v_new; END IF;
END $$;


-- Stock count: quantity phones count/adjust like accessories.
DO $$
DECLARE v_def text; v_new text; v_fn text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY['set_stock_count_line',
                              'approve_stock_count']
  LOOP
    SELECT pg_get_functiondef(p.oid) INTO v_def
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = v_fn
     ORDER BY p.oid DESC LIMIT 1;
    IF v_def IS NULL THEN CONTINUE; END IF;
    v_new := replace(v_def,
      'IF p.kind = ''accessory'' THEN',
      'IF p.kind = ''accessory'' OR p.tracking_mode = ''quantity'' THEN');
    v_new := replace(v_new,
      'IF l.kind = ''accessory'' AND l.item_id IS NULL THEN',
      'IF (l.kind = ''accessory'' OR l.tracking_mode = ''quantity'') AND l.item_id IS NULL THEN');
    -- approve_stock_count selects p.kind; also select tracking_mode
    v_new := replace(v_new,
      'SELECT ln.*, p.kind, p.brand, p.model',
      'SELECT ln.*, p.kind, p.tracking_mode, p.brand, p.model');
    IF v_new <> v_def THEN EXECUTE v_new; END IF;
  END LOOP;
END $$;

-- ------------------------------------------------------------- guard
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public'
                    AND table_name = 'products'
                    AND column_name = 'tracking_mode') THEN
    RAISE EXCEPTION '0128 NOT APPLIED: tracking_mode missing';
  END IF;
  IF has_function_privilege('anon',
       'public.set_product_tracking_mode(uuid[],text,boolean)',
       'EXECUTE')
     OR NOT has_function_privilege('authenticated',
       'public.create_retailer_quantity_sale(uuid,jsonb,numeric,text,text,text)',
       'EXECUTE')
     OR NOT has_function_privilege('authenticated',
       'public.create_quantity_sale(uuid,uuid,jsonb,numeric,numeric,text,text)',
       'EXECUTE') THEN
    RAISE EXCEPTION '0128 NOT APPLIED: privileges wrong';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.sr_consignment_lines'::regclass
       AND pg_get_constraintdef(oid) LIKE '%button_phone%') THEN
    RAISE EXCEPTION '0128 NOT APPLIED: button_phone line kind missing';
  END IF;
END $$;
