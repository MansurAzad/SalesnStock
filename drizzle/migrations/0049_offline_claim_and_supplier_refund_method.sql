-- 0049 — offline replay claims its client_ref first (M-1), and a supplier
-- refund keeps the method it was handed back in (M-7)
--
-- M-1 (audit §9): apply_offline_op checked `offline_ops.client_ref` with a
-- plain SELECT and only INSERTed the outcome row at the end, with no lock
-- and no claim step. Two sessions replaying the same op at once both passed
-- the check and both applied; the loser's trailing INSERT then failed with
-- unique_violation — after the money was already written. The sale path was
-- saved by the IMEI row-lock, but the expense path (submit_expense has no
-- dedup) posted the expense and its transactions row twice.
--   Fix (the audit's safer option): claim-then-apply. The claim row is
--   INSERTed FIRST with ON CONFLICT DO NOTHING; exactly one session wins
--   it, and the loser stops and returns what the winner recorded. The claim
--   row lives in the same transaction, so a failed replay rolls its claim
--   back and the next attempt can claim again. A loser that finds the row
--   still owned waits on it (SELECT ... FOR UPDATE) until the winner's
--   transaction ends, then reads the final applied/conflict outcome.
--   The claim needs a third status, 'claimed', so the 0007 status CHECK is
--   widened (same drop + re-add pattern 0021 used for the kind CHECK).
--   Known edge: a 'claimed' row can only commit if the claimer raises
--   outside the apply's exception handler, which no current path does; if
--   one is ever seen committed, the loser returns a conflict naming the
--   replay-in-progress instead of guessing, so the op stays visible
--   instead of vanishing from the outbox.
--
-- M-7 (audit §9): transactions_fill_method (latest 0029, orig 0019) copied
-- the latest purchase_payments.method over a 'Supplier refund' row whenever
-- it was not 'cash' — a refund that arrived by bank for a cash purchase was
-- booked as cash, so the drawer showed the refund money it never held.
-- 'Sale refund' was already excluded in 0029 for exactly this reason.
--   Fix: exclude 'Supplier refund' the same way, so the writer's explicit
--   method stands. The other categories are untouched (verified in the
--   audit: 'finance_settlement'/'Installment' miss the lookups and keep
--   their method).

-- ---------------------------------------------------------------------------
-- 1. M-1 — widen the offline_ops status CHECK so a claim row can exist
-- ---------------------------------------------------------------------------
DO $$
DECLARE v_con name;
BEGIN
  -- 0007 created the status CHECK as offline_ops_status_check; find it by
  -- its definition rather than assuming the name, and drop whatever status
  -- CHECK is there now (old or already-new) so this migration re-runs.
  SELECT conname INTO v_con FROM pg_constraint
   WHERE conrelid = 'public.offline_ops'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%status%'
     AND pg_get_constraintdef(oid) LIKE '%applied%';
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.offline_ops DROP CONSTRAINT %I', v_con);
  END IF;
END $$;
ALTER TABLE public.offline_ops ADD CONSTRAINT offline_ops_status_check
  CHECK (status IN ('applied', 'conflict', 'claimed'));

-- ---------------------------------------------------------------------------
-- 2. M-1 — apply_offline_op: claim first, then apply (body copied from
--    0027; only the idempotency check and the outcome INSERTs changed)
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.apply_offline_op(uuid, text, jsonb, timestamptz, text, uuid);
CREATE OR REPLACE FUNCTION public.apply_offline_op(
  _client_ref uuid, _kind text, _payload jsonb, _queued_at timestamptz, _device text, _actor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE prev public.offline_ops; res jsonb; br uuid; cust uuid; sale_id uuid; st text; v_claimed boolean;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF _actor IS NOT NULL AND _actor <> auth.uid() THEN
    RAISE EXCEPTION 'This queue belongs to another account';
  END IF;
  br := nullif(_payload->>'branch','')::uuid;

  -- Claim first: exactly one session wins this client_ref. A loser stops
  -- here and returns the winner's outcome instead of applying twice.
  INSERT INTO public.offline_ops(client_ref, user_id, branch_id, kind, payload, device, queued_at, status)
  VALUES (_client_ref, auth.uid(), br, _kind, _payload, _device, _queued_at, 'claimed')
  ON CONFLICT (client_ref) DO NOTHING;
  v_claimed := FOUND;
  WHILE NOT v_claimed LOOP
    -- Another session owns this ref. SELECT ... FOR UPDATE waits for its
    -- transaction to end, then reads the outcome it finally recorded.
    SELECT * INTO prev FROM public.offline_ops WHERE client_ref = _client_ref FOR UPDATE;
    IF NOT FOUND THEN
      -- The claiming transaction rolled back, so its row is gone: try again.
      INSERT INTO public.offline_ops(client_ref, user_id, branch_id, kind, payload, device, queued_at, status)
      VALUES (_client_ref, auth.uid(), br, _kind, _payload, _device, _queued_at, 'claimed')
      ON CONFLICT (client_ref) DO NOTHING;
      v_claimed := FOUND;
      CONTINUE;
    END IF;
    IF prev.status = 'claimed' THEN
      -- A committed 'claimed' row should never survive: the claimer always
      -- UPDATEs it to applied/conflict before commit. Refuse rather than
      -- guess, so the op stays visible as a conflict instead of vanishing.
      RETURN jsonb_build_object('status', 'conflict', 'error', 'This offline operation is already being replayed by another session');
    END IF;
    RETURN jsonb_build_object('status', prev.status, 'result', prev.result, 'error', prev.error);
  END LOOP;

  PERFORM public.set_offline_replay(_queued_at, auth.uid());

  BEGIN
    IF _kind = 'sale' THEN
      cust := nullif(_payload->>'customer','')::uuid;
      -- The queue was filled on a device that may hold a customer from another
      -- showroom's screen; create_sale rejects a cross-branch customer, so an
      -- unverified id would turn a good sale into a conflict.
      IF cust IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.customers WHERE id = cust AND branch_id = br) THEN
        cust := NULL;
      END IF;
      IF cust IS NULL AND coalesce(_payload->>'phone','') <> '' THEN
        IF NOT public.can_operate_branch(auth.uid(), br) THEN RAISE EXCEPTION 'Not allowed for this branch'; END IF;
        -- Matched inside the branch: this function reads as the owner, so RLS
        -- does not narrow it, and a phone from another showroom would hijack
        -- the sale's customer.
        SELECT id INTO cust FROM public.customers WHERE phone = _payload->>'phone' AND branch_id = br ORDER BY created_at LIMIT 1;
        IF cust IS NULL THEN
          INSERT INTO public.customers(branch_id, name, phone, nid)
          VALUES (br, coalesce(nullif(_payload->>'cust_name',''), _payload->>'phone'), _payload->>'phone', nullif(_payload->>'nid',''))
          RETURNING id INTO cust;
        END IF;
      END IF;
      sale_id := public.create_sale(br, cust, _payload->'items', coalesce((_payload->>'discount')::numeric,0),
        coalesce((_payload->>'paid')::numeric,0), _payload->>'method', _payload->>'sale_type',
        nullif(_payload->>'months','')::int, nullif(_payload->>'discount_reason',''));
      res := jsonb_build_object('sale_id', sale_id);
    ELSIF _kind = 'kisti' THEN
      SELECT branch_id INTO br FROM public.installments WHERE id = (_payload->>'inst')::uuid;
      -- A collection that came in on bKash has to land on bKash: the day book
      -- splits the drawer from the wallet, and a replay that dropped the
      -- method turned every offline collection into cash.
      PERFORM public.pay_installment((_payload->>'inst')::uuid, (_payload->>'amount')::numeric,
        coalesce(nullif(_payload->>'method',''), 'cash'));
      res := '{}'::jsonb;
    ELSIF _kind = 'expense' THEN
      st := public.submit_expense(br, _payload->>'category', (_payload->>'amount')::numeric, (_payload->>'date')::date,
        _payload->>'method', coalesce(_payload->>'note',''), coalesce(_payload->>'attachment',''),
        nullif(_payload->>'bill_no',''));
      res := jsonb_build_object('expense_voucher', st);
    ELSE
      RAISE EXCEPTION 'Unknown offline action';
    END IF;
  EXCEPTION WHEN OTHERS THEN
    PERFORM public.clear_offline_replay();
    UPDATE public.offline_ops SET status = 'conflict', error = SQLERRM, synced_at = now()
     WHERE client_ref = _client_ref;
    INSERT INTO public.audit_logs(user_id, action, details)
    VALUES (auth.uid(), 'offline_conflict', jsonb_build_object('kind', _kind, 'error', SQLERRM, 'queued_at', _queued_at, 'device', _device));
    RETURN jsonb_build_object('status', 'conflict', 'error', SQLERRM);
  END;

  PERFORM public.clear_offline_replay();
  UPDATE public.offline_ops SET status = 'applied', result = res, synced_at = now()
   WHERE client_ref = _client_ref;
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'offline_sync', jsonb_build_object('kind', _kind, 'client_ref', _client_ref,
           'queued_at', _queued_at, 'result', res));
  RETURN jsonb_build_object('status', 'applied', 'result', res);
END $$;

REVOKE ALL ON FUNCTION public.apply_offline_op(uuid, text, jsonb, timestamptz, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_offline_op(uuid, text, jsonb, timestamptz, text, uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- 3. M-7 — transactions_fill_method: a supplier refund keeps its own
--    method (body copied from 0029; only the category guard changed)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.transactions_fill_method() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE m text;
BEGIN
  -- 'Sale refund' was already excluded in 0029: a refund leaves in the
  -- method it is handed back in. 'Supplier refund' is the same — a bank
  -- refund for a cash purchase must not be rebooked as cash.
  IF NEW.ref_id IS NOT NULL AND NEW.category NOT IN ('Sale refund', 'Supplier refund') THEN
    SELECT payment_method INTO m FROM public.sales WHERE id = NEW.ref_id;
    IF m IS NULL THEN SELECT method INTO m FROM public.expenses WHERE id = NEW.ref_id; END IF;
    IF m IS NULL THEN
      SELECT method INTO m FROM public.purchase_payments
       WHERE purchase_id = NEW.ref_id ORDER BY created_at DESC LIMIT 1;
    END IF;
    IF m IS NOT NULL AND m <> 'cash' THEN NEW.method := m; END IF;
  END IF;
  RETURN NEW;
END $$;
