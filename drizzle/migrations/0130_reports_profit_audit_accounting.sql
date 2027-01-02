-- 0130 reports/profit audit — accounting corrections.
--
-- 0123 replaced acct_subledger_totals with the 0106 body + SIM/spare,
-- silently dropping the wrappers added by 0108 (down-payment due in
-- customer receivable), 0109 (retailer write-off expense), 0112
-- (internal-transfer elimination), 0116/0117/0118 (claim / sales
-- order / SR field info keys) and 0119 (bank-recon keys). 0127 then
-- wrapped that 0123 body. This migration wraps the CURRENT function
-- once (rename-once, idempotent) and re-applies every dropped
-- adjustment exactly once, plus:
--   * partner_receivable capped per sale at total - paid
--     (returned sale = 0), shared across cases on the same sale;
--   * supplier balance: opening payable counted once — the cleared
--     kind='opening' entry is excluded from the unallocated-entry
--     subtraction and payments allocated to opening are subtracted;
--   * button-phone (quantity phone) COGS/stock reclassified from
--     accessory to phone COGS/inventory (totals unchanged).
-- SIM/spare keys from 0123 and SR custody keys from 0127 ride
-- through the inner function untouched.
-- Historical balance sheet: partner receivable capped per sale at
-- the sale total (paid-as-of is not reconstructable), returned by
-- as-of = 0, button-phone COGS/stock reclassified the same way.
-- The 0108 down-payment wrapper on the balance sheet is preserved
-- inside the renamed inner function.

