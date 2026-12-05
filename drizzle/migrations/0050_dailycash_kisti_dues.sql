-- 0050 — DailyCash guards + kisti/dues/stock-on-hand fixes (audit §9)
--
-- One file for the M-round worker-2 scope (M-5, M-6, M-12, M-13, M-15-SQL,
-- M-17). Every function below is copied from the CURRENT body in the repo
-- (latest migration wins — verified 2026-12-05) and edited only on the
-- lines the finding touches. Re-applying this file is idempotent.
--
-- CHOICES (where the report offered options, the safer one was taken):
--   M-5  Refuse the delete (do NOT flag/recompute the day book): a
--        recorded day book is the drawer record, and silently rewriting
--        it would hide money. The error names the earliest affected day
--        and tells the user to re-count / re-enter that day first.
--        Consequence, flagged: a delete of cash rows on a recorded day
--        stays blocked until that day's daily_cash_records row is dealt
--        with; there is currently no UI/RPC to clear a day-book row, so
--        that unblock path is a follow-up (not built here).
--   M-6  _confirmed boolean on save_daily_cash_opening (new 6-arg
--        overload; the old 5-arg signature delegates with confirmed =
--        false, so any other caller keeps the safe default). The
--        "computed carry-forward" compared against is copied verbatim
--        from the CURRENT daily_cash_reconciliation (0029) — it is NOT
--        changed here (H-7 stays open). A re-save of the day's already
--        stored opening does not re-prompt.
--   M-12 ORDER BY due_amount (column 6) DESC; per-installment remaining
--        clamped with greatest(amount - paid_amount, 0).
--   M-13 (now() AT TIME ZONE 'Asia/Dhaka')::date replaces current_date
--        in kisti_ageing, customer_dues and create_sale's due-date
--        creation (0017 is the current create_sale; 0004's version is
--        superseded by it, so it is not redefined).
--   M-15 stock_on_hand gains four columns (damaged_qty,
--        damaged_cost_value, in_transit_qty, in_transit_cost_value).
--        DROP + CREATE because CREATE OR REPLACE cannot change the
--        return type; the extra columns are additive, so existing
--        callers reading the old columns are unaffected. Rendering of
--        the new columns is a separate worker's job.
--   M-17 return_sale cancels ALL installments of a returned sale
--        regardless of paid_amount (the report's first option; the
--        client-side kistiPaid exclusion is NOT done instead).
--   H-7 (carry-forward from previous OPENING, not closing) and H-8
--        (KistiReport Collected) are NOT fixed here — flagged as
--        remaining follow-ups. Nothing in this file changes H-7's
--        behaviour: the M-6 check copies 0029's computation as-is.
--
-- Signatures changed (DROP + CREATE, so re-apply is safe):
--   stock_on_hand(uuid) — RETURNS TABLE gains 4 columns.
--   save_daily_cash_opening(uuid, date, numeric, numeric, text, boolean)
--     — new overload; the 5-arg form is kept as a delegating wrapper.
-- All other functions keep their exact signatures (CREATE OR REPLACE).

-- ---------------------------------------------------------------------------
-- M-5 — internal helper: refuse when a cash row the caller is about to
-- delete sits on a day that already has a daily_cash_records row.
-- Owner-only: no GRANT, so only the SECURITY DEFINER delete functions
-- below (which run as the function owner) can call it.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._refuse_if_cash_day_recorded(_branch uuid, _ref_ids uuid[])
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_day date;
BEGIN
  SELECT min((t.created_at AT TIME ZONE 'Asia/Dhaka')::date) INTO v_day
    FROM public.transactions t
   WHERE t.method = 'cash'
     AND t.ref_id = ANY (_ref_ids)
     AND EXISTS (SELECT 1 FROM public.daily_cash_records d
                  WHERE d.branch_id = _branch
                    AND d.day = (t.created_at AT TIME ZONE 'Asia/Dhaka')::date);
  IF v_day IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot delete: cash entries for % are already recorded in the day book — re-count / re-enter that day first, then delete', v_day;
  END IF;
END $$;

REVOKE ALL ON FUNCTION public._refuse_if_cash_day_recorded(uuid, uuid[]) FROM PUBLIC, anon;

