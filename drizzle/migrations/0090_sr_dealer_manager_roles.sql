-- 0090 — add 'sr' and 'dealer_manager' values to the app_role enum
-- (Dealer House 360, Phase 0+1; user decisions 2026-12-13)
--
-- WHY THIS IS ITS OWN FILE: PostgreSQL forbids using a newly added enum
-- value in the same transaction that added it (see 0059). 0091/0092
-- (later, committed transactions) define the functions and policies
-- that mention 'sr' / 'dealer_manager'.
--
-- 'sr'             — Sales Representative of the dealer house. Own
--                    login; sees only retailers assigned to them, and
--                    only their own brand-scoped account with each
--                    retailer (never another SR's).
-- 'dealer_manager' — Dealer House manager. Approves retailers and
--                    credit terms alongside dealer_admin/super_admin,
--                    collects dues, reads house-wide; NOT can_write_hq
--                    (no branch/product administration).
--
-- Guarded adds: re-running is a no-op. No role is assigned here.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum
    WHERE enumtypid = 'public.app_role'::regtype AND enumlabel = 'sr'
  ) THEN
    ALTER TYPE public.app_role ADD VALUE 'sr';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum
    WHERE enumtypid = 'public.app_role'::regtype AND enumlabel = 'dealer_manager'
  ) THEN
    ALTER TYPE public.app_role ADD VALUE 'dealer_manager';
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum
    WHERE enumtypid = 'public.app_role'::regtype AND enumlabel = 'sr'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_enum
    WHERE enumtypid = 'public.app_role'::regtype AND enumlabel = 'dealer_manager'
  ) THEN
    RAISE EXCEPTION '0090 NOT APPLIED: app_role lacks sr/dealer_manager';
  END IF;
  RAISE NOTICE '0090 guard: app_role now includes sr and dealer_manager';
END $$;
