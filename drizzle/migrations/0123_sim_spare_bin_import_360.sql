-- 0123 — Package 8a: SIM / spare-parts inventory, bin/shelf
-- locations, bulk import templates with preview/rollback.
-- ADDITIVE ONLY. Accounts / Daily Cash untouched (byte-identical);
-- no existing sale/purchase/retailer RPC is changed. Money moves
-- through the existing cash book (transactions) with real payment
-- methods, and acct_subledger_totals gains SIM/spare revenue, COGS
-- and inventory keys so P&L / balance sheet stay consistent
-- (purchase is a balance-sheet movement, sale revenue + COGS are
-- counted exactly once, commission is income when received).
--
-- Permissions: super/dealer admin + dealer manager manage all
-- branches; accountant manages import + views all (cost visible);
-- branch manager / sales only their own branch (sales: view + sell,
-- never cost, never import/bin master); SR nothing here. Cost is
-- masked server-side via can_see_cost() — new tables grant NO
-- direct SELECT to authenticated, every read goes through RPCs.
-- Existing stock without a bin stays "unassigned"; nothing is
-- force-migrated. Backup grows 124 -> 132 tables, schema 123.

-- ------------------------------------------------------------ tables
CREATE TABLE IF NOT EXISTS public.stock_locations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  code text NOT NULL CHECK (length(trim(code)) BETWEEN 1 AND 40),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  zone text,
  note text,
  active boolean NOT NULL DEFAULT true,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_locations_branch_code
  ON public.stock_locations (branch_id, lower(trim(code)));

CREATE TABLE IF NOT EXISTS public.sim_spare_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('sim','spare')),
  branch_id uuid NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 160),
  sku text,
  operator text,
  sim_number text,
  serial_no text,
  activation_status text NOT NULL DEFAULT 'not_activated'
    CHECK (activation_status IN ('not_activated','activated','deactivated')),
  status text NOT NULL DEFAULT 'in_stock'
    CHECK (status IN ('in_stock','sold','returned','damaged','out_of_stock')),
  qty_on_hand integer NOT NULL DEFAULT 0 CHECK (qty_on_hand >= 0),
  qty_damaged integer NOT NULL DEFAULT 0 CHECK (qty_damaged >= 0),
  unit_cost numeric(14,2) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  sale_price numeric(14,2) NOT NULL DEFAULT 0 CHECK (sale_price >= 0),
  commission_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (commission_amount >= 0),
  low_stock_threshold integer NOT NULL DEFAULT 2 CHECK (low_stock_threshold >= 0),
  supplier_id uuid REFERENCES public.suppliers(id) ON DELETE SET NULL,
  supplier_name text,
  bin_id uuid REFERENCES public.stock_locations(id) ON DELETE SET NULL,
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind <> 'sim' OR qty_on_hand <= 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sim_serial
  ON public.sim_spare_items (lower(trim(serial_no)))
  WHERE kind = 'sim' AND serial_no IS NOT NULL AND trim(serial_no) <> '';
CREATE UNIQUE INDEX IF NOT EXISTS uq_sim_number
  ON public.sim_spare_items (regexp_replace(coalesce(sim_number,''),'\D','','g'))
  WHERE kind = 'sim' AND sim_number IS NOT NULL
    AND regexp_replace(sim_number,'\D','','g') <> '';
CREATE INDEX IF NOT EXISTS idx_sim_spare_branch
  ON public.sim_spare_items (branch_id, kind, status);

CREATE TABLE IF NOT EXISTS public.sim_spare_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id uuid NOT NULL REFERENCES public.sim_spare_items(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  movement_type text NOT NULL CHECK (movement_type IN
    ('opening','purchase','sale','return','transfer_out','transfer_in',
     'adjust_in','adjust_out','damage','restore')),
  qty_delta integer NOT NULL CHECK (qty_delta <> 0),
  unit_cost numeric(14,2) CHECK (unit_cost IS NULL OR unit_cost >= 0),
  sale_price numeric(14,2) CHECK (sale_price IS NULL OR sale_price >= 0),
  commission_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (commission_amount >= 0),
  method text CHECK (method IS NULL OR method IN
    ('cash','bkash','nagad','bank','cheque','rocket','card','online')),
  reference text,
  customer_name text,
  customer_phone text,
  other_branch_id uuid REFERENCES public.branches(id) ON DELETE SET NULL,
  bin_id uuid REFERENCES public.stock_locations(id) ON DELETE SET NULL,
  transaction_id uuid REFERENCES public.transactions(id) ON DELETE SET NULL,
  commission_transaction_id uuid REFERENCES public.transactions(id) ON DELETE SET NULL,
  reverses_id uuid REFERENCES public.sim_spare_movements(id) ON DELETE SET NULL,
  reason text,
  moved_on date NOT NULL DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sim_spare_mov_item
  ON public.sim_spare_movements (item_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sim_spare_mov_branch
  ON public.sim_spare_movements (branch_id, movement_type, moved_on);

CREATE TABLE IF NOT EXISTS public.stock_bin_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type text NOT NULL CHECK (entity_type IN ('phone','accessory','sim','spare')),
  entity_id uuid NOT NULL,
  branch_id uuid NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  bin_id uuid NOT NULL REFERENCES public.stock_locations(id) ON DELETE CASCADE,
  qty integer NOT NULL DEFAULT 1 CHECK (qty > 0),
  label text,
  assigned_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_type, entity_id, branch_id, bin_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_bin_single_entity
  ON public.stock_bin_assignments (entity_type, entity_id)
  WHERE entity_type IN ('phone','sim');
CREATE INDEX IF NOT EXISTS idx_bin_assign_bin
  ON public.stock_bin_assignments (bin_id, entity_type);
CREATE INDEX IF NOT EXISTS idx_bin_assign_branch
  ON public.stock_bin_assignments (branch_id, entity_type);

CREATE TABLE IF NOT EXISTS public.bin_stocktakes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  bin_id uuid REFERENCES public.stock_locations(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'counted' CHECK (status IN ('counted','applied')),
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  applied_by uuid,
  applied_at timestamptz
);
CREATE TABLE IF NOT EXISTS public.bin_stocktake_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stocktake_id uuid NOT NULL REFERENCES public.bin_stocktakes(id) ON DELETE CASCADE,
  entity_type text NOT NULL CHECK (entity_type IN ('phone','accessory','sim','spare')),
  entity_id uuid NOT NULL,
  label text,
  expected_qty integer NOT NULL DEFAULT 0 CHECK (expected_qty >= 0),
  counted_qty integer NOT NULL DEFAULT 0 CHECK (counted_qty >= 0),
  variance integer NOT NULL DEFAULT 0,
  applied boolean NOT NULL DEFAULT false,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.import_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN
    ('retailers','sr_assignments','products_prices','opening_stock','suppliers')),
  status text NOT NULL DEFAULT 'preview'
    CHECK (status IN ('preview','applied','partial','rolled_back')),
  mode text CHECK (mode IS NULL OR mode IN ('skip','update')),
  total_rows integer NOT NULL DEFAULT 0,
  valid_rows integer NOT NULL DEFAULT 0,
  error_rows integer NOT NULL DEFAULT 0,
  duplicate_rows integer NOT NULL DEFAULT 0,
  applied_rows integer NOT NULL DEFAULT 0,
  skipped_rows integer NOT NULL DEFAULT 0,
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  applied_by uuid,
  applied_at timestamptz,
  rolled_back_by uuid,
  rolled_back_at timestamptz,
  rollback_note text
);
CREATE TABLE IF NOT EXISTS public.import_batch_rows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id uuid NOT NULL REFERENCES public.import_batches(id) ON DELETE CASCADE,
  row_no integer NOT NULL,
  raw jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'valid'
    CHECK (status IN ('valid','error','duplicate','applied','skipped','rolled_back','rollback_blocked')),
  error text,
  entity_type text,
  entity_id uuid,
  before_data jsonb,
  after_data jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (batch_id, row_no)
);
CREATE INDEX IF NOT EXISTS idx_import_rows_batch
  ON public.import_batch_rows (batch_id, status);

-- No direct client access: RPCs only (cost masking + scope).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['stock_locations','sim_spare_items',
    'sim_spare_movements','stock_bin_assignments','bin_stocktakes',
    'bin_stocktake_lines','import_batches','import_batch_rows']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT ALL ON public.%I TO service_role', t);
  END LOOP;
END $$;

