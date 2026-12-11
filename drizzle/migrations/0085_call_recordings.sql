-- ============================================================================
-- 0085 — Call recording for 1-to-1 audio calls (Super Admin only).
--
-- TRANSPARENCY (product rule, enforced in the UI): recording is NEVER
-- secret. Both phones show "কল রেকর্ড হচ্ছে" with a red dot for the
-- whole connected call, and the incoming/outgoing screens say calls
-- are recorded (src/components/ChatCallProvider.tsx). Each side
-- records the mixed audio on its own phone (own mic post-mute +
-- remote voice) and uploads after hangup to the private
-- 'call-recordings' bucket at `<call-id>/<user-id>.<ext>` — so a call
-- normally yields TWO recordings (one per side), each row here.
--
-- ACCESS — Super Admin only, everywhere:
--   * call_recordings RLS: SELECT/DELETE only
--     has_role(auth.uid(), 'super_admin'). No INSERT/UPDATE policy or
--     grant: metadata is written ONLY by record_call_recording().
--   * Storage: SELECT/DELETE only super_admin (signed URLs for
--     playback/download are minted under that policy). INSERT/UPDATE
--     only the call's own participant, only at their own
--     `<call-id>/<auth.uid()>.<ext>` path
--     (can_upload_call_recording validates the folder is a real call
--     they were in — a third party cannot plant a file, and nobody
--     can overwrite the other side's recording).
--   * list_call_recordings() / delete_call_recording() RPCs are
--     SECURITY DEFINER and re-check super_admin inside, so the list
--     can join caller/callee names WITHOUT widening chat_calls RLS
--     (which stays "own calls only" for everyone, super admin
--     included).
--
-- record_call_recording() validates: caller was caller/callee of
-- that call, path is exactly `<call-id>/<caller>.<ext>`, mime is an
-- audio type the client produces, size/duration are sane. Upserts on
-- (call_id, recorded_by) so an upload retry never duplicates the row.
--
-- RETENTION: none in v1 — no auto-delete. Super Admin deletes
-- manually from /call-recordings (storage object + row). Storage
-- growth is the operator's to watch; ~32 kbps opus is ~14 MB/hour
-- per side.
--
-- BUCKET CREATION: attempted here in SQL (guarded — local test
-- databases have no storage schema). MANUAL FALLBACK if the bucket
-- is missing after applying (upload then fails and the recorder sees
-- a clear Bangla error toast — never silent loss):
--   Supabase Dashboard -> Storage -> New bucket: name
--   `call-recordings`, Private (public OFF). Nothing else — the
--   policies below are already in this migration. Re-running this
--   migration afterwards is safe (idempotent) and re-asserts
--   private + size/mime limits on an existing bucket.
--
-- IDEMPOTENCY: CREATE TABLE/INDEX IF NOT EXISTS, bucket upsert, DROP
-- POLICY IF EXISTS before CREATE POLICY, CREATE OR REPLACE
-- FUNCTION, guard DO block — a second run is a clean no-op.
-- ============================================================================

-- ------------------------------------------------------------------- table
CREATE TABLE IF NOT EXISTS public.call_recordings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  call_id uuid NOT NULL REFERENCES public.chat_calls (id) ON DELETE CASCADE,
  recorded_by uuid NOT NULL,
  storage_path text NOT NULL,
  mime text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  duration_seconds integer NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (call_id, recorded_by)
);

CREATE INDEX IF NOT EXISTS call_recordings_created_idx
  ON public.call_recordings (created_at DESC);
CREATE INDEX IF NOT EXISTS call_recordings_call_idx
  ON public.call_recordings (call_id);

-- --------------------------------------------------------------------- RLS
ALTER TABLE public.call_recordings ENABLE ROW LEVEL SECURITY;

-- Super Admin reads/deletes; nobody inserts/updates directly (RPC).
GRANT SELECT, DELETE ON public.call_recordings TO authenticated;
REVOKE INSERT, UPDATE ON public.call_recordings FROM authenticated, anon;
REVOKE SELECT, DELETE ON public.call_recordings FROM anon;

DROP POLICY IF EXISTS "call recordings select super admin" ON public.call_recordings;
CREATE POLICY "call recordings select super admin" ON public.call_recordings
  FOR SELECT TO authenticated
  USING (public.has_role((SELECT auth.uid()), 'super_admin'));

