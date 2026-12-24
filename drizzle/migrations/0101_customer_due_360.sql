-- 0101 — Customer due 360 (বাকি দেওয়া + বাকি আদায়) for walk-in /
-- branch customers. Until now a walk-in customer could only pay in
-- full (POS cash: paid = total, create_sale refuses partial cash) or
-- take partner finance (the partner owes us, not the customer);
-- customer_dues counted legacy kisti only and pay_installment is
-- revoked. There was NO general customer credit (বাকি), no collection
-- against it, no ageing, cheque, write-off, credit limit or promise
-- log for it. The retailer (Dealer House) side already has all of
-- this (0090-0095); this migration mirrors that model for customers,
-- additive only. Accounts / Daily Cash are untouched: collections
-- write ordinary income transactions (category 'Customer due
-- collection'), exactly like a kisti/retailer collection does.
--
-- Roles (app_role enum: super_admin, dealer_admin, branch_manager,
-- sales, accountant, auditor, owner, sr, dealer_manager):
--   * ADMIN-ONLY (user rule 2026-12-24): every part of this feature
--     -- giving due at POS, the Due Centre, collection, cheque
--     clear/bounce, write-off, void, credit limit, follow-up and
--     the read models -- is super_admin + dealer_admin (Dealer
--     House Admin) ONLY, for EVERY branch. Branch managers (and
--     sales / accountant / auditor / dealer_manager / sr / owner)
--     are denied server-side in every RPC and RLS policy below,
--     and the UI hides the feature from them completely.
--   * Going over the customer's credit limit, or giving new due
--     while old due is overdue, still needs an override reason
--     (recorded with the admin who approved it).
--   * Existing pages keep working as before for branch staff:
--     customer_dues only adds the customer-credit portion for
--     admin callers, so a branch manager sees exactly the legacy
--     kisti dues they saw before this migration.
--   * credit_limit NULL = no limit set; 0 = no credit allowed;
--     > 0 = cap on the customer's total open due.
--   * A cheque collection is RESERVED only (allocations stored, no
--     cash-book / sales.paid effect) until it clears; bounced = void.
--   * Collections are capped at open due (no advance balance) and
--     allocate FIFO (oldest due date first) unless explicit
--     allocations are passed.
-- Writes only through SECURITY DEFINER RPCs below (audit-logged);
-- direct INSERT/UPDATE/DELETE on the new tables is revoked.

-- ------------------------------------------------------------ schema
ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS credit_limit numeric(14,2)
    CHECK (credit_limit IS NULL OR credit_limit >= 0);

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
    CHECK (sale_type IN ('cash', 'installment', 'retailer_credit',
                         'customer_credit'));
END $$;

CREATE INDEX IF NOT EXISTS idx_sales_customer_credit_due
  ON public.sales (customer_id, due_date)
  WHERE sale_type = 'customer_credit' AND status = 'completed';
CREATE INDEX IF NOT EXISTS idx_sales_customer_credit_branch
  ON public.sales (branch_id, due_date)
  WHERE sale_type = 'customer_credit' AND status = 'completed';

CREATE TABLE IF NOT EXISTS public.customer_collections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_no text NOT NULL UNIQUE DEFAULT
    ('CD-' || to_char(now(), 'YYMMDD') || '-'
     || substr(gen_random_uuid()::text, 1, 8)),
  customer_id uuid NOT NULL
    REFERENCES public.customers(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  kind text NOT NULL DEFAULT 'collection'
    CHECK (kind IN ('collection', 'write_off')),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  method text CHECK (method IN
    ('cash','bkash','nagad','bank','cheque','rocket','card','online')),
  reference text,
  cheque_no text,
  cheque_date date,
  cheque_status text NOT NULL DEFAULT 'not_applicable'
    CHECK (cheque_status IN ('pending','cleared','bounced','not_applicable')),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','void')),
  reason text,
  collected_by uuid,
  collected_on date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  note text,
  transaction_id uuid REFERENCES public.transactions(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'collection' AND method IS NOT NULL)
         OR (kind = 'write_off' AND method IS NULL
             AND cheque_status = 'not_applicable')),
  CHECK ((method = 'cheque'
            AND cheque_status IN ('pending','cleared','bounced'))
         OR (method IS DISTINCT FROM 'cheque'
             AND cheque_status = 'not_applicable'))
);
CREATE INDEX IF NOT EXISTS idx_customer_collections_customer
  ON public.customer_collections (customer_id, collected_on);
CREATE INDEX IF NOT EXISTS idx_customer_collections_branch
  ON public.customer_collections (branch_id, collected_on);
CREATE INDEX IF NOT EXISTS idx_customer_collections_pending_cheque
  ON public.customer_collections (branch_id)
  WHERE status = 'active' AND cheque_status = 'pending';

CREATE TABLE IF NOT EXISTS public.customer_collection_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  collection_id uuid NOT NULL
    REFERENCES public.customer_collections(id) ON DELETE CASCADE,
  sale_id uuid NOT NULL REFERENCES public.sales(id) ON DELETE CASCADE,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (collection_id, sale_id)
);
CREATE INDEX IF NOT EXISTS idx_customer_alloc_sale
  ON public.customer_collection_allocations (sale_id);

CREATE TABLE IF NOT EXISTS public.customer_due_followups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL
    REFERENCES public.customers(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  sale_id uuid REFERENCES public.sales(id) ON DELETE SET NULL,
  channel text NOT NULL
    CHECK (channel IN ('phone','whatsapp','sms','in_person','other')),
  outcome text NOT NULL
    CHECK (outcome IN ('reached','no_answer','promised_to_pay',
                       'disputed','paid','other')),
  promised_date date,
  promised_amount numeric(14,2)
    CHECK (promised_amount IS NULL OR promised_amount > 0),
  note text NOT NULL CHECK (length(trim(note)) BETWEEN 1 AND 2000),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_customer_due_followups_customer
  ON public.customer_due_followups (customer_id, created_at DESC);

-- ------------------------------------------------------------ helpers
CREATE OR REPLACE FUNCTION public.customer_due_has_role(
  _uid uuid, _roles text[])
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.user_roles
                  WHERE user_id = _uid AND role::text = ANY (_roles))
