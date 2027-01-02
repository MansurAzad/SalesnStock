-- 0129 — Sale / purchase detailed invoice + full CRUD (Super Admin).
--
-- Owner order 2027-01-02: every sale type (cash, installment /
-- partner-financed, customer due, retailer credit, SR consignment
-- route sale, button-phone / accessory quantity) and every purchase
-- type (IMEI phone, button-phone / accessory quantity, supplier
-- purchase, purchase-order received) must show a full detailed
-- invoice and be fully edit / update / delete-able by Super Admin,
-- from wherever the row appears.
--
-- Audit gaps this closes:
--  * receipt / purchase-print showed quantity lines blank (no
--    product, qty or unit price), no retailer / SR / status /
--    due date / collections / policy / commission detail.
--  * Cash edit was discount/method/date + one IMEI swap; partner
--    edit was down-payment/partner + one swap; customer-due and
--    retailer edits were discount (+due date) only; purchase edit
--    was supplier/note/date + payment edit. No line qty/price,
--    customer, add/remove line, or payment-split edit.
--  * delete_sale / delete_purchase / return_sale /
--    return/delete retailer sale pre-date quantity lines (0128):
--    button-phone/accessory stock was never restored on sale
--    delete/return and never removed on purchase delete.
--  * Generic delete_sale on a retailer-credit sale did not unwind
--    the retailer ledger / collections (separate RPC existed).
--
-- New RPCs: get_sale_detail, get_purchase_detail (permission-gated,
-- cost masked unless HQ/Super Admin), update_sale_full,
-- update_purchase_full (Super Admin only, reason + audit, stock /
-- money / ledger / partner receivable / supplier payable / policy /
-- commission integrity, settled/collected/sold safeguards with
-- clear messages). Delete/return wrappers add quantity-stock
-- reversal around the existing battle-tested bodies (renamed to
-- *_0129_inner, EXECUTE revoked). Installment discount rule is
-- preserved: discount comes only from the down payment; product
-- price (subtotal) and partner receivable never move because of
-- the discount. Accounts/Daily Cash untouched. Idempotent.

-- ------------------------------------------------------------ helpers
CREATE OR REPLACE FUNCTION public.crud0129_restore_sale_quantity(
  _sale uuid, _invoice text, _branch uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE rec record;
BEGIN
  FOR rec IN
    SELECT product_id, sum(qty)::integer AS qty,
           max(unit_cost) AS unit_cost
      FROM public.sale_items
     WHERE sale_id = _sale AND product_id IS NOT NULL
     GROUP BY product_id
  LOOP
    PERFORM public.accessory_apply_delta(
      rec.product_id, _branch, rec.qty, 0, rec.unit_cost);
    INSERT INTO public.accessory_movements
      (product_id, branch_id, movement_type, qty_delta, unit_cost,
       reference, reason, created_by)
    VALUES (rec.product_id, _branch, 'restore', rec.qty,
            rec.unit_cost, _invoice,
            'Sale return/delete quantity restore: ' || _reason,
            auth.uid());
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION public.crud0129_restore_sale_quantity(
  uuid, text, uuid, text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.crud0129_remove_purchase_quantity(
  _purchase uuid, _branch uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE rec record; v_have integer; v_name text;
BEGIN
  FOR rec IN
    SELECT pi.product_id, sum(pi.qty)::integer AS qty,
           max(pi.cost) AS cost
      FROM public.purchase_items pi
     WHERE pi.purchase_id = _purchase AND pi.product_id IS NOT NULL
       AND NOT pi.returned
     GROUP BY pi.product_id
  LOOP
    SELECT coalesce(qty_on_hand, 0) INTO v_have
      FROM public.accessory_stock
     WHERE product_id = rec.product_id AND branch_id = _branch;
    IF coalesce(v_have, 0) < rec.qty THEN
      SELECT brand || ' ' || model INTO v_name
        FROM public.products WHERE id = rec.product_id;
      RAISE EXCEPTION
        'Cannot delete this purchase: % quantity stock is only % pcs here but the purchase brought % pcs — some are already sold/issued. Delete/return those sales first, then delete the purchase',
        coalesce(v_name, rec.product_id::text),
        coalesce(v_have, 0), rec.qty;
    END IF;
    PERFORM public.accessory_apply_delta(
      rec.product_id, _branch, -rec.qty, 0, NULL);
    INSERT INTO public.accessory_movements
      (product_id, branch_id, movement_type, qty_delta, unit_cost,
       reference, reason, created_by)
    VALUES (rec.product_id, _branch, 'adjust_out', -rec.qty,
            rec.cost, _purchase::text,
            'Purchase delete quantity removal: ' || _reason,
            auth.uid());
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION public.crud0129_remove_purchase_quantity(
  uuid, uuid, text) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------- sale detail
CREATE OR REPLACE FUNCTION public.get_sale_detail(_sale uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  s public.sales;
  v_cost boolean;
  v_result jsonb;
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF NOT public.has_role(auth.uid(), 'super_admin')
     AND NOT public.can_access_branch(auth.uid(), s.branch_id)
     AND s.sr_user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Not allowed to view this sale'
      USING ERRCODE = '42501';
  END IF;
  v_cost := public.has_role(auth.uid(), 'super_admin')
            OR public.can_write_hq(auth.uid());
  SELECT jsonb_build_object(
    'sale', to_jsonb(s),
    'branch', (SELECT to_jsonb(b) FROM public.branches b
                WHERE b.id = s.branch_id),
    'customer', (SELECT to_jsonb(c) FROM public.customers c
                  WHERE c.id = s.customer_id),
    'retailer', (SELECT to_jsonb(r) FROM public.retailers r
                  WHERE r.id = s.retailer_id),
    'sr', (SELECT jsonb_build_object('id', p.id,
                    'full_name', p.full_name, 'email', p.email)
             FROM public.profiles p WHERE p.id = s.sr_user_id),
    'created_by_profile', (SELECT jsonb_build_object('id', p.id,
                    'full_name', p.full_name, 'email', p.email)
             FROM public.profiles p WHERE p.id = s.created_by),
    'items', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', si.id, 'item_id', si.item_id,
        'product_id', coalesce(si.product_id, i.product_id),
        'brand', pr.brand, 'model', pr.model,
        'variant', pr.variant, 'kind', pr.kind,
        'tracking_mode', pr.tracking_mode,
        'imei', i.imei, 'imei2', i.imei2,
        'item_status', i.status, 'qty', si.qty,
        'price', si.price,
        'unit_price', CASE WHEN si.qty > 0
                           THEN round(si.price / si.qty, 2) END,
        'unit_cost', CASE WHEN v_cost THEN coalesce(
                        si.unit_cost, i.purchase_price) END,
        'commission_type', si.commission_type,
        'commission_rate', si.commission_rate,
        'commission_base', si.commission_base,
        'commission_amount', si.commission_amount,
        'price_snapshot', si.price_snapshot)
        ORDER BY si.id)
      FROM public.sale_items si
      LEFT JOIN public.inventory_items i ON i.id = si.item_id
      LEFT JOIN public.products pr
        ON pr.id = coalesce(si.product_id, i.product_id)
      WHERE si.sale_id = s.id), '[]'::jsonb),
    'finance_case', (SELECT to_jsonb(fc) || jsonb_build_object(
        'partner_name', fp.name, 'partner', to_jsonb(fp))
      FROM public.finance_cases fc
      LEFT JOIN public.finance_partners fp ON fp.id = fc.partner_id
      WHERE fc.sale_id = s.id ORDER BY fc.created_at LIMIT 1),
    'finance_ledger', coalesce((SELECT jsonb_agg(to_jsonb(l)
        ORDER BY l.created_at)
      FROM public.finance_partner_ledger l
      JOIN public.finance_cases fc ON fc.id = l.case_id
      WHERE fc.sale_id = s.id), '[]'::jsonb),
    'installment_plan', (SELECT to_jsonb(p)
      FROM public.installment_plans p WHERE p.sale_id = s.id
      ORDER BY p.created_at LIMIT 1),
    'installments', coalesce((SELECT jsonb_agg(to_jsonb(x)
        ORDER BY x.seq)
      FROM public.installments x
      JOIN public.installment_plans p ON p.id = x.plan_id
      WHERE p.sale_id = s.id), '[]'::jsonb),
    'due_obligations', coalesce((SELECT jsonb_agg(to_jsonb(o)
        ORDER BY o.created_at)
      FROM public.customer_due_obligations o
      WHERE o.sale_id = s.id), '[]'::jsonb),
    'customer_collections', coalesce((SELECT jsonb_agg(
        to_jsonb(c) || jsonb_build_object(
          'allocated_amount', a.amount)
        ORDER BY c.created_at)
      FROM public.customer_collection_allocations a
      JOIN public.customer_collections c ON c.id = a.collection_id
      WHERE a.sale_id = s.id), '[]'::jsonb),
    'retailer_ledger', coalesce((SELECT jsonb_agg(to_jsonb(l)
        ORDER BY l.created_at)
      FROM public.retailer_ledger l WHERE l.sale_id = s.id),
      '[]'::jsonb),
    'retailer_collections', coalesce((SELECT jsonb_agg(
        to_jsonb(c) || jsonb_build_object(
          'allocated_amount', a.amount,
          'allocation_type', a.allocation_type)
        ORDER BY c.created_at)
      FROM public.retailer_collection_allocations a
      JOIN public.retailer_collections c ON c.id = a.collection_id
      WHERE a.sale_id = s.id), '[]'::jsonb),
    'policy_accruals', coalesce((SELECT jsonb_agg(to_jsonb(a)
        ORDER BY a.created_at)
      FROM public.policy_accruals a WHERE a.sale_id = s.id),
      '[]'::jsonb),
    'sr_commission', coalesce((SELECT jsonb_agg(to_jsonb(a)
        ORDER BY a.created_at)
      FROM public.sr_commission_accruals a WHERE a.sale_id = s.id),
      '[]'::jsonb),
    'consignment', coalesce((SELECT jsonb_agg(to_jsonb(cs)
        ORDER BY cs.created_at)
      FROM public.sr_consignment_sales cs
      WHERE cs.sale_id = s.id OR cs.accessory_sale_id = s.id),
      '[]'::jsonb),
    'transactions', coalesce((SELECT jsonb_agg(to_jsonb(t)
        ORDER BY t.created_at)
      FROM public.transactions t WHERE t.ref_id = s.id),
      '[]'::jsonb),
    'can_edit', public.has_role(auth.uid(), 'super_admin'),
    'cost_visible', v_cost)
  INTO v_result;
  RETURN v_result;
