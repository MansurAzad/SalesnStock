-- 0106: E2E audit fixes (2026-12-24 audit, main cdde1efa / mig 0105).
-- Additive only: no table/column drops, Accounts/Daily Cash page and
-- its RPCs untouched. Every function below keeps its signature and
-- return type (CREATE OR REPLACE only); policies/triggers are
-- drop-if-exists + recreate so the file is safe to run twice.

CREATE OR REPLACE FUNCTION public.acct_subledger_totals(_from date, _to date, _branch uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_from date := coalesce(_from, '2000-01-01'::date);
  v_to date := coalesce(_to,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
  v jsonb;
BEGIN
  PERFORM public.acct_assert_view();
  WITH sales_period AS (
    SELECT coalesce(sum(total),0) AS revenue, count(*) AS invoices
      FROM public.sales
     WHERE status <> 'returned'
       AND (_branch IS NULL OR branch_id = _branch)
       AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
           BETWEEN v_from AND v_to
  ), cogs_period AS (
    SELECT coalesce(sum(ii.purchase_price),0) AS cogs
      FROM public.sale_items si
      JOIN public.sales s ON s.id = si.sale_id
      JOIN public.inventory_items ii ON ii.id = si.item_id
     WHERE s.status <> 'returned'
       AND (_branch IS NULL OR s.branch_id = _branch)
       AND (s.created_at AT TIME ZONE 'Asia/Dhaka')::date
           BETWEEN v_from AND v_to
  ), tx_period AS (
    SELECT kind, category, method, sum(amount) AS total
      FROM public.transactions
     WHERE (_branch IS NULL OR branch_id = _branch)
       AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
           BETWEEN v_from AND v_to
     GROUP BY kind, category, method
  ), tx_all AS (
    SELECT method,
           sum(CASE WHEN kind='income' THEN amount ELSE -amount END)
             AS net
      FROM public.transactions
     WHERE (_branch IS NULL OR branch_id = _branch)
       AND (created_at AT TIME ZONE 'Asia/Dhaka')::date <= v_to
     GROUP BY method
  ), supplier_bal AS (
    SELECT s.id,
      s.opening_payable
      + coalesce((SELECT sum(p.total - p.returned - p.paid)
                    FROM public.purchases p
                   WHERE p.supplier_id = s.id
                     AND (_branch IS NULL OR p.branch_id = _branch)),0)
      - coalesce((SELECT sum(e.amount
                        - coalesce((SELECT sum(a.amount)
                                      FROM public.supplier_entry_allocations a
                                     WHERE a.entry_id = e.id),0))
                    FROM public.supplier_account_entries e
                   WHERE e.supplier_id = s.id AND e.status = 'cleared'
                     AND (_branch IS NULL OR e.branch_id = _branch
                          OR e.branch_id IS NULL)),0)
      AS balance
      FROM public.suppliers s
     WHERE _branch IS NULL OR s.branch_id = _branch
        OR s.branch_id IS NULL
  )
  SELECT jsonb_build_object(
    'sales_revenue', (SELECT revenue FROM sales_period),
    'sales_invoices', (SELECT invoices FROM sales_period),
    'cogs', (SELECT cogs FROM cogs_period),
    'other_income', coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='income'
         AND category NOT IN ('Sales','Down payment','Installment',
                              'Retailer collection','Accessory sale',
                              'Customer due collection',
                              'Policy brand receipt',
                              'Policy recovery',
                              -- 0106: partner settlement / supplier
                              -- refund / partner receipt are balance
                              -- sheet movements (receivable/payable
                              -- already counted), never other income.
                              'finance_settlement','Supplier refund',
                              'Finance partner receipt')),0)
      + coalesce((SELECT sum(r.amount)
                    FROM public.policy_income_recognitions r
                    JOIN public.policy_accruals pa
                      ON pa.id = r.accrual_id
                   WHERE pa.status NOT IN ('reversed','rejected')
                     AND (_branch IS NULL OR pa.branch_id = _branch)
                     AND (r.created_at AT TIME ZONE 'Asia/Dhaka')::date
                         BETWEEN v_from AND v_to), 0),
    'expenses_by_category', coalesce((SELECT jsonb_agg(
        jsonb_build_object('category', category, 'total', total)
        ORDER BY total DESC)
       FROM (SELECT category, sum(total) AS total FROM (
              SELECT category, total FROM tx_period
               WHERE kind='expense'
                 AND category NOT IN ('Purchase payment',
                   'Supplier advance','Sale refund','Reversal',
                   'HQ deposit','Retailer sale refund',
                   'Policy cashback (brand)',
                   'Policy SR payout (brand)',
                   'Policy retailer adjustment (brand)',
                   -- 0106: settlement reversal undoes a receipt,
                   -- it is not an expense.
                   'finance_settlement_reversal')
              UNION ALL
              SELECT 'Customer due write-off', sum(amount)
                FROM public.customer_collections
               WHERE kind = 'write_off' AND status = 'active'
                 AND (_branch IS NULL OR branch_id = _branch)
                 AND collected_on BETWEEN v_from AND v_to
              UNION ALL
              SELECT 'Policy write-off loss', sum(st.amount)
                FROM public.policy_settlements st
                JOIN public.policy_accruals pa
                  ON pa.id = st.accrual_id
               WHERE st.kind = 'writeoff_loss'
                 AND pa.funder = 'brand'
                 AND (_branch IS NULL OR pa.branch_id = _branch)
                 AND st.settled_on BETWEEN v_from AND v_to
             ) x WHERE total IS NOT NULL AND total <> 0
              GROUP BY category) e), '[]'::jsonb),
    'expenses_total', coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='expense'
         AND category NOT IN ('Purchase payment','Supplier advance',
           'Sale refund','Reversal','HQ deposit',
           'Retailer sale refund','Policy cashback (brand)',
           'Policy SR payout (brand)',
           'Policy retailer adjustment (brand)',
           'finance_settlement_reversal')),0)
      + coalesce((SELECT sum(amount)
                    FROM public.customer_collections
                   WHERE kind = 'write_off' AND status = 'active'
                     AND (_branch IS NULL OR branch_id = _branch)
                     AND collected_on BETWEEN v_from AND v_to), 0)
      + coalesce((SELECT sum(st.amount)
                    FROM public.policy_settlements st
                    JOIN public.policy_accruals pa
                      ON pa.id = st.accrual_id
                   WHERE st.kind = 'writeoff_loss'
                     AND pa.funder = 'brand'
                     AND (_branch IS NULL OR pa.branch_id = _branch)
                     AND st.settled_on BETWEEN v_from AND v_to), 0),
    'cash_net', coalesce((SELECT net FROM tx_all WHERE method='cash'),0),
    'bank_net', coalesce((SELECT net FROM tx_all WHERE method='bank'),0),
    'mfs_net', coalesce((SELECT sum(net) FROM tx_all
       WHERE method IN ('bkash','nagad','rocket')),0),
    'other_method_net', coalesce((SELECT sum(net) FROM tx_all
       WHERE method IN ('card','cheque','online')),0),
    'inventory_cost', coalesce((SELECT sum(purchase_price)
       FROM public.inventory_items
      WHERE status IN ('in_stock','in_transit')
        AND (_branch IS NULL OR branch_id = _branch)),0),
    'inventory_phones', coalesce((SELECT count(*)
       FROM public.inventory_items
      WHERE status IN ('in_stock','in_transit')
        AND (_branch IS NULL OR branch_id = _branch)),0),
    'accessory_cost', coalesce((SELECT sum(qty_on_hand * avg_cost)
       FROM public.accessory_stock
      WHERE _branch IS NULL OR branch_id = _branch),0),
    'customer_receivable', coalesce((SELECT
        sum(greatest(i.amount - i.paid_amount, 0))
       FROM public.installments i
      WHERE i.cancelled = false AND i.paid_amount < i.amount
        AND (_branch IS NULL OR i.branch_id = _branch)),0)
      + coalesce((SELECT sum(public.customer_sale_due(s.id))
       FROM public.sales s
      WHERE s.sale_type = 'customer_credit' AND s.status = 'completed'
        AND (_branch IS NULL OR s.branch_id = _branch)),0),
    'partner_receivable', coalesce((SELECT sum(amount)
       FROM public.finance_cases
      WHERE status = 'pending'
        AND (_branch IS NULL OR branch_id = _branch)),0),
    'retailer_receivable', coalesce((SELECT sum(debit - credit)
       FROM public.retailer_ledger
      WHERE _branch IS NULL OR branch_id = _branch
         OR branch_id IS NULL),0),
    'supplier_payable', coalesce((SELECT sum(greatest(balance,0))
       FROM supplier_bal),0),
    'supplier_advance', coalesce((SELECT sum(greatest(-balance,0))
       FROM supplier_bal),0),
    'customer_credit_receivable', coalesce((SELECT
        sum(public.customer_sale_due(s.id))
       FROM public.sales s
      WHERE s.sale_type = 'customer_credit' AND s.status = 'completed'
        AND (_branch IS NULL OR s.branch_id = _branch)),0),
    'customer_writeoff_expense', coalesce((SELECT sum(amount)
       FROM public.customer_collections
      WHERE kind = 'write_off' AND status = 'active'
        AND (_branch IS NULL OR branch_id = _branch)
        AND collected_on BETWEEN v_from AND v_to),0),
    'policy_brand_receivable', coalesce((SELECT
        sum(amount - brand_received_amount)
       FROM public.policy_accruals
      WHERE funder = 'brand' AND sr_route <> 'direct_brand'
        AND status IN ('pending','submitted','approved','partial')
        AND (_branch IS NULL OR branch_id = _branch)),0),
    'policy_payable', coalesce((SELECT
        sum(greatest(amount - paid_out_amount, 0))
       FROM public.policy_accruals
      WHERE beneficiary IN ('sr','salesman','retailer')
        AND sr_route <> 'direct_brand'
        AND status NOT IN ('reversed','rejected','settled')
        AND (_branch IS NULL OR branch_id = _branch)),0),
    'policy_income_recognized', coalesce((SELECT sum(r.amount)
       FROM public.policy_income_recognitions r
       JOIN public.policy_accruals pa ON pa.id = r.accrual_id
      WHERE pa.status NOT IN ('reversed','rejected')
        AND (_branch IS NULL OR pa.branch_id = _branch)
        AND (r.created_at AT TIME ZONE 'Asia/Dhaka')::date
            BETWEEN v_from AND v_to),0),
    -- 0106: accessory margin. Revenue is the 'Accessory sale' cash
    -- book row (excluded from other_income above so it is counted
    -- exactly once, here); COGS is the sale movements' avg cost.
    'accessory_revenue', coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='income' AND category='Accessory sale'),0),
    'accessory_cogs', coalesce((SELECT
        sum(-m.qty_delta * coalesce(m.unit_cost,0))
       FROM public.accessory_movements m
      WHERE m.movement_type = 'sale'
        AND m.reversed_by IS NULL
        AND (_branch IS NULL OR m.branch_id = _branch)
        AND coalesce(m.moved_on,
              (m.created_at AT TIME ZONE 'Asia/Dhaka')::date)
            BETWEEN v_from AND v_to),0),
    'purchases_period', coalesce((SELECT sum(total - returned)
       FROM public.purchases
      WHERE (_branch IS NULL OR branch_id = _branch)
        AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
            BETWEEN v_from AND v_to),0),
    'cash_in_period', coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='income'),0),
    'cash_out_period', coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='expense'),0)
  ) INTO v;
  RETURN v;
END $function$
;

CREATE OR REPLACE FUNCTION public.record_policy_accruals_for_sale(_sale uuid, _cashback_given boolean DEFAULT false, _cashback_method text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  s public.sales%ROWTYPE;
  v_created integer := 0;
  v_total numeric := 0;
  v_lines jsonb;
  v_skipped_sr integer := 0;
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF NOT (public.policy_is_admin(auth.uid())
          OR public.can_operate_branch(auth.uid(), s.branch_id)) THEN
    RAISE EXCEPTION 'Not allowed to record policy accruals for this sale';
  END IF;
  IF s.status = 'returned' THEN
    RAISE EXCEPTION 'This sale was returned; accruals cannot be recorded';
  END IF;
  IF coalesce(_cashback_given, false)
     AND coalesce(_cashback_method, '') = '' THEN
    RAISE EXCEPTION 'Choose how the cashback was given';
  END IF;

  WITH lines AS (
    SELECT * FROM public.policy_compute_sale_lines(_sale)
     WHERE NOT is_cashback OR coalesce(_cashback_given, false)
  ),
  inserted AS (
    INSERT INTO public.policy_accruals (
      policy_id, sale_id, sale_item_id, imei, branch_id, brand,
      beneficiary, funder, sr_user_id, retailer_id, customer_id,
      amount, cashback_given, cashback_method, cashback_given_on,
      sale_date, sr_route, created_by)
    SELECT l.policy_id, s.id, l.sale_item_id, l.imei, s.branch_id,
           l.brand, l.beneficiary, l.funder,
           CASE WHEN l.beneficiary IN ('sr','salesman')
                THEN s.sr_user_id END,
           CASE WHEN l.beneficiary = 'retailer'
                THEN s.retailer_id END,
           CASE WHEN l.beneficiary = 'customer'
                THEN s.customer_id END,
           l.amount,
           -- 0106: insert NOT given. policy_mark_cashback_given below
           -- is the only path that posts paid_out + settlement + the
           -- shop-cash transaction, and it skips rows already marked
           -- given — inserting given=true meant first-time cashback
           -- never hit the cash book.
           false, NULL, NULL,
           (s.created_at AT TIME ZONE 'Asia/Dhaka')::date,
           l.sr_route, auth.uid()
      FROM lines l
     WHERE (l.beneficiary NOT IN ('sr','salesman')
            OR s.sr_user_id IS NOT NULL)
       AND NOT EXISTS (
             SELECT 1 FROM public.policy_accruals a
              WHERE a.policy_id = l.policy_id
                AND (a.status NOT IN ('reversed','rejected')
                     -- 0106: a reversed row whose money already
                     -- moved (brand paid / paid out / cashback
                     -- given) must not be duplicated by a fresh
                     -- claimable/payable row (un-return path).
                     OR coalesce(a.brand_received_amount,0) > 0
                     OR coalesce(a.paid_out_amount,0) > 0
                     OR a.cashback_given)
                AND ((l.sale_item_id IS NOT NULL
                      AND a.sale_item_id = l.sale_item_id
                      AND a.beneficiary = l.beneficiary)
                     OR (l.imei IS NOT NULL AND a.imei = l.imei)))
     ON CONFLICT DO NOTHING
    RETURNING id, policy_id, beneficiary, amount, imei,
              cashback_given
  )
  SELECT count(*), coalesce(sum(amount), 0),
         coalesce(jsonb_agg(jsonb_build_object(
           'id', id, 'policy_id', policy_id,
           'beneficiary', beneficiary, 'amount', amount,
           'imei', imei, 'cashback_given', cashback_given)), '[]'::jsonb)
    INTO v_created, v_total, v_lines
    FROM inserted;

  IF coalesce(_cashback_given, false) THEN
    PERFORM public.policy_mark_cashback_given(a.id, _cashback_method)
      FROM public.policy_accruals a
      JOIN public.policy_master pm ON pm.id = a.policy_id
     WHERE a.sale_id = _sale AND NOT a.cashback_given
       AND (pm.policy_type = 'cashback' OR a.beneficiary = 'customer')
       AND a.status NOT IN ('reversed','rejected');
  END IF;
  SELECT count(*) INTO v_skipped_sr
    FROM public.policy_compute_sale_lines(_sale) l
   WHERE l.beneficiary IN ('sr','salesman') AND s.sr_user_id IS NULL;
  IF v_created > 0 THEN
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'record_policy_accruals',
            jsonb_build_object('sale', s.id, 'invoice', s.invoice_no,
                               'created', v_created, 'total', v_total,
                               'cashback_given',
                               coalesce(_cashback_given, false)));
  END IF;
  RETURN jsonb_build_object('created', v_created, 'total', v_total,
    'lines', v_lines, 'skipped_sr_no_identity', v_skipped_sr,
    'warning', CASE WHEN v_skipped_sr > 0
      THEN 'SR incentive skipped: this sale has no SR recorded'
      ELSE NULL END);
END $function$
;

CREATE OR REPLACE FUNCTION public.record_cashback_given(_sale uuid, _method text, _amount numeric DEFAULT NULL::numeric, _policy uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  s public.sales%ROWTYPE;
  v_result jsonb;
  v_count integer;
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF NOT (public.policy_is_admin(auth.uid())
          OR public.can_operate_branch(auth.uid(), s.branch_id)) THEN
    RAISE EXCEPTION 'Not allowed to record cashback for this sale';
  END IF;
  IF coalesce(_method, '') = '' THEN
    RAISE EXCEPTION 'Choose how the cashback was given';
  END IF;

  v_result := public.record_policy_accruals_for_sale(
                _sale, true, _method);
  PERFORM public.policy_mark_cashback_given(a.id, _method)
    FROM public.policy_accruals a
    JOIN public.policy_master pm ON pm.id = a.policy_id
   WHERE a.sale_id = _sale
     AND (pm.policy_type = 'cashback' OR a.beneficiary = 'customer')
     AND NOT a.cashback_given
     AND a.status NOT IN ('reversed','rejected')
     AND (_policy IS NULL OR a.policy_id = _policy);
  IF NOT EXISTS (
    SELECT 1 FROM public.policy_accruals a
    JOIN public.policy_master pm ON pm.id = a.policy_id
   WHERE a.sale_id = _sale AND a.cashback_given
     AND a.status NOT IN ('reversed','rejected')
     AND (pm.policy_type = 'cashback' OR a.beneficiary = 'customer')
     AND (_policy IS NULL OR a.policy_id = _policy)) THEN
    RAISE EXCEPTION
      'No matching cashback policy for this sale; create the policy first';
  END IF;

  IF _amount IS NOT NULL THEN
    IF _amount <= 0 THEN
      RAISE EXCEPTION 'Cashback amount must be greater than zero';
    END IF;
    SELECT count(*) INTO v_count
      FROM public.policy_accruals a
      JOIN public.policy_master pm ON pm.id = a.policy_id
     WHERE a.sale_id = _sale AND a.cashback_given
       AND a.status IN ('pending','submitted')
       AND a.claim_id IS NULL
       AND (pm.policy_type = 'cashback' OR a.beneficiary = 'customer')
       AND (_policy IS NULL OR a.policy_id = _policy);
    IF v_count = 0 THEN
      RAISE EXCEPTION
        'No matching cashback policy for this sale; create the policy first';
    END IF;
    IF v_count > 1 THEN
      RAISE EXCEPTION
        'Several cashback lines match; choose the policy to set the amount';
    END IF;
    -- 0106: the override must move every leg together — accrual
    -- amount, paid_out_amount, the cashback_given settlement and
    -- its cash-book transaction — or the books disagree.
    DECLARE v_accrual uuid; v_tx uuid;
    BEGIN
      SELECT a.id INTO v_accrual
        FROM public.policy_accruals a
        JOIN public.policy_master pm ON pm.id = a.policy_id
       WHERE a.sale_id = _sale AND a.cashback_given
         AND a.status IN ('pending','submitted')
         AND a.claim_id IS NULL
         AND (pm.policy_type = 'cashback' OR a.beneficiary = 'customer')
         AND (_policy IS NULL OR a.policy_id = _policy)
       FOR UPDATE OF a;
      UPDATE public.policy_accruals
         SET amount = _amount, paid_out_amount = _amount,
             settled_amount = greatest(settled_amount, _amount),
             updated_at = now()
       WHERE id = v_accrual;
      UPDATE public.policy_settlements
         SET amount = _amount
       WHERE accrual_id = v_accrual AND kind = 'cashback_given'
       RETURNING transaction_id INTO v_tx;
      IF v_tx IS NOT NULL THEN
        UPDATE public.transactions SET amount = _amount
         WHERE id = v_tx;
      END IF;
    END;
  END IF;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'record_cashback_given',
          jsonb_build_object('sale', s.id, 'invoice', s.invoice_no,
                             'method', _method, 'amount', _amount,
                             'policy', _policy));
  RETURN v_result;
