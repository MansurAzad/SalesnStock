-- 0044 — every user type can add products when the setting is on
--
-- The "Allow staff to add products" setting (Settings → Staff access) only
-- reached branch_manager / sales / accountant: can_operate_branch (0017)
-- hard-codes that role list, so auditors — and dealer-house staff who are
-- not branch managers — could never add a product even with the setting ON.
-- Dealer-house staff hit a second wall: the 0042 brand rule
-- (brand = the branch's brand) can never pass for the dealer house, whose
-- brand is NULL, and the 0043 bypass only covers branch_manager.
--
-- What changes:
--   * is_dealer_house_user(uid): true when the user's own branch is a dealer
--     house, any role. Unlike is_dealer_house_manager, this says nothing
--     about read access — can_access_branch is deliberately UNCHANGED, so
--     dealer-house staff still only read their own branch.
--   * can_staff_create_product(uid, branch): the setting AND the branch is
--     the user's own branch. The can_operate_branch role check is dropped:
--     this function is the product-add gate only (its only call sites are
--     the products INSERT policy), and the setting is the on/off control.
--     can_operate_branch itself is UNCHANGED — sales, transfers and other
--     writes keep their role rules.
--   * products INSERT policy: a fourth clause lets dealer-house staff of any
--     role insert any brand into their own (dealer-house) branch. The
--     showroom brand rule and the 0043 manager clause are untouched.

CREATE OR REPLACE FUNCTION public.is_dealer_house_user(_uid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.branches b
    WHERE b.id = public.user_branch(_uid)
      AND b.is_dealer_house
  )
$$;

REVOKE ALL ON FUNCTION public.is_dealer_house_user(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_dealer_house_user(uuid) TO authenticated;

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
$$;

DROP POLICY IF EXISTS "hq or staff insert branch products" ON public.products;

CREATE POLICY "hq or staff insert branch products" ON public.products
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT public.can_write_hq((SELECT auth.uid())))
    OR (
      public.can_staff_create_product((SELECT auth.uid()), branch_id)
      AND brand = (SELECT b.brand FROM public.branches b WHERE b.id = branch_id)
    )
    OR (
      public.is_dealer_house_manager((SELECT auth.uid()))
      AND public.can_staff_create_product(
        (SELECT auth.uid()),
        public.user_branch((SELECT auth.uid()))
      )
    )
    OR (
      public.is_dealer_house_user((SELECT auth.uid()))
      AND branch_id = public.user_branch((SELECT auth.uid()))
      AND public.can_staff_create_product(
        (SELECT auth.uid()),
        public.user_branch((SELECT auth.uid()))
      )
    )
  );
