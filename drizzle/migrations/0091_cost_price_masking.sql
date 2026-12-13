-- 0091 — Dealer House 360 Phase 0: server-side cost-price masking
--
-- PROBLEM (audit 2026-12-13, P0): cost masking was UI-only and
-- inconsistent. Any signed-in branch user could read
-- inventory_items.purchase_price / products.purchase_price through the
-- API directly, and several screens showed cost/profit to branch staff.
--
-- FIX: column-level privilege. SELECT on the two purchase_price
-- columns is revoked from `authenticated` (and anon/PUBLIC); every
-- other column stays readable under the existing RLS policies.
-- INSERT/UPDATE of purchase_price stays granted (product create/edit
-- writes it; RLS still decides WHO may write rows). Cost is read back
-- only through SECURITY DEFINER RPCs gated by can_see_cost():
--   super_admin, dealer_admin, dealer_manager, accountant, auditor,
--   owner  -> see cost
--   branch_manager, sales, sr -> never (empty result, no error)
-- POS below-cost checks use item_below_cost(), which reveals only a
-- boolean. service_role (nightly/backup/server routes) is untouched.
--
-- NOTE for client code: select("*") on products/inventory_items and
-- any select naming purchase_price now error for authenticated — the
-- client was updated in the same phase to explicit columns + RPC
-- merge. SECURITY DEFINER money RPCs run as owner and are unaffected.
--
-- Also: is_hq() gains dealer_manager (house-wide read, like the HQ
-- writers; can_write_hq unchanged, so no write widening).

