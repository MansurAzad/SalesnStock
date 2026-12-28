-- 0117 — Sales order 360 (Package 2, user ordered remaining
-- dealer-house features sequentially 2026-12-27; standing
-- approval push+PR+merge+migration).
--
-- Additive only. Brand-shop Accounts page code is untouched
-- (accounts.tsx sha256 ba7e95d4…); Daily Cash is untouched.
--
-- Flow: SR (own retailer) or dealer approver creates a retailer
-- sales order (product lines, qty, retailer price) ->
-- pending_approval. Dealer Admin / Dealer Manager / Super Admin
-- approves after a credit-limit / overdue check (snapshot stored;
-- override needs a reason). Approved orders reserve concrete
-- IMEIs (allocation): a reserved IMEI stays in_stock — NO stock
-- deduction, NO ledger, NO policy accrual at order/approval/
-- allocation time — but a unique partial index plus guard
-- triggers make it impossible to allocate twice or sell/transfer
-- it through any other path. Delivery issues a challan AND
-- converts the delivered IMEIs to a retailer credit invoice
-- through the EXISTING create_retailer_credit_sale RPC in the
-- same transaction, so stock movement, retailer ledger,
-- collection-at-sale and policy accrual happen exactly once, at
-- invoice, exactly as a direct retailer credit sale. Partial
-- delivery/invoice, cancel (releases reservations), expiry
-- (valid_until; stale orders auto-expire on read and release
-- reservations), ageing, pending-value reports by SR/brand.
-- SR order creation queues offline (outbox kind 'sales_order',
-- replayed through create_sales_order with the op client_ref as
-- the order idempotency key; first sync wins, clashes conflict
-- visibly on the Sync page).
--
-- Permissions: SR own orders only (create/cancel own, deliver
-- own); dealer_admin/dealer_manager/super_admin approve,
-- allocate, release, deliver, cancel; accountant/auditor/owner
-- read-only all; Super Admin edit (pending only) / delete
-- (no deliveries) with audit. Direct table writes revoked;
-- every write is a SECURITY DEFINER RPC writing an immutable
-- event row + audit_logs row.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- ------------------------------------------------------------ tables
CREATE TABLE IF NOT EXISTS public.sales_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_no text NOT NULL UNIQUE DEFAULT
    ('SO-' || to_char(now(), 'YYMMDD') || '-'
     || substr(gen_random_uuid()::text, 1, 8)),
  assignment_id uuid NOT NULL
    REFERENCES public.retailer_sr_assignments(id) ON DELETE RESTRICT,
  retailer_id uuid NOT NULL
    REFERENCES public.retailers(id) ON DELETE RESTRICT,
  sr_user_id uuid NOT NULL REFERENCES public.profiles(id)
    ON DELETE RESTRICT,
  branch_id uuid REFERENCES public.branches(id) ON DELETE SET NULL,
  brand text NOT NULL,
  status text NOT NULL DEFAULT 'pending_approval'
    CHECK (status IN ('pending_approval','approved',
      'partially_invoiced','completed','rejected','cancelled',
      'expired')),
  order_date date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  valid_until date NOT NULL,
  subtotal numeric(14,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  discount_pct numeric(5,2) NOT NULL DEFAULT 0
    CHECK (discount_pct >= 0 AND discount_pct <= 100),
  discount numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount >= 0),
  total numeric(14,2) NOT NULL DEFAULT 0 CHECK (total >= 0),
  note text,
  -- Credit check snapshot taken at approval (and refreshed in
  -- the list read): limit, ledger balance, other approved
  -- not-yet-invoiced order value, overdue flag.
  credit_limit_snapshot numeric(14,2),
  balance_snapshot numeric(14,2),
  pending_orders_snapshot numeric(14,2),
  overdue_snapshot boolean,
  approved_by uuid,
  approved_at timestamptz,
  approval_override_reason text,
  rejected_by uuid,
  rejected_at timestamptz,
  rejection_reason text,
  cancelled_by uuid,
  cancelled_at timestamptz,
  cancel_reason text,
  expired_at timestamptz,
  client_ref uuid UNIQUE,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (valid_until >= order_date)
);
CREATE INDEX IF NOT EXISTS idx_sales_orders_status_date
  ON public.sales_orders (status, order_date);
CREATE INDEX IF NOT EXISTS idx_sales_orders_sr
  ON public.sales_orders (sr_user_id, status);
CREATE INDEX IF NOT EXISTS idx_sales_orders_retailer
  ON public.sales_orders (retailer_id, status);
CREATE INDEX IF NOT EXISTS idx_sales_orders_assignment
  ON public.sales_orders (assignment_id, status);
CREATE INDEX IF NOT EXISTS idx_sales_orders_valid_until
  ON public.sales_orders (valid_until)
  WHERE status IN ('pending_approval','approved',
                   'partially_invoiced');

CREATE TABLE IF NOT EXISTS public.sales_order_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.sales_orders(id)
    ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES public.products(id)
    ON DELETE RESTRICT,
  product_label text NOT NULL,
  qty_ordered integer NOT NULL CHECK (qty_ordered > 0),
  unit_price numeric(14,2) NOT NULL CHECK (unit_price > 0),
  qty_delivered integer NOT NULL DEFAULT 0
    CHECK (qty_delivered >= 0 AND qty_delivered <= qty_ordered),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, product_id)
);
CREATE INDEX IF NOT EXISTS idx_sales_order_lines_order
  ON public.sales_order_lines (order_id);

CREATE TABLE IF NOT EXISTS public.sales_order_challans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  challan_no text NOT NULL UNIQUE DEFAULT
    ('CH-' || to_char(now(), 'YYMMDD') || '-'
     || substr(gen_random_uuid()::text, 1, 8)),
  order_id uuid NOT NULL REFERENCES public.sales_orders(id)
    ON DELETE CASCADE,
  sale_id uuid REFERENCES public.sales(id) ON DELETE SET NULL,
  invoice_no text,
  qty integer NOT NULL CHECK (qty > 0),
  gross_value numeric(14,2) NOT NULL DEFAULT 0,
  net_value numeric(14,2) NOT NULL DEFAULT 0,
  receiver_name text,
  vehicle text,
  note text,
  issued_by uuid,
  issued_on date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sales_order_challans_order
  ON public.sales_order_challans (order_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sales_order_challans_sale
  ON public.sales_order_challans (sale_id)
  WHERE sale_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.sales_order_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.sales_orders(id)
    ON DELETE CASCADE,
  line_id uuid NOT NULL REFERENCES public.sales_order_lines(id)
    ON DELETE CASCADE,
  inventory_item_id uuid NOT NULL
    REFERENCES public.inventory_items(id) ON DELETE RESTRICT,
  imei text NOT NULL,
  status text NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved','released','delivered')),
  sale_id uuid REFERENCES public.sales(id) ON DELETE SET NULL,
  challan_id uuid REFERENCES public.sales_order_challans(id)
    ON DELETE SET NULL,
  reserved_by uuid,
  reserved_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  release_reason text,
  delivered_at timestamptz,
  CHECK ((status = 'delivered') = (sale_id IS NOT NULL))
);
-- One live reservation per IMEI, ever: double-allocation is
-- impossible at the DB level even under concurrent RPCs.
CREATE UNIQUE INDEX IF NOT EXISTS uq_sales_order_alloc_reserved_item
  ON public.sales_order_allocations (inventory_item_id)
  WHERE status = 'reserved';
CREATE INDEX IF NOT EXISTS idx_sales_order_alloc_order
  ON public.sales_order_allocations (order_id, status);
CREATE INDEX IF NOT EXISTS idx_sales_order_alloc_line
  ON public.sales_order_allocations (line_id, status);
CREATE INDEX IF NOT EXISTS idx_sales_order_alloc_imei
  ON public.sales_order_allocations (imei);

CREATE TABLE IF NOT EXISTS public.sales_order_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.sales_orders(id)
    ON DELETE CASCADE,
  event_type text NOT NULL CHECK (event_type IN
    ('created','approved','rejected','allocated','released',
     'delivered','cancelled','expired','edited')),
  status_from text,
  status_to text NOT NULL,
  note text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sales_order_events_order
  ON public.sales_order_events (order_id, created_at, id);

-- ------------------------------------------------------------ helpers
CREATE OR REPLACE FUNCTION public.so_today()
RETURNS date LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date
$$;
REVOKE ALL ON FUNCTION public.so_today()
  FROM PUBLIC, anon, authenticated;

