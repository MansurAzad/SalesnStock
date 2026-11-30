-- 0031 — 360-degree administrator backup, restore and factory reset
CREATE TABLE IF NOT EXISTS public.admin_backups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label text NOT NULL,
  row_count integer NOT NULL DEFAULT 0,
  payload jsonb NOT NULL,
  checksum text NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.admin_backups ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON public.admin_backups TO authenticated;
GRANT DELETE ON public.admin_backups TO authenticated;
REVOKE ALL ON public.admin_backups FROM anon;

DROP POLICY IF EXISTS "hq read admin backups" ON public.admin_backups;
CREATE POLICY "hq read admin backups" ON public.admin_backups
  FOR SELECT TO authenticated
  USING (public.can_write_hq(auth.uid()));

DROP POLICY IF EXISTS "hq delete admin backups" ON public.admin_backups;
CREATE POLICY "hq delete admin backups" ON public.admin_backups
  FOR DELETE TO authenticated
  USING (public.can_write_hq(auth.uid()));

CREATE OR REPLACE FUNCTION public.create_admin_backup(_label text DEFAULT 'Full backup')
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_payload jsonb;
  v_checksum text;
  v_row_count integer := 0;
BEGIN
  IF NOT public.can_write_hq(auth.uid()) THEN
    RAISE EXCEPTION 'Only a Super Admin or Dealer Admin can create backups';
  END IF;

  v_payload := jsonb_build_object(
    'format', 'salesnstock-full-backup-v1',
    'created_at', now(),
    'app_settings', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.app_settings x), '[]'::jsonb),
    'branches', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.branches x), '[]'::jsonb),
    'products', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.products x), '[]'::jsonb),
    'suppliers', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.suppliers x), '[]'::jsonb),
    'finance_partners', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.finance_partners x), '[]'::jsonb),
    'profiles', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.profiles x), '[]'::jsonb),
    'user_roles', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.user_roles x), '[]'::jsonb),
    'employees', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.employees x), '[]'::jsonb),
    'customers', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.customers x), '[]'::jsonb),
    'inventory_items', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.inventory_items x), '[]'::jsonb),
    'inventory_movements', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.inventory_movements x), '[]'::jsonb),
    'attendance', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.attendance x), '[]'::jsonb),
    'employee_payroll', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.employee_payroll x), '[]'::jsonb),
    'purchases', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.purchases x), '[]'::jsonb),
    'purchase_items', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.purchase_items x), '[]'::jsonb),
    'purchase_payments', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.purchase_payments x), '[]'::jsonb),
    'sales', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.sales x), '[]'::jsonb),
    'sale_items', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.sale_items x), '[]'::jsonb),
    'installment_plans', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.installment_plans x), '[]'::jsonb),
    'installments', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.installments x), '[]'::jsonb),
    'stock_transfers', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.stock_transfers x), '[]'::jsonb),
    'transfer_items', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.transfer_items x), '[]'::jsonb),
    'expenses', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.expenses x), '[]'::jsonb),
    'transactions', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.transactions x), '[]'::jsonb),
    'finance_cases', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.finance_cases x), '[]'::jsonb),
    'finance_partner_ledger', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.finance_partner_ledger x), '[]'::jsonb),
    'offline_ops', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.offline_ops x), '[]'::jsonb),
    'daily_cash_records', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.daily_cash_records x), '[]'::jsonb),
    'audit_logs', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.audit_logs x), '[]'::jsonb)
  );

  v_checksum := md5(v_payload::text);
  v_payload := v_payload || jsonb_build_object('checksum', v_checksum);

  v_row_count :=
    jsonb_array_length(v_payload->'app_settings') +
    jsonb_array_length(v_payload->'branches') +
    jsonb_array_length(v_payload->'products') +
    jsonb_array_length(v_payload->'suppliers') +
    jsonb_array_length(v_payload->'finance_partners') +
    jsonb_array_length(v_payload->'profiles') +
    jsonb_array_length(v_payload->'user_roles') +
    jsonb_array_length(v_payload->'employees') +
    jsonb_array_length(v_payload->'customers') +
    jsonb_array_length(v_payload->'inventory_items') +
    jsonb_array_length(v_payload->'inventory_movements') +
    jsonb_array_length(v_payload->'attendance') +
    jsonb_array_length(v_payload->'employee_payroll') +
    jsonb_array_length(v_payload->'purchases') +
    jsonb_array_length(v_payload->'purchase_items') +
    jsonb_array_length(v_payload->'purchase_payments') +
    jsonb_array_length(v_payload->'sales') +
    jsonb_array_length(v_payload->'sale_items') +
    jsonb_array_length(v_payload->'installment_plans') +
    jsonb_array_length(v_payload->'installments') +
    jsonb_array_length(v_payload->'stock_transfers') +
    jsonb_array_length(v_payload->'transfer_items') +
    jsonb_array_length(v_payload->'expenses') +
    jsonb_array_length(v_payload->'transactions') +
    jsonb_array_length(v_payload->'finance_cases') +
    jsonb_array_length(v_payload->'finance_partner_ledger') +
    jsonb_array_length(v_payload->'offline_ops') +
    jsonb_array_length(v_payload->'daily_cash_records') +
    jsonb_array_length(v_payload->'audit_logs');

  INSERT INTO public.admin_backups(label, row_count, payload, checksum, created_by)
  VALUES (nullif(trim(_label), ''), v_row_count, v_payload, v_checksum, auth.uid())
  RETURNING id INTO v_id;

  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'create_admin_backup',
    jsonb_build_object('backup', v_id, 'rows', v_row_count, 'label', nullif(trim(_label), '')));
  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_admin_backup(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_admin_backup(text) TO authenticated;

CREATE OR REPLACE FUNCTION public.restore_admin_payload(_payload jsonb, _confirmation text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_payload jsonb;
  v_checksum text;
  v_actor_profile public.profiles;
  v_actor_roles public.app_role[];
BEGIN
  IF NOT public.can_write_hq(auth.uid()) THEN
    RAISE EXCEPTION 'Only a Super Admin or Dealer Admin can restore backups';
  END IF;
  IF trim(coalesce(_confirmation, '')) <> 'RESTORE' THEN
    RAISE EXCEPTION 'Type RESTORE exactly to confirm backup restoration';
  END IF;
  IF _payload IS NULL OR _payload->>'format' <> 'salesnstock-full-backup-v1' THEN
    RAISE EXCEPTION 'Invalid SalesnStock backup format';
  END IF;

  v_payload := _payload - 'checksum';
  v_checksum := _payload->>'checksum';
  IF v_checksum IS NULL OR md5(v_payload::text) <> v_checksum THEN
    RAISE EXCEPTION 'Backup checksum mismatch; the file may be damaged';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM jsonb_populate_recordset(NULL::public.profiles, coalesce(v_payload->'profiles', '[]'::jsonb)) p
    LEFT JOIN auth.users u ON u.id = p.id
    WHERE u.id IS NULL
  ) OR EXISTS (
    SELECT 1
    FROM jsonb_populate_recordset(NULL::public.user_roles, coalesce(v_payload->'user_roles', '[]'::jsonb)) r
    LEFT JOIN auth.users u ON u.id = r.user_id
    WHERE u.id IS NULL
  ) THEN
    RAISE EXCEPTION 'This backup refers to authentication accounts that no longer exist; restore those accounts first';
  END IF;

  SELECT * INTO v_actor_profile FROM public.profiles WHERE id = auth.uid();
  SELECT array_agg(role) INTO v_actor_roles FROM public.user_roles WHERE user_id = auth.uid();

  TRUNCATE TABLE
    public.audit_logs,
    public.offline_ops,
    public.daily_cash_records,
    public.inventory_movements,
    public.transfer_items,
    public.stock_transfers,
    public.sale_items,
    public.installments,
    public.installment_plans,
    public.sales,
    public.purchase_payments,
    public.purchase_items,
    public.purchases,
    public.finance_partner_ledger,
    public.finance_cases,
    public.expenses,
    public.transactions,
    public.attendance,
    public.employee_payroll,
    public.inventory_items,
    public.customers,
    public.employees,
    public.products,
    public.suppliers,
    public.finance_partners,
    public.user_roles,
    public.profiles,
    public.branches,
    public.app_settings
  CASCADE;

  INSERT INTO public.app_settings SELECT * FROM jsonb_populate_recordset(NULL::public.app_settings, coalesce(v_payload->'app_settings','[]'::jsonb));
  INSERT INTO public.branches SELECT * FROM jsonb_populate_recordset(NULL::public.branches, coalesce(v_payload->'branches','[]'::jsonb));
  INSERT INTO public.products SELECT * FROM jsonb_populate_recordset(NULL::public.products, coalesce(v_payload->'products','[]'::jsonb));
  INSERT INTO public.suppliers SELECT * FROM jsonb_populate_recordset(NULL::public.suppliers, coalesce(v_payload->'suppliers','[]'::jsonb));
  INSERT INTO public.finance_partners SELECT * FROM jsonb_populate_recordset(NULL::public.finance_partners, coalesce(v_payload->'finance_partners','[]'::jsonb));
  INSERT INTO public.profiles SELECT * FROM jsonb_populate_recordset(NULL::public.profiles, coalesce(v_payload->'profiles','[]'::jsonb));
  INSERT INTO public.user_roles SELECT * FROM jsonb_populate_recordset(NULL::public.user_roles, coalesce(v_payload->'user_roles','[]'::jsonb));
  IF v_actor_profile.id IS NOT NULL THEN
    INSERT INTO public.profiles
    SELECT * FROM jsonb_populate_record(NULL::public.profiles, to_jsonb(v_actor_profile))
    ON CONFLICT (id) DO NOTHING;
  END IF;
  IF coalesce(array_length(v_actor_roles, 1), 0) > 0 THEN
    INSERT INTO public.user_roles(user_id, role)
    SELECT auth.uid(), unnest(v_actor_roles)
    ON CONFLICT (user_id, role) DO NOTHING;
  END IF;
  INSERT INTO public.employees SELECT * FROM jsonb_populate_recordset(NULL::public.employees, coalesce(v_payload->'employees','[]'::jsonb));
  INSERT INTO public.customers SELECT * FROM jsonb_populate_recordset(NULL::public.customers, coalesce(v_payload->'customers','[]'::jsonb));
  ALTER TABLE public.inventory_items DISABLE TRIGGER tr_inventory_record_movement;
  INSERT INTO public.inventory_items SELECT * FROM jsonb_populate_recordset(NULL::public.inventory_items, coalesce(v_payload->'inventory_items','[]'::jsonb));
  ALTER TABLE public.inventory_items ENABLE TRIGGER tr_inventory_record_movement;
  INSERT INTO public.inventory_movements OVERRIDING SYSTEM VALUE
    SELECT * FROM jsonb_populate_recordset(NULL::public.inventory_movements, coalesce(v_payload->'inventory_movements','[]'::jsonb));
  INSERT INTO public.attendance SELECT * FROM jsonb_populate_recordset(NULL::public.attendance, coalesce(v_payload->'attendance','[]'::jsonb));
  INSERT INTO public.employee_payroll SELECT * FROM jsonb_populate_recordset(NULL::public.employee_payroll, coalesce(v_payload->'employee_payroll','[]'::jsonb));
  INSERT INTO public.purchases SELECT * FROM jsonb_populate_recordset(NULL::public.purchases, coalesce(v_payload->'purchases','[]'::jsonb));
  INSERT INTO public.purchase_items SELECT * FROM jsonb_populate_recordset(NULL::public.purchase_items, coalesce(v_payload->'purchase_items','[]'::jsonb));
  INSERT INTO public.purchase_payments SELECT * FROM jsonb_populate_recordset(NULL::public.purchase_payments, coalesce(v_payload->'purchase_payments','[]'::jsonb));
  INSERT INTO public.sales SELECT * FROM jsonb_populate_recordset(NULL::public.sales, coalesce(v_payload->'sales','[]'::jsonb));
  INSERT INTO public.sale_items SELECT * FROM jsonb_populate_recordset(NULL::public.sale_items, coalesce(v_payload->'sale_items','[]'::jsonb));
  INSERT INTO public.installment_plans SELECT * FROM jsonb_populate_recordset(NULL::public.installment_plans, coalesce(v_payload->'installment_plans','[]'::jsonb));
  INSERT INTO public.installments SELECT * FROM jsonb_populate_recordset(NULL::public.installments, coalesce(v_payload->'installments','[]'::jsonb));
  INSERT INTO public.stock_transfers SELECT * FROM jsonb_populate_recordset(NULL::public.stock_transfers, coalesce(v_payload->'stock_transfers','[]'::jsonb));
  INSERT INTO public.transfer_items SELECT * FROM jsonb_populate_recordset(NULL::public.transfer_items, coalesce(v_payload->'transfer_items','[]'::jsonb));
  INSERT INTO public.expenses SELECT * FROM jsonb_populate_recordset(NULL::public.expenses, coalesce(v_payload->'expenses','[]'::jsonb));
  ALTER TABLE public.transactions DISABLE TRIGGER tr_transactions_fill_method;
  INSERT INTO public.transactions SELECT * FROM jsonb_populate_recordset(NULL::public.transactions, coalesce(v_payload->'transactions','[]'::jsonb));
  ALTER TABLE public.transactions ENABLE TRIGGER tr_transactions_fill_method;
  INSERT INTO public.finance_cases SELECT * FROM jsonb_populate_recordset(NULL::public.finance_cases, coalesce(v_payload->'finance_cases','[]'::jsonb));
  INSERT INTO public.finance_partner_ledger SELECT * FROM jsonb_populate_recordset(NULL::public.finance_partner_ledger, coalesce(v_payload->'finance_partner_ledger','[]'::jsonb));
  INSERT INTO public.offline_ops SELECT * FROM jsonb_populate_recordset(NULL::public.offline_ops, coalesce(v_payload->'offline_ops','[]'::jsonb));
  INSERT INTO public.daily_cash_records SELECT * FROM jsonb_populate_recordset(NULL::public.daily_cash_records, coalesce(v_payload->'daily_cash_records','[]'::jsonb));
  INSERT INTO public.audit_logs SELECT * FROM jsonb_populate_recordset(NULL::public.audit_logs, coalesce(v_payload->'audit_logs','[]'::jsonb));

  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'restore_admin_backup',
    jsonb_build_object('format', v_payload->>'format', 'created_at', v_payload->>'created_at'));

  RETURN jsonb_build_object('status', 'restored', 'created_at', v_payload->>'created_at');