END $$;
REVOKE ALL ON FUNCTION public.get_sale_detail(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_sale_detail(uuid)
  TO authenticated;

-- --------------------------------------------------- purchase detail
CREATE OR REPLACE FUNCTION public.get_purchase_detail(
  _purchase uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  p public.purchases;
  v_cost boolean;
  v_result jsonb;
BEGIN
  SELECT * INTO p FROM public.purchases WHERE id = _purchase;
  IF p.id IS NULL THEN RAISE EXCEPTION 'Purchase not found'; END IF;
  IF NOT public.has_role(auth.uid(), 'super_admin')
     AND NOT public.can_access_branch(auth.uid(), p.branch_id) THEN
    RAISE EXCEPTION 'Not allowed to view this purchase'
      USING ERRCODE = '42501';
  END IF;
  v_cost := public.has_role(auth.uid(), 'super_admin')
            OR public.can_write_hq(auth.uid());
  SELECT jsonb_build_object(
    'purchase', to_jsonb(p),
    'branch', (SELECT to_jsonb(b) FROM public.branches b
                WHERE b.id = p.branch_id),
    'supplier', (SELECT to_jsonb(x) FROM public.suppliers x
                  WHERE x.id = p.supplier_id),
    'created_by_profile', (SELECT jsonb_build_object('id', pr.id,
                    'full_name', pr.full_name, 'email', pr.email)
             FROM public.profiles pr WHERE pr.id = p.created_by),
    'items', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', pi.id, 'item_id', pi.item_id,
        'product_id', coalesce(pi.product_id, i.product_id),
        'brand', pr.brand, 'model', pr.model,
        'variant', pr.variant, 'kind', pr.kind,
        'tracking_mode', pr.tracking_mode,
        'imei', i.imei, 'imei2', i.imei2,
        'item_status', i.status, 'qty', pi.qty,
        'cost', CASE WHEN v_cost THEN pi.cost END,
        'line_cost', CASE WHEN v_cost THEN pi.qty * pi.cost END,
        'returned', pi.returned,
        'sold_sale_id', (SELECT si.sale_id FROM public.sale_items si
                          WHERE si.item_id = pi.item_id LIMIT 1),
        'price_snapshot', pi.price_snapshot)
        ORDER BY pi.id)
      FROM public.purchase_items pi
      LEFT JOIN public.inventory_items i ON i.id = pi.item_id
      LEFT JOIN public.products pr
        ON pr.id = coalesce(pi.product_id, i.product_id)
      WHERE pi.purchase_id = p.id), '[]'::jsonb),
    'payments', coalesce((SELECT jsonb_agg(to_jsonb(x)
        ORDER BY x.created_at)
      FROM public.purchase_payments x
      WHERE x.purchase_id = p.id), '[]'::jsonb),
    'supplier_allocations', coalesce((SELECT jsonb_agg(
        to_jsonb(a) || jsonb_build_object(
          'entry', (SELECT to_jsonb(e)
                      FROM public.supplier_account_entries e
                     WHERE e.id = a.entry_id))
        ORDER BY a.created_at)
      FROM public.supplier_entry_allocations a
      WHERE a.purchase_id = p.id), '[]'::jsonb),
    'purchase_order_receipts', coalesce((SELECT jsonb_agg(
        to_jsonb(r) || jsonb_build_object(
          'order_status', (SELECT po.status
                             FROM public.purchase_orders po
                            WHERE po.id = r.purchase_order_id))
        ORDER BY r.received_at)
      FROM public.purchase_order_receipts r
      WHERE r.purchase_id = p.id), '[]'::jsonb),
    'transactions', coalesce((SELECT jsonb_agg(to_jsonb(t)
        ORDER BY t.created_at)
      FROM public.transactions t WHERE t.ref_id = p.id),
      '[]'::jsonb),
    'can_edit', public.has_role(auth.uid(), 'super_admin'),
    'cost_visible', v_cost)
  INTO v_result;
  RETURN v_result;