-- Manage = Super Admin / Dealer Admin / Dealer Manager (the
-- dealer approver set, 0092).
CREATE OR REPLACE FUNCTION public.so_can_manage(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT public.is_dealer_approver(_uid)
$$;
REVOKE ALL ON FUNCTION public.so_can_manage(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.so_can_view_all(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
     WHERE user_id = _uid
       AND role::text IN ('super_admin','dealer_admin',
         'dealer_manager','accountant','auditor','owner'))
$$;
REVOKE ALL ON FUNCTION public.so_can_view_all(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.so_is_super(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
     WHERE user_id = _uid AND role::text = 'super_admin')
$$;
REVOKE ALL ON FUNCTION public.so_is_super(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.so_visible(_uid uuid, _sr uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT public.so_can_view_all(_uid)
      OR (_sr IS NOT NULL AND _sr = _uid AND EXISTS (
            SELECT 1 FROM public.user_roles
             WHERE user_id = _uid AND role::text = 'sr'))
$$;
REVOKE ALL ON FUNCTION public.so_visible(uuid, uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.so_is_open(_status text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT _status IN ('pending_approval','approved',
                     'partially_invoiced')
$$;
REVOKE ALL ON FUNCTION public.so_is_open(text)
  FROM PUBLIC, anon, authenticated;

-- Remaining (not yet invoiced) net value of one order: line
-- remainders at unit price, less the order discount pct.
CREATE OR REPLACE FUNCTION public.so_remaining_value(_order uuid)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT round(coalesce(sum(
           (l.qty_ordered - l.qty_delivered) * l.unit_price), 0)
         * (1 - coalesce(o.discount_pct, 0) / 100), 2)
    FROM public.sales_orders o
    LEFT JOIN public.sales_order_lines l ON l.order_id = o.id
   WHERE o.id = _order
   GROUP BY o.discount_pct
$$;
REVOKE ALL ON FUNCTION public.so_remaining_value(uuid)
  FROM PUBLIC, anon, authenticated;

-- Credit picture for approving/delivering an amount for one
-- retailer. Exposure counts the ledger balance PLUS other
-- approved not-yet-invoiced orders, so two approvals cannot
-- each pass against the same headroom.
CREATE OR REPLACE FUNCTION public.so_credit_check(
  _retailer uuid, _amount numeric, _exclude_order uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  r public.retailers%ROWTYPE;
  v_balance numeric;
  v_pending numeric;
  v_overdue boolean;
  v_overdue_amount numeric;
  v_needs boolean;
BEGIN
  SELECT * INTO r FROM public.retailers WHERE id = _retailer;
  v_balance := public.retailer_total_balance_calc(_retailer);
  SELECT coalesce(sum(public.so_remaining_value(o.id)), 0)
    INTO v_pending
    FROM public.sales_orders o
   WHERE o.retailer_id = _retailer
     AND o.status IN ('approved','partially_invoiced')
     AND o.id IS DISTINCT FROM _exclude_order;
  SELECT EXISTS (SELECT 1 FROM public.sales s
                  WHERE s.retailer_id = _retailer
                    AND s.sale_type = 'retailer_credit'
                    AND s.status = 'completed'
                    AND s.due_date < public.so_today()
                    AND public.retailer_invoice_due(s.id) > 0),
         coalesce(sum(public.retailer_invoice_due(s.id)), 0)
    INTO v_overdue, v_overdue_amount
    FROM public.sales s
   WHERE s.retailer_id = _retailer
     AND s.sale_type = 'retailer_credit'
     AND s.status = 'completed'
     AND s.due_date < public.so_today();
  v_needs := coalesce(_amount, 0) > 0 AND (
    r.credit_limit <= 0
    OR v_balance + v_pending + coalesce(_amount, 0)
         > r.credit_limit
    OR v_overdue);
  RETURN jsonb_build_object(
    'credit_limit', r.credit_limit,
    'balance', v_balance,
    'pending_orders_value', v_pending,
    'amount', coalesce(_amount, 0),
    'available', greatest(r.credit_limit - v_balance - v_pending, 0),
    'overdue', v_overdue,
    'overdue_amount', v_overdue_amount,
    'needs_override', v_needs);
END $$;
REVOKE ALL ON FUNCTION public.so_credit_check(uuid, numeric, uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.so_event(
  _order uuid, _type text, _from text, _to text,
  _note text, _details jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  INSERT INTO public.sales_order_events
    (order_id, event_type, status_from, status_to, note,
     details, created_by)
  VALUES (_order, _type, _from, _to,
          nullif(trim(coalesce(_note, '')), ''),
          coalesce(_details, '{}'::jsonb), auth.uid());
END $$;
REVOKE ALL ON FUNCTION public.so_event(uuid, text, text, text, text, jsonb)
  FROM PUBLIC, anon, authenticated;

-- Expire one stale order (release reservations). Returns true
-- when it expired. Caller holds the order row lock.
CREATE OR REPLACE FUNCTION public.so_expire_one(_order uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE o public.sales_orders%ROWTYPE; v_released integer;
BEGIN
  SELECT * INTO o FROM public.sales_orders WHERE id = _order;
  IF o.id IS NULL OR NOT public.so_is_open(o.status)
     OR o.valid_until >= public.so_today() THEN
    RETURN false;
  END IF;
  UPDATE public.sales_order_allocations
     SET status = 'released', released_at = now(),
         release_reason = 'Order expired'
   WHERE order_id = _order AND status = 'reserved';
  GET DIAGNOSTICS v_released = ROW_COUNT;
  UPDATE public.sales_orders
     SET status = 'expired', expired_at = now(), updated_at = now()
   WHERE id = _order;
  PERFORM public.so_event(_order, 'expired', o.status, 'expired',
    'Valid until ' || o.valid_until::text || ' passed',
    jsonb_build_object('released_allocations', v_released));
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'expire_sales_order',
          jsonb_build_object('order', _order,
            'order_no', o.order_no,
            'released_allocations', v_released));
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.so_expire_one(uuid)
  FROM PUBLIC, anon, authenticated;


-- ------------------------------------------------- reset scopes
-- reset_admin_data_v2 body is 0112 verbatim plus the tables
-- added since (0114 price list, 0116 claims, 0117 sales
-- orders) in every scope: they are operational data, and
-- leaving them out would FK-block a reset once rows exist.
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
    WHEN 'operational' THEN ARRAY['product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash']
    WHEN 'master' THEN ARRAY['product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'chat_conversation_members', 'chat_call_signals']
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
      auto_backup_local_enabled = false, updated_at = now();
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

-- ------------------------------------------------------------ guards
-- A reserved IMEI cannot leave in_stock through ANY other path
-- (POS sale, retailer credit sale, transfer, damage, claim...).
-- Only deliver_sales_order (app.sales_order_op='1') may move it,
-- and only to 'sold' via the invoice RPC. Service-role / SQL
-- work (auth.uid() IS NULL) is exempt, like the 0093/0116 guards.
CREATE OR REPLACE FUNCTION public.guard_sales_order_stock()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_order_no text;
BEGIN
  IF auth.uid() IS NOT NULL
     AND coalesce(current_setting('app.sales_order_op', true), '')
           <> '1'
     AND OLD.status = 'in_stock'
     AND NEW.status IS DISTINCT FROM OLD.status THEN
    SELECT o.order_no INTO v_order_no
      FROM public.sales_order_allocations al
      JOIN public.sales_orders o ON o.id = al.order_id
     WHERE al.inventory_item_id = OLD.id
       AND al.status = 'reserved'
     LIMIT 1;
    IF v_order_no IS NOT NULL THEN
      RAISE EXCEPTION
        'IMEI % is reserved for sales order % — release the allocation or deliver that order first',
        OLD.imei, v_order_no;
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_guard_sales_order_stock
  ON public.inventory_items;
CREATE TRIGGER trg_guard_sales_order_stock
  BEFORE UPDATE OF status ON public.inventory_items
  FOR EACH ROW EXECUTE FUNCTION public.guard_sales_order_stock();

-- Same block at line-insert time, so a sale/transfer fails with
-- the order named before any money/stock leg is written.
CREATE OR REPLACE FUNCTION public.guard_sales_order_line_item()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_order_no text; v_imei text;
BEGIN
  IF auth.uid() IS NOT NULL
     AND coalesce(current_setting('app.sales_order_op', true), '')
           <> '1'
     AND NEW.item_id IS NOT NULL THEN
    SELECT o.order_no, al.imei INTO v_order_no, v_imei
      FROM public.sales_order_allocations al
      JOIN public.sales_orders o ON o.id = al.order_id
     WHERE al.inventory_item_id = NEW.item_id
       AND al.status = 'reserved'
     LIMIT 1;
    IF v_order_no IS NOT NULL THEN
      RAISE EXCEPTION
        'IMEI % is reserved for sales order % — release the allocation or deliver that order first',
        v_imei, v_order_no;
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_guard_sales_order_sale_item
  ON public.sale_items;
CREATE TRIGGER trg_guard_sales_order_sale_item
  BEFORE INSERT ON public.sale_items
  FOR EACH ROW EXECUTE FUNCTION public.guard_sales_order_line_item();
DROP TRIGGER IF EXISTS trg_guard_sales_order_transfer_item
  ON public.transfer_items;
CREATE TRIGGER trg_guard_sales_order_transfer_item
  BEFORE INSERT ON public.transfer_items
  FOR EACH ROW EXECUTE FUNCTION public.guard_sales_order_line_item();

-- Order history is append-only (Super Admin delete of a
-- never-delivered order sets app.sales_order_op='delete').
CREATE OR REPLACE FUNCTION public.so_event_immutable_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF coalesce(current_setting('app.sales_order_op', true), '')
       = 'delete' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Sales order history is immutable';
END $$;
DROP TRIGGER IF EXISTS trg_sales_order_events_immutable
  ON public.sales_order_events;
CREATE TRIGGER trg_sales_order_events_immutable
  BEFORE UPDATE OR DELETE ON public.sales_order_events
  FOR EACH ROW EXECUTE FUNCTION public.so_event_immutable_guard();

-- ------------------------------------------------------------ RLS
ALTER TABLE public.sales_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_order_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_order_challans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_order_allocations
  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_order_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sales_orders, public.sales_order_lines,
  public.sales_order_challans, public.sales_order_allocations,
  public.sales_order_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.sales_orders, public.sales_order_lines,
  public.sales_order_challans, public.sales_order_allocations,
  public.sales_order_events TO authenticated;
GRANT ALL ON public.sales_orders, public.sales_order_lines,
  public.sales_order_challans, public.sales_order_allocations,
  public.sales_order_events TO service_role;

DROP POLICY IF EXISTS sales_orders_select_visible
  ON public.sales_orders;
CREATE POLICY sales_orders_select_visible ON public.sales_orders
  FOR SELECT TO authenticated
  USING (public.so_visible(auth.uid(), sr_user_id));
DROP POLICY IF EXISTS sales_order_lines_select_visible
  ON public.sales_order_lines;
CREATE POLICY sales_order_lines_select_visible
  ON public.sales_order_lines FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.sales_orders o
                  WHERE o.id = order_id
                    AND public.so_visible(auth.uid(),
                                          o.sr_user_id)));
DROP POLICY IF EXISTS sales_order_challans_select_visible
  ON public.sales_order_challans;
CREATE POLICY sales_order_challans_select_visible
  ON public.sales_order_challans FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.sales_orders o
                  WHERE o.id = order_id
                    AND public.so_visible(auth.uid(),
                                          o.sr_user_id)));
DROP POLICY IF EXISTS sales_order_allocations_select_visible
  ON public.sales_order_allocations;
CREATE POLICY sales_order_allocations_select_visible
  ON public.sales_order_allocations FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.sales_orders o
                  WHERE o.id = order_id
                    AND public.so_visible(auth.uid(),
                                          o.sr_user_id)));
DROP POLICY IF EXISTS sales_order_events_select_visible
  ON public.sales_order_events;
CREATE POLICY sales_order_events_select_visible
  ON public.sales_order_events FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.sales_orders o
                  WHERE o.id = order_id
                    AND public.so_visible(auth.uid(),
                                          o.sr_user_id)));

DO $$
DECLARE v_table text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication
              WHERE pubname = 'supabase_realtime') THEN
    FOREACH v_table IN ARRAY ARRAY['sales_orders',
      'sales_order_lines', 'sales_order_challans',
      'sales_order_allocations', 'sales_order_events'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_publication_tables
                      WHERE pubname = 'supabase_realtime'
                        AND schemaname = 'public'
                        AND tablename = v_table) THEN
        EXECUTE format(
          'ALTER PUBLICATION supabase_realtime ADD TABLE public.%I',
          v_table);
      END IF;
    END LOOP;
  END IF;
END $$;

-- ------------------------------------------------------------ create
-- Lines: [{product_id, qty, unit_price?}]. Price defaults to the
-- retailer price in force (0114), else the product sale price.
-- Below-minimum price needs a dealer approver + override reason
-- (same rule the invoice RPC re-checks at delivery). Stock is
-- NOT required to place an order (incoming stock can be ordered
-- against); availability is reported, allocation enforces it.
CREATE OR REPLACE FUNCTION public.create_sales_order(
  _assignment uuid, _lines jsonb, _valid_days integer,
  _note text, _override_reason text,
  _client_ref uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  a public.retailer_sr_assignments%ROWTYPE;
  r public.retailers%ROWTYPE;
  v_existing public.sales_orders%ROWTYPE;
  v_order uuid;
  v_order_no text;
  v_today date := public.retailer_dhaka_today();
  v_valid integer := coalesce(_valid_days, 7);
  v_subtotal numeric;
  v_discount numeric;
  v_total numeric;
  v_credit jsonb;
  rec record;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  -- Offline replay idempotency: the same client_ref returns the
  -- order it already created instead of a duplicate.
  IF _client_ref IS NOT NULL THEN
    SELECT * INTO v_existing FROM public.sales_orders
     WHERE client_ref = _client_ref;
    IF v_existing.id IS NOT NULL THEN
      IF v_existing.created_by IS DISTINCT FROM auth.uid()
         AND NOT public.so_can_manage(auth.uid()) THEN
        RAISE EXCEPTION 'This order reference belongs to another account'
          USING ERRCODE = '42501';
      END IF;
      RETURN jsonb_build_object('order_id', v_existing.id,
        'order_no', v_existing.order_no,
        'status', v_existing.status, 'total', v_existing.total,
        'valid_until', v_existing.valid_until,
        'duplicate', true);
    END IF;
  END IF;

  SELECT * INTO a FROM public.retailer_sr_assignments
   WHERE id = _assignment FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Assignment not found'; END IF;
  IF auth.uid() IS DISTINCT FROM a.sr_user_id
     AND NOT public.so_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only the assigned SR or a dealer approver can order for this retailer'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO r FROM public.retailers
   WHERE id = a.retailer_id FOR UPDATE;
  IF r.approval_status <> 'approved' OR r.status <> 'active' THEN
    RAISE EXCEPTION 'Retailer is not approved and active';
  END IF;
  IF NOT a.active THEN
    RAISE EXCEPTION 'This SR assignment is not active';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sr_profiles
              WHERE user_id = a.sr_user_id AND NOT active) THEN
    RAISE EXCEPTION 'This SR profile is not active';
  END IF;
  IF v_valid < 1 OR v_valid > 90 THEN
    RAISE EXCEPTION 'Order validity must be 1 to 90 days';
  END IF;
  IF _lines IS NULL OR jsonb_typeof(_lines) <> 'array'
     OR jsonb_array_length(_lines) = 0 THEN
    RAISE EXCEPTION 'Add at least one product line';
  END IF;

  -- Validate + price every line before writing anything.
  FOR rec IN
    SELECT (e->>'product_id')::uuid AS product_id,
           sum(coalesce((e->>'qty')::integer, 0)) AS qty,
           count(DISTINCT nullif(e->>'unit_price', '')) AS prices,
           min(nullif(e->>'unit_price', '')::numeric) AS unit_price
      FROM jsonb_array_elements(_lines) e
     GROUP BY (e->>'product_id')::uuid
  LOOP
    DECLARE
      p public.products%ROWTYPE;
      pp public.product_prices%ROWTYPE;
      v_price numeric;
    BEGIN
      IF rec.product_id IS NULL OR rec.qty IS NULL OR rec.qty <= 0 THEN
        RAISE EXCEPTION 'Every line needs a product and a quantity above zero';
      END IF;
      IF rec.prices > 1 THEN
        RAISE EXCEPTION 'The same product was added at two prices — use one line';
      END IF;
      SELECT * INTO p FROM public.products WHERE id = rec.product_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
      IF lower(trim(p.brand)) <> lower(trim(a.brand)) THEN
        RAISE EXCEPTION 'Product % is % brand, this assignment is %',
          trim(p.brand || ' ' || p.model), p.brand, a.brand;
      END IF;
      pp := public.price_effective_row(rec.product_id, v_today);
      v_price := coalesce(rec.unit_price, pp.retailer_price,
                          p.sale_price);
      IF coalesce(v_price, 0) <= 0 THEN
        RAISE EXCEPTION 'Price for % must be greater than zero',
          trim(p.brand || ' ' || p.model);
      END IF;
      IF pp.min_price IS NOT NULL AND pp.min_price > 0
         AND v_price < pp.min_price THEN
        IF NOT public.so_can_manage(auth.uid()) THEN
          RAISE EXCEPTION
            'Below minimum selling price (%): a dealer approver must place this order with an override reason',
            pp.min_price USING ERRCODE = '42501';
        END IF;
        IF coalesce(trim(_override_reason), '') = '' THEN
          RAISE EXCEPTION
            'Below minimum selling price (%): give an override reason',
            pp.min_price;
        END IF;
      END IF;
    END;
  END LOOP;

  SELECT sum(x.qty * x.price) INTO v_subtotal
    FROM (
      SELECT sum(coalesce((e->>'qty')::integer, 0)) AS qty,
             coalesce(min(nullif(e->>'unit_price', '')::numeric),
                      (public.price_effective_row(
                         (e->>'product_id')::uuid, v_today)
                       ).retailer_price,
                      p.sale_price) AS price
        FROM jsonb_array_elements(_lines) e
        JOIN public.products p
          ON p.id = (e->>'product_id')::uuid
       GROUP BY (e->>'product_id')::uuid, p.sale_price
    ) x;
  v_discount := round(v_subtotal * r.discount_pct / 100, 2);
  v_total := v_subtotal - v_discount;
  IF coalesce(v_total, 0) <= 0 THEN
    RAISE EXCEPTION 'Order total must be greater than zero';
  END IF;

  INSERT INTO public.sales_orders (
    assignment_id, retailer_id, sr_user_id, branch_id, brand,
    order_date, valid_until, subtotal, discount_pct, discount,
    total, note, approval_override_reason, client_ref,
    created_by)
  VALUES (a.id, r.id, a.sr_user_id,
          public.dealer_house_branch(), a.brand,
          v_today, v_today + v_valid, v_subtotal,
          r.discount_pct, v_discount, v_total,
          nullif(trim(coalesce(_note, '')), ''),
          nullif(trim(coalesce(_override_reason, '')), ''),
          _client_ref, auth.uid())
  RETURNING id, order_no INTO v_order, v_order_no;

  INSERT INTO public.sales_order_lines
    (order_id, product_id, product_label, qty_ordered, unit_price)
  SELECT v_order, p.id,
         trim(p.brand || ' ' || p.model
              || coalesce(' ' || nullif(trim(p.variant), ''), '')),
         sum(coalesce((e->>'qty')::integer, 0)),
         coalesce(min(nullif(e->>'unit_price', '')::numeric),
                  (public.price_effective_row(p.id, v_today)
                   ).retailer_price,
                  p.sale_price)
    FROM jsonb_array_elements(_lines) e
    JOIN public.products p ON p.id = (e->>'product_id')::uuid
   GROUP BY p.id, p.brand, p.model, p.variant, p.sale_price;

  v_credit := public.so_credit_check(r.id, v_total, v_order);
  UPDATE public.sales_orders SET
    credit_limit_snapshot =
      (v_credit->>'credit_limit')::numeric,
    balance_snapshot = (v_credit->>'balance')::numeric,
    pending_orders_snapshot =
      (v_credit->>'pending_orders_value')::numeric,
    overdue_snapshot = (v_credit->>'overdue')::boolean
   WHERE id = v_order;

  PERFORM public.so_event(v_order, 'created', NULL,
    'pending_approval', _note,
    jsonb_build_object('total', v_total, 'credit', v_credit));
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'create_sales_order',
          jsonb_build_object('order', v_order,
            'order_no', v_order_no, 'assignment', a.id,
            'retailer', r.id, 'sr', a.sr_user_id,
            'total', v_total, 'valid_until', v_today + v_valid,
            'credit', v_credit));
  RETURN jsonb_build_object('order_id', v_order,
    'order_no', v_order_no, 'status', 'pending_approval',
    'subtotal', v_subtotal, 'discount', v_discount,
    'total', v_total, 'valid_until', v_today + v_valid,
    'credit', v_credit, 'duplicate', false);
END $$;
REVOKE ALL ON FUNCTION public.create_sales_order(
  uuid, jsonb, integer, text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_sales_order(
  uuid, jsonb, integer, text, text, uuid) TO authenticated;

-- ------------------------------------------------------------ approve
CREATE OR REPLACE FUNCTION public.approve_sales_order(
  _order uuid, _approve boolean, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  o public.sales_orders%ROWTYPE;
  v_credit jsonb;
  v_remaining numeric;
BEGIN
  IF NOT public.so_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only Dealer Admin, Dealer Manager or Super Admin can approve sales orders'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO o FROM public.sales_orders
   WHERE id = _order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sales order not found'; END IF;
  IF public.so_expire_one(_order) THEN
    RAISE EXCEPTION 'This order expired on % — create a new order',
      o.valid_until;
  END IF;
  IF o.status <> 'pending_approval' THEN
    RAISE EXCEPTION 'Only a pending order can be approved or rejected (this one is %)',
      o.status;
  END IF;
  IF NOT _approve THEN
    IF coalesce(trim(_reason), '') = '' THEN
      RAISE EXCEPTION 'A rejection reason is required';
    END IF;
    UPDATE public.sales_orders SET
      status = 'rejected', rejected_by = auth.uid(),
      rejected_at = now(), rejection_reason = trim(_reason),
      updated_at = now()
     WHERE id = _order;
    PERFORM public.so_event(_order, 'rejected', o.status,
      'rejected', _reason, '{}'::jsonb);
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'reject_sales_order',
            jsonb_build_object('order', _order,
              'order_no', o.order_no, 'reason', trim(_reason)));
    RETURN jsonb_build_object('order_id', _order,
      'order_no', o.order_no, 'status', 'rejected');
  END IF;

  v_remaining := public.so_remaining_value(_order);
  v_credit := public.so_credit_check(o.retailer_id, v_remaining,
                                     _order);
  IF (v_credit->>'needs_override')::boolean
     AND coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION
      'Credit check failed (limit %, balance %, other approved orders %, overdue %) — give an override reason to approve',
      v_credit->>'credit_limit', v_credit->>'balance',
      v_credit->>'pending_orders_value', v_credit->>'overdue';
  END IF;
  UPDATE public.sales_orders SET
    status = 'approved', approved_by = auth.uid(),
    approved_at = now(),
    approval_override_reason = coalesce(
      nullif(trim(coalesce(_reason, '')), ''),
      approval_override_reason),
    credit_limit_snapshot =
      (v_credit->>'credit_limit')::numeric,
    balance_snapshot = (v_credit->>'balance')::numeric,
    pending_orders_snapshot =
      (v_credit->>'pending_orders_value')::numeric,
    overdue_snapshot = (v_credit->>'overdue')::boolean,
    updated_at = now()
   WHERE id = _order;
  PERFORM public.so_event(_order, 'approved', o.status,
    'approved', _reason,
    jsonb_build_object('credit', v_credit));
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'approve_sales_order',
          jsonb_build_object('order', _order,
            'order_no', o.order_no, 'total', o.total,
            'override_reason', nullif(trim(coalesce(_reason,'')), ''),
            'credit', v_credit));
  RETURN jsonb_build_object('order_id', _order,
    'order_no', o.order_no, 'status', 'approved',
    'credit', v_credit);
END $$;
REVOKE ALL ON FUNCTION public.approve_sales_order(
  uuid, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_sales_order(
  uuid, boolean, text) TO authenticated;

-- ------------------------------------------------------------ allocate
-- Shared allocation core (manual IMEI list and auto-pick both
-- land here). Caller holds the order lock and has checked the
-- order is approved/partial and unexpired.
CREATE OR REPLACE FUNCTION public.so_allocate_items(
  _order uuid, _item_ids uuid[])
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  o public.sales_orders%ROWTYPE;
  v_ids uuid[];
  v_bad text;
  v_count integer := 0;
  rec record;
BEGIN
  SELECT * INTO o FROM public.sales_orders WHERE id = _order;
  SELECT array_agg(DISTINCT x) INTO v_ids
    FROM unnest(coalesce(_item_ids, '{}'::uuid[])) x
   WHERE x IS NOT NULL;
  IF v_ids IS NULL OR array_length(v_ids, 1) IS NULL THEN
    RETURN 0;
  END IF;
  -- Lock stock rows in id order (deadlock-safe, same as sales).
  PERFORM 1 FROM public.inventory_items
   WHERE id = ANY (v_ids) ORDER BY id FOR UPDATE;

  SELECT string_agg(x.label, ', ' ORDER BY x.label) INTO v_bad
    FROM (
      SELECT CASE
               WHEN i.id IS NULL THEN
                 w.item_id::text || ' (item no longer exists)'
               WHEN i.status <> 'in_stock' THEN
                 i.imei || ' (already ' || i.status || ')'
               WHEN NOT b.is_dealer_house THEN
                 i.imei || ' (not in dealer-house stock)'
               WHEN o.branch_id IS NOT NULL
                    AND i.branch_id <> o.branch_id THEN
                 i.imei || ' (at another dealer-house branch)'
               WHEN lower(trim(p.brand))
                    <> lower(trim(o.brand)) THEN
                 i.imei || ' (brand ' || p.brand
                   || ' does not match order brand '
                   || o.brand || ')'
               WHEN EXISTS (
                      SELECT 1
                        FROM public.sales_order_allocations al
                       WHERE al.inventory_item_id = i.id
                         AND al.status = 'reserved') THEN
                 i.imei || ' (already reserved for another order)'
               WHEN NOT EXISTS (
                      SELECT 1 FROM public.sales_order_lines l
                       WHERE l.order_id = o.id
                         AND l.product_id = i.product_id) THEN
                 i.imei || ' (product is not on this order)'
               ELSE NULL END AS label
        FROM unnest(v_ids) AS w(item_id)
        LEFT JOIN public.inventory_items i ON i.id = w.item_id
        LEFT JOIN public.branches b ON b.id = i.branch_id
        LEFT JOIN public.products p ON p.id = i.product_id
    ) x WHERE x.label IS NOT NULL;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot allocate: %', v_bad;
  END IF;

  -- Per-line headroom: ordered - delivered - already reserved.
  FOR rec IN
    SELECT l.id AS line_id, l.product_label,
           l.qty_ordered - l.qty_delivered
             - (SELECT count(*)
                  FROM public.sales_order_allocations al
                 WHERE al.line_id = l.id
                   AND al.status = 'reserved') AS headroom,
           count(i.id) AS wanted
      FROM public.sales_order_lines l
      LEFT JOIN public.inventory_items i
        ON i.product_id = l.product_id AND i.id = ANY (v_ids)
     WHERE l.order_id = o.id
     GROUP BY l.id, l.product_label, l.qty_ordered,
              l.qty_delivered
  LOOP
    IF rec.wanted > rec.headroom THEN
      RAISE EXCEPTION
        'Line % has room for % more IMEI(s), % selected',
        rec.product_label, greatest(rec.headroom, 0), rec.wanted;
    END IF;
  END LOOP;

  INSERT INTO public.sales_order_allocations
    (order_id, line_id, inventory_item_id, imei, reserved_by)
  SELECT o.id, l.id, i.id, i.imei, auth.uid()
    FROM public.inventory_items i
    JOIN public.sales_order_lines l
      ON l.order_id = o.id AND l.product_id = i.product_id
   WHERE i.id = ANY (v_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;

  IF o.branch_id IS NULL AND v_count > 0 THEN
    UPDATE public.sales_orders SET branch_id = (
      SELECT i.branch_id FROM public.inventory_items i
       WHERE i.id = ANY (v_ids) ORDER BY i.id LIMIT 1),
      updated_at = now()
     WHERE id = o.id;
  END IF;
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION public.so_allocate_items(uuid, uuid[])
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.so_order_for_allocate(_order uuid)
RETURNS public.sales_orders LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE o public.sales_orders%ROWTYPE;
BEGIN
  IF NOT public.so_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only Dealer Admin, Dealer Manager or Super Admin can allocate IMEIs'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO o FROM public.sales_orders
   WHERE id = _order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sales order not found'; END IF;
  IF public.so_expire_one(_order) THEN
    RAISE EXCEPTION 'This order expired on % — create a new order',
      o.valid_until;
  END IF;
  IF o.status NOT IN ('approved','partially_invoiced') THEN
    RAISE EXCEPTION 'Only an approved order can reserve IMEIs (this one is %)',
      o.status;
  END IF;
  RETURN o;
END $$;
REVOKE ALL ON FUNCTION public.so_order_for_allocate(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.allocate_sales_order_items(
  _order uuid, _item_ids uuid[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE o public.sales_orders%ROWTYPE; v_count integer;
BEGIN
  o := public.so_order_for_allocate(_order);
  IF _item_ids IS NULL OR array_length(_item_ids, 1) IS NULL THEN
    RAISE EXCEPTION 'Select at least one IMEI to allocate';
  END IF;
  v_count := public.so_allocate_items(_order, _item_ids);
  PERFORM public.so_event(_order, 'allocated', o.status, o.status,
    NULL, jsonb_build_object('allocated', v_count,
      'imeis', (SELECT coalesce(jsonb_agg(imei ORDER BY imei),
                                 '[]'::jsonb)
                  FROM public.sales_order_allocations
                 WHERE order_id = _order AND status = 'reserved'
                   AND inventory_item_id = ANY (_item_ids))));
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'allocate_sales_order_items',
          jsonb_build_object('order', _order,
            'order_no', o.order_no, 'allocated', v_count));
  RETURN jsonb_build_object('order_id', _order,
    'order_no', o.order_no, 'allocated', v_count,
    'reserved_total', (SELECT count(*)
                         FROM public.sales_order_allocations
                        WHERE order_id = _order
                          AND status = 'reserved'));
END $$;
REVOKE ALL ON FUNCTION public.allocate_sales_order_items(
  uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.allocate_sales_order_items(
  uuid, uuid[]) TO authenticated;

-- Auto-pick oldest dealer-house stock per line up to the
-- remaining unallocated qty (skips reserved IMEIs).
CREATE OR REPLACE FUNCTION public.allocate_sales_order_auto(
  _order uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  o public.sales_orders%ROWTYPE;
  v_ids uuid[] := '{}';
  v_count integer;
  rec record;
BEGIN
  o := public.so_order_for_allocate(_order);
  FOR rec IN
    SELECT l.product_id,
           l.qty_ordered - l.qty_delivered
             - (SELECT count(*)
                  FROM public.sales_order_allocations al
                 WHERE al.line_id = l.id
                   AND al.status = 'reserved') AS headroom
      FROM public.sales_order_lines l
     WHERE l.order_id = _order
  LOOP
    IF rec.headroom > 0 THEN
      v_ids := v_ids || coalesce((
        SELECT array_agg(i.id)
          FROM (
            SELECT i.id FROM public.inventory_items i
            JOIN public.branches b ON b.id = i.branch_id
           WHERE i.product_id = rec.product_id
             AND i.status = 'in_stock'
             AND b.is_dealer_house
             AND (o.branch_id IS NULL
                  OR i.branch_id = o.branch_id)
             AND NOT EXISTS (
                   SELECT 1
                     FROM public.sales_order_allocations al
                    WHERE al.inventory_item_id = i.id
                      AND al.status = 'reserved')
           ORDER BY i.created_at, i.id
           LIMIT rec.headroom) i), '{}'::uuid[]);
    END IF;
  END LOOP;
  IF array_length(v_ids, 1) IS NULL THEN
    RAISE EXCEPTION 'No unreserved dealer-house stock available for the remaining lines';
  END IF;
  v_count := public.so_allocate_items(_order, v_ids);
  PERFORM public.so_event(_order, 'allocated', o.status, o.status,
    'Auto-allocated oldest stock',
    jsonb_build_object('allocated', v_count, 'auto', true));
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'allocate_sales_order_auto',
          jsonb_build_object('order', _order,
            'order_no', o.order_no, 'allocated', v_count));
  RETURN jsonb_build_object('order_id', _order,
    'order_no', o.order_no, 'allocated', v_count,
    'reserved_total', (SELECT count(*)
                         FROM public.sales_order_allocations
                        WHERE order_id = _order
                          AND status = 'reserved'));
END $$;
REVOKE ALL ON FUNCTION public.allocate_sales_order_auto(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.allocate_sales_order_auto(uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.release_sales_order_allocation(
  _allocation uuid, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  al public.sales_order_allocations%ROWTYPE;
  o public.sales_orders%ROWTYPE;
BEGIN
  IF NOT public.so_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only Dealer Admin, Dealer Manager or Super Admin can release allocations'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO al FROM public.sales_order_allocations
   WHERE id = _allocation FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Allocation not found'; END IF;
  IF al.status <> 'reserved' THEN
    RAISE EXCEPTION 'Only a reserved allocation can be released (this one is %)',
      al.status;
  END IF;
  SELECT * INTO o FROM public.sales_orders
   WHERE id = al.order_id FOR UPDATE;
  UPDATE public.sales_order_allocations SET
    status = 'released', released_at = now(),
    release_reason = nullif(trim(coalesce(_reason, '')), '')
   WHERE id = _allocation;
  PERFORM public.so_event(al.order_id, 'released', o.status,
    o.status, _reason,
    jsonb_build_object('imei', al.imei));
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'release_sales_order_allocation',
          jsonb_build_object('order', al.order_id,
            'order_no', o.order_no, 'imei', al.imei,
            'reason', nullif(trim(coalesce(_reason,'')), '')));
  RETURN jsonb_build_object('order_id', al.order_id,
    'order_no', o.order_no, 'imei', al.imei,
    'status', 'released');
END $$;
REVOKE ALL ON FUNCTION public.release_sales_order_allocation(
  uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_sales_order_allocation(
  uuid, text) TO authenticated;

-- ------------------------------------------------------------ deliver
-- Challan + invoice in ONE transaction: the delivered IMEIs go
-- through the existing create_retailer_credit_sale RPC, so
-- stock, retailer ledger, paid-at-sale collection and policy
-- accrual are written exactly once by the existing flow (no
-- duplicate legs here). Partial delivery = pass a subset of
-- the reserved allocation ids (NULL = all reserved).
CREATE OR REPLACE FUNCTION public.deliver_sales_order(
  _order uuid, _allocation_ids uuid[], _paid numeric,
  _method text, _override_reason text, _receiver_name text,
  _vehicle text, _note text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  o public.sales_orders%ROWTYPE;
  v_alloc uuid[];
  v_items jsonb;
  v_gross numeric;
  v_qty integer;
  v_sale jsonb;
  v_sale_id uuid;
  v_challan uuid;
  v_challan_no text;
  v_override text;
  v_status text;
  v_remaining_qty integer;
BEGIN
  SELECT * INTO o FROM public.sales_orders
   WHERE id = _order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sales order not found'; END IF;
  IF auth.uid() IS DISTINCT FROM o.sr_user_id
     AND NOT public.so_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only the assigned SR or a dealer approver can deliver this order'
      USING ERRCODE = '42501';
  END IF;
  IF public.so_expire_one(_order) THEN
    RAISE EXCEPTION 'This order expired on % — create a new order',
      o.valid_until;
  END IF;
  IF o.status NOT IN ('approved','partially_invoiced') THEN
    RAISE EXCEPTION 'Only an approved order can be delivered (this one is %)',
      o.status;
  END IF;

  SELECT array_agg(al.id ORDER BY al.imei), count(*),
         sum(l.unit_price),
         jsonb_agg(jsonb_build_object(
           'item_id', al.inventory_item_id,
           'price', l.unit_price) ORDER BY al.imei)
    INTO v_alloc, v_qty, v_gross, v_items
    FROM public.sales_order_allocations al
    JOIN public.sales_order_lines l ON l.id = al.line_id
   WHERE al.order_id = _order AND al.status = 'reserved'
     AND (_allocation_ids IS NULL
          OR al.id = ANY (_allocation_ids));
  IF coalesce(v_qty, 0) = 0 THEN
    RAISE EXCEPTION 'Allocate IMEIs first — nothing reserved to deliver';
  END IF;
  IF _allocation_ids IS NOT NULL
     AND v_qty <> (SELECT count(DISTINCT x)
                     FROM unnest(_allocation_ids) x) THEN
    RAISE EXCEPTION 'Some selected allocations are not reserved on this order';
  END IF;

  -- Approval override (credit / below-minimum) carries into the
  -- invoice unless the deliverer gives a fresh reason. The
  -- invoice RPC still re-checks limit/overdue/price itself, and
  -- an SR delivering into an override situation is refused
  -- there (approver + reason required), exactly as a direct sale.
  v_override := coalesce(
    nullif(trim(coalesce(_override_reason, '')), ''),
    o.approval_override_reason);

  PERFORM set_config('app.sales_order_op', '1', true);
  BEGIN
    v_sale := public.create_retailer_credit_sale(
      o.assignment_id, v_items, coalesce(_paid, 0), _method,
      v_override,
      coalesce(nullif(trim(coalesce(_note, '')), ''),
               'Sales order ' || o.order_no));
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('app.sales_order_op', '', true);
    RAISE;
  END;
  PERFORM set_config('app.sales_order_op', '', true);
  v_sale_id := (v_sale->>'sale_id')::uuid;

  INSERT INTO public.sales_order_challans (
    order_id, sale_id, invoice_no, qty, gross_value, net_value,
    receiver_name, vehicle, note, issued_by)
  VALUES (_order, v_sale_id, v_sale->>'invoice_no', v_qty,
          v_gross, (v_sale->>'total')::numeric,
          nullif(trim(coalesce(_receiver_name, '')), ''),
          nullif(trim(coalesce(_vehicle, '')), ''),
          nullif(trim(coalesce(_note, '')), ''), auth.uid())
  RETURNING id, challan_no INTO v_challan, v_challan_no;

  UPDATE public.sales_order_allocations SET
    status = 'delivered', sale_id = v_sale_id,
    challan_id = v_challan, delivered_at = now()
   WHERE id = ANY (v_alloc);

  UPDATE public.sales_order_lines l SET
    qty_delivered = l.qty_delivered + d.qty
    FROM (SELECT line_id, count(*)::integer AS qty
            FROM public.sales_order_allocations
           WHERE id = ANY (v_alloc) GROUP BY line_id) d
   WHERE l.id = d.line_id;

  SELECT coalesce(sum(qty_ordered - qty_delivered), 0)
    INTO v_remaining_qty
    FROM public.sales_order_lines WHERE order_id = _order;
  v_status := CASE WHEN v_remaining_qty = 0 THEN 'completed'
                   ELSE 'partially_invoiced' END;
  UPDATE public.sales_orders SET status = v_status,
    updated_at = now() WHERE id = _order;

  PERFORM public.so_event(_order, 'delivered', o.status, v_status,
    _note, jsonb_build_object('challan_no', v_challan_no,
      'invoice_no', v_sale->>'invoice_no', 'qty', v_qty,
      'total', (v_sale->>'total')::numeric,
      'remaining_qty', v_remaining_qty));
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'deliver_sales_order',
          jsonb_build_object('order', _order,
            'order_no', o.order_no, 'challan_no', v_challan_no,
            'sale', v_sale_id,
            'invoice_no', v_sale->>'invoice_no', 'qty', v_qty,
            'total', (v_sale->>'total')::numeric,
            'paid', coalesce(_paid, 0),
            'remaining_qty', v_remaining_qty));
  RETURN jsonb_build_object('order_id', _order,
    'order_no', o.order_no, 'status', v_status,
    'challan_id', v_challan, 'challan_no', v_challan_no,
    'sale_id', v_sale_id, 'invoice_no', v_sale->>'invoice_no',
    'qty', v_qty, 'total', (v_sale->>'total')::numeric,
    'discount', (v_sale->>'discount')::numeric,
    'due_date', v_sale->>'due_date',
    'balance', (v_sale->>'balance')::numeric,
    'remaining_qty', v_remaining_qty,
    'policy_accruals', v_sale->'policy_accruals');
END $$;
REVOKE ALL ON FUNCTION public.deliver_sales_order(
  uuid, uuid[], numeric, text, text, text, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.deliver_sales_order(
  uuid, uuid[], numeric, text, text, text, text, text)
  TO authenticated;

-- ------------------------------------------------------------ cancel
CREATE OR REPLACE FUNCTION public.cancel_sales_order(
  _order uuid, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  o public.sales_orders%ROWTYPE;
  v_released integer;
  v_delivered integer;
BEGIN
  SELECT * INTO o FROM public.sales_orders
   WHERE id = _order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sales order not found'; END IF;
  IF auth.uid() IS DISTINCT FROM o.sr_user_id
     AND NOT public.so_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only the assigned SR or a dealer approver can cancel this order'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A cancellation reason is required';
  END IF;
  IF NOT public.so_is_open(o.status) THEN
    RAISE EXCEPTION 'This order is already % and cannot be cancelled',
      o.status;
  END IF;
  SELECT coalesce(sum(qty_delivered), 0) INTO v_delivered
    FROM public.sales_order_lines WHERE order_id = _order;
  IF v_delivered > 0 AND NOT public.so_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Part of this order is already invoiced — a dealer approver must cancel the rest'
      USING ERRCODE = '42501';
  END IF;
  UPDATE public.sales_order_allocations SET
    status = 'released', released_at = now(),
    release_reason = 'Order cancelled: ' || trim(_reason)
   WHERE order_id = _order AND status = 'reserved';
  GET DIAGNOSTICS v_released = ROW_COUNT;
  UPDATE public.sales_orders SET
    status = 'cancelled', cancelled_by = auth.uid(),
    cancelled_at = now(), cancel_reason = trim(_reason),
    updated_at = now()
   WHERE id = _order;
  PERFORM public.so_event(_order, 'cancelled', o.status,
    'cancelled', _reason,
    jsonb_build_object('released_allocations', v_released,
                       'delivered_qty', v_delivered));
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'cancel_sales_order',
          jsonb_build_object('order', _order,
            'order_no', o.order_no, 'reason', trim(_reason),
            'released_allocations', v_released,
            'delivered_qty', v_delivered));
  RETURN jsonb_build_object('order_id', _order,
    'order_no', o.order_no, 'status', 'cancelled',
    'released_allocations', v_released);
END $$;
REVOKE ALL ON FUNCTION public.cancel_sales_order(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_sales_order(uuid, text)
  TO authenticated;

-- ------------------------------------------------------------ expire
CREATE OR REPLACE FUNCTION public.expire_sales_orders()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_id uuid; v_count integer := 0;
BEGIN
  IF NOT public.so_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only Dealer Admin, Dealer Manager or Super Admin can expire sales orders'
      USING ERRCODE = '42501';
  END IF;
  FOR v_id IN
    SELECT id FROM public.sales_orders
     WHERE public.so_is_open(status)
       AND valid_until < public.so_today()
     ORDER BY valid_until, id
     FOR UPDATE
  LOOP
    IF public.so_expire_one(v_id) THEN
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('expired', v_count);
END $$;
REVOKE ALL ON FUNCTION public.expire_sales_orders()
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.expire_sales_orders()
  TO authenticated;

-- ------------------------------------------------- super admin edit
-- Pending orders only (nothing allocated/invoiced yet); lines
-- are replaced wholesale and totals recomputed with the
-- retailer's current discount pct. Reason + old/new audit.
CREATE OR REPLACE FUNCTION public.update_sales_order(
  _order uuid, _lines jsonb, _valid_days integer,
  _note text, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  o public.sales_orders%ROWTYPE;
  r public.retailers%ROWTYPE;
  v_subtotal numeric;
  v_discount numeric;
  v_total numeric;
  rec record;
BEGIN
  IF NOT public.so_is_super(auth.uid()) THEN
    RAISE EXCEPTION 'Only Super Admin can edit a sales order'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'An edit reason is required';
  END IF;
  SELECT * INTO o FROM public.sales_orders
   WHERE id = _order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sales order not found'; END IF;
  IF o.status <> 'pending_approval' THEN
    RAISE EXCEPTION 'Only a pending order can be edited (this one is %)',
      o.status;
  END IF;
  IF _lines IS NULL OR jsonb_typeof(_lines) <> 'array'
     OR jsonb_array_length(_lines) = 0 THEN
    RAISE EXCEPTION 'Add at least one product line';
  END IF;
  SELECT * INTO r FROM public.retailers WHERE id = o.retailer_id;

  FOR rec IN
    SELECT (e->>'product_id')::uuid AS product_id,
           sum(coalesce((e->>'qty')::integer, 0)) AS qty,
           min(nullif(e->>'unit_price', '')::numeric) AS unit_price
      FROM jsonb_array_elements(_lines) e
     GROUP BY (e->>'product_id')::uuid
  LOOP
    DECLARE p public.products%ROWTYPE;
    BEGIN
      IF rec.product_id IS NULL OR coalesce(rec.qty, 0) <= 0 THEN
        RAISE EXCEPTION 'Every line needs a product and a quantity above zero';
      END IF;
      SELECT * INTO p FROM public.products
       WHERE id = rec.product_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
      IF lower(trim(p.brand)) <> lower(trim(o.brand)) THEN
        RAISE EXCEPTION 'Product % is % brand, this order is %',
          trim(p.brand || ' ' || p.model), p.brand, o.brand;
      END IF;
      IF coalesce(rec.unit_price,
                  (public.price_effective_row(rec.product_id,
                     public.so_today())).retailer_price,
                  p.sale_price, 0) <= 0 THEN
        RAISE EXCEPTION 'Price for % must be greater than zero',
          trim(p.brand || ' ' || p.model);
      END IF;
    END;
  END LOOP;

  DELETE FROM public.sales_order_lines WHERE order_id = _order;
  INSERT INTO public.sales_order_lines
    (order_id, product_id, product_label, qty_ordered, unit_price)
  SELECT _order, p.id,
         trim(p.brand || ' ' || p.model
              || coalesce(' ' || nullif(trim(p.variant), ''), '')),
         sum(coalesce((e->>'qty')::integer, 0)),
         coalesce(min(nullif(e->>'unit_price', '')::numeric),
                  (public.price_effective_row(p.id,
                     public.so_today())).retailer_price,
                  p.sale_price)
    FROM jsonb_array_elements(_lines) e
    JOIN public.products p ON p.id = (e->>'product_id')::uuid
   GROUP BY p.id, p.brand, p.model, p.variant, p.sale_price;

  SELECT sum(qty_ordered * unit_price) INTO v_subtotal
    FROM public.sales_order_lines WHERE order_id = _order;
  v_discount := round(v_subtotal * r.discount_pct / 100, 2);
  v_total := v_subtotal - v_discount;
  UPDATE public.sales_orders SET
    subtotal = v_subtotal, discount_pct = r.discount_pct,
    discount = v_discount, total = v_total,
    valid_until = CASE WHEN _valid_days IS NULL THEN valid_until
                       ELSE order_date
                            + greatest(least(_valid_days, 90), 1)
                  END,
    note = coalesce(nullif(trim(coalesce(_note, '')), ''), note),
    updated_at = now()
   WHERE id = _order;
  PERFORM public.so_event(_order, 'edited', o.status, o.status,
    _reason, jsonb_build_object('old_total', o.total,
                                'new_total', v_total));
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'update_sales_order',
          jsonb_build_object('order', _order,
            'order_no', o.order_no, 'reason', trim(_reason),
            'old_total', o.total, 'new_total', v_total));
  RETURN jsonb_build_object('order_id', _order,
    'order_no', o.order_no, 'status', o.status,
    'total', v_total);
END $$;
REVOKE ALL ON FUNCTION public.update_sales_order(
  uuid, jsonb, integer, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_sales_order(
  uuid, jsonb, integer, text, text) TO authenticated;

-- ------------------------------------------------ super admin delete
-- Never-delivered orders only; delivered/invoiced history can
-- never be deleted (cancel the remainder instead).
CREATE OR REPLACE FUNCTION public.delete_sales_order(
  _order uuid, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  o public.sales_orders%ROWTYPE;
  v_snapshot jsonb;
BEGIN
  IF NOT public.so_is_super(auth.uid()) THEN
    RAISE EXCEPTION 'Only Super Admin can delete a sales order'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A delete reason is required';
  END IF;
  SELECT * INTO o FROM public.sales_orders
   WHERE id = _order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sales order not found'; END IF;
  IF EXISTS (SELECT 1 FROM public.sales_order_allocations
              WHERE order_id = _order AND status = 'delivered')
     OR EXISTS (SELECT 1 FROM public.sales_order_challans
                 WHERE order_id = _order) THEN
    RAISE EXCEPTION 'This order has deliveries/invoices and cannot be deleted — cancel the remainder instead';
  END IF;
  v_snapshot := jsonb_build_object('order_no', o.order_no,
    'status', o.status, 'total', o.total,
    'retailer', o.retailer_id, 'sr', o.sr_user_id,
    'brand', o.brand, 'order_date', o.order_date);
  UPDATE public.sales_order_allocations SET
    status = 'released', released_at = now(),
    release_reason = 'Order deleted: ' || trim(_reason)
   WHERE order_id = _order AND status = 'reserved';
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'delete_sales_order',
          jsonb_build_object('order', _order,
            'reason', trim(_reason), 'snapshot', v_snapshot));
  PERFORM set_config('app.sales_order_op', 'delete', true);
  DELETE FROM public.sales_orders WHERE id = _order;
  PERFORM set_config('app.sales_order_op', '', true);
  RETURN jsonb_build_object('order_id', _order,
    'order_no', o.order_no, 'deleted', true);
END $$;
REVOKE ALL ON FUNCTION public.delete_sales_order(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_sales_order(uuid, text)
  TO authenticated;

-- ------------------------------------------------------------ reads
CREATE OR REPLACE FUNCTION public.so_row_json(_order uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE o public.sales_orders%ROWTYPE; v jsonb;
BEGIN
  SELECT * INTO o FROM public.sales_orders WHERE id = _order;
  IF o.id IS NULL THEN RETURN NULL; END IF;
  SELECT jsonb_build_object(
    'id', o.id, 'order_no', o.order_no, 'status', o.status,
    'assignment_id', o.assignment_id,
    'retailer_id', o.retailer_id,
    'retailer_name', (SELECT shop_name FROM public.retailers
                       WHERE id = o.retailer_id),
    'retailer_phone', (SELECT phone FROM public.retailers
                        WHERE id = o.retailer_id),
    'sr_user_id', o.sr_user_id,
    'sr_name', (SELECT coalesce(nullif(trim(full_name), ''),
                                email)
                  FROM public.profiles WHERE id = o.sr_user_id),
    'branch_id', o.branch_id,
    'branch_name', (SELECT name FROM public.branches
                     WHERE id = o.branch_id),
    'brand', o.brand,
    'order_date', o.order_date, 'valid_until', o.valid_until,
    'age_days', greatest(public.so_today() - o.order_date, 0),
    'days_to_expiry', o.valid_until - public.so_today(),
    'subtotal', o.subtotal, 'discount_pct', o.discount_pct,
    'discount', o.discount, 'total', o.total,
    'remaining_value', public.so_remaining_value(o.id),
    'note', o.note,
    'credit', public.so_credit_check(o.retailer_id,
                public.so_remaining_value(o.id), o.id),
    'approved_by', o.approved_by, 'approved_at', o.approved_at,
    'approval_override_reason', o.approval_override_reason,
    'rejection_reason', o.rejection_reason,
    'cancel_reason', o.cancel_reason,
    'created_by', o.created_by, 'created_at', o.created_at,
    'updated_at', o.updated_at,
    'qty_ordered', coalesce((SELECT sum(qty_ordered)
      FROM public.sales_order_lines WHERE order_id = o.id), 0),
    'qty_delivered', coalesce((SELECT sum(qty_delivered)
      FROM public.sales_order_lines WHERE order_id = o.id), 0),
    'qty_reserved', (SELECT count(*)
      FROM public.sales_order_allocations
     WHERE order_id = o.id AND status = 'reserved'),
    'lines', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', l.id, 'product_id', l.product_id,
        'product_label', l.product_label,
        'qty_ordered', l.qty_ordered,
        'unit_price', l.unit_price,
        'qty_delivered', l.qty_delivered,
        'qty_reserved', (SELECT count(*)
          FROM public.sales_order_allocations al
         WHERE al.line_id = l.id AND al.status = 'reserved'),
        'available_stock', (SELECT count(*)
          FROM public.inventory_items i
          JOIN public.branches b ON b.id = i.branch_id
         WHERE i.product_id = l.product_id
           AND i.status = 'in_stock' AND b.is_dealer_house
           AND NOT EXISTS (
             SELECT 1 FROM public.sales_order_allocations al
              WHERE al.inventory_item_id = i.id
                AND al.status = 'reserved')))
        ORDER BY l.product_label)
      FROM public.sales_order_lines l WHERE l.order_id = o.id),
      '[]'::jsonb),
    'allocations', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', al.id, 'line_id', al.line_id,
        'inventory_item_id', al.inventory_item_id,
        'imei', al.imei, 'status', al.status,
        'sale_id', al.sale_id, 'challan_id', al.challan_id,
        'reserved_at', al.reserved_at,
        'delivered_at', al.delivered_at)
        ORDER BY al.imei)
      FROM public.sales_order_allocations al
     WHERE al.order_id = o.id AND al.status <> 'released'),
      '[]'::jsonb),
    'challans', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', c.id, 'challan_no', c.challan_no,
        'sale_id', c.sale_id, 'invoice_no', c.invoice_no,
        'qty', c.qty, 'gross_value', c.gross_value,
        'net_value', c.net_value,
        'receiver_name', c.receiver_name,
        'vehicle', c.vehicle, 'issued_on', c.issued_on)
        ORDER BY c.created_at)
      FROM public.sales_order_challans c
     WHERE c.order_id = o.id), '[]'::jsonb))
  INTO v;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION public.so_row_json(uuid)
  FROM PUBLIC, anon, authenticated;

-- List (auto-expires stale orders first so ageing/expiry shown
-- is never stale). Visibility: view-all roles everything, SR
-- own only. _status: NULL/'all', 'open', or one status.
CREATE OR REPLACE FUNCTION public.get_sales_orders(
  _status text DEFAULT NULL, _search text DEFAULT NULL,
  _from date DEFAULT NULL, _to date DEFAULT NULL,
  _sr uuid DEFAULT NULL, _brand text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_id uuid; v_rows jsonb;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF NOT public.so_can_view_all(auth.uid())
     AND NOT EXISTS (SELECT 1 FROM public.user_roles
                      WHERE user_id = auth.uid()
                        AND role::text = 'sr') THEN
    RAISE EXCEPTION 'You do not have access to sales orders'
      USING ERRCODE = '42501';
  END IF;
  FOR v_id IN
    SELECT id FROM public.sales_orders
     WHERE public.so_is_open(status)
       AND valid_until < public.so_today()
       AND public.so_visible(auth.uid(), sr_user_id)
     ORDER BY valid_until, id
     FOR UPDATE
  LOOP
    PERFORM public.so_expire_one(v_id);
  END LOOP;

  SELECT coalesce(jsonb_agg(public.so_row_json(o.id)
                             ORDER BY o.order_date DESC,
                                      o.created_at DESC),
                  '[]'::jsonb)
    INTO v_rows
    FROM (
      SELECT id, order_date, created_at
        FROM public.sales_orders
       WHERE public.so_visible(auth.uid(), sr_user_id)
         AND (_status IS NULL OR _status IN ('', 'all')
              OR (_status = 'open'
                  AND public.so_is_open(status))
              OR status = _status)
         AND (_from IS NULL OR order_date >= _from)
         AND (_to IS NULL OR order_date <= _to)
         AND (_sr IS NULL OR sr_user_id = _sr)
         AND (_brand IS NULL OR _brand = ''
              OR lower(brand) = lower(_brand))
         AND (_search IS NULL OR trim(_search) = ''
              OR order_no ILIKE '%' || trim(_search) || '%'
              OR brand ILIKE '%' || trim(_search) || '%'
              OR EXISTS (SELECT 1 FROM public.retailers r
                          WHERE r.id = retailer_id
                            AND (r.shop_name ILIKE
                                   '%' || trim(_search) || '%'
                                 OR r.phone ILIKE
                                   '%' || trim(_search) || '%'))
              OR EXISTS (
                   SELECT 1
                     FROM public.sales_order_allocations al
                    WHERE al.order_id = sales_orders.id
                      AND al.imei ILIKE
                            '%' || trim(_search) || '%'))
       ORDER BY order_date DESC, created_at DESC
       LIMIT 500) o;
  RETURN jsonb_build_object(
    'can_manage', public.so_can_manage(auth.uid()),
    'can_view_all', public.so_can_view_all(auth.uid()),
    'is_super', public.so_is_super(auth.uid()),
    'rows', v_rows);
END $$;
REVOKE ALL ON FUNCTION public.get_sales_orders(
  text, text, date, date, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_sales_orders(
  text, text, date, date, uuid, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.get_sales_order(_order uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE o public.sales_orders%ROWTYPE;
BEGIN
  SELECT * INTO o FROM public.sales_orders
   WHERE id = _order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sales order not found'; END IF;
  IF NOT public.so_visible(auth.uid(), o.sr_user_id) THEN
    RAISE EXCEPTION 'You do not have access to this sales order'
      USING ERRCODE = '42501';
  END IF;
  PERFORM public.so_expire_one(_order);
  RETURN jsonb_build_object(
    'can_manage', public.so_can_manage(auth.uid()),
    'is_super', public.so_is_super(auth.uid()),
    'order', public.so_row_json(_order),
    'events', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', e.id, 'event_type', e.event_type,
        'status_from', e.status_from, 'status_to', e.status_to,
        'note', e.note, 'details', e.details,
        'created_by', e.created_by,
        'created_by_name', (SELECT coalesce(
            nullif(trim(full_name), ''), email)
          FROM public.profiles WHERE id = e.created_by),
        'created_at', e.created_at)
        ORDER BY e.created_at, e.id)
      FROM public.sales_order_events e
     WHERE e.order_id = _order), '[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION public.get_sales_order(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_sales_order(uuid)
  TO authenticated;

-- Allocatable stock for one order (dealer-house, in_stock, not
-- reserved, product on the order). Approver or the order's SR.
CREATE OR REPLACE FUNCTION public.sales_order_stock_options(
  _order uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE o public.sales_orders%ROWTYPE;
BEGIN
  SELECT * INTO o FROM public.sales_orders WHERE id = _order;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sales order not found'; END IF;
  IF auth.uid() IS DISTINCT FROM o.sr_user_id
     AND NOT public.so_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only the assigned SR or a dealer approver can view allocation stock'
      USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object('items', coalesce((
    SELECT jsonb_agg(x ORDER BY x->>'product_label', x->>'imei')
      FROM (
        SELECT jsonb_build_object(
                 'item_id', i.id, 'imei', i.imei,
                 'imei2', i.imei2, 'product_id', i.product_id,
                 'product_label', l.product_label,
                 'branch_id', i.branch_id,
                 'branch_name', b.name) AS x
          FROM public.sales_order_lines l
          JOIN public.inventory_items i
            ON i.product_id = l.product_id
          JOIN public.branches b ON b.id = i.branch_id
         WHERE l.order_id = _order
           AND i.status = 'in_stock' AND b.is_dealer_house
           AND (o.branch_id IS NULL OR i.branch_id = o.branch_id)
           AND NOT EXISTS (
             SELECT 1 FROM public.sales_order_allocations al
              WHERE al.inventory_item_id = i.id
                AND al.status = 'reserved')
         ORDER BY l.product_label, i.created_at, i.id
         LIMIT 500) s), '[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION public.sales_order_stock_options(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sales_order_stock_options(uuid)
  TO authenticated;

-- ------------------------------------------------------------ reports
-- Visibility-scoped like the list. Pending value = remaining
-- (not yet invoiced) value of open orders.
CREATE OR REPLACE FUNCTION public.sales_order_reports(
  _from date DEFAULT NULL, _to date DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_from date := coalesce(_from, '2000-01-01'::date);
  v_to date := coalesce(_to, public.so_today());
  v jsonb;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF NOT public.so_can_view_all(auth.uid())
     AND NOT EXISTS (SELECT 1 FROM public.user_roles
                      WHERE user_id = auth.uid()
                        AND role::text = 'sr') THEN
    RAISE EXCEPTION 'You do not have access to sales orders'
      USING ERRCODE = '42501';
  END IF;
  WITH visible AS (
    SELECT o.*,
           public.so_remaining_value(o.id) AS remaining,
           greatest(public.so_today() - o.order_date, 0) AS age
      FROM public.sales_orders o
     WHERE public.so_visible(auth.uid(), o.sr_user_id)
  ), open_orders AS (
    SELECT * FROM visible WHERE public.so_is_open(status)
  )
  SELECT jsonb_build_object(
    'open_count', (SELECT count(*) FROM open_orders),
    'open_value', (SELECT coalesce(sum(remaining), 0)
                     FROM open_orders),
    'pending_approval_count', (SELECT count(*) FROM open_orders
      WHERE status = 'pending_approval'),
    'pending_approval_value', (SELECT coalesce(sum(remaining), 0)
      FROM open_orders WHERE status = 'pending_approval'),
    'approved_count', (SELECT count(*) FROM open_orders
      WHERE status IN ('approved','partially_invoiced')),
    'approved_value', (SELECT coalesce(sum(remaining), 0)
      FROM open_orders
      WHERE status IN ('approved','partially_invoiced')),
    'reserved_imeis', (SELECT count(*)
      FROM public.sales_order_allocations al
      JOIN visible v ON v.id = al.order_id
     WHERE al.status = 'reserved'),
    'expiring_2d_count', (SELECT count(*) FROM open_orders
      WHERE valid_until BETWEEN public.so_today()
                            AND public.so_today() + 2),
    'expiring_2d_value', (SELECT coalesce(sum(remaining), 0)
      FROM open_orders
      WHERE valid_until BETWEEN public.so_today()
                            AND public.so_today() + 2),
    'by_status', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'status', status, 'orders', n, 'value', val)
        ORDER BY status)
      FROM (SELECT status, count(*) AS n,
                   sum(CASE WHEN public.so_is_open(status)
                            THEN remaining ELSE total END) AS val
              FROM visible
             WHERE order_date BETWEEN v_from AND v_to
             GROUP BY status) s), '[]'::jsonb),
    'pending_by_sr', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'sr_user_id', sr_user_id, 'sr_name', sr_name,
        'orders', n, 'value', val) ORDER BY val DESC)
      FROM (SELECT sr_user_id,
                   (SELECT coalesce(nullif(trim(full_name), ''),
                                    email)
                      FROM public.profiles
                     WHERE id = sr_user_id) AS sr_name,
                   count(*) AS n, sum(remaining) AS val
              FROM open_orders GROUP BY sr_user_id) s),
      '[]'::jsonb),
    'pending_by_brand', coalesce((SELECT jsonb_agg(
        jsonb_build_object('brand', brand, 'orders', n,
                           'value', val) ORDER BY val DESC)
      FROM (SELECT brand, count(*) AS n, sum(remaining) AS val
              FROM open_orders GROUP BY brand) s), '[]'::jsonb),
    'pending_by_retailer', coalesce((SELECT jsonb_agg(
        jsonb_build_object('retailer_id', retailer_id,
          'retailer_name', retailer_name, 'orders', n,
          'value', val) ORDER BY val DESC)
      FROM (SELECT retailer_id,
                   (SELECT shop_name FROM public.retailers
                     WHERE id = retailer_id) AS retailer_name,
                   count(*) AS n, sum(remaining) AS val
              FROM open_orders GROUP BY retailer_id) s),
      '[]'::jsonb),
    'ageing', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'bucket', bucket, 'orders', n, 'value', val)
        ORDER BY bucket)
      FROM (SELECT CASE WHEN age <= 3 THEN '0-3 days'
                        WHEN age <= 7 THEN '4-7 days'
                        WHEN age <= 14 THEN '8-14 days'
                        ELSE '15+ days' END AS bucket,
                   count(*) AS n, sum(remaining) AS val
              FROM open_orders GROUP BY 1) s), '[]'::jsonb),
    'delivered_period', jsonb_build_object(
      'challans', (SELECT count(*)
        FROM public.sales_order_challans c
        JOIN visible v ON v.id = c.order_id
       WHERE c.issued_on BETWEEN v_from AND v_to),
      'qty', (SELECT coalesce(sum(c.qty), 0)
        FROM public.sales_order_challans c
        JOIN visible v ON v.id = c.order_id
       WHERE c.issued_on BETWEEN v_from AND v_to),
      'value', (SELECT coalesce(sum(c.net_value), 0)
        FROM public.sales_order_challans c
        JOIN visible v ON v.id = c.order_id
       WHERE c.issued_on BETWEEN v_from AND v_to)),
    'created_period', jsonb_build_object(
      'orders', (SELECT count(*) FROM visible
                  WHERE order_date BETWEEN v_from AND v_to),
      'value', (SELECT coalesce(sum(total), 0) FROM visible
                 WHERE order_date BETWEEN v_from AND v_to),
      'completed', (SELECT count(*) FROM visible
                     WHERE status = 'completed'
                       AND order_date BETWEEN v_from AND v_to),
      'cancelled', (SELECT count(*) FROM visible
                     WHERE status = 'cancelled'
                       AND order_date BETWEEN v_from AND v_to),
      'expired', (SELECT count(*) FROM visible
                   WHERE status = 'expired'
                     AND order_date BETWEEN v_from AND v_to),
      'rejected', (SELECT count(*) FROM visible
                    WHERE status = 'rejected'
                      AND order_date BETWEEN v_from AND v_to)))
  INTO v;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION public.sales_order_reports(date, date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sales_order_reports(date, date)
  TO authenticated;

-- ------------------------------------------------- offline order
-- SR creates an order for their own retailer without internet
-- (outbox kind 'sales_order'); replay goes through the public
-- create_sales_order RPC above, so every online rule is
-- re-checked at sync and a clash conflicts visibly (first sync
-- wins). apply_offline_op body is 0113 verbatim plus the
-- sales_order branch and dealer-house branch fill.
DO $$
DECLARE v_con name;
BEGIN
  SELECT conname INTO v_con FROM pg_constraint
   WHERE conrelid = 'public.offline_ops'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%kind%'
     AND pg_get_constraintdef(oid) LIKE '%sale%';
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.offline_ops DROP CONSTRAINT %I',
                   v_con);
  END IF;
