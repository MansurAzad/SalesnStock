-- ============================================================================
-- 0083 — Save push subscription via RPC (shared-browser account switch).
--
-- Bug (desktop Chrome, 2026-12-12): enabling notifications failed with
--   new row violates row-level security policy (USING expression)
--   for table "push_subscriptions"
-- Root cause: push_subscriptions.endpoint is globally UNIQUE (0081) and
-- the client saved with upsert(onConflict: "endpoint"). A browser keeps
-- ONE push subscription per origin, so on a shared desktop/browser the
-- endpoint row may already belong to a DIFFERENT account that enabled
-- notifications earlier. The upsert then takes its UPDATE leg against a
-- row the caller cannot see or update under the own-row RLS policies —
-- Postgres raises the RLS USING violation and the device never saves.
--
-- Fix: save through this SECURITY DEFINER RPC. It requires a signed-in
-- caller, validates the payload, and INSERTs ... ON CONFLICT (endpoint)
-- DO UPDATE reassigning the row to auth.uid() — last enable wins, so the
-- device follows whoever is signed in now and the previous account stops
-- receiving pushes on this browser. Direct table access keeps the 0081
-- own-row policies (client falls back to the direct upsert only until
-- this migration is applied).
--
-- IDEMPOTENCY: CREATE OR REPLACE FUNCTION, REVOKE/GRANT are repeatable,
-- guard DO block — a second run is a clean no-op.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.save_push_subscription(
  _endpoint text,
  _p256dh text,
  _auth text,
  _user_agent text DEFAULT ''
)
RETURNS TABLE (id uuid, user_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid uuid := auth.uid();
BEGIN
  IF _uid IS NULL THEN
    RAISE EXCEPTION 'Sign in required' USING ERRCODE = '42501';
  END IF;
  IF _endpoint IS NULL
     OR length(_endpoint) < 20
     OR length(_endpoint) > 2048
     OR _endpoint NOT LIKE 'https://%' THEN
    RAISE EXCEPTION 'Invalid push endpoint' USING ERRCODE = '22023';
  END IF;
  IF _p256dh IS NULL OR length(_p256dh) < 20 OR length(_p256dh) > 512 THEN
    RAISE EXCEPTION 'Invalid push key' USING ERRCODE = '22023';
  END IF;
  IF _auth IS NULL OR length(_auth) < 10 OR length(_auth) > 256 THEN
    RAISE EXCEPTION 'Invalid push auth secret' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  INSERT INTO public.push_subscriptions AS ps
    (user_id, endpoint, p256dh, auth, user_agent)
  VALUES
    (_uid, _endpoint, _p256dh, _auth, left(COALESCE(_user_agent, ''), 300))
  ON CONFLICT (endpoint) DO UPDATE
    SET user_id = EXCLUDED.user_id,
        p256dh = EXCLUDED.p256dh,
        auth = EXCLUDED.auth,
        user_agent = EXCLUDED.user_agent,
        updated_at = now()
  RETURNING ps.id, ps.user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.save_push_subscription(text, text, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_push_subscription(text, text, text, text)
  TO authenticated;

-- ----------------------------------------------------------------- guard
DO $$
BEGIN
  IF to_regprocedure('public.save_push_subscription(text,text,text,text)') IS NULL THEN
    RAISE EXCEPTION '0083 NOT APPLIED: save_push_subscription is missing';
  END IF;
  IF NOT has_function_privilege(
    'authenticated',
    'public.save_push_subscription(text,text,text,text)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION '0083 NOT APPLIED: authenticated cannot execute save_push_subscription';
  END IF;
  IF has_function_privilege(
    'anon',
    'public.save_push_subscription(text,text,text,text)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION '0083 NOT APPLIED: anon must not execute save_push_subscription';
  END IF;
  RAISE NOTICE '0083 guard: save_push_subscription present, authenticated-only';
END $$;
