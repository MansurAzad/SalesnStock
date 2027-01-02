-- 0133 Button phone sections: Central Dealer House + SR only.
--
-- Owner rule (2027-01-02): the "Button phone fast sale (IMEI ছাড়া)"
-- section is visible only in Central Dealer House and SR accounts
-- (plus Super Admin / Dealer Admin / Dealer Manager oversight);
-- brand showrooms must not have it. UI gates POS card, Inventory
-- tab and Purchases tab; this migration enforces the same rule
-- server-side for button-phone LINES in the POS quantity sale and
-- quantity purchase RPCs. Accessory quantity lines, retailer
-- quantity sale and SR consignment are unchanged. Existing
-- button-phone stock/sale data is untouched.
-- Idempotent: CREATE OR REPLACE only, no data change on apply.

CREATE OR REPLACE FUNCTION public.button_phone_branch_allowed(_branch uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.branches
                  WHERE id = _branch AND is_dealer_house)
      OR public.has_role(auth.uid(), 'sr'::public.app_role)
$$;
REVOKE ALL ON FUNCTION public.button_phone_branch_allowed(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.button_phone_branch_allowed(uuid)
  TO authenticated;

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
    IF p.kind = 'phone'
       AND NOT public.button_phone_branch_allowed(_branch) THEN
      RAISE EXCEPTION
        'Button phone purchase is only for Central Dealer House and SRs'
        USING ERRCODE = '42501';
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
    IF p.kind = 'phone'
       AND NOT public.button_phone_branch_allowed(_branch) THEN
      RAISE EXCEPTION
        'Button phone fast sale is only for Central Dealer House and SRs'
        USING ERRCODE = '42501';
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
