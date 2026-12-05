-- 0053 — M-4: a paid sale / purchase can no longer be deleted silently
--
-- M-4 (audit §9): delete_sale / delete_purchase (0045, M-5 guard added
-- 0050) delete the transactions rows (sale income/refund, purchase
-- payment/refund) and delete_sale also the finance ledger rows, with NO
-- guard on money already paid — a fully paid purchase (e.g. ৳4,14,000)
-- could be deleted leaving only one audit_logs row. The audit's fix:
-- refuse when paid > 0 unless an explicit force_paid acknowledgement
-- is given (with the amount logged). That is the whole scope of this
-- file — no other delete rule changes.
--
-- NEW RULE (both functions):
--   paid > 0 and _force_paid is not true  →  RAISE naming the paid
--   amount (message contains "already paid" and "৳<amount>", greppable
--   by the UI force dialog in sales.tsx / purchases.tsx).
--   _force_paid true  →  the existing delete logic runs unchanged, and
--   the audit_logs row records 'paid' (already there) AND
--   'force_paid': true, so the forced deletion is traceable.
--
-- CHECK ORDER (decided, and the reason it is this way):
--   1. not found, 2. permission, 3. blank reason — force does NOT
--      bypass the reason check (a forced delete still needs a reason).
--   4. M-5 recorded-day guard (0050) — force_paid does NOT bypass it:
--      a cash delete on a day whose day book is already recorded stays
--      refused even with force. The day guard runs first so a
--      double-blocked delete reports the day-book problem, which has
--      no self-service unblock, before the paid problem, which does.
--   5. M-4 paid guard (this file) — the ONLY check force_paid bypasses.
--   6. the rest of the 0045/0050 logic, byte-for-byte unchanged.
-- Both guards run BEFORE return_sale (sale) / before any unlinking
-- (purchase), i.e. before any mutation, so a refused delete has no
-- side effects. return_sale does not change sales.paid (0047 reads it
-- only to compute the refund), so checking paid before the return
-- names the amount the user actually paid/collected.
--
-- SIGNATURE SHAPE (the 0047 overload-ambiguity lesson): the old
-- 2-arg overload is DROPPED and replaced by ONE 3-arg function whose
-- 3rd parameter has DEFAULT false. Existing 2-arg callers (sales.tsx,
-- purchases.tsx, any SQL caller) keep working — Postgres fills the
-- default — and there is no second overload for a call to be
-- ambiguous with. Re-apply is safe: on a second run the DROP of the
-- 2-arg signature is a no-op (it no longer exists) and CREATE OR
-- REPLACE replaces the 3-arg function. The GRANTs are re-issued
-- because DROP removes the old function's ACLs.
--
-- CALLER MAP (grep over src/ + all migrations; latest definition wins):
--   * sales.tsx deleteSale — 2-arg rpc call, unchanged here (the UI
--     force dialog in the same file retries with _force_paid: true).
--   * purchases.tsx deletePurchase — same.
--   * No other caller: no RPC, no offline-replay path, no test calls
--     delete_sale / delete_purchase. delete_product and
--     delete_inventory_item are untouched (their paid guard already
--     lives in _detach_inventory_item_purchase: it refuses when the
--     owning purchase has paid > 0).
--   * The M-5 helper _refuse_if_cash_day_recorded (0050) is reused
--     unchanged.
--
-- The 0030 quoting bug is NOT touched here (separate round).

-- ---------------------------------------------------------------------------
-- M-4 — delete_sale (0050 body, plus the paid guard).
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.delete_sale(uuid, text);