END $function$
;

CREATE OR REPLACE FUNCTION public.approve_income_recognition(_claim uuid DEFAULT NULL::uuid, _accrual uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  c public.policy_claims%ROWTYPE;
  a record; v_increment numeric := 0; v_take numeric;
  v_has_bank boolean; v_bank_total numeric := 0;
  v_bank_left numeric := 0;
BEGIN
  IF NOT public.policy_has_role(auth.uid(), ARRAY['super_admin']) THEN
    RAISE EXCEPTION
      'Only Super Admin can approve income recognition';
  END IF;
  IF _claim IS NOT NULL THEN
    SELECT * INTO c FROM public.policy_claims
     WHERE id = _claim FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Claim not found'; END IF;
    SELECT EXISTS (
      SELECT 1 FROM public.policy_settlements st
       WHERE st.claim_id = _claim AND st.kind = 'brand_receipt'
         AND (st.method = 'bank' OR c.bank_account_id IS NOT NULL))
      INTO v_has_bank;
    IF c.status = 'rejected' THEN
      RAISE EXCEPTION 'A rejected claim has no income to recognise';
    END IF;
    IF c.received_amount <= 0 OR NOT v_has_bank THEN
      RAISE EXCEPTION
        'Income can be recognised only after brand money arrives in the bank';
    END IF;
    -- 0106: recognise only the bank-received portion. Override
    -- (non-bank) receipts raise brand_received_amount but are not
    -- bank money, so they cap recognition until bank money lands.
    SELECT coalesce(sum(amount),0) INTO v_bank_total
      FROM public.policy_settlements
     WHERE claim_id = _claim AND kind = 'brand_receipt'
       AND method = 'bank';
    v_bank_left := greatest(v_bank_total
                            - c.income_recognized_amount, 0);
    FOR a IN
      SELECT * FROM public.policy_accruals
       WHERE claim_id = _claim AND funder = 'brand'
         AND beneficiary IN ('dealer_house','shop_owner')
         AND status NOT IN ('reversed','rejected')
         AND brand_received_amount > income_recognized_amount
       ORDER BY sale_date, created_at, id FOR UPDATE
    LOOP
      EXIT WHEN v_bank_left <= 0;
      v_take := least(a.brand_received_amount
                        - a.income_recognized_amount, v_bank_left);
      v_bank_left := v_bank_left - v_take;
      UPDATE public.policy_accruals
         SET income_recognized_amount =
               income_recognized_amount + v_take,
             income_recognized_at = now(),
             income_recognized_by = auth.uid(), updated_at = now()
       WHERE id = a.id;
      INSERT INTO public.policy_income_recognitions
        (claim_id, accrual_id, amount, recognized_by)
      VALUES (_claim, a.id, v_take, auth.uid());
      v_increment := v_increment + v_take;
    END LOOP;
    IF v_increment <= 0 THEN
      RAISE EXCEPTION
        'No new dealer-house/shop-owner income to recognise on this claim (already recognised, or beneficiary is SR/retailer/customer)';
    END IF;
    UPDATE public.policy_claims
       SET income_recognized_amount =
             income_recognized_amount + v_increment,
           income_recognized_at = now(),
           income_recognized_by = auth.uid(), updated_at = now()
     WHERE id = _claim;
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'approve_income_recognition',
            jsonb_build_object('claim', _claim, 'claim_no', c.claim_no,
                               'amount', v_increment));
    RETURN jsonb_build_object('claim_no', c.claim_no,
                              'recognized', v_increment);
  ELSIF _accrual IS NOT NULL THEN
    SELECT * INTO a FROM public.policy_accruals
     WHERE id = _accrual FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Accrual not found'; END IF;
    IF a.status IN ('reversed','rejected') THEN
      RAISE EXCEPTION 'A % accrual has no income to recognise', a.status;
    END IF;
    IF a.funder <> 'brand'
       OR a.beneficiary NOT IN ('dealer_house','shop_owner') THEN
      RAISE EXCEPTION
        'Only brand-funded dealer-house / shop-owner incentive is recognised as income';
    END IF;
    SELECT EXISTS (
      SELECT 1 FROM public.policy_settlements st
       WHERE st.kind = 'brand_receipt' AND st.method = 'bank'
         AND (st.accrual_id = _accrual
              OR (a.claim_id IS NOT NULL
                  AND st.claim_id = a.claim_id)))
      INTO v_has_bank;
    IF a.brand_received_amount <= 0 OR NOT v_has_bank THEN
      RAISE EXCEPTION
        'Income can be recognised only after brand money arrives in the bank';
    END IF;
    -- 0106: cap at the bank-received portion of the claim (bank
    -- settlements minus what other accruals already recognised).
    IF a.claim_id IS NOT NULL THEN
      SELECT coalesce(sum(amount),0) INTO v_bank_total
        FROM public.policy_settlements
       WHERE claim_id = a.claim_id AND kind = 'brand_receipt'
         AND method = 'bank';
      SELECT coalesce(sum(income_recognized_amount),0)
        INTO v_bank_left
        FROM public.policy_accruals
       WHERE claim_id = a.claim_id AND id <> _accrual
         AND status NOT IN ('reversed','rejected');
      v_bank_left := greatest(v_bank_total - v_bank_left
                              - a.income_recognized_amount, 0);
    ELSE
      SELECT coalesce(sum(amount),0) INTO v_bank_left
        FROM public.policy_settlements
       WHERE accrual_id = _accrual AND kind = 'brand_receipt'
         AND method = 'bank';
      v_bank_left := greatest(v_bank_left
                              - a.income_recognized_amount, 0);
    END IF;
    v_increment := least(a.brand_received_amount
                           - a.income_recognized_amount,
                         v_bank_left);
    IF v_increment <= 0 THEN
      RAISE EXCEPTION 'This income is already recognised';
    END IF;
    UPDATE public.policy_accruals
       SET income_recognized_amount =
             income_recognized_amount + v_increment,
           income_recognized_at = now(),
           income_recognized_by = auth.uid(), updated_at = now()
     WHERE id = _accrual;
    INSERT INTO public.policy_income_recognitions
      (claim_id, accrual_id, amount, recognized_by)
    VALUES (a.claim_id, _accrual, v_increment, auth.uid());
    -- 0106: accrual-level approval keeps the claim total in step.
    IF a.claim_id IS NOT NULL THEN
      UPDATE public.policy_claims
         SET income_recognized_amount =
               income_recognized_amount + v_increment,
             income_recognized_at = now(),
             income_recognized_by = auth.uid(), updated_at = now()
       WHERE id = a.claim_id;
    END IF;
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'approve_income_recognition',
            jsonb_build_object('accrual', _accrual,
                               'amount', v_increment));
    RETURN jsonb_build_object('accrual', _accrual,
                              'recognized', v_increment);
  END IF;
  RAISE EXCEPTION 'Choose a claim or an accrual';
END $function$
;

