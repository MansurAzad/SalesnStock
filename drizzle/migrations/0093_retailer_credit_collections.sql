-- 0093 — Dealer House 360 Phase 2+3: retailer credit sales,
-- collections (incl. cheque pending/clear/bounce), per-assignment
-- ledger, SR commission accruals.
--
-- Accounting model (user decisions 2026-12-13, Phase 1 in 0092):
--   * Everything keys on the ASSIGNMENT (retailer + SR + brand).
--     One SR's account with a retailer never mixes into another's.
--   * Ledger balance per assignment =
--       opening + credit sales - collections - sale returns
--     (debit - credit). Collections credit the FULL amount received;
--     allocations are the memo that tracks which invoice / opening /
--     advance the money was applied to (invoice allocations also move
--     sales.paid).
--   * A cheque collection is RESERVED only: allocations are stored
--     (so the same invoice cannot be promised twice) but no ledger,
--     cash-book, sales.paid or commission effect lands until the
--     cheque clears. Bounced = void, no effects ever.
--   * Credit limit is retailer-wide (all assignments summed). Limit
--     0 means NO credit. Exceeding the limit, or selling while any
--     retailer invoice is overdue, needs a dealer approver
--     (dealer_admin / dealer_manager / super_admin) + override reason.
--   * Commission accrues on money COLLECTED (base = collection
--     amount, pct from sr_profiles), not on credit given.
--
-- Writes only through SECURITY DEFINER RPCs below (audit-logged);
-- direct INSERT/UPDATE/DELETE on the four new tables is revoked.
-- Generic sale/transaction CRUD is trigger-blocked from touching
-- retailer-credit rows so the ledger can never drift from the cash
-- book (service-role / SQL-editor work, auth.uid() IS NULL, and the
-- retailer RPCs themselves are exempt).

