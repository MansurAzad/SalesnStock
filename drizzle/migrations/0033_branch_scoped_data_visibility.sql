-- 0033 — keep branch-owned catalogue records and branch selectors isolated
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS branch_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.products'::regclass
      AND conname = 'products_branch_id_fkey'
  ) THEN
    ALTER TABLE public.products
      ADD CONSTRAINT products_branch_id_fkey
      FOREIGN KEY (branch_id) REFERENCES public.branches(id) ON DELETE SET NULL;
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_products_branch_id ON public.products(branch_id);
CREATE INDEX IF NOT EXISTS idx_inventory_items_product_branch
  ON public.inventory_items(product_id, branch_id);

-- Existing product rows were global catalogue entries. Give each branch its own
-- row for every model it already carries, so its prices and reorder level stay local.
DO $$
DECLARE
  item record;
  branch_product uuid;
BEGIN
  FOR item IN
    SELECT DISTINCT p.id AS product_id, i.branch_id
    FROM public.products p
    JOIN public.inventory_items i ON i.product_id = p.id
    WHERE p.branch_id IS DISTINCT FROM i.branch_id
    ORDER BY p.id, i.branch_id
  LOOP
    INSERT INTO public.products (
      brand, model, variant, kind, purchase_price, sale_price, min_stock, created_at, branch_id
    )
    SELECT p.brand, p.model, p.variant, p.kind, p.purchase_price, p.sale_price, p.min_stock,
           p.created_at, item.branch_id
    FROM public.products p
    WHERE p.id = item.product_id
    RETURNING id INTO branch_product;

    UPDATE public.inventory_items
    SET product_id = branch_product
    WHERE product_id = item.product_id AND branch_id = item.branch_id;

    UPDATE public.inventory_movements
    SET product_id = branch_product
    WHERE product_id = item.product_id AND branch_id = item.branch_id;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.is_hq(_uid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.can_write_hq(_uid)
    OR (
      public.user_branch(_uid) IS NULL
      AND EXISTS (
        SELECT 1
        FROM public.user_roles
        WHERE user_id = _uid AND role IN ('accountant', 'auditor')
      )
    )
$$;

ALTER POLICY "read branches" ON public.branches
  USING (public.can_access_branch((SELECT auth.uid()), id));

CREATE OR REPLACE FUNCTION public.can_access_product(_uid uuid, _product uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.is_hq(_uid)
    OR EXISTS (
      SELECT 1
      FROM public.products p
      WHERE p.id = _product
        AND public.can_access_branch(_uid, p.branch_id)
    )
    OR EXISTS (
      SELECT 1
      FROM public.inventory_items i
      WHERE i.product_id = _product
        AND public.can_access_branch(_uid, i.branch_id)
    )
    OR EXISTS (
      SELECT 1
      FROM public.transfer_items ti
      JOIN public.stock_transfers t ON t.id = ti.transfer_id
      JOIN public.inventory_items i ON i.id = ti.item_id
      WHERE i.product_id = _product
        AND t.status = 'in_transit'
        AND public.can_access_branch(_uid, t.to_branch_id)
    )
$$;

REVOKE ALL ON FUNCTION public.can_access_product(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_access_product(uuid, uuid) TO authenticated;

ALTER POLICY "read products" ON public.products
  USING (public.can_access_product((SELECT auth.uid()), id));

CREATE OR REPLACE FUNCTION public.low_stock_products(_branch uuid)
RETURNS TABLE(
  product_id uuid, brand text, model text, variant text,
  min_stock integer, in_stock integer, shortage integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE b uuid;
BEGIN
  b := _branch;
  IF b IS NULL THEN
    IF public.is_hq(auth.uid()) THEN
      b := NULL;
    ELSE
      b := public.user_branch(auth.uid());
      IF b IS NULL THEN RAISE EXCEPTION 'No branch is assigned to your account'; END IF;
    END IF;
  ELSIF NOT public.can_access_branch(auth.uid(), b) THEN
    RAISE EXCEPTION 'Not allowed for this branch';
  END IF;

  RETURN QUERY
  WITH counted AS (
    SELECT p.id AS pid, p.brand, p.model, p.variant, p.min_stock,
           (SELECT count(*)::integer FROM public.inventory_items i
             WHERE i.product_id = p.id
               AND i.status = 'in_stock'
               AND (b IS NULL OR i.branch_id = b)) AS qty
      FROM public.products p
     WHERE p.min_stock > 0
       AND (b IS NULL OR p.branch_id = b OR EXISTS (
         SELECT 1 FROM public.inventory_items i
         WHERE i.product_id = p.id AND i.branch_id = b
       ))
  )
  SELECT c.pid, c.brand, c.model, c.variant, c.min_stock, c.qty,
         (c.min_stock - c.qty)::integer
    FROM counted c
   WHERE c.qty < c.min_stock
   ORDER BY (c.min_stock - c.qty) DESC, c.brand, c.model;
END
$$;
REVOKE ALL ON FUNCTION public.low_stock_products(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.low_stock_products(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.ensure_branch_product(_product uuid, _branch uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  source public.products;
  destination uuid;
BEGIN
  IF _branch IS NULL THEN
    RAISE EXCEPTION 'A branch is required for this product';
  END IF;

  SELECT * INTO source FROM public.products WHERE id = _product;
  IF source.id IS NULL THEN
    RAISE EXCEPTION 'Product not found';
  END IF;
  IF source.branch_id IS NOT DISTINCT FROM _branch THEN
    RETURN source.id;
  END IF;

  SELECT p.id INTO destination
  FROM public.products p
  WHERE p.branch_id = _branch
    AND p.brand = source.brand
    AND p.model = source.model
    AND p.variant IS NOT DISTINCT FROM source.variant
    AND p.kind = source.kind
    AND p.purchase_price = source.purchase_price
    AND p.sale_price = source.sale_price
    AND p.min_stock = source.min_stock
  ORDER BY p.created_at, p.id
  LIMIT 1;
  IF destination IS NOT NULL THEN
    RETURN destination;
  END IF;

  INSERT INTO public.products (
    brand, model, variant, kind, purchase_price, sale_price, min_stock, branch_id
  )
  VALUES (
    source.brand, source.model, source.variant, source.kind,
    source.purchase_price, source.sale_price, source.min_stock, _branch
  )
  RETURNING id INTO destination;
  RETURN destination;
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_branch_product(uuid, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.receive_transfer(_transfer uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  t public.stock_transfers;
  stock record;
  branch_product uuid;
BEGIN
  SELECT * INTO t FROM public.stock_transfers WHERE id = _transfer FOR UPDATE;
  IF t.id IS NULL OR t.status <> 'in_transit' THEN
    RAISE EXCEPTION 'Transfer not in transit';
  END IF;
  IF NOT public.can_operate_branch(auth.uid(), t.to_branch_id) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;

  FOR stock IN
    SELECT i.id, i.product_id
    FROM public.transfer_items ti
    JOIN public.inventory_items i ON i.id = ti.item_id
    WHERE ti.transfer_id = _transfer
    ORDER BY i.id
    FOR UPDATE OF i
  LOOP
    branch_product := public.ensure_branch_product(stock.product_id, t.to_branch_id);

    UPDATE public.inventory_items
    SET status = 'in_stock', branch_id = t.to_branch_id, product_id = branch_product
    WHERE id = stock.id;
  END LOOP;

  UPDATE public.stock_transfers
  SET status = 'received', received_by = auth.uid(), received_at = now()
  WHERE id = _transfer;
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'receive_transfer', jsonb_build_object('transfer', _transfer));
END;
$$;

DROP POLICY IF EXISTS "hq or enabled staff insert products" ON public.products;
DROP POLICY IF EXISTS "hq or staff insert branch products" ON public.products;
DROP FUNCTION IF EXISTS public.can_staff_create_product(uuid);

CREATE OR REPLACE FUNCTION public.can_staff_create_product(_uid uuid, _branch uuid)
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
    AND _branch IS NOT NULL
    AND _branch = public.user_branch(_uid)
    AND public.can_operate_branch(_uid, _branch)
$$;

REVOKE ALL ON FUNCTION public.can_staff_create_product(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_staff_create_product(uuid, uuid) TO authenticated;

CREATE POLICY "hq or staff insert branch products" ON public.products
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT public.can_write_hq((SELECT auth.uid())))
    OR public.can_staff_create_product((SELECT auth.uid()), branch_id)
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
      public.ensure_branch_product((e->>'product_id')::uuid, _branch),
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