CREATE OR REPLACE FUNCTION public.delete_sale(_sale uuid, _reason text, _force_paid boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  s public.sales;
  fc public.finance_cases;
  v_refs uuid[];
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF NOT public.can_write_hq(auth.uid()) AND NOT public.can_approve_branch(auth.uid(), s.branch_id) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN RAISE EXCEPTION 'Reason is required'; END IF;

  -- M-5: refuse when a cash row this delete would remove is on a day
  -- whose day book is already recorded (see the file header). Runs
  -- before the M-4 guard and is NOT bypassed by _force_paid.
  SELECT array_agg(x) INTO v_refs FROM (
    SELECT _sale AS x
    UNION SELECT id FROM public.installment_plans WHERE sale_id = _sale
    UNION SELECT id FROM public.finance_cases WHERE sale_id = _sale
  ) s;
  PERFORM public._refuse_if_cash_day_recorded(s.branch_id, v_refs);

  -- M-4: refuse a paid sale unless the caller explicitly confirms the
  -- paid money will be removed. The amount is named so the UI (and any
  -- other caller) can show it; the audit row below logs it together
  -- with the force flag when the delete does go ahead.
  IF s.paid > 0 AND NOT coalesce(_force_paid, false) THEN
    RAISE EXCEPTION 'Cannot delete sale % with ৳% already paid — confirm force delete to remove the paid money', s.invoice_no, s.paid;
  END IF;

  IF s.status <> 'returned' THEN
    PERFORM public.return_sale(_sale, _reason, NULL);
    SELECT * INTO s FROM public.sales WHERE id = _sale;
  END IF;

  -- A live service record depends on the sale; there is no delete path for
  -- service cases, so the admin resolves those first.
  IF EXISTS (SELECT 1 FROM public.service_cases WHERE sale_id = _sale) THEN
    RAISE EXCEPTION 'Sale has a service case — resolve the service case first';
  END IF;

  -- Finance cases: only the rows the verified writers create may go (see
  -- the header). A 'settled' case refuses: return_sale turns a settled case
  -- 'reversed' and writes the money back, so a settled case here means the
  -- money was never unwound (e.g. settled after the return).
  FOR fc IN SELECT * FROM public.finance_cases WHERE sale_id = _sale FOR UPDATE LOOP
    IF fc.status NOT IN ('pending', 'cancelled', 'reversed') THEN
      RAISE EXCEPTION 'Finance case % is % — only pending, cancelled or reversed cases can be deleted with the sale', fc.id, fc.status;
    END IF;
    IF EXISTS (SELECT 1 FROM public.finance_partner_ledger
                WHERE case_id = fc.id AND kind NOT IN ('received', 'paid')) THEN
      RAISE EXCEPTION 'Finance case % has an unexpected ledger kind — refusing to delete', fc.id;
    END IF;
    IF EXISTS (SELECT 1 FROM public.transactions
                WHERE ref_id = fc.id
                  AND NOT ((kind = 'income' AND category = 'finance_settlement')
                        OR (kind = 'expense' AND category = 'finance_settlement_reversal'))) THEN
      RAISE EXCEPTION 'Finance case % has an unexpected cash-book entry — refusing to delete', fc.id;
    END IF;
    DELETE FROM public.finance_partner_ledger WHERE case_id = fc.id;
    DELETE FROM public.transactions WHERE ref_id = fc.id;
    -- The case itself goes too: it exists only because of this sale, and a
    -- surviving 'reversed' case would keep counting as owed in
    -- PartnerAccounts once its ledger rows are gone (see the header).
    DELETE FROM public.finance_cases WHERE id = fc.id;
  END LOOP;

  -- Legacy installment collections (pre-0030) are keyed by plan id, not by
  -- sale id, so the sale-id delete below would orphan them as income. They
  -- are sale income too, and only the 'Installment' rows may go.
  IF EXISTS (SELECT 1 FROM public.transactions t
              WHERE t.ref_id IN (SELECT id FROM public.installment_plans WHERE sale_id = _sale)
                AND NOT (t.kind = 'income' AND t.category = 'Installment')) THEN
    RAISE EXCEPTION 'Sale has an unexpected installment cash-book entry — refusing to delete';
  END IF;
  DELETE FROM public.transactions
   WHERE ref_id IN (SELECT id FROM public.installment_plans WHERE sale_id = _sale);

  -- Sale income + refund (create_sale / return_sale). Anything else keyed
  -- by the sale id is refused, never deleted.
  IF EXISTS (SELECT 1 FROM public.transactions
              WHERE ref_id = _sale
                AND NOT ((kind = 'income' AND category IN ('Sales', 'Down payment'))
                      OR (kind = 'expense' AND category = 'Sale refund'))) THEN
    RAISE EXCEPTION 'Sale has an unexpected cash-book entry — refusing to delete';
  END IF;
  DELETE FROM public.transactions WHERE ref_id = _sale;

  -- Warranty rows are trigger-derived from sale_items (0036): one per sold
  -- item, so every sale has them and the sale delete would fail on their
  -- foreign key without this.
  DELETE FROM public.device_warranties WHERE sale_id = _sale;

  -- Cascades sale_items, installment_plans and (through them) installments.
  -- finance_cases.sale_id is SET NULL (0017): the case rows survive.
  DELETE FROM public.sales WHERE id = _sale;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'delete_sale', jsonb_build_object(
    'sale', _sale, 'invoice', s.invoice_no, 'branch', s.branch_id,
    'total', s.total, 'paid', s.paid, 'force_paid', coalesce(_force_paid, false),
    'reason', trim(_reason)));
END $$;

