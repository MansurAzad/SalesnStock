-- 0060 — owner role: read-only boss access + nightly-settings write path
--
-- Depends on 0059 (the 'owner' enum value must already be committed —
-- see the header of 0059 for why the value and these functions cannot
-- share one transaction).
--
-- THE OWNER'S CONDITIONS (user, 2026-12-05 consultation + 2026-12-06 order):
--   (1) a separate login labelled Boss/Owner; (2) READ-ONLY — view only,
--   no create/edit/delete anywhere; (3) NO clutter — the boss dashboard
--   only; (4) daily per-branch live screens + monthly deck; (5) sees ALL
--   branches.
--
-- WHAT THIS FILE DOES:
--   1. is_hq(): the owner reads every branch, unconditionally — like the
--      can_write_hq roles, not like branch-less accountant/auditor.
--      Everything that reads through is_hq() (can_access_branch() and the
--      money-read RLS policies, reporting RPCs, profiles/user_roles/
--      audit_logs read policies) picks the owner up automatically.
--   2. admin_set_user(): only a super admin may grant, change or take
--      away the owner role (mirrors the super_admin guards in 0018), and
--      the owner must have NO branch (branch_id NULL — the owner sees
--      all branches, so a branch would be meaningless).
--   3. admin_revoke_user_access(): only a super admin may revoke an
--      owner (mirrors the super_admin guard in 0018).
--   4. set_nightly_settings(): the ONE write path the owner gets. The
--      app_settings UPDATE policy is can_write_hq-only, so the owner
--      cannot update the row directly; this SECURITY DEFINER function
--      lets super_admin OR owner save ONLY the five nightly_* columns
--      (with the same validation as the Settings form) and writes an
--      audit row. It touches no other column and no other table.
--
-- DELIBERATELY NOT TOUCHED:
--   * can_write_hq / can_operate_branch / can_approve_branch — the owner
--     is in none of them, so the owner cannot write anywhere.
--   * The signup trigger (0000/0017) — the first user is still
--     super_admin; owner@firoza.com is assigned the role afterwards.
--   * The 0015/0018 last-HQ-admin guards — the owner is not an HQ admin,
--     so demoting an owner never trips them.
--   * 0015 revoke_user_access — superseded by 0018's
--     admin_revoke_user_access; left alone.

-- 1. is_hq(): owner reads every branch (0052 body + owner).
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
      WHERE user_id = _uid AND role = 'owner'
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

