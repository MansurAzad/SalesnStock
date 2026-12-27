-- 0109 — (1) SR retailer-sale policy accrual + (2) retailer due
-- write-off / বাকি মাফ. Additive only; brand-shop Accounts / Daily
-- Cash untouched (write-off writes NO transaction, so cash never
-- moves).
--
-- (1) Bug: create_retailer_credit_sale was followed by a separate
-- client call to record_policy_accruals_for_sale, whose permission
-- (policy admin OR can_operate_branch) denies the SR who just sold
-- from the dealer house — the client swallowed the error, so the
-- accrual silently never appeared until an admin calculated it
-- later from the Policy page. Fix: the accrual now runs INSIDE the
-- create_retailer_credit_sale transaction (atomic: sale + accrual
-- together, or neither), through a revoked internal function.
-- The public RPC also lets the retailer sale's own SR / creator
-- record accruals for that one sale (never cashback, never policy
-- admin rights), and an admin backfill repairs older sales.
-- Duplicate IMEI+policy / sale-item guards are unchanged, so an
-- admin calculating again from the Policy page creates nothing new.
--
-- (2) Retailer due write-off mirrors customer due (0101) with one
-- stated choice: SUPER ADMIN ONLY (customer write-off also allows
-- Dealer House Admin; retailer sale/collection edit+delete are
-- already Super-Admin-only, and forgiving dealer-house money is
-- kept at that level). Reason mandatory, audit-logged, partial
-- allowed, FIFO oldest first (opening due, then oldest-due
-- invoices), capped at the assignment's outstanding balance AND at
-- collectable due (a pending cheque is not due yet, so its amount
-- cannot be written off until it bounces). Ledger credit
-- entry_type='writeoff' reduces the assignment balance, ageing,
-- statement/closing, retailer receivable and the as-of balance
-- sheet (ledger entry_date); sales.paid does NOT move (paid means
-- money received). Accounting P&L gains a 'Retailer due write-off'
-- expense exactly once (void reverses it in the void period).
-- SR commission accrues on money COLLECTED (0093), so a write-off
-- earns no commission and never claws back commission on money
-- that was actually collected; already-paid commission on a
-- written-off invoice is flagged in the result/audit, not changed.
-- Void (Super Admin + reason) restores the due with an adjustment
-- ledger debit. Return/delete of a written-off invoice is blocked
-- until the write-off is voided, so the forgiven part can never be
-- credited twice or orphaned. No WhatsApp is sent automatically.

-- ------------------------------------------------------------ schema
CREATE TABLE IF NOT EXISTS public.retailer_write_offs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  voucher_no text NOT NULL UNIQUE DEFAULT
    ('WO-' || to_char(now(), 'YYMMDD') || '-'
     || substr(gen_random_uuid()::text, 1, 8)),
  assignment_id uuid NOT NULL
    REFERENCES public.retailer_sr_assignments(id) ON DELETE CASCADE,
  retailer_id uuid NOT NULL
    REFERENCES public.retailers(id) ON DELETE CASCADE,
  sr_user_id uuid NOT NULL
    REFERENCES public.profiles(id) ON DELETE CASCADE,
  branch_id uuid REFERENCES public.branches(id) ON DELETE SET NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 2000),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','void')),
  written_off_on date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  -- Paid SR commission existed on a written-off invoice: flagged for
  -- the owner, never silently reversed (see header).
  commission_paid_flag boolean NOT NULL DEFAULT false,
  created_by uuid,
  voided_by uuid,
  voided_on date,
  void_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'active' AND voided_on IS NULL)
         OR (status = 'void' AND voided_on IS NOT NULL
             AND length(trim(coalesce(void_reason, ''))) >= 1))
);
CREATE INDEX IF NOT EXISTS idx_retailer_write_offs_assignment
  ON public.retailer_write_offs (assignment_id, written_off_on);
CREATE INDEX IF NOT EXISTS idx_retailer_write_offs_retailer
  ON public.retailer_write_offs (retailer_id, written_off_on);

