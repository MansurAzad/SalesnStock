-- 0076 — full-CRUD Phase 3: cash-sale edit (plan §4.3).
--
-- Until now a cash sale had no edit at all — a wrong discount, method or
-- date, or a wrong IMEI on the invoice, could only be fixed by
-- delete_sale (0045/0053, full cascade delete + re-enter, losing the
-- invoice number). Two new RPCs, both Super Admin only (server gate
-- has_role(auth.uid(), 'super_admin') first, 0062 template), _reason
-- required, FOR UPDATE locks, single transaction, exactly one
-- audit_logs row via audit_crud_edit (0071) with old/new JSON of the
-- changed fields only:
--
--   update_cash_sale(_sale, _discount, _method, _day, _reason)
--     Only sale_type = 'cash' sales with status <> 'returned'
--     (partner-financed and returned sales are refused). Editable:
--     discount, payment method, date. total = subtotal - discount and
--     paid = total (cash sales are always fully paid); the sales row
--     AND the single 'Sales' transactions row (ref_id = sale) move
--     together — amount, method AND created_at — so the day book
--     (which buckets transactions by Dhaka day and method, 0024/0054)
--     and the sale list (which buckets sales by created_at) never
--     disagree about which day the money landed on. _discount NULL
--     keeps the stored discount; _method NULL/blank keeps the stored
--     method; _day NULL keeps created_at. _day moves created_at to
--     that Dhaka day at noon, future dates rejected (0072 pattern).
--     The discount is measured exactly like create_sale (0054): the
--     stored sales.discount is the EFFECTIVE discount
--     (catalogue subtotal - total, floored at 0), the branch
--     max_discount_pct limit applies to it, and over-limit or
--     below-cost needs can_approve_branch (a Super Admin passes —
--     can_write_hq — and is recorded as discount_approved_by) plus a
--     reason (every edit already requires _reason). The branch and
--     the invoice number are never touched.
--   update_cash_sale_items(_sale, _old_item, _new_item, _reason)
--     One IMEI swap at a time (a separate function, not inside
--     update_cash_sale — the stock move is a different kind of
--     change from a money edit). The old item sold -> in_stock (the
--     movement trigger, 0025, writes the row; the context set just
--     before the update names it 'adjustment' with an SWP- voucher,
--     exactly like adjust_inventory's 'add'), the new item
--     in_stock -> sold (FOR UPDATE lock, 0017's row-lock pattern
--     against double-sale; the trigger writes the 'sale' row, its
--     ref looked up from the sale_items row that was already
--     repointed). The sale_items row changes item + price;
--     subtotal/total/paid are recomputed from the new catalogue
--     subtotal with the stored (effective) discount carried over
--     unchanged; the transactions row moves to the new paid; the
--     device_warranties row moves from the old item to the new one
--     (0036's trigger-written row — direct UPDATE, not a new row).
--     REJECTED when a service case exists on the sale (0045's rule),
--     when the sale is returned, when the new item is not in_stock
--     in the sale's branch, or when the sale somehow owns a finance
--     case / installment plan (a cash sale never has one — defence
--     in depth, 0062's hybrid checks). Profit is derived (line price
--     minus purchase_price), so it follows the swap with no extra
--     write; the customer due stays 0 (paid = total, still).
--
-- User decisions (2026-12-10, settled): Super Admin only for every
-- new CRUD RPC; settled/paid records may be edited/deleted; every
-- edit/delete writes a full old→new audit_logs row.

-- -------------------------------------------------- update_cash_sale
CREATE OR REPLACE FUNCTION public.update_cash_sale(
  _sale uuid, _discount numeric, _method text, _day date, _reason text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  s public.sales;
  tx public.transactions;
  v_tx_count int;
  m text;
  v_new_discount numeric;
  v_new_total numeric;
  v_new_created_at timestamptz;
  v_today date;
  v_list_sub numeric := 0;
  v_cost numeric := 0;
  v_maxpct numeric := 0;
  v_eff_discount numeric;
  v_needs_approval boolean;
  v_old jsonb;
  v_new jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can edit a cash sale';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to edit a cash sale';
  END IF;

  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF s.sale_type <> 'cash' THEN
    RAISE EXCEPTION 'Only cash sales can be edited here';
  END IF;
  IF s.status = 'returned' THEN
    RAISE EXCEPTION 'Returned sales cannot be edited';
  END IF;
  -- A cash sale never owns a finance case or an installment plan
  -- (create_sale only writes those for installment sales). If one is
  -- somehow there, refuse rather than desync it (0062's hybrid
  -- checks, same stance).
  IF EXISTS (SELECT 1 FROM public.finance_cases WHERE sale_id = _sale) THEN
    RAISE EXCEPTION 'This sale has a finance case — only cash sales can be edited here';
  END IF;
  IF EXISTS (SELECT 1 FROM public.installment_plans WHERE sale_id = _sale) THEN
    RAISE EXCEPTION 'This sale has an installment plan — only cash sales can be edited here';
  END IF;

  -- The only cash-book entry a cash sale may own is its single
  -- 'Sales' income row, keyed by the sale id (0062's tx-count
  -- check, same stance: refuse rather than silently desync).
  SELECT count(*) INTO v_tx_count FROM public.transactions WHERE ref_id = _sale;
  IF v_tx_count = 0 THEN
    RAISE EXCEPTION 'Sales transaction not found for this sale';
  END IF;
  IF v_tx_count > 1 THEN
    RAISE EXCEPTION 'This sale has unexpected cash-book entries — refusing to edit';
  END IF;
  SELECT * INTO tx FROM public.transactions WHERE ref_id = _sale FOR UPDATE;
  IF tx.kind <> 'income' OR tx.category <> 'Sales' THEN
    RAISE EXCEPTION 'This sale has unexpected cash-book entries — refusing to edit';
  END IF;

  v_new_discount := coalesce(_discount, s.discount);
  IF v_new_discount < 0 THEN
    RAISE EXCEPTION 'Discount cannot be negative';
  END IF;
  IF v_new_discount >= s.subtotal THEN
    RAISE EXCEPTION 'Discount must be less than the sale subtotal';
  END IF;
  v_new_total := s.subtotal - v_new_discount;
  IF v_new_total <= 0 THEN
    RAISE EXCEPTION 'Sale total must be greater than zero';
  END IF;

  m := coalesce(nullif(trim(_method), ''), s.payment_method);
  IF m NOT IN ('cash','bank','bkash','nagad','rocket','card','cheque','online') THEN
    RAISE EXCEPTION 'Unknown payment method %', m;
  END IF;

  v_new_created_at := s.created_at;
  IF _day IS NOT NULL THEN
    v_today := (now() AT TIME ZONE 'Asia/Dhaka')::date;
    IF _day > v_today THEN
      RAISE EXCEPTION 'Sale date cannot be in the future';
    END IF;
    -- Noon on the Dhaka day, so the row lands on that day no matter
    -- which timezone reads it (0029's day boundary is the Dhaka date).
    v_new_created_at := ((_day::timestamp + time '12:00') AT TIME ZONE 'Asia/Dhaka');
  END IF;

  -- The real discount is measured against the catalogue price, never
  -- against a typed figure — create_sale (0054), verbatim.
  SELECT coalesce(sum(p.sale_price), 0) INTO v_list_sub
    FROM public.sale_items si
    JOIN public.inventory_items i ON i.id = si.item_id
    JOIN public.products p ON p.id = i.product_id
   WHERE si.sale_id = _sale;
  SELECT coalesce(sum(i.purchase_price), 0) INTO v_cost
    FROM public.sale_items si
    JOIN public.inventory_items i ON i.id = si.item_id
   WHERE si.sale_id = _sale;
  SELECT coalesce(max_discount_pct, 0) INTO v_maxpct
    FROM public.branches WHERE id = s.branch_id;
  v_eff_discount := greatest(v_list_sub - v_new_total, 0);

  v_needs_approval := (v_eff_discount > round(v_list_sub * v_maxpct / 100, 2))
    OR (v_new_total < v_cost);
  IF v_needs_approval AND NOT public.can_approve_branch(auth.uid(), s.branch_id) THEN
    RAISE EXCEPTION 'Discount above % or below cost needs manager approval', v_maxpct || '%';
  END IF;

  v_old := jsonb_build_object(
    'discount', s.discount, 'total', s.total, 'paid', s.paid,
    'method', s.payment_method,
    'day', (s.created_at AT TIME ZONE 'Asia/Dhaka')::date,
    'created_at', s.created_at,
    'discount_approved_by', s.discount_approved_by
  );
  v_new := jsonb_build_object(
    'discount', v_eff_discount, 'total', v_new_total, 'paid', v_new_total,
    'method', m,
    'day', (v_new_created_at AT TIME ZONE 'Asia/Dhaka')::date,
    'created_at', v_new_created_at,
    'discount_approved_by', CASE
      WHEN v_eff_discount > 0 OR v_new_total < v_cost THEN auth.uid()
      ELSE s.discount_approved_by
    END
  );

  UPDATE public.sales
     SET discount = v_eff_discount,
         total = v_new_total,
         paid = v_new_total,
         payment_method = m,
         created_at = v_new_created_at,
         discount_reason = CASE
           WHEN v_eff_discount > 0 OR v_new_total < v_cost THEN trim(_reason)
           ELSE NULL
         END,
         discount_approved_by = CASE
           WHEN v_eff_discount > 0 OR v_new_total < v_cost THEN auth.uid()
           ELSE discount_approved_by
         END
   WHERE id = _sale;

  -- The cash-book row moves with the sale: same amount as the new
  -- paid, same method, same Dhaka day. A date move that left the
  -- transactions row behind would book the money on the old day
  -- while the sale shows on the new one (plan §8 risk 2).
  UPDATE public.transactions
     SET amount = v_new_total, method = m, created_at = v_new_created_at
   WHERE id = tx.id;

  PERFORM public.audit_crud_edit('update_cash_sale', _sale, v_old, v_new, _reason);

  RETURN _sale;
END;
$$;

REVOKE ALL ON FUNCTION public.update_cash_sale(uuid, numeric, text, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_cash_sale(uuid, numeric, text, date, text) TO authenticated;

-- ------------------------------------------- update_cash_sale_items
CREATE OR REPLACE FUNCTION public.update_cash_sale_items(
  _sale uuid, _old_item uuid, _new_item uuid, _reason text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  s public.sales;
  si public.sale_items;
  tx public.transactions;
  v_tx_count int;
  old_i public.inventory_items;
  new_i public.inventory_items;
  v_old_list numeric;
  v_new_list numeric;
  v_list_sub numeric := 0;
  v_old_cost numeric := 0;
  v_new_cost numeric := 0;
  v_new_list_sub numeric;
  v_new_total numeric;
  v_other_lines numeric := 0;
  v_new_line_price numeric;
  v_maxpct numeric := 0;
  v_needs_approval boolean;
  v_voucher text;
  v_old jsonb;
  v_new jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can swap a sale item';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to swap a sale item';
  END IF;
  IF _old_item = _new_item THEN
    RAISE EXCEPTION 'The replacement phone is the same as the current one';
  END IF;

  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF s.sale_type <> 'cash' THEN
    RAISE EXCEPTION 'Only cash sales can have their items swapped here';
  END IF;
  IF s.status = 'returned' THEN
    RAISE EXCEPTION 'Returned sales cannot be edited';
  END IF;
  -- 0045's rule, verbatim in spirit: a service case on the sale
  -- means the phone is in the workshop — resolve it first.
  IF EXISTS (SELECT 1 FROM public.service_cases WHERE sale_id = _sale) THEN
    RAISE EXCEPTION 'Sale has a service case — resolve the service case first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.finance_cases WHERE sale_id = _sale) THEN
    RAISE EXCEPTION 'This sale has a finance case — only cash sales can have their items swapped here';
  END IF;
  IF EXISTS (SELECT 1 FROM public.installment_plans WHERE sale_id = _sale) THEN
    RAISE EXCEPTION 'This sale has an installment plan — only cash sales can have their items swapped here';
  END IF;

  SELECT * INTO si FROM public.sale_items
   WHERE sale_id = _sale AND item_id = _old_item FOR UPDATE;
  IF si.id IS NULL THEN
    RAISE EXCEPTION 'This sale does not contain that item';
  END IF;

  -- The only cash-book entry a cash sale may own is its single
  -- 'Sales' income row (same check as update_cash_sale).
  SELECT count(*) INTO v_tx_count FROM public.transactions WHERE ref_id = _sale;
  IF v_tx_count = 0 THEN
    RAISE EXCEPTION 'Sales transaction not found for this sale';
  END IF;
  IF v_tx_count > 1 THEN
    RAISE EXCEPTION 'This sale has unexpected cash-book entries — refusing to edit';
  END IF;
  SELECT * INTO tx FROM public.transactions WHERE ref_id = _sale FOR UPDATE;
  IF tx.kind <> 'income' OR tx.category <> 'Sales' THEN
    RAISE EXCEPTION 'This sale has unexpected cash-book entries — refusing to edit';
  END IF;

  -- Lock both stock rows, ordered by id to avoid deadlocks (0017's
  -- row-lock pattern against double-sale).
  PERFORM 1 FROM public.inventory_items
   WHERE id IN (_old_item, _new_item) ORDER BY id FOR UPDATE;
  SELECT * INTO old_i FROM public.inventory_items WHERE id = _old_item;
  SELECT * INTO new_i FROM public.inventory_items WHERE id = _new_item;
  IF old_i.id IS NULL THEN RAISE EXCEPTION 'Current item not found'; END IF;
  IF new_i.id IS NULL THEN RAISE EXCEPTION 'Replacement item not found'; END IF;
  IF old_i.status <> 'sold' THEN
    RAISE EXCEPTION 'The current item is no longer sold';
  END IF;
  IF old_i.branch_id <> s.branch_id THEN
    RAISE EXCEPTION 'The current item is not from this sale''s branch';
  END IF;
  IF new_i.status <> 'in_stock' THEN
    RAISE EXCEPTION 'The replacement item is not in stock';
  END IF;
  IF new_i.branch_id <> s.branch_id THEN
    RAISE EXCEPTION 'The replacement item is not in this sale''s branch';
  END IF;

  -- Recompute from catalogue prices: the new list subtotal, with the
  -- stored (effective) discount carried over unchanged, so the
  -- customer keeps exactly the discount they were given and the new
  -- total moves only by the price difference between the phones.
  SELECT coalesce(sum(p.sale_price), 0), coalesce(sum(i.purchase_price), 0)
    INTO v_list_sub, v_old_cost
    FROM public.sale_items si2
    JOIN public.inventory_items i ON i.id = si2.item_id
    JOIN public.products p ON p.id = i.product_id
   WHERE si2.sale_id = _sale;
  SELECT p.sale_price INTO v_old_list
    FROM public.inventory_items i
    JOIN public.products p ON p.id = i.product_id
   WHERE i.id = _old_item;
  SELECT p.sale_price INTO v_new_list
    FROM public.inventory_items i
    JOIN public.products p ON p.id = i.product_id
   WHERE i.id = _new_item;
  IF v_old_list IS NULL OR v_new_list IS NULL THEN
    RAISE EXCEPTION 'Could not price the swapped phones';
  END IF;
  v_new_list_sub := v_list_sub - v_old_list + v_new_list;
  v_new_total := v_new_list_sub - s.discount;
  IF v_new_total <= 0 THEN
    RAISE EXCEPTION 'Sale total must be greater than zero';
  END IF;
  v_new_cost := v_old_cost - old_i.purchase_price + new_i.purchase_price;

  SELECT coalesce(max_discount_pct, 0) INTO v_maxpct
    FROM public.branches WHERE id = s.branch_id;
  v_needs_approval := (s.discount > round(v_new_list_sub * v_maxpct / 100, 2))
    OR (v_new_total < v_new_cost);
  IF v_needs_approval AND NOT public.can_approve_branch(auth.uid(), s.branch_id) THEN
    RAISE EXCEPTION 'Discount above % or below cost needs manager approval', v_maxpct || '%';
  END IF;

  -- The line prices always add up to the sale total (create_sale's
  -- rule): the swapped line takes the new total minus the other
  -- lines, so the sum stays exact.
  SELECT coalesce(sum(price), 0) INTO v_other_lines
    FROM public.sale_items WHERE sale_id = _sale AND id <> si.id;
  v_new_line_price := v_new_total - v_other_lines;
  IF v_new_line_price <= 0 THEN
    RAISE EXCEPTION 'The replacement phone is too cheap for this sale''s discount';
  END IF;

  v_old := jsonb_build_object(
    'sale_item', si.id, 'old_item', _old_item, 'old_imei', old_i.imei,
    'new_item', _new_item, 'new_imei', new_i.imei,
    'line_price', si.price,
    'subtotal', s.subtotal, 'discount', s.discount,
    'total', s.total, 'paid', s.paid
  );
  v_new := jsonb_build_object(
    'sale_item', si.id, 'old_item', _old_item, 'old_imei', old_i.imei,
    'new_item', _new_item, 'new_imei', new_i.imei,
    'line_price', v_new_line_price,
    'subtotal', v_new_list_sub, 'discount', s.discount,
    'total', v_new_total, 'paid', v_new_total
  );

  -- Repoint the line FIRST: the movement trigger looks the sale up
  -- from sale_items when it writes the new phone's 'sale' row.
  UPDATE public.sale_items
     SET item_id = _new_item, price = v_new_line_price
   WHERE id = si.id;

  -- Old phone back on the shelf. The context names the movement
  -- 'adjustment' (0025: the status alone cannot name it) with an
  -- SWP- voucher; the trigger consumes the context on this update,
  -- so the next one falls back to its default 'sale' row.
  v_voucher := 'SWP-' || to_char(now(), 'YYMMDD') || '-' || substr(gen_random_uuid()::text, 1, 6);
  PERFORM public.inventory_movement_context('adjustment', trim(_reason), v_voucher);
  UPDATE public.inventory_items SET status = 'in_stock' WHERE id = _old_item;

  -- New phone sold. No context set: the trigger writes the default
  -- 'sale' row, ref looked up from the repointed sale_items row.
  UPDATE public.inventory_items SET status = 'sold' WHERE id = _new_item;

  -- The warranty follows the phone, not the invoice line: the
  -- 0036 trigger-written row moves to the new item (direct UPDATE,
  -- not a new row — the (sale_id, item_id) unique pair stays one
  -- row). A pre-0036 sale has no row, and then this updates zero
  -- rows, which is fine.
  UPDATE public.device_warranties
     SET item_id = _new_item
   WHERE sale_id = _sale AND item_id = _old_item;

  UPDATE public.sales
     SET subtotal = v_new_list_sub,
         total = v_new_total,
         paid = v_new_total,
         discount_approved_by = CASE
           WHEN v_needs_approval THEN auth.uid()
           ELSE discount_approved_by
         END
   WHERE id = _sale;

  UPDATE public.transactions SET amount = v_new_total WHERE id = tx.id;

  PERFORM public.audit_crud_edit('update_cash_sale_items', _sale, v_old, v_new, _reason);

  RETURN si.id;
END;
$$;

REVOKE ALL ON FUNCTION public.update_cash_sale_items(uuid, uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_cash_sale_items(uuid, uuid, uuid, text) TO authenticated;

-- ----------------------------------------------------------------- guards
-- Fail loudly if either function did not land, instead of silently
-- passing while the cash-sale edit has no server side.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'update_cash_sale'
  ) THEN
    RAISE EXCEPTION '0076 NOT APPLIED: update_cash_sale() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'update_cash_sale_items'
  ) THEN
    RAISE EXCEPTION '0076 NOT APPLIED: update_cash_sale_items() is missing';
  END IF;
  RAISE NOTICE '0076 guard: update_cash_sale() + update_cash_sale_items() present';
END $$;
