-- 0045 — delete-cascade CRUD: delete one inventory item, product, sale or purchase
--
-- Admin cleanup for test / wrongly entered data. This implements, as callable
-- RPCs, the deletion order the one-off TECNO Spark 20 cleanup used
-- (~/workspace/salesnstock-audit/delete-tecno-spark20-test-data.sql):
--   money rows first (transactions.ref_id has no FK, so they must be deleted
--   explicitly or they are orphaned), then the sale / purchase (which cascades
--   sale_items, installment_plans, installments, purchase_items and
--   purchase_payments), then the IMEI items, then the product.
--
-- Four public functions, all RETURNS void, SECURITY DEFINER, first arg the
-- row id, second arg _reason text (blank reason is refused). Every one writes
-- one audit_logs row in the return_sale pattern (user_id = actor, action =
-- the function name, details = id + reason + amounts). Permission is the
-- return_sale bar: HQ (can_write_hq) or the branch manager of the owning
-- branch (can_approve_branch, which already includes HQ); a product with no
-- branch is HQ-only.
--
-- Deletion order per function:
--   delete_inventory_item: refuse sold / in-transit items and items on any
--     sale, transfer, warranty or service case; then the single-item purchase
--     logic (see _detach_inventory_item_purchase); then the item. Inventory
--     movement rows for the item disappear through the ON DELETE CASCADE on
--     inventory_movements.item_id (0025); the movement trigger only fires on
--     INSERT/UPDATE, so deleting writes no phantom movement.
--   delete_product: refuse if any item is sold / in-transit or on a sale,
--     transfer, warranty or service case, or if the product is on a purchase
--     order; then the single-item purchase logic for EVERY item; then all
--     items (which clears their movement rows), then the product.
--   delete_sale: if the sale is not already returned, first run the current
--     return_sale (0040) — restock, cancel plans, refund, unwind finance
--     cases — and never re-implement that logic here. Then, per finance case,
--     delete only the ledger / cash-book rows the verified writers create
--     (see below) and refuse on anything else, and delete the case row
--     itself: a case for a deleted sale would otherwise survive with
--     sale_id NULL and keep counting in PartnerAccounts (partnerBalance
--     counts every non-'cancelled' case as owed, minus 'received' ledger
--     rows — a 'reversed' case whose ledger rows are gone reads as the full
--     amount still owed). Then delete the sale's cash-book rows, its
--     trigger-created warranty rows, and the sale itself (cascades
--     sale_items, installment_plans, installments).
--   delete_purchase: refuse if any of its items is sold / in-transit or on a
--     sale, transfer, warranty or service case; unlink its purchase-order
--     receipts (see below); delete its cash-book rows; then the purchase
--     (cascades purchase_items + purchase_payments). The IMEI items stay on
--     the shelf, unlinked from the purchase.
--
-- Finance rows a case can have (verified across every migration that writes
-- them; anything else is refused, never deleted):
--   finance_partner_ledger, case_id = the case, kind 'received' (settle_finance
--     in 0006/0017/0029/0030; the 0006 one-off backfill for pre-0006 settled
--     cases) or 'paid' (0040 return_sale reversal). The kind CHECK (0006)
--     already limits the column to these two.
--   transactions, ref_id = the case id: income 'finance_settlement'
--     (settle_finance, all versions) or expense 'finance_settlement_reversal'
--     (0040 return_sale). partner_payment never writes a case-linked row: its
--     ledger rows have case_id NULL and its transactions rows have
--     ref_id = the partner id (0006/0019; the 0030 version always raises).
--   transactions, ref_id = the sale id: income 'Sales' / 'Down payment'
--     (create_sale) or expense 'Sale refund' (return_sale). Legacy installment
--     collections are keyed by plan id, not sale id — see delete_sale.
--   transactions, ref_id = the purchase id: expense 'Purchase payment'
--     (create_purchase, pay_supplier) or income 'Supplier refund'
--     (return_purchase_item).
-- A 'Reversal' cash-book row can never point at a sale / purchase / case row:
-- reverse_manual_transaction (0013/0022) only reverses manual rows whose
-- ref_id IS NULL, and its reversal row points at the reversed transaction.
--
-- Two later tables have no ON DELETE CASCADE and would otherwise make these
-- deletes fail with a foreign-key error, so they are handled explicitly:
--   device_warranties (0036): one row per sale_item, written by a trigger —
--     derived data, deleted with the sale. A warranty implies a sale_items
--     row, so item/product deletes refuse on it (delete the sale first).
--   service_cases (0036): user-created repair / warranty-claim records —
--     refused everywhere (resolve the service case first); there is no
--     delete path for a service case. service_case_events cascade from them.
--   purchase_order_receipt_items (0037): purchase_item_id has no cascade, so
--     a purchase_items row received against a purchase order cannot be
--     deleted until its receipt link is removed. _unlink_... removes the link
--     AND rolls the received quantity / cost back off the order line, so the
--     order stops claiming stock that no longer exists. Nearly every real
--     purchase arrives through a purchase order (0037 makes branch receipts
--     PO-only), so refusing here would make the feature unusable.
-- inventory_movements rows keep ref_id = the deleted sale / purchase id:
-- ref_id is an untyped uuid with no FK, and the rows are the stock ledger —
-- deleting them would corrupt the reconciliation statement (0025). They are
-- history, left as they are, exactly as the one-off cleanup left them.
--
-- Signatures verified against the live migrations (no deviation):
--   can_write_hq(uuid) returns boolean, can_approve_branch(uuid, uuid)
--     returns boolean (0017; can_approve_branch already includes HQ);
--   finance_cases.status is free text with no CHECK constraint (0001) —
--     values in use are pending / settled / cancelled (0014, 0019, 0030)
--     plus 'reversed' (0040 only).
--   return_purchase_item marks the item 'returned' and the purchase_items
--     row returned = true (0004) — such an item is refused here.

