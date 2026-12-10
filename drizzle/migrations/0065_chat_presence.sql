-- ============================================================================
-- 0065 — Last-seen presence for the chat messenger (v2 feature 2).
--
-- New table chat_presence: one row per user, the last time their
-- client touched presence (app/Messenger open + a slow heartbeat
-- while the Messenger is open — see Messenger.tsx). The header of a
-- DIRECT chat shows "Online" when the other side's last_seen_at is
-- fresh (within ~2 minutes, see isLastSeenFresh() in src/lib/chat.ts)
-- or "Last seen …" otherwise. Last-seen is never shown for groups.
--
-- Why a separate table and not a profiles column: profiles has no
-- suitable column, and its read policy (same-branch visibility,
-- migration 0057) would expose last-seen to every same-branch user,
-- not just people who share a chat. chat_presence keeps the
-- visibility exactly to participants of shared conversations.
--
-- RLS: a row is readable by its owner, or by anyone who shares a
-- conversation with that user. The shared-conversation check reads
-- chat_participants from THIS table's policy — that is allowed (the
-- hard rule from 0063 only forbids a policy querying the table IT
-- guards); the participants policy itself is helper-based, so there
-- is no recursion. Writes are own-row only; there is no DELETE
-- policy — a stale row simply means "not seen recently".
--
-- IDEMPOTENCY: CREATE TABLE IF NOT EXISTS, DROP POLICY IF EXISTS
-- before every CREATE POLICY — a second run is a clean no-op.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.chat_presence (
  user_id uuid NOT NULL PRIMARY KEY,
  last_seen_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.chat_presence ENABLE ROW LEVEL SECURITY;

-- The app queries this table directly as `authenticated` (Supabase
-- does not auto-grant new tables); SELECT + INSERT + UPDATE for the
-- heartbeat upsert. No DELETE — a stale row simply means "not seen
-- recently".
GRANT SELECT, INSERT, UPDATE ON public.chat_presence TO authenticated;

-- My own row, plus the rows of anyone I share a conversation with.
DROP POLICY IF EXISTS "chat presence select" ON public.chat_presence;
CREATE POLICY "chat presence select" ON public.chat_presence
  FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR EXISTS (
      SELECT 1
      FROM public.chat_participants AS mine
      JOIN public.chat_participants AS theirs
        ON theirs.conversation_id = mine.conversation_id
      WHERE mine.user_id = (SELECT auth.uid())
        AND theirs.user_id = public.chat_presence.user_id
    )
  );

-- Only my own row, for the heartbeat upsert.
DROP POLICY IF EXISTS "chat presence insert" ON public.chat_presence;
CREATE POLICY "chat presence insert" ON public.chat_presence
  FOR INSERT TO authenticated
  WITH CHECK (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "chat presence update" ON public.chat_presence;
CREATE POLICY "chat presence update" ON public.chat_presence
  FOR UPDATE TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));
