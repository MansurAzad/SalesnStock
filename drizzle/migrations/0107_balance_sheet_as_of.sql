-- 0107: Historical (as-of date) Balance Sheet (2026-12-24).
-- Additive only: ONE new read-only RPC. No existing table, function,
-- page or behaviour is changed; the current-snapshot reports and the
-- Accounts/Daily Cash page are untouched.
--
-- acct_balance_sheet_as_of(_as_of, _branch) returns the same JSON
-- shape as acct_subledger_totals (so the existing report builder can
-- reuse it) but every balance-sheet sub-ledger is reconstructed from
-- dated rows up to _as_of instead of today's snapshot:
--   * cash/bank/MFS/other, other income, expenses: cash-book rows
--     dated <= _as_of (via acct_subledger_totals, already dated);
--   * sales revenue / COGS: sales dated <= _as_of, excluding sales
--     returned on/before _as_of (a later return still counts then);
--   * phone stock: received <= _as_of and not sold on/before _as_of
--     (a sale returned on/before _as_of puts the phone back);
--     branch follows stock transfers (received date switches branch);
--   * accessory stock: dated movements <= _as_of at movement cost;
--   * customer kisti receivable: scheduled installments of plans
--     created <= _as_of minus 'Installment' cash-book payments
--     dated <= _as_of;
--   * customer credit due: credit sales <= _as_of minus the paid
--     amount at sale, collections/write-offs effective <= _as_of
--     (cheques count from their cleared date);
--   * finance partner receivable: cases created <= _as_of and not
--     settled on/before _as_of;
--   * retailer receivable: retailer ledger entries dated <= _as_of;
--   * supplier payable/advance: opening + purchases <= _as_of
--     minus legacy purchase payments and cleared supplier entries
--     dated <= _as_of;
--   * policy brand receivable / policy payable: accruals with
--     sale_date <= _as_of minus settlements dated <= _as_of.
-- Capital/drawings, fixed assets/depreciation, loans, journal and
-- chart balances are already dated and applied client-side.
--
-- Items with no reliable date are NOT hidden: the result carries a
-- `warnings` array ({code, count, amount}) naming every
-- approximation (undated openings, current purchase price used for
-- historical stock cost, returns/cancellations/reversals whose date
-- was never recorded, deleted/edited history, ...). The UI shows
-- them next to the statement.
--
-- Permissions match the accounting page: view = owner / super_admin
-- / accountant / auditor (acct_assert_view), plus branch scoping —
-- all-branches needs HQ (is_hq), one branch needs
-- can_access_branch. Safe to run twice (CREATE OR REPLACE only).

