-- 0112 — Internal transfer financial ledger (house <-> shop).
-- Additive only; brand-shop Accounts page / Daily Cash RPCs untouched.
-- Cash settlement moves through the existing public.transactions
-- cash book (one expense row at the paying branch, one income row at
-- the receiving branch), so Daily Cash sees it with no Accounts code
-- change. Settlement categories are balance-sheet movements, never
-- revenue/expense (see the acct_subledger_totals wrapper below).
--
-- DESIGN DECISIONS (documented choices):
-- * Valuation = cost price. There is NO dealer_price column anywhere
--   in this schema. Phones: inventory_items.purchase_price (the actual
--   IMEI cost); if that is 0, products.purchase_price (catalogue cost)
--   is the fallback; if both are 0 the line is recorded at 0 and the
--   voucher flags it. Accessories: accessory_stock.avg_cost at the
--   moment of transfer (the unit_cost already stamped on the
--   accessory_movements legs). Every line snapshots qty + unit cost,
--   so later price edits never rewrite an obligation.
-- * Timing: dispatch creates an in_transit obligation (visible,
--   valued, NOT a payable yet, excluded from accounting/ageing).
--   Receive activates it: entry_date = receive date, amount =
--   included lines only. Cancel (in transit) cancels it. Reversing a
--   received transfer reverses the obligation; money already settled
--   becomes a refund obligation in the opposite direction.
-- * Damaged/lost on arrival: flagged per IMEI at receive, excluded
--   from the amount the receiving shop owes until an admin resolves
--   the exception (charge the shop / return to source / write off /
--   found). Lost phones get inventory status 'lost'.
-- * Accessory transfers have no dispatch/receive lifecycle in the
--   existing system (record_accessory_movement moves both legs at
--   once), so their obligation is born open at movement time via a
--   trigger on the incoming leg; reversing the movement reverses it.
-- * Historical transfers: NO retroactive debt is created. Only
--   transfers dispatched after this migration (and accessory
--   movements after it) create obligations; a transfer already in
--   transit at go-live creates none on receive. Admins enter an
--   opening internal balance explicitly, or use the backfill
--   preview + explicit apply (entry_date = apply date, never
--   backdated into a closed balance sheet).
-- * Settlement: partial allowed, FIFO oldest obligation first for
--   the exact creditor/debtor pair; overpayment stays as an advance
--   and auto-applies to the next obligation for that pair. Cheque =
--   pending (allocations reserved, no cash-book rows) until cleared
--   (cash-book rows dated the clear date) or bounced (reservations
--   released, no money ever moved).
-- * Accounting: a branch balance sheet shows internal receivable
--   (1250) / payable (2220); the consolidated view ELIMINATES both
--   (gross figures are still returned for information), so no double
--   revenue/profit and consolidated assets do not gross up.
-- * Roles: super_admin / dealer_admin / dealer_manager / accountant
--   manage; branch_manager sees and pays only their own shop's side;
--   owner/auditor read. Per-IMEI unit costs stay behind can_see_cost
--   (branch managers see obligation totals, not unit costs).
--
-- PRE-EXISTING BREAK REPAIRED HERE (verified in snapshot): migration
-- 0106 redefined create_transfer / receive_transfer / cancel_transfer
-- against public.transfers — the legacy live-only table superseded by
-- public.stock_transfers (see LEGACY_LIVE_ONLY_TABLES in
-- src/lib/admin-backup.ts). On a fresh database that table does not
-- exist; on the live database transfer_items.transfer_id still FKs to
-- stock_transfers, so create would FK-fail and receive/cancel would
-- look in the wrong table. 0106 also set cancelled_by/cancelled_at/
-- cancel_reason columns stock_transfers never had, and its
-- update_inventory_item_360 joins public.transfers too. This
-- migration redefines the three transfer RPCs on stock_transfers
-- (restoring 0017 locking/validation, 0033 ensure_branch_product on
-- receive, 0011 cancel reason + restored-count check) and patches
-- update_inventory_item_360's table name in place.

-- ------------------------------------------------- stock_transfers
ALTER TABLE public.stock_transfers
  ADD COLUMN IF NOT EXISTS cancelled_by uuid,
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancel_reason text,
  ADD COLUMN IF NOT EXISTS reversed_by uuid,
  ADD COLUMN IF NOT EXISTS reversed_at timestamptz,
  ADD COLUMN IF NOT EXISTS reverse_reason text;
ALTER TABLE public.stock_transfers
  DROP CONSTRAINT IF EXISTS stock_transfers_status_check;
ALTER TABLE public.stock_transfers
  ADD CONSTRAINT stock_transfers_status_check
  CHECK (status IN ('in_transit','received','cancelled','reversed'));

-- Lost-in-transit phones need a status of their own.
ALTER TABLE public.inventory_items
  DROP CONSTRAINT IF EXISTS inventory_items_status_check;
ALTER TABLE public.inventory_items
  ADD CONSTRAINT inventory_items_status_check
  CHECK (status IN ('in_stock','in_transit','sold','returned',
                    'damaged','lost'));