END $$;
ALTER TABLE public.offline_ops ADD CONSTRAINT offline_ops_kind_check
  CHECK (status IN ('conflict', 'claimed')
         OR kind IN ('sale', 'kisti', 'expense',
                     'retailer_credit_sale', 'retailer_collection',
                     'accessory_sale', 'sales_order'));

CREATE OR REPLACE FUNCTION public.apply_offline_op(
  _client_ref uuid, _kind text, _payload jsonb, _queued_at timestamptz, _device text, _actor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE prev public.offline_ops; res jsonb; br uuid; cust uuid; sale_id uuid; st text; v_claimed boolean; v_move uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF _actor IS NOT NULL AND _actor <> auth.uid() THEN
    RAISE EXCEPTION 'This queue belongs to another account';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.offline_ops
                  WHERE client_ref = _client_ref) THEN
    IF _queued_at IS NULL
       OR _queued_at < now() - interval '30 days' THEN
      RAISE EXCEPTION 'This offline entry is more than 30 days old and can no longer be synced — enter it manually with today''s date and inform an admin'
        USING ERRCODE = '22023';
    END IF;
    IF _queued_at > now() + interval '1 day' THEN
      RAISE EXCEPTION 'This offline entry is dated in the future — check the device clock and sync again'
        USING ERRCODE = '22023';
    END IF;
  END IF;
  br := nullif(_payload->>'branch','')::uuid;
  IF br IS NULL AND _kind IN ('retailer_credit_sale',
                              'retailer_collection',
                              'sales_order') THEN
    br := public.dealer_house_branch();
  END IF;

  INSERT INTO public.offline_ops(client_ref, user_id, branch_id, kind, payload, device, queued_at, status)
  VALUES (_client_ref, auth.uid(), br, _kind, _payload, _device, _queued_at, 'claimed')
  ON CONFLICT (client_ref) DO NOTHING;
  v_claimed := FOUND;
  WHILE NOT v_claimed LOOP
    SELECT * INTO prev FROM public.offline_ops WHERE client_ref = _client_ref FOR UPDATE;
    IF NOT FOUND THEN
      INSERT INTO public.offline_ops(client_ref, user_id, branch_id, kind, payload, device, queued_at, status)
      VALUES (_client_ref, auth.uid(), br, _kind, _payload, _device, _queued_at, 'claimed')
      ON CONFLICT (client_ref) DO NOTHING;
      v_claimed := FOUND;
      CONTINUE;
    END IF;
    IF prev.status = 'claimed' THEN
      RETURN jsonb_build_object('status', 'conflict', 'error', 'This offline operation is already being replayed by another session');
    END IF;
    RETURN jsonb_build_object('status', prev.status, 'result', prev.result, 'error', prev.error);
  END LOOP;

  PERFORM public.set_offline_replay(_queued_at, auth.uid());

  BEGIN
    IF _kind = 'sale' THEN
      cust := nullif(_payload->>'customer','')::uuid;
      IF cust IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.customers WHERE id = cust AND branch_id = br) THEN
        cust := NULL;
      END IF;
      IF cust IS NULL AND coalesce(_payload->>'phone','') <> '' THEN
        IF NOT public.can_operate_branch(auth.uid(), br) THEN RAISE EXCEPTION 'Not allowed for this branch'; END IF;
        SELECT id INTO cust FROM public.customers WHERE phone = _payload->>'phone' AND branch_id = br ORDER BY created_at LIMIT 1;
        IF cust IS NULL THEN
          INSERT INTO public.customers(branch_id, name, phone, nid)
          VALUES (br, coalesce(nullif(_payload->>'cust_name',''), _payload->>'phone'), _payload->>'phone', nullif(_payload->>'nid',''))
          RETURNING id INTO cust;
        END IF;
      END IF;
      sale_id := public.create_sale(br, cust, _payload->'items', coalesce((_payload->>'discount')::numeric,0),
        coalesce((_payload->>'paid')::numeric,0), _payload->>'method', _payload->>'sale_type',
        nullif(_payload->>'months','')::int, nullif(_payload->>'discount_reason',''));
      res := jsonb_build_object('sale_id', sale_id);
    ELSIF _kind = 'kisti' THEN
      SELECT branch_id INTO br FROM public.installments WHERE id = (_payload->>'inst')::uuid;
      PERFORM public.pay_installment((_payload->>'inst')::uuid, (_payload->>'amount')::numeric,
        coalesce(nullif(_payload->>'method',''), 'cash'));
      res := '{}'::jsonb;
    ELSIF _kind = 'expense' THEN
      st := public.submit_expense(br, _payload->>'category', (_payload->>'amount')::numeric, (_payload->>'date')::date,
        _payload->>'method', coalesce(_payload->>'note',''), coalesce(_payload->>'attachment',''),
        nullif(_payload->>'bill_no',''));
      res := jsonb_build_object('expense_voucher', st);
    ELSIF _kind = 'retailer_credit_sale' THEN
      res := public.offline_apply_retailer_credit_sale(_payload, NULL)
             || jsonb_build_object('kind', _kind,
                                   'client_ref', _client_ref);
    ELSIF _kind = 'retailer_collection' THEN
      res := public.record_retailer_collection(
        nullif(_payload->>'assignment','')::uuid,
        (_payload->>'amount')::numeric,
        _payload->>'method',
        nullif(trim(coalesce(_payload->>'reference','')), ''),
        nullif(_payload->>'collected_on','')::date,
        CASE WHEN _payload->'allocations' IS NULL
                  OR _payload->'allocations' = 'null'::jsonb
             THEN NULL ELSE _payload->'allocations' END,
        nullif(trim(coalesce(_payload->>'note','')), ''),
        nullif(trim(coalesce(_payload->>'cheque_no','')), ''),
        nullif(_payload->>'cheque_date','')::date)
        || jsonb_build_object('kind', _kind,
                              'client_ref', _client_ref);
    ELSIF _kind = 'accessory_sale' THEN
      -- Public dialog RPC: branch permission, stock and method are
      -- re-checked at sync; method + reference ride the payload.
      v_move := public.record_accessory_movement(
        nullif(_payload->>'product','')::uuid,
        coalesce(br, nullif(_payload->>'branch','')::uuid),
        'sale',
        coalesce((_payload->>'qty')::integer, 0),
        NULL,
        nullif(_payload->>'moved_on','')::date,
        nullif(trim(coalesce(_payload->>'note','')), ''),
        coalesce(nullif(_payload->>'method',''), 'cash'),
        nullif(trim(coalesce(_payload->>'reference','')), ''),
        nullif(trim(coalesce(_payload->>'cheque_no','')), ''),
        nullif(_payload->>'cheque_date','')::date);
      res := jsonb_build_object('kind', _kind,
                                'client_ref', _client_ref,
                                'movement_id', v_move);
    ELSIF _kind = 'sales_order' THEN
      -- Public RPC inside: assigned-SR-or-approver, retailer
      -- approved/active, brand/price/minimum rules re-checked;
      -- the op client_ref is the order idempotency key, and the
      -- queued Dhaka date becomes the order date (0111 replay
      -- clock). No stock/ledger effect until delivery/invoice.
      res := public.create_sales_order(
        nullif(_payload->>'assignment','')::uuid,
        _payload->'lines',
        nullif(_payload->>'valid_days','')::integer,
        nullif(trim(coalesce(_payload->>'note','')), ''),
        nullif(trim(coalesce(_payload->>'override_reason','')), ''),
        _client_ref)
        || jsonb_build_object('kind', _kind,
                              'client_ref', _client_ref);
    ELSE
      RAISE EXCEPTION 'Unknown offline action';
    END IF;
  EXCEPTION WHEN OTHERS THEN
    PERFORM public.clear_offline_replay();
    UPDATE public.offline_ops SET status = 'conflict', error = SQLERRM, synced_at = now()
     WHERE client_ref = _client_ref;
    INSERT INTO public.audit_logs(user_id, action, details)
    VALUES (auth.uid(), 'offline_conflict', jsonb_build_object('kind', _kind, 'error', SQLERRM, 'queued_at', _queued_at, 'device', _device));
    RETURN jsonb_build_object('status', 'conflict', 'error', SQLERRM);
  END;

  PERFORM public.clear_offline_replay();
  UPDATE public.offline_ops SET status = 'applied', result = res, synced_at = now()
   WHERE client_ref = _client_ref;
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'offline_sync', jsonb_build_object('kind', _kind, 'client_ref', _client_ref,
           'queued_at', _queued_at, 'result', res));
  RETURN jsonb_build_object('status', 'applied', 'result', res);
