-- ============================================================================
-- 0089 — SalesnStock 360 backup / restore / reset v2 + nightly auto-backup
--
-- v1 (0031 + 0035-0038 wrappers) backed up 41 of 52 public tables as
-- JSON with an md5 checksum: chat, calls, call recordings, push
-- subscriptions, nightly reports/log and ALL storage objects were
-- missing, restore could be blocked by the installment-plan guard
-- trigger (0030, never bypassed), and factory reset left chat/calls/
-- recordings/push/nightly/storage behind.
--
-- v2 (this migration + src/lib/admin-backup*.ts + /api/admin-backup/*):
--   * Allowlist = ALL 51 application tables in FK insert order.
--     Excluded, documented: admin_backups (v1 history — no nested
--     backups) and the three 0089 staging tables below. The guard DO
--     block at the end FAILS this migration if any live public table
--     is in neither list, so a future table can never be silently
--     omitted from backups again.
--   * Export: backup_snapshot_create copies every allowlisted table
--     into staging inside ONE transaction (consistent point-in-time);
--     the server streams tables as NDJSON + every storage object
--     (chat-voice, chat-media, avatars, call-recordings,
--     nightly-reports) into a zip with a sha256 manifest.
--   * Restore: the zip is uploaded straight to the private
--     admin-backups bucket (signed URL, bypasses the 4.5MB serverless
--     body cap), validated + staged by the server, then
--     backup_import_apply replaces all 51 tables in ONE transaction:
--     user triggers disabled (incl. the 0030 installment guard and
--     chat immutable guards), FK-order inserts, chat_messages.reply_to
--     two-pass, actor profile/roles preserved, sequences fixed,
--     post-restore counts verified against staging or it rolls back.
--     Storage objects are re-uploaded by the server after the DB
--     commit, with per-object failures reported.
--   * Reset v2: explicit operational / master / factory table lists.
--     Factory also clears chat/calls/recordings/push/nightly, other
--     users' profiles/roles, v1 backup history, nightly + auto-backup
--     settings, and resets sequences — while always keeping the
--     acting Super Admin's profile, role and login.
--   * Nightly auto-backup (22:00 Dhaka): app_settings toggles +
--     'auto_backup' kind in nightly_delivery_log (0088 marker pattern:
--     claimed -> sent/failed, one per date, catch-up on app open).
--
-- SECURITY: every new RPC takes _actor explicitly because the server
-- calls them with the service role (auth.uid() is NULL there); each
-- re-checks the actor holds super_admin in user_roles. EXECUTE is
-- service_role only — anon/authenticated get nothing. Staging tables
-- are RLS-on with no client grants. The admin-backups bucket is
-- private with NO storage policies (signed URLs + service role only).
--
-- NOT in any backup (stated in the UI): Supabase Auth accounts /
-- passwords, server secrets/env, offline ops still queued on a device.
-- v1 JSON restore (restore_admin_payload / restore_admin_backup,
-- Super Admin only since 0087) is untouched and keeps working.
-- Idempotent: safe to re-run. NEVER test restore/reset on production.
-- ============================================================================

-- ------------------------------------------------------------ staging
CREATE TABLE IF NOT EXISTS public.admin_backup_snapshot_rows (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  snapshot_id uuid NOT NULL,
  table_name text NOT NULL,
  row_data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_backup_snapshot_rows_idx
  ON public.admin_backup_snapshot_rows (snapshot_id, table_name, id);

CREATE TABLE IF NOT EXISTS public.admin_backup_imports (
  id uuid PRIMARY KEY,
  actor uuid NOT NULL,
  label text,
  manifest jsonb NOT NULL,
  status text NOT NULL DEFAULT 'validated'
    CHECK (status IN ('validated', 'applied', 'storage_done', 'storage_failed', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  applied_at timestamptz
);

CREATE TABLE IF NOT EXISTS public.admin_backup_import_rows (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  import_id uuid NOT NULL REFERENCES public.admin_backup_imports(id) ON DELETE CASCADE,
  table_name text NOT NULL,
  row_data jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_backup_import_rows_idx
  ON public.admin_backup_import_rows (import_id, table_name, id);

ALTER TABLE public.admin_backup_snapshot_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_backup_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_backup_import_rows ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.admin_backup_snapshot_rows FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.admin_backup_imports FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.admin_backup_import_rows FROM PUBLIC, anon, authenticated;

-- ------------------------------------------- auto-backup settings/log
ALTER TABLE public.app_settings
  ADD COLUMN IF NOT EXISTS auto_backup_telegram_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS auto_backup_local_enabled boolean NOT NULL DEFAULT true;

ALTER TABLE public.nightly_delivery_log
  DROP CONSTRAINT IF EXISTS nightly_delivery_log_kind_check;
ALTER TABLE public.nightly_delivery_log
  ADD CONSTRAINT nightly_delivery_log_kind_check
  CHECK (kind IN ('boss_summary', 'nightly_reports', 'monthly_reports', 'auto_backup'));

-- ------------------------------------------------- private bucket
-- Restore uploads + nightly auto-backup zips. No size cap here beyond
-- the project limit; no mime restriction (zip + zip parts). Private,
-- and deliberately NO storage.objects policies: only the service
-- role and short-lived signed URLs can touch it.
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    EXECUTE $sql$
      INSERT INTO storage.buckets (id, name, public)
      VALUES ('admin-backups', 'admin-backups', false)
      ON CONFLICT (id) DO UPDATE SET public = false
    $sql$;
  END IF;
END $$;

-- ------------------------------------------------------------ helpers
-- The 51 allowlisted tables in FK-safe INSERT order. Must match
-- BACKUP_TABLES in src/lib/admin-backup.ts (completeness test).
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log'] $$;

CREATE OR REPLACE FUNCTION public.backup_v2_assert_actor(_actor uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF _actor IS NULL OR NOT public.has_role(_actor, 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can use backup, restore and reset'
      USING ERRCODE = '42501';
  END IF;
END;
$$;

-- Disable every USER trigger (not FK/constraint triggers) on the
-- given tables; returns 'table.trigger' names that were enabled so
-- exactly those can be re-enabled. This is what bypasses the 0030
-- installment-plan guard, chat immutable guards, inventory movement
-- recorder etc. during restore/reset. Runs inside the caller's
-- transaction: any failure rolls the ALTERs back too.
CREATE OR REPLACE FUNCTION public.backup_v2_disable_user_triggers(_tables text[])
RETURNS text[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r record;
  v_disabled text[] := '{}';
BEGIN
  FOR r IN
    SELECT c.relname AS table_name, t.tgname AS trigger_name
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = ANY (_tables)
      AND NOT t.tgisinternal
      AND t.tgenabled <> 'D'
  LOOP
    EXECUTE format('ALTER TABLE public.%I DISABLE TRIGGER %I', r.table_name, r.trigger_name);
    v_disabled := v_disabled || (r.table_name || '.' || r.trigger_name);
  END LOOP;
  RETURN v_disabled;
END;
$$;

CREATE OR REPLACE FUNCTION public.backup_v2_enable_user_triggers(_disabled text[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item text;
BEGIN
  FOREACH v_item IN ARRAY coalesce(_disabled, '{}') LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE TRIGGER %I',
      split_part(v_item, '.', 1), split_part(v_item, '.', 2));
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.backup_v2_counts(_tables text[])
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_table text;
  v_count bigint;
  v_result jsonb := '{}'::jsonb;
BEGIN
  FOREACH v_table IN ARRAY _tables LOOP
    EXECUTE format('SELECT count(*) FROM public.%I', v_table) INTO v_count;
    v_result := v_result || jsonb_build_object(v_table, v_count);
  END LOOP;
  RETURN v_result;
END;
$$;

-- ------------------------------------------------------------- export
-- One-transaction consistent snapshot of all 51 tables into staging.
-- Also prunes staging older than a day and v1 admin_backups history
-- to the 50 most recent (history was previously unpruned).
CREATE OR REPLACE FUNCTION public.backup_snapshot_create(_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '10min'
AS $$
DECLARE
  v_snapshot uuid := gen_random_uuid();
  v_table text;
  v_counts jsonb := '{}'::jsonb;
  v_count bigint;
  v_total bigint := 0;
BEGIN
  PERFORM public.backup_v2_assert_actor(_actor);

  DELETE FROM public.admin_backup_snapshot_rows
   WHERE created_at < now() - interval '1 day';
  DELETE FROM public.admin_backup_imports
   WHERE created_at < now() - interval '1 day' AND status <> 'applied';
  DELETE FROM public.admin_backups
   WHERE id NOT IN (SELECT id FROM public.admin_backups
                     ORDER BY created_at DESC LIMIT 50);

  FOREACH v_table IN ARRAY public.backup_v2_tables() LOOP
    EXECUTE format(
      'INSERT INTO public.admin_backup_snapshot_rows(snapshot_id, table_name, row_data)
       SELECT $1, $2, to_jsonb(t) FROM public.%I t', v_table)
      USING v_snapshot, v_table;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_counts := v_counts || jsonb_build_object(v_table, v_count);
    v_total := v_total + v_count;
  END LOOP;

  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (_actor, 'backup_snapshot_create',
          jsonb_build_object('snapshot', v_snapshot, 'rows', v_total));

  RETURN jsonb_build_object(
    'snapshot_id', v_snapshot,
    'counts', v_counts,
    'total_rows', v_total,
    'created_at', now());
END;
$$;

CREATE OR REPLACE FUNCTION public.backup_snapshot_drop(_actor uuid, _snapshot_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public.backup_v2_assert_actor(_actor);
  DELETE FROM public.admin_backup_snapshot_rows WHERE snapshot_id = _snapshot_id;
  RETURN true;
END;
$$;

-- Which of these user ids have no Supabase Auth account? Restore
-- preview uses it to warn BEFORE anything is replaced (profiles and
-- user_roles FK to auth.users; passwords are never in a backup).
CREATE OR REPLACE FUNCTION public.backup_missing_auth_users(_actor uuid, _ids uuid[])
RETURNS uuid[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_missing uuid[];
BEGIN
  PERFORM public.backup_v2_assert_actor(_actor);
  SELECT coalesce(array_agg(DISTINCT i), '{}')
    INTO v_missing
    FROM unnest(coalesce(_ids, '{}')) AS i
   WHERE NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = i);
  RETURN v_missing;
END;
$$;

-- ------------------------------------------------------------ restore
-- Replace ALL 51 tables from a validated, staged import in one
-- transaction. The server validates the zip (manifest, sha256,
-- counts, schema version, missing Auth users) and stages rows first;
-- this function is the atomic apply. Storage objects are re-uploaded
-- by the server after this commits.
CREATE OR REPLACE FUNCTION public.backup_import_apply(
  _actor uuid, _import_id uuid, _confirmation text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '10min'
AS $$
DECLARE
  v_import public.admin_backup_imports;
  v_tables text[] := public.backup_v2_tables();
  v_table text;
  v_disabled text[];
  v_actor_profile public.profiles;
  v_actor_roles public.app_role[];
  v_staged jsonb := '{}'::jsonb;
  v_counts jsonb;
  v_count bigint;
  v_total bigint := 0;
  v_seq_sales bigint;
  v_seq_purchases bigint;
  v_seq_movements bigint;
  v_max bigint;
BEGIN
  PERFORM public.backup_v2_assert_actor(_actor);
  IF trim(coalesce(_confirmation, '')) <> 'RESTORE' THEN
    RAISE EXCEPTION 'Type RESTORE exactly to confirm backup restoration';
  END IF;
  SELECT * INTO v_import FROM public.admin_backup_imports WHERE id = _import_id;
  IF v_import.id IS NULL THEN RAISE EXCEPTION 'Restore session not found; upload and validate the backup again'; END IF;
  IF v_import.actor <> _actor THEN
    RAISE EXCEPTION 'This restore session belongs to another Super Admin' USING ERRCODE = '42501';
  END IF;
  IF v_import.status <> 'validated' THEN
    RAISE EXCEPTION 'This restore session was already applied or failed; upload the backup again';
  END IF;

  -- Every allowlisted table must be staged (even when empty the
  -- server stages a marker row count via the manifest; here we count
  -- actual staged rows and compare after insert).
  FOREACH v_table IN ARRAY v_tables LOOP
    SELECT count(*) INTO v_count
      FROM public.admin_backup_import_rows
     WHERE import_id = _import_id AND table_name = v_table;
    v_staged := v_staged || jsonb_build_object(v_table, v_count);
  END LOOP;
  IF EXISTS (SELECT 1 FROM public.admin_backup_import_rows
              WHERE import_id = _import_id
                AND table_name <> ALL (v_tables)) THEN
    RAISE EXCEPTION 'Staged restore contains an unknown table';
  END IF;

  SELECT * INTO v_actor_profile FROM public.profiles WHERE id = _actor;
  SELECT array_agg(role) INTO v_actor_roles
    FROM public.user_roles WHERE user_id = _actor;
  SELECT last_value INTO v_seq_sales FROM public.sales_seq_no_seq;
  SELECT last_value INTO v_seq_purchases FROM public.purchases_seq_no_seq;
  EXECUTE format('SELECT last_value FROM %s',
                 pg_get_serial_sequence('public.inventory_movements', 'seq'))
    INTO v_seq_movements;

  v_disabled := public.backup_v2_disable_user_triggers(v_tables);

  EXECUTE 'TRUNCATE TABLE ' ||
    (SELECT string_agg(format('public.%I', t), ', ') FROM unnest(v_tables) AS t) ||
    ' CASCADE';

  FOREACH v_table IN ARRAY v_tables LOOP
    IF v_table = 'chat_messages' THEN
      -- reply_to is a self-FK: insert with NULL, patch in pass two.
      INSERT INTO public.chat_messages
      SELECT (jsonb_populate_record(NULL::public.chat_messages,
                row_data || '{"reply_to": null}'::jsonb)).*
        FROM public.admin_backup_import_rows
       WHERE import_id = _import_id AND table_name = 'chat_messages';
      UPDATE public.chat_messages m
         SET reply_to = (r.row_data->>'reply_to')::uuid
        FROM public.admin_backup_import_rows r
       WHERE r.import_id = _import_id
         AND r.table_name = 'chat_messages'
         AND (r.row_data->>'id')::uuid = m.id
         AND r.row_data->>'reply_to' IS NOT NULL
         AND EXISTS (SELECT 1 FROM public.chat_messages p
                      WHERE p.id = (r.row_data->>'reply_to')::uuid);
    ELSIF v_table = 'inventory_movements' THEN
      INSERT INTO public.inventory_movements OVERRIDING SYSTEM VALUE
      SELECT (jsonb_populate_record(NULL::public.inventory_movements, row_data)).*
        FROM public.admin_backup_import_rows
       WHERE import_id = _import_id AND table_name = 'inventory_movements';
    ELSE
      EXECUTE format(
        'INSERT INTO public.%I
         SELECT (jsonb_populate_record(NULL::public.%I, row_data)).*
           FROM public.admin_backup_import_rows
          WHERE import_id = $1 AND table_name = $2', v_table, v_table)
        USING _import_id, v_table;
    END IF;
  END LOOP;

  -- The actor can never be locked out by their own restore: put
  -- their profile/roles back if the backup predates them, and make
  -- sure super_admin survives whatever the backup contained.
  IF v_actor_profile.id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = _actor) THEN
    INSERT INTO public.profiles
    SELECT (jsonb_populate_record(NULL::public.profiles,
              to_jsonb(v_actor_profile) || jsonb_build_object('branch_id',
                CASE WHEN EXISTS (SELECT 1 FROM public.branches b
                                   WHERE b.id = v_actor_profile.branch_id)
                     THEN to_jsonb(v_actor_profile.branch_id)
                     ELSE 'null'::jsonb END))).*;
  END IF;
  IF coalesce(array_length(v_actor_roles, 1), 0) > 0 THEN
    INSERT INTO public.user_roles(user_id, role)
    SELECT _actor, unnest(v_actor_roles)
    ON CONFLICT (user_id, role) DO NOTHING;
  END IF;
  INSERT INTO public.user_roles(user_id, role)
  VALUES (_actor, 'super_admin')
  ON CONFLICT (user_id, role) DO NOTHING;

  -- Sequences: never reuse a number that existed before or in the
  -- backup (invoice/doc numbers must stay unique across a restore).
  SELECT GREATEST(coalesce(max(seq_no), 0), coalesce(v_seq_sales, 0))
    INTO v_max FROM public.sales;
  PERFORM setval('public.sales_seq_no_seq', GREATEST(v_max, 1), v_max > 0);
  SELECT GREATEST(coalesce(max(seq_no), 0), coalesce(v_seq_purchases, 0))
    INTO v_max FROM public.purchases;
  PERFORM setval('public.purchases_seq_no_seq', GREATEST(v_max, 1), v_max > 0);
  SELECT GREATEST(coalesce(max(seq), 0), coalesce(v_seq_movements, 0))
    INTO v_max FROM public.inventory_movements;
  PERFORM setval(pg_get_serial_sequence('public.inventory_movements', 'seq')::regclass,
                 GREATEST(v_max, 1), v_max > 0);

  -- Verify before commit: restored counts must equal staged counts
  -- (actor-preservation rows are the only allowed extras).
  v_counts := public.backup_v2_counts(v_tables);
  FOREACH v_table IN ARRAY v_tables LOOP
    IF v_table IN ('profiles', 'user_roles') THEN
      IF (v_counts->>v_table)::bigint < (v_staged->>v_table)::bigint THEN
        RAISE EXCEPTION 'Restore verification failed for %: % restored, % in backup',
          v_table, v_counts->>v_table, v_staged->>v_table;
      END IF;
    ELSIF (v_counts->>v_table)::bigint <> (v_staged->>v_table)::bigint THEN
      RAISE EXCEPTION 'Restore verification failed for %: % restored, % in backup',
        v_table, v_counts->>v_table, v_staged->>v_table;
    END IF;
    v_total := v_total + (v_staged->>v_table)::bigint;
  END LOOP;

  PERFORM public.backup_v2_enable_user_triggers(v_disabled);

  UPDATE public.admin_backup_imports
     SET status = 'applied', applied_at = now()
   WHERE id = _import_id;
  DELETE FROM public.admin_backup_import_rows WHERE import_id = _import_id;

  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (_actor, 'restore_admin_backup_v2',
          jsonb_build_object('import', _import_id, 'rows', v_total,
                             'label', v_import.label,
                             'backup_created_at', v_import.manifest->>'createdAt'));

  RETURN jsonb_build_object('status', 'restored', 'counts', v_counts,
                            'total_rows', v_total);
END;
$$;

-- -------------------------------------------------------------- reset
-- Explicit scopes (mirror RESET_SCOPE_TABLES in admin-backup.ts):
--   operational: transactions + customers; keeps master data, users,
--     settings, chat/calls/recordings, push, nightly.
--   master: + employees/products/suppliers/partners/branches/nightly.
--   factory: + chat/calls/recordings/push, other profiles/roles, v1
--     backup history, settings defaults (nightly + auto-backup off),
--     sequences reset. Actor profile/role/login always survive.
-- Storage objects are purged by the server (explicit opt-in), not SQL.
CREATE OR REPLACE FUNCTION public.reset_admin_data_v2(
  _actor uuid, _scope text, _confirmation text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '10min'
AS $$
DECLARE
  v_scope text := lower(trim(coalesce(_scope, '')));
  v_all text[] := public.backup_v2_tables();
  v_clear text[];
  v_table text;
  v_disabled text[];
  v_before jsonb;
  v_after jsonb;
BEGIN
  PERFORM public.backup_v2_assert_actor(_actor);
  IF v_scope NOT IN ('operational', 'master', 'factory') THEN
    RAISE EXCEPTION 'Invalid reset scope';
  END IF;
  IF trim(coalesce(_confirmation, '')) <> upper(v_scope) THEN
    RAISE EXCEPTION 'Type % exactly to confirm reset', upper(v_scope);
  END IF;

  v_clear := CASE v_scope
    WHEN 'operational' THEN ARRAY['customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs']
    WHEN 'master' THEN ARRAY['customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'employees', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'employees', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions']
  END;

  v_before := public.backup_v2_counts(v_all);
  v_disabled := public.backup_v2_disable_user_triggers(
    v_clear || ARRAY['profiles', 'user_roles', 'app_settings']);

  IF v_scope IN ('master', 'factory') THEN
    UPDATE public.profiles SET branch_id = NULL WHERE branch_id IS NOT NULL;
  END IF;

  -- Delete children before parents: reverse FK insert order.
  FOR v_table IN
    SELECT t FROM unnest(v_all) WITH ORDINALITY AS u(t, ord)
     WHERE t = ANY (v_clear)
     ORDER BY ord DESC
  LOOP
    EXECUTE format('DELETE FROM public.%I', v_table);
  END LOOP;

  IF v_scope = 'factory' THEN
    DELETE FROM public.user_roles WHERE user_id <> _actor;
    DELETE FROM public.profiles WHERE id <> _actor;
    UPDATE public.profiles SET branch_id = NULL WHERE id = _actor;
    INSERT INTO public.user_roles(user_id, role)
    VALUES (_actor, 'super_admin')
    ON CONFLICT (user_id, role) DO NOTHING;
    DELETE FROM public.admin_backups;
    INSERT INTO public.app_settings(id, company_name)
    VALUES (1, 'Dealer ERP')
    ON CONFLICT (id) DO UPDATE SET
      company_name = 'Dealer ERP',
      tagline = NULL,
      logo_url = NULL,
      phone = NULL,
      address = NULL,
      invoice_footer = NULL,
      default_print_lang = 'en',
      allow_staff_product_creation = false,
      allow_staff_purchasing = false,
      nightly_time = '22:00',
      nightly_email = NULL,
      nightly_telegram_chat_id = NULL,
      nightly_email_enabled = false,
      nightly_telegram_enabled = false,
      auto_backup_telegram_enabled = false,
      auto_backup_local_enabled = false,
      updated_at = now();
    PERFORM setval('public.sales_seq_no_seq', 1, false);
    PERFORM setval('public.purchases_seq_no_seq', 1, false);
    PERFORM setval(pg_get_serial_sequence('public.inventory_movements', 'seq')::regclass,
                   1, false);
  END IF;

  PERFORM public.backup_v2_enable_user_triggers(v_disabled);

  v_after := public.backup_v2_counts(v_all);
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (_actor, 'reset_admin_data_v2',
          jsonb_build_object('scope', v_scope, 'before', v_before,
                             'cleared_tables', to_jsonb(v_clear)));

  RETURN jsonb_build_object('status', 'reset', 'scope', v_scope,
                            'before', v_before, 'after', v_after,
                            'cleared_tables', to_jsonb(v_clear));
END;
$$;

-- ---------------------------------------------------------- privileges
-- Service role only. The server authenticates the Super Admin JWT
-- first, then passes _actor; these functions re-check the role.
REVOKE ALL ON FUNCTION public.backup_v2_tables() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.backup_v2_assert_actor(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.backup_v2_disable_user_triggers(text[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.backup_v2_enable_user_triggers(text[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.backup_v2_counts(text[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.backup_snapshot_create(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.backup_snapshot_drop(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.backup_missing_auth_users(uuid, uuid[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.backup_import_apply(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reset_admin_data_v2(uuid, text, text) FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
  v_fn text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    FOREACH v_fn IN ARRAY ARRAY[
      'public.backup_v2_tables()',
      'public.backup_v2_assert_actor(uuid)',
      'public.backup_v2_disable_user_triggers(text[])',
      'public.backup_v2_enable_user_triggers(text[])',
      'public.backup_v2_counts(text[])',
      'public.backup_snapshot_create(uuid)',
      'public.backup_snapshot_drop(uuid, uuid)',
      'public.backup_missing_auth_users(uuid, uuid[])',
      'public.backup_import_apply(uuid, uuid, text)',
      'public.reset_admin_data_v2(uuid, text, text)']
    LOOP
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_fn);
    END LOOP;
    EXECUTE 'GRANT ALL ON public.admin_backup_snapshot_rows TO service_role';
    EXECUTE 'GRANT ALL ON public.admin_backup_imports TO service_role';
    EXECUTE 'GRANT ALL ON public.admin_backup_import_rows TO service_role';
  END IF;
END $$;

-- --------------------------------------------------------------- guard
DO $$
DECLARE
  v_unclassified text;
  v_missing text;
BEGIN
  -- Every live public table must be classified: allowlisted for
  -- backup, or explicitly excluded with a documented reason.
  SELECT string_agg(c.relname, ', ') INTO v_unclassified
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'r'
     AND c.relname <> ALL (public.backup_v2_tables())
     AND c.relname NOT IN ('admin_backups',
                           'admin_backup_snapshot_rows',
                           'admin_backup_imports',
                           'admin_backup_import_rows');
  IF v_unclassified IS NOT NULL THEN
    RAISE EXCEPTION '0089 NOT APPLIED: unclassified public tables would be omitted from backups: %',
      v_unclassified;
  END IF;

  SELECT string_agg(t, ', ') INTO v_missing
    FROM unnest(public.backup_v2_tables()) AS t
   WHERE to_regclass('public.' || t) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '0089 NOT APPLIED: allowlisted tables missing: %', v_missing;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('admin_backup_snapshot_rows',
                         'admin_backup_imports',
                         'admin_backup_import_rows')
       AND NOT c.relrowsecurity
  ) THEN
    RAISE EXCEPTION '0089 NOT APPLIED: staging table RLS is not enabled';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.role_table_grants
     WHERE table_schema = 'public'
       AND table_name IN ('admin_backup_snapshot_rows',
                          'admin_backup_imports',
                          'admin_backup_import_rows')
       AND grantee IN ('anon', 'authenticated', 'PUBLIC')
  ) THEN
    RAISE EXCEPTION '0089 NOT APPLIED: client grants present on backup staging tables';
  END IF;

  IF has_function_privilege('authenticated', 'public.backup_import_apply(uuid,uuid,text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.reset_admin_data_v2(uuid,text,text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.backup_snapshot_create(uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.backup_import_apply(uuid,uuid,text)', 'EXECUTE') THEN
    RAISE EXCEPTION '0089 NOT APPLIED: backup v2 RPCs must be service_role only';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'app_settings'
       AND column_name IN ('auto_backup_telegram_enabled', 'auto_backup_local_enabled')
     GROUP BY table_name HAVING count(*) = 2
  ) THEN
    RAISE EXCEPTION '0089 NOT APPLIED: auto-backup settings columns missing';
  END IF;

  IF to_regclass('storage.buckets') IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM storage.buckets
                    WHERE id = 'admin-backups' AND public = false) THEN
      RAISE EXCEPTION '0089 NOT APPLIED: private admin-backups bucket missing';
    END IF;
  END IF;

  RAISE NOTICE '0089 guard: 51-table allowlist classified, staging private, RPCs service_role only, bucket + auto-backup settings present';
END $$;
