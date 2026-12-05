-- 0047 — H-2 + H-3: return_sale no longer writes phantom partner refunds
--
-- This migration redefines return_sale ONCE (one new overload; the old
-- 2-arg and 3-arg overloads keep their exact signatures and delegate to
-- it). It fixes two audit findings together because they live in the same
-- settled-case block of 0040 and compose: whether a `paid` leg is written
-- at all, and if so by which method and on whose say-so.
--
-- H-2 — REMOVE THE ZERO-SETTLEMENT FALLBACK (audit §8 H-2).
--   0040 did:
--     SELECT coalesce(sum(amount), 0) INTO v_received ... kind = 'received';
--     IF v_received <= 0 THEN v_received := fc.amount; END IF;
--   That fallback is deleted here. The old 0017/0029 settle_finance settled
--   a case with _received = 0 (commission = the full case amount, no money
--   rows at all — see 0029:239-260, `IF _received > 0 THEN` guards both
--   inserts). Such a legacy case has NO 'received' ledger rows, so
--   v_received = 0 means the partner never paid anything; reversing the
--   full case amount would record money as refunded that never arrived
--   (Honor scale: 129,997) and understate the cash book by that amount.
--   New rule: the `paid` leg (finance_partner_ledger row + matching
--   transactions 'finance_settlement_reversal' expense row) is written
--   ONLY for the money actually received (v_received > 0). When
--   v_received = 0 the case is still marked 'reversed' and the customer
--   refund is still paid exactly as before — only the two partner money
--   rows are skipped. The audit_logs row for the return records
--   partner_refund = 'none_zero_settlement' for that case, and the case
--   note is annotated so the missing leg is explainable on the Finance
--   page (see "pending refund" below).
--
-- H-3 — PARTNER-REFUND CONFIRMATION (audit §8 H-3).
--   0040 wrote the settled-case `paid` leg UNCONDITIONALLY at return
--   time, in the settlement's method, with no input for whether the money
--   had actually been sent back to the partner. The shop could record the
--   whole lump sum as paid back while still holding it, and a
--   bank-settled / cash-refunded return put the wrong method (and drawer)
--   in the cash book. 0040's own header flagged this as needing the
--   user's confirmation before push.
--   New rule: the `paid` leg is written ONLY when the caller confirms the
--   partner refund actually happened, via the new parameters (below).
--   If not confirmed: the case is still marked 'reversed', the customer
--   refund is still paid as before, but NO `paid` leg rows are written —
--   and the pending refund stays findable:
--     * the return_sale audit_logs row gains a 'finance_cases' array, one
--       entry per case, with partner_refund = 'paid' | 'pending' |
--       'none_zero_settlement', partner_refund_amount and (when paid) the
--       method used. audit_logs details are shown and searchable on the
--       Audit page (src/routes/_authenticated/audit.tsx).
--     * the case's own `note` column (shown/edited on the Finance page)
--       is appended with a "Partner refund PENDING: <amount> ..." marker
--       (or a "no settlement money was received" marker for the H-2 zero
--       case), so the Finance list itself shows the case still owes the
--       partner that money back. No new table and no new status value are
--       introduced: the case stays 'reversed' (H-4's partnerBalance fix,
--       separate worker, must not need a new status), and the note is only
--       appended, never overwritten.
--   There is deliberately NO new RPC here for recording the partner
--   refund later: partner_payment (0030) always raises, and inventing a
--   second money-writing RPC is a separate design decision (it must write
--   ledger + cash book together per the repo rule). Until one exists, a
--   pending refund is settled outside this function and the audit/note
--   trail is what lets staff find it. The UI must surface the pending
--   amount (see "what the UI must pass" below) rather than hide it.
--   The method used for the `paid` leg, when confirmed, is the
--   caller-supplied _partner_refund_method — NOT silently the
--   settlement's method. If the caller passes no method (NULL/blank),
--   it falls back per case to the settlement ledger method, then 'bank'
--   (the 0040 behaviour), so a confirmed return with no method still
--   works. A supplied method is validated against the 8-method list
--   enforced by transactions_method_check (0023) and an unknown method
--   raises — validation happens even when unconfirmed, so a bad method
--   fails fast instead of being recorded and silently ignored.
--
-- NEW SIGNATURES (exact SQL):
--   return_sale(_sale uuid, _reason text, _method text,
--               _partner_refund_confirmed boolean,
--               _partner_refund_method text) RETURNS void
--       — the core. NO DEFAULTS on the new parameters, deliberately:
--       Postgres resolves a 3-arg call as AMBIGUOUS ("function is not
--       unique") when a 5-arg overload carries defaults, which would break
--       every existing 3-arg caller (sales.tsx doReturn, delete_sale).
--       Verified empirically on the stub cluster before writing this
--       file. The defaults therefore live in the delegating wrapper:
--   return_sale(_sale uuid, _reason text, _method text) RETURNS void
--       — unchanged signature; now delegates as
--       return_sale(_sale, _reason, _method, false, NULL), i.e. old
--       3-arg callers get partner_refund_confirmed = false and no
--       partner method, so they NEVER write a `paid` leg. That is the
--       safe default: no money movement is recorded on the strength of
--       a call that never said the refund happened.
--   return_sale(_sale uuid, _reason text) RETURNS void
--       — unchanged signature; delegates to the 3-arg overload as before
--       (which now delegates onward with confirmed = false).
--   All three overloads are REVOKE/GRANTed exactly like 0040 does.
--
-- WHAT delete_sale (0045) DOES — UNCHANGED, NO EDIT TO 0045.
--   delete_sale calls return_sale(_sale, _reason, NULL) — the 3-arg
--   overload — so after this migration its internal return runs with
--   _partner_refund_confirmed = false: a settled case is marked
--   'reversed' and NO partner `paid` leg is written. That is the intended
--   default for a delete: delete_sale is a cleanup / test-data path
--   (0045's own docs) and must not record money movement, and it deletes
--   the case's ledger + cash-book rows itself right after the return, so
--   a `paid` leg written there would be deleted in the same transaction
--   anyway. The end state is identical to before (sale gone, case gone,
--   no ledger / cash-book rows left for either) with fewer transient
--   writes and no phantom refund ever recorded. delete_sale's own guard
--   still works: it accepts 'reversed' cases, and a case settled after
--   the return is still refused as 'settled'.
--
-- WHAT THE UI (W3, separate worker) MUST PASS:
--   The return flow in sales.tsx must call the 5-arg overload and pass:
--     _partner_refund_confirmed boolean — true ONLY when the user has
--       confirmed the partner money was actually sent back (a checkbox /
--       explicit step in the return dialog, default OFF / unchecked).
--       false (or the 3-arg call) means "refund not confirmed": the
--       return still completes and the customer refund is still paid,
--       but no partner `paid` leg is written and the case shows as
--       PENDING on the Finance page.
--     _partner_refund_method text — the method the refund was actually
--       sent by (one of cash/bank/bkash/nagad/rocket/card/cheque/online).
--       Only used when _partner_refund_confirmed is true; may be NULL /
--       blank, in which case the settlement method, then 'bank', is used.
--       Pass NULL (not the customer-refund method) when the user did not
--       pick one — the customer-refund _method and the partner-refund
--       method are independent and must not be copied across.
--   The UI must ALSO surface the pending state afterwards: a settled-case
--   return without confirmation leaves a "Partner refund PENDING"
--   amount on the Finance page (case note) — the return dialog should
--   tell the user that amount is still owed back to the partner.
--   The generated Supabase types (src/integrations/supabase/types.ts)
--   need the new 5-arg overload added; the 3-arg entry stays valid.
--
-- UNCHANGED: customer refund maths (refund = s.paid + SUM(kisti
-- paid_amount)), pending cases still cancelled, already-cancelled /
-- already-reversed cases untouched, the 'already returned' guard, the
-- branch-manager permission check, restock + plan cancellation, and the
-- single-transaction atomicity — a failure anywhere rolls the whole
-- return back. 0029 / 0040 are NOT edited; this file only redefines
-- return_sale.
--
-- NOTE on re-apply: CREATE OR REPLACE cannot change a function's
-- argument list, so the new 5-arg overload is a plain CREATE (new
-- function) and the old overloads are redefined with identical
-- signatures delegating to it. Re-applying this file is idempotent.

-- Core: 5-arg return_sale (no defaults — see header).
CREATE OR REPLACE FUNCTION public.return_sale(_sale uuid, _reason text, _method text, _partner_refund_confirmed boolean, _partner_refund_method text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE s public.sales; refund numeric; m text;
  fc public.finance_cases; v_received numeric; v_settle_method text; v_rm text;
  v_supplied_method text; v_cases jsonb := '[]'::jsonb; v_case jsonb; v_marker text;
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
  -- H-3: a supplied partner-refund method is validated up front even when
  -- unconfirmed, so garbage fails fast instead of being recorded and ignored.
  v_supplied_method := nullif(trim(_partner_refund_method), '');
  IF v_supplied_method IS NOT NULL AND v_supplied_method NOT IN ('cash','bank','bkash','nagad','rocket','card','cheque','online') THEN
    RAISE EXCEPTION 'Unknown partner refund method %', v_supplied_method;
  END IF;
  SELECT s.paid + coalesce((SELECT sum(i.paid_amount) FROM public.installments i JOIN public.installment_plans p ON p.id = i.plan_id WHERE p.sale_id = _sale),0) INTO refund;
  UPDATE public.inventory_items SET status = 'in_stock', branch_id = s.branch_id WHERE id IN (SELECT item_id FROM public.sale_items WHERE sale_id = _sale);
  UPDATE public.sales SET status = 'returned', returned_at = now(), return_reason = _reason WHERE id = _sale;
  UPDATE public.installments SET cancelled = true WHERE plan_id IN (SELECT id FROM public.installment_plans WHERE sale_id = _sale) AND paid_amount < amount;
  UPDATE public.installment_plans SET status = 'cancelled' WHERE sale_id = _sale AND status = 'active';
  -- Finance unwind (H-2 + H-3): pending -> cancelled; settled -> 'reversed'
  -- with the `paid` leg written ONLY when money was actually received
  -- (v_received > 0) AND the caller confirmed the refund was sent.
  FOR fc IN SELECT * FROM public.finance_cases WHERE sale_id = _sale FOR UPDATE LOOP
    IF fc.status = 'pending' THEN
      UPDATE public.finance_cases SET status = 'cancelled' WHERE id = fc.id;
      v_cases := v_cases || jsonb_build_object('case', fc.id, 'was', 'pending', 'now', 'cancelled', 'partner_refund', 'not_applicable');
    ELSIF fc.status = 'settled' THEN
      SELECT coalesce(sum(amount), 0) INTO v_received FROM public.finance_partner_ledger WHERE case_id = fc.id AND kind = 'received';
      SELECT method INTO v_settle_method FROM public.finance_partner_ledger WHERE case_id = fc.id AND kind = 'received' ORDER BY created_at DESC LIMIT 1;
      -- H-3 method: caller-supplied first, else the settlement's method,
      -- else 'bank' (0040 behaviour). A legacy settlement method outside
      -- the 8-method list falls back to 'bank', as 0040 did.
      IF coalesce(_partner_refund_confirmed, false) AND v_supplied_method IS NOT NULL THEN
        v_rm := v_supplied_method;
      ELSE
        v_rm := coalesce(nullif(trim(v_settle_method), ''), 'bank');
      END IF;
      IF v_rm NOT IN ('cash','bank','bkash','nagad','rocket','card','cheque','online') THEN
        v_rm := 'bank';
      END IF;
      UPDATE public.finance_cases SET status = 'reversed' WHERE id = fc.id;
      IF v_received > 0 AND coalesce(_partner_refund_confirmed, false) THEN
        INSERT INTO public.finance_partner_ledger (partner_id, branch_id, kind, amount, method, note, case_id, created_by)
        VALUES (fc.partner_id, fc.branch_id, 'paid', v_received, v_rm,
                'Reversal of settlement ' || coalesce(fc.ref_no, '') || ' — sale ' || s.invoice_no || ' returned', fc.id, auth.uid());
        INSERT INTO public.transactions (branch_id, kind, category, amount, note, ref_id, method, created_by)
        VALUES (fc.branch_id, 'expense', 'finance_settlement_reversal', v_received,
                'Reversal of settlement ' || coalesce(fc.ref_no, '') || ' ' || fc.customer_name, fc.id, v_rm, auth.uid());
        v_case := jsonb_build_object('case', fc.id, 'was', 'settled', 'now', 'reversed',
          'partner_refund', 'paid', 'partner_refund_amount', v_received, 'partner_refund_method', v_rm);
      ELSIF v_received > 0 THEN
        -- H-3 unconfirmed: no money rows. Record the pending refund in
        -- the case note (visible on the Finance page) and in audit.
        v_marker := 'Partner refund PENDING: ' || v_received::text || ' — sale ' || s.invoice_no || ' returned, money NOT yet returned to partner (no cash-book row written)';
        UPDATE public.finance_cases SET note = CASE WHEN coalesce(trim(note), '') = '' THEN v_marker ELSE note || ' | ' || v_marker END WHERE id = fc.id;
        v_case := jsonb_build_object('case', fc.id, 'was', 'settled', 'now', 'reversed',
          'partner_refund', 'pending', 'partner_refund_amount', v_received, 'partner_refund_method', v_rm,
          'partner_refund_method_supplied', v_supplied_method);
      ELSE
        -- H-2 zero settlement: nothing was ever received, so nothing is
        -- owed back. No money rows; annotate so the missing leg is clear.
        v_marker := 'Partner refund: none — no settlement money was received (legacy zero settlement), sale ' || s.invoice_no || ' returned';
        UPDATE public.finance_cases SET note = CASE WHEN coalesce(trim(note), '') = '' THEN v_marker ELSE note || ' | ' || v_marker END WHERE id = fc.id;
        v_case := jsonb_build_object('case', fc.id, 'was', 'settled', 'now', 'reversed',
          'partner_refund', 'none_zero_settlement', 'partner_refund_amount', 0, 'partner_refund_method', NULL);
      END IF;
      v_cases := v_cases || v_case;
    END IF;
  END LOOP;
  IF refund > 0 THEN
    INSERT INTO public.transactions (branch_id, kind, category, amount, note, ref_id, method, created_by)
    VALUES (s.branch_id, 'expense', 'Sale refund', refund, _reason, _sale, m, auth.uid());
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details) VALUES (auth.uid(), 'return_sale', jsonb_build_object('sale', _sale, 'refund', refund, 'method', m, 'reason', _reason,
    'partner_refund_confirmed', coalesce(_partner_refund_confirmed, false), 'partner_refund_method', v_supplied_method, 'finance_cases', v_cases));
END $$;

-- Old 3-arg overload: same signature as 0040; delegates with the safe
-- defaults — partner refund NOT confirmed, no partner method — so old
-- callers (sales.tsx doReturn, delete_sale) never write a `paid` leg.
CREATE OR REPLACE FUNCTION public.return_sale(_sale uuid, _reason text, _method text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public.return_sale(_sale, _reason, _method, false, NULL);
END $$;

-- Old 2-arg overload: unchanged, delegates to the 3-arg overload.
CREATE OR REPLACE FUNCTION public.return_sale(_sale uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public.return_sale(_sale, _reason, NULL);
END $$;

REVOKE ALL ON FUNCTION public.return_sale(uuid, text, text, boolean, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.return_sale(uuid, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.return_sale(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.return_sale(uuid, text, text, boolean, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.return_sale(uuid, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.return_sale(uuid, text) TO authenticated;
