-- 0046 — C-1: remove the direct-insert policy on public.transactions
--
-- OPTION TAKEN: REMOVE the policy entirely (the audit's preferred fix).
-- No restriction variant was needed, because a grep of src/ found NO
-- legitimate direct-insert call site into transactions:
--   * `.from("transactions").insert(` — 0 hits; `.from("transactions")`
--     with .update/.delete/.upsert — 0 hits. Every client use is a SELECT
--     (accounts.tsx, dashboard.tsx, api/insights.ts).
--   * All client money writes go through SECURITY DEFINER RPCs, which
--     bypass RLS: add_manual_income (0022), create_sale (0017),
--     create_partner_financed_sale (0030), pay_supplier (0032),
--     settle_finance (0030), return_sale (0040), submit_expense /
--     decide_expense (0026), reverse_manual_transaction (0022),
--     record_hq_deposit, and the delete_* RPCs (0045).
--   * The offline path never touches the table directly either:
--     src/lib/offline.ts only queues ops and replays them through
--     apply_offline_op (0007/0017, SECURITY DEFINER), which routes
--     sale -> create_sale, kisti -> pay_installment,
--     expense -> submit_expense.
-- So nothing breaks when the policy goes: every writer that must keep
-- working is a SECURITY DEFINER function, and the verify script
-- (verify-0046-c1-scenarios.sql) proves each of them still writes its
-- transactions row after this change.
--
-- NOTE ON THE STATE OF THE TREE: applying migrations 0000→0045 in journal
-- order on a fresh database already leaves NO "insert income tx" policy
-- behind — 0017 dropped it ("Manual income rows go through
-- add_manual_income() so the amount cannot be forged") and revoked INSERT
-- on the table from authenticated. The policy the audit found therefore
-- exists only on databases whose history diverged from journal order
-- (e.g. 0008 applied or re-applied after 0017, or a partial / out-of-order
-- apply). This migration is written defensively for exactly that case:
-- DROP POLICY IF EXISTS closes the hole wherever the policy is present,
-- and the REVOKE re-closes the grant layer if it was ever re-granted.
-- On a clean in-order database both statements are no-ops.
--
-- The guard DO block at the end fails the migration loudly if ANY insert
-- policy on transactions survives (under any name), instead of silently
-- passing while a direct-insert path remains. If a future feature ever
-- needs a direct insert again, it must add the policy deliberately and
-- update this guard — not sneak one in.
--
-- No money logic changes: this file touches no function, no trigger and
-- no column. SELECT access ("read tx" policy) is untouched.

DROP POLICY IF EXISTS "insert income tx" ON public.transactions;

REVOKE INSERT ON public.transactions FROM authenticated;

DO $$
DECLARE
  v_policies text;
BEGIN
  SELECT string_agg(policyname, ', ') INTO v_policies
    FROM pg_policies
   WHERE schemaname = 'public'
     AND tablename = 'transactions'
     AND cmd = 'INSERT';
  IF v_policies IS NOT NULL THEN
    RAISE EXCEPTION 'C-1 NOT CLOSED: transactions still has INSERT polic(ies): %', v_policies;
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.table_privileges
     WHERE table_schema = 'public'
       AND table_name = 'transactions'
       AND grantee = 'authenticated'
       AND privilege_type = 'INSERT'
  ) THEN
    RAISE EXCEPTION 'C-1 NOT CLOSED: authenticated still holds INSERT on public.transactions';
  END IF;
  RAISE NOTICE '0046 guard: no INSERT policy and no INSERT grant on public.transactions';
END $$;
