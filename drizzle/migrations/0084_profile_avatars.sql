-- ============================================================================
-- 0084 — Profile pictures for staff (chat + call screens).
--
-- profiles.avatar_url holds the STORAGE PATH of the person's photo in
-- the private 'avatars' bucket (never a URL), or NULL for the
-- initials circle. Paths are `<user-id>/avatar/<random>.jpg` — the
-- client resizes to max 512px JPEG before upload (src/lib/avatar.ts),
-- so a photo is tens of KB, not a multi-MB camera original.
--
-- WHY PRIVATE BUCKET + SIGNED URLS (not public read): consistent with
-- chat-media / chat-voice (0066) — staff photos are shown to
-- colleagues inside the app, not to anyone on the internet who guesses
-- a path. The SELECT policy below lets any signed-in staff member read
-- avatars (they are displayed next to names in chat), and the client
-- mints 1-hour signed URLs, cached like group avatars.
--
-- WHO MAY CHANGE A PHOTO — only its owner, enforced three ways:
--   1. Storage INSERT/UPDATE/DELETE policies: only inside your own
--      `<auth.uid()>/...` folder ((storage.foldername(name))[1]).
--   2. set_my_avatar(path) RPC (SECURITY DEFINER): updates ONLY the
--      caller's profiles row and validates the path is inside the
--      caller's own avatar folder. The client uses this, never a
--      direct profiles UPDATE for the photo.
--   3. A BEFORE UPDATE trigger: the general profiles UPDATE policy
--      ("update own name", 0000) also lets HQ update other people's
--      rows (branch assignment etc.). Without the trigger an HQ user
--      could point someone else's avatar_url at an arbitrary path via
--      the API. The trigger rejects any avatar_url change where the
--      signed-in caller is not the row owner. auth.uid() IS NULL
--      (SQL editor / service role / backup restore) stays allowed —
--      those are operator paths, not staff API calls.
--
-- BUCKET CREATION: attempted here in SQL (guarded — local test
-- databases have no storage schema; the policies below are likewise
-- guarded so a bare-Postgres apply still succeeds). On live Supabase
-- the SQL editor runs as postgres and can insert into
-- storage.buckets. MANUAL FALLBACK if the bucket is missing after
-- applying (photo upload then fails with a clear Bangla error, no
-- half-saved state):
--   Supabase Dashboard -> Storage -> New bucket: name `avatars`,
--   Private (public OFF). Nothing else — the policies below are
--   already in this migration. Re-running this migration after
--   creating the bucket by hand is safe (idempotent) and also
--   re-asserts private + size/mime limits on an existing bucket.
--
-- IDEMPOTENCY: ADD COLUMN IF NOT EXISTS, bucket upsert, DROP POLICY
-- IF EXISTS before CREATE POLICY, CREATE OR REPLACE FUNCTION,
-- DROP TRIGGER IF EXISTS before CREATE TRIGGER, guard DO block — a
-- second run is a clean no-op.
-- ============================================================================

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS avatar_url text;

-- ---------------------------------------------------------------- bucket
-- Private, 2 MB cap (client sends ~50 KB), images only. ON CONFLICT
-- re-asserts privacy/limits if the bucket was created by hand first.
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    EXECUTE $sql$
      INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
      VALUES ('avatars', 'avatars', false, 2097152,
              ARRAY['image/jpeg', 'image/png', 'image/webp'])
      ON CONFLICT (id) DO UPDATE
        SET public = false,
            file_size_limit = 2097152,
            allowed_mime_types = ARRAY['image/jpeg', 'image/png', 'image/webp']
    $sql$;
  END IF;
END $$;

-- ------------------------------------------------------- storage policies
-- Read: any signed-in staff member (photos sit next to names in chat).
-- Write: only your own folder. Guarded for bare-Postgres test DBs
-- without a storage schema (live Supabase always has one); the stub
-- in the verify script provides storage.objects + foldername().
DO $$
BEGIN
  IF to_regclass('storage.objects') IS NULL THEN
    RAISE NOTICE '0084: storage.objects absent (local test DB) — avatar storage policies skipped';
    RETURN;
  END IF;

  EXECUTE 'DROP POLICY IF EXISTS "avatars read for staff" ON storage.objects';
  EXECUTE $sql$
    CREATE POLICY "avatars read for staff"
      ON storage.objects FOR SELECT TO authenticated
      USING (bucket_id = 'avatars')
  $sql$;

  EXECUTE 'DROP POLICY IF EXISTS "avatars insert own folder" ON storage.objects';
  EXECUTE $sql$
    CREATE POLICY "avatars insert own folder"
      ON storage.objects FOR INSERT TO authenticated
      WITH CHECK (
        bucket_id = 'avatars'
        AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
      )
  $sql$;

  EXECUTE 'DROP POLICY IF EXISTS "avatars update own folder" ON storage.objects';
  EXECUTE $sql$
    CREATE POLICY "avatars update own folder"
      ON storage.objects FOR UPDATE TO authenticated
      USING (
        bucket_id = 'avatars'
        AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
      )
      WITH CHECK (
        bucket_id = 'avatars'
        AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
      )
  $sql$;

  EXECUTE 'DROP POLICY IF EXISTS "avatars delete own folder" ON storage.objects';
  EXECUTE $sql$
    CREATE POLICY "avatars delete own folder"
      ON storage.objects FOR DELETE TO authenticated
      USING (
        bucket_id = 'avatars'
        AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
      )
  $sql$;
