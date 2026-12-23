-- 0099 — Purchased product / purchase edit-update-delete fixes
-- (user report 2026-12-24: edit/update/delete of purchased products
-- fails with an issue, especially edit/update).
--
-- Root causes fixed here (frontend fixes ship in the same PR):
-- 1. Stock-360 item edit: the flat update_inventory_item_360 wrapper
--    (0095) had NO parameter defaults, while the dialog omits
--    _purchase_price whenever cost is hidden or the cost field is
--    empty/not yet loaded. PostgREST then matched no overload and
--    the edit failed with PGRST202 ("Could not find the function
--    public.update_inventory_item_360 ... in the schema cache").
--    The wrapper body already treats _purchase_price IS NULL as
--    "keep the stored cost", so every parameter after _item_id now
--    defaults to NULL. Return type is unchanged (uuid), so
--    CREATE OR REPLACE is safe (no 42P13).
-- 2. Supplier-account payments (0094) deadlock the older purchase
--    RPCs with cryptic errors ("Purchase payment has no cash-book
--    entry", the 42501 guard trigger on cascade delete). The three
--    purchase RPCs now refuse up front with a message that names
--    the supplier account as the place to change it. Behaviour for
--    ordinary (non-supplier-linked) purchases/payments is unchanged:
--    update/delete payment delegate to the 0074 bodies renamed
--    *_0099_inner, delete_purchase delegates to the existing 0087
--    wrapper body renamed delete_purchase_0099_inner.
-- Additive only: no table/column/policy changes, Accounts untouched.

-- ------------------------------------------------- 1. Stock-360 edit
CREATE OR REPLACE FUNCTION public.update_inventory_item_360(
  _item_id uuid,
  _imei text DEFAULT NULL,
  _imei2 text DEFAULT NULL,
  _product_id uuid DEFAULT NULL,
  _branch_id uuid DEFAULT NULL,
  _status text DEFAULT NULL,
  _condition text DEFAULT NULL,
  _shelf_location text DEFAULT NULL,
  _received_on date DEFAULT NULL,
  _supplier_id uuid DEFAULT NULL,
  _damage_note text DEFAULT NULL,
  _purchase_price numeric DEFAULT NULL,
  _reason text DEFAULT NULL)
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

-- --------------------------- 2. Supplier-linked payment clear refusal
-- Rename the 0074 bodies once; re-running this migration must not
-- rename the new wrappers over the inners, so guard on existence.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'update_purchase_payment_0099_inner'
  ) THEN
    ALTER FUNCTION public.update_purchase_payment(uuid, numeric, text, date, text)
      RENAME TO update_purchase_payment_0099_inner;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_purchase_payment_0099_inner'
  ) THEN
    ALTER FUNCTION public.delete_purchase_payment(uuid, text)
      RENAME TO delete_purchase_payment_0099_inner;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_purchase_0099_inner'
  ) THEN
    ALTER FUNCTION public.delete_purchase(uuid, text, boolean)
      RENAME TO delete_purchase_0099_inner;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.update_purchase_payment_0099_inner(uuid, numeric, text, date, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.delete_purchase_payment_0099_inner(uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.delete_purchase_0099_inner(uuid, text, boolean)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.update_purchase_payment(
  _payment uuid, _amount numeric, _method text, _day date, _reason text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.purchase_payments pp
    WHERE pp.id = _payment AND pp.supplier_entry_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'This payment came from the supplier account — edit it from Supplier Accounts, not from the purchase'
      USING ERRCODE = '42501';
  END IF;
  RETURN public.update_purchase_payment_0099_inner(
    _payment, _amount, _method, _day, _reason);
END $$;
REVOKE ALL ON FUNCTION public.update_purchase_payment(uuid, numeric, text, date, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_purchase_payment(uuid, numeric, text, date, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_purchase_payment(
  _payment uuid, _reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.purchase_payments pp
    WHERE pp.id = _payment AND pp.supplier_entry_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'This payment came from the supplier account — delete it from Supplier Accounts, not from the purchase'
      USING ERRCODE = '42501';
  END IF;
  PERFORM public.delete_purchase_payment_0099_inner(_payment, _reason);
END $$;
REVOKE ALL ON FUNCTION public.delete_purchase_payment(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_purchase_payment(uuid, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_purchase(
  _purchase uuid, _reason text, _force_paid boolean DEFAULT false)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.purchase_payments pp
    WHERE pp.purchase_id = _purchase AND pp.supplier_entry_id IS NOT NULL
  ) OR EXISTS (
    SELECT 1 FROM public.supplier_entry_allocations sea
    WHERE sea.purchase_id = _purchase
  ) THEN
    RAISE EXCEPTION 'This purchase has supplier account payments/allocations — reverse them from Supplier Accounts first, then delete the purchase'
      USING ERRCODE = '42501';
  END IF;
  PERFORM public.delete_purchase_0099_inner(_purchase, _reason, _force_paid);
END $$;
REVOKE ALL ON FUNCTION public.delete_purchase(uuid, text, boolean)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_purchase(uuid, text, boolean)
  TO authenticated;
