-- 0131 backdated / flexible entry dates (Troyee-style).
--
-- Entry forms create the record through the existing RPCs, then call
-- apply_entry_date(entity, id, date, reason) when the chosen date is
-- not today. It shifts the record and every linked cash-book /
-- ledger / movement row to the chosen Dhaka date, so the entry
-- lands in that date's sales, cash book, reports and nightly file
-- for that date, and stock/ledger ageing runs from the entry date.
--
-- Safeguards:
--   * future dates are blocked;
--   * permission follows existing scope (Super Admin anywhere,
--     branch roles own branch via can_operate_branch, SR own
--     retailer collection);
--   * a backdated CASH entry into a day whose cash was already
--     counted (daily_cash_records.counted_cash) requires Super
--     Admin + a reason, and never changes counted_cash itself;
--   * no month-lock exists in the system today (audited), so none
--     is invented here;
--   * audit_logs records actual entry timestamp (created_at of the
--     log row), chosen date, entity and who.
-- Idempotent: CREATE OR REPLACE only, no data change on apply.

CREATE OR REPLACE FUNCTION public.apply_entry_date(
  _entity text, _id uuid, _date date, _reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_ts timestamptz := (_date + time '12:00') AT TIME ZONE 'Asia/Dhaka';
  v_branch uuid;
  v_cash boolean := false;
  v_counted numeric;
  v_super boolean := public.sf_is_super(v_uid);
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF _date IS NULL THEN RAISE EXCEPTION 'Entry date is required'; END IF;
  IF _date > v_today THEN
    RAISE EXCEPTION 'Entry date cannot be in the future';
  END IF;

  -- Resolve branch + whether cash moves on the chosen date.
  IF _entity = 'sale' THEN
    SELECT branch_id INTO v_branch FROM public.sales WHERE id = _id;
    v_cash := EXISTS (SELECT 1 FROM public.transactions
                       WHERE ref_id = _id AND method = 'cash');
  ELSIF _entity = 'purchase' THEN
    SELECT branch_id INTO v_branch FROM public.purchases WHERE id = _id;
    v_cash := EXISTS (SELECT 1 FROM public.transactions
                       WHERE ref_id = _id AND method = 'cash');
  ELSIF _entity = 'customer_collection' THEN
    SELECT branch_id, method = 'cash' INTO v_branch, v_cash
      FROM public.customer_collections WHERE id = _id;
  ELSIF _entity = 'retailer_collection' THEN
    SELECT branch_id, method = 'cash' INTO v_branch, v_cash
      FROM public.retailer_collections WHERE id = _id;
    IF v_branch IS NULL THEN
      SELECT branch_id INTO v_branch FROM public.retailer_ledger
       WHERE collection_id = _id LIMIT 1;
    END IF;
  ELSIF _entity = 'supplier_entry' THEN
    SELECT branch_id, method = 'cash' INTO v_branch, v_cash
      FROM public.supplier_account_entries WHERE id = _id;
  ELSIF _entity = 'purchase_payment' THEN
    SELECT p.branch_id, pp.method = 'cash' INTO v_branch, v_cash
      FROM public.purchase_payments pp
      JOIN public.purchases p ON p.id = pp.purchase_id
     WHERE pp.id = _id;
  ELSIF _entity = 'expense' THEN
    SELECT branch_id, method = 'cash' INTO v_branch, v_cash
      FROM public.expenses WHERE id = _id;
  ELSIF _entity = 'finance_settlement' THEN
    SELECT branch_id INTO v_branch FROM public.finance_cases WHERE id = _id;
    v_cash := EXISTS (SELECT 1 FROM public.transactions
                       WHERE ref_id = _id AND method = 'cash');
  ELSIF _entity = 'commission_payout' THEN
    SELECT method = 'cash' INTO v_cash
      FROM public.sr_commission_payouts WHERE id = _id;
    v_branch := NULL; -- dealer house payout; Super Admin / HQ only below
  ELSIF _entity = 'transfer' THEN
    SELECT from_branch_id INTO v_branch
      FROM public.stock_transfers WHERE id = _id;
  ELSIF _entity = 'transaction' THEN
    SELECT branch_id, method = 'cash' INTO v_branch, v_cash
      FROM public.transactions WHERE id = _id;
  ELSIF _entity = 'stock_adjustment' THEN
    SELECT branch_id INTO v_branch
      FROM public.accessory_movements WHERE id = _id;
    IF v_branch IS NULL THEN
      SELECT branch_id INTO v_branch
        FROM public.inventory_movements WHERE id = _id;
    END IF;
  ELSE
    RAISE EXCEPTION 'Unknown entry entity: %', _entity;
  END IF;

  IF _entity <> 'commission_payout' AND v_branch IS NULL THEN
    RAISE EXCEPTION 'Entry not found';
  END IF;

  -- Permission: existing scope, never widened.
  IF NOT v_super THEN
    IF _entity = 'commission_payout' THEN
      IF NOT public.can_write_hq(v_uid) THEN
        RAISE EXCEPTION 'Only HQ can backdate a commission payout';
      END IF;
    ELSIF _entity = 'retailer_collection'
          AND EXISTS (SELECT 1 FROM public.retailer_collections
                       WHERE id = _id AND sr_user_id = v_uid) THEN
      NULL; -- SR own collection
    ELSIF NOT public.can_operate_branch(v_uid, v_branch) THEN
      RAISE EXCEPTION 'You cannot backdate entries for this branch';
    END IF;
  END IF;

  -- Counted/closed day protection for cash.
  IF v_cash AND _date < v_today AND v_branch IS NOT NULL THEN
    SELECT counted_cash INTO v_counted
      FROM public.daily_cash_records
     WHERE branch_id = v_branch AND day = _date;
    IF v_counted IS NOT NULL THEN
      IF NOT v_super THEN
        RAISE EXCEPTION
          'Cash for % was already counted; only Super Admin can backdate cash into that day', _date;
      END IF;
      IF coalesce(trim(_reason), '') = '' THEN
        RAISE EXCEPTION
          'A reason is required to backdate cash into a counted day';
      END IF;
    END IF;
  END IF;

  -- Shift the record + linked rows to the chosen date. counted_cash
  -- itself is never touched.
  IF _entity = 'sale' THEN
    UPDATE public.sales SET created_at = v_ts WHERE id = _id;
    UPDATE public.transactions SET created_at = v_ts WHERE ref_id = _id;
    UPDATE public.finance_cases SET created_at = v_ts WHERE sale_id = _id;
    UPDATE public.installment_plans SET created_at = v_ts WHERE sale_id = _id;
    UPDATE public.customer_due_obligations
       SET created_at = v_ts WHERE sale_id = _id;
    UPDATE public.retailer_ledger SET entry_date = _date WHERE sale_id = _id;
    UPDATE public.policy_accruals SET sale_date = _date WHERE sale_id = _id;
    UPDATE public.accessory_movements m SET moved_on = _date
     WHERE m.transaction_id IN
           (SELECT id FROM public.transactions WHERE ref_id = _id);
  ELSIF _entity = 'purchase' THEN
    UPDATE public.purchases SET created_at = v_ts WHERE id = _id;
    UPDATE public.purchase_payments SET created_at = v_ts
     WHERE purchase_id = _id;
    UPDATE public.transactions SET created_at = v_ts WHERE ref_id = _id;
    UPDATE public.inventory_items ii SET created_at = v_ts
     WHERE ii.id IN (SELECT item_id FROM public.purchase_items
                      WHERE purchase_id = _id AND item_id IS NOT NULL);
    UPDATE public.accessory_movements m SET moved_on = _date
     WHERE m.transaction_id IN
           (SELECT id FROM public.transactions WHERE ref_id = _id);
  ELSIF _entity = 'purchase_payment' THEN
    UPDATE public.purchase_payments SET created_at = v_ts WHERE id = _id;
    -- cash-book row for this payment: newest 'Purchase payment'
    -- transaction for the purchase still dated today.
    UPDATE public.transactions SET created_at = v_ts
     WHERE id = (SELECT t.id FROM public.transactions t
                  JOIN public.purchase_payments pp
                    ON pp.purchase_id = t.ref_id
                 WHERE pp.id = _id AND t.category = 'Purchase payment'
                   AND (t.created_at AT TIME ZONE 'Asia/Dhaka')::date
                       = v_today
                 ORDER BY t.created_at DESC LIMIT 1);
  ELSIF _entity = 'customer_collection' THEN
    UPDATE public.customer_collections
       SET collected_on = _date,
           cleared_on = CASE WHEN cleared_on IS NOT NULL
                             THEN _date ELSE cleared_on END
     WHERE id = _id;
    UPDATE public.transactions SET created_at = v_ts
     WHERE id = (SELECT transaction_id
                   FROM public.customer_collections WHERE id = _id)
        OR ref_id = _id;
  ELSIF _entity = 'retailer_collection' THEN
    UPDATE public.retailer_collections SET collected_on = _date WHERE id = _id;
    UPDATE public.retailer_ledger SET entry_date = _date
     WHERE collection_id = _id;
    UPDATE public.transactions SET created_at = v_ts
     WHERE id = (SELECT transaction_id
                   FROM public.retailer_collections WHERE id = _id)
        OR ref_id = _id;
  ELSIF _entity = 'supplier_entry' THEN
    UPDATE public.supplier_account_entries
       SET entry_date = _date WHERE id = _id;
    UPDATE public.transactions SET created_at = v_ts
     WHERE id = (SELECT transaction_id
                   FROM public.supplier_account_entries WHERE id = _id)
        OR ref_id = _id;
  ELSIF _entity = 'purchase_payment' THEN
    SELECT p.branch_id, pp.method = 'cash' INTO v_branch, v_cash
      FROM public.purchase_payments pp
      JOIN public.purchases p ON p.id = pp.purchase_id
     WHERE pp.id = _id;
  ELSIF _entity = 'expense' THEN
    UPDATE public.expenses SET expense_date = _date WHERE id = _id;
    UPDATE public.transactions SET created_at = v_ts WHERE ref_id = _id;
  ELSIF _entity = 'finance_settlement' THEN
    UPDATE public.finance_cases SET settled_at = v_ts WHERE id = _id;
    UPDATE public.finance_partner_ledger SET created_at = v_ts
     WHERE case_id = _id AND kind = 'received';
    UPDATE public.transactions SET created_at = v_ts WHERE ref_id = _id;
  ELSIF _entity = 'commission_payout' THEN
    UPDATE public.sr_commission_payouts SET paid_on = _date WHERE id = _id;
    UPDATE public.transactions SET created_at = v_ts
     WHERE id = (SELECT transaction_id
                   FROM public.sr_commission_payouts WHERE id = _id)
        OR ref_id = _id;
  ELSIF _entity = 'transfer' THEN
    UPDATE public.stock_transfers
       SET created_at = v_ts,
           received_at = CASE
             WHEN received_at IS NOT NULL
                  AND (received_at AT TIME ZONE 'Asia/Dhaka')::date
                      >= v_today
             THEN v_ts ELSE received_at END
     WHERE id = _id;
  ELSIF _entity = 'transaction' THEN
    UPDATE public.transactions SET created_at = v_ts WHERE id = _id;
  ELSIF _entity = 'stock_adjustment' THEN
    UPDATE public.accessory_movements SET moved_on = _date WHERE id = _id;
    UPDATE public.inventory_movements SET moved_at = v_ts WHERE id = _id;
  END IF;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (v_uid, 'backdated_entry', jsonb_build_object(
    'entity', _entity, 'id', _id, 'entry_date', _date,
    'entered_at', now(), 'branch', v_branch,
    'cash', v_cash, 'counted_day', v_counted IS NOT NULL,
    'reason', nullif(trim(coalesce(_reason, '')), '')));

  RETURN jsonb_build_object('ok', true, 'entity', _entity,
                            'id', _id, 'entry_date', _date);
END $$;
REVOKE ALL ON FUNCTION public.apply_entry_date(text, uuid, date, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_entry_date(text, uuid, date, text)
  TO authenticated;