DROP POLICY IF EXISTS "call recordings delete super admin" ON public.call_recordings;
CREATE POLICY "call recordings delete super admin" ON public.call_recordings
  FOR DELETE TO authenticated
  USING (public.has_role((SELECT auth.uid()), 'super_admin'));

-- ---------------------------------------------------------------- bucket
-- Private, 60 MB cap (client stops recording at ~50 MB), audio only.
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    EXECUTE $sql$
      INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
      VALUES ('call-recordings', 'call-recordings', false, 62914560,
              ARRAY['audio/webm', 'audio/mp4', 'audio/x-m4a', 'audio/ogg', 'audio/mpeg'])
      ON CONFLICT (id) DO UPDATE
        SET public = false,
            file_size_limit = 62914560,
            allowed_mime_types = ARRAY['audio/webm', 'audio/mp4', 'audio/x-m4a', 'audio/ogg', 'audio/mpeg']
    $sql$;
  END IF;
END $$;

-- ------------------------------------------- upload-path validation helper
-- True when _path is `<call-id>/<auth.uid()>.<ext>` AND the caller
-- really was the caller or callee of that call. SECURITY DEFINER so
-- the storage policy can check chat_calls without recursing into its
-- RLS (0063 hard rule shape). Any malformed path is simply false —
-- never an exception inside a policy.
CREATE OR REPLACE FUNCTION public.can_upload_call_recording(_path text)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_me uuid := (SELECT auth.uid());
  v_call uuid;
  v_file text;
