-- 0097 — Full accounting system (ADDITIVE ONLY).
--
-- Chart of accounts, owner capital/drawings, fixed assets +
-- straight-line depreciation inputs, loans + repayments, bank
-- accounts + reconciliation, double-entry journal (debit = credit
-- enforced in the RPC and by a deferred constraint trigger), and a
-- READ-ONLY sub-ledger aggregation RPC that maps the existing
-- cash-book / sales / stock / receivables / payables into report
-- totals WITHOUT changing any existing flow. No existing table,
-- function, page or behaviour is altered; the only existing objects
-- redefined are the backup_v2_* / reset_admin_data_v2() functions so
-- the new tables join the 360 backup/reset allowlist (67 -> 82
-- tables: +9 accounting, +6 legacy live-only tables classified
-- below).
--
-- Permissions: view = super_admin / owner / accountant / auditor.
-- Capital, fixed assets and loans are managed by super_admin / owner;
-- chart, journal and bank entries by super_admin / accountant.
-- Edit/delete of a saved entry is Super Admin only, reason-required
-- and audit-logged. Writes only through SECURITY DEFINER RPCs;
-- direct client writes are revoked, RLS read is viewer-gated.

-- ------------------------------------------------------------ helpers
CREATE OR REPLACE FUNCTION public.acct_can_view(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND (
    public.has_role(_uid, 'super_admin') OR
    public.has_role(_uid, 'owner') OR
    public.has_role(_uid, 'accountant') OR
    public.has_role(_uid, 'auditor'))
$$;
REVOKE ALL ON FUNCTION public.acct_can_view(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acct_can_view(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.acct_can_manage_capital(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND (
    public.has_role(_uid, 'super_admin') OR
    public.has_role(_uid, 'owner'))
$$;
REVOKE ALL ON FUNCTION public.acct_can_manage_capital(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.acct_can_manage_books(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND (
    public.has_role(_uid, 'super_admin') OR
    public.has_role(_uid, 'accountant'))
$$;
REVOKE ALL ON FUNCTION public.acct_can_manage_books(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.acct_assert_view()
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF NOT public.acct_can_view(auth.uid()) THEN
    RAISE EXCEPTION 'Accounting is limited to owner, super admin, accountant and auditor';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.acct_assert_view()
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------- tables
CREATE TABLE IF NOT EXISTS public.chart_of_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  account_type text NOT NULL CHECK (account_type IN
    ('asset','liability','equity','income','expense')),
  normal_balance text NOT NULL DEFAULT 'debit'
    CHECK (normal_balance IN ('debit','credit')),
  opening_debit numeric(14,2) NOT NULL DEFAULT 0
    CHECK (opening_debit >= 0),
  opening_credit numeric(14,2) NOT NULL DEFAULT 0
    CHECK (opening_credit >= 0),
  branch_id uuid REFERENCES public.branches(id) ON DELETE SET NULL,
  is_system boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (opening_debit = 0 OR opening_credit = 0)
);

CREATE TABLE IF NOT EXISTS public.capital_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('introduced','drawings')),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  method text NOT NULL DEFAULT 'cash' CHECK (method IN
    ('cash','bank','bkash','nagad','rocket','card','cheque','online')),
  branch_id uuid REFERENCES public.branches(id) ON DELETE SET NULL,
  entry_date date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_capital_entries_date
  ON public.capital_entries (entry_date, created_at);

CREATE TABLE IF NOT EXISTS public.fixed_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  category text NOT NULL DEFAULT 'Equipment',
  branch_id uuid REFERENCES public.branches(id) ON DELETE SET NULL,
  purchase_date date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  cost numeric(14,2) NOT NULL CHECK (cost > 0),
  salvage_value numeric(14,2) NOT NULL DEFAULT 0
    CHECK (salvage_value >= 0),
  life_months integer NOT NULL DEFAULT 60
    CHECK (life_months > 0 AND life_months <= 600),
  method text NOT NULL DEFAULT 'straight_line'
    CHECK (method = 'straight_line'),
  disposed_on date,
  disposal_amount numeric(14,2) NOT NULL DEFAULT 0
    CHECK (disposal_amount >= 0),
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (salvage_value <= cost),
  CHECK (disposed_on IS NULL OR disposed_on >= purchase_date)
);

CREATE TABLE IF NOT EXISTS public.loans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lender text NOT NULL,
  branch_id uuid REFERENCES public.branches(id) ON DELETE SET NULL,
  principal numeric(14,2) NOT NULL CHECK (principal > 0),
  annual_rate_pct numeric(8,4) NOT NULL DEFAULT 0
    CHECK (annual_rate_pct >= 0 AND annual_rate_pct <= 100),
  start_date date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  term_months integer NOT NULL DEFAULT 12
    CHECK (term_months > 0 AND term_months <= 360),
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.loan_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  loan_id uuid NOT NULL REFERENCES public.loans(id) ON DELETE CASCADE,
  pay_date date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  principal_part numeric(14,2) NOT NULL DEFAULT 0
    CHECK (principal_part >= 0),
  interest_part numeric(14,2) NOT NULL DEFAULT 0
    CHECK (interest_part >= 0),
  method text NOT NULL DEFAULT 'bank' CHECK (method IN
    ('cash','bank','bkash','nagad','rocket','card','cheque','online')),
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (abs(amount - principal_part - interest_part) < 0.005)
);
CREATE INDEX IF NOT EXISTS idx_loan_payments_loan
  ON public.loan_payments (loan_id, pay_date);

CREATE TABLE IF NOT EXISTS public.bank_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  bank_name text,
  account_no text,
  branch_id uuid REFERENCES public.branches(id) ON DELETE SET NULL,
  opening_balance numeric(14,2) NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.bank_reconciliations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bank_account_id uuid NOT NULL
    REFERENCES public.bank_accounts(id) ON DELETE CASCADE,
  statement_date date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  statement_balance numeric(14,2) NOT NULL,
  book_balance numeric(14,2) NOT NULL,
  difference numeric(14,2) NOT NULL,
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_bank_recon_account
  ON public.bank_reconciliations (bank_account_id, statement_date);

CREATE TABLE IF NOT EXISTS public.journal_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  voucher_no text NOT NULL UNIQUE DEFAULT
    ('JV-' || to_char(now(), 'YYMMDD') || '-'
     || substr(gen_random_uuid()::text, 1, 8)),
  entry_date date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  branch_id uuid REFERENCES public.branches(id) ON DELETE SET NULL,
  memo text,
  source text NOT NULL DEFAULT 'manual'
    CHECK (source IN ('manual','opening','adjustment')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_journal_entries_date
  ON public.journal_entries (entry_date, created_at);

CREATE TABLE IF NOT EXISTS public.journal_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_id uuid NOT NULL
    REFERENCES public.journal_entries(id) ON DELETE CASCADE,
  account_id uuid NOT NULL
    REFERENCES public.chart_of_accounts(id) ON DELETE RESTRICT,
  debit numeric(14,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit numeric(14,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((debit > 0) <> (credit > 0))
);
CREATE INDEX IF NOT EXISTS idx_journal_lines_entry
  ON public.journal_lines (entry_id);
CREATE INDEX IF NOT EXISTS idx_journal_lines_account
  ON public.journal_lines (account_id);

-- Double-entry guard at the database level too: any journal entry
-- touched in a transaction must balance before commit. (Deferred so
-- the RPC can insert the header and lines in any order.)
CREATE OR REPLACE FUNCTION public.acct_journal_balance_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_entry uuid; v_debit numeric; v_credit numeric; v_lines int;
BEGIN
  v_entry := coalesce(NEW.entry_id, OLD.entry_id);
  -- Entry itself deleted (cascade): nothing left to balance.
  IF NOT EXISTS (SELECT 1 FROM public.journal_entries
                  WHERE id = v_entry) THEN
    RETURN NULL;
  END IF;
  SELECT count(*), coalesce(sum(debit),0), coalesce(sum(credit),0)
    INTO v_lines, v_debit, v_credit
    FROM public.journal_lines WHERE entry_id = v_entry;
  IF v_lines < 2 OR abs(v_debit - v_credit) >= 0.005 OR v_debit <= 0 THEN
    RAISE EXCEPTION 'Journal entry must balance: debit % <> credit %',
      v_debit, v_credit;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_acct_journal_balance ON public.journal_lines;
CREATE CONSTRAINT TRIGGER trg_acct_journal_balance
  AFTER INSERT OR UPDATE OR DELETE ON public.journal_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.acct_journal_balance_guard();

-- ------------------------------------------------------ seed chart
INSERT INTO public.chart_of_accounts
  (code, name, account_type, normal_balance, is_system) VALUES
  ('1000','Cash in hand','asset','debit',true),
  ('1010','Bank balance','asset','debit',true),
  ('1020','Mobile banking (bKash/Nagad/Rocket)','asset','debit',true),
  ('1100','Inventory — phones','asset','debit',true),
  ('1110','Inventory — accessories','asset','debit',true),
  ('1200','Customer receivable (kisti)','asset','debit',true),
  ('1210','Finance partner receivable','asset','debit',true),
  ('1220','Retailer receivable','asset','debit',true),
  ('1230','Supplier advance','asset','debit',true),
  ('1300','Fixed assets','asset','debit',true),
  ('1310','Accumulated depreciation','asset','credit',true),
  ('2000','Supplier payable','liability','credit',true),
  ('2100','Loans and borrowings','liability','credit',true),
  ('2200','Other payable','liability','credit',true),
  ('3000','Owner capital','equity','credit',true),
  ('3010','Owner drawings','equity','debit',true),
  ('3020','Retained earnings','equity','credit',true),
  ('4000','Sales revenue','income','credit',true),
  ('4010','Other income','income','credit',true),
  ('5000','Cost of goods sold','expense','debit',true),
  ('5100','Operating expenses','expense','debit',true),
  ('5110','Depreciation expense','expense','debit',true),
  ('5120','Interest expense','expense','debit',true)
ON CONFLICT (code) DO NOTHING;

-- --------------------------------------------------------------- RLS
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['chart_of_accounts','capital_entries',
      'fixed_assets','loans','loan_payments','bank_accounts',
      'bank_reconciliations','journal_entries','journal_lines']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I',
                   'acct view ' || t, t);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated '
      'USING (public.acct_can_view(auth.uid()))',
      'acct view ' || t, t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon', t);
    EXECUTE format(
      'REVOKE INSERT, UPDATE, DELETE ON public.%I FROM authenticated', t);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', t);
    EXECUTE format('GRANT ALL ON public.%I TO service_role', t);
  END LOOP;
END $$;

-- --------------------------------------------------------- write RPCs
-- Generic save/delete per entity. p carries the row as jsonb; an id
-- in p means edit (Super Admin only, reason in p->>'_reason').
CREATE OR REPLACE FUNCTION public.acct_audit(
  _action text, _details jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), _action, _details)
$$;
REVOKE ALL ON FUNCTION public.acct_audit(text, jsonb)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.acct_save_chart_account(p jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid := nullif(p->>'id','')::uuid; v_old jsonb;
BEGIN
  IF NOT public.acct_can_manage_books(auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed to manage the chart of accounts';
  END IF;
  IF v_id IS NOT NULL THEN
    IF NOT public.has_role(auth.uid(), 'super_admin') THEN
      RAISE EXCEPTION 'Only Super Admin can edit a saved account';
    END IF;
    IF coalesce(trim(p->>'_reason'),'') = '' THEN
      RAISE EXCEPTION 'A reason is required to edit';
    END IF;
    SELECT to_jsonb(c) INTO v_old FROM public.chart_of_accounts c
     WHERE c.id = v_id;
    IF v_old IS NULL THEN RAISE EXCEPTION 'Account not found'; END IF;
    UPDATE public.chart_of_accounts SET
      code = coalesce(nullif(trim(p->>'code'),''), code),
      name = coalesce(nullif(trim(p->>'name'),''), name),
      account_type = coalesce(nullif(p->>'account_type',''), account_type),
      normal_balance = coalesce(nullif(p->>'normal_balance',''), normal_balance),
      opening_debit = coalesce((p->>'opening_debit')::numeric, opening_debit),
      opening_credit = coalesce((p->>'opening_credit')::numeric, opening_credit),
      branch_id = nullif(p->>'branch_id','')::uuid,
      is_active = coalesce((p->>'is_active')::boolean, is_active),
      note = p->>'note', updated_at = now()
     WHERE id = v_id;
    PERFORM public.acct_audit('acct_chart_account_edit',
      jsonb_build_object('id', v_id, 'reason', p->>'_reason', 'before', v_old));
    RETURN v_id;
  END IF;
  INSERT INTO public.chart_of_accounts
    (code, name, account_type, normal_balance, opening_debit,
     opening_credit, branch_id, note, created_by)
  VALUES (trim(p->>'code'), trim(p->>'name'), p->>'account_type',
    coalesce(nullif(p->>'normal_balance',''),'debit'),
    coalesce((p->>'opening_debit')::numeric,0),
    coalesce((p->>'opening_credit')::numeric,0),
    nullif(p->>'branch_id','')::uuid, p->>'note', auth.uid())
  RETURNING id INTO v_id;
  PERFORM public.acct_audit('acct_chart_account_create',
    jsonb_build_object('id', v_id, 'code', p->>'code'));
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION public.acct_save_capital(p jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid := nullif(p->>'id','')::uuid; v_old jsonb;
BEGIN
  IF NOT public.acct_can_manage_capital(auth.uid()) THEN
    RAISE EXCEPTION 'Only owner or Super Admin can manage capital';
  END IF;
  IF v_id IS NOT NULL THEN
    IF NOT public.has_role(auth.uid(), 'super_admin') THEN
      RAISE EXCEPTION 'Only Super Admin can edit a saved entry';
    END IF;
    IF coalesce(trim(p->>'_reason'),'') = '' THEN
      RAISE EXCEPTION 'A reason is required to edit';
    END IF;
    SELECT to_jsonb(c) INTO v_old FROM public.capital_entries c
     WHERE c.id = v_id;
    IF v_old IS NULL THEN RAISE EXCEPTION 'Capital entry not found'; END IF;
    UPDATE public.capital_entries SET
      kind = coalesce(nullif(p->>'kind',''), kind),
      amount = coalesce((p->>'amount')::numeric, amount),
      method = coalesce(nullif(p->>'method',''), method),
      branch_id = nullif(p->>'branch_id','')::uuid,
      entry_date = coalesce((p->>'entry_date')::date, entry_date),
      note = p->>'note', updated_at = now()
     WHERE id = v_id;
    PERFORM public.acct_audit('acct_capital_edit',
      jsonb_build_object('id', v_id, 'reason', p->>'_reason', 'before', v_old));
    RETURN v_id;
  END IF;
  INSERT INTO public.capital_entries
    (kind, amount, method, branch_id, entry_date, note, created_by)
  VALUES (p->>'kind', (p->>'amount')::numeric,
    coalesce(nullif(p->>'method',''),'cash'),
    nullif(p->>'branch_id','')::uuid,
    coalesce((p->>'entry_date')::date,
             (now() AT TIME ZONE 'Asia/Dhaka')::date),
    p->>'note', auth.uid())
  RETURNING id INTO v_id;
  PERFORM public.acct_audit('acct_capital_create',
    jsonb_build_object('id', v_id, 'kind', p->>'kind',
                       'amount', p->>'amount'));
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION public.acct_save_fixed_asset(p jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid := nullif(p->>'id','')::uuid; v_old jsonb;
BEGIN
  IF NOT public.acct_can_manage_capital(auth.uid()) THEN
    RAISE EXCEPTION 'Only owner or Super Admin can manage fixed assets';
  END IF;
  IF v_id IS NOT NULL THEN
    IF NOT public.has_role(auth.uid(), 'super_admin') THEN
      RAISE EXCEPTION 'Only Super Admin can edit a saved asset';
    END IF;
    IF coalesce(trim(p->>'_reason'),'') = '' THEN
      RAISE EXCEPTION 'A reason is required to edit';
    END IF;
    SELECT to_jsonb(f) INTO v_old FROM public.fixed_assets f
     WHERE f.id = v_id;
    IF v_old IS NULL THEN RAISE EXCEPTION 'Fixed asset not found'; END IF;
    UPDATE public.fixed_assets SET
      name = coalesce(nullif(trim(p->>'name'),''), name),
      category = coalesce(nullif(trim(p->>'category'),''), category),
      branch_id = nullif(p->>'branch_id','')::uuid,
      purchase_date = coalesce((p->>'purchase_date')::date, purchase_date),
      cost = coalesce((p->>'cost')::numeric, cost),
      salvage_value = coalesce((p->>'salvage_value')::numeric, salvage_value),
      life_months = coalesce((p->>'life_months')::integer, life_months),
      disposed_on = nullif(p->>'disposed_on','')::date,
      disposal_amount = coalesce((p->>'disposal_amount')::numeric, disposal_amount),
      note = p->>'note', updated_at = now()
     WHERE id = v_id;
    PERFORM public.acct_audit('acct_fixed_asset_edit',
      jsonb_build_object('id', v_id, 'reason', p->>'_reason', 'before', v_old));
    RETURN v_id;
  END IF;
  INSERT INTO public.fixed_assets
    (name, category, branch_id, purchase_date, cost, salvage_value,
     life_months, disposed_on, disposal_amount, note, created_by)
  VALUES (trim(p->>'name'),
    coalesce(nullif(trim(p->>'category'),''),'Equipment'),
    nullif(p->>'branch_id','')::uuid,
    coalesce((p->>'purchase_date')::date,
             (now() AT TIME ZONE 'Asia/Dhaka')::date),
    (p->>'cost')::numeric,
    coalesce((p->>'salvage_value')::numeric,0),
    coalesce((p->>'life_months')::integer,60),
    nullif(p->>'disposed_on','')::date,
    coalesce((p->>'disposal_amount')::numeric,0),
    p->>'note', auth.uid())
  RETURNING id INTO v_id;
  PERFORM public.acct_audit('acct_fixed_asset_create',
    jsonb_build_object('id', v_id, 'name', p->>'name', 'cost', p->>'cost'));
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION public.acct_save_loan(p jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid := nullif(p->>'id','')::uuid; v_old jsonb;
BEGIN
  IF NOT public.acct_can_manage_capital(auth.uid()) THEN
    RAISE EXCEPTION 'Only owner or Super Admin can manage loans';
  END IF;
  IF v_id IS NOT NULL THEN
    IF NOT public.has_role(auth.uid(), 'super_admin') THEN
      RAISE EXCEPTION 'Only Super Admin can edit a saved loan';
    END IF;
    IF coalesce(trim(p->>'_reason'),'') = '' THEN
      RAISE EXCEPTION 'A reason is required to edit';
    END IF;
    SELECT to_jsonb(l) INTO v_old FROM public.loans l WHERE l.id = v_id;
    IF v_old IS NULL THEN RAISE EXCEPTION 'Loan not found'; END IF;
    UPDATE public.loans SET
      lender = coalesce(nullif(trim(p->>'lender'),''), lender),
      branch_id = nullif(p->>'branch_id','')::uuid,
      principal = coalesce((p->>'principal')::numeric, principal),
      annual_rate_pct = coalesce((p->>'annual_rate_pct')::numeric, annual_rate_pct),
      start_date = coalesce((p->>'start_date')::date, start_date),
      term_months = coalesce((p->>'term_months')::integer, term_months),
      note = p->>'note', updated_at = now()
     WHERE id = v_id;
    PERFORM public.acct_audit('acct_loan_edit',
      jsonb_build_object('id', v_id, 'reason', p->>'_reason', 'before', v_old));
    RETURN v_id;
  END IF;
  INSERT INTO public.loans
    (lender, branch_id, principal, annual_rate_pct, start_date,
     term_months, note, created_by)
  VALUES (trim(p->>'lender'), nullif(p->>'branch_id','')::uuid,
    (p->>'principal')::numeric,
    coalesce((p->>'annual_rate_pct')::numeric,0),
    coalesce((p->>'start_date')::date,
             (now() AT TIME ZONE 'Asia/Dhaka')::date),
    coalesce((p->>'term_months')::integer,12),
    p->>'note', auth.uid())
  RETURNING id INTO v_id;
  PERFORM public.acct_audit('acct_loan_create',
    jsonb_build_object('id', v_id, 'lender', p->>'lender',
                       'principal', p->>'principal'));
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION public.acct_save_loan_payment(p jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid := nullif(p->>'id','')::uuid; v_old jsonb;
BEGIN
  IF NOT public.acct_can_manage_capital(auth.uid()) THEN
    RAISE EXCEPTION 'Only owner or Super Admin can manage loan payments';
  END IF;
  IF v_id IS NOT NULL THEN
    IF NOT public.has_role(auth.uid(), 'super_admin') THEN
      RAISE EXCEPTION 'Only Super Admin can edit a saved payment';
    END IF;
    IF coalesce(trim(p->>'_reason'),'') = '' THEN
      RAISE EXCEPTION 'A reason is required to edit';
    END IF;
    SELECT to_jsonb(l) INTO v_old FROM public.loan_payments l
     WHERE l.id = v_id;
    IF v_old IS NULL THEN RAISE EXCEPTION 'Loan payment not found'; END IF;
    UPDATE public.loan_payments SET
      pay_date = coalesce((p->>'pay_date')::date, pay_date),
      amount = coalesce((p->>'amount')::numeric, amount),
      principal_part = coalesce((p->>'principal_part')::numeric, principal_part),
      interest_part = coalesce((p->>'interest_part')::numeric, interest_part),
      method = coalesce(nullif(p->>'method',''), method),
      note = p->>'note', updated_at = now()
     WHERE id = v_id;
    PERFORM public.acct_audit('acct_loan_payment_edit',
      jsonb_build_object('id', v_id, 'reason', p->>'_reason', 'before', v_old));
    RETURN v_id;
  END IF;
  INSERT INTO public.loan_payments
    (loan_id, pay_date, amount, principal_part, interest_part, method,
     note, created_by)
  VALUES ((p->>'loan_id')::uuid,
    coalesce((p->>'pay_date')::date,
             (now() AT TIME ZONE 'Asia/Dhaka')::date),
    (p->>'amount')::numeric,
    coalesce((p->>'principal_part')::numeric,0),
    coalesce((p->>'interest_part')::numeric,0),
    coalesce(nullif(p->>'method',''),'bank'),
    p->>'note', auth.uid())
  RETURNING id INTO v_id;
  PERFORM public.acct_audit('acct_loan_payment_create',
    jsonb_build_object('id', v_id, 'loan_id', p->>'loan_id',
                       'amount', p->>'amount'));
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION public.acct_save_bank_account(p jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid := nullif(p->>'id','')::uuid; v_old jsonb;
BEGIN
  IF NOT public.acct_can_manage_books(auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed to manage bank accounts';
  END IF;
  IF v_id IS NOT NULL THEN
    IF NOT public.has_role(auth.uid(), 'super_admin') THEN
      RAISE EXCEPTION 'Only Super Admin can edit a saved bank account';
    END IF;
    IF coalesce(trim(p->>'_reason'),'') = '' THEN
      RAISE EXCEPTION 'A reason is required to edit';
    END IF;
    SELECT to_jsonb(b) INTO v_old FROM public.bank_accounts b
     WHERE b.id = v_id;
    IF v_old IS NULL THEN RAISE EXCEPTION 'Bank account not found'; END IF;
    UPDATE public.bank_accounts SET
      name = coalesce(nullif(trim(p->>'name'),''), name),
      bank_name = p->>'bank_name', account_no = p->>'account_no',
      branch_id = nullif(p->>'branch_id','')::uuid,
      opening_balance = coalesce((p->>'opening_balance')::numeric, opening_balance),
      is_active = coalesce((p->>'is_active')::boolean, is_active),
      note = p->>'note', updated_at = now()
     WHERE id = v_id;
    PERFORM public.acct_audit('acct_bank_account_edit',
      jsonb_build_object('id', v_id, 'reason', p->>'_reason', 'before', v_old));
    RETURN v_id;
  END IF;
  INSERT INTO public.bank_accounts
    (name, bank_name, account_no, branch_id, opening_balance, note,
     created_by)
  VALUES (trim(p->>'name'), p->>'bank_name', p->>'account_no',
    nullif(p->>'branch_id','')::uuid,
    coalesce((p->>'opening_balance')::numeric,0),
    p->>'note', auth.uid())
  RETURNING id INTO v_id;
  PERFORM public.acct_audit('acct_bank_account_create',
    jsonb_build_object('id', v_id, 'name', p->>'name'));
  RETURN v_id;
END $$;

-- Book balance of a bank account = opening + net bank-method
-- cash-book movement (its branch only, when a branch is set) up to
-- the statement date. Read-only over transactions; nothing written
-- back into the cash book.
CREATE OR REPLACE FUNCTION public.acct_bank_book_balance(
  _account uuid, _as_of date)
RETURNS numeric LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_open numeric; v_branch uuid; v_net numeric;
BEGIN
  PERFORM public.acct_assert_view();
  SELECT opening_balance, branch_id INTO v_open, v_branch
    FROM public.bank_accounts WHERE id = _account;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bank account not found'; END IF;
  SELECT coalesce(sum(CASE WHEN kind = 'income'
                           THEN amount ELSE -amount END), 0)
    INTO v_net
    FROM public.transactions
   WHERE method = 'bank'
     AND (v_branch IS NULL OR branch_id = v_branch)
     AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
         <= coalesce(_as_of, (now() AT TIME ZONE 'Asia/Dhaka')::date);
  RETURN v_open + v_net;
END $$;

CREATE OR REPLACE FUNCTION public.acct_save_bank_reconciliation(p jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid; v_book numeric; v_stmt numeric;
  v_date date := coalesce((p->>'statement_date')::date,
                          (now() AT TIME ZONE 'Asia/Dhaka')::date);
BEGIN
  IF NOT public.acct_can_manage_books(auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed to reconcile bank accounts';
  END IF;
  v_stmt := (p->>'statement_balance')::numeric;
  v_book := public.acct_bank_book_balance(
    (p->>'bank_account_id')::uuid, v_date);
  INSERT INTO public.bank_reconciliations
    (bank_account_id, statement_date, statement_balance, book_balance,
     difference, note, created_by)
  VALUES ((p->>'bank_account_id')::uuid, v_date, v_stmt, v_book,
    v_stmt - v_book, p->>'note', auth.uid())
  RETURNING id INTO v_id;
  PERFORM public.acct_audit('acct_bank_reconciliation_create',
    jsonb_build_object('id', v_id, 'statement_balance', v_stmt,
                       'book_balance', v_book));
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION public.acct_save_journal(p jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id uuid := nullif(p->>'id','')::uuid;
  v_lines jsonb := coalesce(p->'lines', '[]'::jsonb);
  v_debit numeric; v_credit numeric; v_count int; v_old jsonb;
BEGIN
  IF NOT public.acct_can_manage_books(auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed to post journal entries';
  END IF;
  SELECT count(*),
         coalesce(sum(coalesce((l->>'debit')::numeric,0)),0),
         coalesce(sum(coalesce((l->>'credit')::numeric,0)),0)
    INTO v_count, v_debit, v_credit
    FROM jsonb_array_elements(v_lines) AS l;
  IF v_count < 2 THEN
    RAISE EXCEPTION 'A journal entry needs at least two lines';
  END IF;
  IF abs(v_debit - v_credit) >= 0.005 OR v_debit <= 0 THEN
    RAISE EXCEPTION 'Journal entry must balance: debit % <> credit %',
      v_debit, v_credit;
  END IF;
  IF v_id IS NOT NULL THEN
    IF NOT public.has_role(auth.uid(), 'super_admin') THEN
      RAISE EXCEPTION 'Only Super Admin can edit a saved journal entry';
    END IF;
    IF coalesce(trim(p->>'_reason'),'') = '' THEN
      RAISE EXCEPTION 'A reason is required to edit';
    END IF;
    SELECT to_jsonb(j) INTO v_old FROM public.journal_entries j
     WHERE j.id = v_id;
    IF v_old IS NULL THEN RAISE EXCEPTION 'Journal entry not found'; END IF;
    UPDATE public.journal_entries SET
      entry_date = coalesce((p->>'entry_date')::date, entry_date),
      branch_id = nullif(p->>'branch_id','')::uuid,
      memo = p->>'memo',
      source = coalesce(nullif(p->>'source',''), source),
      updated_at = now()
     WHERE id = v_id;
    DELETE FROM public.journal_lines WHERE entry_id = v_id;
    PERFORM public.acct_audit('acct_journal_edit',
      jsonb_build_object('id', v_id, 'reason', p->>'_reason', 'before', v_old));
  ELSE
    INSERT INTO public.journal_entries
      (entry_date, branch_id, memo, source, created_by)
    VALUES (coalesce((p->>'entry_date')::date,
                     (now() AT TIME ZONE 'Asia/Dhaka')::date),
      nullif(p->>'branch_id','')::uuid, p->>'memo',
      coalesce(nullif(p->>'source',''),'manual'), auth.uid())
    RETURNING id INTO v_id;
    PERFORM public.acct_audit('acct_journal_create',
      jsonb_build_object('id', v_id, 'debit', v_debit));
  END IF;
  INSERT INTO public.journal_lines
    (entry_id, account_id, debit, credit, note)
  SELECT v_id, (l->>'account_id')::uuid,
         coalesce((l->>'debit')::numeric,0),
         coalesce((l->>'credit')::numeric,0), l->>'note'
    FROM jsonb_array_elements(v_lines) AS l;
  RETURN v_id;
END $$;

-- Super Admin delete for every accounting entity, reason + audit.
CREATE OR REPLACE FUNCTION public.acct_delete_entry(
  _entity text, _id uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_old jsonb; v_table text;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can delete accounting entries';
  END IF;
  IF coalesce(trim(_reason),'') = '' THEN
    RAISE EXCEPTION 'A reason is required to delete';
  END IF;
  v_table := CASE _entity
    WHEN 'chart_account' THEN 'chart_of_accounts'
    WHEN 'capital' THEN 'capital_entries'
    WHEN 'fixed_asset' THEN 'fixed_assets'
    WHEN 'loan' THEN 'loans'
    WHEN 'loan_payment' THEN 'loan_payments'
    WHEN 'bank_account' THEN 'bank_accounts'
    WHEN 'bank_reconciliation' THEN 'bank_reconciliations'
    WHEN 'journal' THEN 'journal_entries'
    ELSE NULL END;
  IF v_table IS NULL THEN RAISE EXCEPTION 'Unknown entity %', _entity; END IF;
  IF _entity = 'chart_account' AND EXISTS (
       SELECT 1 FROM public.chart_of_accounts
        WHERE id = _id AND is_system) THEN
    RAISE EXCEPTION 'System accounts cannot be deleted; deactivate instead';
  END IF;
  EXECUTE format('SELECT to_jsonb(t) FROM public.%I t WHERE t.id = $1',
                 v_table) INTO v_old USING _id;
  IF v_old IS NULL THEN RAISE EXCEPTION 'Entry not found'; END IF;
  EXECUTE format('DELETE FROM public.%I WHERE id = $1', v_table)
    USING _id;
  PERFORM public.acct_audit('acct_' || _entity || '_delete',
    jsonb_build_object('id', _id, 'reason', _reason, 'before', v_old));
END $$;

DO $$
DECLARE fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'acct_save_chart_account(jsonb)','acct_save_capital(jsonb)',
    'acct_save_fixed_asset(jsonb)','acct_save_loan(jsonb)',
    'acct_save_loan_payment(jsonb)','acct_save_bank_account(jsonb)',
    'acct_bank_book_balance(uuid,date)',
    'acct_save_bank_reconciliation(jsonb)','acct_save_journal(jsonb)',
    'acct_delete_entry(text,uuid,text)']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO authenticated', fn);
  END LOOP;
END $$;

-- ------------------------------------------- sub-ledger aggregation
-- READ-ONLY mapping of the existing sub-ledgers into accounting
-- totals. Existing flows are untouched: this only SELECTs.
-- Period figures use [_from, _to]; balance figures are as of _to
-- (inventory/receivables/payables are current sub-ledger balances —
-- the existing system keeps no historical snapshot of them, so they
-- are labelled current in the UI).
CREATE OR REPLACE FUNCTION public.acct_subledger_totals(
  _from date, _to date, _branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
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
                              'Retailer collection','Accessory sale')),0),
    'expenses_by_category', coalesce((SELECT jsonb_agg(
        jsonb_build_object('category', category, 'total', total)
        ORDER BY total DESC)
       FROM (SELECT category, sum(total) AS total FROM tx_period
              WHERE kind='expense'
                AND category NOT IN ('Purchase payment',
                  'Supplier advance','Sale refund','Reversal',
                  'HQ deposit','Retailer sale refund')
              GROUP BY category) e), '[]'::jsonb),
    'expenses_total', coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='expense'
         AND category NOT IN ('Purchase payment','Supplier advance',
           'Sale refund','Reversal','HQ deposit',
           'Retailer sale refund')),0),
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
        AND (_branch IS NULL OR i.branch_id = _branch)),0),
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
END $$;
REVOKE ALL ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  TO authenticated;

-- ------------------------------------------------------------ backup
-- 82 tables: the 0095 list (67) + the nine accounting tables + six
-- LEGACY LIVE-ONLY tables found on the production database when
-- 0097 first ran (2026-12-15 guard failure): transfers,
-- employee_attendance, salary_payments, daily_cash,
-- chat_conversation_members, chat_call_signals. No migration
-- creates them and no app code reads or writes them -- they are
-- superseded by stock_transfers/transfer_items, attendance,
-- employee_payroll, daily_cash_records and chat_participants
-- (chat_call_signals has no successor; call setup is not persisted
-- by the app). They may still hold historical business rows, so
-- they are BACKED UP like every other data table rather than
-- excluded: a 360 backup/reset must not silently omit or leave
-- behind salary, attendance, daily-cash or transfer history.
-- chat_call_signals is ephemeral call-setup data, but it is
-- included too: the app never reads it, so restoring stale rows is
-- inert, while excluding it would leave it behind on factory reset
-- (and could block deleting chat_calls/chat_conversations if it
-- carries FKs to them). Same precedent as chat_presence.
-- Legacy tables are appended LAST: their exact FKs are unknown, so
-- every known parent is inserted before them and reset deletes
-- them first (reverse order).
-- A fresh database built from these migrations does NOT have the
-- six legacy tables, so backup_v2_counts/backup_snapshot_create/
-- backup_import_apply/reset_admin_data_v2 below treat a MISSING
-- legacy table as empty (count 0, nothing to snapshot/delete) --
-- while a missing non-legacy table still fails loudly. Restore
-- refuses, by name, to drop staged legacy rows when the target
-- database lacks the legacy table: no silent data loss.
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'chat_conversation_members', 'chat_call_signals'] $$;

-- Reset scopes clear the accounting tables too (0095 body + nine
-- tables in every scope; chart of accounts is re-seeded by 0097 on
-- re-apply, and factory reset keeps the seed via the same insert).
-- Legacy scope mirror of their successors: transfers /
-- employee_attendance / salary_payments / daily_cash clear in every
-- scope (like stock_transfers / attendance / employee_payroll /
-- daily_cash_records); chat_conversation_members /
-- chat_call_signals clear on factory only (like chat_participants /
-- chat_calls). Absent legacy tables are skipped, never an error.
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
    WHEN 'operational' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash']
    WHEN 'master' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'chat_conversation_members', 'chat_call_signals']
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

-- Backup export/restore helpers redefined (0089 bodies) ONLY so a
-- missing legacy live-only table is treated as empty; every other
-- behaviour, check and grant is unchanged.
CREATE OR REPLACE FUNCTION public.backup_v2_counts(_tables text[])
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_table text;
  v_count bigint;
  v_result jsonb := '{}'::jsonb;
BEGIN
  FOREACH v_table IN ARRAY _tables LOOP
    -- Legacy live-only tables (0097) may not exist on a fresh
    -- database: count them as empty. Any other missing table
    -- still fails loudly below.
    IF v_table IN ('transfers', 'employee_attendance', 'salary_payments',
                    'daily_cash', 'chat_conversation_members',
                    'chat_call_signals')
       AND to_regclass('public.' || v_table) IS NULL THEN
      v_result := v_result || jsonb_build_object(v_table, 0);
      CONTINUE;
    END IF;
    EXECUTE format('SELECT count(*) FROM public.%I', v_table) INTO v_count;
    v_result := v_result || jsonb_build_object(v_table, v_count);
  END LOOP;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.backup_snapshot_create(_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '10min'
AS $$
DECLARE
  v_snapshot uuid := gen_random_uuid();
  v_table text;
  v_counts jsonb := '{}'::jsonb;
  v_count bigint;
  v_total bigint := 0;
BEGIN
  PERFORM public.backup_v2_assert_actor(_actor);

  DELETE FROM public.admin_backup_snapshot_rows
   WHERE created_at < now() - interval '1 day';
  DELETE FROM public.admin_backup_imports
   WHERE created_at < now() - interval '1 day' AND status <> 'applied';
  DELETE FROM public.admin_backups
   WHERE id NOT IN (SELECT id FROM public.admin_backups
                     ORDER BY created_at DESC LIMIT 50);

  FOREACH v_table IN ARRAY public.backup_v2_tables() LOOP
    -- Legacy live-only tables (0097) may not exist on a fresh
    -- database: snapshot them as empty so the manifest still
    -- lists every allowlisted table.
    IF v_table IN ('transfers', 'employee_attendance', 'salary_payments',
                    'daily_cash', 'chat_conversation_members',
                    'chat_call_signals')
       AND to_regclass('public.' || v_table) IS NULL THEN
      v_counts := v_counts || jsonb_build_object(v_table, 0);
      CONTINUE;
    END IF;
    EXECUTE format(
      'INSERT INTO public.admin_backup_snapshot_rows(snapshot_id, table_name, row_data)
       SELECT $1, $2, to_jsonb(t) FROM public.%I t', v_table)
      USING v_snapshot, v_table;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_counts := v_counts || jsonb_build_object(v_table, v_count);
    v_total := v_total + v_count;
  END LOOP;

  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (_actor, 'backup_snapshot_create',
          jsonb_build_object('snapshot', v_snapshot, 'rows', v_total));

  RETURN jsonb_build_object(
    'snapshot_id', v_snapshot,
    'counts', v_counts,
    'total_rows', v_total,
    'created_at', now());
END;
$$;

CREATE OR REPLACE FUNCTION public.backup_import_apply(
  _actor uuid, _import_id uuid, _confirmation text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '10min'
AS $$
DECLARE
  v_import public.admin_backup_imports;
  v_tables text[] := public.backup_v2_tables();
  v_table text;
  v_disabled text[];
  v_actor_profile public.profiles;
  v_actor_roles public.app_role[];
  v_staged jsonb := '{}'::jsonb;
  v_counts jsonb;
  v_count bigint;
  v_total bigint := 0;
  v_seq_sales bigint;
  v_seq_purchases bigint;
  v_seq_movements bigint;
  v_max bigint;
BEGIN
  PERFORM public.backup_v2_assert_actor(_actor);
  IF trim(coalesce(_confirmation, '')) <> 'RESTORE' THEN
    RAISE EXCEPTION 'Type RESTORE exactly to confirm backup restoration';
  END IF;
  SELECT * INTO v_import FROM public.admin_backup_imports WHERE id = _import_id;
  IF v_import.id IS NULL THEN RAISE EXCEPTION 'Restore session not found; upload and validate the backup again'; END IF;
  IF v_import.actor <> _actor THEN
    RAISE EXCEPTION 'This restore session belongs to another Super Admin' USING ERRCODE = '42501';
  END IF;
  IF v_import.status <> 'validated' THEN
    RAISE EXCEPTION 'This restore session was already applied or failed; upload the backup again';
  END IF;

  -- Every allowlisted table must be staged (even when empty the
  -- server stages a marker row count via the manifest; here we count
  -- actual staged rows and compare after insert).
  FOREACH v_table IN ARRAY v_tables LOOP
    SELECT count(*) INTO v_count
      FROM public.admin_backup_import_rows
     WHERE import_id = _import_id AND table_name = v_table;
    v_staged := v_staged || jsonb_build_object(v_table, v_count);
  END LOOP;
  IF EXISTS (SELECT 1 FROM public.admin_backup_import_rows
              WHERE import_id = _import_id
                AND table_name <> ALL (v_tables)) THEN
    RAISE EXCEPTION 'Staged restore contains an unknown table';
  END IF;

  -- Legacy live-only tables (0097): if this backup carries rows
  -- for one but the target database does not have the table,
  -- refuse by name instead of silently dropping history. (Zero
  -- staged rows for an absent legacy table is fine: pre-0097 and
  -- fresh-database backups restore normally.)
  FOREACH v_table IN ARRAY v_tables LOOP
    IF v_table IN ('transfers', 'employee_attendance', 'salary_payments',
                    'daily_cash', 'chat_conversation_members',
                    'chat_call_signals')
       AND to_regclass('public.' || v_table) IS NULL
       AND (v_staged->>v_table)::bigint > 0 THEN
      RAISE EXCEPTION 'Restore target has no public.% table, but the backup contains % row(s) for it; create the table first or restore onto the original database',
        v_table, v_staged->>v_table;
    END IF;
  END LOOP;

  SELECT * INTO v_actor_profile FROM public.profiles WHERE id = _actor;
  SELECT array_agg(role) INTO v_actor_roles
    FROM public.user_roles WHERE user_id = _actor;
  SELECT last_value INTO v_seq_sales FROM public.sales_seq_no_seq;
  SELECT last_value INTO v_seq_purchases FROM public.purchases_seq_no_seq;
  EXECUTE format('SELECT last_value FROM %s',
                 pg_get_serial_sequence('public.inventory_movements', 'seq'))
    INTO v_seq_movements;

  v_disabled := public.backup_v2_disable_user_triggers(v_tables);

  EXECUTE 'TRUNCATE TABLE ' ||
    (SELECT string_agg(format('public.%I', t), ', ')
       FROM unnest(v_tables) AS t
      WHERE to_regclass('public.' || t) IS NOT NULL) ||
    ' CASCADE';

  FOREACH v_table IN ARRAY v_tables LOOP
    IF v_table IN ('transfers', 'employee_attendance', 'salary_payments',
                    'daily_cash', 'chat_conversation_members',
                    'chat_call_signals')
       AND to_regclass('public.' || v_table) IS NULL THEN
      CONTINUE;  -- absent legacy table, zero staged rows (checked above)
    ELSIF v_table = 'chat_messages' THEN
      -- reply_to is a self-FK: insert with NULL, patch in pass two.
      INSERT INTO public.chat_messages
      SELECT (jsonb_populate_record(NULL::public.chat_messages,
                row_data || '{"reply_to": null}'::jsonb)).*
        FROM public.admin_backup_import_rows
       WHERE import_id = _import_id AND table_name = 'chat_messages';
      UPDATE public.chat_messages m
         SET reply_to = (r.row_data->>'reply_to')::uuid
        FROM public.admin_backup_import_rows r
       WHERE r.import_id = _import_id
         AND r.table_name = 'chat_messages'
         AND (r.row_data->>'id')::uuid = m.id
         AND r.row_data->>'reply_to' IS NOT NULL
         AND EXISTS (SELECT 1 FROM public.chat_messages p
                      WHERE p.id = (r.row_data->>'reply_to')::uuid);
    ELSIF v_table = 'inventory_movements' THEN
      INSERT INTO public.inventory_movements OVERRIDING SYSTEM VALUE
      SELECT (jsonb_populate_record(NULL::public.inventory_movements, row_data)).*
        FROM public.admin_backup_import_rows
       WHERE import_id = _import_id AND table_name = 'inventory_movements';
    ELSE
      EXECUTE format(
        'INSERT INTO public.%I
         SELECT (jsonb_populate_record(NULL::public.%I, row_data)).*
           FROM public.admin_backup_import_rows
          WHERE import_id = $1 AND table_name = $2', v_table, v_table)
        USING _import_id, v_table;
    END IF;
  END LOOP;

  -- The actor can never be locked out by their own restore: put
  -- their profile/roles back if the backup predates them, and make
  -- sure super_admin survives whatever the backup contained.
  IF v_actor_profile.id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = _actor) THEN
    INSERT INTO public.profiles
    SELECT (jsonb_populate_record(NULL::public.profiles,
              to_jsonb(v_actor_profile) || jsonb_build_object('branch_id',
                CASE WHEN EXISTS (SELECT 1 FROM public.branches b
                                   WHERE b.id = v_actor_profile.branch_id)
                     THEN to_jsonb(v_actor_profile.branch_id)
                     ELSE 'null'::jsonb END))).*;
  END IF;
  IF coalesce(array_length(v_actor_roles, 1), 0) > 0 THEN
    INSERT INTO public.user_roles(user_id, role)
    SELECT _actor, unnest(v_actor_roles)
    ON CONFLICT (user_id, role) DO NOTHING;
  END IF;
  INSERT INTO public.user_roles(user_id, role)
  VALUES (_actor, 'super_admin')
  ON CONFLICT (user_id, role) DO NOTHING;

  -- Sequences: never reuse a number that existed before or in the
  -- backup (invoice/doc numbers must stay unique across a restore).
  SELECT GREATEST(coalesce(max(seq_no), 0), coalesce(v_seq_sales, 0))
    INTO v_max FROM public.sales;
  PERFORM setval('public.sales_seq_no_seq', GREATEST(v_max, 1), v_max > 0);
  SELECT GREATEST(coalesce(max(seq_no), 0), coalesce(v_seq_purchases, 0))
    INTO v_max FROM public.purchases;
  PERFORM setval('public.purchases_seq_no_seq', GREATEST(v_max, 1), v_max > 0);
  SELECT GREATEST(coalesce(max(seq), 0), coalesce(v_seq_movements, 0))
    INTO v_max FROM public.inventory_movements;
  PERFORM setval(pg_get_serial_sequence('public.inventory_movements', 'seq')::regclass,
                 GREATEST(v_max, 1), v_max > 0);

  -- Verify before commit: restored counts must equal staged counts
  -- (actor-preservation rows are the only allowed extras).
  v_counts := public.backup_v2_counts(v_tables);
  FOREACH v_table IN ARRAY v_tables LOOP
    IF v_table IN ('profiles', 'user_roles') THEN
      IF (v_counts->>v_table)::bigint < (v_staged->>v_table)::bigint THEN
        RAISE EXCEPTION 'Restore verification failed for %: % restored, % in backup',
          v_table, v_counts->>v_table, v_staged->>v_table;
      END IF;
    ELSIF (v_counts->>v_table)::bigint <> (v_staged->>v_table)::bigint THEN
      RAISE EXCEPTION 'Restore verification failed for %: % restored, % in backup',
        v_table, v_counts->>v_table, v_staged->>v_table;
    END IF;
    v_total := v_total + (v_staged->>v_table)::bigint;
  END LOOP;

  PERFORM public.backup_v2_enable_user_triggers(v_disabled);

  UPDATE public.admin_backup_imports
     SET status = 'applied', applied_at = now()
   WHERE id = _import_id;
  DELETE FROM public.admin_backup_import_rows WHERE import_id = _import_id;

  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (_actor, 'restore_admin_backup_v2',
          jsonb_build_object('import', _import_id, 'rows', v_total,
                             'label', v_import.label,
                             'backup_created_at', v_import.manifest->>'createdAt'));

  RETURN jsonb_build_object('status', 'restored', 'counts', v_counts,
                            'total_rows', v_total);
END;
$$;

REVOKE ALL ON FUNCTION public.backup_v2_counts(text[])
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.backup_snapshot_create(uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.backup_import_apply(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
DO $$
DECLARE v_fn text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    FOREACH v_fn IN ARRAY ARRAY[
      'public.backup_v2_counts(text[])',
      'public.backup_snapshot_create(uuid)',
      'public.backup_import_apply(uuid,uuid,text)']
    LOOP
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_fn);
    END LOOP;
  END IF;
END $$;

-- ------------------------------------------------------------- guard
DO $$
DECLARE v_unclassified text; v_missing text; v_seeded int;
BEGIN
  SELECT string_agg(c.relname, ', ') INTO v_unclassified
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'r'
     AND c.relname <> ALL (public.backup_v2_tables())
     AND c.relname NOT IN ('admin_backups',
                           'admin_backup_snapshot_rows',
                           'admin_backup_imports',
                           'admin_backup_import_rows');
  IF v_unclassified IS NOT NULL THEN
    RAISE EXCEPTION '0097 NOT APPLIED: unclassified public tables: %',
      v_unclassified;
  END IF;
  IF array_length(public.backup_v2_tables(), 1) <> 82 THEN
    RAISE EXCEPTION '0097 NOT APPLIED: backup allowlist is not 82 tables';
  END IF;
  IF NOT (ARRAY['transfers', 'employee_attendance',
                'salary_payments', 'daily_cash',
                'chat_conversation_members', 'chat_call_signals']
          <@ public.backup_v2_tables()) THEN
    RAISE EXCEPTION '0097 NOT APPLIED: legacy live-only tables are not classified for backup';
  END IF;
  SELECT string_agg(t, ', ') INTO v_missing
    FROM unnest(ARRAY['chart_of_accounts','capital_entries',
      'fixed_assets','loans','loan_payments','bank_accounts',
      'bank_reconciliations','journal_entries','journal_lines']) AS t
   WHERE NOT EXISTS (SELECT 1 FROM pg_class c
                      JOIN pg_namespace n ON n.oid = c.relnamespace
                     WHERE n.nspname = 'public' AND c.relname = t
                       AND c.relrowsecurity);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '0097 NOT APPLIED: RLS not enabled on: %', v_missing;
  END IF;
  IF has_table_privilege('authenticated', 'public.journal_entries',
                         'INSERT')
     OR has_table_privilege('authenticated', 'public.capital_entries',
                            'UPDATE')
     OR has_table_privilege('authenticated', 'public.loans', 'DELETE')
     OR has_table_privilege('authenticated', 'public.fixed_assets',
                            'INSERT') THEN
    RAISE EXCEPTION '0097 NOT APPLIED: direct client writes still granted';
  END IF;
  SELECT count(*) INTO v_seeded FROM public.chart_of_accounts
   WHERE is_system;
  IF v_seeded < 23 THEN
    RAISE EXCEPTION '0097 NOT APPLIED: chart seed missing (% accounts)',
      v_seeded;
  END IF;
  SELECT string_agg(sig, ', ') INTO v_missing
    FROM unnest(ARRAY[
      'public.acct_can_view(uuid)',
      'public.acct_save_chart_account(jsonb)',
      'public.acct_save_capital(jsonb)',
      'public.acct_save_fixed_asset(jsonb)',
      'public.acct_save_loan(jsonb)',
      'public.acct_save_loan_payment(jsonb)',
      'public.acct_save_bank_account(jsonb)',
      'public.acct_bank_book_balance(uuid,date)',
      'public.acct_save_bank_reconciliation(jsonb)',
      'public.acct_save_journal(jsonb)',
      'public.acct_delete_entry(text,uuid,text)',
      'public.acct_subledger_totals(date,date,uuid)'
    ]) AS sig
   WHERE to_regprocedure(sig) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '0097 NOT APPLIED: missing RPCs: %', v_missing;
  END IF;
  IF has_function_privilege('authenticated',
       'public.acct_can_manage_capital(uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.acct_audit(text,jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION '0097 NOT APPLIED: internal helpers executable';
  END IF;
  RAISE NOTICE '0097 guard: full accounting present, backup allowlist 82 tables (incl. 6 legacy live-only)';
END $$;