-- ---------------------------------------------------------------------------
-- M-5 — delete_sale (0045 body, plus the recorded-day guard).
-- The guard runs BEFORE return_sale: the refund rows return_sale writes
-- are created and deleted inside this same transaction, so they never
-- reach the day book and must not trip the guard. Only the rows that
-- already exist — the sale's own income/refund rows, legacy installment
-- collections keyed by plan, and the finance cases' rows — are checked.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_sale(_sale uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  s public.sales;
  fc public.finance_cases;
  v_refs uuid[];
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF NOT public.can_write_hq(auth.uid()) AND NOT public.can_approve_branch(auth.uid(), s.branch_id) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN RAISE EXCEPTION 'Reason is required'; END IF;

  -- M-5: refuse when a cash row this delete would remove is on a day
  -- whose day book is already recorded (see the file header).
  SELECT array_agg(x) INTO v_refs FROM (
    SELECT _sale AS x
    UNION SELECT id FROM public.installment_plans WHERE sale_id = _sale
    UNION SELECT id FROM public.finance_cases WHERE sale_id = _sale
  ) s;
  PERFORM public._refuse_if_cash_day_recorded(s.branch_id, v_refs);

  IF s.status <> 'returned' THEN
    PERFORM public.return_sale(_sale, _reason, NULL);
    SELECT * INTO s FROM public.sales WHERE id = _sale;
  END IF;

  -- A live service record depends on the sale; there is no delete path for
  -- service cases, so the admin resolves those first.
  IF EXISTS (SELECT 1 FROM public.service_cases WHERE sale_id = _sale) THEN
    RAISE EXCEPTION 'Sale has a service case — resolve the service case first';
  END IF;

  -- Finance cases: only the rows the verified writers create may go (see
  -- the header). A 'settled' case refuses: return_sale turns a settled case
  -- 'reversed' and writes the money back, so a settled case here means the
  -- money was never unwound (e.g. settled after the return).
  FOR fc IN SELECT * FROM public.finance_cases WHERE sale_id = _sale FOR UPDATE LOOP
    IF fc.status NOT IN ('pending', 'cancelled', 'reversed') THEN
      RAISE EXCEPTION 'Finance case % is % — only pending, cancelled or reversed cases can be deleted with the sale', fc.id, fc.status;
    END IF;
    IF EXISTS (SELECT 1 FROM public.finance_partner_ledger
                WHERE case_id = fc.id AND kind NOT IN ('received', 'paid')) THEN
      RAISE EXCEPTION 'Finance case % has an unexpected ledger kind — refusing to delete', fc.id;
    END IF;
    IF EXISTS (SELECT 1 FROM public.transactions
                WHERE ref_id = fc.id
                  AND NOT ((kind = 'income' AND category = 'finance_settlement')
                        OR (kind = 'expense' AND category = 'finance_settlement_reversal'))) THEN
      RAISE EXCEPTION 'Finance case % has an unexpected cash-book entry — refusing to delete', fc.id;
    END IF;
    DELETE FROM public.finance_partner_ledger WHERE case_id = fc.id;
    DELETE FROM public.transactions WHERE ref_id = fc.id;
    -- The case itself goes too: it exists only because of this sale, and a
    -- surviving 'reversed' case would keep counting as owed in
    -- PartnerAccounts once its ledger rows are gone (see the header).
    DELETE FROM public.finance_cases WHERE id = fc.id;
  END LOOP;

  -- Legacy installment collections (pre-0030) are keyed by plan id, not by
  -- sale id, so the sale-id delete below would orphan them as income. They
  -- are sale income too, and only the 'Installment' rows may go.
  IF EXISTS (SELECT 1 FROM public.transactions t
              WHERE t.ref_id IN (SELECT id FROM public.installment_plans WHERE sale_id = _sale)
                AND NOT (t.kind = 'income' AND t.category = 'Installment')) THEN
    RAISE EXCEPTION 'Sale has an unexpected installment cash-book entry — refusing to delete';
  END IF;
  DELETE FROM public.transactions
   WHERE ref_id IN (SELECT id FROM public.installment_plans WHERE sale_id = _sale);

  -- Sale income + refund (create_sale / return_sale). Anything else keyed
  -- by the sale id is refused, never deleted.
  IF EXISTS (SELECT 1 FROM public.transactions
              WHERE ref_id = _sale
                AND NOT ((kind = 'income' AND category IN ('Sales', 'Down payment'))
                      OR (kind = 'expense' AND category = 'Sale refund'))) THEN
    RAISE EXCEPTION 'Sale has an unexpected cash-book entry — refusing to delete';
  END IF;
  DELETE FROM public.transactions WHERE ref_id = _sale;

  -- Warranty rows are trigger-derived from sale_items (0036): one per sold
  -- item, so every sale has them and the sale delete would fail on their
  -- foreign key without this.
  DELETE FROM public.device_warranties WHERE sale_id = _sale;

  -- Cascades sale_items, installment_plans and (through them) installments.
  -- finance_cases.sale_id is SET NULL (0017): the case rows survive.
  DELETE FROM public.sales WHERE id = _sale;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'delete_sale', jsonb_build_object(
    'sale', _sale, 'invoice', s.invoice_no, 'branch', s.branch_id,
    'total', s.total, 'paid', s.paid, 'reason', trim(_reason)));
END $$;

