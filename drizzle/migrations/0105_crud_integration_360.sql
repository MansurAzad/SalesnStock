-- 0105: Full forms/lists CRUD + new-system integration completion.
--
-- Additive only. Accounts/Daily Cash untouched.
--
-- Gaps closed here (audit 2026-12-24):
--  1. Policy accruals went stale when a sale was EDITED (cash-sale
--     discount edit, one-IMEI swap, partner-sale edit, retailer-credit
--     discount edit) or un-returned: record_policy_accruals_for_sale is
--     insert-only, so amounts/IMEIs never followed the edit. A recalc
--     function + triggers now keep PENDING, unclaimed, unsettled,
--     non-cashback-given accruals in step with the sale; locked
--     accruals (claimed / settled / cashback given / income recognised)
--     are never money-changed by an edit — they are FLAGGED with the
--     variance instead. POS sale creation is not touched (no INSERT
--     trigger; a sale with no accruals yet stays untouched, so the
--     best-effort POS recording and the Policy-page manual calculate
--     keep their exact current behaviour).
--  2. Customer-credit (বাকি) sales had no edit at all. Super Admin can
--     now correct discount + due date with a reason (audit-logged),
--     guarded so the new total can never drop below money already
--     collected / written off. The recalc trigger above then also
--     re-prices that sale's pending policy accruals.
--  3. Sale-list due badges need per-invoice due without leaking বাকি
--     to branch managers: sale_due_badges returns rows only for the
--     same roles customer_dues already admits credit rows to
--     (super_admin, dealer_admin, owner, auditor, accountant).
--  4. Customer-due follow-ups could be created/read but never corrected
--     or removed: Super Admin update/delete with reason + audit.
--  5. Employees could be deactivated but never deleted; retailers had
--     hold/block but no delete. Super Admin delete with reason + audit,
--     refused while history exists (payroll/attendance for employees;
--     sales/collections/ledger for retailers).
--  6. Policy: a draft claim could not be deleted and a manual accrual
--     could not be corrected/removed. Super Admin delete of a claim
--     with no money moved (accruals return to pending, unlinked) and
--     Super Admin edit/delete of a pending, unclaimed, unsettled
--     MANUAL accrual, all reason + audit.
--
-- Every new RPC is SECURITY DEFINER, Super Admin only (except the
-- read-only badge helper, role-gated inside), reason-required where it
-- changes money/history, and audit-logged. Idempotent: safe to re-run.