DO $$
BEGIN
  IF to_regprocedure(
       'public.acct_subledger_totals_0130_inner(date,date,uuid)')
     IS NULL THEN
    ALTER FUNCTION public.acct_subledger_totals(date, date, uuid)
      RENAME TO acct_subledger_totals_0130_inner;
  END IF;
  IF to_regprocedure(
       'public.acct_balance_sheet_as_of_0130_inner(date,uuid)')
     IS NULL THEN
    ALTER FUNCTION public.acct_balance_sheet_as_of(date, uuid)
      RENAME TO acct_balance_sheet_as_of_0130_inner;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.acct_subledger_totals_0130_inner(
  date, date, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.acct_balance_sheet_as_of_0130_inner(
  date, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.acct_subledger_totals(
  _from date, _to date, _branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v jsonb;
  v_from date := coalesce(_from, '2000-01-01'::date);
  v_to date := coalesce(_to,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
  v_due numeric;
  v_partner numeric;
  v_supplier_payable numeric;
  v_supplier_advance numeric;
  v_button_cogs numeric;
  v_button_stock numeric;
  v_writeoff numeric;
  v_income_adj numeric;
  v_expense_adj numeric;
  v_categories jsonb;
  v_receivable numeric;
  v_payable numeric;
  v_gross numeric;
  v_pending numeric;
  v_in_transit numeric;
BEGIN
  v := public.acct_subledger_totals_0130_inner(_from, _to, _branch);

  -- 0108 restored: down-payment due is customer receivable once.
  -- customer_credit sales are already in the base total via
  -- customer_sale_due, so they are excluded here (no double count).
  SELECT coalesce(sum(public.customer_sale_due(s.id)), 0) INTO v_due
    FROM public.sales s
    JOIN public.customer_due_obligations o ON o.sale_id = s.id
   WHERE s.status = 'completed'
     AND s.sale_type <> 'customer_credit'
     AND (_branch IS NULL OR s.branch_id = _branch);

  -- Partner receivable capped per sale at total - paid, shared
  -- across pending cases; returned sale owes nothing. Cases with
  -- no linked sale keep their amount (legacy).
  SELECT coalesce(sum(capped), 0) INTO v_partner
    FROM (
      SELECT CASE
               WHEN f.sale_id IS NULL THEN sum(f.amount)
               WHEN s.status = 'returned' THEN 0
               ELSE least(sum(f.amount),
                          greatest(s.total - s.paid, 0))
             END AS capped
        FROM public.finance_cases f
        LEFT JOIN public.sales s ON s.id = f.sale_id
       WHERE f.status = 'pending'
         AND (_branch IS NULL OR f.branch_id = _branch)
       GROUP BY f.sale_id, s.status, s.total, s.paid
    ) g;

  -- Supplier balance recomputed: opening counted once.
  -- balance = opening_payable
  --           - payments allocated to opening
  --           + purchase dues (total - returned - paid)
  --           - unallocated cleared NON-opening entries.
  WITH bal AS (
    SELECT s.opening_payable
      - coalesce((SELECT sum(a.amount)
                    FROM public.supplier_entry_allocations a
                    JOIN public.supplier_account_entries e
                      ON e.id = a.entry_id
                   WHERE e.supplier_id = s.id
                     AND a.allocation_type = 'opening'
                     AND e.status = 'cleared'
                     AND (_branch IS NULL OR e.branch_id = _branch
                          OR e.branch_id IS NULL)), 0)
      + coalesce((SELECT sum(p.total - p.returned - p.paid)
                    FROM public.purchases p
                   WHERE p.supplier_id = s.id
                     AND (_branch IS NULL OR p.branch_id = _branch)), 0)
      - coalesce((SELECT sum(e.amount
                        - coalesce((SELECT sum(a.amount)
                                      FROM public.supplier_entry_allocations a
                                     WHERE a.entry_id = e.id), 0))
                    FROM public.supplier_account_entries e
                   WHERE e.supplier_id = s.id
                     AND e.status = 'cleared'
                     AND e.kind <> 'opening'
                     AND (_branch IS NULL OR e.branch_id = _branch
                          OR e.branch_id IS NULL)), 0)
      AS balance
      FROM public.suppliers s
     WHERE _branch IS NULL OR s.branch_id = _branch
        OR s.branch_id IS NULL
  )
  SELECT coalesce(sum(greatest(balance, 0)), 0),
         coalesce(sum(greatest(-balance, 0)), 0)
    INTO v_supplier_payable, v_supplier_advance
    FROM bal;

  -- Button-phone classification: quantity phone COGS/stock move
  -- from accessory to phone. Revenue already sits in
  -- sales_revenue (category 'Sales'), never in accessory_revenue.
  SELECT coalesce(sum(-m.qty_delta * coalesce(m.unit_cost, 0)), 0)
    INTO v_button_cogs
    FROM public.accessory_movements m
    JOIN public.products p ON p.id = m.product_id
   WHERE m.movement_type = 'sale'
     AND m.reversed_by IS NULL
     AND p.kind = 'phone'
     AND (_branch IS NULL OR m.branch_id = _branch)
     AND coalesce(m.moved_on,
           (m.created_at AT TIME ZONE 'Asia/Dhaka')::date)
         BETWEEN v_from AND v_to;
  SELECT coalesce(sum(st.qty_on_hand * st.avg_cost), 0)
    INTO v_button_stock
    FROM public.accessory_stock st
    JOIN public.products p ON p.id = st.product_id
   WHERE p.kind = 'phone'
     AND (_branch IS NULL OR st.branch_id = _branch);

  v := v || jsonb_build_object(
    'down_payment_due_receivable', v_due,
    'customer_receivable',
      coalesce((v->>'customer_receivable')::numeric, 0) + v_due,
    'customer_credit_receivable',
      coalesce((v->>'customer_credit_receivable')::numeric, 0) + v_due,
    'partner_receivable', v_partner,
    'supplier_payable', v_supplier_payable,
    'supplier_advance', v_supplier_advance,
    'button_phone_cogs', v_button_cogs,
    'cogs', coalesce((v->>'cogs')::numeric, 0) + v_button_cogs,
    'accessory_cogs',
      coalesce((v->>'accessory_cogs')::numeric, 0) - v_button_cogs,
    'button_phone_inventory_cost', v_button_stock,
    'inventory_cost',
      coalesce((v->>'inventory_cost')::numeric, 0) + v_button_stock,
    'accessory_cost',
      coalesce((v->>'accessory_cost')::numeric, 0) - v_button_stock);

  -- 0109 restored: retailer write-off expense in period.
  SELECT coalesce(sum(amount)
           FILTER (WHERE written_off_on BETWEEN v_from AND v_to), 0)
         - coalesce(sum(amount)
           FILTER (WHERE voided_on BETWEEN v_from AND v_to), 0)
    INTO v_writeoff
    FROM public.retailer_write_offs
   WHERE _branch IS NULL OR branch_id = _branch
      OR branch_id IS NULL;
  IF coalesce(v_writeoff, 0) <> 0 THEN
    SELECT coalesce(jsonb_agg(
             jsonb_build_object('category', category,
                                'total', total)
             ORDER BY total DESC), '[]'::jsonb)
      INTO v_categories
      FROM (SELECT category, sum(total) AS total
              FROM (SELECT (x->>'category') AS category,
                           (x->>'total')::numeric AS total
                      FROM jsonb_array_elements(
                             coalesce(v->'expenses_by_category',
                                      '[]'::jsonb)) x
                    UNION ALL
                    SELECT 'Retailer due write-off', v_writeoff) u
             GROUP BY category
            HAVING sum(total) <> 0) g;
    v := v || jsonb_build_object(
      'expenses_by_category', v_categories,
      'expenses_total',
        coalesce((v->>'expenses_total')::numeric, 0) + v_writeoff);
  END IF;
  v := v || jsonb_build_object(
    'retailer_writeoff_expense', coalesce(v_writeoff, 0));

  -- 0112 restored: internal-transfer elimination.
  SELECT coalesce(sum(amount), 0) INTO v_income_adj
    FROM public.transactions
   WHERE kind = 'income'
     AND category IN ('Internal transfer settlement',
                      'Internal transfer receipt')
     AND (_branch IS NULL OR branch_id = _branch)
     AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
         BETWEEN v_from AND v_to;
  SELECT coalesce(sum(amount), 0) INTO v_expense_adj
    FROM public.transactions
   WHERE kind = 'expense'
     AND category IN ('Internal transfer settlement',
                      'Internal transfer receipt')
     AND (_branch IS NULL OR branch_id = _branch)
     AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
         BETWEEN v_from AND v_to;
  IF v_income_adj <> 0 THEN
    v := v || jsonb_build_object('other_income',
      coalesce((v->>'other_income')::numeric, 0) - v_income_adj);
  END IF;
  IF v_expense_adj <> 0 THEN
    SELECT coalesce(jsonb_agg(
             jsonb_build_object('category', category,
                                'total', total)
             ORDER BY total DESC), '[]'::jsonb)
      INTO v_categories
      FROM (SELECT category, sum(total) AS total
              FROM (SELECT (x->>'category') AS category,
                           (x->>'total')::numeric AS total
                      FROM jsonb_array_elements(
                             coalesce(v->'expenses_by_category',
                                      '[]'::jsonb)) x
                     WHERE (x->>'category') NOT IN
                       ('Internal transfer settlement',
                        'Internal transfer receipt')) u
             GROUP BY category HAVING sum(total) <> 0) g;
    v := v || jsonb_build_object(
      'expenses_by_category', v_categories,
      'expenses_total',
        coalesce((v->>'expenses_total')::numeric, 0) - v_expense_adj);
  END IF;
  IF _branch IS NULL THEN
    v := v || jsonb_build_object(
      'cash_in_period',
        coalesce((v->>'cash_in_period')::numeric, 0) - v_income_adj,
      'cash_out_period',
        coalesce((v->>'cash_out_period')::numeric, 0) - v_expense_adj);
  END IF;

  WITH ob AS (
    SELECT o.creditor_branch_id, o.debtor_branch_id,
           o.amount
             - public.internal_transfer_obligation_paid(o.id, v_to)
             AS outstanding
      FROM public.internal_transfer_obligations o
     WHERE o.entry_date IS NOT NULL AND o.entry_date <= v_to
       AND (o.status = 'open'
            OR (o.status IN ('reversed','void')
                AND o.reversed_on > v_to))
  ), adv AS (
    SELECT s.creditor_branch_id, s.debtor_branch_id,
           s.amount - coalesce((
             SELECT sum(a.amount)
               FROM public.internal_transfer_allocations a
               JOIN public.internal_transfer_obligations o2
                 ON o2.id = a.obligation_id
              WHERE a.settlement_id = s.id
                AND o2.entry_date <= v_to), 0) AS advance
      FROM public.internal_transfer_settlements s
     WHERE s.cleared_on IS NOT NULL AND s.cleared_on <= v_to
       AND s.status IN ('cleared','void')
       AND (s.voided_on IS NULL OR s.voided_on > v_to)
  )
  SELECT
    coalesce((SELECT sum(outstanding) FROM ob
               WHERE _branch IS NOT NULL
                 AND creditor_branch_id = _branch), 0)
      + coalesce((SELECT sum(advance) FROM adv
                   WHERE _branch IS NOT NULL
                     AND debtor_branch_id = _branch), 0),
    coalesce((SELECT sum(outstanding) FROM ob
               WHERE _branch IS NOT NULL
                 AND debtor_branch_id = _branch), 0)
      + coalesce((SELECT sum(advance) FROM adv
                   WHERE _branch IS NOT NULL
                     AND creditor_branch_id = _branch), 0),
    coalesce((SELECT sum(outstanding) FROM ob), 0)
      + coalesce((SELECT sum(advance) FROM adv), 0)
  INTO v_receivable, v_payable, v_gross;

  SELECT coalesce(sum(a.amount), 0) INTO v_pending
    FROM public.internal_transfer_allocations a
    JOIN public.internal_transfer_settlements s
      ON s.id = a.settlement_id
    JOIN public.internal_transfer_obligations o
      ON o.id = a.obligation_id
   WHERE s.status = 'pending'
     AND (_branch IS NULL OR o.creditor_branch_id = _branch
          OR o.debtor_branch_id = _branch);
  SELECT coalesce(sum(amount), 0) INTO v_in_transit
    FROM public.internal_transfer_obligations
   WHERE status = 'in_transit'
     AND (_branch IS NULL OR creditor_branch_id = _branch
          OR debtor_branch_id = _branch);

  v := v || jsonb_build_object(
    'internal_receivable', v_receivable,
    'internal_payable', v_payable,
    'internal_receivable_gross', v_gross,
    'internal_payable_gross', v_gross,
    'internal_eliminated',
      CASE WHEN _branch IS NULL THEN v_gross ELSE 0 END,
    'internal_pending_cheque', v_pending,
    'internal_in_transit_value', v_in_transit);

  -- 0116 + 0117 + 0118 + 0119 restored: information keys.
  RETURN v || jsonb_build_object(
    'claim_open_count', (SELECT count(*) FROM public.device_claims c
      WHERE public.claim_is_open(c.status)
        AND c.received_on <= v_to
        AND (_branch IS NULL OR c.branch_id = _branch)),
    'claim_open_value', (SELECT coalesce(
        sum(coalesce(c.decision_amount, c.purchase_cost,
                     c.sale_price, 0)), 0)
      FROM public.device_claims c
      WHERE public.claim_is_open(c.status)
        AND c.received_on <= v_to
        AND (_branch IS NULL OR c.branch_id = _branch)),
    'claim_refunds_period', (SELECT coalesce(sum(t.amount), 0)
      FROM public.transactions t
      WHERE t.kind = 'expense'
        AND t.category = 'DOA / warranty claim refund'
        AND (_branch IS NULL OR t.branch_id = _branch)
        AND (t.created_at AT TIME ZONE 'Asia/Dhaka')::date
            BETWEEN v_from AND v_to),
    'sales_order_open_count', (SELECT count(*)
      FROM public.sales_orders o
     WHERE public.so_is_open(o.status)
       AND o.order_date <= v_to
       AND (_branch IS NULL OR o.branch_id = _branch)),
    'sales_order_open_value', (SELECT coalesce(
        sum(public.so_remaining_value(o.id)), 0)
      FROM public.sales_orders o
     WHERE public.so_is_open(o.status)
       AND o.order_date <= v_to
       AND (_branch IS NULL OR o.branch_id = _branch)),
    'sales_order_reserved_imeis', (SELECT count(*)
      FROM public.sales_order_allocations al
      JOIN public.sales_orders o ON o.id = al.order_id
     WHERE al.status = 'reserved'
       AND (_branch IS NULL OR o.branch_id = _branch)),
    'sr_visits_completed_period', (SELECT count(*)
      FROM public.sr_visits vv
     WHERE vv.status = 'completed'
       AND vv.visit_date BETWEEN
           coalesce(_from, date_trunc('month', v_to)::date) AND v_to),
    'sr_workdays_period', (SELECT count(*)
      FROM public.sr_workdays w
     WHERE w.work_date BETWEEN
           coalesce(_from, date_trunc('month', v_to)::date) AND v_to),
    'sr_active_routes', (SELECT count(*)
      FROM public.sr_routes r WHERE r.active),
    'bank_statement_lines_period', (SELECT count(*)
      FROM public.bank_statement_lines l
     WHERE l.txn_date BETWEEN
           coalesce(_from, date_trunc('month', v_to)::date) AND v_to),
    'bank_recon_unmatched_lines', (SELECT count(*)
      FROM public.bank_statement_lines l
     WHERE l.status IN ('unmatched', 'partial')),
    'bank_recon_matched_amount_period',
      (SELECT coalesce(sum(m.amount), 0)
         FROM public.bank_recon_matches m
         JOIN public.bank_statement_lines l ON l.id = m.line_id
        WHERE l.txn_date BETWEEN
              coalesce(_from, date_trunc('month', v_to)::date)
              AND v_to));
END $$;
REVOKE ALL ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.acct_balance_sheet_as_of(
  _as_of date, _branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v jsonb;
  v_asof date := coalesce(_as_of,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
  v_partner numeric;
  v_button_cogs numeric;
  v_button_stock numeric;
BEGIN
  v := public.acct_balance_sheet_as_of_0130_inner(_as_of, _branch);

  -- Partner receivable as-of, capped per sale at the sale total
  -- (paid-as-of cannot be reconstructed); a sale returned by the
  -- as-of date owes nothing. Cancelled cases never count.
  SELECT coalesce(sum(capped), 0) INTO v_partner
    FROM (
      SELECT CASE
               WHEN f.sale_id IS NULL THEN sum(f.amount)
               WHEN s.status = 'returned'
                    AND (s.returned_at IS NULL
                         OR (s.returned_at
                               AT TIME ZONE 'Asia/Dhaka')::date
                            <= v_asof) THEN 0
               ELSE least(sum(f.amount), greatest(s.total, 0))
             END AS capped
        FROM public.finance_cases f
        LEFT JOIN public.sales s ON s.id = f.sale_id
       WHERE (f.created_at AT TIME ZONE 'Asia/Dhaka')::date <= v_asof
         AND (_branch IS NULL OR f.branch_id = _branch)
         AND (f.status = 'pending'
              OR (f.status = 'settled' AND f.settled_at IS NOT NULL
                  AND (f.settled_at
                         AT TIME ZONE 'Asia/Dhaka')::date > v_asof))
       GROUP BY f.sale_id, s.status, s.returned_at, s.total
    ) g;

  SELECT coalesce(sum(-m.qty_delta * coalesce(m.unit_cost, 0)), 0)
    INTO v_button_cogs
    FROM public.accessory_movements m
    JOIN public.products p ON p.id = m.product_id
   WHERE m.movement_type = 'sale'
     AND m.reversed_by IS NULL
     AND p.kind = 'phone'
     AND (_branch IS NULL OR m.branch_id = _branch)
     AND coalesce(m.moved_on,
           (m.created_at AT TIME ZONE 'Asia/Dhaka')::date) <= v_asof;
  SELECT coalesce(sum(m.qty_delta * coalesce(m.unit_cost,
           (SELECT st.avg_cost FROM public.accessory_stock st
             WHERE st.product_id = m.product_id
               AND st.branch_id = m.branch_id), 0)), 0)
    INTO v_button_stock
    FROM public.accessory_movements m
    JOIN public.products p ON p.id = m.product_id
   WHERE p.kind = 'phone'
     AND (_branch IS NULL OR m.branch_id = _branch)
     AND coalesce(m.moved_on,
           (m.created_at AT TIME ZONE 'Asia/Dhaka')::date) <= v_asof;

  RETURN v || jsonb_build_object(
    'partner_receivable', v_partner,
    'button_phone_cogs', v_button_cogs,
    'cogs', coalesce((v->>'cogs')::numeric, 0) + v_button_cogs,
    'button_phone_inventory_cost', greatest(v_button_stock, 0),
    'inventory_cost',
      coalesce((v->>'inventory_cost')::numeric, 0)
        + greatest(v_button_stock, 0),
    'accessory_cost',
      greatest(coalesce((v->>'accessory_cost')::numeric, 0)
        - greatest(v_button_stock, 0), 0));
END $$;
REVOKE ALL ON FUNCTION public.acct_balance_sheet_as_of(date, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acct_balance_sheet_as_of(date, uuid)
  TO authenticated;
