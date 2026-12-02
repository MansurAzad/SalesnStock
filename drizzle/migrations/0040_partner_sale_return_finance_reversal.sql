-- 0040 — partner-financed sale return: reverse the finance case (C2)
--
-- return_sale (0029) refunds s.paid + legacy installment money, restocks the
-- IMEI items and cancels the plans — but never touched finance_cases /
-- finance_partner_ledger. On a partner-financed sale s.paid is only the
-- discounted down payment, so after a return the partner receivable stayed
-- live (or, if already settled, the lump sum stayed with the shop) with no
-- cancel/reverse path at all.
--
-- This migration redefines return_sale with the identical signature and body,
-- plus a finance unwind inserted after the sale is marked returned and the
-- installment plans are cancelled, and before the customer refund is paid:
--   * a 'pending' case linked to the sale is cancelled (same status value
--     cancel_pending_finance_case uses in 0014);
--   * a 'settled' case is marked 'reversed' and the money is sent back with a
--     visible trail: a finance_partner_ledger row (kind 'paid', mirroring
--     settle_finance's ledger row) AND a matching transactions expense row
--     (category 'finance_settlement_reversal'). settle_finance writes the
--     ledger and the cash book together, and the repo rule (AGENTS.md) is
--     that partner cash movements must do the same, so the cash balance
--     never drifts from the partner ledger.
--   * the reversed amount is exactly what the partner actually paid: the
--     'received' ledger total for the case. Under settle_finance (0030) that
--     equals the case amount (full settlement is required, commission 0);
--     the ledger total stays correct for older partial settlements that
--     carried a commission. It falls back to the case amount when no
--     settlement ledger row exists.
--   * the money goes back the way it arrived: the method of the original
--     settlement ledger row, falling back to 'bank' (settle_finance's
--     default) and validated against the 8-method list enforced by
--     transactions_method_check (0023).
-- Cases in any other status (already 'cancelled' / 'reversed') are left
-- untouched. Everything runs inside return_sale's single transaction, so a
-- failure in the finance unwind rolls the whole return back.
--
-- NOTE on status 'reversed': finance_cases.status is free text (no CHECK
-- constraint, 0001); 'pending' / 'settled' / 'cancelled' are the values used
-- elsewhere. 'reversed' is new, and it is required here rather than reusing
-- 'cancelled': partnerBalance (src/components/PartnerAccounts.tsx) sums
-- non-cancelled cases minus 'received' ledger rows, so a settled case marked
-- 'cancelled' would leave its settlement in `received` and drive the partner
-- balance negative by the lump sum, while the ledger 'paid' row would claim
-- the money was already returned — double-counted. With 'reversed' the case
-- stays in `owed` and the settlement stays in `received`, netting to zero,
-- which is the true position once the money is returned. UI follow-up (not
-- in this migration): the Finance page status filter lists only
-- pending/settled/cancelled/any, so a reversed case shows only under "any";
-- PartnerAccounts labels non-'received' ledger rows "Legacy outgoing entry".
--
-- BUSINESS CONSEQUENCE — read before push: if the case was already settled,
-- Firoza holds the partner's lump sum and this return records that money as
-- owed back / paid back to the partner. The user must confirm that handling
-- (money actually returned to the partner at return time, and by which
-- method) before this migration is pushed.
--
-- 0029 is NOT edited; this file only redefines the function.

CREATE OR REPLACE FUNCTION public.return_sale(_sale uuid, _reason text, _method text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE s public.sales; refund numeric; m text;
  fc public.finance_cases; v_received numeric; v_settle_method text; v_rm text;
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF s.status = 'returned' THEN RAISE EXCEPTION 'Sale already returned'; END IF;
  IF NOT public.can_approve_branch(auth.uid(), s.branch_id) THEN RAISE EXCEPTION 'Only a branch manager or admin can return a sale'; END IF;
  IF coalesce(trim(_reason),'') = '' THEN RAISE EXCEPTION 'Reason is required'; END IF;
  m := coalesce(nullif(trim(_method), ''), s.payment_method, 'cash');
  IF m NOT IN ('cash','bank','bkash','nagad','rocket','card','cheque','online') THEN
    RAISE EXCEPTION 'Unknown payment method %', m;
  END IF;
  SELECT s.paid + coalesce((SELECT sum(i.paid_amount) FROM public.installments i JOIN public.installment_plans p ON p.id = i.plan_id WHERE p.sale_id = _sale),0) INTO refund;
  UPDATE public.inventory_items SET status = 'in_stock', branch_id = s.branch_id WHERE id IN (SELECT item_id FROM public.sale_items WHERE sale_id = _sale);
  UPDATE public.sales SET status = 'returned', returned_at = now(), return_reason = _reason WHERE id = _sale;
  UPDATE public.installments SET cancelled = true WHERE plan_id IN (SELECT id FROM public.installment_plans WHERE sale_id = _sale) AND paid_amount < amount;
  UPDATE public.installment_plans SET status = 'cancelled' WHERE sale_id = _sale AND status = 'active';
  -- C2: unwind any partner-financing case linked to this sale (see header).
  FOR fc IN SELECT * FROM public.finance_cases WHERE sale_id = _sale FOR UPDATE LOOP
    IF fc.status = 'pending' THEN
      UPDATE public.finance_cases SET status = 'cancelled' WHERE id = fc.id;
    ELSIF fc.status = 'settled' THEN
      SELECT coalesce(sum(amount), 0) INTO v_received FROM public.finance_partner_ledger WHERE case_id = fc.id AND kind = 'received';
      IF v_received <= 0 THEN v_received := fc.amount; END IF;
      SELECT method INTO v_settle_method FROM public.finance_partner_ledger WHERE case_id = fc.id AND kind = 'received' ORDER BY created_at DESC LIMIT 1;
      v_rm := coalesce(nullif(trim(v_settle_method), ''), 'bank');
      IF v_rm NOT IN ('cash','bank','bkash','nagad','rocket','card','cheque','online') THEN
        v_rm := 'bank';
      END IF;
      UPDATE public.finance_cases SET status = 'reversed' WHERE id = fc.id;
      INSERT INTO public.finance_partner_ledger (partner_id, branch_id, kind, amount, method, note, case_id, created_by)
      VALUES (fc.partner_id, fc.branch_id, 'paid', v_received, v_rm,
              'Reversal of settlement ' || coalesce(fc.ref_no, '') || ' — sale ' || s.invoice_no || ' returned', fc.id, auth.uid());
      INSERT INTO public.transactions (branch_id, kind, category, amount, note, ref_id, method, created_by)
      VALUES (fc.branch_id, 'expense', 'finance_settlement_reversal', v_received,
              'Reversal of settlement ' || coalesce(fc.ref_no, '') || ' ' || fc.customer_name, fc.id, v_rm, auth.uid());
    END IF;
  END LOOP;
  IF refund > 0 THEN
    INSERT INTO public.transactions (branch_id, kind, category, amount, note, ref_id, method, created_by)
    VALUES (s.branch_id, 'expense', 'Sale refund', refund, _reason, _sale, m, auth.uid());
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details) VALUES (auth.uid(), 'return_sale', jsonb_build_object('sale', _sale, 'refund', refund, 'method', m, 'reason', _reason));
END $$;

CREATE OR REPLACE FUNCTION public.return_sale(_sale uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public.return_sale(_sale, _reason, NULL);
END $$;
REVOKE ALL ON FUNCTION public.return_sale(uuid, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.return_sale(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.return_sale(uuid, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.return_sale(uuid, text) TO authenticated;
