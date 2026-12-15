-- ============================================================================
-- 0098 — video calls (chat_calls.kind) on top of 0082 audio calls.
--
-- chat_calls gains kind ('audio' | 'video', default 'audio' so every
-- existing row and every old client stays an audio call).
-- create_chat_call gains _kind text DEFAULT 'audio': the OLD
-- create_chat_call(uuid) is DROPPED first — keeping both would make
-- a one-argument call ambiguous between the two overloads. The new
-- two-argument function with a default still answers old clients
-- calling create_chat_call(_conversation) exactly as before.
-- Kind is validated, stored on the ringing AND the busy row, and the
-- call-log helper labels video calls 'ভিডিও কল' (audio wording from
-- 0082 is unchanged). Everything else (glare, busy, stale expiry,
-- advisory locks, transitions, RLS, signaling auth) is untouched.
--
-- IDEMPOTENT: ADD COLUMN IF NOT EXISTS + legacy-kind convergence
-- (backfill/default/NOT NULL), CHECK dropped by looked-up
-- name then re-added, DROP FUNCTION IF EXISTS for both signatures
-- before CREATE (a re-run replaces cleanly), guard DO block RAISEs
-- if anything is missing — a second run is a clean no-op.
-- ============================================================================

-- -------------------------------------------------------------------- kind
ALTER TABLE public.chat_calls
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'audio';