END;
$$;

REVOKE ALL ON FUNCTION public.restore_admin_payload(jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_admin_payload(jsonb, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.restore_admin_backup(_backup_id uuid, _confirmation text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_payload jsonb;
BEGIN
  IF NOT public.can_write_hq(auth.uid()) THEN
    RAISE EXCEPTION 'Only a Super Admin or Dealer Admin can restore backups';
  END IF;
  SELECT payload INTO v_payload FROM public.admin_backups WHERE id = _backup_id;
  IF v_payload IS NULL THEN RAISE EXCEPTION 'Backup not found'; END IF;
  RETURN public.restore_admin_payload(v_payload, _confirmation);
END;
$$;

REVOKE ALL ON FUNCTION public.restore_admin_backup(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_admin_backup(uuid, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.reset_admin_data(_scope text, _confirmation text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_scope text;
BEGIN
  IF NOT public.can_write_hq(auth.uid()) THEN
    RAISE EXCEPTION 'Only a Super Admin or Dealer Admin can reset data';
  END IF;

  v_scope := lower(trim(coalesce(_scope, '')));
  IF v_scope NOT IN ('operational', 'master', 'factory') THEN
    RAISE EXCEPTION 'Invalid reset scope';
  END IF;
  IF trim(coalesce(_confirmation, '')) <> upper(v_scope) THEN
    RAISE EXCEPTION 'Type % exactly to confirm reset', upper(v_scope);
  END IF;

  IF v_scope = 'operational' THEN
    TRUNCATE TABLE
      public.audit_logs,
      public.offline_ops,
      public.daily_cash_records,
      public.inventory_movements,
      public.transfer_items,
      public.stock_transfers,
      public.sale_items,
      public.installments,
      public.installment_plans,
      public.sales,
      public.purchase_payments,
      public.purchase_items,
      public.purchases,
      public.finance_partner_ledger,
      public.finance_cases,
      public.expenses,
      public.transactions,
      public.attendance,
      public.employee_payroll,
      public.inventory_items,
      public.customers
    CASCADE;
  ELSIF v_scope = 'master' THEN
    TRUNCATE TABLE
      public.audit_logs,
      public.offline_ops,
      public.daily_cash_records,
      public.inventory_movements,
      public.transfer_items,
      public.stock_transfers,
      public.sale_items,
      public.installments,
      public.installment_plans,
      public.sales,
      public.purchase_payments,
      public.purchase_items,
      public.purchases,
      public.finance_partner_ledger,
      public.finance_cases,
      public.expenses,
      public.transactions,
      public.attendance,
      public.employee_payroll,
      public.inventory_items,
      public.customers,
      public.employees,
      public.products,
      public.suppliers,
      public.finance_partners
    CASCADE;
    DELETE FROM public.branches;
  ELSE
    UPDATE public.profiles SET branch_id = NULL WHERE id = auth.uid();
    UPDATE public.profiles SET branch_id = NULL WHERE branch_id IS NOT NULL;
    TRUNCATE TABLE
      public.audit_logs,
      public.offline_ops,
      public.daily_cash_records,
      public.inventory_movements,
      public.transfer_items,
      public.stock_transfers,
      public.sale_items,
      public.installments,
      public.installment_plans,
      public.sales,
      public.purchase_payments,
      public.purchase_items,
      public.purchases,
      public.finance_partner_ledger,
      public.finance_cases,
      public.expenses,
      public.transactions,
      public.attendance,
      public.employee_payroll,
      public.inventory_items,
      public.customers,
      public.employees,
      public.products,
      public.suppliers,
      public.finance_partners
    CASCADE;
    DELETE FROM public.branches;

    DELETE FROM public.user_roles WHERE user_id <> auth.uid();
    DELETE FROM public.profiles WHERE id <> auth.uid();
    INSERT INTO public.user_roles(user_id, role)
    VALUES (auth.uid(), 'super_admin')
    ON CONFLICT (user_id, role) DO NOTHING;

    UPDATE public.app_settings
    SET company_name = 'Dealer ERP',
        tagline = NULL,
        logo_url = NULL,
        phone = NULL,
        address = NULL,
        invoice_footer = NULL,
        default_print_lang = 'en',
        updated_at = now()
    WHERE id = 1;
  END IF;

  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'reset_admin_data',
    jsonb_build_object('scope', v_scope, 'confirmation', upper(v_scope)));

  RETURN jsonb_build_object('status', 'reset', 'scope', v_scope);
END;
$$;

REVOKE ALL ON FUNCTION public.reset_admin_data(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reset_admin_data(text, text) TO authenticated;
