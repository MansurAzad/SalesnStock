CREATE TABLE public.purchase_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  supplier_id uuid NOT NULL REFERENCES public.suppliers(id),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'submitted', 'approved', 'partially_received', 'received', 'cancelled')),
  note text,
  created_by uuid NOT NULL DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  submitted_by uuid,
  submitted_at timestamptz,
  approved_by uuid,
  approved_at timestamptz,
  approval_note text,
  cancelled_by uuid,
  cancelled_at timestamptz,
  cancel_reason text,
  completed_at timestamptz
);

CREATE TABLE public.purchase_order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_order_id uuid NOT NULL REFERENCES public.purchase_orders(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  product_id uuid NOT NULL REFERENCES public.products(id),
  ordered_qty integer NOT NULL CHECK (ordered_qty > 0),
  unit_cost numeric(12,2) NOT NULL CHECK (unit_cost >= 0 AND unit_cost <> 'NaN'::numeric),
  received_qty integer NOT NULL DEFAULT 0 CHECK (received_qty >= 0),
  received_cost_total numeric(12,2) NOT NULL DEFAULT 0
    CHECK (received_cost_total >= 0 AND received_cost_total <> 'NaN'::numeric),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (purchase_order_id, product_id)
);

CREATE TABLE public.purchase_order_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_order_id uuid NOT NULL REFERENCES public.purchase_orders(id),
  purchase_id uuid NOT NULL UNIQUE REFERENCES public.purchases(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  received_by uuid NOT NULL DEFAULT auth.uid(),
  received_at timestamptz NOT NULL DEFAULT now(),
  variance_reason text,
  note text
);

CREATE TABLE public.purchase_order_receipt_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id uuid NOT NULL REFERENCES public.purchase_order_receipts(id) ON DELETE CASCADE,
  purchase_order_item_id uuid NOT NULL REFERENCES public.purchase_order_items(id),
  purchase_item_id uuid NOT NULL UNIQUE REFERENCES public.purchase_items(id),
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  quoted_cost numeric(12,2) NOT NULL CHECK (quoted_cost >= 0 AND quoted_cost <> 'NaN'::numeric),
  received_cost numeric(12,2) NOT NULL CHECK (received_cost >= 0 AND received_cost <> 'NaN'::numeric),
  variance_reason text
);

CREATE INDEX purchase_orders_branch_created_idx
  ON public.purchase_orders (branch_id, created_at DESC);
CREATE INDEX purchase_orders_branch_status_idx
  ON public.purchase_orders (branch_id, status, created_at DESC);
CREATE INDEX purchase_order_items_order_idx
  ON public.purchase_order_items (purchase_order_id, created_at);
CREATE INDEX purchase_order_receipts_order_idx
  ON public.purchase_order_receipts (purchase_order_id, received_at DESC);
CREATE INDEX purchase_order_receipt_items_order_item_idx
  ON public.purchase_order_receipt_items (purchase_order_item_id);

ALTER TABLE public.purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_order_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_order_receipt_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.purchase_orders, public.purchase_order_items,
  public.purchase_order_receipts, public.purchase_order_receipt_items
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.purchase_orders, public.purchase_order_items,
  public.purchase_order_receipts, public.purchase_order_receipt_items TO authenticated;

CREATE POLICY "read purchase orders by branch" ON public.purchase_orders
  FOR SELECT TO authenticated
  USING (public.can_access_branch((SELECT auth.uid()), branch_id));
CREATE POLICY "read purchase order items by branch" ON public.purchase_order_items
  FOR SELECT TO authenticated
  USING (public.can_access_branch((SELECT auth.uid()), branch_id));
CREATE POLICY "read purchase order receipts by branch" ON public.purchase_order_receipts
  FOR SELECT TO authenticated
  USING (public.can_access_branch((SELECT auth.uid()), branch_id));
CREATE POLICY "read purchase order receipt items by branch" ON public.purchase_order_receipt_items
  FOR SELECT TO authenticated
  USING (public.can_access_branch((SELECT auth.uid()), branch_id));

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
    AND p.warranty_months = source.warranty_months
  ORDER BY p.created_at, p.id
  LIMIT 1;
  IF destination IS NOT NULL THEN
    RETURN destination;
  END IF;

  INSERT INTO public.products (
    brand, model, variant, kind, purchase_price, sale_price, min_stock,
    warranty_months, branch_id
  )
  VALUES (
    source.brand, source.model, source.variant, source.kind,
    source.purchase_price, source.sale_price, source.min_stock,
    source.warranty_months, _branch
  )
  RETURNING id INTO destination;
  RETURN destination;
