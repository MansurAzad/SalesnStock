-- 0054 — Low audit fixes, server money functions (audit §10)
--
-- One file for the L-round worker-1 scope (L-1, L-6, L-7, L-9). Every
-- function below is copied from the CURRENT body in the repo (latest
-- migration wins — verified 2026-12-05) and edited only on the lines the
-- finding touches. Re-applying this file is idempotent.
--
--   L-1  daily_cash_reconciliation (0029 is current — 0050's M-6 copies
--        its computation but does not redefine it): v_credit gains
--        `AND s.status <> 'returned'`, so a returned installment sale
--        stops counting as credit sales for its day. The cash buckets
--        were already right (the down-payment refund is an expense row);
--        only the memo line was wrong.
--   L-6  return_sale (0050 body, with 0047's partner unwind + M-17's
--        cancel-all-installments): the returned sale's device_warranties
--        rows are deleted. CHOICE — delete, not flag: device_warranties
--        (0036) has NO status/void column, so flagging would need a new
--        column whose only reader would be nobody — lookup_device_warranty
--        already filters `i.status='sold' AND s.status<>'returned'`, so
--        a flag would be a second source of truth for a fact the sale
--        row already carries. Deleting is also what delete_sale already
--        does (0045/0050), and a re-sale re-creates the row through the
--        record_device_warranty trigger (ON CONFLICT (sale_id, item_id)
--        DO NOTHING — a new sale is a new sale_id, so a fresh row).
--        service_cases.warranty_id is ON DELETE SET NULL, so an open
--        service case survives with its warranty link cleared.
--   L-7  return_purchase_item (0032 is current): when a supplier return
--        produces a refund, a REVERSING purchase_payments row is now
--        recorded (amount = -refund, method = the latest payment method
--        for that purchase — the money went out that way, so that is the
--        method the refund is most likely to come back in; the function
--        takes no refund-method argument). CHOICE — reversing row, not
--        documentation-only: after it, sum(purchase_payments) equals
--        purchases.paid again, so a future report that sums the payment
--        rows cannot overstate what was paid. Verified by grep before
--        writing: NOTHING sums purchase_payments today — Accounts/dues
--        use purchases.paid / transactions (audit §10 L-7), the
--        Purchases page lists payment rows one by one (purchases.tsx
--        PurchasePayments), and the purchase print lists them the same
--        way; a negative row shows there as a refund line, which is
--        what it is. The reversing row needs the table CHECK relaxed:
--        purchase_payments.amount was constrained to positive amounts
--        only (0004), so it becomes CHECK (amount <> 0) — a zero row is
--        and every writer still refuses non-positive amounts itself
--        (create_purchase / pay_supplier raise on _paid/_amount <= 0).
--        The Supplier-refund transactions row is unchanged (its method
--        stays the 'cash' default — M-7 / 0049 territory, not this fix).
--   L-9  create_sale (0050 body, M-13's Dhaka due dates): the income
--        transactions INSERT now passes `method` explicitly
--        (coalesce(_method, 'cash')). The transactions_fill_method
--        trigger (0049) stays as backup — it would copy the same
--        sales.payment_method — but a dropped trigger no longer sends
--        every non-cash sale's income into the cash drawer.
--
-- Signatures unchanged (CREATE OR REPLACE throughout); no new overloads.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- ---------------------------------------------------------------------------
-- L-1 — daily_cash_reconciliation (0029 body): returned sales leave the
-- credit-sales memo line.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.daily_cash_reconciliation(_branch uuid, _day date)
RETURNS TABLE(
  branch_id uuid, day date,
  opening_cash numeric,
  cash_sales numeric, bank_card_sales numeric, mfs_sales numeric,
  credit_sales numeric,
  collections numeric, cash_collections numeric, mfs_collections numeric,
  other_income numeric, cash_other_income numeric,
  expenses numeric, cash_expenses numeric,
  hq_deposits numeric, cash_deposits numeric,
  closing_cash numeric, counted_cash numeric, variance numeric, balanced boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  b uuid; d date;
  v_open numeric; v_counted numeric;
  v_rec_open numeric; v_rec_counted numeric;
  v_prev_day date; v_prev_open numeric; v_prev_counted numeric;
  v_from date;
  v_cash_sales numeric := 0; v_bank_sales numeric := 0; v_mfs_sales numeric := 0;
  v_credit numeric := 0;
  v_coll numeric := 0; v_coll_cash numeric := 0; v_coll_mfs numeric := 0;
  v_other numeric := 0; v_other_cash numeric := 0;
  v_exp numeric := 0; v_exp_cash numeric := 0; v_dep numeric := 0; v_dep_cash numeric := 0;
  v_close numeric;
BEGIN
  b := _branch;
  IF b IS NULL THEN
    IF public.is_hq(auth.uid()) THEN b := NULL;
    ELSE
      b := public.user_branch(auth.uid());
      IF b IS NULL THEN RAISE EXCEPTION 'No branch is assigned to your account'; END IF;
    END IF;
  ELSIF NOT public.can_access_branch(auth.uid(), b) THEN
    RAISE EXCEPTION 'Not allowed for this branch';
  END IF;
  d := coalesce(_day, (now() AT TIME ZONE 'Asia/Dhaka')::date);

  -- Today's money movements, split by where the cash actually landed. The day
  -- boundary is the Dhaka calendar day, not the server's UTC one.
  SELECT
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'income'
                                   AND t.category IN ('Sales','Down payment')
                                   AND t.method = 'cash'), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'income'
                                   AND t.category IN ('Sales','Down payment')
                                   AND t.method IN ('bank','card','cheque')), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'income'
                                   AND t.category IN ('Sales','Down payment')
                                   AND t.method IN ('bkash','nagad','rocket')), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'income' AND t.category = 'Installment'), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'income' AND t.category = 'Installment'
                                   AND t.method = 'cash'), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'income' AND t.category = 'Installment'
                                   AND t.method IN ('bkash','nagad','rocket')), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'income'
                                   AND t.category NOT IN ('Sales','Down payment','Installment')), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'income'
                                   AND t.category NOT IN ('Sales','Down payment','Installment')
                                   AND t.method = 'cash'), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'expense' AND t.category <> 'HQ deposit'), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'expense' AND t.category <> 'HQ deposit'
                                   AND t.method = 'cash'), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'expense' AND t.category = 'HQ deposit'), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'expense' AND t.category = 'HQ deposit'
                                   AND t.method = 'cash'), 0)
    INTO v_cash_sales, v_bank_sales, v_mfs_sales,
         v_coll, v_coll_cash, v_coll_mfs,
         v_other, v_other_cash,
         v_exp, v_exp_cash, v_dep, v_dep_cash
  FROM public.transactions t
  WHERE (b IS NULL OR t.branch_id = b)
    AND (t.created_at AT TIME ZONE 'Asia/Dhaka')::date = d;

  -- L-1: a returned sale is no longer credit for the day. Its cash
  -- already left through the 'Sale refund' expense row above; only this
  -- memo line kept counting the receivable.
  SELECT coalesce(sum(s.total - s.paid), 0) INTO v_credit
    FROM public.sales s
   WHERE (b IS NULL OR s.branch_id = b)
     AND s.sale_type = 'installment'
     AND s.status <> 'returned'
     AND (s.created_at AT TIME ZONE 'Asia/Dhaka')::date = d;

  -- The opening balance. A typed record for the day always wins. Otherwise
  -- the till starts with what it physically closed with last time: the counted
  -- drawer if there was one, else that day's computed closing. Cash movements
  -- on the days between that record and today are added on top, so a branch
  -- that only writes the day book once a week still keeps a continuous book.
  v_open := 0;
  v_counted := NULL;
  IF b IS NOT NULL THEN
    SELECT x.opening_cash, x.counted_cash INTO v_rec_open, v_rec_counted
      FROM public.daily_cash_records x WHERE x.branch_id = b AND x.day = d;
    IF FOUND THEN
      v_open := v_rec_open;
      v_counted := v_rec_counted;
    ELSE
      SELECT y.day, y.opening_cash, y.counted_cash INTO v_prev_day, v_prev_open, v_prev_counted
        FROM public.daily_cash_records y
       WHERE y.branch_id = b AND y.day < d
       ORDER BY y.day DESC LIMIT 1;
      IF FOUND THEN
        v_open := coalesce(v_prev_counted, v_prev_open);
        -- A counted drawer already includes that day's movements; an uncounted
        -- day's opening does not, so its own cash net has to be added.
        v_from := CASE WHEN v_prev_counted IS NOT NULL THEN v_prev_day + 1 ELSE v_prev_day END;
      ELSE
        v_open := 0;
        v_from := DATE '0001-01-01';
      END IF;
      SELECT v_open + coalesce(sum(CASE WHEN t.kind = 'income' THEN t.amount ELSE -t.amount END), 0)
        INTO v_open
        FROM public.transactions t
       WHERE t.branch_id = b AND t.method = 'cash'
         AND (t.created_at AT TIME ZONE 'Asia/Dhaka')::date >= v_from
         AND (t.created_at AT TIME ZONE 'Asia/Dhaka')::date < d;
    END IF;
  END IF;

  -- The drawer only ever holds cash, so the identity is built from the cash
  -- column of every line and nothing else:
  --   closing = opening + cash sales + cash collections + other cash in
  --             - cash expenses - cash paid to head office
  v_close := v_open + v_cash_sales + v_coll_cash + v_other_cash
             - v_exp_cash - v_dep_cash;

  RETURN QUERY SELECT
    b, d,
    v_open::numeric,
    v_cash_sales::numeric, v_bank_sales::numeric, v_mfs_sales::numeric,
    v_credit::numeric,
    v_coll::numeric, v_coll_cash::numeric, v_coll_mfs::numeric,
    v_other::numeric, v_other_cash::numeric,
    v_exp::numeric, v_exp_cash::numeric,
    v_dep::numeric, v_dep_cash::numeric,
    v_close::numeric,
    v_counted::numeric,
    (v_counted - v_close)::numeric,
    (v_counted IS NOT NULL AND abs(v_counted - v_close) < 0.005);
