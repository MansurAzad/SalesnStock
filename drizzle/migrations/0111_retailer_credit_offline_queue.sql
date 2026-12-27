-- 0111 — retailer credit sale (and collection) offline queue.
-- Additive only; brand-shop Accounts / Daily Cash untouched.
-- (Coordinator may renumber this migration; nothing here depends on
-- the number except the journal tag.)
--
-- An SR in the field with no internet queues a retailer credit sale
-- on the device (outbox kind 'retailer_credit_sale', payload mirrors
-- the create_retailer_credit_sale arguments + a display snapshot +
-- the dealer-house branch). On sync, apply_offline_op replays it
-- through the PUBLIC create_retailer_credit_sale RPC, so every
-- online rule is re-checked at sync time exactly as online:
-- assigned-SR-or-approver, retailer approved/active, assignment/SR
-- active, dealer-house stock of the assignment brand, paid/method,
-- and credit limit / overdue / override (an SR sale that no longer
-- fits the limit conflicts; only a dealer approver with an override
-- reason can complete it — see resolve below). Policy accruals are
-- recorded atomically inside that RPC (0109), and its wrapper sets
-- the erp.retailer_credit_op guard flag, so replay needs no second
-- accrual call and cannot bypass the sale-type insert guard.
-- First sync wins: an IMEI sold meanwhile conflicts, naming the
-- sold IMEI(s), and stays visible on the Sync page.
--
-- Dates: apply_offline_op already wraps replay in the
-- erp.replay_at GUC (0027) and sales/transactions created_at follow
-- the queued moment. retailer_dhaka_today() now honours the same
-- GUC, so the sale's due_date, retailer-ledger entry_date and any
-- paid-at-sale collection collected_on are the QUEUED Dhaka date,
-- not the sync date. Ledger/collection created_at get the same
-- offline-timestamp trigger sales already have, so statement order
-- and balance_after stay chronological for a late-synced sale.
--
-- Collections queue too (kind 'retailer_collection'): the replay
-- calls record_retailer_collection, which re-validates amount,
-- method, cheque fields and allocations. FIFO allocations are
-- computed at replay (a queued sale from the same device syncs
-- first, oldest-first, so FIFO can settle it); manual allocations
-- to an invoice paid meanwhile conflict visibly instead of
-- over-applying, and any remainder becomes advance. collected_on
-- is the date the SR recorded; ledger entry_date follows it.
-- Editing a collection still needs internet (not queued).
--
-- Approver resolution: resolve_offline_retailer_credit_sale lets a
-- dealer approver apply an SR's conflicted sale with an override
-- reason (credit-limit/overdue clash). The sale keeps its queued
-- date and original SR; credit_approved_by is the approver; the op
-- is marked applied + resolved and audit-logged. An IMEI clash
-- still fails there — first sync wins is not overridable.

-- ------------------------------------------------- widen kind CHECK
-- 0021: a conflict row may carry any kind; an applied row must use a
-- real kind. 0049 added the transient 'claimed' status, whose claim
-- insert also needs to accept the row before the outcome is known —
-- so 'claimed' is exempted the same way (an unknown kind then
-- records a visible conflict instead of blowing up the claim).
DO $$
DECLARE v_con name;
BEGIN
  SELECT conname INTO v_con FROM pg_constraint
   WHERE conrelid = 'public.offline_ops'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%kind%'
     AND pg_get_constraintdef(oid) LIKE '%sale%';
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.offline_ops DROP CONSTRAINT %I',
                   v_con);
  END IF;
END $$;
ALTER TABLE public.offline_ops ADD CONSTRAINT offline_ops_kind_check
  CHECK (status IN ('conflict', 'claimed')
         OR kind IN ('sale', 'kisti', 'expense',
                     'retailer_credit_sale', 'retailer_collection'));