END;
$$;
REVOKE ALL ON FUNCTION public.ensure_branch_product(uuid, uuid) FROM PUBLIC, anon, authenticated;

ALTER FUNCTION public.create_purchase(uuid, uuid, text, jsonb, numeric, text, text)
  RENAME TO create_purchase_unplanned;
REVOKE ALL ON FUNCTION public.create_purchase_unplanned(uuid, uuid, text, jsonb, numeric, text, text)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.create_purchase(
  _supplier uuid,
  _branch uuid,
  _invoice text,
  _items jsonb,
  _paid numeric,
  _method text,
  _note text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.can_write_hq(auth.uid()) THEN
    RAISE EXCEPTION 'Direct stock receipts are restricted to HQ; branch receipts must use an approved purchase order';
  END IF;
  RETURN public.create_purchase_unplanned(
    _supplier, _branch, _invoice, _items, _paid, _method, _note
  );
END;
$$;
REVOKE ALL ON FUNCTION public.create_purchase(uuid, uuid, text, jsonb, numeric, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_purchase(uuid, uuid, text, jsonb, numeric, text, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.replace_purchase_order_items(_order uuid, _items jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.purchase_orders;
  v_entry jsonb;
  v_product uuid;
  v_branch_product uuid;
  v_quantity integer;
  v_cost numeric;
BEGIN
  SELECT * INTO v_order FROM public.purchase_orders WHERE id = _order FOR UPDATE;
  IF v_order.id IS NULL OR v_order.status <> 'draft' THEN
    RAISE EXCEPTION 'Only a draft purchase order can be edited';
  END IF;
  IF NOT public.can_write_hq(auth.uid())
     AND NOT public.can_approve_branch(auth.uid(), v_order.branch_id)
     AND NOT public.can_staff_purchase(auth.uid(), v_order.branch_id) THEN
    RAISE EXCEPTION 'Not allowed to edit this purchase order';
  END IF;
  IF v_order.created_by <> auth.uid()
     AND NOT public.can_write_hq(auth.uid())
     AND NOT public.can_approve_branch(auth.uid(), v_order.branch_id) THEN
    RAISE EXCEPTION 'Only the creator, branch manager, or HQ admin can edit this order';
  END IF;
  IF jsonb_typeof(coalesce(_items, '[]'::jsonb)) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Purchase order items must be an array';
  END IF;
  IF jsonb_array_length(coalesce(_items, '[]'::jsonb)) = 0 THEN
    RAISE EXCEPTION 'Add at least one product to the purchase order';
  END IF;
  IF jsonb_array_length(_items) <> (
    SELECT count(DISTINCT value->>'product_id')
    FROM jsonb_array_elements(_items)
  ) THEN
    RAISE EXCEPTION 'A product can appear only once on a purchase order';
  END IF;

  DELETE FROM public.purchase_order_items WHERE purchase_order_id = _order;
  FOR v_entry IN SELECT value FROM jsonb_array_elements(_items) AS entries(value) LOOP
    v_product := (v_entry->>'product_id')::uuid;
    v_quantity := (v_entry->>'ordered_qty')::integer;
    v_cost := (v_entry->>'unit_cost')::numeric;
    IF v_quantity IS NULL OR v_quantity <= 0
       OR v_cost IS NULL OR v_cost < 0 OR v_cost = 'NaN'::numeric THEN
      RAISE EXCEPTION 'Quantity must be positive and unit cost cannot be negative';
    END IF;
    IF NOT public.can_write_hq(auth.uid()) AND NOT EXISTS (
      SELECT 1
      FROM public.products p
      WHERE p.id = v_product
        AND (
          p.branch_id = v_order.branch_id
          OR EXISTS (
            SELECT 1 FROM public.inventory_items i
            WHERE i.product_id = p.id AND i.branch_id = v_order.branch_id
          )
          OR EXISTS (
            SELECT 1
            FROM public.transfer_items ti
            JOIN public.stock_transfers t ON t.id = ti.transfer_id
            JOIN public.inventory_items i ON i.id = ti.item_id
            WHERE i.product_id = p.id
              AND t.to_branch_id = v_order.branch_id
              AND t.status = 'in_transit'
          )
        )
    ) THEN
      RAISE EXCEPTION 'Product is not available for this branch';
    END IF;
    v_branch_product := public.ensure_branch_product(v_product, v_order.branch_id);
    INSERT INTO public.purchase_order_items (
      purchase_order_id, branch_id, product_id, ordered_qty, unit_cost
    )
    VALUES (_order, v_order.branch_id, v_branch_product, v_quantity, v_cost);
  END LOOP;
  UPDATE public.purchase_orders SET updated_at = now() WHERE id = _order;
END;
$$;
REVOKE ALL ON FUNCTION public.replace_purchase_order_items(uuid, jsonb)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.create_purchase_order(
  _supplier uuid,
  _branch uuid,
  _note text,
  _items jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order uuid;
BEGIN
  IF _branch IS NULL OR NOT EXISTS (SELECT 1 FROM public.branches WHERE id = _branch) THEN
    RAISE EXCEPTION 'Choose a valid branch for this purchase order';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.suppliers WHERE id = _supplier) THEN
    RAISE EXCEPTION 'Choose a valid supplier';
  END IF;
  IF NOT public.can_write_hq(auth.uid())
     AND NOT public.can_approve_branch(auth.uid(), _branch)
     AND NOT public.can_staff_purchase(auth.uid(), _branch) THEN
    RAISE EXCEPTION 'Not allowed to create a purchase order for this branch';
  END IF;
  INSERT INTO public.purchase_orders(branch_id, supplier_id, note, created_by)
  VALUES (_branch, _supplier, nullif(trim(_note), ''), auth.uid())
  RETURNING id INTO v_order;
  PERFORM public.replace_purchase_order_items(v_order, _items);
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'create_purchase_order', jsonb_build_object('order', v_order));
  RETURN v_order;
END;
$$;

CREATE OR REPLACE FUNCTION public.update_purchase_order(
  _order uuid,
  _supplier uuid,
  _note text,
  _items jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.purchase_orders;
BEGIN
  SELECT * INTO v_order FROM public.purchase_orders WHERE id = _order FOR UPDATE;
  IF v_order.id IS NULL OR v_order.status <> 'draft' THEN
    RAISE EXCEPTION 'Only a draft purchase order can be edited';
  END IF;
  IF NOT public.can_write_hq(auth.uid())
     AND NOT public.can_approve_branch(auth.uid(), v_order.branch_id)
     AND NOT public.can_staff_purchase(auth.uid(), v_order.branch_id) THEN
    RAISE EXCEPTION 'Not allowed to edit this purchase order';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.suppliers WHERE id = _supplier) THEN
    RAISE EXCEPTION 'Choose a valid supplier';
  END IF;
  UPDATE public.purchase_orders
  SET supplier_id = _supplier, note = nullif(trim(_note), ''), updated_at = now()
  WHERE id = _order;
  PERFORM public.replace_purchase_order_items(_order, _items);
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'update_purchase_order', jsonb_build_object('order', _order));
END;
$$;

CREATE OR REPLACE FUNCTION public.submit_purchase_order(_order uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.purchase_orders;
BEGIN
  SELECT * INTO v_order FROM public.purchase_orders WHERE id = _order FOR UPDATE;
  IF v_order.id IS NULL OR v_order.status <> 'draft' THEN
    RAISE EXCEPTION 'Only a draft purchase order can be submitted';
  END IF;
  IF NOT public.can_write_hq(auth.uid())
     AND NOT public.can_approve_branch(auth.uid(), v_order.branch_id)
     AND NOT public.can_staff_purchase(auth.uid(), v_order.branch_id) THEN
    RAISE EXCEPTION 'Not allowed to submit this purchase order';
  END IF;
  IF v_order.created_by <> auth.uid()
     AND NOT public.can_write_hq(auth.uid())
     AND NOT public.can_approve_branch(auth.uid(), v_order.branch_id) THEN
    RAISE EXCEPTION 'Only the creator, branch manager, or HQ admin can submit this order';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.purchase_order_items WHERE purchase_order_id = _order) THEN
    RAISE EXCEPTION 'A purchase order must contain at least one item';
  END IF;
  UPDATE public.purchase_orders
  SET status = 'submitted', submitted_by = auth.uid(), submitted_at = now(), updated_at = now()
  WHERE id = _order;
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'submit_purchase_order', jsonb_build_object('order', _order));
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_purchase_order(_order uuid, _note text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.purchase_orders;
BEGIN
  SELECT * INTO v_order FROM public.purchase_orders WHERE id = _order FOR UPDATE;
  IF v_order.id IS NULL OR v_order.status <> 'submitted' THEN
    RAISE EXCEPTION 'Only a submitted purchase order can be approved';
  END IF;
  IF NOT public.can_approve_branch(auth.uid(), v_order.branch_id) THEN
    RAISE EXCEPTION 'Only this branch manager or an HQ admin can approve the purchase order';
  END IF;
  IF v_order.created_by = auth.uid() OR v_order.submitted_by = auth.uid() THEN
    RAISE EXCEPTION 'The purchase order creator or submitter cannot approve their own order';
  END IF;
  UPDATE public.purchase_orders
  SET status = 'approved',
      approved_by = auth.uid(),
      approved_at = now(),
      approval_note = nullif(trim(_note), ''),
      updated_at = now()
  WHERE id = _order;
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'approve_purchase_order', jsonb_build_object('order', _order));
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_purchase_order(_order uuid, _reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.purchase_orders;
BEGIN
  SELECT * INTO v_order FROM public.purchase_orders WHERE id = _order FOR UPDATE;
  IF v_order.id IS NULL OR v_order.status IN ('received', 'cancelled') THEN
    RAISE EXCEPTION 'This purchase order cannot be cancelled';
  END IF;
  IF length(trim(coalesce(_reason, ''))) = 0 OR length(trim(_reason)) > 2000 THEN
    RAISE EXCEPTION 'A cancellation reason is required (maximum 2000 characters)';
  END IF;
  IF NOT public.can_write_hq(auth.uid())
     AND NOT public.can_approve_branch(auth.uid(), v_order.branch_id)
     AND NOT public.can_staff_purchase(auth.uid(), v_order.branch_id) THEN
    RAISE EXCEPTION 'Not allowed to cancel this purchase order';
  END IF;
  IF v_order.status IN ('approved', 'partially_received')
     AND NOT public.can_write_hq(auth.uid())
     AND NOT public.can_approve_branch(auth.uid(), v_order.branch_id) THEN
    RAISE EXCEPTION 'Only this branch manager or an HQ admin can cancel an approved order';
  END IF;
  IF v_order.created_by <> auth.uid()
     AND NOT public.can_write_hq(auth.uid())
     AND NOT public.can_approve_branch(auth.uid(), v_order.branch_id) THEN
    RAISE EXCEPTION 'Only the creator, branch manager, or HQ admin can cancel this order';
  END IF;
  UPDATE public.purchase_orders
  SET status = 'cancelled',
      cancelled_by = auth.uid(),
      cancelled_at = now(),
      cancel_reason = trim(_reason),
      updated_at = now()
  WHERE id = _order;
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'cancel_purchase_order',
    jsonb_build_object('order', _order, 'reason', trim(_reason)));
END;
$$;

CREATE OR REPLACE FUNCTION public.receive_purchase_order(
  _order uuid,
  _invoice text,
  _items jsonb,
  _paid numeric,
  _method text,
  _note text DEFAULT NULL,
  _variance_reason text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.purchase_orders;
  v_batch record;
  v_order_item public.purchase_order_items;
  v_entry jsonb;
  v_receipt_items jsonb;
  v_purchase_id uuid;
  v_receipt_id uuid;
  v_cost numeric;
  v_reason text := nullif(trim(_variance_reason), '');
  v_variance boolean := false;
BEGIN
  SELECT * INTO v_order FROM public.purchase_orders WHERE id = _order FOR UPDATE;
  IF v_order.id IS NULL OR v_order.status NOT IN ('approved', 'partially_received') THEN
    RAISE EXCEPTION 'Only an approved, open purchase order can receive stock';
  END IF;
  IF NOT public.can_write_hq(auth.uid())
     AND NOT public.can_approve_branch(auth.uid(), v_order.branch_id)
     AND NOT public.can_staff_purchase(auth.uid(), v_order.branch_id) THEN
    RAISE EXCEPTION 'Not allowed to receive this purchase order';
  END IF;
  IF jsonb_typeof(coalesce(_items, '[]'::jsonb)) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Receipt items must be an array';
  END IF;
  IF jsonb_array_length(coalesce(_items, '[]'::jsonb)) = 0 THEN
    RAISE EXCEPTION 'Add at least one received IMEI';
  END IF;
  IF length(coalesce(v_reason, '')) > 2000 THEN
    RAISE EXCEPTION 'Variance reason cannot exceed 2000 characters';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(_items) AS entries(value)
    WHERE nullif(trim(value->>'imei'), '') IS NULL OR value->>'cost' IS NULL
  ) THEN
    RAISE EXCEPTION 'Each received device requires an IMEI and unit cost';
  END IF;
  IF jsonb_array_length(_items) <> (
    SELECT count(DISTINCT value->>'imei')
    FROM jsonb_array_elements(_items) AS entries(value)
  ) THEN
    RAISE EXCEPTION 'Duplicate IMEI in receipt';
  END IF;

  FOR v_entry IN SELECT value FROM jsonb_array_elements(_items) AS entries(value) LOOP
    SELECT * INTO v_order_item
    FROM public.purchase_order_items
    WHERE id = (v_entry->>'purchase_order_item_id')::uuid
      AND purchase_order_id = _order
    FOR UPDATE;
    IF v_order_item.id IS NULL THEN
      RAISE EXCEPTION 'A received IMEI references an item outside this purchase order';
    END IF;
    v_cost := (v_entry->>'cost')::numeric;
    IF v_cost < 0 OR v_cost = 'NaN'::numeric THEN
      RAISE EXCEPTION 'Received unit cost cannot be negative';
    END IF;
    IF round(v_cost, 2) <> round(v_order_item.unit_cost, 2) THEN
      v_variance := true;
    END IF;
  END LOOP;

  FOR v_batch IN
    SELECT (value->>'purchase_order_item_id')::uuid AS item_id,
           count(*)::integer AS received_qty
    FROM jsonb_array_elements(_items) AS entries(value)
    GROUP BY (value->>'purchase_order_item_id')::uuid
  LOOP
    SELECT * INTO v_order_item
    FROM public.purchase_order_items
    WHERE id = v_batch.item_id AND purchase_order_id = _order
    FOR UPDATE;
    IF v_order_item.received_qty + v_batch.received_qty > v_order_item.ordered_qty THEN
      v_variance := true;
    END IF;
  END LOOP;
  IF v_variance AND v_reason IS NULL THEN
    RAISE EXCEPTION 'A reason is required for quantity or unit-cost variance';
  END IF;

  SELECT jsonb_agg(jsonb_build_object(
    'product_id', oi.product_id,
    'imei', value->>'imei',
    'imei2', coalesce(value->>'imei2', ''),
    'cost', (value->>'cost')::numeric
  ))
  INTO v_receipt_items
  FROM jsonb_array_elements(_items) AS entries(value)
  JOIN public.purchase_order_items oi
    ON oi.id = (value->>'purchase_order_item_id')::uuid
   AND oi.purchase_order_id = _order;

  v_purchase_id := public.create_purchase_unplanned(
    v_order.supplier_id,
    v_order.branch_id,
    _invoice,
    v_receipt_items,
    _paid,
    _method,
    nullif(trim(_note), '')
  );

  INSERT INTO public.purchase_order_receipts (
    purchase_order_id, purchase_id, branch_id, received_by, variance_reason, note
  )
  VALUES (_order, v_purchase_id, v_order.branch_id, auth.uid(), v_reason, nullif(trim(_note), ''))
  RETURNING id INTO v_receipt_id;

  INSERT INTO public.purchase_order_receipt_items (
    receipt_id, purchase_order_item_id, purchase_item_id, branch_id,
    quoted_cost, received_cost, variance_reason
  )
  SELECT
    v_receipt_id,
    oi.id,
    pi.id,
    v_order.branch_id,
    oi.unit_cost,
    pi.cost,
    CASE
      WHEN round(oi.unit_cost, 2) <> round(pi.cost, 2) THEN v_reason
      ELSE NULL
    END
  FROM jsonb_array_elements(_items) AS entries(value)
  JOIN public.purchase_order_items oi
    ON oi.id = (value->>'purchase_order_item_id')::uuid
   AND oi.purchase_order_id = _order
  JOIN public.inventory_items i
    ON i.imei = value->>'imei' AND i.branch_id = v_order.branch_id
  JOIN public.purchase_items pi
    ON pi.item_id = i.id AND pi.purchase_id = v_purchase_id;

  UPDATE public.purchase_order_items oi
  SET received_qty = oi.received_qty + batch.received_qty,
      received_cost_total = oi.received_cost_total + batch.received_cost
  FROM (
    SELECT (value->>'purchase_order_item_id')::uuid AS item_id,
           count(*)::integer AS received_qty,
           sum((value->>'cost')::numeric) AS received_cost
    FROM jsonb_array_elements(_items) AS entries(value)
    GROUP BY (value->>'purchase_order_item_id')::uuid
  ) batch
  WHERE oi.id = batch.item_id AND oi.purchase_order_id = _order;

  UPDATE public.purchase_orders po
  SET status = CASE
        WHEN NOT EXISTS (
          SELECT 1 FROM public.purchase_order_items oi
          WHERE oi.purchase_order_id = _order AND oi.received_qty < oi.ordered_qty
        ) THEN 'received'
        ELSE 'partially_received'
      END,
      completed_at = CASE
        WHEN NOT EXISTS (
          SELECT 1 FROM public.purchase_order_items oi
          WHERE oi.purchase_order_id = _order AND oi.received_qty < oi.ordered_qty
        ) THEN now()
        ELSE NULL
      END,
      updated_at = now()
  WHERE po.id = _order;

  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'receive_purchase_order',
    jsonb_build_object('order', _order, 'purchase', v_purchase_id,
      'items', jsonb_array_length(_items), 'variance_reason', v_reason));
  RETURN v_purchase_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_purchase_order(uuid, uuid, text, jsonb)
  FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.update_purchase_order(uuid, uuid, text, jsonb)
  FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.submit_purchase_order(uuid)
  FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.approve_purchase_order(uuid, text)
  FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.cancel_purchase_order(uuid, text)
  FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.receive_purchase_order(uuid, text, jsonb, numeric, text, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_purchase_order(uuid, uuid, text, jsonb)
  TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_purchase_order(uuid, uuid, text, jsonb)
  TO authenticated;
GRANT EXECUTE ON FUNCTION public.submit_purchase_order(uuid)
  TO authenticated;
GRANT EXECUTE ON FUNCTION public.approve_purchase_order(uuid, text)
  TO authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_purchase_order(uuid, text)
  TO authenticated;
GRANT EXECUTE ON FUNCTION public.receive_purchase_order(uuid, text, jsonb, numeric, text, text, text)
  TO authenticated;

ALTER FUNCTION public.create_admin_backup(text) RENAME TO create_admin_backup_with_service;
REVOKE ALL ON FUNCTION public.create_admin_backup_with_service(text)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.create_admin_backup(_label text DEFAULT 'Application data backup')
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_payload jsonb;
  v_checksum text;
  v_rows integer;
  v_added integer;
BEGIN
  IF NOT public.can_write_hq(auth.uid()) THEN
    RAISE EXCEPTION 'Only a Super Admin or Dealer Admin can create backups';
  END IF;
  v_id := public.create_admin_backup_with_service(_label);
  SELECT payload, row_count INTO v_payload, v_rows
  FROM public.admin_backups WHERE id = v_id FOR UPDATE;

  v_added :=
    (SELECT count(*) FROM public.purchase_orders) +
    (SELECT count(*) FROM public.purchase_order_items) +
    (SELECT count(*) FROM public.purchase_order_receipts) +
    (SELECT count(*) FROM public.purchase_order_receipt_items);
  v_payload := (v_payload - 'checksum') || jsonb_build_object(
    'purchase_orders', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.purchase_orders x), '[]'::jsonb),
    'purchase_order_items', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.purchase_order_items x), '[]'::jsonb),
    'purchase_order_receipts', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.purchase_order_receipts x), '[]'::jsonb),
    'purchase_order_receipt_items', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.purchase_order_receipt_items x), '[]'::jsonb)
  );
  v_checksum := md5(v_payload::text);
  v_payload := v_payload || jsonb_build_object('checksum', v_checksum);
  UPDATE public.admin_backups
  SET payload = v_payload, checksum = v_checksum, row_count = v_rows + v_added
  WHERE id = v_id;
  UPDATE public.audit_logs
  SET details = coalesce(details, '{}'::jsonb) || jsonb_build_object('rows', v_rows + v_added)
  WHERE action = 'create_admin_backup' AND details->>'backup' = v_id::text;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.create_admin_backup(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_admin_backup(text) TO authenticated;

ALTER FUNCTION public.restore_admin_payload(jsonb, text)
  RENAME TO restore_admin_payload_with_purchase_orders;
REVOKE ALL ON FUNCTION public.restore_admin_payload_with_purchase_orders(jsonb, text)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.restore_admin_payload(_payload jsonb, _confirmation text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_payload jsonb;
  v_result jsonb;
BEGIN
  IF NOT public.can_write_hq(auth.uid()) THEN
    RAISE EXCEPTION 'Only a Super Admin or Dealer Admin can restore backups';
  END IF;
  IF trim(coalesce(_confirmation, '')) <> 'RESTORE' THEN
    RAISE EXCEPTION 'Type RESTORE exactly to confirm backup restoration';
  END IF;
  IF _payload IS NULL OR jsonb_typeof(_payload) <> 'object'
     OR _payload->>'format' <> 'salesnstock-full-backup-v1' THEN
    RAISE EXCEPTION 'Invalid SalesnStock backup format';
  END IF;
  v_payload := _payload - 'checksum';
  IF _payload->>'checksum' IS NULL OR md5(v_payload::text) <> (_payload->>'checksum') THEN
    RAISE EXCEPTION 'Backup checksum mismatch; the file may be damaged';
  END IF;
  IF (v_payload ? 'purchase_orders' AND jsonb_typeof(v_payload->'purchase_orders') <> 'array')
     OR (v_payload ? 'purchase_order_items' AND jsonb_typeof(v_payload->'purchase_order_items') <> 'array')
     OR (v_payload ? 'purchase_order_receipts' AND jsonb_typeof(v_payload->'purchase_order_receipts') <> 'array')
     OR (v_payload ? 'purchase_order_receipt_items' AND jsonb_typeof(v_payload->'purchase_order_receipt_items') <> 'array') THEN
    RAISE EXCEPTION 'Invalid purchase-order data in backup';
  END IF;
  v_payload := v_payload || jsonb_build_object(
    'purchase_orders', coalesce(v_payload->'purchase_orders', '[]'::jsonb),
    'purchase_order_items', coalesce(v_payload->'purchase_order_items', '[]'::jsonb),
    'purchase_order_receipts', coalesce(v_payload->'purchase_order_receipts', '[]'::jsonb),
    'purchase_order_receipt_items', coalesce(v_payload->'purchase_order_receipt_items', '[]'::jsonb)
  );
  v_payload := v_payload || jsonb_build_object('checksum', md5(v_payload::text));
  v_result := public.restore_admin_payload_with_purchase_orders(v_payload, _confirmation);
  v_payload := v_payload - 'checksum';

  INSERT INTO public.purchase_orders
  SELECT * FROM jsonb_populate_recordset(
    NULL::public.purchase_orders, coalesce(v_payload->'purchase_orders', '[]'::jsonb)
  );
  INSERT INTO public.purchase_order_items
  SELECT * FROM jsonb_populate_recordset(
    NULL::public.purchase_order_items, coalesce(v_payload->'purchase_order_items', '[]'::jsonb)
  );
  INSERT INTO public.purchase_order_receipts
  SELECT * FROM jsonb_populate_recordset(
    NULL::public.purchase_order_receipts, coalesce(v_payload->'purchase_order_receipts', '[]'::jsonb)
  );
  INSERT INTO public.purchase_order_receipt_items
  SELECT * FROM jsonb_populate_recordset(
    NULL::public.purchase_order_receipt_items, coalesce(v_payload->'purchase_order_receipt_items', '[]'::jsonb)
  );
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.restore_admin_payload(jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_admin_payload(jsonb, text) TO authenticated;