END $$;
REVOKE ALL ON FUNCTION public.daily_cash_reconciliation(uuid, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.daily_cash_reconciliation(uuid, date) TO authenticated;

-- ---------------------------------------------------------------------------
-- L-6 — return_sale 5-arg core (0050 body): the returned sale's warranty
-- rows are deleted (see the file header for why delete, not flag). The
-- 3-arg / 2-arg delegating overloads (0047) are untouched.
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
  -- L-6: the phone is back on the shelf, so the warranty that belonged to
  -- this sale goes with it (same as delete_sale). The lookup already
  -- refuses returned sales, so this is cleanup, not a behaviour change;
  -- a later re-sale re-creates the row through its trigger.
  DELETE FROM public.device_warranties WHERE sale_id = _sale;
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

-- ---------------------------------------------------------------------------
-- L-9 — create_sale (0050 body): the income row carries its method
-- explicitly instead of relying on the transactions_fill_method trigger.
-- Only the transactions INSERT changes.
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
    -- L-9: method is passed explicitly (defence in depth — the
    -- transactions_fill_method trigger would copy the same
    -- sales.payment_method, but a dropped trigger must not silently
    -- book every non-cash sale as cash).
    INSERT INTO public.transactions (branch_id, kind, category, amount, note, ref_id, method, created_by)
    VALUES (_branch, 'income', CASE WHEN _sale_type='installment' THEN 'Down payment' ELSE 'Sales' END,
            _paid, 'Invoice sale', s_id, coalesce(_method, 'cash'), auth.uid());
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
-- L-7 — purchase_payments CHECK: a reversing row is negative by
-- definition, so the positive-only check from 0004 has to admit it. It
-- CHECK (amount <> 0); every writer still refuses non-positive amounts
-- itself (see the file header). The DO block finds the old check by
-- name-or-definition, so a re-apply is a no-op.
-- ---------------------------------------------------------------------------
DO $$
DECLARE v_old text;
BEGIN
  SELECT conname INTO v_old FROM pg_constraint
   WHERE conrelid = 'public.purchase_payments'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%amount >%';
  IF v_old IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.purchase_payments DROP CONSTRAINT %I', v_old);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.purchase_payments'::regclass
                    AND conname = 'purchase_payments_amount_check') THEN
    ALTER TABLE public.purchase_payments
      ADD CONSTRAINT purchase_payments_amount_check CHECK (amount <> 0);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- L-7 — return_purchase_item (0032 body): a supplier return that refunds