CREATE OR REPLACE FUNCTION public.acct_balance_sheet_as_of(
  _as_of date, _branch uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_asof date := coalesce(_as_of,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
  v_base jsonb;
  v jsonb;
BEGIN
  PERFORM public.acct_assert_view();
  IF _branch IS NULL THEN
    IF NOT public.is_hq(auth.uid()) THEN
      RAISE EXCEPTION
        'All-branches balance sheet is limited to HQ accounting viewers';
    END IF;
  ELSIF NOT public.can_access_branch(auth.uid(), _branch) THEN
    RAISE EXCEPTION 'You cannot view the balance sheet for this branch';
  END IF;

  -- Dated flows + cash/bank/MFS nets up to the date.
  v_base := public.acct_subledger_totals(
    '2000-01-01'::date, v_asof, _branch);

  WITH inv AS (
    SELECT i.purchase_price,
           (i.received_on IS NULL) AS no_received_date
      FROM public.inventory_items i
     WHERE coalesce(i.received_on,
             (i.created_at AT TIME ZONE 'Asia/Dhaka')::date) <= v_asof
       -- not sold on/before the date (returned by then = back)
       AND NOT EXISTS (
         SELECT 1 FROM public.sale_items si
           JOIN public.sales s ON s.id = si.sale_id
          WHERE si.item_id = i.id
            AND (s.created_at AT TIME ZONE 'Asia/Dhaka')::date <= v_asof
            AND NOT (s.status = 'returned'
                     AND s.returned_at IS NOT NULL
                     AND (s.returned_at AT TIME ZONE 'Asia/Dhaka')::date
                         <= v_asof))
       AND (_branch IS NULL OR coalesce(
             (SELECT t.to_branch_id
                FROM public.stock_transfers t
                JOIN public.transfer_items ti ON ti.transfer_id = t.id
               WHERE ti.item_id = i.id
                 AND t.status <> 'cancelled'
                 AND coalesce(
                       (t.received_at AT TIME ZONE 'Asia/Dhaka')::date,
                       '9999-12-31'::date) <= v_asof
               ORDER BY t.received_at DESC LIMIT 1),
             (SELECT t.from_branch_id
                FROM public.stock_transfers t
                JOIN public.transfer_items ti ON ti.transfer_id = t.id
               WHERE ti.item_id = i.id
                 AND t.status <> 'cancelled'
                 AND coalesce(
                       (t.received_at AT TIME ZONE 'Asia/Dhaka')::date,
                       '9999-12-31'::date) > v_asof
               ORDER BY coalesce(t.received_at, t.created_at) ASC
               LIMIT 1),
             i.branch_id) = _branch)
  ), accessory AS (
    SELECT coalesce(sum(m.qty_delta * coalesce(m.unit_cost,
             (SELECT st.avg_cost FROM public.accessory_stock st
               WHERE st.product_id = m.product_id
                 AND st.branch_id = m.branch_id), 0)), 0) AS value,
           count(*) FILTER (WHERE m.unit_cost IS NULL) AS estimated
      FROM public.accessory_movements m
     WHERE coalesce(m.moved_on,
             (m.created_at AT TIME ZONE 'Asia/Dhaka')::date) <= v_asof
       AND (_branch IS NULL OR m.branch_id = _branch)
  ), kisti AS (
    SELECT coalesce(sum(greatest(sched.amount - paid.amount, 0)), 0)
             AS receivable,
           count(*) FILTER (
             WHERE abs(coalesce(paid_all.amount, 0)
                       - coalesce(paid_now.amount, 0)) > 0.01)
             AS history_mismatch,
           coalesce(sum(cancelled.n), 0) AS cancelled_kisti
      FROM public.installment_plans p
      LEFT JOIN public.sales s ON s.id = p.sale_id
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(i.amount), 0) AS amount
          FROM public.installments i
         WHERE i.plan_id = p.id AND i.cancelled = false) sched
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(t.amount), 0) AS amount
          FROM public.transactions t
         WHERE t.category = 'Installment' AND t.ref_id = p.id
           AND (t.created_at AT TIME ZONE 'Asia/Dhaka')::date
               <= v_asof) paid
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(t.amount), 0) AS amount
          FROM public.transactions t
         WHERE t.category = 'Installment' AND t.ref_id = p.id) paid_all
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(i.paid_amount), 0) AS amount
          FROM public.installments i
         WHERE i.plan_id = p.id AND i.cancelled = false) paid_now
      CROSS JOIN LATERAL (
        SELECT count(*) AS n FROM public.installments i
         WHERE i.plan_id = p.id AND i.cancelled = true) cancelled
     WHERE (p.created_at AT TIME ZONE 'Asia/Dhaka')::date <= v_asof
       AND (_branch IS NULL OR p.branch_id = _branch)
       AND NOT (s.status = 'returned' AND s.returned_at IS NOT NULL
                AND (s.returned_at AT TIME ZONE 'Asia/Dhaka')::date
                    <= v_asof)
  ), credit AS (
    SELECT coalesce(sum(greatest(
             s.total
             - (s.paid - coalesce(applied_all.amount, 0))
             - coalesce(applied_asof.amount, 0)
             - coalesce(writeoff_asof.amount, 0), 0)), 0) AS receivable
      FROM public.sales s
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(a.amount), 0) AS amount
          FROM public.customer_collection_allocations a
          JOIN public.customer_collections c ON c.id = a.collection_id
         WHERE a.sale_id = s.id AND c.kind = 'collection'
           AND c.status = 'active'
           AND c.cheque_status NOT IN ('pending', 'bounced')) applied_all
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(a.amount), 0) AS amount
          FROM public.customer_collection_allocations a
          JOIN public.customer_collections c ON c.id = a.collection_id
         WHERE a.sale_id = s.id AND c.kind = 'collection'
           AND c.status = 'active'
           AND c.cheque_status NOT IN ('pending', 'bounced')
           AND coalesce(c.cleared_on, c.collected_on) <= v_asof)
           applied_asof
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(a.amount), 0) AS amount
          FROM public.customer_collection_allocations a
          JOIN public.customer_collections c ON c.id = a.collection_id
         WHERE a.sale_id = s.id AND c.kind = 'write_off'
           AND c.status = 'active'
           AND c.collected_on <= v_asof) writeoff_asof
     WHERE s.sale_type = 'customer_credit'
       AND (s.created_at AT TIME ZONE 'Asia/Dhaka')::date <= v_asof
       AND (_branch IS NULL OR s.branch_id = _branch)
       AND NOT (s.status = 'returned'
                AND (s.returned_at IS NULL
                     OR (s.returned_at AT TIME ZONE 'Asia/Dhaka')::date
                        <= v_asof))
  ), partner AS (
    SELECT coalesce(sum(f.amount), 0) AS receivable,
           count(*) FILTER (WHERE f.status = 'cancelled') AS cancelled
      FROM public.finance_cases f
     WHERE (f.created_at AT TIME ZONE 'Asia/Dhaka')::date <= v_asof
       AND (_branch IS NULL OR f.branch_id = _branch)
       AND (f.status = 'pending'
            OR (f.status = 'settled' AND f.settled_at IS NOT NULL
                AND (f.settled_at AT TIME ZONE 'Asia/Dhaka')::date
                    > v_asof)
            OR f.status = 'cancelled')
  ), retailer AS (
    SELECT coalesce(sum(r.debit - r.credit), 0) AS receivable
      FROM public.retailer_ledger r
     WHERE r.entry_date <= v_asof
       AND (_branch IS NULL OR r.branch_id = _branch
            OR r.branch_id IS NULL)
  ), supplier_bal AS (
    SELECT
      (CASE WHEN opening.entry_date IS NULL
                 OR opening.entry_date <= v_asof
            THEN coalesce(opening.amount, s.opening_payable)
            ELSE 0 END)
      + coalesce((SELECT sum(p.total - p.returned)
                    FROM public.purchases p
                   WHERE p.supplier_id = s.id
                     AND (p.created_at AT TIME ZONE 'Asia/Dhaka')::date
                         <= v_asof
                     AND (_branch IS NULL OR p.branch_id = _branch)), 0)
      - coalesce((SELECT sum(pp.amount)
                    FROM public.purchase_payments pp
                    JOIN public.purchases p ON p.id = pp.purchase_id
                   WHERE p.supplier_id = s.id
                     AND pp.supplier_entry_id IS NULL
                     AND (pp.created_at AT TIME ZONE 'Asia/Dhaka')::date
                         <= v_asof
                     AND (_branch IS NULL OR p.branch_id = _branch)), 0)
      - coalesce((SELECT sum(e.amount)
                    FROM public.supplier_account_entries e
                   WHERE e.supplier_id = s.id
                     AND e.kind <> 'opening' AND e.status = 'cleared'
                     AND e.entry_date <= v_asof
                     AND (_branch IS NULL OR e.branch_id = _branch
                          OR e.branch_id IS NULL)), 0)
      AS balance,
      (opening.id IS NULL AND s.opening_payable > 0) AS opening_undated,
      CASE WHEN opening.id IS NULL THEN s.opening_payable ELSE 0 END
        AS opening_undated_amount
      FROM public.suppliers s
      LEFT JOIN public.supplier_account_entries opening
        ON opening.supplier_id = s.id AND opening.kind = 'opening'
     WHERE _branch IS NULL OR s.branch_id = _branch
        OR s.branch_id IS NULL
  ), policy AS (
    SELECT
      coalesce(sum(greatest(a.amount
                     - coalesce(receipts.amount, 0), 0))
               FILTER (WHERE a.funder = 'brand'
                         AND a.sr_route <> 'direct_brand'
                         AND a.status NOT IN ('reversed', 'rejected')), 0)
        AS brand_receivable,
      coalesce(sum(greatest(a.amount
                     - coalesce(payouts.amount, 0), 0))
               FILTER (WHERE a.beneficiary IN ('sr', 'salesman',
                                               'retailer')
                         AND a.sr_route <> 'direct_brand'
                         AND a.status NOT IN ('reversed', 'rejected')), 0)
        AS payable,
      count(*) FILTER (WHERE a.status IN ('reversed', 'rejected'))
        AS reversed
      FROM public.policy_accruals a
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(st.amount), 0) AS amount
          FROM public.policy_settlements st
         WHERE st.accrual_id = a.id
           AND st.kind IN ('brand_receipt', 'brand_direct_sr')
           AND st.settled_on <= v_asof) receipts
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(st.amount), 0) AS amount
          FROM public.policy_settlements st
         WHERE st.accrual_id = a.id
           AND st.kind IN ('sr_payout', 'retailer_adjustment',
                           'cashback_given')
           AND st.settled_on <= v_asof) payouts
     WHERE a.sale_date <= v_asof
       AND (_branch IS NULL OR a.branch_id = _branch)
  ), sales_asof AS (
    SELECT coalesce(sum(s.total), 0) AS revenue, count(*) AS invoices,
           coalesce((SELECT sum(ii.purchase_price)
                       FROM public.sale_items si
                       JOIN public.sales s2 ON s2.id = si.sale_id
                       JOIN public.inventory_items ii
                         ON ii.id = si.item_id
                      WHERE (_branch IS NULL OR s2.branch_id = _branch)
                        AND (s2.created_at AT TIME ZONE 'Asia/Dhaka')::date
                            <= v_asof
                        AND NOT (s2.status = 'returned'
                                 AND (s2.returned_at IS NULL
                                      OR (s2.returned_at
                                            AT TIME ZONE 'Asia/Dhaka')::date
                                          <= v_asof))), 0) AS cogs,
           count(*) FILTER (WHERE s.status = 'returned'
                              AND s.returned_at IS NULL)
             AS returned_undated
      FROM public.sales s
     WHERE (_branch IS NULL OR s.branch_id = _branch)
       AND (s.created_at AT TIME ZONE 'Asia/Dhaka')::date <= v_asof
       AND NOT (s.status = 'returned'
                AND (s.returned_at IS NULL
                     OR (s.returned_at AT TIME ZONE 'Asia/Dhaka')::date
                        <= v_asof))
  ), warn AS (
    SELECT code, n, amount FROM (VALUES
      ('inventory_no_received_date',
       (SELECT count(*) FROM inv WHERE no_received_date), NULL::numeric),
      ('inventory_cost_current_price',
       (SELECT count(*) FROM inv),
       (SELECT coalesce(sum(purchase_price), 0) FROM inv)),
      ('accessory_cost_estimated',
       (SELECT estimated FROM accessory), NULL::numeric),
      ('installment_payment_history_mismatch',
       (SELECT history_mismatch FROM kisti), NULL::numeric),
      ('installment_cancelled_undated',
       (SELECT cancelled_kisti FROM kisti), NULL::numeric),
      ('customer_collection_void_undated',
       (SELECT count(*) FROM public.customer_collections c
         WHERE c.status = 'void' AND c.collected_on <= v_asof
           AND (_branch IS NULL OR c.branch_id = _branch)),
       NULL::numeric),
      ('finance_case_cancelled_undated',
       (SELECT cancelled FROM partner), NULL::numeric),
      ('supplier_opening_undated',
       (SELECT count(*) FROM supplier_bal WHERE opening_undated),
       (SELECT coalesce(sum(opening_undated_amount), 0)
          FROM supplier_bal)),
      ('purchase_returns_undated',
       (SELECT count(*) FROM public.purchases p
         WHERE p.returned > 0
           AND (p.created_at AT TIME ZONE 'Asia/Dhaka')::date <= v_asof
           AND (_branch IS NULL OR p.branch_id = _branch)),
       (SELECT coalesce(sum(p.returned), 0) FROM public.purchases p
         WHERE p.returned > 0
           AND (p.created_at AT TIME ZONE 'Asia/Dhaka')::date <= v_asof
           AND (_branch IS NULL OR p.branch_id = _branch))),
      ('policy_reversed_undated',
       (SELECT reversed FROM policy), NULL::numeric),
      ('sale_returned_undated',
       (SELECT returned_undated FROM sales_asof), NULL::numeric)
    ) AS w(code, n, amount)
     WHERE n > 0
  )
  SELECT v_base || jsonb_build_object(
    'as_of', v_asof,
    'branch_id', _branch,
    'sales_revenue', (SELECT revenue FROM sales_asof),
    'sales_invoices', (SELECT invoices FROM sales_asof),
    'cogs', (SELECT cogs FROM sales_asof),
    'inventory_cost',
      (SELECT coalesce(sum(purchase_price), 0) FROM inv),
    'inventory_phones', (SELECT count(*) FROM inv),
    'accessory_cost',
      (SELECT greatest(value, 0) FROM accessory),
    'customer_receivable',
      (SELECT receivable FROM kisti) + (SELECT receivable FROM credit),
    'customer_credit_receivable', (SELECT receivable FROM credit),
    'partner_receivable',
      (SELECT coalesce(sum(f.amount), 0)
         FROM public.finance_cases f
        WHERE (f.created_at AT TIME ZONE 'Asia/Dhaka')::date <= v_asof
          AND (_branch IS NULL OR f.branch_id = _branch)
          AND (f.status = 'pending'
               OR (f.status = 'settled' AND f.settled_at IS NOT NULL
                   AND (f.settled_at AT TIME ZONE 'Asia/Dhaka')::date
                       > v_asof))),
    'retailer_receivable', (SELECT receivable FROM retailer),
    'supplier_payable',
      (SELECT coalesce(sum(greatest(balance, 0)), 0) FROM supplier_bal),
    'supplier_advance',
      (SELECT coalesce(sum(greatest(-balance, 0)), 0) FROM supplier_bal),
    'policy_brand_receivable', (SELECT brand_receivable FROM policy),
    'policy_payable', (SELECT payable FROM policy),
    'warnings', coalesce((SELECT jsonb_agg(
        jsonb_build_object('code', code, 'count', n, 'amount', amount)
        ORDER BY code) FROM warn), '[]'::jsonb)
  ) INTO v;
  RETURN v;
END $function$;
REVOKE ALL ON FUNCTION public.acct_balance_sheet_as_of(date, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acct_balance_sheet_as_of(date, uuid)
  TO authenticated;

-- Guard: exactly one overload, security definer.
DO $$
BEGIN
  IF (SELECT count(*) FROM pg_proc
       WHERE pronamespace = 'public'::regnamespace
         AND proname = 'acct_balance_sheet_as_of') <> 1 THEN
    RAISE EXCEPTION 'acct_balance_sheet_as_of overload count is not 1';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc
       WHERE pronamespace = 'public'::regnamespace
         AND proname = 'acct_balance_sheet_as_of'
         AND prosecdef) THEN
    RAISE EXCEPTION 'acct_balance_sheet_as_of is not security definer';
  END IF;
END $$;