END $$;
REVOKE ALL ON FUNCTION public.apply_offline_op(uuid, text, jsonb, timestamptz, text, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_offline_op(uuid, text, jsonb, timestamptz, text, uuid)
  TO authenticated;

-- ------------------------------------------------- accounting info
-- Orders post NOTHING to accounting until delivery/invoice
-- (then the existing retailer-credit flow posts it once).
-- acct_subledger_totals only gains information keys; no
-- existing total changes. Rename-once wrapper, idempotent.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'acct_subledger_totals_0117_inner') THEN
    ALTER FUNCTION public.acct_subledger_totals(date, date, uuid)
      RENAME TO acct_subledger_totals_0117_inner;
  END IF;
END $$;
REVOKE ALL ON FUNCTION
  public.acct_subledger_totals_0117_inner(date, date, uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.acct_subledger_totals(
  _from date, _to date, _branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v jsonb;
  v_to date := coalesce(_to, public.so_today());
BEGIN
  v := public.acct_subledger_totals_0117_inner(_from, _to, _branch);
  RETURN v || jsonb_build_object(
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
       AND (_branch IS NULL OR o.branch_id = _branch)));
END $$;
REVOKE ALL ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  TO authenticated;

-- ------------------------------------------------- backup allowlist
-- 108 tables (103 + 5 sales-order tables). FK order: orders
-- after assignments/retailers/profiles/branches; lines after
-- orders/products; challans after orders/sales; allocations
-- after orders/lines/items/sales/challans; events after orders.
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'customer_due_obligations', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'chat_conversation_members', 'chat_call_signals'] $$;

