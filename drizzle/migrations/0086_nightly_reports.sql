-- ============================================================================
-- 0086 — Nightly 11pm branch reports (PDF + images per branch + combined)
--        + monthly reports (period_type='monthly', report_date = the
--        month's last day; per-branch monthly_pdf + combined_monthly_pdf,
--        generated on the month-end night and by Super Admin manually).
--
-- Every night 23:00 Dhaka (vercel.json cron "0 17 * * *" ->
-- /api/nightly-reports/run) the server generates, per active branch,
-- one PDF + four PNGs (sales/stock/expense/due) and a combined
-- all-branches PDF + five PNGs, uploads them to the PRIVATE
-- `nightly-reports` bucket and records one row per file here.
-- Regenerating the same date overwrites the same storage objects
-- (deterministic paths) and upserts these rows — no orphans, no
-- duplicates.
--
-- ACCESS:
--   * super_admin: every row (branch + combined).
--   * branch_manager / dealer_admin: ONLY rows whose branch_id is
--     their own profiles.branch_id (dealer-house manager = the
--     dealer house branch). Combined rows (branch_id NULL) are
--     super_admin only. Owner/auditor/accountant/sales: nothing —
--     the user asked for the Super Admin dashboard + managers.
--   * No client writes at all: rows are written by the server with
--     the service role only (no INSERT/UPDATE/DELETE grant/policy).
--   * Storage SELECT mirrors the table: an object is readable only
--     when a nightly_reports row points at it AND the caller may
--     read that row — so signed URLs cannot be minted for another
--     branch's files by guessing a path.
--
-- BUCKET CREATION: attempted here in SQL (guarded — local test
-- databases have no storage schema). MANUAL FALLBACK if the bucket
-- is missing after applying (generation then fails loudly in the
-- cron response, never silently): Supabase Dashboard -> Storage ->
-- New bucket: name `nightly-reports`, Private (public OFF).
-- Re-running this migration afterwards is safe (idempotent).
--
-- IDEMPOTENCY: CREATE TABLE/INDEX IF NOT EXISTS, bucket upsert,
-- DROP POLICY IF EXISTS before CREATE POLICY, CREATE OR REPLACE
-- FUNCTION, guard DO block — a second run is a clean no-op.
-- ============================================================================

-- ------------------------------------------------------------------- table
CREATE TABLE IF NOT EXISTS public.nightly_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  period_type text NOT NULL DEFAULT 'daily' CHECK (period_type IN ('daily', 'monthly')),
  -- Daily: the report day. Monthly: the month's last day.
  report_date date NOT NULL,
  -- NULL = combined all-branches file (Super Admin only).
  branch_id uuid REFERENCES public.branches (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN (
    'pdf', 'image_sales', 'image_stock', 'image_expense', 'image_due',
    'combined_pdf', 'combined_image_summary', 'combined_image_sales',
    'combined_image_stock', 'combined_image_expense', 'combined_image_due',
    'monthly_pdf', 'combined_monthly_pdf'
  )),
  storage_path text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Combined kinds must have no branch; branch kinds must have one.
  CHECK (
    (kind LIKE 'combined\_%' AND branch_id IS NULL)
    OR (kind NOT LIKE 'combined\_%' AND branch_id IS NOT NULL)
  )
);

-- One file per (date, branch, kind); NULL branch needs its own
-- partial index because NULLs never compare equal in a plain unique.
CREATE UNIQUE INDEX IF NOT EXISTS nightly_reports_branch_unique
  ON public.nightly_reports (period_type, report_date, branch_id, kind)
  WHERE branch_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS nightly_reports_combined_unique
  ON public.nightly_reports (period_type, report_date, kind)
  WHERE branch_id IS NULL;
CREATE INDEX IF NOT EXISTS nightly_reports_date_idx
  ON public.nightly_reports (report_date DESC, branch_id);