REVOKE ALL ON FUNCTION public.delete_sale(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_sale(uuid, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- M-5 — delete_purchase (0045 body, plus the recorded-day guard).
-- The guard runs before any unlinking: the first mutation in the old body
-- is the purchase-order receipt unlink.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_purchase(_purchase uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  p public.purchases;
  v_pi record;
  v_item_count int;
BEGIN
  SELECT * INTO p FROM public.purchases WHERE id = _purchase FOR UPDATE;
  IF p.id IS NULL THEN RAISE EXCEPTION 'Purchase not found'; END IF;
  IF NOT public.can_write_hq(auth.uid()) AND NOT public.can_approve_branch(auth.uid(), p.branch_id) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN RAISE EXCEPTION 'Reason is required'; END IF;

  -- M-5: refuse when a cash payment/refund row this delete would remove
  -- is on a day whose day book is already recorded (see the file header).
  PERFORM public._refuse_if_cash_day_recorded(p.branch_id, ARRAY[_purchase]);

  IF EXISTS (SELECT 1 FROM public.purchase_items pi
              JOIN public.inventory_items i ON i.id = pi.item_id
             WHERE pi.purchase_id = _purchase AND i.status IN ('sold', 'in_transit')) THEN
    RAISE EXCEPTION 'Purchase has sold or in-transit items — delete the sale or receive/cancel the transfer first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.purchase_items pi
              JOIN public.sale_items si ON si.item_id = pi.item_id
             WHERE pi.purchase_id = _purchase) THEN
    RAISE EXCEPTION 'Purchase has items on a sale — delete the sale first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.purchase_items pi
              JOIN public.transfer_items ti ON ti.item_id = pi.item_id
             WHERE pi.purchase_id = _purchase) THEN
    RAISE EXCEPTION 'Purchase has transferred items — receive or cancel the transfer first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.purchase_items pi
              JOIN public.device_warranties w ON w.item_id = pi.item_id
             WHERE pi.purchase_id = _purchase) THEN
    RAISE EXCEPTION 'Purchase has items with a warranty record — delete the sale first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.purchase_items pi
              JOIN public.service_cases sc ON sc.item_id = pi.item_id
             WHERE pi.purchase_id = _purchase) THEN
    RAISE EXCEPTION 'Purchase has items with a service case — resolve the service case first';
  END IF;

  SELECT count(*) INTO v_item_count FROM public.purchase_items WHERE purchase_id = _purchase;

  -- Unlink every line from its purchase-order receipt first: the receipt
  -- rows reference purchase_items with no cascade, and the rollback keeps
  -- the order's received counts true. The receipt headers go with the
  -- purchase (ON DELETE CASCADE, 0037) but are deleted explicitly here.
  FOR v_pi IN SELECT id FROM public.purchase_items WHERE purchase_id = _purchase LOOP
    PERFORM public._unlink_purchase_item_from_receipts(v_pi.id);
  END LOOP;
  DELETE FROM public.purchase_order_receipts WHERE purchase_id = _purchase;

  -- Purchase payment rows + supplier-refund rows only; anything else keyed
  -- by the purchase id is refused, never deleted.
  IF EXISTS (SELECT 1 FROM public.transactions
              WHERE ref_id = _purchase
                AND NOT ((kind = 'expense' AND category = 'Purchase payment')
                      OR (kind = 'income' AND category = 'Supplier refund'))) THEN
    RAISE EXCEPTION 'Purchase has an unexpected cash-book entry — refusing to delete';
  END IF;
  DELETE FROM public.transactions WHERE ref_id = _purchase;

  -- Cascades purchase_items + purchase_payments. The items themselves stay.
  DELETE FROM public.purchases WHERE id = _purchase;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'delete_purchase', jsonb_build_object(
    'purchase', _purchase, 'supplier', p.supplier_id, 'branch', p.branch_id,
    'total', p.total, 'paid', p.paid, 'returned', p.returned, 'items', v_item_count,
    'reason', trim(_reason)));
END $$;