$$;
REVOKE ALL ON FUNCTION public.customer_due_has_role(uuid, text[])
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.customer_due_is_admin(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT public.customer_due_has_role(_uid,
           ARRAY['super_admin','dealer_admin'])
$$;
REVOKE ALL ON FUNCTION public.customer_due_is_admin(uuid)
  FROM PUBLIC, anon, authenticated;

-- View scope for one branch: admin-only (see header).
CREATE OR REPLACE FUNCTION public.customer_due_can_view_branch(
  _uid uuid, _branch uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  -- Admin-only for every branch (both admin roles are HQ, so
  -- can_access_branch is true for all branches).
  SELECT public.customer_due_is_admin(_uid)
     AND public.can_access_branch(_uid, _branch)
$$;
REVOKE ALL ON FUNCTION public.customer_due_can_view_branch(uuid, uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.customer_due_can_collect_branch(
  _uid uuid, _branch uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT public.customer_due_is_admin(_uid)
     AND public.can_access_branch(_uid, _branch)
$$;
REVOKE ALL ON FUNCTION public.customer_due_can_collect_branch(uuid, uuid)
  FROM PUBLIC, anon, authenticated;


-- Open due on one customer-credit invoice: total - paid (paid moves
-- on collection) - active write-offs. Returned sales owe nothing.
CREATE OR REPLACE FUNCTION public.customer_sale_due(_sale uuid)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT CASE WHEN s.sale_type <> 'customer_credit'
                   OR s.status <> 'completed' THEN 0
              ELSE greatest(s.total - s.paid - coalesce((
                     SELECT sum(a.amount)
                       FROM public.customer_collection_allocations a
                       JOIN public.customer_collections c
                         ON c.id = a.collection_id
                      WHERE a.sale_id = s.id AND c.kind = 'write_off'
                        AND c.status = 'active'), 0), 0)
         END
    FROM public.sales s WHERE s.id = _sale
$$;
REVOKE ALL ON FUNCTION public.customer_sale_due(uuid)
  FROM PUBLIC, anon, authenticated;

-- Amount reserved by pending cheques against one invoice.
CREATE OR REPLACE FUNCTION public.customer_sale_pending_cheque(_sale uuid)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT coalesce(sum(a.amount), 0)
    FROM public.customer_collection_allocations a
    JOIN public.customer_collections c ON c.id = a.collection_id
   WHERE a.sale_id = _sale AND c.kind = 'collection'
     AND c.status = 'active' AND c.cheque_status = 'pending'
$$;
REVOKE ALL ON FUNCTION public.customer_sale_pending_cheque(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.customer_total_due(_customer uuid)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT coalesce(sum(public.customer_sale_due(s.id)), 0)
    FROM public.sales s
   WHERE s.customer_id = _customer
     AND s.sale_type = 'customer_credit' AND s.status = 'completed'
$$;
REVOKE ALL ON FUNCTION public.customer_total_due(uuid)
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------ RLS
ALTER TABLE public.customer_collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_collection_allocations
  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_due_followups ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.customer_collections,
  public.customer_collection_allocations, public.customer_due_followups
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.customer_collections,
  public.customer_collection_allocations, public.customer_due_followups
  TO authenticated;
GRANT ALL ON public.customer_collections,
  public.customer_collection_allocations, public.customer_due_followups
  TO service_role;

DROP POLICY IF EXISTS "read customer collections by due role"
  ON public.customer_collections;
CREATE POLICY "read customer collections by due role"
  ON public.customer_collections FOR SELECT TO authenticated
  USING (public.customer_due_can_view_branch(
           (SELECT auth.uid()), branch_id));
DROP POLICY IF EXISTS "read customer allocations by due role"
  ON public.customer_collection_allocations;
CREATE POLICY "read customer allocations by due role"
  ON public.customer_collection_allocations FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.customer_collections c
                  WHERE c.id = collection_id
                    AND public.customer_due_can_view_branch(
                          (SELECT auth.uid()), c.branch_id)));
DROP POLICY IF EXISTS "read customer due followups by due role"
  ON public.customer_due_followups;
CREATE POLICY "read customer due followups by due role"
  ON public.customer_due_followups FOR SELECT TO authenticated
  USING (public.customer_due_can_view_branch(
           (SELECT auth.uid()), branch_id));

-- ------------------------------------------------------------ guards
-- Generic sale delete/return and generic cash-book edits must not
-- drift a customer-credit ledger: a sale with active collections or
-- write-offs can only be returned/deleted after they are voided
-- (Super Admin / Dealer House Admin, in the Due Centre), and a
-- collection cash-book row only changes through the due RPCs.
CREATE OR REPLACE FUNCTION public.guard_customer_credit_sale()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL
     OR coalesce(current_setting('erp.customer_due_op', true), '') = '1'
     OR OLD.sale_type <> 'customer_credit' THEN
    RETURN coalesce(NEW, OLD);
  END IF;
  IF (TG_OP = 'DELETE'
      OR (OLD.status = 'completed' AND NEW.status = 'returned'))
     AND EXISTS (SELECT 1
                   FROM public.customer_collection_allocations a
                   JOIN public.customer_collections c
                     ON c.id = a.collection_id
                  WHERE a.sale_id = OLD.id AND c.status = 'active') THEN
    RAISE EXCEPTION 'This due sale has collections/write-offs — void them in the Customer Due centre first (Super Admin / Dealer House Admin)'
      USING ERRCODE = '42501';
  END IF;
  RETURN coalesce(NEW, OLD);
END $$;
REVOKE ALL ON FUNCTION public.guard_customer_credit_sale()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_guard_customer_credit_sale ON public.sales;
CREATE TRIGGER trg_guard_customer_credit_sale
  BEFORE DELETE OR UPDATE OF status ON public.sales
  FOR EACH ROW EXECUTE FUNCTION public.guard_customer_credit_sale();

CREATE OR REPLACE FUNCTION public.guard_customer_due_transaction()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL
     OR coalesce(current_setting('erp.customer_due_op', true), '') = '1'
     OR OLD.category <> 'Customer due collection' THEN
    RETURN coalesce(NEW, OLD);
  END IF;
  RAISE EXCEPTION 'Customer due collection entries can only be changed from the Customer Due centre'
    USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION public.guard_customer_due_transaction()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_guard_customer_due_transaction
  ON public.transactions;
CREATE TRIGGER trg_guard_customer_due_transaction
  BEFORE UPDATE OR DELETE ON public.transactions
  FOR EACH ROW EXECUTE FUNCTION public.guard_customer_due_transaction();

-- ------------------------------------------------- give due (POS)
CREATE OR REPLACE FUNCTION public.create_customer_credit_sale(
  _branch uuid, _customer uuid, _items jsonb, _discount numeric,
  _paid_now numeric, _method text, _due_date date,
  _discount_reason text DEFAULT NULL,
  _override_reason text DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_sub numeric; v_total numeric; v_due numeric;
  v_existing numeric; v_overdue numeric; v_limit numeric;
  v_needs_override boolean; v_sale uuid;
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
BEGIN
  IF NOT public.customer_due_is_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Only Super Admin or Dealer House Admin can give customer due'
      USING ERRCODE = '42501';
  END IF;
  IF _customer IS NULL THEN
    RAISE EXCEPTION 'Customer is required for a due (বাকি) sale';
  END IF;
  SELECT credit_limit INTO v_limit FROM public.customers
   WHERE id = _customer AND branch_id = _branch;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Customer does not belong to this branch';
  END IF;
  IF _due_date IS NULL OR _due_date < v_today THEN
    RAISE EXCEPTION 'Due date must be today or later';
  END IF;
  SELECT coalesce(sum((e->>'price')::numeric), 0) INTO v_sub
    FROM jsonb_array_elements(_items) e;
  v_total := v_sub - coalesce(_discount, 0);
  IF coalesce(_paid_now, 0) < 0 OR coalesce(_paid_now, 0) >= v_total THEN
    RAISE EXCEPTION 'Paid now must be less than the total — use a cash sale when fully paid';
  END IF;
  v_due := v_total - coalesce(_paid_now, 0);

  v_existing := public.customer_total_due(_customer);
  SELECT coalesce(sum(public.customer_sale_due(s.id)), 0) INTO v_overdue
    FROM public.sales s
   WHERE s.customer_id = _customer
     AND s.sale_type = 'customer_credit' AND s.status = 'completed'
     AND s.due_date < v_today;
  v_needs_override :=
    (v_limit IS NOT NULL AND v_existing + v_due > v_limit)
    OR v_overdue > 0;
  IF v_needs_override THEN
    IF coalesce(trim(_override_reason), '') = '' THEN
      RAISE EXCEPTION 'Credit limit exceeded or old due is overdue — an override reason is required';
    END IF;
  END IF;

  v_sale := public.create_sale(_branch, _customer, _items,
              coalesce(_discount, 0), coalesce(_paid_now, 0),
              coalesce(_method, 'cash'), 'customer_credit', NULL,
              _discount_reason);
  PERFORM set_config('erp.customer_due_op', '1', true);
  UPDATE public.sales
     SET due_date = _due_date,
         credit_approved_by = CASE WHEN v_needs_override
                                   THEN auth.uid() END,
         credit_override_reason = CASE WHEN v_needs_override
                                   THEN trim(_override_reason) END
   WHERE id = v_sale;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'create_customer_credit_sale',
    jsonb_build_object('sale', v_sale, 'customer', _customer,
      'branch', _branch, 'total', v_total,
      'paid_now', coalesce(_paid_now, 0), 'due', v_due,
      'due_date', _due_date, 'existing_due', v_existing,
      'overdue_due', v_overdue, 'credit_limit', v_limit,
      'override_reason', nullif(trim(coalesce(_override_reason, '')), '')));
  RETURN v_sale;
END $$;
REVOKE ALL ON FUNCTION public.create_customer_credit_sale(
  uuid, uuid, jsonb, numeric, numeric, text, date, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_customer_credit_sale(
  uuid, uuid, jsonb, numeric, numeric, text, date, text, text)
  TO authenticated;

-- ------------------------------------------------- allocation engine
-- Builds FIFO (or validates explicit) allocations for a customer.
-- Availability per invoice = open due - pending-cheque reservation.
CREATE OR REPLACE FUNCTION public.customer_due_build_allocations(
  _customer uuid, _amount numeric, _allocations jsonb)
RETURNS TABLE (sale_id uuid, alloc_amount numeric)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_left numeric := _amount;
  v_row record;
  v_avail numeric;
  v_sum numeric;
BEGIN
  IF _allocations IS NOT NULL
     AND jsonb_typeof(_allocations) = 'array'
     AND jsonb_array_length(_allocations) > 0 THEN
    SELECT coalesce(sum((e->>'amount')::numeric), 0) INTO v_sum
      FROM jsonb_array_elements(_allocations) e;
    IF v_sum <> _amount THEN
      RAISE EXCEPTION 'Allocations (%) must add up to the amount (%)',
        v_sum, _amount;
    END IF;
    FOR v_row IN
      SELECT (e->>'sale_id')::uuid AS sid,
             sum((e->>'amount')::numeric) AS amt
        FROM jsonb_array_elements(_allocations) e
       GROUP BY 1
    LOOP
      IF v_row.amt <= 0 THEN
        RAISE EXCEPTION 'Allocation amount must be greater than zero';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM public.sales s
                      WHERE s.id = v_row.sid
                        AND s.customer_id = _customer
                        AND s.sale_type = 'customer_credit'
                        AND s.status = 'completed') THEN
        RAISE EXCEPTION 'Allocation invoice does not belong to this customer';
      END IF;
      v_avail := public.customer_sale_due(v_row.sid)
               - public.customer_sale_pending_cheque(v_row.sid);
      IF v_row.amt > v_avail THEN
        RAISE EXCEPTION 'Allocation exceeds the open due on that invoice';
      END IF;
      sale_id := v_row.sid; alloc_amount := v_row.amt;
      RETURN NEXT;
    END LOOP;
    RETURN;
  END IF;

  FOR v_row IN
    SELECT s.id AS sid,
           public.customer_sale_due(s.id)
             - public.customer_sale_pending_cheque(s.id) AS avail
      FROM public.sales s
     WHERE s.customer_id = _customer
       AND s.sale_type = 'customer_credit' AND s.status = 'completed'
     ORDER BY s.due_date NULLS LAST, s.created_at, s.id
  LOOP
    EXIT WHEN v_left <= 0;
    IF v_row.avail > 0 THEN
      sale_id := v_row.sid;
      alloc_amount := least(v_row.avail, v_left);
      v_left := v_left - alloc_amount;
      RETURN NEXT;
    END IF;
  END LOOP;
  IF v_left > 0 THEN
    RAISE EXCEPTION 'Amount exceeds the customer open due (advance is not accepted)';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.customer_due_build_allocations(
  uuid, numeric, jsonb) FROM PUBLIC, anon, authenticated;

-- Applies a collection's money effect: sales.paid + cash-book row.
CREATE OR REPLACE FUNCTION public.customer_due_apply_collection(
  _collection uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_c public.customer_collections%ROWTYPE; v_tx uuid;
BEGIN
  SELECT * INTO v_c FROM public.customer_collections
   WHERE id = _collection FOR UPDATE;
  PERFORM set_config('erp.customer_due_op', '1', true);
  UPDATE public.sales s
     SET paid = s.paid + a.amount
    FROM public.customer_collection_allocations a
   WHERE a.collection_id = _collection AND a.sale_id = s.id;
  INSERT INTO public.transactions
    (branch_id, kind, category, amount, note, ref_id, method, created_by)
  VALUES (v_c.branch_id, 'income', 'Customer due collection', v_c.amount,
          'Customer due receipt ' || v_c.receipt_no, v_c.id,
          v_c.method, v_c.collected_by)
  RETURNING id INTO v_tx;
  UPDATE public.customer_collections
     SET transaction_id = v_tx, updated_at = now()
   WHERE id = _collection;
END $$;
REVOKE ALL ON FUNCTION public.customer_due_apply_collection(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.customer_due_reverse_collection(
  _collection uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_c public.customer_collections%ROWTYPE;
BEGIN
  SELECT * INTO v_c FROM public.customer_collections
   WHERE id = _collection FOR UPDATE;
  IF v_c.transaction_id IS NULL THEN RETURN; END IF;
  PERFORM set_config('erp.customer_due_op', '1', true);
  UPDATE public.sales s
     SET paid = greatest(s.paid - a.amount, 0)
    FROM public.customer_collection_allocations a
   WHERE a.collection_id = _collection AND a.sale_id = s.id;
  DELETE FROM public.transactions WHERE id = v_c.transaction_id;
  UPDATE public.customer_collections
     SET transaction_id = NULL, updated_at = now()
   WHERE id = _collection;
END $$;
REVOKE ALL ON FUNCTION public.customer_due_reverse_collection(uuid)
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------- collect / write-off
CREATE OR REPLACE FUNCTION public.record_customer_collection(
  _customer uuid, _amount numeric, _method text,
  _reference text DEFAULT NULL, _cheque_no text DEFAULT NULL,
  _cheque_date date DEFAULT NULL, _collected_on date DEFAULT NULL,
  _note text DEFAULT NULL, _allocations jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_branch uuid; v_id uuid; v_receipt text; v_alloc jsonb;
BEGIN
  SELECT branch_id INTO v_branch FROM public.customers
   WHERE id = _customer;
  IF v_branch IS NULL THEN RAISE EXCEPTION 'Customer not found'; END IF;
  IF NOT public.customer_due_can_collect_branch(auth.uid(), v_branch) THEN
    RAISE EXCEPTION 'Only Super Admin or Dealer House Admin can collect customer due'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(_amount, 0) <= 0 THEN
    RAISE EXCEPTION 'Collection amount must be greater than zero';
  END IF;
  IF _method NOT IN ('cash','bkash','nagad','bank','cheque',
                     'rocket','card','online') THEN
    RAISE EXCEPTION 'Invalid payment method';
  END IF;
  IF _method = 'cheque'
     AND (coalesce(trim(_cheque_no), '') = '' OR _cheque_date IS NULL) THEN
    RAISE EXCEPTION 'Cheque number and cheque date are required';
  END IF;

  INSERT INTO public.customer_collections
    (customer_id, branch_id, kind, amount, method, reference,
     cheque_no, cheque_date, cheque_status, collected_by,
     collected_on, note)
  VALUES (_customer, v_branch, 'collection', _amount, _method,
          nullif(trim(coalesce(_reference, '')), ''),
          CASE WHEN _method = 'cheque' THEN trim(_cheque_no) END,
          CASE WHEN _method = 'cheque' THEN _cheque_date END,
          CASE WHEN _method = 'cheque' THEN 'pending'
               ELSE 'not_applicable' END,
          auth.uid(),
          coalesce(_collected_on,
                   (now() AT TIME ZONE 'Asia/Dhaka')::date),
          nullif(trim(coalesce(_note, '')), ''))
  RETURNING id, receipt_no INTO v_id, v_receipt;

  INSERT INTO public.customer_collection_allocations
    (collection_id, sale_id, amount)
  SELECT v_id, b.sale_id, b.alloc_amount
    FROM public.customer_due_build_allocations(
           _customer, _amount, _allocations) b;

  IF _method <> 'cheque' THEN
    PERFORM public.customer_due_apply_collection(v_id);
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'sale_id', a.sale_id, 'invoice_no', s.invoice_no,
           'amount', a.amount) ORDER BY s.due_date), '[]'::jsonb)
    INTO v_alloc
    FROM public.customer_collection_allocations a
    JOIN public.sales s ON s.id = a.sale_id
   WHERE a.collection_id = v_id;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'record_customer_collection',
    jsonb_build_object('collection', v_id, 'receipt_no', v_receipt,
      'customer', _customer, 'branch', v_branch, 'amount', _amount,
      'method', _method, 'allocations', v_alloc));
  RETURN jsonb_build_object('id', v_id, 'receipt_no', v_receipt,
    'amount', _amount, 'method', _method,
    'cheque_status', CASE WHEN _method = 'cheque' THEN 'pending'
                          ELSE 'not_applicable' END,
    'allocations', v_alloc,
    'remaining_due', public.customer_total_due(_customer));
END $$;
REVOKE ALL ON FUNCTION public.record_customer_collection(
  uuid, numeric, text, text, text, date, date, text, jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_customer_collection(
  uuid, numeric, text, text, text, date, date, text, jsonb)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.record_customer_write_off(
  _customer uuid, _amount numeric, _reason text,
  _allocations jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_branch uuid; v_id uuid; v_receipt text;
BEGIN
  IF NOT public.customer_due_is_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Only Super Admin or Dealer House Admin can write off customer due'
      USING ERRCODE = '42501';
  END IF;
  SELECT branch_id INTO v_branch FROM public.customers
   WHERE id = _customer;
  IF v_branch IS NULL THEN RAISE EXCEPTION 'Customer not found'; END IF;
  IF coalesce(_amount, 0) <= 0 THEN
    RAISE EXCEPTION 'Write-off amount must be greater than zero';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required for a write-off / discount';
  END IF;
  INSERT INTO public.customer_collections
    (customer_id, branch_id, kind, amount, method, reason,
     collected_by, note)
  VALUES (_customer, v_branch, 'write_off', _amount, NULL,
          trim(_reason), auth.uid(), trim(_reason))
  RETURNING id, receipt_no INTO v_id, v_receipt;
  INSERT INTO public.customer_collection_allocations
    (collection_id, sale_id, amount)
  SELECT v_id, b.sale_id, b.alloc_amount
    FROM public.customer_due_build_allocations(
           _customer, _amount, _allocations) b;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'record_customer_write_off',
    jsonb_build_object('collection', v_id, 'receipt_no', v_receipt,
      'customer', _customer, 'branch', v_branch, 'amount', _amount,
      'reason', trim(_reason)));
  RETURN jsonb_build_object('id', v_id, 'receipt_no', v_receipt,
    'amount', _amount,
    'remaining_due', public.customer_total_due(_customer));
END $$;
REVOKE ALL ON FUNCTION public.record_customer_write_off(
  uuid, numeric, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_customer_write_off(
  uuid, numeric, text, jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.set_customer_cheque_status(
  _collection uuid, _status text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_c public.customer_collections%ROWTYPE;
BEGIN
  SELECT * INTO v_c FROM public.customer_collections
   WHERE id = _collection FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Collection not found'; END IF;
  IF NOT public.customer_due_can_collect_branch(
           auth.uid(), v_c.branch_id) THEN
    RAISE EXCEPTION 'Only Super Admin or Dealer House Admin can update a cheque'
      USING ERRCODE = '42501';
  END IF;
  IF v_c.status <> 'active' OR v_c.cheque_status <> 'pending' THEN
    RAISE EXCEPTION 'Only a pending cheque can be cleared or bounced';
  END IF;
  IF _status = 'cleared' THEN
    UPDATE public.customer_collections
       SET cheque_status = 'cleared', updated_at = now()
     WHERE id = _collection;
    PERFORM public.customer_due_apply_collection(_collection);
  ELSIF _status = 'bounced' THEN
    UPDATE public.customer_collections
       SET cheque_status = 'bounced', status = 'void',
           updated_at = now()
     WHERE id = _collection;
  ELSE
    RAISE EXCEPTION 'Cheque status must be cleared or bounced';
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'set_customer_cheque_status',
    jsonb_build_object('collection', _collection,
      'receipt_no', v_c.receipt_no, 'customer', v_c.customer_id,
      'amount', v_c.amount, 'cheque_status', _status));
END $$;
REVOKE ALL ON FUNCTION public.set_customer_cheque_status(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_customer_cheque_status(uuid, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.void_customer_collection(
  _collection uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_c public.customer_collections%ROWTYPE;
BEGIN
  IF NOT public.customer_due_is_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Only Super Admin or Dealer House Admin can void a collection'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to void a collection';
  END IF;
  SELECT * INTO v_c FROM public.customer_collections
   WHERE id = _collection FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Collection not found'; END IF;
  IF v_c.status <> 'active' THEN
    RAISE EXCEPTION 'This collection is already void';
  END IF;
  PERFORM public.customer_due_reverse_collection(_collection);
  UPDATE public.customer_collections
     SET status = 'void', reason = trim(_reason), updated_at = now()
   WHERE id = _collection;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'void_customer_collection',
    jsonb_build_object('collection', _collection,
      'receipt_no', v_c.receipt_no, 'customer', v_c.customer_id,
      'kind', v_c.kind, 'amount', v_c.amount,
      'reason', trim(_reason)));
END $$;
REVOKE ALL ON FUNCTION public.void_customer_collection(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.void_customer_collection(uuid, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.set_customer_credit_limit(
  _customer uuid, _limit numeric)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_branch uuid;
BEGIN
  IF NOT public.customer_due_is_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Only Super Admin or Dealer House Admin can set a credit limit'
      USING ERRCODE = '42501';
  END IF;
  IF _limit IS NOT NULL AND _limit < 0 THEN
    RAISE EXCEPTION 'Credit limit cannot be negative';
  END IF;
  UPDATE public.customers SET credit_limit = _limit
   WHERE id = _customer RETURNING branch_id INTO v_branch;
  IF v_branch IS NULL THEN RAISE EXCEPTION 'Customer not found'; END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'set_customer_credit_limit',
    jsonb_build_object('customer', _customer, 'branch', v_branch,
      'credit_limit', _limit));
END $$;
REVOKE ALL ON FUNCTION public.set_customer_credit_limit(uuid, numeric)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_customer_credit_limit(uuid, numeric)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.record_customer_due_followup(
  _customer uuid, _channel text, _outcome text, _note text,
  _sale uuid DEFAULT NULL, _promised_date date DEFAULT NULL,
  _promised_amount numeric DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_branch uuid; v_id uuid;
BEGIN
  SELECT branch_id INTO v_branch FROM public.customers
   WHERE id = _customer;
  IF v_branch IS NULL THEN RAISE EXCEPTION 'Customer not found'; END IF;
  IF NOT public.customer_due_can_collect_branch(auth.uid(), v_branch) THEN
    RAISE EXCEPTION 'Only Super Admin or Dealer House Admin can record a due follow-up'
      USING ERRCODE = '42501';
  END IF;
  IF _outcome = 'promised_to_pay' AND _promised_date IS NULL THEN
    RAISE EXCEPTION 'Promised payment date is required';
  END IF;
  INSERT INTO public.customer_due_followups
    (customer_id, branch_id, sale_id, channel, outcome,
     promised_date, promised_amount, note, created_by)
  VALUES (_customer, v_branch, _sale, _channel, _outcome,
          _promised_date, _promised_amount, trim(_note), auth.uid())
  RETURNING id INTO v_id;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'record_customer_due_followup',
    jsonb_build_object('followup', v_id, 'customer', _customer,
      'branch', v_branch, 'outcome', _outcome,
      'promised_date', _promised_date,
      'promised_amount', _promised_amount));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.record_customer_due_followup(
  uuid, text, text, text, uuid, date, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_customer_due_followup(
  uuid, text, text, text, uuid, date, numeric) TO authenticated;

-- ------------------------------------------------- read models
-- POS warning + centre header for one customer. Admin-only, like
-- every other part of this feature.
CREATE OR REPLACE FUNCTION public.customer_due_summary(_customer uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_branch uuid; v_limit numeric;
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_due numeric; v_overdue numeric; v_pending numeric;
BEGIN
  SELECT branch_id, credit_limit INTO v_branch, v_limit
    FROM public.customers WHERE id = _customer;
  IF v_branch IS NULL THEN RAISE EXCEPTION 'Customer not found'; END IF;
  IF NOT public.customer_due_can_view_branch(auth.uid(), v_branch) THEN
    RAISE EXCEPTION 'Only Super Admin or Dealer House Admin can view customer due'
      USING ERRCODE = '42501';
  END IF;
  v_due := public.customer_total_due(_customer);
  SELECT coalesce(sum(public.customer_sale_due(s.id)), 0),
         coalesce(sum(public.customer_sale_pending_cheque(s.id)), 0)
    INTO v_overdue, v_pending
    FROM public.sales s
   WHERE s.customer_id = _customer
     AND s.sale_type = 'customer_credit' AND s.status = 'completed'
     AND s.due_date < v_today;
  SELECT coalesce(sum(public.customer_sale_pending_cheque(s.id)), 0)
    INTO v_pending
    FROM public.sales s
   WHERE s.customer_id = _customer
     AND s.sale_type = 'customer_credit' AND s.status = 'completed';
  RETURN jsonb_build_object('customer_id', _customer,
    'branch_id', v_branch, 'due', v_due, 'overdue', v_overdue,
    'pending_cheque', v_pending, 'credit_limit', v_limit);
END $$;
REVOKE ALL ON FUNCTION public.customer_due_summary(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.customer_due_summary(uuid)
  TO authenticated;

-- The Due Centre read model: per-customer ageing, open invoices,
-- recent collections/write-offs and follow-ups, branch-scoped.
-- _branch NULL = every branch the caller may view.
CREATE OR REPLACE FUNCTION public.customer_due_centre(_branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_result jsonb;
BEGIN
  IF NOT public.customer_due_is_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Customer Due centre is for Super Admin and Dealer House Admin only'
      USING ERRCODE = '42501';
  END IF;
  IF _branch IS NOT NULL
     AND NOT public.customer_due_can_view_branch(auth.uid(), _branch) THEN
    RAISE EXCEPTION 'Not allowed for this branch' USING ERRCODE = '42501';
  END IF;

  WITH open_inv AS (
    SELECT s.id, s.invoice_no, s.branch_id, s.customer_id,
           s.total, s.paid, s.due_date, s.created_at,
           public.customer_sale_due(s.id) AS due,
           public.customer_sale_pending_cheque(s.id) AS pending_cheque,
           coalesce((SELECT sum(a.amount)
                       FROM public.customer_collection_allocations a
                       JOIN public.customer_collections c
                         ON c.id = a.collection_id
                      WHERE a.sale_id = s.id AND c.kind = 'write_off'
                        AND c.status = 'active'), 0) AS written_off
      FROM public.sales s
     WHERE s.sale_type = 'customer_credit' AND s.status = 'completed'
       AND (_branch IS NULL OR s.branch_id = _branch)
       AND public.customer_due_can_view_branch(auth.uid(), s.branch_id)
       AND public.customer_sale_due(s.id) > 0
  ),
  kisti AS (
    SELECT p.customer_id,
           sum(greatest(i.amount - i.paid_amount, 0)) AS kisti_due
      FROM public.installments i
      JOIN public.installment_plans p ON p.id = i.plan_id
     WHERE i.cancelled = false AND i.paid_amount < i.amount
       AND (_branch IS NULL OR i.branch_id = _branch)
       AND public.customer_due_can_view_branch(auth.uid(), i.branch_id)
     GROUP BY p.customer_id
  ),
  cust AS (
    SELECT c.id AS customer_id, c.name, c.phone, c.branch_id,
           b.name AS branch_name, c.credit_limit,
           sum(o.due) AS due,
           sum(o.due) FILTER (WHERE o.due_date < v_today) AS overdue,
           sum(o.pending_cheque) AS pending_cheque,
           count(*) AS invoice_count,
           min(o.due_date) AS oldest_due_date,
           sum(o.due) FILTER (WHERE o.due_date >= v_today)
             AS not_yet_due,
           sum(o.due) FILTER (WHERE v_today - o.due_date
                                BETWEEN 1 AND 30) AS age_1_30,
           sum(o.due) FILTER (WHERE v_today - o.due_date
                                BETWEEN 31 AND 60) AS age_31_60,
           sum(o.due) FILTER (WHERE v_today - o.due_date
                                BETWEEN 61 AND 90) AS age_61_90,
           sum(o.due) FILTER (WHERE v_today - o.due_date > 90)
             AS age_over_90
      FROM open_inv o
      JOIN public.customers c ON c.id = o.customer_id
      JOIN public.branches b ON b.id = c.branch_id
     GROUP BY c.id, c.name, c.phone, c.branch_id, b.name,
              c.credit_limit
  )
  SELECT jsonb_build_object(
    'today', v_today,
    'summary', jsonb_build_object(
      'total_due', coalesce((SELECT sum(due) FROM cust), 0),
      'overdue', coalesce((SELECT sum(overdue) FROM cust), 0),
      'pending_cheque',
        coalesce((SELECT sum(pending_cheque) FROM cust), 0),
      'customers', (SELECT count(*) FROM cust),
      'invoices', (SELECT count(*) FROM open_inv),
      'collected_today', coalesce((
        SELECT sum(amount) FROM public.customer_collections
         WHERE kind = 'collection' AND status = 'active'
           AND cheque_status <> 'pending'
           AND collected_on = v_today
           AND (_branch IS NULL OR branch_id = _branch)
           AND public.customer_due_can_view_branch(
                 auth.uid(), branch_id)), 0),
      'written_off_total', coalesce((
        SELECT sum(amount) FROM public.customer_collections
         WHERE kind = 'write_off' AND status = 'active'
           AND (_branch IS NULL OR branch_id = _branch)
           AND public.customer_due_can_view_branch(
                 auth.uid(), branch_id)), 0)),
    'customers', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'customer_id', cu.customer_id, 'name', cu.name,
               'phone', cu.phone, 'branch_id', cu.branch_id,
               'branch_name', cu.branch_name,
               'credit_limit', cu.credit_limit,
               'due', cu.due, 'overdue', coalesce(cu.overdue, 0),
               'pending_cheque', coalesce(cu.pending_cheque, 0),
               'invoice_count', cu.invoice_count,
               'oldest_due_date', cu.oldest_due_date,
               'not_yet_due', coalesce(cu.not_yet_due, 0),
               'age_1_30', coalesce(cu.age_1_30, 0),
               'age_31_60', coalesce(cu.age_31_60, 0),
               'age_61_90', coalesce(cu.age_61_90, 0),
               'age_over_90', coalesce(cu.age_over_90, 0),
               'kisti_due', coalesce(k.kisti_due, 0))
             ORDER BY cu.due DESC)
        FROM cust cu
        LEFT JOIN kisti k ON k.customer_id = cu.customer_id),
      '[]'::jsonb),
    'invoices', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'sale_id', o.id, 'invoice_no', o.invoice_no,
               'customer_id', o.customer_id, 'branch_id', o.branch_id,
               'total', o.total, 'paid', o.paid, 'due', o.due,
               'written_off', o.written_off,
               'pending_cheque', o.pending_cheque,
               'due_date', o.due_date,
               'created_at', o.created_at,
               'overdue_days', greatest(v_today - o.due_date, 0))
             ORDER BY o.due_date, o.created_at)
        FROM open_inv o), '[]'::jsonb),
    'collections', coalesce((
      SELECT jsonb_agg(row_to_json(x)::jsonb
             ORDER BY x.collected_on DESC, x.created_at DESC)
        FROM (SELECT cc.id, cc.receipt_no, cc.customer_id,
                     c.name AS customer_name, c.phone AS customer_phone,
                     cc.branch_id, b.name AS branch_name,
                     cc.kind, cc.amount, cc.method, cc.reference,
                     cc.cheque_no, cc.cheque_date, cc.cheque_status,
                     cc.status, cc.reason, cc.collected_on, cc.note,
                     cc.created_at
                FROM public.customer_collections cc
                JOIN public.customers c ON c.id = cc.customer_id
                JOIN public.branches b ON b.id = cc.branch_id
               WHERE (_branch IS NULL OR cc.branch_id = _branch)
                 AND public.customer_due_can_view_branch(
                       auth.uid(), cc.branch_id)
               ORDER BY cc.collected_on DESC, cc.created_at DESC
               LIMIT 300) x), '[]'::jsonb),
    'followups', coalesce((
      SELECT jsonb_agg(row_to_json(x)::jsonb
             ORDER BY x.created_at DESC)
        FROM (SELECT f.id, f.customer_id, c.name AS customer_name,
                     f.branch_id, f.sale_id, f.channel, f.outcome,
                     f.promised_date, f.promised_amount, f.note,
                     f.created_at
                FROM public.customer_due_followups f
                JOIN public.customers c ON c.id = f.customer_id
               WHERE (_branch IS NULL OR f.branch_id = _branch)
                 AND public.customer_due_can_view_branch(
                       auth.uid(), f.branch_id)
               ORDER BY f.created_at DESC
               LIMIT 300) x), '[]'::jsonb))
  INTO v_result;
  RETURN v_result;
END $$;
REVOKE ALL ON FUNCTION public.customer_due_centre(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.customer_due_centre(uuid)
  TO authenticated;

-- customer_dues (0020/0050) now also counts customer-credit due
-- FOR ADMIN CALLERS ONLY, so the boss Customer Due register and an
-- admin's Reports/Customers views include বাকি, while a branch
-- manager sees exactly the legacy kisti dues as before (user rule:
-- branch managers must not see customer due at all). Same shape.
-- Live return type differs from 0020/0050 (a live-only simplified
-- shape), so drop-then-recreate (42P13 otherwise); clients already
-- expect the full shape below.
DROP FUNCTION IF EXISTS public.customer_dues(uuid);
CREATE FUNCTION public.customer_dues(_branch uuid)
RETURNS TABLE(
  customer_id uuid, name text, phone text, branch_id uuid,
  due_count bigint, due_amount numeric,
  overdue_count bigint, overdue_amount numeric, oldest_due_date date)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  b uuid;
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
BEGIN
  b := _branch;
  IF b IS NULL THEN
    IF public.is_hq(auth.uid()) THEN
      b := NULL;
    ELSE
      b := public.user_branch(auth.uid());
      IF b IS NULL THEN
        RAISE EXCEPTION 'No branch is assigned to your account';
      END IF;
    END IF;
  ELSIF NOT public.can_access_branch(auth.uid(), b) THEN
    RAISE EXCEPTION 'Not allowed for this branch';
  END IF;

  RETURN QUERY
  WITH dues AS (
    SELECT p.customer_id AS cid, i.branch_id AS bid,
           greatest(i.amount - i.paid_amount, 0) AS amt,
           i.due_date AS dd
      FROM public.installments i
      JOIN public.installment_plans p ON p.id = i.plan_id
     WHERE i.cancelled = false AND i.paid_amount < i.amount
       AND (b IS NULL OR i.branch_id = b)
    UNION ALL
    SELECT s.customer_id, s.branch_id,
           public.customer_sale_due(s.id), s.due_date
      FROM public.sales s
     WHERE s.sale_type = 'customer_credit' AND s.status = 'completed'
       AND s.customer_id IS NOT NULL
       AND public.customer_due_is_admin(auth.uid())
       AND public.customer_sale_due(s.id) > 0
       AND (b IS NULL OR s.branch_id = b)
  )
  SELECT c.id, c.name, c.phone, c.branch_id,
         count(*)::bigint,
         coalesce(sum(d.amt), 0)::numeric,
         count(*) FILTER (WHERE d.dd < v_today)::bigint,
         coalesce(sum(d.amt) FILTER (WHERE d.dd < v_today), 0)::numeric,
         min(d.dd)
    FROM dues d
    JOIN public.customers c ON c.id = d.cid
   GROUP BY c.id, c.name, c.phone, c.branch_id
   ORDER BY 6 DESC, 5 DESC
   LIMIT 500;
END $$;
REVOKE ALL ON FUNCTION public.customer_dues(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.customer_dues(uuid) TO authenticated;

-- ------------------------------------------------- backup classify
-- The three new tables join the 360 backup (85 tables, FK-safe
-- order: collections after transactions, allocations after sales).
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'chat_conversation_members', 'chat_call_signals'] $$;


-- Reset scopes clear the customer due tables too (0097 body +
-- three tables in every scope; behaviour otherwise unchanged).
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
    WHEN 'operational' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash']
    WHEN 'master' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'chat_conversation_members', 'chat_call_signals']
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

-- Backup export/restore helpers redefined (0089 bodies) ONLY so a
-- missing legacy live-only table is treated as empty; every other
-- behaviour, check and grant is unchanged.

-- Accounting customer receivable includes customer-credit due
-- (0097 acct_subledger_totals body, one sub-ledger line widened;
-- Accounts page / Daily Cash untouched).
CREATE OR REPLACE FUNCTION public.acct_subledger_totals(
  _from date, _to date, _branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_from date := coalesce(_from, '2000-01-01'::date);
  v_to date := coalesce(_to,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
  v jsonb;
BEGIN
  PERFORM public.acct_assert_view();
  WITH sales_period AS (
    SELECT coalesce(sum(total),0) AS revenue, count(*) AS invoices
      FROM public.sales
     WHERE status <> 'returned'
       AND (_branch IS NULL OR branch_id = _branch)
       AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
           BETWEEN v_from AND v_to
  ), cogs_period AS (
    SELECT coalesce(sum(ii.purchase_price),0) AS cogs
      FROM public.sale_items si
      JOIN public.sales s ON s.id = si.sale_id
      JOIN public.inventory_items ii ON ii.id = si.item_id
     WHERE s.status <> 'returned'
       AND (_branch IS NULL OR s.branch_id = _branch)
       AND (s.created_at AT TIME ZONE 'Asia/Dhaka')::date
           BETWEEN v_from AND v_to
  ), tx_period AS (
    SELECT kind, category, method, sum(amount) AS total
      FROM public.transactions
     WHERE (_branch IS NULL OR branch_id = _branch)
       AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
           BETWEEN v_from AND v_to
     GROUP BY kind, category, method
  ), tx_all AS (
    SELECT method,
           sum(CASE WHEN kind='income' THEN amount ELSE -amount END)
             AS net
      FROM public.transactions
     WHERE (_branch IS NULL OR branch_id = _branch)
       AND (created_at AT TIME ZONE 'Asia/Dhaka')::date <= v_to
     GROUP BY method
  ), supplier_bal AS (
    SELECT s.id,
      s.opening_payable
      + coalesce((SELECT sum(p.total - p.returned - p.paid)
                    FROM public.purchases p
                   WHERE p.supplier_id = s.id
                     AND (_branch IS NULL OR p.branch_id = _branch)),0)
      - coalesce((SELECT sum(e.amount
                        - coalesce((SELECT sum(a.amount)
                                      FROM public.supplier_entry_allocations a
                                     WHERE a.entry_id = e.id),0))
                    FROM public.supplier_account_entries e
                   WHERE e.supplier_id = s.id AND e.status = 'cleared'
                     AND (_branch IS NULL OR e.branch_id = _branch
                          OR e.branch_id IS NULL)),0)
      AS balance
      FROM public.suppliers s
     WHERE _branch IS NULL OR s.branch_id = _branch
        OR s.branch_id IS NULL
  )
  SELECT jsonb_build_object(
    'sales_revenue', (SELECT revenue FROM sales_period),
    'sales_invoices', (SELECT invoices FROM sales_period),
    'cogs', (SELECT cogs FROM cogs_period),
    'other_income', coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='income'
         AND category NOT IN ('Sales','Down payment','Installment',
                              'Retailer collection','Accessory sale')),0),
    'expenses_by_category', coalesce((SELECT jsonb_agg(
        jsonb_build_object('category', category, 'total', total)
        ORDER BY total DESC)
       FROM (SELECT category, sum(total) AS total FROM tx_period
              WHERE kind='expense'
                AND category NOT IN ('Purchase payment',
                  'Supplier advance','Sale refund','Reversal',
                  'HQ deposit','Retailer sale refund')
              GROUP BY category) e), '[]'::jsonb),
    'expenses_total', coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='expense'
         AND category NOT IN ('Purchase payment','Supplier advance',
           'Sale refund','Reversal','HQ deposit',
           'Retailer sale refund')),0),
    'cash_net', coalesce((SELECT net FROM tx_all WHERE method='cash'),0),
    'bank_net', coalesce((SELECT net FROM tx_all WHERE method='bank'),0),
    'mfs_net', coalesce((SELECT sum(net) FROM tx_all
       WHERE method IN ('bkash','nagad','rocket')),0),
    'other_method_net', coalesce((SELECT sum(net) FROM tx_all
       WHERE method IN ('card','cheque','online')),0),
    'inventory_cost', coalesce((SELECT sum(purchase_price)
       FROM public.inventory_items
      WHERE status IN ('in_stock','in_transit')
        AND (_branch IS NULL OR branch_id = _branch)),0),
    'inventory_phones', coalesce((SELECT count(*)
       FROM public.inventory_items
      WHERE status IN ('in_stock','in_transit')
        AND (_branch IS NULL OR branch_id = _branch)),0),
    'accessory_cost', coalesce((SELECT sum(qty_on_hand * avg_cost)
       FROM public.accessory_stock
      WHERE _branch IS NULL OR branch_id = _branch),0),
    'customer_receivable', coalesce((SELECT
        sum(greatest(i.amount - i.paid_amount, 0))
       FROM public.installments i
      WHERE i.cancelled = false AND i.paid_amount < i.amount
        AND (_branch IS NULL OR i.branch_id = _branch)),0)
      + coalesce((SELECT sum(public.customer_sale_due(s.id))
       FROM public.sales s
      WHERE s.sale_type = 'customer_credit' AND s.status = 'completed'
        AND (_branch IS NULL OR s.branch_id = _branch)),0),
    'partner_receivable', coalesce((SELECT sum(amount)
       FROM public.finance_cases
      WHERE status = 'pending'
        AND (_branch IS NULL OR branch_id = _branch)),0),
    'retailer_receivable', coalesce((SELECT sum(debit - credit)
       FROM public.retailer_ledger
      WHERE _branch IS NULL OR branch_id = _branch
         OR branch_id IS NULL),0),
    'supplier_payable', coalesce((SELECT sum(greatest(balance,0))
       FROM supplier_bal),0),
    'supplier_advance', coalesce((SELECT sum(greatest(-balance,0))
       FROM supplier_bal),0),
    'purchases_period', coalesce((SELECT sum(total - returned)
       FROM public.purchases
      WHERE (_branch IS NULL OR branch_id = _branch)
        AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
            BETWEEN v_from AND v_to),0),
    'cash_in_period', coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='income'),0),
    'cash_out_period', coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='expense'),0)
  ) INTO v;
  RETURN v;
END $$;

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
    RAISE EXCEPTION '0101 NOT APPLIED: unclassified public tables: %',
      v_unclassified;
  END IF;
  IF array_length(public.backup_v2_tables(), 1) <> 85 THEN
    RAISE EXCEPTION '0101 NOT APPLIED: backup allowlist is not 85 tables';
  END IF;
  IF has_table_privilege('authenticated',
       'public.customer_collections', 'INSERT')
     OR has_table_privilege('authenticated',
       'public.customer_collection_allocations', 'INSERT')
     OR has_table_privilege('authenticated',
       'public.customer_due_followups', 'INSERT') THEN
    RAISE EXCEPTION '0101 NOT APPLIED: direct writes to customer due tables must stay revoked';
  END IF;
END $$;
