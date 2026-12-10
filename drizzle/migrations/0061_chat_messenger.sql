-- 0061 — in-app chat messenger (WhatsApp-like): direct + group chats,
-- text + voice messages. No money, stock, sales or transfer table is
-- touched here, and no SECURITY DEFINER function is added: every write
-- goes through RLS on the three chat tables below.
--
-- TABLES
--   chat_conversations — one row per direct or group chat. A direct chat
--     is identified by direct_key (the two user ids sorted and joined
--     with ':' — see directKey() in src/lib/chat.ts); the partial unique
--     index below guarantees at most one direct chat per pair.
--   chat_participants — who is in a chat; last_read_at drives the unread
--     count, muted silences it. The caller updates only their own row.
--   chat_messages — text or voice rows. Message deletes are soft only
--     (deleted_at + blanked body); there is no DELETE policy on
--     chat_messages or chat_conversations. (chat_participants DOES have
--     one DELETE policy: leaving a chat, or a group admin removing
--     someone — see below.)
--
-- REALTIME: chat_messages + chat_conversations are added to the
-- supabase_realtime publication so src/lib/realtime-chat.ts receives
-- postgres_changes events (RLS still applies — a user only receives
-- rows they may read).
--
-- VOICE STORAGE: the 'chat-voice' bucket is NOT created here — there is
-- no precedent for storage SQL in this repo. It is a documented
-- Supabase Dashboard step; until it exists, voice upload fails with a
-- clear error (see sendVoiceMessage in src/lib/chat.ts) and no message
-- row is inserted.
--
-- IDEMPOTENCY: CREATE TABLE / INDEX IF NOT EXISTS, DROP POLICY IF
-- EXISTS before every CREATE POLICY, DROP TRIGGER IF EXISTS + CREATE OR
-- REPLACE FUNCTION for the trigger, and a guarded publication add, so a
-- second run of this file is a no-op instead of an error.
--
-- DASHBOARD STEP (voice storage — run once, after this migration):
--   1. Supabase Dashboard -> Storage -> New bucket: name `chat-voice`,
--      Private (public OFF).
--   2. SQL Editor -> run the two storage policies below. Voice files are
--      stored at `<conversationId>/<uuid>.webm`, so the first path
--      segment is the conversation id; only its participants may read
--      or upload.
--   create policy "chat-voice read for participants"
--     on storage.objects for select using (
--       bucket_id = 'chat-voice' and exists (
--         select 1 from public.chat_participants p
--         where p.conversation_id = (split_part(name, '/', 1))::uuid
--           and p.user_id = auth.uid()));
--   create policy "chat-voice upload for participants"
--     on storage.objects for insert with check (
--       bucket_id = 'chat-voice' and exists (
--         select 1 from public.chat_participants p
--         where p.conversation_id = (split_part(name, '/', 1))::uuid
--           and p.user_id = auth.uid()));
--   Until the bucket exists, voice upload fails with a clear error and
--   no message row is inserted (see sendVoiceMessage in src/lib/chat.ts).

-- ---------------------------------------------------------------- tables
CREATE TABLE IF NOT EXISTS public.chat_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('direct', 'group')),
  title text,
  direct_key text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_message_at timestamptz
);

CREATE TABLE IF NOT EXISTS public.chat_participants (
  conversation_id uuid NOT NULL REFERENCES public.chat_conversations (id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  last_read_at timestamptz,
  muted boolean NOT NULL DEFAULT false,
  PRIMARY KEY (conversation_id, user_id)
);

CREATE TABLE IF NOT EXISTS public.chat_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES public.chat_conversations (id) ON DELETE CASCADE,
  sender_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('text', 'voice')),
  body text NOT NULL DEFAULT '',
  voice_url text,
  voice_seconds integer,
  reply_to uuid REFERENCES public.chat_messages (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  edited_at timestamptz,
  deleted_at timestamptz
);

-- ---------------------------------------------------------------- indexes
CREATE INDEX IF NOT EXISTS chat_messages_conversation_created_idx
  ON public.chat_messages (conversation_id, created_at);
CREATE INDEX IF NOT EXISTS chat_participants_user_idx
  ON public.chat_participants (user_id);
-- At most one direct chat per pair of users.
CREATE UNIQUE INDEX IF NOT EXISTS chat_conversations_direct_key_unique
  ON public.chat_conversations (direct_key)
  WHERE kind = 'direct' AND direct_key IS NOT NULL;

-- ------------------------------------------------- last-message trigger
-- On every new message, stamp the parent conversation with the message's
-- own created_at (not now(), so a replayed/backfilled message keeps the
-- conversation order honest). Every column reference is qualified with
-- the table name or NEW — there are no bare column names that could
-- resolve ambiguously against the trigger row.
CREATE OR REPLACE FUNCTION public.chat_touch_conversation_on_message()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE public.chat_conversations
     SET last_message_at = NEW.created_at,
         updated_at = NEW.created_at
   WHERE public.chat_conversations.id = NEW.conversation_id;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS chat_messages_touch_conversation ON public.chat_messages;
CREATE TRIGGER chat_messages_touch_conversation
  AFTER INSERT ON public.chat_messages
  FOR EACH ROW EXECUTE FUNCTION public.chat_touch_conversation_on_message();

-- ------------------------------------------------------------------- RLS
ALTER TABLE public.chat_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_messages ENABLE ROW LEVEL SECURITY;

