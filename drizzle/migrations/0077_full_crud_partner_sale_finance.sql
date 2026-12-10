-- 0077 — full-CRUD Phase 4: partner sale & finance case (plan §4.4, §6 Phase 4).
--
-- Until now a partner-financed sale could be edited only while its
-- finance case was still pending: 0062 refused settled cases outright
-- (verify-0062 scenario 9), and an item could never be swapped on a
-- partner sale at all. The user has since decided settled/paid records
-- ARE editable (plan §1 decision 2), so this migration extends 0062
-- instead of adding a parallel edit path:
--
--   (a) update_partner_financed_sale — CREATE OR REPLACE, same
--       signature (0062). The settled-case guard is gone: when a
--       settled case's sale is edited, the settle_finance-written
--       finance_partner_ledger 'received' row AND the transactions
--       'finance_settlement' income row move to the new receivable
--       too (matched by case_id / ref_id — the latest row each, so a
--       settle -> reverse -> settle cycle only moves the current
--       settlement). The case stays 'settled', settled_at is
--       untouched, and commission is recomputed as amount - received
--       (per 0030 commission is 0 for a current settlement, but the
--       formula stays in code — a legacy zero settlement, which wrote
--       no money rows, keeps commission = the full new amount). If
--       the partner changes too, the case's ledger rows are
--       re-attributed to the new partner as well, so per-partner
--       balances stay consistent (the receipt follows the case).
--       Two deliberate tightenings over 0062: the reason
--       (_discount_reason, which doubles as the audit reason) is now
--       required on EVERY edit, not only when a discount is typed —
--       plan §2.3 makes a reason mandatory for every edit, and the
--       audit scenario requires a non-empty reason per edit. No
--       verified 0062 success path called without a reason (the
--       verify-0062 happy path passes one; its NULL-reason calls are
--       all refusals on other grounds), so nothing that worked
--       breaks. And the audit row now goes through the 0071
--       audit_crud_edit helper (details {id, old, new, reason}) like
--       every Phase 1-3 RPC — the 0062 direct insert with a 'sale'
--       key is superseded.
--   (b) update_partner_sale_items — new, same shape as Phase 3's
--       update_cash_sale_items (0076): one IMEI swap at a time.
--       finance_cases.amount (= subtotal - base down payment) is
--       recomputed; on a settled case the ledger/cash-book rows move
--       too (rule (a)). The down payment never moves in a swap (the
--       base down payment and its discount are unchanged), so the
--       'Down payment' transactions row is verified but not rewritten,
--       and sales.paid stays put. Rejected: service-case sales
--       (0045's rule), returned sales, same-phone / sold /
--       cross-branch replacements, sales with no case or with more
--       than one case.
--   (c) One-finance-case-per-sale guard (new): create_finance_case
--       now rejects when a case already exists for the sale_id — a
--       second case double-counts the partner balance today.
--       update_partner_financed_sale already refused >1 case (0062,
--       verify-0062 scenario 8 — message kept verbatim); the guard
--       is added here to the creation side, which 0051 deliberately
--       left open.
--   (d) M-3 hardening, re-verified: update_pending_finance_case
--       already forces the amount to sales.total - sales.paid when
--       sale_id is present and create_finance_case already rejects
--       returned sales — both landed in 0051 and are re-proven by
--       the 0077 scenario script (they are NOT redefined here; the
--       only change to create_finance_case is the guard in (c)).
--   (e) Shared helper move_finance_settlement_rows(_case, amount):
--       the settled-case money move both RPCs need, in one place. It
--       returns the net settlement money for the case AFTER the move
--       (received - paid), so the caller can recompute commission as
--       amount - net and audit the moved amount. SECURITY DEFINER,
--       no EXECUTE grant to authenticated — it is only reachable from
--       inside the Super Admin-gated RPCs.
--
-- H-4 (PartnerAccounts balance) and M-16 (reversed filter/label) are
-- client-side: H-4 is fixed in PartnerAccounts.tsx (the 'paid' credit
-- now applies to every case, capped at what that case received — a
-- settle -> reverse -> pending case was showing amount - received
-- instead of the full amount again); M-16 was already on main
-- (reversed in the finance filter since the 0048-0057 round,
-- Received shown for reversed cases, 'paid' rows labelled
-- "Returned to partner") and is pinned by tests, not rebuilt.
--
-- User decisions (2026-12-10, settled): Super Admin only for every
-- new CRUD RPC; settled/paid records may be edited/deleted; every
-- edit/delete writes a full old→new audit_logs row.

-- --------------------------------------- shared settlement-money helper
-- Move a settled case's settlement money to a new receivable and
-- return the net settlement money for the case AFTER the move
-- (received - paid), so the caller can recompute commission as
-- amount - net and audit the moved amount. Only the CURRENT
-- settlement moves: the latest 'received' ledger row and the latest
-- 'finance_settlement' income row for the case. A legacy zero
-- settlement wrote no money rows at all, so there is nothing to move
-- and the net is 0 — commission comes back as the full new amount,
-- exactly the shape that settlement already had. The net uses 0051's
-- rule (ledger first; cash-book settlement rows when the ledger is
-- empty — a legacy 0001-era settlement wrote no ledger row).
-- No EXECUTE grant: reachable only from inside the Super Admin-gated
-- RPCs below, which run as the definer.
CREATE OR REPLACE FUNCTION public.move_finance_settlement_rows(
  _case uuid, _new_amount numeric
) RETURNS numeric
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_ledger_row uuid;
  v_tx_row uuid;
  v_recv numeric := 0;
  v_paid numeric := 0;
BEGIN
  SELECT id INTO v_ledger_row
    FROM public.finance_partner_ledger
   WHERE case_id = _case AND kind = 'received'
   ORDER BY created_at DESC, id DESC LIMIT 1;
  IF v_ledger_row IS NOT NULL THEN
    UPDATE public.finance_partner_ledger SET amount = _new_amount WHERE id = v_ledger_row;
  END IF;

  SELECT id INTO v_tx_row
    FROM public.transactions
   WHERE ref_id = _case AND kind = 'income' AND category = 'finance_settlement'
   ORDER BY created_at DESC, id DESC LIMIT 1;
  IF v_tx_row IS NOT NULL THEN
    UPDATE public.transactions SET amount = _new_amount WHERE id = v_tx_row;
  END IF;

  SELECT coalesce(sum(amount), 0) INTO v_recv FROM public.finance_partner_ledger
   WHERE case_id = _case AND kind = 'received';
  SELECT coalesce(sum(amount), 0) INTO v_paid FROM public.finance_partner_ledger
   WHERE case_id = _case AND kind = 'paid';
  IF v_recv = 0 THEN
    SELECT coalesce(sum(amount), 0) INTO v_recv FROM public.transactions
     WHERE ref_id = _case AND category = 'finance_settlement' AND kind = 'income';
    SELECT coalesce(sum(amount), 0) INTO v_paid FROM public.transactions
     WHERE ref_id = _case AND category = 'finance_settlement_reversal';
  END IF;
  RETURN v_recv - v_paid;
END;
$$;

REVOKE ALL ON FUNCTION public.move_finance_settlement_rows(uuid, numeric) FROM PUBLIC, anon, authenticated;

-- ----------------------------------- (a) update_partner_financed_sale
-- Same signature as 0062; settled cases are now editable (see the
-- header). Everything else is 0062 verbatim unless noted: Super Admin
-- gate first, sale + case locks, plan/kisti defence in depth, the
-- single Down-payment cash-book row, the active-partner check, the
-- 0030/0054 validations, and the Firoza-funded discount model
-- (paid = base DP - discount, total = subtotal - discount,
-- receivable = subtotal - base DP).
CREATE OR REPLACE FUNCTION public.update_partner_financed_sale(
  _sale uuid,
  _down_payment numeric,
  _down_payment_discount numeric,
  _partner uuid,
  _payer_name text DEFAULT NULL,
  _ref text DEFAULT NULL,
  _discount_reason text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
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
  v_subtotal := s.subtotal;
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
      discount = v_eff_discount,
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
$$;

REVOKE ALL ON FUNCTION public.update_partner_financed_sale(uuid, numeric, numeric, uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_partner_financed_sale(uuid, numeric, numeric, uuid, text, text, text) TO authenticated;

-- --------------------------------------- (b) update_partner_sale_items
-- One IMEI swap on a partner-financed sale — update_cash_sale_items
-- (0076) with partner maths. The base down payment and its discount
-- never move in a swap, so sales.paid and the 'Down payment'
-- cash-book row stay put; what moves is the subtotal, the total, the
-- partner receivable (subtotal - base down payment) and, on a settled
-- case, the settlement ledger/cash-book rows (rule (a)). The line
-- prices always add up to the sale total (create_sale's rule): the
-- swapped line takes the new total minus the other lines.
CREATE OR REPLACE FUNCTION public.update_partner_sale_items(
  _sale uuid, _old_item uuid, _new_item uuid, _reason text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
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
  v_new_total := v_new_list_sub - coalesce(s.down_payment_discount, 0);
  v_new_receivable := v_new_list_sub - v_base_dp;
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
     SET subtotal = v_new_list_sub,
         total = v_new_total,
         discount = v_eff_discount,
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
$$;

REVOKE ALL ON FUNCTION public.update_partner_sale_items(uuid, uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_partner_sale_items(uuid, uuid, uuid, text) TO authenticated;

-- --------------------------------------- (c) create_finance_case guard
-- 0051's body verbatim, plus the one-case-per-sale guard: a second
-- case for the same sale is refused (it would double-count the partner
-- balance). Everything else — the live-sale check, the returned-sale
-- refusal, the amount = outstanding receivable binding — is unchanged.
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
END $$;

REVOKE ALL ON FUNCTION public.create_finance_case(uuid, uuid, text, text, text, numeric, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_finance_case(uuid, uuid, text, text, text, numeric, text, uuid) TO authenticated;

-- ----------------------------------------------------------------- guards
-- Fail loudly if any piece did not land, instead of silently passing
-- while the partner-sale edit has no server side.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'update_partner_financed_sale'
  ) THEN
    RAISE EXCEPTION '0077 NOT APPLIED: update_partner_financed_sale() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'update_partner_sale_items'
  ) THEN
    RAISE EXCEPTION '0077 NOT APPLIED: update_partner_sale_items() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'move_finance_settlement_rows'
  ) THEN
    RAISE EXCEPTION '0077 NOT APPLIED: move_finance_settlement_rows() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'create_finance_case'
  ) THEN
    RAISE EXCEPTION '0077 NOT APPLIED: create_finance_case() is missing';
  END IF;
  IF pg_get_functiondef((
    SELECT oid FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'update_partner_financed_sale'
  )) NOT LIKE '%move_finance_settlement_rows(%' THEN
    RAISE EXCEPTION '0077 NOT APPLIED: update_partner_financed_sale() does not move settlement rows';
  END IF;
  IF pg_get_functiondef((
    SELECT oid FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'create_finance_case'
  )) NOT LIKE '%already has a finance case%' THEN
    RAISE EXCEPTION '0077 NOT APPLIED: create_finance_case() has no one-case-per-sale guard';
  END IF;
  RAISE NOTICE '0077 guard: update_partner_financed_sale() + update_partner_sale_items() + move_finance_settlement_rows() + one-case guard in create_finance_case() present';
END $$;
