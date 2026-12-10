-- 0079 — full-CRUD Phase 6: sale-return undo + service-case / purchase-order
-- delete (plan §4.5, §4.10, §6 Phase 6).
--
--   (a) delete_sale_return(_sale, _reason): undo a return_sale, restoring
--       the exact pre-return state. THE RISKIEST RPC — it reverses the
--       writes of the CURRENT return_sale (0054, L-6 warranty delete +
--       M-17 installent cancel + 0047 H-2/H-3 partner unwind), so every
--       step below is tied to a line of that body, not to the plan text:
--         * inventory_items in_stock -> sold, one item at a time: the
--           movement trigger (0025) writes the reversal row itself
--           ('sale', -1, ref sale), so NO manual inventory_movements
--           row is inserted — one would double-count. The movement
--           context carries the undo reason (the trigger consumes the
--           context on its first firing, hence one item per call).
--         * sales status returned -> completed, returned_at /
--           return_reason cleared. 'completed' is the live-sale value:
--           0004's CHECK allows only ('completed','returned') and
--           create_sale relies on the 'completed' default — the plan's
--           'sold' does not exist for sales. total/paid are NOT
--           touched: the return never
--           changed them (0054 updates only status/returned_at/
--           return_reason), so there is no total to restore — the
--           stored total already is the pre-return total. Plan §4.5's
--           "restore the sale total" does not apply to this code.
--         * device_warranties: the return DELETED the rows (L-6, 0054),
--           so the undo re-creates them with the trigger's own SELECT
--           (0036 record_device_warranty, ON CONFLICT DO NOTHING), then
--           re-links any service case whose warranty_id was nulled by
--           that delete (warranty_recorded = true, warranty_id NULL).
--         * installments: the return cancelled ALL of them (M-17,
--           0050 — no paid_amount filter), so the undo restores ALL of
--           them (cancelled = false). Plan §4.5's "paid_amount kisti
--           were not cancelled per M-17, do not touch them" is wrong
--           against the code: M-17 cancels even a fully paid kisti.
--           Only return_sale writes installments.cancelled, so the
--           cancelled set of this sale IS the return's set.
--         * installment_plans: cancelled -> active (the return only
--           cancelled status = 'active' plans; a 'completed' plan was
--           never touched and stays completed).
--         * finance_cases: driven by the return's own audit_logs row
--           (action 'return_sale', details.finance_cases, 0047+), one
--           entry per case: pending -> cancelled is restored to
--           pending, settled -> reversed to settled, and the note
--           marker the return appended (PENDING / none) is stripped.
--           A case whose status drifted since the return refuses. A
--           pre-0047 return has no finance_cases array: 'reversed' is
--           only ever written by return_sale, so those cases are
--           restored; 'cancelled' cases are LEFT (cancel_pending_
--           finance_case writes the same value, so the return cannot
--           be proven their cause) and recorded as left in the undo
--           audit row. No return audit row at all -> refuse.
--         * refund: the 'Sale refund' transactions row(s) are deleted.
--           NO finance_partner_ledger / finance_settlement_reversal
--           rows are deleted, ever: the return writes a `paid` leg
--           ONLY when the refund was confirmed (0047, H-3), and the
--           undo refuses exactly that case (below) — so an undo that
--           proceeds has no return-written leg to delete. Plan §4.5's
--           "the ledger/cash-book reversal rows are deleted" is
--           vacuous given the refusal; the two are mutually exclusive
--           by construction. (A `paid` leg from an EARLIER
--           reverse_finance_settlement un-settle is not the return's
--           and is never touched.)
--         * the return_sale audit row is LEFT intact — audit rows are
--           never deleted. The undo writes its own audit_crud_edit
--           row (0071) with old/new.
--       HARD REFUSAL (H-3): if the settlement money was already sent
--       back to the partner (partner_refund_confirmed = true), the
--       undo refuses. Checked two ways: the return audit row's
--       finance_cases entry (partner_refund = 'paid'), and the money
--       itself — a ledger `paid` row whose note carries the return's
--       '— sale <invoice> returned' suffix (0054's note; the
--       reverse_finance_settlement leg has no such suffix, so an
--       earlier un-settle cannot trip it).
--       EXTRA GUARDS the plan does not name: every sale item must
--       still be in_stock at the sale branch — a re-sold / transferred
--       / damaged item means the pre-return state no longer exists,
--       and the undo must not invent a double sale. A service case
--       does NOT block the undo: create_service_case cannot run on a
--       returned sale (lookup_device_warranty requires status sold
--       AND sale not returned, 0036), so any case on the sale predates
--       the return and the undo restores the state it was created in.
--   (b) delete_service_case(_case, _reason): hard delete of a service
--       case; service_case_events cascade (0036). This breaks 0045's
--       deadlock (delete_sale refuses while a service case exists, and
--       the case itself could not be deleted). The plan's "only `open`
--       status" has no such status in the code: the live statuses are
--       received/diagnosing/waiting_parts/repairing/ready/handed_over/
--       cancelled (0036). "Open" is mapped to the five active
--       statuses — exactly the partial-unique-index set
--       (service_cases_one_active_item_idx). handed_over (a completed
--       repair with a handover record) and cancelled (already dead)
--       are refused. The original sale is untouched — the link survives
--       via sale_items / the warranty-IMEI link.
--   (c) delete_purchase_order(_order, _reason): hard delete of a draft
--       PO; purchase_order_items cascade (0037). Draft ONLY. The plan
--       (§4.10) also allows 'cancelled', but a cancelled order may
--       already have receipts (cancel is allowed from approved /
--       partially_received, 0037), and deleting one would need the
--       receipt lines unlinked first — _unlink_purchase_item_from_
--       receipts (0045) unlinks purchase items, not orders. Draft-only
--       keeps the delete receipt-free by construction; the receipts
--       and received-qty checks below are belt-and-braces for
--       inconsistent data. A received PO is never deleted here.
--
-- All three RPCs: SECURITY DEFINER, has_role(auth.uid(),
-- 'super_admin') gate first, FOR UPDATE locks, _reason required,
-- single transaction, old->new audit_logs row via audit_crud_edit
-- (0071). For the two hard deletes _new is a tombstone
-- ({deleted: true, ...}) rather than 0072's NULL, so details.new is
-- present on every delete, as the Phase 6 audit scenario requires.
--
-- User decisions (2026-12-10, settled): Super Admin only for every
-- new CRUD RPC; settled/paid records may be edited/deleted; every
-- edit/delete writes a full old->new audit_logs row.