BEGIN
  IF v_me IS NULL OR _path IS NULL THEN RETURN false; END IF;
  BEGIN
    v_call := split_part(_path, '/', 1)::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN false;
  END;
  v_file := split_part(_path, '/', 2);
  -- Exactly two segments, my own file name, an audio extension.
  IF split_part(_path, '/', 3) <> '' THEN RETURN false; END IF;
  IF v_file NOT LIKE v_me::text || '.%' THEN RETURN false; END IF;
  IF lower(v_file) !~ '\.(webm|mp4|m4a|ogg|mp3)$' THEN RETURN false; END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.chat_calls
     WHERE id = v_call
       AND (caller_id = v_me OR callee_id = v_me)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.can_upload_call_recording(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_upload_call_recording(text) TO authenticated;

-- ------------------------------------------------------- storage policies
DO $$
BEGIN
  IF to_regclass('storage.objects') IS NULL THEN
    RAISE NOTICE '0085: storage.objects absent (local test DB) — call-recordings storage policies skipped';
    RETURN;
  END IF;

  EXECUTE 'DROP POLICY IF EXISTS "call recordings upload own call" ON storage.objects';
  EXECUTE $sql$
    CREATE POLICY "call recordings upload own call"
      ON storage.objects FOR INSERT TO authenticated
      WITH CHECK (
        bucket_id = 'call-recordings'
        AND public.can_upload_call_recording(name)
      )
  $sql$;

  -- UPDATE kept for completeness (own-call own-file only). Note the
  -- client does not rely on it: SELECT below is super-admin-only and
  -- RLS UPDATE needs the row visible, so the upload retry inserts
  -- and tolerates "already exists" instead of upserting.
  EXECUTE 'DROP POLICY IF EXISTS "call recordings overwrite own call" ON storage.objects';
  EXECUTE $sql$
    CREATE POLICY "call recordings overwrite own call"
      ON storage.objects FOR UPDATE TO authenticated
      USING (
        bucket_id = 'call-recordings'
        AND public.can_upload_call_recording(name)
      )
      WITH CHECK (
        bucket_id = 'call-recordings'
        AND public.can_upload_call_recording(name)
      )
  $sql$;

  EXECUTE 'DROP POLICY IF EXISTS "call recordings read super admin" ON storage.objects';
  EXECUTE $sql$
    CREATE POLICY "call recordings read super admin"
      ON storage.objects FOR SELECT TO authenticated
      USING (
        bucket_id = 'call-recordings'
        AND public.has_role((SELECT auth.uid()), 'super_admin')
      )
  $sql$;

  EXECUTE 'DROP POLICY IF EXISTS "call recordings delete super admin" ON storage.objects';
  EXECUTE $sql$
    CREATE POLICY "call recordings delete super admin"
      ON storage.objects FOR DELETE TO authenticated
      USING (
        bucket_id = 'call-recordings'
        AND public.has_role((SELECT auth.uid()), 'super_admin')
      )
  $sql$;
END $$;

-- --------------------------------------------------------- metadata write
-- The only write path for call_recordings rows. Validates the caller
-- was in the call and the path is their own; upserts so a retry
-- after a flaky upload updates the same row instead of duplicating.
CREATE OR REPLACE FUNCTION public.record_call_recording(
  _call_id uuid,
  _storage_path text,
  _mime text,
  _size_bytes bigint,
  _duration_seconds integer
)
RETURNS public.call_recordings
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_me uuid := (SELECT auth.uid());
  v_row public.call_recordings;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'Not signed in' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.chat_calls
     WHERE id = _call_id AND (caller_id = v_me OR callee_id = v_me)
  ) THEN
    RAISE EXCEPTION 'This is not your call' USING ERRCODE = '42501';
  END IF;
  IF _storage_path IS NULL
     OR _storage_path NOT LIKE _call_id::text || '/' || v_me::text || '.%'
     OR split_part(_storage_path, '/', 3) <> ''
     OR lower(_storage_path) !~ '\.(webm|mp4|m4a|ogg|mp3)$' THEN
    RAISE EXCEPTION 'Invalid recording path' USING ERRCODE = '22023';
  END IF;
  IF _mime IS NULL OR split_part(lower(_mime), ';', 1) NOT IN
       ('audio/webm', 'audio/mp4', 'audio/x-m4a', 'audio/ogg', 'audio/mpeg') THEN
    RAISE EXCEPTION 'Invalid recording type' USING ERRCODE = '22023';
  END IF;
  IF _size_bytes IS NULL OR _size_bytes <= 0 OR _size_bytes > 62914560 THEN
    RAISE EXCEPTION 'Invalid recording size' USING ERRCODE = '22023';
  END IF;
  IF _duration_seconds IS NULL OR _duration_seconds < 0 OR _duration_seconds > 18000 THEN
    RAISE EXCEPTION 'Invalid recording duration' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.call_recordings
    (call_id, recorded_by, storage_path, mime, size_bytes, duration_seconds)
  VALUES
    (_call_id, v_me, _storage_path, split_part(lower(_mime), ';', 1),
     _size_bytes, _duration_seconds)
  ON CONFLICT (call_id, recorded_by) DO UPDATE
    SET storage_path = EXCLUDED.storage_path,
        mime = EXCLUDED.mime,
        size_bytes = EXCLUDED.size_bytes,
        duration_seconds = EXCLUDED.duration_seconds,
        created_at = now()
  RETURNING * INTO v_row;
  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.record_call_recording(uuid, text, text, bigint, integer)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_call_recording(uuid, text, text, bigint, integer)
  TO authenticated;

