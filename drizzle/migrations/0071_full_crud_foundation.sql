-- 0071 — full-CRUD Phase 1 foundation (plan §6 Phase 1, §5.2.1, §4.10).
--
-- Three pieces, all idempotent (a second run is a clean no-op):
--
--   (a) Realtime publication: the 20 money tables join supabase_realtime,
--       so an edit/delete on any of them reaches other devices without a
--       refresh (H-1). Same guarded pattern as 0061 (check
--       pg_publication_tables before adding). Until now publication adds
--       were a manual live step; after this migration none is needed.
--   (b) Damage GRANT fix: 0025 DROP FUNCTION'd mark_inventory_damaged and
--       restore_damaged_inventory and recreated them, but only granted
--       EXECUTE to adjust_inventory (0025:283-284) — the damage/restore
--       buttons fail with permission-denied. Both functions are
--       (uuid, text); the grants below match those signatures exactly.
--   (c) Shared audit helper audit_crud_edit(_action, _id, _old, _new,
--       _reason): every new Phase 1-7 RPC writes exactly one audit_logs
--       row through it, with details = {id, old, new, reason} (old/new
--       hold only the changed fields, per plan §2 / §8 risk 6 — never a
--       whole row). SECURITY DEFINER so the insert works the same way
--       the 0062/0070 RPCs' direct inserts do; the callers are
--       SECURITY DEFINER too, and auth.uid() is the caller in both cases.
--
-- User decisions (2026-12-10, settled): Super Admin only for every new
-- CRUD RPC; settled/paid records may be edited/deleted; every edit/delete
-- writes a full old→new audit_logs row.
-- The publication already exists in live Supabase (and the verify
-- harness creates it before applying migrations); 0061 assumes the
-- same, so no CREATE here.

-- ------------------------------------------------------- (a) publication
-- Guarded so a second run does not error on an already-added table
-- (0061 pattern). The 20 money tables of plan §5.2.1.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'sales') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.sales';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'sale_items') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.sale_items';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'customers') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.customers';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'inventory_items') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.inventory_items';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'purchases') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.purchases';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'purchase_items') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.purchase_items';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'purchase_payments') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.purchase_payments';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'transactions') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.transactions';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'finance_cases') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.finance_cases';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'finance_partner_ledger') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.finance_partner_ledger';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'expenses') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.expenses';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'installments') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.installments';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'installment_plans') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.installment_plans';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'daily_cash_records') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.daily_cash_records';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'products') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.products';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'suppliers') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.suppliers';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'service_cases') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.service_cases';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'stock_transfers') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.stock_transfers';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'transfer_items') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.transfer_items';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'purchase_orders') THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.purchase_orders';
  END IF;
END $$;

-- ------------------------------------------- (b) damage/restore EXECUTE
-- 0025 recreated these two with (uuid, text) signatures and granted
-- EXECUTE only to adjust_inventory. Both are SECURITY DEFINER, so the
-- grant is the only thing standing between the buttons and the work.
REVOKE ALL ON FUNCTION public.mark_inventory_damaged(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_inventory_damaged(uuid, text) TO authenticated;
REVOKE ALL ON FUNCTION public.restore_damaged_inventory(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_damaged_inventory(uuid, text) TO authenticated;

-- ------------------------------------------------- (c) shared audit helper
-- One audit_logs row per edit/delete: details = {id, old, new, reason}.
-- _old/_new hold only the changed fields (never a whole row). For a
-- delete _new is NULL; the row is still written so the deletion is
-- traceable. Matches the 0062 INSERT shape exactly
-- (user_id, action, details).
CREATE OR REPLACE FUNCTION public.audit_crud_edit(
  _action text, _id uuid, _old jsonb, _new jsonb, _reason text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), _action, jsonb_build_object(
    'id', _id, 'old', _old, 'new', _new, 'reason', nullif(trim(_reason), '')
  ));
END;
$$;

REVOKE ALL ON FUNCTION public.audit_crud_edit(text, uuid, jsonb, jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.audit_crud_edit(text, uuid, jsonb, jsonb, text) TO authenticated;

-- ----------------------------------------------------------------- guards
-- Fail loudly if any piece did not land, instead of silently passing
-- while the foundation is half-built.
DO $$
DECLARE
  v_missing text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'audit_crud_edit'
  ) THEN
    RAISE EXCEPTION '0071 NOT APPLIED: audit_crud_edit() is missing';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.mark_inventory_damaged(uuid, text)', 'EXECUTE') THEN
    RAISE EXCEPTION '0071 NOT APPLIED: mark_inventory_damaged() has no authenticated EXECUTE';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.restore_damaged_inventory(uuid, text)', 'EXECUTE') THEN
    RAISE EXCEPTION '0071 NOT APPLIED: restore_damaged_inventory() has no authenticated EXECUTE';
  END IF;
  SELECT string_agg(want.tablename, ', ') INTO v_missing
  FROM (
    VALUES ('sales'), ('sale_items'), ('customers'), ('inventory_items'),
           ('purchases'), ('purchase_items'), ('purchase_payments'),
           ('transactions'), ('finance_cases'), ('finance_partner_ledger'),
           ('expenses'), ('installments'), ('installment_plans'),
           ('daily_cash_records'), ('products'), ('suppliers'),
           ('service_cases'), ('stock_transfers'), ('transfer_items'),
           ('purchase_orders')
  ) AS want(tablename)
  LEFT JOIN pg_publication_tables AS p
    ON p.pubname = 'supabase_realtime'
    AND p.schemaname = 'public'
    AND p.tablename = want.tablename
  WHERE p.tablename IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '0071 NOT APPLIED: supabase_realtime is missing money table(s): %', v_missing;
  END IF;
  RAISE NOTICE '0071 guard: audit_crud_edit() + damage grants + 20 money tables in supabase_realtime present';
END $$;
