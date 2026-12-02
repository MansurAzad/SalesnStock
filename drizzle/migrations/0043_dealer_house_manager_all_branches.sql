-- 0043 — dealer-house managers can see every branch and add any brand
--
-- The dealer house (branches.is_dealer_house) stocks every brand, so its
-- branch managers (Central Dealer House: forhad, sabuj, samsung) cannot be
-- locked to one brand the way showroom managers are. They see all of the
-- dealer house's matters and can visit other branches.
--
-- What changes:
--   * is_dealer_house_manager(uid): true when the user has the branch_manager
--     role AND their own branch is a dealer house.
--   * can_access_branch: a dealer-house manager can READ every branch, so the
--     branch picker lists them all and their lists are not empty when they
--     visit another branch.
--     can_operate_branch is deliberately UNCHANGED: other cross-branch writes
--     stay restricted to HQ and the branch's own staff.
--   * products INSERT policy: a dealer-house manager may insert any brand
--     into any branch. The "Allow staff to add products" setting still gates
--     it (via can_staff_create_product on their own branch), and the
--     showroom-manager brand rule from 0042 is untouched.
-- The UI (BranchPicker, inventory.tsx) treats these managers like HQ for the
-- picker (enabled, default own branch) and leaves the brand field free.

CREATE OR REPLACE FUNCTION public.is_dealer_house_manager(_uid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.user_roles ur
    JOIN public.branches b ON b.id = public.user_branch(_uid)
    WHERE ur.user_id = _uid
      AND ur.role = 'branch_manager'
      AND b.is_dealer_house
  )
$$;

REVOKE ALL ON FUNCTION public.is_dealer_house_manager(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_dealer_house_manager(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.can_access_branch(_uid uuid, _branch uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(public.is_hq(_uid), false)
      OR (public.user_branch(_uid) IS NOT NULL AND public.user_branch(_uid) = _branch)
      OR public.is_dealer_house_manager(_uid)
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
  );
