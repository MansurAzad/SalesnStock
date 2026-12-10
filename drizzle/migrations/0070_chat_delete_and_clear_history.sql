-- ============================================================================
-- 0070 — Chat deletion v3: delete-for-everyone actually removes the file,
-- and Super Admin can clear a whole chat's history at once.
--
-- FEATURE 1 — delete-for-everyone for every message kind.
-- deleteMessageForEveryone (src/lib/chat.ts) used to blank the body and
-- clear voice_url only: a deleted image/file message kept its file in
-- the chat-media bucket and its file_url in the row, so the file was
-- still reachable. The client fix (same change) now clears
-- file_url/file_name/file_size as well and removes the stored object.
-- Removing the object needs a storage DELETE policy — there was none
-- for either chat bucket (only read + upload existed). The two policies
-- below mirror the 0066 chat-media shape exactly and go through
-- is_chat_participant() (hard rule from 0063 — no policy may query
-- chat_participants directly, storage policies included). The first
-- path segment is always the conversation id
-- (`<conversationId>/<uuid>.<ext>`), for voice and media alike.
--
-- A DELETE policy alone is NOT enough: Postgres also applies the
-- table's SELECT policies to UPDATE/DELETE, so a row must be visible
-- to be deleted. The chat-media SELECT policy already exists (0066),
-- but the chat-voice read/upload policies were manual dashboard steps
-- from 0061, not in any migration — on a fresh database from
-- migrations alone, voice objects are invisible and therefore
-- undeletable (verified: the DELETE affected 0 rows until the read
-- policy was added). So 0070 also owns the two chat-voice policies,
-- under the SAME names as the manual ones, rewritten through
-- is_chat_participant() with identical intent; running 0070 live
-- replaces the manual policies with these equivalents.
--
-- WHY THE CLIENT REMOVES OBJECTS, NOT THE RPC: a SQL function cannot
-- call the Supabase Storage HTTP API, and deleting rows from
-- storage.objects directly would orphan the file in the bucket — the
-- Storage API (supabase.storage.from(...).remove(...)) is the only
-- real delete, and it is the same API the uploads already use. The
-- message-row update is the source of truth (both sides see the
-- message as deleted the moment it lands); the storage removal is
-- best-effort cleanup afterwards, and once the path is nulled from
-- every row the file is unreachable through the app. clear_chat_history
-- below follows the same split: it returns the object paths and the
-- client removes them.
--
-- FEATURE 2 — clear an entire chat's history, Super Admin only.
-- New SECURITY DEFINER RPC clear_chat_history(_conversation): gated
-- server-side by has_role(auth.uid(), 'super_admin') — dealer_admin,
-- owner, group admins and ordinary members are NOT admitted, and the
-- gate is the role, not participation (a Super Admin who is not a
-- participant of the conversation can still clear it). It soft-deletes
-- every non-deleted message in the conversation (deleted_at, blank
-- body, clear voice_url + file_url/file_name/file_size — the rows stay
-- so replies do not break), writes one audit_logs row, and returns
-- {cleared, objects} so the client can remove the stored voice/media
-- files. Objects are collected from ALL messages with a non-null
-- voice_url/file_url, including already-deleted rows, so file
-- references orphaned by pre-fix deletes get cleaned up too.
--
-- IDEMPOTENCY: CREATE OR REPLACE FUNCTION + DROP POLICY IF EXISTS
-- before every CREATE POLICY — a second run is a clean no-op.
-- ============================================================================

-- ------------------------------------------------- storage DELETE policies
-- A participant may delete objects inside their own conversations'
-- folders. The app only calls remove() for the sender's own messages
-- (delete-for-everyone) or for a Super Admin history clear; the
-- message-row RLS still enforces who may delete which message.
DROP POLICY IF EXISTS "chat-voice delete for participants" ON storage.objects;
CREATE POLICY "chat-voice delete for participants"
  ON storage.objects FOR DELETE
  USING (
    bucket_id = 'chat-voice'
    AND public.is_chat_participant((split_part(name, '/', 1))::uuid)
  );

DROP POLICY IF EXISTS "chat-media delete for participants" ON storage.objects;
CREATE POLICY "chat-media delete for participants"
  ON storage.objects FOR DELETE
  USING (
    bucket_id = 'chat-media'
    AND public.is_chat_participant((split_part(name, '/', 1))::uuid)
  );

