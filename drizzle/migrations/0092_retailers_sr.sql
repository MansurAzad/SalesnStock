-- 0092 — Dealer House 360 Phase 1: retailer master + SR assignment
--
-- User decisions 2026-12-13:
--   * Retailers are a SEPARATE list from branch customers, dealer
--     house only (retailers never buy from brand shops).
--   * A retailer can be assigned to SEVERAL SRs; SRs sell different
--     brands. Accounting is strictly per SR + brand: what a retailer
--     took from one SR settles with that SR only; one SR's account
--     never enters or shows in another SR's. Enforced here by RLS:
--     an SR reads only their own assignment rows, and later ledger
--     tables key on the assignment. Opening due therefore lives on
--     the ASSIGNMENT (per SR+brand), not on the retailer.
--   * Credit limit, discount % and payment days vary per retailer.
--     Approval: dealer_admin, dealer_manager or super_admin.
--   * SR has own login/role + commission from day one.
--
-- Writes only through SECURITY DEFINER RPCs (audit-logged); direct
-- INSERT/UPDATE/DELETE on the four tables is revoked from clients.

CREATE TABLE IF NOT EXISTS public.retailers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_name text NOT NULL,
  owner_name text,
  phone text NOT NULL,
  email text,
  address text,
  area text,
  trade_licence text,
  nid text,
  credit_limit numeric(14,2) NOT NULL DEFAULT 0 CHECK (credit_limit >= 0),
  discount_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (discount_pct >= 0 AND discount_pct <= 100),
  payment_days integer NOT NULL DEFAULT 0 CHECK (payment_days >= 0 AND payment_days <= 365),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'active', 'hold', 'blocked')),
  approval_status text NOT NULL DEFAULT 'pending'
    CHECK (approval_status IN ('pending', 'approved', 'rejected')),
  approved_by uuid,
  approved_at timestamptz,
  rejection_reason text,
  notes text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_retailers_phone ON public.retailers (phone);
CREATE INDEX IF NOT EXISTS idx_retailers_status ON public.retailers (status, approval_status);

CREATE TABLE IF NOT EXISTS public.sr_profiles (
  user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  territory text,
  commission_pct numeric(5,2) NOT NULL DEFAULT 0
    CHECK (commission_pct >= 0 AND commission_pct <= 100),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.sr_brands (
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  brand text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, brand)
);

CREATE TABLE IF NOT EXISTS public.retailer_sr_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  retailer_id uuid NOT NULL REFERENCES public.retailers(id) ON DELETE CASCADE,
  sr_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  brand text NOT NULL,
  opening_due numeric(14,2) NOT NULL DEFAULT 0 CHECK (opening_due >= 0),
  active boolean NOT NULL DEFAULT true,
  assigned_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (retailer_id, sr_user_id, brand)
);
CREATE INDEX IF NOT EXISTS idx_assignments_sr
  ON public.retailer_sr_assignments (sr_user_id, active);
CREATE INDEX IF NOT EXISTS idx_assignments_retailer
  ON public.retailer_sr_assignments (retailer_id, active);

-- Approvers / house readers.
CREATE OR REPLACE FUNCTION public.is_dealer_approver(_uid uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
    WHERE user_id = _uid
      AND role IN ('super_admin', 'dealer_admin', 'dealer_manager'))