-- money now records a reversing purchase_payments row, so
-- sum(purchase_payments) stays equal to purchases.paid. Only the refund
-- branch changes; the refund maths and the purchases.paid update are
-- exactly as before.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.return_purchase_item(_purchase_item uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  pi public.purchase_items;
  p public.purchases;
  st text;
  v_refund numeric := 0;
  v_method text;
BEGIN
  SELECT * INTO pi FROM public.purchase_items WHERE id = _purchase_item FOR UPDATE;
  IF pi.id IS NULL OR pi.returned THEN RAISE EXCEPTION 'Item not found or already returned'; END IF;
  SELECT * INTO p FROM public.purchases WHERE id = pi.purchase_id FOR UPDATE;
  IF NOT public.can_write_hq(auth.uid())
     AND NOT public.can_approve_branch(auth.uid(), p.branch_id)
     AND NOT public.can_staff_purchase(auth.uid(), p.branch_id) THEN
    RAISE EXCEPTION 'Not allowed to return this purchase item';
  END IF;
  SELECT status INTO st FROM public.inventory_items WHERE id = pi.item_id;
  IF st <> 'in_stock' THEN RAISE EXCEPTION 'Only in-stock items can be returned to supplier'; END IF;
  UPDATE public.inventory_items SET status = 'returned' WHERE id = pi.item_id;
  UPDATE public.purchase_items SET returned = true WHERE id = _purchase_item;
  UPDATE public.purchases SET returned = returned + pi.cost WHERE id = p.id;
  IF p.paid > p.total - p.returned - pi.cost THEN
    -- The supplier hands money back: the refund is the excess of what
    -- was paid over the new net due (total - returned, after this item).
    v_refund := p.paid - (p.total - p.returned - pi.cost);
    INSERT INTO public.transactions(branch_id, kind, category, amount, note, ref_id, created_by)
    VALUES (
      p.branch_id,
      'income',
      'Supplier refund',
      v_refund,
      'Purchase return refund',
      p.id,
      auth.uid()
    );
    -- L-7: the same refund as a reversing payment row, so the payment
    -- history still adds up to what was actually paid. The refund
    -- comes back the way the money went out (latest payment method).
    SELECT method INTO v_method FROM public.purchase_payments
     WHERE purchase_id = p.id ORDER BY created_at DESC LIMIT 1;
    INSERT INTO public.purchase_payments(purchase_id, amount, method, created_by)
    VALUES (p.id, -v_refund, coalesce(v_method, 'cash'), auth.uid());
    UPDATE public.purchases SET paid = total - returned WHERE id = p.id;
  END IF;
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (
    auth.uid(),
    'purchase_return',
    jsonb_build_object('purchase', p.id, 'item', pi.item_id, 'cost', pi.cost, 'refund', v_refund)
  );
END;
$$;
