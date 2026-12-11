-- ============================================================================
-- 0082 — 1-to-1 audio calls in chat (Phase 2: WhatsApp-like calling).
--
-- chat_calls is the durable call record + state machine. Every state
-- change goes through a SECURITY DEFINER RPC (repo rule in AGENTS.md):
--   create_chat_call(conversation)  — caller must be a participant of a
--     DIRECT conversation; callee is the other participant. Glare (both
--     sides call each other at once, or a double-tap) returns the
--     existing ringing call instead of creating a second one. A callee
--     already ringing/talking with someone else gets a terminal 'busy'
--     row back so the caller UI can say "ব্যস্ত আছেন" honestly.
--   accept_chat_call / decline_chat_call   — callee only, from ringing.
--   cancel_chat_call                       — caller only, from ringing.
--   miss_chat_call                         — either side, ringing only,
--     and only once the ring is at least 40s old (the client rings
--     ~45s), so nobody can fake a missed call instantly.
--   end_chat_call                          — either side; accepted ->
--     ended, ringing -> cancelled (caller) / declined (callee).
-- Transitions are row-locked and idempotent: acting on an already
-- terminal call returns it unchanged, so double taps and racing
-- hangups are safe. A third party gets an exception, never the row.
--
-- CALL LOG: the terminal transition inserts ONE chat_messages row of
-- the new kind 'call' (sender = caller, body = plain Bangla summary,
-- voice_seconds = talk duration for ended calls) in the same
-- transaction — exactly once, because only the transition out of a
-- non-terminal state logs. 'call' rows are excluded from unread
-- counts and never trigger a push (src/lib/chat.ts,
-- src/lib/push-server.server.ts, /api/chat-push).
--
-- SIGNALING: WebRTC offer/answer/ICE travel over a Supabase Realtime
-- BROADCAST channel named call:<call-id>, opened as a PRIVATE channel.
-- The realtime.messages policies below authorize only the caller and
-- callee of that exact call (can_use_chat_call_channel). The client
-- also validates every payload (call id + sender must be the other
-- party) as defence in depth. If the realtime schema is absent (local
-- test databases), the policy block is skipped — on Supabase it exists.
--
-- RLS: caller/callee may SELECT their own calls (the incoming-call
-- listener + realtime postgres_changes need it). No INSERT/UPDATE/
-- DELETE policy and no such grant: the RPCs are the only write path.
--
-- STALE CALLS: create_chat_call first expires ringing calls older
-- than 55s involving either party (-> missed + log) and accepted
-- calls answered more than 4 hours ago (-> ended + log), so a crashed
-- phone can never block a person from being called forever.
--
-- IDEMPOTENCY: CREATE TABLE/INDEX IF NOT EXISTS, CREATE OR REPLACE
-- FUNCTION, DROP POLICY IF EXISTS before CREATE POLICY, kind CHECK
-- dropped by looked-up name (0066 pattern), guarded publication add,
-- guard DO block — a second run is a clean no-op.
-- ============================================================================

-- ------------------------------------------------------------------- table
CREATE TABLE IF NOT EXISTS public.chat_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES public.chat_conversations (id) ON DELETE CASCADE,
  caller_id uuid NOT NULL,
  callee_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'ringing'
    CHECK (status IN ('ringing', 'accepted', 'declined', 'ended', 'missed', 'cancelled', 'busy')),
  started_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (caller_id <> callee_id)
);

CREATE INDEX IF NOT EXISTS chat_calls_caller_status_idx
  ON public.chat_calls (caller_id, status);
CREATE INDEX IF NOT EXISTS chat_calls_callee_status_idx
  ON public.chat_calls (callee_id, status);
CREATE INDEX IF NOT EXISTS chat_calls_conversation_created_idx
  ON public.chat_calls (conversation_id, created_at DESC);

-- ------------------------------------------------- call-log message kind
-- chat_messages.kind grows to include 'call' (0066 pattern: drop the
-- CHECK by looked-up name, then re-add with the full list).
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
  CHECK (kind IN ('text', 'voice', 'image', 'file', 'call'));

-- --------------------------------------------------------------------- RLS
ALTER TABLE public.chat_calls ENABLE ROW LEVEL SECURITY;

-- Read own calls only; writes happen exclusively through the RPCs.
GRANT SELECT ON public.chat_calls TO authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.chat_calls FROM authenticated, anon;

DROP POLICY IF EXISTS "chat calls select own" ON public.chat_calls;
CREATE POLICY "chat calls select own" ON public.chat_calls
  FOR SELECT TO authenticated
  USING (caller_id = (SELECT auth.uid()) OR callee_id = (SELECT auth.uid()));