REVOKE ALL ON FUNCTION public.delete_sale(uuid, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_sale(uuid, text, boolean) TO authenticated;

-- ---------------------------------------------------------------------------
-- M-4 — delete_purchase (0050 body, plus the paid guard).
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.delete_purchase(uuid, text);

CREATE OR REPLACE FUNCTION public.delete_purchase(_purchase uuid, _reason text, _force_paid boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  p public.purchases;
  v_pi record;
  v_item_count int;
BEGIN
  SELECT * INTO p FROM public.purchases WHERE id = _purchase FOR UPDATE;
  IF p.id IS NULL THEN RAISE EXCEPTION 'Purchase not found'; END IF;
  IF NOT public.can_write_hq(auth.uid()) AND NOT public.can_approve_branch(auth.uid(), p.branch_id) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN RAISE EXCEPTION 'Reason is required'; END IF;

  -- M-5: refuse when a cash payment/refund row this delete would remove
  -- is on a day whose day book is already recorded (see the file header).
  -- Runs before the M-4 guard and is NOT bypassed by _force_paid.
  PERFORM public._refuse_if_cash_day_recorded(p.branch_id, ARRAY[_purchase]);

  -- M-4: refuse a paid purchase unless the caller explicitly confirms
  -- the paid money will be removed (same message shape as delete_sale).
  IF p.paid > 0 AND NOT coalesce(_force_paid, false) THEN
    RAISE EXCEPTION 'Cannot delete purchase % with ৳% already paid to the supplier — confirm force delete to remove the paid money', coalesce(p.supplier_invoice, p.id::text), p.paid;
  END IF;

  IF EXISTS (SELECT 1 FROM public.purchase_items pi
              JOIN public.inventory_items i ON i.id = pi.item_id
             WHERE pi.purchase_id = _purchase AND i.status IN ('sold', 'in_transit')) THEN
    RAISE EXCEPTION 'Purchase has sold or in-transit items — delete the sale or receive/cancel the transfer first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.purchase_items pi
              JOIN public.sale_items si ON si.item_id = pi.item_id
             WHERE pi.purchase_id = _purchase) THEN
    RAISE EXCEPTION 'Purchase has items on a sale — delete the sale first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.purchase_items pi
              JOIN public.transfer_items ti ON ti.item_id = pi.item_id
             WHERE pi.purchase_id = _purchase) THEN
    RAISE EXCEPTION 'Purchase has transferred items — receive or cancel the transfer first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.purchase_items pi
              JOIN public.device_warranties w ON w.item_id = pi.item_id
             WHERE pi.purchase_id = _purchase) THEN
    RAISE EXCEPTION 'Purchase has items with a warranty record — delete the sale first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.purchase_items pi
              JOIN public.service_cases sc ON sc.item_id = pi.item_id
             WHERE pi.purchase_id = _purchase) THEN
    RAISE EXCEPTION 'Purchase has items with a service case — resolve the service case first';
  END IF;

  SELECT count(*) INTO v_item_count FROM public.purchase_items WHERE purchase_id = _purchase;

  -- Unlink every line from its purchase-order receipt first: the receipt
  -- rows reference purchase_items with no cascade, and the rollback keeps
  -- the order's received counts true. The receipt headers go with the
  -- purchase (ON DELETE CASCADE, 0037) but are deleted explicitly here.
  FOR v_pi IN SELECT id FROM public.purchase_items WHERE purchase_id = _purchase LOOP
    PERFORM public._unlink_purchase_item_from_receipts(v_pi.id);
  END LOOP;
  DELETE FROM public.purchase_order_receipts WHERE purchase_id = _purchase;

  -- Purchase payment rows + supplier-refund rows only; anything else keyed
  -- by the purchase id is refused, never deleted.
  IF EXISTS (SELECT 1 FROM public.transactions
              WHERE ref_id = _purchase
                AND NOT ((kind = 'expense' AND category = 'Purchase payment')
                      OR (kind = 'income' AND category = 'Supplier refund'))) THEN
    RAISE EXCEPTION 'Purchase has an unexpected cash-book entry — refusing to delete';
  END IF;
  DELETE FROM public.transactions WHERE ref_id = _purchase;

  -- Cascades purchase_items + purchase_payments. The items themselves stay.
  DELETE FROM public.purchases WHERE id = _purchase;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'delete_purchase', jsonb_build_object(
    'purchase', _purchase, 'supplier', p.supplier_id, 'branch', p.branch_id,
    'total', p.total, 'paid', p.paid, 'returned', p.returned, 'items', v_item_count,
    'force_paid', coalesce(_force_paid, false), 'reason', trim(_reason)));
END $$;

REVOKE ALL ON FUNCTION public.delete_purchase(uuid, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_purchase(uuid, text, boolean) TO authenticated;