-- ---------------------------------------------------------------
-- 1. Policy accrual recalculation on sale edit / un-return
-- ---------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.policy_recalc_sale_accruals(
  _sale uuid, _reason text DEFAULT 'Sale edited')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  s public.sales%ROWTYPE;
  v_updated integer := 0;
  v_reversed integer := 0;
  v_created integer := 0;
  v_flagged integer := 0;
  v_had_accruals boolean;
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale;
  IF NOT FOUND OR s.status = 'returned' THEN
    RETURN jsonb_build_object('updated', 0, 'reversed', 0,
                              'created', 0, 'flagged', 0);
  END IF;
  v_had_accruals := EXISTS (
    SELECT 1 FROM public.policy_accruals WHERE sale_id = _sale);
  IF NOT v_had_accruals THEN
    RETURN jsonb_build_object('updated', 0, 'reversed', 0,
                              'created', 0, 'flagged', 0);
  END IF;

  -- Locked accruals: never change the money, flag the variance.
  WITH lines AS (SELECT * FROM public.policy_compute_sale_lines(_sale)),
  flagged AS (
    UPDATE public.policy_accruals a
       SET flagged = true,
           flag_reason = 'Sale edited — accrual variance: was '
             || a.amount::text || ', now '
             || coalesce(l.amount::text, '0 (no longer earned)'),
           updated_at = now()
      FROM public.policy_accruals a2
      LEFT JOIN lines l
        ON l.policy_id = a2.policy_id
       AND l.sale_item_id IS NOT DISTINCT FROM a2.sale_item_id
       AND l.beneficiary = a2.beneficiary
     WHERE a.id = a2.id
       AND a2.sale_id = _sale
       AND a2.status NOT IN ('reversed', 'rejected')
       AND (a2.status <> 'pending' OR a2.claim_id IS NOT NULL
            OR a2.cashback_given
            OR coalesce(a2.settled_amount, 0) > 0
            OR coalesce(a2.brand_received_amount, 0) > 0
            OR coalesce(a2.paid_out_amount, 0) > 0
            OR coalesce(a2.income_recognized_amount, 0) <> 0)
       AND (l.policy_id IS NULL OR l.amount <> a2.amount)
    RETURNING a.id)
  SELECT count(*) INTO v_flagged FROM flagged;

  -- Pending unlocked accruals no longer earned: reverse them.
  WITH lines AS (SELECT * FROM public.policy_compute_sale_lines(_sale)),
  reversed AS (
    UPDATE public.policy_accruals a
       SET status = 'reversed',
           note = coalesce(a.note || ' · ', '')
                  || 'Auto-reversed: ' || _reason,
           updated_at = now()
     WHERE a.sale_id = _sale
       AND a.status = 'pending' AND a.claim_id IS NULL
       AND NOT a.cashback_given
       AND coalesce(a.settled_amount, 0) = 0
       AND coalesce(a.brand_received_amount, 0) = 0
       AND coalesce(a.paid_out_amount, 0) = 0
       AND coalesce(a.income_recognized_amount, 0) = 0
       AND NOT EXISTS (
             SELECT 1 FROM lines l
              WHERE l.policy_id = a.policy_id
                AND l.sale_item_id IS NOT DISTINCT FROM a.sale_item_id
                AND l.beneficiary = a.beneficiary)
    RETURNING a.id)
  SELECT count(*) INTO v_reversed FROM reversed;

  -- Pending unlocked accruals still earned: follow the edited sale.
  WITH lines AS (SELECT * FROM public.policy_compute_sale_lines(_sale)),
  updated AS (
    UPDATE public.policy_accruals a
       SET amount = l.amount,
           imei = l.imei,
           brand = l.brand,
           funder = l.funder,
           sr_route = l.sr_route,
           sr_user_id = CASE WHEN l.beneficiary IN ('sr', 'salesman')
                             THEN s.sr_user_id ELSE a.sr_user_id END,
           retailer_id = CASE WHEN l.beneficiary = 'retailer'
                              THEN s.retailer_id ELSE a.retailer_id END,
           customer_id = CASE WHEN l.beneficiary = 'customer'
                              THEN s.customer_id ELSE a.customer_id END,
           flagged = CASE WHEN a.flag_reason LIKE 'Sale edited%'
                          THEN false ELSE a.flagged END,
           flag_reason = CASE WHEN a.flag_reason LIKE 'Sale edited%'
                              THEN NULL ELSE a.flag_reason END,
           updated_at = now()
      FROM lines l
     WHERE a.sale_id = _sale
       AND a.status = 'pending' AND a.claim_id IS NULL
       AND NOT a.cashback_given
       AND coalesce(a.settled_amount, 0) = 0
       AND coalesce(a.brand_received_amount, 0) = 0
       AND coalesce(a.paid_out_amount, 0) = 0
       AND coalesce(a.income_recognized_amount, 0) = 0
       AND l.policy_id = a.policy_id
       AND l.sale_item_id IS NOT DISTINCT FROM a.sale_item_id
       AND l.beneficiary = a.beneficiary
       AND (a.amount <> l.amount
            OR a.imei IS DISTINCT FROM l.imei)
    RETURNING a.id)
  SELECT count(*) INTO v_updated FROM updated;

  -- Newly earned lines (item swap to a policy model, un-return):
  -- insert pending. Cashback lines are never invented by an edit —
  -- cashback enters only when actually given (POS / record_cashback).
  WITH lines AS (
    SELECT * FROM public.policy_compute_sale_lines(_sale)
     WHERE NOT is_cashback),
  inserted AS (
    INSERT INTO public.policy_accruals (
      policy_id, sale_id, sale_item_id, imei, branch_id, brand,
      beneficiary, funder, sr_user_id, retailer_id, customer_id,
      amount, sale_date, sr_route, created_by)
    SELECT l.policy_id, s.id, l.sale_item_id, l.imei, s.branch_id,
           l.brand, l.beneficiary, l.funder,
           CASE WHEN l.beneficiary IN ('sr', 'salesman')
                THEN s.sr_user_id END,
           CASE WHEN l.beneficiary = 'retailer' THEN s.retailer_id END,
           CASE WHEN l.beneficiary = 'customer' THEN s.customer_id END,
           l.amount,
           (s.created_at AT TIME ZONE 'Asia/Dhaka')::date,
           l.sr_route, auth.uid()
      FROM lines l
     WHERE (l.beneficiary NOT IN ('sr', 'salesman')
            OR s.sr_user_id IS NOT NULL)
       AND NOT EXISTS (
             SELECT 1 FROM public.policy_accruals a
              WHERE a.sale_id = _sale
                AND a.policy_id = l.policy_id
                AND a.sale_item_id IS NOT DISTINCT FROM l.sale_item_id
                AND a.beneficiary = l.beneficiary
                AND a.status NOT IN ('reversed', 'rejected'))
     ON CONFLICT DO NOTHING
    RETURNING id)
  SELECT count(*) INTO v_created FROM inserted;

  IF v_updated + v_reversed + v_created + v_flagged > 0 THEN
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'policy_recalc_sale_accruals',
            jsonb_build_object('sale', s.id, 'invoice', s.invoice_no,
                               'reason', _reason,
                               'updated', v_updated,
                               'reversed', v_reversed,
                               'created', v_created,
                               'flagged', v_flagged));
  END IF;
  RETURN jsonb_build_object('updated', v_updated,
                            'reversed', v_reversed,
                            'created', v_created,
                            'flagged', v_flagged);
