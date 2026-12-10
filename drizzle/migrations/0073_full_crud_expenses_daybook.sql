-- 0073 — full-CRUD Phase 1: expenses + day book (plan §4.7, §4.8).
--
-- New RPCs, all Super Admin only (server gate has_role(auth.uid(),
-- 'super_admin') first, 0062 template), _reason required, FOR UPDATE
-- lock, single transaction, exactly one audit_logs row via
-- audit_crud_edit (0071) with old/new JSON of the changed fields only:
--
--   update_approved_expense(_expense, _amount, _category, _method, _day, _reason)
--     Only status='approved' expenses (update_pending_expense, 0012,
--     still owns pending ones; rejected ones are re-submitted, not
--     edited). The expenses row AND its linked transactions row are
--     updated together — the link is ref_id = expense id, kind =
--     'expense', written by submit_expense (0026, auto-approve) and
--     decide_expense (0026) on approval day. L-2 rule: the
--     transactions row's created_at is NEVER moved (it is stamped on
--     approval day, not expense_date); _day changes expenses
--     .expense_date only. Amount > 0; category must be one of the ten
--     heads (0026); method in the 8-value list. NULL _category /
--     _method / _day keep the stored value.
--   delete_expense(_expense, _reason)
--     Pending: delete the expenses row only. Approved: also delete its
--     linked transactions row (the day book's expense total follows —
--     derived). Rejected: allowed too, row only. Hard delete (0045
--     pattern) + audit row.
--   delete_daily_cash_record(_branch, _day, _reason)
--     Deletes that (branch, day) daily_cash_records row + audit row
--     with the old opening/counted. The next day's carry-forward
--     recomputes from the earlier record (0029's rule) — no hand
--     correction is needed.
--
-- save_daily_cash_opening (0050 body, reproduced verbatim except for
-- the two changes below — same 6-arg signature, same 5-arg wrapper):
--   (1) the audit INSERT now carries the OLD values too
--       (old: {opening, counted}) — until now it recorded only the new
--       values + computed, so an edit could not be undone from the log;
--   (2) a typed opening different from the computed carry-forward is
--       now allowed ONLY for a Super Admin (plan §4.8 H-7 remainder).
--       The existing _confirmed flow is unchanged: without _confirmed
--       the differing opening is still refused for everyone (including
--       a Super Admin); with _confirmed=true a non-Super-Admin is
--       refused instead of being let through. M-6 (backdated edits are
--       head-office only) and the computed value in the audit row are
--       preserved.

-- ---------------------------------------- update_approved_expense
CREATE OR REPLACE FUNCTION public.update_approved_expense(
  _expense uuid, _amount numeric, _category text, _method text, _day date, _reason text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  e public.expenses;
  tx public.transactions;
  v_tx_count int;
  c text;
  m text;
  v_new_day date;
  v_old jsonb;
  v_new jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can edit an approved expense';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to edit an approved expense';
  END IF;

  SELECT * INTO e FROM public.expenses WHERE id = _expense FOR UPDATE;
  IF e.id IS NULL THEN RAISE EXCEPTION 'Expense not found'; END IF;
  IF e.status <> 'approved' THEN
    RAISE EXCEPTION 'Only approved expenses can be edited here';
  END IF;

  IF _amount IS NULL OR _amount <= 0 THEN
    RAISE EXCEPTION 'Amount must be greater than zero';
  END IF;
  c := coalesce(nullif(trim(_category), ''), e.category);
  IF c NOT IN ('Shop rent','Electricity bill','Internet bill','Staff salary','Food',
               'Transport','Cleaning','Repair','Marketing','Other') THEN
    RAISE EXCEPTION 'Unknown expense category %', c;
  END IF;
  m := coalesce(nullif(trim(_method), ''), e.method);
  IF m NOT IN ('cash','bank','bkash','nagad','rocket','card','cheque','online') THEN
    RAISE EXCEPTION 'Unknown payment method %', m;
  END IF;
  v_new_day := coalesce(_day, e.expense_date);

  -- The cash-book row written on approval day (0026): exactly one.
  -- Its created_at stays where approval put it (L-2) — only the
  -- amount/category/method move with the edit.
  SELECT count(*) INTO v_tx_count
    FROM public.transactions WHERE ref_id = _expense AND kind = 'expense';
  IF v_tx_count = 0 THEN
    RAISE EXCEPTION 'Approved expense has no cash-book entry — refusing to edit';
  END IF;
  IF v_tx_count > 1 THEN
    RAISE EXCEPTION 'Approved expense has multiple cash-book entries — refusing to edit';
  END IF;
  SELECT * INTO tx FROM public.transactions
   WHERE ref_id = _expense AND kind = 'expense' FOR UPDATE;

  v_old := jsonb_build_object(
    'amount', e.amount, 'category', e.category, 'method', e.method,
    'expense_date', e.expense_date
  );
  v_new := jsonb_build_object(
    'amount', _amount, 'category', c, 'method', m,
    'expense_date', v_new_day
  );

  UPDATE public.expenses
     SET amount = _amount, category = c, method = m, expense_date = v_new_day
   WHERE id = _expense;

  UPDATE public.transactions
     SET amount = _amount, category = c, method = m
   WHERE id = tx.id;

  PERFORM public.audit_crud_edit('update_approved_expense', _expense, v_old, v_new, _reason);

  RETURN _expense;
END;
$$;

REVOKE ALL ON FUNCTION public.update_approved_expense(uuid, numeric, text, text, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_approved_expense(uuid, numeric, text, text, date, text) TO authenticated;

-- ------------------------------------------------------- delete_expense
CREATE OR REPLACE FUNCTION public.delete_expense(
  _expense uuid, _reason text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  e public.expenses;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete an expense';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to delete an expense';
  END IF;

  SELECT * INTO e FROM public.expenses WHERE id = _expense FOR UPDATE;
  IF e.id IS NULL THEN RAISE EXCEPTION 'Expense not found'; END IF;

  -- Approved: its cash-book row goes with it, so the day book's
  -- expense total follows. Pending/rejected never wrote one (0026
  -- inserts the transactions row only on approval).
  IF e.status = 'approved' THEN
    DELETE FROM public.transactions WHERE ref_id = _expense AND kind = 'expense';
  END IF;

  DELETE FROM public.expenses WHERE id = _expense;

  PERFORM public.audit_crud_edit('delete_expense', _expense,
    jsonb_build_object(
      'branch', e.branch_id, 'voucher', e.voucher_no, 'category', e.category,
      'amount', e.amount, 'expense_date', e.expense_date, 'method', e.method,
      'status', e.status
    ),
    NULL, _reason);
END;
$$;

REVOKE ALL ON FUNCTION public.delete_expense(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_expense(uuid, text) TO authenticated;

-- -------------------------------------------- delete_daily_cash_record
CREATE OR REPLACE FUNCTION public.delete_daily_cash_record(
  _branch uuid, _day date, _reason text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  r public.daily_cash_records;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete a daily cash record';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to delete a daily cash record';
  END IF;

  SELECT * INTO r FROM public.daily_cash_records
   WHERE branch_id = _branch AND day = _day FOR UPDATE;
  IF r.branch_id IS NULL THEN RAISE EXCEPTION 'Daily cash record not found'; END IF;

  DELETE FROM public.daily_cash_records WHERE branch_id = _branch AND day = _day;

  -- The next day's carry-forward recomputes from the earlier record
  -- (0029's rule) — nothing else to rewrite.
  PERFORM public.audit_crud_edit('delete_daily_cash_record', NULL,
    jsonb_build_object(
      'branch', _branch, 'day', _day, 'opening', r.opening_cash,
      'counted', r.counted_cash, 'note', r.note
    ),
    NULL, _reason);
END;
$$;

REVOKE ALL ON FUNCTION public.delete_daily_cash_record(uuid, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_daily_cash_record(uuid, date, text) TO authenticated;

-- --------------------------------------- save_daily_cash_opening (0073)
-- 0050 body, verbatim except: (1) the audit INSERT now carries the old
-- opening/counted; (2) a _confirmed override of a differing opening is
-- Super Admin only. Same signatures, same M-6 backdate rule, same
-- _confirmed flow for everyone else.
CREATE OR REPLACE FUNCTION public.save_daily_cash_opening(
  _branch uuid, _day date, _opening numeric, _counted numeric, _note text, _confirmed boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  d date;
  v_today date;
  v_prev_day date; v_prev_open numeric; v_prev_counted numeric;
  v_from date; v_computed numeric; v_existing numeric; v_existing_counted numeric;
BEGIN
  IF NOT public.can_operate_branch(auth.uid(), _branch) THEN RAISE EXCEPTION 'Not allowed for this branch'; END IF;
  -- The same people who may post an income entry may set the till's opening.
  IF NOT public.can_write_hq(auth.uid())
     AND NOT (public.user_branch(auth.uid()) = _branch
              AND (public.has_role(auth.uid(), 'accountant')
                   OR public.has_role(auth.uid(), 'branch_manager'))) THEN
    RAISE EXCEPTION 'Only an accountant, branch manager or admin can set the daily cash opening';
  END IF;
  v_today := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  d := coalesce(_day, v_today);
  -- M-6: backdated edits are head-office only. Today and future days keep
  -- the permission rule above.
  IF d < v_today AND NOT public.can_write_hq(auth.uid()) THEN
    RAISE EXCEPTION 'Backdated day-book edits are restricted to head office';
  END IF;
  -- Both bounds, never a single comparison: NaN fails every comparison, so a
  -- plain "< 0" test lets it through, and this server has no isfinite(numeric).
  IF _opening IS NOT NULL AND NOT (_opening >= 0 AND _opening <= 9999999999.99) THEN
    RAISE EXCEPTION 'Opening cash must be a real amount of zero or more';
  END IF;
  IF _counted IS NOT NULL AND NOT (_counted >= 0 AND _counted <= 9999999999.99) THEN
    RAISE EXCEPTION 'Counted cash must be a real amount of zero or more';
  END IF;
  -- M-6: what the day book would show as this day's opening if no record
  -- existed for it — the most recent earlier day's counted drawer, else
  -- its opening plus the cash net of the days in between (0029's rule,
  -- copied, not changed). With no earlier record at all the cash net
  -- runs from the beginning of time, exactly as 0029 does.
  v_computed := 0;
  SELECT y.day, y.opening_cash, y.counted_cash INTO v_prev_day, v_prev_open, v_prev_counted
    FROM public.daily_cash_records y
   WHERE y.branch_id = _branch AND y.day < d
   ORDER BY y.day DESC LIMIT 1;
  IF FOUND THEN
    v_computed := coalesce(v_prev_counted, v_prev_open);
    v_from := CASE WHEN v_prev_counted IS NOT NULL THEN v_prev_day + 1 ELSE v_prev_day END;
  ELSE
    v_from := DATE '0001-01-01';
  END IF;
  SELECT v_computed + coalesce(sum(CASE WHEN t.kind = 'income' THEN t.amount ELSE -t.amount END), 0)
    INTO v_computed
    FROM public.transactions t
   WHERE t.branch_id = _branch AND t.method = 'cash'
     AND (t.created_at AT TIME ZONE 'Asia/Dhaka')::date >= v_from
     AND (t.created_at AT TIME ZONE 'Asia/Dhaka')::date < d;
  SELECT x.opening_cash, x.counted_cash INTO v_existing, v_existing_counted
    FROM public.daily_cash_records x WHERE x.branch_id = _branch AND x.day = d;
  IF _opening IS NOT NULL AND _opening <> v_computed
     AND (v_existing IS NULL OR _opening <> v_existing)
     AND NOT coalesce(_confirmed, false) THEN
    RAISE EXCEPTION 'Opening cash % differs from the computed carry-forward % for % — confirm to override it', _opening, v_computed, d;
  END IF;
  -- 0073 (H-7 remainder): a differing opening may only be confirmed by
  -- a Super Admin. Without _confirmed the check above already refuses
  -- everyone; with _confirmed=true this one refuses everyone except a
  -- Super Admin. A re-save of the already stored opening never reaches
  -- either check (the _opening <> v_existing leg is false).
  IF _opening IS NOT NULL AND _opening <> v_computed
     AND (v_existing IS NULL OR _opening <> v_existing)
     AND coalesce(_confirmed, false)
     AND NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can set an opening different from the computed carry-forward %', v_computed;
  END IF;
  INSERT INTO public.daily_cash_records (branch_id, day, opening_cash, counted_cash, note, created_by, updated_by)
  VALUES (_branch, d, coalesce(_opening, 0), _counted, nullif(trim(_note), ''), auth.uid(), auth.uid())
  ON CONFLICT (branch_id, day) DO UPDATE
    SET opening_cash = coalesce(_opening, public.daily_cash_records.opening_cash),
        counted_cash = CASE WHEN _counted IS NULL AND _opening IS NOT NULL
                            THEN public.daily_cash_records.counted_cash ELSE _counted END,
        note         = coalesce(nullif(trim(_note), ''), public.daily_cash_records.note),
        updated_by   = auth.uid(),
        updated_at   = now();
  INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'save_daily_cash_opening', jsonb_build_object(
      'branch', _branch, 'day', d, 'opening', _opening, 'counted', _counted,
      'old', jsonb_build_object('opening', v_existing, 'counted', v_existing_counted),
      'confirmed', coalesce(_confirmed, false), 'computed_opening', v_computed));
END $$;

-- Old 5-arg overload: same signature as 0024; delegates with the safe
-- default — a differing opening is refused, never silently applied.
CREATE OR REPLACE FUNCTION public.save_daily_cash_opening(
  _branch uuid, _day date, _opening numeric, _counted numeric, _note text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public.save_daily_cash_opening(_branch, _day, _opening, _counted, _note, false);
END $$;

REVOKE ALL ON FUNCTION public.save_daily_cash_opening(uuid, date, numeric, numeric, text, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.save_daily_cash_opening(uuid, date, numeric, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_daily_cash_opening(uuid, date, numeric, numeric, text, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.save_daily_cash_opening(uuid, date, numeric, numeric, text) TO authenticated;

-- ----------------------------------------------------------------- guards
-- Fail loudly if any of the three new functions did not land, instead of
-- silently passing while the expense/day-book edit has no server side.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'update_approved_expense'
  ) THEN
    RAISE EXCEPTION '0073 NOT APPLIED: update_approved_expense() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_expense'
  ) THEN
    RAISE EXCEPTION '0073 NOT APPLIED: delete_expense() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_daily_cash_record'
  ) THEN
    RAISE EXCEPTION '0073 NOT APPLIED: delete_daily_cash_record() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'save_daily_cash_opening'
      AND pg_get_function_identity_arguments(oid) = '_branch uuid, _day date, _opening numeric, _counted numeric, _note text, _confirmed boolean'
  ) THEN
    RAISE EXCEPTION '0073 NOT APPLIED: save_daily_cash_opening(uuid, date, numeric, numeric, text, boolean) is missing';
  END IF;
  RAISE NOTICE '0073 guard: update_approved_expense() + delete_expense() + delete_daily_cash_record() + save_daily_cash_opening() present';
END $$;