-- ------------------------------------------------------------ admin list
-- Super Admin only. Joins the call + profile names server-side so
-- chat_calls / profiles RLS never has to widen for this screen.
-- Newest first; _limit clamped 1..100 (client pages by offset).
CREATE OR REPLACE FUNCTION public.list_call_recordings(
  _limit integer DEFAULT 50,
  _offset integer DEFAULT 0
)
RETURNS TABLE (
  id uuid,
  call_id uuid,
  recorded_by uuid,
  recorded_by_name text,
  caller_id uuid,
  caller_name text,
  callee_id uuid,
  callee_name text,
  call_started_at timestamptz,
  call_answered_at timestamptz,
  call_ended_at timestamptz,
  storage_path text,
  mime text,
  size_bytes bigint,
  duration_seconds integer,
  created_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.has_role((SELECT auth.uid()), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can see call recordings'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT
    r.id,
    r.call_id,
    r.recorded_by,
    COALESCE(NULLIF(pr.full_name, ''), pr.email, 'Unknown'),
    c.caller_id,
    COALESCE(NULLIF(pc.full_name, ''), pc.email, 'Unknown'),
    c.callee_id,
    COALESCE(NULLIF(pe.full_name, ''), pe.email, 'Unknown'),
    c.started_at,
    c.answered_at,
    c.ended_at,
    r.storage_path,
    r.mime,
    r.size_bytes,
    r.duration_seconds,
    r.created_at
  FROM public.call_recordings r
  JOIN public.chat_calls c ON c.id = r.call_id
  LEFT JOIN public.profiles pr ON pr.id = r.recorded_by
  LEFT JOIN public.profiles pc ON pc.id = c.caller_id
  LEFT JOIN public.profiles pe ON pe.id = c.callee_id
  ORDER BY r.created_at DESC, r.id DESC
  LIMIT LEAST(GREATEST(COALESCE(_limit, 50), 1), 100)
  OFFSET GREATEST(COALESCE(_offset, 0), 0);
END;
$$;

REVOKE ALL ON FUNCTION public.list_call_recordings(integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_call_recordings(integer, integer) TO authenticated;

-- ----------------------------------------------------------- admin delete
-- Super Admin only. Deletes the metadata row and returns its storage
-- path; the client removes the storage object FIRST (under the
-- super-admin storage DELETE policy) and only then calls this, so a
-- failed storage delete leaves the row visible for a retry.
CREATE OR REPLACE FUNCTION public.delete_call_recording(_id uuid)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_path text;
BEGIN
  IF NOT public.has_role((SELECT auth.uid()), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can delete call recordings'
      USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.call_recordings WHERE id = _id
  RETURNING storage_path INTO v_path;
  IF v_path IS NULL THEN
    RAISE EXCEPTION 'Recording not found';
  END IF;
  RETURN v_path;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_call_recording(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_call_recording(uuid) TO authenticated;

-- ------------------------------------------------------------------- guard
DO $$
BEGIN
  IF to_regclass('public.call_recordings') IS NULL THEN
    RAISE EXCEPTION '0085 NOT APPLIED: call_recordings table is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_tables
    WHERE schemaname = 'public' AND tablename = 'call_recordings' AND rowsecurity
  ) THEN
    RAISE EXCEPTION '0085 NOT APPLIED: call_recordings RLS is not enabled';
  END IF;
  IF (
    SELECT count(*) FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'call_recordings'
      AND policyname IN (
        'call recordings select super admin',
        'call recordings delete super admin'
      )
  ) <> 2 THEN
    RAISE EXCEPTION '0085 NOT APPLIED: call_recordings super-admin policies are missing';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'call_recordings'
      AND cmd IN ('INSERT', 'UPDATE')
  ) THEN
    RAISE EXCEPTION '0085 NOT APPLIED: call_recordings must have no direct INSERT/UPDATE policy';
  END IF;
  IF to_regprocedure('public.record_call_recording(uuid,text,text,bigint,integer)') IS NULL
     OR to_regprocedure('public.list_call_recordings(integer,integer)') IS NULL
     OR to_regprocedure('public.delete_call_recording(uuid)') IS NULL
     OR to_regprocedure('public.can_upload_call_recording(text)') IS NULL THEN
    RAISE EXCEPTION '0085 NOT APPLIED: call recording RPCs are missing';
  END IF;
  IF has_function_privilege('anon', 'public.record_call_recording(uuid,text,text,bigint,integer)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.list_call_recordings(integer,integer)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.delete_call_recording(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION '0085 NOT APPLIED: anon must not execute call recording RPCs';
  END IF;
  IF to_regclass('storage.objects') IS NOT NULL THEN
    IF (
      SELECT count(*) FROM pg_policies
      WHERE schemaname = 'storage' AND tablename = 'objects'
        AND policyname IN (
          'call recordings upload own call',
          'call recordings overwrite own call',
          'call recordings read super admin',
          'call recordings delete super admin'
        )
    ) <> 4 THEN
      RAISE EXCEPTION '0085 NOT APPLIED: call-recordings storage policies are missing';
    END IF;
  END IF;
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM storage.buckets WHERE id = 'call-recordings' AND public = false
    ) THEN
      RAISE EXCEPTION '0085 NOT APPLIED: private call-recordings bucket is missing — create it in Dashboard -> Storage (name call-recordings, Private), then re-run 0085';
    END IF;
  END IF;
  RAISE NOTICE '0085 guard: call_recordings + super-admin RLS + RPCs + private bucket/policies present';
END $$;