-- ------------------------------------------------------------ guard
DO $$
DECLARE v_count integer; v_def text;
BEGIN
  SELECT count(*) INTO v_count
    FROM unnest(public.backup_v2_tables()) AS t;
  IF v_count <> 108 THEN
    RAISE EXCEPTION '0117 NOT APPLIED: backup tables % <> 108',
      v_count;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('create_sales_order',
          'approve_sales_order', 'allocate_sales_order_items',
          'allocate_sales_order_auto',
          'release_sales_order_allocation',
          'deliver_sales_order', 'cancel_sales_order',
          'expire_sales_orders', 'update_sales_order',
          'delete_sales_order', 'get_sales_orders',
          'get_sales_order', 'sales_order_stock_options',
          'sales_order_reports',
          'acct_subledger_totals_0117_inner')
      GROUP BY n.nspname HAVING count(*) = 15) THEN
    RAISE EXCEPTION '0117 NOT APPLIED: missing 0117 RPCs';
  END IF;
  SELECT pg_get_constraintdef(oid) INTO v_def
    FROM pg_constraint
   WHERE conrelid = 'public.offline_ops'::regclass
     AND conname = 'offline_ops_kind_check';
  IF v_def IS NULL OR v_def NOT LIKE '%sales_order%' THEN
    RAISE EXCEPTION '0117 NOT APPLIED: offline kind CHECK missing sales_order';
  END IF;
  IF has_function_privilege('anon',
       'public.create_sales_order(uuid,jsonb,integer,text,text,uuid)',
       'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.so_allocate_items(uuid,uuid[])', 'EXECUTE')
     OR has_table_privilege('authenticated',
       'public.sales_orders', 'INSERT') THEN
    RAISE EXCEPTION '0117 NOT APPLIED: privileges wrong';
  END IF;
  RAISE NOTICE '0117 guard: sales order 360 present, backup 108 tables';
END $$;