-- 0106 (#6): one reversal path for every policy accrual reversal
-- (sale return / sale delete / manual reverse). Un-recognises income
-- (negative recognition row), keeps the claim totals in step, and
-- books a recovery settlement for money already out/received.
CREATE OR REPLACE FUNCTION public.policy_reverse_accrual_0106(
  _accrual uuid, _flag text, _note text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public' AS $function$
DECLARE a public.policy_accruals%ROWTYPE; v_recovery numeric;
BEGIN
  SELECT * INTO a FROM public.policy_accruals
   WHERE id = _accrual FOR UPDATE;
  IF NOT FOUND OR a.status = 'reversed' THEN RETURN; END IF;
  IF a.income_recognized_amount > 0 THEN
    INSERT INTO public.policy_income_recognitions
      (claim_id, accrual_id, amount, recognized_by)
    VALUES (a.claim_id, a.id, -a.income_recognized_amount, auth.uid());
    IF a.claim_id IS NOT NULL THEN
      UPDATE public.policy_claims
         SET income_recognized_amount = greatest(
               income_recognized_amount - a.income_recognized_amount, 0),
             updated_at = now()
       WHERE id = a.claim_id;
    END IF;
  END IF;
  IF a.claim_id IS NOT NULL THEN
    -- Claim total/approved shrink by the unreceived part only;
    -- money the brand already sent stays a claim variance.
    UPDATE public.policy_claims
       SET total_amount = greatest(total_amount
             - greatest(a.amount - a.brand_received_amount, 0), 0),
           approved_amount = CASE WHEN approved_amount IS NULL
             THEN NULL ELSE greatest(received_amount, least(
               approved_amount,
               greatest(total_amount
                 - greatest(a.amount - a.brand_received_amount, 0),
                 0))) END,
           updated_at = now()
     WHERE id = a.claim_id;
  END IF;
  v_recovery := greatest(a.paid_out_amount - a.brand_received_amount, 0)
    + CASE WHEN a.cashback_given AND a.brand_received_amount > 0
           THEN a.brand_received_amount ELSE 0 END;
  IF v_recovery > 0 THEN
    INSERT INTO public.policy_settlements
      (accrual_id, claim_id, amount, method, kind, reason, created_by)
    VALUES (a.id, a.claim_id, v_recovery, 'adjustment', 'recovery',
            _note || ' — recover cashback/payout or repay brand',
            auth.uid());
  END IF;
  UPDATE public.policy_accruals
     SET status = 'reversed',
         income_recognized_amount = 0,
         income_recognized_at = NULL,
         income_recognized_by = NULL,
         flagged = true,
         flag_reason = _flag
           || CASE WHEN v_recovery > 0
                   THEN ' — recovery due ' || v_recovery::text
                   ELSE '' END
           || CASE WHEN a.claim_id IS NOT NULL
                        AND a.brand_received_amount > 0
                   THEN ' — claim variance: brand already paid'
                   ELSE '' END,
         note = coalesce(note || ' · ', '') || _note,
         updated_at = now()
   WHERE id = a.id;
END $function$;
REVOKE ALL ON FUNCTION public.policy_reverse_accrual_0106(uuid,text,text)
  FROM PUBLIC, anon, authenticated;


CREATE OR REPLACE FUNCTION public.policy_reverse_on_sale_return()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public' AS $function$
DECLARE a record;
BEGIN
  IF NEW.status = 'returned' AND OLD.status IS DISTINCT FROM 'returned' THEN
    FOR a IN SELECT id FROM public.policy_accruals
              WHERE sale_id = NEW.id AND status <> 'reversed'
    LOOP
      PERFORM public.policy_reverse_accrual_0106(
        a.id, 'Sale returned', 'Auto-reversed: sale returned');
    END LOOP;
  END IF;
  RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.policy_reverse_on_sale_delete()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public' AS $function$
DECLARE a record;
BEGIN
  FOR a IN SELECT id FROM public.policy_accruals
            WHERE sale_id = OLD.id AND status <> 'reversed'
  LOOP
    PERFORM public.policy_reverse_accrual_0106(
      a.id, 'Sale deleted — check recovery / claim variance',
      'Auto-reversed: sale deleted');
  END LOOP;
  RETURN OLD;
END $function$;

CREATE OR REPLACE FUNCTION public.reverse_policy_accruals_for_sale(_sale uuid, _reason text)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_count integer := 0; a record;
BEGIN
  IF NOT public.policy_is_admin(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can reverse accruals';
  END IF;
  IF trim(coalesce(_reason, '')) = '' THEN
    RAISE EXCEPTION 'Write the reason for reversing';
  END IF;
  -- 0106: same un-recognise + claim-total + recovery path as the
  -- return/delete triggers (was: bare status flip).
  FOR a IN SELECT id FROM public.policy_accruals
            WHERE sale_id = _sale AND status <> 'reversed'
  LOOP
    PERFORM public.policy_reverse_accrual_0106(
      a.id, 'Manually reversed', 'Reversed: ' || trim(_reason));
    v_count := v_count + 1;
  END LOOP;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'reverse_policy_accruals',
          jsonb_build_object('sale', _sale, 'reversed', v_count,
                             'reason', trim(_reason)));
  RETURN v_count;
END $function$
;

CREATE OR REPLACE FUNCTION public.policy_recalc_sale_accruals(_sale uuid, _reason text DEFAULT 'Sale edited'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  s public.sales%ROWTYPE;
  v_updated integer := 0;
  v_reversed integer := 0;
  v_created integer := 0;
  v_flagged integer := 0;
  v_had_accruals boolean;
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale;
  IF NOT FOUND OR s.status = 'returned' THEN
    RETURN jsonb_build_object('updated', 0, 'reversed', 0,
                              'created', 0, 'flagged', 0);
  END IF;
  v_had_accruals := EXISTS (
    SELECT 1 FROM public.policy_accruals WHERE sale_id = _sale);
  IF NOT v_had_accruals THEN
    RETURN jsonb_build_object('updated', 0, 'reversed', 0,
                              'created', 0, 'flagged', 0);
  END IF;

  -- Locked accruals: never change the money, flag the variance.
  WITH lines AS (SELECT * FROM public.policy_compute_sale_lines(_sale)),
  flagged AS (
    UPDATE public.policy_accruals a
       SET flagged = true,
           flag_reason = 'Sale edited — accrual variance: was '
             || a.amount::text || ', now '
             || coalesce(l.amount::text, '0 (no longer earned)'),
           updated_at = now()
      FROM public.policy_accruals a2
      LEFT JOIN lines l
        ON l.policy_id = a2.policy_id
       AND l.sale_item_id IS NOT DISTINCT FROM a2.sale_item_id
       AND l.beneficiary = a2.beneficiary
     WHERE a.id = a2.id
       AND a2.sale_id = _sale
       AND a2.status NOT IN ('reversed', 'rejected')
       AND (a2.status <> 'pending' OR a2.claim_id IS NOT NULL
            OR a2.cashback_given
            OR coalesce(a2.settled_amount, 0) > 0
            OR coalesce(a2.brand_received_amount, 0) > 0
            OR coalesce(a2.paid_out_amount, 0) > 0
            OR coalesce(a2.income_recognized_amount, 0) <> 0)
       AND (l.policy_id IS NULL OR l.amount <> a2.amount)
    RETURNING a.id)
  SELECT count(*) INTO v_flagged FROM flagged;

  -- Pending unlocked accruals no longer earned: reverse them.
  WITH lines AS (SELECT * FROM public.policy_compute_sale_lines(_sale)),
  reversed AS (
    UPDATE public.policy_accruals a
       SET status = 'reversed',
           note = coalesce(a.note || ' · ', '')
                  || 'Auto-reversed: ' || _reason,
           updated_at = now()
     WHERE a.sale_id = _sale
       AND a.status = 'pending' AND a.claim_id IS NULL
       AND NOT a.cashback_given
       AND coalesce(a.settled_amount, 0) = 0
       AND coalesce(a.brand_received_amount, 0) = 0
       AND coalesce(a.paid_out_amount, 0) = 0
       AND coalesce(a.income_recognized_amount, 0) = 0
       AND NOT EXISTS (
             SELECT 1 FROM lines l
              WHERE l.policy_id = a.policy_id
                AND l.sale_item_id IS NOT DISTINCT FROM a.sale_item_id
                AND l.beneficiary = a.beneficiary)
    RETURNING a.id)
  SELECT count(*) INTO v_reversed FROM reversed;

  -- Pending unlocked accruals still earned: follow the edited sale.
  WITH lines AS (SELECT * FROM public.policy_compute_sale_lines(_sale)),
  updated AS (
    UPDATE public.policy_accruals a
       SET amount = l.amount,
           imei = l.imei,
           brand = l.brand,
           funder = l.funder,
           sr_route = l.sr_route,
           sr_user_id = CASE WHEN l.beneficiary IN ('sr', 'salesman')
                             THEN s.sr_user_id ELSE a.sr_user_id END,
           retailer_id = CASE WHEN l.beneficiary = 'retailer'
                              THEN s.retailer_id ELSE a.retailer_id END,
           customer_id = CASE WHEN l.beneficiary = 'customer'
                              THEN s.customer_id ELSE a.customer_id END,
           flagged = CASE WHEN a.flag_reason LIKE 'Sale edited%'
                          THEN false ELSE a.flagged END,
           flag_reason = CASE WHEN a.flag_reason LIKE 'Sale edited%'
                              THEN NULL ELSE a.flag_reason END,
           updated_at = now()
      FROM lines l
     WHERE a.sale_id = _sale
       AND a.status = 'pending' AND a.claim_id IS NULL
       AND NOT a.cashback_given
       AND coalesce(a.settled_amount, 0) = 0
       AND coalesce(a.brand_received_amount, 0) = 0
       AND coalesce(a.paid_out_amount, 0) = 0
       AND coalesce(a.income_recognized_amount, 0) = 0
       AND l.policy_id = a.policy_id
       AND l.sale_item_id IS NOT DISTINCT FROM a.sale_item_id
       AND l.beneficiary = a.beneficiary
       AND (a.amount <> l.amount
            OR a.imei IS DISTINCT FROM l.imei)
    RETURNING a.id)
  SELECT count(*) INTO v_updated FROM updated;

  -- Newly earned lines (item swap to a policy model, un-return):
  -- insert pending. Cashback lines are never invented by an edit —
  -- cashback enters only when actually given (POS / record_cashback).
  WITH lines AS (
    SELECT * FROM public.policy_compute_sale_lines(_sale)
     WHERE NOT is_cashback),
  inserted AS (
    INSERT INTO public.policy_accruals (
      policy_id, sale_id, sale_item_id, imei, branch_id, brand,
      beneficiary, funder, sr_user_id, retailer_id, customer_id,
      amount, sale_date, sr_route, created_by)
    SELECT l.policy_id, s.id, l.sale_item_id, l.imei, s.branch_id,
           l.brand, l.beneficiary, l.funder,
           CASE WHEN l.beneficiary IN ('sr', 'salesman')
                THEN s.sr_user_id END,
           CASE WHEN l.beneficiary = 'retailer' THEN s.retailer_id END,
           CASE WHEN l.beneficiary = 'customer' THEN s.customer_id END,
           l.amount,
           (s.created_at AT TIME ZONE 'Asia/Dhaka')::date,
           l.sr_route, auth.uid()
      FROM lines l
     WHERE (l.beneficiary NOT IN ('sr', 'salesman')
            OR s.sr_user_id IS NOT NULL)
       AND NOT EXISTS (
             SELECT 1 FROM public.policy_accruals a
              WHERE a.sale_id = _sale
                AND a.policy_id = l.policy_id
                AND a.sale_item_id IS NOT DISTINCT FROM l.sale_item_id
                AND a.beneficiary = l.beneficiary
                AND (a.status NOT IN ('reversed', 'rejected')
                     -- 0106: never duplicate a reversed row whose
                     -- money already moved (un-return).
                     OR coalesce(a.brand_received_amount,0) > 0
                     OR coalesce(a.paid_out_amount,0) > 0
                     OR a.cashback_given))
     ON CONFLICT DO NOTHING
    RETURNING id)
  SELECT count(*) INTO v_created FROM inserted;

  IF v_updated + v_reversed + v_created + v_flagged > 0 THEN
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'policy_recalc_sale_accruals',
            jsonb_build_object('sale', s.id, 'invoice', s.invoice_no,
                               'reason', _reason,
                               'updated', v_updated,
                               'reversed', v_reversed,
                               'created', v_created,
                               'flagged', v_flagged));
  END IF;
  RETURN jsonb_build_object('updated', v_updated,
                            'reversed', v_reversed,
                            'created', v_created,
                            'flagged', v_flagged);
END $function$
;

CREATE OR REPLACE FUNCTION public.release_policy_claim_remainder(_claim uuid, _mode text, _reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  c public.policy_claims%ROWTYPE; a record; v_remainder numeric;
  v_total numeric := 0;
BEGIN
  IF NOT public.policy_is_admin(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can release a claim remainder';
  END IF;
  IF _mode NOT IN ('release','reject','writeoff') THEN
    RAISE EXCEPTION 'Choose release, reject or writeoff';
  END IF;
  IF trim(coalesce(_reason, '')) = '' THEN
    RAISE EXCEPTION 'Write the reason';
  END IF;
  SELECT * INTO c FROM public.policy_claims
   WHERE id = _claim FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Claim not found'; END IF;
  IF c.status IN ('draft','rejected','closed') THEN
    RAISE EXCEPTION 'This claim has no releasable remainder';
  END IF;
  v_remainder := coalesce(c.approved_amount, c.total_amount)
                 - c.received_amount;
  IF v_remainder < 0 THEN
    RAISE EXCEPTION 'Received exceeds approved on this claim';
  END IF;
  -- Unapproved excess (total - approved) is also remainder.
  v_remainder := v_remainder
    + greatest(c.total_amount
               - coalesce(c.approved_amount, c.total_amount), 0);
  IF v_remainder <= 0 THEN
    RAISE EXCEPTION 'This claim has no remainder';
  END IF;
  FOR a IN
    SELECT * FROM public.policy_accruals
     WHERE claim_id = _claim AND brand_received_amount < amount
       -- 0106: reversed/rejected/settled rows are not remainder.
       AND status NOT IN ('reversed','rejected','settled','received')
     ORDER BY sale_date, created_at, id FOR UPDATE
  LOOP
    v_total := v_total + (a.amount - a.brand_received_amount);
    IF _mode = 'release' THEN
      UPDATE public.policy_accruals
         SET claim_id = NULL,
             status = CASE WHEN brand_received_amount > 0
                                OR paid_out_amount > 0
                           THEN 'partial' ELSE 'pending' END,
             flagged = true,
             flag_reason = 'Claim remainder released: '
                           || trim(_reason),
             updated_at = now()
       WHERE id = a.id;
    ELSIF a.brand_received_amount > 0 THEN
      -- Split: received part stays, remainder becomes rejected
      -- (write-off also books the loss settlement).
      INSERT INTO public.policy_accruals (
        policy_id, sale_id, sale_item_id, imei, branch_id, brand,
        beneficiary, funder, sr_user_id, retailer_id, customer_id,
        amount, settled_amount, status, cashback_given,
        cashback_method, cashback_given_on, sale_date, note,
        sr_route, flagged, flag_reason, created_by)
      VALUES (a.policy_id, a.sale_id, a.sale_item_id, a.imei,
        a.branch_id, a.brand, a.beneficiary, a.funder, a.sr_user_id,
        a.retailer_id, a.customer_id,
        a.amount - a.brand_received_amount, 0, 'rejected',
        a.cashback_given, a.cashback_method, a.cashback_given_on,
        a.sale_date,
        coalesce(a.note || ' · ', '') || 'Claim remainder '
          || _mode || ': ' || trim(_reason),
        a.sr_route, true, 'Claim remainder ' || _mode, auth.uid());
      IF _mode = 'writeoff' THEN
        INSERT INTO public.policy_settlements
          (accrual_id, claim_id, amount, method, kind, reason,
           created_by)
        VALUES (a.id, _claim, a.amount - a.brand_received_amount,
                'adjustment', 'writeoff_loss', trim(_reason),
                auth.uid());
      END IF;
      UPDATE public.policy_accruals
         SET amount = brand_received_amount,
             -- 0106: paid_out (cashback already given) is NOT
             -- capped down to the received part; the shortfall is
             -- the booked write-off loss / rejected remainder.
             settled_amount = brand_received_amount,
             status = 'received', updated_at = now()
       WHERE id = a.id;
    ELSE
      IF _mode = 'writeoff' THEN
        INSERT INTO public.policy_settlements
          (accrual_id, claim_id, amount, method, kind, reason,
           created_by)
        VALUES (a.id, _claim, a.amount, 'adjustment',
                'writeoff_loss', trim(_reason), auth.uid());
      END IF;
      UPDATE public.policy_accruals
         SET status = 'rejected', claim_id = NULL,
             note = coalesce(note || ' · ', '') || 'Claim remainder '
                    || _mode || ': ' || trim(_reason),
             updated_at = now()
       WHERE id = a.id;
    END IF;
  END LOOP;
  -- 0106: claim total shrinks by the remainder that left the
  -- claim (released rows detach; rejected/written-off rows are
  -- detached or split), so total = received + still-claimed.
  UPDATE public.policy_claims
     SET total_amount = greatest(total_amount - v_total,
                                  received_amount),
         approved_amount = received_amount,
         status = CASE WHEN received_amount > 0 THEN 'closed'
                       WHEN _mode = 'release' THEN 'closed'
                       ELSE 'rejected' END,
         note = coalesce(note || ' · ', '') || 'Remainder ' || _mode
                || ': ' || trim(_reason),
         updated_at = now()
   WHERE id = _claim;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'release_policy_claim_remainder',
    jsonb_build_object('claim', _claim, 'claim_no', c.claim_no,
      'mode', _mode, 'remainder', v_total, 'reason', trim(_reason)));
  RETURN jsonb_build_object('claim_no', c.claim_no, 'mode', _mode,
                            'remainder', v_total);
END $function$
;

CREATE OR REPLACE FUNCTION public.settle_policy_accrual(_accrual uuid, _amount numeric, _method text, _reference text, _kind text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  a public.policy_accruals%ROWTYPE;
  v_tx uuid; v_method text; v_kind text; v_cap numeric;
BEGIN
  IF NOT public.policy_is_admin(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can settle accruals';
  END IF;
  IF _kind NOT IN ('brand_receipt','sr_payout','retailer_adjustment') THEN
    RAISE EXCEPTION 'Invalid settlement kind';
  END IF;
  SELECT * INTO a FROM public.policy_accruals
   WHERE id = _accrual FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Accrual not found'; END IF;
  IF a.status IN ('rejected','reversed') THEN
    RAISE EXCEPTION 'This accrual is % and cannot be settled', a.status;
  END IF;
  -- 0106: kind must match beneficiary/funder. An SR payout on a
  -- retailer accrual (etc.) booked money to the wrong party.
  IF _kind = 'brand_receipt' AND a.funder <> 'brand' THEN
    RAISE EXCEPTION 'Brand receipt only applies to brand-funded accruals';
  END IF;
  IF _kind = 'sr_payout'
     AND a.beneficiary NOT IN ('sr','salesman') THEN
    RAISE EXCEPTION 'SR payout only applies to SR/salesman accruals';
  END IF;
  IF _kind = 'retailer_adjustment' AND a.beneficiary <> 'retailer' THEN
    RAISE EXCEPTION
      'Retailer adjustment only applies to retailer accruals';
  END IF;
  v_kind := CASE WHEN a.sr_route = 'direct_brand'
                      AND _kind = 'sr_payout'
                 THEN 'brand_direct_sr' ELSE _kind END;
  v_cap := CASE WHEN _kind = 'brand_receipt'
                THEN a.amount - a.brand_received_amount
                ELSE a.amount - a.paid_out_amount END;
  IF coalesce(_amount, 0) <= 0 OR _amount > v_cap THEN
    RAISE EXCEPTION 'Amount must be within the outstanding %', v_cap;
  END IF;
  v_method := CASE WHEN a.sr_route = 'direct_brand'
                   THEN 'adjustment'
                   ELSE coalesce(nullif(_method, ''), 'cash') END;
  IF _kind = 'brand_receipt' AND v_method <> 'bank'
     AND trim(coalesce(_reference, '')) = '' THEN
    RAISE EXCEPTION
      'Brand receipt must be bank, or write the override reason as reference';
  END IF;
  IF v_kind <> 'brand_direct_sr' AND v_method <> 'adjustment' THEN
    v_tx := public.policy_post_transaction(
      a.branch_id,
      CASE WHEN _kind = 'brand_receipt' THEN 'income'
           ELSE 'expense' END,
      CASE WHEN _kind = 'brand_receipt'
             THEN 'Policy brand receipt'
           WHEN _kind = 'sr_payout' AND a.funder = 'brand'
             THEN 'Policy SR payout (brand)'
           WHEN _kind = 'sr_payout'
             THEN 'Policy SR payout (dealer)'
           WHEN a.funder = 'brand'
             THEN 'Policy retailer adjustment (brand)'
           ELSE 'Policy retailer adjustment (dealer)' END,
      _amount, v_method,
      'Policy ' || _kind || ' ' || coalesce(a.imei, ''), a.id);
  END IF;
  INSERT INTO public.policy_settlements (
    accrual_id, claim_id, amount, method, reference, kind,
    transaction_id, created_by)
  VALUES (_accrual, a.claim_id, _amount, v_method,
          nullif(trim(coalesce(_reference, '')), ''), v_kind, v_tx,
          auth.uid());
  UPDATE public.policy_accruals
     SET brand_received_amount = brand_received_amount
           + CASE WHEN _kind = 'brand_receipt'
                       OR v_kind = 'brand_direct_sr'
                  THEN _amount ELSE 0 END,
         paid_out_amount = paid_out_amount
           + CASE WHEN _kind IN ('sr_payout','retailer_adjustment')
                  THEN _amount ELSE 0 END,
         settled_amount = least(amount, greatest(
           brand_received_amount
             + CASE WHEN _kind = 'brand_receipt'
                         OR v_kind = 'brand_direct_sr'
                    THEN _amount ELSE 0 END,
           paid_out_amount
             + CASE WHEN _kind IN ('sr_payout',
                                   'retailer_adjustment')
                    THEN _amount ELSE 0 END)),
         status = CASE
           WHEN funder = 'brand' AND sr_route <> 'direct_brand'
                AND brand_received_amount
                    + CASE WHEN _kind = 'brand_receipt'
                           THEN _amount ELSE 0 END >= amount
                AND (beneficiary IN
                       ('dealer_house','shop_owner','customer')
                     OR paid_out_amount
                        + CASE WHEN _kind IN
                                 ('sr_payout','retailer_adjustment')
                               THEN _amount ELSE 0 END >= amount)
             THEN 'received'
           WHEN paid_out_amount
                + CASE WHEN _kind IN
                         ('sr_payout','retailer_adjustment')
                       THEN _amount ELSE 0 END >= amount
                AND (funder <> 'brand'
                     OR sr_route = 'direct_brand')
             THEN 'settled'
           ELSE 'partial' END,
         updated_at = now()
   WHERE id = _accrual
  RETURNING * INTO a;
  -- 0106: a brand receipt on a claimed accrual keeps the claim's
  -- received total/status in step (was: claim never moved).
  IF _kind = 'brand_receipt' AND a.claim_id IS NOT NULL THEN
    UPDATE public.policy_claims
       SET received_amount = received_amount + _amount,
           received_on = coalesce(received_on,
             (now() AT TIME ZONE 'Asia/Dhaka')::date),
           status = CASE WHEN received_amount + _amount
                              >= coalesce(approved_amount,
                                          total_amount)
                         THEN 'received' ELSE 'partial' END,
           updated_at = now()
     WHERE id = a.claim_id
       AND status NOT IN ('rejected','closed');
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'settle_policy_accrual',
          jsonb_build_object('accrual', _accrual, 'amount', _amount,
                             'kind', _kind, 'method', _method));
  RETURN jsonb_build_object('status', a.status,
    'brand_received_amount', a.brand_received_amount,
    'paid_out_amount', a.paid_out_amount,
    'outstanding', a.amount - a.brand_received_amount,
    'payable_outstanding', a.amount - a.paid_out_amount);
END $function$
;

CREATE OR REPLACE FUNCTION public.delete_sale_return(_sale uuid, _reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  s public.sales;
  v_ret_audit jsonb;
  v_cases jsonb;
  v_entry jsonb;
  v_case public.finance_cases;
  v_marker text;
  v_received numeric;
  v_items_total int;
  v_items_ok int;
  v_refund_amount numeric;
  v_refund_deleted int;
  v_warranties int;
  v_items_restored int;
  v_cases_restored jsonb := '[]'::jsonb;
  v_cases_left jsonb := '[]'::jsonb;
  v_old jsonb;
  v_new jsonb;
  v_item record;
BEGIN
  -- Super Admin only. This is the binding gate: the Undo button is
  -- hidden for everyone else, and the server refuses anyone without
  -- the role (dealer_admin and owner are NOT admitted).
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can undo a sale return';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to undo a sale return';
  END IF;

  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF s.status <> 'returned' THEN
    RAISE EXCEPTION 'Only a returned sale can be un-returned — this sale is %', s.status;
  END IF;

  -- Every item must still be the return's restock: in_stock at the
  -- sale branch. A re-sold / transferred / damaged item means the
  -- pre-return state no longer exists.
  SELECT count(*) INTO v_items_total FROM public.sale_items WHERE sale_id = _sale;
  SELECT count(*) INTO v_items_ok
    FROM public.sale_items si
    JOIN public.inventory_items i ON i.id = si.item_id
   WHERE si.sale_id = _sale AND i.status = 'in_stock' AND i.branch_id = s.branch_id;
  IF v_items_total = 0 THEN
    RAISE EXCEPTION 'Sale % has no items — refusing to undo the return', s.invoice_no;
  END IF;
  IF v_items_ok <> v_items_total THEN
    RAISE EXCEPTION 'An item of sale % is no longer in stock at this branch — it was re-sold or moved after the return, so the return cannot be undone', s.invoice_no;
  END IF;

  -- The return's own audit row is the record of what it changed.
  SELECT details INTO v_ret_audit FROM public.audit_logs
   WHERE action = 'return_sale' AND details ->> 'sale' = _sale::text
   ORDER BY created_at DESC, id DESC LIMIT 1;
  IF v_ret_audit IS NULL THEN
    RAISE EXCEPTION 'No return record found for sale % — the return cannot be undone without its audit trail', s.invoice_no;
  END IF;
  v_cases := v_ret_audit -> 'finance_cases';

  -- HARD REFUSAL (H-3): the settlement money was already sent back to
  -- the partner. The audit entry says the return was confirmed; the
  -- ledger row is the money itself.
  IF v_cases IS NOT NULL AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_cases) e
     WHERE e ->> 'partner_refund' = 'paid'
  ) THEN
    RAISE EXCEPTION 'The partner refund for sale % was already sent back to the partner — the return cannot be undone', s.invoice_no;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.finance_partner_ledger l
     JOIN public.finance_cases fc ON fc.id = l.case_id
    WHERE fc.sale_id = _sale AND l.kind = 'paid'
      AND l.note LIKE '%— sale % returned'
  ) THEN
    RAISE EXCEPTION 'The partner refund for sale % was already sent back to the partner — the return cannot be undone', s.invoice_no;
  END IF;

  -- Finance cases, driven by the return's audit array when it exists
  -- (0047+). A case whose status drifted since the return refuses.
  IF v_cases IS NOT NULL THEN
    FOR v_entry IN SELECT * FROM jsonb_array_elements(v_cases) LOOP
      SELECT * INTO v_case FROM public.finance_cases
       WHERE id = (v_entry ->> 'case')::uuid FOR UPDATE;
      IF v_case.id IS NULL THEN
        RAISE EXCEPTION 'Finance case % from the return record is missing', v_entry ->> 'case';
      END IF;
      IF v_case.status <> (v_entry ->> 'now') THEN
        RAISE EXCEPTION 'Finance case % changed since the return (now %) — refusing to undo', v_case.id, v_case.status;
      END IF;
      IF (v_entry ->> 'was') = 'pending' AND (v_entry ->> 'now') = 'cancelled' THEN
        UPDATE public.finance_cases SET status = 'pending' WHERE id = v_case.id;
        v_cases_restored := v_cases_restored || jsonb_build_object('case', v_case.id, 'was', 'cancelled', 'now', 'pending');
      ELSIF (v_entry ->> 'was') = 'settled' AND (v_entry ->> 'now') = 'reversed' THEN
        IF (v_entry ->> 'partner_refund') = 'pending' THEN
          v_marker := 'Partner refund PENDING: ' || (v_entry ->> 'partner_refund_amount') || ' — sale ' || s.invoice_no || ' returned, money NOT yet returned to partner (no cash-book row written)';
        ELSIF (v_entry ->> 'partner_refund') = 'none_zero_settlement' THEN
          v_marker := 'Partner refund: none — no settlement money was received (legacy zero settlement), sale ' || s.invoice_no || ' returned';
        ELSE
          v_marker := NULL;
        END IF;
        UPDATE public.finance_cases
           SET status = 'settled',
               note = public.strip_finance_return_marker(note, v_marker)
         WHERE id = v_case.id;
        v_cases_restored := v_cases_restored || jsonb_build_object('case', v_case.id, 'was', 'reversed', 'now', 'settled');
      END IF;
    END LOOP;
  ELSE
    -- Pre-0047 return: no finance_cases array. 'reversed' is only
    -- ever written by return_sale, so restoring those is provably
    -- exact; 'cancelled' cases are left and recorded, not guessed.
    FOR v_case IN SELECT * FROM public.finance_cases
                   WHERE sale_id = _sale AND status = 'reversed' FOR UPDATE LOOP
      SELECT coalesce(sum(amount), 0) INTO v_received
        FROM public.finance_partner_ledger WHERE case_id = v_case.id AND kind = 'received';
      IF v_received > 0 THEN
        v_marker := 'Partner refund PENDING: ' || v_received::text || ' — sale ' || s.invoice_no || ' returned, money NOT yet returned to partner (no cash-book row written)';
      ELSE
        v_marker := 'Partner refund: none — no settlement money was received (legacy zero settlement), sale ' || s.invoice_no || ' returned';
      END IF;
      UPDATE public.finance_cases
         SET status = 'settled',
             note = public.strip_finance_return_marker(note, v_marker)
       WHERE id = v_case.id;
      v_cases_restored := v_cases_restored || jsonb_build_object('case', v_case.id, 'was', 'reversed', 'now', 'settled');
    END LOOP;
    SELECT coalesce(jsonb_agg(jsonb_build_object('case', id, 'status', 'cancelled')), '[]'::jsonb)
      INTO v_cases_left
      FROM public.finance_cases WHERE sale_id = _sale AND status = 'cancelled';
  END IF;

  -- Kisti (M-17): the return cancelled ALL installments of the sale's
  -- plans, even fully paid ones — all of them come back. Only
  -- return_sale writes installments.cancelled, so the cancelled set
  -- of this sale IS the return's set. Plans: cancelled -> active
  -- (the return only cancelled 'active' plans; 'completed' stays).
  UPDATE public.installments SET cancelled = false
   WHERE plan_id IN (SELECT id FROM public.installment_plans WHERE sale_id = _sale)
     AND cancelled = true;
  UPDATE public.installment_plans SET status = 'active'
   WHERE sale_id = _sale AND status = 'cancelled';

  -- Warranties (L-6): the return DELETED the rows. Re-create them
  -- with the trigger's own SELECT (0036 record_device_warranty), then
  -- re-link any service case whose warranty_id was nulled by the
  -- delete.
  INSERT INTO public.device_warranties (
    item_id, sale_id, branch_id, customer_id, warranty_months, warranty_start, warranty_end
  )
  SELECT
    si.item_id,
    s.id,
    s.branch_id,
    s.customer_id,
    p.warranty_months,
    timezone('Asia/Dhaka', s.created_at)::date,
    CASE
      WHEN p.warranty_months > 0
        THEN (timezone('Asia/Dhaka', s.created_at)::date + make_interval(months => p.warranty_months))::date
      ELSE NULL
    END
  FROM public.sale_items si
  JOIN public.inventory_items i ON i.id = si.item_id
  JOIN public.products p ON p.id = i.product_id
  WHERE si.sale_id = _sale
  ON CONFLICT (sale_id, item_id) DO NOTHING;
  GET DIAGNOSTICS v_warranties = ROW_COUNT;

  UPDATE public.service_cases sc SET warranty_id = w.id
    FROM public.device_warranties w
   WHERE sc.sale_id = _sale AND sc.warranty_recorded = true AND sc.warranty_id IS NULL
     AND w.sale_id = _sale AND w.item_id = sc.item_id;

  -- Items back to sold, one at a time so the movement trigger's
  -- context (reason) lands on every row. The trigger writes the
  -- reversal movement itself ('sale', -1, ref sale) — no manual
  -- inventory_movements row, which would double-count.
  v_items_restored := 0;
  FOR v_item IN SELECT item_id FROM public.sale_items WHERE sale_id = _sale ORDER BY id LOOP
    PERFORM public.inventory_movement_context(NULL, 'Return undone: ' || trim(_reason), NULL);
    UPDATE public.inventory_items SET status = 'sold' WHERE id = v_item.item_id;
    v_items_restored := v_items_restored + 1;
  END LOOP;

  -- The refund the return paid out is undone with it. (No ledger /
  -- settlement-reversal rows are deleted here — see the header: an
  -- undo that proceeds has no return-written leg to delete, because
  -- the confirmed-refund case is refused above.)
  SELECT coalesce(sum(amount), 0) INTO v_refund_amount FROM public.transactions
   WHERE ref_id = _sale AND kind = 'expense' AND category = 'Sale refund';
  DELETE FROM public.transactions
   WHERE ref_id = _sale AND kind = 'expense' AND category = 'Sale refund';
  GET DIAGNOSTICS v_refund_deleted = ROW_COUNT;

  -- 0106 (#6): restore the accruals the return reversed — the same
  -- rows, with brand_received / paid_out / cashback_given intact —
  -- instead of letting recalc/record invent duplicate claimable/
  -- payable rows. Recovery settlements from the return are removed
  -- and claim totals re-grow by the unreceived part. Income is NOT
  -- auto re-recognised; Super Admin approves it again.
  DECLARE a record;
  BEGIN
    FOR a IN SELECT * FROM public.policy_accruals
              WHERE sale_id = _sale AND status = 'reversed'
                AND note LIKE '%Auto-reversed: sale returned%'
              FOR UPDATE
    LOOP
      DELETE FROM public.policy_settlements
       WHERE accrual_id = a.id AND kind = 'recovery'
         AND reason LIKE 'Auto-reversed: sale returned%';
      IF a.claim_id IS NOT NULL THEN
        UPDATE public.policy_claims
           SET total_amount = total_amount
                 + greatest(a.amount - a.brand_received_amount, 0),
               updated_at = now()
         WHERE id = a.claim_id
           AND status NOT IN ('rejected','closed');
      END IF;
      UPDATE public.policy_accruals
         SET status = CASE
               WHEN a.claim_id IS NOT NULL
                    AND (a.brand_received_amount > 0
                         OR a.paid_out_amount > 0) THEN 'partial'
               WHEN a.claim_id IS NOT NULL THEN 'submitted'
               WHEN a.brand_received_amount > 0
                    OR a.paid_out_amount > 0 THEN 'partial'
               ELSE 'pending' END,
             flagged = false, flag_reason = NULL,
             note = coalesce(note || ' · ', '')
                    || 'Return undone: ' || trim(_reason),
             updated_at = now()
       WHERE id = a.id;
    END LOOP;
  END;

  -- The sale itself: status back to completed, return stamps cleared.
  -- The return never touched total/paid, so there is no total to
  -- restore.
  v_old := jsonb_build_object(
    'sale', s.id, 'invoice', s.invoice_no, 'branch', s.branch_id,
    'status', 'returned', 'total', s.total, 'paid', s.paid,
    'returned_at', s.returned_at, 'return_reason', s.return_reason,
    'refund_deleted', v_refund_amount, 'refund_rows_deleted', v_refund_deleted,
    'items_restored', v_items_restored, 'warranties_recreated', v_warranties,
    'cases_restored', v_cases_restored, 'cases_left_cancelled', v_cases_left
  );
  UPDATE public.sales
     SET status = 'completed', returned_at = NULL, return_reason = NULL
   WHERE id = _sale;
  v_new := jsonb_build_object(
    'sale', s.id, 'invoice', s.invoice_no, 'branch', s.branch_id,
    'status', 'completed', 'total', s.total, 'paid', s.paid,
    'returned_at', NULL, 'return_reason', NULL,
    'refund_deleted', v_refund_amount, 'refund_rows_deleted', v_refund_deleted,
    'items_restored', v_items_restored, 'warranties_recreated', v_warranties,
    'cases_restored', v_cases_restored, 'cases_left_cancelled', v_cases_left
  );

  PERFORM public.audit_crud_edit('delete_sale_return', _sale, v_old, v_new, _reason);

  RETURN _sale;
END;
$function$
;
CREATE OR REPLACE FUNCTION public.return_retailer_credit_sale(_sale uuid, _reason text, _refund_method text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  s public.sales%ROWTYPE;
  v_method text := coalesce(nullif(trim(coalesce(_refund_method, '')), ''),
                            'cash');
  v_item uuid;
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF NOT FOUND OR s.sale_type <> 'retailer_credit' THEN
    RAISE EXCEPTION 'Retailer credit sale not found';
  END IF;
  IF auth.uid() IS DISTINCT FROM s.sr_user_id
     AND NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION 'Only the related SR or a dealer approver can return this sale'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to return a sale';
  END IF;
  IF s.status <> 'completed' THEN
    RAISE EXCEPTION 'Only a completed sale can be returned';
  END IF;
  IF s.paid > 0 AND v_method NOT IN ('cash','bkash','nagad','bank',
                                     'cheque','rocket','card','online') THEN
    RAISE EXCEPTION 'A valid refund method is required';
  END IF;

  PERFORM public.retailer_credit_op_flag(true);
  UPDATE public.sales SET
    status = 'returned', returned_at = now(),
    return_reason = trim(_reason)
  WHERE id = s.id;
  PERFORM public.retailer_credit_op_flag(false);

  FOR v_item IN
    SELECT si.item_id FROM public.sale_items si
      JOIN public.inventory_items i ON i.id = si.item_id
     WHERE si.sale_id = s.id AND i.status = 'sold'
  LOOP
    PERFORM public.inventory_movement_context(
      'retailer_sale_return', trim(_reason), s.invoice_no);
    UPDATE public.inventory_items SET status = 'in_stock'
     WHERE id = v_item;
  END LOOP;

  -- 0106: ledger credit is total - paid when the paid part is
  -- refunded in cash below. Crediting the full total AND refunding
  -- paid double-refunded the retailer (balance went -paid).
  INSERT INTO public.retailer_ledger
    (assignment_id, retailer_id, sr_user_id, branch_id, entry_type,
     debit, credit, sale_id, entry_date, note, created_by)
  VALUES (s.assignment_id, s.retailer_id, s.sr_user_id, s.branch_id,
          'return', 0, s.total - s.paid, s.id,
          public.retailer_dhaka_today(),
          'Return ' || s.invoice_no || ' · ' || trim(_reason),
          auth.uid());
  PERFORM public.recompute_retailer_ledger(s.assignment_id);

  IF s.paid > 0 THEN
    INSERT INTO public.transactions
      (branch_id, kind, category, amount, note, ref_id, method,
       created_by)
    VALUES (s.branch_id, 'expense', 'Retailer sale refund', s.paid,
            'Refund ' || s.invoice_no || ' · ' || trim(_reason),
            s.id, v_method, auth.uid());
  END IF;

  -- Void commission earned on this sale: accruals linked to the
  -- sale, plus accruals of collections paid solely against it.
  -- 0106: paid accruals are clawed back too (status void keeps
  -- paid_amount as the recovery record; payout apply only reads
  -- 'accrued', so it can never be paid twice).
  UPDATE public.sr_commission_accruals SET status = 'void'
   WHERE status IN ('accrued','paid')
     AND (sale_id = s.id
          OR collection_id IN (
               SELECT al.collection_id
                 FROM public.retailer_collection_allocations al
                WHERE al.sale_id = s.id
                  AND (SELECT count(*)
                         FROM public.retailer_collection_allocations a2
                        WHERE a2.collection_id = al.collection_id) = 1));

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'return_retailer_credit_sale',
          jsonb_build_object('sale', s.id, 'invoice_no', s.invoice_no,
                             'assignment', s.assignment_id,
                             'total', s.total, 'refund', s.paid,
                             'refund_method', v_method,
                             'reason', trim(_reason)));
  RETURN jsonb_build_object(
    'sale_id', s.id, 'invoice_no', s.invoice_no, 'refund', s.paid,
    'balance', public.retailer_assignment_balance_calc(s.assignment_id));
END $function$
;

CREATE OR REPLACE FUNCTION public.set_retailer_cheque_status(_collection uuid, _status text, _reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE c public.retailer_collections%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.retailer_collections
   WHERE id = _collection FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Collection not found'; END IF;
  -- 0106: clearing/bouncing needs a dealer approver who is not the
  -- SR who recorded the cheque (self-clearing hid bounce risk).
  IF NOT public.is_dealer_approver(auth.uid())
     OR auth.uid() = c.collected_by
     OR auth.uid() = c.sr_user_id THEN
    RAISE EXCEPTION
      'A dealer approver (not the recording SR) must clear or bounce this cheque'
      USING ERRCODE = '42501';
  END IF;
  IF _status NOT IN ('cleared','bounced') THEN
    RAISE EXCEPTION 'Cheque status must be cleared or bounced';
  END IF;
  IF c.status <> 'active' OR c.cheque_status <> 'pending' THEN
    RAISE EXCEPTION 'Only a pending cheque can be cleared or bounced';
  END IF;
  IF _status = 'bounced'
     AND coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required when a cheque bounces';
  END IF;

  IF _status = 'cleared' AND EXISTS (
       SELECT 1 FROM public.retailer_collection_allocations al
       JOIN public.sales s ON s.id = al.sale_id
        WHERE al.collection_id = c.id AND s.status = 'returned') THEN
    RAISE EXCEPTION
      'This cheque pays a returned sale — it cannot be cleared into it';
  END IF;
  IF _status = 'cleared' THEN
    UPDATE public.retailer_collections
       SET cheque_status = 'cleared', updated_at = now()
     WHERE id = c.id;
    PERFORM public.retailer_apply_collection(c.id);
  ELSE
    UPDATE public.retailer_collections
       SET cheque_status = 'bounced', status = 'void',
           updated_at = now()
     WHERE id = c.id;
  END IF;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'set_retailer_cheque_status',
          jsonb_build_object('collection', c.id,
                             'receipt_no', c.receipt_no,
                             'assignment', c.assignment_id,
                             'amount', c.amount, 'status', _status,
                             'reason', _reason));
  RETURN jsonb_build_object(
    'collection_id', c.id, 'receipt_no', c.receipt_no,
    'cheque_status', _status,
    'balance', public.retailer_assignment_balance_calc(c.assignment_id));
END $function$
;

CREATE OR REPLACE FUNCTION public.retailer_apply_collection(_collection uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  c public.retailer_collections%ROWTYPE;
  v_tx uuid;
  v_pct numeric;
  v_sale uuid;
BEGIN
  SELECT * INTO c FROM public.retailer_collections
   WHERE id = _collection FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Collection not found'; END IF;
  IF c.transaction_id IS NOT NULL THEN RETURN; END IF; -- already applied
  IF c.status <> 'active' OR c.cheque_status IN ('pending','bounced') THEN
    RAISE EXCEPTION 'Only an active cleared collection can be applied';
  END IF;
  IF EXISTS (SELECT 1 FROM public.retailer_collection_allocations al
             JOIN public.sales s ON s.id = al.sale_id
              WHERE al.collection_id = c.id
                AND s.status = 'returned') THEN
    RAISE EXCEPTION
      'This collection pays a returned sale — it cannot be applied';
  END IF;

  UPDATE public.sales s
     SET paid = s.paid + a.amt
    FROM (SELECT sale_id, sum(amount) AS amt
            FROM public.retailer_collection_allocations
           WHERE collection_id = c.id AND allocation_type = 'invoice'
           GROUP BY sale_id) a
   WHERE s.id = a.sale_id;

  INSERT INTO public.transactions
    (branch_id, kind, category, amount, note, ref_id, method,
     created_by, created_at)
  VALUES (c.branch_id, 'income', 'Retailer collection', c.amount,
          'Retailer collection ' || c.receipt_no
            || coalesce(' · ' || nullif(trim(coalesce(c.reference,'')), ''), ''),
          c.id, c.method, c.collected_by,
          (c.collected_on::timestamp + interval '12 hours')
            AT TIME ZONE 'Asia/Dhaka')
  RETURNING id INTO v_tx;

  UPDATE public.retailer_collections
     SET transaction_id = v_tx, updated_at = now() WHERE id = c.id;

  INSERT INTO public.retailer_ledger
    (assignment_id, retailer_id, sr_user_id, branch_id, entry_type,
     debit, credit, collection_id, entry_date, note, created_by)
  VALUES (c.assignment_id, c.retailer_id, c.sr_user_id, c.branch_id,
          'collection', 0, c.amount, c.id, c.collected_on,
          'Collection ' || c.receipt_no, c.collected_by);

  SELECT commission_pct INTO v_pct FROM public.sr_profiles
   WHERE user_id = c.sr_user_id;
  -- 0106: never re-earn commission that was already paid (a void
  -- paid accrual from a reverse/return blocks a second accrual),
  -- and never duplicate a live accrual for the same collection.
  IF coalesce(v_pct, 0) > 0 AND NOT EXISTS (
       SELECT 1 FROM public.sr_commission_accruals
        WHERE collection_id = c.id
          AND (status IN ('accrued','paid')
               OR coalesce(paid_amount,0) > 0)) THEN
    SELECT CASE WHEN count(*) = 1
                 AND max(allocation_type) = 'invoice'
                THEN max(sale_id::text)::uuid END
      INTO v_sale
      FROM public.retailer_collection_allocations
     WHERE collection_id = c.id;
    INSERT INTO public.sr_commission_accruals
      (sr_user_id, assignment_id, retailer_id, sale_id, collection_id,
       base_amount, commission_pct, amount)
    VALUES (c.sr_user_id, c.assignment_id, c.retailer_id, v_sale, c.id,
            c.amount, v_pct, round(c.amount * v_pct / 100, 2));
  END IF;

  PERFORM public.recompute_retailer_ledger(c.assignment_id);
END $function$
;

CREATE OR REPLACE FUNCTION public.retailer_reverse_collection(_collection uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE c public.retailer_collections%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.retailer_collections
   WHERE id = _collection FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Collection not found'; END IF;
  IF c.transaction_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM public.retailer_ledger
                      WHERE collection_id = c.id) THEN
    RETURN;
  END IF;

  UPDATE public.sales s
     SET paid = s.paid - a.amt
    FROM (SELECT sale_id, sum(amount) AS amt
            FROM public.retailer_collection_allocations
           WHERE collection_id = c.id AND allocation_type = 'invoice'
           GROUP BY sale_id) a
   WHERE s.id = a.sale_id;
  IF EXISTS (SELECT 1 FROM public.sales s
              JOIN public.retailer_collection_allocations al
                ON al.sale_id = s.id
             WHERE al.collection_id = c.id AND s.paid < 0) THEN
    RAISE EXCEPTION 'Reversing this collection would make an invoice paid amount negative';
  END IF;

  DELETE FROM public.retailer_ledger WHERE collection_id = c.id;
  -- 0106: unpaid accruals delete; paid ones stay as void recovery
  -- records so re-applying cannot re-earn already-paid commission
  -- and payout allocations never dangle.
  DELETE FROM public.sr_commission_accruals
   WHERE collection_id = c.id AND coalesce(paid_amount,0) = 0;
  UPDATE public.sr_commission_accruals SET status = 'void'
   WHERE collection_id = c.id AND coalesce(paid_amount,0) > 0;
  IF c.transaction_id IS NOT NULL THEN
    PERFORM public.retailer_credit_op_flag(true);
    DELETE FROM public.transactions WHERE id = c.transaction_id;
    PERFORM public.retailer_credit_op_flag(false);
  END IF;
  UPDATE public.retailer_collections
     SET transaction_id = NULL, updated_at = now() WHERE id = c.id;
  PERFORM public.recompute_retailer_ledger(c.assignment_id);
END $function$
;

CREATE OR REPLACE FUNCTION public.delete_retailer_collection(_collection uuid, _reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  c public.retailer_collections%ROWTYPE;
  v_old jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can delete a retailer collection'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to delete a collection';
  END IF;
  SELECT * INTO c FROM public.retailer_collections
   WHERE id = _collection FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Collection not found'; END IF;

  v_old := to_jsonb(c) || jsonb_build_object('allocations', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'sale_id', sale_id,
               'allocation_type', allocation_type,
               'amount', amount) ORDER BY created_at, id)
        FROM public.retailer_collection_allocations
       WHERE collection_id = c.id), '[]'::jsonb));

  PERFORM public.retailer_reverse_collection(c.id);
  DELETE FROM public.retailer_ledger WHERE collection_id = c.id;
  DELETE FROM public.sr_commission_accruals
   WHERE collection_id = c.id AND coalesce(paid_amount,0) = 0;
  UPDATE public.sr_commission_accruals SET status = 'void'
   WHERE collection_id = c.id AND coalesce(paid_amount,0) > 0;
  DELETE FROM public.retailer_collections WHERE id = c.id;
  PERFORM public.recompute_retailer_ledger(c.assignment_id);

  PERFORM public.audit_crud_edit('delete_retailer_collection', c.id,
                                 v_old, NULL, _reason);
  RETURN jsonb_build_object(
    'collection_id', c.id, 'receipt_no', c.receipt_no,
    'deleted', true,
    'balance', public.retailer_assignment_balance_calc(c.assignment_id));
END $function$
;

CREATE OR REPLACE FUNCTION public.delete_retailer_credit_sale(_sale uuid, _reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  s public.sales%ROWTYPE;
  v_old jsonb;
  v_collection uuid;
  v_item uuid;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can delete a retailer credit sale'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to delete a sale';
  END IF;
  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF NOT FOUND OR s.sale_type <> 'retailer_credit' THEN
    RAISE EXCEPTION 'Retailer credit sale not found';
  END IF;

  v_old := to_jsonb(s) || jsonb_build_object(
    'items', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'item_id', item_id, 'price', price) ORDER BY id)
        FROM public.sale_items WHERE sale_id = s.id), '[]'::jsonb),
    'collections', coalesce((
      SELECT jsonb_agg(DISTINCT collection_id)
        FROM public.retailer_collection_allocations
       WHERE sale_id = s.id), '[]'::jsonb));

  -- Collections paid SOLELY against this invoice (e.g. paid at sale
  -- time) are deleted with it. A collection that also settled
  -- opening/other invoices keeps its cash: only this invoice's
  -- allocation becomes an advance, so money actually received
  -- never vanishes from the ledger or cash book.
  FOR v_collection IN
    SELECT DISTINCT al.collection_id
      FROM public.retailer_collection_allocations al
     WHERE al.sale_id = s.id
  LOOP
    IF (SELECT count(*) FROM public.retailer_collection_allocations
         WHERE collection_id = v_collection) = 1 THEN
      PERFORM public.retailer_reverse_collection(v_collection);
      DELETE FROM public.retailer_collections
       WHERE id = v_collection;
    ELSE
      UPDATE public.retailer_collection_allocations
         SET allocation_type = 'advance', sale_id = NULL
       WHERE collection_id = v_collection AND sale_id = s.id;
      UPDATE public.sr_commission_accruals SET sale_id = NULL
       WHERE collection_id = v_collection AND sale_id = s.id;
    END IF;
  END LOOP;

  -- Refund expense of a returned sale goes with the sale.
  PERFORM public.retailer_credit_op_flag(true);
  DELETE FROM public.transactions
   WHERE ref_id = s.id AND category = 'Retailer sale refund';

  -- Restore stock still sold under this sale (an item resold after
  -- a return belongs to its new sale and is left alone).
  FOR v_item IN
    SELECT si.item_id FROM public.sale_items si
     WHERE si.sale_id = s.id
       AND EXISTS (SELECT 1 FROM public.inventory_items i
                    WHERE i.id = si.item_id AND i.status = 'sold')
       AND NOT EXISTS (SELECT 1 FROM public.sale_items si2
                        JOIN public.sales s2 ON s2.id = si2.sale_id
                       WHERE si2.item_id = si.item_id
                         AND si2.sale_id <> s.id
                         AND s2.status = 'completed')
  LOOP
    PERFORM public.inventory_movement_context(
      'retailer_sale_delete', trim(_reason), s.invoice_no);
    UPDATE public.inventory_items SET status = 'in_stock'
     WHERE id = v_item;
  END LOOP;

  DELETE FROM public.sr_commission_accruals
   WHERE sale_id = s.id AND coalesce(paid_amount,0) = 0;
  UPDATE public.sr_commission_accruals
     SET status = 'void', sale_id = NULL
   WHERE sale_id = s.id AND coalesce(paid_amount,0) > 0;
  DELETE FROM public.retailer_ledger
   WHERE sale_id = s.id AND entry_type IN ('sale','return');
  DELETE FROM public.sale_items WHERE sale_id = s.id;
  DELETE FROM public.sales WHERE id = s.id;
  PERFORM public.retailer_credit_op_flag(false);
  PERFORM public.recompute_retailer_ledger(s.assignment_id);

  PERFORM public.audit_crud_edit('delete_retailer_credit_sale', s.id,
                                 v_old, NULL, _reason);
  RETURN jsonb_build_object(
    'sale_id', s.id, 'invoice_no', s.invoice_no, 'deleted', true,
    'balance', public.retailer_assignment_balance_calc(s.assignment_id));