-- Conversations: readable only by participants; created only by the
-- caller as created_by; renamed only by a group admin (the app only
-- ever updates title).
DROP POLICY IF EXISTS "chat conversations select" ON public.chat_conversations;
CREATE POLICY "chat conversations select" ON public.chat_conversations
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.chat_participants AS cp
      WHERE cp.conversation_id = public.chat_conversations.id
        AND cp.user_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS "chat conversations insert" ON public.chat_conversations;
CREATE POLICY "chat conversations insert" ON public.chat_conversations
  FOR INSERT TO authenticated
  WITH CHECK (created_by = (SELECT auth.uid()));

DROP POLICY IF EXISTS "chat conversations update" ON public.chat_conversations;
CREATE POLICY "chat conversations update" ON public.chat_conversations
  FOR UPDATE TO authenticated
  USING (
    kind = 'group'
    AND EXISTS (
      SELECT 1 FROM public.chat_participants AS cp
      WHERE cp.conversation_id = public.chat_conversations.id
        AND cp.user_id = (SELECT auth.uid())
        AND cp.role = 'admin'
    )
  )
  WITH CHECK (
    kind = 'group'
    AND EXISTS (
      SELECT 1 FROM public.chat_participants AS cp
      WHERE cp.conversation_id = public.chat_conversations.id
        AND cp.user_id = (SELECT auth.uid())
        AND cp.role = 'admin'
    )
  );

-- Participants: visible only to participants of that conversation;
-- added by the conversation creator or a group admin; each user updates
-- only their own row (last_read_at / muted); leaving is deleting your
-- own row, or a group admin removing someone.
DROP POLICY IF EXISTS "chat participants select" ON public.chat_participants;
CREATE POLICY "chat participants select" ON public.chat_participants
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.chat_participants AS cp
      WHERE cp.conversation_id = public.chat_participants.conversation_id
        AND cp.user_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS "chat participants insert" ON public.chat_participants;
CREATE POLICY "chat participants insert" ON public.chat_participants
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.chat_conversations AS c
      WHERE c.id = public.chat_participants.conversation_id
        AND c.created_by = (SELECT auth.uid())
    )
    OR EXISTS (
      SELECT 1
      FROM public.chat_participants AS cp
      JOIN public.chat_conversations AS c
        ON c.id = cp.conversation_id
      WHERE cp.conversation_id = public.chat_participants.conversation_id
        AND cp.user_id = (SELECT auth.uid())
        AND cp.role = 'admin'
        AND c.kind = 'group'
    )
  );

DROP POLICY IF EXISTS "chat participants update" ON public.chat_participants;
CREATE POLICY "chat participants update" ON public.chat_participants
  FOR UPDATE TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "chat participants delete" ON public.chat_participants;
CREATE POLICY "chat participants delete" ON public.chat_participants
  FOR DELETE TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR EXISTS (
      SELECT 1
      FROM public.chat_participants AS cp
      JOIN public.chat_conversations AS c
        ON c.id = cp.conversation_id
      WHERE cp.conversation_id = public.chat_participants.conversation_id
        AND cp.user_id = (SELECT auth.uid())
        AND cp.role = 'admin'
        AND c.kind = 'group'
    )
  );

-- Messages: readable only by participants; sent only by the caller as
-- a participant; soft-deleted only by the sender (the app only ever
-- sets deleted_at + blanks the body). No DELETE policy: no hard deletes.
DROP POLICY IF EXISTS "chat messages select" ON public.chat_messages;
CREATE POLICY "chat messages select" ON public.chat_messages
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.chat_participants AS cp
      WHERE cp.conversation_id = public.chat_messages.conversation_id
        AND cp.user_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS "chat messages insert" ON public.chat_messages;
CREATE POLICY "chat messages insert" ON public.chat_messages
  FOR INSERT TO authenticated
  WITH CHECK (
    sender_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.chat_participants AS cp
      WHERE cp.conversation_id = public.chat_messages.conversation_id
        AND cp.user_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS "chat messages update" ON public.chat_messages;
CREATE POLICY "chat messages update" ON public.chat_messages
  FOR UPDATE TO authenticated
  USING (sender_id = (SELECT auth.uid()))
  WITH CHECK (sender_id = (SELECT auth.uid()));

-- -------------------------------------------------------------- realtime
-- Guarded so a second run does not error on an already-added table.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'chat_messages'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.chat_messages';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'chat_conversations'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.chat_conversations';
  END IF;
END $$;

-- ----------------------------------------------------------------- guards
-- Fail loudly if any piece did not land, instead of silently passing
-- while the messenger is half-built.
DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(want.tablename, ', ') INTO v_missing
  FROM (
    VALUES ('chat_conversations'), ('chat_participants'), ('chat_messages')
  ) AS want(tablename)
  LEFT JOIN pg_tables AS t
    ON t.schemaname = 'public' AND t.tablename = want.tablename
  WHERE t.tablename IS NULL OR NOT t.rowsecurity;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '0061 NOT APPLIED: missing or non-RLS chat table(s): %', v_missing;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'chat_messages'
      AND policyname = 'chat messages insert'
  ) THEN
    RAISE EXCEPTION '0061 NOT APPLIED: chat messages insert policy is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'chat_touch_conversation_on_message'
  ) THEN
    RAISE EXCEPTION '0061 NOT APPLIED: chat_touch_conversation_on_message() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'chat_messages_touch_conversation'
  ) THEN
    RAISE EXCEPTION '0061 NOT APPLIED: chat_messages_touch_conversation trigger is missing';
  END IF;
  RAISE NOTICE '0061 guard: chat tables + RLS + trigger present';
END $$;