-- ------------------------------------------------------------- sales
ALTER TABLE public.sales
  ADD COLUMN IF NOT EXISTS retailer_id uuid
    REFERENCES public.retailers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS assignment_id uuid
    REFERENCES public.retailer_sr_assignments(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS sr_user_id uuid
    REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS due_date date,
  ADD COLUMN IF NOT EXISTS credit_approved_by uuid,
  ADD COLUMN IF NOT EXISTS credit_override_reason text;

-- Widen sale_type robustly: drop whatever check currently constrains
-- it (name has varied across environments), then add the named one.
DO $$
DECLARE v_con text;
BEGIN
  FOR v_con IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'public.sales'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%sale_type%'
  LOOP
    EXECUTE format('ALTER TABLE public.sales DROP CONSTRAINT %I', v_con);
  END LOOP;
  ALTER TABLE public.sales ADD CONSTRAINT sales_sale_type_check
    CHECK (sale_type IN ('cash', 'installment', 'retailer_credit'));
END $$;

CREATE INDEX IF NOT EXISTS idx_sales_assignment
  ON public.sales (assignment_id) WHERE assignment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sales_retailer
  ON public.sales (retailer_id) WHERE retailer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sales_sr
  ON public.sales (sr_user_id) WHERE sr_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sales_retailer_due
  ON public.sales (retailer_id, due_date)
  WHERE sale_type = 'retailer_credit' AND status = 'completed';

-- ------------------------------------------------------------ tables
CREATE TABLE IF NOT EXISTS public.retailer_collections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_no text NOT NULL UNIQUE DEFAULT
    ('MR-' || to_char(now(), 'YYMMDD') || '-'
     || substr(gen_random_uuid()::text, 1, 8)),
  assignment_id uuid NOT NULL
    REFERENCES public.retailer_sr_assignments(id) ON DELETE CASCADE,
  retailer_id uuid NOT NULL
    REFERENCES public.retailers(id) ON DELETE CASCADE,
  sr_user_id uuid NOT NULL
    REFERENCES public.profiles(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  method text NOT NULL CHECK (method IN
    ('cash','bkash','nagad','bank','cheque','rocket','card','online')),
  reference text,
  cheque_no text,
  cheque_date date,
  cheque_status text NOT NULL DEFAULT 'not_applicable'
    CHECK (cheque_status IN ('pending','cleared','bounced','not_applicable')),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','void')),
  collected_by uuid,
  collected_on date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  note text,
  transaction_id uuid REFERENCES public.transactions(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((method = 'cheque'
            AND cheque_status IN ('pending','cleared','bounced'))
         OR (method <> 'cheque' AND cheque_status = 'not_applicable'))
);
CREATE INDEX IF NOT EXISTS idx_retailer_collections_assignment
  ON public.retailer_collections (assignment_id, collected_on);
CREATE INDEX IF NOT EXISTS idx_retailer_collections_retailer
  ON public.retailer_collections (retailer_id, collected_on);
CREATE INDEX IF NOT EXISTS idx_retailer_collections_sr
  ON public.retailer_collections (sr_user_id, collected_on);
CREATE INDEX IF NOT EXISTS idx_retailer_collections_pending_cheque
  ON public.retailer_collections (assignment_id)
  WHERE status = 'active' AND cheque_status = 'pending';

CREATE TABLE IF NOT EXISTS public.retailer_collection_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  collection_id uuid NOT NULL
    REFERENCES public.retailer_collections(id) ON DELETE CASCADE,
  sale_id uuid REFERENCES public.sales(id),
  allocation_type text NOT NULL
    CHECK (allocation_type IN ('invoice','opening','advance')),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((allocation_type = 'invoice') = (sale_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_retailer_allocations_collection
  ON public.retailer_collection_allocations (collection_id);
CREATE INDEX IF NOT EXISTS idx_retailer_allocations_sale
  ON public.retailer_collection_allocations (sale_id)
  WHERE sale_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.retailer_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  assignment_id uuid NOT NULL
    REFERENCES public.retailer_sr_assignments(id) ON DELETE CASCADE,
  retailer_id uuid NOT NULL
    REFERENCES public.retailers(id) ON DELETE CASCADE,
  sr_user_id uuid NOT NULL
    REFERENCES public.profiles(id) ON DELETE CASCADE,
  branch_id uuid REFERENCES public.branches(id) ON DELETE SET NULL,
  entry_type text NOT NULL CHECK (entry_type IN
    ('opening','sale','collection','return','adjustment','writeoff')),
  debit numeric(14,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit numeric(14,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  balance_after numeric(14,2) NOT NULL DEFAULT 0,
  sale_id uuid REFERENCES public.sales(id) ON DELETE SET NULL,
  collection_id uuid
    REFERENCES public.retailer_collections(id) ON DELETE SET NULL,
  entry_date date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (debit + credit > 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_retailer_ledger_opening
  ON public.retailer_ledger (assignment_id)
  WHERE entry_type = 'opening';
CREATE UNIQUE INDEX IF NOT EXISTS uq_retailer_ledger_sale_entry
  ON public.retailer_ledger (sale_id, entry_type)
  WHERE sale_id IS NOT NULL AND entry_type IN ('sale','return');
CREATE INDEX IF NOT EXISTS idx_retailer_ledger_assignment
  ON public.retailer_ledger (assignment_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_retailer_ledger_collection
  ON public.retailer_ledger (collection_id)
  WHERE collection_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.sr_commission_accruals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sr_user_id uuid NOT NULL
    REFERENCES public.profiles(id) ON DELETE CASCADE,
  assignment_id uuid NOT NULL
    REFERENCES public.retailer_sr_assignments(id) ON DELETE CASCADE,
  retailer_id uuid NOT NULL
    REFERENCES public.retailers(id) ON DELETE CASCADE,
  sale_id uuid REFERENCES public.sales(id) ON DELETE SET NULL,
  collection_id uuid
    REFERENCES public.retailer_collections(id) ON DELETE SET NULL,
  base_amount numeric(14,2) NOT NULL CHECK (base_amount >= 0),
  commission_pct numeric(5,2) NOT NULL DEFAULT 0
    CHECK (commission_pct >= 0 AND commission_pct <= 100),
  amount numeric(14,2) NOT NULL CHECK (amount >= 0),
  status text NOT NULL DEFAULT 'accrued'
    CHECK (status IN ('accrued','void')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sr_commission_sr
  ON public.sr_commission_accruals (sr_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sr_commission_assignment
  ON public.sr_commission_accruals (assignment_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sr_commission_collection
  ON public.sr_commission_accruals (collection_id)
  WHERE collection_id IS NOT NULL;

-- ----------------------------------------------------------- helpers
-- Internal helpers are revoked from clients; the SECURITY DEFINER
-- RPCs below (running as owner) are their only callers. The two
-- public balance wrappers re-check readership so an SR can never
-- read another SR's balance through them.
CREATE OR REPLACE FUNCTION public.retailer_dhaka_today()
RETURNS date
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$ SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date $$;
REVOKE ALL ON FUNCTION public.retailer_dhaka_today()
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.dealer_house_branch()
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT id FROM public.branches
   WHERE is_dealer_house AND active
   ORDER BY created_at, id LIMIT 1
$$;
REVOKE ALL ON FUNCTION public.dealer_house_branch()
  FROM PUBLIC, anon, authenticated;

-- Marks this transaction as a retailer RPC so the guard triggers
-- below let it delete/return retailer rows.
CREATE OR REPLACE FUNCTION public.retailer_credit_op_flag(_on boolean)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  PERFORM set_config('erp.retailer_credit_op',
                     CASE WHEN _on THEN '1' ELSE '' END, true);
END $$;
REVOKE ALL ON FUNCTION public.retailer_credit_op_flag(boolean)
  FROM PUBLIC, anon, authenticated;

-- balance_after is sequential per assignment, opening first, then
-- insertion order (created_at, id).
CREATE OR REPLACE FUNCTION public.recompute_retailer_ledger(_assignment uuid)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  UPDATE public.retailer_ledger l
     SET balance_after = w.bal
    FROM (SELECT id,
                 sum(debit - credit) OVER (
                   ORDER BY CASE WHEN entry_type = 'opening' THEN 0 ELSE 1 END,
                            created_at, id) AS bal
            FROM public.retailer_ledger
           WHERE assignment_id = _assignment) w
   WHERE l.id = w.id
$$;
REVOKE ALL ON FUNCTION public.recompute_retailer_ledger(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.retailer_assignment_balance_calc(_assignment uuid)
RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT coalesce(sum(debit - credit), 0)
    FROM public.retailer_ledger WHERE assignment_id = _assignment
$$;
REVOKE ALL ON FUNCTION public.retailer_assignment_balance_calc(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.retailer_total_balance_calc(_retailer uuid)
RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT coalesce(sum(debit - credit), 0)
    FROM public.retailer_ledger WHERE retailer_id = _retailer
$$;
REVOKE ALL ON FUNCTION public.retailer_total_balance_calc(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.retailer_assignment_balance(_assignment uuid)
RETURNS numeric
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NOT NULL
     AND NOT public.can_read_retailers(auth.uid())
     AND NOT EXISTS (SELECT 1 FROM public.retailer_sr_assignments a
                      WHERE a.id = _assignment
                        AND a.sr_user_id = auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed to read this retailer account'
      USING ERRCODE = '42501';
  END IF;
  RETURN public.retailer_assignment_balance_calc(_assignment);
END $$;
REVOKE ALL ON FUNCTION public.retailer_assignment_balance(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retailer_assignment_balance(uuid)
  TO authenticated;

-- Retailer-wide total spans every SR, so only house readers may call
-- it (an SR seeing it would learn other SRs' business in aggregate).
CREATE OR REPLACE FUNCTION public.retailer_total_balance(_retailer uuid)
RETURNS numeric
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NOT NULL
     AND NOT public.can_read_retailers(auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed to read this retailer account'
      USING ERRCODE = '42501';
  END IF;
  RETURN public.retailer_total_balance_calc(_retailer);
END $$;
REVOKE ALL ON FUNCTION public.retailer_total_balance(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retailer_total_balance(uuid)
  TO authenticated;

-- Opening still unpaid: opening due minus opening allocations on
-- active collections (cleared AND pending-cheque reservations),
-- optionally ignoring one collection (the one being edited).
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
                   AND c.id IS DISTINCT FROM _exclude_collection), 0),
    0)
$$;
REVOKE ALL ON FUNCTION public.retailer_opening_unpaid(uuid, uuid)
  FROM PUBLIC, anon, authenticated;

-- Validate/normalise allocations for a collection of _amount.
-- NULL/empty = auto FIFO (opening first, then oldest-due invoices,
-- remainder advance). Explicit rows are validated in aggregate;
-- pending-cheque reservations count as already promised.
-- Returns jsonb [{sale_id, allocation_type, amount}] summing to
-- exactly _amount (remainder becomes an advance row).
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
               AS available
        FROM public.sales s
       WHERE s.assignment_id = _assignment
         AND s.sale_type = 'retailer_credit'
         AND s.status = 'completed'
         AND s.total > s.paid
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

CREATE OR REPLACE FUNCTION public.retailer_insert_allocations(
  _collection uuid, _allocations jsonb)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  INSERT INTO public.retailer_collection_allocations
    (collection_id, sale_id, allocation_type, amount)
  SELECT _collection, nullif(x->>'sale_id', '')::uuid,
         x->>'allocation_type', (x->>'amount')::numeric
    FROM jsonb_array_elements(_allocations) x
$$;
REVOKE ALL ON FUNCTION public.retailer_insert_allocations(uuid, jsonb)
  FROM PUBLIC, anon, authenticated;

-- Apply a cleared collection's money effects exactly once:
-- sales.paid, cash-book income, ledger credit, commission accrual.
CREATE OR REPLACE FUNCTION public.retailer_apply_collection(_collection uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  c public.retailer_collections%ROWTYPE;
  v_tx uuid;
  v_pct numeric;
  v_sale uuid;
BEGIN
  SELECT * INTO c FROM public.retailer_collections
   WHERE id = _collection FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Collection not found'; END IF;
  IF c.transaction_id IS NOT NULL THEN RETURN; END IF; -- already applied
  IF c.status <> 'active' OR c.cheque_status IN ('pending','bounced') THEN
    RAISE EXCEPTION 'Only an active cleared collection can be applied';
  END IF;

  UPDATE public.sales s
     SET paid = s.paid + a.amt
    FROM (SELECT sale_id, sum(amount) AS amt
            FROM public.retailer_collection_allocations
           WHERE collection_id = c.id AND allocation_type = 'invoice'
           GROUP BY sale_id) a
   WHERE s.id = a.sale_id;

  INSERT INTO public.transactions
    (branch_id, kind, category, amount, note, ref_id, method,
     created_by, created_at)
  VALUES (c.branch_id, 'income', 'Retailer collection', c.amount,
          'Retailer collection ' || c.receipt_no
            || coalesce(' · ' || nullif(trim(coalesce(c.reference,'')), ''), ''),
          c.id, c.method, c.collected_by,
          (c.collected_on::timestamp + interval '12 hours')
            AT TIME ZONE 'Asia/Dhaka')
  RETURNING id INTO v_tx;

  UPDATE public.retailer_collections
     SET transaction_id = v_tx, updated_at = now() WHERE id = c.id;

  INSERT INTO public.retailer_ledger
    (assignment_id, retailer_id, sr_user_id, branch_id, entry_type,
     debit, credit, collection_id, entry_date, note, created_by)
  VALUES (c.assignment_id, c.retailer_id, c.sr_user_id, c.branch_id,
          'collection', 0, c.amount, c.id, c.collected_on,
          'Collection ' || c.receipt_no, c.collected_by);

  SELECT commission_pct INTO v_pct FROM public.sr_profiles
   WHERE user_id = c.sr_user_id;
  IF coalesce(v_pct, 0) > 0 THEN
    SELECT CASE WHEN count(*) = 1
                 AND max(allocation_type) = 'invoice'
                THEN max(sale_id::text)::uuid END
      INTO v_sale
      FROM public.retailer_collection_allocations
     WHERE collection_id = c.id;
    INSERT INTO public.sr_commission_accruals
      (sr_user_id, assignment_id, retailer_id, sale_id, collection_id,
       base_amount, commission_pct, amount)
    VALUES (c.sr_user_id, c.assignment_id, c.retailer_id, v_sale, c.id,
            c.amount, v_pct, round(c.amount * v_pct / 100, 2));
  END IF;

  PERFORM public.recompute_retailer_ledger(c.assignment_id);
END $$;
REVOKE ALL ON FUNCTION public.retailer_apply_collection(uuid)
  FROM PUBLIC, anon, authenticated;

-- Undo retailer_apply_collection. A pending/bounced collection has
-- no effects, so this is a no-op for it.
CREATE OR REPLACE FUNCTION public.retailer_reverse_collection(_collection uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE c public.retailer_collections%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.retailer_collections
   WHERE id = _collection FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Collection not found'; END IF;
  IF c.transaction_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM public.retailer_ledger
                      WHERE collection_id = c.id) THEN
    RETURN;
  END IF;

  UPDATE public.sales s
     SET paid = s.paid - a.amt
    FROM (SELECT sale_id, sum(amount) AS amt
            FROM public.retailer_collection_allocations
           WHERE collection_id = c.id AND allocation_type = 'invoice'
           GROUP BY sale_id) a
   WHERE s.id = a.sale_id;
  IF EXISTS (SELECT 1 FROM public.sales s
              JOIN public.retailer_collection_allocations al
                ON al.sale_id = s.id
             WHERE al.collection_id = c.id AND s.paid < 0) THEN
    RAISE EXCEPTION 'Reversing this collection would make an invoice paid amount negative';
  END IF;

  DELETE FROM public.retailer_ledger WHERE collection_id = c.id;
  DELETE FROM public.sr_commission_accruals WHERE collection_id = c.id;
  IF c.transaction_id IS NOT NULL THEN
    PERFORM public.retailer_credit_op_flag(true);
    DELETE FROM public.transactions WHERE id = c.transaction_id;
    PERFORM public.retailer_credit_op_flag(false);
  END IF;
  UPDATE public.retailer_collections
     SET transaction_id = NULL, updated_at = now() WHERE id = c.id;
  PERFORM public.recompute_retailer_ledger(c.assignment_id);
END $$;
REVOKE ALL ON FUNCTION public.retailer_reverse_collection(uuid)
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------- opening seed
-- Existing assignments (0092) carry opening_due; give each its
-- opening ledger entry. Branch = dealer house when one exists,
-- else NULL (ledger branch is nullable; collections resolve the
-- dealer house at record time and error if there is none).
INSERT INTO public.retailer_ledger
  (assignment_id, retailer_id, sr_user_id, branch_id, entry_type,
   debit, credit, entry_date, note, created_by)
SELECT a.id, a.retailer_id, a.sr_user_id,
       public.dealer_house_branch(), 'opening',
       a.opening_due, 0, public.retailer_dhaka_today(),
       'Opening due', a.assigned_by
  FROM public.retailer_sr_assignments a
 WHERE a.opening_due > 0
   AND NOT EXISTS (SELECT 1 FROM public.retailer_ledger l
                    WHERE l.assignment_id = a.id
                      AND l.entry_type = 'opening');

DO $$
DECLARE v_assignment uuid;
BEGIN
  FOR v_assignment IN
    SELECT DISTINCT assignment_id FROM public.retailer_ledger
  LOOP
    PERFORM public.recompute_retailer_ledger(v_assignment);
  END LOOP;
END $$;

-- ------------------------------------------- assign_retailer_sr v2
-- Same signature as 0092, plus opening-ledger sync: changing the
-- opening due once real entries exist is Super Admin only.
CREATE OR REPLACE FUNCTION public.assign_retailer_sr(
  _retailer uuid, _sr uuid, _brand text, _opening_due numeric)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_old public.retailer_sr_assignments%ROWTYPE;
  v_opening numeric := coalesce(_opening_due, 0);
BEGIN
  IF NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION 'Only Dealer Admin, Dealer Manager or Super Admin can assign SRs'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_brand), '') = '' THEN
    RAISE EXCEPTION 'Brand is required for an SR assignment';
  END IF;
  IF v_opening < 0 THEN
    RAISE EXCEPTION 'Opening due cannot be negative';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.retailers WHERE id = _retailer) THEN
    RAISE EXCEPTION 'Retailer not found';
  END IF;
  IF NOT public.has_role(_sr, 'sr') THEN
    RAISE EXCEPTION 'Selected user does not have the SR role';
  END IF;

  SELECT * INTO v_old FROM public.retailer_sr_assignments
   WHERE retailer_id = _retailer AND sr_user_id = _sr
     AND brand = trim(_brand)
   FOR UPDATE;
  IF FOUND AND v_old.opening_due IS DISTINCT FROM v_opening
     AND EXISTS (SELECT 1 FROM public.retailer_ledger
                  WHERE assignment_id = v_old.id
                    AND entry_type <> 'opening')
     AND NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Opening due can only be changed by Super Admin once transactions exist'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.retailer_sr_assignments (
    retailer_id, sr_user_id, brand, opening_due, assigned_by)
  VALUES (_retailer, _sr, trim(_brand), v_opening, auth.uid())
  ON CONFLICT (retailer_id, sr_user_id, brand) DO UPDATE SET
    opening_due = EXCLUDED.opening_due,
    active = true,
    assigned_by = auth.uid(),
    updated_at = now()
  RETURNING id INTO v_id;

  IF v_opening > 0 THEN
    INSERT INTO public.retailer_ledger
      (assignment_id, retailer_id, sr_user_id, branch_id, entry_type,
       debit, credit, entry_date, note, created_by)
    VALUES (v_id, _retailer, _sr, public.dealer_house_branch(),
            'opening', v_opening, 0, public.retailer_dhaka_today(),
            'Opening due', auth.uid())
    ON CONFLICT (assignment_id) WHERE entry_type = 'opening'
    DO UPDATE SET debit = EXCLUDED.debit,
                  branch_id = coalesce(public.retailer_ledger.branch_id,
                                       EXCLUDED.branch_id);
  ELSE
    DELETE FROM public.retailer_ledger
     WHERE assignment_id = v_id AND entry_type = 'opening';
  END IF;
  PERFORM public.recompute_retailer_ledger(v_id);

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'assign_retailer_sr',
          jsonb_build_object('assignment', v_id, 'retailer', _retailer,
                             'sr', _sr, 'brand', trim(_brand),
                             'opening_due', v_opening));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.assign_retailer_sr(uuid,uuid,text,numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assign_retailer_sr(uuid,uuid,text,numeric) TO authenticated;

-- ------------------------------------------------------ guard rails
-- Generic CRUD (delete_sale / return_sale / manual-income edit...)
-- must not silently corrupt retailer accounting. The retailer RPCs
-- set erp.retailer_credit_op; service-role and SQL-editor sessions
-- have no auth.uid() and are exempt (backup restore/reset).
CREATE OR REPLACE FUNCTION public.guard_retailer_credit_sale()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL
     OR coalesce(current_setting('erp.retailer_credit_op', true), '') = '1'
     OR OLD.sale_type <> 'retailer_credit' THEN
    RETURN coalesce(NEW, OLD);
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Retailer credit sales can only be deleted from the retailer account (Super Admin)'
      USING ERRCODE = '42501';
  END IF;
  IF OLD.status = 'completed' AND NEW.status = 'returned' THEN
    RAISE EXCEPTION 'Retailer credit sales can only be returned from the retailer account'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_retailer_credit_sale()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_guard_retailer_credit_sale ON public.sales;
CREATE TRIGGER trg_guard_retailer_credit_sale
  BEFORE DELETE OR UPDATE OF status ON public.sales
  FOR EACH ROW EXECUTE FUNCTION public.guard_retailer_credit_sale();

CREATE OR REPLACE FUNCTION public.guard_retailer_transaction()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL
     OR coalesce(current_setting('erp.retailer_credit_op', true), '') = '1'
     OR OLD.category NOT IN ('Retailer collection',
                             'Retailer sale refund') THEN
    RETURN coalesce(NEW, OLD);
  END IF;
  RAISE EXCEPTION 'Retailer collection/refund entries can only be changed from the retailer account'
    USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION public.guard_retailer_transaction()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_guard_retailer_transaction
  ON public.transactions;
CREATE TRIGGER trg_guard_retailer_transaction
  BEFORE UPDATE OR DELETE ON public.transactions
  FOR EACH ROW EXECUTE FUNCTION public.guard_retailer_transaction();

-- ------------------------------------------- create credit sale
CREATE OR REPLACE FUNCTION public.create_retailer_credit_sale(
  _assignment uuid, _items jsonb, _paid numeric, _method text,
  _override_reason text, _note text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  a public.retailer_sr_assignments%ROWTYPE;
  r public.retailers%ROWTYPE;
  v_today date := public.retailer_dhaka_today();
  v_ids uuid[];
  v_count int;
  v_bad int;
  v_branch uuid;
  v_subtotal numeric;
  v_discount numeric;
  v_total numeric;
  v_paid numeric := coalesce(_paid, 0);
  v_method text := nullif(trim(coalesce(_method, '')), '');
  v_credit numeric;
  v_needs_override boolean := false;
  v_sale uuid;
  v_invoice text;
  v_due date;
  v_collection uuid;
  v_receipt text;
  v_item uuid;
BEGIN
  SELECT * INTO a FROM public.retailer_sr_assignments
   WHERE id = _assignment FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Assignment not found'; END IF;
  IF auth.uid() IS DISTINCT FROM a.sr_user_id
     AND NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION 'Only the assigned SR or a dealer approver can sell to this retailer'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO r FROM public.retailers
   WHERE id = a.retailer_id FOR UPDATE;
  IF r.approval_status <> 'approved' OR r.status <> 'active' THEN
    RAISE EXCEPTION 'Retailer is not approved and active';
  END IF;
  IF NOT a.active THEN
    RAISE EXCEPTION 'This SR assignment is not active';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sr_profiles
              WHERE user_id = a.sr_user_id AND NOT active) THEN
    RAISE EXCEPTION 'This SR profile is not active';
  END IF;

  IF _items IS NULL OR jsonb_typeof(_items) <> 'array'
     OR jsonb_array_length(_items) = 0 THEN
    RAISE EXCEPTION 'No items selected';
  END IF;
  SELECT array_agg(DISTINCT (e->>'item_id')::uuid), count(*)
    INTO v_ids, v_count
    FROM jsonb_array_elements(_items) e;
  IF array_length(v_ids, 1) <> v_count THEN
    RAISE EXCEPTION 'The same item was added twice';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(_items) e
              WHERE e->>'price' IS NOT NULL
                AND (e->>'price')::numeric <= 0) THEN
    RAISE EXCEPTION 'Item price must be greater than zero';
  END IF;

  -- Lock stock rows in id order (deadlock-safe), then validate:
  -- in stock, at a dealer-house branch, brand = assignment brand.
  PERFORM 1 FROM public.inventory_items
   WHERE id = ANY (v_ids) ORDER BY id FOR UPDATE;
  SELECT count(*) INTO v_bad
    FROM public.inventory_items i
    JOIN public.branches b ON b.id = i.branch_id
    JOIN public.products p ON p.id = i.product_id
   WHERE i.id = ANY (v_ids)
     AND (i.status <> 'in_stock' OR NOT b.is_dealer_house
          OR lower(trim(p.brand)) <> lower(trim(a.brand)));
  IF v_bad > 0
     OR (SELECT count(*) FROM public.inventory_items
          WHERE id = ANY (v_ids)) <> v_count THEN
    RAISE EXCEPTION 'Some items are not in dealer-house stock for brand %',
      a.brand;
  END IF;
  SELECT min(branch_id::text)::uuid INTO v_branch
    FROM public.inventory_items WHERE id = ANY (v_ids);
  IF EXISTS (SELECT 1 FROM public.inventory_items
              WHERE id = ANY (v_ids) AND branch_id <> v_branch) THEN
    RAISE EXCEPTION 'All items must be at the same dealer-house branch';
  END IF;

  SELECT sum(coalesce((e->>'price')::numeric, p.sale_price))
    INTO v_subtotal
    FROM jsonb_array_elements(_items) e
    JOIN public.inventory_items i ON i.id = (e->>'item_id')::uuid
    JOIN public.products p ON p.id = i.product_id;
  IF coalesce(v_subtotal, 0) <= 0 THEN
    RAISE EXCEPTION 'Sale subtotal must be greater than zero';
  END IF;
  v_discount := round(v_subtotal * r.discount_pct / 100, 2);
  v_total := v_subtotal - v_discount;
  IF v_total <= 0 THEN
    RAISE EXCEPTION 'Sale total must be greater than zero';
  END IF;
  IF v_paid < 0 OR v_paid > v_total THEN
    RAISE EXCEPTION 'Paid amount must be between 0 and the sale total';
  END IF;
  IF v_paid > 0 THEN
    IF v_method = 'cheque' THEN
      RAISE EXCEPTION 'Record a cheque payment as a collection after the sale, so it stays pending until it clears';
    END IF;
    IF v_method NOT IN ('cash','bkash','nagad','bank','rocket',
                        'card','online') THEN
      RAISE EXCEPTION 'A valid payment method is required';
    END IF;
  ELSE
    v_method := coalesce(v_method, 'cash');
    IF v_method NOT IN ('cash','bkash','nagad','bank','cheque',
                        'rocket','card','online') THEN
      v_method := 'cash';
    END IF;
  END IF;

  v_credit := v_total - v_paid;
  IF v_credit > 0 THEN
    v_needs_override :=
      r.credit_limit <= 0
      OR public.retailer_total_balance_calc(r.id) + v_credit
           > r.credit_limit
      OR EXISTS (SELECT 1 FROM public.sales s
                  WHERE s.retailer_id = r.id
                    AND s.sale_type = 'retailer_credit'
                    AND s.status = 'completed'
                    AND s.due_date < v_today
                    AND s.total > s.paid);
  END IF;
  IF v_needs_override THEN
    IF NOT public.is_dealer_approver(auth.uid()) THEN
      RAISE EXCEPTION 'Credit limit exceeded or overdue invoice exists — a dealer approver must complete this sale with an override reason'
        USING ERRCODE = '42501';
    END IF;
    IF coalesce(trim(_override_reason), '') = '' THEN
      RAISE EXCEPTION 'An override reason is required for this credit sale';
    END IF;
  END IF;

  v_due := v_today + r.payment_days;
  INSERT INTO public.sales
    (branch_id, customer_id, sale_type, subtotal, discount, total,
     paid, payment_method, created_by, retailer_id, assignment_id,
     sr_user_id, due_date, credit_approved_by, credit_override_reason)
  VALUES (v_branch, NULL, 'retailer_credit', v_subtotal, v_discount,
          v_total, 0, v_method, auth.uid(), r.id, a.id, a.sr_user_id,
          v_due,
          CASE WHEN v_needs_override THEN auth.uid() END,
          CASE WHEN v_needs_override
               THEN trim(_override_reason) END)
  RETURNING id, invoice_no INTO v_sale, v_invoice;

  -- Effective line prices sum exactly to total (rounding remainder
  -- on the last line, same as create_sale).
  WITH raw AS (
    SELECT (e->>'item_id')::uuid AS item_id,
           coalesce((e->>'price')::numeric, p.sale_price) AS price,
           row_number() OVER (ORDER BY (e->>'item_id')::uuid) AS rn
      FROM jsonb_array_elements(_items) e
      JOIN public.inventory_items i ON i.id = (e->>'item_id')::uuid
      JOIN public.products p ON p.id = i.product_id
  ), calc AS (
    SELECT item_id, rn,
           round(v_total * price / v_subtotal, 2) AS eff
      FROM raw
  ), fin AS (
    SELECT item_id, rn, eff,
           sum(eff) OVER (ORDER BY rn) AS running FROM calc
  )
  INSERT INTO public.sale_items (sale_id, item_id, price)
  SELECT v_sale, item_id,
         CASE WHEN rn = (SELECT max(rn) FROM fin)
              THEN v_total - (running - eff) ELSE eff END
    FROM fin;

  -- Movement context is consumed per row by the trigger, so set it
  -- before each item update.
  FOREACH v_item IN ARRAY v_ids LOOP
    PERFORM public.inventory_movement_context(
      'retailer_sale', nullif(trim(coalesce(_note, '')), ''), v_invoice);
    UPDATE public.inventory_items SET status = 'sold' WHERE id = v_item;
  END LOOP;

  INSERT INTO public.retailer_ledger
    (assignment_id, retailer_id, sr_user_id, branch_id, entry_type,
     debit, credit, sale_id, entry_date, note, created_by)
  VALUES (a.id, r.id, a.sr_user_id, v_branch, 'sale', v_total, 0,
          v_sale, v_today,
          coalesce(nullif(trim(coalesce(_note, '')), ''),
                   'Credit sale ' || v_invoice),
          auth.uid());
  PERFORM public.recompute_retailer_ledger(a.id);

  IF v_paid > 0 THEN
    INSERT INTO public.retailer_collections
      (assignment_id, retailer_id, sr_user_id, branch_id, amount,
       method, collected_by, collected_on, note)
    VALUES (a.id, r.id, a.sr_user_id, v_branch, v_paid, v_method,
            auth.uid(), v_today, 'Paid with sale ' || v_invoice)
    RETURNING id, receipt_no INTO v_collection, v_receipt;
    PERFORM public.retailer_insert_allocations(v_collection,
      jsonb_build_array(jsonb_build_object(
        'sale_id', v_sale, 'allocation_type', 'invoice',
        'amount', v_paid)));
    PERFORM public.retailer_apply_collection(v_collection);
  END IF;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'create_retailer_credit_sale',
          jsonb_build_object('sale', v_sale, 'invoice_no', v_invoice,
                             'assignment', a.id, 'retailer', r.id,
                             'sr', a.sr_user_id, 'total', v_total,
                             'discount', v_discount, 'paid', v_paid,
                             'due_date', v_due,
                             'override', v_needs_override,
                             'override_reason', _override_reason,
                             'collection', v_collection,
                             'receipt_no', v_receipt));
  RETURN jsonb_build_object(
    'sale_id', v_sale, 'invoice_no', v_invoice, 'total', v_total,
    'discount', v_discount, 'due_date', v_due,
    'balance', public.retailer_assignment_balance_calc(a.id));
END $$;
REVOKE ALL ON FUNCTION public.create_retailer_credit_sale(uuid, jsonb, numeric, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_retailer_credit_sale(uuid, jsonb, numeric, text, text, text) TO authenticated;

-- ------------------------------------------- record collection
CREATE OR REPLACE FUNCTION public.record_retailer_collection(
  _assignment uuid, _amount numeric, _method text, _reference text,
  _collected_on date, _allocations jsonb, _note text,
  _cheque_no text, _cheque_date date)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  a public.retailer_sr_assignments%ROWTYPE;
  v_branch uuid;
  v_date date := coalesce(_collected_on,
                          public.retailer_dhaka_today());
  v_allocs jsonb;
  v_collection uuid;
  v_receipt text;
  v_cheque_status text;
BEGIN
  SELECT * INTO a FROM public.retailer_sr_assignments
   WHERE id = _assignment FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Assignment not found'; END IF;
  IF auth.uid() IS DISTINCT FROM a.sr_user_id
     AND NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION 'Only the assigned SR or a dealer approver can collect from this retailer'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(_amount, 0) <= 0 THEN
    RAISE EXCEPTION 'Collection amount must be greater than zero';
  END IF;
  IF _method NOT IN ('cash','bkash','nagad','bank','cheque',
                     'rocket','card','online') THEN
    RAISE EXCEPTION 'A valid payment method is required';
  END IF;
  IF v_date > public.retailer_dhaka_today() THEN
    RAISE EXCEPTION 'Collection date cannot be in the future';
  END IF;
  IF _method = 'cheque'
     AND coalesce(trim(_cheque_no), '') = '' THEN
    RAISE EXCEPTION 'Cheque number is required for a cheque collection';
  END IF;
  v_branch := public.dealer_house_branch();
  IF v_branch IS NULL THEN
    RAISE EXCEPTION 'No active dealer-house branch exists to book this collection';
  END IF;

  v_allocs := public.retailer_build_allocations(
    a.id, _amount, _allocations, NULL);
  v_cheque_status := CASE WHEN _method = 'cheque'
                           THEN 'pending' ELSE 'not_applicable' END;

  INSERT INTO public.retailer_collections
    (assignment_id, retailer_id, sr_user_id, branch_id, amount,
     method, reference, cheque_no, cheque_date, cheque_status,
     collected_by, collected_on, note)
  VALUES (a.id, a.retailer_id, a.sr_user_id, v_branch, _amount,
          _method, nullif(trim(coalesce(_reference, '')), ''),
          CASE WHEN _method = 'cheque' THEN trim(_cheque_no) END,
          CASE WHEN _method = 'cheque'
               THEN coalesce(_cheque_date, v_date) END,
          v_cheque_status, auth.uid(), v_date,
          nullif(trim(coalesce(_note, '')), ''))
  RETURNING id, receipt_no INTO v_collection, v_receipt;

  PERFORM public.retailer_insert_allocations(v_collection, v_allocs);
  IF _method <> 'cheque' THEN
    PERFORM public.retailer_apply_collection(v_collection);
  END IF;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'record_retailer_collection',
          jsonb_build_object('collection', v_collection,
                             'receipt_no', v_receipt,
                             'assignment', a.id,
                             'retailer', a.retailer_id,
                             'sr', a.sr_user_id, 'amount', _amount,
                             'method', _method,
                             'cheque_status', v_cheque_status,
                             'allocations', v_allocs));
  RETURN jsonb_build_object(
    'collection_id', v_collection, 'receipt_no', v_receipt,
    'balance', public.retailer_assignment_balance_calc(a.id),
    'cheque_status', v_cheque_status);
END $$;
REVOKE ALL ON FUNCTION public.record_retailer_collection(uuid, numeric, text, text, date, jsonb, text, text, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_retailer_collection(uuid, numeric, text, text, date, jsonb, text, text, date) TO authenticated;

-- ------------------------------------------- cheque clear/bounce
CREATE OR REPLACE FUNCTION public.set_retailer_cheque_status(
  _collection uuid, _status text, _reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE c public.retailer_collections%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.retailer_collections
   WHERE id = _collection FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Collection not found'; END IF;
  IF auth.uid() IS DISTINCT FROM c.sr_user_id
     AND NOT public.is_dealer_approver(auth.uid()) THEN
    RAISE EXCEPTION 'Only the related SR or a dealer approver can update this cheque'
      USING ERRCODE = '42501';
  END IF;
  IF _status NOT IN ('cleared','bounced') THEN
    RAISE EXCEPTION 'Cheque status must be cleared or bounced';
  END IF;
  IF c.status <> 'active' OR c.cheque_status <> 'pending' THEN
    RAISE EXCEPTION 'Only a pending cheque can be cleared or bounced';
  END IF;
  IF _status = 'bounced'
     AND coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required when a cheque bounces';
  END IF;

  IF _status = 'cleared' THEN
    UPDATE public.retailer_collections
       SET cheque_status = 'cleared', updated_at = now()
     WHERE id = c.id;
    PERFORM public.retailer_apply_collection(c.id);
  ELSE
    UPDATE public.retailer_collections
       SET cheque_status = 'bounced', status = 'void',
           updated_at = now()
     WHERE id = c.id;
  END IF;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'set_retailer_cheque_status',
          jsonb_build_object('collection', c.id,
                             'receipt_no', c.receipt_no,
                             'assignment', c.assignment_id,
                             'amount', c.amount, 'status', _status,
                             'reason', _reason));
  RETURN jsonb_build_object(
    'collection_id', c.id, 'receipt_no', c.receipt_no,
    'cheque_status', _status,
    'balance', public.retailer_assignment_balance_calc(c.assignment_id));
END $$;
REVOKE ALL ON FUNCTION public.set_retailer_cheque_status(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_retailer_cheque_status(uuid, text, text) TO authenticated;

-- --------------------------------- update/delete collection (SA)
CREATE OR REPLACE FUNCTION public.update_retailer_collection(
  _collection uuid, _amount numeric, _method text, _reference text,
  _collected_on date, _allocations jsonb, _note text, _reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  c public.retailer_collections%ROWTYPE;
  v_old jsonb;
  v_new jsonb;
  v_date date := coalesce(_collected_on,
                          public.retailer_dhaka_today());
  v_allocs jsonb;
  v_cheque_status text;
  v_cheque_no text;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can edit a retailer collection'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to edit a collection';
  END IF;
  SELECT * INTO c FROM public.retailer_collections
   WHERE id = _collection FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Collection not found'; END IF;
  IF coalesce(_amount, 0) <= 0 THEN
    RAISE EXCEPTION 'Collection amount must be greater than zero';
  END IF;
  IF _method NOT IN ('cash','bkash','nagad','bank','cheque',
                     'rocket','card','online') THEN
    RAISE EXCEPTION 'A valid payment method is required';
  END IF;
  IF v_date > public.retailer_dhaka_today() THEN
    RAISE EXCEPTION 'Collection date cannot be in the future';
  END IF;
  -- No cheque_no parameter in this RPC: keep the existing one, or
  -- fall back to the reference when switching a collection TO cheque.
  v_cheque_no := coalesce(nullif(trim(coalesce(c.cheque_no, '')), ''),
                          nullif(trim(coalesce(_reference, '')), ''));
  IF _method = 'cheque' AND v_cheque_no IS NULL THEN
    RAISE EXCEPTION 'Cheque number is required (put it in the reference)';
  END IF;

  v_old := jsonb_build_object(
    'amount', c.amount, 'method', c.method,
    'reference', c.reference, 'collected_on', c.collected_on,
    'note', c.note, 'status', c.status,
    'cheque_status', c.cheque_status, 'cheque_no', c.cheque_no,
    'allocations', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'sale_id', sale_id,
               'allocation_type', allocation_type,
               'amount', amount) ORDER BY created_at, id)
        FROM public.retailer_collection_allocations
       WHERE collection_id = c.id), '[]'::jsonb));

  -- Reverse first so invoice/opening availability for the new
  -- allocations is measured without this collection's old effects
  -- (the whole RPC is one transaction: a later validation failure
  -- rolls the reversal back too).
  PERFORM public.retailer_reverse_collection(c.id);
  v_allocs := public.retailer_build_allocations(
    c.assignment_id, _amount, _allocations, c.id);
  v_cheque_status := CASE WHEN _method = 'cheque'
                           THEN 'pending' ELSE 'not_applicable' END;

  DELETE FROM public.retailer_collection_allocations
   WHERE collection_id = c.id;
  UPDATE public.retailer_collections SET
    amount = _amount, method = _method,
    reference = nullif(trim(coalesce(_reference, '')), ''),
    cheque_no = CASE WHEN _method = 'cheque' THEN v_cheque_no END,
    cheque_date = CASE WHEN _method = 'cheque'
                       THEN coalesce(c.cheque_date, v_date) END,
    cheque_status = v_cheque_status,
    status = 'active',
    collected_on = v_date,
    note = nullif(trim(coalesce(_note, '')), ''),
    transaction_id = NULL,
    updated_at = now()
  WHERE id = c.id;
  PERFORM public.retailer_insert_allocations(c.id, v_allocs);
  IF _method <> 'cheque' THEN
    PERFORM public.retailer_apply_collection(c.id);
  END IF;

  v_new := jsonb_build_object(
    'amount', _amount, 'method', _method,
    'reference', nullif(trim(coalesce(_reference, '')), ''),
    'collected_on', v_date,
    'note', nullif(trim(coalesce(_note, '')), ''),
    'status', 'active', 'cheque_status', v_cheque_status,
    'cheque_no', CASE WHEN _method = 'cheque' THEN v_cheque_no END,
    'allocations', v_allocs);
  PERFORM public.audit_crud_edit('update_retailer_collection', c.id,
                                 v_old, v_new, _reason);
  RETURN jsonb_build_object(
    'collection_id', c.id, 'receipt_no', c.receipt_no,
    'balance', public.retailer_assignment_balance_calc(c.assignment_id),
    'cheque_status', v_cheque_status);
END $$;
REVOKE ALL ON FUNCTION public.update_retailer_collection(uuid, numeric, text, text, date, jsonb, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_retailer_collection(uuid, numeric, text, text, date, jsonb, text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_retailer_collection(
  _collection uuid, _reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  c public.retailer_collections%ROWTYPE;
  v_old jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can delete a retailer collection'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to delete a collection';
  END IF;
  SELECT * INTO c FROM public.retailer_collections
   WHERE id = _collection FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Collection not found'; END IF;

  v_old := to_jsonb(c) || jsonb_build_object('allocations', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'sale_id', sale_id,
               'allocation_type', allocation_type,
               'amount', amount) ORDER BY created_at, id)
        FROM public.retailer_collection_allocations
       WHERE collection_id = c.id), '[]'::jsonb));

  PERFORM public.retailer_reverse_collection(c.id);
  DELETE FROM public.retailer_ledger WHERE collection_id = c.id;
  DELETE FROM public.sr_commission_accruals WHERE collection_id = c.id;
  DELETE FROM public.retailer_collections WHERE id = c.id;
  PERFORM public.recompute_retailer_ledger(c.assignment_id);

  PERFORM public.audit_crud_edit('delete_retailer_collection', c.id,
                                 v_old, NULL, _reason);
  RETURN jsonb_build_object(
    'collection_id', c.id, 'receipt_no', c.receipt_no,
    'deleted', true,
    'balance', public.retailer_assignment_balance_calc(c.assignment_id));
END $$;
REVOKE ALL ON FUNCTION public.delete_retailer_collection(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_retailer_collection(uuid, text) TO authenticated;

-- ------------------------------------- update/delete/return sale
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
  IF v_total < s.paid OR v_total < v_allocated THEN
    RAISE EXCEPTION 'New total (%) is below amount already paid/allocated (%)',
      v_total, greatest(s.paid, v_allocated);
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

CREATE OR REPLACE FUNCTION public.delete_retailer_credit_sale(
  _sale uuid, _reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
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

  DELETE FROM public.sr_commission_accruals WHERE sale_id = s.id;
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
END $$;
REVOKE ALL ON FUNCTION public.delete_retailer_credit_sale(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_retailer_credit_sale(uuid, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.return_retailer_credit_sale(
  _sale uuid, _reason text, _refund_method text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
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

  -- Collections stay historical: opening + sale - collection -
  -- return keeps the balance right, and the refund below returns
  -- the cash that was actually paid.
  INSERT INTO public.retailer_ledger
    (assignment_id, retailer_id, sr_user_id, branch_id, entry_type,
     debit, credit, sale_id, entry_date, note, created_by)
  VALUES (s.assignment_id, s.retailer_id, s.sr_user_id, s.branch_id,
          'return', 0, s.total, s.id,
          public.retailer_dhaka_today(),
          'Return ' || s.invoice_no || ' · ' || trim(_reason),
          auth.uid());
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
  UPDATE public.sr_commission_accruals SET status = 'void'
   WHERE status = 'accrued'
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
END $$;
REVOKE ALL ON FUNCTION public.return_retailer_credit_sale(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.return_retailer_credit_sale(uuid, text, text) TO authenticated;

-- --------------------------------------------------------------- RLS
ALTER TABLE public.retailer_collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.retailer_collection_allocations
  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.retailer_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sr_commission_accruals ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.retailer_collections,
  public.retailer_collection_allocations, public.retailer_ledger,
  public.sr_commission_accruals FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.retailer_collections,
  public.retailer_collection_allocations, public.retailer_ledger,
  public.sr_commission_accruals TO authenticated;
GRANT ALL ON public.retailer_collections,
  public.retailer_collection_allocations, public.retailer_ledger,
  public.sr_commission_accruals TO service_role;

-- SR isolation: house readers see all; an SR only their own rows.
DROP POLICY IF EXISTS "read retailer collections"
  ON public.retailer_collections;
CREATE POLICY "read retailer collections"
  ON public.retailer_collections
  FOR SELECT TO authenticated
  USING (public.can_read_retailers(auth.uid())
         OR sr_user_id = auth.uid());

DROP POLICY IF EXISTS "read retailer allocations"
  ON public.retailer_collection_allocations;
CREATE POLICY "read retailer allocations"
  ON public.retailer_collection_allocations
  FOR SELECT TO authenticated
  USING (public.can_read_retailers(auth.uid())
         OR EXISTS (SELECT 1 FROM public.retailer_collections c
                     WHERE c.id = collection_id
                       AND c.sr_user_id = auth.uid()));

DROP POLICY IF EXISTS "read retailer ledger" ON public.retailer_ledger;
CREATE POLICY "read retailer ledger" ON public.retailer_ledger
  FOR SELECT TO authenticated
  USING (public.can_read_retailers(auth.uid())
         OR sr_user_id = auth.uid());

DROP POLICY IF EXISTS "read sr commission"
  ON public.sr_commission_accruals;
CREATE POLICY "read sr commission" ON public.sr_commission_accruals
  FOR SELECT TO authenticated
  USING (public.can_read_retailers(auth.uid())
         OR sr_user_id = auth.uid());

-- An SR reads their own retailer sales even without dealer-house
-- branch access; everyone else keeps the branch rule.
DROP POLICY IF EXISTS "read sales" ON public.sales;
CREATE POLICY "read sales" ON public.sales
  FOR SELECT TO authenticated
  USING (public.can_access_branch(auth.uid(), branch_id)
         OR sr_user_id = auth.uid());

DROP POLICY IF EXISTS "read sale items" ON public.sale_items;
CREATE POLICY "read sale items" ON public.sale_items
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.sales s
                  WHERE s.id = sale_items.sale_id
                    AND (public.can_access_branch(auth.uid(),
                                                  s.branch_id)
                         OR s.sr_user_id = auth.uid())));

-- An SR can browse dealer-house in-stock phones of brands assigned
-- to them (to build a credit sale). Cost price stays masked by the
-- 0091 column privileges; this only widens row visibility.
DROP POLICY IF EXISTS "sr read dealer house brand stock"
  ON public.inventory_items;
CREATE POLICY "sr read dealer house brand stock"
  ON public.inventory_items
  FOR SELECT TO authenticated
  USING (status = 'in_stock'
         AND EXISTS (SELECT 1 FROM public.branches b
                      WHERE b.id = inventory_items.branch_id
                        AND b.is_dealer_house)
         AND EXISTS (SELECT 1
                       FROM public.retailer_sr_assignments a
                       JOIN public.products p
                         ON p.id = inventory_items.product_id
                      WHERE a.sr_user_id = auth.uid()
                        AND a.active
                        AND lower(trim(a.brand))
                            = lower(trim(p.brand))));

-- ---------------------------------------------------------- realtime
DO $$
DECLARE v_table text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication
              WHERE pubname = 'supabase_realtime') THEN
    FOREACH v_table IN ARRAY ARRAY['retailer_collections',
      'retailer_collection_allocations', 'retailer_ledger',
      'sr_commission_accruals'] LOOP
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

-- ------------------------------------------------------------ backup
-- 59 tables: the four new ones sit after transactions in FK order
-- (collections -> allocations/ledger/commission; all also after
-- sales and retailer_sr_assignments).
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[]
LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_accruals', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log'] $$;

-- Reset scopes must clear the new tables too (their FKs to
-- transactions/sales would otherwise block an operational reset),
-- and retailer master rows per RESET_SCOPE_TABLES in
-- admin-backup.ts (0092 added them to the TS lists only).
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
    WHEN 'operational' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_accruals',  'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs']
    WHEN 'master' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_accruals',  'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_accruals',  'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions']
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

REVOKE ALL ON FUNCTION public.reset_admin_data_v2(uuid, text, text)
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------- guard
DO $$
DECLARE
  v_unclassified text;
  v_missing text;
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
    RAISE EXCEPTION '0093 NOT APPLIED: unclassified public tables: %',
      v_unclassified;
  END IF;
  IF array_length(public.backup_v2_tables(), 1) <> 59
     OR array_position(public.backup_v2_tables(),
                       'retailer_collections')
        <> array_position(public.backup_v2_tables(),
                          'transactions') + 1 THEN
    RAISE EXCEPTION '0093 NOT APPLIED: backup allowlist is not 59 tables with retailer tables after transactions';
  END IF;

  SELECT string_agg(t, ', ') INTO v_missing
    FROM unnest(ARRAY['retailer_collections',
                      'retailer_collection_allocations',
                      'retailer_ledger',
                      'sr_commission_accruals']) AS t
   WHERE NOT EXISTS (SELECT 1 FROM pg_class c
                      JOIN pg_namespace n ON n.oid = c.relnamespace
                     WHERE n.nspname = 'public' AND c.relname = t
                       AND c.relrowsecurity);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '0093 NOT APPLIED: RLS not enabled on: %',
      v_missing;
  END IF;
  IF has_table_privilege('authenticated',
                         'public.retailer_collections', 'INSERT')
     OR has_table_privilege('authenticated',
                            'public.retailer_ledger', 'UPDATE')
     OR has_table_privilege('authenticated',
                            'public.sr_commission_accruals', 'DELETE')
     OR has_table_privilege('authenticated',
                            'public.retailer_collection_allocations',
                            'INSERT') THEN
    RAISE EXCEPTION '0093 NOT APPLIED: direct client writes still granted';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public'
                    AND table_name = 'sales'
                    AND column_name IN ('retailer_id', 'assignment_id',
                                        'sr_user_id', 'due_date',
                                        'credit_approved_by',
                                        'credit_override_reason')
                  HAVING count(*) = 6) THEN
    RAISE EXCEPTION '0093 NOT APPLIED: sales retailer columns missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.sales'::regclass
                    AND contype = 'c'
                    AND pg_get_constraintdef(oid)
                        LIKE '%retailer_credit%') THEN
    RAISE EXCEPTION '0093 NOT APPLIED: sale_type does not allow retailer_credit';
  END IF;

  SELECT string_agg(sig, ', ') INTO v_missing
    FROM unnest(ARRAY[
      'public.create_retailer_credit_sale(uuid,jsonb,numeric,text,text,text)',
      'public.record_retailer_collection(uuid,numeric,text,text,date,jsonb,text,text,date)',
      'public.set_retailer_cheque_status(uuid,text,text)',
      'public.update_retailer_collection(uuid,numeric,text,text,date,jsonb,text,text)',
      'public.delete_retailer_collection(uuid,text)',
      'public.update_retailer_credit_sale(uuid,numeric,date,text)',
      'public.delete_retailer_credit_sale(uuid,text)',
      'public.return_retailer_credit_sale(uuid,text,text)',
      'public.retailer_assignment_balance(uuid)',
      'public.retailer_total_balance(uuid)',
      'public.assign_retailer_sr(uuid,uuid,text,numeric)'
    ]) AS sig
   WHERE to_regprocedure(sig) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '0093 NOT APPLIED: missing RPCs: %', v_missing;
  END IF;
  IF has_function_privilege('authenticated',
       'public.retailer_apply_collection(uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.recompute_retailer_ledger(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION '0093 NOT APPLIED: internal helpers executable by clients';
  END IF;
  RAISE NOTICE '0093 guard: retailer credit/collections/ledger/commission + RPCs + RLS present, backup allowlist 59 tables';
END $$;
