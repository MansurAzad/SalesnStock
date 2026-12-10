-- ============================================================================
-- 0067 — Group avatars for the chat messenger (v2 feature 7).
--
-- chat_conversations.avatar_url holds the storage path of the group
-- photo in the private 'chat-media' bucket (see 0066), or NULL. Only
-- group admins may set it — the existing "chat conversations update"
-- policy already restricts updates to group admins, and it does not
-- limit which columns may change, so no policy change is needed.
-- Direct chats never get an avatar in v1 (no upload UI for them);
-- the column simply stays NULL there and the UI keeps the initials.
--
-- IDEMPOTENCY: ADD COLUMN IF NOT EXISTS — a second run is a clean
-- no-op.
-- ============================================================================

ALTER TABLE public.chat_conversations
  ADD COLUMN IF NOT EXISTS avatar_url text;