-- 2. admin_set_user(): 0018 body + owner guards (A1: only super admin
-- manages the owner role; D: the owner has no branch).
CREATE OR REPLACE FUNCTION public.admin_set_user(_user uuid, _role app_role, _branch uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  caller_is_super boolean;
  target_is_super boolean;
  target_is_owner boolean;
  any_super boolean;
  target_hq_admin boolean;
  new_hq_admin boolean;
  other_admins integer;
  prev_role app_role;
BEGIN
  IF NOT public.can_write_hq(auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;

  caller_is_super := public.has_role(auth.uid(), 'super_admin');
  target_is_super := public.has_role(_user, 'super_admin');
  target_is_owner := public.has_role(_user, 'owner');
  any_super := EXISTS (SELECT 1 FROM public.user_roles WHERE role = 'super_admin');

  -- A. Only a super admin manages super admins.
  IF _role = 'super_admin' AND NOT caller_is_super AND any_super THEN
    RAISE EXCEPTION 'Only super admin can grant super admin';
  END IF;
  IF target_is_super AND NOT caller_is_super THEN
    RAISE EXCEPTION 'Only super admin can change a super admin';
  END IF;

  -- A1. Only a super admin manages the owner role (same rule as super_admin).
  IF _role = 'owner' AND NOT caller_is_super AND any_super THEN
    RAISE EXCEPTION 'Only super admin can grant owner';
  END IF;
  IF target_is_owner AND NOT caller_is_super THEN
    RAISE EXCEPTION 'Only super admin can change an owner';
  END IF;

  new_hq_admin := (_role = 'super_admin' OR _role = 'dealer_admin');
  target_hq_admin := EXISTS (
    SELECT 1 FROM public.user_roles
    WHERE user_id = _user AND role IN ('super_admin', 'dealer_admin'));

  -- B. Never leave the system without an HQ admin.
  IF target_hq_admin AND NOT new_hq_admin THEN
    SELECT count(*) INTO other_admins FROM public.user_roles
      WHERE user_id <> _user AND role IN ('super_admin', 'dealer_admin');
    IF other_admins = 0 THEN
      RAISE EXCEPTION 'Cannot remove the last admin';
    END IF;
  END IF;

  -- C. The last admin cannot demote themselves.
  IF _user = auth.uid() AND public.can_write_hq(auth.uid()) AND NOT new_hq_admin THEN
    SELECT count(*) INTO other_admins FROM public.user_roles
      WHERE user_id <> _user AND role IN ('super_admin', 'dealer_admin');
    IF other_admins = 0 THEN
      RAISE EXCEPTION 'You cannot remove your own last admin role';
    END IF;
  END IF;

  -- D. The branch must exist, and showroom roles must have one.
  IF _branch IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.branches WHERE id = _branch) THEN
    RAISE EXCEPTION 'Unknown branch';
  END IF;
  IF (_role = 'sales' OR _role = 'branch_manager') AND _branch IS NULL THEN
    RAISE EXCEPTION 'This role needs a branch';
  END IF;
  -- D1. The owner has no branch — the owner sees all branches.
  IF _role = 'owner' AND _branch IS NOT NULL THEN
    RAISE EXCEPTION 'The owner has no branch — the owner sees all branches';
  END IF;

  SELECT role INTO prev_role FROM public.user_roles WHERE user_id = _user LIMIT 1;

  DELETE FROM public.user_roles WHERE user_id = _user;
  INSERT INTO public.user_roles (user_id, role) VALUES (_user, _role);
  UPDATE public.profiles SET branch_id = _branch WHERE id = _user;

  INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'set_user_role', jsonb_build_object(
      'user', _user, 'role', _role, 'previous_role', prev_role, 'branch', _branch));
END;
$$;

