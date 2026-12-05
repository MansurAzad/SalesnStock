-- 0055 — a damaged IMEI can be bought back into stock (audit §10 L-8)
--
-- The dead end: 0048 freed 'returned' rows for re-purchase, but a phone
-- marked damaged (mark_inventory_damaged, 0025 — off the sellable shelf
-- on a DMG voucher) still blocked its IMEI forever: the dup check in
-- create_purchase_unplanned scanned every status, and the `imei` UNIQUE
-- constraint would have refused a second row anyway. Merely excluding
-- 'damaged' from the check (the audit's one-line fix) is NOT enough —
-- the insert would still hit the unique constraint. So this extends
-- 0048's reuse pattern to 'damaged' rows, in exactly its shape:
--
--   * The dup check now ignores status IN ('returned', 'damaged') rows.
--     Genuinely live IMEIs (in_stock / in_transit / sold) still raise
--     'IMEI already exists: %' with the same message text.
--   * An incoming IMEI with a 'damaged' row REUSES that row — UPDATE to
--     status = 'in_stock' with the new purchase's product / branch /
--     imei2 / price / supplier — and the new purchase_items row links to
--     the existing item id instead of inserting a second row. One
--     audit_logs row per reused IMEI (action 'imei_damaged_reused',
--     distinct from 0048's 'imei_returned_reused' so the trail says
--     which dead end the phone came back from: imei, old product /
--     branch / purchase, old status, new purchase, cost). The movement
--     trigger writes an 'adjustment' +1 row for the damaged -> in_stock
--     transition (the caller says ref_type = 'adjustment' through
--     inventory_movement_context first — the same call 0048 uses; without
--     it the trigger would write a 'damage_restore' row, which would
--     mislabel a re-purchase as a repair). The old purchase is untouched:
--     its header stays as history (the supplier was already paid, or is
--     still owed, for the damaged phone exactly as before).
--   * The damage trail is intact: the 'damage' -1 movement row and the
--     mark_inventory_damaged audit row (with its DMG voucher number)
--     are never touched — the reuse only adds its own rows.
--   * _detach_inventory_item_purchase (0048) needs NO change: the live
--     line is the most recent NON-returned one, and a damaged item's old
--     line is non-returned too, so the new purchase's line still wins
--     by created_at; the old line is deleted with it as settled history.
--   * The client pre-checks use the same rule through findBlockingImeiRow
--     in src/lib/imei.ts: 'returned' or 'damaged' frees an IMEI.
--   * NOT changed: sold / in_transit still block; delete_purchase still
--     keeps items on the shelf; the 'IMEI already exists' message text
--     for genuinely live IMEIs is unchanged.

-- ---------------------------------------------------------------------------
-- 1. create_purchase_unplanned — reuse a 'returned' OR 'damaged' row,
--    keep blocking live rows (0048 body; only the reuse set changes)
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
  -- row is the same physical phone coming back, and so is a 'damaged' one
  -- (supplier replacement, or a repaired unit bought back in) — both are
  -- reused below. L-8: excluding 'damaged' from this check alone would
  -- not be enough; the imei UNIQUE constraint would still refuse the
  -- insert, which is why the reuse branch below covers it too.
  SELECT string_agg(i.imei, ', ') INTO dup
  FROM public.inventory_items i
  WHERE i.imei IN (SELECT x->>'imei' FROM jsonb_array_elements(_items) x)
    AND i.status NOT IN ('returned', 'damaged');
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
    -- One row per IMEI: if a 'returned' or 'damaged' row already carries
    -- this IMEI, the phone is coming back — reuse the row instead of
    -- inserting a second one (the unique constraint would refuse it
    -- anyway). FOR UPDATE serialises two concurrent re-purchases of the
    -- same IMEI: the second sees the row as in_stock afterwards and falls
    -- through to the INSERT, which the unique constraint then refuses.
    SELECT * INTO v_old FROM public.inventory_items
     WHERE imei = e->>'imei' AND status IN ('returned', 'damaged') FOR UPDATE;
    IF v_old.id IS NOT NULL THEN
      SELECT pi.purchase_id INTO v_old_purchase
        FROM public.purchase_items pi
        JOIN public.purchases p ON p.id = pi.purchase_id
       WHERE pi.item_id = v_old.id
       ORDER BY p.created_at DESC, p.id DESC LIMIT 1;
      -- The movement trigger writes an 'adjustment' +1 row for a
      -- returned/damaged -> in_stock transition only when the caller says
      -- so through the context (0025); the supplier invoice is the
      -- document number on that movement row. (Without the context the
      -- trigger would write 'damage_restore' for a damaged row, which
      -- would mislabel a re-purchase as a repair.)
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
      VALUES (auth.uid(), CASE WHEN v_old.status = 'damaged' THEN 'imei_damaged_reused' ELSE 'imei_returned_reused' END, jsonb_build_object(
        'imei', e->>'imei', 'item', v_old.id,
        'old_product', v_old.product_id, 'old_branch', v_old.branch_id,
        'old_status', v_old.status,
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
