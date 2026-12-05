-- 0051 — M-3 finance-case integrity + M-18 reverse_finance_settlement
--
-- M-3 — A FINANCE CASE'S MONEY IS NOW TIED TO ITS SALE (audit §9 M-3).
--   update_pending_finance_case (0014) let a pending case's amount be
--   edited to any positive number with no check against the linked sale,
--   and settle_finance (0030) then settles exactly that edited number, so
--   a 129,997 case could be settled as 200,000. create_finance_case
--   (0019) had no sale.status check, so a case could be created (and
--   settled) on a returned sale, after which neither delete_sale (refuses
--   settled cases, 0045) nor return_sale ("already returned", 0040) can
--   unwind it. The direct-insert RLS policy (0001, perf-rewritten 0028)
--   checked neither sale_id nor amount, so any amount / any partner /
--   sale-less pending case could be created straight from the API and
--   counted by partnerBalance.
--
--   SALE-LESS CASE AUDIT (done before writing this file; see below).
--   Grep of src/ + all migrations for create_finance_case callers and
--   direct finance_cases inserts:
--     * src/ has NO caller of create_finance_case (only the generated
--       types.ts entry) and NO direct finance_cases insert. The Finance
--       page has no "add case" UI at all.
--     * The only live writers are SECURITY DEFINER RPCs, which bypass
--       RLS: create_partner_financed_sale (0030) — always sale-linked,
--       amount = subtotal - down payment; and create_finance_case
--       (0019) itself, whose _sale parameter is nullable in the
--       signature but has no caller passing NULL.
--     * The only other finance_cases insert is the admin backup restore
--       (0031 restore_admin_payload, SECURITY DEFINER, so RLS does not
--       apply to it) re-inserting rows exactly as backed up.
--   Conclusion: there is NO legitimate sale-less case CREATION path.
--   Sale-less rows can only be legacy (pre-0019 direct inserts, or old
--   create_finance_case calls with NULL sale). They stay readable and
--   editable for partner/name/phone/note, but their amount is now
--   frozen (see update rule below) because no sale anchors it, and no
--   NEW sale-less case can be created — via the RPC or via direct
--   insert. Restore of a backed-up legacy sale-less row is unaffected
--   (SECURITY DEFINER bypasses RLS and does not call this RPC).
--
--   NEW RULES (this file):
--   (a) update_pending_finance_case — when the case has a sale_id, the
--       new amount MUST equal the sale's outstanding receivable
--       (sales.total - sales.paid), else raise naming the expected
--       amount. The linked sale must still exist, belong to the case's
--       branch, and not be 'returned' (a pending case on a returned
--       sale cannot exist via return_sale, which cancels pending cases
--       — this is defence in depth). When sale_id IS NULL (legacy
--       sale-less case) the amount may NOT change at all (must equal
--       the current amount); other fields stay editable. The sale is
--       read with a plain SELECT (no FOR UPDATE): this function already
--       holds the case row lock, and return_sale locks sale-then-case,
--       so locking the sale here would invert the order and risk a
--       deadlock; the residual race (concurrent return) is harmless —
--       return_sale cancels the pending case either way and settle
--       re-checks status = 'pending'.
--   (b) create_finance_case — _sale is now REQUIRED (NULL refused);
--       the sale must exist in the branch, must not be 'returned', and
--       _amount must equal sales.total - sales.paid, else raise naming
--       the expected receivable. The sale row is locked FOR UPDATE
--       (same order as return_sale: sale first, no case row exists yet).
--       Deliberately NOT added here: a one-case-per-sale uniqueness
--       guard. Nothing in the tree creates a second case on one sale
--       (create_partner_financed_sale creates exactly one), but the
--       audit's fix lines do not ask for it and a second case is
--       arithmetically visible (partnerBalance counts both); it is
--       flagged as an observation, not silently forbidden.
--   (c) RLS "insert cases" — replaced (DROP + CREATE, same name, same
--       0028 (SELECT auth.uid()) style): sale_id IS NOT NULL, the sale
--       must exist in the same branch and not be 'returned', AND the
--       inserted amount must equal that sale's total - paid. The amount
--       equality goes beyond the audit's one-line fix ("sale_id IS NOT
--       NULL + live-sale reference") on purpose: without it a direct
--       insert could still attach an inflated amount to a live sale and
--       settle it. No legitimate direct insert exists (see audit above),
--       so the stricter policy breaks no real writer; the SECURITY
--       DEFINER writers bypass RLS entirely. If the business ever wants
--       split-receivable cases (one sale, several partners), this
--       policy — and the RPC checks — must be revisited first.
--
-- M-18 — REVERSE A WRONG SETTLEMENT WITHOUT RETURNING THE SALE
--   (audit §9 M-18). settle_finance is one-way, cancel only works on
--   pending cases, delete_sale refuses settled cases, so a settlement
--   posted to the wrong case/partner/amount could only be unwound by
--   return_sale — which also refunds the customer and restocks the
--   phone. New RPC reverse_finance_settlement(_case uuid, _reason text):
--   permission HQ / branch manager on the case's branch (can_approve_
--   branch, which already includes can_write_hq — same gate as
--   return_sale); reason required (blank refused); case back to
--   'pending' (settled_at NULL, commission reset to 0); offsetting
--   finance_partner_ledger 'paid' + transactions 'finance_settlement_
--   reversal' expense rows, modelled on reverse_manual_transaction
--   (0029:199-237): same amount, same method as the settlement, opposite
--   kind, audit row. The method is the settlement's own method (ledger
--   'received' row, else the cash-book row, else 'bank'); no method
--   parameter — like reverse_manual_transaction, the reversal mirrors
--   the original entry so the same cash box nets to zero. If the money
--   actually left by another method, that is a follow-up, not a silent
--   substitution.
--
--   HOW MUCH IS REVERSED: the net outstanding settlement money for the
--   case, v_net = SUM(ledger 'received') - SUM(ledger 'paid'). The
--   'paid' subtraction is what makes settle -> reverse -> settle ->
--   reverse work: the second reversal offsets only the second
--   settlement. A legacy 0001-era settlement wrote no ledger row, so
--   when the ledger sum is 0 the cash-book 'finance_settlement' rows
--   (ref_id = case) are used instead. The current 0030 settle always
--   receives exactly c.amount, so v_net = c.amount for a normal case;
--   a legacy 0029 partial settlement (commission = amount - received)
--   reverses only what actually arrived — the commission part was
--   never money.
--
--   REFUSALS (each raises with the reason; enumerated here and in the
--   stub script verify-0051-finance-case-scenarios.sql):
--     R1 case not found.
--     R2 caller is not HQ / branch manager on the case's branch.
--     R3 case status is not 'settled' (pending / cancelled / reversed —
--         a reversed case was already unwound by return_sale).
--     R4 reason blank.
--     R5 linked sale missing (sale_id set but no sales row — e.g. the
--         sale was deleted out-of-band; delete_sale itself refuses
--         settled cases, so this is defence in depth).
--     R6 linked sale status = 'returned' — return_sale already unwound
--         the case (or should have); reversing the settlement separately
--         would double-unwind. (Normally unreachable: return_sale flips
--         a settled case to 'reversed', so R3 fires first.)
--     R7 a transactions 'finance_settlement_reversal' row total for the
--         case EXCEEDS the ledger 'paid' total for it — the cash book
--         already carries reversal expense with no matching ledger paid
--         leg, so writing another reversal would double-expense money
--         whose return the ledger does not show. (Compared as sums, not
--         as "any row exists": each reverse_finance_settlement call
--         writes one ledger paid leg AND one cash-book row together, so
--         after settle -> reverse -> settle the case legitimately has
--         one reversal row already, and the second reversal must still
--         be allowed — it offsets only the second settlement, via the
--         v_net subtraction below.)
--     R8 v_net < 0 — more was recorded as returned than ever received;
--         the books are inconsistent and need manual review.
--     R9 v_net = 0 with money received (v_recv > 0) — the settlement
--         money was already fully returned while the case still says
--         'settled'; flipping it to pending would resurrect a
--         receivable that was paid back. Manual review.
--   ALLOWED WITHOUT MONEY ROWS: v_net = 0 with v_recv = 0 — a legacy
--   zero settlement (0029 settled with _received = 0: commission = the
--   full amount, no money rows). Nothing was ever received, so there
--   is nothing to offset; the case just flips back to pending, and the
--   audit row records that no settlement money was offset.
--   NOT a refusal (deliberate): a daily_cash_records row for the
--   settlement day. The reversal rows are dated now, like
--   reverse_manual_transaction's, so they land in today's cash book
--   and never rewrite a counted day. The original settlement income
--   stays on its own day; net across days is zero.
--   NOT checked: partner active flag (a money correction, not new
--   business), installments/plans (the sale is untouched — still sold,
--   not returned), other cases on the same sale (independent).
--
-- IDEMPOTENT: CREATE OR REPLACE for all functions; DROP POLICY IF
-- EXISTS + CREATE POLICY for the RLS change. Re-applying is safe.
-- 0030 is NOT touched (its quoting bug is a separate round).