END $$;
REVOKE ALL ON FUNCTION public.policy_recalc_sale_accruals(uuid, text)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.policy_recalc_on_sale_edit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF NEW.status = 'returned' THEN
    RETURN NEW;  -- the return trigger owns that path
  END IF;
  IF OLD.status = 'returned'
     OR OLD.discount IS DISTINCT FROM NEW.discount
     OR OLD.total IS DISTINCT FROM NEW.total
     OR OLD.subtotal IS DISTINCT FROM NEW.subtotal
     OR OLD.sale_type IS DISTINCT FROM NEW.sale_type
     OR OLD.customer_id IS DISTINCT FROM NEW.customer_id
     OR OLD.retailer_id IS DISTINCT FROM NEW.retailer_id
     OR OLD.sr_user_id IS DISTINCT FROM NEW.sr_user_id THEN
    PERFORM public.policy_recalc_sale_accruals(
      NEW.id,
      CASE WHEN OLD.status = 'returned' THEN 'Sale un-returned'
           ELSE 'Sale edited' END);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.policy_recalc_on_sale_edit()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS tr_policy_recalc_on_sale_edit ON public.sales;
CREATE TRIGGER tr_policy_recalc_on_sale_edit
  AFTER UPDATE OF discount, total, subtotal, sale_type, customer_id,
    retailer_id, sr_user_id, status ON public.sales
  FOR EACH ROW EXECUTE FUNCTION public.policy_recalc_on_sale_edit();

CREATE OR REPLACE FUNCTION public.policy_recalc_on_sale_item_edit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  PERFORM public.policy_recalc_sale_accruals(
    coalesce(NEW.sale_id, OLD.sale_id), 'Sale item edited');
  RETURN coalesce(NEW, OLD);
END $$;
REVOKE ALL ON FUNCTION public.policy_recalc_on_sale_item_edit()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS tr_policy_recalc_on_sale_item_edit
  ON public.sale_items;
CREATE TRIGGER tr_policy_recalc_on_sale_item_edit
  AFTER UPDATE OF item_id, price OR DELETE ON public.sale_items
  FOR EACH ROW EXECUTE FUNCTION public.policy_recalc_on_sale_item_edit();

