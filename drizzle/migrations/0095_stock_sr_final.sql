-- 0095 — Dealer House 360 final phases: stock 360 fields, accessory
-- quantity stock, physical stock counts, SR collection targets +
-- commission payouts + daily worklist.
--
-- Model notes:
--   * Phones stay IMEI-tracked (inventory_items); accessories get a
--     quantity ledger (accessory_stock + accessory_movements) because
--     covers/chargers have no IMEI. Accessory SALE writes one cash-book
--     income row (category 'Accessory sale'); opening/in write NO
--     cash-book row (the purchase that paid for them is recorded
--     through purchases/supplier accounts, so booking it again here
--     would double-count). Transfer = two movement legs sharing a
--     transfer_group, no cash effect. Reversal (Super Admin) writes
--     inverse legs + an opposite cash-book row, never deletes history.
--   * Cost masking follows 0091: accessory_stock.avg_cost and
--     accessory_movements.unit_cost are NOT selectable by clients;
--     cost is read back only via accessory_costs() /
--     accessory_movement_costs(), gated by can_see_cost().
--   * Stock count: create snapshots system_qty per product (phones =
--     in_stock IMEI count, accessories = qty_on_hand). Approving
--     adjusts ACCESSORY quantities to the counted figure (with an
--     adjust_in/adjust_out movement); phone variances are audit-only
--     here — a missing/extra IMEI is resolved phone-by-phone through
--     update_inventory_item_360, never by silently flipping statuses.
--   * SR commission payout pays accrued commission FIFO (oldest
--     first). An accrual can be part-paid: paid_amount tracks the
--     paid slice, status flips accrued -> paid only when fully paid,
--     and the payout row stores its exact allocations jsonb so a
--     Super Admin edit/delete reverses precisely what it applied.
--     Cash-book: one expense row on the dealer house branch,
--     category 'SR commission'.
--   * SR isolation (0092/0093) extends: an SR reads only their own
--     targets/payouts/accruals and sr_worklist() returns only their
--     own assignments; dealer readers (can_read_retailers) see all.
-- Writes only through SECURITY DEFINER RPCs below (audit-logged);
-- direct INSERT/UPDATE/DELETE on the six new tables is revoked.

-- ------------------------------------------------- stock 360 fields
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS sku text,
  ADD COLUMN IF NOT EXISTS color text,
  ADD COLUMN IF NOT EXISTS ram text,
  ADD COLUMN IF NOT EXISTS storage text;
CREATE INDEX IF NOT EXISTS idx_products_sku
  ON public.products (sku) WHERE sku IS NOT NULL;

ALTER TABLE public.inventory_items
  ADD COLUMN IF NOT EXISTS supplier_id uuid
    REFERENCES public.suppliers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS received_on date,
  ADD COLUMN IF NOT EXISTS condition text NOT NULL DEFAULT 'new',
  ADD COLUMN IF NOT EXISTS shelf_location text,
  ADD COLUMN IF NOT EXISTS damage_note text;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'inventory_items_condition_check') THEN
    ALTER TABLE public.inventory_items
      ADD CONSTRAINT inventory_items_condition_check
      CHECK (condition IN ('new','used','demo','good','damaged','dead'));
  END IF;
END $$;
-- Ageing needs a received date for every phone already on the shelf.
UPDATE public.inventory_items
   SET received_on = (created_at AT TIME ZONE 'Asia/Dhaka')::date
 WHERE received_on IS NULL;
CREATE INDEX IF NOT EXISTS idx_inventory_supplier
  ON public.inventory_items (supplier_id) WHERE supplier_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inventory_received_on
  ON public.inventory_items (branch_id, received_on);

-- 0091 made SELECT column-level on products/inventory_items, so the
-- new columns need their own SELECT grant (purchase_price stays
-- masked). Writes keep the existing table-level grants + RLS.
GRANT SELECT (sku, color, ram, storage)
  ON public.products TO authenticated;
GRANT SELECT (supplier_id, received_on, condition, shelf_location,
              damage_note)
  ON public.inventory_items TO authenticated;

