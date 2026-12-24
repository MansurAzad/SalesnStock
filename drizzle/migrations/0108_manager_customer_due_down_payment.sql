-- 0108 — Brand-shop managers give + collect customer due (বাকি),
-- including due on the DOWN PAYMENT of a partner-financed
-- (installment) sale. User rule 2026-12-24 evening, superseding the
-- same-day admin-only rule (0101/0104): branch managers now see and
-- work customer due for THEIR OWN BRANCH ONLY.
--
-- Scope (enforced server-side in every RPC + RLS below):
--   * Super Admin / Dealer House Admin: every branch, full control
--     (unchanged), including credit-limit override, write-off, void
--     and setting credit limits.
--   * Branch manager: own branch only (profiles.branch_id) — give
--     cash due at POS, give down-payment due on partner-financed
--     sales, collect due (cash/bKash/Nagad/bank/cheque/...), clear
--     or bounce cheques, record follow-ups, view the Due Centre /
--     ageing / statement for the own branch. A manager can NOT
--     override a credit limit or overdue block, write off, void a
--     collection, set a credit limit, or return/delete a due sale.
--   * Every other role (sales, accountant, auditor, owner,
--     dealer_manager, sr): unchanged — no due giving/collecting;
--     owner/auditor/accountant keep their read-only due visibility
--     in customer_dues / sale_due_badges exactly as before.
--
-- Money model for partner-financed sales (unchanged partner rule):
--   base down payment = paid now + down-payment discount + due
--   partner receivable = subtotal - base down payment (unchanged)
--   sale total = subtotal - discount (due is a receivable, never a
--   discount), sales.paid starts at paid now and rises as the due
--   is collected, so paid + due + partner receivable = total.
-- The due itself is a customer_due_obligations row linked to the
-- sale/customer/branch; collections allocate against it through the
-- existing customer_collections engine (FIFO, cheque pending does
-- not reduce due until cleared, collection capped at open due,
-- income transaction in the sale's branch — Daily Cash / cash book
-- and accounting receivable count it exactly once).
--
-- Additive only. Accounts / Daily Cash page file untouched.
-- Direct-write RLS hole closed for the due-adjacent tables: the
-- legacy permissive *_auth_all (true) policies on sales,
-- sale_items, transactions and customers let ANY authenticated
-- user read/write every branch directly through the API, defeating
-- the scoped read policies. They are dropped here and replaced
-- with the scoped policies the app already assumes (all sale /
-- cash-book writes go through SECURITY DEFINER RPCs; customers
-- keep branch-scoped direct insert/update/delete for POS).

