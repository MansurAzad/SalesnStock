-- ============================================================================
-- 0066 — Image/file messages for the chat messenger (v2 feature 6).
--
-- chat_messages.kind grows from ('text','voice') to
-- ('text','voice','image','file'). Media rows store the storage path
-- in file_url plus the original name and byte size; body stays ''.
-- Voice rows are untouched (voice_url / voice_seconds).
--
-- STORAGE: the 'chat-media' bucket is NOT created here — same as
-- 'chat-voice' in 0061, there is no precedent for storage SQL in
-- this repo. It is a documented Supabase Dashboard step (see the
-- footer). The two storage policies below ARE in this migration:
-- unlike 0061 they go through is_chat_participant() (hard rule from
-- 0063 — no policy may query chat_participants directly, storage
-- policies included). Files live at `<conversationId>/<uuid>.<ext>`
-- (group avatars at `<conversationId>/avatar/<uuid>.<ext>`), so the
-- first path segment is always the conversation id.
--
-- DASHBOARD STEP (media storage — run once, after this migration):
--   1. Supabase Dashboard -> Storage -> New bucket: name `chat-media`,
--      Private (public OFF).
--   2. Nothing else — the two policies below are already in this
--      migration. Until the bucket exists, media upload fails with a
--      clear error (see uploadMedia in src/lib/chat.ts) and no
--      message row is inserted.
--
-- IDEMPOTENCY: the old kind CHECK is dropped by looked-up name (its
-- auto-generated name is chat_messages_kind_check, but the DO block
-- finds whatever CHECK mentions kind, so a re-apply or a renamed
-- constraint does not error); ADD COLUMN IF NOT EXISTS; DROP POLICY
-- IF EXISTS before every CREATE POLICY — a second run is a clean
-- no-op.
-- ============================================================================

-- Extend the kind CHECK to image/file. The constraint was created
-- inline in 0061, so its name is auto-generated; look it up instead
-- of assuming it.
DO $$
DECLARE
  v_con text;
BEGIN
  SELECT conname INTO v_con
  FROM pg_constraint
  WHERE conrelid = 'public.chat_messages'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%kind%';
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.chat_messages DROP CONSTRAINT %I', v_con);
  END IF;
END $$;

ALTER TABLE public.chat_messages
  ADD CONSTRAINT chat_messages_kind_check
  CHECK (kind IN ('text', 'voice', 'image', 'file'));

ALTER TABLE public.chat_messages ADD COLUMN IF NOT EXISTS file_url text;
ALTER TABLE public.chat_messages ADD COLUMN IF NOT EXISTS file_name text;
ALTER TABLE public.chat_messages ADD COLUMN IF NOT EXISTS file_size integer;

-- ------------------------------------------------- chat-media policies
-- Only participants of the conversation in the first path segment may
-- read or upload. The bucket itself is created in the Dashboard (see
-- above); these policies are harmless until it exists.
DROP POLICY IF EXISTS "chat-media read for participants" ON storage.objects;
CREATE POLICY "chat-media read for participants"
  ON storage.objects FOR SELECT
  USING (
    bucket_id = 'chat-media'
    AND public.is_chat_participant((split_part(name, '/', 1))::uuid)
  );

DROP POLICY IF EXISTS "chat-media upload for participants" ON storage.objects;
CREATE POLICY "chat-media upload for participants"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id = 'chat-media'
    AND public.is_chat_participant((split_part(name, '/', 1))::uuid)
  );