-- ---------------------------------------------------------------
-- 2. Customer-credit (বাকি) sale edit — Super Admin, reason, audit
-- ---------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_customer_credit_sale(
  _sale uuid, _discount numeric, _due_date date, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  s public.sales%ROWTYPE;
  v_new_total numeric;
  v_writeoffs numeric;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can edit a due (বাকি) sale';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to edit a due sale';
  END IF;
  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF s.sale_type <> 'customer_credit' THEN
    RAISE EXCEPTION 'Only customer due (বাকি) sales can be edited here';
  END IF;
  IF s.status <> 'completed' THEN
    RAISE EXCEPTION 'Returned sales cannot be edited';
  END IF;
  IF coalesce(_discount, -1) < 0 OR _discount >= s.subtotal THEN
    RAISE EXCEPTION 'Discount must be at least 0 and less than the subtotal';
  END IF;
  v_new_total := s.subtotal - _discount;
  SELECT coalesce(sum(a.amount), 0) INTO v_writeoffs
    FROM public.customer_collection_allocations a
    JOIN public.customer_collections c ON c.id = a.collection_id
   WHERE a.sale_id = _sale AND c.kind = 'write_off'
     AND c.status = 'active';
  IF v_new_total < s.paid + v_writeoffs THEN
    RAISE EXCEPTION
      'New total % is below money already collected/written off (%) — void a collection first',
      v_new_total, s.paid + v_writeoffs;
  END IF;
  UPDATE public.sales
     SET discount = _discount,
         total = v_new_total,
         due_date = coalesce(_due_date, due_date)
   WHERE id = _sale;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'update_customer_credit_sale',
          jsonb_build_object('sale', s.id, 'invoice', s.invoice_no,
                             'reason', trim(_reason),
                             'old_discount', s.discount,
                             'new_discount', _discount,
                             'old_total', s.total,
                             'new_total', v_new_total,
                             'old_due_date', s.due_date,
                             'new_due_date',
                               coalesce(_due_date, s.due_date)));
  RETURN jsonb_build_object(
    'total', v_new_total,
    'due', public.customer_sale_due(_sale));