-- ------------------------------------------------------------ tables
CREATE TABLE IF NOT EXISTS public.internal_transfer_obligations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  voucher_no text NOT NULL UNIQUE DEFAULT
    ('ITL-' || to_char(now(), 'YYMMDD') || '-'
     || substr(gen_random_uuid()::text, 1, 8)),
  kind text NOT NULL CHECK (kind IN
    ('transfer','accessory','opening','adjustment')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN
    ('in_transit','open','cancelled','reversed','void')),
  creditor_branch_id uuid NOT NULL
    REFERENCES public.branches(id) ON DELETE RESTRICT,
  debtor_branch_id uuid NOT NULL
    REFERENCES public.branches(id) ON DELETE RESTRICT,
  stock_transfer_id uuid
    REFERENCES public.stock_transfers(id) ON DELETE SET NULL,
  accessory_transfer_group uuid,
  amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
  dispatch_date date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  -- entry_date = the date the payable exists from (receive date for
  -- transfers, movement date for accessories, chosen date for an
  -- opening). NULL while in transit.
  entry_date date,
  due_date date,
  note text,
  created_by uuid,
  reversed_on date,
  reverse_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (creditor_branch_id <> debtor_branch_id),
  CHECK (status <> 'open' OR entry_date IS NOT NULL),
  CHECK ((status IN ('reversed','void')) = (reversed_on IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_itl_obligations_transfer
  ON public.internal_transfer_obligations (stock_transfer_id)
  WHERE stock_transfer_id IS NOT NULL AND kind = 'transfer';
CREATE UNIQUE INDEX IF NOT EXISTS idx_itl_obligations_accessory
  ON public.internal_transfer_obligations (accessory_transfer_group)
  WHERE accessory_transfer_group IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_itl_obligations_pair
  ON public.internal_transfer_obligations
     (creditor_branch_id, debtor_branch_id, status, entry_date);
CREATE INDEX IF NOT EXISTS idx_itl_obligations_debtor
  ON public.internal_transfer_obligations (debtor_branch_id, status);

CREATE TABLE IF NOT EXISTS public.internal_transfer_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  obligation_id uuid NOT NULL
    REFERENCES public.internal_transfer_obligations(id)
    ON DELETE CASCADE,
  item_id uuid REFERENCES public.inventory_items(id) ON DELETE SET NULL,
  product_id uuid REFERENCES public.products(id) ON DELETE SET NULL,
  imei text,
  imei2 text,
  product_label text,
  qty numeric(12,2) NOT NULL DEFAULT 1 CHECK (qty > 0),
  unit_cost numeric(14,2) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  line_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (line_amount >= 0),
  exception_status text NOT NULL DEFAULT 'none'
    CHECK (exception_status IN ('none','damaged','lost')),
  -- Damaged/lost lines are recorded but excluded from the amount
  -- owed until an admin resolves the exception.
  included_in_amount boolean NOT NULL DEFAULT true,
  exception_note text,
  resolution text CHECK (resolution IS NULL OR resolution IN
    ('charged','returned_to_source','written_off','found')),
  resolved_by uuid,
  resolved_on date,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_itl_lines_obligation
  ON public.internal_transfer_lines (obligation_id);
CREATE INDEX IF NOT EXISTS idx_itl_lines_item
  ON public.internal_transfer_lines (item_id) WHERE item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_itl_lines_exception
  ON public.internal_transfer_lines (exception_status)
  WHERE exception_status <> 'none' AND resolution IS NULL;

CREATE TABLE IF NOT EXISTS public.internal_transfer_settlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  voucher_no text NOT NULL UNIQUE DEFAULT
    ('ITS-' || to_char(now(), 'YYMMDD') || '-'
     || substr(gen_random_uuid()::text, 1, 8)),
  creditor_branch_id uuid NOT NULL
    REFERENCES public.branches(id) ON DELETE RESTRICT,
  debtor_branch_id uuid NOT NULL
    REFERENCES public.branches(id) ON DELETE RESTRICT,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  method text NOT NULL CHECK (method IN
    ('cash','bank','bkash','nagad','rocket','card','online','cheque')),
  status text NOT NULL DEFAULT 'cleared' CHECK (status IN
    ('cleared','pending','bounced','void')),
  settled_on date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  cleared_on date,
  cheque_no text,
  cheque_date date,
  reference text,
  note text,
  payer_transaction_id uuid REFERENCES public.transactions(id)
    ON DELETE SET NULL,
  receiver_transaction_id uuid REFERENCES public.transactions(id)
    ON DELETE SET NULL,
  created_by uuid,
  voided_by uuid,
  voided_on date,
  void_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (creditor_branch_id <> debtor_branch_id),
  CHECK (status <> 'pending' OR method = 'cheque'),
  CHECK (method <> 'cheque' OR status <> 'cleared'
         OR cleared_on IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_itl_settlements_pair
  ON public.internal_transfer_settlements
     (creditor_branch_id, debtor_branch_id, status, settled_on);

CREATE TABLE IF NOT EXISTS public.internal_transfer_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_id uuid NOT NULL
    REFERENCES public.internal_transfer_settlements(id)
    ON DELETE CASCADE,
  obligation_id uuid NOT NULL
    REFERENCES public.internal_transfer_obligations(id)
    ON DELETE CASCADE,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (settlement_id, obligation_id)
);
CREATE INDEX IF NOT EXISTS idx_itl_alloc_obligation
  ON public.internal_transfer_allocations (obligation_id);
CREATE INDEX IF NOT EXISTS idx_itl_alloc_settlement
  ON public.internal_transfer_allocations (settlement_id);

-- --------------------------------------------------------------- RLS
ALTER TABLE public.internal_transfer_obligations
  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.internal_transfer_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.internal_transfer_settlements
  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.internal_transfer_allocations
  ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.internal_transfer_obligations,
  public.internal_transfer_lines,
  public.internal_transfer_settlements,
  public.internal_transfer_allocations
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.internal_transfer_obligations,
  public.internal_transfer_settlements,
  public.internal_transfer_allocations TO authenticated;
GRANT ALL ON public.internal_transfer_obligations,
  public.internal_transfer_lines,
  public.internal_transfer_settlements,
  public.internal_transfer_allocations TO service_role;
-- Lines carry per-IMEI unit cost: no direct SELECT grant at all.
-- They are read through internal_transfer_voucher(), which masks
-- unit costs for roles that may not see cost.

CREATE OR REPLACE FUNCTION public.can_manage_internal_transfers(
  _uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
     WHERE user_id = _uid
       AND role IN ('super_admin','dealer_admin','dealer_manager',
                    'accountant'))
$$;
REVOKE ALL ON FUNCTION public.can_manage_internal_transfers(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_manage_internal_transfers(uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.can_view_internal_transfer_pair(
  _uid uuid, _creditor uuid, _debtor uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT public.can_manage_internal_transfers(_uid)
      OR EXISTS (SELECT 1 FROM public.user_roles
                  WHERE user_id = _uid
                    AND role IN ('owner','auditor'))
      OR (EXISTS (SELECT 1 FROM public.user_roles
                   WHERE user_id = _uid AND role = 'branch_manager')
          AND public.user_branch(_uid) IN (_creditor, _debtor))
$$;
REVOKE ALL ON FUNCTION
  public.can_view_internal_transfer_pair(uuid, uuid, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.can_view_internal_transfer_pair(uuid, uuid, uuid)
  TO authenticated;

DROP POLICY IF EXISTS "read internal transfer obligations"
  ON public.internal_transfer_obligations;
CREATE POLICY "read internal transfer obligations"
  ON public.internal_transfer_obligations
  FOR SELECT TO authenticated
  USING (public.can_view_internal_transfer_pair(
           auth.uid(), creditor_branch_id, debtor_branch_id));
DROP POLICY IF EXISTS "read internal transfer settlements"
  ON public.internal_transfer_settlements;
CREATE POLICY "read internal transfer settlements"
  ON public.internal_transfer_settlements
  FOR SELECT TO authenticated
  USING (public.can_view_internal_transfer_pair(
           auth.uid(), creditor_branch_id, debtor_branch_id));
DROP POLICY IF EXISTS "read internal transfer allocations"
  ON public.internal_transfer_allocations;
CREATE POLICY "read internal transfer allocations"
  ON public.internal_transfer_allocations
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1
                   FROM public.internal_transfer_obligations o
                  WHERE o.id = obligation_id
                    AND public.can_view_internal_transfer_pair(
                          auth.uid(), o.creditor_branch_id,
                          o.debtor_branch_id)));

DO $$
DECLARE v_table text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication
              WHERE pubname = 'supabase_realtime') THEN
    FOREACH v_table IN ARRAY ARRAY[
      'internal_transfer_obligations',
      'internal_transfer_settlements',
      'internal_transfer_allocations'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_publication_tables
                      WHERE pubname = 'supabase_realtime'
                        AND schemaname = 'public'
                        AND tablename = v_table) THEN
        EXECUTE format(
          'ALTER PUBLICATION supabase_realtime ADD TABLE public.%I',
          v_table);
      END IF;
    END LOOP;
  END IF;
END $$;

-- ------------------------------------------------- internal helpers
-- Cleared money allocated to one obligation. _as_of NULL = now;
-- otherwise an allocation counts from max(cleared_on, entry_date)
-- and a settlement voided on/before _as_of does not count, while one
-- voided after _as_of still counted on that date.
CREATE OR REPLACE FUNCTION public.internal_transfer_obligation_paid(
  _obligation uuid, _as_of date DEFAULT NULL)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT coalesce(sum(a.amount), 0)
    FROM public.internal_transfer_allocations a
    JOIN public.internal_transfer_settlements s
      ON s.id = a.settlement_id
    JOIN public.internal_transfer_obligations o
      ON o.id = a.obligation_id
   WHERE a.obligation_id = _obligation
     AND s.cleared_on IS NOT NULL
     AND s.status IN ('cleared','void')
     AND (_as_of IS NULL
          OR (greatest(s.cleared_on, o.entry_date) <= _as_of
              AND (s.voided_on IS NULL OR s.voided_on > _as_of)))
$$;
REVOKE ALL ON FUNCTION
  public.internal_transfer_obligation_paid(uuid, date)
  FROM PUBLIC, anon, authenticated;

-- Pending-cheque reservations against one obligation (not money yet,
-- but the amount is spoken for and FIFO must not double-allocate it).
CREATE OR REPLACE FUNCTION
  public.internal_transfer_obligation_pending(_obligation uuid)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT coalesce(sum(a.amount), 0)
    FROM public.internal_transfer_allocations a
    JOIN public.internal_transfer_settlements s
      ON s.id = a.settlement_id
   WHERE a.obligation_id = _obligation AND s.status = 'pending'
$$;
REVOKE ALL ON FUNCTION
  public.internal_transfer_obligation_pending(uuid)
  FROM PUBLIC, anon, authenticated;

-- Allocate one settlement's unallocated remainder FIFO to the oldest
-- open obligations of its pair. Returns the amount allocated now.
CREATE OR REPLACE FUNCTION public.internal_transfer_allocate(
  _settlement uuid)
RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  s public.internal_transfer_settlements%ROWTYPE;
  o record;
  v_free numeric;
  v_take numeric;
  v_total numeric := 0;
BEGIN
  SELECT * INTO s FROM public.internal_transfer_settlements
   WHERE id = _settlement FOR UPDATE;
  IF NOT FOUND OR s.status NOT IN ('cleared','pending') THEN
    RETURN 0;
  END IF;
  SELECT s.amount - coalesce(sum(amount), 0) INTO v_free
    FROM public.internal_transfer_allocations
   WHERE settlement_id = _settlement;
  IF v_free <= 0 THEN RETURN 0; END IF;
  FOR o IN
    SELECT ob.id, ob.amount
      FROM public.internal_transfer_obligations ob
     WHERE ob.creditor_branch_id = s.creditor_branch_id
       AND ob.debtor_branch_id = s.debtor_branch_id
       AND ob.status = 'open'
     ORDER BY ob.entry_date, ob.created_at, ob.id
     FOR UPDATE OF ob
  LOOP
    EXIT WHEN v_free <= 0;
    v_take := least(v_free,
      o.amount
      - public.internal_transfer_obligation_paid(o.id)
      - public.internal_transfer_obligation_pending(o.id));
    IF v_take > 0 THEN
      INSERT INTO public.internal_transfer_allocations
        (settlement_id, obligation_id, amount)
      VALUES (_settlement, o.id, v_take)
      ON CONFLICT (settlement_id, obligation_id)
      DO UPDATE SET amount =
        public.internal_transfer_allocations.amount + EXCLUDED.amount;
      v_free := v_free - v_take;
      v_total := v_total + v_take;
    END IF;
  END LOOP;
  RETURN v_total;
END $$;
REVOKE ALL ON FUNCTION public.internal_transfer_allocate(uuid)
  FROM PUBLIC, anon, authenticated;

-- Apply every cleared advance (unallocated remainder) of a pair to
-- its open obligations. Called when an obligation becomes open and
-- when a cheque bounces (reservations freed).
CREATE OR REPLACE FUNCTION public.internal_transfer_apply_advances(
  _creditor uuid, _debtor uuid)
RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE s record; v_total numeric := 0;
BEGIN
  FOR s IN
    SELECT id FROM public.internal_transfer_settlements
     WHERE creditor_branch_id = _creditor
       AND debtor_branch_id = _debtor
       AND status = 'cleared'
     ORDER BY settled_on, created_at, id
  LOOP
    v_total := v_total + public.internal_transfer_allocate(s.id);
  END LOOP;
  RETURN v_total;
END $$;
REVOKE ALL ON FUNCTION
  public.internal_transfer_apply_advances(uuid, uuid)
  FROM PUBLIC, anon, authenticated;

-- Post the two cash-book rows for a cleared settlement. Debtor
-- branch expense, creditor branch income, same method, dated the
-- clear date so Daily Cash lands on the right day in both branches.
CREATE OR REPLACE FUNCTION public.internal_transfer_post_cash(
  _settlement uuid, _on date)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  s public.internal_transfer_settlements%ROWTYPE;
  v_payer uuid;
  v_receiver uuid;
  v_note text;
BEGIN
  SELECT * INTO s FROM public.internal_transfer_settlements
   WHERE id = _settlement FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Settlement not found'; END IF;
  IF s.payer_transaction_id IS NOT NULL THEN RETURN; END IF;
  v_note := 'Internal transfer settlement ' || s.voucher_no
    || coalesce(' · ' || nullif(trim(s.reference), ''), '')
    || coalesce(' · ' || nullif(trim(s.note), ''), '');
  INSERT INTO public.transactions
    (branch_id, kind, category, amount, note, ref_id, method,
     created_by, created_at)
  VALUES (s.debtor_branch_id, 'expense',
          'Internal transfer settlement', s.amount, v_note, s.id,
          s.method, s.created_by,
          (_on + time '12:00') AT TIME ZONE 'Asia/Dhaka')
  RETURNING id INTO v_payer;
  INSERT INTO public.transactions
    (branch_id, kind, category, amount, note, ref_id, method,
     created_by, created_at)
  VALUES (s.creditor_branch_id, 'income',
          'Internal transfer receipt', s.amount, v_note, s.id,
          s.method, s.created_by,
          (_on + time '12:00') AT TIME ZONE 'Asia/Dhaka')
  RETURNING id INTO v_receiver;
  UPDATE public.internal_transfer_settlements
     SET payer_transaction_id = v_payer,
         receiver_transaction_id = v_receiver,
         updated_at = now()
   WHERE id = _settlement;
END $$;
REVOKE ALL ON FUNCTION public.internal_transfer_post_cash(uuid, date)
  FROM PUBLIC, anon, authenticated;

-- Reverse an open obligation (transfer reversed / accessory movement
-- reversed / admin void). Settled money becomes a refund obligation
-- in the opposite direction. Pending cheques block the reversal so
-- a reservation can never point at a dead obligation.
CREATE OR REPLACE FUNCTION public.internal_transfer_reverse_obligation(
  _obligation uuid, _reason text, _status text DEFAULT 'reversed')
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  o public.internal_transfer_obligations%ROWTYPE;
  v_paid numeric;
  v_refund uuid;
BEGIN
  SELECT * INTO o FROM public.internal_transfer_obligations
   WHERE id = _obligation FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Obligation not found'; END IF;
  IF o.status IN ('reversed','void','cancelled') THEN
    RETURN NULL;
  END IF;
  IF public.internal_transfer_obligation_pending(_obligation) > 0 THEN
    RAISE EXCEPTION
      'A pending cheque is allocated to this obligation — clear, bounce or void that cheque first';
  END IF;
  v_paid := public.internal_transfer_obligation_paid(_obligation);
  UPDATE public.internal_transfer_obligations
     SET status = _status,
         reversed_on = (now() AT TIME ZONE 'Asia/Dhaka')::date,
         reverse_reason = nullif(trim(coalesce(_reason, '')), ''),
         updated_at = now()
   WHERE id = _obligation;
  IF v_paid > 0 THEN
    INSERT INTO public.internal_transfer_obligations
      (kind, status, creditor_branch_id, debtor_branch_id, amount,
       dispatch_date, entry_date, due_date, note, created_by)
    VALUES ('adjustment', 'open', o.debtor_branch_id,
            o.creditor_branch_id, v_paid,
            (now() AT TIME ZONE 'Asia/Dhaka')::date,
            (now() AT TIME ZONE 'Asia/Dhaka')::date,
            (now() AT TIME ZONE 'Asia/Dhaka')::date,
            'Refund of settled amount after reversal of '
              || o.voucher_no
              || coalesce(' · ' || nullif(trim(_reason), ''), ''),
            auth.uid())
    RETURNING id INTO v_refund;
    PERFORM public.internal_transfer_apply_advances(
      o.debtor_branch_id, o.creditor_branch_id);
  END IF;
  RETURN v_refund;
END $$;
REVOKE ALL ON FUNCTION
  public.internal_transfer_reverse_obligation(uuid, text, text)
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------- transfer RPCs (repaired)
-- create_transfer: 0017 locking/validation on stock_transfers plus
-- the in-transit obligation with per-IMEI cost snapshot lines.
CREATE OR REPLACE FUNCTION public.create_transfer(
  _from uuid, _to uuid, _item_ids uuid[], _note text DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  t_id uuid;
  bad int;
  v_obligation uuid;
  v_total numeric;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;
  IF _from IS NULL OR _to IS NULL OR _from = _to THEN
    RAISE EXCEPTION 'Source and destination must differ';
  END IF;
  IF NOT (public.is_dealer_approver(auth.uid())
          OR public.can_operate_branch(auth.uid(), _from)) THEN
    RAISE EXCEPTION 'Not allowed for source branch'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(array_length(_item_ids, 1), 0) = 0 THEN
    RAISE EXCEPTION 'No items selected';
  END IF;
  IF array_length(_item_ids, 1)
       <> (SELECT count(DISTINCT x) FROM unnest(_item_ids) x) THEN
    RAISE EXCEPTION 'The same item was selected twice';
  END IF;
  PERFORM 1 FROM public.inventory_items
   WHERE id = ANY (_item_ids) ORDER BY id FOR UPDATE;
  SELECT count(*) INTO bad FROM public.inventory_items
   WHERE id = ANY (_item_ids)
     AND (branch_id <> _from OR status <> 'in_stock');
  IF bad > 0 THEN
    RAISE EXCEPTION 'Some items are not in stock at source branch';
  END IF;
  IF (SELECT count(*) FROM public.inventory_items
       WHERE id = ANY (_item_ids)) <> array_length(_item_ids, 1) THEN
    RAISE EXCEPTION 'Some items were not found';
  END IF;

  INSERT INTO public.stock_transfers
    (from_branch_id, to_branch_id, note, created_by)
  VALUES (_from, _to, nullif(trim(coalesce(_note, '')), ''), auth.uid())
  RETURNING id INTO t_id;
  INSERT INTO public.transfer_items (transfer_id, item_id)
  SELECT t_id, unnest(_item_ids);
  UPDATE public.inventory_items SET status = 'in_transit'
   WHERE id = ANY (_item_ids);

  -- In-transit financial record: valued now, payable only on receive.
  INSERT INTO public.internal_transfer_obligations
    (kind, status, creditor_branch_id, debtor_branch_id,
     stock_transfer_id, amount, note, created_by)
  VALUES ('transfer', 'in_transit', _from, _to, t_id, 0,
          nullif(trim(coalesce(_note, '')), ''), auth.uid())
  RETURNING id INTO v_obligation;
  INSERT INTO public.internal_transfer_lines
    (obligation_id, item_id, product_id, imei, imei2, product_label,
     qty, unit_cost, line_amount)
  SELECT v_obligation, i.id, i.product_id, i.imei, i.imei2,
         trim(p.brand || ' ' || p.model
              || coalesce(' ' || nullif(p.variant, ''), '')),
         1,
         coalesce(nullif(i.purchase_price, 0), p.purchase_price, 0),
         coalesce(nullif(i.purchase_price, 0), p.purchase_price, 0)
    FROM public.inventory_items i
    JOIN public.products p ON p.id = i.product_id
   WHERE i.id = ANY (_item_ids);
  SELECT coalesce(sum(line_amount), 0) INTO v_total
    FROM public.internal_transfer_lines
   WHERE obligation_id = v_obligation;
  UPDATE public.internal_transfer_obligations
     SET amount = v_total, updated_at = now()
   WHERE id = v_obligation;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'create_transfer',
          jsonb_build_object('transfer', t_id,
                             'count', array_length(_item_ids, 1),
                             'obligation', v_obligation,
                             'value', v_total));
  RETURN t_id;
END $$;
REVOKE ALL ON FUNCTION public.create_transfer(uuid, uuid, uuid[], text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_transfer(uuid, uuid, uuid[], text)
  TO authenticated;

-- Shared receive core. _damaged / _lost item ids are flagged and
-- excluded from the amount owed; everything else lands in stock at
-- the destination (0033 ensure_branch_product preserved).
CREATE OR REPLACE FUNCTION public.internal_transfer_receive_core(
  _transfer uuid, _damaged uuid[], _lost uuid[], _note text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  t public.stock_transfers%ROWTYPE;
  stock record;
  branch_product uuid;
  v_obligation uuid;
  v_total numeric;
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;
  SELECT * INTO t FROM public.stock_transfers
   WHERE id = _transfer FOR UPDATE;
  IF t.id IS NULL THEN RAISE EXCEPTION 'Transfer not found'; END IF;
  IF t.status <> 'in_transit' THEN
    RAISE EXCEPTION
      'Only an in-transit transfer can be received (this one is %)',
      t.status;
  END IF;
  IF NOT public.can_operate_branch(auth.uid(), t.to_branch_id) THEN
    RAISE EXCEPTION 'Not allowed to receive stock into that branch'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(coalesce(_damaged, ARRAY[]::uuid[])
                                   || coalesce(_lost, ARRAY[]::uuid[])) x
              WHERE x NOT IN (SELECT item_id FROM public.transfer_items
                               WHERE transfer_id = _transfer)) THEN
    RAISE EXCEPTION 'Damaged/lost items must belong to this transfer';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(coalesce(_damaged, ARRAY[]::uuid[])) x
              WHERE x = ANY (coalesce(_lost, ARRAY[]::uuid[]))) THEN
    RAISE EXCEPTION 'An item cannot be both damaged and lost';
  END IF;

  FOR stock IN
    SELECT i.id, i.product_id
      FROM public.transfer_items ti
      JOIN public.inventory_items i ON i.id = ti.item_id
     WHERE ti.transfer_id = _transfer
     ORDER BY i.id
     FOR UPDATE OF i
  LOOP
    IF stock.id = ANY (coalesce(_lost, ARRAY[]::uuid[])) THEN
      UPDATE public.inventory_items SET status = 'lost'
       WHERE id = stock.id;
    ELSIF stock.id = ANY (coalesce(_damaged, ARRAY[]::uuid[])) THEN
      branch_product := public.ensure_branch_product(
        stock.product_id, t.to_branch_id);
      UPDATE public.inventory_items
         SET status = 'damaged', branch_id = t.to_branch_id,
             product_id = branch_product
       WHERE id = stock.id;
    ELSE
      branch_product := public.ensure_branch_product(
        stock.product_id, t.to_branch_id);
      UPDATE public.inventory_items
         SET status = 'in_stock', branch_id = t.to_branch_id,
             product_id = branch_product
       WHERE id = stock.id;
    END IF;
  END LOOP;

  UPDATE public.stock_transfers
     SET status = 'received', received_by = auth.uid(),
         received_at = now()
   WHERE id = _transfer;

  -- Financial entry on receive. A transfer dispatched before this
  -- migration has no obligation row and creates no retroactive debt.
  SELECT id INTO v_obligation
    FROM public.internal_transfer_obligations
   WHERE stock_transfer_id = _transfer AND kind = 'transfer'
   FOR UPDATE;
  IF v_obligation IS NOT NULL THEN
    UPDATE public.internal_transfer_lines
       SET exception_status = CASE
             WHEN item_id = ANY (coalesce(_lost, ARRAY[]::uuid[]))
               THEN 'lost'
             WHEN item_id = ANY (coalesce(_damaged, ARRAY[]::uuid[]))
               THEN 'damaged'
             ELSE 'none' END,
           included_in_amount =
             NOT (item_id = ANY (coalesce(_lost, ARRAY[]::uuid[])
                                 || coalesce(_damaged, ARRAY[]::uuid[]))),
           exception_note = CASE
             WHEN item_id = ANY (coalesce(_lost, ARRAY[]::uuid[])
                                 || coalesce(_damaged, ARRAY[]::uuid[]))
               THEN nullif(trim(coalesce(_note, '')), '')
             ELSE exception_note END
     WHERE obligation_id = v_obligation;
    SELECT coalesce(sum(line_amount) FILTER (WHERE included_in_amount),
                    0)
      INTO v_total
      FROM public.internal_transfer_lines
     WHERE obligation_id = v_obligation;
    UPDATE public.internal_transfer_obligations
       SET status = 'open', amount = v_total,
           entry_date = v_today, due_date = v_today,
           updated_at = now()
     WHERE id = v_obligation;
    PERFORM public.internal_transfer_apply_advances(
      t.from_branch_id, t.to_branch_id);
  END IF;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'receive_transfer',
          jsonb_build_object('transfer', _transfer,
                             'obligation', v_obligation,
                             'damaged', coalesce(_damaged, ARRAY[]::uuid[]),
                             'lost', coalesce(_lost, ARRAY[]::uuid[])));
END $$;
REVOKE ALL ON FUNCTION
  public.internal_transfer_receive_core(uuid, uuid[], uuid[], text)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.receive_transfer(_transfer uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  PERFORM public.internal_transfer_receive_core(
    _transfer, ARRAY[]::uuid[], ARRAY[]::uuid[], NULL);
END $$;
REVOKE ALL ON FUNCTION public.receive_transfer(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.receive_transfer(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.receive_transfer_with_exceptions(
  _transfer uuid, _damaged_item_ids uuid[], _lost_item_ids uuid[],
  _note text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF (coalesce(array_length(_damaged_item_ids, 1), 0)
      + coalesce(array_length(_lost_item_ids, 1), 0)) > 0
     AND coalesce(trim(_note), '') = '' THEN
    RAISE EXCEPTION 'A note is required for damaged / lost items';
  END IF;
  PERFORM public.internal_transfer_receive_core(
    _transfer, _damaged_item_ids, _lost_item_ids, _note);
END $$;
REVOKE ALL ON FUNCTION
  public.receive_transfer_with_exceptions(uuid, uuid[], uuid[], text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.receive_transfer_with_exceptions(uuid, uuid[], uuid[], text)
  TO authenticated;

-- cancel_transfer: 0011 semantics restored on stock_transfers
-- (reason required, restored count verified) + obligation cancelled.
CREATE OR REPLACE FUNCTION public.cancel_transfer(
  _transfer uuid, _reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  t public.stock_transfers%ROWTYPE;
  restored integer;
  expected integer;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;
  SELECT * INTO t FROM public.stock_transfers
   WHERE id = _transfer FOR UPDATE;
  IF t.id IS NULL THEN RAISE EXCEPTION 'Transfer not found'; END IF;
  IF t.status <> 'in_transit' THEN
    RAISE EXCEPTION
      'Only an in-transit transfer can be cancelled (this one is %)',
      t.status;
  END IF;
  IF NOT (public.is_dealer_approver(auth.uid())
          OR public.can_approve_branch(auth.uid(), t.from_branch_id)) THEN
    RAISE EXCEPTION
      'Only the source branch manager or admin can cancel'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'Cancellation reason is required';
  END IF;
  SELECT count(DISTINCT item_id) INTO expected
    FROM public.transfer_items WHERE transfer_id = _transfer;
  UPDATE public.inventory_items
     SET status = 'in_stock', branch_id = t.from_branch_id
   WHERE id IN (SELECT item_id FROM public.transfer_items
                 WHERE transfer_id = _transfer)
     AND status = 'in_transit';
  GET DIAGNOSTICS restored = ROW_COUNT;
  IF restored <> expected THEN
    RAISE EXCEPTION 'Transfer items changed; refresh and try again';
  END IF;
  UPDATE public.stock_transfers
     SET status = 'cancelled', cancelled_by = auth.uid(),
         cancelled_at = now(), cancel_reason = trim(_reason)
   WHERE id = _transfer;
  UPDATE public.internal_transfer_obligations
     SET status = 'cancelled',
         reversed_on = (now() AT TIME ZONE 'Asia/Dhaka')::date,
         reverse_reason = trim(_reason), updated_at = now()
   WHERE stock_transfer_id = _transfer AND kind = 'transfer'
     AND status = 'in_transit';
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'cancel_transfer',
          jsonb_build_object('transfer', _transfer,
                             'reason', trim(_reason),
                             'items', restored));
END $$;
REVOKE ALL ON FUNCTION public.cancel_transfer(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_transfer(uuid, text)
  TO authenticated;

-- Reverse a RECEIVED transfer: stock back to source, obligation
-- reversed, settled money becomes a refund obligation. Items must
-- still be in stock at the destination (sold/damaged/lost items
-- block it — resolve those first).
CREATE OR REPLACE FUNCTION public.reverse_received_transfer(
  _transfer uuid, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  t public.stock_transfers%ROWTYPE;
  v_obligation uuid;
  v_refund uuid;
  v_bad integer;
  stock record;
BEGIN
  IF NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin, Dealer Admin or Dealer Manager can reverse a received transfer'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to reverse a transfer';
  END IF;
  SELECT * INTO t FROM public.stock_transfers
   WHERE id = _transfer FOR UPDATE;
  IF t.id IS NULL THEN RAISE EXCEPTION 'Transfer not found'; END IF;
  IF t.status <> 'received' THEN
    RAISE EXCEPTION
      'Only a received transfer can be reversed (this one is %)',
      t.status;
  END IF;
  SELECT count(*) INTO v_bad
    FROM public.transfer_items ti
    JOIN public.inventory_items i ON i.id = ti.item_id
   WHERE ti.transfer_id = _transfer
     AND NOT (i.status = 'in_stock' AND i.branch_id = t.to_branch_id);
  IF v_bad > 0 THEN
    RAISE EXCEPTION
      '% item(s) are no longer in stock at the destination — this transfer cannot be reversed as a whole',
      v_bad;
  END IF;
  SELECT id INTO v_obligation
    FROM public.internal_transfer_obligations
   WHERE stock_transfer_id = _transfer AND kind = 'transfer';
  IF v_obligation IS NOT NULL THEN
    v_refund := public.internal_transfer_reverse_obligation(
      v_obligation, trim(_reason), 'reversed');
  END IF;
  FOR stock IN
    SELECT i.id, i.product_id
      FROM public.transfer_items ti
      JOIN public.inventory_items i ON i.id = ti.item_id
     WHERE ti.transfer_id = _transfer
     ORDER BY i.id
     FOR UPDATE OF i
  LOOP
    UPDATE public.inventory_items
       SET status = 'in_stock', branch_id = t.from_branch_id,
           product_id = public.ensure_branch_product(
             stock.product_id, t.from_branch_id)
     WHERE id = stock.id;
  END LOOP;
  UPDATE public.stock_transfers
     SET status = 'reversed', reversed_by = auth.uid(),
         reversed_at = now(), reverse_reason = trim(_reason)
   WHERE id = _transfer;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'reverse_received_transfer',
          jsonb_build_object('transfer', _transfer,
                             'reason', trim(_reason),
                             'obligation', v_obligation,
                             'refund_obligation', v_refund));
  RETURN jsonb_build_object('transfer_id', _transfer,
                            'obligation_id', v_obligation,
                            'refund_obligation_id', v_refund);
END $$;
REVOKE ALL ON FUNCTION public.reverse_received_transfer(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reverse_received_transfer(uuid, text)
  TO authenticated;

-- Resolve a damaged/lost exception line.
--   charged            shop pays after all (adjustment obligation)
--   returned_to_source damaged phone goes back to source branch
--   written_off        nobody pays; stock stays damaged/lost
--   found              lost phone found, back in stock at source
CREATE OR REPLACE FUNCTION public.resolve_transfer_exception(
  _line uuid, _resolution text, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  l public.internal_transfer_lines%ROWTYPE;
  o public.internal_transfer_obligations%ROWTYPE;
  v_adjustment uuid;
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
BEGIN
  IF NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin, Dealer Admin or Dealer Manager can resolve transfer exceptions'
      USING ERRCODE = '42501';
  END IF;
  IF _resolution NOT IN ('charged','returned_to_source',
                         'written_off','found') THEN
    RAISE EXCEPTION 'Invalid resolution %', coalesce(_resolution, '');
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;
  SELECT * INTO l FROM public.internal_transfer_lines
   WHERE id = _line FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Transfer line not found'; END IF;
  IF l.exception_status = 'none' OR l.resolution IS NOT NULL THEN
    RAISE EXCEPTION 'This line has no open exception';
  END IF;
  SELECT * INTO o FROM public.internal_transfer_obligations
   WHERE id = l.obligation_id FOR UPDATE;
  IF _resolution = 'found' AND l.exception_status <> 'lost' THEN
    RAISE EXCEPTION 'Only a lost item can be marked found';
  END IF;
  IF _resolution = 'returned_to_source'
     AND l.exception_status <> 'damaged' THEN
    RAISE EXCEPTION 'Only a damaged item can be returned to source';
  END IF;

  IF _resolution = 'charged' AND l.line_amount > 0 THEN
    INSERT INTO public.internal_transfer_obligations
      (kind, status, creditor_branch_id, debtor_branch_id,
       stock_transfer_id, amount, dispatch_date, entry_date, due_date,
       note, created_by)
    VALUES ('adjustment', 'open', o.creditor_branch_id,
            o.debtor_branch_id, o.stock_transfer_id, l.line_amount,
            v_today, v_today, v_today,
            'Damaged/lost exception charged after review ('
              || l.exception_status || ' ' || coalesce(l.imei, '')
              || ') · ' || trim(_reason), auth.uid())
    RETURNING id INTO v_adjustment;
    INSERT INTO public.internal_transfer_lines
      (obligation_id, item_id, product_id, imei, imei2, product_label,
       qty, unit_cost, line_amount, exception_status,
       included_in_amount, resolution, resolved_by, resolved_on)
    VALUES (v_adjustment, l.item_id, l.product_id, l.imei, l.imei2,
            l.product_label, l.qty, l.unit_cost, l.line_amount,
            l.exception_status, true, 'charged', auth.uid(), v_today);
    PERFORM public.internal_transfer_apply_advances(
      o.creditor_branch_id, o.debtor_branch_id);
  ELSIF _resolution = 'returned_to_source' AND l.item_id IS NOT NULL THEN
    UPDATE public.inventory_items
       SET branch_id = o.creditor_branch_id, status = 'damaged',
           product_id = public.ensure_branch_product(
             product_id, o.creditor_branch_id)
     WHERE id = l.item_id;
  ELSIF _resolution = 'found' AND l.item_id IS NOT NULL THEN
    UPDATE public.inventory_items
       SET branch_id = o.creditor_branch_id, status = 'in_stock',
           product_id = public.ensure_branch_product(
             product_id, o.creditor_branch_id)
     WHERE id = l.item_id AND status = 'lost';
  END IF;

  UPDATE public.internal_transfer_lines
     SET resolution = _resolution, resolved_by = auth.uid(),
         resolved_on = v_today,
         exception_note = coalesce(exception_note || ' · ', '')
           || trim(_reason)
   WHERE id = _line;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'resolve_transfer_exception',
          jsonb_build_object('line', _line, 'imei', l.imei,
                             'exception', l.exception_status,
                             'resolution', _resolution,
                             'reason', trim(_reason),
                             'adjustment_obligation', v_adjustment));
  RETURN jsonb_build_object('line_id', _line,
                            'resolution', _resolution,
                            'adjustment_obligation_id', v_adjustment);
END $$;
REVOKE ALL ON FUNCTION
  public.resolve_transfer_exception(uuid, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.resolve_transfer_exception(uuid, text, text)
  TO authenticated;

-- ------------------------------------------- accessory transfers
-- record_accessory_movement inserts the outgoing leg then the
-- incoming leg sharing a transfer_group. The obligation is created
-- on the incoming leg (both branches known then), valued at the
-- legs' unit_cost (source avg_cost). A reversal inserts legs with
-- reverses_id set; the debtor-side reversal leg (qty_delta < 0)
-- reverses the obligation exactly once.
CREATE OR REPLACE FUNCTION public.internal_transfer_accessory_trigger()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_from uuid;
  v_obligation uuid;
  v_label text;
  v_amount numeric;
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
BEGIN
  IF NEW.movement_type <> 'transfer'
     OR NEW.transfer_group IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.reverses_id IS NOT NULL THEN
    IF NEW.qty_delta < 0 THEN
      SELECT id INTO v_obligation
        FROM public.internal_transfer_obligations
       WHERE accessory_transfer_group = NEW.transfer_group;
      IF v_obligation IS NOT NULL THEN
        PERFORM public.internal_transfer_reverse_obligation(
          v_obligation,
          coalesce(nullif(trim(NEW.reason), ''),
                   'Accessory transfer reversed'),
          'reversed');
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.qty_delta <= 0 THEN RETURN NEW; END IF;
  SELECT branch_id INTO v_from FROM public.accessory_movements
   WHERE transfer_group = NEW.transfer_group AND qty_delta < 0
     AND reverses_id IS NULL
   ORDER BY created_at LIMIT 1;
  IF v_from IS NULL OR v_from = NEW.branch_id THEN RETURN NEW; END IF;
  SELECT trim(brand || ' ' || model
              || coalesce(' ' || nullif(variant, ''), ''))
    INTO v_label FROM public.products WHERE id = NEW.product_id;
  v_amount := round(NEW.qty_delta * coalesce(NEW.unit_cost, 0), 2);
  INSERT INTO public.internal_transfer_obligations
    (kind, status, creditor_branch_id, debtor_branch_id,
     accessory_transfer_group, amount, dispatch_date, entry_date,
     due_date, note, created_by)
  VALUES ('accessory', 'open', v_from, NEW.branch_id,
          NEW.transfer_group, v_amount, v_today, v_today, v_today,
          nullif(trim(coalesce(NEW.reason, '')), ''), NEW.created_by)
  ON CONFLICT (accessory_transfer_group)
    WHERE accessory_transfer_group IS NOT NULL DO NOTHING
  RETURNING id INTO v_obligation;
  IF v_obligation IS NOT NULL THEN
    INSERT INTO public.internal_transfer_lines
      (obligation_id, product_id, product_label, qty, unit_cost,
       line_amount)
    VALUES (v_obligation, NEW.product_id, v_label, NEW.qty_delta,
            coalesce(NEW.unit_cost, 0), v_amount);
    PERFORM public.internal_transfer_apply_advances(
      v_from, NEW.branch_id);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.internal_transfer_accessory_trigger()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_internal_transfer_accessory
  ON public.accessory_movements;
CREATE TRIGGER trg_internal_transfer_accessory
  AFTER INSERT ON public.accessory_movements
  FOR EACH ROW
  EXECUTE FUNCTION public.internal_transfer_accessory_trigger();

-- ------------------------------------------------------ settlements
CREATE OR REPLACE FUNCTION public.record_internal_settlement(
  _creditor uuid, _debtor uuid, _amount numeric, _method text,
  _date date DEFAULT NULL, _reference text DEFAULT NULL,
  _cheque_no text DEFAULT NULL, _cheque_date date DEFAULT NULL,
  _note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_id uuid;
  v_status text;
  v_date date := coalesce(_date,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
  v_allocated numeric;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;
  IF _creditor IS NULL OR _debtor IS NULL OR _creditor = _debtor THEN
    RAISE EXCEPTION 'Creditor and debtor branches must differ';
  END IF;
  IF NOT (public.can_manage_internal_transfers(auth.uid())
          OR (EXISTS (SELECT 1 FROM public.user_roles
                       WHERE user_id = auth.uid()
                         AND role = 'branch_manager')
              AND public.user_branch(auth.uid()) = _debtor)) THEN
    RAISE EXCEPTION
      'Not allowed to settle this internal balance (a branch manager can pay only their own shop''s payable)'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(_amount, 0) <= 0 THEN
    RAISE EXCEPTION 'Settlement amount must be above zero';
  END IF;
  IF _method NOT IN ('cash','bank','bkash','nagad','rocket','card',
                     'online','cheque') THEN
    RAISE EXCEPTION 'Invalid payment method %', coalesce(_method, '');
  END IF;
  IF _method = 'cheque'
     AND coalesce(trim(_cheque_no), '') = '' THEN
    RAISE EXCEPTION 'Cheque number is required for a cheque settlement';
  END IF;
  IF v_date > (now() AT TIME ZONE 'Asia/Dhaka')::date THEN
    RAISE EXCEPTION 'Settlement date cannot be in the future';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.branches WHERE id = _creditor)
     OR NOT EXISTS (SELECT 1 FROM public.branches WHERE id = _debtor) THEN
    RAISE EXCEPTION 'Branch not found';
  END IF;
  v_status := CASE WHEN _method = 'cheque' THEN 'pending'
                   ELSE 'cleared' END;
  INSERT INTO public.internal_transfer_settlements
    (creditor_branch_id, debtor_branch_id, amount, method, status,
     settled_on, cleared_on, cheque_no, cheque_date, reference, note,
     created_by)
  VALUES (_creditor, _debtor, round(_amount, 2), _method, v_status,
          v_date,
          CASE WHEN v_status = 'cleared' THEN v_date END,
          nullif(trim(coalesce(_cheque_no, '')), ''), _cheque_date,
          nullif(trim(coalesce(_reference, '')), ''),
          nullif(trim(coalesce(_note, '')), ''), auth.uid())
  RETURNING id INTO v_id;
  v_allocated := public.internal_transfer_allocate(v_id);
  IF v_status = 'cleared' THEN
    PERFORM public.internal_transfer_post_cash(v_id, v_date);
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'record_internal_settlement',
          jsonb_build_object('settlement', v_id,
                             'creditor', _creditor, 'debtor', _debtor,
                             'amount', round(_amount, 2),
                             'method', _method, 'status', v_status,
                             'allocated', v_allocated));
  RETURN jsonb_build_object(
    'settlement_id', v_id, 'status', v_status,
    'allocated', v_allocated,
    'advance', round(_amount, 2) - v_allocated);
END $$;
REVOKE ALL ON FUNCTION public.record_internal_settlement(
  uuid, uuid, numeric, text, date, text, text, date, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_internal_settlement(
  uuid, uuid, numeric, text, date, text, text, date, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.set_internal_cheque_status(
  _settlement uuid, _status text, _date date DEFAULT NULL,
  _reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  s public.internal_transfer_settlements%ROWTYPE;
  v_date date := coalesce(_date,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
BEGIN
  IF _status NOT IN ('cleared','bounced') THEN
    RAISE EXCEPTION 'Cheque status must be cleared or bounced';
  END IF;
  SELECT * INTO s FROM public.internal_transfer_settlements
   WHERE id = _settlement FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Settlement not found'; END IF;
  IF NOT (public.can_manage_internal_transfers(auth.uid())
          OR (EXISTS (SELECT 1 FROM public.user_roles
                       WHERE user_id = auth.uid()
                         AND role = 'branch_manager')
              AND public.user_branch(auth.uid())
                  = s.creditor_branch_id)) THEN
    RAISE EXCEPTION
      'Not allowed to confirm this cheque (the receiving branch or a manager confirms)'
      USING ERRCODE = '42501';
  END IF;
  IF s.method <> 'cheque' OR s.status <> 'pending' THEN
    RAISE EXCEPTION 'This cheque is not pending';
  END IF;
  IF v_date > (now() AT TIME ZONE 'Asia/Dhaka')::date THEN
    RAISE EXCEPTION 'Cheque date cannot be in the future';
  END IF;
  IF _status = 'cleared' THEN
    UPDATE public.internal_transfer_settlements
       SET status = 'cleared', cleared_on = v_date,
           updated_at = now()
     WHERE id = _settlement;
    PERFORM public.internal_transfer_post_cash(_settlement, v_date);
  ELSE
    UPDATE public.internal_transfer_settlements
       SET status = 'bounced', updated_at = now(),
           note = coalesce(note || ' · ', '')
             || 'Cheque bounced'
             || coalesce(': ' || nullif(trim(_reason), ''), '')
     WHERE id = _settlement;
    -- Reservations released; cleared advances may now apply.
    PERFORM public.internal_transfer_apply_advances(
      s.creditor_branch_id, s.debtor_branch_id);
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'internal_cheque_' || _status,
          jsonb_build_object('settlement', _settlement,
                             'amount', s.amount, 'date', v_date,
                             'reason', _reason));
END $$;
REVOKE ALL ON FUNCTION
  public.set_internal_cheque_status(uuid, text, date, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.set_internal_cheque_status(uuid, text, date, text)
  TO authenticated;

-- Void a settlement (manager roles, reason required). Cleared money
-- is reversed in both cash books on the void date; history is kept.
CREATE OR REPLACE FUNCTION public.void_internal_settlement(
  _settlement uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  s public.internal_transfer_settlements%ROWTYPE;
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_note text;
BEGIN
  IF NOT public.can_manage_internal_transfers(auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed to void internal settlements'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to void a settlement';
  END IF;
  SELECT * INTO s FROM public.internal_transfer_settlements
   WHERE id = _settlement FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Settlement not found'; END IF;
  IF s.status = 'void' THEN
    RAISE EXCEPTION 'This settlement is already void';
  END IF;
  IF s.status = 'bounced' THEN
    RAISE EXCEPTION 'A bounced cheque cannot be voided';
  END IF;
  UPDATE public.internal_transfer_settlements
     SET status = 'void', voided_by = auth.uid(), voided_on = v_today,
         void_reason = trim(_reason), updated_at = now()
   WHERE id = _settlement;
  IF s.payer_transaction_id IS NOT NULL THEN
    v_note := 'Void of internal transfer settlement ' || s.voucher_no
      || ' · ' || trim(_reason);
    INSERT INTO public.transactions
      (branch_id, kind, category, amount, note, ref_id, method,
       created_by, created_at)
    VALUES (s.debtor_branch_id, 'income',
            'Internal transfer receipt', s.amount, v_note, s.id,
            s.method, auth.uid(),
            (v_today + time '12:00') AT TIME ZONE 'Asia/Dhaka');
    INSERT INTO public.transactions
      (branch_id, kind, category, amount, note, ref_id, method,
       created_by, created_at)
    VALUES (s.creditor_branch_id, 'expense',
            'Internal transfer settlement', s.amount, v_note, s.id,
            s.method, auth.uid(),
            (v_today + time '12:00') AT TIME ZONE 'Asia/Dhaka');
  END IF;
  PERFORM public.internal_transfer_apply_advances(
    s.creditor_branch_id, s.debtor_branch_id);
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'void_internal_settlement',
          jsonb_build_object('settlement', _settlement,
                             'amount', s.amount,
                             'reason', trim(_reason)));
END $$;
REVOKE ALL ON FUNCTION public.void_internal_settlement(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.void_internal_settlement(uuid, text)
  TO authenticated;

-- ------------------------------------- opening balance + backfill
CREATE OR REPLACE FUNCTION public.record_internal_opening_balance(
  _creditor uuid, _debtor uuid, _amount numeric, _date date,
  _note text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.user_roles
                  WHERE user_id = auth.uid()
                    AND role IN ('super_admin','dealer_admin')) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer Admin can enter an opening internal balance'
      USING ERRCODE = '42501';
  END IF;
  IF _creditor IS NULL OR _debtor IS NULL OR _creditor = _debtor THEN
    RAISE EXCEPTION 'Creditor and debtor branches must differ';
  END IF;
  IF coalesce(_amount, 0) <= 0 THEN
    RAISE EXCEPTION 'Opening amount must be above zero';
  END IF;
  IF coalesce(trim(_note), '') = '' THEN
    RAISE EXCEPTION 'A note is required for an opening balance';
  END IF;
  IF _date IS NOT NULL
     AND _date > (now() AT TIME ZONE 'Asia/Dhaka')::date THEN
    RAISE EXCEPTION 'Opening date cannot be in the future';
  END IF;
  INSERT INTO public.internal_transfer_obligations
    (kind, status, creditor_branch_id, debtor_branch_id, amount,
     dispatch_date, entry_date, due_date, note, created_by)
  VALUES ('opening', 'open', _creditor, _debtor, round(_amount, 2),
          coalesce(_date, (now() AT TIME ZONE 'Asia/Dhaka')::date),
          coalesce(_date, (now() AT TIME ZONE 'Asia/Dhaka')::date),
          coalesce(_date, (now() AT TIME ZONE 'Asia/Dhaka')::date),
          trim(_note), auth.uid())
  RETURNING id INTO v_id;
  PERFORM public.internal_transfer_apply_advances(_creditor, _debtor);
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'record_internal_opening_balance',
          jsonb_build_object('obligation', v_id,
                             'creditor', _creditor, 'debtor', _debtor,
                             'amount', round(_amount, 2),
                             'note', trim(_note)));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.record_internal_opening_balance(
  uuid, uuid, numeric, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_internal_opening_balance(
  uuid, uuid, numeric, date, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.void_internal_obligation(
  _obligation uuid, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  o public.internal_transfer_obligations%ROWTYPE;
  v_refund uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.user_roles
                  WHERE user_id = auth.uid()
                    AND role IN ('super_admin','dealer_admin')) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer Admin can void an opening/adjustment obligation'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;
  SELECT * INTO o FROM public.internal_transfer_obligations
   WHERE id = _obligation FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Obligation not found'; END IF;
  IF o.kind NOT IN ('opening','adjustment') THEN
    RAISE EXCEPTION
      'Transfer obligations are reversed through their transfer, not voided here';
  END IF;
  IF o.status <> 'open' THEN
    RAISE EXCEPTION 'This obligation is %', o.status;
  END IF;
  v_refund := public.internal_transfer_reverse_obligation(
    _obligation, trim(_reason), 'void');
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'void_internal_obligation',
          jsonb_build_object('obligation', _obligation,
                             'reason', trim(_reason),
                             'refund_obligation', v_refund));
  RETURN jsonb_build_object('obligation_id', _obligation,
                            'refund_obligation_id', v_refund);
END $$;
REVOKE ALL ON FUNCTION public.void_internal_obligation(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.void_internal_obligation(uuid, text)
  TO authenticated;

-- Backfill PREVIEW only: historical received transfers (and accessory
-- transfer groups) with no obligation, valued at CURRENT cost (the
-- dispatch-time snapshot does not exist for them). Nothing is
-- written here; apply is a separate explicit Super Admin action.
CREATE OR REPLACE FUNCTION public.internal_transfer_backfill_preview(
  _from date DEFAULT NULL, _to date DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v jsonb;
BEGIN
  IF NOT public.can_manage_internal_transfers(auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed' USING ERRCODE = '42501';
  END IF;
  WITH phone AS (
    SELECT t.id AS source_id, 'stock_transfer' AS source_type,
           t.transfer_no AS reference,
           t.from_branch_id AS creditor, t.to_branch_id AS debtor,
           (t.received_at AT TIME ZONE 'Asia/Dhaka')::date AS on_date,
           count(ti.id)::integer AS qty,
           coalesce(sum(coalesce(nullif(i.purchase_price, 0),
                                 p.purchase_price, 0)), 0) AS amount
      FROM public.stock_transfers t
      JOIN public.transfer_items ti ON ti.transfer_id = t.id
      JOIN public.inventory_items i ON i.id = ti.item_id
      JOIN public.products p ON p.id = i.product_id
     WHERE t.status = 'received'
       AND NOT EXISTS (
         SELECT 1 FROM public.internal_transfer_obligations o
          WHERE o.stock_transfer_id = t.id)
       AND (_from IS NULL
            OR (t.received_at AT TIME ZONE 'Asia/Dhaka')::date >= _from)
       AND (_to IS NULL
            OR (t.received_at AT TIME ZONE 'Asia/Dhaka')::date <= _to)
     GROUP BY t.id
  ), accessory AS (
    SELECT m.transfer_group AS source_id,
           'accessory_group' AS source_type,
           'Accessory transfer' AS reference,
           out_leg.branch_id AS creditor, m.branch_id AS debtor,
           coalesce(m.moved_on,
                    (m.created_at AT TIME ZONE 'Asia/Dhaka')::date)
             AS on_date,
           m.qty_delta AS qty,
           round(m.qty_delta * coalesce(m.unit_cost, 0), 2) AS amount
      FROM public.accessory_movements m
      JOIN public.accessory_movements out_leg
        ON out_leg.transfer_group = m.transfer_group
       AND out_leg.qty_delta < 0 AND out_leg.reverses_id IS NULL
     WHERE m.movement_type = 'transfer' AND m.qty_delta > 0
       AND m.reverses_id IS NULL AND m.reversed_by IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM public.internal_transfer_obligations o
          WHERE o.accessory_transfer_group = m.transfer_group)
       AND (_from IS NULL OR coalesce(m.moved_on,
              (m.created_at AT TIME ZONE 'Asia/Dhaka')::date) >= _from)
       AND (_to IS NULL OR coalesce(m.moved_on,
              (m.created_at AT TIME ZONE 'Asia/Dhaka')::date) <= _to)
  ), all_rows AS (SELECT * FROM phone UNION ALL SELECT * FROM accessory)
  SELECT jsonb_build_object(
    'rows', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'source_id', source_id, 'source_type', source_type,
        'reference', reference, 'creditor_branch_id', creditor,
        'debtor_branch_id', debtor, 'on_date', on_date,
        'qty', qty, 'amount', amount)
        ORDER BY on_date, reference) FROM all_rows), '[]'::jsonb),
    'total_amount', coalesce((SELECT sum(amount) FROM all_rows), 0),
    'count', (SELECT count(*) FROM all_rows))
  INTO v;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION
  public.internal_transfer_backfill_preview(date, date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.internal_transfer_backfill_preview(date, date)
  TO authenticated;

-- Explicit backfill apply: Super Admin + reason + chosen sources.
-- entry_date is TODAY (the decision date), never the historical
-- transfer date, so past balance sheets are not rewritten.
CREATE OR REPLACE FUNCTION public.internal_transfer_backfill_apply(
  _source_ids uuid[], _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_preview jsonb;
  r jsonb;
  v_id uuid;
  v_count integer := 0;
  v_total numeric := 0;
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can apply a backfill'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required for backfill';
  END IF;
  IF coalesce(array_length(_source_ids, 1), 0) = 0 THEN
    RAISE EXCEPTION 'No transfers selected';
  END IF;
  v_preview := public.internal_transfer_backfill_preview(NULL, NULL);
  FOR r IN SELECT * FROM jsonb_array_elements(v_preview->'rows') LOOP
    CONTINUE WHEN NOT ((r->>'source_id')::uuid = ANY (_source_ids));
    CONTINUE WHEN coalesce((r->>'amount')::numeric, 0) <= 0;
    INSERT INTO public.internal_transfer_obligations
      (kind, status, creditor_branch_id, debtor_branch_id,
       stock_transfer_id, accessory_transfer_group, amount,
       dispatch_date, entry_date, due_date, note, created_by)
    VALUES ('adjustment', 'open',
            (r->>'creditor_branch_id')::uuid,
            (r->>'debtor_branch_id')::uuid,
            CASE WHEN r->>'source_type' = 'stock_transfer'
                 THEN (r->>'source_id')::uuid END,
            CASE WHEN r->>'source_type' = 'accessory_group'
                 THEN (r->>'source_id')::uuid END,
            (r->>'amount')::numeric,
            (r->>'on_date')::date, v_today, v_today,
            'Backfill approved by Super Admin for '
              || (r->>'reference') || ' · ' || trim(_reason),
            auth.uid())
    RETURNING id INTO v_id;
    IF r->>'source_type' = 'stock_transfer' THEN
      INSERT INTO public.internal_transfer_lines
        (obligation_id, item_id, product_id, imei, imei2,
         product_label, qty, unit_cost, line_amount)
      SELECT v_id, i.id, i.product_id, i.imei, i.imei2,
             trim(p.brand || ' ' || p.model
                  || coalesce(' ' || nullif(p.variant, ''), '')),
             1,
             coalesce(nullif(i.purchase_price, 0),
                      p.purchase_price, 0),
             coalesce(nullif(i.purchase_price, 0),
                      p.purchase_price, 0)
        FROM public.transfer_items ti
        JOIN public.inventory_items i ON i.id = ti.item_id
        JOIN public.products p ON p.id = i.product_id
       WHERE ti.transfer_id = (r->>'source_id')::uuid;
    ELSE
      INSERT INTO public.internal_transfer_lines
        (obligation_id, product_id, product_label, qty, unit_cost,
         line_amount)
      SELECT v_id, m.product_id,
             trim(p.brand || ' ' || p.model
                  || coalesce(' ' || nullif(p.variant, ''), '')),
             m.qty_delta, coalesce(m.unit_cost, 0),
             round(m.qty_delta * coalesce(m.unit_cost, 0), 2)
        FROM public.accessory_movements m
        JOIN public.products p ON p.id = m.product_id
       WHERE m.transfer_group = (r->>'source_id')::uuid
         AND m.qty_delta > 0 AND m.reverses_id IS NULL;
    END IF;
    PERFORM public.internal_transfer_apply_advances(
      (r->>'creditor_branch_id')::uuid,
      (r->>'debtor_branch_id')::uuid);
    v_count := v_count + 1;
    v_total := v_total + (r->>'amount')::numeric;
  END LOOP;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'internal_transfer_backfill_apply',
          jsonb_build_object('count', v_count, 'total', v_total,
                             'reason', trim(_reason),
                             'sources', to_jsonb(_source_ids)));
  RETURN jsonb_build_object('created', v_count, 'total', v_total);
END $$;
REVOKE ALL ON FUNCTION
  public.internal_transfer_backfill_apply(uuid[], text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.internal_transfer_backfill_apply(uuid[], text)
  TO authenticated;

-- ---------------------------------------------- summary / ageing
-- Pair balances + ageing buckets. Branch managers are scoped to
-- their own shop automatically; managers/owner/auditor may pass a
-- branch or NULL for all pairs.
CREATE OR REPLACE FUNCTION public.internal_transfer_summary(
  _branch uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_branch uuid := _branch;
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v jsonb;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;
  IF NOT (public.can_manage_internal_transfers(auth.uid())
          OR EXISTS (SELECT 1 FROM public.user_roles
                      WHERE user_id = auth.uid()
                        AND role IN ('owner','auditor'))) THEN
    IF EXISTS (SELECT 1 FROM public.user_roles
                WHERE user_id = auth.uid()
                  AND role = 'branch_manager') THEN
      v_branch := public.user_branch(auth.uid());
      IF v_branch IS NULL THEN
        RAISE EXCEPTION 'No branch assigned' USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION 'Not allowed' USING ERRCODE = '42501';
    END IF;
  END IF;
  WITH ob AS (
    SELECT o.*,
           public.internal_transfer_obligation_paid(o.id) AS paid,
           public.internal_transfer_obligation_pending(o.id) AS pending
      FROM public.internal_transfer_obligations o
     WHERE v_branch IS NULL
        OR o.creditor_branch_id = v_branch
        OR o.debtor_branch_id = v_branch
  ), obligation_pairs AS (
    SELECT creditor_branch_id, debtor_branch_id,
      coalesce(sum(amount - paid) FILTER (WHERE status = 'open'), 0)
        AS outstanding,
      coalesce(sum(pending) FILTER (WHERE status = 'open'), 0)
        AS pending_cheque,
      coalesce(sum(amount) FILTER (WHERE status = 'in_transit'), 0)
        AS in_transit_value,
      count(*) FILTER (WHERE status = 'open'
                         AND amount - paid - pending > 0)
        AS open_count,
      min(entry_date) FILTER (WHERE status = 'open'
                                AND amount - paid - pending > 0)
        AS oldest_entry,
      coalesce(sum(amount - paid - pending) FILTER (
        WHERE status = 'open' AND v_today - entry_date <= 30), 0)
        AS bucket_0_30,
      coalesce(sum(amount - paid - pending) FILTER (
        WHERE status = 'open'
          AND v_today - entry_date BETWEEN 31 AND 60), 0)
        AS bucket_31_60,
      coalesce(sum(amount - paid - pending) FILTER (
        WHERE status = 'open'
          AND v_today - entry_date BETWEEN 61 AND 90), 0)
        AS bucket_61_90,
      coalesce(sum(amount - paid - pending) FILTER (
        WHERE status = 'open' AND v_today - entry_date > 90), 0)
        AS bucket_90_plus
    FROM ob
    GROUP BY creditor_branch_id, debtor_branch_id
  ), advances AS (
    SELECT s.creditor_branch_id, s.debtor_branch_id,
           sum(s.amount - coalesce(a.allocated, 0)) AS advance
      FROM public.internal_transfer_settlements s
      LEFT JOIN (SELECT settlement_id, sum(amount) AS allocated
                   FROM public.internal_transfer_allocations
                  GROUP BY settlement_id) a
        ON a.settlement_id = s.id
     WHERE s.status = 'cleared'
       AND (v_branch IS NULL OR s.creditor_branch_id = v_branch
            OR s.debtor_branch_id = v_branch)
     GROUP BY s.creditor_branch_id, s.debtor_branch_id
    HAVING sum(s.amount - coalesce(a.allocated, 0)) > 0
  ), pairs AS (
    SELECT * FROM obligation_pairs
    UNION ALL
    SELECT a.creditor_branch_id, a.debtor_branch_id, 0, 0, 0, 0,
           NULL::date, 0, 0, 0, 0
      FROM advances a
     WHERE NOT EXISTS (SELECT 1 FROM obligation_pairs op
                        WHERE op.creditor_branch_id
                                = a.creditor_branch_id
                          AND op.debtor_branch_id
                                = a.debtor_branch_id)
  )
  SELECT jsonb_build_object(
    'branch_id', v_branch,
    'pairs', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'creditor_branch_id', p.creditor_branch_id,
        'debtor_branch_id', p.debtor_branch_id,
        'outstanding', p.outstanding,
        'pending_cheque', p.pending_cheque,
        'in_transit_value', p.in_transit_value,
        'open_count', p.open_count,
        'oldest_entry', p.oldest_entry,
        'ageing', jsonb_build_object(
          'bucket_0_30', p.bucket_0_30,
          'bucket_31_60', p.bucket_31_60,
          'bucket_61_90', p.bucket_61_90,
          'bucket_90_plus', p.bucket_90_plus),
        'advance', coalesce((SELECT a.advance FROM advances a
                              WHERE a.creditor_branch_id
                                      = p.creditor_branch_id
                                AND a.debtor_branch_id
                                      = p.debtor_branch_id), 0))
        ORDER BY p.outstanding DESC) FROM pairs p), '[]'::jsonb))
  INTO v;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION public.internal_transfer_summary(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.internal_transfer_summary(uuid)
  TO authenticated;

-- Transfer voucher payload (print). Unit costs are masked unless the
-- caller may see cost; totals are always shown (a shop must know
-- what it owes).
CREATE OR REPLACE FUNCTION public.internal_transfer_voucher(
  _obligation uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  o public.internal_transfer_obligations%ROWTYPE;
  v_cost boolean := public.can_see_cost(auth.uid());
  v jsonb;
BEGIN
  SELECT * INTO o FROM public.internal_transfer_obligations
   WHERE id = _obligation;
  IF NOT FOUND THEN RAISE EXCEPTION 'Obligation not found'; END IF;
  IF NOT public.can_view_internal_transfer_pair(
       auth.uid(), o.creditor_branch_id, o.debtor_branch_id) THEN
    RAISE EXCEPTION 'Not allowed' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_build_object(
    'obligation', to_jsonb(o),
    'creditor_name', (SELECT name FROM public.branches
                       WHERE id = o.creditor_branch_id),
    'debtor_name', (SELECT name FROM public.branches
                     WHERE id = o.debtor_branch_id),
    'transfer_no', (SELECT transfer_no FROM public.stock_transfers
                     WHERE id = o.stock_transfer_id),
    'paid', public.internal_transfer_obligation_paid(o.id),
    'pending_cheque',
      public.internal_transfer_obligation_pending(o.id),
    'outstanding', CASE WHEN o.status = 'open'
      THEN o.amount - public.internal_transfer_obligation_paid(o.id)
      ELSE 0 END,
    'lines', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', l.id, 'imei', l.imei, 'imei2', l.imei2,
        'product_label', l.product_label, 'qty', l.qty,
        'unit_cost', CASE WHEN v_cost THEN l.unit_cost END,
        'line_amount', CASE WHEN v_cost THEN l.line_amount END,
        'exception_status', l.exception_status,
        'included_in_amount', l.included_in_amount,
        'resolution', l.resolution)
        ORDER BY l.created_at, l.id)
      FROM public.internal_transfer_lines l
     WHERE l.obligation_id = o.id), '[]'::jsonb),
    'settlements', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'settlement_id', s.id, 'voucher_no', s.voucher_no,
        'amount', a.amount, 'method', s.method, 'status', s.status,
        'settled_on', s.settled_on, 'cleared_on', s.cleared_on,
        'cheque_no', s.cheque_no)
        ORDER BY s.settled_on, s.created_at)
      FROM public.internal_transfer_allocations a
      JOIN public.internal_transfer_settlements s
        ON s.id = a.settlement_id
     WHERE a.obligation_id = o.id AND s.status <> 'void'),
      '[]'::jsonb))
  INTO v;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION public.internal_transfer_voucher(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.internal_transfer_voucher(uuid)
  TO authenticated;

-- ------------------------------------------------------- accounting
INSERT INTO public.chart_of_accounts
  (code, name, account_type, normal_balance, is_system) VALUES
  ('1250','Internal transfer receivable','asset','debit',true),
  ('2220','Internal transfer payable','liability','credit',true)
ON CONFLICT (code) DO NOTHING;

-- Wrapper (0108/0109 pattern): rename the current
-- acct_subledger_totals once, then adjust. Settlement cash-book rows
-- are removed from other income / expenses (never profit), internal
-- receivable/payable are added for a branch view and ELIMINATED in
-- the consolidated view, and consolidated cash flow does not gross
-- up with internal movements. Balances are dated: obligations count
-- from entry_date, settlements from cleared_on (voids from
-- voided_on), so the as-of balance sheet (0107, which calls this
-- function with _to = as-of) stays consistent.
DO $$
BEGIN
  IF to_regprocedure(
       'public.acct_subledger_totals_0112_inner(date,date,uuid)')
     IS NULL THEN
    ALTER FUNCTION public.acct_subledger_totals(date, date, uuid)
      RENAME TO acct_subledger_totals_0112_inner;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.acct_subledger_totals_0112_inner(date, date, uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.acct_subledger_totals(
  _from date, _to date, _branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v jsonb;
  v_from date := coalesce(_from, '2000-01-01'::date);
  v_to date := coalesce(_to,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
  v_income_adj numeric;
  v_expense_adj numeric;
  v_categories jsonb;
  v_receivable numeric;
  v_payable numeric;
  v_gross_receivable numeric;
  v_gross_payable numeric;
  v_pending numeric;
  v_in_transit numeric;
BEGIN
  v := public.acct_subledger_totals_0112_inner(_from, _to, _branch);

  SELECT coalesce(sum(amount), 0) INTO v_income_adj
    FROM public.transactions
   WHERE kind = 'income'
     AND category IN ('Internal transfer settlement',
                      'Internal transfer receipt')
     AND (_branch IS NULL OR branch_id = _branch)
     AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
         BETWEEN v_from AND v_to;
  SELECT coalesce(sum(amount), 0) INTO v_expense_adj
    FROM public.transactions
   WHERE kind = 'expense'
     AND category IN ('Internal transfer settlement',
                      'Internal transfer receipt')
     AND (_branch IS NULL OR branch_id = _branch)
     AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
         BETWEEN v_from AND v_to;
  IF v_income_adj <> 0 THEN
    v := v || jsonb_build_object('other_income',
      coalesce((v->>'other_income')::numeric, 0) - v_income_adj);
  END IF;
  IF v_expense_adj <> 0 THEN
    SELECT coalesce(jsonb_agg(
             jsonb_build_object('category', category,
                                'total', total)
             ORDER BY total DESC), '[]'::jsonb)
      INTO v_categories
      FROM (SELECT category, sum(total) AS total
              FROM (SELECT (x->>'category') AS category,
                           (x->>'total')::numeric AS total
                      FROM jsonb_array_elements(
                             coalesce(v->'expenses_by_category',
                                      '[]'::jsonb)) x
                     WHERE (x->>'category') NOT IN
                       ('Internal transfer settlement',
                        'Internal transfer receipt')) u
             GROUP BY category HAVING sum(total) <> 0) g;
    v := v || jsonb_build_object(
      'expenses_by_category', v_categories,
      'expenses_total',
        coalesce((v->>'expenses_total')::numeric, 0) - v_expense_adj);
  END IF;
  IF _branch IS NULL THEN
    -- Consolidated cash flow: internal movements net to zero and
    -- must not inflate cash in/out.
    v := v || jsonb_build_object(
      'cash_in_period',
        coalesce((v->>'cash_in_period')::numeric, 0) - v_income_adj,
      'cash_out_period',
        coalesce((v->>'cash_out_period')::numeric, 0) - v_expense_adj);
  END IF;

  WITH ob AS (
    SELECT o.creditor_branch_id, o.debtor_branch_id,
           o.amount
             - public.internal_transfer_obligation_paid(o.id, v_to)
             AS outstanding
      FROM public.internal_transfer_obligations o
     WHERE o.entry_date IS NOT NULL AND o.entry_date <= v_to
       AND (o.status = 'open'
            OR (o.status IN ('reversed','void')
                AND o.reversed_on > v_to))
  ), adv AS (
    SELECT s.creditor_branch_id, s.debtor_branch_id,
           s.amount - coalesce((
             SELECT sum(a.amount)
               FROM public.internal_transfer_allocations a
               JOIN public.internal_transfer_obligations o2
                 ON o2.id = a.obligation_id
              WHERE a.settlement_id = s.id
                AND o2.entry_date <= v_to), 0) AS advance
      FROM public.internal_transfer_settlements s
     WHERE s.cleared_on IS NOT NULL AND s.cleared_on <= v_to
       AND s.status IN ('cleared','void')
       AND (s.voided_on IS NULL OR s.voided_on > v_to)
  )
  SELECT
    coalesce((SELECT sum(outstanding) FROM ob
               WHERE _branch IS NOT NULL
                 AND creditor_branch_id = _branch), 0)
      + coalesce((SELECT sum(advance) FROM adv
                   WHERE _branch IS NOT NULL
                     AND debtor_branch_id = _branch), 0),
    coalesce((SELECT sum(outstanding) FROM ob
               WHERE _branch IS NOT NULL
                 AND debtor_branch_id = _branch), 0)
      + coalesce((SELECT sum(advance) FROM adv
                   WHERE _branch IS NOT NULL
                     AND creditor_branch_id = _branch), 0),
    coalesce((SELECT sum(outstanding) FROM ob), 0)
      + coalesce((SELECT sum(advance) FROM adv), 0),
    coalesce((SELECT sum(outstanding) FROM ob), 0)
      + coalesce((SELECT sum(advance) FROM adv), 0)
  INTO v_receivable, v_payable,
       v_gross_receivable, v_gross_payable;

  SELECT coalesce(sum(a.amount), 0) INTO v_pending
    FROM public.internal_transfer_allocations a
    JOIN public.internal_transfer_settlements s
      ON s.id = a.settlement_id
    JOIN public.internal_transfer_obligations o
      ON o.id = a.obligation_id
   WHERE s.status = 'pending'
     AND (_branch IS NULL OR o.creditor_branch_id = _branch
          OR o.debtor_branch_id = _branch);
  SELECT coalesce(sum(amount), 0) INTO v_in_transit
    FROM public.internal_transfer_obligations
   WHERE status = 'in_transit'
     AND (_branch IS NULL OR creditor_branch_id = _branch
          OR debtor_branch_id = _branch);

  RETURN v || jsonb_build_object(
    'internal_receivable', v_receivable,
    'internal_payable', v_payable,
    'internal_receivable_gross', v_gross_receivable,
    'internal_payable_gross', v_gross_payable,
    'internal_eliminated',
      CASE WHEN _branch IS NULL THEN v_gross_receivable ELSE 0 END,
    'internal_pending_cheque', v_pending,
    'internal_in_transit_value', v_in_transit);
END $$;
REVOKE ALL ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  TO authenticated;

-- --------------------------------- repair update_inventory_item_360
-- 0106's body joins public.transfers (legacy/nonexistent). Patch the
-- table name in the live definition, preserving everything else, and
-- allow the new 'lost' status. Idempotent: a second run finds no
-- 'public.transfers' left to replace.
DO $$
DECLARE
  v_def text;
  v_new text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proname = 'update_inventory_item_360'
     AND pg_get_function_identity_arguments(p.oid)
           = '_item uuid, _patch jsonb, _reason text';
  IF v_def IS NOT NULL THEN
    v_new := replace(v_def, 'public.transfers', 'public.stock_transfers');
    v_new := replace(v_new,
      '''in_stock'',''in_transit'',''sold'',''returned'',''damaged''',
      '''in_stock'',''in_transit'',''sold'',''returned'',''damaged'',''lost''');
    IF v_new <> v_def THEN
      EXECUTE v_new;
    END IF;
  END IF;
END $$;
-- ------------------------------------------------- backup allowlist
-- 98 tables (94 + 4 internal-transfer). FK order: obligations
-- (branches/stock_transfers earlier), lines (inventory/products
-- earlier), settlements (transactions earlier), allocations last.
-- Reset clears all four in every scope (reverse order deletes
-- allocations first).
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'customer_due_obligations', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'chat_conversation_members', 'chat_call_signals'] $$;
CREATE OR REPLACE FUNCTION public.reset_admin_data_v2(
  _actor uuid, _scope text, _confirmation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public SET statement_timeout = '10min'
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
    WHEN 'operational' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash']
    WHEN 'master' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'chat_conversation_members', 'chat_call_signals']
  END;
  v_before := public.backup_v2_counts(v_all);
  v_disabled := public.backup_v2_disable_user_triggers(
    v_clear || ARRAY['profiles', 'user_roles', 'app_settings']);
  IF v_scope IN ('master', 'factory') THEN
    UPDATE public.profiles SET branch_id = NULL
     WHERE branch_id IS NOT NULL;
    UPDATE public.suppliers SET branch_id = NULL
     WHERE branch_id IS NOT NULL;
  END IF;
  FOR v_table IN
    SELECT t FROM unnest(v_all) WITH ORDINALITY AS u(t, ord)
     WHERE t = ANY (v_clear) ORDER BY ord DESC
  LOOP
    -- Legacy live-only tables may not exist on a fresh database.
    IF v_table IN ('transfers', 'employee_attendance',
                   'salary_payments', 'daily_cash',
                   'chat_conversation_members', 'chat_call_signals')
       AND to_regclass('public.' || v_table) IS NULL THEN
      CONTINUE;
    END IF;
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
      company_name = 'Dealer ERP', tagline = NULL, logo_url = NULL,
      phone = NULL, address = NULL, invoice_footer = NULL,
      default_print_lang = 'en', allow_staff_product_creation = false,
      allow_staff_purchasing = false, nightly_time = '22:00',
      nightly_email = NULL, nightly_telegram_chat_id = NULL,
      nightly_email_enabled = false, nightly_telegram_enabled = false,
      auto_backup_telegram_enabled = false,
      auto_backup_local_enabled = false, updated_at = now();
    PERFORM setval('public.sales_seq_no_seq', 1, false);
    PERFORM setval('public.purchases_seq_no_seq', 1, false);
    PERFORM setval(
      pg_get_serial_sequence('public.inventory_movements', 'seq')::regclass,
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
REVOKE ALL ON FUNCTION public.reset_admin_data_v2(uuid, text, text)
  FROM PUBLIC, anon, authenticated;


-- ------------------------------------------------------------- guard
DO $$
DECLARE
  v_unclassified text;
  v_bad text;
BEGIN
  SELECT string_agg(c.relname, ', ') INTO v_unclassified
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'r'
     AND c.relname <> ALL (public.backup_v2_tables())
     AND c.relname NOT IN ('admin_backups',
                           'admin_backup_snapshot_rows',
                           'admin_backup_imports',
                           'admin_backup_import_rows');
  IF v_unclassified IS NOT NULL THEN
    RAISE EXCEPTION '0112 NOT APPLIED: unclassified public tables: %',
      v_unclassified;
  END IF;
  IF array_length(public.backup_v2_tables(), 1) <> 98 THEN
    RAISE EXCEPTION '0112 NOT APPLIED: backup allowlist is not 98 tables';
  END IF;
  -- The 0106 public.transfers break must be gone from every
  -- function this migration owns or patches.
  SELECT string_agg(p.proname, ', ') INTO v_bad
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proname IN ('create_transfer', 'receive_transfer',
                       'cancel_transfer', 'update_inventory_item_360')
     AND pg_get_functiondef(p.oid) ~ '\ypublic\.transfers\y';
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      '0112 NOT APPLIED: still referencing public.transfers: %', v_bad;
  END IF;
  IF has_table_privilege('authenticated',
       'public.internal_transfer_obligations', 'INSERT')
     OR has_table_privilege('authenticated',
       'public.internal_transfer_settlements', 'UPDATE')
     OR has_table_privilege('authenticated',
       'public.internal_transfer_lines', 'SELECT')
     OR has_table_privilege('authenticated',
       'public.internal_transfer_allocations', 'DELETE') THEN
    RAISE EXCEPTION
      '0112 NOT APPLIED: direct writes / line reads must stay revoked';
  END IF;
  IF has_function_privilege('authenticated',
       'public.internal_transfer_allocate(uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.internal_transfer_post_cash(uuid,date)', 'EXECUTE')
     OR has_function_privilege('anon',
       'public.record_internal_settlement(uuid,uuid,numeric,text,date,text,text,date,text)',
       'EXECUTE')
     OR has_function_privilege('anon',
       'public.receive_transfer(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION '0112 NOT APPLIED: function privileges are wrong';
  END IF;
END $$;