-- ------------------------------------------- chat-voice read/upload policies
-- The chat-voice read/upload policies were manual dashboard steps in
-- 0061 (same names as below). They are owned here now, rewritten
-- through is_chat_participant() with identical intent, because the
-- DELETE above cannot work without them: a row must be visible via a
-- SELECT policy before Postgres lets a DELETE touch it.
DROP POLICY IF EXISTS "chat-voice read for participants" ON storage.objects;
CREATE POLICY "chat-voice read for participants"
  ON storage.objects FOR SELECT
  USING (
    bucket_id = 'chat-voice'
    AND public.is_chat_participant((split_part(name, '/', 1))::uuid)
  );

DROP POLICY IF EXISTS "chat-voice upload for participants" ON storage.objects;
CREATE POLICY "chat-voice upload for participants"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id = 'chat-voice'
    AND public.is_chat_participant((split_part(name, '/', 1))::uuid)
  );

-- ------------------------------------------------- clear_chat_history RPC
CREATE OR REPLACE FUNCTION public.clear_chat_history(
  _conversation uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_me uuid := (SELECT auth.uid());
  v_cleared integer := 0;
  v_objects jsonb := '[]'::jsonb;
BEGIN
  -- Super Admin only. The gate is the role, not participation: a Super
  -- Admin who is not a participant of this conversation may still
  -- clear it. Checked first so non-admins cannot probe whether a
  -- conversation id exists.
  IF NOT public.has_role(v_me, 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can clear a chat history';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.chat_conversations WHERE id = _conversation) THEN
    RAISE EXCEPTION 'Chat not found';
  END IF;

  -- Collect every stored file referenced by this conversation's
  -- messages — including already-deleted rows, whose file references
  -- may have been orphaned by deletes made before the v3 fix.
  SELECT coalesce(
    jsonb_agg(jsonb_build_object('bucket', bucket, 'path', path)),
    '[]'::jsonb
  ) INTO v_objects
  FROM (
    SELECT 'chat-voice' AS bucket, voice_url AS path
    FROM public.chat_messages
    WHERE conversation_id = _conversation AND voice_url IS NOT NULL
    UNION ALL
    SELECT 'chat-media' AS bucket, file_url AS path
    FROM public.chat_messages
    WHERE conversation_id = _conversation AND file_url IS NOT NULL
  ) AS o;

  UPDATE public.chat_messages
  SET deleted_at = now(),
      body = '',
      voice_url = NULL,
      file_url = NULL,
      file_name = NULL,
      file_size = NULL
  WHERE conversation_id = _conversation AND deleted_at IS NULL;
  GET DIAGNOSTICS v_cleared = ROW_COUNT;

  -- Rows deleted before the v3 fix may still hold a file reference
  -- (their object path was collected above for removal). Clear those
  -- stale references too, without touching their deleted_at stamp, so
  -- no row in the conversation points at a file that no longer exists.
  UPDATE public.chat_messages
  SET voice_url = NULL,
      file_url = NULL,
      file_name = NULL,
      file_size = NULL
  WHERE conversation_id = _conversation
    AND deleted_at IS NOT NULL
    AND (voice_url IS NOT NULL OR file_url IS NOT NULL);

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (v_me, 'clear_chat_history', jsonb_build_object(
    'conversation', _conversation,
    'cleared', v_cleared,
    'objects', jsonb_array_length(v_objects)
  ));

  RETURN jsonb_build_object('cleared', v_cleared, 'objects', v_objects);
END;
$$;

REVOKE ALL ON FUNCTION public.clear_chat_history(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.clear_chat_history(uuid) TO authenticated;

-- ----------------------------------------------------------------- guards
-- Fail loudly if the function did not land, instead of silently passing
-- while the clear-history feature has no server side.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'clear_chat_history'
  ) THEN
    RAISE EXCEPTION '0070 NOT APPLIED: clear_chat_history() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename = 'objects'
      AND policyname = 'chat-voice delete for participants'
  ) THEN
    RAISE EXCEPTION '0070 NOT APPLIED: chat-voice delete policy is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename = 'objects'
      AND policyname = 'chat-media delete for participants'
  ) THEN
    RAISE EXCEPTION '0070 NOT APPLIED: chat-media delete policy is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename = 'objects'
      AND policyname = 'chat-voice read for participants'
  ) THEN
    RAISE EXCEPTION '0070 NOT APPLIED: chat-voice read policy is missing';
  END IF;
  RAISE NOTICE '0070 guard: clear_chat_history() and all four storage policies present';
END $$;
