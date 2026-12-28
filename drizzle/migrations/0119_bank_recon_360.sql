-- 0119 — Bank / MFS reconciliation auto-match (Package 4,
-- user ordered the remaining Dealer House features
-- sequentially 2026-12-27; standing approval
-- push+PR+merge+migration).
--
-- Additive only. Brand-shop Accounts page code is untouched
-- (accounts.tsx sha256 ba7e95d4…); Daily Cash is untouched.
-- No bank credentials and no bank API anywhere: statements
-- arrive only as files/paste the staff member supplies.
--
-- Scope: a statement-account registry linked to the EXISTING
-- bank_accounts (branch accounts, 0097) and the EXISTING
-- brand_bank_accounts (per-brand policy bank, 0103), plus
-- standalone MFS wallets (bKash/Nagad/Rocket); statement
-- import CSV / Excel (.xlsx) / paste with client column
-- mapping + preview; duplicate guard by file hash AND by
-- per-line fingerprint (overlapping statements skip lines
-- already imported); auto-match scoring (amount, date
-- window, reference, method/provider, description tokens,
-- branch) against retailer/customer collections, supplier
-- payments, policy brand receipts / SR payouts, internal
-- transfer settlements (in and out), approved expenses and
-- other non-cash cash-book rows (deposits etc.); suggestions
-- with confidence; manual match / unmatch; split match both
-- ways (one statement line to many book rows, one book row
-- across many statement lines); unmatched queue with ageing
-- buckets; bank charge / interest / other entry creation as
-- a proper double-entry journal (chart 1010 bank / 1020 MFS
-- against expense/income) — never a Daily Cash row, so the
-- shop day-book is not distorted; reconciliation report per
-- account/period (statement balance vs book balance,
-- outstanding book items, unmatched statement lines).
--
-- Permissions: manage (accounts, import, match, entries) =
-- super_admin / dealer_admin / accountant; view all =
-- dealer_manager / auditor / owner (read-only);
-- branch_manager views ONLY statement accounts of their own
-- branch (read-only, brand/HQ accounts hidden); sr and
-- sales get NOTHING. Direct table writes revoked; every
-- write is a SECURITY DEFINER RPC writing an audit row.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- ------------------------------------------------------------ tables
CREATE TABLE IF NOT EXISTS public.bank_statement_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 150),
  kind text NOT NULL DEFAULT 'bank'
    CHECK (kind IN ('bank', 'mfs')),
  provider text CHECK (provider IN
    ('bkash', 'nagad', 'rocket', 'other')),
  bank_name text,
  account_name text,
  account_no text,
  branch_id uuid REFERENCES public.branches(id)
    ON DELETE SET NULL,
  brand text,
  -- Links to the accounts that already exist; a statement
  -- account is the reconciliation view of one of them (or a
  -- standalone MFS wallet with neither link).
  bank_account_id uuid REFERENCES public.bank_accounts(id)
    ON DELETE SET NULL,
  brand_bank_account_id uuid
    REFERENCES public.brand_bank_accounts(id)
    ON DELETE SET NULL,
  opening_balance numeric(14,2) NOT NULL DEFAULT 0,
  opening_date date,
  match_window_days integer NOT NULL DEFAULT 7
    CHECK (match_window_days BETWEEN 0 AND 60),
  auto_threshold integer NOT NULL DEFAULT 90
    CHECK (auto_threshold BETWEEN 50 AND 100),
  active boolean NOT NULL DEFAULT true,
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'bank' OR provider IS NOT NULL),
  CHECK (bank_account_id IS NULL
         OR brand_bank_account_id IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_br_account_bank_link
  ON public.bank_statement_accounts (bank_account_id)
  WHERE bank_account_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_br_account_brand_link
  ON public.bank_statement_accounts (brand_bank_account_id)
  WHERE brand_bank_account_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_br_accounts_branch
  ON public.bank_statement_accounts (branch_id, active);

CREATE TABLE IF NOT EXISTS public.bank_statement_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL
    REFERENCES public.bank_statement_accounts(id)
    ON DELETE CASCADE,
  source text NOT NULL
    CHECK (source IN ('csv', 'excel', 'paste', 'manual')),
  file_name text,
  file_hash text,
  column_mapping jsonb NOT NULL DEFAULT '{}'::jsonb,
  period_from date,
  period_to date,
  row_count integer NOT NULL DEFAULT 0,
  inserted_count integer NOT NULL DEFAULT 0,
  skipped_count integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'completed'
    CHECK (status IN ('completed', 'void')),
  void_reason text,
  imported_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Same file into the same account twice is a duplicate,
-- even under a different file name.
CREATE UNIQUE INDEX IF NOT EXISTS uq_br_import_file_hash
  ON public.bank_statement_imports (account_id, file_hash)
  WHERE status = 'completed' AND file_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_br_imports_account
  ON public.bank_statement_imports (account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.bank_statement_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  import_id uuid NOT NULL
    REFERENCES public.bank_statement_imports(id)
    ON DELETE CASCADE,
  account_id uuid NOT NULL
    REFERENCES public.bank_statement_accounts(id)
    ON DELETE CASCADE,
  line_no integer NOT NULL DEFAULT 0,
  txn_date date NOT NULL,
  description text NOT NULL DEFAULT '',
  reference text,
  debit numeric(14,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit numeric(14,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  balance numeric(14,2),
  occurrence integer NOT NULL DEFAULT 1 CHECK (occurrence >= 1),
  fingerprint text NOT NULL,
  status text NOT NULL DEFAULT 'unmatched'
    CHECK (status IN
      ('unmatched', 'partial', 'matched', 'ignored')),
  matched_amount numeric(14,2) NOT NULL DEFAULT 0
    CHECK (matched_amount >= 0),
  entry_kind text CHECK (entry_kind IN
    ('bank_charge', 'interest', 'other_expense',
     'other_income')),
  journal_entry_id uuid REFERENCES public.journal_entries(id)
    ON DELETE SET NULL,
  ignore_reason text,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((debit > 0) <> (credit > 0)),
  CHECK (matched_amount <= debit + credit + 0.005)
);
-- Overlapping statements: the same line (same account,
-- date, description, reference, amounts, balance and
-- occurrence among identical lines) imports only once.
CREATE UNIQUE INDEX IF NOT EXISTS uq_br_line_fingerprint
  ON public.bank_statement_lines (account_id, fingerprint);
CREATE INDEX IF NOT EXISTS idx_br_lines_account_date
  ON public.bank_statement_lines (account_id, txn_date, status);
CREATE INDEX IF NOT EXISTS idx_br_lines_import
  ON public.bank_statement_lines (import_id, line_no);

CREATE TABLE IF NOT EXISTS public.bank_recon_matches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  line_id uuid NOT NULL
    REFERENCES public.bank_statement_lines(id)
    ON DELETE CASCADE,
  account_id uuid NOT NULL
    REFERENCES public.bank_statement_accounts(id)
    ON DELETE CASCADE,
  source_kind text NOT NULL CHECK (source_kind IN
    ('retailer_collection', 'customer_collection',
     'supplier_payment', 'policy_receipt', 'policy_payout',
     'transfer_in', 'transfer_out', 'expense',
     'transaction', 'journal_entry')),
  source_id uuid NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  match_type text NOT NULL DEFAULT 'manual'
    CHECK (match_type IN ('auto', 'manual', 'entry')),
  confidence integer CHECK (confidence BETWEEN 0 AND 100),
  note text,
  matched_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (line_id, source_kind, source_id)
);
CREATE INDEX IF NOT EXISTS idx_br_matches_source
  ON public.bank_recon_matches (source_kind, source_id);
CREATE INDEX IF NOT EXISTS idx_br_matches_line
  ON public.bank_recon_matches (line_id);
CREATE INDEX IF NOT EXISTS idx_br_matches_account
  ON public.bank_recon_matches (account_id, created_at DESC);

-- ------------------------------------------------------------ helpers
CREATE OR REPLACE FUNCTION public.br_today()
RETURNS date LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date
$$;
REVOKE ALL ON FUNCTION public.br_today()
  FROM PUBLIC, anon, authenticated;

-- Manage = Super Admin / Dealer Admin / Accountant.
CREATE OR REPLACE FUNCTION public.br_can_manage(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
     WHERE user_id = _uid
       AND role::text IN
         ('super_admin', 'dealer_admin', 'accountant'))
$$;
REVOKE ALL ON FUNCTION public.br_can_manage(uuid)
  FROM PUBLIC, anon, authenticated;

-- View-all = manage + dealer manager / auditor / owner.
-- sr and sales are deliberately absent.
CREATE OR REPLACE FUNCTION public.br_can_view_all(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
     WHERE user_id = _uid
       AND role::text IN ('super_admin', 'dealer_admin',
         'accountant', 'dealer_manager', 'auditor', 'owner'))
$$;
REVOKE ALL ON FUNCTION public.br_can_view_all(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.br_is_super(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
     WHERE user_id = _uid AND role::text = 'super_admin')
$$;
REVOKE ALL ON FUNCTION public.br_is_super(uuid)
  FROM PUBLIC, anon, authenticated;

-- A branch manager sees only statement accounts of their
-- own branch; brand/HQ accounts (no branch, or another
-- branch) stay hidden. Everyone view-all sees everything.
CREATE OR REPLACE FUNCTION public.br_account_visible(
  _uid uuid, _branch uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT public.br_can_view_all(_uid)
      OR (_branch IS NOT NULL
          AND _branch = public.user_branch(_uid)
          AND EXISTS (SELECT 1 FROM public.user_roles
                       WHERE user_id = _uid
                         AND role::text = 'branch_manager'))
$$;
REVOKE ALL ON FUNCTION public.br_account_visible(uuid, uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.br_audit(
  _action text, _details jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), _action, coalesce(_details, '{}'::jsonb));
END $$;
REVOKE ALL ON FUNCTION public.br_audit(text, jsonb)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.br_assert_manage()
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not signed in';
  END IF;
  IF NOT public.br_can_manage(auth.uid()) THEN
    RAISE EXCEPTION
      'Bank reconciliation is managed by Super Admin, Dealer Admin or Accountant';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.br_assert_manage()
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.br_assert_visible(
  _account uuid)
RETURNS public.bank_statement_accounts
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE a public.bank_statement_accounts%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not signed in';
  END IF;
  SELECT * INTO a FROM public.bank_statement_accounts
   WHERE id = _account;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bank/MFS account not found';
  END IF;
  IF NOT public.br_account_visible(auth.uid(), a.branch_id) THEN
    RAISE EXCEPTION 'Not allowed to view this account';
  END IF;
  RETURN a;
END $$;
REVOKE ALL ON FUNCTION public.br_assert_visible(uuid)
  FROM PUBLIC, anon, authenticated;

-- Recompute a line's matched total + status from its
-- matches (ignored lines keep their status).
CREATE OR REPLACE FUNCTION public.br_refresh_line(_line uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_total numeric; v_amt numeric; v_status text;
BEGIN
  SELECT coalesce(sum(amount), 0) INTO v_total
    FROM public.bank_recon_matches WHERE line_id = _line;
  SELECT debit + credit, status INTO v_amt, v_status
    FROM public.bank_statement_lines WHERE id = _line;
  UPDATE public.bank_statement_lines
     SET matched_amount = v_total,
         status = CASE
           WHEN v_status = 'ignored' THEN 'ignored'
           WHEN v_total <= 0.005 THEN 'unmatched'
           WHEN v_total >= v_amt - 0.005 THEN 'matched'
           ELSE 'partial' END
   WHERE id = _line;
END $$;
REVOKE ALL ON FUNCTION public.br_refresh_line(uuid)
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------ RLS
ALTER TABLE public.bank_statement_accounts
  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_statement_imports
  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_statement_lines
  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_recon_matches
  ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.bank_statement_accounts,
  public.bank_statement_imports, public.bank_statement_lines,
  public.bank_recon_matches FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.bank_statement_accounts,
  public.bank_statement_imports, public.bank_statement_lines,
  public.bank_recon_matches TO authenticated;
GRANT ALL ON public.bank_statement_accounts,
  public.bank_statement_imports, public.bank_statement_lines,
  public.bank_recon_matches TO service_role;

DROP POLICY IF EXISTS br_accounts_select_visible
  ON public.bank_statement_accounts;
CREATE POLICY br_accounts_select_visible
  ON public.bank_statement_accounts
  FOR SELECT TO authenticated
  USING (public.br_account_visible(
    (SELECT auth.uid()), branch_id));
DROP POLICY IF EXISTS br_imports_select_visible
  ON public.bank_statement_imports;
CREATE POLICY br_imports_select_visible
  ON public.bank_statement_imports
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.bank_statement_accounts a
     WHERE a.id = account_id
       AND public.br_account_visible(
         (SELECT auth.uid()), a.branch_id)));
DROP POLICY IF EXISTS br_lines_select_visible
  ON public.bank_statement_lines;
CREATE POLICY br_lines_select_visible
  ON public.bank_statement_lines
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.bank_statement_accounts a
     WHERE a.id = account_id
       AND public.br_account_visible(
         (SELECT auth.uid()), a.branch_id)));
DROP POLICY IF EXISTS br_matches_select_visible
  ON public.bank_recon_matches;
CREATE POLICY br_matches_select_visible
  ON public.bank_recon_matches
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.bank_statement_accounts a
     WHERE a.id = account_id
       AND public.br_account_visible(
         (SELECT auth.uid()), a.branch_id)));

