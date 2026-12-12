-- ============================================================================
-- 0087 — E2E audit DB/security fixes (no UI, no money-flow behaviour change
-- for authorised callers; every item below only narrows who may do what).
--
--  1. finance_cases: at most ONE active (pending/settled) case per sale —
--     partial unique index + the direct-insert policy refuses a second
--     active case. Cancelled/reversed cases do not block a new case.
--  2. Chat: column-level UPDATE grants (participants: last_read_at/muted;
--     messages: body/edited_at/deleted_at/voice_url/file_url/file_name/
--     file_size; conversations: title/avatar_url), immutable-column
--     triggers, and participants INSERT: the creator branch only works
--     within 5 minutes of creating the conversation (group admins may
--     still add members any time; nobody may insert an 'admin' row for
--     someone else).
--  3. Backup/restore/reset + admin_backups read/delete: Super Admin only
--     (was can_write_hq = super_admin OR dealer_admin).
--  4. handle_new_user bootstrap: first user becomes super_admin ONLY when
--     user_roles is completely empty (was: whenever no super_admin
--     existed, so deleting/demoting the last super let the next signup
--     take over).
--  5. SELECT policies that were USING (true) (finance_partners, suppliers,
--     app_settings) now require the caller to hold ANY role; products
--     keeps its 0033 branch gate and gains the same any-role requirement.
--     A signed-in account with no role assigned yet sees none of these.
--     (Verified: app_settings is read only from authenticated routes /
--     server service-role code — never pre-login.)
--  6. delete_sale / delete_purchase / delete_product /
--     delete_inventory_item / adjust_inventory: Super Admin only.
--  7. apply_offline_op: _queued_at older than 30 days (or more than a day
--     in the future) is rejected, so a replay cannot backdate money into
--     a long-closed day book. An already-recorded client_ref still
--     returns its recorded outcome (idempotent replay is not punished).
--  8. Call recordings: upload/record only for an ANSWERED call that has
--     ended within the last 7 days (an answered call still marked
--     'accepted' is allowed within 7 days of answering — the hangup RPC
--     can fail on a dead network while the upload succeeds; ringing /
--     declined / missed / cancelled / busy can never record). First
--     write is final: a retry with the same path returns the existing
--     row, a different path is refused.
--  9. Avatar storage SELECT requires a staff role (any user_roles row).
-- 10. Push endpoints: host allowlist (FCM / Apple / Mozilla / Windows)
--     in save_push_subscription AND a table trigger, so the direct
--     upsert fallback cannot plant an arbitrary https endpoint either
--     (SSRF / spam-relay guard for the server sender).
-- 11. add_manual_income / update_manual_income: reserved system
--     categories (Sales, finance_settlement, HQ deposit, ...) are
--     refused, so a manual entry can never masquerade as a system row
--     in reports/drill-downs.
--
-- WRAPPER PATTERN (items 3, 6, 7, 11): the established rename-protect
-- pattern from 0032/0038. The current function is renamed to
-- <name>_0087_inner (EXECUTE revoked from PUBLIC/anon/authenticated)
-- and a thin SECURITY DEFINER wrapper with the SAME signature adds the
-- new gate, then calls the inner. No large audited body is copied, so
-- nothing can drift. WARNING for future migrations: CREATE OR REPLACE
-- of one of these names replaces the WRAPPER and drops the 0087 gate —
-- redefine the _0087_inner instead, or re-add the gate.
--
-- IDEMPOTENCY: rename is guarded by to_regprocedure (inner exists =
-- already applied, skip), CREATE OR REPLACE wrappers/helpers, DROP
-- POLICY/TRIGGER IF EXISTS before CREATE, grants/revokes repeatable,
-- index creation guarded (see item 1), guard DO block at the end — a
-- second run is a clean no-op.
--
-- APPLY NOTE: this migration must be applied by the user in the
-- Supabase SQL editor after merge (like every migration here). If the
-- finance_cases index is skipped with a WARNING (pre-existing duplicate
-- active cases), find them with:
--   SELECT sale_id, count(*) FROM public.finance_cases
--    WHERE sale_id IS NOT NULL AND status NOT IN ('cancelled','reversed')
--    GROUP BY sale_id HAVING count(*) > 1;
-- resolve the duplicates (cancel/reverse the wrong case), then re-run
-- this file — everything else is a no-op and the index will be created.
-- ============================================================================

-- ------------------------------------------------------------- helpers
-- Does this user hold ANY staff role? SECURITY DEFINER so policies can
-- ask without recursing into user_roles RLS (0063 shape).
CREATE OR REPLACE FUNCTION public.has_any_role(_uid uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT _uid IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = _uid)
$$;

