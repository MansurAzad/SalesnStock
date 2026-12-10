-- 0075 — full-CRUD Phase 2: supplier-return restore bug + L-7
-- (plan §4.6, §3.1 #8).
--
-- Two bugs that have been open since the audit, both about
-- purchases.returned / purchases.paid drifting away from the rows
-- they are supposed to summarise:
--
--   (a) Restore bug (§3.1 #8). return_purchase_item (0032) marks the
--       phone 'returned', sets its purchase_items line returned=true
--       and raises purchases.returned by the line's cost. But the way
--       back — 'Add back to stock' in inventory.tsx, which calls
--       adjust_inventory 'add' (0025) — only flips the phone to
--       in_stock. purchases.returned never comes back down, so the
--       supplier due (total - returned - paid) stays understated
--       forever. FIX, chosen design (plan §4.6 allows either this or
--       a new restore_supplier_returned_item RPC): fix it inside
--       adjust_inventory 'add' itself, because that is the only path
--       a phone returns to stock and the button already calls it — a
--       separate RPC would duplicate the flow and leave the existing
--       button still writing the bug. When the restored phone has a
--       purchase_items line with returned=true, the line goes back to
--       false and purchases.returned drops by that line's cost. A
--       phone written off by adjust_inventory 'remove' has no such
--       line, so its round-trip is untouched. The supplier refund
--       already paid out on the return (if any) stays as history —
--       real money that came back is not un-happened by restocking.
--   (b) L-7. return_purchase_item refunds an overpaid purchase by
--       writing a 'Supplier refund' income row and lowering
--       purchases.paid — but it writes no purchase_payments row, so
--       the payments sum drifts away from purchases.paid. FIX:
--       the return now writes a reversing purchase_payments row for
--       exactly the refunded amount (negative), so the sum of
--       purchase_payments always equals purchases.paid again. A
--       negative row needs the amount CHECK widened first (0004
--       wrote CHECK (amount > 0)); it now reads CHECK (amount <> 0)
--       under the same constraint name. The reversing row's method is
--       'cash', matching the 'Supplier refund' transactions row it
--       mirrors (that row takes the transactions default). Reversal
--       rows are system bookkeeping: 0074's edit/delete RPCs refuse
--       them, and the UI labels them as a supplier refund instead of
--       a payment.
--
-- Both functions below are the 0032 / 0025 bodies reproduced verbatim
-- except for the marked additions — same signatures, same permission
-- rules, same vouchers — so CREATE OR REPLACE suffices (no DROP).

-- ------------------------------------------------- (b) widen the CHECK
-- 0004's inline CHECK is auto-named purchase_payments_amount_check.
ALTER TABLE public.purchase_payments DROP CONSTRAINT IF EXISTS purchase_payments_amount_check;
ALTER TABLE public.purchase_payments ADD CONSTRAINT purchase_payments_amount_check
  CHECK (amount <> 0);

-- --------------------------------------- (b) return_purchase_item
CREATE OR REPLACE FUNCTION public.return_purchase_item(_purchase_item uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  pi public.purchase_items;
  p public.purchases;
  st text;
  v_refund numeric;
BEGIN
  SELECT * INTO pi FROM public.purchase_items WHERE id = _purchase_item FOR UPDATE;
  IF pi.id IS NULL OR pi.returned THEN RAISE EXCEPTION 'Item not found or already returned'; END IF;
  SELECT * INTO p FROM public.purchases WHERE id = pi.purchase_id FOR UPDATE;
  IF NOT public.can_write_hq(auth.uid())
     AND NOT public.can_approve_branch(auth.uid(), p.branch_id)
     AND NOT public.can_staff_purchase(auth.uid(), p.branch_id) THEN
    RAISE EXCEPTION 'Not allowed to return this purchase item';
  END IF;
  SELECT status INTO st FROM public.inventory_items WHERE id = pi.item_id;
  IF st <> 'in_stock' THEN RAISE EXCEPTION 'Only in-stock items can be returned to supplier'; END IF;
  UPDATE public.inventory_items SET status = 'returned' WHERE id = pi.item_id;
  UPDATE public.purchase_items SET returned = true WHERE id = _purchase_item;
  UPDATE public.purchases SET returned = returned + pi.cost WHERE id = p.id;
  IF p.paid > p.total - p.returned - pi.cost THEN
    v_refund := p.paid - (p.total - p.returned - pi.cost);
    INSERT INTO public.transactions(branch_id, kind, category, amount, note, ref_id, created_by)
    VALUES (
      p.branch_id,
      'income',
      'Supplier refund',
      v_refund,
      'Purchase return refund',
      p.id,
      auth.uid()
    );
    -- L-7: the refund lowers purchases.paid, so the payments table
    -- needs the same movement or its sum drifts from paid. A
    -- negative (reversing) row for exactly the refunded amount keeps
    -- sum(purchase_payments) = purchases.paid at all times.
    INSERT INTO public.purchase_payments(purchase_id, amount, method, created_by)
    VALUES (p.id, -v_refund, 'cash', auth.uid());
    UPDATE public.purchases SET paid = total - returned WHERE id = p.id;
  END IF;
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (
    auth.uid(),
    'purchase_return',
    jsonb_build_object('purchase', p.id, 'item', pi.item_id, 'cost', pi.cost)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.return_purchase_item(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.return_purchase_item(uuid) TO authenticated;

-- ------------------------------------------- (a) adjust_inventory
-- 0025 body, verbatim except for the restore fix in the 'add' branch
-- (marked below) and the audit details carrying it.
CREATE OR REPLACE FUNCTION public.adjust_inventory(_item uuid, _direction text, _reason text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  i public.inventory_items;
  v_no text;
  pi public.purchase_items;
  v_pur public.purchases;
  v_restored jsonb := NULL;
BEGIN
  IF _direction NOT IN ('add','remove') THEN RAISE EXCEPTION 'Direction must be add or remove'; END IF;
  IF coalesce(trim(_reason), '') = '' THEN RAISE EXCEPTION 'A reason is required for a stock adjustment'; END IF;
  SELECT * INTO i FROM public.inventory_items WHERE id = _item FOR UPDATE;
  IF i.id IS NULL THEN RAISE EXCEPTION 'Item not found'; END IF;
  IF NOT public.can_approve_branch(auth.uid(), i.branch_id) THEN
    RAISE EXCEPTION 'Only the branch manager or admin can adjust stock';
  END IF;
  v_no := 'ADJ-' || to_char(now(), 'YYMMDD') || '-' || substr(gen_random_uuid()::text, 1, 6);
  IF _direction = 'remove' THEN
    IF i.status = 'sold' THEN RAISE EXCEPTION 'That phone is already sold — use a sales return instead'; END IF;
    IF i.status = 'in_transit' THEN RAISE EXCEPTION 'That phone is between branches — receive or cancel the transfer first'; END IF;
    IF i.status = 'damaged' THEN RAISE EXCEPTION 'That phone is already on a damage voucher'; END IF;
    IF i.status = 'returned' THEN RAISE EXCEPTION 'That phone is already out of stock'; END IF;
    PERFORM public.inventory_movement_context('adjustment', trim(_reason), v_no);
    UPDATE public.inventory_items SET status = 'returned' WHERE id = _item;
  ELSE
    IF i.status <> 'returned' THEN
      RAISE EXCEPTION 'Only a phone that was written off can be added back — damage and sales have their own vouchers';
    END IF;
    PERFORM public.inventory_movement_context('adjustment', trim(_reason), v_no);
    UPDATE public.inventory_items SET status = 'in_stock' WHERE id = _item;
    -- Restore-bug fix (§3.1 #8): a phone that was returned to the
    -- supplier carries a purchase_items line with returned=true and
    -- its cost sitting in purchases.returned. Bringing it back to
    -- stock un-returns the line and drops the cost out of
    -- purchases.returned again. A write-off ('remove') has no such
    -- line, so its round-trip changes nothing here.
    SELECT * INTO pi FROM public.purchase_items
     WHERE item_id = _item AND returned = true
     ORDER BY id LIMIT 1 FOR UPDATE;
    IF pi.id IS NOT NULL THEN
      SELECT * INTO v_pur FROM public.purchases WHERE id = pi.purchase_id FOR UPDATE;
      IF v_pur.returned - pi.cost < 0 THEN
        RAISE EXCEPTION 'Purchase returned total % is less than the line cost % — refusing to restore', v_pur.returned, pi.cost;
      END IF;
      UPDATE public.purchase_items SET returned = false WHERE id = pi.id;
      UPDATE public.purchases SET returned = returned - pi.cost WHERE id = pi.purchase_id;
      v_restored := jsonb_build_object(
        'purchase', pi.purchase_id, 'purchase_item', pi.id, 'cost', pi.cost
      );
    END IF;
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'adjust_inventory', jsonb_build_object(
      'item', _item, 'imei', i.imei, 'direction', _direction, 'reason', trim(_reason), 'voucher', v_no,
      'purchase_return_restored', v_restored));
  RETURN v_no;
END $$;
REVOKE ALL ON FUNCTION public.adjust_inventory(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.adjust_inventory(uuid, text, text) TO authenticated;

-- ----------------------------------------------------------------- guards
-- Fail loudly if any piece did not land, instead of silently passing
-- while the return/restore fix has no server side.
DO $$
DECLARE
  v_def text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'return_purchase_item'
  ) THEN
    RAISE EXCEPTION '0075 NOT APPLIED: return_purchase_item() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'adjust_inventory'
  ) THEN
    RAISE EXCEPTION '0075 NOT APPLIED: adjust_inventory() is missing';
  END IF;
  -- The amount CHECK must allow a negative (reversing) row now.
  -- pg_get_constraintdef renders the literal as (0)::numeric.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.purchase_payments'::regclass
       AND pg_get_constraintdef(oid) ILIKE '%amount <> (0)%'
  ) THEN
    RAISE EXCEPTION '0075 NOT APPLIED: purchase_payments amount CHECK does not allow negative rows';
  END IF;
  SELECT pg_get_functiondef(oid) INTO v_def FROM pg_proc
   WHERE pronamespace = 'public'::regnamespace AND proname = 'return_purchase_item';
  IF v_def NOT LIKE '%INSERT INTO public.purchase_payments%' THEN
    RAISE EXCEPTION '0075 NOT APPLIED: return_purchase_item() writes no reversing purchase_payments row';
  END IF;
  SELECT pg_get_functiondef(oid) INTO v_def FROM pg_proc
   WHERE pronamespace = 'public'::regnamespace AND proname = 'adjust_inventory';
  IF v_def NOT LIKE '%purchase_return_restored%' THEN
    RAISE EXCEPTION '0075 NOT APPLIED: adjust_inventory() has no supplier-return restore fix';
  END IF;
  RAISE NOTICE '0075 guard: return_purchase_item() L-7 row + adjust_inventory() restore fix + negative-amount CHECK present';
END $$;