-- ---------------------------------------------------------------------------
-- M-3(a): update_pending_finance_case — amount must equal the linked
-- sale's outstanding receivable (or stay unchanged for legacy sale-less
-- cases). Body copied from 0014; only the sale checks are new.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_pending_finance_case(
  _case uuid,
  _partner uuid,
  _customer_name text,
  _customer_phone text,
  _ref_no text,
  _amount numeric,
  _note text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c public.finance_cases;
  partner_active boolean;
  s public.sales;
  v_receivable numeric;
BEGIN
  SELECT * INTO c FROM public.finance_cases WHERE id = _case FOR UPDATE;
  IF c.id IS NULL OR c.status <> 'pending' THEN RAISE EXCEPTION 'Only pending finance cases can be edited'; END IF;
  IF NOT public.can_operate_branch(auth.uid(), c.branch_id) THEN RAISE EXCEPTION 'Not allowed for this branch'; END IF;
  IF c.created_by IS DISTINCT FROM auth.uid() AND NOT public.can_approve_branch(auth.uid(), c.branch_id) THEN RAISE EXCEPTION 'Only the creator, branch manager, or admin can edit this case'; END IF;
  SELECT active INTO partner_active FROM public.finance_partners WHERE id = _partner;
  IF partner_active IS DISTINCT FROM true THEN RAISE EXCEPTION 'Choose an active finance partner'; END IF;
  IF coalesce(trim(_customer_name), '') = '' OR _amount IS NULL OR _amount <= 0 THEN RAISE EXCEPTION 'Customer name and a positive amount are required'; END IF;

  -- M-3(a): the case amount is the sale's outstanding receivable, not a
  -- free number. A sale-less legacy case has no anchor, so its amount
  -- is frozen instead (other fields stay editable).
  IF c.sale_id IS NOT NULL THEN
    SELECT * INTO s FROM public.sales WHERE id = c.sale_id;
    IF s.id IS NULL OR s.branch_id <> c.branch_id THEN
      RAISE EXCEPTION 'The linked sale no longer exists, so this case amount cannot be changed';
    END IF;
    IF s.status = 'returned' THEN
      RAISE EXCEPTION 'The linked sale was returned, so this case amount cannot be changed';
    END IF;
    v_receivable := s.total - s.paid;
    IF _amount <> v_receivable THEN
      RAISE EXCEPTION 'Finance case amount must equal the linked sale''s outstanding receivable of %', v_receivable;
    END IF;
  ELSIF _amount <> c.amount THEN
    RAISE EXCEPTION 'This legacy case has no linked sale, so its amount cannot be changed';
  END IF;

  UPDATE public.finance_cases
    SET partner_id = _partner, customer_name = trim(_customer_name), customer_phone = nullif(trim(_customer_phone), ''),
        ref_no = nullif(trim(_ref_no), ''), amount = _amount, note = nullif(trim(_note), '')
    WHERE id = _case;
  INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'update_pending_finance_case', jsonb_build_object(
      'case', _case,
      'old', jsonb_build_object('partner', c.partner_id, 'customer', c.customer_name, 'amount', c.amount),
      'new', jsonb_build_object('partner', _partner, 'customer', trim(_customer_name), 'amount', _amount)
    ));