CREATE OR REPLACE FUNCTION public.is_hq(_uid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.can_write_hq(_uid)
    OR EXISTS (
      SELECT 1 FROM public.user_roles
      WHERE user_id = _uid AND role IN ('owner', 'dealer_manager')
    )
    OR (
      public.user_branch(_uid) IS NULL
      AND EXISTS (
        SELECT 1
        FROM public.user_roles
        WHERE user_id = _uid AND role IN ('accountant', 'auditor')
      )
    )
$$;
REVOKE ALL ON FUNCTION public.is_hq(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_hq(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.can_see_cost(_uid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
    WHERE user_id = _uid
      AND role IN ('super_admin', 'dealer_admin', 'dealer_manager',
                   'accountant', 'auditor', 'owner')
  )
$$;
REVOKE ALL ON FUNCTION public.can_see_cost(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_see_cost(uuid) TO authenticated;

-- Gated cost reads. Empty set (not an error) for roles that may not
-- see cost, so client merge code is uniform.
CREATE OR REPLACE FUNCTION public.inventory_item_costs(_ids uuid[])
RETURNS TABLE (id uuid, purchase_price numeric)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT i.id, i.purchase_price
  FROM public.inventory_items i
  WHERE i.id = ANY (coalesce(_ids, '{}'::uuid[]))
    AND public.can_see_cost(auth.uid())
$$;
REVOKE ALL ON FUNCTION public.inventory_item_costs(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.inventory_item_costs(uuid[]) TO authenticated;

CREATE OR REPLACE FUNCTION public.product_costs(_ids uuid[])
RETURNS TABLE (id uuid, purchase_price numeric)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT p.id, p.purchase_price
  FROM public.products p
  WHERE p.id = ANY (coalesce(_ids, '{}'::uuid[]))
    AND public.can_see_cost(auth.uid())
$$;
REVOKE ALL ON FUNCTION public.product_costs(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.product_costs(uuid[]) TO authenticated;

-- POS discount guard without revealing cost: true when the selling
-- price is below this item's purchase price.
CREATE OR REPLACE FUNCTION public.item_below_cost(_item uuid, _price numeric)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(
    (SELECT _price < i.purchase_price
     FROM public.inventory_items i WHERE i.id = _item),
    false)
$$;
REVOKE ALL ON FUNCTION public.item_below_cost(uuid, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.item_below_cost(uuid, numeric) TO authenticated;

-- Column privileges. Enumerate non-cost columns dynamically so a
-- future column addition does not silently lose SELECT (it would
-- need its own grant decision; the guard below only asserts the two
-- cost columns are NOT selectable).
DO $$
DECLARE
  v_table text;
  v_cols text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['inventory_items', 'products'] LOOP
    SELECT string_agg(quote_ident(column_name), ', ')
      INTO v_cols
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = v_table
       AND column_name <> 'purchase_price';
    EXECUTE format('REVOKE SELECT ON public.%I FROM PUBLIC, anon, authenticated', v_table);
    EXECUTE format('GRANT SELECT (%s) ON public.%I TO authenticated', v_cols, v_table);
    -- Writes of the cost column itself stay possible (RLS decides who).
    EXECUTE format(
      'GRANT INSERT (purchase_price), UPDATE (purchase_price) ON public.%I TO authenticated',
      v_table);
  END LOOP;
END $$;

-- Guard: cost columns must not be selectable by authenticated/anon;
-- other columns must remain selectable; RPCs must exist.
DO $$
BEGIN
  IF has_column_privilege('authenticated', 'public.inventory_items', 'purchase_price', 'SELECT')
     OR has_column_privilege('authenticated', 'public.products', 'purchase_price', 'SELECT')
     OR has_column_privilege('anon', 'public.inventory_items', 'purchase_price', 'SELECT')
     OR has_column_privilege('anon', 'public.products', 'purchase_price', 'SELECT') THEN
    RAISE EXCEPTION '0091 NOT APPLIED: purchase_price still selectable by client roles';
  END IF;
  IF NOT has_column_privilege('authenticated', 'public.inventory_items', 'imei', 'SELECT')
     OR NOT has_column_privilege('authenticated', 'public.products', 'brand', 'SELECT') THEN
    RAISE EXCEPTION '0091 NOT APPLIED: non-cost columns lost SELECT';
  END IF;
  IF to_regprocedure('public.inventory_item_costs(uuid[])') IS NULL
     OR to_regprocedure('public.product_costs(uuid[])') IS NULL
     OR to_regprocedure('public.item_below_cost(uuid,numeric)') IS NULL
     OR to_regprocedure('public.can_see_cost(uuid)') IS NULL THEN
    RAISE EXCEPTION '0091 NOT APPLIED: cost RPCs missing';
  END IF;
  RAISE NOTICE '0091 guard: purchase_price masked at column level, gated cost RPCs present';
END $$;

-- stock_on_hand (0050 body): cost aggregates zeroed for roles that
-- may not see cost; quantities/retail value unchanged. The nightly
-- service-role wrapper (0086) is separate and unaffected.
CREATE OR REPLACE FUNCTION public.stock_on_hand(_branch uuid)
RETURNS TABLE(
  branch_id uuid, product_id uuid, brand text, model text, variant text,
  qty bigint, cost_value numeric, retail_value numeric,
  damaged_qty bigint, damaged_cost_value numeric,
  in_transit_qty bigint, in_transit_cost_value numeric)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  b uuid;
  v_cost boolean := public.can_see_cost(auth.uid());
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
  SELECT i.branch_id, p.id, p.brand, p.model, p.variant,
         count(*) FILTER (WHERE i.status = 'in_stock')::bigint,
         CASE WHEN v_cost THEN coalesce(sum(i.purchase_price) FILTER (WHERE i.status = 'in_stock'), 0) ELSE 0 END::numeric,
         coalesce(sum(p.sale_price) FILTER (WHERE i.status = 'in_stock'), 0)::numeric,
         count(*) FILTER (WHERE i.status = 'damaged')::bigint,
         CASE WHEN v_cost THEN coalesce(sum(i.purchase_price) FILTER (WHERE i.status = 'damaged'), 0) ELSE 0 END::numeric,
         count(*) FILTER (WHERE i.status = 'in_transit')::bigint,
         CASE WHEN v_cost THEN coalesce(sum(i.purchase_price) FILTER (WHERE i.status = 'in_transit'), 0) ELSE 0 END::numeric
    FROM public.inventory_items i
    JOIN public.products p ON p.id = i.product_id
   WHERE i.status IN ('in_stock', 'damaged', 'in_transit')
     AND (b IS NULL OR i.branch_id = b)
   GROUP BY i.branch_id, p.id, p.brand, p.model, p.variant
   ORDER BY p.brand, p.model;
END $$;
REVOKE ALL ON FUNCTION public.stock_on_hand(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.stock_on_hand(uuid) TO authenticated;