REVOKE ALL ON FUNCTION public.has_any_role(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_any_role(uuid) TO authenticated;

-- ============================================================================
-- 1. finance_cases — one active case per sale
-- Statuses in use (0001/0014/0040/0051): pending, settled, cancelled,
-- reversed. Active = pending or settled = NOT IN (cancelled, reversed).
-- ============================================================================
CREATE OR REPLACE FUNCTION public.has_active_finance_case(_sale uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT _sale IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.finance_cases
     WHERE sale_id = _sale
       AND status NOT IN ('cancelled', 'reversed')
  )
$$;

REVOKE ALL ON FUNCTION public.has_active_finance_case(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_active_finance_case(uuid) TO authenticated;

-- The index is the real guarantee (SECURITY DEFINER writers bypass the
-- policy below). If live data already has duplicate active cases the
-- index cannot be built: warn loudly and skip ONLY the index instead of
-- failing the whole migration half-applied; the header has the cleanup
-- query, and re-running this file after cleanup creates the index.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.finance_cases
     WHERE sale_id IS NOT NULL
       AND status NOT IN ('cancelled', 'reversed')
     GROUP BY sale_id HAVING count(*) > 1
  ) THEN
    RAISE WARNING '0087: duplicate ACTIVE finance_cases exist for one sale — unique index finance_cases_one_active_per_sale SKIPPED. Resolve duplicates (see 0087 header) and re-run 0087.';
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS finance_cases_one_active_per_sale
      ON public.finance_cases (sale_id)
      WHERE sale_id IS NOT NULL
        AND status NOT IN ('cancelled', 'reversed');
  END IF;
END $$;

-- Direct-insert policy: 0051 body verbatim + no second active case.
DROP POLICY IF EXISTS "insert cases" ON public.finance_cases;
CREATE POLICY "insert cases" ON public.finance_cases FOR INSERT TO authenticated
  WITH CHECK (
    public.can_operate_branch((SELECT auth.uid()), branch_id)
    AND status = 'pending'
    AND created_by = (SELECT auth.uid())
    AND sale_id IS NOT NULL
    AND NOT public.has_active_finance_case(sale_id)
    AND EXISTS (
      SELECT 1 FROM public.sales s
      WHERE s.id = sale_id
        AND s.branch_id = finance_cases.branch_id
        AND s.status <> 'returned'
        AND finance_cases.amount = s.total - s.paid
    )
  );

-- ============================================================================
-- 2. Chat — column-level UPDATE grants, immutable triggers, insert window
-- Client updates verified in src/lib/chat.ts: participants last_read_at /
-- muted; messages body+edited_at (edit) and deleted_at+body+voice_url+
-- file_url+file_name+file_size (delete-for-everyone); conversations
-- title / avatar_url. Everything else is insert-time or RPC-only.
-- ============================================================================
REVOKE ALL ON public.chat_participants FROM PUBLIC, anon;
REVOKE ALL ON public.chat_messages FROM PUBLIC, anon;
REVOKE ALL ON public.chat_conversations FROM PUBLIC, anon;
REVOKE UPDATE ON public.chat_participants FROM authenticated;
REVOKE UPDATE ON public.chat_messages FROM authenticated;
REVOKE UPDATE ON public.chat_conversations FROM authenticated;
GRANT SELECT, INSERT, DELETE ON public.chat_participants TO authenticated;
GRANT SELECT, INSERT ON public.chat_messages TO authenticated;
GRANT SELECT, INSERT ON public.chat_conversations TO authenticated;
GRANT UPDATE (last_read_at, muted) ON public.chat_participants TO authenticated;
GRANT UPDATE (body, edited_at, deleted_at, voice_url, file_url, file_name, file_size)
  ON public.chat_messages TO authenticated;
GRANT UPDATE (title, avatar_url) ON public.chat_conversations TO authenticated;

-- Defence in depth behind the column grants: even if a future grant
-- widens UPDATE again, a signed-in caller can never move a message to
-- another conversation/sender/kind/time, or promote/move a participant
-- row. auth.uid() IS NULL (service role / SQL editor / restore) is the
-- operator path and stays allowed, matching 0084's avatar trigger.
CREATE OR REPLACE FUNCTION public.guard_chat_message_immutable()
RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF (SELECT auth.uid()) IS NOT NULL AND (
       NEW.id IS DISTINCT FROM OLD.id
    OR NEW.conversation_id IS DISTINCT FROM OLD.conversation_id
    OR NEW.sender_id IS DISTINCT FROM OLD.sender_id
    OR NEW.kind IS DISTINCT FROM OLD.kind
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR NEW.reply_to IS DISTINCT FROM OLD.reply_to
    OR NEW.voice_seconds IS DISTINCT FROM OLD.voice_seconds
  ) THEN
    RAISE EXCEPTION 'Chat message identity fields cannot be changed'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_chat_message_immutable()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS chat_messages_immutable_guard ON public.chat_messages;
CREATE TRIGGER chat_messages_immutable_guard
  BEFORE UPDATE ON public.chat_messages
  FOR EACH ROW EXECUTE FUNCTION public.guard_chat_message_immutable();

CREATE OR REPLACE FUNCTION public.guard_chat_participant_immutable()
RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF (SELECT auth.uid()) IS NOT NULL AND (
       NEW.conversation_id IS DISTINCT FROM OLD.conversation_id
    OR NEW.user_id IS DISTINCT FROM OLD.user_id
    OR NEW.role IS DISTINCT FROM OLD.role
    OR NEW.joined_at IS DISTINCT FROM OLD.joined_at
  ) THEN
    RAISE EXCEPTION 'Chat participant identity fields cannot be changed'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_chat_participant_immutable()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS chat_participants_immutable_guard ON public.chat_participants;
CREATE TRIGGER chat_participants_immutable_guard
  BEFORE UPDATE ON public.chat_participants
  FOR EACH ROW EXECUTE FUNCTION public.guard_chat_participant_immutable();

-- Participants INSERT (0063 body + creation window + admin-row rule):
-- the creator may seed participants only while the conversation is
-- fresh (the direct-insert creation flow); after that, adding people
-- is a group admin's job (is_chat_admin already requires kind='group').
-- An 'admin' row may only ever be inserted for yourself, in that same
-- fresh-creator window — nobody plants an admin (themselves or another
-- account) into an existing chat. create_chat_conversation (0068,
-- SECURITY DEFINER) bypasses RLS and is unaffected.
DROP POLICY IF EXISTS "chat participants insert" ON public.chat_participants;
CREATE POLICY "chat participants insert" ON public.chat_participants
  FOR INSERT TO authenticated
  WITH CHECK (
    (
      EXISTS (
        SELECT 1 FROM public.chat_conversations AS c
        WHERE c.id = public.chat_participants.conversation_id
          AND c.created_by = (SELECT auth.uid())
          AND c.created_at > now() - interval '5 minutes'
      )
      AND (
        role = 'member'
        OR user_id = (SELECT auth.uid())
      )
    )
    OR (
      public.is_chat_admin(conversation_id)
      AND role = 'member'
    )
  );

-- ============================================================================
-- Rename-protect step for items 3, 6, 7, 11 (see header). Runs once:
-- if the _0087_inner already exists this is a re-run and the current
-- function is our wrapper, which must NOT be renamed over the inner.
-- ============================================================================
DO $$
DECLARE
  r record;
  v_inner_sig text;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('reset_admin_data(text,text)', 'reset_admin_data_0087_inner'),
      ('restore_admin_payload(jsonb,text)', 'restore_admin_payload_0087_inner'),
      ('restore_admin_backup(uuid,text)', 'restore_admin_backup_0087_inner'),
      ('create_admin_backup(text)', 'create_admin_backup_0087_inner'),
      ('delete_sale(uuid,text,boolean)', 'delete_sale_0087_inner'),
      ('delete_purchase(uuid,text,boolean)', 'delete_purchase_0087_inner'),
      ('delete_product(uuid,text)', 'delete_product_0087_inner'),
      ('delete_inventory_item(uuid,text)', 'delete_inventory_item_0087_inner'),
      ('adjust_inventory(uuid,text,text)', 'adjust_inventory_0087_inner'),
      ('apply_offline_op(uuid,text,jsonb,timestamptz,text,uuid)',
       'apply_offline_op_0087_inner'),
      ('add_manual_income(uuid,text,numeric,text,text)',
       'add_manual_income_0087_inner'),
      ('update_manual_income(uuid,text,numeric,text,text,text)',
       'update_manual_income_0087_inner')
    ) AS t(sig, inner_name)
  LOOP
    v_inner_sig := r.inner_name || substring(r.sig FROM position('(' IN r.sig));
    IF to_regprocedure('public.' || v_inner_sig) IS NOT NULL THEN
      CONTINUE; -- already applied; current function is the 0087 wrapper
    END IF;
    IF to_regprocedure('public.' || r.sig) IS NULL THEN
      RAISE EXCEPTION '0087 prerequisite missing: public.% does not exist — apply earlier migrations first', r.sig;
    END IF;
    EXECUTE format('ALTER FUNCTION public.%s RENAME TO %I', r.sig, r.inner_name);
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION public.reset_admin_data_0087_inner(text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.restore_admin_payload_0087_inner(jsonb, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.restore_admin_backup_0087_inner(uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_admin_backup_0087_inner(text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.delete_sale_0087_inner(uuid, text, boolean)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.delete_purchase_0087_inner(uuid, text, boolean)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.delete_product_0087_inner(uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.delete_inventory_item_0087_inner(uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.adjust_inventory_0087_inner(uuid, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.apply_offline_op_0087_inner(uuid, text, jsonb, timestamptz, text, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.add_manual_income_0087_inner(uuid, text, numeric, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.update_manual_income_0087_inner(uuid, text, numeric, text, text, text)
  FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 3. Backup / restore / reset — Super Admin only
-- (settings.tsx already shows this section to Super Admin only; the
-- server gate now matches. create_admin_backup is gated too: a backup
-- a dealer_admin may create but never read/restore is only a storage
-- DoS. restore_admin_backup's inner calls restore_admin_payload by
-- name, i.e. the wrapper below, so it is double-gated.)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.reset_admin_data(_scope text, _confirmation text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can reset data' USING ERRCODE = '42501';
  END IF;
  RETURN public.reset_admin_data_0087_inner(_scope, _confirmation);
END;
$$;

CREATE OR REPLACE FUNCTION public.restore_admin_payload(_payload jsonb, _confirmation text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can restore backups' USING ERRCODE = '42501';
  END IF;
  RETURN public.restore_admin_payload_0087_inner(_payload, _confirmation);
END;
$$;

CREATE OR REPLACE FUNCTION public.restore_admin_backup(_backup_id uuid, _confirmation text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can restore backups' USING ERRCODE = '42501';
  END IF;
  RETURN public.restore_admin_backup_0087_inner(_backup_id, _confirmation);
END;
$$;

CREATE OR REPLACE FUNCTION public.create_admin_backup(_label text DEFAULT 'Application data backup')
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can create backups' USING ERRCODE = '42501';
  END IF;
  RETURN public.create_admin_backup_0087_inner(_label);
END;
$$;

REVOKE ALL ON FUNCTION public.reset_admin_data(text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.restore_admin_payload(jsonb, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.restore_admin_backup(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.create_admin_backup(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reset_admin_data(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.restore_admin_payload(jsonb, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.restore_admin_backup(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.create_admin_backup(text) TO authenticated;

-- admin_backups rows (full payloads incl. user_roles): Super Admin only.
DROP POLICY IF EXISTS "hq read admin backups" ON public.admin_backups;
CREATE POLICY "hq read admin backups" ON public.admin_backups
  FOR SELECT TO authenticated
  USING (public.has_role((SELECT auth.uid()), 'super_admin'));

DROP POLICY IF EXISTS "hq delete admin backups" ON public.admin_backups;
CREATE POLICY "hq delete admin backups" ON public.admin_backups
  FOR DELETE TO authenticated
  USING (public.has_role((SELECT auth.uid()), 'super_admin'));

-- ============================================================================
-- 4. Bootstrap: super_admin only when user_roles is COMPLETELY empty
-- (0017 body verbatim except the condition.)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, full_name, email)
  values (new.id, coalesce(new.raw_user_meta_data->>'full_name', split_part(new.email,'@',1)), new.email);
  perform pg_advisory_xact_lock(hashtext('dealer_erp_bootstrap_admin'));
  if not exists (select 1 from public.user_roles) then
    insert into public.user_roles (user_id, role) values (new.id, 'super_admin');
  end if;
  return new;
end $$;

REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon;

-- ============================================================================
-- 5. Any-role gate on the former USING (true) SELECT policies
-- ============================================================================
ALTER POLICY "read partners" ON public.finance_partners
  USING (public.has_any_role((SELECT auth.uid())));
ALTER POLICY "read suppliers" ON public.suppliers
  USING (public.has_any_role((SELECT auth.uid())));
ALTER POLICY "read settings" ON public.app_settings
  USING (public.has_any_role((SELECT auth.uid())));
-- products: 0033 branch gate kept, any-role added explicitly.
ALTER POLICY "read products" ON public.products
  USING (
    public.has_any_role((SELECT auth.uid()))
    AND public.can_access_product((SELECT auth.uid()), id)
  );

-- ============================================================================
-- 6. Destructive RPCs — Super Admin only
-- (Inner gates — HQ/branch-manager — still run after this one; they are
-- now unreachable for non-super callers. UI note: delete/adjust buttons
-- shown to branch managers will now return this error until the UI
-- hides them for non-super users.)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.delete_sale(_sale uuid, _reason text, _force_paid boolean DEFAULT false)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete a sale' USING ERRCODE = '42501';
  END IF;
  PERFORM public.delete_sale_0087_inner(_sale, _reason, _force_paid);
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_purchase(_purchase uuid, _reason text, _force_paid boolean DEFAULT false)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete a purchase' USING ERRCODE = '42501';
  END IF;
  PERFORM public.delete_purchase_0087_inner(_purchase, _reason, _force_paid);
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_product(_product uuid, _reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete a product' USING ERRCODE = '42501';
  END IF;
  PERFORM public.delete_product_0087_inner(_product, _reason);
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_inventory_item(_item uuid, _reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete an inventory item' USING ERRCODE = '42501';
  END IF;
  PERFORM public.delete_inventory_item_0087_inner(_item, _reason);
END;
$$;

CREATE OR REPLACE FUNCTION public.adjust_inventory(_item uuid, _direction text, _reason text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can adjust stock' USING ERRCODE = '42501';
  END IF;
  RETURN public.adjust_inventory_0087_inner(_item, _direction, _reason);
END;
$$;

REVOKE ALL ON FUNCTION public.delete_sale(uuid, text, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.delete_purchase(uuid, text, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.delete_product(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.delete_inventory_item(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.adjust_inventory(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_sale(uuid, text, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.delete_purchase(uuid, text, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.delete_product(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.delete_inventory_item(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.adjust_inventory(uuid, text, text) TO authenticated;

-- ============================================================================
-- 7. Offline replay — no backdating beyond 30 days
-- The 5-arg overload (0027) calls the 6-arg by name, so it lands here.
-- An already-recorded client_ref delegates straight to the inner, which
-- returns the recorded applied/conflict outcome — a device re-syncing
-- an old, already-applied op gets its answer instead of an error.
-- A fresh too-old op raises; src/lib/offline.ts surfaces RPC errors as
-- a visible conflict entry, so the entry is never silently dropped.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.apply_offline_op(
  _client_ref uuid, _kind text, _payload jsonb, _queued_at timestamptz, _device text, _actor uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.offline_ops WHERE client_ref = _client_ref) THEN
    IF _queued_at IS NULL OR _queued_at < now() - interval '30 days' THEN
      RAISE EXCEPTION 'This offline entry is more than 30 days old and can no longer be synced — enter it manually with today''s date and inform an admin'
        USING ERRCODE = '22023';
    END IF;
    IF _queued_at > now() + interval '1 day' THEN
      RAISE EXCEPTION 'This offline entry is dated in the future — check the device clock and sync again'
        USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN public.apply_offline_op_0087_inner(
    _client_ref, _kind, _payload, _queued_at, _device, _actor);
END;
$$;

REVOKE ALL ON FUNCTION public.apply_offline_op(uuid, text, jsonb, timestamptz, text, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_offline_op(uuid, text, jsonb, timestamptz, text, uuid)
  TO authenticated;

-- ============================================================================
-- 8. Call recordings — answered + recent only, first write final
-- Statuses (0082): ringing, accepted, declined, ended, missed,
-- cancelled, busy. A recording exists only if the call was answered,
-- so require answered_at, and either ended within 7 days or still
-- 'accepted' within 7 days of answering (hangup-RPC-failed race, see
-- header). Bodies are 0085 verbatim except the EXISTS/status checks
-- and the final-write insert.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.can_upload_call_recording(_path text)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_me uuid := (SELECT auth.uid());
  v_call uuid;
  v_file text;
BEGIN
  IF v_me IS NULL OR _path IS NULL THEN RETURN false; END IF;
  BEGIN
    v_call := split_part(_path, '/', 1)::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN false;
  END;
  v_file := split_part(_path, '/', 2);
  -- Exactly two segments, my own file name, an audio extension.
  IF split_part(_path, '/', 3) <> '' THEN RETURN false; END IF;
  IF v_file NOT LIKE v_me::text || '.%' THEN RETURN false; END IF;
  IF lower(v_file) !~ '\.(webm|mp4|m4a|ogg|mp3)$' THEN RETURN false; END IF;
  -- First write is final at the storage layer too: once a recording
  -- row exists for my side of this call, only that exact path may be
  -- (re-)uploaded — a different file can never replace it.
  IF EXISTS (
    SELECT 1 FROM public.call_recordings
     WHERE call_id = v_call AND recorded_by = v_me
       AND storage_path <> _path
  ) THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.chat_calls
     WHERE id = v_call
       AND (caller_id = v_me OR callee_id = v_me)
       AND answered_at IS NOT NULL
       AND (
         (status = 'ended'
          AND ended_at IS NOT NULL
          AND ended_at >= now() - interval '7 days'
          AND ended_at <= now() + interval '1 hour')
         OR
         (status = 'accepted'
          AND answered_at >= now() - interval '7 days')
       )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.can_upload_call_recording(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_upload_call_recording(text) TO authenticated;

CREATE OR REPLACE FUNCTION public.record_call_recording(
  _call_id uuid,
  _storage_path text,
  _mime text,
  _size_bytes bigint,
  _duration_seconds integer
)
RETURNS public.call_recordings
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_me uuid := (SELECT auth.uid());
  v_row public.call_recordings;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'Not signed in' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.chat_calls
     WHERE id = _call_id AND (caller_id = v_me OR callee_id = v_me)
  ) THEN
    RAISE EXCEPTION 'This is not your call' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.chat_calls
     WHERE id = _call_id
       AND answered_at IS NOT NULL
       AND (
         (status = 'ended'
          AND ended_at IS NOT NULL
          AND ended_at >= now() - interval '7 days'
          AND ended_at <= now() + interval '1 hour')
         OR
         (status = 'accepted'
          AND answered_at >= now() - interval '7 days')
       )
  ) THEN
    RAISE EXCEPTION 'Recordings can only be saved for an answered call within 7 days of it ending'
      USING ERRCODE = '42501';
  END IF;
  IF _storage_path IS NULL
     OR _storage_path NOT LIKE _call_id::text || '/' || v_me::text || '.%'
     OR split_part(_storage_path, '/', 3) <> ''
     OR lower(_storage_path) !~ '\.(webm|mp4|m4a|ogg|mp3)$' THEN
    RAISE EXCEPTION 'Invalid recording path' USING ERRCODE = '22023';
  END IF;
  IF _mime IS NULL OR split_part(lower(_mime), ';', 1) NOT IN
       ('audio/webm', 'audio/mp4', 'audio/x-m4a', 'audio/ogg', 'audio/mpeg') THEN
    RAISE EXCEPTION 'Invalid recording type' USING ERRCODE = '22023';
  END IF;
  IF _size_bytes IS NULL OR _size_bytes <= 0 OR _size_bytes > 62914560 THEN
    RAISE EXCEPTION 'Invalid recording size' USING ERRCODE = '22023';
  END IF;
  IF _duration_seconds IS NULL OR _duration_seconds < 0 OR _duration_seconds > 18000 THEN
    RAISE EXCEPTION 'Invalid recording duration' USING ERRCODE = '22023';
  END IF;

  -- First write is final: no ON CONFLICT DO UPDATE any more. A retry
  -- of the SAME upload (same path) returns the existing row unchanged;
  -- a different path for the same side of the same call is refused,
  -- so a recording can never be swapped after the fact.
  INSERT INTO public.call_recordings
    (call_id, recorded_by, storage_path, mime, size_bytes, duration_seconds)
  VALUES
    (_call_id, v_me, _storage_path, split_part(lower(_mime), ';', 1),
     _size_bytes, _duration_seconds)
  ON CONFLICT (call_id, recorded_by) DO NOTHING
  RETURNING * INTO v_row;

  IF v_row.id IS NULL THEN
    SELECT * INTO v_row FROM public.call_recordings
     WHERE call_id = _call_id AND recorded_by = v_me;
    IF v_row.storage_path <> _storage_path THEN
      RAISE EXCEPTION 'A recording for this call already exists and cannot be replaced'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.record_call_recording(uuid, text, text, bigint, integer)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_call_recording(uuid, text, text, bigint, integer)
  TO authenticated;

-- ============================================================================
-- 9. Avatar storage SELECT — staff role required (0084 policy + gate;
-- own-folder write policies unchanged)
-- ============================================================================
DO $$
BEGIN
  IF to_regclass('storage.objects') IS NULL THEN
    RAISE NOTICE '0087: storage.objects absent (local test DB) — avatar SELECT policy skipped';
    RETURN;
  END IF;

  EXECUTE 'DROP POLICY IF EXISTS "avatars read for staff" ON storage.objects';
  EXECUTE $sql$
    CREATE POLICY "avatars read for staff"
      ON storage.objects FOR SELECT TO authenticated
      USING (
        bucket_id = 'avatars'
        AND public.has_any_role((SELECT auth.uid()))
      )
  $sql$;
END $$;

-- ============================================================================
-- 10. Push endpoint host allowlist
-- Real Web Push services only: Chrome/Edge/Android FCM, Safari/iOS
-- Apple, Firefox Mozilla autopush, Windows WNS. The regex anchors the
-- host immediately after https:// and requires / ? or end-of-string
-- after it, so userinfo/port/lookalike-suffix tricks cannot pass.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.is_allowed_push_endpoint(_endpoint text)
RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT _endpoint IS NOT NULL AND lower(_endpoint) ~
    '^https://(fcm\.googleapis\.com|[a-z0-9-]+\.push\.apple\.com|updates\.push\.services\.mozilla\.com|[a-z0-9-]+\.notify\.windows\.com)([/?].*)?$'
$$;

REVOKE ALL ON FUNCTION public.is_allowed_push_endpoint(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_allowed_push_endpoint(text) TO authenticated;

-- 0083 body verbatim except the endpoint check.
CREATE OR REPLACE FUNCTION public.save_push_subscription(
  _endpoint text,
  _p256dh text,
  _auth text,
  _user_agent text DEFAULT ''
)
RETURNS TABLE (id uuid, user_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid uuid := auth.uid();
BEGIN
  IF _uid IS NULL THEN
    RAISE EXCEPTION 'Sign in required' USING ERRCODE = '42501';
  END IF;
  IF _endpoint IS NULL
     OR length(_endpoint) < 20
     OR length(_endpoint) > 2048
     OR NOT public.is_allowed_push_endpoint(_endpoint) THEN
    RAISE EXCEPTION 'Invalid push endpoint' USING ERRCODE = '22023';
  END IF;
  IF _p256dh IS NULL OR length(_p256dh) < 20 OR length(_p256dh) > 512 THEN
    RAISE EXCEPTION 'Invalid push key' USING ERRCODE = '22023';
  END IF;
  IF _auth IS NULL OR length(_auth) < 10 OR length(_auth) > 256 THEN
    RAISE EXCEPTION 'Invalid push auth secret' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  INSERT INTO public.push_subscriptions AS ps
    (user_id, endpoint, p256dh, auth, user_agent)
  VALUES
    (_uid, _endpoint, _p256dh, _auth, left(COALESCE(_user_agent, ''), 300))
  ON CONFLICT (endpoint) DO UPDATE
    SET user_id = EXCLUDED.user_id,
        p256dh = EXCLUDED.p256dh,
        auth = EXCLUDED.auth,
        user_agent = EXCLUDED.user_agent,
        updated_at = now()
  RETURNING ps.id, ps.user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.save_push_subscription(text, text, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_push_subscription(text, text, text, text)
  TO authenticated;

-- The direct-table upsert fallback (src/lib/push.ts, used until 0083
-- was applied) must not bypass the allowlist: enforce it on the table
-- itself. Existing rows are not re-validated (a stale odd endpoint
-- simply gets pruned by the sender on 404/410); every new/changed
-- endpoint must be a real push host.
CREATE OR REPLACE FUNCTION public.guard_push_endpoint_allowlist()
RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NOT public.is_allowed_push_endpoint(NEW.endpoint) THEN
    RAISE EXCEPTION 'Invalid push endpoint' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_push_endpoint_allowlist()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS push_subscriptions_endpoint_allowlist
  ON public.push_subscriptions;
CREATE TRIGGER push_subscriptions_endpoint_allowlist
  BEFORE INSERT OR UPDATE OF endpoint ON public.push_subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.guard_push_endpoint_allowlist();

-- ============================================================================
-- 11. Manual income — reserved system categories refused
-- Exact system strings (transactions writers + KNOWN_TRANSACTION_
-- CATEGORIES in accounts.tsx + EXPENSE_HEADS 0026): a manual income
-- row with one of these names would be counted/drill-down-resolved as
-- if a real sale/settlement/deposit/expense stood behind it.
-- Comparison is case-insensitive with whitespace collapsed, so
-- ' sales ' / 'HQ  Deposit' cannot slip past.
-- The 4-arg add_manual_income (0022) calls the 5-arg by name, so it
-- lands in the wrapper. update_manual_income (Super Admin only, 0072)
-- is wrapped too: renaming an entry INTO a reserved category is the
-- same masquerade; keeping an existing legacy category while editing
-- amount/note stays allowed.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.is_reserved_manual_income_category(_category text)
RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT lower(regexp_replace(trim(coalesce(_category, '')), '\s+', ' ', 'g')) IN (
    'sales', 'sale', 'down payment', 'sale refund',
    'finance_settlement', 'finance_settlement_reversal',
    'installment', 'hq deposit',
    'purchase payment', 'supplier refund',
    'finance partner receipt', 'finance partner payment',
    'reversal',
    'shop rent', 'electricity bill', 'internet bill', 'staff salary',
    'food', 'transport', 'cleaning', 'repair', 'marketing', 'other'
  )
$$;

REVOKE ALL ON FUNCTION public.is_reserved_manual_income_category(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_reserved_manual_income_category(text) TO authenticated;

CREATE OR REPLACE FUNCTION public.add_manual_income(
  _branch uuid, _category text, _amount numeric, _note text, _method text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF public.is_reserved_manual_income_category(_category) THEN
    RAISE EXCEPTION 'Category "%" is reserved for system entries — use a different category name (for example "Other income")', trim(_category)
      USING ERRCODE = '22023';
  END IF;
  RETURN public.add_manual_income_0087_inner(_branch, _category, _amount, _note, _method);
END;
$$;

CREATE OR REPLACE FUNCTION public.update_manual_income(
  _transaction uuid, _category text, _amount numeric, _note text, _method text, _reason text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_existing text;
BEGIN
  IF public.is_reserved_manual_income_category(_category) THEN
    SELECT category INTO v_existing FROM public.transactions WHERE id = _transaction;
    IF v_existing IS NULL
       OR lower(regexp_replace(trim(v_existing), '\s+', ' ', 'g'))
          <> lower(regexp_replace(trim(_category), '\s+', ' ', 'g')) THEN
      RAISE EXCEPTION 'Category "%" is reserved for system entries — use a different category name (for example "Other income")', trim(_category)
        USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN public.update_manual_income_0087_inner(
    _transaction, _category, _amount, _note, _method, _reason);
END;
$$;

REVOKE ALL ON FUNCTION public.add_manual_income(uuid, text, numeric, text, text)
  FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.update_manual_income(uuid, text, numeric, text, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_manual_income(uuid, text, numeric, text, text)
  TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_manual_income(uuid, text, numeric, text, text, text)
  TO authenticated;

-- Realtime: chat edits/deletes/read-ticks need UPDATE/DELETE events.
-- chat_messages was published in 0061; participants were not. Replica
-- identity FULL so DELETE/UPDATE payloads carry conversation/user ids.
ALTER TABLE public.chat_messages REPLICA IDENTITY FULL;
ALTER TABLE public.chat_participants REPLICA IDENTITY FULL;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
     WHERE pubname = 'supabase_realtime' AND schemaname = 'public'
       AND tablename = 'chat_participants'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.chat_participants;
  END IF;
END $$;

-- ============================================================================
-- Guard — fail loudly if any piece did not land (0084/0085 shape).
-- The finance index is the one deliberate exception: pre-existing
-- duplicates skip it with a WARNING (item 1), so here it only warns.
-- ============================================================================
DO $$
BEGIN
  IF to_regclass('public.finance_cases_one_active_per_sale') IS NULL THEN
    RAISE WARNING '0087: finance_cases_one_active_per_sale index is MISSING (duplicate active cases?) — see the 0087 header cleanup query, then re-run 0087';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'finance_cases'
       AND policyname = 'insert cases'
       AND with_check LIKE '%has_active_finance_case%'
  ) THEN
    RAISE EXCEPTION '0087 NOT APPLIED: finance_cases insert policy has no active-case guard';
  END IF;

  -- Chat column grants: allowed columns yes, identity columns no.
  IF NOT has_column_privilege('authenticated', 'public.chat_participants', 'muted', 'UPDATE')
     OR NOT has_column_privilege('authenticated', 'public.chat_participants', 'last_read_at', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.chat_participants', 'role', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.chat_participants', 'user_id', 'UPDATE') THEN
    RAISE EXCEPTION '0087 NOT APPLIED: chat_participants column UPDATE grants are wrong';
  END IF;
  IF NOT has_column_privilege('authenticated', 'public.chat_messages', 'body', 'UPDATE')
     OR NOT has_column_privilege('authenticated', 'public.chat_messages', 'deleted_at', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.chat_messages', 'sender_id', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.chat_messages', 'conversation_id', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.chat_messages', 'kind', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.chat_messages', 'created_at', 'UPDATE') THEN
    RAISE EXCEPTION '0087 NOT APPLIED: chat_messages column UPDATE grants are wrong';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = 'public.chat_messages'::regclass
       AND tgname = 'chat_messages_immutable_guard' AND NOT tgisinternal
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = 'public.chat_participants'::regclass
       AND tgname = 'chat_participants_immutable_guard' AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION '0087 NOT APPLIED: chat immutable triggers are missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'chat_participants'
       AND policyname = 'chat participants insert'
       AND with_check LIKE '%created_at%'
       AND with_check LIKE '%is_chat_admin%'
  ) THEN
    RAISE EXCEPTION '0087 NOT APPLIED: chat participants insert window is missing';
  END IF;

  -- Wrappers + inners: inners unreachable, wrappers authenticated-only.
  IF to_regprocedure('public.reset_admin_data_0087_inner(text,text)') IS NULL
     OR to_regprocedure('public.restore_admin_payload_0087_inner(jsonb,text)') IS NULL
     OR to_regprocedure('public.delete_sale_0087_inner(uuid,text,boolean)') IS NULL
     OR to_regprocedure('public.delete_purchase_0087_inner(uuid,text,boolean)') IS NULL
     OR to_regprocedure('public.delete_product_0087_inner(uuid,text)') IS NULL
     OR to_regprocedure('public.delete_inventory_item_0087_inner(uuid,text)') IS NULL
     OR to_regprocedure('public.adjust_inventory_0087_inner(uuid,text,text)') IS NULL
     OR to_regprocedure('public.apply_offline_op_0087_inner(uuid,text,jsonb,timestamptz,text,uuid)') IS NULL
     OR to_regprocedure('public.add_manual_income_0087_inner(uuid,text,numeric,text,text)') IS NULL THEN
    RAISE EXCEPTION '0087 NOT APPLIED: a renamed _0087_inner function is missing';
  END IF;
  IF has_function_privilege('authenticated', 'public.delete_sale_0087_inner(uuid,text,boolean)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.reset_admin_data_0087_inner(text,text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.restore_admin_payload_0087_inner(jsonb,text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.apply_offline_op_0087_inner(uuid,text,jsonb,timestamptz,text,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION '0087 NOT APPLIED: an _0087_inner function is still executable by authenticated';
  END IF;
  IF has_function_privilege('anon', 'public.reset_admin_data(text,text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.delete_sale(uuid,text,boolean)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.apply_offline_op(uuid,text,jsonb,timestamptz,text,uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.add_manual_income(uuid,text,numeric,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION '0087 NOT APPLIED: anon can execute a gated wrapper';
  END IF;
  IF pg_get_functiondef('public.delete_sale(uuid,text,boolean)'::regprocedure)
       NOT LIKE '%super_admin%'
     OR pg_get_functiondef('public.reset_admin_data(text,text)'::regprocedure)
       NOT LIKE '%super_admin%'
     OR pg_get_functiondef('public.restore_admin_payload(jsonb,text)'::regprocedure)
       NOT LIKE '%super_admin%' THEN
    RAISE EXCEPTION '0087 NOT APPLIED: a wrapper is missing its super_admin gate';
  END IF;

  -- admin_backups + any-role read policies.
  IF EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'admin_backups'
       AND policyname IN ('hq read admin backups', 'hq delete admin backups')
       AND coalesce(qual, '') NOT LIKE '%super_admin%'
  ) THEN
    RAISE EXCEPTION '0087 NOT APPLIED: admin_backups policies are not super_admin-only';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public'
       AND (tablename, policyname) IN (
         ('finance_partners', 'read partners'),
         ('suppliers', 'read suppliers'),
         ('app_settings', 'read settings'),
         ('products', 'read products')
       )
       AND coalesce(qual, '') NOT LIKE '%has_any_role%'
  ) THEN
    RAISE EXCEPTION '0087 NOT APPLIED: a read policy is missing the has_any_role gate';
  END IF;

  -- Bootstrap condition.
  IF pg_get_functiondef('public.handle_new_user()'::regprocedure)
       LIKE '%role = ''super_admin''%' THEN
    RAISE EXCEPTION '0087 NOT APPLIED: handle_new_user still bootstraps on missing super_admin';
  END IF;

  -- Recordings / push / manual income.
  IF pg_get_functiondef('public.record_call_recording(uuid,text,text,bigint,integer)'::regprocedure)
       LIKE '%ON CONFLICT (call_id, recorded_by) DO UPDATE%' THEN
    RAISE EXCEPTION '0087 NOT APPLIED: record_call_recording still upserts (first write must be final)';
  END IF;
  IF pg_get_functiondef('public.can_upload_call_recording(text)'::regprocedure)
       NOT LIKE '%answered_at%' THEN
    RAISE EXCEPTION '0087 NOT APPLIED: can_upload_call_recording has no answered/recent check';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = 'public.push_subscriptions'::regclass
       AND tgname = 'push_subscriptions_endpoint_allowlist' AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION '0087 NOT APPLIED: push endpoint allowlist trigger is missing';
  END IF;
  IF NOT public.is_allowed_push_endpoint('https://fcm.googleapis.com/fcm/send/abc')
     OR NOT public.is_allowed_push_endpoint('https://web.push.apple.com/Qabc')
     OR NOT public.is_allowed_push_endpoint('https://updates.push.services.mozilla.com/wpush/v2/abc')
     OR NOT public.is_allowed_push_endpoint('https://wns2-bl2p.notify.windows.com/w/?token=abc')
     OR public.is_allowed_push_endpoint('https://push.example/abc')
     OR public.is_allowed_push_endpoint('https://fcm.googleapis.com.evil.example/abc')
     OR public.is_allowed_push_endpoint('https://evil.example@fcm.googleapis.com/abc') THEN
    RAISE EXCEPTION '0087 NOT APPLIED: push endpoint allowlist accepts/rejects the wrong hosts';
  END IF;
  IF NOT public.is_reserved_manual_income_category(' Sales ')
     OR NOT public.is_reserved_manual_income_category('HQ  Deposit')
     OR NOT public.is_reserved_manual_income_category('finance_settlement')
     OR public.is_reserved_manual_income_category('Other income') THEN
    RAISE EXCEPTION '0087 NOT APPLIED: reserved manual-income category check is wrong';
  END IF;

  IF to_regclass('storage.objects') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
       WHERE schemaname = 'storage' AND tablename = 'objects'
         AND policyname = 'avatars read for staff'
         AND coalesce(qual, '') LIKE '%has_any_role%'
    ) THEN
      RAISE EXCEPTION '0087 NOT APPLIED: avatars SELECT policy has no staff-role gate';
    END IF;
  END IF;

  RAISE NOTICE '0087 guard: finance-case uniqueness, chat column grants/triggers, super-admin wrappers, any-role reads, offline window, recording finality, avatar/push/manual-income gates present';
END $$;
