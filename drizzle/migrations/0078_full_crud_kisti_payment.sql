-- 0078 — full-CRUD Phase 5: kisti collection corrections (plan §4.9, §6 Phase 5).
--
-- Legacy in-house installments are no longer collected (pay_installment
-- was revoked in 0030 and stays revoked — the guard below pins that),
-- but the old collections still sit in installments.paid_amount with one
-- 'Installment' income row each in transactions (ref_id = plan id, note
-- 'Installment #<seq>', written by the 0000/0017 pay_installment). A
-- mistyped old collection could only be fixed in the SQL Editor until
-- now. This migration adds the two correction RPCs, Super Admin only:
--
--   (a) update_kisti_payment(_installment, _amount, _method, _reason):
--       the collected amount of ONE legacy installment. Only rows with
--       paid_amount > 0 (a real collection exists to correct); the
--       installment's paid_amount AND its linked transactions row move
--       together, and the plan status is recomputed (all live kistis
--       paid -> completed, else active) in both directions. _amount
--       must be > 0 and <= the kisti's own amount (pay_installment's
--       cap, 0000/0017: paid can never exceed the kisti amount); 0 is
--       refused here because transactions.amount has a CHECK (amount
--       > 0) — removing a collection entirely is delete_kisti_payment's
--       job. _method NULL/empty keeps the row's method; a supplied
--       method must be one of the 8 (0023's list).
--   (b) delete_kisti_payment(_installment, _reason): paid_amount back
--       to 0 (paid_at cleared) + the linked transactions row removed +
--       the plan status recomputed from the plan's remaining
--       installments — never hard-coded to 'active', so deleting one
--       collection of a plan whose other kistis are all paid still
--       leaves the plan 'completed' only if that is what the rows say
--       (it is not: a deleted collection means that kisti is unpaid
--       again, so the plan goes back to 'active' — the recompute
--       decides, the caller does not).
--
-- Finding the linked cash-book row (0074's stance): the row is matched
-- by ref_id = plan id + kind 'income' + category 'Installment' +
-- amount = paid_amount, closest created_at to the installment's
-- paid_at — pay_installment wrote the row in the same transaction as
-- it set paid_at, so a fully-paid kisti's row sits at exactly paid_at.
-- An exact tie on the distance is ambiguous, not a match, and is
-- refused the same way (two collections of one plan at the same
-- instant with the same amount cannot be told apart by any column).
-- A partially-paid kisti has paid_at NULL, so there is no anchor: only
-- an unambiguous single match may be used, otherwise the RPC refuses
-- rather than desyncing the cash book. A kisti whose amount was built
-- from several partial collections has no single row of paid_amount
-- and is refused the same way (the money is still traceable row by
-- row in the cash book; it just cannot be corrected in one move).
--
-- Guards carried over from the collection era (0017's pay_installment
-- rules, verbatim in spirit): a cancelled installment belongs to a
-- returned sale — return_sale (0050, M-17) cancels ALL installments
-- and computed the refund from these very paid_amounts, so editing
-- one now would make the recorded refund wrong; a cancelled plan is
-- refused the same way. A cancelled plan is never recomputed back to
-- active/completed — the recompute returns 'cancelled' untouched.
--
-- H-8 (KistiReport "Collected") is client-side, in reports.tsx: the
-- summary now sums the Installment transactions rows inside the
-- selected Dhaka period instead of the lifetime paid_amount of the
-- kistis due in the period. No migration change is needed for it.
--
-- User decisions (2026-12-10, settled): Super Admin only for every
-- new CRUD RPC; settled/paid records may be edited/deleted; every
-- edit/delete writes a full old→new audit_logs row.

-- --------------------------------- shared kisti helpers (not callable)
-- Find the one cash-book row a legacy collection wrote (see the header
-- for the match rules). Returns NULL when there is no row or when the
-- match is ambiguous — the caller refuses in both cases. The row is
-- locked FOR UPDATE so the caller's update/delete cannot race a
-- concurrent correction of the same collection.
CREATE OR REPLACE FUNCTION public.find_kisti_cashbook_row(
  _plan uuid, _amount numeric, _paid_at timestamptz
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_count int;
  v_tx uuid;
  v_dist numeric;
BEGIN
  SELECT count(*) INTO v_count FROM public.transactions
   WHERE ref_id = _plan AND kind = 'income' AND category = 'Installment'
     AND amount = _amount;
  IF v_count = 0 THEN RETURN NULL; END IF;
  -- A partial collection has paid_at NULL, so there is no anchor to
  -- pick between same-amount rows of one plan: only a single match
  -- may be used. A fully-paid kisti anchors on paid_at instead (the
  -- row was written in the same transaction that set it).
  IF _paid_at IS NULL AND v_count > 1 THEN RETURN NULL; END IF;
  SELECT id, abs(extract(epoch FROM (created_at - _paid_at))) INTO v_tx, v_dist
    FROM public.transactions
   WHERE ref_id = _plan AND kind = 'income' AND category = 'Installment'
     AND amount = _amount
   ORDER BY abs(extract(epoch FROM (created_at - _paid_at))), created_at, id
   LIMIT 1 FOR UPDATE;
  -- An exact tie on the distance is ambiguous, not a match: two
  -- collections of one plan at the same instant with the same amount
  -- cannot be told apart by any column, so refuse rather than move
  -- the wrong row (pay_installment wrote one row per call in its own
  -- transaction, so a tie needs two collections in the same instant).
  IF v_tx IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.transactions
     WHERE ref_id = _plan AND kind = 'income' AND category = 'Installment'
       AND amount = _amount AND id <> v_tx
       AND abs(extract(epoch FROM (created_at - _paid_at))) = v_dist
  ) THEN
    RETURN NULL;
  END IF;
  RETURN v_tx;
END;
$$;

REVOKE ALL ON FUNCTION public.find_kisti_cashbook_row(uuid, numeric, timestamptz) FROM PUBLIC, anon, authenticated;

-- Recompute one plan's status from its live installments: 'completed'
-- when every non-cancelled kisti is fully paid, else 'active'. A
-- cancelled plan is never recomputed (it belongs to a returned sale).
-- Returns the status the plan ends up with, so the caller can audit
-- the before/after. The 0000 pay_installment rule only ever moved
-- active -> completed; this one moves both ways, because a correction
-- can un-pay a kisti just as it can finish one.
CREATE OR REPLACE FUNCTION public.recompute_kisti_plan_status(_plan uuid)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_status text;
BEGIN
  SELECT status INTO v_status FROM public.installment_plans WHERE id = _plan FOR UPDATE;
  IF v_status IS NULL THEN RAISE EXCEPTION 'Installment plan not found'; END IF;
  IF v_status = 'cancelled' THEN RETURN v_status; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.installments
     WHERE plan_id = _plan AND NOT cancelled AND paid_amount < amount
  ) THEN
    UPDATE public.installment_plans SET status = 'completed' WHERE id = _plan;
    RETURN 'completed';
  ELSE
    UPDATE public.installment_plans SET status = 'active' WHERE id = _plan;
    RETURN 'active';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.recompute_kisti_plan_status(uuid) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------- (a) update_kisti_payment
CREATE OR REPLACE FUNCTION public.update_kisti_payment(
  _installment uuid, _amount numeric, _method text, _reason text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  inst public.installments;
  plan public.installment_plans;
  tx public.transactions;
  v_tx_id uuid;
  m text;
  v_old_status text;
  v_new_status text;
  v_new_paid_at timestamptz;
  v_old jsonb;
  v_new jsonb;
BEGIN
  -- Super Admin only. This is the binding gate: the Edit button is
  -- hidden for everyone else, and the server refuses anyone without
  -- the role (dealer_admin and owner are NOT admitted).
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can edit a kisti collection';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to edit a kisti collection';
  END IF;

  SELECT * INTO inst FROM public.installments WHERE id = _installment FOR UPDATE;
  IF inst.id IS NULL THEN RAISE EXCEPTION 'Kisti collection not found'; END IF;
  -- 0017's rule: a cancelled installment belongs to a returned sale,
  -- and return_sale computed the refund from these paid_amounts.
  IF inst.cancelled THEN
    RAISE EXCEPTION 'This installment belongs to a returned sale — its collection cannot be edited';
  END IF;
  -- Only a real collection can be corrected: paid_amount > 0 is the
  -- definition of "legacy kisti collection" (plan §4.9).
  IF inst.paid_amount <= 0 THEN
    RAISE EXCEPTION 'Only a collected kisti can be edited — this one has no payment yet';
  END IF;

  SELECT * INTO plan FROM public.installment_plans WHERE id = inst.plan_id FOR UPDATE;
  IF plan.id IS NULL THEN RAISE EXCEPTION 'Installment plan not found'; END IF;
  IF plan.status = 'cancelled' THEN
    RAISE EXCEPTION 'This installment plan was cancelled';
  END IF;

  -- _amount is the new TOTAL paid on this kisti, not a delta: it must
  -- stay inside [1, kisti amount]. 0 is refused, not silently turned
  -- into a delete — transactions.amount has CHECK (amount > 0), so a
  -- zero collection has no cash-book row to move; deleting the
  -- collection is delete_kisti_payment's job.
  IF _amount IS NULL OR _amount < 0 THEN
    RAISE EXCEPTION 'Amount cannot be negative';
  END IF;
  IF _amount = 0 THEN
    RAISE EXCEPTION 'Amount must be greater than zero — delete the collection to remove it entirely';
  END IF;
  IF _amount > inst.amount THEN
    RAISE EXCEPTION 'Paid amount cannot exceed the kisti amount of %', inst.amount;
  END IF;

  -- The linked cash-book row (0074's stance): refuse rather than
  -- desync when it cannot be found unambiguously.
  v_tx_id := public.find_kisti_cashbook_row(inst.plan_id, inst.paid_amount, inst.paid_at);
  IF v_tx_id IS NULL THEN
    RAISE EXCEPTION 'This kisti collection has no unambiguous cash-book entry — refusing to edit';
  END IF;
  SELECT * INTO tx FROM public.transactions WHERE id = v_tx_id;

  -- NULL/empty method keeps the row's method (legacy rows carry the
  -- 'cash' default — the 0000 pay_installment never set one, and 0019
  -- added the column NOT NULL DEFAULT 'cash'); a supplied method must
  -- be one of the 8 (0023's list).
  m := coalesce(nullif(trim(_method), ''), tx.method);
  IF m IS NOT NULL AND m NOT IN ('cash','bank','bkash','nagad','rocket','card','cheque','online') THEN
    RAISE EXCEPTION 'Unknown payment method %', m;
  END IF;

  -- paid_at follows the paid state, not the edit time: a kisti edited
  -- back to full keeps its original paid_at (or the collection row's
  -- timestamp when it never had one); a kisti edited to partial
  -- clears it, exactly as pay_installment set it only when fully paid.
  v_new_paid_at := CASE
    WHEN _amount >= inst.amount THEN coalesce(inst.paid_at, tx.created_at)
    ELSE NULL
  END;

  v_old_status := plan.status;
  v_old := jsonb_build_object(
    'installment', inst.id, 'plan', inst.plan_id, 'seq', inst.seq,
    'kisti_amount', inst.amount, 'paid_amount', inst.paid_amount,
    'paid_at', inst.paid_at, 'method', tx.method,
    'plan_status', v_old_status, 'cashbook_tx', tx.id
  );

  UPDATE public.installments
     SET paid_amount = _amount, paid_at = v_new_paid_at
   WHERE id = _installment;

  UPDATE public.transactions
     SET amount = _amount, method = m
   WHERE id = tx.id;

  -- The plan status is recomputed from the rows, both directions: an
  -- edit that finishes the last unpaid kisti completes the plan, and
  -- an edit that un-pays one reopens it.
  v_new_status := public.recompute_kisti_plan_status(inst.plan_id);

  v_new := jsonb_build_object(
    'installment', inst.id, 'plan', inst.plan_id, 'seq', inst.seq,
    'kisti_amount', inst.amount, 'paid_amount', _amount,
    'paid_at', v_new_paid_at, 'method', m,
    'plan_status', v_new_status, 'cashbook_tx', tx.id
  );

  PERFORM public.audit_crud_edit('update_kisti_payment', _installment, v_old, v_new, _reason);

  RETURN _installment;
END;
$$;

REVOKE ALL ON FUNCTION public.update_kisti_payment(uuid, numeric, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_kisti_payment(uuid, numeric, text, text) TO authenticated;

-- ------------------------------------------- (b) delete_kisti_payment
-- Removing a collection is not deleting the kisti row: the row stays
-- (paid_amount 0, paid_at cleared) and only its money goes — the
-- cash-book row is hard-deleted, 0045's rule for money rows. The audit
-- row therefore carries the row's new state (paid_amount 0), not NULL:
-- unlike the 0072/0073 deletes, there is a surviving row to describe,
-- and the audit scenario requires old + new on every delete.
CREATE OR REPLACE FUNCTION public.delete_kisti_payment(
  _installment uuid, _reason text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  inst public.installments;
  plan public.installment_plans;
  tx public.transactions;
  v_tx_id uuid;
  v_old_status text;
  v_new_status text;
  v_old jsonb;
  v_new jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete a kisti collection';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to delete a kisti collection';
  END IF;

  SELECT * INTO inst FROM public.installments WHERE id = _installment FOR UPDATE;
  IF inst.id IS NULL THEN RAISE EXCEPTION 'Kisti collection not found'; END IF;
  IF inst.cancelled THEN
    RAISE EXCEPTION 'This installment belongs to a returned sale — its collection cannot be deleted';
  END IF;
  IF inst.paid_amount <= 0 THEN
    RAISE EXCEPTION 'Only a collected kisti can be deleted — this one has no payment yet';
  END IF;

  SELECT * INTO plan FROM public.installment_plans WHERE id = inst.plan_id FOR UPDATE;
  IF plan.id IS NULL THEN RAISE EXCEPTION 'Installment plan not found'; END IF;
  IF plan.status = 'cancelled' THEN
    RAISE EXCEPTION 'This installment plan was cancelled';
  END IF;

  v_tx_id := public.find_kisti_cashbook_row(inst.plan_id, inst.paid_amount, inst.paid_at);
  IF v_tx_id IS NULL THEN
    RAISE EXCEPTION 'This kisti collection has no unambiguous cash-book entry — refusing to delete';
  END IF;
  SELECT * INTO tx FROM public.transactions WHERE id = v_tx_id;

  v_old_status := plan.status;
  v_old := jsonb_build_object(
    'installment', inst.id, 'plan', inst.plan_id, 'seq', inst.seq,
    'kisti_amount', inst.amount, 'paid_amount', inst.paid_amount,
    'paid_at', inst.paid_at, 'method', tx.method,
    'plan_status', v_old_status, 'cashbook_tx', tx.id
  );

  UPDATE public.installments
     SET paid_amount = 0, paid_at = NULL
   WHERE id = _installment;

  DELETE FROM public.transactions WHERE id = tx.id;

  -- Recomputed from the plan's remaining installments, never
  -- hard-coded to 'active': a plan whose other kistis are all paid
  -- is still 'completed' only if this kisti was the last unpaid one
  -- — it was not, it was paid, so the plan reopens to 'active'. The
  -- helper decides from the rows either way.
  v_new_status := public.recompute_kisti_plan_status(inst.plan_id);

  v_new := jsonb_build_object(
    'installment', inst.id, 'plan', inst.plan_id, 'seq', inst.seq,
    'kisti_amount', inst.amount, 'paid_amount', 0,
    'paid_at', NULL, 'method', NULL,
    'plan_status', v_new_status, 'cashbook_tx', NULL
  );

  PERFORM public.audit_crud_edit('delete_kisti_payment', _installment, v_old, v_new, _reason);

  RETURN _installment;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_kisti_payment(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_kisti_payment(uuid, text) TO authenticated;

-- ----------------------------------------------------------------- guards
-- Fail loudly if any piece did not land, instead of silently passing
-- while a kisti correction has no server side. The last two checks pin
-- the "no NEW collections" rule: pay_installment stays revoked for
-- authenticated on both overloads (0030), so only corrections of old
-- collections are possible.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'update_kisti_payment'
  ) THEN
    RAISE EXCEPTION '0078 NOT APPLIED: update_kisti_payment() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_kisti_payment'
  ) THEN
    RAISE EXCEPTION '0078 NOT APPLIED: delete_kisti_payment() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'find_kisti_cashbook_row'
  ) THEN
    RAISE EXCEPTION '0078 NOT APPLIED: find_kisti_cashbook_row() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'recompute_kisti_plan_status'
  ) THEN
    RAISE EXCEPTION '0078 NOT APPLIED: recompute_kisti_plan_status() is missing';
  END IF;
  IF pg_get_functiondef((
    SELECT oid FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'update_kisti_payment'
  )) NOT LIKE '%find_kisti_cashbook_row(%' THEN
    RAISE EXCEPTION '0078 NOT APPLIED: update_kisti_payment() does not find its cash-book row';
  END IF;
  IF pg_get_functiondef((
    SELECT oid FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_kisti_payment'
  )) NOT LIKE '%recompute_kisti_plan_status(%' THEN
    RAISE EXCEPTION '0078 NOT APPLIED: delete_kisti_payment() does not recompute the plan status';
  END IF;
  IF has_function_privilege('authenticated', 'public.find_kisti_cashbook_row(uuid, numeric, timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION '0078 NOT APPLIED: find_kisti_cashbook_row() is directly executable by authenticated';
  END IF;
  IF has_function_privilege('authenticated', 'public.recompute_kisti_plan_status(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION '0078 NOT APPLIED: recompute_kisti_plan_status() is directly executable by authenticated';
  END IF;
  IF has_function_privilege('authenticated', 'public.pay_installment(uuid, numeric)', 'EXECUTE') THEN
    RAISE EXCEPTION '0078 NOT APPLIED: pay_installment(uuid, numeric) is executable — new collections must stay disabled';
  END IF;
  IF has_function_privilege('authenticated', 'public.pay_installment(uuid, numeric, text)', 'EXECUTE') THEN
    RAISE EXCEPTION '0078 NOT APPLIED: pay_installment(uuid, numeric, text) is executable — new collections must stay disabled';
  END IF;
  RAISE NOTICE '0078 guard: update_kisti_payment() + delete_kisti_payment() + helpers present; pay_installment stays revoked';
END $$;