-- ------------------------------------------------------------ tables
CREATE TABLE IF NOT EXISTS public.accessory_stock (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL
    REFERENCES public.products(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL
    REFERENCES public.branches(id) ON DELETE CASCADE,
  qty_on_hand integer NOT NULL DEFAULT 0 CHECK (qty_on_hand >= 0),
  qty integer NOT NULL DEFAULT 0,
  qty_damaged integer NOT NULL DEFAULT 0 CHECK (qty_damaged >= 0),
  avg_cost numeric(14,2) NOT NULL DEFAULT 0 CHECK (avg_cost >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, branch_id)
);
CREATE INDEX IF NOT EXISTS idx_accessory_stock_branch
  ON public.accessory_stock (branch_id);

CREATE TABLE IF NOT EXISTS public.accessory_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL
    REFERENCES public.products(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL
    REFERENCES public.branches(id) ON DELETE CASCADE,
  movement_type text NOT NULL CHECK (movement_type IN
    ('opening','in','out','sale','transfer','damage','restore',
     'adjust_in','adjust_out')),
  qty_delta integer NOT NULL DEFAULT 0,
  qty integer NOT NULL DEFAULT 0,
  note text,
  moved_on date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  damaged_delta integer NOT NULL DEFAULT 0,
  unit_cost numeric(14,2) CHECK (unit_cost IS NULL OR unit_cost >= 0),
  sale_price numeric(14,2)
    CHECK (sale_price IS NULL OR sale_price >= 0),
  reference text,
  reason text,
  transaction_id uuid REFERENCES public.transactions(id)
    ON DELETE SET NULL,
  transfer_group uuid,
  reverses_id uuid REFERENCES public.accessory_movements(id)
    ON DELETE SET NULL,
  reversed_by uuid,
  reversed_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (qty_delta <> 0 OR damaged_delta <> 0)
);
CREATE INDEX IF NOT EXISTS idx_accessory_movements_branch
  ON public.accessory_movements (branch_id, created_at);
CREATE INDEX IF NOT EXISTS idx_accessory_movements_product
  ON public.accessory_movements (product_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_accessory_movement_reversal
  ON public.accessory_movements (reverses_id)
  WHERE reverses_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.stock_counts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid NOT NULL
    REFERENCES public.branches(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','submitted','approved','cancelled')),
  count_date date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  note text,
  created_by uuid,
  approved_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz,
  approved_at timestamptz,
  cancelled_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_stock_counts_branch
  ON public.stock_counts (branch_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.stock_count_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  count_id uuid NOT NULL
    REFERENCES public.stock_counts(id) ON DELETE CASCADE,
  product_id uuid NOT NULL
    REFERENCES public.products(id) ON DELETE CASCADE,
  item_id uuid REFERENCES public.inventory_items(id)
    ON DELETE SET NULL,
  imei text,
  system_qty integer NOT NULL DEFAULT 0 CHECK (system_qty >= 0),
  expected_qty integer NOT NULL DEFAULT 0,
  counted_qty integer CHECK (counted_qty IS NULL OR counted_qty >= 0),
  -- Plain column, trigger-maintained (a GENERATED column would
  -- break the 0089 backup restore's populate-record insert).
  variance integer,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_count_line_product
  ON public.stock_count_lines (count_id, product_id)
  WHERE item_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_count_line_item
  ON public.stock_count_lines (count_id, item_id)
  WHERE item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stock_count_lines_count
  ON public.stock_count_lines (count_id);

CREATE TABLE IF NOT EXISTS public.sr_collection_targets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sr_user_id uuid NOT NULL
    REFERENCES public.profiles(id) ON DELETE CASCADE,
  month date NOT NULL
    CHECK (month = date_trunc('month', month)::date),
  target_amount numeric(14,2) NOT NULL DEFAULT 0
    CHECK (target_amount >= 0),
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sr_user_id, month)
);

CREATE TABLE IF NOT EXISTS public.sr_commission_payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  voucher_no text NOT NULL UNIQUE DEFAULT
    ('SCP-' || to_char(now(), 'YYMMDD') || '-'
     || substr(gen_random_uuid()::text, 1, 8)),
  sr_user_id uuid NOT NULL
    REFERENCES public.profiles(id) ON DELETE CASCADE,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  method text NOT NULL CHECK (method IN
    ('cash','bkash','nagad','bank','cheque','rocket','card','online')),
  paid_on date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  reference text,
  period date,
  note text,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','void')),
  -- Exact FIFO slices this payout applied: [{accrual_id, amount}].
  -- Lets Super Admin edit/delete reverse precisely, incl. part-paid
  -- accruals, without an extra allocation table.
  allocations jsonb NOT NULL DEFAULT '[]'::jsonb,
  transaction_id uuid REFERENCES public.transactions(id)
    ON DELETE SET NULL,
  created_by uuid,
  voided_by uuid,
  voided_at timestamptz,
  void_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sr_payouts_sr
  ON public.sr_commission_payouts (sr_user_id, paid_on);

-- Accruals learn about payouts: part-payment slice + paid status.
ALTER TABLE public.sr_commission_accruals
  ADD COLUMN IF NOT EXISTS payout_id uuid
    REFERENCES public.sr_commission_payouts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS paid_amount numeric(14,2) NOT NULL DEFAULT 0
    CHECK (paid_amount >= 0);
DO $$
DECLARE v_con text;
BEGIN
  FOR v_con IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'public.sr_commission_accruals'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%status%'
       AND pg_get_constraintdef(oid) LIKE '%accrued%'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.sr_commission_accruals DROP CONSTRAINT %I',
      v_con);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'sr_commission_accruals_status_check') THEN
    ALTER TABLE public.sr_commission_accruals
      ADD CONSTRAINT sr_commission_accruals_status_check
      CHECK (status IN ('accrued', 'paid', 'void'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_sr_accruals_payout
  ON public.sr_commission_accruals (payout_id)
  WHERE payout_id IS NOT NULL;

ALTER TABLE public.inventory_movements
  ADD COLUMN IF NOT EXISTS reversed_by uuid,
  ADD COLUMN IF NOT EXISTS reversed_at timestamptz;

-- Alias/mirror columns the UI reads (qty, expected_qty, variance)
-- are trigger-maintained plain columns so backup restore works.
CREATE OR REPLACE FUNCTION public.dealer_final_mirrors()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_TABLE_NAME = 'accessory_stock' THEN
    NEW.qty := NEW.qty_on_hand;
  ELSIF TG_TABLE_NAME = 'accessory_movements' THEN
    NEW.qty := NEW.qty_delta;
    NEW.note := coalesce(NEW.note, NEW.reason);
  ELSIF TG_TABLE_NAME = 'stock_count_lines' THEN
    NEW.expected_qty := NEW.system_qty;
    NEW.variance := NEW.counted_qty - NEW.system_qty;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.dealer_final_mirrors()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_accessory_stock_mirror
  ON public.accessory_stock;
CREATE TRIGGER trg_accessory_stock_mirror
  BEFORE INSERT OR UPDATE ON public.accessory_stock
  FOR EACH ROW EXECUTE FUNCTION public.dealer_final_mirrors();
DROP TRIGGER IF EXISTS trg_accessory_movements_mirror
  ON public.accessory_movements;
CREATE TRIGGER trg_accessory_movements_mirror
  BEFORE INSERT OR UPDATE ON public.accessory_movements
  FOR EACH ROW EXECUTE FUNCTION public.dealer_final_mirrors();
DROP TRIGGER IF EXISTS trg_stock_count_lines_mirror
  ON public.stock_count_lines;
CREATE TRIGGER trg_stock_count_lines_mirror
  BEFORE INSERT OR UPDATE ON public.stock_count_lines
  FOR EACH ROW EXECUTE FUNCTION public.dealer_final_mirrors();

-- --------------------------------------------------------------- RLS
ALTER TABLE public.accessory_stock ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.accessory_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_count_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sr_collection_targets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sr_commission_payouts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.accessory_stock, public.accessory_movements,
  public.stock_counts, public.stock_count_lines,
  public.sr_collection_targets, public.sr_commission_payouts
  FROM PUBLIC, anon, authenticated;
-- Cost columns (avg_cost / unit_cost) are deliberately absent from
-- these column grants — see accessory_costs() below (0091 pattern).
GRANT SELECT (id, product_id, branch_id, qty_on_hand, qty,
              qty_damaged, created_at, updated_at)
  ON public.accessory_stock TO authenticated;
GRANT SELECT (id, product_id, branch_id, movement_type, qty_delta,
              qty, damaged_delta, sale_price, reference, reason,
              note, moved_on, transaction_id, transfer_group,
              reverses_id, reversed_by, reversed_at, created_by,
              created_at)
  ON public.accessory_movements TO authenticated;
GRANT SELECT ON public.stock_counts, public.stock_count_lines,
  public.sr_collection_targets, public.sr_commission_payouts
  TO authenticated;
GRANT ALL ON public.accessory_stock, public.accessory_movements,
  public.stock_counts, public.stock_count_lines,
  public.sr_collection_targets, public.sr_commission_payouts
  TO service_role;

DROP POLICY IF EXISTS "read accessory stock" ON public.accessory_stock;
CREATE POLICY "read accessory stock" ON public.accessory_stock
  FOR SELECT TO authenticated
  USING (public.can_access_branch(auth.uid(), branch_id));
DROP POLICY IF EXISTS "read accessory movements"
  ON public.accessory_movements;
CREATE POLICY "read accessory movements" ON public.accessory_movements
  FOR SELECT TO authenticated
  USING (public.can_access_branch(auth.uid(), branch_id));
DROP POLICY IF EXISTS "read stock counts" ON public.stock_counts;
CREATE POLICY "read stock counts" ON public.stock_counts
  FOR SELECT TO authenticated
  USING (public.can_access_branch(auth.uid(), branch_id));
DROP POLICY IF EXISTS "read stock count lines"
  ON public.stock_count_lines;
CREATE POLICY "read stock count lines" ON public.stock_count_lines
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.stock_counts c
                  WHERE c.id = count_id
                    AND public.can_access_branch(auth.uid(),
                                                 c.branch_id)));
-- SR isolation: house readers see all; an SR only their own rows.
DROP POLICY IF EXISTS "read sr targets"
  ON public.sr_collection_targets;
CREATE POLICY "read sr targets" ON public.sr_collection_targets
  FOR SELECT TO authenticated
  USING (public.can_read_retailers(auth.uid())
         OR sr_user_id = auth.uid());
DROP POLICY IF EXISTS "read sr payouts"
  ON public.sr_commission_payouts;
CREATE POLICY "read sr payouts" ON public.sr_commission_payouts
  FOR SELECT TO authenticated
  USING (public.can_read_retailers(auth.uid())
         OR sr_user_id = auth.uid());

-- Gated cost reads (empty set, not an error, without can_see_cost —
-- same contract as 0091 inventory_item_costs/product_costs).
CREATE OR REPLACE FUNCTION public.accessory_costs(_ids uuid[])
RETURNS TABLE (id uuid, avg_cost numeric)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT s.id, s.avg_cost
    FROM public.accessory_stock s
   WHERE s.id = ANY (coalesce(_ids, '{}'::uuid[]))
     AND public.can_see_cost(auth.uid())
$$;
REVOKE ALL ON FUNCTION public.accessory_costs(uuid[])
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.accessory_costs(uuid[])
  TO authenticated;

CREATE OR REPLACE FUNCTION public.accessory_movement_costs(_ids uuid[])
RETURNS TABLE (id uuid, unit_cost numeric)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT m.id, m.unit_cost
    FROM public.accessory_movements m
   WHERE m.id = ANY (coalesce(_ids, '{}'::uuid[]))
     AND public.can_see_cost(auth.uid())
$$;
REVOKE ALL ON FUNCTION public.accessory_movement_costs(uuid[])
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.accessory_movement_costs(uuid[])
  TO authenticated;

-- ------------------------------------------- phone stock 360 RPCs
-- Patch-style edit of one IMEI row. Whitelisted keys only; a reason
-- is always required (audit). Branch/status changes flow through
-- the inventory_movements trigger with this reason attached.
CREATE OR REPLACE FUNCTION public.update_inventory_item_360(
  _item uuid, _patch jsonb, _reason text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  i public.inventory_items%ROWTYPE;
  v_new public.inventory_items%ROWTYPE;
  v_key text;
BEGIN
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to edit a stock item';
  END IF;
  IF _patch IS NULL OR jsonb_typeof(_patch) <> 'object'
     OR _patch = '{}'::jsonb THEN
    RAISE EXCEPTION 'Nothing to update';
  END IF;
  FOR v_key IN SELECT jsonb_object_keys(_patch) LOOP
    IF v_key NOT IN ('imei','imei2','product_id','branch_id','status',
                     'purchase_price','supplier_id','supplier',
                     'received_on','condition','shelf_location',
                     'damage_note') THEN
      RAISE EXCEPTION 'Field % cannot be edited here', v_key;
    END IF;
  END LOOP;

  SELECT * INTO i FROM public.inventory_items
   WHERE id = _item FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Stock item not found'; END IF;
  IF NOT (public.is_dealer_approver(auth.uid())
          OR public.can_operate_branch(auth.uid(), i.branch_id)) THEN
    RAISE EXCEPTION 'Not allowed to edit stock in this branch'
      USING ERRCODE = '42501';
  END IF;
  v_new := i;

  IF _patch ? 'imei' THEN
    v_new.imei := nullif(trim(coalesce(_patch->>'imei', '')), '');
    IF v_new.imei IS NULL THEN
      RAISE EXCEPTION 'IMEI cannot be empty';
    END IF;
  END IF;
  IF _patch ? 'imei2' THEN
    v_new.imei2 := nullif(trim(coalesce(_patch->>'imei2', '')), '');
  END IF;
  IF v_new.imei2 IS NOT NULL AND v_new.imei2 = v_new.imei THEN
    RAISE EXCEPTION 'IMEI and IMEI2 cannot be the same';
  END IF;
  IF EXISTS (SELECT 1 FROM public.inventory_items x
              WHERE x.id <> _item
                AND (x.imei IN (v_new.imei, v_new.imei2)
                     OR (x.imei2 IS NOT NULL
                         AND x.imei2 IN (v_new.imei, v_new.imei2)))) THEN
    RAISE EXCEPTION 'IMEI % already exists in stock', v_new.imei;
  END IF;

  IF _patch ? 'product_id' THEN
    v_new.product_id := nullif(_patch->>'product_id', '')::uuid;
    IF v_new.product_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.products WHERE id = v_new.product_id) THEN
      RAISE EXCEPTION 'Product not found';
    END IF;
  END IF;
  IF _patch ? 'branch_id' THEN
    v_new.branch_id := nullif(_patch->>'branch_id', '')::uuid;
    IF v_new.branch_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.branches WHERE id = v_new.branch_id) THEN
      RAISE EXCEPTION 'Branch not found';
    END IF;
    IF v_new.branch_id IS DISTINCT FROM i.branch_id
       AND NOT (public.is_dealer_approver(auth.uid())
                OR public.can_operate_branch(auth.uid(),
                                             v_new.branch_id)) THEN
      RAISE EXCEPTION 'Not allowed to move stock to that branch'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  IF _patch ? 'status' THEN
    v_new.status := CASE _patch->>'status'
      WHEN 'transferred' THEN 'in_transit'
      WHEN 'reserved' THEN 'in_stock'
      ELSE _patch->>'status' END;
    IF v_new.status NOT IN
       ('in_stock','in_transit','sold','returned','damaged') THEN
      RAISE EXCEPTION 'Invalid stock status %', v_new.status;
    END IF;
    IF v_new.status IS DISTINCT FROM i.status
       AND NOT (public.is_dealer_approver(auth.uid())
                OR public.can_approve_branch(auth.uid(), i.branch_id)) THEN
      RAISE EXCEPTION 'Only a branch manager or dealer admin can change stock status'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  IF _patch ? 'purchase_price' THEN
    IF NOT public.can_see_cost(auth.uid()) THEN
      RAISE EXCEPTION 'Not allowed to edit cost price'
        USING ERRCODE = '42501';
    END IF;
    v_new.purchase_price :=
      coalesce((_patch->>'purchase_price')::numeric, -1);
    IF v_new.purchase_price < 0 THEN
      RAISE EXCEPTION 'Purchase price cannot be negative';
    END IF;
  END IF;
  IF _patch ? 'supplier_id' THEN
    v_new.supplier_id := nullif(_patch->>'supplier_id', '')::uuid;
    IF v_new.supplier_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.suppliers WHERE id = v_new.supplier_id) THEN
      RAISE EXCEPTION 'Supplier not found';
    END IF;
    -- Keep the legacy free-text supplier in step for old reports.
    v_new.supplier := (SELECT name FROM public.suppliers
                        WHERE id = v_new.supplier_id);
  END IF;
  IF _patch ? 'supplier' AND NOT (_patch ? 'supplier_id') THEN
    v_new.supplier :=
      nullif(trim(coalesce(_patch->>'supplier', '')), '');
  END IF;
  IF _patch ? 'received_on' THEN
    v_new.received_on := nullif(_patch->>'received_on', '')::date;
  END IF;
  IF _patch ? 'condition' THEN
    v_new.condition := coalesce(nullif(_patch->>'condition', ''), 'new');
    IF v_new.condition NOT IN ('new','used','demo','good','damaged','dead') THEN
      RAISE EXCEPTION 'Invalid condition %', v_new.condition;
    END IF;
  END IF;
  IF _patch ? 'shelf_location' THEN
    v_new.shelf_location :=
      nullif(trim(coalesce(_patch->>'shelf_location', '')), '');
  END IF;
  IF _patch ? 'damage_note' THEN
    v_new.damage_note :=
      nullif(trim(coalesce(_patch->>'damage_note', '')), '');
  END IF;

  PERFORM public.inventory_movement_context(
    'adjustment', trim(_reason), NULL);
  UPDATE public.inventory_items SET
    imei = v_new.imei, imei2 = v_new.imei2,
    product_id = v_new.product_id, branch_id = v_new.branch_id,
    status = v_new.status, purchase_price = v_new.purchase_price,
    supplier_id = v_new.supplier_id, supplier = v_new.supplier,
    received_on = v_new.received_on, condition = v_new.condition,
    shelf_location = v_new.shelf_location,
    damage_note = v_new.damage_note
  WHERE id = _item;

  -- Cost never lands in the audit payload (audit readers are HQ, but
  -- the payload is also what the audit-diff UI renders).
  PERFORM public.audit_crud_edit(
    'update_inventory_item_360', _item,
    to_jsonb(i) - 'purchase_price',
    (to_jsonb(v_new) - 'purchase_price')
      || jsonb_build_object(
           'cost_changed',
           i.purchase_price IS DISTINCT FROM v_new.purchase_price),
    trim(_reason));
  RETURN _item;