END $function$
;

CREATE OR REPLACE FUNCTION public.update_inventory_item_360(_item uuid, _patch jsonb, _reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  i public.inventory_items%ROWTYPE;
  v_new public.inventory_items%ROWTYPE;
  v_key text;
BEGIN
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to edit a stock item';
  END IF;
  IF _patch IS NULL OR jsonb_typeof(_patch) <> 'object'
     OR _patch = '{}'::jsonb THEN
    RAISE EXCEPTION 'Nothing to update';
  END IF;
  FOR v_key IN SELECT jsonb_object_keys(_patch) LOOP
    IF v_key NOT IN ('imei','imei2','product_id','branch_id','status',
                     'purchase_price','supplier_id','supplier',
                     'received_on','condition','shelf_location',
                     'damage_note') THEN
      RAISE EXCEPTION 'Field % cannot be edited here', v_key;
    END IF;
  END LOOP;

  SELECT * INTO i FROM public.inventory_items
   WHERE id = _item FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Stock item not found'; END IF;
  IF NOT (public.is_dealer_approver(auth.uid())
          OR public.can_operate_branch(auth.uid(), i.branch_id)) THEN
    RAISE EXCEPTION 'Not allowed to edit stock in this branch'
      USING ERRCODE = '42501';
  END IF;
  v_new := i;
  -- 0106: a sold / sale-linked / in-transit item's identity fields
  -- are frozen. Editing status/IMEI/product/branch resurrected
  -- sold phones into stock while the sale still pointed at them.
  IF (i.status = 'sold'
      OR EXISTS (SELECT 1 FROM public.sale_items si
                 JOIN public.sales s ON s.id = si.sale_id
                  WHERE si.item_id = _item
                    AND s.status <> 'returned')
      OR EXISTS (SELECT 1 FROM public.transfer_items ti
                 JOIN public.transfers tr ON tr.id = ti.transfer_id
                  WHERE ti.item_id = _item
                    AND tr.status = 'in_transit'))
     AND ((_patch ? 'status'
           AND (_patch->>'status') IS DISTINCT FROM i.status)
          OR (_patch ? 'imei'
              AND nullif(trim(coalesce(_patch->>'imei','')),'')
                  IS DISTINCT FROM i.imei)
          OR (_patch ? 'imei2'
              AND nullif(trim(coalesce(_patch->>'imei2','')),'')
                  IS DISTINCT FROM i.imei2)
          OR (_patch ? 'product_id'
              AND nullif(_patch->>'product_id','')::uuid
                  IS DISTINCT FROM i.product_id)
          OR (_patch ? 'branch_id'
              AND nullif(_patch->>'branch_id','')::uuid
                  IS DISTINCT FROM i.branch_id)) THEN
    RAISE EXCEPTION
      'This phone is sold / on a sale / in transit — status, IMEI, product and branch cannot be edited here (undo the sale or transfer first)';
  END IF;

  IF _patch ? 'imei' THEN
    v_new.imei := nullif(trim(coalesce(_patch->>'imei', '')), '');
    IF v_new.imei IS NULL THEN
      RAISE EXCEPTION 'IMEI cannot be empty';
    END IF;
  END IF;
  IF _patch ? 'imei2' THEN
    v_new.imei2 := nullif(trim(coalesce(_patch->>'imei2', '')), '');
  END IF;
  IF v_new.imei2 IS NOT NULL AND v_new.imei2 = v_new.imei THEN
    RAISE EXCEPTION 'IMEI and IMEI2 cannot be the same';
  END IF;
  IF EXISTS (SELECT 1 FROM public.inventory_items x
              WHERE x.id <> _item
                AND (x.imei IN (v_new.imei, v_new.imei2)
                     OR (x.imei2 IS NOT NULL
                         AND x.imei2 IN (v_new.imei, v_new.imei2)))) THEN
    RAISE EXCEPTION 'IMEI % already exists in stock', v_new.imei;
  END IF;

  IF _patch ? 'product_id' THEN
    v_new.product_id := nullif(_patch->>'product_id', '')::uuid;
    IF v_new.product_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.products WHERE id = v_new.product_id) THEN
      RAISE EXCEPTION 'Product not found';
    END IF;
  END IF;
  IF _patch ? 'branch_id' THEN
    v_new.branch_id := nullif(_patch->>'branch_id', '')::uuid;
    IF v_new.branch_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.branches WHERE id = v_new.branch_id) THEN
      RAISE EXCEPTION 'Branch not found';
    END IF;
    IF v_new.branch_id IS DISTINCT FROM i.branch_id
       AND NOT (public.is_dealer_approver(auth.uid())
                OR public.can_operate_branch(auth.uid(),
                                             v_new.branch_id)) THEN
      RAISE EXCEPTION 'Not allowed to move stock to that branch'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  IF _patch ? 'status' THEN
    v_new.status := CASE _patch->>'status'
      WHEN 'transferred' THEN 'in_transit'
      WHEN 'reserved' THEN 'in_stock'
      ELSE _patch->>'status' END;
    IF v_new.status NOT IN
       ('in_stock','in_transit','sold','returned','damaged') THEN
      RAISE EXCEPTION 'Invalid stock status %', v_new.status;
    END IF;
    IF v_new.status IS DISTINCT FROM i.status
       AND NOT (public.is_dealer_approver(auth.uid())
                OR public.can_approve_branch(auth.uid(), i.branch_id)) THEN
      RAISE EXCEPTION 'Only a branch manager or dealer admin can change stock status'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  IF _patch ? 'purchase_price' THEN
    IF NOT public.can_see_cost(auth.uid()) THEN
      RAISE EXCEPTION 'Not allowed to edit cost price'
        USING ERRCODE = '42501';
    END IF;
    v_new.purchase_price :=
      coalesce((_patch->>'purchase_price')::numeric, -1);
    IF v_new.purchase_price < 0 THEN
      RAISE EXCEPTION 'Purchase price cannot be negative';
    END IF;
  END IF;
  IF _patch ? 'supplier_id' THEN
    v_new.supplier_id := nullif(_patch->>'supplier_id', '')::uuid;
    IF v_new.supplier_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.suppliers WHERE id = v_new.supplier_id) THEN
      RAISE EXCEPTION 'Supplier not found';
    END IF;
    -- Keep the legacy free-text supplier in step for old reports.
    v_new.supplier := (SELECT name FROM public.suppliers
                        WHERE id = v_new.supplier_id);
  END IF;
  IF _patch ? 'supplier' AND NOT (_patch ? 'supplier_id') THEN
    v_new.supplier :=
      nullif(trim(coalesce(_patch->>'supplier', '')), '');
  END IF;
  IF _patch ? 'received_on' THEN
    v_new.received_on := nullif(_patch->>'received_on', '')::date;
  END IF;
  IF _patch ? 'condition' THEN
    v_new.condition := coalesce(nullif(_patch->>'condition', ''), 'new');
    IF v_new.condition NOT IN ('new','used','demo','good','damaged','dead') THEN
      RAISE EXCEPTION 'Invalid condition %', v_new.condition;
    END IF;
  END IF;
  IF _patch ? 'shelf_location' THEN
    v_new.shelf_location :=
      nullif(trim(coalesce(_patch->>'shelf_location', '')), '');
  END IF;
  IF _patch ? 'damage_note' THEN
    v_new.damage_note :=
      nullif(trim(coalesce(_patch->>'damage_note', '')), '');
  END IF;

  PERFORM public.inventory_movement_context(
    'adjustment', trim(_reason), NULL);
  UPDATE public.inventory_items SET
    imei = v_new.imei, imei2 = v_new.imei2,
    product_id = v_new.product_id, branch_id = v_new.branch_id,
    status = v_new.status, purchase_price = v_new.purchase_price,
    supplier_id = v_new.supplier_id, supplier = v_new.supplier,
    received_on = v_new.received_on, condition = v_new.condition,
    shelf_location = v_new.shelf_location,
    damage_note = v_new.damage_note
  WHERE id = _item;

  -- 0106: cost edits sync the purchase line + purchase total, or
  -- supplier payable/COGS silently disagree with stock cost.
  IF v_new.purchase_price IS DISTINCT FROM i.purchase_price THEN
    DECLARE v_delta numeric := v_new.purchase_price - i.purchase_price;
            v_ptotal numeric; v_ppaid numeric; v_preturned numeric;
            v_purchase uuid := i.purchase_id;
    BEGIN
      IF v_purchase IS NULL THEN
        SELECT pi.purchase_id INTO v_purchase
          FROM public.purchase_items pi
          JOIN public.purchases p ON p.id = pi.purchase_id
         WHERE pi.item_id = _item
         ORDER BY p.created_at DESC, p.id DESC LIMIT 1;
      END IF;
      IF v_purchase IS NOT NULL THEN
      SELECT total, paid, returned INTO v_ptotal, v_ppaid, v_preturned
        FROM public.purchases WHERE id = v_purchase FOR UPDATE;
      IF v_ptotal + v_delta - v_preturned < v_ppaid THEN
        RAISE EXCEPTION
          'New cost would make the purchase total below money already paid to the supplier';
      END IF;
      UPDATE public.purchase_items SET cost = v_new.purchase_price
       WHERE purchase_id = v_purchase AND item_id = _item;
      UPDATE public.purchases SET total = total + v_delta
       WHERE id = v_purchase;
      END IF;
    END;
  END IF;

  -- Cost never lands in the audit payload (audit readers are HQ, but
  -- the payload is also what the audit-diff UI renders).
  PERFORM public.audit_crud_edit(
    'update_inventory_item_360', _item,
    to_jsonb(i) - 'purchase_price',
    (to_jsonb(v_new) - 'purchase_price')
      || jsonb_build_object(
           'cost_changed',
           i.purchase_price IS DISTINCT FROM v_new.purchase_price),
    trim(_reason));
  RETURN _item;
