-- 0072 — full-CRUD Phase 1: HQ deposits + manual income (plan §4.1, §4.2).
--
-- Until now an HQ deposit (record_hq_deposit, 0029) could only be
-- corrected in the SQL Editor — there was no edit, no delete and no
-- reversal (reverse_manual_transaction refuses it: no add_manual_income
-- audit row). That is the TECNO ৳34,500 'Yasin vai' wrong entry. Manual
-- income (add_manual_income, 0022) had no edit either, and its only
-- delete was a reversal row that leaves the original in the cash book.
--
-- New RPCs, all Super Admin only (server gate has_role(auth.uid(),
-- 'super_admin') first, 0062 template), _reason required, FOR UPDATE
-- lock, single transaction, exactly one audit_logs row via
-- audit_crud_edit (0071) with old/new JSON of the changed fields only:
--
--   update_hq_deposit(_transaction, _amount, _method, _note, _day, _reason)
--     Only kind='expense' AND category='HQ deposit' rows. Amount > 0;
--     method in the 0029 8-value list; _day (NULL = keep created_at)
--     moves created_at to that Dhaka day at noon, future dates rejected.
--     The day's derived hq_deposits total follows automatically — the
--     day book is computed from transactions (0029), nothing else to
--     write. record_hq_deposit itself is untouched (old callers keep
--     working); the date parameter lives only on the edit RPC.
--   delete_hq_deposit(_transaction, _reason)
--     Same row condition; hard delete (0045 pattern) + audit row.
--   update_manual_income(_transaction, _category, _amount, _note, _method, _reason)
--     Only true manual income: ref_id IS NULL AND an add_manual_income
--     audit row exists — the exact reverse_manual_transaction (0029)
--     condition, so a payroll salary row can never be edited here.
--     created_at is untouched (change the date via §4.2's rule, not
--     here). Amount > 0.
--   delete_manual_income(_transaction, _reason)
--     Same condition; hard delete + audit row. Refused if a Reversal
--     row already exists with ref_id = _transaction — deleting the
--     original as well would double-count the cash book.
--
-- Method/date notes: _method NULL/blank keeps the stored method;
-- _note NULL keeps the note, '' clears it. A changed deposit date
-- moves the money to another Dhaka day in the day book; the counted
-- drawer for either day is untouched, so the variance moves with it
-- (plan §8 risk 2 — the user understands a date change is a day-book
-- change, not a money change).