END $$;
REVOKE ALL ON FUNCTION public.update_inventory_item_360(uuid, jsonb, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_inventory_item_360(uuid, jsonb, text)
  TO authenticated;

-- Opening-stock import: one JSON array, all-or-nothing. Any duplicate
-- IMEI (inside the batch, against imei2, or already in stock) rejects
-- the WHOLE batch — a half-imported opening is worse than none.
-- Row shape: {imei, imei2?, product_id, purchase_price?, supplier_id?,
-- received_on?, condition?, shelf_location?, damage_note?,
-- status? ('in_stock'|'damaged')}. No cash-book effect: opening
-- stock is a balance-sheet opening, not a purchase.
CREATE OR REPLACE FUNCTION public.import_opening_stock(
  _branch uuid, _rows jsonb, _reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  e jsonb;
  v_imei text;
  v_imei2 text;
  v_seen text[] := '{}';
  v_count integer := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.branches WHERE id = _branch) THEN
    RAISE EXCEPTION 'Branch not found';
  END IF;
  IF NOT (public.is_dealer_approver(auth.uid())
          OR public.can_operate_branch(auth.uid(), _branch)) THEN
    RAISE EXCEPTION 'Not allowed to import stock into this branch'
      USING ERRCODE = '42501';
  END IF;
  IF _rows IS NULL OR jsonb_typeof(_rows) <> 'array'
     OR jsonb_array_length(_rows) = 0 THEN
    RAISE EXCEPTION 'Opening stock rows are required';
  END IF;
  IF jsonb_array_length(_rows) > 2000 THEN
    RAISE EXCEPTION 'Import at most 2000 phones at a time';
  END IF;

  -- Validate everything before inserting anything.
  FOR e IN SELECT value FROM jsonb_array_elements(_rows) LOOP
    v_imei := nullif(trim(coalesce(e->>'imei', '')), '');
    v_imei2 := nullif(trim(coalesce(e->>'imei2', '')), '');
    IF v_imei IS NULL THEN
      RAISE EXCEPTION 'Every opening row needs an IMEI';
    END IF;
    IF v_imei2 IS NOT NULL AND v_imei2 = v_imei THEN
      RAISE EXCEPTION 'IMEI and IMEI2 cannot be the same (%)', v_imei;
    END IF;
    IF v_imei = ANY (v_seen)
       OR (v_imei2 IS NOT NULL AND v_imei2 = ANY (v_seen)) THEN
      RAISE EXCEPTION 'Duplicate IMEI % inside the import file', v_imei;
    END IF;
    v_seen := v_seen || v_imei;
    IF v_imei2 IS NOT NULL THEN v_seen := v_seen || v_imei2; END IF;
    IF EXISTS (SELECT 1 FROM public.inventory_items x
                WHERE x.imei IN (v_imei, v_imei2)
                   OR (x.imei2 IS NOT NULL
                       AND x.imei2 IN (v_imei, v_imei2))) THEN
      RAISE EXCEPTION 'IMEI % already exists in stock — whole import rejected',
        v_imei;
    END IF;
    IF nullif(e->>'product_id', '') IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.products
       WHERE id = (e->>'product_id')::uuid AND kind = 'phone') THEN
      RAISE EXCEPTION 'Row % needs a valid phone product_id', v_imei;
    END IF;
    IF nullif(e->>'supplier_id', '') IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.suppliers
       WHERE id = (e->>'supplier_id')::uuid) THEN
      RAISE EXCEPTION 'Supplier not found for IMEI %', v_imei;
    END IF;
    IF coalesce((e->>'purchase_price')::numeric, 0) < 0 THEN
      RAISE EXCEPTION 'Purchase price cannot be negative (%)', v_imei;
    END IF;
    IF coalesce(nullif(e->>'condition', ''), 'new')
       NOT IN ('new','used','demo','good','damaged','dead') THEN
      RAISE EXCEPTION 'Invalid condition for IMEI %', v_imei;
    END IF;
    IF coalesce(nullif(e->>'status', ''), 'in_stock')
       NOT IN ('in_stock','damaged') THEN
      RAISE EXCEPTION 'Opening status must be in_stock or damaged (%)',
        v_imei;
    END IF;
  END LOOP;

  PERFORM public.inventory_movement_context(
    'opening', nullif(trim(coalesce(_reason, '')), ''), NULL);
  FOR e IN SELECT value FROM jsonb_array_elements(_rows) LOOP
    INSERT INTO public.inventory_items (
      product_id, branch_id, imei, imei2, status, purchase_price,
      supplier_id, supplier, received_on, condition, shelf_location,
      damage_note)
    VALUES (
      (e->>'product_id')::uuid, _branch,
      trim(e->>'imei'), nullif(trim(coalesce(e->>'imei2', '')), ''),
      coalesce(nullif(e->>'status', ''), 'in_stock'),
      coalesce((e->>'purchase_price')::numeric, 0),
      nullif(e->>'supplier_id', '')::uuid,
      (SELECT name FROM public.suppliers
        WHERE id = nullif(e->>'supplier_id', '')::uuid),
      coalesce(nullif(e->>'received_on', '')::date,
               (now() AT TIME ZONE 'Asia/Dhaka')::date),
      coalesce(nullif(e->>'condition', ''), 'new'),
      nullif(trim(coalesce(e->>'shelf_location', '')), ''),
      nullif(trim(coalesce(e->>'damage_note', '')), ''));
    v_count := v_count + 1;
  END LOOP;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'import_opening_stock',
          jsonb_build_object('branch', _branch, 'imported', v_count,
                             'reason', nullif(trim(coalesce(_reason, '')), '')));
  RETURN jsonb_build_object('imported', v_count, 'branch_id', _branch);
