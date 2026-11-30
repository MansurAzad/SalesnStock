-- 0032 — let admins enable branch staff product creation and purchasing
ALTER TABLE public.app_settings
  ADD COLUMN IF NOT EXISTS allow_staff_product_creation boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS allow_staff_purchasing boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.can_staff_create_product(_uid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(
    (SELECT s.allow_staff_product_creation FROM public.app_settings s WHERE s.id = 1),
    false
  )
  AND public.user_branch(_uid) IS NOT NULL
  AND public.can_operate_branch(_uid, public.user_branch(_uid))
$$;

CREATE OR REPLACE FUNCTION public.can_staff_purchase(_uid uuid, _branch uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(
    (SELECT s.allow_staff_purchasing FROM public.app_settings s WHERE s.id = 1),
    false
  )
  AND public.can_operate_branch(_uid, _branch)
$$;

REVOKE ALL ON FUNCTION public.can_staff_create_product(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.can_staff_purchase(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_staff_create_product(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.can_staff_purchase(uuid, uuid) TO authenticated;

DROP POLICY IF EXISTS "hq insert products" ON public.products;
CREATE POLICY "hq or enabled staff insert products" ON public.products
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT public.can_write_hq((SELECT auth.uid())))
    OR public.can_staff_create_product((SELECT auth.uid()))
  );

CREATE OR REPLACE FUNCTION public.create_purchase(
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
BEGIN
  IF NOT public.can_write_hq(auth.uid())
     AND NOT public.can_approve_branch(auth.uid(), _branch)
     AND NOT public.can_staff_purchase(auth.uid(), _branch) THEN
    RAISE EXCEPTION 'Not allowed to purchase for this branch';
  END IF;
  IF jsonb_array_length(coalesce(_items, '[]'::jsonb)) = 0 THEN
    RAISE EXCEPTION 'No items';
  END IF;
  SELECT string_agg(i.imei, ', ') INTO dup
  FROM public.inventory_items i
  WHERE i.imei IN (SELECT x->>'imei' FROM jsonb_array_elements(_items) x);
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
    INSERT INTO public.inventory_items(product_id, branch_id, imei, imei2, purchase_price, supplier)
    VALUES (
      (e->>'product_id')::uuid,
      _branch,
      e->>'imei',
      nullif(e->>'imei2', ''),
      (e->>'cost')::numeric,
      (SELECT name FROM public.suppliers WHERE id = _supplier)
    )
    RETURNING id INTO it_id;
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

CREATE OR REPLACE FUNCTION public.pay_supplier(_purchase uuid, _amount numeric, _method text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE p public.purchases;
BEGIN
  SELECT * INTO p FROM public.purchases WHERE id = _purchase FOR UPDATE;
  IF p.id IS NULL THEN RAISE EXCEPTION 'Purchase not found'; END IF;
  IF NOT public.can_write_hq(auth.uid())
     AND NOT public.can_approve_branch(auth.uid(), p.branch_id)
     AND NOT public.can_staff_purchase(auth.uid(), p.branch_id) THEN
    RAISE EXCEPTION 'Not allowed to pay this supplier';
  END IF;
  IF _amount <= 0 OR _amount > p.total - p.returned - p.paid THEN
    RAISE EXCEPTION 'Amount exceeds supplier due';
  END IF;
  UPDATE public.purchases SET paid = paid + _amount WHERE id = _purchase;
  INSERT INTO public.purchase_payments(purchase_id, amount, method, created_by)
  VALUES (_purchase, _amount, coalesce(_method, 'cash'), auth.uid());
  INSERT INTO public.transactions(branch_id, kind, category, amount, note, ref_id, created_by)
  VALUES (p.branch_id, 'expense', 'Purchase payment', _amount, 'Supplier payment', _purchase, auth.uid());
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'pay_supplier', jsonb_build_object('purchase', _purchase, 'amount', _amount));
END;
$$;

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
    INSERT INTO public.transactions(branch_id, kind, category, amount, note, ref_id, created_by)
    VALUES (
      p.branch_id,
      'income',
      'Supplier refund',
      p.paid - (p.total - p.returned - pi.cost),
      'Purchase return refund',
      p.id,
      auth.uid()
    );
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

-- Preserve the existing audited reset flow but restore feature flags to safe defaults
-- when the administrator selects a factory reset.
DO $$
BEGIN
  IF to_regprocedure('public.reset_admin_data_before_staff_flags(text,text)') IS NULL THEN
    EXECUTE 'ALTER FUNCTION public.reset_admin_data(text, text) RENAME TO reset_admin_data_before_staff_flags';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.reset_admin_data_before_staff_flags(text, text)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.reset_admin_data(_scope text, _confirmation text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_result jsonb;
BEGIN
  v_result := public.reset_admin_data_before_staff_flags(_scope, _confirmation);
  IF lower(trim(coalesce(_scope, ''))) = 'factory' THEN
    UPDATE public.app_settings
    SET allow_staff_product_creation = false,
        allow_staff_purchasing = false,
        updated_at = now()
    WHERE id = 1;
  END IF;
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.reset_admin_data(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reset_admin_data(text, text) TO authenticated;
