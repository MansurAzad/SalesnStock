-- 0069 — let branch users see same-branch colleagues' roles.
--
-- The chat directory (fetchUserDirectory in src/lib/chat.ts) lists a
-- profile only when the caller can see at least one role row for that
-- user, and the New Chat dialog then excludes the caller. The user_roles
-- SELECT policy only allowed self + HQ, so a branch manager saw nobody:
-- their same-branch colleagues' role rows were invisible and got
-- filtered out, leaving an empty directory. Super Admin (HQ) sees all
-- roles, so their directory worked — exactly the live symptom (Super
-- Admin sees 18 people, a TECNO Konabari manager sees nobody).
--
-- This adds the same-branch leg to the user_roles SELECT policy,
-- mirroring the profiles policy (0057, L-22). A user with no branch
-- (e.g. the Owner) stays hidden from branch managers, exactly as
-- their profile is. No other policy is touched: role INSERT/UPDATE/
-- DELETE remain as they were, and only the SELECT visibility changes.
--
-- The new leg calls only SECURITY DEFINER helpers (user_branch, is_hq),
-- which bypass RLS, so it cannot recurse the way a policy that reads
-- user_roles or profiles directly would (see 0063).

ALTER POLICY "read own or hq roles" ON public.user_roles
  USING (
    user_id = (SELECT auth.uid())
    OR (SELECT public.is_hq((SELECT auth.uid())))
    OR (
      public.user_branch(user_id) IS NOT NULL
      AND public.user_branch(user_id) = (SELECT public.user_branch((SELECT auth.uid())))
    )
  );

-- The guard DO block at the end fails the migration loudly if the
-- applied policy does not contain the same-branch check, instead of
-- silently passing while the old self-or-HQ rule remains.

DO $$
DECLARE
  v_qual text;
BEGIN
  SELECT qual INTO v_qual
    FROM pg_policies
   WHERE schemaname = 'public'
     AND tablename = 'user_roles'
     AND policyname = 'read own or hq roles'
     AND cmd = 'SELECT';
  IF v_qual IS NULL THEN
    RAISE EXCEPTION '0069 NOT APPLIED: user_roles SELECT policy "read own or hq roles" is missing after 0069';
  END IF;
  IF v_qual NOT LIKE '%user_branch%'
     OR v_qual NOT LIKE '%is_hq%' THEN
    RAISE EXCEPTION '0069 NOT APPLIED: user_roles read policy lacks the same-branch (user_branch) or HQ (is_hq) leg: %', v_qual;
  END IF;
  RAISE NOTICE '0069 guard: user_roles read policy is self + HQ + same-branch';
END $$;