END $$;
REVOKE ALL ON FUNCTION public.get_purchase_detail(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_purchase_detail(uuid)
  TO authenticated;

-- ---------------------------------------------------- update sale full
-- Patch (all keys optional except reason argument):
-- {customer_id, branch_id, day, method, discount,
--  down_payment_discount, down_payment, paid, due_date,
--  discount_reason, partner_id, payer_name, ref_no,
--  lines:[{id?, item_id?, product_id?, qty, price}]}
-- Line price is the line amount before sale discount (product
-- price for installment). Canonical totals after a full edit:
-- subtotal = sum(line price); cash/customer/retailer:
-- total = subtotal - discount; installment:
-- total = subtotal - down_payment_discount,
-- paid = down_payment - down_payment_discount,
-- partner receivable = subtotal - down_payment (discount never
-- touches product price or receivable).
CREATE OR REPLACE FUNCTION public.update_sale_full(
  _sale uuid, _patch jsonb, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  s public.sales;
  fc public.finance_cases;
  plan public.installment_plans;
  v_old jsonb;
  v_lines jsonb;
  v_subtotal numeric;
  v_discount numeric;
  v_dp_discount numeric;
  v_down_base numeric;
  v_total numeric;
  v_paid numeric;
  v_method text;
  v_branch uuid;
  v_customer uuid;
  v_day date;
  v_created timestamptz;
  v_lines_changed boolean := false;
  v_total_changed boolean := false;
  rec record;
  v_tx_count integer;
  v_allocated numeric := 0;
  v_writeoff numeric := 0;
  v_collected_inst numeric := 0;
  v_financed numeric;
  v_net_after numeric;
  v_commission numeric;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can fully edit a sale'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to edit a sale';
  END IF;
  IF _patch IS NULL OR jsonb_typeof(_patch) <> 'object' THEN
    RAISE EXCEPTION 'Edit details are required';
  END IF;
  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF s.status = 'returned' THEN
    RAISE EXCEPTION
      'This sale is returned — undo the return or delete it; a returned sale cannot be edited';
  END IF;
  v_old := to_jsonb(s) || jsonb_build_object('items', coalesce((
    SELECT jsonb_agg(to_jsonb(si)) FROM public.sale_items si
     WHERE si.sale_id = s.id), '[]'::jsonb));

  v_branch := coalesce(nullif(_patch->>'branch_id', '')::uuid,
                       s.branch_id);
  IF v_branch <> s.branch_id
     AND s.sale_type = 'retailer_credit' THEN
    RAISE EXCEPTION
      'A retailer credit sale stays in the Dealer House branch — branch cannot be changed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.branches
                  WHERE id = v_branch AND active) THEN
    RAISE EXCEPTION 'Select an active branch';
  END IF;
  v_customer := CASE WHEN _patch ? 'customer_id'
    THEN nullif(_patch->>'customer_id', '')::uuid
    ELSE s.customer_id END;
  IF v_customer IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.customers WHERE id = v_customer) THEN
    RAISE EXCEPTION 'Customer not found';
  END IF;
  v_method := coalesce(nullif(trim(coalesce(_patch->>'method','')), ''),
                       s.payment_method);
  IF v_method NOT IN ('cash','bkash','nagad','bank','rocket',
                      'card','online','cheque') THEN
    RAISE EXCEPTION 'A valid payment method is required';
  END IF;
  v_created := s.created_at;
  IF _patch ? 'day' AND nullif(_patch->>'day','') IS NOT NULL THEN
    v_day := (_patch->>'day')::date;
    IF v_day > (now() AT TIME ZONE 'Asia/Dhaka')::date THEN
      RAISE EXCEPTION 'Sale date cannot be in the future';
    END IF;
    v_created := ((v_day::timestamp + time '12:00')
                  AT TIME ZONE 'Asia/Dhaka');
  END IF;

  -- Lines: full replacement when present.
  IF _patch ? 'lines' THEN
    v_lines := _patch->'lines';
    IF jsonb_typeof(v_lines) <> 'array'
       OR jsonb_array_length(v_lines) = 0 THEN
      RAISE EXCEPTION 'A sale needs at least one item line';
    END IF;
    v_lines_changed := true;
    IF EXISTS (SELECT 1 FROM public.service_cases
                WHERE sale_id = s.id) THEN
      RAISE EXCEPTION
        'This sale has a service case — resolve the service case first, then edit items';
    END IF;
    IF EXISTS (SELECT 1 FROM public.sr_consignment_sales
                WHERE sale_id = s.id
                   OR accessory_sale_id = s.id) THEN
      RAISE EXCEPTION
        'This is an SR consignment route sale — void it from SR Consignment and sell again; its items cannot be edited here so SR custody stays correct';
    END IF;
    SELECT coalesce(sum((e->>'price')::numeric), 0)
      INTO v_subtotal FROM jsonb_array_elements(v_lines) e;
  ELSE
    -- Canonical product-price subtotal of existing lines.
    SELECT coalesce(sum(price), 0) INTO v_subtotal
      FROM public.sale_items WHERE sale_id = s.id;
    IF s.sale_type = 'installment' THEN
      v_subtotal := greatest(v_subtotal,
        s.total + coalesce(s.down_payment_discount, 0));
    ELSIF v_subtotal < s.total THEN
      v_subtotal := s.subtotal;
    END IF;
  END IF;
  IF v_subtotal <= 0 THEN
    RAISE EXCEPTION 'Sale subtotal must be greater than zero';
  END IF;

  v_discount := coalesce((_patch->>'discount')::numeric,
                         s.discount, 0);
  v_dp_discount := coalesce(
    (_patch->>'down_payment_discount')::numeric,
    s.down_payment_discount, 0);

  IF s.sale_type = 'installment' THEN
    SELECT * INTO fc FROM public.finance_cases
     WHERE sale_id = s.id FOR UPDATE;
    SELECT * INTO plan FROM public.installment_plans
     WHERE sale_id = s.id FOR UPDATE;
    v_down_base := coalesce((_patch->>'down_payment')::numeric,
      s.paid + coalesce(s.down_payment_discount, 0));
    IF v_dp_discount < 0 OR v_dp_discount > v_down_base THEN
      RAISE EXCEPTION
        'Down-payment discount cannot exceed the down payment';
    END IF;
    IF v_down_base <= 0 OR v_down_base >= v_subtotal THEN
      RAISE EXCEPTION
        'Down payment must be greater than zero and less than the product price';
    END IF;
    v_total := v_subtotal - v_dp_discount;
    v_paid := v_down_base - v_dp_discount;
    v_discount := v_dp_discount;
    IF v_paid <= 0 THEN
      RAISE EXCEPTION
        'Down payment after discount must be greater than zero';
    END IF;
    IF fc.id IS NOT NULL AND fc.status NOT IN ('pending','settled') THEN
      RAISE EXCEPTION
        'Finance case is % — only pending or settled cases can be edited',
        fc.status;
    END IF;
    IF plan.id IS NOT NULL THEN
      SELECT coalesce(sum(paid_amount), 0) INTO v_collected_inst
        FROM public.installments WHERE plan_id = plan.id
         AND NOT cancelled;
      v_financed := v_total - v_paid;
      IF v_financed < v_collected_inst THEN
        RAISE EXCEPTION
          'Kisti already collected is % — the remaining financed amount cannot go below that. Correct the collection first',
          v_collected_inst;
      END IF;
    END IF;
  ELSE
    IF v_discount < 0 OR v_discount >= v_subtotal THEN
      RAISE EXCEPTION
        'Discount must be at least 0 and less than the subtotal';
    END IF;
    v_total := v_subtotal - v_discount;
    v_dp_discount := 0;
    IF s.sale_type = 'retailer_credit' THEN
      IF (_patch ? 'paid')
         AND (_patch->>'paid')::numeric <> s.paid THEN
        RAISE EXCEPTION
          'Retailer paid amount comes from collections — edit/delete the collection instead of changing paid here';
      END IF;
      v_paid := s.paid;
      SELECT coalesce(sum(a.amount), 0) INTO v_allocated
        FROM public.retailer_collection_allocations a
       WHERE a.sale_id = s.id
         AND a.allocation_type = 'collection';
      SELECT coalesce(sum(a.amount), 0) INTO v_writeoff
        FROM public.retailer_collection_allocations a
       WHERE a.sale_id = s.id
         AND a.allocation_type = 'write_off';
      IF v_total < v_allocated + v_writeoff THEN
        RAISE EXCEPTION
          'New total % is below already collected/written off % — reverse the collection/write-off first',
          v_total, v_allocated + v_writeoff;
      END IF;
    ELSE
      v_paid := coalesce((_patch->>'paid')::numeric, s.paid);
      IF v_paid < 0 OR v_paid > v_total THEN
        RAISE EXCEPTION
          'Paid amount must be between 0 and the sale total %',
          v_total;
      END IF;
      IF v_paid < v_total AND v_customer IS NULL
         AND s.sale_type IN ('cash','customer_credit') THEN
        RAISE EXCEPTION
          'Customer is required when money remains due';
      END IF;
      SELECT coalesce(sum(a.amount), 0) INTO v_allocated
        FROM public.customer_collection_allocations a
        JOIN public.customer_collections c
          ON c.id = a.collection_id
       WHERE a.sale_id = s.id AND c.status = 'active'
         AND c.kind = 'collection';
      IF v_paid < v_allocated THEN
        RAISE EXCEPTION
          'Due collections of % are already recorded — paid cannot go below that. Correct the collection first',
          v_allocated;
      END IF;
    END IF;
  END IF;
  v_total_changed := v_total <> s.total
                     OR v_subtotal <> s.subtotal;

  -- Policy / commission safeguards.
  IF (v_lines_changed OR v_total_changed) AND EXISTS (
      SELECT 1 FROM public.policy_accruals
       WHERE sale_id = s.id
         AND (status IN ('approved','partial','settled')
              OR coalesce(settled_amount,0) > 0
              OR coalesce(paid_out_amount,0) > 0
              OR cashback_given)) THEN
    RAISE EXCEPTION
      'Policy/cashback money for this sale is already approved/settled/given — reverse it from Policy first, then edit the sale';
  END IF;
  IF (v_lines_changed OR v_total_changed) AND EXISTS (
      SELECT 1 FROM public.sr_commission_accruals
       WHERE sale_id = s.id
         AND (coalesce(paid_amount,0) > 0
              OR payout_id IS NOT NULL)) THEN
    RAISE EXCEPTION
      'SR commission for this sale is already paid — void the commission payout first, then edit the sale';
  END IF;

  -- Apply line replacement with stock diff.
  IF v_lines_changed THEN
    -- Validate every incoming line first.
    FOR rec IN SELECT e AS line
                 FROM jsonb_array_elements(v_lines) e LOOP
      IF coalesce((rec.line->>'qty')::integer, 0) <= 0
         OR coalesce((rec.line->>'price')::numeric, -1) < 0 THEN
        RAISE EXCEPTION
          'Every line needs quantity above zero and price at least zero';
      END IF;
      IF nullif(rec.line->>'item_id','') IS NOT NULL THEN
        IF (rec.line->>'qty')::integer <> 1 THEN
          RAISE EXCEPTION 'An IMEI phone line quantity must be 1';
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM public.inventory_items i
             WHERE i.id = (rec.line->>'item_id')::uuid
               AND i.branch_id = v_branch
               AND (i.status = 'in_stock' OR EXISTS (
                 SELECT 1 FROM public.sale_items si
                  WHERE si.sale_id = s.id
                    AND si.item_id = i.id))) THEN
          RAISE EXCEPTION
            'IMEI % is not in stock in this branch (already sold elsewhere or in another branch) — choose an in-stock IMEI',
            coalesce((SELECT imei FROM public.inventory_items
                       WHERE id = (rec.line->>'item_id')::uuid),
                     rec.line->>'item_id');
        END IF;
      ELSIF nullif(rec.line->>'product_id','') IS NOT NULL THEN
        IF NOT public.is_quantity_product(
             (rec.line->>'product_id')::uuid) THEN
          RAISE EXCEPTION
            'Product % is an IMEI product — add it by IMEI, not quantity',
            coalesce((SELECT brand || ' ' || model
                        FROM public.products
                       WHERE id = (rec.line->>'product_id')::uuid),
                     rec.line->>'product_id');
        END IF;
      ELSE
        RAISE EXCEPTION 'Every line needs an IMEI item or a product';
      END IF;
    END LOOP;
    IF (SELECT count(*) FROM jsonb_array_elements(v_lines) e
         WHERE nullif(e->>'item_id','') IS NOT NULL)
       <> (SELECT count(DISTINCT e->>'item_id')
             FROM jsonb_array_elements(v_lines) e
            WHERE nullif(e->>'item_id','') IS NOT NULL) THEN
      RAISE EXCEPTION 'The same IMEI appears twice in this sale';
    END IF;

    -- Removed IMEI lines go back to stock; kept/added become sold.
    UPDATE public.inventory_items i SET status = 'in_stock'
     WHERE i.id IN (SELECT si.item_id FROM public.sale_items si
                     WHERE si.sale_id = s.id
                       AND si.item_id IS NOT NULL)
       AND i.id NOT IN (SELECT (e->>'item_id')::uuid
                          FROM jsonb_array_elements(v_lines) e
                         WHERE nullif(e->>'item_id','') IS NOT NULL);
    -- Quantity stock delta per product (new - old sold qty).
    FOR rec IN
      SELECT product_id, sum(delta)::integer AS delta FROM (
        SELECT (e->>'product_id')::uuid AS product_id,
               (e->>'qty')::integer AS delta
          FROM jsonb_array_elements(v_lines) e
         WHERE nullif(e->>'product_id','') IS NOT NULL
        UNION ALL
        SELECT si.product_id, -si.qty
          FROM public.sale_items si
         WHERE si.sale_id = s.id AND si.product_id IS NOT NULL
      ) d GROUP BY product_id HAVING sum(delta) <> 0
    LOOP
      PERFORM public.accessory_apply_delta(
        rec.product_id, v_branch, -rec.delta, 0, NULL);
      INSERT INTO public.accessory_movements
        (product_id, branch_id, movement_type, qty_delta,
         reference, reason, created_by)
      VALUES (rec.product_id, v_branch,
              CASE WHEN rec.delta > 0 THEN 'sale'
                   ELSE 'restore' END,
              -rec.delta, s.invoice_no,
              'Sale full edit quantity change: ' || trim(_reason),
              auth.uid());
    END LOOP;
    DELETE FROM public.device_warranties WHERE sale_id = s.id;
    DELETE FROM public.sale_items WHERE sale_id = s.id;
    FOR rec IN SELECT e AS line
                 FROM jsonb_array_elements(v_lines) e LOOP
      INSERT INTO public.sale_items
        (sale_id, item_id, product_id, qty, price, unit_cost)
      VALUES (s.id,
        nullif(rec.line->>'item_id','')::uuid,
        nullif(rec.line->>'product_id','')::uuid,
        (rec.line->>'qty')::integer,
        (rec.line->>'price')::numeric,
        CASE WHEN nullif(rec.line->>'product_id','') IS NOT NULL
             THEN (SELECT avg_cost FROM public.accessory_stock
                    WHERE product_id =
                      (rec.line->>'product_id')::uuid
                      AND branch_id = v_branch) END);
    END LOOP;
    UPDATE public.inventory_items i
       SET status = 'sold', branch_id = v_branch
     WHERE i.id IN (SELECT (e->>'item_id')::uuid
                      FROM jsonb_array_elements(v_lines) e
                     WHERE nullif(e->>'item_id','') IS NOT NULL);
  ELSIF v_branch <> s.branch_id THEN
    UPDATE public.inventory_items i SET branch_id = v_branch
     WHERE i.id IN (SELECT si.item_id FROM public.sale_items si
                     WHERE si.sale_id = s.id
                       AND si.item_id IS NOT NULL);
  END IF;

  UPDATE public.sales SET
    branch_id = v_branch,
    customer_id = v_customer,
    subtotal = v_subtotal,
    discount = v_discount,
    down_payment_discount = v_dp_discount,
    total = v_total,
    paid = v_paid,
    payment_method = v_method,
    due_date = CASE WHEN _patch ? 'due_date'
      THEN nullif(_patch->>'due_date','')::date ELSE due_date END,
    discount_reason = CASE WHEN _patch ? 'discount_reason'
      THEN nullif(trim(_patch->>'discount_reason'), '')
      ELSE discount_reason END,
    created_at = v_created
  WHERE id = s.id;

  -- Cash-book primary income row follows paid/method/date/branch.
  IF s.sale_type <> 'retailer_credit' THEN
    SELECT count(*) INTO v_tx_count FROM public.transactions
     WHERE ref_id = s.id AND kind = 'income'
       AND category IN ('Sales','Down payment','Accessory sale',
                        'Button phone sale');
    IF v_tx_count > 1 AND (v_paid <> s.paid
        OR v_method <> s.payment_method
        OR v_created <> s.created_at
        OR v_branch <> s.branch_id) THEN
      RAISE EXCEPTION
        'This sale has multiple cash-book income rows — correct them from Accounts/Audit first, then edit';
    END IF;
    IF v_tx_count = 1 THEN
      IF v_paid = 0 THEN
        DELETE FROM public.transactions
         WHERE ref_id = s.id AND kind = 'income'
           AND category IN ('Sales','Down payment',
                            'Accessory sale','Button phone sale');
      ELSE
        UPDATE public.transactions SET
          amount = v_paid, method = v_method,
          branch_id = v_branch,
          created_at = CASE WHEN _patch ? 'day'
                            THEN v_created ELSE created_at END
        WHERE ref_id = s.id AND kind = 'income'
          AND category IN ('Sales','Down payment',
                           'Accessory sale','Button phone sale');
      END IF;
    ELSIF v_paid > 0 THEN
      INSERT INTO public.transactions
        (branch_id, kind, category, amount, note, ref_id, method,
         created_by, created_at)
      VALUES (v_branch, 'income',
        CASE WHEN s.sale_type = 'installment'
             THEN 'Down payment' ELSE 'Sales' END,
        v_paid, 'Sale full edit ' || s.invoice_no, s.id,
        v_method, auth.uid(), v_created);
    END IF;
  END IF;

  -- Partner receivable / plain kisti plan.
  IF s.sale_type = 'installment' AND fc.id IS NOT NULL THEN
    IF fc.status = 'settled' THEN
      v_net_after := public.move_finance_settlement_rows(
        fc.id, v_subtotal - v_down_base);
      v_commission := greatest(
        (v_subtotal - v_down_base) - v_net_after, 0);
    ELSE
      v_commission := fc.commission;
    END IF;
    UPDATE public.finance_cases SET
      partner_id = coalesce(
        nullif(_patch->>'partner_id','')::uuid, partner_id),
      payer_name = CASE WHEN _patch ? 'payer_name'
        THEN nullif(trim(_patch->>'payer_name'), '')
        ELSE payer_name END,
      ref_no = CASE WHEN _patch ? 'ref_no'
        THEN nullif(trim(_patch->>'ref_no'), '') ELSE ref_no END,
      customer_name = coalesce(
        (SELECT name FROM public.customers WHERE id = v_customer),
        customer_name),
      amount = v_subtotal - v_down_base,
      commission = v_commission,
      branch_id = v_branch
    WHERE id = fc.id;
    UPDATE public.finance_partner_ledger SET partner_id = coalesce(
        nullif(_patch->>'partner_id','')::uuid, partner_id)
     WHERE case_id = fc.id;
  END IF;
  IF s.sale_type = 'installment' AND plan.id IS NOT NULL THEN
    v_financed := v_total - v_paid;
    UPDATE public.installment_plans SET
      financed_amount = v_financed, down_payment = v_paid,
      customer_id = coalesce(v_customer, customer_id),
      branch_id = v_branch,
      monthly_amount = CASE WHEN months > 0
        THEN round(v_financed / months, 2) ELSE monthly_amount END
    WHERE id = plan.id;
    -- Scale unpaid installments to the new financed remainder.
    IF v_financed - v_collected_inst >= 0 THEN
      UPDATE public.installments x SET amount = CASE
        WHEN x.paid_amount >= x.amount THEN x.amount
        ELSE x.paid_amount + round(
          (x.amount - x.paid_amount)
          * (v_financed - v_collected_inst)
          / nullif((SELECT sum(y.amount - y.paid_amount)
                      FROM public.installments y
                     WHERE y.plan_id = plan.id
                       AND NOT y.cancelled
                       AND y.amount > y.paid_amount), 0), 2)
        END
      WHERE x.plan_id = plan.id AND NOT x.cancelled;
    END IF;
  END IF;

  -- Retailer ledger debit follows total/date.
  IF s.sale_type = 'retailer_credit' THEN
    UPDATE public.retailer_ledger SET
      debit = v_total,
      entry_date = CASE WHEN _patch ? 'day' THEN v_day
                        ELSE entry_date END
    WHERE sale_id = s.id AND entry_type = 'sale';
    IF s.assignment_id IS NOT NULL THEN
      PERFORM public.recompute_retailer_ledger(s.assignment_id);
    END IF;
    -- Unpaid SR commission scales with the corrected total.
    IF s.total > 0 AND v_total <> s.total THEN
      UPDATE public.sr_commission_accruals SET
        amount = round(amount * v_total / s.total, 2),
        base_amount = round(base_amount * v_total / s.total, 2)
      WHERE sale_id = s.id
        AND coalesce(paid_amount,0) = 0 AND payout_id IS NULL;
    END IF;
  END IF;

  -- Policy accruals: reverse + re-record pending ones on change.
  IF (v_lines_changed OR v_total_changed) AND EXISTS (
      SELECT 1 FROM public.policy_accruals
       WHERE sale_id = s.id
         AND status NOT IN ('reversed','rejected')) THEN
    PERFORM public.reverse_policy_accruals_for_sale(
      s.id, 'Sale full edit: ' || trim(_reason));
    PERFORM public.record_policy_accruals_for_sale(
      s.id, false, NULL);
  END IF;

  PERFORM public.audit_crud_edit('update_sale_full', s.id, v_old,
    jsonb_build_object('subtotal', v_subtotal, 'discount',
      v_discount, 'down_payment_discount', v_dp_discount,
      'total', v_total, 'paid', v_paid, 'method', v_method,
      'branch_id', v_branch, 'customer_id', v_customer,
      'lines', v_lines),
    trim(_reason));
  RETURN public.get_sale_detail(s.id);
