-- 0059 — add the 'owner' value to the app_role enum (boss/owner account)
--
-- WHY THIS IS ITS OWN FILE: PostgreSQL forbids using a newly added enum
-- value in the same transaction that added it ("unsafe use of new value
-- ... New enum values must be committed before they can be used"). The
-- repo's apply path (scripts/apply-to-db.cjs) runs each file inside one
-- transaction, and the Supabase SQL Editor sends a file as one transaction
-- too — so a file that both adds the value AND redefines a function
-- mentioning 'owner' fails on both paths (verified on a stub DB before
-- this file was written). 0059 therefore adds the value and nothing else;
-- 0060 (a later, committed transaction) redefines the functions that
-- mention it.
--
-- The value is added at the END of the enum, so the existing values keep
-- their order. The add is guarded (re-running the file is a no-op, so a
-- double-paste in the SQL Editor cannot fail). No role is assigned here —
-- the user assigns the owner role in Users after the account signs up
-- (see docs/boss-nightly.md).

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum
    WHERE enumtypid = 'public.app_role'::regtype AND enumlabel = 'owner'
  ) THEN
    ALTER TYPE public.app_role ADD VALUE 'owner';
  END IF;
END $$;

-- Guard: fail loudly if the value did not land.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum
    WHERE enumtypid = 'public.app_role'::regtype AND enumlabel = 'owner'
  ) THEN
    RAISE EXCEPTION '0059 NOT APPLIED: app_role has no ''owner'' value';
  END IF;
  RAISE NOTICE '0059 guard: app_role now includes ''owner''';
END $$;
