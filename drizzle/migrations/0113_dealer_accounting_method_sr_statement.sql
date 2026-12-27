-- 0113 — dealer-house small accounting-fix package (user approved
-- 2026-12-27): supplier payment method in the cash book, accessory
-- sale payment method, unified SR income statement.
--
-- Additive only. Brand-shop Accounts page code is untouched; Daily
-- Cash already counts only method='cash' rows as drawer cash, so
-- writing the TRUE method on the cash-book row is the whole fix —
-- bKash/Nagad/bank/card/rocket/online/cheque money stops inflating
-- (or deflating) the physical cash drawer, and accounting/bank
-- reconciliation (method nets in acct_subledger_totals) follow.
--
-- 1) Supplier payment/advance: supplier_apply_entry now writes
--    method + reference on its ONE cash-book row (it wrote neither,
--    so every supplier payment landed as 'cash'). Rebate/credit
--    note stay non-cash (payable reduction only, no cash-book row).
--    Cheque pending = no money effect (unchanged); clear writes the
--    row with method='cheque'; bounce of a CLEARED cheque now
--    reverses the money effect (allocations, purchase_payments and
--    the cash-book row) and frees the reserved allocations.
--    Historical rows: backfilled ONLY where the link is unambiguous
--    (entry.transaction_id, or exactly one matching cash-book row
--    by ref_id+amount+category). Ambiguous rows are left as-is and
--    counted in the NOTICE. Live preview 2026-12-27: 0 supplier
--    entries, 0 accessory sales — nothing to rewrite live.
-- 2) Accessory sale: payment method selectable (default cash),
--    reference + cheque fields on the movement and the cash-book
--    row; cheque pending/clear/bounce; Super Admin payment edit;
--    reversal copies method/reference; offline queue kind
--    'accessory_sale' carries method+reference through sync.
-- 3) SR unified income statement RPC: collection commission +
--    policy SR incentive (direct brand vs via dealer house) +
--    payouts, one statement, no double counting (policy via dealer
--    house is never also commission; direct-brand money is shown
--    separately and never dealer payable).

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- ------------------------------------------------------------ columns
ALTER TABLE public.transactions
  ADD COLUMN IF NOT EXISTS reference text;

ALTER TABLE public.accessory_movements
  ADD COLUMN IF NOT EXISTS payment_method text
    CHECK (payment_method IN ('cash','bkash','nagad','bank',
           'cheque','rocket','card','online')),
  ADD COLUMN IF NOT EXISTS payment_status text NOT NULL
    DEFAULT 'cleared'
    CHECK (payment_status IN ('cleared','pending','bounced')),
  ADD COLUMN IF NOT EXISTS cheque_no text,
  ADD COLUMN IF NOT EXISTS cheque_date date;

GRANT SELECT (payment_method, payment_status, cheque_no, cheque_date)
  ON public.accessory_movements TO authenticated;

-- Historical accessory sales were always booked cash (0095 hard-coded
-- 'cash'), so labelling them cash is a statement of fact, not a guess.
UPDATE public.accessory_movements
   SET payment_method = 'cash'
 WHERE movement_type = 'sale' AND payment_method IS NULL;

-- ------------------------------------------------- historical backfill
DO $$
DECLARE v_linked integer; v_single integer; v_left integer;
BEGIN
  -- Unambiguous: the entry points at its own cash-book row.
  UPDATE public.transactions t
     SET method = e.method,
         reference = coalesce(t.reference, e.reference, e.cheque_no)
    FROM public.supplier_account_entries e
   WHERE t.id = e.transaction_id
     AND e.kind IN ('payment','advance')
     AND e.method IS NOT NULL
     AND (t.method <> e.method
          OR (t.reference IS NULL
              AND coalesce(e.reference, e.cheque_no) IS NOT NULL));
  GET DIAGNOSTICS v_linked = ROW_COUNT;

  -- Unambiguous: exactly one cash-book row matches ref+amount+kind.
  UPDATE public.transactions t
     SET method = e.method,
         reference = coalesce(t.reference, e.reference, e.cheque_no),
         ref_id = e.id
    FROM public.supplier_account_entries e
   WHERE e.transaction_id IS NULL
     AND e.kind IN ('payment','advance')
     AND e.status = 'cleared'
     AND e.method IS NOT NULL
     AND t.ref_id = e.id
     AND t.kind = 'expense'
     AND t.category IN ('Purchase payment','Supplier advance')
     AND t.amount = e.amount
     AND (SELECT count(*) FROM public.transactions x
           WHERE x.ref_id = e.id AND x.kind = 'expense'
             AND x.category IN ('Purchase payment',
                                'Supplier advance')) = 1
     AND (t.method <> e.method
          OR (t.reference IS NULL
              AND coalesce(e.reference, e.cheque_no) IS NOT NULL));
  GET DIAGNOSTICS v_single = ROW_COUNT;

  SELECT count(*) INTO v_left
    FROM public.supplier_account_entries e
    JOIN public.transactions t ON t.id = e.transaction_id
   WHERE e.method IS NOT NULL AND t.method <> e.method;
  RAISE NOTICE
    '0113 supplier backfill: % linked rows, % single-match rows, % still mismatched (left untouched)',
    v_linked, v_single, v_left;

  -- Accessory cash-book rows gain their movement reference.
  UPDATE public.transactions t
     SET reference = coalesce(t.reference, m.reference, m.cheque_no)
    FROM public.accessory_movements m
   WHERE t.id = m.transaction_id
     AND t.reference IS NULL
     AND coalesce(m.reference, m.cheque_no) IS NOT NULL;
END $$;

-- ------------------------------------------- cash-book method trigger
-- Backup net (0049 body + supplier-entry and accessory-movement
-- sources + reference fill). Explicit writers below already pass the
-- method; this keeps any other path from silently booking cash.
CREATE OR REPLACE FUNCTION public.transactions_fill_method()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE m text; r text;
BEGIN
  IF NEW.ref_id IS NOT NULL
     AND NEW.category NOT IN ('Sale refund', 'Supplier refund') THEN
    SELECT payment_method INTO m FROM public.sales
     WHERE id = NEW.ref_id;
    IF m IS NULL THEN
      SELECT method INTO m FROM public.expenses WHERE id = NEW.ref_id;
    END IF;
    IF m IS NULL THEN
      SELECT method, coalesce(reference, cheque_no) INTO m, r
        FROM public.supplier_account_entries WHERE id = NEW.ref_id;
    END IF;
    IF m IS NULL THEN
      SELECT payment_method, coalesce(reference, cheque_no)
        INTO m, r
        FROM public.accessory_movements WHERE id = NEW.ref_id;
    END IF;
    IF m IS NULL THEN
      SELECT method INTO m FROM public.purchase_payments
       WHERE purchase_id = NEW.ref_id
       ORDER BY created_at DESC LIMIT 1;
    END IF;
    IF m IS NOT NULL AND m <> 'cash' THEN NEW.method := m; END IF;
    IF NEW.reference IS NULL AND r IS NOT NULL THEN
      NEW.reference := r;
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS tr_transactions_fill_method
  ON public.transactions;