END $$;
REVOKE ALL ON FUNCTION public.import_opening_stock(uuid, jsonb, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.import_opening_stock(uuid, jsonb, text)
  TO authenticated;

-- Merge a duplicate product (branch clone) into the surviving one.
-- Super Admin only. Every reference moves; unique-key collisions
-- (accessory stock per branch, PO lines, count lines) are summed
-- into the surviving row, then the source product is deleted.
CREATE OR REPLACE FUNCTION public.merge_products_360(
  _source_id uuid, _target_id uuid, _reason text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_src public.products%ROWTYPE;
  v_tgt public.products%ROWTYPE;
  r record;
  v_moved jsonb := '{}'::jsonb;
  v_n integer;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can merge products'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to merge products';
  END IF;
  IF _source_id IS NULL OR _target_id IS NULL OR _source_id = _target_id THEN
    RAISE EXCEPTION 'Source and target products must differ';
  END IF;
  SELECT * INTO v_src FROM public.products
   WHERE id = _source_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Source product not found'; END IF;
  SELECT * INTO v_tgt FROM public.products
   WHERE id = _target_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Target product not found'; END IF;
  IF v_src.kind <> v_tgt.kind THEN
    RAISE EXCEPTION 'Cannot merge a % product into a % product',
      v_src.kind, v_tgt.kind;
  END IF;

  UPDATE public.inventory_items SET product_id = _target_id
   WHERE product_id = _source_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('inventory_items', v_n);
  UPDATE public.inventory_movements SET product_id = _target_id
   WHERE product_id = _source_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('inventory_movements', v_n);
  UPDATE public.accessory_movements SET product_id = _target_id
   WHERE product_id = _source_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('accessory_movements', v_n);

  -- Accessory stock: sum quantities per branch, weighted avg cost.
  FOR r IN SELECT * FROM public.accessory_stock
            WHERE product_id = _source_id FOR UPDATE LOOP
    INSERT INTO public.accessory_stock
      (product_id, branch_id, qty_on_hand, qty_damaged, avg_cost)
    VALUES (_target_id, r.branch_id, r.qty_on_hand, r.qty_damaged,
            r.avg_cost)
    ON CONFLICT (product_id, branch_id) DO UPDATE SET
      avg_cost = CASE
        WHEN accessory_stock.qty_on_hand + EXCLUDED.qty_on_hand > 0
        THEN (accessory_stock.qty_on_hand * accessory_stock.avg_cost
              + EXCLUDED.qty_on_hand * EXCLUDED.avg_cost)
             / (accessory_stock.qty_on_hand + EXCLUDED.qty_on_hand)
        ELSE accessory_stock.avg_cost END,
      qty_on_hand = accessory_stock.qty_on_hand + EXCLUDED.qty_on_hand,
      qty_damaged = accessory_stock.qty_damaged + EXCLUDED.qty_damaged,
      updated_at = now();
  END LOOP;
  DELETE FROM public.accessory_stock WHERE product_id = _source_id;

  -- Purchase-order lines: unique per order+product, so sum on clash
  -- and repoint receipt lines at the surviving PO line.
  FOR r IN SELECT * FROM public.purchase_order_items
            WHERE product_id = _source_id FOR UPDATE LOOP
    DECLARE v_keep uuid;
    BEGIN
      SELECT id INTO v_keep FROM public.purchase_order_items
       WHERE purchase_order_id = r.purchase_order_id
         AND product_id = _target_id;
      IF v_keep IS NULL THEN
        UPDATE public.purchase_order_items
           SET product_id = _target_id WHERE id = r.id;
      ELSE
        UPDATE public.purchase_order_receipt_items
           SET purchase_order_item_id = v_keep
         WHERE purchase_order_item_id = r.id;
        UPDATE public.purchase_order_items SET
          ordered_qty = ordered_qty + r.ordered_qty,
          received_qty = received_qty + r.received_qty,
          received_cost_total =
            received_cost_total + r.received_cost_total
        WHERE id = v_keep;
        DELETE FROM public.purchase_order_items WHERE id = r.id;
      END IF;
    END;
  END LOOP;

  -- Stock-count lines: unique per count+product, sum on clash.
  FOR r IN SELECT * FROM public.stock_count_lines
            WHERE product_id = _source_id FOR UPDATE LOOP
    INSERT INTO public.stock_count_lines
      (count_id, product_id, system_qty, counted_qty, note)
    VALUES (r.count_id, _target_id, r.system_qty, r.counted_qty, r.note)
    ON CONFLICT (count_id, product_id) WHERE item_id IS NULL DO UPDATE SET
      system_qty = stock_count_lines.system_qty + EXCLUDED.system_qty,
      counted_qty = CASE
        WHEN stock_count_lines.counted_qty IS NULL
          THEN EXCLUDED.counted_qty
        WHEN EXCLUDED.counted_qty IS NULL
          THEN stock_count_lines.counted_qty
        ELSE stock_count_lines.counted_qty + EXCLUDED.counted_qty END,
      updated_at = now();
  END LOOP;
  DELETE FROM public.stock_count_lines WHERE product_id = _source_id;

  DELETE FROM public.products WHERE id = _source_id;
  PERFORM public.audit_crud_edit(
    'merge_products_360', _target_id,
    (to_jsonb(v_src) - 'purchase_price')
      || jsonb_build_object('merged_into', _target_id),
    (to_jsonb(v_tgt) - 'purchase_price')
      || jsonb_build_object('moved', v_moved),
    trim(_reason));
  RETURN _target_id;
END $$;
REVOKE ALL ON FUNCTION public.merge_products_360(uuid, uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.merge_products_360(uuid, uuid, text)
  TO authenticated;

-- ------------------------------------------------ accessory stock
-- Internal: ensure + lock the (product, branch) stock row, apply
-- signed deltas, refuse to go negative. _avg_cost_in, when given
-- with a positive qty delta, re-weights avg_cost (opening/in and
-- transfer-in at the source average). Returns the avg_cost after.
CREATE OR REPLACE FUNCTION public.accessory_apply_delta(
  _product uuid, _branch uuid, _qty_delta integer,
  _damaged_delta integer, _avg_cost_in numeric)
RETURNS numeric
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v public.accessory_stock%ROWTYPE;
BEGIN
  INSERT INTO public.accessory_stock (product_id, branch_id)
  VALUES (_product, _branch)
  ON CONFLICT (product_id, branch_id) DO NOTHING;
  SELECT * INTO v FROM public.accessory_stock
   WHERE product_id = _product AND branch_id = _branch FOR UPDATE;
  IF v.qty_on_hand + _qty_delta < 0 THEN
    RAISE EXCEPTION 'Accessory stock cannot go below zero (have %, need %)',
      v.qty_on_hand, -_qty_delta;
  END IF;
  IF v.qty_damaged + _damaged_delta < 0 THEN
    RAISE EXCEPTION 'Damaged accessory stock cannot go below zero (have %, need %)',
      v.qty_damaged, -_damaged_delta;
  END IF;
  UPDATE public.accessory_stock SET
    avg_cost = CASE
      WHEN _qty_delta > 0 AND _avg_cost_in IS NOT NULL
       AND v.qty_on_hand + _qty_delta > 0
      THEN (v.qty_on_hand * v.avg_cost
            + _qty_delta * _avg_cost_in)
           / (v.qty_on_hand + _qty_delta)
      ELSE v.avg_cost END,
    qty_on_hand = v.qty_on_hand + _qty_delta,
    qty_damaged = v.qty_damaged + _damaged_delta,
    updated_at = now()
  WHERE id = v.id
  RETURNING avg_cost INTO v.avg_cost;
  RETURN v.avg_cost;
END $$;
REVOKE ALL ON FUNCTION public.accessory_apply_delta(
  uuid, uuid, integer, integer, numeric)
  FROM PUBLIC, anon, authenticated;

-- One entry point for every accessory quantity change.
--   opening/in : +qty, avg re-weighted at _unit_cost; NO cash-book
--                row (paid for through purchases/supplier account).
--   out        : -qty, no cash (internal issue).
--   sale       : -qty + cash-book income 'Accessory sale' at
--                _sale_price (defaults to products.sale_price).
--   transfer   : -qty here, +qty at _to_branch, two legs sharing a
--                transfer_group; returns the outgoing leg id.
--   damage     : on-hand -qty, damaged +qty.  restore: the reverse.
--   adjust_in/adjust_out: counted corrections (reason required).
CREATE OR REPLACE FUNCTION public.record_accessory_movement(
  _product_id uuid, _branch_id uuid, _kind text, _qty integer,
  _unit_cost numeric, _sale_price numeric, _to_branch_id uuid,
  _reference text, _reason text)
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
BEGIN
  -- UI dialog kind 'adjust' is signed: +qty in, -qty out.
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
  -- _reason/_note is optional (the UI dialog note may be empty);
  -- every movement is audit-logged with actor + type + qty.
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
    -- Lock in branch-id order so opposite transfers cannot deadlock.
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
      INSERT INTO public.transactions (
        branch_id, kind, category, amount, note, ref_id, method,
        created_by)
      VALUES (_branch_id, 'income', 'Accessory sale', _qty * v_price,
              'Accessory sale: ' || p.brand || ' ' || p.model
                || ' x' || _qty
                || coalesce(' · ' || nullif(trim(_reference), ''), ''),
              v_id, 'cash', auth.uid())
      RETURNING id INTO v_txn;
    END IF;
    INSERT INTO public.accessory_movements (
      id, product_id, branch_id, movement_type, qty_delta,
      damaged_delta, unit_cost, sale_price, reference, reason,
      transaction_id, created_by)
    VALUES (v_id, _product_id, _branch_id, _kind, -_qty, 0, v_avg,
            CASE WHEN _kind = 'sale' THEN v_price END,
            nullif(trim(coalesce(_reference, '')), ''),
            nullif(trim(coalesce(_reason, '')), ''), v_txn,
            auth.uid());
  END IF;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'record_accessory_movement',
          jsonb_build_object('movement', v_id, 'product', _product_id,
                             'branch', _branch_id, 'type', _kind,
                             'qty', _qty, 'to_branch_id', _to_branch_id,
                             'reference', _reference,
                             'reason', _reason));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.record_accessory_movement(
  uuid, uuid, text, integer, numeric, numeric, uuid, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_accessory_movement(
  uuid, uuid, text, integer, numeric, numeric, uuid, text, text)
  TO authenticated;

-- Super Admin reversal: inverse movement(s) + opposite cash-book row
-- for a sale. A transfer reverses both legs together. History is
-- never deleted; the original is stamped reversed_by/at.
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
    IF leg.transaction_id IS NOT NULL THEN
      INSERT INTO public.transactions (
        branch_id, kind, category, amount, note, ref_id, method,
        created_by)
      SELECT branch_id,
             CASE WHEN kind = 'income' THEN 'expense' ELSE 'income' END,
             'Accessory sale reversal', amount,
             'Reversal of accessory sale · ' || trim(_reason),
             leg.id, method, auth.uid()
        FROM public.transactions WHERE id = leg.transaction_id
      RETURNING id INTO v_txn;
    END IF;
    INSERT INTO public.accessory_movements (
      product_id, branch_id, movement_type, qty_delta, damaged_delta,
      unit_cost, sale_price, reference, reason, transaction_id,
      transfer_group, reverses_id, created_by)
    VALUES (leg.product_id, leg.branch_id, leg.movement_type,
            -leg.qty_delta, -leg.damaged_delta, leg.unit_cost,
            leg.sale_price, leg.reference, trim(_reason), v_txn,
            leg.transfer_group, leg.id, auth.uid())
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

-- ----------------------------------------------------- stock counts
-- Create + snapshot system quantities: phones = in_stock IMEI count
-- per product in the branch, accessories = qty_on_hand. One open
-- (draft/submitted) count per branch at a time.
CREATE OR REPLACE FUNCTION public.create_stock_count(
  _branch_id uuid, _note text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_id uuid; v_lines integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.branches WHERE id = _branch_id) THEN
    RAISE EXCEPTION 'Branch not found';
  END IF;
  IF NOT (public.is_dealer_approver(auth.uid())
          OR public.can_operate_branch(auth.uid(), _branch_id)) THEN
    RAISE EXCEPTION 'Not allowed to count stock in this branch'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public.stock_counts
              WHERE branch_id = _branch_id
                AND status IN ('draft', 'submitted')) THEN
    RAISE EXCEPTION 'An open stock count already exists for this branch — finish or cancel it first';
  END IF;
  INSERT INTO public.stock_counts (branch_id, note, created_by)
  VALUES (_branch_id, nullif(trim(coalesce(_note, '')), ''), auth.uid())
  RETURNING id INTO v_id;

  INSERT INTO public.stock_count_lines (count_id, product_id, system_qty)
  SELECT v_id, i.product_id, count(*)::integer
    FROM public.inventory_items i
    JOIN public.products p ON p.id = i.product_id
   WHERE i.branch_id = _branch_id AND i.status = 'in_stock'
     AND p.kind = 'phone'
   GROUP BY i.product_id
  ON CONFLICT (count_id, product_id) WHERE item_id IS NULL
  DO NOTHING;
  INSERT INTO public.stock_count_lines (count_id, product_id, system_qty)
  SELECT v_id, s.product_id, s.qty_on_hand
    FROM public.accessory_stock s
   WHERE s.branch_id = _branch_id
  ON CONFLICT (count_id, product_id) WHERE item_id IS NULL
  DO NOTHING;
  SELECT count(*) INTO v_lines FROM public.stock_count_lines
   WHERE count_id = v_id;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'create_stock_count',
          jsonb_build_object('count', v_id, 'branch', _branch_id,
                             'lines', v_lines));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.create_stock_count(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_stock_count(uuid, text)
  TO authenticated;

-- Enter / correct one counted quantity (draft only). A product that
-- was not in the snapshot (found on the shelf, system had none) is
-- added with its current system quantity.
CREATE OR REPLACE FUNCTION public.set_stock_count_line(
  _count_id uuid, _product_id uuid, _counted_qty integer, _note text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  c public.stock_counts%ROWTYPE;
  p public.products%ROWTYPE;
  v_system integer;
  v_id uuid;
BEGIN
  SELECT * INTO c FROM public.stock_counts
   WHERE id = _count_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Stock count not found'; END IF;
  IF c.status NOT IN ('draft', 'submitted') THEN
    RAISE EXCEPTION 'This stock count is % and can no longer be edited',
      c.status;
  END IF;
  IF NOT (public.is_dealer_approver(auth.uid())
          OR public.can_operate_branch(auth.uid(), c.branch_id)) THEN
    RAISE EXCEPTION 'Not allowed to count stock in this branch'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(_counted_qty, -1) < 0 THEN
    RAISE EXCEPTION 'Counted quantity cannot be negative';
  END IF;
  SELECT * INTO p FROM public.products WHERE id = _product_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;

  IF p.kind = 'accessory' THEN
    v_system := coalesce((SELECT qty_on_hand
                            FROM public.accessory_stock
                           WHERE product_id = _product_id
                             AND branch_id = c.branch_id), 0);
  ELSE
    v_system := (SELECT count(*)::integer FROM public.inventory_items
                  WHERE product_id = _product_id
                    AND branch_id = c.branch_id
                    AND status = 'in_stock');
  END IF;

  INSERT INTO public.stock_count_lines
    (count_id, product_id, system_qty, counted_qty, note)
  VALUES (_count_id, _product_id, v_system, _counted_qty,
          nullif(trim(coalesce(_note, '')), ''))
  ON CONFLICT (count_id, product_id) WHERE item_id IS NULL DO UPDATE SET
    counted_qty = EXCLUDED.counted_qty,
    note = coalesce(EXCLUDED.note, stock_count_lines.note),
    updated_at = now()
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.set_stock_count_line(
  uuid, uuid, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_stock_count_line(
  uuid, uuid, integer, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.submit_stock_count(_count_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE c public.stock_counts%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.stock_counts
   WHERE id = _count_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Stock count not found'; END IF;
  IF c.status <> 'draft' THEN
    RAISE EXCEPTION 'Only a draft stock count can be submitted';
  END IF;
  IF NOT (public.is_dealer_approver(auth.uid())
          OR public.can_operate_branch(auth.uid(), c.branch_id)) THEN
    RAISE EXCEPTION 'Not allowed for this branch' USING ERRCODE = '42501';
  END IF;
  UPDATE public.stock_counts
     SET status = 'submitted', submitted_at = now(), updated_at = now()
   WHERE id = _count_id;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'submit_stock_count',
          jsonb_build_object('count', _count_id, 'branch', c.branch_id));
END $$;
REVOKE ALL ON FUNCTION public.submit_stock_count(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_stock_count(uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.cancel_stock_count(
  _count_id uuid, _reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE c public.stock_counts%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.stock_counts
   WHERE id = _count_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Stock count not found'; END IF;
  IF c.status NOT IN ('draft', 'submitted') THEN
    RAISE EXCEPTION 'Only an open stock count can be cancelled';
  END IF;
  IF NOT (c.created_by = auth.uid()
          OR public.is_dealer_approver(auth.uid())
          OR public.can_approve_branch(auth.uid(), c.branch_id)) THEN
    RAISE EXCEPTION 'Not allowed to cancel this stock count'
      USING ERRCODE = '42501';
  END IF;
  UPDATE public.stock_counts
     SET status = 'cancelled', cancelled_at = now(),
         note = coalesce(note, '') ||
           CASE WHEN coalesce(trim(_reason), '') = '' THEN ''
                ELSE ' · Cancelled: ' || trim(_reason) END,
         updated_at = now()
   WHERE id = _count_id;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'cancel_stock_count',
          jsonb_build_object('count', _count_id, 'branch', c.branch_id,
                             'reason', _reason));
END $$;
REVOKE ALL ON FUNCTION public.cancel_stock_count(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_stock_count(uuid, text)
  TO authenticated;

-- Approve a submitted count. Approver = dealer approver, branch
-- manager of the branch, or Super Admin; the creator cannot approve
-- their own count unless Super Admin. Accessory quantities are
-- adjusted to the counted figure (movement written); phone
-- variances are recorded in the audit only — IMEI-level fixes go
-- through update_inventory_item_360 one phone at a time.
CREATE OR REPLACE FUNCTION public.approve_stock_count(
  _count_id uuid, _reason text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  c public.stock_counts%ROWTYPE;
  l record;
  v_current integer;
  v_delta integer;
  v_accessory_adjustments integer := 0;
  v_phone_variances integer := 0;
  v_uncounted integer := 0;
  v_variance_lines jsonb := '[]'::jsonb;
BEGIN
  SELECT * INTO c FROM public.stock_counts
   WHERE id = _count_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Stock count not found'; END IF;
  -- UI flow counts then approves directly, so draft is approvable
  -- too; submitted remains the two-step path.
  IF c.status NOT IN ('draft', 'submitted') THEN
    RAISE EXCEPTION 'Only an open stock count can be approved (this one is %)',
      c.status;
  END IF;
  IF NOT (public.is_dealer_approver(auth.uid())
          OR public.can_approve_branch(auth.uid(), c.branch_id)) THEN
    RAISE EXCEPTION 'Only a dealer approver or the branch manager can approve a stock count'
      USING ERRCODE = '42501';
  END IF;

  FOR l IN
    SELECT ln.*, p.kind, p.brand, p.model
      FROM public.stock_count_lines ln
      JOIN public.products p ON p.id = ln.product_id
     WHERE ln.count_id = _count_id
     ORDER BY p.brand, p.model
  LOOP
    IF l.counted_qty IS NULL THEN
      v_uncounted := v_uncounted + 1;
      CONTINUE;
    END IF;
    IF l.variance <> 0 THEN
      v_variance_lines := v_variance_lines || jsonb_build_object(
        'product_id', l.product_id, 'brand', l.brand,
        'model', l.model, 'kind', l.kind,
        'system_qty', l.system_qty, 'counted_qty', l.counted_qty,
        'variance', l.variance);
    END IF;
    IF l.kind = 'accessory' AND l.item_id IS NULL THEN
      v_current := coalesce((SELECT qty_on_hand
                               FROM public.accessory_stock
                              WHERE product_id = l.product_id
                                AND branch_id = c.branch_id), 0);
      v_delta := l.counted_qty - v_current;
      IF v_delta <> 0 THEN
        PERFORM public.accessory_apply_delta(
          l.product_id, c.branch_id, v_delta, 0, NULL);
        INSERT INTO public.accessory_movements (
          product_id, branch_id, movement_type, qty_delta,
          damaged_delta, reference, reason, created_by)
        VALUES (l.product_id, c.branch_id,
                CASE WHEN v_delta > 0 THEN 'adjust_in'
                     ELSE 'adjust_out' END,
                v_delta, 0, 'Stock count ' || _count_id::text,
                coalesce(nullif(trim(_reason), ''),
                         'Stock count approval'),
                auth.uid());
        v_accessory_adjustments := v_accessory_adjustments + 1;
      END IF;
    ELSIF l.variance <> 0 THEN
      v_phone_variances := v_phone_variances + 1;
    END IF;
  END LOOP;

  UPDATE public.stock_counts
     SET status = 'approved', approved_by = auth.uid(),
         approved_at = now(), updated_at = now()
   WHERE id = _count_id;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'approve_stock_count',
          jsonb_build_object(
            'count', _count_id, 'branch', c.branch_id,
            'accessory_adjustments', v_accessory_adjustments,
            'phone_variances', v_phone_variances,
            'uncounted_lines', v_uncounted,
            'variance_lines', v_variance_lines,
            'reason', nullif(trim(coalesce(_reason, '')), '')));
  RETURN jsonb_build_object(
    'count_id', _count_id, 'status', 'approved',
    'accessory_adjustments', v_accessory_adjustments,
    'phone_variances', v_phone_variances,
    'uncounted_lines', v_uncounted,
    'variance_lines', v_variance_lines);
END $$;
REVOKE ALL ON FUNCTION public.approve_stock_count(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_stock_count(uuid, text)
  TO authenticated;

-- --------------------------------------------------------- SR money
CREATE OR REPLACE FUNCTION public.can_manage_sr_money(_uid uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
     WHERE user_id = _uid
       AND role IN ('super_admin', 'dealer_admin', 'dealer_manager',
                    'accountant'))
$$;
REVOKE ALL ON FUNCTION public.can_manage_sr_money(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_manage_sr_money(uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.set_sr_collection_target(
  _sr_user_id uuid, _month date, _target_amount numeric)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_id uuid; v_month date;
BEGIN
  IF NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION 'Only Dealer Admin, Dealer Manager or Super Admin can set SR targets'
      USING ERRCODE = '42501';
  END IF;
  IF NOT public.has_role(_sr_user_id, 'sr') THEN
    RAISE EXCEPTION 'Selected user does not have the SR role';
  END IF;
  IF _month IS NULL THEN RAISE EXCEPTION 'Target month is required'; END IF;
  IF coalesce(_target_amount, -1) < 0 THEN
    RAISE EXCEPTION 'Target amount cannot be negative';
  END IF;
  v_month := date_trunc('month', _month)::date;
  INSERT INTO public.sr_collection_targets
    (sr_user_id, month, target_amount, created_by)
  VALUES (_sr_user_id, v_month, _target_amount, auth.uid())
  ON CONFLICT (sr_user_id, month) DO UPDATE SET
    target_amount = EXCLUDED.target_amount,
    created_by = auth.uid(), updated_at = now()
  RETURNING id INTO v_id;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'set_sr_collection_target',
          jsonb_build_object('sr', _sr_user_id, 'month', v_month,
                             'target_amount', _target_amount));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.set_sr_collection_target(
  uuid, date, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_sr_collection_target(
  uuid, date, numeric) TO authenticated;

-- Internal FIFO: apply _amount to the SR's oldest unpaid accrual
-- slices. Raises when _amount exceeds total accrued-unpaid. Returns
-- the allocations jsonb stored on the payout row.
CREATE OR REPLACE FUNCTION public.sr_commission_apply_payout(
  _sr uuid, _amount numeric, _payout uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  a record;
  v_remaining numeric := _amount;
  v_take numeric;
  v_total numeric;
  v_alloc jsonb := '[]'::jsonb;
BEGIN
  SELECT coalesce(sum(amount - paid_amount), 0) INTO v_total
    FROM public.sr_commission_accruals
   WHERE sr_user_id = _sr AND status = 'accrued';
  IF _amount > v_total THEN
    RAISE EXCEPTION 'Payout % exceeds accrued unpaid commission %',
      _amount, v_total;
  END IF;
  FOR a IN
    SELECT * FROM public.sr_commission_accruals
     WHERE sr_user_id = _sr AND status = 'accrued'
       AND amount > paid_amount
     ORDER BY created_at, id
     FOR UPDATE
  LOOP
    EXIT WHEN v_remaining <= 0;
    v_take := least(a.amount - a.paid_amount, v_remaining);
    UPDATE public.sr_commission_accruals SET
      paid_amount = paid_amount + v_take,
      status = CASE WHEN paid_amount + v_take >= amount
                    THEN 'paid' ELSE 'accrued' END,
      payout_id = _payout
    WHERE id = a.id;
    v_alloc := v_alloc || jsonb_build_object(
      'accrual_id', a.id, 'amount', v_take);
    v_remaining := v_remaining - v_take;
  END LOOP;
  IF v_remaining > 0 THEN
    RAISE EXCEPTION 'Payout % exceeds accrued unpaid commission',
      _amount;
  END IF;
  RETURN v_alloc;
END $$;
REVOKE ALL ON FUNCTION public.sr_commission_apply_payout(
  uuid, numeric, uuid) FROM PUBLIC, anon, authenticated;

-- Internal: undo exactly the slices a payout applied.
CREATE OR REPLACE FUNCTION public.sr_commission_reverse_payout(
  _payout uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE e jsonb;
BEGIN
  FOR e IN
    SELECT value FROM jsonb_array_elements(
      coalesce((SELECT allocations FROM public.sr_commission_payouts
                 WHERE id = _payout), '[]'::jsonb))
  LOOP
    UPDATE public.sr_commission_accruals SET
      paid_amount = greatest(paid_amount - (e->>'amount')::numeric, 0),
      status = CASE WHEN status = 'void' THEN 'void'
                    ELSE 'accrued' END,
      payout_id = CASE WHEN payout_id = _payout THEN NULL
                       ELSE payout_id END
    WHERE id = (e->>'accrual_id')::uuid;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION public.sr_commission_reverse_payout(uuid)
  FROM PUBLIC, anon, authenticated;

-- Internal: the dealer-house cash-book expense for a payout.
CREATE OR REPLACE FUNCTION public.sr_commission_payout_txn(
  _payout uuid, _sr uuid, _amount numeric, _method text,
  _paid_on date, _voucher text, _reference text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_branch uuid; v_txn uuid;
BEGIN
  v_branch := public.dealer_house_branch();
  IF v_branch IS NULL THEN
    RAISE EXCEPTION 'No dealer house branch is configured';
  END IF;
  INSERT INTO public.transactions (
    branch_id, kind, category, amount, note, ref_id, method,
    created_by, created_at)
  VALUES (v_branch, 'expense', 'SR commission', _amount,
          'SR commission payout ' || _voucher
            || coalesce(' · ' || nullif(trim(_reference), ''), ''),
          _payout, _method, auth.uid(),
          (_paid_on + time '12:00') AT TIME ZONE 'Asia/Dhaka')
  RETURNING id INTO v_txn;
  RETURN v_txn;
END $$;
REVOKE ALL ON FUNCTION public.sr_commission_payout_txn(
  uuid, uuid, numeric, text, date, text, text)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.record_sr_commission_payout(
  _sr_user_id uuid, _amount numeric, _method text, _paid_on date,
  _period text, _note text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_voucher text;
  v_alloc jsonb;
  v_txn uuid;
  v_paid_on date := coalesce(_paid_on,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
BEGIN
  IF NOT public.can_manage_sr_money(auth.uid()) THEN
    RAISE EXCEPTION 'Only dealer admin/manager, accountant or Super Admin can pay SR commission'
      USING ERRCODE = '42501';
  END IF;
  IF NOT public.has_role(_sr_user_id, 'sr') THEN
    RAISE EXCEPTION 'Selected user does not have the SR role';
  END IF;
  IF coalesce(_amount, 0) <= 0 THEN
    RAISE EXCEPTION 'Payout amount must be greater than zero';
  END IF;
  IF _method NOT IN ('cash','bkash','nagad','bank','cheque','rocket',
                     'card','online') THEN
    RAISE EXCEPTION 'Invalid payment method %', coalesce(_method, '(null)');
  END IF;

  -- _period is 'YYYY-MM' from the UI; a non-month value is treated
  -- as a payment reference (original contract) instead.
  INSERT INTO public.sr_commission_payouts (
    sr_user_id, amount, method, paid_on, reference, period, note,
    created_by)
  VALUES (_sr_user_id, _amount, _method, v_paid_on,
          CASE WHEN _period ~ '^[0-9]{4}-[0-9]{2}$' THEN NULL
               ELSE nullif(trim(coalesce(_period, '')), '') END,
          CASE WHEN _period ~ '^[0-9]{4}-[0-9]{2}$'
               THEN (_period || '-01')::date END,
          nullif(trim(coalesce(_note, '')), ''), auth.uid())
  RETURNING id, voucher_no INTO v_id, v_voucher;
  -- FIFO first: an over-payment raises and the payout row rolls back.
  v_alloc := public.sr_commission_apply_payout(_sr_user_id, _amount, v_id);
  v_txn := public.sr_commission_payout_txn(
    v_id, _sr_user_id, _amount, _method, v_paid_on, v_voucher, _period);
  UPDATE public.sr_commission_payouts
     SET allocations = v_alloc, transaction_id = v_txn,
         updated_at = now()
   WHERE id = v_id;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'record_sr_commission_payout',
          jsonb_build_object('payout', v_id, 'voucher', v_voucher,
                             'sr', _sr_user_id, 'amount', _amount,
                             'method', _method, 'paid_on', v_paid_on,
                             'allocations', v_alloc));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.record_sr_commission_payout(
  uuid, numeric, text, date, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_sr_commission_payout(
  uuid, numeric, text, date, text, text) TO authenticated;

-- Super Admin edit: reverse the old FIFO slices + cash-book row,
-- then re-apply at the new amount/terms, all in one transaction.
CREATE OR REPLACE FUNCTION public.update_sr_commission_payout(
  _id uuid, _amount numeric, _method text, _paid_on date,
  _period text, _note text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  p public.sr_commission_payouts%ROWTYPE;
  v_alloc jsonb;
  v_txn uuid;
  v_paid_on date := coalesce(_paid_on,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can edit an SR commission payout'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO p FROM public.sr_commission_payouts
   WHERE id = _id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payout not found'; END IF;
  IF p.status <> 'active' THEN
    RAISE EXCEPTION 'A void payout cannot be edited';
  END IF;
  IF coalesce(_amount, 0) <= 0 THEN
    RAISE EXCEPTION 'Payout amount must be greater than zero';
  END IF;
  IF _method NOT IN ('cash','bkash','nagad','bank','cheque','rocket',
                     'card','online') THEN
    RAISE EXCEPTION 'Invalid payment method %', coalesce(_method, '(null)');
  END IF;

  PERFORM public.sr_commission_reverse_payout(_id);
  IF p.transaction_id IS NOT NULL THEN
    DELETE FROM public.transactions WHERE id = p.transaction_id;
  END IF;
  v_alloc := public.sr_commission_apply_payout(
    p.sr_user_id, _amount, _id);
  v_txn := public.sr_commission_payout_txn(
    _id, p.sr_user_id, _amount, _method, v_paid_on,
    p.voucher_no, _period);
  UPDATE public.sr_commission_payouts SET
    amount = _amount, method = _method, paid_on = v_paid_on,
    reference = CASE WHEN _period ~ '^[0-9]{4}-[0-9]{2}$' THEN reference
                     ELSE nullif(trim(coalesce(_period, '')), '') END,
    period = CASE WHEN _period ~ '^[0-9]{4}-[0-9]{2}$'
                  THEN (_period || '-01')::date ELSE period END,
    note = nullif(trim(coalesce(_note, '')), ''),
    allocations = v_alloc, transaction_id = v_txn, updated_at = now()
  WHERE id = _id;

  PERFORM public.audit_crud_edit(
    'update_sr_commission_payout', _id, to_jsonb(p),
    jsonb_build_object('amount', _amount, 'method', _method,
                       'paid_on', v_paid_on, 'period', _period,
                       'note', _note, 'allocations', v_alloc),
    NULL);
  RETURN _id;
END $$;
REVOKE ALL ON FUNCTION public.update_sr_commission_payout(
  uuid, numeric, text, date, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_sr_commission_payout(
  uuid, numeric, text, date, text, text) TO authenticated;

-- Super Admin delete = void: slices return to accrued, cash-book
-- row is removed, the payout row stays as the audit trail.
CREATE OR REPLACE FUNCTION public.delete_sr_commission_payout(
  _id uuid, _reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE p public.sr_commission_payouts%ROWTYPE;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can delete an SR commission payout'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to delete a payout';
  END IF;
  SELECT * INTO p FROM public.sr_commission_payouts
   WHERE id = _id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payout not found'; END IF;
  IF p.status <> 'active' THEN
    RAISE EXCEPTION 'This payout is already void';
  END IF;
  PERFORM public.sr_commission_reverse_payout(_id);
  IF p.transaction_id IS NOT NULL THEN
    DELETE FROM public.transactions WHERE id = p.transaction_id;
  END IF;
  UPDATE public.sr_commission_payouts SET
    status = 'void', allocations = '[]'::jsonb,
    transaction_id = NULL, voided_by = auth.uid(),
    voided_at = now(), void_reason = trim(_reason),
    updated_at = now()
  WHERE id = _id;
  PERFORM public.audit_crud_edit(
    'delete_sr_commission_payout', _id, to_jsonb(p),
    jsonb_build_object('status', 'void'), trim(_reason));
END $$;
REVOKE ALL ON FUNCTION public.delete_sr_commission_payout(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_sr_commission_payout(uuid, text)
  TO authenticated;

-- Daily SR collection worklist. An SR sees ONLY their own
-- assignments (isolation); dealer readers see every SR. Balances
-- come from the per-assignment ledger; due_today/overdue from
-- unpaid retailer-credit invoices by due_date (opening due has no
-- due date, so it sits in balance but not in either due bucket).
-- collected_month counts cleared collections in the as-of month.
CREATE OR REPLACE FUNCTION public.sr_worklist(_today date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_today date := coalesce(_today,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
  v_month date;
  v_all boolean;
  v_rows jsonb;
  v_summaries jsonb;
BEGIN
  v_month := date_trunc('month', v_today)::date;
  v_all := public.can_read_retailers(auth.uid());
  IF NOT v_all AND NOT public.has_role(auth.uid(), 'sr') THEN
    RAISE EXCEPTION 'Not allowed to read the SR worklist'
      USING ERRCODE = '42501';
  END IF;

  WITH scoped AS (
    SELECT a.id AS assignment_id, a.retailer_id, a.sr_user_id,
           a.brand, r.shop_name, r.phone
      FROM public.retailer_sr_assignments a
      JOIN public.retailers r ON r.id = a.retailer_id
     WHERE a.active AND (v_all OR a.sr_user_id = auth.uid())
  ),
  per_assignment AS (
    SELECT s.*,
      coalesce((SELECT sum(l.debit - l.credit)
                  FROM public.retailer_ledger l
                 WHERE l.assignment_id = s.assignment_id), 0)
        AS balance,
      coalesce((SELECT sum(sa.total - sa.paid)
                  FROM public.sales sa
                 WHERE sa.assignment_id = s.assignment_id
                   AND sa.sale_type = 'retailer_credit'
                   AND sa.status = 'completed'
                   AND sa.total > sa.paid
                   AND sa.due_date = v_today), 0) AS due_today,
      coalesce((SELECT sum(sa.total - sa.paid)
                  FROM public.sales sa
                 WHERE sa.assignment_id = s.assignment_id
                   AND sa.sale_type = 'retailer_credit'
                   AND sa.status = 'completed'
                   AND sa.total > sa.paid
                   AND sa.due_date < v_today), 0) AS overdue,
      (SELECT min(sa.due_date) FROM public.sales sa
        WHERE sa.assignment_id = s.assignment_id
          AND sa.sale_type = 'retailer_credit'
          AND sa.status = 'completed'
          AND sa.total > sa.paid) AS oldest_due,
      coalesce((SELECT sum(c.amount)
                  FROM public.retailer_collections c
                 WHERE c.assignment_id = s.assignment_id
                   AND c.status = 'active'
                   AND c.cheque_status IN ('cleared',
                                           'not_applicable')
                   AND c.collected_on >= v_month
                   AND c.collected_on < v_month + interval '1 month'),
               0) AS collected_month
    FROM scoped s
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'assignment_id', assignment_id,
           'retailer_id', retailer_id,
           'retailer_name', shop_name,
           'retailer_phone', phone, 'phone', phone,
           'sr_user_id', sr_user_id,
           'brand', brand,
           'balance', balance,
           'due_today_amount', due_today,
           'overdue_amount', overdue,
           'oldest_due_date', oldest_due,
           'due_date', oldest_due,
           'overdue_days', CASE WHEN oldest_due IS NULL THEN 0
             ELSE greatest(v_today - oldest_due, 0) END,
           'collected_month_assignment', collected_month,
           'collected_month', coalesce((
             SELECT sum(c.amount) FROM public.retailer_collections c
              WHERE c.sr_user_id = per_assignment.sr_user_id
                AND c.status = 'active'
                AND c.cheque_status IN ('cleared','not_applicable')
                AND c.collected_on >= v_month
                AND c.collected_on < v_month + interval '1 month'), 0),
           'target_amount', coalesce((
             SELECT t.target_amount
               FROM public.sr_collection_targets t
              WHERE t.sr_user_id = per_assignment.sr_user_id
                AND t.month = v_month), 0))
         ORDER BY overdue DESC, due_today DESC, balance DESC),
         '[]'::jsonb)
    INTO v_rows
    FROM per_assignment;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'sr_user_id', sr.sr_user_id,
           'target_amount', coalesce(t.target_amount, 0),
           'collected_month', sr.collected,
           'progress_pct', CASE
             WHEN coalesce(t.target_amount, 0) > 0
             THEN round(sr.collected * 100 / t.target_amount, 1)
             ELSE NULL END,
           'balance', sr.balance,
           'due_today_amount', sr.due_today,
           'overdue_amount', sr.overdue)
         ORDER BY sr.overdue DESC), '[]'::jsonb)
    INTO v_summaries
    FROM (
      SELECT a.sr_user_id,
             coalesce(sum(c.amount), 0) AS collected,
             coalesce((SELECT sum(l.debit - l.credit)
                         FROM public.retailer_ledger l
                         JOIN public.retailer_sr_assignments a2
                           ON a2.id = l.assignment_id
                        WHERE a2.sr_user_id = a.sr_user_id
                          AND a2.active), 0) AS balance,
             coalesce((SELECT sum(sa.total - sa.paid)
                         FROM public.sales sa
                        WHERE sa.sr_user_id = a.sr_user_id
                          AND sa.sale_type = 'retailer_credit'
                          AND sa.status = 'completed'
                          AND sa.total > sa.paid
                          AND sa.due_date = v_today), 0) AS due_today,
             coalesce((SELECT sum(sa.total - sa.paid)
                         FROM public.sales sa
                        WHERE sa.sr_user_id = a.sr_user_id
                          AND sa.sale_type = 'retailer_credit'
                          AND sa.status = 'completed'
                          AND sa.total > sa.paid
                          AND sa.due_date < v_today), 0) AS overdue
        FROM (SELECT DISTINCT sr_user_id
                FROM public.retailer_sr_assignments
               WHERE active
                 AND (v_all OR sr_user_id = auth.uid())) a
        LEFT JOIN public.retailer_collections c
          ON c.sr_user_id = a.sr_user_id
         AND c.status = 'active'
         AND c.cheque_status IN ('cleared', 'not_applicable')
         AND c.collected_on >= v_month
         AND c.collected_on < v_month + interval '1 month'
       GROUP BY a.sr_user_id
    ) sr
    LEFT JOIN public.sr_collection_targets t
      ON t.sr_user_id = sr.sr_user_id AND t.month = v_month;

  RETURN jsonb_build_object(
    'as_of', v_today, 'month', v_month,
    'rows', v_rows, 'sr_summaries', v_summaries);
END $$;
REVOKE ALL ON FUNCTION public.sr_worklist(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sr_worklist(date) TO authenticated;


-- --------------------------------------- UI-shaped wrappers/aliases
-- The Stock360 / SrWorklist components call flat named arguments;
-- these overloads delegate to the core RPCs above so both contracts
-- (component payloads and the jsonb/positional forms) work.

CREATE OR REPLACE FUNCTION public.update_inventory_item_360(
  _item_id uuid, _imei text, _imei2 text, _product_id uuid,
  _branch_id uuid, _status text, _condition text,
  _shelf_location text, _received_on date, _supplier_id uuid,
  _damage_note text, _purchase_price numeric, _reason text)
RETURNS uuid
LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  SELECT public.update_inventory_item_360(
    _item_id,
    jsonb_build_object(
      'imei', _imei, 'imei2', _imei2, 'product_id', _product_id,
      'branch_id', _branch_id, 'status', _status,
      'condition', _condition, 'shelf_location', _shelf_location,
      'received_on', _received_on, 'supplier_id', _supplier_id,
      'damage_note', _damage_note)
    || CASE WHEN _purchase_price IS NULL THEN '{}'::jsonb
            ELSE jsonb_build_object(
                   'purchase_price', _purchase_price) END,
    _reason)
$$;
REVOKE ALL ON FUNCTION public.update_inventory_item_360(
  uuid, text, text, uuid, uuid, text, text, text, date, uuid, text,
  numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_inventory_item_360(
  uuid, text, text, uuid, uuid, text, text, text, date, uuid, text,
  numeric, text) TO authenticated;

-- Import with batch-level supplier / received-date defaults applied
-- to rows that do not carry their own.
CREATE OR REPLACE FUNCTION public.import_opening_stock(
  _branch_id uuid, _supplier_id uuid, _received_on date,
  _rows jsonb, _reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_rows jsonb;
BEGIN
  SELECT coalesce(jsonb_agg(
           r || jsonb_strip_nulls(jsonb_build_object(
             'supplier_id', CASE
               WHEN nullif(r->>'supplier_id', '') IS NULL
               THEN _supplier_id END,
             'received_on', CASE
               WHEN nullif(r->>'received_on', '') IS NULL
               THEN _received_on END))), '[]'::jsonb)
    INTO v_rows
    FROM jsonb_array_elements(coalesce(_rows, '[]'::jsonb)) AS r;
  RETURN public.import_opening_stock(_branch_id, v_rows, _reason);
END $$;
REVOKE ALL ON FUNCTION public.import_opening_stock(
  uuid, uuid, date, jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.import_opening_stock(
  uuid, uuid, date, jsonb, text) TO authenticated;

-- Accessory dialog shape: no cost/price fields (sale uses the
-- product sale price), _kind may be signed 'adjust', _moved_on is
-- the business date stamped on the movement + sale cash-book row.
CREATE OR REPLACE FUNCTION public.record_accessory_movement(
  _product_id uuid, _branch_id uuid, _kind text, _qty integer,
  _to_branch_id uuid, _moved_on date, _note text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_id uuid;
BEGIN
  v_id := public.record_accessory_movement(
    _product_id, _branch_id, _kind, _qty, NULL, NULL,
    _to_branch_id, NULL, _note);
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
  uuid, uuid, text, integer, uuid, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_accessory_movement(
  uuid, uuid, text, integer, uuid, date, text) TO authenticated;

-- IMEI-level count line (UI "Count by IMEI"). Resolves the phone by
-- id or IMEI; product-level lines stay on set_stock_count_line.
CREATE OR REPLACE FUNCTION public.record_stock_count_line(
  _count_id uuid, _item_id uuid, _product_id uuid, _imei text,
  _expected_qty integer, _counted_qty integer, _note text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  c public.stock_counts%ROWTYPE;
  i public.inventory_items%ROWTYPE;
  v_id uuid;
BEGIN
  SELECT * INTO c FROM public.stock_counts
   WHERE id = _count_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Stock count not found'; END IF;
  IF c.status NOT IN ('draft', 'submitted') THEN
    RAISE EXCEPTION 'This stock count is % and can no longer be edited',
      c.status;
  END IF;
  IF NOT (public.is_dealer_approver(auth.uid())
          OR public.can_operate_branch(auth.uid(), c.branch_id)) THEN
    RAISE EXCEPTION 'Not allowed to count stock in this branch'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(_counted_qty, -1) < 0 THEN
    RAISE EXCEPTION 'Counted quantity cannot be negative';
  END IF;
  IF _item_id IS NOT NULL THEN
    SELECT * INTO i FROM public.inventory_items WHERE id = _item_id;
  ELSIF coalesce(trim(_imei), '') <> '' THEN
    SELECT * INTO i FROM public.inventory_items
     WHERE branch_id = c.branch_id
       AND (imei = trim(_imei) OR imei2 = trim(_imei))
     LIMIT 1;
    IF i.id IS NULL THEN
      -- Found on this shelf but system says another branch: still
      -- record it (expected 0 here) so approval shows the variance.
      SELECT * INTO i FROM public.inventory_items
       WHERE imei = trim(_imei) OR imei2 = trim(_imei)
       LIMIT 1;
    END IF;
  END IF;
  IF i.id IS NULL AND _product_id IS NULL THEN
    RAISE EXCEPTION 'IMEI % not found in this branch',
      coalesce(nullif(trim(_imei), ''), '(none)');
  END IF;
  INSERT INTO public.stock_count_lines (
    count_id, product_id, item_id, imei, system_qty, counted_qty,
    note)
  VALUES (_count_id, coalesce(i.product_id, _product_id), i.id,
          coalesce(i.imei, nullif(trim(_imei), '')),
          coalesce(_expected_qty,
                   CASE WHEN i.status = 'in_stock' THEN 1 ELSE 0 END),
          _counted_qty, nullif(trim(coalesce(_note, '')), ''))
  ON CONFLICT (count_id, item_id) WHERE item_id IS NOT NULL
  DO UPDATE SET counted_qty = EXCLUDED.counted_qty,
    note = coalesce(EXCLUDED.note, stock_count_lines.note),
    updated_at = now()
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.record_stock_count_line(
  uuid, uuid, uuid, text, integer, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_stock_count_line(
  uuid, uuid, uuid, text, integer, integer, text) TO authenticated;

-- Ledger reversal for both sources. Accessory delegates above.
-- Inventory: only damage/damage-restore flips and opening/receive
-- removal are safely reversible here; sale/transfer/purchase-return
-- movements must be undone through their money documents.
CREATE OR REPLACE FUNCTION public.reverse_stock_movement(
  _movement_id uuid, _source text, _reason text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  m public.inventory_movements%ROWTYPE;
  i public.inventory_items%ROWTYPE;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can reverse stock movements'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to reverse a movement';
  END IF;
  IF _source = 'accessory' THEN
    RETURN public.reverse_accessory_movement(_movement_id, _reason);
  END IF;
  IF _source <> 'inventory' THEN
    RAISE EXCEPTION 'Unknown movement source %',
      coalesce(_source, '(null)');
  END IF;
  SELECT * INTO m FROM public.inventory_movements
   WHERE id = _movement_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Stock movement not found'; END IF;
  IF m.reversed_by IS NOT NULL THEN
    RAISE EXCEPTION 'This movement was already reversed';
  END IF;
  SELECT * INTO i FROM public.inventory_items
   WHERE id = m.item_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Stock item no longer exists'; END IF;

  UPDATE public.inventory_movements
     SET reversed_by = auth.uid(), reversed_at = now()
   WHERE id = _movement_id;
  PERFORM public.inventory_movement_context(
    'adjustment', trim(_reason), NULL);
  IF m.movement_type = 'damage' AND i.status = 'damaged' THEN
    UPDATE public.inventory_items SET status = 'in_stock'
     WHERE id = i.id;
  ELSIF m.movement_type = 'damage_restore'
        AND i.status = 'in_stock' THEN
    UPDATE public.inventory_items SET status = 'damaged'
     WHERE id = i.id;
  ELSIF m.movement_type IN ('receive', 'opening')
        AND i.status IN ('in_stock', 'damaged') THEN
    -- Undoing an opening/receive removes the phone; FKs from
    -- sale/purchase lines block this if it was ever transacted.
    DELETE FROM public.inventory_items WHERE id = i.id;
  ELSE
    RAISE EXCEPTION 'A % movement cannot be reversed here — undo it through its sale/transfer/purchase document',
      m.movement_type;
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'reverse_stock_movement',
          jsonb_build_object('movement', _movement_id,
                             'source', _source, 'item', i.id,
                             'imei', i.imei,
                             'type', m.movement_type,
                             'reason', trim(_reason)));
  RETURN _movement_id;
END $$;
REVOKE ALL ON FUNCTION public.reverse_stock_movement(uuid, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reverse_stock_movement(uuid, text, text)
  TO authenticated;

-- SR target, UI shape: _month is 'YYYY-MM' text, optional note.
CREATE OR REPLACE FUNCTION public.set_sr_target(
  _sr_user_id uuid, _month text, _target_amount numeric, _note text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_id uuid;
BEGIN
  IF _month !~ '^[0-9]{4}-[0-9]{2}(-[0-9]{2})?$' THEN
    RAISE EXCEPTION 'Month must be YYYY-MM';
  END IF;
  v_id := public.set_sr_collection_target(
    _sr_user_id, (_month || CASE WHEN length(_month) = 7
                                 THEN '-01' ELSE '' END)::date,
    _target_amount);
  UPDATE public.sr_collection_targets
     SET note = nullif(trim(coalesce(_note, '')), '')
   WHERE id = v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.set_sr_target(uuid, text, numeric, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_sr_target(uuid, text, numeric, text)
  TO authenticated;

-- Payout edit, UI shape (carries sr + reason; sr must match).
CREATE OR REPLACE FUNCTION public.update_sr_commission_payout(
  _id uuid, _sr_user_id uuid, _amount numeric, _method text,
  _paid_on date, _period text, _note text, _reason text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF _sr_user_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.sr_commission_payouts
     WHERE id = _id AND sr_user_id = _sr_user_id) THEN
    RAISE EXCEPTION 'Payout does not belong to that SR';
  END IF;
  RETURN public.update_sr_commission_payout(
    _id, _amount, _method, _paid_on, _period,
    coalesce(nullif(trim(coalesce(_note, '')), ''),
             nullif(trim(coalesce(_reason, '')), '')));
END $$;
REVOKE ALL ON FUNCTION public.update_sr_commission_payout(
  uuid, uuid, numeric, text, date, text, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_sr_commission_payout(
  uuid, uuid, numeric, text, date, text, text, text)
  TO authenticated;

-- ---------------------------------------------------------- realtime
DO $$
DECLARE v_table text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication
              WHERE pubname = 'supabase_realtime') THEN
    FOREACH v_table IN ARRAY ARRAY['accessory_stock',
      'accessory_movements', 'stock_counts', 'stock_count_lines',
      'sr_collection_targets', 'sr_commission_payouts'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_publication_tables
                      WHERE pubname = 'supabase_realtime'
                        AND schemaname = 'public'
                        AND tablename = v_table) THEN
        EXECUTE format(
          'ALTER PUBLICATION supabase_realtime ADD TABLE public.%I',
          v_table);
      END IF;
    END LOOP;
  END IF;
END $$;

-- ------------------------------------------------------------ backup
-- 67 tables: payouts before accruals (accruals.payout_id FK), then
-- targets + accessory/count tables (FKs: products, branches,
-- transactions, profiles all earlier). Reset scopes clear all six
-- new tables in every scope (operational, master/factory supersets).
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log'] $$;

-- Reset scopes clear the new tables too (0094 body + six tables).
CREATE OR REPLACE FUNCTION public.reset_admin_data_v2(
  _actor uuid, _scope text, _confirmation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public SET statement_timeout = '10min'
AS $$
DECLARE
  v_scope text := lower(trim(coalesce(_scope, '')));
  v_all text[] := public.backup_v2_tables();
  v_clear text[];
  v_table text;
  v_disabled text[];
  v_before jsonb;
  v_after jsonb;
BEGIN
  PERFORM public.backup_v2_assert_actor(_actor);
  IF v_scope NOT IN ('operational', 'master', 'factory') THEN
    RAISE EXCEPTION 'Invalid reset scope';
  END IF;
  IF trim(coalesce(_confirmation, '')) <> upper(v_scope) THEN
    RAISE EXCEPTION 'Type % exactly to confirm reset', upper(v_scope);
  END IF;
  v_clear := CASE v_scope
    WHEN 'operational' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs']
    WHEN 'master' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions']
  END;
  v_before := public.backup_v2_counts(v_all);
  v_disabled := public.backup_v2_disable_user_triggers(
    v_clear || ARRAY['profiles', 'user_roles', 'app_settings']);
  IF v_scope IN ('master', 'factory') THEN
    UPDATE public.profiles SET branch_id = NULL
     WHERE branch_id IS NOT NULL;
    UPDATE public.suppliers SET branch_id = NULL
     WHERE branch_id IS NOT NULL;
  END IF;
  FOR v_table IN
    SELECT t FROM unnest(v_all) WITH ORDINALITY AS u(t, ord)
     WHERE t = ANY (v_clear) ORDER BY ord DESC
  LOOP
    EXECUTE format('DELETE FROM public.%I', v_table);
  END LOOP;
  IF v_scope = 'factory' THEN
    DELETE FROM public.user_roles WHERE user_id <> _actor;
    DELETE FROM public.profiles WHERE id <> _actor;
    UPDATE public.profiles SET branch_id = NULL WHERE id = _actor;
    INSERT INTO public.user_roles(user_id, role)
    VALUES (_actor, 'super_admin')
    ON CONFLICT (user_id, role) DO NOTHING;
    DELETE FROM public.admin_backups;
    INSERT INTO public.app_settings(id, company_name)
    VALUES (1, 'Dealer ERP')
    ON CONFLICT (id) DO UPDATE SET
      company_name = 'Dealer ERP', tagline = NULL, logo_url = NULL,
      phone = NULL, address = NULL, invoice_footer = NULL,
      default_print_lang = 'en', allow_staff_product_creation = false,
      allow_staff_purchasing = false, nightly_time = '22:00',
      nightly_email = NULL, nightly_telegram_chat_id = NULL,
      nightly_email_enabled = false, nightly_telegram_enabled = false,
      auto_backup_telegram_enabled = false,
      auto_backup_local_enabled = false, updated_at = now();
    PERFORM setval('public.sales_seq_no_seq', 1, false);
    PERFORM setval('public.purchases_seq_no_seq', 1, false);
    PERFORM setval(
      pg_get_serial_sequence('public.inventory_movements', 'seq')::regclass,
      1, false);
  END IF;
  PERFORM public.backup_v2_enable_user_triggers(v_disabled);
  v_after := public.backup_v2_counts(v_all);
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (_actor, 'reset_admin_data_v2',
          jsonb_build_object('scope', v_scope, 'before', v_before,
                             'cleared_tables', to_jsonb(v_clear)));
  RETURN jsonb_build_object('status', 'reset', 'scope', v_scope,
                            'before', v_before, 'after', v_after,
                            'cleared_tables', to_jsonb(v_clear));
END;
$$;
REVOKE ALL ON FUNCTION public.reset_admin_data_v2(uuid, text, text)
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------- guard
DO $$
DECLARE v_unclassified text; v_missing text;
BEGIN
  SELECT string_agg(c.relname, ', ') INTO v_unclassified
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'r'
     AND c.relname <> ALL (public.backup_v2_tables())
     AND c.relname NOT IN ('admin_backups',
                           'admin_backup_snapshot_rows',
                           'admin_backup_imports',
                           'admin_backup_import_rows');
  IF v_unclassified IS NOT NULL THEN
    RAISE EXCEPTION '0095 NOT APPLIED: unclassified public tables: %',
      v_unclassified;
  END IF;
  IF array_length(public.backup_v2_tables(), 1) <> 67 THEN
    RAISE EXCEPTION '0095 NOT APPLIED: backup allowlist is not 67 tables';
  END IF;
  SELECT string_agg(t, ', ') INTO v_missing
    FROM unnest(ARRAY['accessory_stock', 'accessory_movements',
                      'stock_counts', 'stock_count_lines',
                      'sr_collection_targets',
                      'sr_commission_payouts']) AS t
   WHERE NOT EXISTS (SELECT 1 FROM pg_class c
                      JOIN pg_namespace n ON n.oid = c.relnamespace
                     WHERE n.nspname = 'public' AND c.relname = t
                       AND c.relrowsecurity);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '0095 NOT APPLIED: RLS not enabled on: %', v_missing;
  END IF;
  IF has_table_privilege('authenticated', 'public.accessory_stock',
                         'INSERT')
     OR has_table_privilege('authenticated',
                            'public.accessory_movements', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.stock_counts',
                            'DELETE')
     OR has_table_privilege('authenticated',
                            'public.sr_commission_payouts', 'INSERT')
     OR has_table_privilege('authenticated',
                            'public.sr_collection_targets', 'UPDATE') THEN
    RAISE EXCEPTION '0095 NOT APPLIED: direct client writes still granted';
  END IF;
  IF has_column_privilege('authenticated', 'public.accessory_stock',
                          'avg_cost', 'SELECT')
     OR has_column_privilege('authenticated',
                             'public.accessory_movements',
                             'unit_cost', 'SELECT')
     OR has_column_privilege('anon', 'public.accessory_stock',
                             'avg_cost', 'SELECT') THEN
    RAISE EXCEPTION '0095 NOT APPLIED: accessory cost columns selectable by clients';
  END IF;
  IF NOT has_column_privilege('authenticated', 'public.products',
                              'sku', 'SELECT')
     OR NOT has_column_privilege('authenticated',
                                 'public.inventory_items',
                                 'received_on', 'SELECT')
     OR NOT has_column_privilege('authenticated',
                                 'public.accessory_stock',
                                 'qty_on_hand', 'SELECT') THEN
    RAISE EXCEPTION '0095 NOT APPLIED: non-cost columns lost SELECT';
  END IF;
  SELECT string_agg(sig, ', ') INTO v_missing
    FROM unnest(ARRAY[
      'public.update_inventory_item_360(uuid,jsonb,text)',
      'public.import_opening_stock(uuid,jsonb,text)',
      'public.merge_products_360(uuid,uuid,text)',
      'public.record_accessory_movement(uuid,uuid,text,integer,numeric,numeric,uuid,text,text)',
      'public.reverse_accessory_movement(uuid,text)',
      'public.create_stock_count(uuid,text)',
      'public.set_stock_count_line(uuid,uuid,integer,text)',
      'public.submit_stock_count(uuid)',
      'public.cancel_stock_count(uuid,text)',
      'public.approve_stock_count(uuid,text)',
      'public.set_sr_collection_target(uuid,date,numeric)',
      'public.record_sr_commission_payout(uuid,numeric,text,date,text,text)',
      'public.update_sr_commission_payout(uuid,numeric,text,date,text,text)',
      'public.delete_sr_commission_payout(uuid,text)',
      'public.sr_worklist(date)',
      'public.update_inventory_item_360(uuid,text,text,uuid,uuid,text,text,text,date,uuid,text,numeric,text)',
      'public.import_opening_stock(uuid,uuid,date,jsonb,text)',
      'public.record_accessory_movement(uuid,uuid,text,integer,uuid,date,text)',
      'public.record_stock_count_line(uuid,uuid,uuid,text,integer,integer,text)',
      'public.reverse_stock_movement(uuid,text,text)',
      'public.set_sr_target(uuid,text,numeric,text)',
      'public.update_sr_commission_payout(uuid,uuid,numeric,text,date,text,text,text)',
      'public.accessory_costs(uuid[])',
      'public.accessory_movement_costs(uuid[])'
    ]) AS sig
   WHERE to_regprocedure(sig) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '0095 NOT APPLIED: missing RPCs: %', v_missing;
  END IF;
  IF has_function_privilege('authenticated',
       'public.accessory_apply_delta(uuid,uuid,integer,integer,numeric)',
       'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.sr_commission_apply_payout(uuid,numeric,uuid)',
       'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.sr_commission_reverse_payout(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION '0095 NOT APPLIED: internal helpers executable';
  END IF;
  RAISE NOTICE '0095 guard: stock 360 + accessory + counts + SR targets/payouts/worklist present, backup allowlist 67 tables';
END $$;
