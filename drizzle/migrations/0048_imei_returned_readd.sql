-- 0048 — a returned IMEI can be bought back into stock
--
-- The dead end: once a phone left active stock with status = 'returned'
-- (adjust_inventory 'remove' — a write-off — or return_purchase_item — a
-- return to the supplier), its IMEI could never be bought again. Three
-- layers blocked it: the client pre-checks (purchases.tsx, PurchaseOrders.tsx),
-- the server dup check in create_purchase_unplanned, and the
-- `imei text not null unique` constraint (0000). The phone was gone from the
-- shelf, the supplier might have sent it back or the write-off might have
-- been a mistake, and the only way back was the "Add back to stock" button
-- (which only fits a write-off — it leaves a supplier return's purchase
-- accounting untouched).
--
-- IMPORTANT — what this migration does NOT fix: the user's reported flow
-- (add via purchase -> Delete button on the inventory item ->
-- re-add the same IMEI -> "IMEI already exists") already works with the
-- current code. It was reproduced in the stub before this migration
-- (verify-0048-imei-readd-scenarios.sql, scenario (a): PASS on the
-- 0000-0047 baseline). A true delete_inventory_item hard-deletes the row,
-- so the IMEI is free. If that flow still fails live, the row is still
-- there live — the delete was refused (the usual suspect: the owning
-- purchase has supplier payments, which _detach refuses), the purchase
-- was deleted instead of the item (delete_purchase deliberately keeps the
-- items on the shelf), or migration 0045 never landed live. This migration
-- fixes the 'returned'-row dead end only.
--
-- Design (one row per IMEI, forever — the IMEI detail page, global search
-- and scan flows all assume it; no partial unique index, no duplicate rows):
--   * create_purchase_unplanned: the dup check now ignores status =
--     'returned' rows, so genuinely live IMEIs (in_stock / in_transit /
--     sold / damaged) still raise 'IMEI already exists: %' with the same
--     message text. In the item loop, an incoming IMEI with a 'returned'
--     row REUSES that row — UPDATE to status = 'in_stock' with the new
--     purchase's product / branch / imei2 / price / supplier — and the new
--     purchase_items row links to the existing item id instead of inserting
--     a new inventory_items row. One audit_logs row per reused IMEI
--     (action 'imei_returned_reused': imei, old product / branch /
--     purchase, new purchase, cost). The movement trigger writes an
--     'adjustment' +1 row for the returned -> in_stock transition (the
--     caller must say ref_type = 'adjustment' through
--     inventory_movement_context first — without it the trigger writes
--     nothing for this transition and the stock ledger would miss the
--     phone coming back). The old purchase is untouched: its header stays
--     as history (for a write-off the supplier is still owed; for a
--     supplier return the header is the record of what was bought and
--     returned).
--   * _detach_inventory_item_purchase (0045): after a reuse, one item id
--     has TWO purchase_items rows (the old returned / write-off line + the
--     new live line), and the old `v_n > 1` refusal would make the reused
--     item undeletable. The live line is now the most recent NON-returned
--     row (by its purchase's created_at); the money-moved checks (paid,
--     payment rows, totals) apply to that line only, exactly as before.
--     Older lines are settled history, so they are ignored for the
--     decision — BUT they are still removed: purchase_items.item_id is a
--     NO ACTION foreign key, so leaving one behind would make the item
--     delete fail. Only the line goes (plus its purchase-order receipt
--     unlink, so the order stops claiming the stock); the old purchase
--     header is left exactly as it was. If every line is returned (the
--     phone was never bought back), 0045's refusal is kept verbatim:
--     'Item was returned to the supplier — it cannot be deleted'.
--   * delete_inventory_item (0045): its audit capture did
--     `SELECT * INTO v_pi ... WHERE item_id = _item` with no ORDER BY,
--     which picks an arbitrary line once an item has two. It now names
--     the live line (most recent non-returned), falling back to the most
--     recent line. Behaviour is otherwise unchanged.
--   * The client pre-checks use the same rule through one shared helper
--     (findBlockingImeiRow in src/lib/imei.ts): any status other than
--     'returned' blocks, fail-closed. See the purchases.tsx /
--     PurchaseOrders.tsx diff.
--   * NOT changed: damaged / sold / in_transit still block; delete_purchase
--     still keeps items on the shelf; the 'IMEI already exists' message
--     text for genuinely live IMEIs is unchanged.