CREATE TRIGGER tr_transactions_fill_method
  BEFORE INSERT ON public.transactions
  FOR EACH ROW EXECUTE FUNCTION public.transactions_fill_method();

-- ------------------------------------------------ supplier apply (fix)
-- 0094 body; only the cash-book INSERT gains method + reference, and
-- a non-cheque entry books on its entry_date (a backdated bKash
-- payment belongs to that day's book, not today's). A cheque books
-- when it clears (now), never on the cheque/entry date.
CREATE OR REPLACE FUNCTION public.supplier_apply_entry(_entry uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  e public.supplier_account_entries;
  v_plan jsonb;
  a jsonb;
  v_tx uuid;
BEGIN
  SELECT * INTO e FROM public.supplier_account_entries
   WHERE id = _entry FOR UPDATE;
  IF e.id IS NULL OR e.status <> 'cleared' OR e.kind = 'opening' THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.supplier_entry_allocations
                  WHERE entry_id = _entry) THEN
    v_plan := public.supplier_fifo_plan(e.supplier_id, e.amount, e.id);
    FOR a IN SELECT * FROM jsonb_array_elements(v_plan) LOOP
      INSERT INTO public.supplier_entry_allocations
        (entry_id, purchase_id, allocation_type, amount)
      VALUES (_entry, nullif(a->>'purchase_id','')::uuid,
              a->>'type', (a->>'amount')::numeric);
    END LOOP;
  END IF;
  FOR a IN
    SELECT to_jsonb(x) FROM public.supplier_entry_allocations x
     WHERE x.entry_id = _entry AND x.allocation_type = 'purchase'
  LOOP
    UPDATE public.purchases
       SET paid = paid + (a->>'amount')::numeric
     WHERE id = (a->>'purchase_id')::uuid;
    INSERT INTO public.purchase_payments
      (purchase_id, amount, method, created_by, supplier_entry_id)
    VALUES ((a->>'purchase_id')::uuid, (a->>'amount')::numeric,
            coalesce(e.method, 'cash'), e.created_by, _entry);
  END LOOP;
  IF e.kind IN ('payment','advance') AND e.transaction_id IS NULL THEN
    IF e.branch_id IS NULL THEN
      RAISE EXCEPTION 'Paying branch is required for supplier payment';
    END IF;
    INSERT INTO public.transactions
      (branch_id, kind, category, amount, note, ref_id, method,
       reference, created_by, created_at)
    VALUES (e.branch_id, 'expense',
            CASE WHEN e.kind = 'advance' THEN 'Supplier advance'
                 ELSE 'Purchase payment' END,
            e.amount,
            'Supplier ' || e.kind || ' ' || e.voucher_no
              || coalesce(' — ' || e.note, ''),
            _entry, coalesce(e.method, 'cash'),
            coalesce(e.reference, e.cheque_no), e.created_by,
            CASE WHEN e.method = 'cheque' THEN now()
                 ELSE (e.entry_date + time '12:00')
                      AT TIME ZONE 'Asia/Dhaka' END)
    RETURNING id INTO v_tx;
    UPDATE public.supplier_account_entries
       SET transaction_id = v_tx, updated_at = now()
     WHERE id = _entry;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.supplier_apply_entry(uuid)
  FROM PUBLIC, anon, authenticated;

