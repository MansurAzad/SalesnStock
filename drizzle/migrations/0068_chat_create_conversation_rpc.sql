-- ============================================================================
-- 0068 — Conversation creation through a SECURITY DEFINER RPC, with an
-- audit row (v2 feature 8).
--
-- WHY AN RPC AND NOT A TRIGGER: the v1 note in src/lib/chat.ts says
-- audit inserts live inside SECURITY DEFINER functions — there is no
-- client-side audit-insert pattern in this repo (every audit_logs
-- insert is inside one: admin_set_user, set_nightly_settings, …).
-- A trigger on chat_conversations could not do the job either: it
-- fires when the conversation row is inserted, but the participant
-- rows are inserted afterwards, so the trigger cannot see who was
-- added. The RPC creates the conversation, its participants and the
-- audit row in ONE transaction, and the audit row records creator,
-- kind and every participant id.
--
-- The client (ensureDirectConversation / createGroupConversation in
-- src/lib/chat.ts) calls this instead of inserting directly. The
-- direct-chat race (two devices creating the same pair at once) is
-- handled server-side: an existing direct chat is returned with NO
-- second audit row — its creation was already audited the first
-- time. The old client-insert RLS policies stay as defence in depth.
--
-- direct_key is built with LEAST/GREATEST on the two uuids. That
-- matches directKey() in src/lib/chat.ts: for canonical lowercase
-- uuid strings, lexicographic order is the same as uuid order (hex
-- digits sort in numeric order, hyphens sit at fixed positions).
--
-- IDEMPOTENCY: CREATE OR REPLACE FUNCTION + REVOKE/GRANT — a second
-- run is a clean no-op.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.create_chat_conversation(
  _kind text,
  _title text,
  _user_ids uuid[]
) RETURNS public.chat_conversations
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_me uuid := (SELECT auth.uid());
  v_ids uuid[];
  v_other uuid;
  v_key text;
  v_conv public.chat_conversations;
  v_created boolean := false;
BEGIN
  IF v_me IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF _kind NOT IN ('direct', 'group') THEN RAISE EXCEPTION 'Invalid chat kind'; END IF;

  -- Dedupe the other members and drop me if I was passed in.
  SELECT array_agg(DISTINCT u) INTO v_ids
  FROM unnest(coalesce(_user_ids, '{}')) AS u
  WHERE u IS NOT NULL AND u <> v_me;

  IF _kind = 'direct' THEN
    IF array_length(v_ids, 1) IS DISTINCT FROM 1 THEN
      RAISE EXCEPTION 'A direct chat needs exactly one other person';
    END IF;
    v_other := v_ids[1];
    v_key := LEAST(v_me, v_other)::text || ':' || GREATEST(v_me, v_other)::text;

    -- Already exists (including the two-devices-at-once race): return
    -- it without writing a second audit row.
    SELECT * INTO v_conv FROM public.chat_conversations
    WHERE kind = 'direct' AND direct_key = v_key;
    IF v_conv.id IS NOT NULL THEN RETURN v_conv; END IF;

    BEGIN
      INSERT INTO public.chat_conversations (kind, direct_key, created_by)
      VALUES ('direct', v_key, v_me)
      RETURNING * INTO v_conv;
      v_created := true;
    EXCEPTION WHEN unique_violation THEN
      SELECT * INTO v_conv FROM public.chat_conversations
      WHERE kind = 'direct' AND direct_key = v_key;
      IF v_conv.id IS NULL THEN RAISE; END IF;
      RETURN v_conv;
    END;
  ELSE
    IF _title IS NULL OR trim(_title) = '' THEN
      RAISE EXCEPTION 'Give the group a name';
    END IF;
    IF array_length(v_ids, 1) IS NULL OR array_length(v_ids, 1) < 1 THEN
      RAISE EXCEPTION 'Add at least one other person to the group';
    END IF;
    INSERT INTO public.chat_conversations (kind, title, created_by)
    VALUES ('group', trim(_title), v_me)
    RETURNING * INTO v_conv;
    v_created := true;
  END IF;

  -- Me first (admin for groups, member for direct), then the others.
  INSERT INTO public.chat_participants (conversation_id, user_id, role)
  VALUES (v_conv.id, v_me, CASE WHEN _kind = 'group' THEN 'admin' ELSE 'member' END)
  ON CONFLICT (conversation_id, user_id) DO NOTHING;
  INSERT INTO public.chat_participants (conversation_id, user_id, role)
  SELECT v_conv.id, u, 'member' FROM unnest(v_ids) AS u
  ON CONFLICT (conversation_id, user_id) DO NOTHING;

  IF v_created THEN
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (v_me, 'create_chat_conversation', jsonb_build_object(
      'conversation', v_conv.id,
      'kind', _kind,
      'participants', to_jsonb(ARRAY[v_me] || v_ids)
    ));
  END IF;

  RETURN v_conv;
END;
$$;

REVOKE ALL ON FUNCTION public.create_chat_conversation(text, text, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_chat_conversation(text, text, uuid[]) TO authenticated;