$$;
REVOKE ALL ON FUNCTION public.is_dealer_approver(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_dealer_approver(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.can_read_retailers(_uid uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
    WHERE user_id = _uid
      AND role IN ('super_admin', 'dealer_admin', 'dealer_manager',
                   'accountant', 'auditor', 'owner'))
$$;
REVOKE ALL ON FUNCTION public.can_read_retailers(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_read_retailers(uuid) TO authenticated;

-- SR isolation predicate (SECURITY DEFINER avoids RLS recursion).
CREATE OR REPLACE FUNCTION public.sr_assigned_to_retailer(_uid uuid, _retailer uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.retailer_sr_assignments a
    WHERE a.retailer_id = _retailer AND a.sr_user_id = _uid AND a.active)
$$;
REVOKE ALL ON FUNCTION public.sr_assigned_to_retailer(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sr_assigned_to_retailer(uuid, uuid) TO authenticated;

ALTER TABLE public.retailers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sr_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sr_brands ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.retailer_sr_assignments ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.retailers, public.sr_profiles, public.sr_brands,
  public.retailer_sr_assignments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.retailers, public.sr_profiles, public.sr_brands,
  public.retailer_sr_assignments TO authenticated;
GRANT ALL ON public.retailers, public.sr_profiles, public.sr_brands,
  public.retailer_sr_assignments TO service_role;

DROP POLICY IF EXISTS "read retailers" ON public.retailers;
CREATE POLICY "read retailers" ON public.retailers
  FOR SELECT TO authenticated
  USING (public.can_read_retailers(auth.uid())
         OR public.sr_assigned_to_retailer(auth.uid(), id));

DROP POLICY IF EXISTS "read sr profiles" ON public.sr_profiles;
CREATE POLICY "read sr profiles" ON public.sr_profiles
  FOR SELECT TO authenticated
  USING (public.can_read_retailers(auth.uid()) OR user_id = auth.uid());

DROP POLICY IF EXISTS "read sr brands" ON public.sr_brands;
CREATE POLICY "read sr brands" ON public.sr_brands
  FOR SELECT TO authenticated
  USING (public.can_read_retailers(auth.uid()) OR user_id = auth.uid());

-- The isolation core: an SR sees ONLY their own assignment rows —
-- another SR's brand/opening due for the same retailer is invisible.
DROP POLICY IF EXISTS "read assignments" ON public.retailer_sr_assignments;
CREATE POLICY "read assignments" ON public.retailer_sr_assignments
  FOR SELECT TO authenticated
  USING (public.can_read_retailers(auth.uid()) OR sr_user_id = auth.uid());

-- ------------------------------------------------------------- RPCs
CREATE OR REPLACE FUNCTION public.upsert_retailer(
  _id uuid, _shop_name text, _owner_name text, _phone text, _email text,
  _address text, _area text, _trade_licence text, _nid text,
  _credit_limit numeric, _discount_pct numeric, _payment_days integer,
  _notes text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_old public.retailers%ROWTYPE;
BEGIN
  IF NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION 'Only Dealer Admin, Dealer Manager or Super Admin can manage retailers'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_shop_name), '') = '' OR coalesce(trim(_phone), '') = '' THEN
    RAISE EXCEPTION 'Shop name and phone are required';
  END IF;
  IF coalesce(_credit_limit, 0) < 0
     OR coalesce(_discount_pct, 0) < 0 OR coalesce(_discount_pct, 0) > 100
     OR coalesce(_payment_days, 0) < 0 OR coalesce(_payment_days, 0) > 365 THEN
    RAISE EXCEPTION 'Credit limit, discount %% or payment days out of range';
  END IF;

  IF _id IS NULL THEN
    INSERT INTO public.retailers (
      shop_name, owner_name, phone, email, address, area, trade_licence,
      nid, credit_limit, discount_pct, payment_days, notes, created_by)
    VALUES (
      trim(_shop_name), nullif(trim(coalesce(_owner_name,'')), ''),
      trim(_phone), nullif(trim(coalesce(_email,'')), ''),
      nullif(trim(coalesce(_address,'')), ''),
      nullif(trim(coalesce(_area,'')), ''),
      nullif(trim(coalesce(_trade_licence,'')), ''),
      nullif(trim(coalesce(_nid,'')), ''),
      coalesce(_credit_limit, 0), coalesce(_discount_pct, 0),
      coalesce(_payment_days, 0),
      nullif(trim(coalesce(_notes,'')), ''), auth.uid())
    RETURNING id INTO v_id;
  ELSE
    SELECT * INTO v_old FROM public.retailers WHERE id = _id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Retailer not found'; END IF;
    UPDATE public.retailers SET
      shop_name = trim(_shop_name),
      owner_name = nullif(trim(coalesce(_owner_name,'')), ''),
      phone = trim(_phone),
      email = nullif(trim(coalesce(_email,'')), ''),
      address = nullif(trim(coalesce(_address,'')), ''),
      area = nullif(trim(coalesce(_area,'')), ''),
      trade_licence = nullif(trim(coalesce(_trade_licence,'')), ''),
      nid = nullif(trim(coalesce(_nid,'')), ''),
      credit_limit = coalesce(_credit_limit, 0),
      discount_pct = coalesce(_discount_pct, 0),
      payment_days = coalesce(_payment_days, 0),
      notes = nullif(trim(coalesce(_notes,'')), ''),
      -- Changing credit terms of an approved retailer needs fresh
      -- approval before further credit sales (Phase 2 enforces).
      approval_status = CASE
        WHEN v_old.approval_status = 'approved'
         AND (v_old.credit_limit IS DISTINCT FROM coalesce(_credit_limit, 0)
           OR v_old.discount_pct IS DISTINCT FROM coalesce(_discount_pct, 0)
           OR v_old.payment_days IS DISTINCT FROM coalesce(_payment_days, 0))
        THEN 'pending' ELSE v_old.approval_status END,
      status = CASE
        WHEN v_old.approval_status = 'approved'
         AND (v_old.credit_limit IS DISTINCT FROM coalesce(_credit_limit, 0)
           OR v_old.discount_pct IS DISTINCT FROM coalesce(_discount_pct, 0)
           OR v_old.payment_days IS DISTINCT FROM coalesce(_payment_days, 0))
         AND v_old.status = 'active'
        THEN 'pending' ELSE v_old.status END,
      updated_at = now()
    WHERE id = _id
    RETURNING id INTO v_id;
  END IF;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'upsert_retailer',
          jsonb_build_object('retailer', v_id, 'shop', trim(_shop_name),
                             'credit_limit', coalesce(_credit_limit, 0),
                             'discount_pct', coalesce(_discount_pct, 0),
                             'payment_days', coalesce(_payment_days, 0)));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.upsert_retailer(uuid,text,text,text,text,text,text,text,text,numeric,numeric,integer,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_retailer(uuid,text,text,text,text,text,text,text,text,numeric,numeric,integer,text) TO authenticated;

CREATE OR REPLACE FUNCTION public.set_retailer_approval(
  _retailer uuid, _approve boolean, _reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION 'Only Dealer Admin, Dealer Manager or Super Admin can approve retailers'
      USING ERRCODE = '42501';
  END IF;
  UPDATE public.retailers SET
    approval_status = CASE WHEN _approve THEN 'approved' ELSE 'rejected' END,
    status = CASE WHEN _approve THEN 'active'
                  WHEN status = 'active' THEN 'pending' ELSE status END,
    approved_by = auth.uid(),
    approved_at = now(),
    rejection_reason = CASE WHEN _approve THEN NULL
                            ELSE nullif(trim(coalesce(_reason,'')), '') END,
    updated_at = now()
  WHERE id = _retailer;
  IF NOT FOUND THEN RAISE EXCEPTION 'Retailer not found'; END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'set_retailer_approval',
          jsonb_build_object('retailer', _retailer, 'approve', _approve,
                             'reason', _reason));
END $$;
REVOKE ALL ON FUNCTION public.set_retailer_approval(uuid,boolean,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_retailer_approval(uuid,boolean,text) TO authenticated;

CREATE OR REPLACE FUNCTION public.set_retailer_status(_retailer uuid, _status text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION 'Only Dealer Admin, Dealer Manager or Super Admin can change retailer status'
      USING ERRCODE = '42501';
  END IF;
  IF _status NOT IN ('active', 'hold', 'blocked') THEN
    RAISE EXCEPTION 'Status must be active, hold or blocked';
  END IF;
  UPDATE public.retailers SET status = _status, updated_at = now()
  WHERE id = _retailer
    AND (_status <> 'active' OR approval_status = 'approved');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Retailer not found or not approved yet';
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'set_retailer_status',
          jsonb_build_object('retailer', _retailer, 'status', _status));
END $$;
REVOKE ALL ON FUNCTION public.set_retailer_status(uuid,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_retailer_status(uuid,text) TO authenticated;

CREATE OR REPLACE FUNCTION public.assign_retailer_sr(
  _retailer uuid, _sr uuid, _brand text, _opening_due numeric)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION 'Only Dealer Admin, Dealer Manager or Super Admin can assign SRs'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_brand), '') = '' THEN
    RAISE EXCEPTION 'Brand is required for an SR assignment';
  END IF;
  IF coalesce(_opening_due, 0) < 0 THEN
    RAISE EXCEPTION 'Opening due cannot be negative';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.retailers WHERE id = _retailer) THEN
    RAISE EXCEPTION 'Retailer not found';
  END IF;
  IF NOT public.has_role(_sr, 'sr') THEN
    RAISE EXCEPTION 'Selected user does not have the SR role';
  END IF;
  INSERT INTO public.retailer_sr_assignments (
    retailer_id, sr_user_id, brand, opening_due, assigned_by)
  VALUES (_retailer, _sr, trim(_brand), coalesce(_opening_due, 0), auth.uid())
  ON CONFLICT (retailer_id, sr_user_id, brand) DO UPDATE SET
    opening_due = EXCLUDED.opening_due,
    active = true,
    assigned_by = auth.uid(),
    updated_at = now()
  RETURNING id INTO v_id;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'assign_retailer_sr',
          jsonb_build_object('retailer', _retailer, 'sr', _sr,
                             'brand', trim(_brand),
                             'opening_due', coalesce(_opening_due, 0)));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.assign_retailer_sr(uuid,uuid,text,numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assign_retailer_sr(uuid,uuid,text,numeric) TO authenticated;

CREATE OR REPLACE FUNCTION public.unassign_retailer_sr(_assignment uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION 'Only Dealer Admin, Dealer Manager or Super Admin can unassign SRs'
      USING ERRCODE = '42501';
  END IF;
  UPDATE public.retailer_sr_assignments
  SET active = false, updated_at = now() WHERE id = _assignment;
  IF NOT FOUND THEN RAISE EXCEPTION 'Assignment not found'; END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'unassign_retailer_sr',
          jsonb_build_object('assignment', _assignment));
END $$;
REVOKE ALL ON FUNCTION public.unassign_retailer_sr(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.unassign_retailer_sr(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.upsert_sr_profile(
  _user uuid, _territory text, _commission_pct numeric,
  _brands text[], _active boolean)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION 'Only Dealer Admin, Dealer Manager or Super Admin can manage SR profiles'
      USING ERRCODE = '42501';
  END IF;
  IF NOT public.has_role(_user, 'sr') THEN
    RAISE EXCEPTION 'Selected user does not have the SR role';
  END IF;
  IF coalesce(_commission_pct, 0) < 0 OR coalesce(_commission_pct, 0) > 100 THEN
    RAISE EXCEPTION 'Commission %% out of range';
  END IF;
  INSERT INTO public.sr_profiles (user_id, territory, commission_pct, active)
  VALUES (_user, nullif(trim(coalesce(_territory,'')), ''),
          coalesce(_commission_pct, 0), coalesce(_active, true))
  ON CONFLICT (user_id) DO UPDATE SET
    territory = EXCLUDED.territory,
    commission_pct = EXCLUDED.commission_pct,
    active = EXCLUDED.active,
    updated_at = now();
  DELETE FROM public.sr_brands WHERE user_id = _user;
  INSERT INTO public.sr_brands (user_id, brand)
  SELECT _user, trim(b) FROM unnest(coalesce(_brands, '{}'::text[])) AS b
  WHERE trim(b) <> ''
  ON CONFLICT DO NOTHING;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'upsert_sr_profile',
          jsonb_build_object('sr', _user,
                             'commission_pct', coalesce(_commission_pct, 0),
                             'brands', coalesce(_brands, '{}'::text[])));
END $$;
REVOKE ALL ON FUNCTION public.upsert_sr_profile(uuid,text,numeric,text[],boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_sr_profile(uuid,text,numeric,text[],boolean) TO authenticated;

-- 360 backup: new tables join the allowlist (FK order: retailers and
-- sr_profiles after profiles/user_roles; assignments last of the four).
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[]
LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log'] $$;

-- Guard
DO $$
DECLARE v_unclassified text;
BEGIN
  SELECT string_agg(c.relname, ', ') INTO v_unclassified
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'r'
     AND c.relname <> ALL (public.backup_v2_tables())
     AND c.relname NOT IN ('admin_backups', 'admin_backup_snapshot_rows',
                           'admin_backup_imports', 'admin_backup_import_rows');
  IF v_unclassified IS NOT NULL THEN
    RAISE EXCEPTION '0092 NOT APPLIED: unclassified public tables: %', v_unclassified;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'public' AND c.relname = 'retailers'
                    AND c.relrowsecurity) THEN
    RAISE EXCEPTION '0092 NOT APPLIED: retailers RLS not enabled';
  END IF;
  IF has_table_privilege('authenticated', 'public.retailers', 'INSERT')
     OR has_table_privilege('authenticated', 'public.retailer_sr_assignments', 'UPDATE') THEN
    RAISE EXCEPTION '0092 NOT APPLIED: direct client writes still granted';
  END IF;
  RAISE NOTICE '0092 guard: retailers/SR tables + RLS + RPCs present, backup allowlist 55 tables';
END $$;