-- -------------------------------------- replay-aware Dhaka "today"
-- Outside replay this is exactly the old function. Inside
-- apply_offline_op / resolve (erp.replay_at set, transaction-local,
-- only writable by those SECURITY DEFINER functions) it returns
-- the queued Dhaka date, with the same sanity bounds as the
-- created_at trigger (0027): never future, never over 400 days
-- back, whatever the device clock said.
CREATE OR REPLACE FUNCTION public.retailer_dhaka_today()
RETURNS date
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_raw text := current_setting('erp.replay_at', true);
  v_at timestamptz;
BEGIN
  IF coalesce(v_raw, '') <> '' THEN
    BEGIN
      v_at := v_raw::timestamptz;
    EXCEPTION WHEN OTHERS THEN
      v_at := NULL;
    END;
    IF v_at IS NOT NULL
       AND v_at < now()
       AND v_at > now() - interval '400 days' THEN
      RETURN (v_at AT TIME ZONE 'Asia/Dhaka')::date;
    END IF;
  END IF;
  RETURN (now() AT TIME ZONE 'Asia/Dhaka')::date;
END $$;
REVOKE ALL ON FUNCTION public.retailer_dhaka_today()
  FROM PUBLIC, anon, authenticated;

-- Ledger/collection rows created by a replay carry the queued
-- moment as created_at (same trigger as sales/transactions, 0027),
-- so statement ordering and balance_after recomputation stay in
-- true chronological order when a sale syncs days later.
DROP TRIGGER IF EXISTS tr_retailer_ledger_offline_timestamp
  ON public.retailer_ledger;
CREATE TRIGGER tr_retailer_ledger_offline_timestamp
  BEFORE INSERT ON public.retailer_ledger
  FOR EACH ROW EXECUTE FUNCTION public.apply_offline_timestamp();

DROP TRIGGER IF EXISTS tr_retailer_collections_offline_timestamp
  ON public.retailer_collections;
CREATE TRIGGER tr_retailer_collections_offline_timestamp
  BEFORE INSERT ON public.retailer_collections
  FOR EACH ROW EXECUTE FUNCTION public.apply_offline_timestamp();