-- ------------------------------------------------- book candidates
-- Every non-cash book movement that could land in a bank /
-- MFS statement, scoped to the account: branch accounts see
-- their branch (+ branch-less HQ rows); brand accounts see
-- that brand's policy receipts plus branch-less rows; an
-- account with neither sees everything (HQ wallet).
-- matched/remaining come from bank_recon_matches, so a book
-- row already matched elsewhere cannot be matched again
-- beyond its amount (split across lines is allowed).
CREATE OR REPLACE FUNCTION public.br_candidates(
  _account uuid, _from date, _to date)
RETURNS TABLE (
  source_kind text, source_id uuid, direction text,
  amount numeric, txn_date date, method text,
  reference text, label text, branch_id uuid,
  matched_amount numeric, remaining numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE a public.bank_statement_accounts%ROWTYPE;
BEGIN
  SELECT * INTO a FROM public.bank_statement_accounts
   WHERE id = _account;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bank/MFS account not found';
  END IF;
  RETURN QUERY
  WITH raw AS (
    SELECT 'retailer_collection'::text AS k, c.id,
      'in'::text AS dir, c.amount, c.collected_on AS d,
      c.method, coalesce(c.reference, c.cheque_no) AS ref,
      'Retailer collection ' || c.receipt_no
        || coalesce(' — ' || r.shop_name, '') AS lbl,
      c.branch_id AS br
      FROM public.retailer_collections c
      LEFT JOIN public.retailers r ON r.id = c.retailer_id
     WHERE c.status = 'active' AND c.method <> 'cash'
       AND c.collected_on BETWEEN _from AND _to
    UNION ALL
    SELECT 'customer_collection', c.id, 'in', c.amount,
      c.collected_on, c.method,
      coalesce(c.reference, c.cheque_no),
      'Customer collection ' || c.receipt_no
        || coalesce(' — ' || cu.name, ''),
      c.branch_id
      FROM public.customer_collections c
      LEFT JOIN public.customers cu ON cu.id = c.customer_id
     WHERE c.status = 'active' AND c.kind = 'collection'
       AND c.method IS NOT NULL AND c.method <> 'cash'
       AND c.collected_on BETWEEN _from AND _to
    UNION ALL
    SELECT 'supplier_payment', e.id, 'out', e.amount,
      e.entry_date, e.method,
      coalesce(e.reference, e.cheque_no),
      'Supplier ' || e.kind || ' ' || e.voucher_no
        || coalesce(' — ' || s.name, ''),
      e.branch_id
      FROM public.supplier_account_entries e
      LEFT JOIN public.suppliers s ON s.id = e.supplier_id
     WHERE e.kind IN ('payment', 'advance')
       AND e.status IN ('cleared', 'pending')
       AND e.method IS NOT NULL AND e.method <> 'cash'
       AND e.entry_date BETWEEN _from AND _to
    UNION ALL
    SELECT 'policy_receipt', ps.id, 'in', ps.amount,
      ps.settled_on, ps.method, ps.reference,
      'Policy brand receipt'
        || coalesce(' — ' || pc.brand, '')
        || coalesce(' ' || pc.claim_no, ''),
      pc.branch_id
      FROM public.policy_settlements ps
      LEFT JOIN public.policy_claims pc ON pc.id = ps.claim_id
     WHERE ps.kind = 'brand_receipt'
       AND ps.method <> 'cash' AND ps.method <> 'adjustment'
       AND ps.settled_on BETWEEN _from AND _to
       AND (a.brand IS NULL OR pc.brand IS NULL
            OR lower(pc.brand) = lower(a.brand))
       AND (a.brand_bank_account_id IS NULL
            OR pc.bank_account_id IS NULL
            OR pc.bank_account_id = a.brand_bank_account_id)
    UNION ALL
    SELECT 'policy_payout', ps.id, 'out', ps.amount,
      ps.settled_on, ps.method, ps.reference,
      'Policy SR payout'
        || coalesce(' — ' || pc.brand, ''),
      pc.branch_id
      FROM public.policy_settlements ps
      LEFT JOIN public.policy_claims pc ON pc.id = ps.claim_id
     WHERE ps.kind = 'sr_payout'
       AND ps.method <> 'cash' AND ps.method <> 'adjustment'
       AND ps.settled_on BETWEEN _from AND _to
    UNION ALL
    SELECT 'transfer_in', t.id, 'in', t.amount,
      coalesce(t.cleared_on, t.settled_on), t.method,
      coalesce(t.reference, t.cheque_no),
      'Transfer settlement in ' || t.voucher_no,
      t.creditor_branch_id
      FROM public.internal_transfer_settlements t
     WHERE t.status IN ('cleared', 'pending')
       AND t.method <> 'cash'
       AND coalesce(t.cleared_on, t.settled_on)
             BETWEEN _from AND _to
    UNION ALL
    SELECT 'transfer_out', t.id, 'out', t.amount,
      coalesce(t.cleared_on, t.settled_on), t.method,
      coalesce(t.reference, t.cheque_no),
      'Transfer settlement out ' || t.voucher_no,
      t.debtor_branch_id
      FROM public.internal_transfer_settlements t
     WHERE t.status IN ('cleared', 'pending')
       AND t.method <> 'cash'
       AND coalesce(t.cleared_on, t.settled_on)
             BETWEEN _from AND _to
    UNION ALL
    SELECT 'expense', e.id, 'out', e.amount, e.expense_date,
      e.method, NULL,
      'Expense — ' || e.category
        || coalesce(' — ' || e.note, ''),
      e.branch_id
      FROM public.expenses e
     WHERE e.status = 'approved' AND e.method <> 'cash'
       AND e.expense_date BETWEEN _from AND _to
    UNION ALL
    -- Other non-cash cash-book rows (HQ deposits, manual
    -- income/expense, sale receipts...). Rows that merely
    -- mirror a candidate above (ref_id points at it) are
    -- excluded so the same money never appears twice.
    SELECT 'transaction', t.id,
      CASE WHEN t.kind = 'income' THEN 'in' ELSE 'out' END,
      t.amount,
      (t.created_at AT TIME ZONE 'Asia/Dhaka')::date,
      t.method, t.reference,
      t.category || coalesce(' — ' || t.note, ''),
      t.branch_id
      FROM public.transactions t
     WHERE t.method IS NOT NULL AND t.method <> 'cash'
       AND (t.created_at AT TIME ZONE 'Asia/Dhaka')::date
             BETWEEN _from AND _to
       AND NOT EXISTS (
         SELECT 1 FROM public.retailer_collections x
          WHERE x.id = t.ref_id)
       AND NOT EXISTS (
         SELECT 1 FROM public.customer_collections x
          WHERE x.id = t.ref_id)
       AND NOT EXISTS (
         SELECT 1 FROM public.supplier_account_entries x
          WHERE x.id = t.ref_id)
       AND NOT EXISTS (
         SELECT 1 FROM public.policy_settlements x
          WHERE x.id = t.ref_id)
       AND NOT EXISTS (
         SELECT 1 FROM public.internal_transfer_settlements x
          WHERE x.id = t.ref_id)
       AND NOT EXISTS (
         SELECT 1 FROM public.expenses x WHERE x.id = t.ref_id)
  ), scoped AS (
    SELECT * FROM raw
     WHERE (a.branch_id IS NULL OR raw.br IS NULL
            OR raw.br = a.branch_id)
       AND (a.brand IS NULL OR a.branch_id IS NOT NULL
            OR raw.br IS NULL
            OR raw.k = 'policy_receipt')
  )
  SELECT s.k, s.id, s.dir, s.amount, s.d, s.method, s.ref,
    s.lbl, s.br,
    coalesce(m.matched, 0),
    s.amount - coalesce(m.matched, 0)
    FROM scoped s
    LEFT JOIN LATERAL (
      SELECT sum(mm.amount) AS matched
        FROM public.bank_recon_matches mm
       WHERE mm.source_kind = s.k AND mm.source_id = s.id
    ) m ON true;
END $$;
REVOKE ALL ON FUNCTION
  public.br_candidates(uuid, date, date)
  FROM PUBLIC, anon, authenticated;

-- Confidence 0..100 for one statement line vs one book
-- candidate: exact remaining amount 50 (partial 25), date
-- closeness up to 20, reference match 25, method/provider
-- fit 10, description token overlap up to 10, same branch
-- 5; capped at 100. Direction must already agree.
CREATE OR REPLACE FUNCTION public.br_score(
  _account public.bank_statement_accounts,
  _line public.bank_statement_lines,
  _cand_amount numeric, _cand_remaining numeric,
  _cand_date date, _cand_method text,
  _cand_reference text, _cand_label text,
  _cand_branch uuid)
RETURNS integer LANGUAGE plpgsql IMMUTABLE
SET search_path = public AS $$
DECLARE
  v_line_amt numeric := _line.debit + _line.credit;
  v_line_rem numeric := v_line_amt - _line.matched_amount;
  v_days integer := abs(_cand_date - _line.txn_date);
  v_score integer := 0;
  v_ref text := lower(trim(coalesce(_line.reference, '')));
  v_cref text := lower(trim(coalesce(_cand_reference, '')));
  v_desc text := lower(coalesce(_line.description, ''));
  v_tok text;
  v_hits integer := 0;
BEGIN
  IF abs(_cand_remaining - v_line_rem) < 0.005 THEN
    v_score := v_score + 50;
  ELSIF _cand_remaining < v_line_rem THEN
    v_score := v_score + 25;
  ELSE
    -- Book row bigger than the line remainder can still be
    -- a split, but it is weaker evidence.
    v_score := v_score + 15;
  END IF;
  v_score := v_score + CASE
    WHEN v_days = 0 THEN 20
    WHEN v_days <= 2 THEN 15
    WHEN v_days <= _account.match_window_days THEN 8
    ELSE 0 END;
  IF v_ref <> '' AND v_cref <> ''
     AND (v_desc LIKE '%' || v_cref || '%'
          OR v_ref = v_cref
          OR v_cref LIKE '%' || v_ref || '%') THEN
    v_score := v_score + 25;
  ELSIF v_cref <> '' AND length(v_cref) >= 4
        AND v_desc LIKE '%' || v_cref || '%' THEN
    v_score := v_score + 25;
  END IF;
  IF _account.kind = 'mfs' THEN
    IF _cand_method = _account.provider THEN
      v_score := v_score + 10;
    ELSIF _cand_method IN ('bkash', 'nagad', 'rocket') THEN
      v_score := v_score - 10;
    END IF;
  ELSE
    IF _cand_method IN ('bank', 'cheque', 'card', 'online') THEN
      v_score := v_score + 10;
    ELSIF _cand_method IN ('bkash', 'nagad', 'rocket') THEN
      v_score := v_score - 10;
    END IF;
  END IF;
  IF _account.branch_id IS NOT NULL
     AND _cand_branch = _account.branch_id THEN
    v_score := v_score + 5;
  END IF;
  FOR v_tok IN
    SELECT DISTINCT tok
      FROM regexp_split_to_table(
        lower(coalesce(_cand_label, '')), '[^a-z0-9]+') AS tok
     WHERE length(tok) >= 4
  LOOP
    IF v_desc LIKE '%' || v_tok || '%' THEN
      v_hits := v_hits + 1;
    END IF;
  END LOOP;
  v_score := v_score + least(10, v_hits * 5);
  RETURN greatest(0, least(100, v_score));
END $$;
REVOKE ALL ON FUNCTION public.br_score(
  public.bank_statement_accounts,
  public.bank_statement_lines,
  numeric, numeric, date, text, text, text, uuid)
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------- account registry
CREATE OR REPLACE FUNCTION public.upsert_bank_statement_account(
  p jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_id uuid := nullif(p->>'id', '')::uuid;
  v_bank uuid := nullif(p->>'bank_account_id', '')::uuid;
  v_brand_bank uuid :=
    nullif(p->>'brand_bank_account_id', '')::uuid;
  v_name text := nullif(trim(coalesce(p->>'name', '')), '');
  v_kind text := coalesce(nullif(p->>'kind', ''), 'bank');
  v_provider text := nullif(p->>'provider', '');
  v_bank_name text := nullif(trim(coalesce(p->>'bank_name', '')), '');
  v_acct_name text :=
    nullif(trim(coalesce(p->>'account_name', '')), '');
  v_acct_no text := nullif(trim(coalesce(p->>'account_no', '')), '');
  v_branch uuid := nullif(p->>'branch_id', '')::uuid;
  v_brand text := nullif(trim(coalesce(p->>'brand', '')), '');
  v_opening numeric :=
    coalesce(nullif(p->>'opening_balance', '')::numeric, 0);
  ba public.bank_accounts%ROWTYPE;
  bba public.brand_bank_accounts%ROWTYPE;
BEGIN
  PERFORM public.br_assert_manage();
  IF v_bank IS NOT NULL AND v_brand_bank IS NOT NULL THEN
    RAISE EXCEPTION
      'Link either a branch bank account or a brand bank account, not both';
  END IF;
  -- Fill from the existing account being linked, so staff
  -- never re-type an account that already exists.
  IF v_bank IS NOT NULL THEN
    SELECT * INTO ba FROM public.bank_accounts WHERE id = v_bank;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Existing bank account not found';
    END IF;
    v_name := coalesce(v_name, ba.name);
    v_bank_name := coalesce(v_bank_name, ba.bank_name);
    v_acct_no := coalesce(v_acct_no, ba.account_no);
    v_branch := coalesce(v_branch, ba.branch_id);
    IF p->>'opening_balance' IS NULL THEN
      v_opening := ba.opening_balance;
    END IF;
    v_kind := 'bank'; v_provider := NULL;
  END IF;
  IF v_brand_bank IS NOT NULL THEN
    SELECT * INTO bba FROM public.brand_bank_accounts
     WHERE id = v_brand_bank;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Brand bank account not found';
    END IF;
    v_name := coalesce(v_name,
      bba.brand || ' — ' || bba.bank_name);
    v_bank_name := coalesce(v_bank_name, bba.bank_name);
    v_acct_name := coalesce(v_acct_name, bba.account_name);
    v_acct_no := coalesce(v_acct_no, bba.account_number);
    v_brand := coalesce(v_brand, bba.brand);
    v_kind := 'bank'; v_provider := NULL;
  END IF;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'Give the account a name';
  END IF;
  IF v_kind NOT IN ('bank', 'mfs') THEN
    RAISE EXCEPTION 'Account kind must be bank or mfs';
  END IF;
  IF v_kind = 'mfs' AND coalesce(v_provider, '') NOT IN
       ('bkash', 'nagad', 'rocket', 'other') THEN
    RAISE EXCEPTION 'Choose the MFS provider (bKash/Nagad/Rocket)';
  END IF;
  IF v_kind = 'bank' THEN v_provider := NULL; END IF;
  IF v_id IS NULL THEN
    INSERT INTO public.bank_statement_accounts (
      name, kind, provider, bank_name, account_name,
      account_no, branch_id, brand, bank_account_id,
      brand_bank_account_id, opening_balance, opening_date,
      match_window_days, auto_threshold, active, note,
      created_by)
    VALUES (v_name, v_kind, v_provider, v_bank_name,
      v_acct_name, v_acct_no, v_branch, v_brand, v_bank,
      v_brand_bank, v_opening,
      nullif(p->>'opening_date', '')::date,
      coalesce(nullif(p->>'match_window_days', '')::integer, 7),
      coalesce(nullif(p->>'auto_threshold', '')::integer, 90),
      coalesce((p->>'active')::boolean, true),
      nullif(trim(coalesce(p->>'note', '')), ''), auth.uid())
    RETURNING id INTO v_id;
  ELSE
    UPDATE public.bank_statement_accounts SET
      name = v_name, kind = v_kind, provider = v_provider,
      bank_name = v_bank_name, account_name = v_acct_name,
      account_no = v_acct_no, branch_id = v_branch,
      brand = v_brand, bank_account_id = v_bank,
      brand_bank_account_id = v_brand_bank,
      opening_balance = v_opening,
      opening_date = nullif(p->>'opening_date', '')::date,
      match_window_days = coalesce(
        nullif(p->>'match_window_days', '')::integer,
        match_window_days),
      auto_threshold = coalesce(
        nullif(p->>'auto_threshold', '')::integer,
        auto_threshold),
      active = coalesce((p->>'active')::boolean, active),
      note = nullif(trim(coalesce(p->>'note', '')), ''),
      updated_at = now()
     WHERE id = v_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Bank/MFS account not found';
    END IF;
  END IF;
  PERFORM public.br_audit('bank_recon_account_save',
    jsonb_build_object('account', v_id, 'name', v_name,
      'kind', v_kind, 'provider', v_provider));
  RETURN v_id;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION
    'That existing account is already linked for reconciliation';
END $$;
REVOKE ALL ON FUNCTION
  public.upsert_bank_statement_account(jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.upsert_bank_statement_account(jsonb)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_bank_statement_account(
  _id uuid, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF NOT public.br_is_super(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin can delete a reconciliation account';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to delete';
  END IF;
  IF EXISTS (SELECT 1 FROM public.bank_statement_lines
              WHERE account_id = _id) THEN
    RAISE EXCEPTION
      'This account has statement lines — deactivate it instead';
  END IF;
  DELETE FROM public.bank_statement_accounts WHERE id = _id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bank/MFS account not found';
  END IF;
  PERFORM public.br_audit('bank_recon_account_delete',
    jsonb_build_object('account', _id, 'reason', _reason));
  RETURN jsonb_build_object('deleted', true);
END $$;
REVOKE ALL ON FUNCTION
  public.delete_bank_statement_account(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.delete_bank_statement_account(uuid, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.list_bank_recon_accounts()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_uid uuid := auth.uid(); v_all boolean;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  v_all := public.br_can_view_all(v_uid);
  IF NOT v_all AND NOT EXISTS (
       SELECT 1 FROM public.user_roles
        WHERE user_id = v_uid
          AND role::text = 'branch_manager') THEN
    RAISE EXCEPTION 'Not allowed to view bank reconciliation';
  END IF;
  RETURN jsonb_build_object(
    'can_manage', public.br_can_manage(v_uid),
    'can_view_all', v_all,
    'accounts', coalesce((
      SELECT jsonb_agg(row ORDER BY row->>'name')
        FROM (
          SELECT jsonb_build_object(
            'id', a.id, 'name', a.name, 'kind', a.kind,
            'provider', a.provider, 'bank_name', a.bank_name,
            'account_name', a.account_name,
            'account_no', a.account_no,
            'branch_id', a.branch_id,
            'branch_name', br.name, 'brand', a.brand,
            'bank_account_id', a.bank_account_id,
            'brand_bank_account_id', a.brand_bank_account_id,
            'opening_balance', a.opening_balance,
            'opening_date', a.opening_date,
            'match_window_days', a.match_window_days,
            'auto_threshold', a.auto_threshold,
            'active', a.active, 'note', a.note,
            'unmatched_count', (SELECT count(*)
              FROM public.bank_statement_lines l
             WHERE l.account_id = a.id
               AND l.status IN ('unmatched', 'partial')),
            'unmatched_amount', (SELECT coalesce(sum(
                l.debit + l.credit - l.matched_amount), 0)
              FROM public.bank_statement_lines l
             WHERE l.account_id = a.id
               AND l.status IN ('unmatched', 'partial')),
            'line_count', (SELECT count(*)
              FROM public.bank_statement_lines l
             WHERE l.account_id = a.id),
            'last_import_at', (SELECT max(i.created_at)
              FROM public.bank_statement_imports i
             WHERE i.account_id = a.id
               AND i.status = 'completed')
          ) AS row
            FROM public.bank_statement_accounts a
            LEFT JOIN public.branches br ON br.id = a.branch_id
           WHERE public.br_account_visible(v_uid, a.branch_id)
        ) s), '[]'::jsonb),
    -- Existing accounts not yet linked, offered for linking
    -- (managers/view-all only; branch managers never see
    -- brand bank account numbers).
    'existing_bank_accounts', CASE WHEN v_all THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', b.id, 'name', b.name, 'bank_name', b.bank_name,
        'account_no', b.account_no, 'branch_id', b.branch_id,
        'opening_balance', b.opening_balance)
        ORDER BY b.name)
        FROM public.bank_accounts b
       WHERE b.is_active
         AND NOT EXISTS (
           SELECT 1 FROM public.bank_statement_accounts a
            WHERE a.bank_account_id = b.id)), '[]'::jsonb)
      ELSE '[]'::jsonb END,
    'existing_brand_bank_accounts',
      CASE WHEN v_all THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', b.id, 'brand', b.brand,
        'bank_name', b.bank_name,
        'account_name', b.account_name,
        'account_number', b.account_number)
        ORDER BY b.brand, b.bank_name)
        FROM public.brand_bank_accounts b
       WHERE b.active
         AND NOT EXISTS (
           SELECT 1 FROM public.bank_statement_accounts a
            WHERE a.brand_bank_account_id = b.id)),
        '[]'::jsonb)
      ELSE '[]'::jsonb END,
    'branches', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', br.id, 'name', br.name,
        'is_dealer_house', br.is_dealer_house)
        ORDER BY br.name)
        FROM public.branches br
       WHERE br.active
         AND (v_all OR br.id = public.user_branch(v_uid))),
      '[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION public.list_bank_recon_accounts()
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_bank_recon_accounts()
  TO authenticated;