-- ---------------------------------------------------------------------------
-- 1. create_purchase_unplanned — reuse a 'returned' row, keep blocking live rows
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_purchase_unplanned(
  _supplier uuid,
  _branch uuid,
  _invoice text,
  _items jsonb,
  _paid numeric,
  _method text,
  _note text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  p_id uuid;
  tot numeric := 0;
  e jsonb;
  it_id uuid;
  dup text;
  v_prod uuid;
  v_old public.inventory_items;
  v_old_purchase uuid;
BEGIN
  IF NOT public.can_write_hq(auth.uid())
     AND NOT public.can_approve_branch(auth.uid(), _branch)
     AND NOT public.can_staff_purchase(auth.uid(), _branch) THEN
    RAISE EXCEPTION 'Not allowed to purchase for this branch';
  END IF;
  IF jsonb_array_length(coalesce(_items, '[]'::jsonb)) = 0 THEN
    RAISE EXCEPTION 'No items';
  END IF;
  IF NOT public.can_write_hq(auth.uid()) AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements(_items) x
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.products p
      WHERE p.id = (x->>'product_id')::uuid
        AND (
          p.branch_id = _branch
          OR EXISTS (
            SELECT 1 FROM public.inventory_items i
            WHERE i.product_id = p.id AND i.branch_id = _branch
          )
          OR EXISTS (
            SELECT 1
            FROM public.transfer_items ti
            JOIN public.stock_transfers t ON t.id = ti.transfer_id
            JOIN public.inventory_items i ON i.id = ti.item_id
            WHERE i.product_id = p.id
              AND t.to_branch_id = _branch
              AND t.status = 'in_transit'
          )
        )
    )
  ) THEN
    RAISE EXCEPTION 'Product is not available for this branch';
  END IF;
  -- Only rows that are still live stock block a re-purchase. A 'returned'
  -- row is the same physical phone coming back and is reused below.
  SELECT string_agg(i.imei, ', ') INTO dup
  FROM public.inventory_items i
  WHERE i.imei IN (SELECT x->>'imei' FROM jsonb_array_elements(_items) x)
    AND i.status <> 'returned';
  IF dup IS NOT NULL THEN RAISE EXCEPTION 'IMEI already exists: %', dup; END IF;
  IF (SELECT count(*) FROM jsonb_array_elements(_items))
     <> (SELECT count(DISTINCT x->>'imei') FROM jsonb_array_elements(_items) x) THEN
    RAISE EXCEPTION 'Duplicate IMEI in list';
  END IF;
  SELECT coalesce(sum((x->>'cost')::numeric), 0)
  INTO tot
  FROM jsonb_array_elements(_items) x;
  IF coalesce(_paid, 0) < 0 OR _paid > tot THEN RAISE EXCEPTION 'Invalid paid amount'; END IF;

  INSERT INTO public.purchases(supplier_id, branch_id, supplier_invoice, total, paid, note, created_by)
  VALUES (_supplier, _branch, nullif(_invoice, ''), tot, coalesce(_paid, 0), _note, auth.uid())
  RETURNING id INTO p_id;

  FOR e IN SELECT * FROM jsonb_array_elements(_items) LOOP
    v_prod := public.ensure_branch_product((e->>'product_id')::uuid, _branch);
    -- One row per IMEI: if a 'returned' row already carries this IMEI, the
    -- phone is coming back — reuse the row instead of inserting a second
    -- one (the unique constraint would refuse it anyway). FOR UPDATE
    -- serialises two concurrent re-purchases of the same IMEI: the second
    -- sees the row as in_stock afterwards and falls through to the INSERT,
    -- which the unique constraint then refuses.
    SELECT * INTO v_old FROM public.inventory_items
     WHERE imei = e->>'imei' AND status = 'returned' FOR UPDATE;
    IF v_old.id IS NOT NULL THEN
      SELECT pi.purchase_id INTO v_old_purchase
        FROM public.purchase_items pi
        JOIN public.purchases p ON p.id = pi.purchase_id
       WHERE pi.item_id = v_old.id
       ORDER BY p.created_at DESC, p.id DESC LIMIT 1;
      -- The movement trigger writes an 'adjustment' +1 row for a
      -- returned -> in_stock transition only when the caller says so
      -- through the context (0025); the supplier invoice is the document
      -- number on that movement row.
      PERFORM public.inventory_movement_context(
        'adjustment',
        'IMEI ' || (e->>'imei') || ' reused on re-purchase ' || p_id,
        nullif(_invoice, ''));
      UPDATE public.inventory_items
         SET product_id = v_prod,
             branch_id = _branch,
             imei2 = nullif(e->>'imei2', ''),
             purchase_price = (e->>'cost')::numeric,
             supplier = (SELECT name FROM public.suppliers WHERE id = _supplier),
             status = 'in_stock'
       WHERE id = v_old.id;
      it_id := v_old.id;
      INSERT INTO public.audit_logs (user_id, action, details)
      VALUES (auth.uid(), 'imei_returned_reused', jsonb_build_object(
        'imei', e->>'imei', 'item', v_old.id,
        'old_product', v_old.product_id, 'old_branch', v_old.branch_id,
        'old_purchase', v_old_purchase,
        'purchase', p_id, 'product', v_prod, 'branch', _branch,
        'cost', (e->>'cost')::numeric));
    ELSE
      INSERT INTO public.inventory_items(product_id, branch_id, imei, imei2, purchase_price, supplier)
      VALUES (
        v_prod,
        _branch,
        e->>'imei',
        nullif(e->>'imei2', ''),
        (e->>'cost')::numeric,
        (SELECT name FROM public.suppliers WHERE id = _supplier)
      )
      RETURNING id INTO it_id;
    END IF;
    INSERT INTO public.purchase_items(purchase_id, item_id, cost)
    VALUES (p_id, it_id, (e->>'cost')::numeric);
  END LOOP;

  IF coalesce(_paid, 0) > 0 THEN
    INSERT INTO public.purchase_payments(purchase_id, amount, method, created_by)
    VALUES (p_id, _paid, coalesce(_method, 'cash'), auth.uid());
    INSERT INTO public.transactions(branch_id, kind, category, amount, note, ref_id, created_by)
    VALUES (_branch, 'expense', 'Purchase payment', _paid, 'Supplier payment', p_id, auth.uid());
  END IF;
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (
    auth.uid(),
    'create_purchase',
    jsonb_build_object('purchase', p_id, 'total', tot, 'items', jsonb_array_length(_items))
  );
  RETURN p_id;