-- ------------------------------------------- retailer sale replay
-- Internal only (revoked): apply_offline_op and the approver
-- resolve below are the callers, after their own authorisation.
-- Locks in the same order as create_retailer_credit_sale
-- (assignment, then stock rows in id order), pre-checks stock so a
-- clash NAMES the sold/unavailable IMEI(s) instead of the inner
-- RPC's generic message, then calls the public RPC — which
-- re-checks everything (including credit limit/overdue/override)
-- and records policy accruals atomically (0109).
CREATE OR REPLACE FUNCTION public.offline_apply_retailer_credit_sale(
  _payload jsonb, _override_reason text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_assignment uuid := nullif(_payload->>'assignment', '')::uuid;
  v_items jsonb := _payload->'items';
  v_ids uuid[];
  v_brand text;
  v_bad text;
  v_branches integer;
  v_override text := coalesce(
    nullif(trim(coalesce(_override_reason, '')), ''),
    nullif(trim(coalesce(_payload->>'override_reason', '')), ''));
BEGIN
  IF v_assignment IS NOT NULL THEN
    SELECT brand INTO v_brand
      FROM public.retailer_sr_assignments
     WHERE id = v_assignment
     FOR UPDATE;
  END IF;

  IF v_items IS NOT NULL AND jsonb_typeof(v_items) = 'array'
     AND jsonb_array_length(v_items) > 0 THEN
    SELECT array_agg(DISTINCT (e->>'item_id')::uuid) INTO v_ids
      FROM jsonb_array_elements(v_items) e
     WHERE nullif(e->>'item_id', '') IS NOT NULL;
    IF v_ids IS NOT NULL THEN
      -- Hold the stock rows so a concurrent sale of the same IMEI
      -- serialises here and the loser reads the final status.
      PERFORM 1 FROM public.inventory_items
       WHERE id = ANY (v_ids) ORDER BY id FOR UPDATE;

      SELECT string_agg(x.label, ', ' ORDER BY x.label) INTO v_bad
        FROM (
          SELECT CASE
                   WHEN i.id IS NULL THEN
                     wanted.item_id::text || ' (item no longer exists)'
                   WHEN i.status <> 'in_stock' THEN
                     i.imei || ' (already ' || i.status || ')'
                   WHEN NOT b.is_dealer_house THEN
                     i.imei || ' (not in dealer-house stock)'
                   ELSE
                     i.imei || ' (brand ' || p.brand
                       || ' does not match assignment brand '
                       || coalesce(v_brand, '?') || ')'
                 END AS label
            FROM unnest(v_ids) AS wanted(item_id)
            LEFT JOIN public.inventory_items i ON i.id = wanted.item_id
            LEFT JOIN public.branches b ON b.id = i.branch_id
            LEFT JOIN public.products p ON p.id = i.product_id
           WHERE i.id IS NULL
              OR i.status <> 'in_stock'
              OR NOT b.is_dealer_house
              OR (v_brand IS NOT NULL
                  AND lower(trim(p.brand)) <> lower(trim(v_brand)))
        ) x;
      IF v_bad IS NOT NULL THEN
        RAISE EXCEPTION 'IMEI not available for this retailer sale (first sync wins): %',
          v_bad;
      END IF;

      SELECT count(DISTINCT branch_id) INTO v_branches
        FROM public.inventory_items WHERE id = ANY (v_ids);
      IF coalesce(v_branches, 0) > 1 THEN
        SELECT string_agg(imei, ', ' ORDER BY imei) INTO v_bad
          FROM public.inventory_items WHERE id = ANY (v_ids);
        RAISE EXCEPTION 'All items must be at the same dealer-house branch: %',
          v_bad;
      END IF;
    END IF;
  END IF;

  -- Public RPC: guard flag + inner sale + atomic policy accrual.
  RETURN public.create_retailer_credit_sale(
    v_assignment, v_items,
    coalesce((_payload->>'paid')::numeric, 0),
    _payload->>'method', v_override,
    nullif(trim(coalesce(_payload->>'note', '')), ''));
END $$;
REVOKE ALL ON FUNCTION public.offline_apply_retailer_credit_sale(
  jsonb, text) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------ apply_offline_op
-- Body copied from 0049 (claim-then-apply); only the retailer
-- branches and the dealer-house branch fill are new.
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
  -- Retailer ops book at the dealer house; fill the branch so the
  -- conflict row is visible to dealer approvers/managers (RLS reads
  -- branch_id) even when the device could not name it.
  IF br IS NULL AND _kind IN ('retailer_credit_sale',
                              'retailer_collection') THEN
    br := public.dealer_house_branch();
  END IF;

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
    ELSIF _kind = 'retailer_credit_sale' THEN
      -- Public RPC inside: assignment/retailer/stock/credit-limit/
      -- overdue/override re-checked, policy accrual atomic (0109),
      -- due/ledger dates = queued date (replay-aware today above).
      res := public.offline_apply_retailer_credit_sale(_payload, NULL)
             || jsonb_build_object('kind', _kind,
                                   'client_ref', _client_ref);
    ELSIF _kind = 'retailer_collection' THEN
      res := public.record_retailer_collection(
        nullif(_payload->>'assignment','')::uuid,
        (_payload->>'amount')::numeric,
        _payload->>'method',
        nullif(trim(coalesce(_payload->>'reference','')), ''),
        nullif(_payload->>'collected_on','')::date,
        CASE WHEN _payload->'allocations' IS NULL
                  OR _payload->'allocations' = 'null'::jsonb
             THEN NULL ELSE _payload->'allocations' END,
        nullif(trim(coalesce(_payload->>'note','')), ''),
        nullif(trim(coalesce(_payload->>'cheque_no','')), ''),
        nullif(_payload->>'cheque_date','')::date)
        || jsonb_build_object('kind', _kind,
                              'client_ref', _client_ref);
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

-- ------------------------------------------- approver resolution
-- A dealer approver applies an SR's conflicted offline retailer
-- credit sale with an override reason. Only the credit-limit /
-- overdue / override clash is resolvable this way: stock, retailer
-- and assignment state are re-checked by the same public RPC, so
-- an IMEI clash (first sync wins) still fails and the op stays a
-- visible conflict. The sale keeps its queued date and its SR
-- (sr_user_id from the assignment, created_by from the replay
-- actor); credit_approved_by and the audit row name the approver.
CREATE OR REPLACE FUNCTION public.resolve_offline_retailer_credit_sale(
  _client_ref uuid, _override_reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  op public.offline_ops%ROWTYPE;
  res jsonb;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION 'Only a dealer approver can apply a conflicted offline retailer credit sale'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_override_reason), '') = '' THEN
    RAISE EXCEPTION 'An override reason is required to apply this sale';
  END IF;

  SELECT * INTO op FROM public.offline_ops
   WHERE client_ref = _client_ref
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Offline operation not found';
  END IF;
  IF op.kind <> 'retailer_credit_sale' THEN
    RAISE EXCEPTION 'This offline operation is not a retailer credit sale';
  END IF;
  IF op.status = 'applied' THEN
    -- Idempotent double-click / second approver: report the result
    -- that already landed instead of selling twice.
    RETURN coalesce(op.result, '{}'::jsonb)
      || jsonb_build_object('status', 'applied',
                            'client_ref', _client_ref);
  END IF;
  IF op.status <> 'conflict' THEN
    RAISE EXCEPTION 'This offline operation is still being replayed';
  END IF;

  PERFORM public.set_offline_replay(op.queued_at, op.user_id);
  BEGIN
    res := public.offline_apply_retailer_credit_sale(
      op.payload, trim(_override_reason));
  EXCEPTION WHEN OTHERS THEN
    PERFORM public.clear_offline_replay();
    RAISE;
  END;
  PERFORM public.clear_offline_replay();

  UPDATE public.offline_ops SET
    status = 'applied', result = res, error = NULL,
    resolved = true, resolved_by = auth.uid(), synced_at = now()
   WHERE client_ref = _client_ref;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'resolve_offline_retailer_credit_sale',
          jsonb_build_object(
            'client_ref', _client_ref,
            'queued_by', op.user_id,
            'queued_at', op.queued_at,
            'device', op.device,
            'previous_error', op.error,
            'override_reason', trim(_override_reason),
            'result', res));
  RETURN res || jsonb_build_object('status', 'applied',
                                   'client_ref', _client_ref);
