-- 0100 — admin-backups bucket explicit size limit
-- (nightly auto-backup failure from 2026-12-20: "auto-backup store:
-- The object exceeded the maximum allowed size").
--
-- Root cause: migration 0089 created the private admin-backups
-- bucket with no file_size_limit, so the Supabase project-global
-- upload cap applies (50MB on the current plan). The complete
-- backup zip embeds every storage object (nightly-reports alone
-- ~55MB by 2026-12-23) and crossed 50MB after the last successful
-- store on 2026-12-17 (31.0MB), so every nightly store since
-- 2026-12-20 failed at upload.
--
-- The code fix in the same PR stores the auto-backup zip in
-- <=40MB .partNNN-of-NNN objects (the naming restore already
-- accepts), which works under today's global cap and keeps working
-- as data grows. This migration additionally gives the bucket an
-- explicit 1GB limit (matching the app's RESTORE_MAX_ZIP_BYTES) so
-- the bucket itself never becomes the blocker if the project-global
-- cap is raised later (plan upgrade / dashboard setting). Note the
-- effective limit is still min(bucket, project-global): until the
-- global cap is raised, single objects over it are refused, which
-- is exactly why the stored backup is part-split in code.
--
-- Additive only: no table/column/policy/function changes, backup
-- format and schemaVersion unchanged (still 98), Accounts untouched.
-- Idempotent: safe to run twice; a no-op where storage schema is
-- absent (fresh local database).

DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    EXECUTE $sql$
      INSERT INTO storage.buckets (id, name, public, file_size_limit)
      VALUES ('admin-backups', 'admin-backups', false, 1073741824)
      ON CONFLICT (id) DO UPDATE
        SET public = false,
            file_size_limit = 1073741824
    $sql$;
  END IF;
END $$;

-- Guard: fail the apply unless the bucket is private with the limit.
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM storage.buckets
      WHERE id = 'admin-backups'
        AND public = false
        AND file_size_limit = 1073741824
    ) THEN
      RAISE EXCEPTION '0100 NOT APPLIED: admin-backups bucket limit missing';
    END IF;
  END IF;
END $$;
