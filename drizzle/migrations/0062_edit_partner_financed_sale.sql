-- 0062 — edit a partner-financed (installment) sale, Super Admin only.
--
-- Until now a partner sale could only be corrected by delete_sale (full
-- cascade delete + re-enter, losing the invoice number) — there was no
-- edit. update_partner_financed_sale lets a Super Admin change the base
-- down payment, the down-payment discount and the partner of one
-- partner-financed sale, and updates every record that derives from
-- them in the same transaction:
--   sales.paid / total / discount / down_payment_discount / discount_reason
--   the single 'Down payment' transactions row (ref_id = sale)
--   finance_cases.partner_id / payer_name / ref_no / amount
-- The day book, receipt, dashboard and reports are computed from those
-- rows, so they follow automatically; counted cash is untouched.
--
-- Money model (user decision 2026-12-10, unchanged from 0030): the
-- down-payment discount is funded by Firoza, the partner receivable
-- does NOT change with the discount:
--   paid (actually received) = base down payment - discount
--   total                     = subtotal - discount
--   partner receivable        = subtotal - base down payment
-- The effective catalogue discount is recomputed exactly like create_sale
-- (0054): greatest(catalogue subtotal - total, 0), so the stored
-- sales.discount may exceed the typed down-payment discount when line
-- prices were edited below catalogue.
--
-- Guards: Super Admin only (server-side, not just the hidden button);
-- sale must be an installment sale, not returned; exactly one finance
-- case, still pending, with no partner-ledger rows; no surviving
-- installment plan and no collected kisti; the only cash-book entry for
-- the sale must be its single Down-payment income row. No stock, item or
-- date changes happen here.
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
BEGIN
  -- Super Admin only. This is the binding gate: the Edit button is hidden
  -- for everyone else, and the server refuses anyone without the role
  -- (dealer_admin and owner are NOT admitted).
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can edit a partner-financed sale';
  END IF;

  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF s.sale_type <> 'installment' THEN
    RAISE EXCEPTION 'Only installment sales can be edited with this function';
  END IF;
  IF s.status = 'returned' THEN
    RAISE EXCEPTION 'Returned sales cannot be edited';
  END IF;

  -- Exactly one pending finance case: this is a partner-financed sale.
  SELECT count(*) INTO v_case_count FROM public.finance_cases WHERE sale_id = _sale;
  IF v_case_count = 0 THEN
    RAISE EXCEPTION 'This sale has no finance case — only partner-financed sales can be edited here';
  END IF;
  IF v_case_count > 1 THEN
    RAISE EXCEPTION 'This sale has multiple finance cases — refusing to edit';
  END IF;
  SELECT * INTO fc FROM public.finance_cases WHERE sale_id = _sale FOR UPDATE;
  IF fc.status <> 'pending' THEN
    RAISE EXCEPTION 'Only pending finance cases can be edited — this case is already %', fc.status;
  END IF;
  IF EXISTS (SELECT 1 FROM public.finance_partner_ledger WHERE case_id = fc.id) THEN
    RAISE EXCEPTION 'This finance case already has partner ledger entries and cannot be edited';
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

  IF coalesce(_down_payment_discount, 0) > 0 OR v_total < v_cost THEN
    IF coalesce(trim(_discount_reason), '') = '' THEN
      RAISE EXCEPTION 'A reason is required for the down payment discount';
    END IF;
  END IF;
  IF coalesce(_down_payment_discount, 0) > round(_down_payment * v_max_discount_pct / 100, 2)
     AND NOT public.can_approve_branch(auth.uid(), s.branch_id) THEN
    RAISE EXCEPTION 'Down payment discount exceeds the branch limit of % and needs manager approval',
      v_max_discount_pct || '%';
  END IF;

  v_old_base_dp := s.paid + coalesce(s.down_payment_discount, 0);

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

  UPDATE public.finance_cases
  SET partner_id = _partner,
      payer_name = nullif(trim(_payer_name), ''),
      ref_no = nullif(trim(_ref), ''),
      amount = v_receivable
  WHERE id = fc.id;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'update_partner_financed_sale', jsonb_build_object(
    'sale', _sale,
    'subtotal', v_subtotal,
    'old', jsonb_build_object(
      'down_payment_before_discount', v_old_base_dp,
      'down_payment_discount', s.down_payment_discount,
      'paid', s.paid,
      'total', s.total,
      'partner_receivable', fc.amount,
      'partner', fc.partner_id
    ),
    'new', jsonb_build_object(
      'down_payment_before_discount', _down_payment,
      'down_payment_discount', coalesce(_down_payment_discount, 0),
      'paid', v_paid,
      'total', v_total,
      'partner_receivable', v_receivable,
      'partner', _partner
    ),
    'reason', nullif(trim(_discount_reason), '')
  ));

  RETURN _sale;
END;
$$;

REVOKE ALL ON FUNCTION public.update_partner_financed_sale(uuid, numeric, numeric, uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_partner_financed_sale(uuid, numeric, numeric, uuid, text, text, text) TO authenticated;

-- ----------------------------------------------------------------- guards
-- Fail loudly if the function did not land, instead of silently passing
-- while the edit feature has no server side.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'update_partner_financed_sale'
  ) THEN
    RAISE EXCEPTION '0062 NOT APPLIED: update_partner_financed_sale() is missing';
  END IF;
  RAISE NOTICE '0062 guard: update_partner_financed_sale() present';
END $$;
