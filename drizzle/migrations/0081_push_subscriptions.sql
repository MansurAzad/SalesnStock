-- ============================================================================
-- 0081 — Web Push subscriptions for chat notifications (Phase 1).
--
-- One row per (user, device/browser): the PushSubscription endpoint
-- plus its encryption keys (p256dh, auth). The client upserts its own
-- row after the user grants notification permission
-- (src/lib/push.ts); the server route /api/chat-push reads other
-- participants' rows with the service role to send pushes, and
-- deletes rows whose endpoint answers 404/410 (dead subscription).
--
-- RLS: a user may SELECT / INSERT / UPDATE / DELETE only their OWN
-- rows. Nobody can read another person's endpoint or keys through
-- the API — the service role (server-only) is the only reader across
-- users, exactly like the nightly/due-reminder jobs.
--
-- IDEMPOTENCY: CREATE TABLE / INDEX IF NOT EXISTS, DROP POLICY IF
-- EXISTS before every CREATE POLICY, guard DO block — a second run
-- is a clean no-op.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.push_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  endpoint text NOT NULL UNIQUE,
  p256dh text NOT NULL,
  auth text NOT NULL,
  user_agent text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx
  ON public.push_subscriptions (user_id);

ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;

-- The app upserts/deletes its own row directly as `authenticated`
-- (Supabase does not auto-grant new tables).
GRANT SELECT, INSERT, UPDATE, DELETE ON public.push_subscriptions TO authenticated;

DROP POLICY IF EXISTS "push subscriptions select own" ON public.push_subscriptions;
CREATE POLICY "push subscriptions select own" ON public.push_subscriptions
  FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "push subscriptions insert own" ON public.push_subscriptions;
CREATE POLICY "push subscriptions insert own" ON public.push_subscriptions
  FOR INSERT TO authenticated
  WITH CHECK (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "push subscriptions update own" ON public.push_subscriptions;
CREATE POLICY "push subscriptions update own" ON public.push_subscriptions
  FOR UPDATE TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "push subscriptions delete own" ON public.push_subscriptions;
CREATE POLICY "push subscriptions delete own" ON public.push_subscriptions
  FOR DELETE TO authenticated
  USING (user_id = (SELECT auth.uid()));

-- ----------------------------------------------------------------- guard
DO $$
BEGIN
  IF to_regclass('public.push_subscriptions') IS NULL THEN
    RAISE EXCEPTION '0081 NOT APPLIED: push_subscriptions table is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'push_subscriptions'
      AND policyname = 'push subscriptions select own'
  ) THEN
    RAISE EXCEPTION '0081 NOT APPLIED: own-row select policy is missing';
  END IF;
  RAISE NOTICE '0081 guard: push_subscriptions present with own-row RLS policies';
END $$;
