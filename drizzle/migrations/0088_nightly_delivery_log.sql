-- ============================================================================
-- 0088 — Nightly delivery log (catch-up markers)
--
-- One row per (kind, report_date): boss_summary (22:00 Telegram/
-- email), nightly_reports (23:00 branch PDF+images), monthly_reports
-- (month-end). The cron routes and the app-open catch-up
-- (/api/nightly-catchup) claim the row before sending/generating, so
-- a missed night is delivered exactly once whenever the app is next
-- opened — and never twice when cron and catch-up race.
--
-- status: claimed -> sent | failed (failed/stale claims retry).
-- Service-role only: RLS on, no policies, no client grants.
-- Idempotent: safe to re-run.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.nightly_delivery_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('boss_summary', 'nightly_reports', 'monthly_reports')),
  report_date date NOT NULL,
  status text NOT NULL DEFAULT 'claimed' CHECK (status IN ('claimed', 'sent', 'failed')),
  detail jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, report_date)
);

ALTER TABLE public.nightly_delivery_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.nightly_delivery_log FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'nightly_delivery_log' AND c.relrowsecurity
  ) THEN
    RAISE EXCEPTION '0088 guard: nightly_delivery_log RLS not enabled';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.role_table_grants
    WHERE table_schema = 'public' AND table_name = 'nightly_delivery_log'
      AND grantee IN ('anon', 'authenticated', 'PUBLIC')
  ) THEN
    RAISE EXCEPTION '0088 guard: client grants present on nightly_delivery_log';
  END IF;
END $$;