REVOKE ALL ON FUNCTION public.admin_set_user(uuid, app_role, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_set_user(uuid, app_role, uuid) TO authenticated;

-- 3. admin_revoke_user_access(): 0018 body + owner guard.
CREATE OR REPLACE FUNCTION public.admin_revoke_user_access(_user uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  removed_roles text[];
  remaining_admins integer;
BEGIN
  IF NOT public.can_write_hq(auth.uid()) THEN RAISE EXCEPTION 'Only an admin can revoke user access'; END IF;
  IF _user = auth.uid() THEN RAISE EXCEPTION 'You cannot revoke your own access'; END IF;

  -- A dealer_admin must not be able to lock the super admin out.
  IF public.has_role(_user, 'super_admin')
     AND NOT public.has_role(auth.uid(), 'super_admin')
     AND EXISTS (SELECT 1 FROM public.user_roles WHERE role = 'super_admin') THEN
    RAISE EXCEPTION 'Only super admin can revoke a super admin';
  END IF;

  -- An owner can only be revoked by a super admin.
  IF public.has_role(_user, 'owner')
     AND NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only super admin can revoke an owner';
  END IF;

  SELECT array_agg(role::text) INTO removed_roles FROM public.user_roles WHERE user_id = _user;
  IF coalesce(removed_roles, ARRAY[]::text[]) && ARRAY['super_admin', 'dealer_admin'] THEN
    SELECT count(*) INTO remaining_admins FROM public.user_roles
      WHERE user_id <> _user AND role IN ('super_admin', 'dealer_admin');
    IF remaining_admins = 0 THEN RAISE EXCEPTION 'Cannot revoke the last HQ admin'; END IF;
  END IF;

  DELETE FROM public.user_roles WHERE user_id = _user;
  UPDATE public.profiles SET branch_id = NULL WHERE id = _user;
  INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'admin_revoke_user_access', jsonb_build_object('user', _user, 'roles', removed_roles));
END;
$$;

REVOKE ALL ON FUNCTION public.admin_revoke_user_access(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_revoke_user_access(uuid) TO authenticated;

-- 4. set_nightly_settings(): the owner's only write path. Super admin or
-- owner may save ONLY the five nightly_* columns on the single
-- app_settings row (id = 1). The app_settings UPDATE policy is
-- can_write_hq-only, so without this function the owner could never save
-- their own nightly delivery settings. Validation mirrors the Settings
-- form; every call writes one audit_logs row.
CREATE OR REPLACE FUNCTION public.set_nightly_settings(
  _time text, _email text, _chat_id text,
  _email_enabled boolean, _telegram_enabled boolean
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT (public.has_role(auth.uid(), 'super_admin') OR public.has_role(auth.uid(), 'owner')) THEN
    RAISE EXCEPTION 'Only Super Admin or Owner can change the nightly summary settings';
  END IF;
  IF _time IS NULL OR _time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' THEN
    RAISE EXCEPTION 'Send time must be HH:MM, for example 22:00';
  END IF;
  IF _email_enabled AND (_email IS NULL OR _email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$') THEN
    RAISE EXCEPTION 'Enter a valid email address for the nightly summary';
  END IF;
  IF _telegram_enabled AND (_chat_id IS NULL OR btrim(_chat_id) = '') THEN
    RAISE EXCEPTION 'Enter the Telegram chat id for the nightly summary';
  END IF;
  UPDATE public.app_settings
    SET nightly_time = btrim(_time),
        nightly_email = NULLIF(btrim(coalesce(_email, '')), ''),
        nightly_telegram_chat_id = NULLIF(btrim(coalesce(_chat_id, '')), ''),
        nightly_email_enabled = _email_enabled,
        nightly_telegram_enabled = _telegram_enabled,
        updated_at = now()
    WHERE id = 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Nightly settings row is missing';
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'set_nightly_settings', jsonb_build_object(
      'time', btrim(_time), 'email_enabled', _email_enabled, 'telegram_enabled', _telegram_enabled));
END;
$$;

REVOKE ALL ON FUNCTION public.set_nightly_settings(text, text, text, boolean, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_nightly_settings(text, text, text, boolean, boolean) TO authenticated;

-- Guards: fail loudly if any piece did not land.
DO $$
DECLARE
  v_def text;
BEGIN
  SELECT pg_get_functiondef(oid) INTO v_def
    FROM pg_proc
   WHERE pronamespace = 'public'::regnamespace
     AND proname = 'is_hq'
     AND pg_get_function_identity_arguments(oid) = '_uid uuid';
  IF v_def IS NULL OR v_def NOT LIKE '%''owner''%' THEN
    RAISE EXCEPTION '0060 NOT APPLIED: is_hq() does not mention ''owner'': %', v_def;
  END IF;
  SELECT pg_get_functiondef(oid) INTO v_def
    FROM pg_proc
   WHERE pronamespace = 'public'::regnamespace
     AND proname = 'admin_set_user'
     AND pg_get_function_identity_arguments(oid) = '_user uuid, _role app_role, _branch uuid';
  IF v_def IS NULL OR v_def NOT LIKE '%Only super admin can grant owner%' THEN
    RAISE EXCEPTION '0060 NOT APPLIED: admin_set_user() lacks the owner grant guard';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace AND proname = 'set_nightly_settings'
  ) THEN
    RAISE EXCEPTION '0060 NOT APPLIED: set_nightly_settings() is missing';
  END IF;
  RAISE NOTICE '0060 guard: owner read + guards + set_nightly_settings present';
END $$;