-- The live database already carried a LEGACY nullable kind column
-- (default 'audio'; existing rows hold 'audio'/'video' — found when
-- this migration's guard first ran live, 2026-12-15), so the ADD
-- above is a no-op there. Converge it: backfill anything invalid to
-- 'audio', then pin the default and NOT NULL. On a fresh database
-- (column just added NOT NULL) all three statements are no-ops.
UPDATE public.chat_calls
   SET kind = 'audio'
 WHERE kind IS NULL OR kind NOT IN ('audio', 'video');
ALTER TABLE public.chat_calls ALTER COLUMN kind SET DEFAULT 'audio';
ALTER TABLE public.chat_calls ALTER COLUMN kind SET NOT NULL;

-- Re-add the kind CHECK by looked-up name (0066/0082 pattern) so a
-- re-run, or a hand-added variant, converges to exactly this check.
DO $$
DECLARE
  v_con text;
BEGIN
  SELECT conname INTO v_con
  FROM pg_constraint
  WHERE conrelid = 'public.chat_calls'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%kind%';
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.chat_calls DROP CONSTRAINT %I', v_con);
  END IF;
END $$;

ALTER TABLE public.chat_calls
  ADD CONSTRAINT chat_calls_kind_check
  CHECK (kind IN ('audio', 'video'));

-- ------------------------------------------------------------- log helper
-- Same as 0082, except the Bangla label follows the call kind:
-- video -> '🎥 ভিডিও কল …', audio wording byte-identical to 0082.
CREATE OR REPLACE FUNCTION public.insert_chat_call_log(_call_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_call public.chat_calls;
  v_seconds integer;
  v_body text;
  v_video boolean;
BEGIN
  SELECT * INTO v_call FROM public.chat_calls WHERE id = _call_id;
  IF v_call.id IS NULL THEN RETURN; END IF;
  v_video := COALESCE(v_call.kind, 'audio') = 'video';
  v_seconds := CASE
    WHEN v_call.answered_at IS NOT NULL AND v_call.ended_at IS NOT NULL
      THEN GREATEST(0, floor(extract(epoch FROM (v_call.ended_at - v_call.answered_at)))::integer)
    ELSE NULL
  END;
  v_body := CASE v_call.status
    WHEN 'ended' THEN (CASE WHEN v_video THEN '🎥 ভিডিও কল • ' ELSE '📞 অডিও কল • ' END)
      || (COALESCE(v_seconds, 0) / 60)::text || ':'
      || lpad((COALESCE(v_seconds, 0) % 60)::text, 2, '0')
    WHEN 'missed' THEN CASE WHEN v_video THEN '🎥 মিসড ভিডিও কল' ELSE '📞 মিসড অডিও কল' END
    WHEN 'declined' THEN '📞 কল কেটে দেওয়া হয়েছে'
    WHEN 'cancelled' THEN CASE WHEN v_video THEN '🎥 ভিডিও কল বাতিল' ELSE '📞 অডিও কল বাতিল' END
    WHEN 'busy' THEN '📞 ব্যস্ত ছিলেন — কল হয়নি'
    ELSE NULL
  END;
  IF v_body IS NULL THEN RETURN; END IF;
  INSERT INTO public.chat_messages (conversation_id, sender_id, kind, body, voice_seconds)
  VALUES (v_call.conversation_id, v_call.caller_id, 'call', v_body, v_seconds);
END;
$$;

REVOKE ALL ON FUNCTION public.insert_chat_call_log(uuid) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------------ create
-- DROP both signatures first: the old (uuid) overload must not
-- survive beside (uuid, text DEFAULT ...) or one-arg calls become
-- ambiguous; dropping the new one too makes re-runs converge.
DROP FUNCTION IF EXISTS public.create_chat_call(uuid);
DROP FUNCTION IF EXISTS public.create_chat_call(uuid, text);

CREATE FUNCTION public.create_chat_call(_conversation uuid, _kind text DEFAULT 'audio')
RETURNS public.chat_calls
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_me uuid := (SELECT auth.uid());
  v_conv_kind text;
  v_call_kind text := COALESCE(NULLIF(btrim(_kind), ''), 'audio');
  v_other uuid;
  v_participants integer;
  v_mine integer;
  v_call public.chat_calls;
BEGIN
  IF v_me IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF v_call_kind NOT IN ('audio', 'video') THEN
    RAISE EXCEPTION 'Unknown call kind';
  END IF;

  SELECT kind INTO v_conv_kind FROM public.chat_conversations WHERE id = _conversation;
  IF v_conv_kind IS NULL THEN RAISE EXCEPTION 'Chat not found'; END IF;
  IF v_conv_kind <> 'direct' THEN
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
  -- of placing a second, competing call. (Its kind wins: the call
  -- already ringing is the call both sides join.)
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
  -- row + log are recorded (with the attempted kind) so both sides
  -- see what happened.
  IF EXISTS (
    SELECT 1 FROM public.chat_calls
     WHERE (caller_id = v_other OR callee_id = v_other)
       AND status IN ('ringing', 'accepted')
  ) THEN
    INSERT INTO public.chat_calls (conversation_id, caller_id, callee_id, status, kind, ended_at)
    VALUES (_conversation, v_me, v_other, 'busy', v_call_kind, now())
    RETURNING * INTO v_call;
    PERFORM public.insert_chat_call_log(v_call.id);
    RETURN v_call;
  END IF;

  INSERT INTO public.chat_calls (conversation_id, caller_id, callee_id, status, kind)
  VALUES (_conversation, v_me, v_other, 'ringing', v_call_kind)
  RETURNING * INTO v_call;
  RETURN v_call;
END;
$$;

REVOKE ALL ON FUNCTION public.create_chat_call(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_chat_call(uuid, text) TO authenticated;

-- ------------------------------------------------------------------- guard
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'chat_calls'
      AND column_name = 'kind'
      AND is_nullable = 'NO'
      AND column_default LIKE '%audio%'
  ) THEN
    RAISE EXCEPTION '0098 NOT APPLIED: chat_calls.kind (NOT NULL DEFAULT audio) is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.chat_calls'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%kind%'
      AND pg_get_constraintdef(oid) LIKE '%''video''%'
  ) THEN
    RAISE EXCEPTION '0098 NOT APPLIED: chat_calls kind check lacks ''video''';
  END IF;
  -- Exactly one create_chat_call, and it is the (uuid, text) form:
  -- a surviving (uuid) overload would make old-client calls ambiguous.
  IF (SELECT count(*) FROM pg_proc
       WHERE pronamespace = 'public'::regnamespace
         AND proname = 'create_chat_call') <> 1
     OR to_regprocedure('public.create_chat_call(uuid, text)') IS NULL THEN
    RAISE EXCEPTION '0098 NOT APPLIED: create_chat_call(uuid, text) is not the only overload';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'insert_chat_call_log'
      AND pg_get_functiondef(oid) LIKE '%ভিডিও কল%'
  ) THEN
    RAISE EXCEPTION '0098 NOT APPLIED: call-log helper lacks the video label';
  END IF;
  RAISE NOTICE '0098 guard: chat_calls.kind + create_chat_call(uuid, text) + video log label present';
END $$;
