-- 0080 — full-CRUD post-merge audit fix: revoke direct EXECUTE on
-- audit_crud_edit (0071) from authenticated.
--
-- FINDING (audit 2026-12-11, low): 0071 granted EXECUTE on the shared
-- audit helper to `authenticated`, following the same REVOKE/GRANT
-- pattern as the money RPCs. The helper is SECURITY DEFINER, so any
-- signed-in user could call it directly and insert arbitrary
-- audit_logs rows (forged old→new + reason) — undermining the plan
-- §1.3 guarantee that every edit/delete is "fully recorded" in a
-- trustworthy log. No money moves through the helper, so the blast
-- radius is log integrity only, but the grant was never needed:
-- every legitimate caller is itself a SECURITY DEFINER RPC
-- (update/delete_* in 0072–0079), which runs as the function owner
-- and needs no EXECUTE on the helper — exactly like the other
-- SECURITY DEFINER helpers (move_finance_settlement_rows,
-- find_kisti_cashbook_row, recompute_kisti_plan_status,
-- strip_finance_return_marker), all of which 0077–0079 already revoke
-- from authenticated. The Phase 1–6 verify scripts prove those
-- revoked-helper RPCs still work when called as appuser, so this
-- revoke cannot break them.
--
-- Change: REVOKE ALL on audit_crud_edit(text, uuid, jsonb, jsonb,
-- text) from PUBLIC, anon and authenticated. No signature change, no
-- caller change. Guard DO block fails the migration if the helper is
-- missing or authenticated can still execute it.

REVOKE ALL ON FUNCTION public.audit_crud_edit(text, uuid, jsonb, jsonb, text)
  FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------- guard
DO $$
BEGIN
  IF to_regprocedure('public.audit_crud_edit(text, uuid, jsonb, jsonb, text)') IS NULL THEN
    RAISE EXCEPTION '0080 NOT APPLIED: audit_crud_edit() is missing';
  END IF;
  IF has_function_privilege('authenticated', 'public.audit_crud_edit(text, uuid, jsonb, jsonb, text)', 'EXECUTE') THEN
    RAISE EXCEPTION '0080 NOT APPLIED: authenticated can still EXECUTE audit_crud_edit()';
  END IF;
  RAISE NOTICE '0080 guard: audit_crud_edit() present and not directly executable by authenticated';
END $$;