CREATE TABLE IF NOT EXISTS public.retailer_write_off_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  write_off_id uuid NOT NULL
    REFERENCES public.retailer_write_offs(id) ON DELETE CASCADE,
  sale_id uuid REFERENCES public.sales(id) ON DELETE CASCADE,
  allocation_type text NOT NULL
    CHECK (allocation_type IN ('invoice','opening')),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((allocation_type = 'invoice') = (sale_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_retailer_wo_alloc_write_off
  ON public.retailer_write_off_allocations (write_off_id);
CREATE INDEX IF NOT EXISTS idx_retailer_wo_alloc_sale
  ON public.retailer_write_off_allocations (sale_id)
  WHERE sale_id IS NOT NULL;

ALTER TABLE public.retailer_ledger
  ADD COLUMN IF NOT EXISTS write_off_id uuid
    REFERENCES public.retailer_write_offs(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_retailer_ledger_write_off
  ON public.retailer_ledger (write_off_id)
  WHERE write_off_id IS NOT NULL;

-- --------------------------------------------------------------- RLS
ALTER TABLE public.retailer_write_offs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.retailer_write_off_allocations
  ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.retailer_write_offs,
  public.retailer_write_off_allocations
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.retailer_write_offs,
  public.retailer_write_off_allocations TO authenticated;
GRANT ALL ON public.retailer_write_offs,
  public.retailer_write_off_allocations TO service_role;

-- Same SR isolation as collections/ledger: house readers see all,
-- an SR only their own assignment's write-offs.
DROP POLICY IF EXISTS "read retailer write offs"
  ON public.retailer_write_offs;
CREATE POLICY "read retailer write offs"
  ON public.retailer_write_offs
  FOR SELECT TO authenticated
  USING (public.can_read_retailers(auth.uid())
         OR sr_user_id = auth.uid());
DROP POLICY IF EXISTS "read retailer write off allocations"
  ON public.retailer_write_off_allocations;
CREATE POLICY "read retailer write off allocations"
  ON public.retailer_write_off_allocations
  FOR SELECT TO authenticated
  USING (public.can_read_retailers(auth.uid())
         OR EXISTS (SELECT 1 FROM public.retailer_write_offs w
                     WHERE w.id = write_off_id
                       AND w.sr_user_id = auth.uid()));

DO $$
DECLARE v_table text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication
              WHERE pubname = 'supabase_realtime') THEN
    FOREACH v_table IN ARRAY ARRAY['retailer_write_offs',
      'retailer_write_off_allocations'] LOOP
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

-- ------------------------------------------------------------ helpers
-- Active write-off total against one invoice / one assignment's
-- opening due. Internal only (revoked); RPCs and patched helpers
-- below are the callers.
CREATE OR REPLACE FUNCTION public.retailer_sale_written_off(_sale uuid)
RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT coalesce(sum(a.amount), 0)
    FROM public.retailer_write_off_allocations a
    JOIN public.retailer_write_offs w ON w.id = a.write_off_id
   WHERE a.sale_id = _sale AND a.allocation_type = 'invoice'
     AND w.status = 'active'
$$;
REVOKE ALL ON FUNCTION public.retailer_sale_written_off(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.retailer_opening_written_off(
  _assignment uuid)
RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT coalesce(sum(a.amount), 0)
    FROM public.retailer_write_off_allocations a
    JOIN public.retailer_write_offs w ON w.id = a.write_off_id
   WHERE w.assignment_id = _assignment
     AND a.allocation_type = 'opening' AND w.status = 'active'
$$;
REVOKE ALL ON FUNCTION public.retailer_opening_written_off(uuid)
  FROM PUBLIC, anon, authenticated;

-- Open due on one retailer-credit invoice: total - paid (money
-- received) - active write-offs. Returned sales owe nothing.
CREATE OR REPLACE FUNCTION public.retailer_invoice_due(_sale uuid)
RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT CASE WHEN s.sale_type <> 'retailer_credit'
                   OR s.status <> 'completed' THEN 0
              ELSE greatest(s.total - s.paid
                            - public.retailer_sale_written_off(s.id), 0)
         END
    FROM public.sales s WHERE s.id = _sale
$$;
REVOKE ALL ON FUNCTION public.retailer_invoice_due(uuid)
  FROM PUBLIC, anon, authenticated;

-- Opening unpaid now subtracts opening write-offs.
CREATE OR REPLACE FUNCTION public.retailer_opening_unpaid(
  _assignment uuid, _exclude_collection uuid)
RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT greatest(
    coalesce((SELECT opening_due FROM public.retailer_sr_assignments
               WHERE id = _assignment), 0)
    - coalesce((SELECT sum(al.amount)
                  FROM public.retailer_collection_allocations al
                  JOIN public.retailer_collections c
                    ON c.id = al.collection_id
                 WHERE c.assignment_id = _assignment
                   AND c.status = 'active'
                   AND al.allocation_type = 'opening'
                   AND c.id IS DISTINCT FROM _exclude_collection), 0)
    -- 0109: opening due written off (মাফ) is no longer collectable.
    - public.retailer_opening_written_off(_assignment),
    0)
$$;
REVOKE ALL ON FUNCTION public.retailer_opening_unpaid(uuid, uuid)
  FROM PUBLIC, anon, authenticated;

-- Collection allocations now subtract write-offs (collectable due).
CREATE OR REPLACE FUNCTION public.retailer_build_allocations(
  _assignment uuid, _amount numeric, _allocations jsonb,
  _exclude_collection uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_result jsonb := '[]'::jsonb;
  v_remaining numeric := _amount;
  v_opening numeric;
  v_take numeric;
  e jsonb;
  v_type text;
  v_sale uuid;
  v_amt numeric;
  v_sum numeric := 0;
  r record;
BEGIN
  IF _allocations IS NULL OR _allocations = 'null'::jsonb
     OR _allocations = '[]'::jsonb THEN
    v_opening := public.retailer_opening_unpaid(_assignment,
                                                _exclude_collection);
    IF v_opening > 0 AND v_remaining > 0 THEN
      v_take := least(v_opening, v_remaining);
      v_result := v_result || jsonb_build_object(
        'sale_id', NULL, 'allocation_type', 'opening', 'amount', v_take);
      v_remaining := v_remaining - v_take;
    END IF;
    FOR r IN
      SELECT s.id,
             s.total - s.paid - coalesce((
               SELECT sum(al.amount)
                 FROM public.retailer_collection_allocations al
                 JOIN public.retailer_collections c
                   ON c.id = al.collection_id
                WHERE al.sale_id = s.id
                  AND c.status = 'active'
                  AND c.cheque_status = 'pending'
                  AND c.id IS DISTINCT FROM _exclude_collection), 0)
               - public.retailer_sale_written_off(s.id)
               AS available
        FROM public.sales s
       WHERE s.assignment_id = _assignment
         AND s.sale_type = 'retailer_credit'
         AND s.status = 'completed'
         AND s.total - s.paid - public.retailer_sale_written_off(s.id) > 0
       ORDER BY s.due_date NULLS LAST, s.created_at, s.id
    LOOP
      EXIT WHEN v_remaining <= 0;
      IF r.available > 0 THEN
        v_take := least(r.available, v_remaining);
        v_result := v_result || jsonb_build_object(
          'sale_id', r.id, 'allocation_type', 'invoice',
          'amount', v_take);
        v_remaining := v_remaining - v_take;
      END IF;
    END LOOP;
  ELSE
    IF jsonb_typeof(_allocations) <> 'array' THEN
      RAISE EXCEPTION 'Allocations must be a JSON array';
    END IF;
    FOR e IN SELECT value FROM jsonb_array_elements(_allocations) LOOP
      v_type := e->>'allocation_type';
      v_amt := (e->>'amount')::numeric;
      v_sale := nullif(e->>'sale_id', '')::uuid;
      IF v_type NOT IN ('invoice','opening','advance') THEN
        RAISE EXCEPTION 'Invalid allocation type: %', coalesce(v_type, '(null)');
      END IF;
      IF v_amt IS NULL OR v_amt <= 0 THEN
        RAISE EXCEPTION 'Allocation amount must be greater than zero';
      END IF;
      IF v_type = 'invoice' AND v_sale IS NULL THEN
        RAISE EXCEPTION 'Invoice allocation needs a sale';
      END IF;
      IF v_type <> 'invoice' THEN v_sale := NULL; END IF;
      v_sum := v_sum + v_amt;
      v_result := v_result || jsonb_build_object(
        'sale_id', v_sale, 'allocation_type', v_type, 'amount', v_amt);
    END LOOP;
    IF v_sum > _amount THEN
      RAISE EXCEPTION 'Allocations (%) exceed collection amount (%)',
        v_sum, _amount;
    END IF;
    -- Aggregate validation per invoice / opening.
    FOR r IN
      SELECT (x->>'sale_id')::uuid AS sale_id,
             sum((x->>'amount')::numeric) AS amt
        FROM jsonb_array_elements(v_result) x
       WHERE x->>'allocation_type' = 'invoice'
       GROUP BY 1
    LOOP
      PERFORM 1 FROM public.sales s
       WHERE s.id = r.sale_id
         AND s.assignment_id = _assignment
         AND s.sale_type = 'retailer_credit'
         AND s.status = 'completed';
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Allocated invoice does not belong to this retailer account';
      END IF;
      SELECT s.total - s.paid - coalesce((
               SELECT sum(al.amount)
                 FROM public.retailer_collection_allocations al
                 JOIN public.retailer_collections c
                   ON c.id = al.collection_id
                WHERE al.sale_id = s.id
                  AND c.status = 'active'
                  AND c.cheque_status = 'pending'
                  AND c.id IS DISTINCT FROM _exclude_collection), 0)
             - public.retailer_sale_written_off(s.id)
        INTO v_take
        FROM public.sales s WHERE s.id = r.sale_id;
      IF r.amt > greatest(v_take, 0) THEN
        RAISE EXCEPTION 'Allocation exceeds unpaid amount of the invoice';
      END IF;
    END LOOP;
    SELECT coalesce(sum((x->>'amount')::numeric), 0) INTO v_sum
      FROM jsonb_array_elements(v_result) x
     WHERE x->>'allocation_type' = 'opening';
    IF v_sum > public.retailer_opening_unpaid(_assignment,
                                               _exclude_collection) THEN
      RAISE EXCEPTION 'Allocation exceeds unpaid opening due';
    END IF;
    SELECT coalesce(sum((x->>'amount')::numeric), 0) INTO v_sum
      FROM jsonb_array_elements(v_result) x;
    v_remaining := _amount - v_sum;
  END IF;

  IF v_remaining > 0 THEN
    v_result := v_result || jsonb_build_object(
      'sale_id', NULL, 'allocation_type', 'advance',
      'amount', v_remaining);
  END IF;
  RETURN v_result;
END $$;
REVOKE ALL ON FUNCTION public.retailer_build_allocations(uuid, numeric, jsonb, uuid)
  FROM PUBLIC, anon, authenticated;

-- SR worklist due/overdue now subtract write-offs.
CREATE OR REPLACE FUNCTION public.sr_worklist(_today date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_today date := coalesce(_today,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
  v_month date;
  v_all boolean;
  v_rows jsonb;
  v_summaries jsonb;
BEGIN
  v_month := date_trunc('month', v_today)::date;
  v_all := public.can_read_retailers(auth.uid());
  IF NOT v_all AND NOT public.has_role(auth.uid(), 'sr') THEN
    RAISE EXCEPTION 'Not allowed to read the SR worklist'
      USING ERRCODE = '42501';
  END IF;

  WITH scoped AS (
    SELECT a.id AS assignment_id, a.retailer_id, a.sr_user_id,
           a.brand, r.shop_name, r.phone
      FROM public.retailer_sr_assignments a
      JOIN public.retailers r ON r.id = a.retailer_id
     WHERE a.active AND (v_all OR a.sr_user_id = auth.uid())
  ),
  per_assignment AS (
    SELECT s.*,
      coalesce((SELECT sum(l.debit - l.credit)
                  FROM public.retailer_ledger l
                 WHERE l.assignment_id = s.assignment_id), 0)
        AS balance,
      coalesce((SELECT sum(public.retailer_invoice_due(sa.id))
                  FROM public.sales sa
                 WHERE sa.assignment_id = s.assignment_id
                   AND sa.sale_type = 'retailer_credit'
                   AND sa.status = 'completed'
                   AND public.retailer_invoice_due(sa.id) > 0
                   AND sa.due_date = v_today), 0) AS due_today,
      coalesce((SELECT sum(public.retailer_invoice_due(sa.id))
                  FROM public.sales sa
                 WHERE sa.assignment_id = s.assignment_id
                   AND sa.sale_type = 'retailer_credit'
                   AND sa.status = 'completed'
                   AND public.retailer_invoice_due(sa.id) > 0
                   AND sa.due_date < v_today), 0) AS overdue,
      (SELECT min(sa.due_date) FROM public.sales sa
        WHERE sa.assignment_id = s.assignment_id
          AND sa.sale_type = 'retailer_credit'
          AND sa.status = 'completed'
          AND public.retailer_invoice_due(sa.id) > 0) AS oldest_due,
      coalesce((SELECT sum(c.amount)
                  FROM public.retailer_collections c
                 WHERE c.assignment_id = s.assignment_id
                   AND c.status = 'active'
                   AND c.cheque_status IN ('cleared',
                                           'not_applicable')
                   AND c.collected_on >= v_month
                   AND c.collected_on < v_month + interval '1 month'),
               0) AS collected_month
    FROM scoped s
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'assignment_id', assignment_id,
           'retailer_id', retailer_id,
           'retailer_name', shop_name,
           'retailer_phone', phone, 'phone', phone,
           'sr_user_id', sr_user_id,
           'brand', brand,
           'balance', balance,
           'due_today_amount', due_today,
           'overdue_amount', overdue,
           'oldest_due_date', oldest_due,
           'due_date', oldest_due,
           'overdue_days', CASE WHEN oldest_due IS NULL THEN 0
             ELSE greatest(v_today - oldest_due, 0) END,
           'collected_month_assignment', collected_month,
           'collected_month', coalesce((
             SELECT sum(c.amount) FROM public.retailer_collections c
              WHERE c.sr_user_id = per_assignment.sr_user_id
                AND c.status = 'active'
                AND c.cheque_status IN ('cleared','not_applicable')
                AND c.collected_on >= v_month
                AND c.collected_on < v_month + interval '1 month'), 0),
           'target_amount', coalesce((
             SELECT t.target_amount
               FROM public.sr_collection_targets t
              WHERE t.sr_user_id = per_assignment.sr_user_id
                AND t.month = v_month), 0))
         ORDER BY overdue DESC, due_today DESC, balance DESC),
         '[]'::jsonb)
    INTO v_rows
    FROM per_assignment;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'sr_user_id', sr.sr_user_id,
           'target_amount', coalesce(t.target_amount, 0),
           'collected_month', sr.collected,
           'progress_pct', CASE
             WHEN coalesce(t.target_amount, 0) > 0
             THEN round(sr.collected * 100 / t.target_amount, 1)
             ELSE NULL END,
           'balance', sr.balance,
           'due_today_amount', sr.due_today,
           'overdue_amount', sr.overdue)
         ORDER BY sr.overdue DESC), '[]'::jsonb)
    INTO v_summaries
    FROM (
      SELECT a.sr_user_id,
             coalesce(sum(c.amount), 0) AS collected,
             coalesce((SELECT sum(l.debit - l.credit)
                         FROM public.retailer_ledger l
                         JOIN public.retailer_sr_assignments a2
                           ON a2.id = l.assignment_id
                        WHERE a2.sr_user_id = a.sr_user_id
                          AND a2.active), 0) AS balance,
             coalesce((SELECT sum(public.retailer_invoice_due(sa.id))
                         FROM public.sales sa
                        WHERE sa.sr_user_id = a.sr_user_id
                          AND sa.sale_type = 'retailer_credit'
                          AND sa.status = 'completed'
                          AND public.retailer_invoice_due(sa.id) > 0
                          AND sa.due_date = v_today), 0) AS due_today,
             coalesce((SELECT sum(public.retailer_invoice_due(sa.id))
                         FROM public.sales sa
                        WHERE sa.sr_user_id = a.sr_user_id
                          AND sa.sale_type = 'retailer_credit'
                          AND sa.status = 'completed'
                          AND public.retailer_invoice_due(sa.id) > 0
                          AND sa.due_date < v_today), 0) AS overdue
        FROM (SELECT DISTINCT sr_user_id
                FROM public.retailer_sr_assignments
               WHERE active
                 AND (v_all OR sr_user_id = auth.uid())) a
        LEFT JOIN public.retailer_collections c
          ON c.sr_user_id = a.sr_user_id
         AND c.status = 'active'
         AND c.cheque_status IN ('cleared', 'not_applicable')
         AND c.collected_on >= v_month
         AND c.collected_on < v_month + interval '1 month'
       GROUP BY a.sr_user_id
    ) sr
    LEFT JOIN public.sr_collection_targets t
      ON t.sr_user_id = sr.sr_user_id AND t.month = v_month;

  RETURN jsonb_build_object(
    'as_of', v_today, 'month', v_month,
    'rows', v_rows, 'sr_summaries', v_summaries);
END $$;
REVOKE ALL ON FUNCTION public.sr_worklist(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sr_worklist(date) TO authenticated;

-- ------------------------------------------- write-off record / void
CREATE OR REPLACE FUNCTION public.record_retailer_write_off(
  _assignment uuid, _amount numeric, _reason text,
  _allocations jsonb DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  a public.retailer_sr_assignments%ROWTYPE;
  v_branch uuid;
  v_balance numeric;
  v_alloc jsonb := '[]'::jsonb;
  v_remaining numeric;
  v_take numeric;
  v_id uuid;
  v_voucher text;
  v_paid_flag boolean := false;
  r record;
  e jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can write off retailer due (বাকি মাফ)'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(_amount, 0) <= 0 THEN
    RAISE EXCEPTION 'Write-off amount must be greater than zero';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required for a write-off (মাফ)';
  END IF;
  SELECT * INTO a FROM public.retailer_sr_assignments
   WHERE id = _assignment FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Assignment not found'; END IF;
  -- Hold/blocked/pending retailer or inactive assignment: forgiving
  -- due to close an account stays allowed (Super Admin + reason).
  v_branch := public.dealer_house_branch();
  v_balance := public.retailer_assignment_balance_calc(a.id);
  IF _amount > greatest(v_balance, 0) THEN
    RAISE EXCEPTION 'Write-off amount (%) is more than the outstanding balance (%) of this retailer account',
      _amount, greatest(v_balance, 0);
  END IF;

  -- FIFO allocations (opening first, then oldest-due invoices),
  -- collectable due only: pending-cheque reservations and earlier
  -- write-offs are already promised/forgiven, never written off
  -- twice. Explicit allocations are validated the same way.
  IF _allocations IS NULL OR _allocations = 'null'::jsonb
     OR _allocations = '[]'::jsonb THEN
    v_remaining := _amount;
    v_take := least(public.retailer_opening_unpaid(a.id, NULL),
                    v_remaining);
    IF v_take > 0 THEN
      v_alloc := v_alloc || jsonb_build_object(
        'sale_id', NULL, 'allocation_type', 'opening',
        'amount', v_take);
      v_remaining := v_remaining - v_take;
    END IF;
    FOR r IN
      SELECT s.id,
             s.total - s.paid
               - public.retailer_sale_written_off(s.id)
               - coalesce((SELECT sum(al.amount)
                             FROM public.retailer_collection_allocations al
                             JOIN public.retailer_collections c
                               ON c.id = al.collection_id
                            WHERE al.sale_id = s.id
                              AND c.status = 'active'
                              AND c.cheque_status = 'pending'), 0)
               AS available
        FROM public.sales s
       WHERE s.assignment_id = a.id
         AND s.sale_type = 'retailer_credit'
         AND s.status = 'completed'
       ORDER BY s.due_date NULLS LAST, s.created_at, s.id
    LOOP
      EXIT WHEN v_remaining <= 0;
      IF r.available > 0 THEN
        v_take := least(r.available, v_remaining);
        v_alloc := v_alloc || jsonb_build_object(
          'sale_id', r.id, 'allocation_type', 'invoice',
          'amount', v_take);
        v_remaining := v_remaining - v_take;
      END IF;
    END LOOP;
    IF v_remaining > 0 THEN
      RAISE EXCEPTION 'Write-off amount (%) is more than the collectable due (%) — a pending cheque does not reduce due until it clears',
        _amount, _amount - v_remaining;
    END IF;
  ELSE
    IF jsonb_typeof(_allocations) <> 'array' THEN
      RAISE EXCEPTION 'Allocations must be a JSON array';
    END IF;
    v_remaining := 0;
    FOR e IN SELECT value FROM jsonb_array_elements(_allocations) LOOP
      IF (e->>'allocation_type') NOT IN ('invoice','opening')
         OR coalesce((e->>'amount')::numeric, 0) <= 0 THEN
        RAISE EXCEPTION 'Invalid write-off allocation';
      END IF;
      v_remaining := v_remaining + (e->>'amount')::numeric;
      v_alloc := v_alloc || jsonb_build_object(
        'sale_id', nullif(e->>'sale_id', ''),
        'allocation_type', e->>'allocation_type',
        'amount', (e->>'amount')::numeric);
    END LOOP;
    IF v_remaining <> _amount THEN
      RAISE EXCEPTION 'Write-off allocations (%) must equal the write-off amount (%)',
        v_remaining, _amount;
    END IF;
    FOR r IN
      SELECT (x->>'sale_id')::uuid AS sale_id,
             sum((x->>'amount')::numeric) AS amt
        FROM jsonb_array_elements(v_alloc) x
       WHERE x->>'allocation_type' = 'invoice'
       GROUP BY 1
    LOOP
      SELECT s.total - s.paid
               - public.retailer_sale_written_off(s.id)
               - coalesce((SELECT sum(al.amount)
                             FROM public.retailer_collection_allocations al
                             JOIN public.retailer_collections c
                               ON c.id = al.collection_id
                            WHERE al.sale_id = s.id
                              AND c.status = 'active'
                              AND c.cheque_status = 'pending'), 0)
        INTO v_take
        FROM public.sales s
       WHERE s.id = r.sale_id AND s.assignment_id = a.id
         AND s.sale_type = 'retailer_credit'
         AND s.status = 'completed';
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Allocated invoice does not belong to this retailer account';
      END IF;
      IF r.amt > greatest(v_take, 0) THEN
        RAISE EXCEPTION 'Write-off allocation exceeds unpaid amount of the invoice';
      END IF;
    END LOOP;
    SELECT coalesce(sum((x->>'amount')::numeric), 0) INTO v_take
      FROM jsonb_array_elements(v_alloc) x
     WHERE x->>'allocation_type' = 'opening';
    IF v_take > public.retailer_opening_unpaid(a.id, NULL) THEN
      RAISE EXCEPTION 'Write-off allocation exceeds unpaid opening due';
    END IF;
  END IF;

  -- Commission was earned on money collected, never on the forgiven
  -- part; flag (do not change) paid commission on these invoices.
  SELECT EXISTS (
    SELECT 1 FROM public.sr_commission_accruals ca
     WHERE (ca.status = 'paid' OR coalesce(ca.paid_amount, 0) > 0)
       AND ca.sale_id IN (
             SELECT (x->>'sale_id')::uuid
               FROM jsonb_array_elements(v_alloc) x
              WHERE x->>'allocation_type' = 'invoice'))
    INTO v_paid_flag;

  INSERT INTO public.retailer_write_offs
    (assignment_id, retailer_id, sr_user_id, branch_id, amount,
     reason, commission_paid_flag, created_by)
  VALUES (a.id, a.retailer_id, a.sr_user_id, v_branch, _amount,
          trim(_reason), v_paid_flag, auth.uid())
  RETURNING id, voucher_no INTO v_id, v_voucher;

  INSERT INTO public.retailer_write_off_allocations
    (write_off_id, sale_id, allocation_type, amount)
  SELECT v_id, nullif(x->>'sale_id', '')::uuid,
         x->>'allocation_type', (x->>'amount')::numeric
    FROM jsonb_array_elements(v_alloc) x;

  -- Ledger credit only: no transaction row, so Daily Cash / cash
  -- book never moves. sales.paid is untouched.
  INSERT INTO public.retailer_ledger
    (assignment_id, retailer_id, sr_user_id, branch_id, entry_type,
     debit, credit, write_off_id, entry_date, note, created_by)
  VALUES (a.id, a.retailer_id, a.sr_user_id, v_branch, 'writeoff',
          0, _amount, v_id, public.retailer_dhaka_today(),
          'Due write-off (মাফ) ' || v_voucher || ' · '
            || trim(_reason),
          auth.uid());
  PERFORM public.recompute_retailer_ledger(a.id);

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'record_retailer_write_off',
          jsonb_build_object('write_off', v_id, 'voucher_no', v_voucher,
            'assignment', a.id, 'retailer', a.retailer_id,
            'sr', a.sr_user_id, 'amount', _amount,
            'reason', trim(_reason), 'allocations', v_alloc,
            'commission_paid_flag', v_paid_flag));
  RETURN jsonb_build_object(
    'write_off_id', v_id, 'voucher_no', v_voucher,
    'amount', _amount, 'allocations', v_alloc,
    'commission_paid_flag', v_paid_flag,
    'balance', public.retailer_assignment_balance_calc(a.id));
END $$;
REVOKE ALL ON FUNCTION public.record_retailer_write_off(
  uuid, numeric, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_retailer_write_off(
  uuid, numeric, text, jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.void_retailer_write_off(
  _write_off uuid, _reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE w public.retailer_write_offs%ROWTYPE;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can void a retailer due write-off'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to void a write-off';
  END IF;
  SELECT * INTO w FROM public.retailer_write_offs
   WHERE id = _write_off FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Write-off not found'; END IF;
  IF w.status <> 'active' THEN
    RAISE EXCEPTION 'This write-off is already void';
  END IF;
  PERFORM 1 FROM public.retailer_sr_assignments
   WHERE id = w.assignment_id FOR UPDATE;

  UPDATE public.retailer_write_offs SET
    status = 'void', voided_by = auth.uid(),
    voided_on = public.retailer_dhaka_today(),
    void_reason = trim(_reason), updated_at = now()
   WHERE id = w.id;

  -- Restore the due: adjustment debit today, so statements and the
  -- as-of balance sheet keep the history (reduced between the
  -- write-off and its void, restored after).
  INSERT INTO public.retailer_ledger
    (assignment_id, retailer_id, sr_user_id, branch_id, entry_type,
     debit, credit, write_off_id, entry_date, note, created_by)
  VALUES (w.assignment_id, w.retailer_id, w.sr_user_id, w.branch_id,
          'adjustment', w.amount, 0, w.id,
          public.retailer_dhaka_today(),
          'Write-off void ' || w.voucher_no || ' · ' || trim(_reason),
          auth.uid());
  PERFORM public.recompute_retailer_ledger(w.assignment_id);

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'void_retailer_write_off',
          jsonb_build_object('write_off', w.id,
            'voucher_no', w.voucher_no, 'assignment', w.assignment_id,
            'retailer', w.retailer_id, 'amount', w.amount,
            'reason', trim(_reason)));
  RETURN jsonb_build_object(
    'write_off_id', w.id, 'voucher_no', w.voucher_no,
    'amount', w.amount, 'status', 'void',
    'balance', public.retailer_assignment_balance_calc(w.assignment_id));
END $$;
REVOKE ALL ON FUNCTION public.void_retailer_write_off(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.void_retailer_write_off(uuid, text)
  TO authenticated;

-- Sale edit floor includes write-offs.
CREATE OR REPLACE FUNCTION public.update_retailer_credit_sale(
  _sale uuid, _discount numeric, _due_date date, _reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  s public.sales%ROWTYPE;
  v_total numeric;
  v_allocated numeric;
  v_old jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can edit a retailer credit sale'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to edit a sale';
  END IF;
  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF NOT FOUND OR s.sale_type <> 'retailer_credit' THEN
    RAISE EXCEPTION 'Retailer credit sale not found';
  END IF;
  IF s.status <> 'completed' THEN
    RAISE EXCEPTION 'A returned sale cannot be edited';
  END IF;
  IF coalesce(_discount, -1) < 0 OR _discount > s.subtotal THEN
    RAISE EXCEPTION 'Discount must be between 0 and the subtotal';
  END IF;
  v_total := s.subtotal - _discount;
  IF v_total <= 0 THEN
    RAISE EXCEPTION 'Sale total must be greater than zero';
  END IF;
  SELECT coalesce(sum(al.amount), 0) INTO v_allocated
    FROM public.retailer_collection_allocations al
    JOIN public.retailer_collections c ON c.id = al.collection_id
   WHERE al.sale_id = s.id AND c.status = 'active';
  -- 0109: written-off (মাফ) money also floors the new total.
  IF v_total < s.paid + public.retailer_sale_written_off(s.id)
     OR v_total < v_allocated + public.retailer_sale_written_off(s.id) THEN
    RAISE EXCEPTION 'New total (%) is below amount already paid/allocated/written off (%)',
      v_total, greatest(s.paid, v_allocated)
               + public.retailer_sale_written_off(s.id);
  END IF;

  v_old := jsonb_build_object('discount', s.discount,
                              'total', s.total,
                              'due_date', s.due_date);
  UPDATE public.sales SET
    discount = _discount, total = v_total,
    due_date = coalesce(_due_date, s.due_date)
  WHERE id = s.id;

  -- Keep line prices summing to the new total.
  WITH raw AS (
    SELECT id, price,
           row_number() OVER (ORDER BY id) AS rn
      FROM public.sale_items WHERE sale_id = s.id
  ), calc AS (
    SELECT id, rn, round(v_total * price / s.total, 2) AS eff
      FROM raw
  ), fin AS (
    SELECT id, rn, eff, sum(eff) OVER (ORDER BY rn) AS running
      FROM calc
  )
  UPDATE public.sale_items si
     SET price = CASE WHEN f.rn = (SELECT max(rn) FROM fin)
                      THEN v_total - (f.running - f.eff)
                      ELSE f.eff END
    FROM fin f WHERE si.id = f.id;

  UPDATE public.retailer_ledger SET debit = v_total
   WHERE sale_id = s.id AND entry_type = 'sale';
  PERFORM public.recompute_retailer_ledger(s.assignment_id);

  PERFORM public.audit_crud_edit(
    'update_retailer_credit_sale', s.id, v_old,
    jsonb_build_object('discount', _discount, 'total', v_total,
                       'due_date', coalesce(_due_date, s.due_date)),
    _reason);
  RETURN jsonb_build_object(
    'sale_id', s.id, 'invoice_no', s.invoice_no, 'total', v_total,
    'discount', _discount,
    'due_date', coalesce(_due_date, s.due_date),
    'balance', public.retailer_assignment_balance_calc(s.assignment_id));
END $$;
REVOKE ALL ON FUNCTION public.update_retailer_credit_sale(uuid, numeric, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_retailer_credit_sale(uuid, numeric, date, text) TO authenticated;

-- Return blocked while a write-off is active.
CREATE OR REPLACE FUNCTION public.return_retailer_credit_sale(_sale uuid, _reason text, _refund_method text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  s public.sales%ROWTYPE;
  v_method text := coalesce(nullif(trim(coalesce(_refund_method, '')), ''),
                            'cash');
  v_item uuid;
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF NOT FOUND OR s.sale_type <> 'retailer_credit' THEN
    RAISE EXCEPTION 'Retailer credit sale not found';
  END IF;
  IF auth.uid() IS DISTINCT FROM s.sr_user_id
     AND NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION 'Only the related SR or a dealer approver can return this sale'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to return a sale';
  END IF;
  IF s.status <> 'completed' THEN
    RAISE EXCEPTION 'Only a completed sale can be returned';
  END IF;
  -- 0109: a written-off (মাফ) invoice must have its write-off voided
  -- by Super Admin before return, so the forgiven part is never
  -- credited twice (write-off credit + return credit).
  IF public.retailer_sale_written_off(s.id) > 0 THEN
    RAISE EXCEPTION 'This invoice has a due write-off (মাফ) — Super Admin must void the write-off before this sale can be returned';
  END IF;
  IF s.paid > 0 AND v_method NOT IN ('cash','bkash','nagad','bank',
                                     'cheque','rocket','card','online') THEN
    RAISE EXCEPTION 'A valid refund method is required';
  END IF;

  PERFORM public.retailer_credit_op_flag(true);
  UPDATE public.sales SET
    status = 'returned', returned_at = now(),
    return_reason = trim(_reason)
  WHERE id = s.id;
  PERFORM public.retailer_credit_op_flag(false);

  FOR v_item IN
    SELECT si.item_id FROM public.sale_items si
      JOIN public.inventory_items i ON i.id = si.item_id
     WHERE si.sale_id = s.id AND i.status = 'sold'
  LOOP
    PERFORM public.inventory_movement_context(
      'retailer_sale_return', trim(_reason), s.invoice_no);
    UPDATE public.inventory_items SET status = 'in_stock'
     WHERE id = v_item;
  END LOOP;

  -- 0106: ledger credit is total - paid when the paid part is
  -- refunded in cash below. Crediting the full total AND refunding
  -- paid double-refunded the retailer (balance went -paid).
  IF s.total - s.paid > 0 THEN
  INSERT INTO public.retailer_ledger
    (assignment_id, retailer_id, sr_user_id, branch_id, entry_type,
     debit, credit, sale_id, entry_date, note, created_by)
  VALUES (s.assignment_id, s.retailer_id, s.sr_user_id, s.branch_id,
          'return', 0, s.total - s.paid, s.id,
          public.retailer_dhaka_today(),
          'Return ' || s.invoice_no || ' · ' || trim(_reason),
          auth.uid());
  END IF;
  PERFORM public.recompute_retailer_ledger(s.assignment_id);

  IF s.paid > 0 THEN
    INSERT INTO public.transactions
      (branch_id, kind, category, amount, note, ref_id, method,
       created_by)
    VALUES (s.branch_id, 'expense', 'Retailer sale refund', s.paid,
            'Refund ' || s.invoice_no || ' · ' || trim(_reason),
            s.id, v_method, auth.uid());
  END IF;

  -- Void commission earned on this sale: accruals linked to the
  -- sale, plus accruals of collections paid solely against it.
  -- 0106: paid accruals are clawed back too (status void keeps
  -- paid_amount as the recovery record; payout apply only reads
  -- 'accrued', so it can never be paid twice).
  UPDATE public.sr_commission_accruals SET status = 'void'
   WHERE status IN ('accrued','paid')
     AND (sale_id = s.id
          OR collection_id IN (
               SELECT al.collection_id
                 FROM public.retailer_collection_allocations al
                WHERE al.sale_id = s.id
                  AND (SELECT count(*)
                         FROM public.retailer_collection_allocations a2
                        WHERE a2.collection_id = al.collection_id) = 1));

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'return_retailer_credit_sale',
          jsonb_build_object('sale', s.id, 'invoice_no', s.invoice_no,
                             'assignment', s.assignment_id,
                             'total', s.total, 'refund', s.paid,
                             'refund_method', v_method,
                             'reason', trim(_reason)));
  RETURN jsonb_build_object(
    'sale_id', s.id, 'invoice_no', s.invoice_no, 'refund', s.paid,
    'balance', public.retailer_assignment_balance_calc(s.assignment_id));
END $function$
;

-- Delete blocked while a write-off is active.
CREATE OR REPLACE FUNCTION public.delete_retailer_credit_sale(_sale uuid, _reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  s public.sales%ROWTYPE;
  v_old jsonb;
  v_collection uuid;
  v_item uuid;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can delete a retailer credit sale'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to delete a sale';
  END IF;
  SELECT * INTO s FROM public.sales WHERE id = _sale FOR UPDATE;
  IF NOT FOUND OR s.sale_type <> 'retailer_credit' THEN
    RAISE EXCEPTION 'Retailer credit sale not found';
  END IF;
  -- 0109: never orphan a write-off expense/ledger credit.
  IF public.retailer_sale_written_off(s.id) > 0 THEN
    RAISE EXCEPTION 'This invoice has a due write-off (মাফ) — void the write-off before deleting this sale';
  END IF;

  v_old := to_jsonb(s) || jsonb_build_object(
    'items', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'item_id', item_id, 'price', price) ORDER BY id)
        FROM public.sale_items WHERE sale_id = s.id), '[]'::jsonb),
    'collections', coalesce((
      SELECT jsonb_agg(DISTINCT collection_id)
        FROM public.retailer_collection_allocations
       WHERE sale_id = s.id), '[]'::jsonb));

  -- Collections paid SOLELY against this invoice (e.g. paid at sale
  -- time) are deleted with it. A collection that also settled
  -- opening/other invoices keeps its cash: only this invoice's
  -- allocation becomes an advance, so money actually received
  -- never vanishes from the ledger or cash book.
  FOR v_collection IN
    SELECT DISTINCT al.collection_id
      FROM public.retailer_collection_allocations al
     WHERE al.sale_id = s.id
  LOOP
    IF (SELECT count(*) FROM public.retailer_collection_allocations
         WHERE collection_id = v_collection) = 1 THEN
      PERFORM public.retailer_reverse_collection(v_collection);
      DELETE FROM public.retailer_collections
       WHERE id = v_collection;
    ELSE
      UPDATE public.retailer_collection_allocations
         SET allocation_type = 'advance', sale_id = NULL
       WHERE collection_id = v_collection AND sale_id = s.id;
      UPDATE public.sr_commission_accruals SET sale_id = NULL
       WHERE collection_id = v_collection AND sale_id = s.id;
    END IF;
  END LOOP;

  -- Refund expense of a returned sale goes with the sale.
  PERFORM public.retailer_credit_op_flag(true);
  DELETE FROM public.transactions
   WHERE ref_id = s.id AND category = 'Retailer sale refund';

  -- Restore stock still sold under this sale (an item resold after
  -- a return belongs to its new sale and is left alone).
  FOR v_item IN
    SELECT si.item_id FROM public.sale_items si
     WHERE si.sale_id = s.id
       AND EXISTS (SELECT 1 FROM public.inventory_items i
                    WHERE i.id = si.item_id AND i.status = 'sold')
       AND NOT EXISTS (SELECT 1 FROM public.sale_items si2
                        JOIN public.sales s2 ON s2.id = si2.sale_id
                       WHERE si2.item_id = si.item_id
                         AND si2.sale_id <> s.id
                         AND s2.status = 'completed')
  LOOP
    PERFORM public.inventory_movement_context(
      'retailer_sale_delete', trim(_reason), s.invoice_no);
    UPDATE public.inventory_items SET status = 'in_stock'
     WHERE id = v_item;
  END LOOP;

  DELETE FROM public.sr_commission_accruals
   WHERE sale_id = s.id AND coalesce(paid_amount,0) = 0;
  UPDATE public.sr_commission_accruals
     SET status = 'void', sale_id = NULL
   WHERE sale_id = s.id AND coalesce(paid_amount,0) > 0;
  DELETE FROM public.retailer_ledger
   WHERE sale_id = s.id AND entry_type IN ('sale','return');
  DELETE FROM public.sale_items WHERE sale_id = s.id;
  DELETE FROM public.sales WHERE id = s.id;
  PERFORM public.retailer_credit_op_flag(false);
  PERFORM public.recompute_retailer_ledger(s.assignment_id);

  PERFORM public.audit_crud_edit('delete_retailer_credit_sale', s.id,
                                 v_old, NULL, _reason);
  RETURN jsonb_build_object(
    'sale_id', s.id, 'invoice_no', s.invoice_no, 'deleted', true,
    'balance', public.retailer_assignment_balance_calc(s.assignment_id));
END $function$
;

-- --------------------------------- (1) policy accrual, atomic + SR
CREATE OR REPLACE FUNCTION public.policy_record_accruals_internal(_sale uuid, _cashback_given boolean DEFAULT false, _cashback_method text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  s public.sales%ROWTYPE;
  v_created integer := 0;
  v_total numeric := 0;
  v_lines jsonb;
  v_skipped_sr integer := 0;
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sale not found'; END IF;
  -- 0109: NO permission check here. Callers authorise first:
  -- record_policy_accruals_for_sale (admin / branch operator /
  -- the retailer sale's own SR, no cashback), the atomic
  -- create_retailer_credit_sale wrapper (sale already authorised)
  -- and the admin backfill. EXECUTE is revoked from clients.
  IF s.status = 'returned' THEN
    RAISE EXCEPTION 'This sale was returned; accruals cannot be recorded';
  END IF;
  IF coalesce(_cashback_given, false)
     AND coalesce(_cashback_method, '') = '' THEN
    RAISE EXCEPTION 'Choose how the cashback was given';
  END IF;

  WITH lines AS (
    SELECT * FROM public.policy_compute_sale_lines(_sale)
     WHERE NOT is_cashback OR coalesce(_cashback_given, false)
  ),
  inserted AS (
    INSERT INTO public.policy_accruals (
      policy_id, sale_id, sale_item_id, imei, branch_id, brand,
      beneficiary, funder, sr_user_id, retailer_id, customer_id,
      amount, cashback_given, cashback_method, cashback_given_on,
      sale_date, sr_route, created_by)
    SELECT l.policy_id, s.id, l.sale_item_id, l.imei, s.branch_id,
           l.brand, l.beneficiary, l.funder,
           CASE WHEN l.beneficiary IN ('sr','salesman')
                THEN s.sr_user_id END,
           CASE WHEN l.beneficiary = 'retailer'
                THEN s.retailer_id END,
           CASE WHEN l.beneficiary = 'customer'
                THEN s.customer_id END,
           l.amount,
           -- 0106: insert NOT given. policy_mark_cashback_given below
           -- is the only path that posts paid_out + settlement + the
           -- shop-cash transaction, and it skips rows already marked
           -- given — inserting given=true meant first-time cashback
           -- never hit the cash book.
           false, NULL, NULL,
           (s.created_at AT TIME ZONE 'Asia/Dhaka')::date,
           l.sr_route, auth.uid()
      FROM lines l
     WHERE (l.beneficiary NOT IN ('sr','salesman')
            OR s.sr_user_id IS NOT NULL)
       AND NOT EXISTS (
             SELECT 1 FROM public.policy_accruals a
              WHERE a.policy_id = l.policy_id
                AND (a.status NOT IN ('reversed','rejected')
                     -- 0106: a reversed row whose money already
                     -- moved (brand paid / paid out / cashback
                     -- given) must not be duplicated by a fresh
                     -- claimable/payable row (un-return path).
                     OR coalesce(a.brand_received_amount,0) > 0
                     OR coalesce(a.paid_out_amount,0) > 0
                     OR a.cashback_given)
                AND ((l.sale_item_id IS NOT NULL
                      AND a.sale_item_id = l.sale_item_id
                      AND a.beneficiary = l.beneficiary)
                     OR (l.imei IS NOT NULL AND a.imei = l.imei)))
     ON CONFLICT DO NOTHING
    RETURNING id, policy_id, beneficiary, amount, imei,
              cashback_given
  )
  SELECT count(*), coalesce(sum(amount), 0),
         coalesce(jsonb_agg(jsonb_build_object(
           'id', id, 'policy_id', policy_id,
           'beneficiary', beneficiary, 'amount', amount,
           'imei', imei, 'cashback_given', cashback_given)), '[]'::jsonb)
    INTO v_created, v_total, v_lines
    FROM inserted;

  IF coalesce(_cashback_given, false) THEN
    PERFORM public.policy_mark_cashback_given(a.id, _cashback_method)
      FROM public.policy_accruals a
      JOIN public.policy_master pm ON pm.id = a.policy_id
     WHERE a.sale_id = _sale AND NOT a.cashback_given
       AND (pm.policy_type = 'cashback' OR a.beneficiary = 'customer')
       AND a.status NOT IN ('reversed','rejected');
  END IF;
  SELECT count(*) INTO v_skipped_sr
    FROM public.policy_compute_sale_lines(_sale) l
   WHERE l.beneficiary IN ('sr','salesman') AND s.sr_user_id IS NULL;
  IF v_created > 0 THEN
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'record_policy_accruals',
            jsonb_build_object('sale', s.id, 'invoice', s.invoice_no,
                               'created', v_created, 'total', v_total,
                               'cashback_given',
                               coalesce(_cashback_given, false)));
  END IF;
  RETURN jsonb_build_object('created', v_created, 'total', v_total,
    'lines', v_lines, 'skipped_sr_no_identity', v_skipped_sr,
    'warning', CASE WHEN v_skipped_sr > 0
      THEN 'SR incentive skipped: this sale has no SR recorded'
      ELSE NULL END);
END $function$;
REVOKE ALL ON FUNCTION public.policy_record_accruals_internal(uuid, boolean, text)
  FROM PUBLIC, anon, authenticated;

-- Public RPC, same signature/return as before. Permission widened
-- in exactly one direction: the retailer-credit sale's own SR (or
-- its creator) may record accruals for THAT sale, without cashback.
-- That is not policy admin: no policy edit, no claim/settle, no
-- other SR's sale, and RLS still hides other accruals.
CREATE OR REPLACE FUNCTION public.record_policy_accruals_for_sale(
  _sale uuid, _cashback_given boolean DEFAULT false,
  _cashback_method text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE s public.sales%ROWTYPE;
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF NOT (public.policy_is_admin(auth.uid())
          OR public.can_operate_branch(auth.uid(), s.branch_id)
          OR (s.sale_type = 'retailer_credit'
              AND NOT coalesce(_cashback_given, false)
              AND auth.uid() IS NOT NULL
              AND (auth.uid() = s.sr_user_id
                   OR auth.uid() = s.created_by))) THEN
    RAISE EXCEPTION 'Not allowed to record policy accruals for this sale'
      USING ERRCODE = '42501';
  END IF;
  RETURN public.policy_record_accruals_internal(
    _sale, _cashback_given, _cashback_method);
END $$;
REVOKE ALL ON FUNCTION public.record_policy_accruals_for_sale(
  uuid, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_policy_accruals_for_sale(
  uuid, boolean, text) TO authenticated;

-- Atomic retailer sale: the 0104 wrapper (guard flag + inner sale)
-- now records policy accruals in the SAME transaction. If accrual
-- recording fails, the sale rolls back with it — never a silent
-- skip again. The seller was already authorised by the inner sale
-- RPC (assigned SR or dealer approver), so no extra policy right
-- is granted to anyone.
CREATE OR REPLACE FUNCTION public.create_retailer_credit_sale(
  _assignment uuid, _items jsonb, _paid numeric, _method text,
  _override_reason text, _note text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v jsonb; v_policy jsonb;
BEGIN
  PERFORM set_config('erp.retailer_credit_op', '1', true);
  v := public.create_retailer_credit_sale_0104_inner(
    _assignment, _items, _paid, _method, _override_reason, _note);
  PERFORM set_config('erp.retailer_credit_op', '', true);
  v_policy := public.policy_record_accruals_internal(
    (v->>'sale_id')::uuid, false, NULL);
  RETURN v || jsonb_build_object('policy_accruals', v_policy);
END $$;
REVOKE ALL ON FUNCTION public.create_retailer_credit_sale(
  uuid, jsonb, numeric, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_retailer_credit_sale(
  uuid, jsonb, numeric, text, text, text) TO authenticated;

-- Repair path for retailer sales made before 0109 (or any missed
-- sale): policy admin only, idempotent — the IMEI+policy and
-- sale-item duplicate guards make a second run create nothing.
CREATE OR REPLACE FUNCTION public.backfill_retailer_policy_accruals()
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  r record;
  v_result jsonb;
  v_sales integer := 0;
  v_created integer := 0;
  v_total numeric := 0;
BEGIN
  IF NOT public.policy_is_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Only Super Admin or Dealer House Admin can backfill policy accruals'
      USING ERRCODE = '42501';
  END IF;
  FOR r IN
    SELECT id FROM public.sales
     WHERE sale_type = 'retailer_credit' AND status = 'completed'
     ORDER BY created_at, id
  LOOP
    v_result := public.policy_record_accruals_internal(r.id, false, NULL);
    v_sales := v_sales + 1;
    v_created := v_created + coalesce((v_result->>'created')::integer, 0);
    v_total := v_total + coalesce((v_result->>'total')::numeric, 0);
  END LOOP;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'backfill_retailer_policy_accruals',
          jsonb_build_object('sales_checked', v_sales,
            'accruals_created', v_created, 'total', v_total));
  RETURN jsonb_build_object('sales_checked', v_sales,
    'accruals_created', v_created, 'total', v_total);
END $$;
REVOKE ALL ON FUNCTION public.backfill_retailer_policy_accruals()
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.backfill_retailer_policy_accruals()
  TO authenticated;

-- ------------------------------------------------- accounting P&L
-- Retailer receivable already falls via retailer_ledger (0106
-- subledger + 0107 as-of). Add the write-off expense exactly once,
-- mirroring 'Customer due write-off': a write-off counts in its own
-- period; voiding reverses it in the VOID period, so a closed
-- period is never rewritten. Rename-once wrapper over the 0108
-- function, idempotent on re-run.
DO $$
BEGIN
  IF to_regprocedure(
       'public.acct_subledger_totals_0109_inner(date,date,uuid)')
     IS NULL THEN
    ALTER FUNCTION public.acct_subledger_totals(date, date, uuid)
      RENAME TO acct_subledger_totals_0109_inner;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.acct_subledger_totals_0109_inner(
  date, date, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.acct_subledger_totals(
  _from date, _to date, _branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v jsonb;
  v_from date := coalesce(_from, '2000-01-01'::date);
  v_to date := coalesce(_to,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
  v_expense numeric;
  v_categories jsonb;
BEGIN
  v := public.acct_subledger_totals_0109_inner(_from, _to, _branch);
  SELECT coalesce(sum(amount)
           FILTER (WHERE written_off_on BETWEEN v_from AND v_to), 0)
         - coalesce(sum(amount)
           FILTER (WHERE voided_on BETWEEN v_from AND v_to), 0)
    INTO v_expense
    FROM public.retailer_write_offs
   WHERE _branch IS NULL OR branch_id = _branch
      OR branch_id IS NULL;
  IF coalesce(v_expense, 0) <> 0 THEN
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
                    UNION ALL
                    SELECT 'Retailer due write-off', v_expense) u
             GROUP BY category
            HAVING sum(total) <> 0) g;
    v := v || jsonb_build_object(
      'expenses_by_category', v_categories,
      'expenses_total',
        coalesce((v->>'expenses_total')::numeric, 0) + v_expense);
  END IF;
  RETURN v || jsonb_build_object(
    'retailer_writeoff_expense', coalesce(v_expense, 0));
END $$;
REVOKE ALL ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  TO authenticated;

-- ------------------------------------------------- backup allowlist
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'customer_due_obligations', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'chat_conversation_members', 'chat_call_signals'] $$;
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
    WHEN 'operational' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash']
    WHEN 'master' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'chat_conversation_members', 'chat_call_signals']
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
DECLARE v_unclassified text;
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
    RAISE EXCEPTION '0109 NOT APPLIED: unclassified public tables: %',
      v_unclassified;
  END IF;
  IF array_length(public.backup_v2_tables(), 1) <> 94 THEN
    RAISE EXCEPTION '0109 NOT APPLIED: backup allowlist is not 94 tables';
  END IF;
  IF has_table_privilege('authenticated',
       'public.retailer_write_offs', 'INSERT')
     OR has_table_privilege('authenticated',
       'public.retailer_write_offs', 'UPDATE')
     OR has_table_privilege('authenticated',
       'public.retailer_write_offs', 'DELETE')
     OR has_table_privilege('authenticated',
       'public.retailer_write_off_allocations', 'INSERT') THEN
    RAISE EXCEPTION '0109 NOT APPLIED: direct writes to retailer write-off tables must stay revoked';
  END IF;
  IF has_function_privilege('authenticated',
       'public.policy_record_accruals_internal(uuid,boolean,text)',
       'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.retailer_sale_written_off(uuid)', 'EXECUTE')
     OR has_function_privilege('anon',
       'public.record_retailer_write_off(uuid,numeric,text,jsonb)',
       'EXECUTE')
     OR has_function_privilege('anon',
       'public.backfill_retailer_policy_accruals()', 'EXECUTE') THEN
    RAISE EXCEPTION '0109 NOT APPLIED: internal/anon function privileges are wrong';
  END IF;
END $$;