-- ------------------------------------------------------- read-access helper
-- SECURITY DEFINER so policies can check profiles/user_roles without
-- recursing into their RLS (same shape as has_role / 0085 helpers).
CREATE OR REPLACE FUNCTION public.can_read_nightly_report(_branch uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT
    public.has_role((SELECT auth.uid()), 'super_admin')
    OR (
      _branch IS NOT NULL
      AND (
        public.has_role((SELECT auth.uid()), 'branch_manager')
        OR public.has_role((SELECT auth.uid()), 'dealer_admin')
      )
      AND EXISTS (
        SELECT 1 FROM public.profiles p
         WHERE p.id = (SELECT auth.uid())
           AND p.branch_id = _branch
      )
    );
$$;

REVOKE ALL ON FUNCTION public.can_read_nightly_report(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_read_nightly_report(uuid) TO authenticated;

-- --------------------------------------------------------------------- RLS
ALTER TABLE public.nightly_reports ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON public.nightly_reports TO authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.nightly_reports FROM authenticated, anon;
REVOKE SELECT ON public.nightly_reports FROM anon;

DROP POLICY IF EXISTS "nightly reports select scoped" ON public.nightly_reports;
CREATE POLICY "nightly reports select scoped" ON public.nightly_reports
  FOR SELECT TO authenticated
  USING (public.can_read_nightly_report(branch_id));

-- ------------------------------------------------------------------ bucket
-- Private, 25 MB cap (a combined PDF with every branch is the
-- largest file; branch PDFs/PNGs are well under 1 MB), PDF/PNG only.
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    EXECUTE $sql$
      INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
      VALUES ('nightly-reports', 'nightly-reports', false, 26214400,
              ARRAY['application/pdf', 'image/png'])
      ON CONFLICT (id) DO UPDATE
        SET public = false,
            file_size_limit = 26214400,
            allowed_mime_types = ARRAY['application/pdf', 'image/png']
    $sql$;
  END IF;
END $$;

-- --------------------------------------------------------- storage policies
-- Read-only for clients, scoped through the metadata row. Uploads /
-- overwrites happen with the service role (bypasses RLS) only.
DO $$
BEGIN
  IF to_regclass('storage.objects') IS NULL THEN
    RAISE NOTICE '0086: storage.objects absent (local test DB) — nightly-reports storage policies skipped';
    RETURN;
  END IF;

  EXECUTE 'DROP POLICY IF EXISTS "nightly reports read scoped" ON storage.objects';
  EXECUTE $sql$
    CREATE POLICY "nightly reports read scoped"
      ON storage.objects FOR SELECT TO authenticated
      USING (
        bucket_id = 'nightly-reports'
        AND EXISTS (
          SELECT 1 FROM public.nightly_reports r
           WHERE r.storage_path = name
             AND public.can_read_nightly_report(r.branch_id)
        )
      )
  $sql$;
END $$;

-- ------------------------------------------- service-role report data RPCs
-- stock_on_hand / customer_dues guard on can_access_branch(auth.uid())
-- and are EXECUTE-granted to `authenticated` only, so the nightly
-- server job (service role, auth.uid() NULL) cannot call them.
-- These wrappers replicate the exact same aggregations (0050
-- stock_on_hand, 0056 customer_dues minus the truncation flag) with
-- no user guard, and are executable ONLY by service_role — no
-- client role can use them to widen branch access.
CREATE OR REPLACE FUNCTION public.nightly_stock_on_hand(_branch uuid)
RETURNS TABLE(
  branch_id uuid, product_id uuid, brand text, model text, variant text,
  qty bigint, cost_value numeric, retail_value numeric,
  damaged_qty bigint, damaged_cost_value numeric,
  in_transit_qty bigint, in_transit_cost_value numeric)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT i.branch_id,
         p.id,
         p.brand,
         p.model,
         p.variant,
         count(*) FILTER (WHERE i.status = 'in_stock')::bigint,
         coalesce(sum(i.purchase_price) FILTER (WHERE i.status = 'in_stock'), 0)::numeric,
         coalesce(sum(p.sale_price) FILTER (WHERE i.status = 'in_stock'), 0)::numeric,
         count(*) FILTER (WHERE i.status = 'damaged')::bigint,
         coalesce(sum(i.purchase_price) FILTER (WHERE i.status = 'damaged'), 0)::numeric,
         count(*) FILTER (WHERE i.status = 'in_transit')::bigint,
         coalesce(sum(i.purchase_price) FILTER (WHERE i.status = 'in_transit'), 0)::numeric
    FROM public.inventory_items i
    JOIN public.products p ON p.id = i.product_id
   WHERE i.status IN ('in_stock', 'damaged', 'in_transit')
     AND i.branch_id = _branch
   GROUP BY i.branch_id, p.id, p.brand, p.model, p.variant
   ORDER BY p.brand, p.model;
$$;

CREATE OR REPLACE FUNCTION public.nightly_customer_dues(_branch uuid)
RETURNS TABLE(
  customer_id uuid, name text, phone text, branch_id uuid,
  due_count bigint, due_amount numeric,
  overdue_count bigint, overdue_amount numeric, oldest_due_date date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT c.id, c.name, c.phone, c.branch_id,
         count(*)::bigint,
         coalesce(sum(greatest(i.amount - i.paid_amount, 0)), 0)::numeric,
         count(*) FILTER (WHERE i.due_date < (now() AT TIME ZONE 'Asia/Dhaka')::date)::bigint,
         coalesce(sum(greatest(i.amount - i.paid_amount, 0))
           FILTER (WHERE i.due_date < (now() AT TIME ZONE 'Asia/Dhaka')::date), 0)::numeric,
         min(i.due_date)
    FROM public.installments i
    JOIN public.installment_plans p ON p.id = i.plan_id
    JOIN public.customers c ON c.id = p.customer_id
   WHERE i.cancelled = false
     AND i.paid_amount < i.amount
     AND i.branch_id = _branch
   GROUP BY c.id, c.name, c.phone, c.branch_id
   ORDER BY 6 DESC;
$$;

REVOKE ALL ON FUNCTION public.nightly_stock_on_hand(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.nightly_customer_dues(uuid) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.nightly_stock_on_hand(uuid) FROM anon';
    EXECUTE 'REVOKE ALL ON FUNCTION public.nightly_customer_dues(uuid) FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.nightly_stock_on_hand(uuid) FROM authenticated';
    EXECUTE 'REVOKE ALL ON FUNCTION public.nightly_customer_dues(uuid) FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.nightly_stock_on_hand(uuid) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.nightly_customer_dues(uuid) TO service_role';
  END IF;
END $$;

-- ------------------------------------------------------------------- guard
DO $$
BEGIN
  IF to_regclass('public.nightly_reports') IS NULL THEN
    RAISE EXCEPTION '0086 NOT APPLIED: nightly_reports table is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_tables
    WHERE schemaname = 'public' AND tablename = 'nightly_reports' AND rowsecurity
  ) THEN
    RAISE EXCEPTION '0086 NOT APPLIED: nightly_reports RLS is not enabled';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'nightly_reports'
      AND policyname = 'nightly reports select scoped' AND cmd = 'SELECT'
  ) THEN
    RAISE EXCEPTION '0086 NOT APPLIED: nightly_reports select policy is missing';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'nightly_reports'
      AND cmd IN ('INSERT', 'UPDATE', 'DELETE')
  ) THEN
    RAISE EXCEPTION '0086 NOT APPLIED: nightly_reports must have no client write policy';
  END IF;
  IF to_regprocedure('public.can_read_nightly_report(uuid)') IS NULL THEN
    RAISE EXCEPTION '0086 NOT APPLIED: can_read_nightly_report is missing';
  END IF;
  IF has_function_privilege('anon', 'public.can_read_nightly_report(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION '0086 NOT APPLIED: anon must not execute can_read_nightly_report';
  END IF;
  IF (
    SELECT count(*) FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'nightly_reports'
      AND indexname IN ('nightly_reports_branch_unique', 'nightly_reports_combined_unique')
  ) <> 2 THEN
    RAISE EXCEPTION '0086 NOT APPLIED: nightly_reports unique indexes are missing';
  END IF;
  IF to_regprocedure('public.nightly_stock_on_hand(uuid)') IS NULL
     OR to_regprocedure('public.nightly_customer_dues(uuid)') IS NULL THEN
    RAISE EXCEPTION '0086 NOT APPLIED: nightly service-role RPCs are missing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
     AND (has_function_privilege('authenticated', 'public.nightly_stock_on_hand(uuid)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.nightly_customer_dues(uuid)', 'EXECUTE')) THEN
    RAISE EXCEPTION '0086 NOT APPLIED: nightly RPCs must be service-role only';
  END IF;
  IF to_regclass('storage.objects') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'storage' AND tablename = 'objects'
        AND policyname = 'nightly reports read scoped'
    ) THEN
      RAISE EXCEPTION '0086 NOT APPLIED: nightly-reports storage read policy is missing';
    END IF;
  END IF;
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM storage.buckets WHERE id = 'nightly-reports' AND public = false
    ) THEN
      RAISE EXCEPTION '0086 NOT APPLIED: private nightly-reports bucket is missing — create it in Dashboard -> Storage (name nightly-reports, Private), then re-run 0086';
    END IF;
  END IF;
  RAISE NOTICE '0086 guard: nightly_reports + scoped RLS + private bucket/policy present';
END $$;