END;
$$;

-- Internal funnel (0037): only create_purchase and receive_purchase_order
-- may call it. CREATE OR REPLACE keeps the existing ACL, this restates it.
REVOKE ALL ON FUNCTION public.create_purchase_unplanned(uuid, uuid, text, jsonb, numeric, text, text)
  FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. _detach_inventory_item_purchase — the live line decides, older lines go too
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._detach_inventory_item_purchase(_item uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_n int;
  v_pi public.purchase_items;
  v_p public.purchases;
  v_old record;
  v_deleted_purchase uuid := NULL;
BEGIN
  SELECT count(*) INTO v_n FROM public.purchase_items WHERE item_id = _item;
  IF v_n = 0 THEN RETURN NULL; END IF;

  -- The LIVE line is the most recent NON-returned one (by its purchase's
  -- created_at). After a 0048 reuse an item has two lines; only the live
  -- purchase's money is still open, so only it gets the money checks.
  -- If every line is returned there is no live purchase: keep 0045's
  -- refusal — a supplier-returned phone cannot be deleted.
  SELECT pi.* INTO v_pi
    FROM public.purchase_items pi
    JOIN public.purchases p ON p.id = pi.purchase_id
   WHERE pi.item_id = _item AND NOT pi.returned
   ORDER BY p.created_at DESC, p.id DESC LIMIT 1 FOR UPDATE;
  IF v_pi.id IS NULL THEN
    RAISE EXCEPTION 'Item was returned to the supplier — it cannot be deleted';
  END IF;

  SELECT * INTO v_p FROM public.purchases WHERE id = v_pi.purchase_id FOR UPDATE;
  IF v_p.paid > 0 THEN
    RAISE EXCEPTION 'Purchase % has a supplier payment of % — delete the purchase first', v_p.id, v_p.paid;
  END IF;
  IF EXISTS (SELECT 1 FROM public.purchase_payments WHERE purchase_id = v_p.id) THEN
    RAISE EXCEPTION 'Purchase % has supplier payment rows — delete the purchase first', v_p.id;
  END IF;
  IF v_p.total - v_pi.cost < 0 THEN
    RAISE EXCEPTION 'Purchase % total % is less than the item cost % — the purchase totals are inconsistent', v_p.id, v_p.total, v_pi.cost;
  END IF;

  PERFORM public._unlink_purchase_item_from_receipts(v_pi.id);
  DELETE FROM public.purchase_items WHERE id = v_pi.id;
  UPDATE public.purchases SET total = total - v_pi.cost WHERE id = v_p.id;

  SELECT * INTO v_p FROM public.purchases WHERE id = v_p.id;
  SELECT count(*) INTO v_n FROM public.purchase_items WHERE purchase_id = v_p.id;
  IF v_n = 0 AND v_p.total = 0 AND v_p.paid = 0 AND v_p.returned = 0
     AND NOT EXISTS (SELECT 1 FROM public.purchase_payments WHERE purchase_id = v_p.id) THEN
    -- paid is 0 and there are no payment rows, so no cash-book row should
    -- exist for this purchase; refuse rather than orphan one.
    IF EXISTS (SELECT 1 FROM public.transactions WHERE ref_id = v_p.id) THEN
      RAISE EXCEPTION 'Purchase % still has cash-book entries — delete the purchase first', v_p.id;
    END IF;
    DELETE FROM public.purchase_order_receipts WHERE purchase_id = v_p.id;
    DELETE FROM public.purchases WHERE id = v_p.id;
    v_deleted_purchase := v_p.id;
  END IF;

  -- Older lines are settled history (a write-off, or a supplier return
  -- whose money was already unwound when it happened), so they are ignored
  -- for the decision above — but they still have to go:
  -- purchase_items.item_id is a NO ACTION foreign key, and leaving one
  -- behind would make the item delete fail. Only the line goes (plus its
  -- purchase-order receipt unlink, so the order stops claiming stock it
  -- no longer has). The old purchase header is left exactly as it was:
  -- its total / returned / paid stay true — for a write-off the supplier
  -- is still owed, for a supplier return the header is the record of what
  -- was bought and returned. The header is never auto-deleted here: it is
  -- settled history, and it usually still has cash-book rows.
  FOR v_old IN
    SELECT pi.id
      FROM public.purchase_items pi
      JOIN public.purchases p ON p.id = pi.purchase_id
     WHERE pi.item_id = _item AND pi.id <> v_pi.id
     ORDER BY p.created_at ASC, p.id ASC
  LOOP
    PERFORM public._unlink_purchase_item_from_receipts(v_old.id);
    DELETE FROM public.purchase_items WHERE id = v_old.id;
  END LOOP;

  RETURN v_deleted_purchase;
END $$;

REVOKE ALL ON FUNCTION public._detach_inventory_item_purchase(uuid) FROM PUBLIC, anon;

-- ---------------------------------------------------------------------------
-- 3. delete_inventory_item — the audit row names the LIVE purchase line
--    (body copied from 0045; the only change is the capture SELECT below)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_inventory_item(_item uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  it public.inventory_items;
  v_pi public.purchase_items;
  v_purchase_id uuid;
  v_cost numeric;
  v_purchase_deleted boolean := false;
BEGIN
  SELECT * INTO it FROM public.inventory_items WHERE id = _item FOR UPDATE;
  IF it.id IS NULL THEN RAISE EXCEPTION 'Item not found'; END IF;
  IF NOT public.can_write_hq(auth.uid()) AND NOT public.can_approve_branch(auth.uid(), it.branch_id) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN RAISE EXCEPTION 'Reason is required'; END IF;

  IF it.status IN ('sold', 'in_transit') THEN
    RAISE EXCEPTION 'Item is % — delete the sale or receive/cancel the transfer first', it.status;
  END IF;
  IF EXISTS (SELECT 1 FROM public.sale_items WHERE item_id = _item) THEN
    RAISE EXCEPTION 'Item was sold — delete the sale first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.transfer_items WHERE item_id = _item) THEN
    RAISE EXCEPTION 'Item was transferred — receive or cancel the transfer first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.device_warranties WHERE item_id = _item) THEN
    RAISE EXCEPTION 'Item has a warranty record — delete the sale first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.service_cases WHERE item_id = _item) THEN
    RAISE EXCEPTION 'Item has a service case — resolve the service case first';
  END IF;

  -- Capture the purchase link for the audit row before detaching deletes it.
  -- _detach returns the id of a purchase it auto-deleted, or NULL.
  -- After a 0048 reuse the item has two purchase lines, and the old
  -- `SELECT ... WHERE item_id = _item` with no ORDER BY picked an arbitrary
  -- one. Name the LIVE line (most recent non-returned), falling back to the
  -- most recent line when every line is returned.
  SELECT pi.* INTO v_pi
    FROM public.purchase_items pi
    JOIN public.purchases p ON p.id = pi.purchase_id
   WHERE pi.item_id = _item
   ORDER BY (NOT pi.returned) DESC, p.created_at DESC, p.id DESC
   LIMIT 1;
  IF v_pi.id IS NOT NULL THEN
    v_purchase_id := v_pi.purchase_id;
    v_cost := v_pi.cost;
  END IF;
  IF public._detach_inventory_item_purchase(_item) IS NOT NULL THEN
    v_purchase_deleted := true;
  END IF;

  DELETE FROM public.inventory_items WHERE id = _item;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'delete_inventory_item', jsonb_build_object(
    'item', _item, 'imei', it.imei, 'product', it.product_id, 'branch', it.branch_id,
    'purchase', v_purchase_id, 'cost', v_cost, 'purchase_deleted', v_purchase_deleted,
    'reason', trim(_reason)));
END $$;

REVOKE ALL ON FUNCTION public.delete_inventory_item(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_inventory_item(uuid, text) TO authenticated;
