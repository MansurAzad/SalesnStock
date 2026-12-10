-- ============================================================================
-- 0063 — Fix infinite recursion in the chat RLS policies (0061).
--
-- BUG: 0061 wrote policies that query the same table they guard, so
-- Postgres raises `infinite recursion detected in policy for relation
-- "chat_participants"` (42P17) and the whole in-app chat fails live:
--   * "chat participants select" ran EXISTS over chat_participants itself.
--   * "chat participants insert/delete" admin branches queried
--     chat_participants again.
--   * The conversations/messages policies query chat_participants too, so
--     evaluating them triggered the same recursion.
--
-- FIX: follow the codebase's own pattern (SECURITY DEFINER helpers like
-- can_access_branch / can_operate_branch, which bypass RLS): the
-- membership checks now live in two SECURITY DEFINER functions below,
-- and every policy uses them instead of querying chat_participants
-- directly. Policy names and access intent are unchanged from 0061.
--
-- The two manual Storage policies for the chat-voice bucket ("chat-voice
-- read/upload for participants") are NOT in this migration — they are a
-- Supabase Dashboard step. They also read chat_participants directly,
-- but from storage.objects, so they are not recursive; once the table
-- policies below are fixed, that EXISTS evaluates cleanly.
--
-- IDEMPOTENCY: CREATE OR REPLACE FUNCTION + DROP POLICY IF EXISTS before
-- every CREATE POLICY, so a second run is a clean no-op.
-- ============================================================================

-- ------------------------------------------------------- helper functions
-- Is the caller a participant of this conversation? SECURITY DEFINER, so
-- the query runs as the function owner and bypasses RLS on
-- chat_participants — that is what breaks the recursion.
CREATE OR REPLACE FUNCTION public.is_chat_participant(_conversation uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.chat_participants
    WHERE conversation_id = _conversation
      AND user_id = (SELECT auth.uid())
  );
$$;

-- Is the caller an admin of this (group) conversation? One query joining
-- chat_participants and chat_conversations, same SECURITY DEFINER form.
CREATE OR REPLACE FUNCTION public.is_chat_admin(_conversation uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.chat_participants AS cp
    JOIN public.chat_conversations AS c ON c.id = cp.conversation_id
    WHERE cp.conversation_id = _conversation
      AND cp.user_id = (SELECT auth.uid())
      AND cp.role = 'admin'
      AND c.kind = 'group'
  );
$$;

REVOKE ALL ON FUNCTION public.is_chat_participant(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_chat_admin(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_chat_participant(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_chat_admin(uuid) TO authenticated;

-- ------------------------------------------------- conversations policies
-- Conversations are readable by their participants — and by their
-- creator. The creator clause is required, not optional: the app
-- creates a conversation with insert().select() (see
-- ensureDirectConversation / createGroupConversation in src/lib/chat.ts)
-- and adds itself as a participant only afterwards, so a select policy
-- of participants-only makes the insert's RETURNING fail with a row-
-- level security violation and no conversation can ever be created.
-- It also keeps the participants-insert creator branch working: that
-- EXISTS over chat_conversations can only see the row if the creator
-- can read it. No other user gains access — the creator already knows
-- the conversation they just created.
DROP POLICY IF EXISTS "chat conversations select" ON public.chat_conversations;
CREATE POLICY "chat conversations select" ON public.chat_conversations
  FOR SELECT TO authenticated
  USING (
    public.is_chat_participant(id)
    OR created_by = (SELECT auth.uid())
  );

DROP POLICY IF EXISTS "chat conversations update" ON public.chat_conversations;
CREATE POLICY "chat conversations update" ON public.chat_conversations
  FOR UPDATE TO authenticated
  USING (kind = 'group' AND public.is_chat_admin(id))
  WITH CHECK (kind = 'group' AND public.is_chat_admin(id));

-- ------------------------------------------------- participants policies
DROP POLICY IF EXISTS "chat participants select" ON public.chat_participants;
CREATE POLICY "chat participants select" ON public.chat_participants
  FOR SELECT TO authenticated
  USING (public.is_chat_participant(conversation_id));

DROP POLICY IF EXISTS "chat participants insert" ON public.chat_participants;
CREATE POLICY "chat participants insert" ON public.chat_participants
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.chat_conversations AS c
      WHERE c.id = public.chat_participants.conversation_id
        AND c.created_by = (SELECT auth.uid())
    )
    OR public.is_chat_admin(conversation_id)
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
    OR public.is_chat_admin(conversation_id)
  );

-- ----------------------------------------------------- messages policies
DROP POLICY IF EXISTS "chat messages select" ON public.chat_messages;
CREATE POLICY "chat messages select" ON public.chat_messages
  FOR SELECT TO authenticated
  USING (public.is_chat_participant(conversation_id));

DROP POLICY IF EXISTS "chat messages insert" ON public.chat_messages;
CREATE POLICY "chat messages insert" ON public.chat_messages
  FOR INSERT TO authenticated
  WITH CHECK (
    sender_id = (SELECT auth.uid())
    AND public.is_chat_participant(conversation_id)
  );

DROP POLICY IF EXISTS "chat messages update" ON public.chat_messages;
CREATE POLICY "chat messages update" ON public.chat_messages
  FOR UPDATE TO authenticated
  USING (sender_id = (SELECT auth.uid()))
  WITH CHECK (sender_id = (SELECT auth.uid()));
