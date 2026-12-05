-- 0057 — L-22: branch staff can read profiles of users in their own branch
--
-- THE PROBLEM (audit L-22, §10): the profiles read policy (0000:206,
-- re-stated 0028:145-146) is `id = auth.uid() OR is_hq(auth.uid())`, so
-- a branch manager sees only their own row. Reports (reports.tsx:386,
-- 1007) and Expenses (expenses.tsx:205) look up `profiles.id, full_name`
-- for every user, so "Sold by" / approver names render blank for branch
-- staff. This is a display gap, not a money leak.
--
-- THE RULE (one widening, nothing else):
--   * self-read — unchanged (`id = auth.uid()`).
--   * HQ-all — unchanged (`is_hq(auth.uid())`, 0052's branch-less rule).
--   * NEW: same-branch read — a row whose branch_id equals the reader's
--     own branch (`user_branch(auth.uid())`) is readable. A branch-less
--     reader gets nothing extra from this leg (user_branch IS NULL never
--     equals a branch_id), and a dealer-house manager's same-branch leg
--     covers only their own (dealer-house) branch — their all-branch
--     MONEY read (0043, audit L-18, INTENTIONAL) is a separate rule in
--     can_access_branch and is NOT extended to profiles here.
--
-- WHAT IT DOES NOT TOUCH:
--   * The UPDATE policy ("update own name") is unchanged: branch staff
--     still cannot edit another user's profile.
--   * profiles holds no secrets — columns are id, full_name, email,
--     branch_id, created_at, print_lang (0000:16-21, 0003) — so a
--     same-branch name/email is the intended "Sold by" display data.
--   * No other table's policy changes; the policy NAME is kept so
--     nothing referencing it breaks.
--
-- The guard DO block at the end fails the migration loudly if the
-- applied policy does not contain the same-branch check, instead of
-- silently passing while the old self-or-HQ rule remains.

DROP POLICY IF EXISTS "read own or hq profiles" ON public.profiles;

CREATE POLICY "read own or hq profiles" ON public.profiles
  FOR SELECT TO authenticated
  USING (
    id = (SELECT auth.uid())
    OR (SELECT public.is_hq((SELECT auth.uid())))
    OR (
      branch_id IS NOT NULL
      AND branch_id = (SELECT public.user_branch((SELECT auth.uid())))
    )
  );

DO $$
DECLARE
  v_qual text;
BEGIN
  SELECT qual INTO v_qual
    FROM pg_policies
   WHERE schemaname = 'public'
     AND tablename = 'profiles'
     AND policyname = 'read own or hq profiles'
     AND cmd = 'SELECT';
  IF v_qual IS NULL THEN
    RAISE EXCEPTION 'L-22 NOT APPLIED: profiles SELECT policy "read own or hq profiles" is missing after 0057';
  END IF;
  IF v_qual NOT LIKE '%user_branch%'
     OR v_qual NOT LIKE '%is_hq%' THEN
    RAISE EXCEPTION 'L-22 NOT APPLIED: profiles read policy lacks the same-branch (user_branch) or HQ (is_hq) leg: %', v_qual;
  END IF;
  RAISE NOTICE 'L-22 guard: profiles read policy is self + HQ + same-branch';
END $$;