-- ------------------------------------------------- update_hq_deposit
CREATE OR REPLACE FUNCTION public.update_hq_deposit(
  _transaction uuid, _amount numeric, _method text, _note text, _day date, _reason text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  tx public.transactions;
  m text;
  v_new_note text;
  v_new_created_at timestamptz;
  v_today date;
  v_old jsonb;
  v_new jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can edit an HQ deposit';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to edit an HQ deposit';
  END IF;

  SELECT * INTO tx FROM public.transactions WHERE id = _transaction FOR UPDATE;
  IF tx.id IS NULL THEN RAISE EXCEPTION 'Transaction not found'; END IF;
  IF tx.kind <> 'expense' OR tx.category <> 'HQ deposit' THEN
    RAISE EXCEPTION 'Only HQ deposit entries can be edited here';
  END IF;

  IF _amount IS NULL OR _amount <= 0 THEN
    RAISE EXCEPTION 'Amount must be greater than zero';
  END IF;
  m := coalesce(nullif(trim(_method), ''), tx.method);
  IF m NOT IN ('cash','bank','bkash','nagad','rocket','card','cheque','online') THEN
    RAISE EXCEPTION 'Unknown payment method %', m;
  END IF;
  v_new_note := CASE WHEN _note IS NULL THEN tx.note ELSE nullif(trim(_note), '') END;

  v_new_created_at := tx.created_at;
  IF _day IS NOT NULL THEN
    v_today := (now() AT TIME ZONE 'Asia/Dhaka')::date;
    IF _day > v_today THEN
      RAISE EXCEPTION 'Deposit date cannot be in the future';
    END IF;
    -- Noon on the Dhaka day, so the row lands on that day no matter
    -- which timezone reads it (0029's day boundary is the Dhaka date).
    v_new_created_at := ((_day::timestamp + time '12:00') AT TIME ZONE 'Asia/Dhaka');
  END IF;

  v_old := jsonb_build_object(
    'amount', tx.amount, 'method', tx.method, 'note', tx.note,
    'day', (tx.created_at AT TIME ZONE 'Asia/Dhaka')::date,
    'created_at', tx.created_at
  );
  v_new := jsonb_build_object(
    'amount', _amount, 'method', m, 'note', v_new_note,
    'day', (v_new_created_at AT TIME ZONE 'Asia/Dhaka')::date,
    'created_at', v_new_created_at
  );

  UPDATE public.transactions
     SET amount = _amount, method = m, note = v_new_note,
         created_at = v_new_created_at
   WHERE id = _transaction;

  PERFORM public.audit_crud_edit('update_hq_deposit', _transaction, v_old, v_new, _reason);

  RETURN _transaction;
END;
$$;

REVOKE ALL ON FUNCTION public.update_hq_deposit(uuid, numeric, text, text, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_hq_deposit(uuid, numeric, text, text, date, text) TO authenticated;

-- ------------------------------------------------- delete_hq_deposit
CREATE OR REPLACE FUNCTION public.delete_hq_deposit(
  _transaction uuid, _reason text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  tx public.transactions;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete an HQ deposit';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to delete an HQ deposit';
  END IF;

  SELECT * INTO tx FROM public.transactions WHERE id = _transaction FOR UPDATE;
  IF tx.id IS NULL THEN RAISE EXCEPTION 'Transaction not found'; END IF;
  IF tx.kind <> 'expense' OR tx.category <> 'HQ deposit' THEN
    RAISE EXCEPTION 'Only HQ deposit entries can be deleted here';
  END IF;

  DELETE FROM public.transactions WHERE id = _transaction;

  PERFORM public.audit_crud_edit('delete_hq_deposit', _transaction,
    jsonb_build_object(
      'branch', tx.branch_id, 'amount', tx.amount, 'method', tx.method,
      'note', tx.note,
      'day', (tx.created_at AT TIME ZONE 'Asia/Dhaka')::date,
      'created_at', tx.created_at
    ),
    NULL, _reason);
END;
$$;

REVOKE ALL ON FUNCTION public.delete_hq_deposit(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_hq_deposit(uuid, text) TO authenticated;

-- ------------------------------------------------ update_manual_income
CREATE OR REPLACE FUNCTION public.update_manual_income(
  _transaction uuid, _category text, _amount numeric, _note text, _method text, _reason text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  tx public.transactions;
  c text;
  m text;
  v_new_note text;
  v_old jsonb;
  v_new jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can edit a manual income entry';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to edit a manual income entry';
  END IF;

  SELECT * INTO tx FROM public.transactions WHERE id = _transaction FOR UPDATE;
  IF tx.id IS NULL THEN RAISE EXCEPTION 'Transaction not found'; END IF;
  -- The reverse_manual_transaction (0029) condition, verbatim: an
  -- unlinked row that add_manual_income recorded. A payroll salary row
  -- looks the same (ref_id NULL) but has no such audit row, so it can
  -- never be edited here.
  IF tx.kind <> 'income' OR tx.ref_id IS NOT NULL OR tx.category = 'Reversal' THEN
    RAISE EXCEPTION 'Only manual, unlinked income entries can be edited here';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.audit_logs
     WHERE action = 'add_manual_income'
       AND details->>'transaction' = tx.id::text
  ) THEN
    RAISE EXCEPTION 'Only manual, unlinked income entries can be edited here';
  END IF;

  IF _amount IS NULL OR _amount <= 0 THEN
    RAISE EXCEPTION 'Amount must be greater than zero';
  END IF;
  c := coalesce(nullif(trim(_category), ''), tx.category);
  m := coalesce(nullif(trim(_method), ''), tx.method);
  IF m NOT IN ('cash','bank','bkash','nagad','rocket','card','cheque','online') THEN
    RAISE EXCEPTION 'Unknown payment method %', m;
  END IF;
  v_new_note := CASE WHEN _note IS NULL THEN tx.note ELSE nullif(trim(_note), '') END;

  v_old := jsonb_build_object(
    'category', tx.category, 'amount', tx.amount,
    'note', tx.note, 'method', tx.method
  );
  v_new := jsonb_build_object(
    'category', c, 'amount', _amount,
    'note', v_new_note, 'method', m
  );

  -- created_at is deliberately untouched: the date a manual income
  -- landed stays where it was.
  UPDATE public.transactions
     SET category = c, amount = _amount, note = v_new_note, method = m
   WHERE id = _transaction;

  PERFORM public.audit_crud_edit('update_manual_income', _transaction, v_old, v_new, _reason);

  RETURN _transaction;
END;
$$;

REVOKE ALL ON FUNCTION public.update_manual_income(uuid, text, numeric, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_manual_income(uuid, text, numeric, text, text, text) TO authenticated;

-- ------------------------------------------------ delete_manual_income
CREATE OR REPLACE FUNCTION public.delete_manual_income(
  _transaction uuid, _reason text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  tx public.transactions;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete a manual income entry';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to delete a manual income entry';
  END IF;

  SELECT * INTO tx FROM public.transactions WHERE id = _transaction FOR UPDATE;
  IF tx.id IS NULL THEN RAISE EXCEPTION 'Transaction not found'; END IF;
  IF tx.kind <> 'income' OR tx.ref_id IS NOT NULL OR tx.category = 'Reversal' THEN
    RAISE EXCEPTION 'Only manual, unlinked income entries can be deleted here';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.audit_logs
     WHERE action = 'add_manual_income'
       AND details->>'transaction' = tx.id::text
  ) THEN
    RAISE EXCEPTION 'Only manual, unlinked income entries can be deleted here';
  END IF;
  -- A row that already has a Reversal must not be deleted as well:
  -- the cash book would count the money twice (once in, once out,
  -- then the original gone).
  IF EXISTS (SELECT 1 FROM public.transactions WHERE ref_id = _transaction AND category = 'Reversal') THEN
    RAISE EXCEPTION 'This income entry has already been reversed — delete the reversal first';
  END IF;

  DELETE FROM public.transactions WHERE id = _transaction;

  PERFORM public.audit_crud_edit('delete_manual_income', _transaction,
    jsonb_build_object(
      'branch', tx.branch_id, 'category', tx.category, 'amount', tx.amount,
      'note', tx.note, 'method', tx.method,
      'day', (tx.created_at AT TIME ZONE 'Asia/Dhaka')::date,
      'created_at', tx.created_at
    ),
    NULL, _reason);
END;
$$;

REVOKE ALL ON FUNCTION public.delete_manual_income(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_manual_income(uuid, text) TO authenticated;

-- ----------------------------------------------------------------- guards
-- Fail loudly if any of the four functions did not land, instead of
-- silently passing while the deposit/income edit has no server side.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'update_hq_deposit'
  ) THEN
    RAISE EXCEPTION '0072 NOT APPLIED: update_hq_deposit() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_hq_deposit'
  ) THEN
    RAISE EXCEPTION '0072 NOT APPLIED: delete_hq_deposit() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'update_manual_income'
  ) THEN
    RAISE EXCEPTION '0072 NOT APPLIED: update_manual_income() is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'delete_manual_income'
  ) THEN
    RAISE EXCEPTION '0072 NOT APPLIED: delete_manual_income() is missing';
  END IF;
  RAISE NOTICE '0072 guard: update/delete_hq_deposit() and update/delete_manual_income() present';
END $$;