END $$;
REVOKE ALL ON FUNCTION public.update_sale_full(uuid, jsonb, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_sale_full(uuid, jsonb, text)
  TO authenticated;

-- ------------------------------------------------ update purchase full
-- Patch: {supplier_id, supplier_invoice, note, day, due_date,
--  branch_id, lines:[{id?,item_id?,product_id?,qty,cost,returned?}],
--  payments:[{amount,method,day?}]}
-- Total = sum(qty*cost); returned = sum(returned line cost);
-- paid = sum(payments) when payments present.
CREATE OR REPLACE FUNCTION public.update_purchase_full(
  _purchase uuid, _patch jsonb, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  p public.purchases;
  v_old jsonb;
  v_lines jsonb;
  v_payments jsonb;
  v_total numeric;
  v_returned numeric;
  v_paid numeric;
  v_supplier uuid;
  v_branch uuid;
  v_created timestamptz;
  v_day date;
  rec record;
  v_has_supplier_money boolean;
  v_has_po boolean;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can fully edit a purchase'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to edit a purchase';
  END IF;
  IF _patch IS NULL OR jsonb_typeof(_patch) <> 'object' THEN
    RAISE EXCEPTION 'Edit details are required';
  END IF;
  SELECT * INTO p FROM public.purchases
   WHERE id = _purchase FOR UPDATE;
  IF p.id IS NULL THEN RAISE EXCEPTION 'Purchase not found'; END IF;
  v_old := to_jsonb(p) || jsonb_build_object('items', coalesce((
    SELECT jsonb_agg(to_jsonb(pi)) FROM public.purchase_items pi
     WHERE pi.purchase_id = p.id), '[]'::jsonb),
    'payments', coalesce((SELECT jsonb_agg(to_jsonb(pp))
      FROM public.purchase_payments pp
     WHERE pp.purchase_id = p.id), '[]'::jsonb));

  v_supplier := coalesce(
    nullif(_patch->>'supplier_id','')::uuid, p.supplier_id);
  IF NOT EXISTS (SELECT 1 FROM public.suppliers
                  WHERE id = v_supplier) THEN
    RAISE EXCEPTION 'Supplier not found';
  END IF;
  v_branch := coalesce(nullif(_patch->>'branch_id','')::uuid,
                       p.branch_id);
  IF NOT EXISTS (SELECT 1 FROM public.branches
                  WHERE id = v_branch AND active) THEN
    RAISE EXCEPTION 'Select an active branch';
  END IF;
  v_created := p.created_at;
  IF _patch ? 'day' AND nullif(_patch->>'day','') IS NOT NULL THEN
    v_day := (_patch->>'day')::date;
    IF v_day > (now() AT TIME ZONE 'Asia/Dhaka')::date THEN
      RAISE EXCEPTION 'Purchase date cannot be in the future';
    END IF;
    v_created := ((v_day::timestamp + time '12:00')
                  AT TIME ZONE 'Asia/Dhaka');
  END IF;
  v_has_supplier_money :=
    EXISTS (SELECT 1 FROM public.supplier_entry_allocations
             WHERE purchase_id = p.id)
    OR EXISTS (SELECT 1 FROM public.purchase_payments
                WHERE purchase_id = p.id
                  AND supplier_entry_id IS NOT NULL);
  IF v_has_supplier_money AND (
      v_supplier <> p.supplier_id OR _patch ? 'payments') THEN
    RAISE EXCEPTION
      'This purchase has supplier-account payments/allocations — reverse them from Supplier Accounts first, then change supplier or payment split';
  END IF;
  v_has_po := EXISTS (SELECT 1 FROM public.purchase_order_receipts
                       WHERE purchase_id = p.id);

  IF _patch ? 'lines' THEN
    v_lines := _patch->'lines';
    IF jsonb_typeof(v_lines) <> 'array'
       OR jsonb_array_length(v_lines) = 0 THEN
      RAISE EXCEPTION 'A purchase needs at least one item line';
    END IF;
    SELECT coalesce(sum((e->>'qty')::integer
                        * (e->>'cost')::numeric), 0),
           coalesce(sum(CASE WHEN coalesce(
                              (e->>'returned')::boolean, false)
                             THEN (e->>'qty')::integer
                                  * (e->>'cost')::numeric
                             ELSE 0 END), 0)
      INTO v_total, v_returned
      FROM jsonb_array_elements(v_lines) e;
    -- Sold / transferred / service IMEI cannot be removed/swapped.
    FOR rec IN
      SELECT pi.item_id, i.imei, i.status
        FROM public.purchase_items pi
        JOIN public.inventory_items i ON i.id = pi.item_id
       WHERE pi.purchase_id = p.id AND pi.item_id IS NOT NULL
         AND pi.item_id NOT IN (
           SELECT (e->>'item_id')::uuid
             FROM jsonb_array_elements(v_lines) e
            WHERE nullif(e->>'item_id','') IS NOT NULL)
    LOOP
      IF rec.status IN ('sold','in_transit','in_claim')
         OR EXISTS (SELECT 1 FROM public.sale_items si
                     WHERE si.item_id = rec.item_id)
         OR EXISTS (SELECT 1 FROM public.transfer_items ti
                     WHERE ti.item_id = rec.item_id)
         OR EXISTS (SELECT 1 FROM public.service_cases sc
                     WHERE sc.item_id = rec.item_id) THEN
        RAISE EXCEPTION
          'IMEI % is already sold/transferred/in service — it cannot be removed from this purchase. Delete/return that sale or transfer first (cost can still be corrected)',
          rec.imei;
      END IF;
      IF v_has_po THEN
        RAISE EXCEPTION
          'This purchase was received against a purchase order — received items cannot be removed here; correct cost/qty or reverse the PO receipt first';
      END IF;
    END LOOP;
    FOR rec IN SELECT e AS line
                 FROM jsonb_array_elements(v_lines) e LOOP
      IF coalesce((rec.line->>'qty')::integer, 0) <= 0
         OR coalesce((rec.line->>'cost')::numeric, -1) < 0 THEN
        RAISE EXCEPTION
          'Every line needs quantity above zero and cost at least zero';
      END IF;
      IF nullif(rec.line->>'item_id','') IS NOT NULL THEN
        IF (rec.line->>'qty')::integer <> 1 THEN
          RAISE EXCEPTION 'An IMEI phone line quantity must be 1';
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM public.inventory_items i
             WHERE i.id = (rec.line->>'item_id')::uuid
               AND (EXISTS (SELECT 1 FROM public.purchase_items pi
                             WHERE pi.purchase_id = p.id
                               AND pi.item_id = i.id)
                    OR (i.status = 'in_stock'
                        AND i.branch_id = v_branch
                        AND NOT EXISTS (
                          SELECT 1 FROM public.purchase_items pi2
                           WHERE pi2.item_id = i.id)))) THEN
          RAISE EXCEPTION
            'IMEI % cannot be added: it is not free in-stock in this branch or already belongs to another purchase',
            coalesce((SELECT imei FROM public.inventory_items
                       WHERE id = (rec.line->>'item_id')::uuid),
                     rec.line->>'item_id');
        END IF;
      ELSIF nullif(rec.line->>'product_id','') IS NOT NULL THEN
        IF NOT public.is_quantity_product(
             (rec.line->>'product_id')::uuid) THEN
          RAISE EXCEPTION
            'Product % is an IMEI product — add it by IMEI, not quantity',
            coalesce((SELECT brand || ' ' || model
                        FROM public.products
                       WHERE id = (rec.line->>'product_id')::uuid),
                     rec.line->>'product_id');
        END IF;
      ELSE
        RAISE EXCEPTION 'Every line needs an IMEI item or a product';
      END IF;
    END LOOP;
    IF (SELECT count(*) FROM jsonb_array_elements(v_lines) e
         WHERE nullif(e->>'item_id','') IS NOT NULL)
       <> (SELECT count(DISTINCT e->>'item_id')
             FROM jsonb_array_elements(v_lines) e
            WHERE nullif(e->>'item_id','') IS NOT NULL) THEN
      RAISE EXCEPTION 'The same IMEI appears twice in this purchase';
    END IF;
  ELSE
    v_total := p.total;
    v_returned := p.returned;
  END IF;
  IF v_total < 0 OR v_returned < 0 OR v_returned > v_total THEN
    RAISE EXCEPTION 'Purchase total/returned amounts are invalid';
  END IF;

  IF _patch ? 'payments' THEN
    v_payments := _patch->'payments';
    IF jsonb_typeof(v_payments) <> 'array' THEN
      RAISE EXCEPTION 'Payments must be a list';
    END IF;
    SELECT coalesce(sum((e->>'amount')::numeric), 0) INTO v_paid
      FROM jsonb_array_elements(v_payments) e;
    FOR rec IN SELECT e AS pay
                 FROM jsonb_array_elements(v_payments) e LOOP
      IF coalesce((rec.pay->>'amount')::numeric, 0) <= 0
         OR coalesce(rec.pay->>'method','cash') NOT IN
            ('cash','bkash','nagad','bank','rocket','card',
             'online','cheque') THEN
        RAISE EXCEPTION
          'Every payment needs an amount above zero and a valid method';
      END IF;
    END LOOP;
  ELSE
    v_paid := p.paid;
  END IF;
  IF v_paid < 0 OR v_paid > v_total - v_returned THEN
    RAISE EXCEPTION
      'Paid % cannot exceed purchase total minus returned % — reduce payment or increase lines first',
      v_paid, v_total - v_returned;
  END IF;
  IF v_has_supplier_money AND v_total - v_returned < p.paid THEN
    RAISE EXCEPTION
      'New purchase value is below supplier-account money already allocated — reverse the allocation from Supplier Accounts first';
  END IF;

  -- Apply lines with quantity-stock delta + IMEI cost sync.
  IF _patch ? 'lines' THEN
    FOR rec IN
      SELECT product_id, sum(delta)::integer AS delta,
             max(cost) AS cost FROM (
        SELECT (e->>'product_id')::uuid AS product_id,
               CASE WHEN coalesce((e->>'returned')::boolean,false)
                    THEN 0 ELSE (e->>'qty')::integer END AS delta,
               (e->>'cost')::numeric AS cost
          FROM jsonb_array_elements(v_lines) e
         WHERE nullif(e->>'product_id','') IS NOT NULL
        UNION ALL
        SELECT pi.product_id,
               CASE WHEN pi.returned THEN 0 ELSE -pi.qty END,
               pi.cost
          FROM public.purchase_items pi
         WHERE pi.purchase_id = p.id AND pi.product_id IS NOT NULL
      ) d GROUP BY product_id HAVING sum(delta) <> 0
    LOOP
      BEGIN
        PERFORM public.accessory_apply_delta(
          rec.product_id, v_branch, rec.delta, 0,
          CASE WHEN rec.delta > 0 THEN rec.cost END);
      EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION
          'Quantity stock cannot be reduced that much for % — some pieces are already sold/issued. Delete/return those sales first',
          coalesce((SELECT brand || ' ' || model
                      FROM public.products
                     WHERE id = rec.product_id),
                   rec.product_id::text);
      END;
      INSERT INTO public.accessory_movements
        (product_id, branch_id, movement_type, qty_delta,
         unit_cost, reference, reason, created_by)
      VALUES (rec.product_id, v_branch,
              CASE WHEN rec.delta > 0 THEN 'in'
                   ELSE 'adjust_out' END,
              rec.delta, rec.cost, p.supplier_invoice,
              'Purchase full edit quantity change: '
                || trim(_reason), auth.uid());
    END LOOP;
    DELETE FROM public.purchase_items WHERE purchase_id = p.id;
    FOR rec IN SELECT e AS line
                 FROM jsonb_array_elements(v_lines) e LOOP
      INSERT INTO public.purchase_items
        (purchase_id, item_id, product_id, qty, cost, returned)
      VALUES (p.id,
        nullif(rec.line->>'item_id','')::uuid,
        nullif(rec.line->>'product_id','')::uuid,
        (rec.line->>'qty')::integer,
        (rec.line->>'cost')::numeric,
        coalesce((rec.line->>'returned')::boolean, false));
      IF nullif(rec.line->>'item_id','') IS NOT NULL THEN
        UPDATE public.inventory_items SET
          purchase_price = (rec.line->>'cost')::numeric,
          supplier_id = v_supplier,
          branch_id = CASE WHEN status = 'in_stock'
                           THEN v_branch ELSE branch_id END
        WHERE id = (rec.line->>'item_id')::uuid;
      END IF;
    END LOOP;
  END IF;

  UPDATE public.purchases SET
    supplier_id = v_supplier,
    branch_id = v_branch,
    supplier_invoice = CASE WHEN _patch ? 'supplier_invoice'
      THEN nullif(trim(_patch->>'supplier_invoice'), '')
      ELSE supplier_invoice END,
    note = CASE WHEN _patch ? 'note'
      THEN nullif(trim(_patch->>'note'), '') ELSE note END,
    due_date = CASE WHEN _patch ? 'due_date'
      THEN nullif(_patch->>'due_date','')::date ELSE due_date END,
    total = v_total, returned = v_returned, paid = v_paid,
    created_at = v_created
  WHERE id = p.id;

  -- Payment split replacement (non-supplier-account only, guarded).
  IF _patch ? 'payments' THEN
    DELETE FROM public.purchase_payments
     WHERE purchase_id = p.id AND supplier_entry_id IS NULL
       AND amount > 0;
    DELETE FROM public.transactions
     WHERE ref_id = p.id AND kind = 'expense'
       AND category = 'Purchase payment';
    FOR rec IN SELECT e AS pay
                 FROM jsonb_array_elements(v_payments) e LOOP
      INSERT INTO public.purchase_payments
        (purchase_id, amount, method, created_by, created_at)
      VALUES (p.id, (rec.pay->>'amount')::numeric,
        coalesce(nullif(rec.pay->>'method',''), 'cash'),
        auth.uid(),
        CASE WHEN nullif(rec.pay->>'day','') IS NOT NULL
             THEN (((rec.pay->>'day')::date::timestamp
                    + time '12:00') AT TIME ZONE 'Asia/Dhaka')
             ELSE v_created END);
      INSERT INTO public.transactions
        (branch_id, kind, category, amount, note, ref_id, method,
         created_by, created_at)
      VALUES (v_branch, 'expense', 'Purchase payment',
        (rec.pay->>'amount')::numeric,
        'Supplier payment (full edit)', p.id,
        coalesce(nullif(rec.pay->>'method',''), 'cash'),
        auth.uid(),
        CASE WHEN nullif(rec.pay->>'day','') IS NOT NULL
             THEN (((rec.pay->>'day')::date::timestamp
                    + time '12:00') AT TIME ZONE 'Asia/Dhaka')
             ELSE v_created END);
    END LOOP;
  ELSIF v_branch <> p.branch_id OR v_created <> p.created_at THEN
    UPDATE public.transactions SET branch_id = v_branch,
      created_at = CASE WHEN _patch ? 'day' THEN v_created
                        ELSE created_at END
     WHERE ref_id = p.id;
  END IF;

  PERFORM public.audit_crud_edit('update_purchase_full', p.id,
    v_old, jsonb_build_object('supplier_id', v_supplier,
      'branch_id', v_branch, 'total', v_total,
      'returned', v_returned, 'paid', v_paid,
      'lines', v_lines, 'payments', v_payments),
    trim(_reason));
  RETURN public.get_purchase_detail(p.id);
END $$;
REVOKE ALL ON FUNCTION public.update_purchase_full(
  uuid, jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_purchase_full(
  uuid, jsonb, text) TO authenticated;

-- ------------------------------------- quantity-safe delete / return
-- Rename current bodies to *_0129_inner once; wrappers add
-- quantity-stock reversal + retailer routing. Re-run is a no-op
-- for renames (inner already exists) and CREATE OR REPLACE for
-- wrappers.
DO $$
BEGIN
  IF to_regprocedure(
       'public.delete_sale_0129_inner(uuid,text,boolean)') IS NULL
     AND to_regprocedure(
       'public.delete_sale(uuid,text,boolean)') IS NOT NULL THEN
    ALTER FUNCTION public.delete_sale(uuid, text, boolean)
      RENAME TO delete_sale_0129_inner;
  END IF;
  IF to_regprocedure(
       'public.delete_purchase_0129_inner(uuid,text,boolean)')
       IS NULL
     AND to_regprocedure(
       'public.delete_purchase(uuid,text,boolean)') IS NOT NULL THEN
    ALTER FUNCTION public.delete_purchase(uuid, text, boolean)
      RENAME TO delete_purchase_0129_inner;
  END IF;
  IF to_regprocedure(
       'public.return_sale_0129_inner(uuid,text,text,boolean,text)')
       IS NULL
     AND to_regprocedure(
       'public.return_sale(uuid,text,text,boolean,text)')
       IS NOT NULL THEN
    ALTER FUNCTION public.return_sale(
      uuid, text, text, boolean, text)
      RENAME TO return_sale_0129_inner;
  END IF;
  IF to_regprocedure(
       'public.return_retailer_credit_sale_0129_inner(uuid,text,text)')
       IS NULL
     AND to_regprocedure(
       'public.return_retailer_credit_sale(uuid,text,text)')
       IS NOT NULL THEN
    ALTER FUNCTION public.return_retailer_credit_sale(
      uuid, text, text)
      RENAME TO return_retailer_credit_sale_0129_inner;
  END IF;
  IF to_regprocedure(
       'public.delete_retailer_credit_sale_0129_inner(uuid,text)')
       IS NULL
     AND to_regprocedure(
       'public.delete_retailer_credit_sale(uuid,text)')
       IS NOT NULL THEN
    ALTER FUNCTION public.delete_retailer_credit_sale(uuid, text)
      RENAME TO delete_retailer_credit_sale_0129_inner;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.delete_sale_0129_inner(
  uuid, text, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.delete_purchase_0129_inner(
  uuid, text, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.return_sale_0129_inner(
  uuid, text, text, boolean, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.return_retailer_credit_sale_0129_inner(
  uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.delete_retailer_credit_sale_0129_inner(
  uuid, text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.delete_sale(
  _sale uuid, _reason text, _force_paid boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE s public.sales; v_qty jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete a sale'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO s FROM public.sales WHERE id = _sale;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Sale not found'; END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'product_id', product_id, 'qty', qty,
           'unit_cost', unit_cost)), '[]'::jsonb)
    INTO v_qty FROM (
      SELECT product_id, sum(qty)::integer AS qty,
             max(unit_cost) AS unit_cost
        FROM public.sale_items
       WHERE sale_id = _sale AND product_id IS NOT NULL
       GROUP BY product_id) q;
  IF s.sale_type = 'retailer_credit' THEN
    IF s.paid > 0 AND NOT coalesce(_force_paid, false) THEN
      RAISE EXCEPTION
        'Cannot delete sale % with ৳% already paid — confirm force delete to remove the paid money',
        s.invoice_no, s.paid;
    END IF;
    PERFORM public.delete_retailer_credit_sale_0129_inner(
      _sale, _reason);
  ELSE
    PERFORM public.delete_sale_0129_inner(
      _sale, _reason, _force_paid);
  END IF;
  -- Quantity stock back: retailer delete inner does not return
  -- first, so restore here. Generic delete inner calls the
  -- return_sale wrapper, which already restored quantity (and an
  -- already-returned sale was restored at return time).
  IF s.sale_type = 'retailer_credit'
     AND s.status <> 'returned' THEN
    DECLARE rec record;
    BEGIN
      FOR rec IN SELECT * FROM jsonb_to_recordset(v_qty)
                   AS x(product_id uuid, qty integer,
                        unit_cost numeric) LOOP
        PERFORM public.accessory_apply_delta(
          rec.product_id, s.branch_id, rec.qty, 0,
          rec.unit_cost);
        INSERT INTO public.accessory_movements
          (product_id, branch_id, movement_type, qty_delta,
           unit_cost, reference, reason, created_by)
        VALUES (rec.product_id, s.branch_id, 'restore', rec.qty,
                rec.unit_cost, s.invoice_no,
                'Sale delete quantity restore: ' || trim(_reason),
                auth.uid());
      END LOOP;
    END;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.delete_sale(uuid, text, boolean)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_sale(uuid, text, boolean)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_purchase(
  _purchase uuid, _reason text, _force_paid boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE p public.purchases; v_qty jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete a purchase'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO p FROM public.purchases WHERE id = _purchase;
  IF p.id IS NULL THEN RAISE EXCEPTION 'Purchase not found'; END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'product_id', product_id, 'qty', qty, 'cost', cost)),
         '[]'::jsonb)
    INTO v_qty FROM (
      SELECT product_id, sum(qty)::integer AS qty,
             max(cost) AS cost
        FROM public.purchase_items
       WHERE purchase_id = _purchase AND product_id IS NOT NULL
         AND NOT returned
       GROUP BY product_id) q;
  -- Clear sold-quantity message before any mutation.
  DECLARE rec record; v_have integer;
  BEGIN
    FOR rec IN SELECT * FROM jsonb_to_recordset(v_qty)
                 AS x(product_id uuid, qty integer,
                      cost numeric) LOOP
      SELECT coalesce(qty_on_hand,0) INTO v_have
        FROM public.accessory_stock
       WHERE product_id = rec.product_id
         AND branch_id = p.branch_id;
      IF coalesce(v_have,0) < rec.qty THEN
        RAISE EXCEPTION
          'Cannot delete this purchase: % quantity stock is only % pcs here but the purchase brought % pcs — some are already sold/issued. Delete/return those sales first, then delete the purchase',
          coalesce((SELECT brand || ' ' || model
                      FROM public.products
                     WHERE id = rec.product_id),
                   rec.product_id::text),
          coalesce(v_have,0), rec.qty;
      END IF;
    END LOOP;
  END;
  PERFORM public.delete_purchase_0129_inner(
    _purchase, _reason, _force_paid);
  DECLARE rec record;
  BEGIN
    FOR rec IN SELECT * FROM jsonb_to_recordset(v_qty)
                 AS x(product_id uuid, qty integer,
                      cost numeric) LOOP
      PERFORM public.accessory_apply_delta(
        rec.product_id, p.branch_id, -rec.qty, 0, NULL);
      INSERT INTO public.accessory_movements
        (product_id, branch_id, movement_type, qty_delta,
         unit_cost, reference, reason, created_by)
      VALUES (rec.product_id, p.branch_id, 'adjust_out',
              -rec.qty, rec.cost, _purchase::text,
              'Purchase delete quantity removal: '
                || trim(_reason), auth.uid());
    END LOOP;
  END;
END $$;
REVOKE ALL ON FUNCTION public.delete_purchase(uuid, text, boolean)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_purchase(
  uuid, text, boolean) TO authenticated;

CREATE OR REPLACE FUNCTION public.return_sale(
  _sale uuid, _reason text, _method text,
  _partner_refund_confirmed boolean,
  _partner_refund_method text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE s public.sales;
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale;
  PERFORM public.return_sale_0129_inner(
    _sale, _reason, _method, _partner_refund_confirmed,
    _partner_refund_method);
  IF s.id IS NOT NULL AND s.status <> 'returned' THEN
    PERFORM public.crud0129_restore_sale_quantity(
      _sale, s.invoice_no, s.branch_id, trim(_reason));
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.return_sale(
  uuid, text, text, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.return_sale(
  uuid, text, text, boolean, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.return_retailer_credit_sale(
  _sale uuid, _reason text, _refund_method text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE s public.sales;
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale;
  PERFORM public.return_retailer_credit_sale_0129_inner(
    _sale, _reason, _refund_method);
  IF s.id IS NOT NULL AND s.status <> 'returned' THEN
    PERFORM public.crud0129_restore_sale_quantity(
      _sale, s.invoice_no, s.branch_id, trim(_reason));
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.return_retailer_credit_sale(
  uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.return_retailer_credit_sale(
  uuid, text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_retailer_credit_sale(
  _sale uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE s public.sales; v_qty jsonb;
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale;
  IF s.id IS NULL THEN
    RAISE EXCEPTION 'Retailer credit sale not found';
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'product_id', product_id, 'qty', qty,
           'unit_cost', unit_cost)), '[]'::jsonb)
    INTO v_qty FROM (
      SELECT product_id, sum(qty)::integer AS qty,
             max(unit_cost) AS unit_cost
        FROM public.sale_items
       WHERE sale_id = _sale AND product_id IS NOT NULL
       GROUP BY product_id) q;
  PERFORM public.delete_retailer_credit_sale_0129_inner(
    _sale, _reason);
  IF s.status <> 'returned' THEN
    DECLARE rec record;
    BEGIN
      FOR rec IN SELECT * FROM jsonb_to_recordset(v_qty)
                   AS x(product_id uuid, qty integer,
                        unit_cost numeric) LOOP
        PERFORM public.accessory_apply_delta(
          rec.product_id, s.branch_id, rec.qty, 0,
          rec.unit_cost);
        INSERT INTO public.accessory_movements
          (product_id, branch_id, movement_type, qty_delta,
           unit_cost, reference, reason, created_by)
        VALUES (rec.product_id, s.branch_id, 'restore', rec.qty,
                rec.unit_cost, s.invoice_no,
                'Retailer sale delete quantity restore: '
                  || trim(_reason), auth.uid());
      END LOOP;
    END;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.delete_retailer_credit_sale(
  uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_retailer_credit_sale(
  uuid, text) TO authenticated;

-- Verification (fail the migration if anything is missing).
DO $$
BEGIN
  IF to_regprocedure('public.get_sale_detail(uuid)') IS NULL
     OR to_regprocedure('public.get_purchase_detail(uuid)') IS NULL
     OR to_regprocedure(
          'public.update_sale_full(uuid,jsonb,text)') IS NULL
     OR to_regprocedure(
          'public.update_purchase_full(uuid,jsonb,text)') IS NULL
     OR to_regprocedure(
          'public.delete_sale_0129_inner(uuid,text,boolean)')
        IS NULL
     OR to_regprocedure(
          'public.delete_purchase_0129_inner(uuid,text,boolean)')
        IS NULL THEN
    RAISE EXCEPTION '0129 NOT APPLIED: a detail/full-CRUD function is missing';
  END IF;
END $$;

-- SR consignment route-sale rows expose their sale id so the
-- detailed invoice opens from the consignment page too.
DO $$
DECLARE v_def text; v_new text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proname = 'get_sr_consignment_dashboard';
  v_new := replace(v_def,
    '''accessory_invoice_no'', cs.accessory_invoice_no,',
    '''accessory_invoice_no'', cs.accessory_invoice_no,
               ''sale_id'', cs.sale_id,
               ''accessory_sale_id'', cs.accessory_sale_id,');
  IF v_new <> v_def THEN EXECUTE v_new; END IF;
END $$;
