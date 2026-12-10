-- 0074 — full-CRUD Phase 2: purchases (plan §4.6).
--
-- Until now a purchase had no edit at all — supplier, note and date
-- could not be corrected, and a single wrong supplier payment could
-- only be fixed by deleting the whole purchase (0045/0053) and
-- re-entering it. Three new RPCs, all Super Admin only (server gate
-- has_role(auth.uid(), 'super_admin') first, 0062 template), _reason
-- required, FOR UPDATE lock, single transaction, exactly one
-- audit_logs row via audit_crud_edit (0071) with old/new JSON of the
-- changed fields only:
--
--   update_purchase(_purchase, _supplier, _note, _day, _reason)
--     Supplier/note/date only. total/paid/returned NEVER change here
--     (they come from the lines/payments); line (IMEI) changes are
--     out of scope — the delete-item + re-buy path stays. _supplier
--     NULL keeps the stored supplier, and must exist when given.
--     _day (NULL = keep created_at) moves created_at to that Dhaka
--     day at noon, future dates rejected (0072 pattern). The
--     denormalised supplier NAME on inventory_items (written by
--     create_purchase, 0032) is deliberately NOT rewritten — it is
--     display-only history of who the phone was bought from.
--   update_purchase_payment(_payment, _amount, _method, _day, _reason)
--     The purchase_payments row + purchases.paid + the linked
--     transactions 'Purchase payment' row (ref_id = purchase) move
--     together. Cap: the new total paid must stay <= total - returned
--     (0032's pay_supplier formula, verbatim). The link to the
--     cash-book row is by (ref_id, kind, category, amount) with the
--     closest created_at to the payment's own — create_purchase and
--     pay_supplier always write exactly one such row per payment, at
--     the same instant, so the match is unique in practice; if no
--     row matches, the edit is refused rather than silently
--     desyncing the cash book (0073's stance). _day moves created_at
--     of BOTH rows to that Dhaka day at noon (plan §8 risk 2: the
--     money moves to another day in the day book, the drawer count
--     does not). Reversal rows (amount < 0, written by
--     return_purchase_item since 0075) are system-written and can
--     never be edited here.
--   delete_purchase_payment(_payment, _reason)
--     The payment row is hard-deleted (0045 pattern), purchases.paid
--     drops by its amount, and the linked transactions row is
--     removed with it. paid = 0 returns the purchase to unpaid.
--     Refused when the payment exceeds what is paid (which can only
--     happen on pre-0075 data, where a return refunded money without
--     a reversing payment row — see 0075/L-7) and for reversal rows.
--
-- User decisions (2026-12-10, settled): Super Admin only for every
-- new CRUD RPC; settled/paid records may be edited/deleted; every
-- edit/delete writes a full old→new audit_logs row.

-- --------------------------------------------------- update_purchase
CREATE OR REPLACE FUNCTION public.update_purchase(
  _purchase uuid, _supplier uuid, _note text, _day date, _reason text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  p public.purchases;
  v_new_supplier uuid;
  v_new_note text;
  v_new_created_at timestamptz;
  v_today date;
  v_old jsonb;
  v_new jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can edit a purchase';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to edit a purchase';
  END IF;

  SELECT * INTO p FROM public.purchases WHERE id = _purchase FOR UPDATE;
  IF p.id IS NULL THEN RAISE EXCEPTION 'Purchase not found'; END IF;

  v_new_supplier := coalesce(_supplier, p.supplier_id);
  IF _supplier IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.suppliers WHERE id = _supplier
  ) THEN
    RAISE EXCEPTION 'Supplier not found';
  END IF;
  v_new_note := CASE WHEN _note IS NULL THEN p.note ELSE nullif(trim(_note), '') END;

  v_new_created_at := p.created_at;
  IF _day IS NOT NULL THEN
    v_today := (now() AT TIME ZONE 'Asia/Dhaka')::date;
    IF _day > v_today THEN
      RAISE EXCEPTION 'Purchase date cannot be in the future';
    END IF;
    -- Noon on the Dhaka day, so the row lands on that day no matter
    -- which timezone reads it (0029's day boundary is the Dhaka date).
    v_new_created_at := ((_day::timestamp + time '12:00') AT TIME ZONE 'Asia/Dhaka');
  END IF;

  v_old := jsonb_build_object(
    'supplier_id', p.supplier_id, 'note', p.note,
    'day', (p.created_at AT TIME ZONE 'Asia/Dhaka')::date,
    'created_at', p.created_at
  );
  v_new := jsonb_build_object(
    'supplier_id', v_new_supplier, 'note', v_new_note,
    'day', (v_new_created_at AT TIME ZONE 'Asia/Dhaka')::date,
    'created_at', v_new_created_at
  );

  -- total/paid/returned are deliberately untouched: they are derived
  -- from the purchase lines and the payments, never typed here.
  UPDATE public.purchases
     SET supplier_id = v_new_supplier, note = v_new_note,
         created_at = v_new_created_at
   WHERE id = _purchase;

  PERFORM public.audit_crud_edit('update_purchase', _purchase, v_old, v_new, _reason);

  RETURN _purchase;
END;
$$;

REVOKE ALL ON FUNCTION public.update_purchase(uuid, uuid, text, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_purchase(uuid, uuid, text, date, text) TO authenticated;

-- ------------------------------------------- update_purchase_payment
CREATE OR REPLACE FUNCTION public.update_purchase_payment(
  _payment uuid, _amount numeric, _method text, _day date, _reason text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  pay public.purchase_payments;
  p public.purchases;
  tx public.transactions;
  m text;
  v_new_created_at timestamptz;
  v_new_paid numeric;
  v_today date;
  v_old jsonb;
  v_new jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can edit a supplier payment';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to edit a supplier payment';
  END IF;

  SELECT * INTO pay FROM public.purchase_payments WHERE id = _payment FOR UPDATE;
  IF pay.id IS NULL THEN RAISE EXCEPTION 'Supplier payment not found'; END IF;
  -- Reversal rows (amount < 0) are written by return_purchase_item
  -- (0075, L-7) to keep the payments sum equal to purchases.paid;
  -- they are system bookkeeping, never edited by hand.
  IF pay.amount < 0 THEN
    RAISE EXCEPTION 'Supplier refund entries cannot be edited here';
  END IF;

  SELECT * INTO p FROM public.purchases WHERE id = pay.purchase_id FOR UPDATE;
  IF p.id IS NULL THEN RAISE EXCEPTION 'Purchase not found'; END IF;

  IF _amount IS NULL OR _amount <= 0 THEN
    RAISE EXCEPTION 'Amount must be greater than zero';
  END IF;
  m := coalesce(nullif(trim(_method), ''), pay.method);
  IF m NOT IN ('cash','bank','bkash','nagad','rocket','card','cheque','online') THEN
    RAISE EXCEPTION 'Unknown payment method %', m;
  END IF;
  -- 0032's pay_supplier cap, verbatim: the new total paid must not
  -- pass what the supplier is still owed after returns.
  v_new_paid := p.paid - pay.amount + _amount;
  IF v_new_paid > p.total - p.returned THEN
    RAISE EXCEPTION 'Amount exceeds supplier due';
  END IF;

  v_new_created_at := pay.created_at;
  IF _day IS NOT NULL THEN
    v_today := (now() AT TIME ZONE 'Asia/Dhaka')::date;
    IF _day > v_today THEN
      RAISE EXCEPTION 'Payment date cannot be in the future';
    END IF;
    v_new_created_at := ((_day::timestamp + time '12:00') AT TIME ZONE 'Asia/Dhaka');
  END IF;

  -- The cash-book row this payment wrote (create_purchase / pay_supplier,
  -- 0032): one per payment, same instant, same amount. Match by amount
  -- with the closest created_at; refuse when none matches rather than
  -- leaving the payment and the cash book apart (0073's stance).
  SELECT * INTO tx FROM public.transactions
   WHERE ref_id = p.id AND kind = 'expense' AND category = 'Purchase payment'
     AND amount = pay.amount
   ORDER BY abs(extract(epoch FROM (created_at - pay.created_at))), created_at, id
   LIMIT 1 FOR UPDATE;
  IF tx.id IS NULL THEN
    RAISE EXCEPTION 'Purchase payment has no cash-book entry — refusing to edit';
  END IF;

  v_old := jsonb_build_object(
    'purchase', p.id, 'amount', pay.amount, 'method', pay.method,
    'day', (pay.created_at AT TIME ZONE 'Asia/Dhaka')::date,
    'created_at', pay.created_at, 'paid', p.paid
  );
  v_new := jsonb_build_object(
    'purchase', p.id, 'amount', _amount, 'method', m,
    'day', (v_new_created_at AT TIME ZONE 'Asia/Dhaka')::date,
    'created_at', v_new_created_at, 'paid', v_new_paid
  );

  UPDATE public.purchase_payments
     SET amount = _amount, method = m, created_at = v_new_created_at
   WHERE id = _payment;

  UPDATE public.purchases SET paid = v_new_paid WHERE id = p.id;

  UPDATE public.transactions
     SET amount = _amount, method = m, created_at = v_new_created_at
   WHERE id = tx.id;

  PERFORM public.audit_crud_edit('update_purchase_payment', _payment, v_old, v_new, _reason);

  RETURN _payment;
END;
$$;

REVOKE ALL ON FUNCTION public.update_purchase_payment(uuid, numeric, text, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_purchase_payment(uuid, numeric, text, date, text) TO authenticated;

-- ------------------------------------------- delete_purchase_payment
CREATE OR REPLACE FUNCTION public.delete_purchase_payment(
  _payment uuid, _reason text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  pay public.purchase_payments;
  p public.purchases;
  tx public.transactions;
  v_new_paid numeric;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete a supplier payment';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to delete a supplier payment';
  END IF;

  SELECT * INTO pay FROM public.purchase_payments WHERE id = _payment FOR UPDATE;
  IF pay.id IS NULL THEN RAISE EXCEPTION 'Supplier payment not found'; END IF;
  IF pay.amount < 0 THEN
    RAISE EXCEPTION 'Supplier refund entries cannot be deleted here';
  END IF;

  SELECT * INTO p FROM public.purchases WHERE id = pay.purchase_id FOR UPDATE;
  IF p.id IS NULL THEN RAISE EXCEPTION 'Purchase not found'; END IF;

  v_new_paid := p.paid - pay.amount;
  IF v_new_paid < 0 THEN
    RAISE EXCEPTION 'Payment exceeds the amount paid on this purchase';
  END IF;

  -- Same cash-book match as update_purchase_payment (see above).
  SELECT * INTO tx FROM public.transactions
   WHERE ref_id = p.id AND kind = 'expense' AND category = 'Purchase payment'
     AND amount = pay.amount
   ORDER BY abs(extract(epoch FROM (created_at - pay.created_at))), created_at, id
   LIMIT 1 FOR UPDATE;
  IF tx.id IS NULL THEN
    RAISE EXCEPTION 'Purchase payment has no cash-book entry — refusing to delete';
  END IF;

  DELETE FROM public.transactions WHERE id = tx.id;
  DELETE FROM public.purchase_payments WHERE id = _payment;
  UPDATE public.purchases SET paid = v_new_paid WHERE id = p.id;

  PERFORM public.audit_crud_edit('delete_purchase_payment', _payment,
    jsonb_build_object(
      'purchase', p.id, 'branch', p.branch_id, 'amount', pay.amount,
      'method', pay.method,
      'day', (pay.created_at AT TIME ZONE 'Asia/Dhaka')::date,
      'created_at', pay.created_at, 'paid', p.paid, 'paid_after', v_new_paid
    ),
    NULL, _reason);
END;
$$;

REVOKE ALL ON FUNCTION public.delete_purchase_payment(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_purchase_payment(uuid, text) TO authenticated;

-- ----------------------------------------------------------------- guards
-- Fail loudly if any of the three functions did not land, instead of
-- silently passing while the purchase edit has no server side.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'update_purchase'
  ) THEN
    RAISE EXCEPTION '0074 NOT APPLIED: update_purchase() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'update_purchase_payment'
  ) THEN
    RAISE EXCEPTION '0074 NOT APPLIED: update_purchase_payment() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_purchase_payment'
  ) THEN
    RAISE EXCEPTION '0074 NOT APPLIED: delete_purchase_payment() is missing';
  END IF;
  RAISE NOTICE '0074 guard: update_purchase() + update/delete_purchase_payment() present';
END $$;