-- --------------------------------- internal helper (not callable)
-- Strip one return-note marker from a finance case note: the marker
-- the return appended, with its ' | ' separator, from either end or
-- the middle; a note that IS the marker becomes NULL (nothing was
-- there before). A marker that does not match exactly leaves the note
-- untouched (e.g. staff edited it afterwards) instead of corrupting it.
CREATE OR REPLACE FUNCTION public.strip_finance_return_marker(
  _note text, _marker text
) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = public AS $$
BEGIN
  IF _marker IS NULL OR _note IS NULL THEN RETURN _note; END IF;
  IF _note = _marker THEN RETURN NULL; END IF;
  IF right(_note, length(' | ' || _marker)) = ' | ' || _marker THEN
    RETURN left(_note, length(_note) - length(' | ' || _marker));
  END IF;
  IF left(_note, length(_marker || ' | ')) = _marker || ' | ' THEN
    RETURN substr(_note, length(_marker || ' | ') + 1);
  END IF;
  RETURN replace(_note, ' | ' || _marker, '');
END;
$$;

REVOKE ALL ON FUNCTION public.strip_finance_return_marker(text, text) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------- (a) delete_sale_return
CREATE OR REPLACE FUNCTION public.delete_sale_return(
  _sale uuid, _reason text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  s public.sales;
  v_ret_audit jsonb;
  v_cases jsonb;
  v_entry jsonb;
  v_case public.finance_cases;
  v_marker text;
  v_received numeric;
  v_items_total int;
  v_items_ok int;
  v_refund_amount numeric;
  v_refund_deleted int;
  v_warranties int;
  v_items_restored int;
  v_cases_restored jsonb := '[]'::jsonb;
  v_cases_left jsonb := '[]'::jsonb;
  v_old jsonb;
  v_new jsonb;
  v_item record;
BEGIN
  -- Super Admin only. This is the binding gate: the Undo button is
  -- hidden for everyone else, and the server refuses anyone without
  -- the role (dealer_admin and owner are NOT admitted).
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can undo a sale return';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to undo a sale return';
  END IF;

  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF s.status <> 'returned' THEN
    RAISE EXCEPTION 'Only a returned sale can be un-returned — this sale is %', s.status;
  END IF;

  -- Every item must still be the return's restock: in_stock at the
  -- sale branch. A re-sold / transferred / damaged item means the
  -- pre-return state no longer exists.
  SELECT count(*) INTO v_items_total FROM public.sale_items WHERE sale_id = _sale;
  SELECT count(*) INTO v_items_ok
    FROM public.sale_items si
    JOIN public.inventory_items i ON i.id = si.item_id
   WHERE si.sale_id = _sale AND i.status = 'in_stock' AND i.branch_id = s.branch_id;
  IF v_items_total = 0 THEN
    RAISE EXCEPTION 'Sale % has no items — refusing to undo the return', s.invoice_no;
  END IF;
  IF v_items_ok <> v_items_total THEN
    RAISE EXCEPTION 'An item of sale % is no longer in stock at this branch — it was re-sold or moved after the return, so the return cannot be undone', s.invoice_no;
  END IF;

  -- The return's own audit row is the record of what it changed.
  SELECT details INTO v_ret_audit FROM public.audit_logs
   WHERE action = 'return_sale' AND details ->> 'sale' = _sale::text
   ORDER BY created_at DESC, id DESC LIMIT 1;
  IF v_ret_audit IS NULL THEN
    RAISE EXCEPTION 'No return record found for sale % — the return cannot be undone without its audit trail', s.invoice_no;
  END IF;
  v_cases := v_ret_audit -> 'finance_cases';

  -- HARD REFUSAL (H-3): the settlement money was already sent back to
  -- the partner. The audit entry says the return was confirmed; the
  -- ledger row is the money itself.
  IF v_cases IS NOT NULL AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_cases) e
     WHERE e ->> 'partner_refund' = 'paid'
  ) THEN
    RAISE EXCEPTION 'The partner refund for sale % was already sent back to the partner — the return cannot be undone', s.invoice_no;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.finance_partner_ledger l
     JOIN public.finance_cases fc ON fc.id = l.case_id
    WHERE fc.sale_id = _sale AND l.kind = 'paid'
      AND l.note LIKE '%— sale % returned'
  ) THEN
    RAISE EXCEPTION 'The partner refund for sale % was already sent back to the partner — the return cannot be undone', s.invoice_no;
  END IF;

  -- Finance cases, driven by the return's audit array when it exists
  -- (0047+). A case whose status drifted since the return refuses.
  IF v_cases IS NOT NULL THEN
    FOR v_entry IN SELECT * FROM jsonb_array_elements(v_cases) LOOP
      SELECT * INTO v_case FROM public.finance_cases
       WHERE id = (v_entry ->> 'case')::uuid FOR UPDATE;
      IF v_case.id IS NULL THEN
        RAISE EXCEPTION 'Finance case % from the return record is missing', v_entry ->> 'case';
      END IF;
      IF v_case.status <> (v_entry ->> 'now') THEN
        RAISE EXCEPTION 'Finance case % changed since the return (now %) — refusing to undo', v_case.id, v_case.status;
      END IF;
      IF (v_entry ->> 'was') = 'pending' AND (v_entry ->> 'now') = 'cancelled' THEN
        UPDATE public.finance_cases SET status = 'pending' WHERE id = v_case.id;
        v_cases_restored := v_cases_restored || jsonb_build_object('case', v_case.id, 'was', 'cancelled', 'now', 'pending');
      ELSIF (v_entry ->> 'was') = 'settled' AND (v_entry ->> 'now') = 'reversed' THEN
        IF (v_entry ->> 'partner_refund') = 'pending' THEN
          v_marker := 'Partner refund PENDING: ' || (v_entry ->> 'partner_refund_amount') || ' — sale ' || s.invoice_no || ' returned, money NOT yet returned to partner (no cash-book row written)';
        ELSIF (v_entry ->> 'partner_refund') = 'none_zero_settlement' THEN
          v_marker := 'Partner refund: none — no settlement money was received (legacy zero settlement), sale ' || s.invoice_no || ' returned';
        ELSE
          v_marker := NULL;
        END IF;
        UPDATE public.finance_cases
           SET status = 'settled',
               note = public.strip_finance_return_marker(note, v_marker)
         WHERE id = v_case.id;
        v_cases_restored := v_cases_restored || jsonb_build_object('case', v_case.id, 'was', 'reversed', 'now', 'settled');
      END IF;
    END LOOP;
  ELSE
    -- Pre-0047 return: no finance_cases array. 'reversed' is only
    -- ever written by return_sale, so restoring those is provably
    -- exact; 'cancelled' cases are left and recorded, not guessed.
    FOR v_case IN SELECT * FROM public.finance_cases
                   WHERE sale_id = _sale AND status = 'reversed' FOR UPDATE LOOP
      SELECT coalesce(sum(amount), 0) INTO v_received
        FROM public.finance_partner_ledger WHERE case_id = v_case.id AND kind = 'received';
      IF v_received > 0 THEN
        v_marker := 'Partner refund PENDING: ' || v_received::text || ' — sale ' || s.invoice_no || ' returned, money NOT yet returned to partner (no cash-book row written)';
      ELSE
        v_marker := 'Partner refund: none — no settlement money was received (legacy zero settlement), sale ' || s.invoice_no || ' returned';
      END IF;
      UPDATE public.finance_cases
         SET status = 'settled',
             note = public.strip_finance_return_marker(note, v_marker)
       WHERE id = v_case.id;
      v_cases_restored := v_cases_restored || jsonb_build_object('case', v_case.id, 'was', 'reversed', 'now', 'settled');
    END LOOP;
    SELECT coalesce(jsonb_agg(jsonb_build_object('case', id, 'status', 'cancelled')), '[]'::jsonb)
      INTO v_cases_left
      FROM public.finance_cases WHERE sale_id = _sale AND status = 'cancelled';
  END IF;

  -- Kisti (M-17): the return cancelled ALL installments of the sale's
  -- plans, even fully paid ones — all of them come back. Only
  -- return_sale writes installments.cancelled, so the cancelled set
  -- of this sale IS the return's set. Plans: cancelled -> active
  -- (the return only cancelled 'active' plans; 'completed' stays).
  UPDATE public.installments SET cancelled = false
   WHERE plan_id IN (SELECT id FROM public.installment_plans WHERE sale_id = _sale)
     AND cancelled = true;
  UPDATE public.installment_plans SET status = 'active'
   WHERE sale_id = _sale AND status = 'cancelled';

  -- Warranties (L-6): the return DELETED the rows. Re-create them
  -- with the trigger's own SELECT (0036 record_device_warranty), then
  -- re-link any service case whose warranty_id was nulled by the
  -- delete.
  INSERT INTO public.device_warranties (
    item_id, sale_id, branch_id, customer_id, warranty_months, warranty_start, warranty_end
  )
  SELECT
    si.item_id,
    s.id,
    s.branch_id,
    s.customer_id,
    p.warranty_months,
    timezone('Asia/Dhaka', s.created_at)::date,
    CASE
      WHEN p.warranty_months > 0
        THEN (timezone('Asia/Dhaka', s.created_at)::date + make_interval(months => p.warranty_months))::date
      ELSE NULL
    END
  FROM public.sale_items si
  JOIN public.inventory_items i ON i.id = si.item_id
  JOIN public.products p ON p.id = i.product_id
  WHERE si.sale_id = _sale
  ON CONFLICT (sale_id, item_id) DO NOTHING;
  GET DIAGNOSTICS v_warranties = ROW_COUNT;

  UPDATE public.service_cases sc SET warranty_id = w.id
    FROM public.device_warranties w
   WHERE sc.sale_id = _sale AND sc.warranty_recorded = true AND sc.warranty_id IS NULL
     AND w.sale_id = _sale AND w.item_id = sc.item_id;

  -- Items back to sold, one at a time so the movement trigger's
  -- context (reason) lands on every row. The trigger writes the
  -- reversal movement itself ('sale', -1, ref sale) — no manual
  -- inventory_movements row, which would double-count.
  v_items_restored := 0;
  FOR v_item IN SELECT item_id FROM public.sale_items WHERE sale_id = _sale ORDER BY id LOOP
    PERFORM public.inventory_movement_context(NULL, 'Return undone: ' || trim(_reason), NULL);
    UPDATE public.inventory_items SET status = 'sold' WHERE id = v_item.item_id;
    v_items_restored := v_items_restored + 1;
  END LOOP;

  -- The refund the return paid out is undone with it. (No ledger /
  -- settlement-reversal rows are deleted here — see the header: an
  -- undo that proceeds has no return-written leg to delete, because
  -- the confirmed-refund case is refused above.)
  SELECT coalesce(sum(amount), 0) INTO v_refund_amount FROM public.transactions
   WHERE ref_id = _sale AND kind = 'expense' AND category = 'Sale refund';
  DELETE FROM public.transactions
   WHERE ref_id = _sale AND kind = 'expense' AND category = 'Sale refund';
  GET DIAGNOSTICS v_refund_deleted = ROW_COUNT;

  -- The sale itself: status back to completed, return stamps cleared.
  -- The return never touched total/paid, so there is no total to
  -- restore.
  v_old := jsonb_build_object(
    'sale', s.id, 'invoice', s.invoice_no, 'branch', s.branch_id,
    'status', 'returned', 'total', s.total, 'paid', s.paid,
    'returned_at', s.returned_at, 'return_reason', s.return_reason,
    'refund_deleted', v_refund_amount, 'refund_rows_deleted', v_refund_deleted,
    'items_restored', v_items_restored, 'warranties_recreated', v_warranties,
    'cases_restored', v_cases_restored, 'cases_left_cancelled', v_cases_left
  );
  UPDATE public.sales
     SET status = 'completed', returned_at = NULL, return_reason = NULL
   WHERE id = _sale;
  v_new := jsonb_build_object(
    'sale', s.id, 'invoice', s.invoice_no, 'branch', s.branch_id,
    'status', 'completed', 'total', s.total, 'paid', s.paid,
    'returned_at', NULL, 'return_reason', NULL,
    'refund_deleted', v_refund_amount, 'refund_rows_deleted', v_refund_deleted,
    'items_restored', v_items_restored, 'warranties_recreated', v_warranties,
    'cases_restored', v_cases_restored, 'cases_left_cancelled', v_cases_left
  );

  PERFORM public.audit_crud_edit('delete_sale_return', _sale, v_old, v_new, _reason);

  RETURN _sale;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_sale_return(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_sale_return(uuid, text) TO authenticated;

-- ------------------------------------------- (b) delete_service_case
CREATE OR REPLACE FUNCTION public.delete_service_case(
  _case uuid, _reason text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c public.service_cases;
  v_events int;
  v_old jsonb;
  v_new jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete a service case';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to delete a service case';
  END IF;

  SELECT * INTO c FROM public.service_cases WHERE id = _case FOR UPDATE;
  IF c.id IS NULL THEN RAISE EXCEPTION 'Service case not found'; END IF;
  -- The plan's "only `open`" has no such status in the code (0036):
  -- "open" is the five active statuses — exactly the partial-unique-
  -- index set. handed_over (completed repair, handover recorded) and
  -- cancelled (already dead) are refused.
  IF c.status = 'handed_over' THEN
    RAISE EXCEPTION 'This service case was handed over — its handover record cannot be deleted';
  END IF;
  IF c.status = 'cancelled' THEN
    RAISE EXCEPTION 'This service case is already cancelled';
  END IF;
  IF c.status NOT IN ('received', 'diagnosing', 'waiting_parts', 'repairing', 'ready') THEN
    RAISE EXCEPTION 'Service case % has an unknown status % — refusing to delete', c.id, c.status;
  END IF;

  SELECT count(*) INTO v_events FROM public.service_case_events WHERE case_id = _case;

  v_old := jsonb_build_object(
    'case', c.id, 'branch', c.branch_id, 'sale', c.sale_id, 'item', c.item_id,
    'imei', c.imei, 'invoice', c.invoice_no, 'case_type', c.case_type,
    'status', c.status, 'issue', c.issue, 'events', v_events
  );

  -- service_case_events cascade (0036). The sale itself is untouched.
  DELETE FROM public.service_cases WHERE id = _case;

  v_new := jsonb_build_object(
    'deleted', true, 'case', c.id, 'imei', c.imei, 'invoice', c.invoice_no,
    'events_deleted', v_events
  );

  PERFORM public.audit_crud_edit('delete_service_case', _case, v_old, v_new, _reason);

  RETURN _case;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_service_case(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_service_case(uuid, text) TO authenticated;

-- ------------------------------------------- (c) delete_purchase_order
CREATE OR REPLACE FUNCTION public.delete_purchase_order(
  _order uuid, _reason text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  o public.purchase_orders;
  v_lines jsonb;
  v_old jsonb;
  v_new jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete a purchase order';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to delete a purchase order';
  END IF;

  SELECT * INTO o FROM public.purchase_orders WHERE id = _order FOR UPDATE;
  IF o.id IS NULL THEN RAISE EXCEPTION 'Purchase order not found'; END IF;
  -- Draft only (see the header for why 'cancelled' is not allowed
  -- here, against plan §4.10).
  IF o.status <> 'draft' THEN
    RAISE EXCEPTION 'Only a draft purchase order can be deleted — this order is %', o.status;
  END IF;
  -- Belt-and-braces: a draft order has no receipts and no received
  -- lines; refuse rather than FK-fail if the data says otherwise.
  IF EXISTS (SELECT 1 FROM public.purchase_order_receipts WHERE purchase_order_id = _order) THEN
    RAISE EXCEPTION 'This purchase order has receipts — it cannot be deleted';
  END IF;
  IF EXISTS (SELECT 1 FROM public.purchase_order_items
              WHERE purchase_order_id = _order AND received_qty > 0) THEN
    RAISE EXCEPTION 'This purchase order has received lines — it cannot be deleted';
  END IF;

  SELECT coalesce(jsonb_agg(
    jsonb_build_object('product', product_id, 'ordered_qty', ordered_qty, 'unit_cost', unit_cost)
    ORDER BY created_at), '[]'::jsonb)
    INTO v_lines
    FROM public.purchase_order_items WHERE purchase_order_id = _order;

  v_old := jsonb_build_object(
    'order', o.id, 'branch', o.branch_id, 'supplier', o.supplier_id,
    'status', o.status, 'note', o.note, 'lines', v_lines
  );

  -- purchase_order_items cascade (0037).
  DELETE FROM public.purchase_orders WHERE id = _order;

  v_new := jsonb_build_object(
    'deleted', true, 'order', o.id, 'lines_deleted', jsonb_array_length(v_lines)
  );

  PERFORM public.audit_crud_edit('delete_purchase_order', _order, v_old, v_new, _reason);

  RETURN _order;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_purchase_order(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_purchase_order(uuid, text) TO authenticated;

-- ----------------------------------------------------------------- guards
-- Fail loudly if any piece did not land, instead of silently passing
-- while an undo / delete has no server side.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_sale_return'
  ) THEN
    RAISE EXCEPTION '0079 NOT APPLIED: delete_sale_return() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_service_case'
  ) THEN
    RAISE EXCEPTION '0079 NOT APPLIED: delete_service_case() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_purchase_order'
  ) THEN
    RAISE EXCEPTION '0079 NOT APPLIED: delete_purchase_order() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'strip_finance_return_marker'
  ) THEN
    RAISE EXCEPTION '0079 NOT APPLIED: strip_finance_return_marker() is missing';
  END IF;
  IF pg_get_functiondef((
    SELECT oid FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_sale_return'
  )) NOT LIKE '%has_role(auth.uid(), ''super_admin''%' THEN
    RAISE EXCEPTION '0079 NOT APPLIED: delete_sale_return() has no Super Admin gate';
  END IF;
  IF pg_get_functiondef((
    SELECT oid FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_service_case'
  )) NOT LIKE '%has_role(auth.uid(), ''super_admin''%' THEN
    RAISE EXCEPTION '0079 NOT APPLIED: delete_service_case() has no Super Admin gate';
  END IF;
  IF pg_get_functiondef((
    SELECT oid FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_purchase_order'
  )) NOT LIKE '%has_role(auth.uid(), ''super_admin''%' THEN
    RAISE EXCEPTION '0079 NOT APPLIED: delete_purchase_order() has no Super Admin gate';
  END IF;
  IF pg_get_functiondef((
    SELECT oid FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_sale_return'
  )) NOT LIKE '%audit_crud_edit(%' THEN
    RAISE EXCEPTION '0079 NOT APPLIED: delete_sale_return() does not audit via audit_crud_edit()';
  END IF;
  IF pg_get_functiondef((
    SELECT oid FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_service_case'
  )) NOT LIKE '%audit_crud_edit(%' THEN
    RAISE EXCEPTION '0079 NOT APPLIED: delete_service_case() does not audit via audit_crud_edit()';
  END IF;
  IF pg_get_functiondef((
    SELECT oid FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_purchase_order'
  )) NOT LIKE '%audit_crud_edit(%' THEN
    RAISE EXCEPTION '0079 NOT APPLIED: delete_purchase_order() does not audit via audit_crud_edit()';
  END IF;
  IF pg_get_functiondef((
    SELECT oid FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_sale_return'
  )) NOT LIKE '%partner refund for sale % was already sent back%' THEN
    RAISE EXCEPTION '0079 NOT APPLIED: delete_sale_return() has no confirmed-refund refusal';
  END IF;
  IF pg_get_functiondef((
    SELECT oid FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_purchase_order'
  )) NOT LIKE '%Only a draft purchase order can be deleted%' THEN
    RAISE EXCEPTION '0079 NOT APPLIED: delete_purchase_order() is not draft-only';
  END IF;
  IF pg_get_functiondef((
    SELECT oid FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_service_case'
  )) NOT LIKE '%was handed over%' THEN
    RAISE EXCEPTION '0079 NOT APPLIED: delete_service_case() does not refuse handed-over cases';
  END IF;
  IF has_function_privilege('authenticated', 'public.strip_finance_return_marker(text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION '0079 NOT APPLIED: strip_finance_return_marker() is directly executable by authenticated';
  END IF;
  RAISE NOTICE '0079 guard: delete_sale_return() + delete_service_case() + delete_purchase_order() present, Super Admin gated, audited';
END $$;
