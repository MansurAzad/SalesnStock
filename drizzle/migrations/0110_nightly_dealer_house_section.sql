-- 0110 — Nightly Dealer House section (retailer due / supplier
-- payable / SR commission+target / policy receivable).
--
-- The section itself is computed server-side from existing ledgers
-- (src/lib/nightly-dealer.ts) — no new table, no RPC, no money
-- movement. This migration only:
--   1. allows the two new file kinds (dealer-house branch dealer
--      image = SAFE variant without policy; combined dealer image =
--      FULL variant with policy), and
--   2. makes nightly file read access kind/branch aware so each
--      audience receives exactly its variant, following existing
--      permissions:
--        super_admin / owner / dealer_admin — everything (owner and
--          dealer_admin are HQ-read / HQ-write + cost + policy
--          admin; combined files carry the FULL dealer section);
--        dealer_manager — dealer house branch files only (SAFE
--          section; the policy centre excludes dealer_manager, so
--          policy figures must never reach them);
--        branch_manager — own pinned branch only, unchanged (a
--          brand-shop manager's files contain no dealer section; a
--          dealer-house manager sees the SAFE section).
--      Previously only super_admin (all) and pinned
--      branch_manager/dealer_admin (own branch) could read nightly
--      files; owner/dealer_manager could not open them at all.
--
-- Additive only; brand-shop Accounts / Daily Cash untouched.
-- Coordinator may renumber: if renumbered, update the journal entry
-- and BACKUP_SCHEMA_VERSION with it.

-- ------------------------------------------------------------ kinds
-- The 0086 kind CHECK is unnamed inline, so Postgres named it
-- nightly_reports_kind_check. Drop by lookup, not by assumed name,
-- so a renamed constraint cannot silently keep rejecting the kinds.
DO $$
DECLARE
  v_con text;
BEGIN
  SELECT conname INTO v_con
    FROM pg_constraint
   WHERE conrelid = 'public.nightly_reports'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%combined_image_due%';
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.nightly_reports DROP CONSTRAINT %I', v_con);
  END IF;
END $$;

ALTER TABLE public.nightly_reports
  ADD CONSTRAINT nightly_reports_kind_check CHECK (kind IN (
    'pdf', 'image_sales', 'image_stock', 'image_expense', 'image_due',
    'image_dealer',
    'combined_pdf', 'combined_image_summary', 'combined_image_sales',
    'combined_image_stock', 'combined_image_expense', 'combined_image_due',
    'combined_image_dealer',
    'monthly_pdf', 'combined_monthly_pdf'
  ));

-- ------------------------------------------------------- read access
-- SECURITY DEFINER so policies can check profiles/user_roles/branches
-- without recursing into their RLS (same shape as 0086).
CREATE OR REPLACE FUNCTION public.can_read_nightly_report(_branch uuid, _kind text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT
    -- Full audience: combined files (FULL dealer section) + all branches.
    public.has_role((SELECT auth.uid()), 'super_admin')
    OR public.has_role((SELECT auth.uid()), 'owner')
    OR public.has_role((SELECT auth.uid()), 'dealer_admin')
    OR (
      _branch IS NOT NULL
      AND (
        -- Dealer manager: dealer house branch files only (SAFE).
        (
          public.has_role((SELECT auth.uid()), 'dealer_manager')
          AND EXISTS (
            SELECT 1 FROM public.branches b
             WHERE b.id = _branch AND b.is_dealer_house
          )
        )
        -- Branch manager: own pinned branch only (unchanged).
        OR (
          public.has_role((SELECT auth.uid()), 'branch_manager')
          AND EXISTS (
            SELECT 1 FROM public.profiles p
             WHERE p.id = (SELECT auth.uid())
               AND p.branch_id = _branch
          )
        )
      )
    );
$$;

REVOKE ALL ON FUNCTION public.can_read_nightly_report(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_read_nightly_report(uuid, text) TO authenticated;

DROP POLICY IF EXISTS "nightly reports select scoped" ON public.nightly_reports;
CREATE POLICY "nightly reports select scoped" ON public.nightly_reports
  FOR SELECT TO authenticated
  USING (public.can_read_nightly_report(branch_id, kind));

DO $$
BEGIN
  IF to_regclass('storage.objects') IS NULL THEN
    RAISE NOTICE '0110: storage.objects absent (local test DB) — nightly-reports storage policy skipped';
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
             AND public.can_read_nightly_report(r.branch_id, r.kind)
        )
      )
  $sql$;
END $$;

-- The 0086 one-argument helper is superseded; drop it so no policy
-- or caller can fall back to the old, narrower rule by accident.
DROP FUNCTION IF EXISTS public.can_read_nightly_report(uuid);
