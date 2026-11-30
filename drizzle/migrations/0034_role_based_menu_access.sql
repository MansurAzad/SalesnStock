ALTER TABLE public.user_roles
  ADD COLUMN IF NOT EXISTS extra_menus text[] DEFAULT ARRAY[]::text[];

REVOKE INSERT, UPDATE, DELETE ON public.user_roles FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.admin_set_user_menu_access(
  _user uuid,
  _menu_key text,
  _allowed boolean
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  allowed_menus constant text[] := ARRAY[
    'dashboard', 'pos', 'inventory', 'purchases', 'transfers', 'sales',
    'customers', 'installments', 'accounts', 'expenses', 'finance',
    'employees', 'labels', 'reports', 'insights', 'sync'
  ];
BEGIN
  IF NOT public.can_write_hq(auth.uid()) THEN
    RAISE EXCEPTION 'Only an admin can manage menu access';
  END IF;
  IF _menu_key IS NULL OR NOT (_menu_key = ANY(allowed_menus)) THEN
    RAISE EXCEPTION 'This menu cannot be assigned';
  END IF;
  IF _allowed IS NULL THEN
    RAISE EXCEPTION 'Menu access must be explicitly allowed or denied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = _user) THEN
    RAISE EXCEPTION 'Assign a role before granting menu access';
  END IF;

  UPDATE public.user_roles
  SET extra_menus = CASE
    WHEN _allowed THEN CASE
      WHEN _menu_key = ANY(coalesce(extra_menus, ARRAY[]::text[]))
        THEN coalesce(extra_menus, ARRAY[]::text[])
      ELSE coalesce(extra_menus, ARRAY[]::text[]) || _menu_key
    END
    ELSE array_remove(coalesce(extra_menus, ARRAY[]::text[]), _menu_key)
  END
  WHERE user_id = _user;

  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (
    auth.uid(),
    'set_user_menu_access',
    jsonb_build_object('user', _user, 'menu', _menu_key, 'allowed', _allowed)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_set_user_menu_access(uuid, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_set_user_menu_access(uuid, text, boolean) TO authenticated;
