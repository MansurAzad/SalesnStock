-- 0120 — Dealer Manager safe READ-ONLY Accounting/Policy view
-- (ADDITIVE ONLY). Package 5 of the Dealer House sequence.
--
-- The Dealer Manager (dealer_manager) could not open Accounting
-- (0097: owner/super_admin/accountant/auditor) or the Policy
-- centre (0102: super/dealer admin full, branch manager own
-- branch, SR own accruals). This migration gives that one role a
-- read-only window on both, controlled by a Super Admin toggle
-- (app_settings.dealer_manager_readonly_view, default ON):
--
-- * Accounting: acct_can_view() additionally accepts a
--   dealer_manager while the toggle is on. That opens ONLY the
--   existing read paths (RLS SELECT on the 0097 tables,
--   acct_subledger_totals, acct_balance_sheet_as_of,
--   acct_bank_book_balance). Every accounting write still guards
--   on acct_can_manage_capital / acct_can_manage_books /
--   super_admin, none of which dealer_manager satisfies, and
--   direct table writes stay revoked. No accounting total,
--   formula or existing viewer's access changes.
-- * Policy: a NEW read-only RPC dealer_manager_policy_view()
--   returns the same full-scope payload shape as policy_centre
--   (summary, ageing, by-brand receivables, profit, policies,
--   accruals, claims with bank account masked to last 4,
--   settlements, brand bank accounts masked). policy_centre
--   itself is untouched, so branch_manager/SR/sales access is
--   byte-for-byte unchanged, and every policy write RPC still
--   guards on policy_is_admin (super/dealer admin) — settle,
--   recognize, approve, claim, cancel and upsert all stay
--   denied for dealer_manager, in the UI and by direct API.
-- * Profit/cost visibility (decision): dealer_manager is
--   already a cost-visible role (src/lib/cost.ts canSeeCost,
--   dealer price in the 0114 price list, boss dashboard), so
--   this view shows profit/COGS like the admin payload. Nothing
--   new leaks to branch_manager/SR/sales: they gain no menu, no
--   RPC and no RLS read from this migration.
-- * Toggle: set_dealer_manager_view_enabled(boolean) is
--   Super Admin only and audit-logged. Turning it off closes
--   both reads server-side at once (acct_can_view and the
--   policy RPC check the same flag). Super Admin may always
--   open the read-only page to preview what the Dealer
--   Manager sees.
-- * No new table: backup stays 118 tables; the toggle column
--   rides inside the already-backed-up app_settings row, and
--   factory reset restores it to ON. Brand-shop Accounts and
--   Daily Cash are untouched.

-- ------------------------------------------------------------ toggle
ALTER TABLE public.app_settings
  ADD COLUMN IF NOT EXISTS dealer_manager_readonly_view
    boolean NOT NULL DEFAULT true;

CREATE OR REPLACE FUNCTION public.dm_view_enabled()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT coalesce(
    (SELECT s.dealer_manager_readonly_view
       FROM public.app_settings s WHERE s.id = 1), true)
$$;
REVOKE ALL ON FUNCTION public.dm_view_enabled()
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dm_view_enabled()
  TO authenticated;

