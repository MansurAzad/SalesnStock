-- 0052 — M-19: align SQL is_hq() with the UI's isHqUser()
--
-- THE RULE (one rule, two layers): HQ read access is
--   * super_admin / dealer_admin (can_write_hq), OR
--   * a BRANCH-LESS accountant / auditor.
-- A branch-bound accountant or auditor is NOT HQ: they read only their
-- own branch, exactly like every other branch-bound role. This is the
-- rule src/lib/erp.ts:129-135 (isHqUser) already applies in the UI
-- (branch picker locked to their own branch, BranchPicker.tsx:51-57).
--
-- NOTE ON THE STATE OF THE TREE: the audit cited the 0017 definition
-- (0017:37-42 — accountant/auditor HQ regardless of branch), but
-- migration 0033 ALREADY replaced it in journal order with the aligned
-- body below (0033:58-73), and 0033 was already an ancestor of the
-- audit's own clone HEAD. So a clean in-order build 0000→0048 already
-- has the aligned is_hq(); this migration re-states that body verbatim
-- so any live database whose history diverged from journal order (0033
-- skipped, or the 0017 body re-applied later) converges to the same
-- rule. On a clean in-order database it is a no-op.
--
-- WHAT IT TOUCHES: is_hq() only. Everything that reads through it
-- picks the change up automatically, with no function rewritten:
--   * can_access_branch() (0043) — the money-read RLS policies on
--     sales, transactions, finance_cases, finance_partner_ledger,
--     expenses, purchases and the rest, plus the reporting RPCs
--     (stock_on_hand / low_stock_products / kisti_ageing /
--     customer_dues in 0020/0021, daily_cash_reconciliation in
--     0024/0029, stock_reconciliation / stock_imei_ledger in 0025,
--     low_stock_products in 0033) and can_access_product (0033).
--   * The read-only policies on profiles / user_roles / audit_logs
--     (0000, 0028).
-- WHAT IT DOES NOT TOUCH: no write path depends on is_hq().
-- Every write gate uses can_write_hq / can_operate_branch /
-- can_approve_branch, none of which call is_hq() — verified by grep
-- over all migrations and src/ (call-site map in the verify script
-- header). In particular:
--   * can_operate_branch (0017) is unchanged: a branch-bound
--     accountant still writes only their own branch, and only where
--     their role allows it.
--   * The dealer-house-manager read rule (0043, audit L-18 — INTENTIONAL)
--     is untouched: can_access_branch still grants a dealer-house
--     branch_manager read access to every branch through
--     is_dealer_house_manager(), independent of is_hq().
--
-- The guard DO block at the end fails the migration loudly if the
-- applied is_hq() body does not contain the branch-less check, instead
-- of silently passing while the old broad rule remains.

CREATE OR REPLACE FUNCTION public.is_hq(_uid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.can_write_hq(_uid)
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

DO $$
DECLARE
  v_def text;
BEGIN
  SELECT pg_get_functiondef(oid) INTO v_def
    FROM pg_proc
   WHERE pronamespace = 'public'::regnamespace
     AND proname = 'is_hq'
     AND pg_get_function_identity_arguments(oid) = '_uid uuid';
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'M-19 NOT APPLIED: public.is_hq(uuid) is missing after 0052';
  END IF;
  IF v_def NOT LIKE '%user_branch(_uid) IS NULL%'
     OR v_def NOT LIKE '%accountant%'
     OR v_def NOT LIKE '%auditor%' THEN
    RAISE EXCEPTION 'M-19 NOT APPLIED: is_hq() body lacks the branch-less accountant/auditor check: %', v_def;
  END IF;
  RAISE NOTICE 'M-19 guard: is_hq() is the branch-less HQ rule';
END $$;