END $function$
;

CREATE OR REPLACE FUNCTION public.update_inventory_item_360(_item_id uuid, _imei text DEFAULT NULL::text, _imei2 text DEFAULT NULL::text, _product_id uuid DEFAULT NULL::uuid, _branch_id uuid DEFAULT NULL::uuid, _status text DEFAULT NULL::text, _condition text DEFAULT NULL::text, _shelf_location text DEFAULT NULL::text, _received_on date DEFAULT NULL::date, _supplier_id uuid DEFAULT NULL::uuid, _damage_note text DEFAULT NULL::text, _purchase_price numeric DEFAULT NULL::numeric, _reason text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT public.update_inventory_item_360(
    _item_id,
    jsonb_strip_nulls(jsonb_build_object(
      'imei', _imei, 'imei2', _imei2, 'product_id', _product_id,
      'branch_id', _branch_id, 'status', _status,
      'condition', _condition, 'shelf_location', _shelf_location,
      'received_on', _received_on, 'supplier_id', _supplier_id,
      'damage_note', _damage_note,
      'purchase_price', _purchase_price)),
    _reason)
$function$
;

CREATE OR REPLACE FUNCTION public.supplier_ledger(_supplier uuid)
 RETURNS TABLE(entry_date date, kind text, ref text, branch_id uuid, debit numeric, credit numeric, note text, source_id uuid, status text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_branch uuid;
BEGIN
  -- 0106: was readable by any signed-in user. HQ / dealer approver
  -- / accountant / auditor house-wide; branch staff only for a
  -- supplier of their own branch (or unassigned supplier).
  SELECT s.branch_id INTO v_branch FROM public.suppliers s
   WHERE id = _supplier;
  IF NOT (public.is_hq(auth.uid())
          OR public.is_dealer_approver(auth.uid())
          OR public.customer_due_has_role(auth.uid(),
               ARRAY['accountant','auditor'])
          OR (v_branch IS NOT NULL
              AND public.can_access_branch(auth.uid(), v_branch))) THEN
    RAISE EXCEPTION 'Not allowed to view this supplier ledger'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT * FROM (
  SELECT e.entry_date AS d, 'opening' AS k, e.voucher_no AS r,
         e.branch_id AS b, 0::numeric AS dr, e.amount AS cr,
         e.note AS n, e.id AS sid, e.status AS st
    FROM public.supplier_account_entries e
   WHERE e.supplier_id = _supplier AND e.kind = 'opening'
  UNION ALL
  SELECT (p.created_at AT TIME ZONE 'Asia/Dhaka')::date, 'purchase',
         coalesce(p.supplier_invoice, 'Purchase'), p.branch_id,
         0::numeric, p.total, p.note, p.id, 'cleared'
    FROM public.purchases p WHERE p.supplier_id = _supplier
  UNION ALL
  SELECT (p.created_at AT TIME ZONE 'Asia/Dhaka')::date, 'return',
         coalesce(p.supplier_invoice, 'Purchase return'), p.branch_id,
         p.returned, 0::numeric, NULL, p.id, 'cleared'
    FROM public.purchases p
   WHERE p.supplier_id = _supplier AND p.returned > 0
  UNION ALL
  SELECT (pp.created_at AT TIME ZONE 'Asia/Dhaka')::date, 'payment',
         'Purchase payment', p.branch_id, pp.amount, 0::numeric,
         pp.method, pp.id, 'cleared'
    FROM public.purchase_payments pp
    JOIN public.purchases p ON p.id = pp.purchase_id
   WHERE p.supplier_id = _supplier AND pp.supplier_entry_id IS NULL
     AND pp.amount > 0
  UNION ALL
  SELECT e.entry_date, e.kind, e.voucher_no, e.branch_id,
         CASE WHEN e.status = 'cleared' THEN e.amount ELSE 0 END,
         0::numeric,
         coalesce(e.note, e.reference, e.method), e.id, e.status
    FROM public.supplier_account_entries e
   WHERE e.supplier_id = _supplier AND e.kind <> 'opening'
  ) rows
  ORDER BY d, CASE k WHEN 'opening' THEN 0
    WHEN 'purchase' THEN 1 WHEN 'return' THEN 2 ELSE 3 END, sid;
END $function$
;
CREATE OR REPLACE FUNCTION public.update_partner_financed_sale(_sale uuid, _down_payment numeric, _down_payment_discount numeric, _partner uuid, _payer_name text DEFAULT NULL::text, _ref text DEFAULT NULL::text, _discount_reason text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  s public.sales;
  fc public.finance_cases;
  tx public.transactions;
  v_subtotal numeric;
  v_list_sub numeric := 0;
  v_cost numeric := 0;
  v_max_discount_pct numeric := 0;
  v_partner_name text;
  v_item_ids uuid[];
  v_paid numeric;
  v_total numeric;
  v_receivable numeric;
  v_eff_discount numeric;
  v_old_base_dp numeric;
  v_tx_count int;
  v_case_count int;
  v_recv numeric := 0;
  v_paid_back numeric := 0;
  v_net_before numeric := 0;
  v_net_after numeric := 0;
  v_commission numeric;
  v_old jsonb;
  v_new jsonb;
BEGIN
  -- Super Admin only. This is the binding gate: the Edit button is hidden
  -- for everyone else, and the server refuses anyone without the role
  -- (dealer_admin and owner are NOT admitted).
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can edit a partner-financed sale';
  END IF;

  -- 0077: a reason is required on EVERY edit now (plan §2.3). The
  -- _discount_reason parameter doubles as the audit reason — it is
  -- stored on the sale as discount_reason, exactly as 0062 did.
  IF coalesce(trim(_discount_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to edit a partner-financed sale';
  END IF;

  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF s.sale_type <> 'installment' THEN
    RAISE EXCEPTION 'Only installment sales can be edited with this function';
  END IF;
  IF s.status = 'returned' THEN
    RAISE EXCEPTION 'Returned sales cannot be edited';
  END IF;

  -- Exactly one finance case: this is a partner-financed sale. The
  -- >1 message is 0062's verbatim (verify-0062 scenario 8 matches
  -- it) — one sale can have only one finance case.
  SELECT count(*) INTO v_case_count FROM public.finance_cases WHERE sale_id = _sale;
  IF v_case_count = 0 THEN
    RAISE EXCEPTION 'This sale has no finance case — only partner-financed sales can be edited here';
  END IF;
  IF v_case_count > 1 THEN
    RAISE EXCEPTION 'This sale has multiple finance cases — refusing to edit';
  END IF;
  SELECT * INTO fc FROM public.finance_cases WHERE sale_id = _sale FOR UPDATE;
  -- 0077: settled cases are editable now (user decision §1.2). Only
  -- cancelled/reversed cases are refused — a cancelled case belongs
  -- to a dead receivable and a reversed one to a returned sale.
  IF fc.status NOT IN ('pending', 'settled') THEN
    RAISE EXCEPTION 'Only pending or settled finance cases can be edited — this case is %', fc.status;
  END IF;

  -- Settlement money still on the case: a pending case must net to
  -- zero (a settle -> reverse cycle leaves received = paid; anything
  -- else means money arrived without a settlement, which needs
  -- manual review — same stance as 0051 R8). A settled case's money
  -- is moved by the helper below, after the new amount is known.
  SELECT coalesce(sum(amount), 0) INTO v_recv FROM public.finance_partner_ledger
   WHERE case_id = fc.id AND kind = 'received';
  SELECT coalesce(sum(amount), 0) INTO v_paid_back FROM public.finance_partner_ledger
   WHERE case_id = fc.id AND kind = 'paid';
  IF v_recv = 0 THEN
    SELECT coalesce(sum(amount), 0) INTO v_recv FROM public.transactions
     WHERE ref_id = fc.id AND category = 'finance_settlement' AND kind = 'income';
    SELECT coalesce(sum(amount), 0) INTO v_paid_back FROM public.transactions
     WHERE ref_id = fc.id AND category = 'finance_settlement_reversal';
  END IF;
  v_net_before := v_recv - v_paid_back;
  IF fc.status = 'pending' AND v_net_before <> 0 THEN
    RAISE EXCEPTION 'This pending finance case still has settlement money recorded (%) — reverse or review it before editing', v_net_before;
  END IF;

  -- A partner sale has no installment plan (create_partner_financed_sale
  -- deletes the temporary plan) and no kisti is ever collected for one.
  -- Both checks are defence in depth: the case check above already
  -- rejects plain installment sales, but a hybrid must never slip through.
  IF EXISTS (SELECT 1 FROM public.installment_plans WHERE sale_id = _sale) THEN
    RAISE EXCEPTION 'This sale still has an installment plan — only partner-financed sales can be edited here';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.installments i
    JOIN public.installment_plans p ON p.id = i.plan_id
    WHERE p.sale_id = _sale AND i.paid_amount > 0
  ) THEN
    RAISE EXCEPTION 'Installments have already been collected for this sale — it cannot be edited';
  END IF;

  -- The only cash-book entry a partner sale may own is its single
  -- down-payment income row, keyed by the sale id. Anything else (a
  -- refund, a settlement, a second down payment) means the sale's money
  -- has moved on and an in-place edit would silently misstate it.
  SELECT count(*) INTO v_tx_count
  FROM public.transactions WHERE ref_id = _sale;
  IF v_tx_count = 0 THEN
    RAISE EXCEPTION 'Down-payment transaction not found for this sale';
  END IF;
  IF v_tx_count > 1 THEN
    RAISE EXCEPTION 'This sale has unexpected cash-book entries — refusing to edit';
  END IF;
  SELECT * INTO tx FROM public.transactions WHERE ref_id = _sale FOR UPDATE;
  IF tx.kind <> 'income' OR tx.category <> 'Down payment' THEN
    RAISE EXCEPTION 'This sale has unexpected cash-book entries — refusing to edit';
  END IF;

  SELECT name INTO v_partner_name
  FROM public.finance_partners
  WHERE id = _partner AND active = true;
  IF v_partner_name IS NULL THEN
    RAISE EXCEPTION 'Select an active financial partner';
  END IF;

  -- Validations mirror create_partner_financed_sale (0030) and create_sale
  -- (0054): the base down payment is measured against the stored subtotal,
  -- the discount against the base down payment.
  -- 0106: money base is the actual line subtotal (total + down
  -- payment discount), NOT stored subtotal. create_sale stores
  -- subtotal = max(catalogue, line sum); using it here invented
  -- money whenever the line price was below catalogue.
  v_subtotal := s.total + coalesce(s.down_payment_discount, 0);
  IF v_subtotal <= 0 THEN RAISE EXCEPTION 'Sale total must be greater than zero'; END IF;
  IF _down_payment IS NULL OR _down_payment <= 0 OR _down_payment >= v_subtotal THEN
    RAISE EXCEPTION 'Down payment must be greater than zero and less than the sale subtotal';
  END IF;
  IF coalesce(_down_payment_discount, 0) < 0
     OR coalesce(_down_payment_discount, 0) > _down_payment THEN
    RAISE EXCEPTION 'Down payment discount cannot exceed the down payment';
  END IF;

  v_paid := _down_payment - coalesce(_down_payment_discount, 0);
  v_total := v_subtotal - coalesce(_down_payment_discount, 0);
  v_receivable := v_subtotal - _down_payment;
  IF v_paid <= 0 THEN
    RAISE EXCEPTION 'Down payment after discount must be greater than zero';
  END IF;
  IF v_total <= 0 THEN RAISE EXCEPTION 'Sale total must be greater than zero'; END IF;
  IF v_receivable <= 0 THEN RAISE EXCEPTION 'Partner receivable must be positive'; END IF;

  -- Effective catalogue discount, exactly like create_sale (0054): the
  -- catalogue price of the sale's items minus the new total, floored at 0.
  SELECT array_agg(DISTINCT si.item_id), coalesce(sum(p.sale_price), 0)
    INTO v_item_ids, v_list_sub
  FROM public.sale_items si
  JOIN public.inventory_items i ON i.id = si.item_id
  JOIN public.products p ON p.id = i.product_id
  WHERE si.sale_id = _sale;
  SELECT coalesce(sum(purchase_price), 0) INTO v_cost
  FROM public.inventory_items WHERE id = ANY (v_item_ids);
  v_eff_discount := greatest(v_list_sub - v_total, 0);

  SELECT coalesce(max_discount_pct, 0) INTO v_max_discount_pct
  FROM public.branches WHERE id = s.branch_id;

  IF coalesce(_down_payment_discount, 0) > round(_down_payment * v_max_discount_pct / 100, 2)
     AND NOT public.can_approve_branch(auth.uid(), s.branch_id) THEN
    RAISE EXCEPTION 'Down payment discount exceeds the branch limit of % and needs manager approval',
      v_max_discount_pct || '%';
  END IF;

  v_old_base_dp := s.paid + coalesce(s.down_payment_discount, 0);

  v_old := jsonb_build_object(
    'subtotal', v_subtotal,
    'case', fc.id,
    'case_status', fc.status,
    'down_payment_before_discount', v_old_base_dp,
    'down_payment_discount', s.down_payment_discount,
    'paid', s.paid,
    'total', s.total,
    'partner_receivable', fc.amount,
    'partner', fc.partner_id,
    'settled_received', v_net_before,
    'commission', fc.commission,
    'settled_at', fc.settled_at
  );

  -- A settled case's settlement money moves to the new receivable
  -- BEFORE the case row is rewritten, so the commission below is
  -- computed from the moved rows. Pending cases have no money to
  -- move (the net check above proved it) and keep commission as-is.
  IF fc.status = 'settled' THEN
    v_net_after := public.move_finance_settlement_rows(fc.id, v_receivable);
    v_commission := greatest(v_receivable - v_net_after, 0);
  ELSE
    v_net_after := 0;
    v_commission := fc.commission;
  END IF;

  -- If the partner changes, the case's ledger rows are re-attributed
  -- to the new partner too: PartnerAccounts sums ledger rows by
  -- partner_id, so leaving the receipt behind would understate the
  -- old partner and overstate the new one by the settled amount. A
  -- partner change on a settled case is a correction of a wrong
  -- attribution, so the receipt moves with the case. (The
  -- transactions settlement row has no partner_id — it follows the
  -- case through ref_id already. For a pending case this updates
  -- zero net rows.)
  UPDATE public.finance_partner_ledger SET partner_id = _partner WHERE case_id = fc.id;

  v_new := jsonb_build_object(
    'subtotal', v_subtotal,
    'case', fc.id,
    'case_status', fc.status,
    'down_payment_before_discount', _down_payment,
    'down_payment_discount', coalesce(_down_payment_discount, 0),
    'paid', v_paid,
    'total', v_total,
    'partner_receivable', v_receivable,
    'partner', _partner,
    'settled_received', v_net_after,
    'commission', v_commission,
    'settled_at', fc.settled_at
  );

  UPDATE public.sales
  SET paid = v_paid,
      total = v_total,
      subtotal = greatest(v_list_sub, v_subtotal),
      discount = greatest(v_list_sub, v_subtotal) - v_total,
      down_payment_discount = coalesce(_down_payment_discount, 0),
      discount_reason = nullif(trim(_discount_reason), ''),
      discount_approved_by = CASE
        WHEN v_eff_discount > 0 OR v_total < v_cost THEN auth.uid()
        ELSE discount_approved_by
      END
  WHERE id = _sale;

  UPDATE public.transactions SET amount = v_paid WHERE id = tx.id;

  -- The case stays 'settled' with settled_at untouched; only its
  -- money (amount, commission) and partner fields move.
  UPDATE public.finance_cases
  SET partner_id = _partner,
      payer_name = nullif(trim(_payer_name), ''),
      ref_no = nullif(trim(_ref), ''),
      amount = v_receivable,
      commission = v_commission
  WHERE id = fc.id;

  PERFORM public.audit_crud_edit('update_partner_financed_sale', _sale, v_old, v_new, _discount_reason);

  RETURN _sale;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.update_partner_sale_items(_sale uuid, _old_item uuid, _new_item uuid, _reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  s public.sales;
  fc public.finance_cases;
  si public.sale_items;
  tx public.transactions;
  v_tx_count int;
  v_case_count int;
  old_i public.inventory_items;
  new_i public.inventory_items;
  v_base_dp numeric;
  v_old_list numeric;
  v_new_list numeric;
  v_list_sub numeric := 0;
  v_old_cost numeric := 0;
  v_new_cost numeric := 0;
  v_new_list_sub numeric;
  v_new_total numeric;
  v_new_receivable numeric;
  v_eff_discount numeric;
  v_other_lines numeric := 0;
  v_new_line_price numeric;
  v_maxpct numeric := 0;
  v_needs_approval boolean;
  v_voucher text;
  v_commission numeric;
  v_net_before numeric := 0;
  v_net_after numeric := 0;
  v_recv numeric := 0;
  v_paid_back numeric := 0;
  v_old jsonb;
  v_new jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can swap a partner sale item';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to swap a partner sale item';
  END IF;
  IF _old_item = _new_item THEN
    RAISE EXCEPTION 'The replacement phone is the same as the current one';
  END IF;

  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF s.sale_type <> 'installment' THEN
    RAISE EXCEPTION 'Only partner-financed sales can have their items swapped here';
  END IF;
  IF s.status = 'returned' THEN
    RAISE EXCEPTION 'Returned sales cannot be edited';
  END IF;
  -- 0045's rule, verbatim in spirit: a service case on the sale
  -- means the phone is in the workshop — resolve it first.
  IF EXISTS (SELECT 1 FROM public.service_cases WHERE sale_id = _sale) THEN
    RAISE EXCEPTION 'Sale has a service case — resolve the service case first';
  END IF;

  -- Exactly one finance case, pending or settled (same stance as
  -- update_partner_financed_sale above).
  SELECT count(*) INTO v_case_count FROM public.finance_cases WHERE sale_id = _sale;
  IF v_case_count = 0 THEN
    RAISE EXCEPTION 'This sale has no finance case — only partner-financed sales can have their items swapped here';
  END IF;
  IF v_case_count > 1 THEN
    RAISE EXCEPTION 'This sale has multiple finance cases — refusing to edit';
  END IF;
  SELECT * INTO fc FROM public.finance_cases WHERE sale_id = _sale FOR UPDATE;
  IF fc.status NOT IN ('pending', 'settled') THEN
    RAISE EXCEPTION 'Only pending or settled finance cases can be edited — this case is %', fc.status;
  END IF;

  -- Same settlement-money net check as the edit above: a pending case
  -- must net to zero before its amount is recomputed.
  SELECT coalesce(sum(amount), 0) INTO v_recv FROM public.finance_partner_ledger
   WHERE case_id = fc.id AND kind = 'received';
  SELECT coalesce(sum(amount), 0) INTO v_paid_back FROM public.finance_partner_ledger
   WHERE case_id = fc.id AND kind = 'paid';
  IF v_recv = 0 THEN
    SELECT coalesce(sum(amount), 0) INTO v_recv FROM public.transactions
     WHERE ref_id = fc.id AND category = 'finance_settlement' AND kind = 'income';
    SELECT coalesce(sum(amount), 0) INTO v_paid_back FROM public.transactions
     WHERE ref_id = fc.id AND category = 'finance_settlement_reversal';
  END IF;
  v_net_before := v_recv - v_paid_back;
  IF fc.status = 'pending' AND v_net_before <> 0 THEN
    RAISE EXCEPTION 'This pending finance case still has settlement money recorded (%) — reverse or review it before editing', v_net_before;
  END IF;

  -- A partner sale has no installment plan and no collected kisti
  -- (0062's hybrid checks, same stance).
  IF EXISTS (SELECT 1 FROM public.installment_plans WHERE sale_id = _sale) THEN
    RAISE EXCEPTION 'This sale has an installment plan — only partner-financed sales can have their items swapped here';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.installments i
    JOIN public.installment_plans p ON p.id = i.plan_id
    WHERE p.sale_id = _sale AND i.paid_amount > 0
  ) THEN
    RAISE EXCEPTION 'Installments have already been collected for this sale — it cannot be edited';
  END IF;

  SELECT * INTO si FROM public.sale_items
   WHERE sale_id = _sale AND item_id = _old_item FOR UPDATE;
  IF si.id IS NULL THEN
    RAISE EXCEPTION 'This sale does not contain that item';
  END IF;

  -- The only cash-book entry a partner sale may own is its single
  -- 'Down payment' income row. The swap does not rewrite it (paid
  -- never moves in a swap), but a missing or extra row means the
  -- sale's money is already inconsistent — refuse rather than
  -- desync it (0062's stance).
  SELECT count(*) INTO v_tx_count FROM public.transactions WHERE ref_id = _sale;
  IF v_tx_count = 0 THEN
    RAISE EXCEPTION 'Down-payment transaction not found for this sale';
  END IF;
  IF v_tx_count > 1 THEN
    RAISE EXCEPTION 'This sale has unexpected cash-book entries — refusing to edit';
  END IF;
  SELECT * INTO tx FROM public.transactions WHERE ref_id = _sale FOR UPDATE;
  IF tx.kind <> 'income' OR tx.category <> 'Down payment' THEN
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

  -- Recompute from catalogue prices. The base down payment is what
  -- the customer already paid (paid + discount); the receivable is
  -- the new subtotal minus that base. The total is the new subtotal
  -- minus the down-payment discount (0062's model — the discount is
  -- Firoza-funded, so it never changes the receivable), and the
  -- effective catalogue discount is recomputed like create_sale.
  v_base_dp := s.paid + coalesce(s.down_payment_discount, 0);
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
  -- 0106: preserve the actual-vs-catalogue offset. Actual base =
  -- total + dp discount; below-catalogue line prices must not
  -- inflate total/receivable to catalogue on swap.
  DECLARE v_offset numeric :=
    (s.total + coalesce(s.down_payment_discount, 0)) - v_list_sub;
          v_new_base numeric := v_new_list_sub + v_offset;
  BEGIN
    v_new_total := v_new_base - coalesce(s.down_payment_discount, 0);
    v_new_receivable := v_new_base - v_base_dp;
  END;
  v_eff_discount := greatest(v_new_list_sub - v_new_total, 0);
  IF v_new_total <= 0 THEN
    RAISE EXCEPTION 'Sale total must be greater than zero';
  END IF;
  IF v_new_receivable <= 0 THEN
    RAISE EXCEPTION 'Partner receivable must be positive';
  END IF;
  v_new_cost := v_old_cost - old_i.purchase_price + new_i.purchase_price;

  SELECT coalesce(max_discount_pct, 0) INTO v_maxpct
    FROM public.branches WHERE id = s.branch_id;
  v_needs_approval := (v_eff_discount > round(v_new_list_sub * v_maxpct / 100, 2))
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
    'total', s.total, 'paid', s.paid,
    'case', fc.id, 'case_status', fc.status,
    'partner_receivable', fc.amount,
    'settled_received', v_net_before,
    'commission', fc.commission
  );

  -- A settled case's settlement money moves to the new receivable
  -- (rule (a)); a pending case keeps its commission as-is.
  IF fc.status = 'settled' THEN
    v_net_after := public.move_finance_settlement_rows(fc.id, v_new_receivable);
    v_commission := greatest(v_new_receivable - v_net_after, 0);
  ELSE
    v_net_after := 0;
    v_commission := fc.commission;
  END IF;

  v_new := jsonb_build_object(
    'sale_item', si.id, 'old_item', _old_item, 'old_imei', old_i.imei,
    'new_item', _new_item, 'new_imei', new_i.imei,
    'line_price', v_new_line_price,
    'subtotal', v_new_list_sub, 'discount', v_eff_discount,
    'total', v_new_total, 'paid', s.paid,
    'case', fc.id, 'case_status', fc.status,
    'partner_receivable', v_new_receivable,
    'settled_received', v_net_after,
    'commission', v_commission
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
     SET subtotal = greatest(v_new_list_sub, v_new_total
                             + coalesce(s.down_payment_discount,0)),
         total = v_new_total,
         discount = greatest(v_new_list_sub, v_new_total
                             + coalesce(s.down_payment_discount,0))
                    - v_new_total,
         discount_approved_by = CASE
           WHEN v_needs_approval THEN auth.uid()
           ELSE discount_approved_by
         END
   WHERE id = _sale;

  -- Paid never moves in a swap, and neither does the Down-payment
  -- cash-book row (verified above, not rewritten).

  UPDATE public.finance_cases
     SET amount = v_new_receivable,
         commission = v_commission
   WHERE id = fc.id;

  PERFORM public.audit_crud_edit('update_partner_sale_items', _sale, v_old, v_new, _reason);

  RETURN si.id;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.update_cash_sale_items(_sale uuid, _old_item uuid, _new_item uuid, _reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
  -- 0106: preserve any above-catalogue premium (stored subtotal
  -- above catalogue). Swapping to a same-catalogue phone must be
  -- money-neutral, not drop the premium.
  v_new_total := v_new_list_sub - s.discount
                 + greatest(s.subtotal - v_list_sub, 0);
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
     SET subtotal = greatest(v_new_list_sub, v_new_total + s.discount),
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
$function$
;

CREATE OR REPLACE FUNCTION public.update_cash_sale(_sale uuid, _discount numeric, _method text, _day date, _reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
    'discount', v_new_discount, 'total', v_new_total, 'paid', v_new_total,
    'method', m,
    'day', (v_new_created_at AT TIME ZONE 'Asia/Dhaka')::date,
    'created_at', v_new_created_at,
    'discount_approved_by', CASE
      WHEN v_eff_discount > 0 OR v_new_total < v_cost THEN auth.uid()
      ELSE s.discount_approved_by
    END
  );

  -- 0106: stored discount = subtotal - total (the typed discount),
  -- so reopening the dialog and saving unchanged is idempotent
  -- even above catalogue. v_eff_discount still drives approval.
  UPDATE public.sales
     SET discount = v_new_discount,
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
$function$
;

CREATE OR REPLACE FUNCTION public.create_finance_case(_branch uuid, _partner uuid, _customer text, _phone text, _ref text, _amount numeric, _note text, _sale uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  c_id uuid;
  v_sale public.sales;
BEGIN
  IF NOT public.can_operate_branch(auth.uid(), _branch) THEN RAISE EXCEPTION 'Not allowed for this branch'; END IF;
  IF coalesce(trim(_customer),'') = '' THEN RAISE EXCEPTION 'Customer name is required'; END IF;
  IF _amount IS NULL OR _amount <= 0 THEN RAISE EXCEPTION 'Amount must be positive'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.finance_partners WHERE id = _partner) THEN RAISE EXCEPTION 'Partner not found'; END IF;
  -- M-3(b): no sale-less cases, no cases on returned sales, and the
  -- amount is the sale's outstanding receivable — never a free number.
  IF _sale IS NULL THEN RAISE EXCEPTION 'A finance case must be linked to a sale'; END IF;
  SELECT * INTO v_sale FROM public.sales WHERE id = _sale FOR UPDATE;
  IF v_sale.id IS NULL OR v_sale.branch_id <> _branch THEN
    RAISE EXCEPTION 'That invoice does not belong to this branch';
  END IF;
  IF v_sale.status = 'returned' THEN
    RAISE EXCEPTION 'Cannot create a finance case for a returned sale';
  END IF;
  IF v_sale.sale_type <> 'installment' THEN
    RAISE EXCEPTION
      'Finance cases are only for installment (partner-financed) sales';
  END IF;
  -- 0077 (c): one finance case per sale. A second case would
  -- double-count the partner balance (both cases count as owed).
  IF EXISTS (SELECT 1 FROM public.finance_cases WHERE sale_id = _sale) THEN
    RAISE EXCEPTION 'This sale already has a finance case — one sale can have only one finance case';
  END IF;
  IF _amount <> v_sale.total - v_sale.paid THEN
    RAISE EXCEPTION 'Finance case amount must equal the linked sale''s outstanding receivable of %', (v_sale.total - v_sale.paid);
  END IF;
  INSERT INTO public.finance_cases (branch_id, partner_id, sale_id, customer_name, customer_phone, ref_no, amount, note, created_by)
  VALUES (_branch, _partner, _sale, trim(_customer), nullif(trim(_phone),''), nullif(trim(_ref),''), _amount, nullif(trim(_note),''), auth.uid())
  RETURNING id INTO c_id;
  INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'create_finance_case', jsonb_build_object('case', c_id, 'branch', _branch, 'partner', _partner, 'amount', _amount, 'sale', _sale));
  RETURN c_id;
END $function$
;

CREATE OR REPLACE FUNCTION public.settle_finance(_case uuid, _received numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  PERFORM public.settle_finance(_case, _received, 'cash');
END $function$
;

CREATE OR REPLACE FUNCTION public.settle_finance(_case uuid, _received numeric, _method text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  c public.finance_cases;
  m text;
BEGIN
  SELECT * INTO c FROM public.finance_cases WHERE id = _case FOR UPDATE;
  IF c.id IS NULL THEN RAISE EXCEPTION 'Finance case not found'; END IF;
  IF NOT public.can_operate_branch(auth.uid(), c.branch_id) THEN
    RAISE EXCEPTION 'Not allowed for this branch';
  END IF;
  IF c.status <> 'pending' THEN RAISE EXCEPTION 'Finance case is not pending'; END IF;
  IF c.sale_id IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.sales s WHERE s.id = c.sale_id
         AND (s.sale_type <> 'installment' OR s.status = 'returned')) THEN
    RAISE EXCEPTION
      'This case is not on a live installment sale — it cannot be settled';
  END IF;
  IF _received IS NULL OR _received <= 0 OR _received <> c.amount THEN
    RAISE EXCEPTION 'Settlement must equal the full partner receivable of %', c.amount;
  END IF;

  m := coalesce(nullif(trim(_method), ''), 'bank');
  IF m NOT IN ('cash','bank','bkash','nagad','rocket','card','cheque','online') THEN
    RAISE EXCEPTION 'Unknown payment method %', m;
  END IF;

  UPDATE public.finance_cases
  SET status = 'settled', settled_at = now(), commission = 0
  WHERE id = _case;

  INSERT INTO public.transactions(branch_id, kind, category, amount, note, ref_id, method, created_by)
  VALUES (c.branch_id, 'income', 'finance_settlement', _received,
          coalesce(c.ref_no, '') || ' ' || c.customer_name, c.id, m, auth.uid());

  INSERT INTO public.finance_partner_ledger(partner_id, branch_id, kind, amount, method, note, case_id, created_by)
  VALUES (c.partner_id, c.branch_id, 'received', _received, m,
          'Full settlement ' || coalesce(c.ref_no, ''), c.id, auth.uid());

  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'settle_finance', jsonb_build_object(
    'case', _case, 'partner', c.partner_id, 'amount', _received, 'method', m
  ));
END;
$function$
;


-- 0106 (#11): direct INSERT/UPDATE/DELETE on finance_cases bypassed
-- create_finance_case entirely (auth_all true). Client only reads;
-- writes go through SECURITY DEFINER RPCs.
DROP POLICY IF EXISTS finance_cases_auth_all ON public.finance_cases;
DROP POLICY IF EXISTS finance_cases_read_0106 ON public.finance_cases;
CREATE POLICY finance_cases_read_0106 ON public.finance_cases
  FOR SELECT TO authenticated
  USING (public.can_access_branch(auth.uid(), branch_id));


-- 0106 (#12): profile branch grants branch read only to branch
-- roles. An SR with a branch assigned could read the whole branch.
CREATE OR REPLACE FUNCTION public.can_access_branch(_uid uuid, _branch uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO 'public' AS $function$
  SELECT coalesce(public.is_hq(_uid), false)
      OR (public.user_branch(_uid) IS NOT NULL
          AND public.user_branch(_uid) = _branch
          AND EXISTS (SELECT 1 FROM public.user_roles
                       WHERE user_id = _uid
                         AND role IN ('branch_manager','sales',
                                      'accountant','auditor')))
      OR public.is_dealer_house_manager(_uid)
$function$;

-- 0106 (#13): dealer_manager is house-wide (is_hq) — POS/operate
-- must agree, or the menu was a dead end.
CREATE OR REPLACE FUNCTION public.can_operate_branch(_uid uuid, _branch uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO 'public' AS $function$
  SELECT coalesce(public.can_write_hq(_uid), false)
      OR public.has_role(_uid, 'dealer_manager')
      OR (
        public.user_branch(_uid) IS NOT NULL
        AND public.user_branch(_uid) = _branch
        AND EXISTS (SELECT 1 FROM public.user_roles
                    WHERE user_id = _uid AND role IN ('branch_manager','sales','accountant'))
      )
$function$;
CREATE OR REPLACE FUNCTION public.can_approve_branch(_uid uuid, _branch uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO 'public' AS $function$
  SELECT coalesce(public.can_write_hq(_uid), false)
      OR public.has_role(_uid, 'dealer_manager')
      OR (
        public.user_branch(_uid) IS NOT NULL
        AND public.user_branch(_uid) = _branch
        AND public.has_role(_uid, 'branch_manager')
      )
$function$;

CREATE OR REPLACE FUNCTION public.admin_set_user(_user uuid, _role app_role, _branch uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  caller_is_super boolean;
  target_is_super boolean;
  target_is_owner boolean;
  any_super boolean;
  target_hq_admin boolean;
  new_hq_admin boolean;
  other_admins integer;
  prev_role app_role;
BEGIN
  IF NOT public.can_write_hq(auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;

  caller_is_super := public.has_role(auth.uid(), 'super_admin');
  target_is_super := public.has_role(_user, 'super_admin');
  target_is_owner := public.has_role(_user, 'owner');
  any_super := EXISTS (SELECT 1 FROM public.user_roles WHERE role = 'super_admin');

  -- A. Only a super admin manages super admins.
  IF _role = 'super_admin' AND NOT caller_is_super AND any_super THEN
    RAISE EXCEPTION 'Only super admin can grant super admin';
  END IF;
  IF target_is_super AND NOT caller_is_super THEN
    RAISE EXCEPTION 'Only super admin can change a super admin';
  END IF;

  -- A1. Only a super admin manages the owner role (same rule as super_admin).
  IF _role = 'owner' AND NOT caller_is_super AND any_super THEN
    RAISE EXCEPTION 'Only super admin can grant owner';
  END IF;
  IF target_is_owner AND NOT caller_is_super THEN
    RAISE EXCEPTION 'Only super admin can change an owner';
  END IF;

  new_hq_admin := (_role = 'super_admin' OR _role = 'dealer_admin');
  target_hq_admin := EXISTS (
    SELECT 1 FROM public.user_roles
    WHERE user_id = _user AND role IN ('super_admin', 'dealer_admin'));

  -- B. Never leave the system without an HQ admin.
  IF target_hq_admin AND NOT new_hq_admin THEN
    SELECT count(*) INTO other_admins FROM public.user_roles
      WHERE user_id <> _user AND role IN ('super_admin', 'dealer_admin');
    IF other_admins = 0 THEN
      RAISE EXCEPTION 'Cannot remove the last admin';
    END IF;
  END IF;

  -- C. The last admin cannot demote themselves.
  IF _user = auth.uid() AND public.can_write_hq(auth.uid()) AND NOT new_hq_admin THEN
    SELECT count(*) INTO other_admins FROM public.user_roles
      WHERE user_id <> _user AND role IN ('super_admin', 'dealer_admin');
    IF other_admins = 0 THEN
      RAISE EXCEPTION 'You cannot remove your own last admin role';
    END IF;
  END IF;

  -- D. The branch must exist, and showroom roles must have one.
  IF _branch IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.branches WHERE id = _branch) THEN
    RAISE EXCEPTION 'Unknown branch';
  END IF;
  IF (_role = 'sales' OR _role = 'branch_manager') AND _branch IS NULL THEN
    RAISE EXCEPTION 'This role needs a branch';
  END IF;
  -- D1. The owner has no branch — the owner sees all branches.
  IF _role = 'owner' AND _branch IS NOT NULL THEN
    RAISE EXCEPTION 'The owner has no branch — the owner sees all branches';
  END IF;

  SELECT role INTO prev_role FROM public.user_roles WHERE user_id = _user LIMIT 1;

  -- 0106: SRs never carry a branch (branch read leak).
  IF _role = 'sr' THEN _branch := NULL; END IF;
  DELETE FROM public.user_roles WHERE user_id = _user;
  INSERT INTO public.user_roles (user_id, role) VALUES (_user, _role);
  UPDATE public.profiles SET branch_id = _branch WHERE id = _user;

  INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'set_user_role', jsonb_build_object(
      'user', _user, 'role', _role, 'previous_role', prev_role, 'branch', _branch));
END;
$function$
;


UPDATE public.profiles p SET branch_id = NULL
 WHERE p.branch_id IS NOT NULL
   AND EXISTS (SELECT 1 FROM public.user_roles r
                WHERE r.user_id = p.id AND r.role = 'sr')
   AND NOT EXISTS (SELECT 1 FROM public.user_roles r
                    WHERE r.user_id = p.id AND r.role <> 'sr');

CREATE OR REPLACE FUNCTION public.guard_customer_credit_limit()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  -- 0106: INSERT path too — a non-admin creating a customer with a
  -- credit limit bypassed the UPDATE-only guard.
  IF TG_OP = 'INSERT' THEN
    IF auth.uid() IS NOT NULL AND NEW.credit_limit IS NOT NULL
       AND coalesce(current_setting('erp.customer_due_op', true), '') <> '1'
       AND NOT public.customer_due_is_admin(auth.uid()) THEN
      RAISE EXCEPTION
        'Only Super Admin or Dealer House Admin can set a credit limit'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF auth.uid() IS NULL
     OR NEW.credit_limit IS NOT DISTINCT FROM OLD.credit_limit
     OR coalesce(current_setting('erp.customer_due_op', true), '') = '1'
  THEN
    RETURN NEW;
  END IF;
  IF NOT public.customer_due_is_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Only Super Admin or Dealer House Admin can change a credit limit'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $function$
;


DROP TRIGGER IF EXISTS trg_guard_customer_credit_limit
  ON public.customers;
CREATE TRIGGER trg_guard_customer_credit_limit
  BEFORE INSERT OR UPDATE ON public.customers
  FOR EACH ROW EXECUTE FUNCTION public.guard_customer_credit_limit();

CREATE OR REPLACE FUNCTION public.sale_due_badges(_sales uuid[])
 RETURNS TABLE(sale_id uuid, due_amount numeric, overdue boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NOT public.customer_due_has_role(
       auth.uid(),
       ARRAY['super_admin', 'dealer_admin', 'owner', 'auditor',
             'accountant']) THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT s.id, public.customer_sale_due(s.id),
         (s.due_date IS NOT NULL
          AND s.due_date < (now() AT TIME ZONE 'Asia/Dhaka')::date
          AND public.customer_sale_due(s.id) > 0)
    FROM public.sales s
   WHERE s.id = ANY (coalesce(_sales, ARRAY[]::uuid[]))
     AND s.sale_type = 'customer_credit'
     AND s.status = 'completed'
     -- 0106: branch-scoped accountant/auditor sees own branch only.
     AND public.can_access_branch(auth.uid(), s.branch_id);
END $function$
;

CREATE OR REPLACE FUNCTION public.customer_credit_writeoffs(_branch uuid DEFAULT NULL::uuid)
 RETURNS TABLE(sale_id uuid, written_off numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NOT public.customer_due_has_role(
       auth.uid(), ARRAY['super_admin','dealer_admin','owner',
                         'auditor','accountant']) THEN
    RAISE EXCEPTION 'Not allowed' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT a.sale_id, sum(a.amount)::numeric
    FROM public.customer_collection_allocations a
    JOIN public.customer_collections c ON c.id = a.collection_id
   WHERE c.kind = 'write_off' AND c.status = 'active'
     AND (_branch IS NULL OR c.branch_id = _branch)
     AND public.can_access_branch(auth.uid(), c.branch_id)
   GROUP BY a.sale_id;
END $function$
;

-- 0106 (#16): audit-log gaps. One generic AFTER trigger for the
-- master-data tables that had no audit trail. Cost/salary/NID and
-- the telegram chat id are redacted from the payload.
CREATE OR REPLACE FUNCTION public.audit_row_change_0106()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public' AS $function$
DECLARE v_old jsonb; v_new jsonb;
BEGIN
  IF coalesce(current_setting('app.audit_suppress', true), '') = '1' THEN
    RETURN coalesce(NEW, OLD);
  END IF;
  v_old := CASE WHEN TG_OP IN ('UPDATE','DELETE')
                THEN to_jsonb(OLD) - 'purchase_price' - 'salary'
                     - 'base_salary' - 'nid'
                     - 'nightly_telegram_chat_id' END;
  v_new := CASE WHEN TG_OP IN ('INSERT','UPDATE')
                THEN to_jsonb(NEW) - 'purchase_price' - 'salary'
                     - 'base_salary' - 'nid'
                     - 'nightly_telegram_chat_id' END;
  IF TG_OP = 'UPDATE' AND v_old = v_new THEN RETURN NEW; END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(),
          TG_TABLE_NAME || '_' || lower(TG_OP) || '_0106',
          jsonb_build_object('table', TG_TABLE_NAME, 'op', TG_OP,
                             'id', coalesce(v_new->>'id', v_old->>'id'),
                             'old', v_old, 'new', v_new));
  RETURN coalesce(NEW, OLD);
END $function$;
REVOKE ALL ON FUNCTION public.audit_row_change_0106()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_audit_0106 ON public.app_settings;
CREATE TRIGGER trg_audit_0106 AFTER INSERT OR UPDATE OR DELETE
  ON public.app_settings FOR EACH ROW
  EXECUTE FUNCTION public.audit_row_change_0106();
DROP TRIGGER IF EXISTS trg_audit_0106 ON public.branches;
CREATE TRIGGER trg_audit_0106 AFTER INSERT OR DELETE
  ON public.branches FOR EACH ROW
  EXECUTE FUNCTION public.audit_row_change_0106();
DROP TRIGGER IF EXISTS trg_audit_0106 ON public.customers;
CREATE TRIGGER trg_audit_0106 AFTER INSERT OR UPDATE OR DELETE
  ON public.customers FOR EACH ROW
  EXECUTE FUNCTION public.audit_row_change_0106();
DROP TRIGGER IF EXISTS trg_audit_0106 ON public.products;
CREATE TRIGGER trg_audit_0106 AFTER INSERT OR UPDATE OR DELETE
  ON public.products FOR EACH ROW
  EXECUTE FUNCTION public.audit_row_change_0106();
DROP TRIGGER IF EXISTS trg_audit_0106 ON public.employees;
CREATE TRIGGER trg_audit_0106 AFTER INSERT OR UPDATE OR DELETE
  ON public.employees FOR EACH ROW
  EXECUTE FUNCTION public.audit_row_change_0106();
DROP TRIGGER IF EXISTS trg_audit_0106 ON public.finance_partners;
CREATE TRIGGER trg_audit_0106 AFTER INSERT OR UPDATE OR DELETE
  ON public.finance_partners FOR EACH ROW
  EXECUTE FUNCTION public.audit_row_change_0106();

CREATE OR REPLACE FUNCTION public.create_purchase_unplanned(_supplier uuid, _branch uuid, _invoice text, _items jsonb, _paid numeric, _method text, _note text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  p_id uuid;
  tot numeric := 0;
  e jsonb;
  it_id uuid;
  dup text;
  v_prod uuid;
  v_old public.inventory_items;
  v_old_purchase uuid;
BEGIN
  IF NOT public.can_write_hq(auth.uid())
     AND NOT public.can_approve_branch(auth.uid(), _branch)
     AND NOT public.can_staff_purchase(auth.uid(), _branch) THEN
    RAISE EXCEPTION 'Not allowed to purchase for this branch';
  END IF;
  IF jsonb_array_length(coalesce(_items, '[]'::jsonb)) = 0 THEN
    RAISE EXCEPTION 'No items';
  END IF;
  IF NOT public.can_write_hq(auth.uid()) AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements(_items) x
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.products p
      WHERE p.id = (x->>'product_id')::uuid
        AND (
          p.branch_id = _branch
          OR EXISTS (
            SELECT 1 FROM public.inventory_items i
            WHERE i.product_id = p.id AND i.branch_id = _branch
          )
          OR EXISTS (
            SELECT 1
            FROM public.transfer_items ti
            JOIN public.stock_transfers t ON t.id = ti.transfer_id
            JOIN public.inventory_items i ON i.id = ti.item_id
            WHERE i.product_id = p.id
              AND t.to_branch_id = _branch
              AND t.status = 'in_transit'
          )
        )
    )
  ) THEN
    RAISE EXCEPTION 'Product is not available for this branch';
  END IF;
  -- Only rows that are still live stock block a re-purchase. A 'returned'
  -- row is the same physical phone coming back, and so is a 'damaged' one
  -- (supplier replacement, or a repaired unit bought back in) — both are
  -- reused below. L-8: excluding 'damaged' from this check alone would
  -- not be enough; the imei UNIQUE constraint would still refuse the
  -- insert, which is why the reuse branch below covers it too.
  -- 0106: empty IMEI / negative cost / imei2 duplicates (in list
  -- and against stock imei+imei2) are refused before any insert.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(_items) x
              WHERE nullif(trim(coalesce(x->>'imei','')),'') IS NULL) THEN
    RAISE EXCEPTION 'Every purchased phone needs an IMEI';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(_items) x
              WHERE coalesce((x->>'cost')::numeric, -1) < 0) THEN
    RAISE EXCEPTION 'Purchase cost cannot be negative';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(_items) x
              WHERE nullif(trim(coalesce(x->>'imei2','')),'') IS NOT NULL
                AND trim(x->>'imei2') = trim(x->>'imei')) THEN
    RAISE EXCEPTION 'IMEI and IMEI2 cannot be the same';
  END IF;
  SELECT string_agg(i.imei, ', ') INTO dup
  FROM public.inventory_items i
  WHERE i.imei IN (SELECT x->>'imei' FROM jsonb_array_elements(_items) x)
    AND i.status NOT IN ('returned', 'damaged');
  IF dup IS NOT NULL THEN RAISE EXCEPTION 'IMEI already exists: %', dup; END IF;
  SELECT string_agg(v, ', ') INTO dup FROM (
    SELECT x->>'imei' AS v FROM jsonb_array_elements(_items) x
    UNION ALL
    SELECT nullif(trim(coalesce(x->>'imei2','')),'')
      FROM jsonb_array_elements(_items) x) incoming
   WHERE v IS NOT NULL AND EXISTS (
     SELECT 1 FROM public.inventory_items i
      WHERE i.status NOT IN ('returned','damaged')
        AND (i.imei2 = incoming.v
             OR (i.imei = incoming.v AND incoming.v NOT IN
                   (SELECT y->>'imei'
                      FROM jsonb_array_elements(_items) y))));
  IF dup IS NOT NULL THEN
    RAISE EXCEPTION 'IMEI/IMEI2 already exists: %', dup;
  END IF;
  IF (SELECT count(*) FROM jsonb_array_elements(_items))
     <> (SELECT count(DISTINCT x->>'imei') FROM jsonb_array_elements(_items) x) THEN
    RAISE EXCEPTION 'Duplicate IMEI in list';
  END IF;
  IF EXISTS (
    SELECT 1 FROM (
      SELECT v, count(*) AS n FROM (
        SELECT x->>'imei' AS v FROM jsonb_array_elements(_items) x
        UNION ALL
        SELECT nullif(trim(coalesce(x->>'imei2','')),'')
          FROM jsonb_array_elements(_items) x) allv
       WHERE v IS NOT NULL GROUP BY v) d WHERE d.n > 1) THEN
    RAISE EXCEPTION 'Duplicate IMEI/IMEI2 in list';
  END IF;
  SELECT coalesce(sum((x->>'cost')::numeric), 0)
  INTO tot
  FROM jsonb_array_elements(_items) x;
  IF coalesce(_paid, 0) < 0 OR _paid > tot THEN RAISE EXCEPTION 'Invalid paid amount'; END IF;

  -- 0106: due date from the supplier's credit days.
  INSERT INTO public.purchases(supplier_id, branch_id, supplier_invoice, total, paid, note, created_by, due_date)
  VALUES (_supplier, _branch, nullif(_invoice, ''), tot, coalesce(_paid, 0), _note, auth.uid(),
          CASE WHEN coalesce((SELECT credit_days FROM public.suppliers
                               WHERE id = _supplier), 0) > 0
               THEN (now() AT TIME ZONE 'Asia/Dhaka')::date
                    + (SELECT credit_days FROM public.suppliers
                        WHERE id = _supplier)
               END)
  RETURNING id INTO p_id;

  FOR e IN SELECT * FROM jsonb_array_elements(_items) LOOP
    v_prod := public.ensure_branch_product((e->>'product_id')::uuid, _branch);
    -- One row per IMEI: if a 'returned' or 'damaged' row already carries
    -- this IMEI, the phone is coming back — reuse the row instead of
    -- inserting a second one (the unique constraint would refuse it
    -- anyway). FOR UPDATE serialises two concurrent re-purchases of the
    -- same IMEI: the second sees the row as in_stock afterwards and falls
    -- through to the INSERT, which the unique constraint then refuses.
    SELECT * INTO v_old FROM public.inventory_items
     WHERE imei = e->>'imei' AND status IN ('returned', 'damaged') FOR UPDATE;
    IF v_old.id IS NOT NULL THEN
      SELECT pi.purchase_id INTO v_old_purchase
        FROM public.purchase_items pi
        JOIN public.purchases p ON p.id = pi.purchase_id
       WHERE pi.item_id = v_old.id
       ORDER BY p.created_at DESC, p.id DESC LIMIT 1;
      -- The movement trigger writes an 'adjustment' +1 row for a
      -- returned/damaged -> in_stock transition only when the caller says
      -- so through the context (0025); the supplier invoice is the
      -- document number on that movement row. (Without the context the
      -- trigger would write 'damage_restore' for a damaged row, which
      -- would mislabel a re-purchase as a repair.)
      PERFORM public.inventory_movement_context(
        'adjustment',
        'IMEI ' || (e->>'imei') || ' reused on re-purchase ' || p_id,
        nullif(_invoice, ''));
      UPDATE public.inventory_items
         SET product_id = v_prod,
             branch_id = _branch,
             imei2 = nullif(e->>'imei2', ''),
             purchase_price = (e->>'cost')::numeric,
             supplier = (SELECT name FROM public.suppliers WHERE id = _supplier),
             supplier_id = _supplier,
             received_on = (now() AT TIME ZONE 'Asia/Dhaka')::date,
             condition = coalesce(nullif(e->>'condition',''), 'new'),
             status = 'in_stock'
       WHERE id = v_old.id;
      it_id := v_old.id;
      INSERT INTO public.audit_logs (user_id, action, details)
      VALUES (auth.uid(), CASE WHEN v_old.status = 'damaged' THEN 'imei_damaged_reused' ELSE 'imei_returned_reused' END, jsonb_build_object(
        'imei', e->>'imei', 'item', v_old.id,
        'old_product', v_old.product_id, 'old_branch', v_old.branch_id,
        'old_status', v_old.status,
        'old_purchase', v_old_purchase,
        'purchase', p_id, 'product', v_prod, 'branch', _branch,
        'cost', (e->>'cost')::numeric));
    ELSE
      INSERT INTO public.inventory_items(product_id, branch_id, imei, imei2, purchase_price, supplier, supplier_id, received_on, condition)
      VALUES (
        v_prod,
        _branch,
        e->>'imei',
        nullif(e->>'imei2', ''),
        (e->>'cost')::numeric,
        (SELECT name FROM public.suppliers WHERE id = _supplier),
        _supplier,
        (now() AT TIME ZONE 'Asia/Dhaka')::date,
        coalesce(nullif(e->>'condition',''), 'new')
      )
      RETURNING id INTO it_id;
    END IF;
    INSERT INTO public.purchase_items(purchase_id, item_id, cost)
    VALUES (p_id, it_id, (e->>'cost')::numeric);
  END LOOP;

  IF coalesce(_paid, 0) > 0 THEN
    INSERT INTO public.purchase_payments(purchase_id, amount, method, created_by)
    VALUES (p_id, _paid, coalesce(_method, 'cash'), auth.uid());
    INSERT INTO public.transactions(branch_id, kind, category, amount, note, ref_id, created_by)
    VALUES (_branch, 'expense', 'Purchase payment', _paid, 'Supplier payment', p_id, auth.uid());
  END IF;
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (
    auth.uid(),
    'create_purchase',
    jsonb_build_object('purchase', p_id, 'total', tot, 'items', jsonb_array_length(_items))
  );
  RETURN p_id;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.app_add_stock_imeis(_branch_id uuid, _product_id uuid, _items jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_item jsonb;
  v_count integer := 0;
  v_imei text;
  v_imei2 text;
  v_cost numeric;
  v_inserted_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;
  IF _branch_id IS NULL OR _product_id IS NULL THEN
    RAISE EXCEPTION 'Branch and product are required';
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(_items, '[]'::jsonb))
  LOOP
    v_imei := NULLIF(trim(COALESCE(v_item->>'imei', '')), '');
    -- 0106: empty IMEI / negative cost / duplicate imei2 refused,
    -- not silently skipped or inserted.
    IF v_imei IS NULL THEN
      RAISE EXCEPTION 'Every phone needs an IMEI';
    END IF;
    v_imei2 := NULLIF(trim(COALESCE(v_item->>'imei2', '')), '');
    v_cost := COALESCE(NULLIF(v_item->>'purchase_price', '')::numeric, 0);
    IF v_cost < 0 THEN
      RAISE EXCEPTION 'Purchase cost cannot be negative';
    END IF;
    IF v_imei2 IS NOT NULL AND v_imei2 = v_imei THEN
      RAISE EXCEPTION 'IMEI and IMEI2 cannot be the same';
    END IF;
    IF EXISTS (SELECT 1 FROM public.inventory_items i
                WHERE i.imei IN (v_imei, v_imei2)
                   OR (i.imei2 IS NOT NULL
                       AND i.imei2 IN (v_imei, v_imei2))) THEN
      RAISE EXCEPTION 'IMEI/IMEI2 already exists: %', v_imei;
    END IF;

    INSERT INTO public.inventory_items (branch_id, product_id, imei, imei2, purchase_price, status)
    VALUES (_branch_id, _product_id, v_imei, v_imei2, v_cost, 'in_stock')
    RETURNING id INTO v_inserted_id;

    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.delete_supplier_entry(_entry uuid, _reason text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE e public.supplier_account_entries; v_old jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can delete supplier entries';
  END IF;
  IF coalesce(trim(_reason),'') = '' THEN
    RAISE EXCEPTION 'Reason is required';
  END IF;
  SELECT * INTO e FROM public.supplier_account_entries
   WHERE id = _entry FOR UPDATE;
  IF e.id IS NULL THEN RAISE EXCEPTION 'Entry not found'; END IF;
  v_old := to_jsonb(e);
  -- 0106: an opening entry with allocations against it cannot be
  -- deleted (allocations would dangle / payable would jump).
  IF e.kind = 'opening' AND EXISTS (
       SELECT 1 FROM public.supplier_entry_allocations
        WHERE entry_id = _entry) THEN
    RAISE EXCEPTION
      'This opening balance has payments allocated against it — reverse those first';
  END IF;
  PERFORM public.supplier_reverse_entry(_entry, false);
  DELETE FROM public.supplier_account_entries WHERE id = _entry;
  IF e.kind = 'opening' THEN
    UPDATE public.suppliers SET opening_payable = 0, updated_at = now()
     WHERE id = e.supplier_id;
  END IF;
  PERFORM public.audit_crud_edit('delete_supplier_entry', _entry, v_old,
    jsonb_build_object('deleted', true), _reason);
END $function$
;


-- 0106 (#17): transfer receive verifies in_transit + destination
-- permission; create/cancel get the same branch permission (they
-- were open to any signed-in user).
CREATE OR REPLACE FUNCTION public.receive_transfer(_transfer uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public' AS $function$
DECLARE v_to uuid; v_status text;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;
  SELECT to_branch_id, status INTO v_to, v_status
    FROM public.transfers WHERE id = _transfer FOR UPDATE;
  IF v_to IS NULL THEN RAISE EXCEPTION 'Transfer not found'; END IF;
  IF v_status <> 'in_transit' THEN
    RAISE EXCEPTION 'Only an in-transit transfer can be received (this one is %)', v_status;
  END IF;
  IF NOT (public.is_dealer_approver(auth.uid())
          OR public.can_operate_branch(auth.uid(), v_to)) THEN
    RAISE EXCEPTION 'Not allowed to receive stock into that branch'
      USING ERRCODE = '42501';
  END IF;
  UPDATE public.transfers
  SET status = 'received', received_by = auth.uid(), received_at = now()
  WHERE id = _transfer;
  UPDATE public.inventory_items ii
  SET status = 'in_stock', branch_id = v_to
  FROM public.transfer_items ti
  WHERE ti.transfer_id = _transfer AND ti.item_id = ii.id
    AND ii.status = 'in_transit';
END $function$;

CREATE OR REPLACE FUNCTION public.cancel_transfer(_transfer uuid, _reason text DEFAULT NULL::text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public' AS $function$
DECLARE v_from uuid; v_status text;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;
  SELECT from_branch_id, status INTO v_from, v_status
    FROM public.transfers WHERE id = _transfer FOR UPDATE;
  IF v_from IS NULL THEN RAISE EXCEPTION 'Transfer not found'; END IF;
  IF v_status <> 'in_transit' THEN
    RAISE EXCEPTION 'Only an in-transit transfer can be cancelled (this one is %)', v_status;
  END IF;
  IF NOT (public.is_dealer_approver(auth.uid())
          OR public.can_operate_branch(auth.uid(), v_from)) THEN
    RAISE EXCEPTION 'Not allowed to cancel this transfer'
      USING ERRCODE = '42501';
  END IF;
  UPDATE public.transfers
  SET status = 'cancelled', cancelled_by = auth.uid(), cancelled_at = now(), cancel_reason = _reason
  WHERE id = _transfer;
  UPDATE public.inventory_items ii
  SET status = 'in_stock'
  FROM public.transfer_items ti
  WHERE ti.transfer_id = _transfer AND ti.item_id = ii.id
    AND ii.status = 'in_transit';
END $function$;

CREATE OR REPLACE FUNCTION public.create_transfer(_from uuid, _to uuid, _item_ids uuid[], _note text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_id uuid;
  v_no text := 'TRF-' || to_char(now(), 'YYMMDD-HH24MISS');
  v_item_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;
  IF _from IS NULL OR _to IS NULL OR _from = _to THEN
    RAISE EXCEPTION 'Different source and destination branches are required';
  END IF;
  IF NOT (public.is_dealer_approver(auth.uid())
          OR public.can_operate_branch(auth.uid(), _from)) THEN
    RAISE EXCEPTION 'Not allowed to transfer stock from that branch'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public.inventory_items i
              WHERE i.id = ANY (coalesce(_item_ids, ARRAY[]::uuid[]))
                AND (i.branch_id <> _from OR i.status <> 'in_stock')) THEN
    RAISE EXCEPTION 'Some items are not in stock at the source branch';
  END IF;
  INSERT INTO public.transfers (transfer_no, from_branch_id, to_branch_id, status, note, created_by)
  VALUES (v_no, _from, _to, 'in_transit', _note, auth.uid())
  RETURNING id INTO v_id;

  FOREACH v_item_id IN ARRAY COALESCE(_item_ids, ARRAY[]::uuid[])
  LOOP
    INSERT INTO public.transfer_items (transfer_id, item_id) VALUES (v_id, v_item_id);
    UPDATE public.inventory_items SET status = 'in_transit' WHERE id = v_item_id;
  END LOOP;
  RETURN v_id;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.merge_products_360(_source_id uuid, _target_id uuid, _reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_src public.products%ROWTYPE;
  v_tgt public.products%ROWTYPE;
  r record;
  v_moved jsonb := '{}'::jsonb;
  v_n integer;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can merge products'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to merge products';
  END IF;
  IF _source_id IS NULL OR _target_id IS NULL OR _source_id = _target_id THEN
    RAISE EXCEPTION 'Source and target products must differ';
  END IF;
  SELECT * INTO v_src FROM public.products
   WHERE id = _source_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Source product not found'; END IF;
  SELECT * INTO v_tgt FROM public.products
   WHERE id = _target_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Target product not found'; END IF;
  IF v_src.kind <> v_tgt.kind THEN
    RAISE EXCEPTION 'Cannot merge a % product into a % product',
      v_src.kind, v_tgt.kind;
  END IF;

  UPDATE public.inventory_items SET product_id = _target_id
   WHERE product_id = _source_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('inventory_items', v_n);
  UPDATE public.inventory_movements SET product_id = _target_id
   WHERE product_id = _source_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('inventory_movements', v_n);
  UPDATE public.accessory_movements SET product_id = _target_id
   WHERE product_id = _source_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('accessory_movements', v_n);

  -- Accessory stock: sum quantities per branch, weighted avg cost.
  FOR r IN SELECT * FROM public.accessory_stock
            WHERE product_id = _source_id FOR UPDATE LOOP
    INSERT INTO public.accessory_stock
      (product_id, branch_id, qty_on_hand, qty_damaged, avg_cost)
    VALUES (_target_id, r.branch_id, r.qty_on_hand, r.qty_damaged,
            r.avg_cost)
    ON CONFLICT (product_id, branch_id) DO UPDATE SET
      avg_cost = CASE
        WHEN accessory_stock.qty_on_hand + EXCLUDED.qty_on_hand > 0
        THEN (accessory_stock.qty_on_hand * accessory_stock.avg_cost
              + EXCLUDED.qty_on_hand * EXCLUDED.avg_cost)
             / (accessory_stock.qty_on_hand + EXCLUDED.qty_on_hand)
        ELSE accessory_stock.avg_cost END,
      qty_on_hand = accessory_stock.qty_on_hand + EXCLUDED.qty_on_hand,
      qty_damaged = accessory_stock.qty_damaged + EXCLUDED.qty_damaged,
      updated_at = now();
  END LOOP;
  DELETE FROM public.accessory_stock WHERE product_id = _source_id;

  -- Purchase-order lines: unique per order+product, so sum on clash
  -- and repoint receipt lines at the surviving PO line.
  FOR r IN SELECT * FROM public.purchase_order_items
            WHERE product_id = _source_id FOR UPDATE LOOP
    DECLARE v_keep uuid;
    BEGIN
      SELECT id INTO v_keep FROM public.purchase_order_items
       WHERE purchase_order_id = r.purchase_order_id
         AND product_id = _target_id;
      IF v_keep IS NULL THEN
        UPDATE public.purchase_order_items
           SET product_id = _target_id WHERE id = r.id;
      ELSE
        UPDATE public.purchase_order_receipt_items
           SET purchase_order_item_id = v_keep
         WHERE purchase_order_item_id = r.id;
        UPDATE public.purchase_order_items SET
          ordered_qty = ordered_qty + r.ordered_qty,
          received_qty = received_qty + r.received_qty,
          received_cost_total =
            received_cost_total + r.received_cost_total
        WHERE id = v_keep;
        DELETE FROM public.purchase_order_items WHERE id = r.id;
      END IF;
    END;
  END LOOP;

  -- Stock-count lines: unique per count+product, sum on clash.
  FOR r IN SELECT * FROM public.stock_count_lines
            WHERE product_id = _source_id FOR UPDATE LOOP
    INSERT INTO public.stock_count_lines
      (count_id, product_id, system_qty, counted_qty, note)
    VALUES (r.count_id, _target_id, r.system_qty, r.counted_qty, r.note)
    ON CONFLICT (count_id, product_id) WHERE item_id IS NULL DO UPDATE SET
      system_qty = stock_count_lines.system_qty + EXCLUDED.system_qty,
      counted_qty = CASE
        WHEN stock_count_lines.counted_qty IS NULL
          THEN EXCLUDED.counted_qty
        WHEN EXCLUDED.counted_qty IS NULL
          THEN stock_count_lines.counted_qty
        ELSE stock_count_lines.counted_qty + EXCLUDED.counted_qty END,
      updated_at = now();
  END LOOP;
  DELETE FROM public.stock_count_lines WHERE product_id = _source_id;

  -- 0106: policy_master.product_id is ON DELETE SET NULL — merging
  -- silently widened a product policy to every product. Repoint.
  UPDATE public.policy_master SET product_id = _target_id
   WHERE product_id = _source_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('policy_master', v_n);

  DELETE FROM public.products WHERE id = _source_id;
  PERFORM public.audit_crud_edit(
    'merge_products_360', _target_id,
    (to_jsonb(v_src) - 'purchase_price')
      || jsonb_build_object('merged_into', _target_id),
    (to_jsonb(v_tgt) - 'purchase_price')
      || jsonb_build_object('moved', v_moved),
    trim(_reason));
  RETURN _target_id;
END $function$
;
