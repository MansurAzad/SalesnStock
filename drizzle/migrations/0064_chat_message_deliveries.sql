-- ============================================================================
-- 0064 — Delivered ticks for the chat messenger (v2 feature 1).
--
-- New table chat_message_deliveries: one row per (message, recipient)
-- when the recipient's client has received the message (Realtime
-- arrival, or an initial message load). The sender's tick is derived
-- from these rows plus participants.last_read_at — see
-- messageTick() in src/lib/chat.ts:
--   sent      — no delivery row from any other participant yet;
--   delivered — at least one other participant has a delivery row;
--   read      — every other participant's last_read_at is past the
--               message (groups need ALL readers, not just one).
--
-- RLS (hard rule from 0063 — NO policy queries chat_participants
-- directly): membership is checked through is_chat_participant() on
-- the message's conversation, looked up from chat_messages. The
-- deliveries table is append-only: no UPDATE or DELETE policy.
-- Realtime: the table joins the supabase_realtime publication (guarded)
-- so senders learn about deliveries live.
--
-- IDEMPOTENCY: CREATE TABLE / INDEX IF NOT EXISTS, DROP POLICY IF
-- EXISTS before every CREATE POLICY, guarded publication add — a
-- second run is a clean no-op.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.chat_message_deliveries (
  message_id uuid NOT NULL REFERENCES public.chat_messages (id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  delivered_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, user_id)
);

CREATE INDEX IF NOT EXISTS chat_message_deliveries_user_idx
  ON public.chat_message_deliveries (user_id);

ALTER TABLE public.chat_message_deliveries ENABLE ROW LEVEL SECURITY;

-- The app queries this table directly as `authenticated` (Supabase
-- does not auto-grant new tables); SELECT + INSERT only — the table
-- is append-only, and there is no UPDATE/DELETE policy anyway.
GRANT SELECT, INSERT ON public.chat_message_deliveries TO authenticated;

-- A delivery row is visible to the participants of the message's
-- conversation (the sender needs it for the tick; the recipient sees
-- their own rows). The conversation is looked up from chat_messages —
-- never from chat_participants directly.
DROP POLICY IF EXISTS "chat deliveries select" ON public.chat_message_deliveries;
CREATE POLICY "chat deliveries select" ON public.chat_message_deliveries
  FOR SELECT TO authenticated
  USING (
    public.is_chat_participant((
      SELECT conversation_id
      FROM public.chat_messages
      WHERE id = public.chat_message_deliveries.message_id
    ))
  );

-- Only the recipient themself may mark a message delivered, and only
-- for a conversation they participate in.
DROP POLICY IF EXISTS "chat deliveries insert" ON public.chat_message_deliveries;
CREATE POLICY "chat deliveries insert" ON public.chat_message_deliveries
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND public.is_chat_participant((
      SELECT conversation_id
      FROM public.chat_messages
      WHERE id = public.chat_message_deliveries.message_id
    ))
  );

-- -------------------------------------------------------------- realtime
-- Guarded so a second run does not error on an already-added table.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'chat_message_deliveries'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.chat_message_deliveries';
  END IF;
END $$;