-- ---------------------------------------------------------------------------
-- Internal helper: unlink one purchase_items row from its purchase-order
-- receipt(s) and roll the received quantity / cost back off the order line.
-- Owner-only: no GRANT, so only the SECURITY DEFINER delete functions below
-- (which run as the function owner) can call it.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._unlink_purchase_item_from_receipts(_purchase_item uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  r record;
  v_orders uuid[];
  v_o uuid;
BEGIN
  -- array_agg over zero rows is NULL, and FOREACH over NULL raises, so
  -- default to an empty array: most items have no receipt rows at all.
  SELECT coalesce(array_agg(DISTINCT oi.purchase_order_id), '{}') INTO v_orders
    FROM public.purchase_order_receipt_items ri
    JOIN public.purchase_order_items oi ON oi.id = ri.purchase_order_item_id
   WHERE ri.purchase_item_id = _purchase_item;

  FOR r IN
    SELECT ri.id, ri.purchase_order_item_id, ri.received_cost
      FROM public.purchase_order_receipt_items ri
     WHERE ri.purchase_item_id = _purchase_item
  LOOP
    IF (SELECT received_qty FROM public.purchase_order_items
         WHERE id = r.purchase_order_item_id) <= 0 THEN
      RAISE EXCEPTION 'Purchase order line % has no received quantity to reverse', r.purchase_order_item_id;
    END IF;
    IF (SELECT received_cost_total FROM public.purchase_order_items
         WHERE id = r.purchase_order_item_id) - r.received_cost < 0 THEN
      RAISE EXCEPTION 'Purchase order line % received total is less than the receipt cost %', r.purchase_order_item_id, r.received_cost;
    END IF;
    DELETE FROM public.purchase_order_receipt_items WHERE id = r.id;
    UPDATE public.purchase_order_items
       SET received_qty = received_qty - 1,
           received_cost_total = received_cost_total - r.received_cost
     WHERE id = r.purchase_order_item_id;
  END LOOP;

  -- Recompute the status of every order touched, with the same received /
  -- partially_received rule receive_purchase_order (0037) uses. An order
  -- with nothing received any more goes back to 'approved'. A cancelled
  -- order stays cancelled: its counts still roll back, but the delete must
  -- not resurrect it.
  FOREACH v_o IN ARRAY v_orders LOOP
    UPDATE public.purchase_orders po
       SET status = CASE
              WHEN NOT EXISTS (SELECT 1 FROM public.purchase_order_items oi
                                WHERE oi.purchase_order_id = po.id
                                  AND oi.received_qty < oi.ordered_qty) THEN 'received'
              WHEN NOT EXISTS (SELECT 1 FROM public.purchase_order_items oi
                                WHERE oi.purchase_order_id = po.id
                                  AND oi.received_qty > 0) THEN 'approved'
              ELSE 'partially_received' END,
           completed_at = CASE
              WHEN NOT EXISTS (SELECT 1 FROM public.purchase_order_items oi
                                WHERE oi.purchase_order_id = po.id
                                  AND oi.received_qty < oi.ordered_qty) THEN po.completed_at
              ELSE NULL END,
           updated_at = now()
     WHERE po.id = v_o AND po.status <> 'cancelled';
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION public._unlink_purchase_item_from_receipts(uuid) FROM PUBLIC, anon;

-- ---------------------------------------------------------------------------
-- Internal helper: the single-item purchase logic shared by
-- delete_inventory_item and delete_product. An item normally has exactly one
-- purchase_items row (create_purchase writes one per IMEI).
--   0 rows  -> nothing to detach, returns NULL.
--   >1 rows -> refuse (corrupt link; a human must look first).
--   1 row   -> refuse if the row was returned to the supplier, or if the
--              owning purchase has any supplier payment (paid > 0 or a
--              purchase_payments row): money has moved, so the admin must
--              delete the purchase itself. Otherwise delete the row, reduce
--              the purchase total by the row's cost, and if the purchase is
--              left with no lines, zero total, zero paid, zero returned and
--              no payments, delete it too (plus its receipt rows) and return
--              its id; otherwise return NULL.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._detach_inventory_item_purchase(_item uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_n int;
  v_pi public.purchase_items;
  v_p public.purchases;
BEGIN
  SELECT count(*) INTO v_n FROM public.purchase_items WHERE item_id = _item;
  IF v_n = 0 THEN RETURN NULL; END IF;
  IF v_n > 1 THEN
    RAISE EXCEPTION 'Item is linked to % purchase lines — delete the purchase lines first', v_n;
  END IF;

  SELECT * INTO v_pi FROM public.purchase_items WHERE item_id = _item FOR UPDATE;
  IF v_pi.returned THEN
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
    RETURN v_p.id;
  END IF;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION public._detach_inventory_item_purchase(uuid) FROM PUBLIC, anon;

-- ---------------------------------------------------------------------------
-- 1. delete_inventory_item — delete one IMEI item (and its purchase line,
--    plus the purchase itself if that was its last line and no money moved).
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
  SELECT * INTO v_pi FROM public.purchase_items WHERE item_id = _item;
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

-- ---------------------------------------------------------------------------
-- 2. delete_product — delete a product and every one of its items (after the
--    single-item purchase logic has run for each of them).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_product(_product uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  pr public.products;
  it record;
  v_item_count int;
  v_purchases_deleted int := 0;
  v_detached uuid;
BEGIN
  SELECT * INTO pr FROM public.products WHERE id = _product FOR UPDATE;
  IF pr.id IS NULL THEN RAISE EXCEPTION 'Product not found'; END IF;
  IF pr.branch_id IS NULL THEN
    IF NOT public.can_write_hq(auth.uid()) THEN RAISE EXCEPTION 'Not allowed'; END IF;
  ELSIF NOT public.can_write_hq(auth.uid()) AND NOT public.can_approve_branch(auth.uid(), pr.branch_id) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN RAISE EXCEPTION 'Reason is required'; END IF;

  IF EXISTS (SELECT 1 FROM public.inventory_items
              WHERE product_id = _product AND status IN ('sold', 'in_transit')) THEN
    RAISE EXCEPTION 'Product has sold or in-transit items — delete the sale or receive/cancel the transfer first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sale_items si
              JOIN public.inventory_items i ON i.id = si.item_id
             WHERE i.product_id = _product) THEN
    RAISE EXCEPTION 'Product has items on a sale — delete the sale first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.transfer_items ti
              JOIN public.inventory_items i ON i.id = ti.item_id
             WHERE i.product_id = _product) THEN
    RAISE EXCEPTION 'Product has transferred items — receive or cancel the transfer first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.device_warranties w
              JOIN public.inventory_items i ON i.id = w.item_id
             WHERE i.product_id = _product) THEN
    RAISE EXCEPTION 'Product has items with a warranty record — delete the sale first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.service_cases sc
              JOIN public.inventory_items i ON i.id = sc.item_id
             WHERE i.product_id = _product) THEN
    RAISE EXCEPTION 'Product has items with a service case — resolve the service case first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.purchase_order_items WHERE product_id = _product) THEN
    RAISE EXCEPTION 'Product is on a purchase order — remove it from the purchase order first';
  END IF;

  SELECT count(*) INTO v_item_count FROM public.inventory_items WHERE product_id = _product;

  FOR it IN SELECT * FROM public.inventory_items WHERE product_id = _product FOR UPDATE LOOP
    v_detached := public._detach_inventory_item_purchase(it.id);
    IF v_detached IS NOT NULL THEN
      v_purchases_deleted := v_purchases_deleted + 1;
    END IF;
  END LOOP;

  -- Movement rows for the items go with them (ON DELETE CASCADE, 0025).
  DELETE FROM public.inventory_items WHERE product_id = _product;
  DELETE FROM public.products WHERE id = _product;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'delete_product', jsonb_build_object(
    'product', _product, 'brand', pr.brand, 'model', pr.model, 'variant', pr.variant,
    'branch', pr.branch_id, 'items', v_item_count, 'purchases_deleted', v_purchases_deleted,
    'reason', trim(_reason)));
END $$;

REVOKE ALL ON FUNCTION public.delete_product(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_product(uuid, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 3. delete_sale — delete a sale and everything that only exists because of
--    it. The return itself is always done by return_sale (0040); this
--    function only deletes, and only after the sale is returned.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_sale(_sale uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  s public.sales;
  fc public.finance_cases;
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF NOT public.can_write_hq(auth.uid()) AND NOT public.can_approve_branch(auth.uid(), s.branch_id) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN RAISE EXCEPTION 'Reason is required'; END IF;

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
    'total', s.total, 'paid', s.paid, 'reason', trim(_reason)));
END $$;

REVOKE ALL ON FUNCTION public.delete_sale(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_sale(uuid, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 4. delete_purchase — delete a purchase and its cash-book rows. The IMEI
--    items stay on the shelf, unlinked from the purchase.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_purchase(_purchase uuid, _reason text)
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
    'reason', trim(_reason)));
END $$;

REVOKE ALL ON FUNCTION public.delete_purchase(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_purchase(uuid, text) TO authenticated;