-- Supplier cheque clear/bounce. Pending -> cleared applies the
-- money; pending -> bounced frees the reserved allocations with no
-- money effect; cleared -> bounced REVERSES the money effect
-- (payable, allocations, purchase_payments, cash-book row) so the
-- due comes back exactly as before the cheque.
CREATE OR REPLACE FUNCTION public.set_supplier_cheque_status(
  _entry uuid, _status text, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE e public.supplier_account_entries;
BEGIN
  IF NOT public.can_manage_supplier_accounts(auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;
  IF _status NOT IN ('cleared','bounced') THEN
    RAISE EXCEPTION 'Invalid cheque status';
  END IF;
  SELECT * INTO e FROM public.supplier_account_entries
   WHERE id = _entry FOR UPDATE;
  IF e.id IS NULL OR e.method <> 'cheque' THEN
    RAISE EXCEPTION 'Cheque not found';
  END IF;
  IF _status = 'cleared' THEN
    IF e.status <> 'pending' THEN
      RAISE EXCEPTION 'Cheque is not pending';
    END IF;
    UPDATE public.supplier_account_entries
       SET status = 'cleared', updated_at = now() WHERE id = _entry;
    PERFORM public.supplier_apply_entry(_entry);
  ELSE
    IF e.status = 'bounced' THEN
      RAISE EXCEPTION 'Cheque already bounced';
    END IF;
    IF coalesce(trim(_reason), '') = '' THEN
      RAISE EXCEPTION 'A reason is required when a cheque bounces';
    END IF;
    -- Reverse first while status still says cleared/pending:
    -- cleared undoes money; pending only frees reserved slices.
    PERFORM public.supplier_reverse_entry(_entry, false);
    UPDATE public.supplier_account_entries
       SET status = 'bounced', transaction_id = NULL,
           updated_at = now()
     WHERE id = _entry;
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'supplier_cheque_' || _status,
          jsonb_build_object('entry', _entry, 'amount', e.amount,
                             'from_status', e.status,
                             'reason', _reason));
END $$;
REVOKE ALL ON FUNCTION public.set_supplier_cheque_status(uuid, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_supplier_cheque_status(uuid, text, text)
  TO authenticated;

-- Super Admin edit keeps method/status consistent: editing a cleared
-- entry INTO cheque makes it pending (money reversed, allocations
-- reserved, no cash-book row until clear); editing a pending cheque
-- into another method clears it at once; a bounced entry stays
-- bounced (record a fresh payment instead of resurrecting it).
CREATE OR REPLACE FUNCTION public.update_supplier_entry(
  _entry uuid, _amount numeric, _method text, _date date,
  _reference text, _cheque_no text, _cheque_date date, _note text,
  _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  e public.supplier_account_entries; v_old jsonb; v_plan jsonb;
  a jsonb; v_method text; v_status text;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can edit supplier entries';
  END IF;
  IF coalesce(trim(_reason),'') = '' THEN
    RAISE EXCEPTION 'Reason is required';
  END IF;
  IF _amount IS NULL OR _amount <= 0 THEN
    RAISE EXCEPTION 'Invalid amount';
  END IF;
  SELECT * INTO e FROM public.supplier_account_entries
   WHERE id = _entry FOR UPDATE;
  IF e.id IS NULL OR e.kind = 'opening' THEN
    RAISE EXCEPTION 'Entry not found';
  END IF;
  v_method := coalesce(nullif(_method,''), e.method);
  IF v_method NOT IN ('cash','bkash','nagad','bank','cheque',
                      'rocket','card','online') THEN
    RAISE EXCEPTION 'Invalid payment method';
  END IF;
  v_status := CASE
    WHEN e.status = 'bounced' THEN 'bounced'
    WHEN v_method = 'cheque' AND e.method = 'cheque'
         AND e.status = 'cleared' THEN 'cleared'
    WHEN v_method = 'cheque' THEN 'pending'
    ELSE 'cleared' END;
  v_old := to_jsonb(e);
  PERFORM public.supplier_reverse_entry(_entry, false);
  UPDATE public.supplier_account_entries SET
    amount = _amount,
    method = v_method,
    entry_date = coalesce(_date, entry_date),
    reference = nullif(_reference,''),
    cheque_no = CASE WHEN v_method = 'cheque'
                     THEN nullif(_cheque_no,'') END,
    cheque_date = CASE WHEN v_method = 'cheque'
                       THEN _cheque_date END,
    note = nullif(_note,''),
    status = v_status,
    transaction_id = NULL,
    updated_at = now()
   WHERE id = _entry
   RETURNING * INTO e;
  IF e.status = 'pending' THEN
    v_plan := public.supplier_fifo_plan(e.supplier_id, e.amount, e.id);
    FOR a IN SELECT * FROM jsonb_array_elements(v_plan) LOOP
      INSERT INTO public.supplier_entry_allocations
        (entry_id, purchase_id, allocation_type, amount)
      VALUES (e.id, nullif(a->>'purchase_id','')::uuid,
              a->>'type', (a->>'amount')::numeric);
    END LOOP;
  ELSIF e.status = 'cleared' THEN
    PERFORM public.supplier_apply_entry(_entry);
  END IF;
  PERFORM public.audit_crud_edit('update_supplier_entry', _entry, v_old,
    (SELECT to_jsonb(x) FROM public.supplier_account_entries x
      WHERE id = _entry), _reason);
END $$;
REVOKE ALL ON FUNCTION public.update_supplier_entry(
  uuid, numeric, text, date, text, text, date, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_supplier_entry(
  uuid, numeric, text, date, text, text, date, text, text)
  TO authenticated;

-- ------------------------------------------------------ accessory sale
-- Full movement body (0095) + payment method/reference/cheque on a
-- sale. Internal: the two public overloads below wrap it, so every
-- existing caller keeps working and defaults to cash.
CREATE OR REPLACE FUNCTION public.record_accessory_movement_v2(
  _product_id uuid, _branch_id uuid, _kind text, _qty integer,
  _unit_cost numeric, _sale_price numeric, _to_branch_id uuid,
  _reference text, _reason text, _payment_method text,
  _cheque_no text, _cheque_date date)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  p public.products%ROWTYPE;
  v_id uuid := gen_random_uuid();
  v_group uuid;
  v_avg numeric;
  v_price numeric;
  v_txn uuid;
  v_method text := coalesce(nullif(trim(coalesce(_payment_method,'')), ''),
                            'cash');
  v_status text;
BEGIN
  IF _kind = 'adjust' THEN
    _kind := CASE WHEN coalesce(_qty, 0) < 0
                  THEN 'adjust_out' ELSE 'adjust_in' END;
    _qty := abs(_qty);
  END IF;
  IF _kind NOT IN ('opening','in','out','sale','transfer','damage',
                   'restore','adjust_in','adjust_out') THEN
    RAISE EXCEPTION 'Invalid accessory movement type %',
      coalesce(_kind, '(null)');
  END IF;
  IF coalesce(_qty, 0) <= 0 THEN
    RAISE EXCEPTION 'Quantity must be greater than zero';
  END IF;
  IF coalesce(_unit_cost, 0) < 0 OR coalesce(_sale_price, 0) < 0 THEN
    RAISE EXCEPTION 'Cost / sale price cannot be negative';
  END IF;
  IF _kind = 'sale' AND v_method NOT IN
     ('cash','bkash','nagad','bank','cheque','rocket','card',
      'online') THEN
    RAISE EXCEPTION 'Invalid payment method %', v_method;
  END IF;
  v_status := CASE WHEN _kind = 'sale' AND v_method = 'cheque'
                   THEN 'pending' ELSE 'cleared' END;
  SELECT * INTO p FROM public.products WHERE id = _product_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  IF p.kind <> 'accessory' THEN
    RAISE EXCEPTION 'Quantity stock is for accessory products only (% is %)',
      p.model, p.kind;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.branches WHERE id = _branch_id) THEN
    RAISE EXCEPTION 'Branch not found';
  END IF;
  IF NOT (public.is_dealer_approver(auth.uid())
          OR public.can_operate_branch(auth.uid(), _branch_id)) THEN
    RAISE EXCEPTION 'Not allowed to move accessory stock in this branch'
      USING ERRCODE = '42501';
  END IF;

  IF _kind = 'transfer' THEN
    IF _to_branch_id IS NULL OR _to_branch_id = _branch_id THEN
      RAISE EXCEPTION 'Transfer needs a different destination branch';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.branches
                    WHERE id = _to_branch_id) THEN
      RAISE EXCEPTION 'Destination branch not found';
    END IF;
    IF NOT (public.is_dealer_approver(auth.uid())
            OR public.can_operate_branch(auth.uid(), _to_branch_id)) THEN
      RAISE EXCEPTION 'Not allowed to transfer into that branch'
        USING ERRCODE = '42501';
    END IF;
    v_group := gen_random_uuid();
    IF _branch_id < _to_branch_id THEN
      v_avg := public.accessory_apply_delta(
        _product_id, _branch_id, -_qty, 0, NULL);
      PERFORM public.accessory_apply_delta(
        _product_id, _to_branch_id, _qty, 0, v_avg);
    ELSE
      PERFORM public.accessory_apply_delta(
        _product_id, _to_branch_id, 0, 0, NULL);
      v_avg := public.accessory_apply_delta(
        _product_id, _branch_id, -_qty, 0, NULL);
      PERFORM public.accessory_apply_delta(
        _product_id, _to_branch_id, _qty, 0, v_avg);
    END IF;
    INSERT INTO public.accessory_movements (
      id, product_id, branch_id, movement_type, qty_delta,
      damaged_delta, unit_cost, reference, reason, transfer_group,
      created_by)
    VALUES (v_id, _product_id, _branch_id, 'transfer', -_qty, 0, v_avg,
            nullif(trim(coalesce(_reference, '')), ''),
            nullif(trim(coalesce(_reason, '')), ''), v_group,
            auth.uid());
    INSERT INTO public.accessory_movements (
      product_id, branch_id, movement_type, qty_delta, damaged_delta,
      unit_cost, reference, reason, transfer_group, created_by)
    VALUES (_product_id, _to_branch_id, 'transfer', _qty, 0, v_avg,
            nullif(trim(coalesce(_reference, '')), ''),
            nullif(trim(coalesce(_reason, '')), ''), v_group,
            auth.uid());
  ELSIF _kind IN ('opening', 'in', 'adjust_in') THEN
    v_avg := public.accessory_apply_delta(
      _product_id, _branch_id, _qty, 0, _unit_cost);
    INSERT INTO public.accessory_movements (
      id, product_id, branch_id, movement_type, qty_delta,
      damaged_delta, unit_cost, reference, reason, created_by)
    VALUES (v_id, _product_id, _branch_id, _kind, _qty, 0,
            coalesce(_unit_cost, v_avg),
            nullif(trim(coalesce(_reference, '')), ''),
            nullif(trim(coalesce(_reason, '')), ''), auth.uid());
  ELSIF _kind = 'damage' THEN
    v_avg := public.accessory_apply_delta(
      _product_id, _branch_id, -_qty, _qty, NULL);
    INSERT INTO public.accessory_movements (
      id, product_id, branch_id, movement_type, qty_delta,
      damaged_delta, unit_cost, reference, reason, created_by)
    VALUES (v_id, _product_id, _branch_id, 'damage', -_qty, _qty, v_avg,
            nullif(trim(coalesce(_reference, '')), ''),
            nullif(trim(coalesce(_reason, '')), ''), auth.uid());
  ELSIF _kind = 'restore' THEN
    v_avg := public.accessory_apply_delta(
      _product_id, _branch_id, _qty, -_qty, NULL);
    INSERT INTO public.accessory_movements (
      id, product_id, branch_id, movement_type, qty_delta,
      damaged_delta, unit_cost, reference, reason, created_by)
    VALUES (v_id, _product_id, _branch_id, 'restore', _qty, -_qty, v_avg,
            nullif(trim(coalesce(_reference, '')), ''),
            nullif(trim(coalesce(_reason, '')), ''), auth.uid());
  ELSE  -- out / sale / adjust_out
    v_avg := public.accessory_apply_delta(
      _product_id, _branch_id, -_qty, 0, NULL);
    IF _kind = 'sale' THEN
      v_price := coalesce(nullif(_sale_price, 0), p.sale_price);
      IF coalesce(v_price, 0) <= 0 THEN
        RAISE EXCEPTION 'Accessory sale needs a sale price';
      END IF;
      -- Cheque pending still books the income row with method
      -- 'cheque' (POS cheque pattern): Daily Cash counts only cash,
      -- so the drawer is right, and a bounce writes the exact
      -- opposite row. Clear/bounce below track the cheque itself.
      INSERT INTO public.transactions (
        branch_id, kind, category, amount, note, ref_id, method,
        reference, created_by)
      VALUES (_branch_id, 'income', 'Accessory sale', _qty * v_price,
              'Accessory sale: ' || p.brand || ' ' || p.model
                || ' x' || _qty
                || coalesce(' · ' || nullif(trim(_reference), ''), ''),
              v_id, v_method,
              coalesce(nullif(trim(coalesce(_reference,'')), ''),
                       nullif(trim(coalesce(_cheque_no,'')), '')),
              auth.uid())
      RETURNING id INTO v_txn;
    END IF;
    INSERT INTO public.accessory_movements (
      id, product_id, branch_id, movement_type, qty_delta,
      damaged_delta, unit_cost, sale_price, reference, reason,
      transaction_id, payment_method, payment_status, cheque_no,
      cheque_date, created_by)
    VALUES (v_id, _product_id, _branch_id, _kind, -_qty, 0, v_avg,
            CASE WHEN _kind = 'sale' THEN v_price END,
            nullif(trim(coalesce(_reference, '')), ''),
            nullif(trim(coalesce(_reason, '')), ''), v_txn,
            CASE WHEN _kind = 'sale' THEN v_method END,
            v_status,
            CASE WHEN _kind = 'sale' AND v_method = 'cheque'
                 THEN nullif(trim(coalesce(_cheque_no,'')), '') END,
            CASE WHEN _kind = 'sale' AND v_method = 'cheque'
                 THEN _cheque_date END,
            auth.uid());
  END IF;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'record_accessory_movement',
          jsonb_build_object('movement', v_id, 'product', _product_id,
                             'branch', _branch_id, 'type', _kind,
                             'qty', _qty, 'to_branch_id', _to_branch_id,
                             'reference', _reference,
                             'payment_method',
                               CASE WHEN _kind = 'sale'
                                    THEN v_method END,
                             'payment_status', v_status,
                             'reason', _reason));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.record_accessory_movement_v2(
  uuid, uuid, text, integer, numeric, numeric, uuid, text, text,
  text, text, date)
  FROM PUBLIC, anon, authenticated;

-- Existing 9-arg signature: cash default, exactly as before.
CREATE OR REPLACE FUNCTION public.record_accessory_movement(
  _product_id uuid, _branch_id uuid, _kind text, _qty integer,
  _unit_cost numeric, _sale_price numeric, _to_branch_id uuid,
  _reference text, _reason text)
RETURNS uuid
LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  SELECT public.record_accessory_movement_v2(
    _product_id, _branch_id, _kind, _qty, _unit_cost, _sale_price,
    _to_branch_id, _reference, _reason, 'cash', NULL, NULL)
$$;
REVOKE ALL ON FUNCTION public.record_accessory_movement(
  uuid, uuid, text, integer, numeric, numeric, uuid, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_accessory_movement(
  uuid, uuid, text, integer, numeric, numeric, uuid, text, text)
  TO authenticated;

-- Dialog shape with payment method (0113) + the old 7-arg shape.
CREATE OR REPLACE FUNCTION public.record_accessory_movement(
  _product_id uuid, _branch_id uuid, _kind text, _qty integer,
  _to_branch_id uuid, _moved_on date, _note text,
  _payment_method text, _reference text, _cheque_no text,
  _cheque_date date)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_id uuid;
BEGIN
  v_id := public.record_accessory_movement_v2(
    _product_id, _branch_id, _kind, _qty, NULL, NULL,
    _to_branch_id, _reference, _note, _payment_method,
    _cheque_no, _cheque_date);
  IF _moved_on IS NOT NULL THEN
    UPDATE public.accessory_movements SET moved_on = _moved_on
     WHERE id = v_id
        OR (transfer_group IS NOT NULL AND transfer_group = (
              SELECT transfer_group FROM public.accessory_movements
               WHERE id = v_id));
    UPDATE public.transactions
       SET created_at =
         (_moved_on + time '12:00') AT TIME ZONE 'Asia/Dhaka'
     WHERE id = (SELECT transaction_id
                   FROM public.accessory_movements WHERE id = v_id);
  END IF;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.record_accessory_movement(
  uuid, uuid, text, integer, uuid, date, text, text, text, text, date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_accessory_movement(
  uuid, uuid, text, integer, uuid, date, text, text, text, text, date)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.record_accessory_movement(
  _product_id uuid, _branch_id uuid, _kind text, _qty integer,
  _to_branch_id uuid, _moved_on date, _note text)
RETURNS uuid
LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  SELECT public.record_accessory_movement(
    _product_id, _branch_id, _kind, _qty, _to_branch_id, _moved_on,
    _note, 'cash', NULL, NULL, NULL)
$$;
REVOKE ALL ON FUNCTION public.record_accessory_movement(
  uuid, uuid, text, integer, uuid, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_accessory_movement(
  uuid, uuid, text, integer, uuid, date, text) TO authenticated;

-- Accessory cheque clear/bounce. Bounce writes the exact opposite
-- cash-book row (method cheque, same reference); stock stays out —
-- the goods are with the customer and the money is now due, which
-- the audit row + bounced status make visible. Reversing the whole
-- sale (Super Admin) is the path when goods come back.
CREATE OR REPLACE FUNCTION public.set_accessory_cheque_status(
  _movement uuid, _status text, _reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE m public.accessory_movements%ROWTYPE; v_txn uuid;
BEGIN
  IF _status NOT IN ('cleared','bounced') THEN
    RAISE EXCEPTION 'Invalid cheque status';
  END IF;
  SELECT * INTO m FROM public.accessory_movements
   WHERE id = _movement FOR UPDATE;
  IF NOT FOUND OR m.movement_type <> 'sale'
     OR m.payment_method <> 'cheque' OR m.reverses_id IS NOT NULL THEN
    RAISE EXCEPTION 'Accessory cheque sale not found';
  END IF;
  IF NOT (public.is_dealer_approver(auth.uid())
          OR public.can_operate_branch(auth.uid(), m.branch_id)) THEN
    RAISE EXCEPTION 'Not allowed for this branch'
      USING ERRCODE = '42501';
  END IF;
  IF _status = 'cleared' THEN
    IF m.payment_status <> 'pending' THEN
      RAISE EXCEPTION 'Cheque is not pending';
    END IF;
    UPDATE public.accessory_movements
       SET payment_status = 'cleared' WHERE id = _movement;
  ELSE
    IF m.payment_status = 'bounced' THEN
      RAISE EXCEPTION 'Cheque already bounced';
    END IF;
    IF coalesce(trim(_reason), '') = '' THEN
      RAISE EXCEPTION 'A reason is required when a cheque bounces';
    END IF;
    IF m.transaction_id IS NOT NULL THEN
      INSERT INTO public.transactions (
        branch_id, kind, category, amount, note, ref_id, method,
        reference, created_by)
      SELECT branch_id, 'expense', 'Accessory sale cheque bounce',
             amount,
             'Accessory cheque bounced · ' || trim(_reason),
             m.id, 'cheque', reference, auth.uid()
        FROM public.transactions WHERE id = m.transaction_id
      RETURNING id INTO v_txn;
    END IF;
    UPDATE public.accessory_movements
       SET payment_status = 'bounced' WHERE id = _movement;
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'accessory_cheque_' || _status,
          jsonb_build_object('movement', _movement,
                             'from_status', m.payment_status,
                             'reversal_transaction', v_txn,
                             'reason', _reason));
END $$;
REVOKE ALL ON FUNCTION public.set_accessory_cheque_status(
  uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_accessory_cheque_status(
  uuid, text, text) TO authenticated;

-- Super Admin correction of an accessory sale's payment method /
-- reference (e.g. bKash taken but booked cash). Movement and
-- cash-book row move together; a bounced cheque sale is final.
CREATE OR REPLACE FUNCTION public.update_accessory_sale_payment(
  _movement uuid, _method text, _reference text, _cheque_no text,
  _cheque_date date, _reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE m public.accessory_movements%ROWTYPE; v_old jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can edit an accessory sale payment'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;
  IF _method NOT IN ('cash','bkash','nagad','bank','cheque',
                     'rocket','card','online') THEN
    RAISE EXCEPTION 'Invalid payment method %', coalesce(_method,'');
  END IF;
  SELECT * INTO m FROM public.accessory_movements
   WHERE id = _movement FOR UPDATE;
  IF NOT FOUND OR m.movement_type <> 'sale'
     OR m.reverses_id IS NOT NULL OR m.reversed_by IS NOT NULL THEN
    RAISE EXCEPTION 'Accessory sale not found';
  END IF;
  IF m.payment_status = 'bounced' THEN
    RAISE EXCEPTION 'A bounced cheque sale cannot be edited — reverse it instead';
  END IF;
  v_old := to_jsonb(m);
  UPDATE public.accessory_movements SET
    payment_method = _method,
    payment_status = CASE
      WHEN _method = 'cheque' AND m.payment_method = 'cheque'
           AND m.payment_status = 'cleared' THEN 'cleared'
      WHEN _method = 'cheque' THEN 'pending'
      ELSE 'cleared' END,
    reference = nullif(trim(coalesce(_reference,'')), ''),
    cheque_no = CASE WHEN _method = 'cheque'
                     THEN nullif(trim(coalesce(_cheque_no,'')), '')
                END,
    cheque_date = CASE WHEN _method = 'cheque'
                       THEN _cheque_date END
   WHERE id = _movement;
  IF m.transaction_id IS NOT NULL THEN
    UPDATE public.transactions SET
      method = _method,
      reference = coalesce(
        nullif(trim(coalesce(_reference,'')), ''),
        nullif(trim(coalesce(_cheque_no,'')), ''))
     WHERE id = m.transaction_id;
  END IF;
  PERFORM public.audit_crud_edit(
    'update_accessory_sale_payment', _movement, v_old,
    (SELECT to_jsonb(x) FROM public.accessory_movements x
      WHERE id = _movement), _reason);
END $$;
REVOKE ALL ON FUNCTION public.update_accessory_sale_payment(
  uuid, text, text, text, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_accessory_sale_payment(
  uuid, text, text, text, date, text) TO authenticated;

-- Reversal (0095 body): the opposite cash-book row and the reversal
-- movement now carry the original method + reference, so a bKash
-- accessory sale reverses out of bKash, never out of the drawer.
CREATE OR REPLACE FUNCTION public.reverse_accessory_movement(
  _movement_id uuid, _reason text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  m public.accessory_movements%ROWTYPE;
  leg public.accessory_movements%ROWTYPE;
  v_first uuid;
  v_txn uuid;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can reverse accessory movements'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to reverse a movement';
  END IF;
  SELECT * INTO m FROM public.accessory_movements
   WHERE id = _movement_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Accessory movement not found'; END IF;
  IF m.reverses_id IS NOT NULL THEN
    RAISE EXCEPTION 'A reversal movement cannot itself be reversed';
  END IF;
  IF m.reversed_by IS NOT NULL THEN
    RAISE EXCEPTION 'This movement was already reversed';
  END IF;

  FOR leg IN
    SELECT * FROM public.accessory_movements
     WHERE id = _movement_id
        OR (m.transfer_group IS NOT NULL
            AND transfer_group = m.transfer_group)
     ORDER BY branch_id
     FOR UPDATE
  LOOP
    IF leg.reversed_by IS NOT NULL THEN
      RAISE EXCEPTION 'This movement was already reversed';
    END IF;
    PERFORM public.accessory_apply_delta(
      leg.product_id, leg.branch_id, -leg.qty_delta,
      -leg.damaged_delta, NULL);
    v_txn := NULL;
    IF leg.transaction_id IS NOT NULL
       AND leg.payment_status <> 'bounced' THEN
      INSERT INTO public.transactions (
        branch_id, kind, category, amount, note, ref_id, method,
        reference, created_by)
      SELECT branch_id,
             CASE WHEN kind = 'income' THEN 'expense' ELSE 'income' END,
             'Accessory sale reversal', amount,
             'Reversal of accessory sale · ' || trim(_reason),
             leg.id, method, reference, auth.uid()
        FROM public.transactions WHERE id = leg.transaction_id
      RETURNING id INTO v_txn;
    END IF;
    INSERT INTO public.accessory_movements (
      product_id, branch_id, movement_type, qty_delta, damaged_delta,
      unit_cost, sale_price, reference, reason, transaction_id,
      transfer_group, reverses_id, payment_method, payment_status,
      cheque_no, cheque_date, created_by)
    VALUES (leg.product_id, leg.branch_id, leg.movement_type,
            -leg.qty_delta, -leg.damaged_delta, leg.unit_cost,
            leg.sale_price, leg.reference, trim(_reason), v_txn,
            leg.transfer_group, leg.id, leg.payment_method,
            'cleared', leg.cheque_no, leg.cheque_date, auth.uid())
    RETURNING id INTO v_first;
    UPDATE public.accessory_movements
       SET reversed_by = auth.uid(), reversed_at = now()
     WHERE id = leg.id;
  END LOOP;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'reverse_accessory_movement',
          jsonb_build_object('movement', _movement_id,
                             'type', m.movement_type,
                             'reason', trim(_reason)));
  RETURN v_first;
END $$;
REVOKE ALL ON FUNCTION public.reverse_accessory_movement(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reverse_accessory_movement(uuid, text)
  TO authenticated;

-- ------------------------------------------- offline accessory sale
DO $$
DECLARE v_con name;
BEGIN
  SELECT conname INTO v_con FROM pg_constraint
   WHERE conrelid = 'public.offline_ops'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%kind%'
     AND pg_get_constraintdef(oid) LIKE '%sale%';
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.offline_ops DROP CONSTRAINT %I',
                   v_con);
  END IF;
END $$;
ALTER TABLE public.offline_ops ADD CONSTRAINT offline_ops_kind_check
  CHECK (status IN ('conflict', 'claimed')
         OR kind IN ('sale', 'kisti', 'expense',
                     'retailer_credit_sale', 'retailer_collection',
                     'accessory_sale'));

-- apply_offline_op: 0111 body + accessory_sale branch (payload
-- mirrors the dialog RPC, method + reference included) + the 0087
-- 30-day/future guard restored at the top (0111's replacement had
-- dropped it).
CREATE OR REPLACE FUNCTION public.apply_offline_op(
  _client_ref uuid, _kind text, _payload jsonb, _queued_at timestamptz, _device text, _actor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE prev public.offline_ops; res jsonb; br uuid; cust uuid; sale_id uuid; st text; v_claimed boolean; v_move uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF _actor IS NOT NULL AND _actor <> auth.uid() THEN
    RAISE EXCEPTION 'This queue belongs to another account';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.offline_ops
                  WHERE client_ref = _client_ref) THEN
    IF _queued_at IS NULL
       OR _queued_at < now() - interval '30 days' THEN
      RAISE EXCEPTION 'This offline entry is more than 30 days old and can no longer be synced — enter it manually with today''s date and inform an admin'
        USING ERRCODE = '22023';
    END IF;
    IF _queued_at > now() + interval '1 day' THEN
      RAISE EXCEPTION 'This offline entry is dated in the future — check the device clock and sync again'
        USING ERRCODE = '22023';
    END IF;
  END IF;
  br := nullif(_payload->>'branch','')::uuid;
  IF br IS NULL AND _kind IN ('retailer_credit_sale',
                              'retailer_collection') THEN
    br := public.dealer_house_branch();
  END IF;

  INSERT INTO public.offline_ops(client_ref, user_id, branch_id, kind, payload, device, queued_at, status)
  VALUES (_client_ref, auth.uid(), br, _kind, _payload, _device, _queued_at, 'claimed')
  ON CONFLICT (client_ref) DO NOTHING;
  v_claimed := FOUND;
  WHILE NOT v_claimed LOOP
    SELECT * INTO prev FROM public.offline_ops WHERE client_ref = _client_ref FOR UPDATE;
    IF NOT FOUND THEN
      INSERT INTO public.offline_ops(client_ref, user_id, branch_id, kind, payload, device, queued_at, status)
      VALUES (_client_ref, auth.uid(), br, _kind, _payload, _device, _queued_at, 'claimed')
      ON CONFLICT (client_ref) DO NOTHING;
      v_claimed := FOUND;
      CONTINUE;
    END IF;
    IF prev.status = 'claimed' THEN
      RETURN jsonb_build_object('status', 'conflict', 'error', 'This offline operation is already being replayed by another session');
    END IF;
    RETURN jsonb_build_object('status', prev.status, 'result', prev.result, 'error', prev.error);
  END LOOP;

  PERFORM public.set_offline_replay(_queued_at, auth.uid());

  BEGIN
    IF _kind = 'sale' THEN
      cust := nullif(_payload->>'customer','')::uuid;
      IF cust IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.customers WHERE id = cust AND branch_id = br) THEN
        cust := NULL;
      END IF;
      IF cust IS NULL AND coalesce(_payload->>'phone','') <> '' THEN
        IF NOT public.can_operate_branch(auth.uid(), br) THEN RAISE EXCEPTION 'Not allowed for this branch'; END IF;
        SELECT id INTO cust FROM public.customers WHERE phone = _payload->>'phone' AND branch_id = br ORDER BY created_at LIMIT 1;
        IF cust IS NULL THEN
          INSERT INTO public.customers(branch_id, name, phone, nid)
          VALUES (br, coalesce(nullif(_payload->>'cust_name',''), _payload->>'phone'), _payload->>'phone', nullif(_payload->>'nid',''))
          RETURNING id INTO cust;
        END IF;
      END IF;
      sale_id := public.create_sale(br, cust, _payload->'items', coalesce((_payload->>'discount')::numeric,0),
        coalesce((_payload->>'paid')::numeric,0), _payload->>'method', _payload->>'sale_type',
        nullif(_payload->>'months','')::int, nullif(_payload->>'discount_reason',''));
      res := jsonb_build_object('sale_id', sale_id);
    ELSIF _kind = 'kisti' THEN
      SELECT branch_id INTO br FROM public.installments WHERE id = (_payload->>'inst')::uuid;
      PERFORM public.pay_installment((_payload->>'inst')::uuid, (_payload->>'amount')::numeric,
        coalesce(nullif(_payload->>'method',''), 'cash'));
      res := '{}'::jsonb;
    ELSIF _kind = 'expense' THEN
      st := public.submit_expense(br, _payload->>'category', (_payload->>'amount')::numeric, (_payload->>'date')::date,
        _payload->>'method', coalesce(_payload->>'note',''), coalesce(_payload->>'attachment',''),
        nullif(_payload->>'bill_no',''));
      res := jsonb_build_object('expense_voucher', st);
    ELSIF _kind = 'retailer_credit_sale' THEN
      res := public.offline_apply_retailer_credit_sale(_payload, NULL)
             || jsonb_build_object('kind', _kind,
                                   'client_ref', _client_ref);
    ELSIF _kind = 'retailer_collection' THEN
      res := public.record_retailer_collection(
        nullif(_payload->>'assignment','')::uuid,
        (_payload->>'amount')::numeric,
        _payload->>'method',
        nullif(trim(coalesce(_payload->>'reference','')), ''),
        nullif(_payload->>'collected_on','')::date,
        CASE WHEN _payload->'allocations' IS NULL
                  OR _payload->'allocations' = 'null'::jsonb
             THEN NULL ELSE _payload->'allocations' END,
        nullif(trim(coalesce(_payload->>'note','')), ''),
        nullif(trim(coalesce(_payload->>'cheque_no','')), ''),
        nullif(_payload->>'cheque_date','')::date)
        || jsonb_build_object('kind', _kind,
                              'client_ref', _client_ref);
    ELSIF _kind = 'accessory_sale' THEN
      -- Public dialog RPC: branch permission, stock and method are
      -- re-checked at sync; method + reference ride the payload.
      v_move := public.record_accessory_movement(
        nullif(_payload->>'product','')::uuid,
        coalesce(br, nullif(_payload->>'branch','')::uuid),
        'sale',
        coalesce((_payload->>'qty')::integer, 0),
        NULL,
        nullif(_payload->>'moved_on','')::date,
        nullif(trim(coalesce(_payload->>'note','')), ''),
        coalesce(nullif(_payload->>'method',''), 'cash'),
        nullif(trim(coalesce(_payload->>'reference','')), ''),
        nullif(trim(coalesce(_payload->>'cheque_no','')), ''),
        nullif(_payload->>'cheque_date','')::date);
      res := jsonb_build_object('kind', _kind,
                                'client_ref', _client_ref,
                                'movement_id', v_move);
    ELSE
      RAISE EXCEPTION 'Unknown offline action';
    END IF;
  EXCEPTION WHEN OTHERS THEN
    PERFORM public.clear_offline_replay();
    UPDATE public.offline_ops SET status = 'conflict', error = SQLERRM, synced_at = now()
     WHERE client_ref = _client_ref;
    INSERT INTO public.audit_logs(user_id, action, details)
    VALUES (auth.uid(), 'offline_conflict', jsonb_build_object('kind', _kind, 'error', SQLERRM, 'queued_at', _queued_at, 'device', _device));
    RETURN jsonb_build_object('status', 'conflict', 'error', SQLERRM);
  END;

  PERFORM public.clear_offline_replay();
  UPDATE public.offline_ops SET status = 'applied', result = res, synced_at = now()
   WHERE client_ref = _client_ref;
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'offline_sync', jsonb_build_object('kind', _kind, 'client_ref', _client_ref,
           'queued_at', _queued_at, 'result', res));
  RETURN jsonb_build_object('status', 'applied', 'result', res);
END $$;
REVOKE ALL ON FUNCTION public.apply_offline_op(uuid, text, jsonb, timestamptz, text, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_offline_op(uuid, text, jsonb, timestamptz, text, uuid)
  TO authenticated;

-- ------------------------------------------- SR income statement
-- One statement per SR: (a) retailer-collection commission
-- accrued/paid/payable, (b) policy SR incentive split by route —
-- direct brand (brand pays the SR; tracked, never dealer payable)
-- vs via dealer house (accrued -> claim -> brand bank receipt ->
-- paid to SR -> payable), (c) payouts in the period. Earned total
-- counts each taka once: commission and policy are separate
-- accrual tables and a via-dealer-house policy taka is never also
-- commission. Payable + ageing are as of _to over ALL accruals up
-- to _to (not just the period), so an old unpaid taka never hides
-- behind a date filter. Roles: the SR themself, or
-- super_admin/dealer_admin/dealer_manager/accountant (the existing
-- retailer-reader bound minus auditor/owner); branch_manager and
-- other SRs get nothing.
CREATE OR REPLACE FUNCTION public.sr_income_statement(
  _sr uuid, _from date, _to date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_from date := coalesce(_from, '2000-01-01'::date);
  v_to date := coalesce(_to,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
  v_name text;
  v jsonb;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not signed in' USING ERRCODE = '42501';
  END IF;
  IF _sr IS NULL THEN
    RAISE EXCEPTION 'Select an SR';
  END IF;
  IF v_to < v_from THEN
    RAISE EXCEPTION 'End date is before start date';
  END IF;
  IF NOT (auth.uid() = _sr
          OR EXISTS (SELECT 1 FROM public.user_roles
                      WHERE user_id = auth.uid()
                        AND role IN ('super_admin','dealer_admin',
                                     'dealer_manager',
                                     'accountant'))) THEN
    RAISE EXCEPTION 'Not allowed to read this SR statement'
      USING ERRCODE = '42501';
  END IF;
  SELECT coalesce(nullif(trim(full_name), ''), email, 'SR')
    INTO v_name FROM public.profiles WHERE id = _sr;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'SR not found';
  END IF;

  WITH comm AS (
    SELECT * FROM public.sr_commission_accruals
     WHERE sr_user_id = _sr AND status <> 'void'
  ), pol AS (
    SELECT * FROM public.policy_accruals
     WHERE sr_user_id = _sr AND beneficiary = 'sr'
       AND status NOT IN ('reversed','rejected')
  ), comm_period AS (
    SELECT * FROM comm
     WHERE (created_at AT TIME ZONE 'Asia/Dhaka')::date
           BETWEEN v_from AND v_to
  ), pol_period AS (
    SELECT * FROM pol WHERE sale_date BETWEEN v_from AND v_to
  ), payable_rows AS (
    SELECT (created_at AT TIME ZONE 'Asia/Dhaka')::date AS d,
           amount - paid_amount AS due
      FROM comm
     WHERE (created_at AT TIME ZONE 'Asia/Dhaka')::date <= v_to
       AND amount > paid_amount
    UNION ALL
    SELECT sale_date, amount - paid_out_amount
      FROM pol
     WHERE sale_date <= v_to AND sr_route = 'via_dealer_house'
       AND amount > paid_out_amount
  )
  SELECT jsonb_build_object(
    'sr', jsonb_build_object('id', _sr, 'name', v_name),
    'from', v_from, 'to', v_to,
    'commission', jsonb_build_object(
      'accrued', coalesce((SELECT sum(amount) FROM comm_period), 0),
      'paid', coalesce((SELECT sum(paid_amount) FROM comm_period), 0),
      'payable', coalesce((SELECT sum(amount - paid_amount)
                             FROM comm_period), 0),
      'count', (SELECT count(*) FROM comm_period)),
    'policy_direct', jsonb_build_object(
      'accrued', coalesce((SELECT sum(amount) FROM pol_period
                            WHERE sr_route = 'direct_brand'), 0),
      'paid_by_brand', coalesce((SELECT sum(paid_out_amount)
                                   FROM pol_period
                                  WHERE sr_route = 'direct_brand'), 0),
      'payable_by_brand', coalesce(
        (SELECT sum(amount - paid_out_amount) FROM pol_period
          WHERE sr_route = 'direct_brand'), 0),
      'count', (SELECT count(*) FROM pol_period
                 WHERE sr_route = 'direct_brand')),
    'policy_via', jsonb_build_object(
      'accrued', coalesce((SELECT sum(amount) FROM pol_period
                            WHERE sr_route = 'via_dealer_house'), 0),
      'claim_submitted', coalesce(
        (SELECT sum(amount) FROM pol_period
          WHERE sr_route = 'via_dealer_house'
            AND claim_id IS NOT NULL), 0),
      'brand_received', coalesce(
        (SELECT sum(brand_received_amount) FROM pol_period
          WHERE sr_route = 'via_dealer_house'), 0),
      'paid', coalesce((SELECT sum(paid_out_amount) FROM pol_period
                         WHERE sr_route = 'via_dealer_house'), 0),
      'payable', coalesce(
        (SELECT sum(amount - paid_out_amount) FROM pol_period
          WHERE sr_route = 'via_dealer_house'), 0),
      'count', (SELECT count(*) FROM pol_period
                 WHERE sr_route = 'via_dealer_house')),
    'payouts', jsonb_build_object(
      'commission_paid', coalesce(
        (SELECT sum(amount) FROM public.sr_commission_payouts
          WHERE sr_user_id = _sr AND status = 'active'
            AND paid_on BETWEEN v_from AND v_to), 0),
      'policy_paid', coalesce(
        (SELECT sum(st.amount) FROM public.policy_settlements st
          JOIN pol ON pol.id = st.accrual_id
          WHERE st.kind = 'sr_payout'
            AND st.settled_on BETWEEN v_from AND v_to), 0),
      'policy_direct_paid', coalesce(
        (SELECT sum(st.amount) FROM public.policy_settlements st
          JOIN pol ON pol.id = st.accrual_id
          WHERE st.kind = 'brand_direct_sr'
            AND st.settled_on BETWEEN v_from AND v_to), 0)),
    'payable_as_of', jsonb_build_object(
      'commission', coalesce(
        (SELECT sum(amount - paid_amount) FROM comm
          WHERE (created_at AT TIME ZONE 'Asia/Dhaka')::date <= v_to),
        0),
      'policy_via', coalesce(
        (SELECT sum(amount - paid_out_amount) FROM pol
          WHERE sale_date <= v_to
            AND sr_route = 'via_dealer_house'), 0),
      'total', coalesce((SELECT sum(due) FROM payable_rows), 0)),
    'ageing', jsonb_build_object(
      'd0_30', coalesce((SELECT sum(due) FROM payable_rows
                          WHERE v_to - d <= 30), 0),
      'd31_60', coalesce((SELECT sum(due) FROM payable_rows
                           WHERE v_to - d BETWEEN 31 AND 60), 0),
      'd61_90', coalesce((SELECT sum(due) FROM payable_rows
                           WHERE v_to - d BETWEEN 61 AND 90), 0),
      'd90_plus', coalesce((SELECT sum(due) FROM payable_rows
                             WHERE v_to - d > 90), 0)),
    'lines', coalesce((
      SELECT jsonb_agg(line ORDER BY line->>'date', line->>'kind')
        FROM (
          SELECT jsonb_build_object(
            'date', (created_at AT TIME ZONE 'Asia/Dhaka')::date,
            'kind', 'commission',
            'label', 'Retailer collection commission',
            'amount', amount, 'paid', paid_amount,
            'payable', amount - paid_amount,
            'status', status) AS line
            FROM comm_period
          UNION ALL
          SELECT jsonb_build_object(
            'date', sale_date,
            'kind', CASE WHEN sr_route = 'direct_brand'
                         THEN 'policy_direct' ELSE 'policy_via' END,
            'label', brand || ' policy incentive'
              || coalesce(' · ' || imei, ''),
            'amount', amount, 'paid', paid_out_amount,
            'payable', amount - paid_out_amount,
            'brand_received', brand_received_amount,
            'status', status)
            FROM pol_period
          UNION ALL
          SELECT jsonb_build_object(
            'date', paid_on, 'kind', 'payout',
            'label', 'Commission payout ' || voucher_no
              || ' (' || method || ')',
            'amount', -amount, 'paid', amount, 'payable', 0,
            'status', status)
            FROM public.sr_commission_payouts
           WHERE sr_user_id = _sr AND status = 'active'
             AND paid_on BETWEEN v_from AND v_to
          UNION ALL
          SELECT jsonb_build_object(
            'date', st.settled_on, 'kind', 'payout',
            'label', CASE WHEN st.kind = 'brand_direct_sr'
                          THEN 'Policy paid direct by brand'
                          ELSE 'Policy incentive payout' END
              || ' (' || st.method || ')',
            'amount', -st.amount, 'paid', st.amount, 'payable', 0,
            'status', 'settled')
            FROM public.policy_settlements st
            JOIN pol ON pol.id = st.accrual_id
           WHERE st.kind IN ('sr_payout','brand_direct_sr')
             AND st.settled_on BETWEEN v_from AND v_to
        ) lines), '[]'::jsonb)
  ) INTO v;
  RETURN v || jsonb_build_object(
    'totals', jsonb_build_object(
      'earned',
        (v->'commission'->>'accrued')::numeric
        + (v->'policy_direct'->>'accrued')::numeric
        + (v->'policy_via'->>'accrued')::numeric,
      'paid_in_period',
        (v->'payouts'->>'commission_paid')::numeric
        + (v->'payouts'->>'policy_paid')::numeric
        + (v->'payouts'->>'policy_direct_paid')::numeric,
      'payable_as_of', (v->'payable_as_of'->>'total')::numeric));
END $$;
REVOKE ALL ON FUNCTION public.sr_income_statement(uuid, date, date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sr_income_statement(uuid, date, date)
  TO authenticated;

-- ------------------------------------------------------------- guard
DO $$
DECLARE v_def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO v_def FROM pg_constraint
   WHERE conrelid = 'public.offline_ops'::regclass
     AND conname = 'offline_ops_kind_check';
  IF v_def IS NULL OR v_def NOT LIKE '%accessory_sale%' THEN
    RAISE EXCEPTION '0113 NOT APPLIED: offline kind CHECK missing accessory_sale';
  END IF;
  IF to_regprocedure('public.sr_income_statement(uuid,date,date)')
       IS NULL
     OR to_regprocedure(
       'public.record_accessory_movement(uuid,uuid,text,integer,uuid,date,text,text,text,text,date)')
       IS NULL
     OR to_regprocedure(
       'public.set_accessory_cheque_status(uuid,text,text)') IS NULL
     OR to_regprocedure(
       'public.update_accessory_sale_payment(uuid,text,text,text,date,text)')
       IS NULL THEN
    RAISE EXCEPTION '0113 NOT APPLIED: missing 0113 RPCs';
  END IF;
  IF has_function_privilege('authenticated',
       'public.record_accessory_movement_v2(uuid,uuid,text,integer,numeric,numeric,uuid,text,text,text,text,date)',
       'EXECUTE')
     OR has_function_privilege('anon',
       'public.sr_income_statement(uuid,date,date)', 'EXECUTE') THEN
    RAISE EXCEPTION '0113 NOT APPLIED: internal/anon privileges wrong';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public'
                    AND table_name = 'transactions'
                    AND column_name = 'reference')
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public'
                       AND table_name = 'accessory_movements'
                       AND column_name = 'payment_method') THEN
    RAISE EXCEPTION '0113 NOT APPLIED: method/reference columns missing';
  END IF;
  RAISE NOTICE '0113 guard: supplier/accessory method + SR statement present';
END $$;