-- ------------------------------------------------------------- log helper
-- Insert the one call-log message for a call that just reached a
-- terminal state. Internal: EXECUTE is revoked from everyone; the
-- SECURITY DEFINER RPCs below call it as the function owner.
CREATE OR REPLACE FUNCTION public.insert_chat_call_log(_call_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_call public.chat_calls;
  v_seconds integer;
  v_body text;
BEGIN
  SELECT * INTO v_call FROM public.chat_calls WHERE id = _call_id;
  IF v_call.id IS NULL THEN RETURN; END IF;
  v_seconds := CASE
    WHEN v_call.answered_at IS NOT NULL AND v_call.ended_at IS NOT NULL
      THEN GREATEST(0, floor(extract(epoch FROM (v_call.ended_at - v_call.answered_at)))::integer)
    ELSE NULL
  END;
  v_body := CASE v_call.status
    WHEN 'ended' THEN '📞 অডিও কল • '
      || (COALESCE(v_seconds, 0) / 60)::text || ':'
      || lpad((COALESCE(v_seconds, 0) % 60)::text, 2, '0')
    WHEN 'missed' THEN '📞 মিসড অডিও কল'
    WHEN 'declined' THEN '📞 কল কেটে দেওয়া হয়েছে'
    WHEN 'cancelled' THEN '📞 অডিও কল বাতিল'
    WHEN 'busy' THEN '📞 ব্যস্ত ছিলেন — কল হয়নি'
    ELSE NULL
  END;
  IF v_body IS NULL THEN RETURN; END IF;
  INSERT INTO public.chat_messages (conversation_id, sender_id, kind, body, voice_seconds)
  VALUES (v_call.conversation_id, v_call.caller_id, 'call', v_body, v_seconds);
END;
$$;

REVOKE ALL ON FUNCTION public.insert_chat_call_log(uuid) FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------- stale expiry
-- Ringing > 55s -> missed; accepted answered > 4h ago -> ended. Only
-- calls involving _user are touched, each with its call-log row.
CREATE OR REPLACE FUNCTION public.expire_stale_chat_calls(_user uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id uuid;
BEGIN
  FOR v_id IN
    UPDATE public.chat_calls
       SET status = 'missed', ended_at = now()
     WHERE (caller_id = _user OR callee_id = _user)
       AND status = 'ringing'
       AND started_at < now() - interval '55 seconds'
    RETURNING id
  LOOP
    PERFORM public.insert_chat_call_log(v_id);
  END LOOP;
  FOR v_id IN
    UPDATE public.chat_calls
       SET status = 'ended', ended_at = now()
     WHERE (caller_id = _user OR callee_id = _user)
       AND status = 'accepted'
       AND answered_at < now() - interval '4 hours'
    RETURNING id
  LOOP
    PERFORM public.insert_chat_call_log(v_id);
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.expire_stale_chat_calls(uuid) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------------ create
CREATE OR REPLACE FUNCTION public.create_chat_call(_conversation uuid)
RETURNS public.chat_calls
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_me uuid := (SELECT auth.uid());
  v_kind text;
  v_other uuid;
  v_participants integer;
  v_mine integer;
  v_call public.chat_calls;
BEGIN
  IF v_me IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;

  SELECT kind INTO v_kind FROM public.chat_conversations WHERE id = _conversation;
  IF v_kind IS NULL THEN RAISE EXCEPTION 'Chat not found'; END IF;
  IF v_kind <> 'direct' THEN
    RAISE EXCEPTION 'Audio calls are only for one-to-one chats';
  END IF;

  SELECT count(*),
         count(*) FILTER (WHERE user_id = v_me),
         (array_agg(user_id) FILTER (WHERE user_id <> v_me))[1]
    INTO v_participants, v_mine, v_other
    FROM public.chat_participants
   WHERE conversation_id = _conversation;
  IF v_mine <> 1 OR v_other IS NULL OR v_participants <> 2 THEN
    RAISE EXCEPTION 'You are not part of this chat';
  END IF;

  -- Serialize call creation per person (locks taken in uuid order, so
  -- two people calling the same callee cannot both slip past busy).
  PERFORM pg_advisory_xact_lock(hashtext('chat-call:' || LEAST(v_me, v_other)::text));
  PERFORM pg_advisory_xact_lock(hashtext('chat-call:' || GREATEST(v_me, v_other)::text));

  PERFORM public.expire_stale_chat_calls(v_me);
  PERFORM public.expire_stale_chat_calls(v_other);

  -- Glare / double-tap: a live call already exists between us. Return
  -- it — if I am its callee, my UI shows the incoming screen instead
  -- of placing a second, competing call.
  SELECT * INTO v_call FROM public.chat_calls
   WHERE conversation_id = _conversation
     AND status IN ('ringing', 'accepted')
   ORDER BY created_at DESC
   LIMIT 1;
  IF v_call.id IS NOT NULL THEN RETURN v_call; END IF;

  -- I am already ringing/talking with someone else: my mistake, say so.
  IF EXISTS (
    SELECT 1 FROM public.chat_calls
     WHERE (caller_id = v_me OR callee_id = v_me)
       AND status IN ('ringing', 'accepted')
  ) THEN
    RAISE EXCEPTION 'You are already in a call';
  END IF;

  -- The other person is ringing/talking with someone else: busy. The
  -- row + log are recorded so both sides see what happened.
  IF EXISTS (
    SELECT 1 FROM public.chat_calls
     WHERE (caller_id = v_other OR callee_id = v_other)
       AND status IN ('ringing', 'accepted')
  ) THEN
    INSERT INTO public.chat_calls (conversation_id, caller_id, callee_id, status, ended_at)
    VALUES (_conversation, v_me, v_other, 'busy', now())
    RETURNING * INTO v_call;
    PERFORM public.insert_chat_call_log(v_call.id);
    RETURN v_call;
  END IF;

  INSERT INTO public.chat_calls (conversation_id, caller_id, callee_id, status)
  VALUES (_conversation, v_me, v_other, 'ringing')
  RETURNING * INTO v_call;
  RETURN v_call;
END;
$$;

REVOKE ALL ON FUNCTION public.create_chat_call(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_chat_call(uuid) TO authenticated;

-- -------------------------------------------------------------- transitions
-- One internal transition engine; the public wrappers fix the action.
CREATE OR REPLACE FUNCTION public.chat_call_transition(_call uuid, _action text)
RETURNS public.chat_calls
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_me uuid := (SELECT auth.uid());
  v_call public.chat_calls;
  v_next text;
BEGIN
  IF v_me IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  SELECT * INTO v_call FROM public.chat_calls WHERE id = _call FOR UPDATE;
  IF v_call.id IS NULL THEN RAISE EXCEPTION 'Call not found'; END IF;
  IF v_me <> v_call.caller_id AND v_me <> v_call.callee_id THEN
    RAISE EXCEPTION 'This is not your call';
  END IF;

  -- Already finished: idempotent no-op (racing hangups, double taps).
  IF v_call.status IN ('declined', 'ended', 'missed', 'cancelled', 'busy') THEN
    RETURN v_call;
  END IF;

  v_next := NULL;
  IF _action = 'accept' THEN
    IF v_me <> v_call.callee_id THEN RAISE EXCEPTION 'Only the person called can answer'; END IF;
    IF v_call.status = 'ringing' THEN
      -- Answered long after the caller gave up ringing (~45s + grace):
      -- record it as missed instead of connecting to nobody.
      IF v_call.started_at < now() - interval '75 seconds' THEN
        v_next := 'missed';
      ELSE
        UPDATE public.chat_calls
           SET status = 'accepted', answered_at = now()
         WHERE id = _call
        RETURNING * INTO v_call;
        RETURN v_call;
      END IF;
    END IF;
  ELSIF _action = 'decline' THEN
    IF v_me <> v_call.callee_id THEN RAISE EXCEPTION 'Only the person called can decline'; END IF;
    IF v_call.status = 'ringing' THEN v_next := 'declined'; END IF;
  ELSIF _action = 'cancel' THEN
    IF v_me <> v_call.caller_id THEN RAISE EXCEPTION 'Only the caller can cancel'; END IF;
    IF v_call.status = 'ringing' THEN v_next := 'cancelled'; END IF;
  ELSIF _action = 'missed' THEN
    -- Either side may close out an unanswered ring, but only once it
    -- has genuinely rung (~40s+); younger rings return unchanged.
    IF v_call.status = 'ringing'
       AND v_call.started_at <= now() - interval '40 seconds' THEN
      v_next := 'missed';
    END IF;
  ELSIF _action = 'end' THEN
    IF v_call.status = 'accepted' THEN
      v_next := 'ended';
    ELSIF v_call.status = 'ringing' THEN
      v_next := CASE WHEN v_me = v_call.caller_id THEN 'cancelled' ELSE 'declined' END;
    END IF;
  ELSE
    RAISE EXCEPTION 'Unknown call action';
  END IF;

  IF v_next IS NULL THEN RETURN v_call; END IF;

  UPDATE public.chat_calls
     SET status = v_next, ended_at = now()
   WHERE id = _call
  RETURNING * INTO v_call;
  PERFORM public.insert_chat_call_log(v_call.id);
  RETURN v_call;
END;
$$;

REVOKE ALL ON FUNCTION public.chat_call_transition(uuid, text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.accept_chat_call(_call uuid)
RETURNS public.chat_calls
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT public.chat_call_transition(_call, 'accept');
$$;
CREATE OR REPLACE FUNCTION public.decline_chat_call(_call uuid)
RETURNS public.chat_calls
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT public.chat_call_transition(_call, 'decline');
$$;
CREATE OR REPLACE FUNCTION public.cancel_chat_call(_call uuid)
RETURNS public.chat_calls
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT public.chat_call_transition(_call, 'cancel');
$$;
CREATE OR REPLACE FUNCTION public.miss_chat_call(_call uuid)
RETURNS public.chat_calls
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT public.chat_call_transition(_call, 'missed');
$$;
CREATE OR REPLACE FUNCTION public.end_chat_call(_call uuid)
RETURNS public.chat_calls
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT public.chat_call_transition(_call, 'end');
$$;

REVOKE ALL ON FUNCTION public.accept_chat_call(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.decline_chat_call(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.cancel_chat_call(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.miss_chat_call(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.end_chat_call(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.accept_chat_call(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.decline_chat_call(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_chat_call(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.miss_chat_call(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.end_chat_call(uuid) TO authenticated;

-- ------------------------------------------- private signaling channel auth
-- True when the caller is the caller or callee of the call named by a
-- realtime topic 'call:<uuid>'. SECURITY DEFINER so the policy below
-- can check chat_calls without recursing into its RLS. Any malformed
-- topic is simply false.
CREATE OR REPLACE FUNCTION public.can_use_chat_call_channel(_topic text)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id uuid;
BEGIN
  IF _topic IS NULL OR _topic NOT LIKE 'call:%' THEN RETURN false; END IF;
  BEGIN
    v_id := substring(_topic FROM 6)::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN false;
  END;
  RETURN EXISTS (
    SELECT 1 FROM public.chat_calls
     WHERE id = v_id
       AND (caller_id = (SELECT auth.uid()) OR callee_id = (SELECT auth.uid()))
  );
END;
$$;

REVOKE ALL ON FUNCTION public.can_use_chat_call_channel(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_use_chat_call_channel(text) TO authenticated;

-- Realtime Authorization: only the two parties may join/send on the
-- private broadcast channel call:<id>. Guarded — local test databases
-- have no realtime schema; Supabase always does.
DO $$
BEGIN
  IF to_regclass('realtime.messages') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS "chat call channel read" ON realtime.messages';
    EXECUTE 'CREATE POLICY "chat call channel read" ON realtime.messages
      FOR SELECT TO authenticated
      USING (extension = ''broadcast''
             AND public.can_use_chat_call_channel(realtime.topic()))';
    EXECUTE 'DROP POLICY IF EXISTS "chat call channel write" ON realtime.messages';
    EXECUTE 'CREATE POLICY "chat call channel write" ON realtime.messages
      FOR INSERT TO authenticated
      WITH CHECK (extension = ''broadcast''
             AND public.can_use_chat_call_channel(realtime.topic()))';
  END IF;
END $$;

-- ---------------------------------------------------------------- realtime
-- postgres_changes on chat_calls drives the incoming-call screen and
-- caller-side state sync (RLS still applies). Guarded add (0061).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (
       SELECT 1 FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime'
         AND schemaname = 'public'
         AND tablename = 'chat_calls'
     ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.chat_calls';
  END IF;
END $$;

-- ------------------------------------------------------------------- guard
DO $$
BEGIN
  IF to_regclass('public.chat_calls') IS NULL THEN
    RAISE EXCEPTION '0082 NOT APPLIED: chat_calls table is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_tables
    WHERE schemaname = 'public' AND tablename = 'chat_calls' AND rowsecurity
  ) THEN
    RAISE EXCEPTION '0082 NOT APPLIED: chat_calls RLS is not enabled';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'chat_calls'
      AND policyname = 'chat calls select own'
  ) THEN
    RAISE EXCEPTION '0082 NOT APPLIED: own-call select policy is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace AND proname = 'create_chat_call'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace AND proname = 'accept_chat_call'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace AND proname = 'end_chat_call'
  ) THEN
    RAISE EXCEPTION '0082 NOT APPLIED: call RPCs are missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.chat_messages'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%''call''%'
  ) THEN
    RAISE EXCEPTION '0082 NOT APPLIED: chat_messages kind check lacks ''call''';
  END IF;
  RAISE NOTICE '0082 guard: chat_calls + RLS + RPCs + call-log kind present';
END $$;
