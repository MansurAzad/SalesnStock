-- 0042 — staff product creation: brand must match the branch's brand
--
-- A branch shop sells one brand (branches.brand, seeded in 0000: OPPO / Vivo /
-- Xiaomi; the dealer house has NULL). Branch staff may only add products of their
-- own branch's brand. The UI locks the brand field for non-HQ users (inventory.tsx),
-- and this policy is the server-side backstop so a direct API insert cannot slip
-- another brand in either.
--
-- HQ users are unaffected (can_write_hq passes first). A branch whose brand is NULL
-- cannot have staff-added products until an admin sets its brand — the insert is
-- denied (brand = NULL is never true) and the UI explains why.

DROP POLICY IF EXISTS "hq or staff insert branch products" ON public.products;

CREATE POLICY "hq or staff insert branch products" ON public.products
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT public.can_write_hq((SELECT auth.uid())))
    OR (
      public.can_staff_create_product((SELECT auth.uid()), branch_id)
      AND brand = (SELECT b.brand FROM public.branches b WHERE b.id = branch_id)
    )
  );