-- Who may open the read-only Dealer Manager view: the Dealer
-- Manager while the toggle is on, plus Super Admin (preview /
-- toggle owner). Nobody else — dealer_admin, accountant,
-- auditor and owner keep exactly the access they already had
-- through their own pages, and branch_manager/SR/sales gain
-- nothing.
CREATE OR REPLACE FUNCTION public.dm_view_can_open(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND (
    public.has_role(_uid, 'super_admin') OR
    (public.has_role(_uid, 'dealer_manager')
     AND public.dm_view_enabled()))
$$;
REVOKE ALL ON FUNCTION public.dm_view_can_open(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.set_dealer_manager_view_enabled(
  _enabled boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can change the Dealer Manager view setting';
  END IF;
  UPDATE public.app_settings
     SET dealer_manager_readonly_view = coalesce(_enabled, true),
         updated_at = now()
   WHERE id = 1;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'dealer_manager_view_toggle',
          jsonb_build_object('enabled', coalesce(_enabled, true)));
  RETURN coalesce(_enabled, true);
END $$;
REVOKE ALL ON FUNCTION
  public.set_dealer_manager_view_enabled(boolean)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.set_dealer_manager_view_enabled(boolean)
  TO authenticated;

-- ------------------------------------------------- accounting read
-- 0097 body plus the Dealer Manager read window. Manage
-- helpers (capital/books) are NOT redefined.
CREATE OR REPLACE FUNCTION public.acct_can_view(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND (
    public.has_role(_uid, 'super_admin') OR
    public.has_role(_uid, 'owner') OR
    public.has_role(_uid, 'accountant') OR
    public.has_role(_uid, 'auditor') OR
    (public.has_role(_uid, 'dealer_manager')
     AND public.dm_view_enabled()))
$$;
REVOKE ALL ON FUNCTION public.acct_can_view(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acct_can_view(uuid) TO authenticated;

-- ----------------------------------------------------- policy read
-- Full-scope read payload, same shape as policy_centre (0104
-- body) with the entry guard replaced by dm_view_can_open and
-- is_admin reported false. Read-only by construction: this
-- function contains no INSERT/UPDATE/DELETE.
CREATE OR REPLACE FUNCTION public.dealer_manager_policy_view(
  _branch uuid DEFAULT NULL, _from date DEFAULT NULL,
  _to date DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  -- Full-scope READ scope only. This flag never reaches a write
  -- RPC: every policy write still guards on policy_is_admin
  -- (super_admin/dealer_admin), which dealer_manager is not.
  v_admin boolean := true;
  v_manager boolean := false;
  v_sr boolean := false;
  v_branch uuid := _branch;
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_from date := coalesce(_from, date_trunc('month',
                    (now() AT TIME ZONE 'Asia/Dhaka'))::date);
  v_to date := coalesce(_to, v_today);
  v jsonb;
BEGIN
  IF NOT public.dm_view_can_open(auth.uid()) THEN
    RAISE EXCEPTION 'Dealer Manager view is not available for your role, or Super Admin has turned it off';
  END IF;

  WITH acc AS (
    SELECT a.* FROM public.policy_accruals a
     WHERE (v_admin AND (v_branch IS NULL OR a.branch_id = v_branch))
        OR (v_manager AND NOT v_admin AND a.branch_id = v_branch)
        OR (v_sr AND NOT v_admin AND NOT v_manager
            AND a.sr_user_id = auth.uid())
  ),
  open_acc AS (
    SELECT * FROM acc
     WHERE status IN ('pending','submitted','approved','partial')
  )
  SELECT jsonb_build_object(
    'today', v_today,
    'from', v_from, 'to', v_to,
    'accruals_truncated', (SELECT count(*) FROM acc) > 5000,
    'accruals_total', (SELECT count(*) FROM acc),
    'is_admin', false,
    'read_only', true,
    'summary', jsonb_build_object(
      'brand_receivable', coalesce((SELECT sum(amount - brand_received_amount)
        FROM open_acc WHERE funder = 'brand'
          AND sr_route <> 'direct_brand'), 0),
      'sr_direct_pending', coalesce((SELECT sum(amount - paid_out_amount)
        FROM open_acc WHERE sr_route = 'direct_brand'), 0),
      'flagged_count', (SELECT count(*) FROM acc WHERE flagged
        AND status IN ('pending','submitted','approved','partial')),
      'overdue_claims', CASE WHEN v_admin THEN coalesce((
        SELECT count(*) FROM public.policy_claims
         WHERE due_date IS NOT NULL AND due_date < v_today
           AND status IN ('submitted','approved','partial')
           AND coalesce(approved_amount, total_amount)
               > received_amount), 0) ELSE 0 END,
      'overdue_claim_amount', CASE WHEN v_admin THEN coalesce((
        SELECT sum(coalesce(approved_amount, total_amount)
                   - received_amount)
          FROM public.policy_claims
         WHERE due_date IS NOT NULL AND due_date < v_today
           AND status IN ('submitted','approved','partial')), 0)
        ELSE 0 END,
      'income_recognized', CASE WHEN v_admin THEN coalesce((
        SELECT sum(income_recognized_amount) FROM acc
         WHERE beneficiary IN ('dealer_house','shop_owner')), 0)
        ELSE 0 END,
      'income_pending_approval', CASE WHEN v_admin THEN coalesce((
        SELECT sum(brand_received_amount - income_recognized_amount)
          FROM acc
         WHERE funder = 'brand'
           AND beneficiary IN ('dealer_house','shop_owner')
           AND brand_received_amount > income_recognized_amount), 0)
        ELSE 0 END,
      'cashback_outstanding', coalesce((
        SELECT sum(amount - brand_received_amount) FROM open_acc
         WHERE cashback_given AND funder = 'brand'), 0),
      'sr_payable', coalesce((SELECT sum(
          greatest(least(brand_received_amount, amount)
                   - paid_out_amount, 0))
        FROM acc WHERE beneficiary IN ('sr','salesman')
          AND sr_route <> 'direct_brand'
          AND status NOT IN ('reversed','rejected')), 0),
      'sr_payable_unfunded', coalesce((SELECT sum(
          greatest(amount - paid_out_amount
                   - greatest(least(brand_received_amount, amount)
                              - paid_out_amount, 0), 0))
        FROM acc WHERE beneficiary IN ('sr','salesman')
          AND sr_route <> 'direct_brand' AND funder = 'brand'
          AND status NOT IN ('reversed','rejected')), 0),
      'retailer_payable', coalesce((SELECT sum(amount - paid_out_amount)
        FROM acc WHERE beneficiary = 'retailer'
          AND status NOT IN ('reversed','rejected')), 0),
      'pending_count', (SELECT count(*) FROM open_acc),
      'received_this_month', CASE WHEN v_admin THEN coalesce((
        SELECT sum(st.amount) FROM public.policy_settlements st
         WHERE st.kind = 'brand_receipt'
           AND st.settled_on >= date_trunc('month', v_today)::date), 0)
        ELSE 0 END,
      'written_off_total', coalesce((SELECT sum(st.amount)
        FROM public.policy_settlements st
        JOIN acc ON acc.id = st.accrual_id
       WHERE st.kind = 'writeoff_loss'), 0),
      'rejected_total', coalesce((SELECT sum(amount) FROM acc
        WHERE status = 'rejected'), 0),
      'ageing', jsonb_build_object(
        'd0_30', coalesce((SELECT sum(amount - settled_amount)
          FROM open_acc WHERE funder = 'brand'
            AND sr_route <> 'direct_brand'
            AND v_today - sale_date <= 30), 0),
        'd31_60', coalesce((SELECT sum(amount - settled_amount)
          FROM open_acc WHERE funder = 'brand'
            AND sr_route <> 'direct_brand'
            AND v_today - sale_date BETWEEN 31 AND 60), 0),
        'd61_90', coalesce((SELECT sum(amount - settled_amount)
          FROM open_acc WHERE funder = 'brand'
            AND sr_route <> 'direct_brand'
            AND v_today - sale_date BETWEEN 61 AND 90), 0),
        'd90_plus', coalesce((SELECT sum(amount - settled_amount)
          FROM open_acc WHERE funder = 'brand'
            AND sr_route <> 'direct_brand'
            AND v_today - sale_date > 90), 0)),
      'by_brand', coalesce((SELECT jsonb_agg(jsonb_build_object(
          'brand', brand, 'receivable', receivable,
          'accruals', n) ORDER BY receivable DESC)
        FROM (SELECT brand, sum(amount - brand_received_amount) AS receivable,
                     count(*) AS n
                FROM open_acc WHERE funder = 'brand'
                 AND sr_route <> 'direct_brand'
               GROUP BY brand) b), '[]'::jsonb),
      'by_beneficiary', coalesce((SELECT jsonb_agg(jsonb_build_object(
          'beneficiary', beneficiary, 'open_amount', open_amount,
          'accruals', n) ORDER BY open_amount DESC)
        FROM (SELECT beneficiary,
                     sum(amount - greatest(brand_received_amount, paid_out_amount)) AS open_amount,
                     count(*) AS n
                FROM open_acc GROUP BY beneficiary) b), '[]'::jsonb)
    ),
    -- Profit incl. policy + retailer margin (admin only; retailer
    -- margin is counted WITHIN profit and shown separately, never
    -- deducted — the client helper profitWithPolicy does the math).
    'profit', CASE WHEN NOT v_admin THEN NULL ELSE jsonb_build_object(
      'revenue', coalesce((SELECT sum(total) FROM public.sales
        WHERE status <> 'returned'
          AND (v_branch IS NULL OR branch_id = v_branch)
          AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
              BETWEEN v_from AND v_to), 0),
      'cogs', coalesce((SELECT sum(ii.purchase_price)
        FROM public.sale_items si
        JOIN public.sales s ON s.id = si.sale_id
        JOIN public.inventory_items ii ON ii.id = si.item_id
       WHERE s.status <> 'returned'
         AND (v_branch IS NULL OR s.branch_id = v_branch)
         AND (s.created_at AT TIME ZONE 'Asia/Dhaka')::date
             BETWEEN v_from AND v_to), 0),
      'retailer_margin', coalesce((SELECT sum(discount)
        FROM public.sales
       WHERE status <> 'returned' AND sale_type = 'retailer_credit'
         AND (v_branch IS NULL OR branch_id = v_branch)
         AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
             BETWEEN v_from AND v_to), 0),
      'policy_income', coalesce((SELECT sum(r.amount)
        FROM public.policy_income_recognitions r
        JOIN acc ON acc.id = r.accrual_id
       WHERE (r.created_at AT TIME ZONE 'Asia/Dhaka')::date
             BETWEEN v_from AND v_to), 0),
      'pending_policy_income', coalesce((SELECT sum(amount - brand_received_amount)
        FROM acc
       WHERE funder = 'brand'
         AND beneficiary IN ('dealer_house','shop_owner')
         AND status IN ('pending','submitted','approved','partial')
         AND sale_date BETWEEN v_from AND v_to), 0)
        + coalesce((SELECT sum(brand_received_amount
                               - income_recognized_amount) FROM acc
       WHERE funder = 'brand'
         AND beneficiary IN ('dealer_house','shop_owner')
         AND brand_received_amount > income_recognized_amount), 0),
      'dealer_funded_cost', coalesce((SELECT sum(
          CASE WHEN cashback_given THEN amount
               ELSE paid_out_amount END) FROM acc
        WHERE funder = 'dealer_house'
          AND status NOT IN ('reversed','rejected')
          AND sale_date BETWEEN v_from AND v_to), 0),
      'cashback_given', coalesce((SELECT sum(amount) FROM acc
        WHERE cashback_given AND funder = 'brand'
          AND status NOT IN ('reversed','rejected')
          AND sale_date BETWEEN v_from AND v_to), 0),
      'brand_received', coalesce((SELECT sum(st.amount)
        FROM public.policy_settlements st
        LEFT JOIN public.policy_accruals ba ON ba.id = st.accrual_id
        LEFT JOIN public.policy_claims bc ON bc.id = st.claim_id
       WHERE st.kind = 'brand_receipt'
         AND st.settled_on BETWEEN v_from AND v_to
         AND (v_branch IS NULL OR ba.branch_id = v_branch
              OR bc.branch_id = v_branch OR bc.branch_id IS NULL)), 0),
      'writeoff_loss', coalesce((SELECT sum(st.amount)
        FROM public.policy_settlements st
        JOIN acc ON acc.id = st.accrual_id
       WHERE st.kind = 'writeoff_loss'
         AND st.settled_on BETWEEN v_from AND v_to), 0)
        + coalesce((SELECT sum(amount - brand_received_amount)
        FROM acc
       WHERE status = 'rejected' AND cashback_given
         AND funder = 'brand'
         AND sale_date BETWEEN v_from AND v_to
         AND NOT EXISTS (SELECT 1 FROM public.policy_settlements st
                          WHERE st.accrual_id = acc.id
                            AND st.kind = 'writeoff_loss')), 0)
    ) END,
    'policies', CASE WHEN v_sr AND NOT v_admin AND NOT v_manager
      THEN '[]'::jsonb ELSE coalesce((
      SELECT jsonb_agg(to_jsonb(p) ORDER BY p.brand, p.name)
        FROM (SELECT pm.*, b.name AS branch_name,
                     pr.brand AS product_brand, pr.model AS product_model
                FROM public.policy_master pm
                LEFT JOIN public.branches b ON b.id = pm.branch_id
                LEFT JOIN public.products pr ON pr.id = pm.product_id
               WHERE v_admin
                  OR (pm.active AND (pm.branch_id IS NULL
                                     OR pm.branch_id = v_branch))
               ORDER BY pm.brand, pm.name LIMIT 500) p), '[]'::jsonb) END,
    'accruals', coalesce((
      SELECT jsonb_agg(row_to_json(x) ORDER BY x.sale_date DESC,
                       x.created_at DESC)
        FROM (SELECT a.id, a.policy_id, pm.name AS policy_name,
                     pm.policy_type, a.sale_id, s.invoice_no,
                     a.sale_item_id, a.imei, a.branch_id,
                     b.name AS branch_name, a.brand, a.beneficiary,
                     a.funder, a.sr_user_id,
                     pf.full_name AS sr_name, a.retailer_id,
                     r.shop_name AS retailer_name, a.customer_id,
                     cu.name AS customer_name, cu.phone AS customer_phone,
                     a.sr_route, a.flagged, a.flag_reason,
                     a.proof_photo_url, a.proof_note,
                     a.income_recognized_at, a.amount,
                     a.settled_amount,
                     a.brand_received_amount, a.paid_out_amount,
                     a.income_recognized_amount,
                     a.amount - a.brand_received_amount AS outstanding,
                     a.amount - a.paid_out_amount
                       AS payable_outstanding,
                     a.status, a.cashback_given, a.cashback_method,
                     a.cashback_given_on, a.claim_id,
                     cl.claim_no, a.sale_date, a.note, a.created_at
                FROM acc a
                JOIN public.policy_master pm ON pm.id = a.policy_id
                LEFT JOIN public.sales s ON s.id = a.sale_id
                LEFT JOIN public.branches b ON b.id = a.branch_id
                LEFT JOIN public.profiles pf ON pf.id = a.sr_user_id
                LEFT JOIN public.retailers r ON r.id = a.retailer_id
                LEFT JOIN public.customers cu ON cu.id = a.customer_id
                LEFT JOIN public.policy_claims cl ON cl.id = a.claim_id
               ORDER BY a.sale_date DESC, a.created_at DESC
               LIMIT 5000) x), '[]'::jsonb),
    'claims', CASE WHEN NOT v_admin THEN '[]'::jsonb ELSE coalesce((
      SELECT jsonb_agg(row_to_json(x) ORDER BY x.created_at DESC)
        FROM (SELECT c.id, c.claim_no, c.brand, c.branch_id,
                     c.period_start, c.period_end, c.total_amount,
                     c.approved_amount, c.received_amount, c.status,
                     CASE WHEN c.bank_account IS NULL THEN NULL
                          ELSE '····' || right(
                            regexp_replace(c.bank_account, '\D', '', 'g'), 4)
                     END AS bank_account,
                     c.bank_ref, c.submitted_on, c.decided_on,
                     c.received_on, c.note, c.created_by, c.created_at,
                     c.updated_at, c.expected_days, c.due_date,
                     c.proof_note, c.attachment_urls,
                     c.income_recognized_at, c.income_recognized_by,
                     c.bank_account_id, c.income_recognized_amount,
                     b.name AS branch_name,
                     coalesce(c.approved_amount, c.total_amount)
                       - c.received_amount AS outstanding,
                     (SELECT count(*) FROM public.policy_accruals a
                       WHERE a.claim_id = c.id) AS accrual_count,
                     (c.due_date IS NOT NULL AND c.due_date < v_today
                      AND c.status IN ('submitted','approved',
                                       'partial')
                      AND coalesce(c.approved_amount, c.total_amount)
                          > c.received_amount) AS is_overdue,
                     CASE WHEN c.due_date IS NULL THEN NULL
                          ELSE v_today - c.due_date END AS days_overdue
                FROM public.policy_claims c
                LEFT JOIN public.branches b ON b.id = c.branch_id
               WHERE v_branch IS NULL OR c.branch_id = v_branch
                  OR c.branch_id IS NULL
               ORDER BY c.created_at DESC LIMIT 500) x),
      '[]'::jsonb) END,
    'settlements', coalesce((
      SELECT jsonb_agg(row_to_json(x) ORDER BY x.settled_on DESC,
                       x.created_at DESC)
        FROM (SELECT st.id, st.accrual_id, st.claim_id, cl.claim_no,
                     st.amount, st.method, st.reference, st.kind,
                     st.reason, st.settled_on, st.created_at,
                     a.brand, a.beneficiary, a.imei
                FROM public.policy_settlements st
                LEFT JOIN public.policy_accruals a
                       ON a.id = st.accrual_id
                LEFT JOIN public.policy_claims cl
                       ON cl.id = st.claim_id
               WHERE v_admin
                  OR a.id IN (SELECT id FROM acc)
               ORDER BY st.settled_on DESC, st.created_at DESC
               LIMIT 1000) x), '[]'::jsonb),
    'bank_accounts', CASE WHEN NOT v_admin THEN '[]'::jsonb
      ELSE coalesce((
      SELECT jsonb_agg(row_to_json(x) ORDER BY x.brand, x.bank_name)
        FROM (SELECT id, brand, bank_name, account_name,
                     '····' || right(regexp_replace(account_number, '\D', '', 'g'), 4) AS account_number, branch_name, active, note,
                     created_at
                FROM public.brand_bank_accounts
               ORDER BY brand, bank_name LIMIT 200) x),
      '[]'::jsonb) END,
    'recent_sales', CASE WHEN v_sr AND NOT v_admin AND NOT v_manager
      THEN '[]'::jsonb ELSE coalesce((
      SELECT jsonb_agg(row_to_json(x) ORDER BY x.created_at DESC)
        FROM (SELECT s.id, s.invoice_no, s.branch_id,
                     b.name AS branch_name, s.sale_type, s.total,
                     s.status, s.created_at, s.customer_id,
                     cu.name AS customer_name, s.retailer_id,
                     r.shop_name AS retailer_name,
                     (SELECT count(*) FROM public.policy_accruals a
                       WHERE a.sale_id = s.id
                         AND a.status <> 'reversed')
                       AS accrual_count
                FROM public.sales s
                LEFT JOIN public.branches b ON b.id = s.branch_id
                LEFT JOIN public.customers cu ON cu.id = s.customer_id
                LEFT JOIN public.retailers r ON r.id = s.retailer_id
               WHERE (v_branch IS NULL OR s.branch_id = v_branch)
               ORDER BY s.created_at DESC LIMIT 500) x),
      '[]'::jsonb) END
  ) INTO v;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION public.dealer_manager_policy_view(uuid, date, date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dealer_manager_policy_view(uuid, date, date)
  TO authenticated;


-- ------------------------------------------------- reset scopes
-- reset_admin_data_v2 body is 0119 verbatim plus restoring the
-- Dealer Manager view toggle to ON on factory reset.
CREATE OR REPLACE FUNCTION public.reset_admin_data_v2(
  _actor uuid, _scope text, _confirmation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public SET statement_timeout = '10min'
AS $$
DECLARE
  v_scope text := lower(trim(coalesce(_scope, '')));
  v_all text[] := public.backup_v2_tables();
  v_clear text[];
  v_table text;
  v_disabled text[];
  v_before jsonb;
  v_after jsonb;
BEGIN
  PERFORM public.backup_v2_assert_actor(_actor);
  IF v_scope NOT IN ('operational', 'master', 'factory') THEN
    RAISE EXCEPTION 'Invalid reset scope';
  END IF;
  IF trim(coalesce(_confirmation, '')) <> upper(v_scope) THEN
    RAISE EXCEPTION 'Type % exactly to confirm reset', upper(v_scope);
  END IF;
  v_clear := CASE v_scope
    WHEN 'operational' THEN ARRAY['bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash']
    WHEN 'master' THEN ARRAY['bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'chat_conversation_members', 'chat_call_signals']
  END;
  v_before := public.backup_v2_counts(v_all);
  v_disabled := public.backup_v2_disable_user_triggers(
    v_clear || ARRAY['profiles', 'user_roles', 'app_settings']);
  IF v_scope IN ('master', 'factory') THEN
    UPDATE public.profiles SET branch_id = NULL
     WHERE branch_id IS NOT NULL;
    UPDATE public.suppliers SET branch_id = NULL
     WHERE branch_id IS NOT NULL;
  END IF;
  FOR v_table IN
    SELECT t FROM unnest(v_all) WITH ORDINALITY AS u(t, ord)
     WHERE t = ANY (v_clear) ORDER BY ord DESC
  LOOP
    -- Legacy live-only tables may not exist on a fresh database.
    IF v_table IN ('transfers', 'employee_attendance',
                   'salary_payments', 'daily_cash',
                   'chat_conversation_members', 'chat_call_signals')
       AND to_regclass('public.' || v_table) IS NULL THEN
      CONTINUE;
    END IF;
    EXECUTE format('DELETE FROM public.%I', v_table);
  END LOOP;
  IF v_scope = 'factory' THEN
    DELETE FROM public.user_roles WHERE user_id <> _actor;
    DELETE FROM public.profiles WHERE id <> _actor;
    UPDATE public.profiles SET branch_id = NULL WHERE id = _actor;
    INSERT INTO public.user_roles(user_id, role)
    VALUES (_actor, 'super_admin')
    ON CONFLICT (user_id, role) DO NOTHING;
    DELETE FROM public.admin_backups;
    INSERT INTO public.app_settings(id, company_name)
    VALUES (1, 'Dealer ERP')
    ON CONFLICT (id) DO UPDATE SET
      company_name = 'Dealer ERP', tagline = NULL, logo_url = NULL,
      phone = NULL, address = NULL, invoice_footer = NULL,
      default_print_lang = 'en', allow_staff_product_creation = false,
      allow_staff_purchasing = false, nightly_time = '22:00',
      nightly_email = NULL, nightly_telegram_chat_id = NULL,
      nightly_email_enabled = false, nightly_telegram_enabled = false,
      auto_backup_telegram_enabled = false,
      auto_backup_local_enabled = false,
      dealer_manager_readonly_view = true, updated_at = now();
    PERFORM setval('public.sales_seq_no_seq', 1, false);
    PERFORM setval('public.purchases_seq_no_seq', 1, false);
    PERFORM setval(
      pg_get_serial_sequence('public.inventory_movements', 'seq')::regclass,
      1, false);
  END IF;
  PERFORM public.backup_v2_enable_user_triggers(v_disabled);
  v_after := public.backup_v2_counts(v_all);
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (_actor, 'reset_admin_data_v2',
          jsonb_build_object('scope', v_scope, 'before', v_before,
                             'cleared_tables', to_jsonb(v_clear)));
  RETURN jsonb_build_object('status', 'reset', 'scope', v_scope,
                            'before', v_before, 'after', v_after,
                            'cleared_tables', to_jsonb(v_clear));
END;
$$;
REVOKE ALL ON FUNCTION public.reset_admin_data_v2(uuid, text, text)
  FROM PUBLIC, anon, authenticated;


-- ------------------------------------------------------------ guard
DO $$
DECLARE v_count integer;
BEGIN
  SELECT count(*) INTO v_count
    FROM unnest(public.backup_v2_tables()) AS t;
  IF v_count <> 118 THEN
    RAISE EXCEPTION '0120 NOT APPLIED: backup tables % <> 118',
      v_count;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'app_settings'
        AND column_name = 'dealer_manager_readonly_view') THEN
    RAISE EXCEPTION '0120 NOT APPLIED: toggle column missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname IN ('dm_view_enabled', 'dm_view_can_open',
         'set_dealer_manager_view_enabled',
         'dealer_manager_policy_view')
      GROUP BY n.nspname HAVING count(*) = 4) THEN
    RAISE EXCEPTION '0120 NOT APPLIED: missing 0120 RPCs';
  END IF;
  IF has_function_privilege('anon',
       'public.dealer_manager_policy_view(uuid,date,date)',
       'EXECUTE')
     OR has_function_privilege('anon',
       'public.set_dealer_manager_view_enabled(boolean)',
       'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.dm_view_can_open(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION '0120 NOT APPLIED: function privileges wrong';
  END IF;
  -- Read-only proof at apply time: no policy/accounting write
  -- helper may accept dealer_manager (checked by name so a
  -- future widening fails this guard loudly on re-apply).
  IF pg_get_functiondef(
       'public.policy_is_admin(uuid)'::regprocedure)
       LIKE '%dealer_manager%'
     OR pg_get_functiondef(
       'public.acct_can_manage_books(uuid)'::regprocedure)
       LIKE '%dealer_manager%'
     OR pg_get_functiondef(
       'public.acct_can_manage_capital(uuid)'::regprocedure)
       LIKE '%dealer_manager%' THEN
    RAISE EXCEPTION '0120 NOT APPLIED: a write helper accepts dealer_manager';
  END IF;
END $$;