-- ------------------------------------------------------------ schema
CREATE TABLE IF NOT EXISTS public.customer_due_obligations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id uuid NOT NULL UNIQUE
    REFERENCES public.sales(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL
    REFERENCES public.customers(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  kind text NOT NULL DEFAULT 'down_payment'
    CHECK (kind IN ('down_payment')),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  base_down_payment numeric(14,2) NOT NULL
    CHECK (base_down_payment > 0),
  discount_amount numeric(14,2) NOT NULL DEFAULT 0
    CHECK (discount_amount >= 0),
  paid_now_amount numeric(14,2) NOT NULL DEFAULT 0
    CHECK (paid_now_amount >= 0),
  due_date date NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (round(paid_now_amount + discount_amount + amount, 2)
         = round(base_down_payment, 2))
);
CREATE INDEX IF NOT EXISTS idx_customer_due_obligations_customer
  ON public.customer_due_obligations (customer_id, due_date);
CREATE INDEX IF NOT EXISTS idx_customer_due_obligations_branch
  ON public.customer_due_obligations (branch_id, due_date);

-- ------------------------------------------------------------ helpers
-- A branch manager of exactly this branch (profiles.branch_id).
-- Deliberately NOT can_access_branch: a dealer-house manager can
-- access every branch for stock/sales, but due stays own-branch.
CREATE OR REPLACE FUNCTION public.customer_due_is_branch_manager(
  _uid uuid, _branch uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND _branch IS NOT NULL
     AND public.user_branch(_uid) = _branch
     AND public.customer_due_has_role(_uid, ARRAY['branch_manager'])
$$;
REVOKE ALL ON FUNCTION public.customer_due_is_branch_manager(uuid, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.customer_due_is_branch_manager(uuid, uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.customer_due_can_view_branch(
  _uid uuid, _branch uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT (public.customer_due_is_admin(_uid)
          AND public.can_access_branch(_uid, _branch))
      OR public.customer_due_is_branch_manager(_uid, _branch)
$$;
REVOKE ALL ON FUNCTION public.customer_due_can_view_branch(uuid, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.customer_due_can_view_branch(uuid, uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.customer_due_can_collect_branch(
  _uid uuid, _branch uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT public.customer_due_can_view_branch(_uid, _branch)
$$;
REVOKE ALL ON FUNCTION public.customer_due_can_collect_branch(uuid, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.customer_due_can_collect_branch(uuid, uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.customer_due_can_give_branch(
  _uid uuid, _branch uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT public.customer_due_can_view_branch(_uid, _branch)
$$;
REVOKE ALL ON FUNCTION public.customer_due_can_give_branch(uuid, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.customer_due_can_give_branch(uuid, uuid)
  TO authenticated;

-- ------------------------------------------------------------ RLS
ALTER TABLE public.customer_due_obligations
  ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.customer_due_obligations
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.customer_due_obligations TO authenticated;
GRANT ALL ON public.customer_due_obligations TO service_role;
DROP POLICY IF EXISTS "read customer due obligations by due role"
  ON public.customer_due_obligations;
CREATE POLICY "read customer due obligations by due role"
  ON public.customer_due_obligations FOR SELECT TO authenticated
  USING (public.customer_due_can_view_branch(
           (SELECT auth.uid()), branch_id));

-- Close the legacy permissive *_auth_all (true) policies on the
-- due-adjacent tables and keep only the scoped policies.
DROP POLICY IF EXISTS "sales_auth_all" ON public.sales;
DROP POLICY IF EXISTS "read sales" ON public.sales;
CREATE POLICY "read sales" ON public.sales
  FOR SELECT TO authenticated
  USING ((public.can_access_branch(auth.uid(), branch_id)
          OR sr_user_id = auth.uid())
         AND (sale_type <> 'customer_credit'
              OR public.customer_due_can_view_branch(
                   auth.uid(), branch_id)));
DROP POLICY IF EXISTS "sale_items_auth_all" ON public.sale_items;
DROP POLICY IF EXISTS "read sale items" ON public.sale_items;
CREATE POLICY "read sale items" ON public.sale_items
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.sales s
                  WHERE s.id = sale_items.sale_id
                    AND (public.can_access_branch(auth.uid(),
                                                  s.branch_id)
                         OR s.sr_user_id = auth.uid())
                    AND (s.sale_type <> 'customer_credit'
                         OR public.customer_due_can_view_branch(
                              auth.uid(), s.branch_id))));
DROP POLICY IF EXISTS "transactions_auth_all" ON public.transactions;
DROP POLICY IF EXISTS "read tx" ON public.transactions;
CREATE POLICY "read tx" ON public.transactions
  FOR SELECT TO authenticated
  USING (public.can_access_branch(auth.uid(), branch_id)
         AND (category <> 'Customer due collection'
              OR public.customer_due_can_view_branch(
                   auth.uid(), branch_id)));
DROP POLICY IF EXISTS "customers_auth_all" ON public.customers;
DROP POLICY IF EXISTS "read customers by branch" ON public.customers;
CREATE POLICY "read customers by branch" ON public.customers
  FOR SELECT TO authenticated
  USING (public.can_access_branch(auth.uid(), branch_id));
DROP POLICY IF EXISTS "write customers by branch" ON public.customers;
CREATE POLICY "write customers by branch" ON public.customers
  FOR INSERT TO authenticated
  WITH CHECK (public.can_operate_branch(auth.uid(), branch_id));
DROP POLICY IF EXISTS "update customers by branch" ON public.customers;
CREATE POLICY "update customers by branch" ON public.customers
  FOR UPDATE TO authenticated
  USING (public.can_operate_branch(auth.uid(), branch_id))
  WITH CHECK (public.can_operate_branch(auth.uid(), branch_id));
DROP POLICY IF EXISTS "delete customers by branch" ON public.customers;
CREATE POLICY "delete customers by branch" ON public.customers
  FOR DELETE TO authenticated
  USING (public.can_operate_branch(auth.uid(), branch_id));

-- ------------------------------------------------- due arithmetic
-- Open due on one sale: customer_credit = total - paid - write-offs
-- (0101); partner-financed with a down-payment obligation =
-- obligation - applied collections - write-offs. Returned = 0.
CREATE OR REPLACE FUNCTION public.customer_sale_due(_sale uuid)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT CASE
    WHEN s.status <> 'completed' THEN 0
    WHEN s.sale_type = 'customer_credit' THEN greatest(
      s.total - s.paid - coalesce((
        SELECT sum(a.amount)
          FROM public.customer_collection_allocations a
          JOIN public.customer_collections c
            ON c.id = a.collection_id
         WHERE a.sale_id = s.id AND c.kind = 'write_off'
           AND c.status = 'active'), 0), 0)
    WHEN o.id IS NOT NULL THEN greatest(
      o.amount - coalesce((
        SELECT sum(a.amount)
          FROM public.customer_collection_allocations a
          JOIN public.customer_collections c
            ON c.id = a.collection_id
         WHERE a.sale_id = s.id AND c.status = 'active'
           AND (c.kind = 'write_off'
                OR (c.kind = 'collection'
                    AND c.cheque_status NOT IN
                        ('pending', 'bounced', 'void')))), 0), 0)
    ELSE 0 END
    FROM public.sales s
    LEFT JOIN public.customer_due_obligations o ON o.sale_id = s.id
   WHERE s.id = _sale
$$;
REVOKE ALL ON FUNCTION public.customer_sale_due(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.customer_total_due(_customer uuid)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT coalesce(sum(public.customer_sale_due(s.id)), 0)
    FROM public.sales s
   WHERE s.customer_id = _customer AND s.status = 'completed'
     AND (s.sale_type = 'customer_credit'
          OR EXISTS (SELECT 1
                       FROM public.customer_due_obligations o
                      WHERE o.sale_id = s.id))
$$;
REVOKE ALL ON FUNCTION public.customer_total_due(uuid)
  FROM PUBLIC, anon, authenticated;

-- Due date of a due-bearing sale (obligation date wins).
CREATE OR REPLACE FUNCTION public.customer_sale_due_date(_sale uuid)
RETURNS date LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT coalesce(o.due_date, s.due_date)
    FROM public.sales s
    LEFT JOIN public.customer_due_obligations o ON o.sale_id = s.id
   WHERE s.id = _sale
$$;
REVOKE ALL ON FUNCTION public.customer_sale_due_date(uuid)
  FROM PUBLIC, anon, authenticated;

-- Allocation engine: FIFO across BOTH due kinds (oldest due date
-- first), availability = open due - pending-cheque reservation.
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
                        AND s.status = 'completed'
                        AND (s.sale_type = 'customer_credit'
                             OR EXISTS (
                               SELECT 1
                                 FROM public.customer_due_obligations o
                                WHERE o.sale_id = s.id))) THEN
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
     WHERE s.customer_id = _customer AND s.status = 'completed'
       AND (s.sale_type = 'customer_credit'
            OR EXISTS (SELECT 1
                         FROM public.customer_due_obligations o
                        WHERE o.sale_id = s.id))
     ORDER BY public.customer_sale_due_date(s.id) NULLS LAST,
              s.created_at, s.id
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

-- ------------------------------------------------- guards
-- Return/delete of ANY due-bearing sale (cash due or down-payment
-- due) is admin-only, and blocked while active collections /
-- write-offs exist (void them first, admin, in the Due Centre).
-- With no collections an admin return zeroes the due
-- (customer_sale_due reads status); reversing the return revives it.
CREATE OR REPLACE FUNCTION public.guard_customer_credit_sale()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_due_bearing boolean;
BEGIN
  IF auth.uid() IS NULL
     OR coalesce(current_setting('erp.customer_due_op', true), '') = '1'
  THEN
    RETURN coalesce(NEW, OLD);
  END IF;
  v_due_bearing := OLD.sale_type = 'customer_credit'
    OR EXISTS (SELECT 1 FROM public.customer_due_obligations o
                WHERE o.sale_id = OLD.id);
  IF NOT v_due_bearing THEN
    RETURN coalesce(NEW, OLD);
  END IF;
  IF TG_OP = 'DELETE'
     OR (OLD.status = 'completed' AND NEW.status = 'returned') THEN
    IF NOT public.customer_due_is_admin(auth.uid()) THEN
      RAISE EXCEPTION 'Only Super Admin or Dealer House Admin can return or delete a customer due (বাকি) sale'
        USING ERRCODE = '42501';
    END IF;
    IF EXISTS (SELECT 1
                 FROM public.customer_collection_allocations a
                 JOIN public.customer_collections c
                   ON c.id = a.collection_id
                WHERE a.sale_id = OLD.id AND c.status = 'active') THEN
      RAISE EXCEPTION 'This due sale has collections/write-offs — void them in the Customer Due centre first (Super Admin / Dealer House Admin)'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN coalesce(NEW, OLD);
END $$;
REVOKE ALL ON FUNCTION public.guard_customer_credit_sale()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_guard_customer_credit_sale ON public.sales;
CREATE TRIGGER trg_guard_customer_credit_sale
  BEFORE DELETE OR UPDATE OF status ON public.sales
  FOR EACH ROW EXECUTE FUNCTION public.guard_customer_credit_sale();

-- Partner-sale edit must not desync a down-payment obligation
-- (rename-once wrapper, same pattern as 0104 retailer credit).
DO $$
BEGIN
  IF to_regprocedure(
       'public.update_partner_financed_sale_0108_inner(uuid,numeric,numeric,uuid,text,text,text)')
     IS NULL THEN
    ALTER FUNCTION public.update_partner_financed_sale(
      uuid, numeric, numeric, uuid, text, text, text)
      RENAME TO update_partner_financed_sale_0108_inner;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.update_partner_financed_sale_0108_inner(
  uuid, numeric, numeric, uuid, text, text, text)
  FROM PUBLIC, anon, authenticated;
CREATE OR REPLACE FUNCTION public.update_partner_financed_sale(
  _sale uuid, _down_payment numeric, _down_payment_discount numeric,
  _partner uuid, _payer_name text DEFAULT NULL,
  _ref text DEFAULT NULL, _discount_reason text DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.customer_due_obligations o
              WHERE o.sale_id = _sale) THEN
    RAISE EXCEPTION 'This sale has down-payment due (বাকি) — it cannot be edited here; collect/void the due in the Customer Due centre first';
  END IF;
  RETURN public.update_partner_financed_sale_0108_inner(
    _sale, _down_payment, _down_payment_discount, _partner,
    _payer_name, _ref, _discount_reason);
END $$;
REVOKE ALL ON FUNCTION public.update_partner_financed_sale(
  uuid, numeric, numeric, uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_partner_financed_sale(
  uuid, numeric, numeric, uuid, text, text, text) TO authenticated;

-- ------------------------------------------------- give cash due
-- Manager (own branch) or admin (any branch). Override of the
-- credit limit / overdue block stays admin-only.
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
  IF NOT public.customer_due_can_give_branch(auth.uid(), _branch) THEN
    RAISE EXCEPTION 'Only Super Admin, Dealer House Admin or the branch manager of this branch can give customer due'
      USING ERRCODE = '42501';
  END IF;
  IF _customer IS NULL THEN
    RAISE EXCEPTION 'Customer is required for a due (বাকি) sale';
  END IF;
  SELECT credit_limit INTO v_limit FROM public.customers
   WHERE id = _customer AND branch_id = _branch FOR UPDATE;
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
   WHERE s.customer_id = _customer AND s.status = 'completed'
     AND (s.sale_type = 'customer_credit'
          OR EXISTS (SELECT 1
                       FROM public.customer_due_obligations o
                      WHERE o.sale_id = s.id))
     AND public.customer_sale_due_date(s.id) < v_today;
  v_needs_override :=
    (v_limit IS NOT NULL AND v_existing + v_due > v_limit)
    OR v_overdue > 0;
  IF v_needs_override THEN
    IF NOT public.customer_due_is_admin(auth.uid()) THEN
      RAISE EXCEPTION 'Credit limit exceeded or old due is overdue — only Super Admin or Dealer House Admin can approve this due sale'
        USING ERRCODE = '42501';
    END IF;
    IF coalesce(trim(_override_reason), '') = '' THEN
      RAISE EXCEPTION 'Credit limit exceeded or old due is overdue — an override reason is required';
    END IF;
  END IF;

  PERFORM set_config('erp.customer_credit_create', '1', true);
  v_sale := public.create_sale(_branch, _customer, _items,
              coalesce(_discount, 0), coalesce(_paid_now, 0),
              coalesce(_method, 'cash'), 'customer_credit', NULL,
              _discount_reason);
  PERFORM set_config('erp.customer_credit_create', '', true);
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

-- --------------------------------------- give down-payment due
-- Partner-financed sale where part of the down payment is due:
-- base down payment = paid now + discount + due. Reuses
-- create_partner_financed_sale (stock, discount approval, partner
-- receivable = subtotal - base down payment, finance case), then
-- moves the due part out of paid / the down-payment cash-book row
-- into an obligation, atomically in this transaction.
CREATE OR REPLACE FUNCTION public.create_partner_financed_sale_with_due(
  _branch uuid, _customer uuid, _items jsonb,
  _down_payment numeric, _down_payment_discount numeric,
  _paid_now numeric, _due_amount numeric, _due_date date,
  _method text, _partner uuid,
  _payer_name text DEFAULT NULL, _ref text DEFAULT NULL,
  _discount_reason text DEFAULT NULL,
  _override_reason text DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_sale uuid; v_limit numeric;
  v_existing numeric; v_overdue numeric;
  v_needs_override boolean;
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
BEGIN
  IF NOT public.customer_due_can_give_branch(auth.uid(), _branch) THEN
    RAISE EXCEPTION 'Only Super Admin, Dealer House Admin or the branch manager of this branch can give down-payment due'
      USING ERRCODE = '42501';
  END IF;
  IF _customer IS NULL THEN
    RAISE EXCEPTION 'Customer is required for a due (বাকি) sale';
  END IF;
  IF coalesce(_due_amount, 0) <= 0 THEN
    RAISE EXCEPTION 'Due amount must be greater than zero — use the normal partner-financed sale when there is no due';
  END IF;
  IF coalesce(_paid_now, -1) < 0
     OR coalesce(_down_payment_discount, -1) < 0
     OR coalesce(_down_payment, 0) <= 0 THEN
    RAISE EXCEPTION 'Down payment amounts cannot be negative';
  END IF;
  IF round(_paid_now + _down_payment_discount + _due_amount, 2)
       <> round(_down_payment, 2) THEN
    RAISE EXCEPTION 'Paid now (%) + discount (%) + due (%) must equal the down payment (%)',
      _paid_now, _down_payment_discount, _due_amount, _down_payment;
  END IF;
  IF _due_date IS NULL OR _due_date < v_today THEN
    RAISE EXCEPTION 'Due date must be today or later';
  END IF;
  SELECT credit_limit INTO v_limit FROM public.customers
   WHERE id = _customer AND branch_id = _branch FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Customer does not belong to this branch';
  END IF;

  v_existing := public.customer_total_due(_customer);
  SELECT coalesce(sum(public.customer_sale_due(s.id)), 0) INTO v_overdue
    FROM public.sales s
   WHERE s.customer_id = _customer AND s.status = 'completed'
     AND (s.sale_type = 'customer_credit'
          OR EXISTS (SELECT 1
                       FROM public.customer_due_obligations o
                      WHERE o.sale_id = s.id))
     AND public.customer_sale_due_date(s.id) < v_today;
  v_needs_override :=
    (v_limit IS NOT NULL AND v_existing + _due_amount > v_limit)
    OR v_overdue > 0;
  IF v_needs_override THEN
    IF NOT public.customer_due_is_admin(auth.uid()) THEN
      RAISE EXCEPTION 'Credit limit exceeded or old due is overdue — only Super Admin or Dealer House Admin can approve this due sale'
        USING ERRCODE = '42501';
    END IF;
    IF coalesce(trim(_override_reason), '') = '' THEN
      RAISE EXCEPTION 'Credit limit exceeded or old due is overdue — an override reason is required';
    END IF;
  END IF;

  v_sale := public.create_partner_financed_sale(
    _branch, _customer, _items, _down_payment,
    _down_payment_discount, _method, _partner, _payer_name, _ref,
    _discount_reason);

  PERFORM set_config('erp.customer_due_op', '1', true);
  UPDATE public.sales
     SET paid = _paid_now,
         due_date = _due_date,
         credit_approved_by = CASE WHEN v_needs_override
                                   THEN auth.uid() END,
         credit_override_reason = CASE WHEN v_needs_override
                                   THEN trim(_override_reason) END
   WHERE id = v_sale;
  -- The down-payment cash-book row now holds only money actually
  -- received; the due part is a receivable, not cash.
  IF _paid_now > 0 THEN
    UPDATE public.transactions
       SET amount = _paid_now
     WHERE ref_id = v_sale AND kind = 'income'
       AND category = 'Down payment';
  ELSE
    DELETE FROM public.transactions
     WHERE ref_id = v_sale AND kind = 'income'
       AND category = 'Down payment';
  END IF;
  INSERT INTO public.customer_due_obligations
    (sale_id, customer_id, branch_id, kind, amount,
     base_down_payment, discount_amount, paid_now_amount,
     due_date, created_by)
  VALUES (v_sale, _customer, _branch, 'down_payment', _due_amount,
          _down_payment, _down_payment_discount, _paid_now,
          _due_date, auth.uid());
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'create_partner_financed_sale_with_due',
    jsonb_build_object('sale', v_sale, 'customer', _customer,
      'branch', _branch, 'partner', _partner,
      'base_down_payment', _down_payment,
      'down_payment_discount', _down_payment_discount,
      'paid_now', _paid_now, 'due', _due_amount,
      'due_date', _due_date, 'existing_due', v_existing,
      'overdue_due', v_overdue, 'credit_limit', v_limit,
      'override_reason', nullif(trim(coalesce(_override_reason, '')), '')));
  RETURN v_sale;
END $$;
REVOKE ALL ON FUNCTION public.create_partner_financed_sale_with_due(
  uuid, uuid, jsonb, numeric, numeric, numeric, numeric, date,
  text, uuid, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_partner_financed_sale_with_due(
  uuid, uuid, jsonb, numeric, numeric, numeric, numeric, date,
  text, uuid, text, text, text, text) TO authenticated;

-- ------------------------------------------------- collect / cheque
-- Same bodies as 0104; can_collect now admits the own-branch
-- manager. Write-off / void / credit limit stay admin-only (0104
-- bodies unchanged).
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
   WHERE id = _customer FOR UPDATE;
  IF v_branch IS NULL THEN RAISE EXCEPTION 'Customer not found'; END IF;
  IF NOT public.customer_due_can_collect_branch(auth.uid(), v_branch) THEN
    RAISE EXCEPTION 'Only Super Admin, Dealer House Admin or the branch manager of this branch can collect customer due'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(_amount, 0) <= 0 THEN
    RAISE EXCEPTION 'Collection amount must be greater than zero';
  END IF;
  IF _method NOT IN ('cash','bkash','nagad','bank','cheque',
                     'rocket','card','online') THEN
    RAISE EXCEPTION 'Invalid payment method';
  END IF;
  IF _collected_on IS NOT NULL
     AND _collected_on > (now() AT TIME ZONE 'Asia/Dhaka')::date THEN
    RAISE EXCEPTION 'Collection date cannot be in the future';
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
    RAISE EXCEPTION 'Only Super Admin, Dealer House Admin or the branch manager of this branch can update a cheque'
      USING ERRCODE = '42501';
  END IF;
  IF v_c.status <> 'active' OR v_c.cheque_status <> 'pending' THEN
    RAISE EXCEPTION 'Only a pending cheque can be cleared or bounced';
  END IF;
  PERFORM 1 FROM public.customers
   WHERE id = v_c.customer_id FOR UPDATE;
  IF _status = 'cleared' THEN
    UPDATE public.customer_collections
       SET cheque_status = 'cleared',
           cleared_on = (now() AT TIME ZONE 'Asia/Dhaka')::date,
           updated_at = now()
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
    RAISE EXCEPTION 'Only Super Admin, Dealer House Admin or the branch manager of this branch can record a due follow-up'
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
    RAISE EXCEPTION 'Only Super Admin, Dealer House Admin or the branch manager of this branch can view customer due'
      USING ERRCODE = '42501';
  END IF;
  v_due := public.customer_total_due(_customer);
  SELECT coalesce(sum(public.customer_sale_due(s.id)), 0)
    INTO v_overdue
    FROM public.sales s
   WHERE s.customer_id = _customer AND s.status = 'completed'
     AND (s.sale_type = 'customer_credit'
          OR EXISTS (SELECT 1
                       FROM public.customer_due_obligations o
                      WHERE o.sale_id = s.id))
     AND public.customer_sale_due_date(s.id) < v_today;
  SELECT coalesce(sum(public.customer_sale_pending_cheque(s.id)), 0)
    INTO v_pending
    FROM public.sales s
   WHERE s.customer_id = _customer AND s.status = 'completed'
     AND (s.sale_type = 'customer_credit'
          OR EXISTS (SELECT 1
                       FROM public.customer_due_obligations o
                      WHERE o.sale_id = s.id));
  RETURN jsonb_build_object('customer_id', _customer,
    'branch_id', v_branch, 'due', v_due, 'overdue', v_overdue,
    'pending_cheque', v_pending, 'credit_limit', v_limit);
END $$;
REVOKE ALL ON FUNCTION public.customer_due_summary(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.customer_due_summary(uuid)
  TO authenticated;

-- Due Centre: admin any/all branches; manager forced to own branch
-- (NULL branch resolves to the manager's branch, never all).
CREATE OR REPLACE FUNCTION public.customer_due_centre(_branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_branch uuid := _branch;
  v_result jsonb;
BEGIN
  IF public.customer_due_is_admin(auth.uid()) THEN
    IF v_branch IS NOT NULL
       AND NOT public.customer_due_can_view_branch(
             auth.uid(), v_branch) THEN
      RAISE EXCEPTION 'Not allowed for this branch'
        USING ERRCODE = '42501';
    END IF;
  ELSIF public.customer_due_has_role(
          auth.uid(), ARRAY['branch_manager']) THEN
    IF v_branch IS NULL THEN
      v_branch := public.user_branch(auth.uid());
    END IF;
    IF v_branch IS NULL
       OR NOT public.customer_due_is_branch_manager(
            auth.uid(), v_branch) THEN
      RAISE EXCEPTION 'Branch managers can view customer due for their own branch only'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    RAISE EXCEPTION 'Customer Due centre is for Super Admin, Dealer House Admin and branch managers (own branch) only'
      USING ERRCODE = '42501';
  END IF;

  WITH open_inv AS (
    SELECT s.id, s.invoice_no, s.branch_id, s.customer_id,
           s.sale_type, s.total, s.paid, s.created_at,
           CASE WHEN o.id IS NOT NULL THEN 'down_payment'
                ELSE 'cash_due' END AS due_kind,
           CASE WHEN o.id IS NOT NULL THEN o.amount
                ELSE s.total END AS due_base,
           public.customer_sale_due_date(s.id) AS due_date,
           public.customer_sale_due(s.id) AS due,
           public.customer_sale_pending_cheque(s.id) AS pending_cheque,
           coalesce((SELECT sum(a.amount)
                       FROM public.customer_collection_allocations a
                       JOIN public.customer_collections c
                         ON c.id = a.collection_id
                      WHERE a.sale_id = s.id AND c.kind = 'write_off'
                        AND c.status = 'active'), 0) AS written_off
      FROM public.sales s
      LEFT JOIN public.customer_due_obligations o ON o.sale_id = s.id
     WHERE s.status = 'completed'
       AND (s.sale_type = 'customer_credit' OR o.id IS NOT NULL)
       AND (v_branch IS NULL OR s.branch_id = v_branch)
       AND public.customer_due_can_view_branch(auth.uid(), s.branch_id)
       AND public.customer_sale_due(s.id) > 0
  ),
  kisti AS (
    SELECT p.customer_id,
           sum(greatest(i.amount - i.paid_amount, 0)) AS kisti_due
      FROM public.installments i
      JOIN public.installment_plans p ON p.id = i.plan_id
     WHERE i.cancelled = false AND i.paid_amount < i.amount
       AND (v_branch IS NULL OR i.branch_id = v_branch)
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
    'branch_id', v_branch,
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
           AND cheque_status NOT IN ('pending','bounced','void')
           AND coalesce(cleared_on, collected_on) = v_today
           AND (v_branch IS NULL OR branch_id = v_branch)
           AND public.customer_due_can_view_branch(
                 auth.uid(), branch_id)), 0),
      'written_off_total', coalesce((
        SELECT sum(amount) FROM public.customer_collections
         WHERE kind = 'write_off' AND status = 'active'
           AND (v_branch IS NULL OR branch_id = v_branch)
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
               'sale_type', o.sale_type, 'due_kind', o.due_kind,
               'due_base', o.due_base,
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
                     cc.status, cc.reason, cc.collected_on, cc.cleared_on, cc.note,
                     cc.created_at
                FROM public.customer_collections cc
                JOIN public.customers c ON c.id = cc.customer_id
                JOIN public.branches b ON b.id = cc.branch_id
               WHERE (v_branch IS NULL OR cc.branch_id = v_branch)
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
               WHERE (v_branch IS NULL OR f.branch_id = v_branch)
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

-- customer_dues: বাকি portion for admin/owner/auditor/accountant
-- (as 0104) plus the branch manager for the OWN branch only.
DROP FUNCTION IF EXISTS public.customer_dues(uuid);
CREATE FUNCTION public.customer_dues(_branch uuid)
RETURNS TABLE(
  customer_id uuid, name text, phone text, branch_id uuid,
  due_count bigint, due_amount numeric,
  overdue_count bigint, overdue_amount numeric, oldest_due_date date,
  credit_amount numeric, truncated boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  b uuid;
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_see_credit boolean := public.customer_due_has_role(
    auth.uid(), ARRAY['super_admin','dealer_admin','owner',
                      'auditor','accountant']);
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
           i.due_date AS dd, 0::numeric AS credit_amt
      FROM public.installments i
      JOIN public.installment_plans p ON p.id = i.plan_id
     WHERE i.cancelled = false AND i.paid_amount < i.amount
       AND (b IS NULL OR i.branch_id = b)
    UNION ALL
    SELECT s.customer_id, s.branch_id,
           public.customer_sale_due(s.id),
           public.customer_sale_due_date(s.id),
           public.customer_sale_due(s.id)
      FROM public.sales s
     WHERE s.status = 'completed'
       AND s.customer_id IS NOT NULL
       AND (s.sale_type = 'customer_credit'
            OR EXISTS (SELECT 1
                         FROM public.customer_due_obligations o
                        WHERE o.sale_id = s.id))
       AND (v_see_credit
            OR public.customer_due_is_branch_manager(
                 auth.uid(), s.branch_id))
       AND public.customer_sale_due(s.id) > 0
       AND (b IS NULL OR s.branch_id = b)
  ), grouped AS (
    SELECT c.id, c.name, c.phone, c.branch_id,
           count(*)::bigint AS due_count,
           coalesce(sum(d.amt), 0)::numeric AS due_amount,
           count(*) FILTER (WHERE d.dd < v_today)::bigint
             AS overdue_count,
           coalesce(sum(d.amt) FILTER (WHERE d.dd < v_today), 0)::numeric
             AS overdue_amount,
           min(d.dd) AS oldest_due_date,
           coalesce(sum(d.credit_amt), 0)::numeric AS credit_amount
      FROM dues d
      JOIN public.customers c ON c.id = d.cid
     GROUP BY c.id, c.name, c.phone, c.branch_id
     ORDER BY 6 DESC, 5 DESC
     LIMIT 501
  )
  SELECT g.id, g.name, g.phone, g.branch_id, g.due_count,
         g.due_amount, g.overdue_count, g.overdue_amount,
         g.oldest_due_date, g.credit_amount,
         (count(*) OVER () > 500)::boolean
    FROM grouped g
   ORDER BY g.due_amount DESC, g.due_count DESC
   LIMIT 500;
END $$;
REVOKE ALL ON FUNCTION public.customer_dues(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.customer_dues(uuid) TO authenticated;

-- Nightly dues (service role): combined v2 and the manager branch
-- file both include বাকি of both kinds for that branch (manager
-- now works own-branch due, 0108).
CREATE OR REPLACE FUNCTION public.nightly_customer_dues_v2(
  _branch uuid)
RETURNS TABLE(
  customer_id uuid, name text, phone text, branch_id uuid,
  due_count bigint, due_amount numeric,
  overdue_count bigint, overdue_amount numeric, oldest_due_date date,
  credit_amount numeric)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH dues AS (
    SELECT p.customer_id AS cid, i.branch_id AS bid,
           greatest(i.amount - i.paid_amount, 0) AS amt,
           i.due_date AS dd, 0::numeric AS credit_amt
      FROM public.installments i
      JOIN public.installment_plans p ON p.id = i.plan_id
     WHERE i.cancelled = false AND i.paid_amount < i.amount
       AND i.branch_id = _branch
    UNION ALL
    SELECT s.customer_id, s.branch_id,
           public.customer_sale_due(s.id),
           public.customer_sale_due_date(s.id),
           public.customer_sale_due(s.id)
      FROM public.sales s
     WHERE s.status = 'completed'
       AND s.customer_id IS NOT NULL
       AND (s.sale_type = 'customer_credit'
            OR EXISTS (SELECT 1
                         FROM public.customer_due_obligations o
                        WHERE o.sale_id = s.id))
       AND public.customer_sale_due(s.id) > 0
       AND s.branch_id = _branch
  )
  SELECT c.id, c.name, c.phone, c.branch_id,
         count(*)::bigint,
         coalesce(sum(d.amt), 0)::numeric,
         count(*) FILTER (
           WHERE d.dd < (now() AT TIME ZONE 'Asia/Dhaka')::date)::bigint,
         coalesce(sum(d.amt) FILTER (
           WHERE d.dd < (now() AT TIME ZONE 'Asia/Dhaka')::date),
           0)::numeric,
         min(d.dd),
         coalesce(sum(d.credit_amt), 0)::numeric
    FROM dues d
    JOIN public.customers c ON c.id = d.cid
   GROUP BY c.id, c.name, c.phone, c.branch_id
   ORDER BY 6 DESC;
$$;
REVOKE ALL ON FUNCTION public.nightly_customer_dues_v2(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nightly_customer_dues_v2(uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION public.nightly_customer_dues(_branch uuid)
RETURNS TABLE(
  customer_id uuid, name text, phone text, branch_id uuid,
  due_count bigint, due_amount numeric,
  overdue_count bigint, overdue_amount numeric, oldest_due_date date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH dues AS (
    SELECT p.customer_id AS cid,
           greatest(i.amount - i.paid_amount, 0) AS amt,
           i.due_date AS dd
      FROM public.installments i
      JOIN public.installment_plans p ON p.id = i.plan_id
     WHERE i.cancelled = false AND i.paid_amount < i.amount
       AND i.branch_id = _branch
    UNION ALL
    SELECT s.customer_id,
           public.customer_sale_due(s.id),
           public.customer_sale_due_date(s.id)
      FROM public.sales s
     WHERE s.status = 'completed'
       AND s.customer_id IS NOT NULL
       AND (s.sale_type = 'customer_credit'
            OR EXISTS (SELECT 1
                         FROM public.customer_due_obligations o
                        WHERE o.sale_id = s.id))
       AND public.customer_sale_due(s.id) > 0
       AND s.branch_id = _branch
  )
  SELECT c.id, c.name, c.phone, c.branch_id,
         count(*)::bigint,
         coalesce(sum(d.amt), 0)::numeric,
         count(*) FILTER (
           WHERE d.dd < (now() AT TIME ZONE 'Asia/Dhaka')::date)::bigint,
         coalesce(sum(d.amt) FILTER (
           WHERE d.dd < (now() AT TIME ZONE 'Asia/Dhaka')::date),
           0)::numeric,
         min(d.dd)
    FROM dues d
    JOIN public.customers c ON c.id = d.cid
   GROUP BY c.id, c.name, c.phone, c.branch_id
   ORDER BY 6 DESC;
$$;
REVOKE ALL ON FUNCTION public.nightly_customer_dues(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nightly_customer_dues(uuid)
  TO service_role;

-- Sales-list due badges: admin/owner/auditor/accountant as before
-- (branch-scoped), plus manager own branch; both due kinds.
CREATE OR REPLACE FUNCTION public.sale_due_badges(_sales uuid[])
RETURNS TABLE (sale_id uuid, due_amount numeric, overdue boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  RETURN QUERY
  SELECT s.id, public.customer_sale_due(s.id),
         (public.customer_sale_due_date(s.id) IS NOT NULL
          AND public.customer_sale_due_date(s.id)
              < (now() AT TIME ZONE 'Asia/Dhaka')::date
          AND public.customer_sale_due(s.id) > 0)
    FROM public.sales s
   WHERE s.id = ANY (coalesce(_sales, ARRAY[]::uuid[]))
     AND s.status = 'completed'
     AND (s.sale_type = 'customer_credit'
          OR EXISTS (SELECT 1
                       FROM public.customer_due_obligations o
                      WHERE o.sale_id = s.id))
     AND ((public.customer_due_has_role(
             auth.uid(),
             ARRAY['super_admin', 'dealer_admin', 'owner', 'auditor',
                   'accountant'])
           AND public.can_access_branch(auth.uid(), s.branch_id))
          OR public.customer_due_is_branch_manager(
               auth.uid(), s.branch_id));
END $$;
REVOKE ALL ON FUNCTION public.sale_due_badges(uuid[])
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sale_due_badges(uuid[])
  TO authenticated;

CREATE OR REPLACE FUNCTION public.customer_credit_writeoffs(
  _branch uuid DEFAULT NULL)
RETURNS TABLE(sale_id uuid, written_off numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT (public.customer_due_has_role(
            auth.uid(), ARRAY['super_admin','dealer_admin','owner',
                              'auditor','accountant'])
          OR public.customer_due_has_role(
               auth.uid(), ARRAY['branch_manager'])) THEN
    RAISE EXCEPTION 'Not allowed' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT a.sale_id, sum(a.amount)::numeric
    FROM public.customer_collection_allocations a
    JOIN public.customer_collections c ON c.id = a.collection_id
   WHERE c.kind = 'write_off' AND c.status = 'active'
     AND (_branch IS NULL OR c.branch_id = _branch)
     AND ((public.customer_due_has_role(
             auth.uid(), ARRAY['super_admin','dealer_admin','owner',
                               'auditor','accountant'])
           AND public.can_access_branch(auth.uid(), c.branch_id))
          OR public.customer_due_is_branch_manager(
               auth.uid(), c.branch_id))
   GROUP BY a.sale_id;
END $$;
REVOKE ALL ON FUNCTION public.customer_credit_writeoffs(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.customer_credit_writeoffs(uuid)
  TO authenticated;

-- ------------------------------------------------- accounting
-- Down-payment due is customer receivable exactly once: partner
-- receivable (subtotal - base down payment) + customer due +
-- paid now + discount = subtotal. Wrappers add the obligation
-- receivable to the 0106/0107 totals (rename-once, idempotent).
DO $$
BEGIN
  IF to_regprocedure(
       'public.acct_subledger_totals_0108_inner(date,date,uuid)')
     IS NULL THEN
    ALTER FUNCTION public.acct_subledger_totals(date, date, uuid)
      RENAME TO acct_subledger_totals_0108_inner;
  END IF;
  IF to_regprocedure(
       'public.acct_balance_sheet_as_of_0108_inner(date,uuid)')
     IS NULL THEN
    ALTER FUNCTION public.acct_balance_sheet_as_of(date, uuid)
      RENAME TO acct_balance_sheet_as_of_0108_inner;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.acct_subledger_totals_0108_inner(
  date, date, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.acct_balance_sheet_as_of_0108_inner(
  date, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.acct_subledger_totals(
  _from date, _to date, _branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v jsonb; v_due numeric;
BEGIN
  v := public.acct_subledger_totals_0108_inner(_from, _to, _branch);
  SELECT coalesce(sum(public.customer_sale_due(s.id)), 0) INTO v_due
    FROM public.sales s
    JOIN public.customer_due_obligations o ON o.sale_id = s.id
   WHERE s.status = 'completed'
     AND (_branch IS NULL OR s.branch_id = _branch);
  RETURN v || jsonb_build_object(
    'down_payment_due_receivable', v_due,
    'customer_receivable',
      coalesce((v->>'customer_receivable')::numeric, 0) + v_due,
    'customer_credit_receivable',
      coalesce((v->>'customer_credit_receivable')::numeric, 0) + v_due);
END $$;
REVOKE ALL ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.acct_balance_sheet_as_of(
  _as_of date, _branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v jsonb; v_due numeric;
  v_asof date := coalesce(_as_of,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
BEGIN
  v := public.acct_balance_sheet_as_of_0108_inner(_as_of, _branch);
  SELECT coalesce(sum(greatest(
           o.amount
           - coalesce(applied.amount, 0)
           - coalesce(writeoff.amount, 0), 0)), 0)
    INTO v_due
    FROM public.customer_due_obligations o
    JOIN public.sales s ON s.id = o.sale_id
    CROSS JOIN LATERAL (
      SELECT coalesce(sum(a.amount), 0) AS amount
        FROM public.customer_collection_allocations a
        JOIN public.customer_collections c ON c.id = a.collection_id
       WHERE a.sale_id = s.id AND c.kind = 'collection'
         AND c.status = 'active'
         AND c.cheque_status NOT IN ('pending', 'bounced', 'void')
         AND coalesce(c.cleared_on, c.collected_on) <= v_asof) applied
    CROSS JOIN LATERAL (
      SELECT coalesce(sum(a.amount), 0) AS amount
        FROM public.customer_collection_allocations a
        JOIN public.customer_collections c ON c.id = a.collection_id
       WHERE a.sale_id = s.id AND c.kind = 'write_off'
         AND c.status = 'active'
         AND c.collected_on <= v_asof) writeoff
   WHERE (o.created_at AT TIME ZONE 'Asia/Dhaka')::date <= v_asof
     AND (_branch IS NULL OR o.branch_id = _branch)
     AND NOT (s.status = 'returned'
              AND (s.returned_at IS NULL
                   OR (s.returned_at AT TIME ZONE 'Asia/Dhaka')::date
                      <= v_asof));
  RETURN v || jsonb_build_object(
    'down_payment_due_receivable', v_due,
    'customer_receivable',
      coalesce((v->>'customer_receivable')::numeric, 0) + v_due,
    'customer_credit_receivable',
      coalesce((v->>'customer_credit_receivable')::numeric, 0) + v_due);
END $$;
REVOKE ALL ON FUNCTION public.acct_balance_sheet_as_of(date, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acct_balance_sheet_as_of(date, uuid)
  TO authenticated;

-- ------------------------------------------------- backup allowlist
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'customer_due_obligations', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'chat_conversation_members', 'chat_call_signals'] $$;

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
    RAISE EXCEPTION '0108 NOT APPLIED: unclassified public tables: %',
      v_unclassified;
  END IF;
  IF array_length(public.backup_v2_tables(), 1) <> 92 THEN
    RAISE EXCEPTION '0108 NOT APPLIED: backup allowlist is not 92 tables';
  END IF;
  IF has_table_privilege('authenticated',
       'public.customer_due_obligations', 'INSERT')
     OR has_table_privilege('authenticated',
       'public.customer_due_obligations', 'UPDATE')
     OR has_table_privilege('authenticated',
       'public.customer_due_obligations', 'DELETE')
     OR has_table_privilege('authenticated',
       'public.customer_collections', 'INSERT') THEN
    RAISE EXCEPTION '0108 NOT APPLIED: direct writes to customer due tables must stay revoked';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies
              WHERE schemaname = 'public'
                AND policyname IN ('sales_auth_all',
                                   'sale_items_auth_all',
                                   'transactions_auth_all',
                                   'customers_auth_all')) THEN
    RAISE EXCEPTION '0108 NOT APPLIED: legacy auth_all policy still present';
  END IF;
END $$;