END;
$$;

REVOKE ALL ON FUNCTION public.update_pending_finance_case(uuid, uuid, text, text, text, numeric, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.update_pending_finance_case(uuid, uuid, text, text, text, numeric, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- M-3(b): create_finance_case — a case must be linked to a live sale and
-- its amount must equal that sale's outstanding receivable. Body copied
-- from 0019; only the sale block is new (it replaces the old
-- "IF _sale IS NOT NULL AND NOT EXISTS" check).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_finance_case(_branch uuid, _partner uuid, _customer text, _phone text,
                                                      _ref text, _amount numeric, _note text, _sale uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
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
  IF _amount <> v_sale.total - v_sale.paid THEN
    RAISE EXCEPTION 'Finance case amount must equal the linked sale''s outstanding receivable of %', (v_sale.total - v_sale.paid);
  END IF;
  INSERT INTO public.finance_cases (branch_id, partner_id, sale_id, customer_name, customer_phone, ref_no, amount, note, created_by)
  VALUES (_branch, _partner, _sale, trim(_customer), nullif(trim(_phone),''), nullif(trim(_ref),''), _amount, nullif(trim(_note),''), auth.uid())
  RETURNING id INTO c_id;
  INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'create_finance_case', jsonb_build_object('case', c_id, 'branch', _branch, 'partner', _partner, 'amount', _amount, 'sale', _sale));
  RETURN c_id;
END $$;

REVOKE ALL ON FUNCTION public.create_finance_case(uuid, uuid, text, text, text, numeric, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_finance_case(uuid, uuid, text, text, text, numeric, text, uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- M-3(c): RLS "insert cases" — a direct insert must name a live,
-- same-branch, non-returned sale AND the sale's outstanding receivable
-- as its amount. Same policy name as 0001/0028, same (SELECT auth.uid())
-- style as 0028. SECURITY DEFINER writers (create_partner_financed_sale,
-- create_finance_case, admin restore) bypass RLS, so no real writer is
-- affected; only the unauthenticated-shape direct API insert is closed.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS "insert cases" ON public.finance_cases;
CREATE POLICY "insert cases" ON public.finance_cases FOR INSERT TO authenticated
  WITH CHECK (
    public.can_operate_branch((SELECT auth.uid()), branch_id)
    AND status = 'pending'
    AND created_by = (SELECT auth.uid())
    AND sale_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.sales s
      WHERE s.id = sale_id
        AND s.branch_id = finance_cases.branch_id
        AND s.status <> 'returned'
        AND finance_cases.amount = s.total - s.paid
    )
  );

-- ---------------------------------------------------------------------------
-- M-18: reverse_finance_settlement — unsettle a settled case (see the
-- header for the refusal list R1–R9 and the netting / zero-settlement
-- rules). Modelled on reverse_manual_transaction (0029:199-237).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reverse_finance_settlement(_case uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c public.finance_cases;
  s public.sales;
  v_received numeric := 0;
  v_tx_received numeric := 0;
  v_paid numeric := 0;
  v_net numeric := 0;
  v_reversal_tx_amt numeric := 0;
  v_method text;
BEGIN
  SELECT * INTO c FROM public.finance_cases WHERE id = _case FOR UPDATE;
  IF c.id IS NULL THEN RAISE EXCEPTION 'Finance case not found'; END IF;
  -- R2: can_approve_branch already includes can_write_hq (0017), so this
  -- one check is exactly "HQ / branch manager on the case's branch".
  IF NOT public.can_approve_branch(auth.uid(), c.branch_id) THEN
    RAISE EXCEPTION 'Only a branch manager or admin can reverse a settlement';
  END IF;
  IF c.status <> 'settled' THEN RAISE EXCEPTION 'Only settled finance cases can be reversed'; END IF;
  IF coalesce(trim(_reason), '') = '' THEN RAISE EXCEPTION 'Reversal reason is required'; END IF;

  -- R5/R6: the linked sale must still exist and not be returned. A
  -- sale-less legacy case has no sale to check and reverses on money
  -- alone. Normally unreachable (return_sale flips settled cases to
  -- 'reversed', so R3 fires first) — defence in depth for inconsistent
  -- states, e.g. rows touched out-of-band.
  IF c.sale_id IS NOT NULL THEN
    SELECT * INTO s FROM public.sales WHERE id = c.sale_id;
    IF s.id IS NULL THEN
      RAISE EXCEPTION 'The linked sale no longer exists, so this settlement cannot be unwound';
    END IF;
    IF s.status = 'returned' THEN
      RAISE EXCEPTION 'The linked sale was returned, so this settlement was already unwound by the return';
    END IF;
  END IF;

  -- Net outstanding settlement money: what arrived minus what was
  -- already paid back. Legacy 0001-era settlements wrote no ledger row,
  -- so fall back to the cash-book settlement rows when the ledger is empty.
  SELECT coalesce(sum(amount), 0) INTO v_received FROM public.finance_partner_ledger
   WHERE case_id = _case AND kind = 'received';
  IF v_received = 0 THEN
    SELECT coalesce(sum(amount), 0) INTO v_tx_received FROM public.transactions
     WHERE ref_id = _case AND category = 'finance_settlement' AND kind = 'income';
    v_received := v_tx_received;
  END IF;
  SELECT coalesce(sum(amount), 0) INTO v_paid FROM public.finance_partner_ledger
   WHERE case_id = _case AND kind = 'paid';
  -- R7: the cash book already carries MORE reversal expense for this
  -- case than the ledger shows as paid back (e.g. a reversal row
  -- planted without its ledger leg). Each legitimate reversal writes
  -- one ledger leg and one cash-book row together, so equality is the
  -- consistent state and must NOT block a re-settlement's reversal.
  SELECT coalesce(sum(amount), 0) INTO v_reversal_tx_amt FROM public.transactions
   WHERE ref_id = _case AND category = 'finance_settlement_reversal';
  IF v_reversal_tx_amt > v_paid THEN
    RAISE EXCEPTION 'This settlement already has a reversal posted in the cash book (%) with no matching partner-ledger repayment, so it cannot be unwound automatically', v_reversal_tx_amt;
  END IF;
  v_net := v_received - v_paid;
  -- R8: more returned than received — inconsistent books, manual review.
  IF v_net < 0 THEN
    RAISE EXCEPTION 'More was recorded as returned to the partner (%) than was ever received (%), so this settlement cannot be unwound automatically', v_paid, v_received;
  END IF;
  -- R9: money arrived and was fully returned, yet the case still says
  -- settled — flipping it to pending would resurrect a paid-back
  -- receivable. Manual review.
  IF v_net = 0 AND v_received > 0 THEN
    RAISE EXCEPTION 'The settlement money was already fully returned to the partner, so this case cannot be reversed automatically';
  END IF;

  -- The settlement's own method, so the same cash box nets to zero
  -- (same rule as reverse_manual_transaction). Legacy rows without a
  -- method fall back to the cash-book row, then 'bank'.
  SELECT method INTO v_method FROM public.finance_partner_ledger
   WHERE case_id = _case AND kind = 'received' ORDER BY created_at DESC LIMIT 1;
  IF v_method IS NULL THEN
    SELECT method INTO v_method FROM public.transactions
     WHERE ref_id = _case AND category = 'finance_settlement' ORDER BY created_at DESC LIMIT 1;
  END IF;
  v_method := coalesce(nullif(trim(v_method), ''), 'bank');
  IF v_method NOT IN ('cash','bank','bkash','nagad','rocket','card','cheque','online') THEN
    v_method := 'bank';
  END IF;

  UPDATE public.finance_cases SET status = 'pending', settled_at = NULL, commission = 0 WHERE id = _case;

  -- v_net = 0 with v_received = 0 is a legacy zero settlement: no money
  -- rows exist to offset, so the case just flips back to pending.
  IF v_net > 0 THEN
    INSERT INTO public.finance_partner_ledger (partner_id, branch_id, kind, amount, method, note, case_id, created_by)
    VALUES (c.partner_id, c.branch_id, 'paid', v_net, v_method,
            'Reversal of settlement ' || coalesce(c.ref_no, ''), c.id, auth.uid());
    INSERT INTO public.transactions (branch_id, kind, category, amount, note, ref_id, method, created_by)
    VALUES (c.branch_id, 'expense', 'finance_settlement_reversal', v_net,
            'Reversal of settlement ' || coalesce(c.ref_no, '') || ' ' || c.customer_name, c.id, v_method, auth.uid());
  END IF;

  INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'reverse_finance_settlement', jsonb_build_object(
      'case', _case, 'partner', c.partner_id, 'branch', c.branch_id, 'sale', c.sale_id,
      'received', v_received, 'already_returned', v_paid, 'amount_reversed', v_net,
      'method', CASE WHEN v_net > 0 THEN v_method ELSE NULL END,
      'reason', trim(_reason)
    ));
END;
$$;

REVOKE ALL ON FUNCTION public.reverse_finance_settlement(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reverse_finance_settlement(uuid, text) TO authenticated;