REVOKE ALL ON FUNCTION public.delete_purchase(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_purchase(uuid, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- M-6 — save_daily_cash_opening (0024 body, plus the carry-forward
-- confirmation and the backdated-edit restriction).
--
-- New 6-arg core: (_branch, _day, _opening, _counted, _note, _confirmed).
-- The old 5-arg signature is kept as a delegating wrapper with
-- _confirmed = false, so any caller that never confirms keeps the safe
-- default (a differing opening is refused, never silently applied).
-- The computed carry-forward below is copied verbatim from the CURRENT
-- daily_cash_reconciliation (0029) — it is NOT changed here (H-7 stays
-- open). A re-save of the day's already stored opening does not re-prompt.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.save_daily_cash_opening(
  _branch uuid, _day date, _opening numeric, _counted numeric, _note text, _confirmed boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  d date;
  v_today date;
  v_prev_day date; v_prev_open numeric; v_prev_counted numeric;
  v_from date; v_computed numeric; v_existing numeric;
BEGIN
  IF NOT public.can_operate_branch(auth.uid(), _branch) THEN RAISE EXCEPTION 'Not allowed for this branch'; END IF;
  -- The same people who may post an income entry may set the till's opening.
  IF NOT public.can_write_hq(auth.uid())
     AND NOT (public.user_branch(auth.uid()) = _branch
              AND (public.has_role(auth.uid(), 'accountant')
                   OR public.has_role(auth.uid(), 'branch_manager'))) THEN
    RAISE EXCEPTION 'Only an accountant, branch manager or admin can set the daily cash opening';
  END IF;
  v_today := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  d := coalesce(_day, v_today);
  -- M-6: backdated edits are head-office only. Today and future days keep
  -- the permission rule above.
  IF d < v_today AND NOT public.can_write_hq(auth.uid()) THEN
    RAISE EXCEPTION 'Backdated day-book edits are restricted to head office';
  END IF;
  -- Both bounds, never a single comparison: NaN fails every comparison, so a
  -- plain "< 0" test lets it through, and this server has no isfinite(numeric).
  IF _opening IS NOT NULL AND NOT (_opening >= 0 AND _opening <= 9999999999.99) THEN
    RAISE EXCEPTION 'Opening cash must be a real amount of zero or more';
  END IF;
  IF _counted IS NOT NULL AND NOT (_counted >= 0 AND _counted <= 9999999999.99) THEN
    RAISE EXCEPTION 'Counted cash must be a real amount of zero or more';
  END IF;
  -- M-6: what the day book would show as this day's opening if no record
  -- existed for it — the most recent earlier day's counted drawer, else
  -- its opening plus the cash net of the days in between (0029's rule,
  -- copied, not changed). With no earlier record at all the cash net
  -- runs from the beginning of time, exactly as 0029 does.
  v_computed := 0;
  SELECT y.day, y.opening_cash, y.counted_cash INTO v_prev_day, v_prev_open, v_prev_counted
    FROM public.daily_cash_records y
   WHERE y.branch_id = _branch AND y.day < d
   ORDER BY y.day DESC LIMIT 1;
  IF FOUND THEN
    v_computed := coalesce(v_prev_counted, v_prev_open);
    v_from := CASE WHEN v_prev_counted IS NOT NULL THEN v_prev_day + 1 ELSE v_prev_day END;
  ELSE
    v_from := DATE '0001-01-01';
  END IF;
  SELECT v_computed + coalesce(sum(CASE WHEN t.kind = 'income' THEN t.amount ELSE -t.amount END), 0)
    INTO v_computed
    FROM public.transactions t
   WHERE t.branch_id = _branch AND t.method = 'cash'
     AND (t.created_at AT TIME ZONE 'Asia/Dhaka')::date >= v_from
     AND (t.created_at AT TIME ZONE 'Asia/Dhaka')::date < d;
  SELECT x.opening_cash INTO v_existing
    FROM public.daily_cash_records x WHERE x.branch_id = _branch AND x.day = d;
  IF _opening IS NOT NULL AND _opening <> v_computed
     AND (v_existing IS NULL OR _opening <> v_existing)
     AND NOT coalesce(_confirmed, false) THEN
    RAISE EXCEPTION 'Opening cash % differs from the computed carry-forward % for % — confirm to override it', _opening, v_computed, d;
  END IF;
  INSERT INTO public.daily_cash_records (branch_id, day, opening_cash, counted_cash, note, created_by, updated_by)
  VALUES (_branch, d, coalesce(_opening, 0), _counted, nullif(trim(_note), ''), auth.uid(), auth.uid())
  ON CONFLICT (branch_id, day) DO UPDATE
    SET opening_cash = coalesce(_opening, public.daily_cash_records.opening_cash),
        counted_cash = CASE WHEN _counted IS NULL AND _opening IS NOT NULL
                            THEN public.daily_cash_records.counted_cash ELSE _counted END,
        note         = coalesce(nullif(trim(_note), ''), public.daily_cash_records.note),
        updated_by   = auth.uid(),
        updated_at   = now();
  INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'save_daily_cash_opening', jsonb_build_object(
      'branch', _branch, 'day', d, 'opening', _opening, 'counted', _counted,
      'confirmed', coalesce(_confirmed, false), 'computed_opening', v_computed));
END $$;

-- Old 5-arg overload: same signature as 0024; delegates with the safe
-- default — a differing opening is refused, never silently applied.
CREATE OR REPLACE FUNCTION public.save_daily_cash_opening(
  _branch uuid, _day date, _opening numeric, _counted numeric, _note text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public.save_daily_cash_opening(_branch, _day, _opening, _counted, _note, false);
END $$;

REVOKE ALL ON FUNCTION public.save_daily_cash_opening(uuid, date, numeric, numeric, text, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.save_daily_cash_opening(uuid, date, numeric, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_daily_cash_opening(uuid, date, numeric, numeric, text, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.save_daily_cash_opening(uuid, date, numeric, numeric, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- M-13 — kisti_ageing (0020 body): overdue buckets use the Dhaka date,
-- not the server's UTC current_date.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.kisti_ageing(_branch uuid)
RETURNS TABLE(bucket text, cnt bigint, total numeric)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b uuid; v_today date;
BEGIN
  b := _branch;
  IF b IS NULL THEN
    IF public.is_hq(auth.uid()) THEN
      b := NULL; -- every branch
    ELSE
      b := public.user_branch(auth.uid());
      IF b IS NULL THEN RAISE EXCEPTION 'No branch is assigned to your account'; END IF;
    END IF;
  ELSIF NOT public.can_access_branch(auth.uid(), b) THEN
    RAISE EXCEPTION 'Not allowed for this branch';
  END IF;
  v_today := (now() AT TIME ZONE 'Asia/Dhaka')::date;

  RETURN QUERY
  WITH open_due AS (
    SELECT (i.amount - i.paid_amount) AS due, i.due_date
      FROM public.installments i
     WHERE i.cancelled = false
       AND i.paid_amount < i.amount
       AND (b IS NULL OR i.branch_id = b)
  ), bucketed AS (
    SELECT CASE
             WHEN due_date < v_today THEN 'overdue'
             WHEN due_date <= v_today + 30 THEN 'next_30'
             WHEN due_date <= v_today + 60 THEN 'next_60'
             ELSE 'later'
           END AS bucket,
           due
      FROM open_due
  )
  SELECT bkt.bucket, count(*)::bigint, coalesce(sum(bkt.due), 0)::numeric
    FROM bucketed bkt
   GROUP BY bkt.bucket
   ORDER BY CASE bkt.bucket
              WHEN 'overdue' THEN 0 WHEN 'next_30' THEN 1
              WHEN 'next_60' THEN 2 ELSE 3 END;
END $$;
REVOKE ALL ON FUNCTION public.kisti_ageing(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.kisti_ageing(uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- M-12 + M-13 — customer_dues (0020 body): ORDER BY due_amount (column 6)
-- DESC; per-installment remaining clamped with greatest(..., 0); overdue
-- comparisons use the Dhaka date.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.customer_dues(_branch uuid)
RETURNS TABLE(
  customer_id uuid, name text, phone text, branch_id uuid,
  due_count bigint, due_amount numeric,
  overdue_count bigint, overdue_amount numeric, oldest_due_date date)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b uuid; v_today date;
BEGIN
  b := _branch;
  IF b IS NULL THEN
    IF public.is_hq(auth.uid()) THEN
      b := NULL; -- every branch
    ELSE
      b := public.user_branch(auth.uid());
      IF b IS NULL THEN RAISE EXCEPTION 'No branch is assigned to your account'; END IF;
    END IF;
  ELSIF NOT public.can_access_branch(auth.uid(), b) THEN
    RAISE EXCEPTION 'Not allowed for this branch';
  END IF;
  v_today := (now() AT TIME ZONE 'Asia/Dhaka')::date;

  RETURN QUERY
  SELECT c.id, c.name, c.phone, c.branch_id,
         count(*)::bigint,
         coalesce(sum(greatest(i.amount - i.paid_amount, 0)), 0)::numeric,
         count(*) FILTER (WHERE i.due_date < v_today)::bigint,
         coalesce(sum(greatest(i.amount - i.paid_amount, 0)) FILTER (WHERE i.due_date < v_today), 0)::numeric,
         min(i.due_date)
    FROM public.installments i
    JOIN public.installment_plans p ON p.id = i.plan_id
    JOIN public.customers c ON c.id = p.customer_id
   WHERE i.cancelled = false
     AND i.paid_amount < i.amount
     AND (b IS NULL OR i.branch_id = b)
   GROUP BY c.id, c.name, c.phone, c.branch_id
   ORDER BY 6 DESC
   LIMIT 500;
END $$;
REVOKE ALL ON FUNCTION public.customer_dues(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.customer_dues(uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- M-13 — create_sale (0017 body, the current version): installment
-- due dates are built from the Dhaka date, not UTC current_date.
-- Only the due_date line changes.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_sale(
  _branch uuid, _customer uuid, _items jsonb, _discount numeric, _paid numeric, _method text,
  _sale_type text, _months int, _discount_reason text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  s_id uuid; p_id uuid; sub numeric := 0; tot numeric; ids uuid[]; bad int; remaining numeric;
  monthly numeric; last_amt numeric; i int;
  cost numeric; maxpct numeric; approver uuid; needs boolean := false;
  list_sub numeric := 0; eff_discount numeric := 0;
BEGIN
  IF NOT public.can_operate_branch(auth.uid(), _branch) THEN RAISE EXCEPTION 'Not allowed for this branch'; END IF;

  SELECT array_agg(DISTINCT (e->>'item_id')::uuid), coalesce(sum((e->>'price')::numeric),0)
    INTO ids, sub FROM jsonb_array_elements(_items) e;
  IF ids IS NULL THEN RAISE EXCEPTION 'Cart is empty'; END IF;
  IF array_length(ids,1) <> (SELECT count(*) FROM jsonb_array_elements(_items)) THEN
    RAISE EXCEPTION 'The same item was added to the cart twice';
  END IF;

  -- Lock the stock rows (ordered, to avoid deadlocks) before checking their state.
  PERFORM 1 FROM public.inventory_items WHERE id = any(ids) ORDER BY id FOR UPDATE;
  SELECT count(*) INTO bad FROM public.inventory_items
    WHERE id = any(ids) AND (branch_id <> _branch OR status <> 'in_stock');
  IF bad > 0 THEN RAISE EXCEPTION 'Some items are not available in this branch'; END IF;

  IF _customer IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.customers WHERE id = _customer AND branch_id = _branch) THEN
    RAISE EXCEPTION 'Customer does not belong to this branch';
  END IF;

  IF coalesce(_discount,0) < 0 OR _discount > sub THEN RAISE EXCEPTION 'Invalid discount'; END IF;
  tot := sub - coalesce(_discount,0);
  IF tot <= 0 THEN RAISE EXCEPTION 'Sale total must be greater than zero'; END IF;

  -- The real discount is measured against the catalogue price, never against a client price.
  SELECT coalesce(sum(p.sale_price),0) INTO list_sub
    FROM public.inventory_items i JOIN public.products p ON p.id = i.product_id
    WHERE i.id = any(ids);
  eff_discount := greatest(list_sub - tot, 0);

  SELECT coalesce(sum(purchase_price),0) INTO cost FROM public.inventory_items WHERE id = any(ids);
  SELECT max_discount_pct INTO maxpct FROM public.branches WHERE id = _branch;

  needs := (eff_discount > round(list_sub * maxpct / 100, 2)) OR (tot < cost);
  IF (eff_discount > 0 OR tot < cost) AND coalesce(trim(_discount_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required for this discount';
  END IF;
  IF needs AND NOT public.can_approve_branch(auth.uid(), _branch) THEN
    RAISE EXCEPTION 'Discount above % or below cost needs manager approval — ask a branch manager or admin to complete this sale', maxpct || '%';
  END IF;
  IF eff_discount > 0 OR tot < cost THEN approver := auth.uid(); END IF;

  IF _paid < 0 OR _paid > tot THEN RAISE EXCEPTION 'Invalid paid amount'; END IF;
  IF _sale_type = 'cash' AND _paid <> tot THEN RAISE EXCEPTION 'Cash sale must be fully paid'; END IF;
  IF _sale_type = 'installment' THEN
    IF _customer IS NULL THEN RAISE EXCEPTION 'Customer is required for installment'; END IF;
    IF _months IS NULL OR _months < 1 OR _months > 36 THEN RAISE EXCEPTION 'Months must be 1-36'; END IF;
    IF _paid >= tot THEN RAISE EXCEPTION 'Down payment must be less than total'; END IF;
  END IF;

  INSERT INTO public.sales (branch_id, customer_id, sale_type, subtotal, discount, total, paid,
                            payment_method, created_by, discount_reason, discount_approved_by)
  VALUES (_branch, _customer, _sale_type, tot + eff_discount, eff_discount, tot, _paid, _method,
          auth.uid(), nullif(trim(_discount_reason), ''), approver)
  RETURNING id INTO s_id;

  -- Store the EFFECTIVE price per line (the catalogue price minus the real
  -- discount), so the line items always add up to sales.total. The remainder
  -- from rounding is put on the last line so the sum is exact.
  WITH raw AS (
    SELECT (e->>'item_id')::uuid AS item_id,
           (e->>'price')::numeric AS price,
           row_number() OVER (ORDER BY (e->>'item_id')::uuid) AS rn
      FROM jsonb_array_elements(_items) e
  ), calc AS (
    SELECT item_id, rn, round(tot * price / NULLIF(sub, 0), 2) AS eff FROM raw
  ), fin AS (
    SELECT item_id, rn, eff, sum(eff) OVER (ORDER BY rn) AS running FROM calc
  )
  INSERT INTO public.sale_items (sale_id, item_id, price)
  SELECT s_id, item_id,
         CASE WHEN rn = (SELECT max(rn) FROM fin) THEN tot - (running - eff) ELSE eff END
    FROM fin;
  UPDATE public.inventory_items SET status = 'sold' WHERE id = any(ids);

  IF _paid > 0 THEN
    INSERT INTO public.transactions (branch_id, kind, category, amount, note, ref_id, created_by)
    VALUES (_branch, 'income', CASE WHEN _sale_type='installment' THEN 'Down payment' ELSE 'Sales' END,
            _paid, 'Invoice sale', s_id, auth.uid());
  END IF;

  IF _sale_type = 'installment' THEN
    remaining := tot - _paid;
    IF remaining <= 0 THEN RAISE EXCEPTION 'Nothing left to finance'; END IF;
    -- Round down so the schedule always adds up to the financed amount and never creates a
    -- zero-value or negative installment.
    monthly := trunc(remaining / _months, 2);
    IF monthly <= 0 THEN RAISE EXCEPTION 'Amount is too small to split into % installments', _months; END IF;
    last_amt := remaining - monthly * (_months - 1);
    INSERT INTO public.installment_plans (sale_id, branch_id, customer_id, financed_amount,
                                          down_payment, months, monthly_amount)
    VALUES (s_id, _branch, _customer, remaining, _paid, _months, monthly) RETURNING id INTO p_id;
    FOR i IN 1.._months LOOP
      INSERT INTO public.installments (plan_id, branch_id, seq, due_date, amount)
      VALUES (p_id, _branch, i, ((now() AT TIME ZONE 'Asia/Dhaka')::date + (i || ' month')::interval)::date,
              CASE WHEN i = _months THEN last_amt ELSE monthly END);
    END LOOP;
  END IF;

  INSERT INTO public.audit_logs (user_id, action, details) VALUES (auth.uid(), 'create_sale',
    jsonb_build_object('sale', s_id, 'total', tot, 'catalogue_total', list_sub,
                        'discount', eff_discount, 'reason', _discount_reason, 'approved_by', approver));
  RETURN s_id;
END $$;

REVOKE ALL ON FUNCTION public.create_sale(uuid, uuid, jsonb, numeric, numeric, text, text, int, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_sale(uuid, uuid, jsonb, numeric, numeric, text, text, int, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- M-15 — stock_on_hand (0020 body): damaged and in-transit stock values
-- are now returned as extra columns, so owned stock that is neither
-- sellable nor sold stops being invisible in every stock-value total.
-- DROP + CREATE: CREATE OR REPLACE cannot change the return type.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.stock_on_hand(uuid);
CREATE OR REPLACE FUNCTION public.stock_on_hand(_branch uuid)
RETURNS TABLE(
  branch_id uuid, product_id uuid, brand text, model text, variant text,
  qty bigint, cost_value numeric, retail_value numeric,
  damaged_qty bigint, damaged_cost_value numeric,
  in_transit_qty bigint, in_transit_cost_value numeric)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b uuid;
BEGIN
  b := _branch;
  IF b IS NULL THEN
    -- No branch given: HQ sees every branch, everyone else sees only theirs.
    IF public.is_hq(auth.uid()) THEN
      b := NULL; -- every branch
    ELSE
      b := public.user_branch(auth.uid());
      IF b IS NULL THEN RAISE EXCEPTION 'No branch is assigned to your account'; END IF;
    END IF;
  ELSIF NOT public.can_access_branch(auth.uid(), b) THEN
    RAISE EXCEPTION 'Not allowed for this branch';
  END IF;

  RETURN QUERY
  SELECT i.branch_id,
         p.id,
         p.brand,
         p.model,
         p.variant,
         count(*) FILTER (WHERE i.status = 'in_stock')::bigint,
         coalesce(sum(i.purchase_price) FILTER (WHERE i.status = 'in_stock'), 0)::numeric,
         coalesce(sum(p.sale_price) FILTER (WHERE i.status = 'in_stock'), 0)::numeric,
         count(*) FILTER (WHERE i.status = 'damaged')::bigint,
         coalesce(sum(i.purchase_price) FILTER (WHERE i.status = 'damaged'), 0)::numeric,
         count(*) FILTER (WHERE i.status = 'in_transit')::bigint,
         coalesce(sum(i.purchase_price) FILTER (WHERE i.status = 'in_transit'), 0)::numeric
    FROM public.inventory_items i
    JOIN public.products p ON p.id = i.product_id
   WHERE i.status IN ('in_stock', 'damaged', 'in_transit')
     AND (b IS NULL OR i.branch_id = b)
   GROUP BY i.branch_id, p.id, p.brand, p.model, p.variant
   ORDER BY p.brand, p.model;
END $$;
REVOKE ALL ON FUNCTION public.stock_on_hand(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.stock_on_hand(uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- M-17 — return_sale 5-arg core (0047 body): a returned sale cancels ALL
-- of its installments, regardless of paid_amount. Only that one line
-- changes; the 3-arg / 2-arg delegating overloads are untouched.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.return_sale(_sale uuid, _reason text, _method text, _partner_refund_confirmed boolean, _partner_refund_method text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE s public.sales; refund numeric; m text;
  fc public.finance_cases; v_received numeric; v_settle_method text; v_rm text;
  v_supplied_method text; v_cases jsonb := '[]'::jsonb; v_case jsonb; v_marker text;
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF s.status = 'returned' THEN RAISE EXCEPTION 'Sale already returned'; END IF;
  IF NOT public.can_approve_branch(auth.uid(), s.branch_id) THEN RAISE EXCEPTION 'Only a branch manager or admin can return a sale'; END IF;
  IF coalesce(trim(_reason),'') = '' THEN RAISE EXCEPTION 'Reason is required'; END IF;
  m := coalesce(nullif(trim(_method), ''), s.payment_method, 'cash');
  IF m NOT IN ('cash','bank','bkash','nagad','rocket','card','cheque','online') THEN
    RAISE EXCEPTION 'Unknown payment method %', m;
  END IF;
  -- H-3: a supplied partner-refund method is validated up front even when
  -- unconfirmed, so garbage fails fast instead of being recorded and ignored.
  v_supplied_method := nullif(trim(_partner_refund_method), '');
  IF v_supplied_method IS NOT NULL AND v_supplied_method NOT IN ('cash','bank','bkash','nagad','rocket','card','cheque','online') THEN
    RAISE EXCEPTION 'Unknown partner refund method %', v_supplied_method;
  END IF;
  SELECT s.paid + coalesce((SELECT sum(i.paid_amount) FROM public.installments i JOIN public.installment_plans p ON p.id = i.plan_id WHERE p.sale_id = _sale),0) INTO refund;
  UPDATE public.inventory_items SET status = 'in_stock', branch_id = s.branch_id WHERE id IN (SELECT item_id FROM public.sale_items WHERE sale_id = _sale);
  UPDATE public.sales SET status = 'returned', returned_at = now(), return_reason = _reason WHERE id = _sale;
  -- M-17: cancel ALL installments of the returned sale, even a fully paid
  -- one. A fully paid installment left behind kept counting in kistiPaid
  -- and made the customer's outstanding read too low (the refund maths
  -- above is unchanged — it still adds every paid_amount).
  UPDATE public.installments SET cancelled = true WHERE plan_id IN (SELECT id FROM public.installment_plans WHERE sale_id = _sale);
  UPDATE public.installment_plans SET status = 'cancelled' WHERE sale_id = _sale AND status = 'active';
  -- Finance unwind (H-2 + H-3): pending -> cancelled; settled -> 'reversed'
  -- with the `paid` leg written ONLY when money was actually received
  -- (v_received > 0) AND the caller confirmed the refund was sent.
  FOR fc IN SELECT * FROM public.finance_cases WHERE sale_id = _sale FOR UPDATE LOOP
    IF fc.status = 'pending' THEN
      UPDATE public.finance_cases SET status = 'cancelled' WHERE id = fc.id;
      v_cases := v_cases || jsonb_build_object('case', fc.id, 'was', 'pending', 'now', 'cancelled', 'partner_refund', 'not_applicable');
    ELSIF fc.status = 'settled' THEN
      SELECT coalesce(sum(amount), 0) INTO v_received FROM public.finance_partner_ledger WHERE case_id = fc.id AND kind = 'received';
      SELECT method INTO v_settle_method FROM public.finance_partner_ledger WHERE case_id = fc.id AND kind = 'received' ORDER BY created_at DESC LIMIT 1;
      -- H-3 method: caller-supplied first, else the settlement's method,
      -- else 'bank' (0040 behaviour). A legacy settlement method outside
      -- the 8-method list falls back to 'bank', as 0040 did.
      IF coalesce(_partner_refund_confirmed, false) AND v_supplied_method IS NOT NULL THEN
        v_rm := v_supplied_method;
      ELSE
        v_rm := coalesce(nullif(trim(v_settle_method), ''), 'bank');
      END IF;
      IF v_rm NOT IN ('cash','bank','bkash','nagad','rocket','card','cheque','online') THEN
        v_rm := 'bank';
      END IF;
      UPDATE public.finance_cases SET status = 'reversed' WHERE id = fc.id;
      IF v_received > 0 AND coalesce(_partner_refund_confirmed, false) THEN
        INSERT INTO public.finance_partner_ledger (partner_id, branch_id, kind, amount, method, note, case_id, created_by)
        VALUES (fc.partner_id, fc.branch_id, 'paid', v_received, v_rm,
                'Reversal of settlement ' || coalesce(fc.ref_no, '') || ' — sale ' || s.invoice_no || ' returned', fc.id, auth.uid());
        INSERT INTO public.transactions (branch_id, kind, category, amount, note, ref_id, method, created_by)
        VALUES (fc.branch_id, 'expense', 'finance_settlement_reversal', v_received,
                'Reversal of settlement ' || coalesce(fc.ref_no, '') || ' ' || fc.customer_name, fc.id, v_rm, auth.uid());
        v_case := jsonb_build_object('case', fc.id, 'was', 'settled', 'now', 'reversed',
          'partner_refund', 'paid', 'partner_refund_amount', v_received, 'partner_refund_method', v_rm);
      ELSIF v_received > 0 THEN
        -- H-3 unconfirmed: no money rows. Record the pending refund in
        -- the case note (visible on the Finance page) and in audit.
        v_marker := 'Partner refund PENDING: ' || v_received::text || ' — sale ' || s.invoice_no || ' returned, money NOT yet returned to partner (no cash-book row written)';
        UPDATE public.finance_cases SET note = CASE WHEN coalesce(trim(note), '') = '' THEN v_marker ELSE note || ' | ' || v_marker END WHERE id = fc.id;
        v_case := jsonb_build_object('case', fc.id, 'was', 'settled', 'now', 'reversed',
          'partner_refund', 'pending', 'partner_refund_amount', v_received, 'partner_refund_method', v_rm,
          'partner_refund_method_supplied', v_supplied_method);
      ELSE
        -- H-2 zero settlement: nothing was ever received, so nothing is
        -- owed back. No money rows; annotate so the missing leg is clear.
        v_marker := 'Partner refund: none — no settlement money was received (legacy zero settlement), sale ' || s.invoice_no || ' returned';
        UPDATE public.finance_cases SET note = CASE WHEN coalesce(trim(note), '') = '' THEN v_marker ELSE note || ' | ' || v_marker END WHERE id = fc.id;
        v_case := jsonb_build_object('case', fc.id, 'was', 'settled', 'now', 'reversed',
          'partner_refund', 'none_zero_settlement', 'partner_refund_amount', 0, 'partner_refund_method', NULL);
      END IF;
      v_cases := v_cases || v_case;
    END IF;
  END LOOP;
  IF refund > 0 THEN
    INSERT INTO public.transactions (branch_id, kind, category, amount, note, ref_id, method, created_by)
    VALUES (s.branch_id, 'expense', 'Sale refund', refund, _reason, _sale, m, auth.uid());
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details) VALUES (auth.uid(), 'return_sale', jsonb_build_object('sale', _sale, 'refund', refund, 'method', m, 'reason', _reason,
    'partner_refund_confirmed', coalesce(_partner_refund_confirmed, false), 'partner_refund_method', v_supplied_method, 'finance_cases', v_cases));
END $$;

REVOKE ALL ON FUNCTION public.return_sale(uuid, text, text, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.return_sale(uuid, text, text, boolean, text) TO authenticated;