-- ------------------------------------------------------------ import
CREATE OR REPLACE FUNCTION public.import_bank_statement(
  _account uuid, _source text, _file_name text,
  _file_hash text, _mapping jsonb, _lines jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  a public.bank_statement_accounts%ROWTYPE;
  v_import uuid;
  v_existing uuid;
  v_row jsonb;
  v_no integer := 0;
  v_inserted integer := 0;
  v_skipped integer := 0;
  v_from date; v_to date;
  v_date date; v_debit numeric; v_credit numeric;
  v_fp text;
BEGIN
  PERFORM public.br_assert_manage();
  SELECT * INTO a FROM public.bank_statement_accounts
   WHERE id = _account;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bank/MFS account not found';
  END IF;
  IF _source NOT IN ('csv', 'excel', 'paste', 'manual') THEN
    RAISE EXCEPTION 'Unknown statement source';
  END IF;
  IF _lines IS NULL OR jsonb_typeof(_lines) <> 'array'
     OR jsonb_array_length(_lines) = 0 THEN
    RAISE EXCEPTION 'No statement lines to import';
  END IF;
  IF jsonb_array_length(_lines) > 5000 THEN
    RAISE EXCEPTION
      'Too many lines (max 5000) — split the statement by month';
  END IF;
  -- Duplicate file guard: same content hash, same account.
  IF nullif(trim(coalesce(_file_hash, '')), '') IS NOT NULL THEN
    SELECT id INTO v_existing
      FROM public.bank_statement_imports
     WHERE account_id = _account
       AND file_hash = trim(_file_hash)
       AND status = 'completed';
    IF v_existing IS NOT NULL THEN
      RETURN jsonb_build_object(
        'duplicate_file', true, 'import_id', v_existing,
        'inserted', 0,
        'skipped', jsonb_array_length(_lines),
        'message',
        'This exact statement file was already imported for this account');
    END IF;
  END IF;
  INSERT INTO public.bank_statement_imports (
    account_id, source, file_name, file_hash,
    column_mapping, row_count, imported_by)
  VALUES (_account, _source,
    nullif(trim(coalesce(_file_name, '')), ''),
    nullif(trim(coalesce(_file_hash, '')), ''),
    coalesce(_mapping, '{}'::jsonb),
    jsonb_array_length(_lines), auth.uid())
  RETURNING id INTO v_import;
  FOR v_row IN SELECT * FROM jsonb_array_elements(_lines)
  LOOP
    v_no := v_no + 1;
    v_date := nullif(v_row->>'date', '')::date;
    v_debit := coalesce(nullif(v_row->>'debit', '')::numeric, 0);
    v_credit :=
      coalesce(nullif(v_row->>'credit', '')::numeric, 0);
    IF v_date IS NULL THEN
      RAISE EXCEPTION 'Line % has no date', v_no;
    END IF;
    IF v_date > public.br_today() + 1 THEN
      RAISE EXCEPTION 'Line % date % is in the future',
        v_no, v_date;
    END IF;
    IF (v_debit > 0) = (v_credit > 0) THEN
      RAISE EXCEPTION
        'Line % must have exactly one of debit / credit', v_no;
    END IF;
    v_from := least(coalesce(v_from, v_date), v_date);
    v_to := greatest(coalesce(v_to, v_date), v_date);
    v_fp := md5(_account::text || '|' || v_date::text || '|'
      || lower(trim(coalesce(v_row->>'description', '')))
      || '|' || lower(trim(coalesce(v_row->>'reference', '')))
      || '|' || v_debit::text || '|' || v_credit::text
      || '|' || coalesce(v_row->>'balance', '')
      || '|' || coalesce(
           nullif(v_row->>'occurrence', '')::integer, 1)::text);
    INSERT INTO public.bank_statement_lines (
      import_id, account_id, line_no, txn_date, description,
      reference, debit, credit, balance, occurrence,
      fingerprint)
    VALUES (v_import, _account, v_no, v_date,
      left(coalesce(v_row->>'description', ''), 500),
      nullif(trim(coalesce(v_row->>'reference', '')), ''),
      v_debit, v_credit,
      nullif(v_row->>'balance', '')::numeric,
      coalesce(nullif(v_row->>'occurrence', '')::integer, 1),
      v_fp)
    ON CONFLICT (account_id, fingerprint) DO NOTHING;
    IF FOUND THEN
      v_inserted := v_inserted + 1;
    ELSE
      v_skipped := v_skipped + 1;
    END IF;
  END LOOP;
  UPDATE public.bank_statement_imports SET
    period_from = v_from, period_to = v_to,
    inserted_count = v_inserted, skipped_count = v_skipped
   WHERE id = v_import;
  PERFORM public.br_audit('bank_statement_import',
    jsonb_build_object('account', _account,
      'import', v_import, 'source', _source,
      'file_name', _file_name, 'inserted', v_inserted,
      'skipped_duplicates', v_skipped));
  RETURN jsonb_build_object(
    'duplicate_file', false, 'import_id', v_import,
    'inserted', v_inserted, 'skipped', v_skipped,
    'period_from', v_from, 'period_to', v_to);
END $$;
REVOKE ALL ON FUNCTION public.import_bank_statement(
  uuid, text, text, text, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.import_bank_statement(
  uuid, text, text, text, jsonb, jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.void_bank_import(
  _import uuid, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_account uuid;
BEGIN
  PERFORM public.br_assert_manage();
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to void an import';
  END IF;
  SELECT account_id INTO v_account
    FROM public.bank_statement_imports
   WHERE id = _import AND status = 'completed';
  IF v_account IS NULL THEN
    RAISE EXCEPTION 'Import not found';
  END IF;
  IF EXISTS (SELECT 1 FROM public.bank_recon_matches m
              JOIN public.bank_statement_lines l
                ON l.id = m.line_id
             WHERE l.import_id = _import) THEN
    RAISE EXCEPTION
      'This import has matched lines — unmatch them first';
  END IF;
  DELETE FROM public.bank_statement_lines
   WHERE import_id = _import;
  UPDATE public.bank_statement_imports
     SET status = 'void', void_reason = trim(_reason)
   WHERE id = _import;
  PERFORM public.br_audit('bank_statement_import_void',
    jsonb_build_object('import', _import,
      'account', v_account, 'reason', _reason));
  RETURN jsonb_build_object('voided', true);
END $$;
REVOKE ALL ON FUNCTION public.void_bank_import(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.void_bank_import(uuid, text)
  TO authenticated;

-- ------------------------------------------------------------ matching
CREATE OR REPLACE FUNCTION public.bank_recon_suggestions(
  _line uuid, _limit integer DEFAULT 10)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  l public.bank_statement_lines%ROWTYPE;
  a public.bank_statement_accounts%ROWTYPE;
  v_dir text;
BEGIN
  SELECT * INTO l FROM public.bank_statement_lines
   WHERE id = _line;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Statement line not found';
  END IF;
  a := public.br_assert_visible(l.account_id);
  v_dir := CASE WHEN l.credit > 0 THEN 'in' ELSE 'out' END;
  RETURN jsonb_build_object(
    'line_id', l.id,
    'remaining', l.debit + l.credit - l.matched_amount,
    'suggestions', coalesce((
      SELECT jsonb_agg(s ORDER BY (s->>'score')::integer DESC,
               s->>'txn_date')
        FROM (
          SELECT jsonb_build_object(
            'source_kind', c.source_kind,
            'source_id', c.source_id,
            'direction', c.direction,
            'amount', c.amount, 'remaining', c.remaining,
            'txn_date', c.txn_date, 'method', c.method,
            'reference', c.reference, 'label', c.label,
            'score', public.br_score(a, l, c.amount,
              c.remaining, c.txn_date, c.method, c.reference,
              c.label, c.branch_id)) AS s
            FROM public.br_candidates(l.account_id,
                   l.txn_date - a.match_window_days,
                   l.txn_date + a.match_window_days) c
           WHERE c.direction = v_dir AND c.remaining > 0.005
        ) scored
       WHERE (s->>'score')::integer >= 40
       LIMIT greatest(1, least(coalesce(_limit, 10), 50))),
      '[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION
  public.bank_recon_suggestions(uuid, integer)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.bank_recon_suggestions(uuid, integer)
  TO authenticated;

-- Auto-match: only an unambiguous top candidate at or above
-- the account threshold whose remaining amount exactly
-- equals the line remainder is applied. Everything else
-- stays a suggestion for a human.
CREATE OR REPLACE FUNCTION public.auto_match_bank_recon(
  _account uuid, _from date, _to date)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  a public.bank_statement_accounts%ROWTYPE;
  l public.bank_statement_lines%ROWTYPE;
  v_dir text;
  v_top record;
  v_second integer;
  v_applied integer := 0;
  v_lines integer := 0;
  v_details jsonb := '[]'::jsonb;
BEGIN
  PERFORM public.br_assert_manage();
  SELECT * INTO a FROM public.bank_statement_accounts
   WHERE id = _account;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bank/MFS account not found';
  END IF;
  FOR l IN
    SELECT * FROM public.bank_statement_lines
     WHERE account_id = _account
       AND status IN ('unmatched', 'partial')
       AND txn_date BETWEEN coalesce(_from, '2000-01-01'::date)
                        AND coalesce(_to, public.br_today())
     ORDER BY txn_date, line_no
  LOOP
    v_lines := v_lines + 1;
    v_dir := CASE WHEN l.credit > 0 THEN 'in' ELSE 'out' END;
    SELECT c.*, public.br_score(a, l, c.amount, c.remaining,
             c.txn_date, c.method, c.reference, c.label,
             c.branch_id) AS score
      INTO v_top
      FROM public.br_candidates(_account,
             l.txn_date - a.match_window_days,
             l.txn_date + a.match_window_days) c
     WHERE c.direction = v_dir
       AND abs(c.remaining
             - (l.debit + l.credit - l.matched_amount)) < 0.005
     ORDER BY score DESC, c.txn_date
     LIMIT 1;
    IF v_top IS NULL OR v_top.score < a.auto_threshold THEN
      CONTINUE;
    END IF;
    SELECT coalesce(max(public.br_score(a, l, c.amount,
             c.remaining, c.txn_date, c.method, c.reference,
             c.label, c.branch_id)), 0)
      INTO v_second
      FROM public.br_candidates(_account,
             l.txn_date - a.match_window_days,
             l.txn_date + a.match_window_days) c
     WHERE c.direction = v_dir
       AND abs(c.remaining
             - (l.debit + l.credit - l.matched_amount)) < 0.005
       AND NOT (c.source_kind = v_top.source_kind
                AND c.source_id = v_top.source_id);
    -- Two equally good exact candidates: a human decides.
    IF v_second >= v_top.score THEN
      CONTINUE;
    END IF;
    INSERT INTO public.bank_recon_matches (
      line_id, account_id, source_kind, source_id, amount,
      match_type, confidence, matched_by)
    VALUES (l.id, _account, v_top.source_kind,
      v_top.source_id, v_top.remaining, 'auto',
      v_top.score, auth.uid())
    ON CONFLICT (line_id, source_kind, source_id) DO NOTHING;
    IF FOUND THEN
      PERFORM public.br_refresh_line(l.id);
      v_applied := v_applied + 1;
      v_details := v_details || jsonb_build_object(
        'line_id', l.id, 'txn_date', l.txn_date,
        'amount', v_top.remaining,
        'source_kind', v_top.source_kind,
        'label', v_top.label, 'score', v_top.score);
    END IF;
  END LOOP;
  PERFORM public.br_audit('bank_recon_auto_match',
    jsonb_build_object('account', _account,
      'lines_seen', v_lines, 'applied', v_applied));
  RETURN jsonb_build_object(
    'lines_seen', v_lines, 'applied', v_applied,
    'details', v_details);
END $$;
REVOKE ALL ON FUNCTION
  public.auto_match_bank_recon(uuid, date, date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.auto_match_bank_recon(uuid, date, date)
  TO authenticated;

-- Manual match, including splits: _amount may be part of
-- the line and/or part of the book row. Both remainders
-- are checked, direction must agree.
CREATE OR REPLACE FUNCTION public.match_bank_line(
  _line uuid, _source_kind text, _source_id uuid,
  _amount numeric, _note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  l public.bank_statement_lines%ROWTYPE;
  a public.bank_statement_accounts%ROWTYPE;
  c record;
  v_dir text;
  v_amt numeric;
  v_match uuid;
BEGIN
  PERFORM public.br_assert_manage();
  SELECT * INTO l FROM public.bank_statement_lines
   WHERE id = _line FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Statement line not found';
  END IF;
  IF l.status = 'ignored' THEN
    RAISE EXCEPTION 'This line is ignored — un-ignore it first';
  END IF;
  SELECT * INTO a FROM public.bank_statement_accounts
   WHERE id = l.account_id;
  v_dir := CASE WHEN l.credit > 0 THEN 'in' ELSE 'out' END;
  SELECT * INTO c
    FROM public.br_candidates(l.account_id,
           l.txn_date - 366, l.txn_date + 366) cand
   WHERE cand.source_kind = _source_kind
     AND cand.source_id = _source_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION
      'That book entry is not a matchable candidate for this account';
  END IF;
  IF c.direction <> v_dir THEN
    RAISE EXCEPTION
      'Direction mismatch: statement line is money %, book entry is money %',
      v_dir, c.direction;
  END IF;
  v_amt := coalesce(_amount,
    least(l.debit + l.credit - l.matched_amount,
          c.remaining));
  IF v_amt <= 0.005 THEN
    RAISE EXCEPTION 'Match amount must be positive';
  END IF;
  IF v_amt > l.debit + l.credit - l.matched_amount + 0.005 THEN
    RAISE EXCEPTION
      'Match amount % is more than the line remainder %',
      v_amt, l.debit + l.credit - l.matched_amount;
  END IF;
  IF v_amt > c.remaining + 0.005 THEN
    RAISE EXCEPTION
      'Match amount % is more than the book entry remainder %',
      v_amt, c.remaining;
  END IF;
  INSERT INTO public.bank_recon_matches (
    line_id, account_id, source_kind, source_id, amount,
    match_type, confidence, note, matched_by)
  VALUES (_line, l.account_id, _source_kind, _source_id,
    v_amt, 'manual',
    public.br_score(a, l, c.amount, c.remaining, c.txn_date,
      c.method, c.reference, c.label, c.branch_id),
    nullif(trim(coalesce(_note, '')), ''), auth.uid())
  ON CONFLICT (line_id, source_kind, source_id)
  DO UPDATE SET amount =
    public.bank_recon_matches.amount + EXCLUDED.amount
  RETURNING id INTO v_match;
  PERFORM public.br_refresh_line(_line);
  PERFORM public.br_audit('bank_recon_match',
    jsonb_build_object('line', _line, 'match', v_match,
      'source_kind', _source_kind, 'source_id', _source_id,
      'amount', v_amt));
  RETURN jsonb_build_object('match_id', v_match,
    'amount', v_amt);
END $$;
REVOKE ALL ON FUNCTION public.match_bank_line(
  uuid, text, uuid, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.match_bank_line(
  uuid, text, uuid, numeric, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.unmatch_bank_line(
  _match uuid, _reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE m public.bank_recon_matches%ROWTYPE;
BEGIN
  PERFORM public.br_assert_manage();
  SELECT * INTO m FROM public.bank_recon_matches
   WHERE id = _match;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Match not found';
  END IF;
  IF m.source_kind = 'journal_entry' THEN
    RAISE EXCEPTION
      'This line was matched by a bank charge/interest journal — delete that journal in Accounting first';
  END IF;
  DELETE FROM public.bank_recon_matches WHERE id = _match;
  PERFORM public.br_refresh_line(m.line_id);
  PERFORM public.br_audit('bank_recon_unmatch',
    jsonb_build_object('match', _match, 'line', m.line_id,
      'source_kind', m.source_kind,
      'source_id', m.source_id, 'amount', m.amount,
      'reason', _reason));
  RETURN jsonb_build_object('unmatched', true);
END $$;
REVOKE ALL ON FUNCTION public.unmatch_bank_line(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.unmatch_bank_line(uuid, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.ignore_bank_line(
  _line uuid, _ignored boolean, _reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE l public.bank_statement_lines%ROWTYPE;
BEGIN
  PERFORM public.br_assert_manage();
  SELECT * INTO l FROM public.bank_statement_lines
   WHERE id = _line;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Statement line not found';
  END IF;
  IF _ignored THEN
    IF l.matched_amount > 0.005 THEN
      RAISE EXCEPTION
        'Matched lines cannot be ignored — unmatch first';
    END IF;
    IF coalesce(trim(_reason), '') = '' THEN
      RAISE EXCEPTION 'Give a reason to ignore this line';
    END IF;
    UPDATE public.bank_statement_lines
       SET status = 'ignored',
           ignore_reason = trim(_reason)
     WHERE id = _line;
  ELSE
    UPDATE public.bank_statement_lines
       SET status = 'unmatched', ignore_reason = NULL
     WHERE id = _line;
    PERFORM public.br_refresh_line(_line);
  END IF;
  PERFORM public.br_audit('bank_recon_ignore',
    jsonb_build_object('line', _line, 'ignored', _ignored,
      'reason', _reason));
  RETURN jsonb_build_object('ignored', _ignored);
END $$;
REVOKE ALL ON FUNCTION
  public.ignore_bank_line(uuid, boolean, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.ignore_bank_line(uuid, boolean, text)
  TO authenticated;

-- Bank charge / interest / other entry for the unmatched
-- remainder of a line: a balanced double-entry journal
-- (bank 1010 / MFS 1020 against an expense or income
-- chart account). No transactions/Daily Cash row is
-- written, so shop day-books never see bank charges.
CREATE OR REPLACE FUNCTION public.create_bank_entry(
  _line uuid, _kind text, _note text DEFAULT NULL,
  _chart_code text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  l public.bank_statement_lines%ROWTYPE;
  a public.bank_statement_accounts%ROWTYPE;
  v_amt numeric;
  v_bank_code text;
  v_other_code text;
  v_bank_id uuid;
  v_other_id uuid;
  v_entry uuid;
  v_voucher text;
BEGIN
  PERFORM public.br_assert_manage();
  SELECT * INTO l FROM public.bank_statement_lines
   WHERE id = _line FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Statement line not found';
  END IF;
  IF l.status = 'ignored' THEN
    RAISE EXCEPTION 'This line is ignored — un-ignore it first';
  END IF;
  v_amt := l.debit + l.credit - l.matched_amount;
  IF v_amt <= 0.005 THEN
    RAISE EXCEPTION 'This line is already fully matched';
  END IF;
  IF _kind NOT IN ('bank_charge', 'interest',
                   'other_expense', 'other_income') THEN
    RAISE EXCEPTION 'Unknown entry kind';
  END IF;
  IF _kind IN ('bank_charge', 'other_expense')
     AND l.debit <= 0 THEN
    RAISE EXCEPTION
      'A charge/expense entry needs a debit (money out) line';
  END IF;
  IF _kind IN ('interest', 'other_income')
     AND l.credit <= 0 THEN
    RAISE EXCEPTION
      'An interest/income entry needs a credit (money in) line';
  END IF;
  SELECT * INTO a FROM public.bank_statement_accounts
   WHERE id = l.account_id;
  v_bank_code := CASE WHEN a.kind = 'mfs'
                      THEN '1020' ELSE '1010' END;
  v_other_code := coalesce(nullif(trim(_chart_code), ''),
    CASE WHEN _kind IN ('bank_charge', 'other_expense')
         THEN '5100' ELSE '4010' END);
  SELECT id INTO v_bank_id FROM public.chart_of_accounts
   WHERE code = v_bank_code AND is_active;
  SELECT id INTO v_other_id FROM public.chart_of_accounts
   WHERE code = v_other_code AND is_active
     AND account_type = CASE
       WHEN _kind IN ('bank_charge', 'other_expense')
       THEN 'expense' ELSE 'income' END;
  IF v_bank_id IS NULL OR v_other_id IS NULL THEN
    RAISE EXCEPTION
      'Chart account % or % is missing/inactive',
      v_bank_code, v_other_code;
  END IF;
  INSERT INTO public.journal_entries (
    entry_date, branch_id, memo, source, created_by)
  VALUES (l.txn_date, a.branch_id,
    'Bank reconciliation — '
      || replace(_kind, '_', ' ') || ' — ' || a.name
      || coalesce(' — ' || nullif(trim(_note), ''), '')
      || coalesce(' — ' || nullif(l.description, ''), ''),
    'adjustment', auth.uid())
  RETURNING id, voucher_no INTO v_entry, v_voucher;
  IF l.debit > 0 THEN
    INSERT INTO public.journal_lines
      (entry_id, account_id, debit, credit, note)
    VALUES (v_entry, v_other_id, v_amt, 0, _kind),
           (v_entry, v_bank_id, 0, v_amt, a.name);
  ELSE
    INSERT INTO public.journal_lines
      (entry_id, account_id, debit, credit, note)
    VALUES (v_entry, v_bank_id, v_amt, 0, a.name),
           (v_entry, v_other_id, 0, v_amt, _kind);
  END IF;
  INSERT INTO public.bank_recon_matches (
    line_id, account_id, source_kind, source_id, amount,
    match_type, confidence, note, matched_by)
  VALUES (_line, l.account_id, 'journal_entry', v_entry,
    v_amt, 'entry', 100,
    nullif(trim(coalesce(_note, '')), ''), auth.uid());
  UPDATE public.bank_statement_lines
     SET entry_kind = _kind, journal_entry_id = v_entry
   WHERE id = _line;
  PERFORM public.br_refresh_line(_line);
  PERFORM public.br_audit('bank_recon_entry',
    jsonb_build_object('line', _line, 'kind', _kind,
      'amount', v_amt, 'journal_entry', v_entry,
      'voucher_no', v_voucher));
  RETURN jsonb_build_object(
    'journal_entry_id', v_entry, 'voucher_no', v_voucher,
    'amount', v_amt);
END $$;
REVOKE ALL ON FUNCTION public.create_bank_entry(
  uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_bank_entry(
  uuid, text, text, text) TO authenticated;

-- ------------------------------------------------- report / workspace
-- One payload for the page + Excel/print: account, imports,
-- lines (with matches), ageing of the unmatched queue,
-- outstanding book items, and the reconciliation summary
-- (statement balance vs book balance for the period).
-- Book side = non-cash book candidates in scope for the
-- period plus bank charge/interest journals created here;
-- book rows are not tagged to a specific bank account in
-- the existing flows, so the match itself is the tag and
-- the outstanding list shows exactly what is unexplained.
CREATE OR REPLACE FUNCTION public.get_bank_recon(
  _account uuid, _from date, _to date,
  _status text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  a public.bank_statement_accounts%ROWTYPE;
  v_from date := coalesce(_from,
    date_trunc('month', public.br_today())::date);
  v_to date := coalesce(_to, public.br_today());
  v_stmt_credit numeric; v_stmt_debit numeric;
  v_stmt_close numeric;
  v_book_in numeric; v_book_out numeric;
  v_entry_net numeric;
  v_book_close numeric;
BEGIN
  a := public.br_assert_visible(_account);
  SELECT coalesce(sum(credit), 0), coalesce(sum(debit), 0)
    INTO v_stmt_credit, v_stmt_debit
    FROM public.bank_statement_lines
   WHERE account_id = _account
     AND txn_date BETWEEN v_from AND v_to
     AND status <> 'ignored';
  -- Prefer the bank's own running balance on the last line
  -- of the period; fall back to opening + movements.
  SELECT balance INTO v_stmt_close
    FROM public.bank_statement_lines
   WHERE account_id = _account
     AND txn_date BETWEEN v_from AND v_to
     AND balance IS NOT NULL AND status <> 'ignored'
   ORDER BY txn_date DESC, line_no DESC, created_at DESC
   LIMIT 1;
  v_stmt_close := coalesce(v_stmt_close,
    a.opening_balance + v_stmt_credit - v_stmt_debit);
  SELECT coalesce(sum(amount) FILTER
           (WHERE direction = 'in'), 0),
         coalesce(sum(amount) FILTER
           (WHERE direction = 'out'), 0)
    INTO v_book_in, v_book_out
    FROM public.br_candidates(_account, v_from, v_to);
  SELECT coalesce(sum(CASE WHEN l.credit > 0
                           THEN m.amount ELSE -m.amount END), 0)
    INTO v_entry_net
    FROM public.bank_recon_matches m
    JOIN public.bank_statement_lines l ON l.id = m.line_id
   WHERE m.account_id = _account
     AND m.source_kind = 'journal_entry'
     AND l.txn_date BETWEEN v_from AND v_to;
  v_book_close := a.opening_balance + v_book_in - v_book_out
                  + v_entry_net;
  RETURN jsonb_build_object(
    'can_manage', public.br_can_manage(auth.uid()),
    'from', v_from, 'to', v_to,
    'account', jsonb_build_object(
      'id', a.id, 'name', a.name, 'kind', a.kind,
      'provider', a.provider, 'bank_name', a.bank_name,
      'account_name', a.account_name,
      'account_no', a.account_no, 'branch_id', a.branch_id,
      'brand', a.brand,
      'opening_balance', a.opening_balance,
      'opening_date', a.opening_date,
      'match_window_days', a.match_window_days,
      'auto_threshold', a.auto_threshold,
      'active', a.active),
    'summary', jsonb_build_object(
      'opening_balance', a.opening_balance,
      'statement_credits', v_stmt_credit,
      'statement_debits', v_stmt_debit,
      'statement_balance', v_stmt_close,
      'book_in', v_book_in, 'book_out', v_book_out,
      'bank_entries_net', v_entry_net,
      'book_balance', v_book_close,
      'difference', v_stmt_close - v_book_close,
      'matched_amount', (SELECT coalesce(sum(m.amount), 0)
        FROM public.bank_recon_matches m
        JOIN public.bank_statement_lines l ON l.id = m.line_id
       WHERE m.account_id = _account
         AND l.txn_date BETWEEN v_from AND v_to),
      'unmatched_statement_net', (SELECT coalesce(sum(
          CASE WHEN credit > 0
               THEN credit - matched_amount
               ELSE -(debit - matched_amount) END), 0)
        FROM public.bank_statement_lines
       WHERE account_id = _account
         AND txn_date BETWEEN v_from AND v_to
         AND status IN ('unmatched', 'partial')),
      'outstanding_book_net', (SELECT coalesce(sum(
          CASE WHEN direction = 'in'
               THEN remaining ELSE -remaining END), 0)
        FROM public.br_candidates(_account, v_from, v_to)
       WHERE remaining > 0.005),
      'line_counts', (SELECT coalesce(jsonb_object_agg(
          status, n), '{}'::jsonb)
        FROM (SELECT status, count(*) AS n
                FROM public.bank_statement_lines
               WHERE account_id = _account
                 AND txn_date BETWEEN v_from AND v_to
               GROUP BY status) s)),
    'ageing', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'bucket', bucket, 'count', n, 'amount', amt)
        ORDER BY ord)
        FROM (
          SELECT CASE
                   WHEN age <= 7 THEN '0-7 days'
                   WHEN age <= 30 THEN '8-30 days'
                   WHEN age <= 60 THEN '31-60 days'
                   ELSE '60+ days' END AS bucket,
                 CASE WHEN age <= 7 THEN 1
                      WHEN age <= 30 THEN 2
                      WHEN age <= 60 THEN 3 ELSE 4 END AS ord,
                 count(*) AS n,
                 sum(debit + credit - matched_amount) AS amt
            FROM (SELECT debit, credit, matched_amount,
                    public.br_today() - txn_date AS age
                    FROM public.bank_statement_lines
                   WHERE account_id = _account
                     AND status IN ('unmatched', 'partial')) u
           GROUP BY bucket, ord) g), '[]'::jsonb),
    'imports', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', i.id, 'source', i.source,
        'file_name', i.file_name,
        'period_from', i.period_from,
        'period_to', i.period_to,
        'row_count', i.row_count,
        'inserted_count', i.inserted_count,
        'skipped_count', i.skipped_count,
        'status', i.status, 'created_at', i.created_at)
        ORDER BY i.created_at DESC)
        FROM public.bank_statement_imports i
       WHERE i.account_id = _account), '[]'::jsonb),
    'lines', coalesce((
      SELECT jsonb_agg(row ORDER BY row->>'txn_date',
               (row->>'line_no')::integer)
        FROM (
          SELECT jsonb_build_object(
            'id', l.id, 'import_id', l.import_id,
            'line_no', l.line_no, 'txn_date', l.txn_date,
            'description', l.description,
            'reference', l.reference,
            'debit', l.debit, 'credit', l.credit,
            'balance', l.balance, 'status', l.status,
            'matched_amount', l.matched_amount,
            'remaining',
              l.debit + l.credit - l.matched_amount,
            'entry_kind', l.entry_kind,
            'ignore_reason', l.ignore_reason,
            'age_days', public.br_today() - l.txn_date,
            'matches', coalesce((
              SELECT jsonb_agg(jsonb_build_object(
                'id', m.id, 'source_kind', m.source_kind,
                'source_id', m.source_id,
                'amount', m.amount,
                'match_type', m.match_type,
                'confidence', m.confidence,
                'note', m.note)
                ORDER BY m.created_at)
                FROM public.bank_recon_matches m
               WHERE m.line_id = l.id), '[]'::jsonb)
          ) AS row
            FROM public.bank_statement_lines l
           WHERE l.account_id = _account
             AND l.txn_date BETWEEN v_from AND v_to
             AND (_status IS NULL OR _status = ''
                  OR l.status = _status)
           ORDER BY l.txn_date, l.line_no
           LIMIT 2000) s), '[]'::jsonb),
    'outstanding_book', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'source_kind', c.source_kind,
        'source_id', c.source_id,
        'direction', c.direction, 'amount', c.amount,
        'remaining', c.remaining,
        'txn_date', c.txn_date, 'method', c.method,
        'reference', c.reference, 'label', c.label)
        ORDER BY c.txn_date)
        FROM (SELECT * FROM public.br_candidates(
                _account, v_from, v_to)
               WHERE remaining > 0.005
               ORDER BY txn_date LIMIT 500) c),
      '[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION
  public.get_bank_recon(uuid, date, date, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.get_bank_recon(uuid, date, date, text)
  TO authenticated;

-- ------------------------------------------------- accounting info
-- Matching posts NOTHING new to accounting (collections /
-- payments / settlements already posted through their own
-- flows exactly once; bank charge/interest journals are
-- ordinary journal entries). acct_subledger_totals only
-- gains information keys; no existing total changes.
-- Rename-once wrapper, idempotent.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'acct_subledger_totals_0119_inner') THEN
    ALTER FUNCTION public.acct_subledger_totals(date, date, uuid)
      RENAME TO acct_subledger_totals_0119_inner;
  END IF;
END $$;
REVOKE ALL ON FUNCTION
  public.acct_subledger_totals_0119_inner(date, date, uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.acct_subledger_totals(
  _from date, _to date, _branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v jsonb;
  v_from date := coalesce(_from, date_trunc('month',
    coalesce(_to, public.br_today()))::date);
  v_to date := coalesce(_to, public.br_today());
BEGIN
  v := public.acct_subledger_totals_0119_inner(_from, _to, _branch);
  RETURN v || jsonb_build_object(
    'bank_statement_lines_period', (SELECT count(*)
      FROM public.bank_statement_lines l
     WHERE l.txn_date BETWEEN v_from AND v_to),
    'bank_recon_unmatched_lines', (SELECT count(*)
      FROM public.bank_statement_lines l
     WHERE l.status IN ('unmatched', 'partial')),
    'bank_recon_matched_amount_period',
      (SELECT coalesce(sum(m.amount), 0)
         FROM public.bank_recon_matches m
         JOIN public.bank_statement_lines l ON l.id = m.line_id
        WHERE l.txn_date BETWEEN v_from AND v_to));
END $$;
REVOKE ALL ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  TO authenticated;

-- ------------------------------------------------- reset scopes
-- reset_admin_data_v2 body is 0118 verbatim plus the four
-- 0119 bank-recon tables in every scope (operational data;
-- leaving them out would FK-block a reset once rows exist).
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

-- ------------------------------------------------- backup allowlist
-- 118 tables (114 + 4 bank-recon tables, after
-- journal_entries which lines/matches reference, before
-- the legacy live-only tables).
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'customer_due_obligations', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'sr_routes', 'sr_route_stops', 'sr_workdays', 'sr_visits', 'sr_location_points', 'sr_field_targets', 'bank_statement_accounts', 'bank_statement_imports', 'bank_statement_lines', 'bank_recon_matches', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'chat_conversation_members', 'chat_call_signals'] $$;

-- ------------------------------------------------------------ guard
DO $$
DECLARE v_count integer;
BEGIN
  SELECT count(*) INTO v_count
    FROM unnest(public.backup_v2_tables()) AS t;
  IF v_count <> 118 THEN
    RAISE EXCEPTION '0119 NOT APPLIED: backup tables % <> 118',
      v_count;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('upsert_bank_statement_account',
          'delete_bank_statement_account',
          'list_bank_recon_accounts',
          'import_bank_statement', 'void_bank_import',
          'bank_recon_suggestions', 'auto_match_bank_recon',
          'match_bank_line', 'unmatch_bank_line',
          'ignore_bank_line', 'create_bank_entry',
          'get_bank_recon',
          'acct_subledger_totals_0119_inner')
      GROUP BY n.nspname HAVING count(*) = 13) THEN
    RAISE EXCEPTION '0119 NOT APPLIED: missing 0119 RPCs';
  END IF;
  IF to_regclass('public.bank_statement_accounts') IS NULL
     OR to_regclass('public.bank_statement_imports') IS NULL
     OR to_regclass('public.bank_statement_lines') IS NULL
     OR to_regclass('public.bank_recon_matches') IS NULL THEN
    RAISE EXCEPTION '0119 NOT APPLIED: missing tables';
  END IF;
  IF has_function_privilege('anon',
       'public.import_bank_statement(uuid,text,text,text,jsonb,jsonb)',
       'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.br_candidates(uuid,date,date)', 'EXECUTE')
     OR has_table_privilege('authenticated',
       'public.bank_statement_lines', 'INSERT')
     OR has_table_privilege('authenticated',
       'public.bank_recon_matches', 'INSERT') THEN
    RAISE EXCEPTION '0119 NOT APPLIED: privileges wrong';
  END IF;
  RAISE NOTICE '0119 guard: bank/MFS reconciliation present, backup 118 tables';
END $$;