END $$;

-- ------------------------------------------------------------- own-photo RPC
-- Set (or clear, with NULL) MY profile photo. Returns the previous
-- path so the client can delete the old file after a change/remove.
-- The path must live in my own avatar folder with an image extension
-- — nobody can point their profile at someone else's file, and (with
-- the trigger below) nobody can change another person's photo at all.
CREATE OR REPLACE FUNCTION public.set_my_avatar(_path text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_me uuid := (SELECT auth.uid());
  v_old text;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'Not signed in' USING ERRCODE = '42501';
  END IF;
  IF _path IS NOT NULL THEN
    IF _path NOT LIKE v_me::text || '/avatar/%'
       OR _path LIKE '%..%'
       OR length(_path) > 200
       OR lower(_path) !~ '\.(jpg|jpeg|png|webp)$' THEN
      RAISE EXCEPTION 'Invalid avatar path' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT avatar_url INTO v_old FROM public.profiles WHERE id = v_me FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Profile not found';
  END IF;

  UPDATE public.profiles SET avatar_url = _path WHERE id = v_me;
  RETURN v_old;
END;
$$;

REVOKE ALL ON FUNCTION public.set_my_avatar(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_my_avatar(text) TO authenticated;

-- ------------------------------------------- nobody edits another's photo
-- See header point 3. Fires only when avatar_url actually changes.
CREATE OR REPLACE FUNCTION public.guard_profile_avatar_owner()
RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF (SELECT auth.uid()) IS NOT NULL AND (SELECT auth.uid()) <> OLD.id THEN
    RAISE EXCEPTION 'Only the owner can change their profile photo'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_profile_avatar_owner() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS profiles_avatar_owner_guard ON public.profiles;
CREATE TRIGGER profiles_avatar_owner_guard
  BEFORE UPDATE OF avatar_url ON public.profiles
  FOR EACH ROW
  WHEN (OLD.avatar_url IS DISTINCT FROM NEW.avatar_url)
  EXECUTE FUNCTION public.guard_profile_avatar_owner();

-- ------------------------------------------------------------------- guard
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'profiles'
      AND column_name = 'avatar_url'
  ) THEN
    RAISE EXCEPTION '0084 NOT APPLIED: profiles.avatar_url is missing';
  END IF;
  IF to_regprocedure('public.set_my_avatar(text)') IS NULL THEN
    RAISE EXCEPTION '0084 NOT APPLIED: set_my_avatar is missing';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.set_my_avatar(text)', 'EXECUTE') THEN
    RAISE EXCEPTION '0084 NOT APPLIED: authenticated cannot execute set_my_avatar';
  END IF;
  IF has_function_privilege('anon', 'public.set_my_avatar(text)', 'EXECUTE') THEN
    RAISE EXCEPTION '0084 NOT APPLIED: anon must not execute set_my_avatar';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.profiles'::regclass
      AND tgname = 'profiles_avatar_owner_guard'
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION '0084 NOT APPLIED: avatar owner guard trigger is missing';
  END IF;
  -- Storage checks only where the storage schema exists (live
  -- Supabase / verify stub); a bare local DB skips them by design.
  IF to_regclass('storage.objects') IS NOT NULL THEN
    IF (
      SELECT count(*) FROM pg_policies
      WHERE schemaname = 'storage' AND tablename = 'objects'
        AND policyname IN (
          'avatars read for staff',
          'avatars insert own folder',
          'avatars update own folder',
          'avatars delete own folder'
        )
    ) <> 4 THEN
      RAISE EXCEPTION '0084 NOT APPLIED: avatars storage policies are missing';
    END IF;
  END IF;
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM storage.buckets WHERE id = 'avatars' AND public = false
    ) THEN
      RAISE EXCEPTION '0084 NOT APPLIED: private avatars bucket is missing — create it in Dashboard -> Storage (name avatars, Private), then re-run 0084';
    END IF;
  END IF;
  RAISE NOTICE '0084 guard: profiles.avatar_url + set_my_avatar + owner trigger + avatars bucket/policies present';
END $$;