END $$;
REVOKE ALL ON FUNCTION public.update_customer_credit_sale(
  uuid, numeric, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_customer_credit_sale(
  uuid, numeric, date, text) TO authenticated;

-- ---------------------------------------------------------------
-- 3. Per-invoice due badges for the sales list (role-gated inside;
--    branch managers get zero rows, exactly like customer_dues)
-- ---------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sale_due_badges(_sales uuid[])
RETURNS TABLE (sale_id uuid, due_amount numeric, overdue boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.customer_due_has_role(
       auth.uid(),
       ARRAY['super_admin', 'dealer_admin', 'owner', 'auditor',
             'accountant']) THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT s.id, public.customer_sale_due(s.id),
         (s.due_date IS NOT NULL
          AND s.due_date < (now() AT TIME ZONE 'Asia/Dhaka')::date
          AND public.customer_sale_due(s.id) > 0)
    FROM public.sales s
   WHERE s.id = ANY (coalesce(_sales, ARRAY[]::uuid[]))
     AND s.sale_type = 'customer_credit'
     AND s.status = 'completed';
END $$;
REVOKE ALL ON FUNCTION public.sale_due_badges(uuid[])
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sale_due_badges(uuid[])
  TO authenticated;

-- ---------------------------------------------------------------
-- 4. Customer-due follow-up correction — Super Admin, reason, audit
-- ---------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_customer_due_followup(
  _followup uuid, _channel text, _outcome text,
  _promised_date date, _promised_amount numeric, _note text,
  _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE f public.customer_due_followups%ROWTYPE;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can edit a due follow-up';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;
  IF coalesce(trim(_note), '') = '' THEN
    RAISE EXCEPTION 'A follow-up note is required';
  END IF;
  SELECT * INTO f FROM public.customer_due_followups
   WHERE id = _followup FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Follow-up not found'; END IF;
  UPDATE public.customer_due_followups
     SET channel = coalesce(nullif(trim(_channel), ''), channel),
         outcome = coalesce(nullif(trim(_outcome), ''), outcome),
         promised_date = _promised_date,
         promised_amount = _promised_amount,
         note = trim(_note)
   WHERE id = _followup;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'update_customer_due_followup',
          jsonb_build_object('followup', f.id,
                             'customer', f.customer_id,
                             'reason', trim(_reason),
                             'old_note', f.note,
                             'new_note', trim(_note)));
END $$;
REVOKE ALL ON FUNCTION public.update_customer_due_followup(
  uuid, text, text, date, numeric, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_customer_due_followup(
  uuid, text, text, date, numeric, text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_customer_due_followup(
  _followup uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE f public.customer_due_followups%ROWTYPE;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete a due follow-up';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;
  SELECT * INTO f FROM public.customer_due_followups
   WHERE id = _followup FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Follow-up not found'; END IF;
  DELETE FROM public.customer_due_followups WHERE id = _followup;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'delete_customer_due_followup',
          jsonb_build_object('followup', f.id,
                             'customer', f.customer_id,
                             'reason', trim(_reason),
                             'note', f.note));
END $$;
REVOKE ALL ON FUNCTION public.delete_customer_due_followup(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_customer_due_followup(uuid, text)
  TO authenticated;

-- ---------------------------------------------------------------
-- 5. Employee / retailer delete — Super Admin, reason, audit,
--    refused while history exists
-- ---------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_employee_record(
  _employee uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE e public.employees%ROWTYPE;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete an employee';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;
  SELECT * INTO e FROM public.employees WHERE id = _employee FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Employee not found'; END IF;
  IF EXISTS (SELECT 1 FROM public.employee_payroll
              WHERE employee_id = _employee)
     OR EXISTS (SELECT 1 FROM public.salary_payments
                 WHERE employee_id = _employee)
     OR EXISTS (SELECT 1 FROM public.attendance
                 WHERE employee_id = _employee)
     OR EXISTS (SELECT 1 FROM public.employee_attendance
                 WHERE employee_id = _employee) THEN
    RAISE EXCEPTION
      'This employee has attendance/payroll history — deactivate instead of deleting';
  END IF;
  DELETE FROM public.employees WHERE id = _employee;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'delete_employee_record',
          jsonb_build_object('employee', e.id, 'name', e.name,
                             'branch', e.branch_id,
                             'reason', trim(_reason)));
END $$;
REVOKE ALL ON FUNCTION public.delete_employee_record(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_employee_record(uuid, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_retailer_record(
  _retailer uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE r public.retailers%ROWTYPE;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete a retailer';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;
  SELECT * INTO r FROM public.retailers WHERE id = _retailer FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Retailer not found'; END IF;
  IF EXISTS (SELECT 1 FROM public.sales WHERE retailer_id = _retailer)
     OR EXISTS (SELECT 1 FROM public.retailer_collections
                 WHERE retailer_id = _retailer)
     OR EXISTS (SELECT 1 FROM public.retailer_ledger
                 WHERE retailer_id = _retailer)
     OR EXISTS (SELECT 1 FROM public.retailer_sr_assignments
                 WHERE retailer_id = _retailer
                   AND coalesce(opening_due, 0) <> 0) THEN
    RAISE EXCEPTION
      'This retailer has sales/collection/ledger history — block or hold instead of deleting';
  END IF;
  DELETE FROM public.retailer_sr_assignments
   WHERE retailer_id = _retailer;
  DELETE FROM public.retailers WHERE id = _retailer;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'delete_retailer_record',
          jsonb_build_object('retailer', r.id, 'shop', r.shop_name,
                             'reason', trim(_reason)));
END $$;
REVOKE ALL ON FUNCTION public.delete_retailer_record(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_retailer_record(uuid, text)
  TO authenticated;

-- ---------------------------------------------------------------
-- 6. Policy claim draft delete + manual accrual edit/delete
-- ---------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_policy_claim(
  _claim uuid, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  c public.policy_claims%ROWTYPE;
  v_released integer;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete a policy claim';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;
  SELECT * INTO c FROM public.policy_claims WHERE id = _claim FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Claim not found'; END IF;
  IF coalesce(c.received_amount, 0) > 0
     OR coalesce(c.income_recognized_amount, 0) <> 0
     OR EXISTS (SELECT 1 FROM public.policy_settlements
                 WHERE claim_id = _claim)
     OR EXISTS (SELECT 1 FROM public.policy_accruals
                 WHERE claim_id = _claim
                   AND (coalesce(brand_received_amount, 0) > 0
                        OR coalesce(paid_out_amount, 0) > 0
                        OR coalesce(settled_amount, 0) > 0
                        OR cashback_given)) THEN
    RAISE EXCEPTION
      'Money has already moved on this claim — it cannot be deleted';
  END IF;
  UPDATE public.policy_accruals
     SET claim_id = NULL,
         status = CASE WHEN status IN ('submitted', 'approved')
                       THEN 'pending' ELSE status END,
         updated_at = now()
   WHERE claim_id = _claim;
  GET DIAGNOSTICS v_released = ROW_COUNT;
  DELETE FROM public.policy_income_recognitions WHERE claim_id = _claim;
  DELETE FROM public.policy_claims WHERE id = _claim;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'delete_policy_claim',
          jsonb_build_object('claim', c.id, 'claim_no', c.claim_no,
                             'brand', c.brand, 'status', c.status,
                             'released_accruals', v_released,
                             'reason', trim(_reason)));
  RETURN jsonb_build_object('released_accruals', v_released);
END $$;
REVOKE ALL ON FUNCTION public.delete_policy_claim(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_policy_claim(uuid, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.update_manual_policy_accrual(
  _accrual uuid, _amount numeric, _imei text, _note text, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE a public.policy_accruals%ROWTYPE;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can edit a manual accrual';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;
  IF coalesce(_amount, 0) <= 0 THEN
    RAISE EXCEPTION 'Amount must be greater than zero';
  END IF;
  SELECT * INTO a FROM public.policy_accruals
   WHERE id = _accrual FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Accrual not found'; END IF;
  IF a.sale_id IS NOT NULL THEN
    RAISE EXCEPTION
      'Sale accruals follow the sale — edit the sale instead';
  END IF;
  IF a.status <> 'pending' OR a.claim_id IS NOT NULL
     OR a.cashback_given
     OR coalesce(a.settled_amount, 0) > 0
     OR coalesce(a.brand_received_amount, 0) > 0
     OR coalesce(a.paid_out_amount, 0) > 0 THEN
    RAISE EXCEPTION
      'Only a pending, unclaimed, unsettled manual accrual can be edited';
  END IF;
  UPDATE public.policy_accruals
     SET amount = _amount,
         imei = nullif(trim(coalesce(_imei, '')), ''),
         note = nullif(trim(coalesce(_note, '')), ''),
         updated_at = now()
   WHERE id = _accrual;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'update_manual_policy_accrual',
          jsonb_build_object('accrual', a.id,
                             'old_amount', a.amount,
                             'new_amount', _amount,
                             'reason', trim(_reason)));
END $$;
REVOKE ALL ON FUNCTION public.update_manual_policy_accrual(
  uuid, numeric, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_manual_policy_accrual(
  uuid, numeric, text, text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_manual_policy_accrual(
  _accrual uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE a public.policy_accruals%ROWTYPE;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete a manual accrual';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;
  SELECT * INTO a FROM public.policy_accruals
   WHERE id = _accrual FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Accrual not found'; END IF;
  IF a.sale_id IS NOT NULL THEN
    RAISE EXCEPTION
      'Sale accruals follow the sale — return/delete the sale instead';
  END IF;
  IF a.status <> 'pending' OR a.claim_id IS NOT NULL
     OR a.cashback_given
     OR coalesce(a.settled_amount, 0) > 0
     OR coalesce(a.brand_received_amount, 0) > 0
     OR coalesce(a.paid_out_amount, 0) > 0
     OR EXISTS (SELECT 1 FROM public.policy_settlements
                 WHERE accrual_id = _accrual) THEN
    RAISE EXCEPTION
      'Only a pending, unclaimed, unsettled manual accrual can be deleted';
  END IF;
  DELETE FROM public.policy_accruals WHERE id = _accrual;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'delete_manual_policy_accrual',
          jsonb_build_object('accrual', a.id, 'amount', a.amount,
                             'brand', a.brand,
                             'reason', trim(_reason)));
END $$;
REVOKE ALL ON FUNCTION public.delete_manual_policy_accrual(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_manual_policy_accrual(uuid, text)
  TO authenticated;