END $$;
REVOKE ALL ON FUNCTION public.resolve_offline_retailer_credit_sale(
  uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_offline_retailer_credit_sale(
  uuid, text) TO authenticated;

-- ------------------------------------------------------------- guard
-- No new tables: offline_ops is already in the backup allowlist
-- (0109), so backup_v2_tables() is unchanged.
DO $$
DECLARE v_def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO v_def FROM pg_constraint
   WHERE conrelid = 'public.offline_ops'::regclass
     AND conname = 'offline_ops_kind_check';
  IF v_def IS NULL
     OR v_def NOT LIKE '%retailer_credit_sale%'
     OR v_def NOT LIKE '%retailer_collection%' THEN
    RAISE EXCEPTION '0111 NOT APPLIED: offline_ops kind CHECK does not allow retailer kinds';
  END IF;
  IF has_function_privilege('authenticated',
       'public.offline_apply_retailer_credit_sale(jsonb,text)',
       'EXECUTE')
     OR has_function_privilege('anon',
       'public.resolve_offline_retailer_credit_sale(uuid,text)',
       'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.retailer_dhaka_today()', 'EXECUTE') THEN
    RAISE EXCEPTION '0111 NOT APPLIED: internal/anon function privileges are wrong';
  END IF;
  IF NOT has_function_privilege('authenticated',
       'public.resolve_offline_retailer_credit_sale(uuid,text)',
       'EXECUTE') THEN
    RAISE EXCEPTION '0111 NOT APPLIED: approver resolve RPC is not callable';
  END IF;
END $$;