-- ------------------------------------------------------------ helpers
CREATE OR REPLACE FUNCTION public.stock8_is_admin(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND (public.has_role(_uid,'super_admin')
    OR public.has_role(_uid,'dealer_admin'))
$$;
CREATE OR REPLACE FUNCTION public.stock8_can_manage_all(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.stock8_is_admin(_uid) OR (_uid IS NOT NULL AND
    public.has_role(_uid,'dealer_manager'))
$$;
CREATE OR REPLACE FUNCTION public.stock8_can_import(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.stock8_can_manage_all(_uid) OR (_uid IS NOT NULL AND
    public.has_role(_uid,'accountant'))
$$;
CREATE OR REPLACE FUNCTION public.stock8_branch_ok(_uid uuid, _branch uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND _branch IS NOT NULL AND (
    public.stock8_can_manage_all(_uid)
    OR public.has_role(_uid,'accountant')
    OR public.has_role(_uid,'auditor') OR public.has_role(_uid,'owner')
    OR ((public.has_role(_uid,'branch_manager') OR public.has_role(_uid,'sales'))
        AND public.user_branch(_uid) = _branch))
$$;
CREATE OR REPLACE FUNCTION public.stock8_branch_write(_uid uuid, _branch uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND _branch IS NOT NULL AND (
    public.stock8_can_manage_all(_uid)
    OR (public.has_role(_uid,'branch_manager')
        AND public.user_branch(_uid) = _branch))
$$;
CREATE OR REPLACE FUNCTION public.stock8_can_use(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND (
    public.stock8_can_manage_all(_uid)
    OR public.has_role(_uid,'accountant') OR public.has_role(_uid,'auditor')
    OR public.has_role(_uid,'owner') OR public.has_role(_uid,'branch_manager')
    OR public.has_role(_uid,'sales'))
$$;
CREATE OR REPLACE FUNCTION public.stock8_method(_m text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN lower(coalesce(_m,'cash')) IN
    ('cash','bkash','nagad','bank','cheque','rocket','card','online')
    THEN lower(coalesce(_m,'cash')) ELSE NULL END
$$;
CREATE OR REPLACE FUNCTION public.stock8_num(_v text)
RETURNS numeric LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v text := nullif(trim(coalesce(_v,'')),'');
BEGIN
  IF v IS NULL THEN RETURN NULL; END IF;
  v := replace(replace(v,',',''),' ','');
  IF v !~ '^-?[0-9]+(\.[0-9]+)?$' THEN RETURN NULL; END IF;
  RETURN v::numeric;
END $$;
CREATE OR REPLACE FUNCTION public.stock8_audit(_actor uuid, _action text, _details jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (_actor, _action, _details)
$$;
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'stock8_is_admin(uuid)','stock8_can_manage_all(uuid)',
    'stock8_can_import(uuid)','stock8_branch_ok(uuid,uuid)',
    'stock8_branch_write(uuid,uuid)','stock8_can_use(uuid)',
    'stock8_method(text)','stock8_num(text)',
    'stock8_audit(uuid,text,jsonb)']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon, authenticated', f);
  END LOOP;
END $$;

-- ------------------------------------------------------------ centre read
CREATE OR REPLACE FUNCTION public.stock8_centre(p jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_cost boolean := public.can_see_cost(v_uid);
  v_branch uuid := nullif(p->>'branch_id','')::uuid;
  v_all boolean := public.stock8_can_manage_all(v_uid)
    OR public.has_role(v_uid,'accountant') OR public.has_role(v_uid,'auditor')
    OR public.has_role(v_uid,'owner');
BEGIN
  IF NOT public.stock8_can_use(v_uid) THEN
    RAISE EXCEPTION 'You cannot open SIM / spare / bin centre';
  END IF;
  IF NOT v_all THEN v_branch := public.user_branch(v_uid); END IF;
  RETURN jsonb_build_object(
    'can_cost', v_cost,
    'can_import', public.stock8_can_import(v_uid),
    'can_manage_all', public.stock8_can_manage_all(v_uid),
    'branches', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id',b.id,'name',b.name,'code',b.code,'is_dealer_house',b.is_dealer_house)
        ORDER BY b.is_dealer_house DESC, b.name)
      FROM public.branches b WHERE b.active
        AND (v_all OR b.id = public.user_branch(v_uid))),'[]'::jsonb),
    'bins', coalesce((SELECT jsonb_agg(x ORDER BY x->>'branch_name', x->>'code') FROM (
        SELECT jsonb_build_object('id',l.id,'branch_id',l.branch_id,
          'branch_name',br.name,'code',l.code,'name',l.name,'zone',l.zone,
          'note',l.note,'active',l.active,
          'assigned_count',(SELECT count(*) FROM public.stock_bin_assignments a WHERE a.bin_id=l.id),
          'assigned_qty',(SELECT coalesce(sum(a.qty),0) FROM public.stock_bin_assignments a WHERE a.bin_id=l.id)
        ) AS x
        FROM public.stock_locations l JOIN public.branches br ON br.id=l.branch_id
        WHERE (v_branch IS NULL OR l.branch_id=v_branch)
          AND (v_all OR l.branch_id=public.user_branch(v_uid))) s),'[]'::jsonb),
    'items', coalesce((SELECT jsonb_agg(x ORDER BY x->>'kind', x->>'name') FROM (
        SELECT jsonb_build_object('id',i.id,'kind',i.kind,'branch_id',i.branch_id,
          'branch_name',br.name,'name',i.name,'sku',i.sku,'operator',i.operator,
          'sim_number',i.sim_number,'serial_no',i.serial_no,
          'activation_status',i.activation_status,'status',i.status,
          'qty_on_hand',i.qty_on_hand,'qty_damaged',i.qty_damaged,
          'unit_cost',CASE WHEN v_cost THEN i.unit_cost END,
          'sale_price',i.sale_price,'commission_amount',i.commission_amount,
          'low_stock_threshold',i.low_stock_threshold,
          'low_stock',(i.status='in_stock' AND i.qty_on_hand<=i.low_stock_threshold),
          'supplier_name',i.supplier_name,'bin_id',i.bin_id,
          'bin_code',(SELECT l.code FROM public.stock_locations l WHERE l.id=i.bin_id),
          'note',i.note,'created_at',i.created_at) AS x
        FROM public.sim_spare_items i JOIN public.branches br ON br.id=i.branch_id
        WHERE (v_branch IS NULL OR i.branch_id=v_branch)
          AND (v_all OR i.branch_id=public.user_branch(v_uid))
        ORDER BY i.created_at DESC LIMIT 1000) s),'[]'::jsonb),
    'movements', coalesce((SELECT jsonb_agg(x ORDER BY x->>'created_at' DESC) FROM (
        SELECT jsonb_build_object('id',m.id,'item_id',m.item_id,'item_name',i.name,
          'kind',i.kind,'branch_id',m.branch_id,'branch_name',br.name,
          'movement_type',m.movement_type,'qty_delta',m.qty_delta,
          'unit_cost',CASE WHEN v_cost THEN m.unit_cost END,
          'sale_price',m.sale_price,'commission_amount',m.commission_amount,
          'method',m.method,'reference',m.reference,
          'customer_name',m.customer_name,'moved_on',m.moved_on,
          'created_at',m.created_at) AS x
        FROM public.sim_spare_movements m
        JOIN public.sim_spare_items i ON i.id=m.item_id
        JOIN public.branches br ON br.id=m.branch_id
        WHERE (v_branch IS NULL OR m.branch_id=v_branch)
          AND (v_all OR m.branch_id=public.user_branch(v_uid))
        ORDER BY m.created_at DESC LIMIT 300) s),'[]'::jsonb),
    'assignments', coalesce((SELECT jsonb_agg(x ORDER BY x->>'bin_code', x->>'label') FROM (
        SELECT jsonb_build_object('id',a.id,'entity_type',a.entity_type,
          'entity_id',a.entity_id,'branch_id',a.branch_id,'branch_name',br.name,
          'bin_id',a.bin_id,'bin_code',l.code,'bin_name',l.name,'qty',a.qty,
          'label',a.label) AS x
        FROM public.stock_bin_assignments a
        JOIN public.stock_locations l ON l.id=a.bin_id
        JOIN public.branches br ON br.id=a.branch_id
        WHERE (v_branch IS NULL OR a.branch_id=v_branch)
          AND (v_all OR a.branch_id=public.user_branch(v_uid))
        LIMIT 2000) s),'[]'::jsonb),
    'unassigned', jsonb_build_object(
      'phones',(SELECT count(*) FROM public.inventory_items ii
        WHERE ii.status='in_stock' AND (v_branch IS NULL OR ii.branch_id=v_branch)
          AND (v_all OR ii.branch_id=public.user_branch(v_uid))
          AND NOT EXISTS (SELECT 1 FROM public.stock_bin_assignments a
            WHERE a.entity_type='phone' AND a.entity_id=ii.id)),
      'accessory_products',(SELECT count(*) FROM public.accessory_stock s
        WHERE s.qty_on_hand>0 AND (v_branch IS NULL OR s.branch_id=v_branch)
          AND (v_all OR s.branch_id=public.user_branch(v_uid))
          AND NOT EXISTS (SELECT 1 FROM public.stock_bin_assignments a
            WHERE a.entity_type='accessory' AND a.entity_id=s.product_id
              AND a.branch_id=s.branch_id)),
      'sim_spare',(SELECT count(*) FROM public.sim_spare_items i
        WHERE i.status='in_stock' AND i.qty_on_hand>0 AND i.bin_id IS NULL
          AND (v_branch IS NULL OR i.branch_id=v_branch)
          AND (v_all OR i.branch_id=public.user_branch(v_uid)))),
    'stocktakes', coalesce((SELECT jsonb_agg(x ORDER BY x->>'created_at' DESC) FROM (
        SELECT jsonb_build_object('id',t.id,'branch_id',t.branch_id,
          'branch_name',br.name,'bin_id',t.bin_id,'status',t.status,
          'note',t.note,'created_at',t.created_at,
          'lines',(SELECT coalesce(jsonb_agg(jsonb_build_object(
              'entity_type',ln.entity_type,'entity_id',ln.entity_id,
              'label',ln.label,'expected_qty',ln.expected_qty,
              'counted_qty',ln.counted_qty,'variance',ln.variance,
              'applied',ln.applied) ORDER BY ln.label),'[]'::jsonb)
            FROM public.bin_stocktake_lines ln WHERE ln.stocktake_id=t.id)) AS x
        FROM public.bin_stocktakes t JOIN public.branches br ON br.id=t.branch_id
        WHERE (v_branch IS NULL OR t.branch_id=v_branch)
          AND (v_all OR t.branch_id=public.user_branch(v_uid))
        ORDER BY t.created_at DESC LIMIT 50) s),'[]'::jsonb),
    'import_batches', CASE WHEN public.stock8_can_import(v_uid) THEN
      coalesce((SELECT jsonb_agg(x ORDER BY x->>'created_at' DESC) FROM (
        SELECT jsonb_build_object('id',b.id,'kind',b.kind,'status',b.status,
          'mode',b.mode,'total_rows',b.total_rows,'valid_rows',b.valid_rows,
          'error_rows',b.error_rows,'duplicate_rows',b.duplicate_rows,
          'applied_rows',b.applied_rows,'skipped_rows',b.skipped_rows,
          'created_at',b.created_at,'applied_at',b.applied_at,
          'rolled_back_at',b.rolled_back_at) AS x
        FROM public.import_batches b ORDER BY b.created_at DESC LIMIT 50) s),'[]'::jsonb)
      ELSE '[]'::jsonb END,
    'suppliers', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id',s.id,'name',s.name) ORDER BY s.name)
      FROM public.suppliers s LIMIT 500),'[]'::jsonb)
  );
END $$;
REVOKE ALL ON FUNCTION public.stock8_centre(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.stock8_centre(jsonb) TO authenticated;

-- ------------------------------------------------------------ bins
CREATE OR REPLACE FUNCTION public.stock8_bin_upsert(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_id uuid := nullif(p->>'id','')::uuid;
  v_branch uuid := nullif(p->>'branch_id','')::uuid;
  v_code text := nullif(trim(coalesce(p->>'code','')),'');
  v_name text := nullif(trim(coalesce(p->>'name','')),'');
  r public.stock_locations%ROWTYPE;
BEGIN
  IF v_code IS NULL OR v_name IS NULL OR v_branch IS NULL THEN
    RAISE EXCEPTION 'Branch, bin code and bin name are required';
  END IF;
  IF NOT public.stock8_branch_write(v_uid, v_branch) THEN
    RAISE EXCEPTION 'You cannot manage bins for this branch';
  END IF;
  IF v_id IS NULL THEN
    INSERT INTO public.stock_locations(branch_id,code,name,zone,note,active,created_by)
    VALUES (v_branch,v_code,v_name,nullif(trim(coalesce(p->>'zone','')),''),
      nullif(trim(coalesce(p->>'note','')),''), coalesce((p->>'active')::boolean,true), v_uid)
    RETURNING * INTO r;
  ELSE
    SELECT * INTO r FROM public.stock_locations WHERE id=v_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Bin not found'; END IF;
    IF NOT public.stock8_branch_write(v_uid, r.branch_id) THEN
      RAISE EXCEPTION 'You cannot manage bins for this branch';
    END IF;
    UPDATE public.stock_locations SET code=v_code,name=v_name,
      zone=nullif(trim(coalesce(p->>'zone','')),''),
      note=nullif(trim(coalesce(p->>'note','')),''),
      active=coalesce((p->>'active')::boolean,active), updated_at=now()
    WHERE id=v_id RETURNING * INTO r;
  END IF;
  PERFORM public.stock8_audit(v_uid,'stock8_bin_upsert',
    jsonb_build_object('id',r.id,'branch_id',r.branch_id,'code',r.code));
  RETURN jsonb_build_object('id',r.id,'code',r.code,'name',r.name);
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'A bin with this code already exists in this branch';
END $$;
REVOKE ALL ON FUNCTION public.stock8_bin_upsert(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.stock8_bin_upsert(jsonb) TO authenticated;

-- Assign / move / unassign one entity. p: entity_type, entity_id,
-- branch_id, bin_id (null = unassign), qty (accessory/spare), label.
CREATE OR REPLACE FUNCTION public.stock8_bin_assign(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_type text := lower(coalesce(p->>'entity_type',''));
  v_entity uuid := nullif(p->>'entity_id','')::uuid;
  v_branch uuid := nullif(p->>'branch_id','')::uuid;
  v_bin uuid := nullif(p->>'bin_id','')::uuid;
  v_qty integer := greatest(coalesce((p->>'qty')::integer,1),1);
  v_label text := nullif(trim(coalesce(p->>'label','')),'');
  v_bin_branch uuid; v_ok boolean := false; v_stock integer;
BEGIN
  IF v_type NOT IN ('phone','accessory','sim','spare') OR v_entity IS NULL
     OR v_branch IS NULL THEN
    RAISE EXCEPTION 'Entity type, entity and branch are required';
  END IF;
  IF NOT public.stock8_branch_write(v_uid, v_branch)
     AND NOT (public.has_role(v_uid,'sales')
              AND public.user_branch(v_uid)=v_branch) THEN
    RAISE EXCEPTION 'You cannot assign bins in this branch';
  END IF;
  -- Entity must really be in this branch / in stock.
  IF v_type='phone' THEN
    SELECT true, 1 INTO v_ok, v_stock FROM public.inventory_items
     WHERE id=v_entity AND branch_id=v_branch AND status='in_stock';
    v_qty := 1;
  ELSIF v_type='accessory' THEN
    SELECT true, qty_on_hand INTO v_ok, v_stock FROM public.accessory_stock
     WHERE product_id=v_entity AND branch_id=v_branch;
  ELSE
    SELECT true, qty_on_hand INTO v_ok, v_stock FROM public.sim_spare_items
     WHERE id=v_entity AND branch_id=v_branch AND kind=v_type
       AND status='in_stock';
    IF v_type='sim' THEN v_qty := 1; END IF;
  END IF;
  IF NOT coalesce(v_ok,false) THEN
    RAISE EXCEPTION 'That stock is not in stock in this branch';
  END IF;
  IF v_qty > coalesce(v_stock,0) THEN
    RAISE EXCEPTION 'Bin quantity cannot exceed stock on hand (%)', v_stock;
  END IF;
  IF v_bin IS NULL THEN
    DELETE FROM public.stock_bin_assignments
     WHERE entity_type=v_type AND entity_id=v_entity AND branch_id=v_branch;
    IF v_type IN ('sim','spare') THEN
      UPDATE public.sim_spare_items SET bin_id=NULL, updated_at=now() WHERE id=v_entity;
    END IF;
    PERFORM public.stock8_audit(v_uid,'stock8_bin_unassign',
      jsonb_build_object('entity_type',v_type,'entity_id',v_entity,'branch_id',v_branch));
    RETURN jsonb_build_object('status','unassigned');
  END IF;
  SELECT branch_id INTO v_bin_branch FROM public.stock_locations
   WHERE id=v_bin AND active;
  IF v_bin_branch IS NULL OR v_bin_branch <> v_branch THEN
    RAISE EXCEPTION 'Bin does not belong to this branch (or is inactive)';
  END IF;
  IF v_type IN ('phone','sim') THEN
    DELETE FROM public.stock_bin_assignments
     WHERE entity_type=v_type AND entity_id=v_entity;
  ELSE
    DELETE FROM public.stock_bin_assignments
     WHERE entity_type=v_type AND entity_id=v_entity AND branch_id=v_branch;
  END IF;
  INSERT INTO public.stock_bin_assignments
    (entity_type,entity_id,branch_id,bin_id,qty,label,assigned_by)
  VALUES (v_type,v_entity,v_branch,v_bin,v_qty,v_label,v_uid);
  IF v_type IN ('sim','spare') THEN
    UPDATE public.sim_spare_items SET bin_id=v_bin, updated_at=now() WHERE id=v_entity;
  END IF;
  PERFORM public.stock8_audit(v_uid,'stock8_bin_assign',
    jsonb_build_object('entity_type',v_type,'entity_id',v_entity,
      'branch_id',v_branch,'bin_id',v_bin,'qty',v_qty));
  RETURN jsonb_build_object('status','assigned','bin_id',v_bin,'qty',v_qty);
END $$;
REVOKE ALL ON FUNCTION public.stock8_bin_assign(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.stock8_bin_assign(jsonb) TO authenticated;

-- Search / scan: IMEI, SIM number/serial, accessory or spare name.
CREATE OR REPLACE FUNCTION public.stock8_bin_search(p jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_q text := trim(coalesce(p->>'q',''));
  v_all boolean := public.stock8_can_manage_all(v_uid)
    OR public.has_role(v_uid,'accountant') OR public.has_role(v_uid,'auditor')
    OR public.has_role(v_uid,'owner');
BEGIN
  IF NOT public.stock8_can_use(v_uid) THEN RAISE EXCEPTION 'Not allowed'; END IF;
  IF length(v_q) < 2 THEN RETURN '[]'::jsonb; END IF;
  RETURN coalesce((SELECT jsonb_agg(x) FROM (
    SELECT jsonb_build_object('entity_type','phone','entity_id',ii.id,
      'label',pr.brand||' '||pr.model||coalesce(' '||pr.variant,'')||' · IMEI '||ii.imei,
      'branch_id',ii.branch_id,'branch_name',br.name,'status',ii.status,'qty',1,
      'bin_code',l.code,'bin_name',l.name) AS x
    FROM public.inventory_items ii
    JOIN public.products pr ON pr.id=ii.product_id
    JOIN public.branches br ON br.id=ii.branch_id
    LEFT JOIN public.stock_bin_assignments a
      ON a.entity_type='phone' AND a.entity_id=ii.id
    LEFT JOIN public.stock_locations l ON l.id=a.bin_id
    WHERE (ii.imei ILIKE '%'||v_q||'%' OR coalesce(ii.imei2,'') ILIKE '%'||v_q||'%'
        OR (pr.brand||' '||pr.model) ILIKE '%'||v_q||'%')
      AND (v_all OR ii.branch_id=public.user_branch(v_uid))
    UNION ALL
    SELECT jsonb_build_object('entity_type',i.kind,'entity_id',i.id,
      'label',i.name||coalesce(' · '||i.sim_number,'')||coalesce(' · '||i.serial_no,''),
      'branch_id',i.branch_id,'branch_name',br.name,'status',i.status,
      'qty',i.qty_on_hand,'bin_code',l.code,'bin_name',l.name)
    FROM public.sim_spare_items i
    JOIN public.branches br ON br.id=i.branch_id
    LEFT JOIN public.stock_locations l ON l.id=i.bin_id
    WHERE (i.name ILIKE '%'||v_q||'%' OR coalesce(i.sim_number,'') ILIKE '%'||v_q||'%'
        OR coalesce(i.serial_no,'') ILIKE '%'||v_q||'%'
        OR coalesce(i.sku,'') ILIKE '%'||v_q||'%')
      AND (v_all OR i.branch_id=public.user_branch(v_uid))
    UNION ALL
    SELECT jsonb_build_object('entity_type','accessory','entity_id',pr.id,
      'label',pr.brand||' '||pr.model||coalesce(' '||pr.variant,''),
      'branch_id',s.branch_id,'branch_name',br.name,'status','in_stock',
      'qty',s.qty_on_hand,'bin_code',l.code,'bin_name',l.name)
    FROM public.accessory_stock s
    JOIN public.products pr ON pr.id=s.product_id
    JOIN public.branches br ON br.id=s.branch_id
    LEFT JOIN public.stock_bin_assignments a
      ON a.entity_type='accessory' AND a.entity_id=s.product_id
     AND a.branch_id=s.branch_id
    LEFT JOIN public.stock_locations l ON l.id=a.bin_id
    WHERE (pr.brand||' '||pr.model) ILIKE '%'||v_q||'%'
      AND (v_all OR s.branch_id=public.user_branch(v_uid))
    LIMIT 100) s),'[]'::jsonb);
END $$;
REVOKE ALL ON FUNCTION public.stock8_bin_search(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.stock8_bin_search(jsonb) TO authenticated;

-- Stocktake by bin: record expected vs counted; optional apply
-- adjusts accessory / spare quantity (phone & SIM variance is
-- audit-only, exactly like the existing stock count).
CREATE OR REPLACE FUNCTION public.stock8_stocktake(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_branch uuid := nullif(p->>'branch_id','')::uuid;
  v_bin uuid := nullif(p->>'bin_id','')::uuid;
  v_apply boolean := coalesce((p->>'apply')::boolean,false);
  v_id uuid; ln jsonb; v_var integer; v_applied integer := 0;
  v_type text; v_entity uuid; v_exp integer; v_cnt integer;
BEGIN
  IF v_branch IS NULL OR NOT public.stock8_branch_write(v_uid,v_branch) THEN
    RAISE EXCEPTION 'You cannot stocktake this branch';
  END IF;
  IF jsonb_typeof(coalesce(p->'lines','[]'::jsonb)) <> 'array'
     OR jsonb_array_length(coalesce(p->'lines','[]'::jsonb)) = 0 THEN
    RAISE EXCEPTION 'Add at least one counted line';
  END IF;
  INSERT INTO public.bin_stocktakes(branch_id,bin_id,status,note,created_by)
  VALUES (v_branch,v_bin,CASE WHEN v_apply THEN 'applied' ELSE 'counted' END,
    nullif(trim(coalesce(p->>'note','')),''),v_uid) RETURNING id INTO v_id;
  FOR ln IN SELECT * FROM jsonb_array_elements(p->'lines') LOOP
    v_type := lower(coalesce(ln->>'entity_type',''));
    v_entity := nullif(ln->>'entity_id','')::uuid;
    v_exp := greatest(coalesce((ln->>'expected_qty')::integer,0),0);
    v_cnt := greatest(coalesce((ln->>'counted_qty')::integer,0),0);
    v_var := v_cnt - v_exp;
    INSERT INTO public.bin_stocktake_lines
      (stocktake_id,entity_type,entity_id,label,expected_qty,counted_qty,variance,note)
    VALUES (v_id,v_type,v_entity,nullif(trim(coalesce(ln->>'label','')),''),
      v_exp,v_cnt,v_var,nullif(trim(coalesce(ln->>'note','')),''));
    IF v_apply AND v_var <> 0 AND v_type='spare' THEN
      UPDATE public.sim_spare_items
         SET qty_on_hand=greatest(qty_on_hand+v_var,0),
             status=CASE WHEN qty_on_hand+v_var>0 THEN 'in_stock' ELSE 'out_of_stock' END,
             updated_at=now()
       WHERE id=v_entity AND branch_id=v_branch;
      IF FOUND THEN
        INSERT INTO public.sim_spare_movements
          (item_id,branch_id,movement_type,qty_delta,bin_id,reason,created_by)
        VALUES (v_entity,v_branch,
          CASE WHEN v_var>0 THEN 'adjust_in' ELSE 'adjust_out' END,
          v_var,v_bin,'Bin stocktake '||v_id,v_uid);
        UPDATE public.bin_stocktake_lines SET applied=true
         WHERE stocktake_id=v_id AND entity_id=v_entity AND entity_type=v_type;
        v_applied := v_applied + 1;
      END IF;
    ELSIF v_apply AND v_var <> 0 AND v_type='accessory' THEN
      UPDATE public.accessory_stock
         SET qty_on_hand=greatest(qty_on_hand+v_var,0),
             qty=greatest(qty_on_hand+v_var,0), updated_at=now()
       WHERE product_id=v_entity AND branch_id=v_branch;
      IF FOUND THEN
        INSERT INTO public.accessory_movements
          (product_id,branch_id,movement_type,qty_delta,qty,reference,reason,created_by)
        VALUES (v_entity,v_branch,
          CASE WHEN v_var>0 THEN 'adjust_in' ELSE 'adjust_out' END,
          v_var,abs(v_var),'Bin stocktake','Bin stocktake '||v_id,v_uid);
        UPDATE public.bin_stocktake_lines SET applied=true
         WHERE stocktake_id=v_id AND entity_id=v_entity AND entity_type=v_type;
        v_applied := v_applied + 1;
      END IF;
    END IF;
  END LOOP;
  IF v_apply THEN
    UPDATE public.bin_stocktakes SET applied_by=v_uid, applied_at=now() WHERE id=v_id;
  END IF;
  PERFORM public.stock8_audit(v_uid,'stock8_stocktake',
    jsonb_build_object('id',v_id,'branch_id',v_branch,'bin_id',v_bin,
      'apply',v_apply,'applied_lines',v_applied));
  RETURN jsonb_build_object('id',v_id,'applied_lines',v_applied,
    'lines',(SELECT coalesce(jsonb_agg(jsonb_build_object(
        'label',label,'expected_qty',expected_qty,'counted_qty',counted_qty,
        'variance',variance,'applied',applied)),'[]'::jsonb)
      FROM public.bin_stocktake_lines WHERE stocktake_id=v_id));
END $$;
REVOKE ALL ON FUNCTION public.stock8_stocktake(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.stock8_stocktake(jsonb) TO authenticated;

-- ------------------------------------------------------------ SIM / spare
-- Purchase / opening. New item (kind+name) or restock spare (item_id).
-- Paid purchase posts a cash-book expense 'SIM / spare purchase'
-- (balance-sheet movement in accounting); opening posts no money.
CREATE OR REPLACE FUNCTION public.sim_spare_purchase(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_item uuid := nullif(p->>'item_id','')::uuid;
  v_kind text := lower(coalesce(p->>'kind','spare'));
  v_branch uuid := nullif(p->>'branch_id','')::uuid;
  v_qty integer := coalesce((p->>'qty')::integer,1);
  v_cost numeric := coalesce(public.stock8_num(p->>'unit_cost'),0);
  v_price numeric := coalesce(public.stock8_num(p->>'sale_price'),0);
  v_comm numeric := coalesce(public.stock8_num(p->>'commission_amount'),0);
  v_method text := public.stock8_method(p->>'method');
  v_opening boolean := coalesce((p->>'opening')::boolean,false);
  v_paid numeric := public.stock8_num(p->>'paid_amount');
  v_txn uuid; v_mov uuid; r public.sim_spare_items%ROWTYPE;
BEGIN
  IF v_kind NOT IN ('sim','spare') THEN RAISE EXCEPTION 'Kind must be sim or spare'; END IF;
  IF v_qty <= 0 THEN RAISE EXCEPTION 'Quantity must be positive'; END IF;
  IF v_kind='sim' AND v_qty <> 1 THEN
    RAISE EXCEPTION 'Each SIM is one row — add SIMs one by one';
  END IF;
  IF v_method IS NULL THEN RAISE EXCEPTION 'Choose a valid payment method'; END IF;
  IF v_item IS NOT NULL THEN
    SELECT * INTO r FROM public.sim_spare_items WHERE id=v_item FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Item not found'; END IF;
    v_branch := r.branch_id; v_kind := r.kind;
    IF v_kind='sim' THEN RAISE EXCEPTION 'A SIM cannot be restocked'; END IF;
  END IF;
  IF v_branch IS NULL OR NOT public.stock8_branch_write(v_uid,v_branch) THEN
    RAISE EXCEPTION 'You cannot purchase into this branch';
  END IF;
  IF v_item IS NULL THEN
    IF nullif(trim(coalesce(p->>'name','')),'') IS NULL THEN
      RAISE EXCEPTION 'Item name is required';
    END IF;
    IF v_kind='sim' AND nullif(trim(coalesce(p->>'sim_number','')),'') IS NULL
       AND nullif(trim(coalesce(p->>'serial_no','')),'') IS NULL THEN
      RAISE EXCEPTION 'A SIM needs its number or serial';
    END IF;
    INSERT INTO public.sim_spare_items
      (kind,branch_id,name,sku,operator,sim_number,serial_no,activation_status,
       status,qty_on_hand,unit_cost,sale_price,commission_amount,
       low_stock_threshold,supplier_id,supplier_name,bin_id,note,created_by)
    VALUES (v_kind,v_branch,trim(p->>'name'),
      nullif(trim(coalesce(p->>'sku','')),''),
      nullif(trim(coalesce(p->>'operator','')),''),
      nullif(trim(coalesce(p->>'sim_number','')),''),
      nullif(trim(coalesce(p->>'serial_no','')),''),
      coalesce(nullif(p->>'activation_status',''),'not_activated'),
      'in_stock',v_qty,v_cost,v_price,v_comm,
      greatest(coalesce((p->>'low_stock_threshold')::integer,2),0),
      nullif(p->>'supplier_id','')::uuid,
      nullif(trim(coalesce(p->>'supplier_name','')),''),
      nullif(p->>'bin_id','')::uuid,
      nullif(trim(coalesce(p->>'note','')),''),v_uid)
    RETURNING * INTO r;
  ELSE
    UPDATE public.sim_spare_items SET
      qty_on_hand=qty_on_hand+v_qty, status='in_stock',
      unit_cost=CASE WHEN v_cost>0 THEN
        round(((qty_on_hand*unit_cost)+(v_qty*v_cost))/greatest(qty_on_hand+v_qty,1),2)
        ELSE unit_cost END,
      sale_price=CASE WHEN v_price>0 THEN v_price ELSE sale_price END,
      commission_amount=CASE WHEN v_comm>0 THEN v_comm ELSE commission_amount END,
      updated_at=now()
    WHERE id=v_item RETURNING * INTO r;
  END IF;
  v_paid := coalesce(v_paid, CASE WHEN v_opening THEN 0 ELSE v_qty*v_cost END);
  IF NOT v_opening AND v_paid > 0 THEN
    INSERT INTO public.transactions
      (branch_id,kind,category,amount,note,ref_id,method,reference,created_by)
    VALUES (v_branch,'expense','SIM / spare purchase',v_paid,
      (CASE WHEN v_kind='sim' THEN 'SIM purchase: ' ELSE 'Spare purchase: ' END)
        ||r.name||' x'||v_qty,
      r.id,v_method,nullif(trim(coalesce(p->>'reference','')),''),v_uid)
    RETURNING id INTO v_txn;
  END IF;
  INSERT INTO public.sim_spare_movements
    (item_id,branch_id,movement_type,qty_delta,unit_cost,method,reference,
     bin_id,transaction_id,reason,created_by)
  VALUES (r.id,v_branch,CASE WHEN v_opening THEN 'opening' ELSE 'purchase' END,
    v_qty,v_cost,CASE WHEN v_opening THEN NULL ELSE v_method END,
    nullif(trim(coalesce(p->>'reference','')),''),r.bin_id,v_txn,
    nullif(trim(coalesce(p->>'note','')),''),v_uid)
  RETURNING id INTO v_mov;
  IF r.bin_id IS NOT NULL THEN
    DELETE FROM public.stock_bin_assignments
     WHERE entity_type=r.kind AND entity_id=r.id;
    INSERT INTO public.stock_bin_assignments
      (entity_type,entity_id,branch_id,bin_id,qty,label,assigned_by)
    VALUES (r.kind,r.id,v_branch,r.bin_id,r.qty_on_hand,r.name,v_uid);
  END IF;
  PERFORM public.stock8_audit(v_uid,'sim_spare_purchase',
    jsonb_build_object('item_id',r.id,'kind',r.kind,'branch_id',v_branch,
      'qty',v_qty,'opening',v_opening,'paid',v_paid,'method',v_method));
  RETURN jsonb_build_object('id',r.id,'movement_id',v_mov,
    'qty_on_hand',r.qty_on_hand,'transaction_id',v_txn);
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'That SIM number/serial already exists in stock';
END $$;
REVOKE ALL ON FUNCTION public.sim_spare_purchase(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sim_spare_purchase(jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.sim_spare_sale(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_item uuid := nullif(p->>'item_id','')::uuid;
  v_qty integer := coalesce((p->>'qty')::integer,1);
  v_method text := public.stock8_method(p->>'method');
  r public.sim_spare_items%ROWTYPE;
  v_price numeric; v_comm numeric; v_txn uuid; v_ctxn uuid; v_mov uuid;
BEGIN
  SELECT * INTO r FROM public.sim_spare_items WHERE id=v_item FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Item not found'; END IF;
  IF NOT (public.stock8_branch_write(v_uid,r.branch_id)
      OR (public.has_role(v_uid,'sales')
          AND public.user_branch(v_uid)=r.branch_id)) THEN
    RAISE EXCEPTION 'You cannot sell from this branch';
  END IF;
  IF r.status <> 'in_stock' OR r.qty_on_hand < v_qty OR v_qty <= 0 THEN
    RAISE EXCEPTION 'Not enough stock on hand';
  END IF;
  IF r.kind='sim' AND v_qty <> 1 THEN RAISE EXCEPTION 'A SIM sells one at a time'; END IF;
  IF v_method IS NULL THEN RAISE EXCEPTION 'Choose a valid payment method'; END IF;
  v_price := coalesce(public.stock8_num(p->>'sale_price'), r.sale_price);
  IF v_price < 0 THEN RAISE EXCEPTION 'Sale price cannot be negative'; END IF;
  v_comm := coalesce(public.stock8_num(p->>'commission_amount'), r.commission_amount, 0);
  UPDATE public.sim_spare_items SET
    qty_on_hand=qty_on_hand-v_qty,
    status=CASE WHEN qty_on_hand-v_qty<=0 THEN 'sold' ELSE 'in_stock' END,
    activation_status=CASE
      WHEN coalesce((p->>'activate')::boolean,false) THEN 'activated'
      ELSE activation_status END,
    updated_at=now()
  WHERE id=v_item RETURNING * INTO r;
  IF v_price*v_qty > 0 THEN
    INSERT INTO public.transactions
      (branch_id,kind,category,amount,note,ref_id,method,reference,created_by)
    VALUES (r.branch_id,'income','SIM / spare sale',v_price*v_qty,
      (CASE WHEN r.kind='sim' THEN 'SIM sale: ' ELSE 'Spare sale: ' END)
        ||r.name||' x'||v_qty
        ||coalesce(' · '||nullif(trim(coalesce(p->>'customer_name','')),''),''),
      r.id,v_method,nullif(trim(coalesce(p->>'reference','')),''),v_uid)
    RETURNING id INTO v_txn;
  END IF;
  -- Operator commission counts as income only when actually received.
  IF v_comm > 0 AND coalesce((p->>'commission_received')::boolean,false) THEN
    INSERT INTO public.transactions
      (branch_id,kind,category,amount,note,ref_id,method,reference,created_by)
    VALUES (r.branch_id,'income','SIM commission',v_comm,
      'SIM commission: '||r.name, r.id,
      coalesce(public.stock8_method(p->>'commission_method'),v_method),
      nullif(trim(coalesce(p->>'reference','')),''),v_uid)
    RETURNING id INTO v_ctxn;
  END IF;
  INSERT INTO public.sim_spare_movements
    (item_id,branch_id,movement_type,qty_delta,unit_cost,sale_price,
     commission_amount,method,reference,customer_name,customer_phone,
     transaction_id,commission_transaction_id,created_by)
  VALUES (r.id,r.branch_id,'sale',-v_qty,r.unit_cost,v_price,v_comm,v_method,
    nullif(trim(coalesce(p->>'reference','')),''),
    nullif(trim(coalesce(p->>'customer_name','')),''),
    nullif(trim(coalesce(p->>'customer_phone','')),''),
    v_txn,v_ctxn,v_uid)
  RETURNING id INTO v_mov;
  PERFORM public.stock8_audit(v_uid,'sim_spare_sale',
    jsonb_build_object('item_id',r.id,'qty',v_qty,'price',v_price,
      'commission',v_comm,'commission_received',v_ctxn IS NOT NULL,
      'method',v_method));
  RETURN jsonb_build_object('id',r.id,'movement_id',v_mov,
    'qty_on_hand',r.qty_on_hand,'total',v_price*v_qty,
    'commission_transaction_id',v_ctxn);
END $$;
REVOKE ALL ON FUNCTION public.sim_spare_sale(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sim_spare_sale(jsonb) TO authenticated;

-- Return a sale back into stock with a refund (money out, same or
-- chosen method). Commission already received is NOT auto-clawed;
-- the note says so and staff record any clawback separately.
CREATE OR REPLACE FUNCTION public.sim_spare_return(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_mov_id uuid := nullif(p->>'movement_id','')::uuid;
  m public.sim_spare_movements%ROWTYPE;
  r public.sim_spare_items%ROWTYPE;
  v_qty integer; v_refund numeric; v_method text; v_txn uuid; v_new uuid;
BEGIN
  SELECT * INTO m FROM public.sim_spare_movements
   WHERE id=v_mov_id AND movement_type='sale' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sale movement not found'; END IF;
  IF EXISTS (SELECT 1 FROM public.sim_spare_movements x
              WHERE x.reverses_id=m.id AND x.movement_type='return') THEN
    RAISE EXCEPTION 'This sale was already returned';
  END IF;
  SELECT * INTO r FROM public.sim_spare_items WHERE id=m.item_id FOR UPDATE;
  IF NOT public.stock8_branch_write(v_uid,r.branch_id) THEN
    RAISE EXCEPTION 'You cannot take returns in this branch';
  END IF;
  v_qty := least(greatest(coalesce((p->>'qty')::integer,abs(m.qty_delta)),1),
                 abs(m.qty_delta));
  v_method := coalesce(public.stock8_method(p->>'method'), m.method, 'cash');
  v_refund := coalesce(public.stock8_num(p->>'refund_amount'),
                       coalesce(m.sale_price,0)*v_qty);
  UPDATE public.sim_spare_items SET qty_on_hand=qty_on_hand+v_qty,
    status='in_stock', updated_at=now()
  WHERE id=r.id RETURNING * INTO r;
  IF v_refund > 0 THEN
    INSERT INTO public.transactions
      (branch_id,kind,category,amount,note,ref_id,method,reference,created_by)
    VALUES (r.branch_id,'expense','SIM / spare refund',v_refund,
      'SIM / spare return refund: '||r.name||' x'||v_qty,
      r.id,v_method,nullif(trim(coalesce(p->>'reference','')),''),v_uid)
    RETURNING id INTO v_txn;
  END IF;
  INSERT INTO public.sim_spare_movements
    (item_id,branch_id,movement_type,qty_delta,unit_cost,sale_price,method,
     reference,transaction_id,reverses_id,reason,created_by)
  VALUES (r.id,r.branch_id,'return',v_qty,m.unit_cost,m.sale_price,v_method,
    nullif(trim(coalesce(p->>'reference','')),''),v_txn,m.id,
    coalesce(nullif(trim(coalesce(p->>'reason','')),''),
      'Customer return (commission clawback, if any, recorded separately)'),
    v_uid)
  RETURNING id INTO v_new;
  PERFORM public.stock8_audit(v_uid,'sim_spare_return',
    jsonb_build_object('item_id',r.id,'movement_id',v_new,'qty',v_qty,
      'refund',v_refund,'method',v_method));
  RETURN jsonb_build_object('id',r.id,'movement_id',v_new,
    'qty_on_hand',r.qty_on_hand,'refund',v_refund);
END $$;
REVOKE ALL ON FUNCTION public.sim_spare_return(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sim_spare_return(jsonb) TO authenticated;

-- Transfer spare qty (or a whole SIM) to another branch. No money
-- moves — internal stock only, bin cleared at destination.
CREATE OR REPLACE FUNCTION public.sim_spare_transfer(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_item uuid := nullif(p->>'item_id','')::uuid;
  v_to uuid := nullif(p->>'to_branch_id','')::uuid;
  v_qty integer := coalesce((p->>'qty')::integer,1);
  r public.sim_spare_items%ROWTYPE; d public.sim_spare_items%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.sim_spare_items WHERE id=v_item FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Item not found'; END IF;
  IF v_to IS NULL OR v_to = r.branch_id THEN
    RAISE EXCEPTION 'Choose a different destination branch';
  END IF;
  IF NOT public.stock8_branch_write(v_uid,r.branch_id) THEN
    RAISE EXCEPTION 'You cannot transfer from this branch';
  END IF;
  IF r.status <> 'in_stock' OR r.qty_on_hand < v_qty OR v_qty <= 0 THEN
    RAISE EXCEPTION 'Not enough stock on hand';
  END IF;
  IF r.kind='sim' THEN
    IF v_qty <> 1 THEN RAISE EXCEPTION 'A SIM transfers one at a time'; END IF;
    UPDATE public.sim_spare_items SET branch_id=v_to, bin_id=NULL,
      updated_at=now() WHERE id=r.id RETURNING * INTO d;
    DELETE FROM public.stock_bin_assignments
     WHERE entity_type='sim' AND entity_id=r.id;
  ELSE
    UPDATE public.sim_spare_items SET qty_on_hand=qty_on_hand-v_qty,
      status=CASE WHEN qty_on_hand-v_qty<=0 THEN 'out_of_stock' ELSE 'in_stock' END,
      updated_at=now() WHERE id=r.id;
    SELECT * INTO d FROM public.sim_spare_items
     WHERE kind='spare' AND branch_id=v_to AND lower(name)=lower(r.name)
       AND coalesce(sku,'')=coalesce(r.sku,'')
     ORDER BY created_at LIMIT 1 FOR UPDATE;
    IF FOUND THEN
      UPDATE public.sim_spare_items SET qty_on_hand=qty_on_hand+v_qty,
        status='in_stock', updated_at=now() WHERE id=d.id RETURNING * INTO d;
    ELSE
      INSERT INTO public.sim_spare_items
        (kind,branch_id,name,sku,operator,status,qty_on_hand,unit_cost,
         sale_price,commission_amount,low_stock_threshold,supplier_id,
         supplier_name,note,created_by)
      VALUES ('spare',v_to,r.name,r.sku,r.operator,'in_stock',v_qty,
        r.unit_cost,r.sale_price,r.commission_amount,r.low_stock_threshold,
        r.supplier_id,r.supplier_name,'Transferred from branch',v_uid)
      RETURNING * INTO d;
    END IF;
  END IF;
  INSERT INTO public.sim_spare_movements
    (item_id,branch_id,movement_type,qty_delta,unit_cost,other_branch_id,reason,created_by)
  VALUES (r.id,r.branch_id,'transfer_out',-v_qty,r.unit_cost,v_to,
    nullif(trim(coalesce(p->>'note','')),''),v_uid);
  INSERT INTO public.sim_spare_movements
    (item_id,branch_id,movement_type,qty_delta,unit_cost,other_branch_id,reason,created_by)
  VALUES (d.id,v_to,'transfer_in',v_qty,r.unit_cost,r.branch_id,
    nullif(trim(coalesce(p->>'note','')),''),v_uid);
  PERFORM public.stock8_audit(v_uid,'sim_spare_transfer',
    jsonb_build_object('item_id',r.id,'to_item_id',d.id,'qty',v_qty,
      'from_branch',r.branch_id,'to_branch',v_to));
  RETURN jsonb_build_object('id',d.id,'from_item_id',r.id,'qty',v_qty);
END $$;
REVOKE ALL ON FUNCTION public.sim_spare_transfer(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sim_spare_transfer(jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.sim_spare_adjust(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_item uuid := nullif(p->>'item_id','')::uuid;
  v_kind text := lower(coalesce(p->>'kind','adjust_out'));
  v_qty integer := coalesce((p->>'qty')::integer,1);
  r public.sim_spare_items%ROWTYPE; v_delta integer;
BEGIN
  IF v_kind NOT IN ('adjust_in','adjust_out','damage','restore') THEN
    RAISE EXCEPTION 'Unknown adjustment kind';
  END IF;
  IF nullif(trim(coalesce(p->>'reason','')),'') IS NULL THEN
    RAISE EXCEPTION 'A reason is required for adjustment';
  END IF;
  SELECT * INTO r FROM public.sim_spare_items WHERE id=v_item FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Item not found'; END IF;
  IF NOT public.stock8_branch_write(v_uid,r.branch_id) THEN
    RAISE EXCEPTION 'You cannot adjust stock in this branch';
  END IF;
  IF v_qty <= 0 THEN RAISE EXCEPTION 'Quantity must be positive'; END IF;
  v_delta := CASE WHEN v_kind IN ('adjust_in','restore') THEN v_qty ELSE -v_qty END;
  IF r.qty_on_hand + v_delta < 0 THEN RAISE EXCEPTION 'Not enough stock on hand'; END IF;
  IF v_kind='restore' AND r.qty_damaged < v_qty THEN
    RAISE EXCEPTION 'Damaged quantity is less than restore quantity';
  END IF;
  UPDATE public.sim_spare_items SET
    qty_on_hand=qty_on_hand+v_delta,
    qty_damaged=CASE WHEN v_kind='damage' THEN qty_damaged+v_qty
                     WHEN v_kind='restore' THEN qty_damaged-v_qty
                     ELSE qty_damaged END,
    status=CASE WHEN qty_on_hand+v_delta>0 THEN 'in_stock'
                WHEN v_kind='damage' THEN 'damaged' ELSE 'out_of_stock' END,
    activation_status=CASE
      WHEN nullif(p->>'activation_status','') IS NOT NULL
        THEN p->>'activation_status' ELSE activation_status END,
    updated_at=now()
  WHERE id=r.id RETURNING * INTO r;
  INSERT INTO public.sim_spare_movements
    (item_id,branch_id,movement_type,qty_delta,unit_cost,reason,created_by)
  VALUES (r.id,r.branch_id,v_kind,v_delta,r.unit_cost,trim(p->>'reason'),v_uid);
  PERFORM public.stock8_audit(v_uid,'sim_spare_adjust',
    jsonb_build_object('item_id',r.id,'kind',v_kind,'qty',v_qty,
      'reason',trim(p->>'reason')));
  RETURN jsonb_build_object('id',r.id,'qty_on_hand',r.qty_on_hand,
    'qty_damaged',r.qty_damaged,'status',r.status);
END $$;
REVOKE ALL ON FUNCTION public.sim_spare_adjust(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sim_spare_adjust(jsonb) TO authenticated;

-- ------------------------------------------------------------ bulk import
-- Templates are downloaded from the page; rows arrive as JSON
-- objects keyed by template headers. Preview validates and stores
-- the batch WITHOUT touching business tables. Apply honours the
-- duplicate choice (skip / update) and records before/after per
-- row so the whole batch can be rolled back when still safe.
CREATE OR REPLACE FUNCTION public.import8_validate_row(
  _kind text, r jsonb, OUT _status text, OUT _error text,
  OUT _entity_type text, OUT _entity_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid; v_branch uuid;
BEGIN
  _status := 'valid'; _error := NULL; _entity_type := NULL; _entity_id := NULL;
  IF _kind='retailers' THEN
    _entity_type := 'retailer';
    IF nullif(trim(coalesce(r->>'shop_name','')),'') IS NULL THEN
      _status:='error'; _error:='shop_name is required'; RETURN; END IF;
    IF length(regexp_replace(coalesce(r->>'phone',''),'\D','','g')) < 11 THEN
      _status:='error'; _error:='phone must be a valid mobile number'; RETURN; END IF;
    IF coalesce(public.stock8_num(r->>'credit_limit'),0) < 0
       OR coalesce(public.stock8_num(r->>'discount_pct'),0) NOT BETWEEN 0 AND 100 THEN
      _status:='error'; _error:='credit_limit / discount_pct out of range'; RETURN; END IF;
    SELECT id INTO v_id FROM public.retailers
     WHERE regexp_replace(phone,'\D','','g')
         = regexp_replace(r->>'phone','\D','','g') LIMIT 1;
    IF v_id IS NOT NULL THEN _status:='duplicate'; _entity_id:=v_id;
      _error:='Retailer with this phone already exists'; END IF;
  ELSIF _kind='suppliers' THEN
    _entity_type := 'supplier';
    IF nullif(trim(coalesce(r->>'name','')),'') IS NULL THEN
      _status:='error'; _error:='name is required'; RETURN; END IF;
    IF coalesce(public.stock8_num(r->>'opening_payable'),0) < 0 THEN
      _status:='error'; _error:='opening_payable cannot be negative'; RETURN; END IF;
    SELECT id INTO v_id FROM public.suppliers
     WHERE lower(trim(name))=lower(trim(r->>'name')) LIMIT 1;
    IF v_id IS NOT NULL THEN _status:='duplicate'; _entity_id:=v_id;
      _error:='Supplier with this name already exists'; END IF;
  ELSIF _kind='products_prices' THEN
    _entity_type := 'product';
    IF nullif(trim(coalesce(r->>'brand','')),'') IS NULL
       OR nullif(trim(coalesce(r->>'model','')),'') IS NULL THEN
      _status:='error'; _error:='brand and model are required'; RETURN; END IF;
    IF coalesce(nullif(lower(trim(coalesce(r->>'kind',''))),''),'phone')
         NOT IN ('phone','accessory') THEN
      _status:='error'; _error:='kind must be phone or accessory'; RETURN; END IF;
    SELECT id INTO v_id FROM public.products
     WHERE lower(brand)=lower(trim(r->>'brand'))
       AND lower(model)=lower(trim(r->>'model'))
       AND coalesce(lower(variant),'')=coalesce(lower(nullif(trim(coalesce(r->>'variant','')),'')) ,'')
       AND kind=coalesce(nullif(lower(trim(coalesce(r->>'kind',''))),''),'phone')
     LIMIT 1;
    IF v_id IS NOT NULL THEN _status:='duplicate'; _entity_id:=v_id;
      _error:='Product already exists'; END IF;
  ELSIF _kind='sr_assignments' THEN
    _entity_type := 'assignment';
    IF nullif(trim(coalesce(r->>'retailer_phone','')),'') IS NULL
       OR nullif(trim(coalesce(r->>'sr_email','')),'') IS NULL
       OR nullif(trim(coalesce(r->>'brand','')),'') IS NULL THEN
      _status:='error';
      _error:='retailer_phone, sr_email and brand are required'; RETURN; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.retailers
        WHERE regexp_replace(phone,'\D','','g')
            = regexp_replace(r->>'retailer_phone','\D','','g')) THEN
      _status:='error'; _error:='Retailer phone not found'; RETURN; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.profiles
        WHERE lower(email)=lower(trim(r->>'sr_email'))) THEN
      _status:='error'; _error:='SR email not found (create the SR user first)';
      RETURN; END IF;
    SELECT a.id INTO v_id FROM public.retailer_sr_assignments a
      JOIN public.retailers rt ON rt.id=a.retailer_id
      JOIN public.profiles pf ON pf.id=a.sr_user_id
     WHERE regexp_replace(rt.phone,'\D','','g')
         = regexp_replace(r->>'retailer_phone','\D','','g')
       AND lower(pf.email)=lower(trim(r->>'sr_email'))
       AND lower(a.brand)=lower(trim(r->>'brand')) LIMIT 1;
    IF v_id IS NOT NULL THEN _status:='duplicate'; _entity_id:=v_id;
      _error:='Assignment already exists'; END IF;
  ELSIF _kind='opening_stock' THEN
    _entity_type := 'opening_stock';
    SELECT id INTO v_branch FROM public.branches
     WHERE lower(code)=lower(trim(coalesce(r->>'branch_code','')))
        OR lower(name)=lower(trim(coalesce(r->>'branch_code',''))) LIMIT 1;
    IF v_branch IS NULL THEN
      _status:='error'; _error:='branch_code not found'; RETURN; END IF;
    IF nullif(trim(coalesce(r->>'brand','')),'') IS NULL
       OR nullif(trim(coalesce(r->>'model','')),'') IS NULL THEN
      _status:='error'; _error:='brand and model are required'; RETURN; END IF;
    IF coalesce(nullif(lower(trim(coalesce(r->>'kind',''))),''),'phone')='phone' THEN
      IF length(regexp_replace(coalesce(r->>'imei',''),'\D','','g')) < 14 THEN
        _status:='error'; _error:='phone opening stock needs a valid imei';
        RETURN; END IF;
      SELECT id INTO v_id FROM public.inventory_items
       WHERE imei=trim(r->>'imei') LIMIT 1;
      IF v_id IS NOT NULL THEN _status:='duplicate'; _entity_id:=v_id;
        _error:='IMEI already exists'; END IF;
    ELSE
      IF coalesce((r->>'qty')::integer,0) <= 0 THEN
        _status:='error'; _error:='accessory opening stock needs qty > 0';
        RETURN; END IF;
      SELECT s.id INTO v_id FROM public.accessory_stock s
        JOIN public.products pr ON pr.id=s.product_id
       WHERE s.branch_id=v_branch
         AND lower(pr.brand)=lower(trim(r->>'brand'))
         AND lower(pr.model)=lower(trim(r->>'model'))
         AND coalesce(lower(pr.variant),'')
           = coalesce(lower(nullif(trim(coalesce(r->>'variant','')),'')) ,'')
       LIMIT 1;
      IF v_id IS NOT NULL THEN _status:='duplicate'; _entity_id:=v_id;
        _error:='Accessory stock row already exists (update adds quantity)';
      END IF;
    END IF;
  ELSE
    _status:='error'; _error:='Unknown import kind';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.import8_validate_row(text,jsonb)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.import8_preview(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_kind text := lower(coalesce(p->>'kind',''));
  v_rows jsonb := coalesce(p->'rows','[]'::jsonb);
  v_batch uuid; r jsonb; v_no integer := 0;
  v_status text; v_error text; v_etype text; v_eid uuid;
  v_valid integer:=0; v_err integer:=0; v_dup integer:=0;
BEGIN
  IF NOT public.stock8_can_import(v_uid) THEN
    RAISE EXCEPTION 'You cannot run bulk import';
  END IF;
  IF v_kind NOT IN ('retailers','sr_assignments','products_prices',
                    'opening_stock','suppliers') THEN
    RAISE EXCEPTION 'Unknown import kind';
  END IF;
  IF jsonb_typeof(v_rows) <> 'array' OR jsonb_array_length(v_rows)=0 THEN
    RAISE EXCEPTION 'No rows to preview';
  END IF;
  IF jsonb_array_length(v_rows) > 2000 THEN
    RAISE EXCEPTION 'Import at most 2000 rows at a time';
  END IF;
  INSERT INTO public.import_batches(kind,total_rows,note,created_by)
  VALUES (v_kind,jsonb_array_length(v_rows),
    nullif(trim(coalesce(p->>'note','')),''),v_uid) RETURNING id INTO v_batch;
  FOR r IN SELECT * FROM jsonb_array_elements(v_rows) LOOP
    v_no := v_no + 1;
    SELECT _status,_error,_entity_type,_entity_id
      INTO v_status,v_error,v_etype,v_eid
      FROM public.import8_validate_row(v_kind, r);
    IF v_status='valid' THEN v_valid:=v_valid+1;
    ELSIF v_status='duplicate' THEN v_dup:=v_dup+1;
    ELSE v_err:=v_err+1; END IF;
    INSERT INTO public.import_batch_rows
      (batch_id,row_no,raw,status,error,entity_type,entity_id)
    VALUES (v_batch,v_no,r,v_status,v_error,v_etype,v_eid);
  END LOOP;
  UPDATE public.import_batches SET valid_rows=v_valid,error_rows=v_err,
    duplicate_rows=v_dup WHERE id=v_batch;
  PERFORM public.stock8_audit(v_uid,'import8_preview',
    jsonb_build_object('batch_id',v_batch,'kind',v_kind,'total',v_no,
      'valid',v_valid,'errors',v_err,'duplicates',v_dup));
  RETURN public.import8_batch(jsonb_build_object('batch_id',v_batch));
END $$;
REVOKE ALL ON FUNCTION public.import8_preview(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.import8_preview(jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.import8_batch(p jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_batch uuid := nullif(p->>'batch_id','')::uuid; b public.import_batches%ROWTYPE;
BEGIN
  IF NOT public.stock8_can_import(auth.uid()) THEN
    RAISE EXCEPTION 'You cannot view import batches';
  END IF;
  SELECT * INTO b FROM public.import_batches WHERE id=v_batch;
  IF NOT FOUND THEN RAISE EXCEPTION 'Import batch not found'; END IF;
  RETURN jsonb_build_object('id',b.id,'kind',b.kind,'status',b.status,
    'mode',b.mode,'total_rows',b.total_rows,'valid_rows',b.valid_rows,
    'error_rows',b.error_rows,'duplicate_rows',b.duplicate_rows,
    'applied_rows',b.applied_rows,'skipped_rows',b.skipped_rows,
    'created_at',b.created_at,
    'rows',(SELECT coalesce(jsonb_agg(jsonb_build_object(
        'row_no',row_no,'raw',raw,'status',status,'error',error,
        'entity_type',entity_type,'entity_id',entity_id)
        ORDER BY row_no),'[]'::jsonb)
      FROM public.import_batch_rows WHERE batch_id=b.id));
END $$;
REVOKE ALL ON FUNCTION public.import8_batch(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.import8_batch(jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.import8_apply(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_batch uuid := nullif(p->>'batch_id','')::uuid;
  v_mode text := lower(coalesce(p->>'mode','skip'));
  b public.import_batches%ROWTYPE; rw public.import_batch_rows%ROWTYPE;
  r jsonb; v_id uuid; v_before jsonb; v_after jsonb;
  v_applied integer:=0; v_skipped integer:=0;
  v_branch uuid; v_product uuid; v_retailer uuid; v_sr uuid;
BEGIN
  IF NOT public.stock8_can_import(v_uid) THEN
    RAISE EXCEPTION 'You cannot run bulk import';
  END IF;
  IF v_mode NOT IN ('skip','update') THEN
    RAISE EXCEPTION 'Duplicate choice must be skip or update';
  END IF;
  SELECT * INTO b FROM public.import_batches WHERE id=v_batch FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Import batch not found'; END IF;
  IF b.status <> 'preview' THEN
    RAISE EXCEPTION 'This batch was already %', b.status;
  END IF;
  FOR rw IN SELECT * FROM public.import_batch_rows
             WHERE batch_id=v_batch ORDER BY row_no LOOP
    r := rw.raw; v_before := NULL; v_after := NULL; v_id := rw.entity_id;
    IF rw.status='error' OR (rw.status='duplicate' AND v_mode='skip') THEN
      UPDATE public.import_batch_rows SET status='skipped' WHERE id=rw.id;
      v_skipped := v_skipped + 1; CONTINUE;
    END IF;
    BEGIN
      IF b.kind='retailers' THEN
        IF rw.status='duplicate' THEN
          SELECT to_jsonb(x) INTO v_before FROM public.retailers x WHERE x.id=v_id;
          UPDATE public.retailers SET
            shop_name=coalesce(nullif(trim(coalesce(r->>'shop_name','')),''),shop_name),
            owner_name=coalesce(nullif(trim(coalesce(r->>'owner_name','')),''),owner_name),
            address=coalesce(nullif(trim(coalesce(r->>'address','')),''),address),
            area=coalesce(nullif(trim(coalesce(r->>'area','')),''),area),
            credit_limit=coalesce(public.stock8_num(r->>'credit_limit'),credit_limit),
            discount_pct=coalesce(public.stock8_num(r->>'discount_pct'),discount_pct),
            payment_days=coalesce((r->>'payment_days')::integer,payment_days),
            updated_at=now() WHERE id=v_id;
        ELSE
          INSERT INTO public.retailers
            (shop_name,owner_name,phone,address,area,credit_limit,
             discount_pct,payment_days,status,approval_status,created_by)
          VALUES (trim(r->>'shop_name'),
            nullif(trim(coalesce(r->>'owner_name','')),''),
            trim(r->>'phone'),
            nullif(trim(coalesce(r->>'address','')),''),
            nullif(trim(coalesce(r->>'area','')),''),
            coalesce(public.stock8_num(r->>'credit_limit'),0),
            coalesce(public.stock8_num(r->>'discount_pct'),0),
            coalesce((r->>'payment_days')::integer,0),
            'pending','pending',v_uid) RETURNING id INTO v_id;
        END IF;
        SELECT to_jsonb(x) INTO v_after FROM public.retailers x WHERE x.id=v_id;
      ELSIF b.kind='suppliers' THEN
        SELECT id INTO v_branch FROM public.branches
         WHERE lower(code)=lower(trim(coalesce(r->>'branch_code',''))) LIMIT 1;
        IF rw.status='duplicate' THEN
          SELECT to_jsonb(x) INTO v_before FROM public.suppliers x WHERE x.id=v_id;
          UPDATE public.suppliers SET
            phone=coalesce(nullif(trim(coalesce(r->>'phone','')),''),phone),
            address=coalesce(nullif(trim(coalesce(r->>'address','')),''),address),
            opening_payable=coalesce(public.stock8_num(r->>'opening_payable'),
              opening_payable),
            branch_id=coalesce(v_branch,branch_id)
          WHERE id=v_id;
        ELSE
          INSERT INTO public.suppliers(name,phone,address,opening_payable,branch_id)
          VALUES (trim(r->>'name'),
            nullif(trim(coalesce(r->>'phone','')),''),
            nullif(trim(coalesce(r->>'address','')),''),
            coalesce(public.stock8_num(r->>'opening_payable'),0),v_branch)
          RETURNING id INTO v_id;
        END IF;
        SELECT to_jsonb(x) INTO v_after FROM public.suppliers x WHERE x.id=v_id;
      ELSIF b.kind='products_prices' THEN
        IF rw.status='duplicate' THEN
          SELECT to_jsonb(x) INTO v_before FROM public.products x WHERE x.id=v_id;
          UPDATE public.products SET
            purchase_price=coalesce(public.stock8_num(r->>'purchase_price'),purchase_price),
            sale_price=coalesce(public.stock8_num(r->>'sale_price'),sale_price),
            min_stock=coalesce((r->>'min_stock')::integer,min_stock)
          WHERE id=v_id;
        ELSE
          INSERT INTO public.products(brand,model,variant,kind,purchase_price,
            sale_price,min_stock)
          VALUES (trim(r->>'brand'),trim(r->>'model'),
            nullif(trim(coalesce(r->>'variant','')),''),
            coalesce(nullif(lower(trim(coalesce(r->>'kind',''))),''),'phone'),
            coalesce(public.stock8_num(r->>'purchase_price'),0),
            coalesce(public.stock8_num(r->>'sale_price'),0),
            coalesce((r->>'min_stock')::integer,0))
          RETURNING id INTO v_id;
        END IF;
        IF public.stock8_num(r->>'retailer_price') IS NOT NULL
           OR public.stock8_num(r->>'dealer_price') IS NOT NULL
           OR public.stock8_num(r->>'retail_price') IS NOT NULL THEN
          INSERT INTO public.product_prices
            (product_id,dealer_price,retailer_price,retail_price,min_price,
             effective_from,reason,source,created_by)
          VALUES (v_id,
            coalesce(public.stock8_num(r->>'dealer_price'),0),
            coalesce(public.stock8_num(r->>'retailer_price'),
                     public.stock8_num(r->>'retail_price'),0),
            coalesce(public.stock8_num(r->>'retail_price'),
                     public.stock8_num(r->>'sale_price'),0),
            public.stock8_num(r->>'min_price'),
            coalesce(nullif(r->>'effective_from','')::date,
                     (now() AT TIME ZONE 'Asia/Dhaka')::date),
            'Bulk import batch '||v_batch,'import',v_uid)
          RETURNING id INTO v_product;
          v_after := jsonb_build_object('product_id',v_id,'price_id',v_product);
        ELSE
          SELECT to_jsonb(x) INTO v_after FROM public.products x WHERE x.id=v_id;
        END IF;
      ELSIF b.kind='sr_assignments' THEN
        SELECT id INTO v_retailer FROM public.retailers
         WHERE regexp_replace(phone,'\D','','g')
             = regexp_replace(r->>'retailer_phone','\D','','g') LIMIT 1;
        SELECT id INTO v_sr FROM public.profiles
         WHERE lower(email)=lower(trim(r->>'sr_email')) LIMIT 1;
        IF rw.status='duplicate' THEN
          SELECT to_jsonb(x) INTO v_before
            FROM public.retailer_sr_assignments x WHERE x.id=v_id;
          UPDATE public.retailer_sr_assignments SET active=true, updated_at=now()
           WHERE id=v_id;
        ELSE
          INSERT INTO public.retailer_sr_assignments
            (retailer_id,sr_user_id,brand,opening_due,active,assigned_by)
          VALUES (v_retailer,v_sr,trim(r->>'brand'),
            coalesce(public.stock8_num(r->>'opening_due'),0),true,v_uid)
          RETURNING id INTO v_id;
          IF coalesce(public.stock8_num(r->>'opening_due'),0) > 0 THEN
            INSERT INTO public.retailer_ledger
              (assignment_id,retailer_id,sr_user_id,entry_type,debit,credit,
               balance_after,note,created_by)
            VALUES (v_id,v_retailer,v_sr,'opening',
              public.stock8_num(r->>'opening_due'),0,
              public.stock8_num(r->>'opening_due'),
              'Opening due (bulk import)',v_uid);
          END IF;
        END IF;
        SELECT to_jsonb(x) INTO v_after
          FROM public.retailer_sr_assignments x WHERE x.id=v_id;
      ELSIF b.kind='opening_stock' THEN
        SELECT id INTO v_branch FROM public.branches
         WHERE lower(code)=lower(trim(coalesce(r->>'branch_code','')))
            OR lower(name)=lower(trim(coalesce(r->>'branch_code',''))) LIMIT 1;
        SELECT id INTO v_product FROM public.products
         WHERE lower(brand)=lower(trim(r->>'brand'))
           AND lower(model)=lower(trim(r->>'model'))
           AND coalesce(lower(variant),'')
             = coalesce(lower(nullif(trim(coalesce(r->>'variant','')),'')) ,'')
           AND kind=coalesce(nullif(lower(trim(coalesce(r->>'kind',''))),''),'phone')
         LIMIT 1;
        IF v_product IS NULL THEN
          INSERT INTO public.products(brand,model,variant,kind,purchase_price,sale_price)
          VALUES (trim(r->>'brand'),trim(r->>'model'),
            nullif(trim(coalesce(r->>'variant','')),''),
            coalesce(nullif(lower(trim(coalesce(r->>'kind',''))),''),'phone'),
            coalesce(public.stock8_num(r->>'unit_cost'),0),
            coalesce(public.stock8_num(r->>'sale_price'),0))
          RETURNING id INTO v_product;
          v_before := jsonb_build_object('created_product_id',v_product);
        END IF;
        IF coalesce(nullif(lower(trim(coalesce(r->>'kind',''))),''),'phone')='phone' THEN
          IF rw.status='duplicate' THEN
            -- update mode on an existing IMEI only refreshes cost/branch
            SELECT to_jsonb(x) INTO v_before FROM public.inventory_items x WHERE x.id=v_id;
            UPDATE public.inventory_items SET
              purchase_price=coalesce(public.stock8_num(r->>'unit_cost'),purchase_price)
            WHERE id=v_id AND status='in_stock';
          ELSE
            INSERT INTO public.inventory_items
              (product_id,branch_id,imei,status,purchase_price,supplier)
            VALUES (v_product,v_branch,trim(r->>'imei'),'in_stock',
              coalesce(public.stock8_num(r->>'unit_cost'),0),
              nullif(trim(coalesce(r->>'supplier','')),''))
            RETURNING id INTO v_id;
          END IF;
          v_after := jsonb_build_object('inventory_item_id',v_id,
            'product_id',v_product,'branch_id',v_branch);
        ELSE
          INSERT INTO public.accessory_stock(product_id,branch_id,qty_on_hand,qty,avg_cost)
          VALUES (v_product,v_branch,(r->>'qty')::integer,(r->>'qty')::integer,
            coalesce(public.stock8_num(r->>'unit_cost'),0))
          ON CONFLICT (product_id,branch_id) DO UPDATE SET
            qty_on_hand=public.accessory_stock.qty_on_hand+EXCLUDED.qty_on_hand,
            qty=public.accessory_stock.qty_on_hand+EXCLUDED.qty_on_hand,
            avg_cost=CASE WHEN EXCLUDED.avg_cost>0 THEN EXCLUDED.avg_cost
                          ELSE public.accessory_stock.avg_cost END,
            updated_at=now()
          RETURNING id INTO v_id;
          INSERT INTO public.accessory_movements
            (product_id,branch_id,movement_type,qty_delta,qty,unit_cost,
             reference,reason,created_by)
          VALUES (v_product,v_branch,'opening',(r->>'qty')::integer,
            (r->>'qty')::integer,public.stock8_num(r->>'unit_cost'),
            'Bulk import','Opening stock import batch '||v_batch,v_uid);
          v_after := jsonb_build_object('accessory_stock_id',v_id,
            'product_id',v_product,'branch_id',v_branch,
            'qty_added',(r->>'qty')::integer);
        END IF;
      END IF;
      UPDATE public.import_batch_rows SET status='applied',entity_id=v_id,
        before_data=v_before,after_data=v_after,error=NULL WHERE id=rw.id;
      v_applied := v_applied + 1;
    EXCEPTION WHEN OTHERS THEN
      UPDATE public.import_batch_rows SET status='error',
        error=left(SQLERRM,500) WHERE id=rw.id;
      v_skipped := v_skipped + 1;
    END;
  END LOOP;
  UPDATE public.import_batches SET
    status=CASE WHEN v_skipped>0 AND v_applied>0 THEN 'partial'
                WHEN v_applied>0 THEN 'applied' ELSE 'partial' END,
    mode=v_mode,applied_rows=v_applied,skipped_rows=v_skipped,
    applied_by=v_uid,applied_at=now() WHERE id=v_batch;
  PERFORM public.stock8_audit(v_uid,'import8_apply',
    jsonb_build_object('batch_id',v_batch,'kind',b.kind,'mode',v_mode,
      'applied',v_applied,'skipped',v_skipped));
  RETURN public.import8_batch(jsonb_build_object('batch_id',v_batch));
END $$;
REVOKE ALL ON FUNCTION public.import8_apply(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.import8_apply(jsonb) TO authenticated;

-- Roll back an applied batch where still safe: inserted rows are
-- deleted only if nothing else references/uses them; updated rows
-- are restored from before_data. Blocked rows are named, never
-- forced.
CREATE OR REPLACE FUNCTION public.import8_rollback(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_batch uuid := nullif(p->>'batch_id','')::uuid;
  b public.import_batches%ROWTYPE; rw public.import_batch_rows%ROWTYPE;
  v_done integer:=0; v_blocked integer:=0; v_qty integer;
BEGIN
  IF NOT public.stock8_can_import(v_uid) THEN
    RAISE EXCEPTION 'You cannot roll back imports';
  END IF;
  SELECT * INTO b FROM public.import_batches WHERE id=v_batch FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Import batch not found'; END IF;
  IF b.status NOT IN ('applied','partial') THEN
    RAISE EXCEPTION 'Only an applied batch can be rolled back';
  END IF;
  FOR rw IN SELECT * FROM public.import_batch_rows
             WHERE batch_id=v_batch AND status='applied'
             ORDER BY row_no DESC LOOP
    BEGIN
      IF b.kind='retailers' THEN
        IF rw.before_data IS NOT NULL THEN
          UPDATE public.retailers SET
            shop_name=rw.before_data->>'shop_name',
            owner_name=rw.before_data->>'owner_name',
            address=rw.before_data->>'address', area=rw.before_data->>'area',
            credit_limit=(rw.before_data->>'credit_limit')::numeric,
            discount_pct=(rw.before_data->>'discount_pct')::numeric,
            payment_days=(rw.before_data->>'payment_days')::integer,
            updated_at=now() WHERE id=rw.entity_id;
        ELSIF EXISTS (SELECT 1 FROM public.retailer_sr_assignments a
                       WHERE a.retailer_id=rw.entity_id)
           OR EXISTS (SELECT 1 FROM public.retailer_ledger l
                       WHERE l.retailer_id=rw.entity_id) THEN
          RAISE EXCEPTION 'Retailer already has assignments/ledger';
        ELSE
          DELETE FROM public.retailers WHERE id=rw.entity_id;
        END IF;
      ELSIF b.kind='suppliers' THEN
        IF rw.before_data IS NOT NULL THEN
          UPDATE public.suppliers SET phone=rw.before_data->>'phone',
            address=rw.before_data->>'address',
            opening_payable=(rw.before_data->>'opening_payable')::numeric,
            branch_id=nullif(rw.before_data->>'branch_id','')::uuid
          WHERE id=rw.entity_id;
        ELSE
          DELETE FROM public.suppliers WHERE id=rw.entity_id;
        END IF;
      ELSIF b.kind='products_prices' THEN
        IF rw.after_data ? 'price_id' THEN
          DELETE FROM public.product_prices
           WHERE id=(rw.after_data->>'price_id')::uuid;
        END IF;
        IF rw.before_data IS NOT NULL THEN
          UPDATE public.products SET
            purchase_price=(rw.before_data->>'purchase_price')::numeric,
            sale_price=(rw.before_data->>'sale_price')::numeric,
            min_stock=(rw.before_data->>'min_stock')::integer
          WHERE id=rw.entity_id;
        ELSIF EXISTS (SELECT 1 FROM public.inventory_items i
                       WHERE i.product_id=rw.entity_id)
           OR EXISTS (SELECT 1 FROM public.accessory_stock s
                       WHERE s.product_id=rw.entity_id) THEN
          RAISE EXCEPTION 'Product already has stock';
        ELSE
          DELETE FROM public.products WHERE id=rw.entity_id;
        END IF;
      ELSIF b.kind='sr_assignments' THEN
        IF rw.before_data IS NOT NULL THEN
          UPDATE public.retailer_sr_assignments SET
            active=(rw.before_data->>'active')::boolean, updated_at=now()
          WHERE id=rw.entity_id;
        ELSIF EXISTS (SELECT 1 FROM public.retailer_ledger l
                       WHERE l.assignment_id=rw.entity_id
                         AND l.entry_type <> 'opening') THEN
          RAISE EXCEPTION 'Assignment already has transactions';
        ELSE
          DELETE FROM public.retailer_ledger WHERE assignment_id=rw.entity_id;
          DELETE FROM public.retailer_sr_assignments WHERE id=rw.entity_id;
        END IF;
      ELSIF b.kind='opening_stock' THEN
        IF rw.after_data ? 'inventory_item_id' THEN
          IF rw.before_data IS NOT NULL
             AND rw.before_data ? 'status' THEN
            UPDATE public.inventory_items SET
              purchase_price=(rw.before_data->>'purchase_price')::numeric
            WHERE id=rw.entity_id;
          ELSIF NOT EXISTS (SELECT 1 FROM public.inventory_items i
                             WHERE i.id=rw.entity_id AND i.status='in_stock') THEN
            RAISE EXCEPTION 'IMEI is no longer in stock';
          ELSE
            DELETE FROM public.inventory_items WHERE id=rw.entity_id;
          END IF;
        ELSE
          v_qty := coalesce((rw.after_data->>'qty_added')::integer,0);
          UPDATE public.accessory_stock SET
            qty_on_hand=qty_on_hand-v_qty, qty=qty_on_hand-v_qty,
            updated_at=now()
          WHERE id=rw.entity_id AND qty_on_hand>=v_qty;
          IF NOT FOUND THEN RAISE EXCEPTION 'Accessory quantity already used'; END IF;
          INSERT INTO public.accessory_movements
            (product_id,branch_id,movement_type,qty_delta,qty,reference,reason,created_by)
          VALUES ((rw.after_data->>'product_id')::uuid,
            (rw.after_data->>'branch_id')::uuid,'adjust_out',-v_qty,v_qty,
            'Import rollback','Rollback of import batch '||v_batch,v_uid);
        END IF;
      END IF;
      UPDATE public.import_batch_rows SET status='rolled_back' WHERE id=rw.id;
      v_done := v_done + 1;
    EXCEPTION WHEN OTHERS THEN
      UPDATE public.import_batch_rows SET status='rollback_blocked',
        error=left(SQLERRM,500) WHERE id=rw.id;
      v_blocked := v_blocked + 1;
    END;
  END LOOP;
  UPDATE public.import_batches SET status='rolled_back',
    rolled_back_by=v_uid,rolled_back_at=now(),
    rollback_note='Rolled back '||v_done||' rows, blocked '||v_blocked
  WHERE id=v_batch;
  PERFORM public.stock8_audit(v_uid,'import8_rollback',
    jsonb_build_object('batch_id',v_batch,'rolled_back',v_done,
      'blocked',v_blocked));
  RETURN jsonb_build_object('id',v_batch,'rolled_back',v_done,
    'blocked',v_blocked);
END $$;
REVOKE ALL ON FUNCTION public.import8_rollback(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.import8_rollback(jsonb) TO authenticated;

-- ------------------------------------------------- accounting
-- acct_subledger_totals is 0106 verbatim plus SIM/spare:
-- sale+commission revenue (net of refunds), COGS from movements,
-- inventory cost; purchase/refund excluded from P&L expenses and
-- sale/commission excluded from other_income (counted once).
CREATE OR REPLACE FUNCTION public.acct_subledger_totals(_from date, _to date, _branch uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_from date := coalesce(_from, '2000-01-01'::date);
  v_to date := coalesce(_to,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
  v jsonb;
BEGIN
  PERFORM public.acct_assert_view();
  WITH sales_period AS (
    SELECT coalesce(sum(total),0) AS revenue, count(*) AS invoices
      FROM public.sales
     WHERE status <> 'returned'
       AND (_branch IS NULL OR branch_id = _branch)
       AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
           BETWEEN v_from AND v_to
  ), cogs_period AS (
    SELECT coalesce(sum(ii.purchase_price),0) AS cogs
      FROM public.sale_items si
      JOIN public.sales s ON s.id = si.sale_id
      JOIN public.inventory_items ii ON ii.id = si.item_id
     WHERE s.status <> 'returned'
       AND (_branch IS NULL OR s.branch_id = _branch)
       AND (s.created_at AT TIME ZONE 'Asia/Dhaka')::date
           BETWEEN v_from AND v_to
  ), tx_period AS (
    SELECT kind, category, method, sum(amount) AS total
      FROM public.transactions
     WHERE (_branch IS NULL OR branch_id = _branch)
       AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
           BETWEEN v_from AND v_to
     GROUP BY kind, category, method
  ), tx_all AS (
    SELECT method,
           sum(CASE WHEN kind='income' THEN amount ELSE -amount END)
             AS net
      FROM public.transactions
     WHERE (_branch IS NULL OR branch_id = _branch)
       AND (created_at AT TIME ZONE 'Asia/Dhaka')::date <= v_to
     GROUP BY method
  ), supplier_bal AS (
    SELECT s.id,
      s.opening_payable
      + coalesce((SELECT sum(p.total - p.returned - p.paid)
                    FROM public.purchases p
                   WHERE p.supplier_id = s.id
                     AND (_branch IS NULL OR p.branch_id = _branch)),0)
      - coalesce((SELECT sum(e.amount
                        - coalesce((SELECT sum(a.amount)
                                      FROM public.supplier_entry_allocations a
                                     WHERE a.entry_id = e.id),0))
                    FROM public.supplier_account_entries e
                   WHERE e.supplier_id = s.id AND e.status = 'cleared'
                     AND (_branch IS NULL OR e.branch_id = _branch
                          OR e.branch_id IS NULL)),0)
      AS balance
      FROM public.suppliers s
     WHERE _branch IS NULL OR s.branch_id = _branch
        OR s.branch_id IS NULL
  )
  SELECT jsonb_build_object(
    'sales_revenue', (SELECT revenue FROM sales_period),
    'sales_invoices', (SELECT invoices FROM sales_period),
    'cogs', (SELECT cogs FROM cogs_period),
    'other_income', coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='income'
         AND category NOT IN ('Sales','Down payment','Installment',
                              'Retailer collection','Accessory sale',
                              'Customer due collection',
                              'Policy brand receipt',
                              'Policy recovery',
                              -- 0106: partner settlement / supplier
                              -- refund / partner receipt are balance
                              -- sheet movements (receivable/payable
                              -- already counted), never other income.
                              'finance_settlement','Supplier refund',
                              'Finance partner receipt','SIM / spare sale','SIM commission')),0)
      + coalesce((SELECT sum(r.amount)
                    FROM public.policy_income_recognitions r
                    JOIN public.policy_accruals pa
                      ON pa.id = r.accrual_id
                   WHERE pa.status NOT IN ('reversed','rejected')
                     AND (_branch IS NULL OR pa.branch_id = _branch)
                     AND (r.created_at AT TIME ZONE 'Asia/Dhaka')::date
                         BETWEEN v_from AND v_to), 0),
    'expenses_by_category', coalesce((SELECT jsonb_agg(
        jsonb_build_object('category', category, 'total', total)
        ORDER BY total DESC)
       FROM (SELECT category, sum(total) AS total FROM (
              SELECT category, total FROM tx_period
               WHERE kind='expense'
                 AND category NOT IN ('Purchase payment',
                   'Supplier advance','Sale refund','Reversal',
                   'HQ deposit','Retailer sale refund',
                   'Policy cashback (brand)',
                   'Policy SR payout (brand)',
                   'Policy retailer adjustment (brand)',
                   -- 0106: settlement reversal undoes a receipt,
                   -- it is not an expense.
                   'finance_settlement_reversal','SIM / spare purchase','SIM / spare refund')
              UNION ALL
              SELECT 'Customer due write-off', sum(amount)
                FROM public.customer_collections
               WHERE kind = 'write_off' AND status = 'active'
                 AND (_branch IS NULL OR branch_id = _branch)
                 AND collected_on BETWEEN v_from AND v_to
              UNION ALL
              SELECT 'Policy write-off loss', sum(st.amount)
                FROM public.policy_settlements st
                JOIN public.policy_accruals pa
                  ON pa.id = st.accrual_id
               WHERE st.kind = 'writeoff_loss'
                 AND pa.funder = 'brand'
                 AND (_branch IS NULL OR pa.branch_id = _branch)
                 AND st.settled_on BETWEEN v_from AND v_to
             ) x WHERE total IS NOT NULL AND total <> 0
              GROUP BY category) e), '[]'::jsonb),
    'expenses_total', coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='expense'
         AND category NOT IN ('Purchase payment','Supplier advance',
           'Sale refund','Reversal','HQ deposit',
           'Retailer sale refund','Policy cashback (brand)',
           'Policy SR payout (brand)',
           'Policy retailer adjustment (brand)',
           'finance_settlement_reversal','SIM / spare purchase','SIM / spare refund')),0)
      + coalesce((SELECT sum(amount)
                    FROM public.customer_collections
                   WHERE kind = 'write_off' AND status = 'active'
                     AND (_branch IS NULL OR branch_id = _branch)
                     AND collected_on BETWEEN v_from AND v_to), 0)
      + coalesce((SELECT sum(st.amount)
                    FROM public.policy_settlements st
                    JOIN public.policy_accruals pa
                      ON pa.id = st.accrual_id
                   WHERE st.kind = 'writeoff_loss'
                     AND pa.funder = 'brand'
                     AND (_branch IS NULL OR pa.branch_id = _branch)
                     AND st.settled_on BETWEEN v_from AND v_to), 0),
    'cash_net', coalesce((SELECT net FROM tx_all WHERE method='cash'),0),
    'bank_net', coalesce((SELECT net FROM tx_all WHERE method='bank'),0),
    'mfs_net', coalesce((SELECT sum(net) FROM tx_all
       WHERE method IN ('bkash','nagad','rocket')),0),
    'other_method_net', coalesce((SELECT sum(net) FROM tx_all
       WHERE method IN ('card','cheque','online')),0),
    'inventory_cost', coalesce((SELECT sum(purchase_price)
       FROM public.inventory_items
      WHERE status IN ('in_stock','in_transit')
        AND (_branch IS NULL OR branch_id = _branch)),0),
    'inventory_phones', coalesce((SELECT count(*)
       FROM public.inventory_items
      WHERE status IN ('in_stock','in_transit')
        AND (_branch IS NULL OR branch_id = _branch)),0),
    'accessory_cost', coalesce((SELECT sum(qty_on_hand * avg_cost)
       FROM public.accessory_stock
      WHERE _branch IS NULL OR branch_id = _branch),0),
    'customer_receivable', coalesce((SELECT
        sum(greatest(i.amount - i.paid_amount, 0))
       FROM public.installments i
      WHERE i.cancelled = false AND i.paid_amount < i.amount
        AND (_branch IS NULL OR i.branch_id = _branch)),0)
      + coalesce((SELECT sum(public.customer_sale_due(s.id))
       FROM public.sales s
      WHERE s.sale_type = 'customer_credit' AND s.status = 'completed'
        AND (_branch IS NULL OR s.branch_id = _branch)),0),
    'partner_receivable', coalesce((SELECT sum(amount)
       FROM public.finance_cases
      WHERE status = 'pending'
        AND (_branch IS NULL OR branch_id = _branch)),0),
    'retailer_receivable', coalesce((SELECT sum(debit - credit)
       FROM public.retailer_ledger
      WHERE _branch IS NULL OR branch_id = _branch
         OR branch_id IS NULL),0),
    'supplier_payable', coalesce((SELECT sum(greatest(balance,0))
       FROM supplier_bal),0),
    'supplier_advance', coalesce((SELECT sum(greatest(-balance,0))
       FROM supplier_bal),0),
    'customer_credit_receivable', coalesce((SELECT
        sum(public.customer_sale_due(s.id))
       FROM public.sales s
      WHERE s.sale_type = 'customer_credit' AND s.status = 'completed'
        AND (_branch IS NULL OR s.branch_id = _branch)),0),
    'customer_writeoff_expense', coalesce((SELECT sum(amount)
       FROM public.customer_collections
      WHERE kind = 'write_off' AND status = 'active'
        AND (_branch IS NULL OR branch_id = _branch)
        AND collected_on BETWEEN v_from AND v_to),0),
    'policy_brand_receivable', coalesce((SELECT
        sum(amount - brand_received_amount)
       FROM public.policy_accruals
      WHERE funder = 'brand' AND sr_route <> 'direct_brand'
        AND status IN ('pending','submitted','approved','partial')
        AND (_branch IS NULL OR branch_id = _branch)),0),
    'policy_payable', coalesce((SELECT
        sum(greatest(amount - paid_out_amount, 0))
       FROM public.policy_accruals
      WHERE beneficiary IN ('sr','salesman','retailer')
        AND sr_route <> 'direct_brand'
        AND status NOT IN ('reversed','rejected','settled')
        AND (_branch IS NULL OR branch_id = _branch)),0),
    'policy_income_recognized', coalesce((SELECT sum(r.amount)
       FROM public.policy_income_recognitions r
       JOIN public.policy_accruals pa ON pa.id = r.accrual_id
      WHERE pa.status NOT IN ('reversed','rejected')
        AND (_branch IS NULL OR pa.branch_id = _branch)
        AND (r.created_at AT TIME ZONE 'Asia/Dhaka')::date
            BETWEEN v_from AND v_to),0),
    -- 0106: accessory margin. Revenue is the 'Accessory sale' cash
    -- book row (excluded from other_income above so it is counted
    -- exactly once, here); COGS is the sale movements' avg cost.
    'accessory_revenue', coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='income' AND category='Accessory sale'),0),
    'accessory_cogs', coalesce((SELECT
        sum(-m.qty_delta * coalesce(m.unit_cost,0))
       FROM public.accessory_movements m
      WHERE m.movement_type = 'sale'
        AND m.reversed_by IS NULL
        AND (_branch IS NULL OR m.branch_id = _branch)
        AND coalesce(m.moved_on,
              (m.created_at AT TIME ZONE 'Asia/Dhaka')::date)
            BETWEEN v_from AND v_to),0),
    'sim_spare_revenue', coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='income' AND category IN ('SIM / spare sale','SIM commission')),0)
      - coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='expense' AND category='SIM / spare refund'),0),
    'sim_spare_cogs', coalesce((SELECT
        sum(CASE WHEN m.movement_type='sale' THEN -m.qty_delta
                 WHEN m.movement_type='return' THEN -m.qty_delta
                 ELSE 0 END * coalesce(m.unit_cost,0))
       FROM public.sim_spare_movements m
      WHERE m.movement_type IN ('sale','return')
        AND (_branch IS NULL OR m.branch_id = _branch)
        AND m.moved_on BETWEEN v_from AND v_to),0),
    'sim_spare_inventory_cost', coalesce((SELECT
        sum(qty_on_hand * unit_cost) FROM public.sim_spare_items
       WHERE status='in_stock'
         AND (_branch IS NULL OR branch_id = _branch)),0),
    'sim_spare_units', coalesce((SELECT sum(qty_on_hand)
       FROM public.sim_spare_items
      WHERE status='in_stock'
        AND (_branch IS NULL OR branch_id = _branch)),0),
    'purchases_period', coalesce((SELECT sum(total - returned)
       FROM public.purchases
      WHERE (_branch IS NULL OR branch_id = _branch)
        AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
            BETWEEN v_from AND v_to),0),
    'cash_in_period', coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='income'),0),
    'cash_out_period', coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='expense'),0)
  ) INTO v;
  RETURN v;
END $function$
;

-- ------------------------------------------------- backup + reset
-- backup_v2_tables is 0122 plus the eight 0123 tables
-- (124 -> 132); reset clears them in every scope.
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'customer_due_obligations', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'sr_routes', 'sr_route_stops', 'sr_workdays', 'sr_visits', 'sr_location_points', 'sr_field_targets', 'bank_statement_accounts', 'bank_statement_imports', 'bank_statement_lines', 'bank_recon_matches', 'vat_rates', 'vat_entries', 'vat_notes', 'whatsapp_templates', 'whatsapp_opt_outs', 'whatsapp_queue', 'stock_locations', 'sim_spare_items', 'sim_spare_movements', 'stock_bin_assignments', 'bin_stocktakes', 'bin_stocktake_lines', 'import_batches', 'import_batch_rows', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'chat_conversation_members', 'chat_call_signals'] $$;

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
    WHEN 'operational' THEN ARRAY['import_batch_rows', 'import_batches', 'bin_stocktake_lines', 'bin_stocktakes', 'stock_bin_assignments', 'sim_spare_movements', 'sim_spare_items', 'stock_locations','whatsapp_queue','whatsapp_opt_outs','vat_entries','vat_notes','bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash']
    WHEN 'master' THEN ARRAY['import_batch_rows', 'import_batches', 'bin_stocktake_lines', 'bin_stocktakes', 'stock_bin_assignments', 'sim_spare_movements', 'sim_spare_items', 'stock_locations','whatsapp_queue','whatsapp_opt_outs','whatsapp_templates','vat_entries','vat_notes','vat_rates','bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['import_batch_rows', 'import_batches', 'bin_stocktake_lines', 'bin_stocktakes', 'stock_bin_assignments', 'sim_spare_movements', 'sim_spare_items', 'stock_locations','whatsapp_queue','whatsapp_opt_outs','whatsapp_templates','vat_entries','vat_notes','vat_rates','bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'chat_conversation_members', 'chat_call_signals']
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
    -- Legacy live-only tables may not exist on a fresh database.
    IF v_table IN ('transfers', 'employee_attendance',
                   'salary_payments', 'daily_cash',
                   'chat_conversation_members', 'chat_call_signals')
       AND to_regclass('public.' || v_table) IS NULL THEN
      CONTINUE;
    END IF;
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
      auto_backup_local_enabled = false,
      dealer_manager_readonly_view = true,
      vat_enabled = false, vat_bin = NULL,
      vat_registered_name = NULL, vat_registered_address = NULL,
      vat_price_mode = 'inclusive', vat_enabled_at = NULL,
      vat_enabled_by = NULL,
      whatsapp_api_enabled = false,
      whatsapp_business_number = NULL,
      whatsapp_daily_cap = 200,
      whatsapp_per_phone_daily_cap = 3,
      whatsapp_duplicate_window_days = 7,
      updated_at = now();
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



-- ------------------------------------------------------------ guard
DO $$
DECLARE v_count integer;
BEGIN
  SELECT count(*) INTO v_count FROM unnest(public.backup_v2_tables()) AS t;
  IF v_count <> 132 THEN
    RAISE EXCEPTION '0123 NOT APPLIED: backup tables % <> 132', v_count;
  END IF;
  IF to_regclass('public.sim_spare_items') IS NULL
     OR to_regclass('public.stock_locations') IS NULL
     OR to_regclass('public.import_batches') IS NULL THEN
    RAISE EXCEPTION '0123 NOT APPLIED: tables missing';
  END IF;
  IF has_table_privilege('authenticated','public.sim_spare_items','SELECT')
     OR has_table_privilege('authenticated','public.import_batches','INSERT')
     OR has_function_privilege('anon','public.stock8_centre(jsonb)','EXECUTE')
     OR has_function_privilege('authenticated',
          'public.import8_validate_row(text,jsonb)','EXECUTE') THEN
    RAISE EXCEPTION '0123 NOT APPLIED: privileges wrong';
  END IF;
END $$;
