-- 0104 — Audit fixes 2026-12-24 (customer due / purchase, policy &
-- cashback, backup). Additive only; Accounts / Daily Cash page file
-- untouched. Manager invisibility for customer due is now enforced
-- in RLS on sales / sale_items / transactions (customer_credit rows
-- and 'Customer due collection' cash-book rows are admin-only reads;
-- the rows still exist in the branch cash book for admins and in
-- security-definer Daily Cash totals). Policy cash movements post
-- ordinary transactions (cashback out of shop cash, brand money into
-- bank, SR payout out) so branch accounts reflect them; accounting
-- excludes pass-through legs from P&L and recognises policy income
-- only on Super Admin approval after bank receipt.

-- ------------------------------------------------------------ schema
ALTER TABLE public.customer_collections
  ADD COLUMN IF NOT EXISTS cleared_on date;
UPDATE public.customer_collections
   SET cleared_on = (updated_at AT TIME ZONE 'Asia/Dhaka')::date
 WHERE cheque_status = 'cleared' AND cleared_on IS NULL;
DO $$
DECLARE v_con text;
BEGIN
  FOR v_con IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'public.customer_collections'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%cheque_status%'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.customer_collections DROP CONSTRAINT %I',
      v_con);
  END LOOP;
  ALTER TABLE public.customer_collections
    ADD CONSTRAINT customer_collections_cheque_status_check
    CHECK (cheque_status IN ('pending','cleared','bounced',
                             'not_applicable','void'));
  ALTER TABLE public.customer_collections
    ADD CONSTRAINT customer_collections_cheque_method_check
    CHECK ((method = 'cheque'
            AND cheque_status IN ('pending','cleared','bounced','void'))
           OR (method IS DISTINCT FROM 'cheque'
               AND cheque_status = 'not_applicable'));
END $$;

ALTER TABLE public.policy_accruals
  ADD COLUMN IF NOT EXISTS brand_received_amount numeric(14,2)
    NOT NULL DEFAULT 0 CHECK (brand_received_amount >= 0),
  ADD COLUMN IF NOT EXISTS paid_out_amount numeric(14,2)
    NOT NULL DEFAULT 0 CHECK (paid_out_amount >= 0),
  ADD COLUMN IF NOT EXISTS income_recognized_amount numeric(14,2)
    NOT NULL DEFAULT 0 CHECK (income_recognized_amount >= 0);
ALTER TABLE public.policy_claims
  ADD COLUMN IF NOT EXISTS income_recognized_amount numeric(14,2)
    NOT NULL DEFAULT 0 CHECK (income_recognized_amount >= 0);
ALTER TABLE public.policy_settlements
  ADD COLUMN IF NOT EXISTS transaction_id uuid
    REFERENCES public.transactions(id) ON DELETE SET NULL;
DO $$
DECLARE v_con text;
BEGIN
  FOR v_con IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'public.policy_settlements'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%kind%'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.policy_settlements DROP CONSTRAINT %I',
      v_con);
  END LOOP;
  ALTER TABLE public.policy_settlements
    ADD CONSTRAINT policy_settlements_kind_check
    CHECK (kind IN ('brand_receipt','sr_payout','retailer_adjustment',
                    'writeoff_loss','brand_direct_sr','cashback_given',
                    'recovery'));
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS uq_policy_cashback_settlement
  ON public.policy_settlements (accrual_id)
  WHERE kind = 'cashback_given' AND accrual_id IS NOT NULL;

-- Backfill the two legs from the legacy single settled_amount.
-- Brand-funded: settled was brand money in (claim receipt / single
-- receipt) except write-off settlements, which are neither leg.
-- Dealer-funded / direct: settled was money paid out. Cashback
-- already given is money paid out of the shop.
UPDATE public.policy_accruals a
   SET brand_received_amount = CASE
         WHEN a.funder = 'brand' AND a.sr_route <> 'direct_brand'
         THEN least(a.amount, greatest(a.settled_amount
              - coalesce((SELECT sum(st.amount)
                            FROM public.policy_settlements st
                           WHERE st.accrual_id = a.id
                             AND st.kind = 'writeoff_loss'), 0), 0))
         ELSE 0 END,
       paid_out_amount = CASE
         WHEN a.cashback_given THEN a.amount
         WHEN a.funder <> 'brand' OR a.sr_route = 'direct_brand'
         THEN least(a.amount, a.settled_amount)
         ELSE 0 END,
       income_recognized_amount = CASE
         WHEN a.income_recognized_at IS NOT NULL
              AND a.funder = 'brand'
              AND a.beneficiary IN ('dealer_house','shop_owner')
         THEN least(a.amount, a.settled_amount) ELSE 0 END
 WHERE a.brand_received_amount = 0 AND a.paid_out_amount = 0
   AND a.income_recognized_amount = 0;
UPDATE public.policy_claims c
   SET income_recognized_amount = coalesce((
         SELECT sum(a.income_recognized_amount)
           FROM public.policy_accruals a WHERE a.claim_id = c.id), 0)
 WHERE c.income_recognized_amount = 0
   AND c.income_recognized_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.policy_income_recognitions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id uuid REFERENCES public.policy_claims(id) ON DELETE CASCADE,
  accrual_id uuid REFERENCES public.policy_accruals(id)
    ON DELETE CASCADE,
  amount numeric(14,2) NOT NULL CHECK (amount <> 0),
  recognized_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (claim_id IS NOT NULL OR accrual_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_policy_income_recog_accrual
  ON public.policy_income_recognitions (accrual_id, created_at);
ALTER TABLE public.policy_income_recognitions
  ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.policy_income_recognitions
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.policy_income_recognitions TO authenticated;
GRANT ALL ON public.policy_income_recognitions TO service_role;
DROP POLICY IF EXISTS "read policy income recognitions admin"
  ON public.policy_income_recognitions;
CREATE POLICY "read policy income recognitions admin"
  ON public.policy_income_recognitions FOR SELECT TO authenticated
  USING (public.policy_is_admin(auth.uid()));

INSERT INTO public.chart_of_accounts
  (code, name, account_type, normal_balance, is_system) VALUES
  ('1240','Brand policy receivable','asset','debit',true),
  ('2210','Policy payable (SR / retailer)','liability','credit',true)
ON CONFLICT (code) DO NOTHING;

-- POS offer preview reads policy_master through RLS, whose policy
-- calls these helpers as the signed-in user: they must be executable.
GRANT EXECUTE ON FUNCTION public.policy_has_role(uuid, text[])
  TO authenticated;
GRANT EXECUTE ON FUNCTION public.policy_is_admin(uuid)
  TO authenticated;
GRANT EXECUTE ON FUNCTION public.customer_due_is_admin(uuid)
  TO authenticated;

-- ------------------------------------------- reserved categories (M9)
CREATE OR REPLACE FUNCTION public.is_reserved_manual_income_category(
  _category text)
RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT lower(regexp_replace(trim(coalesce(_category, '')), '\s+', ' ', 'g')) IN (
    'sales', 'sale', 'down payment', 'sale refund',
    'finance_settlement', 'finance_settlement_reversal',
    'installment', 'hq deposit',
    'purchase payment', 'supplier refund',
    'finance partner receipt', 'finance partner payment',
    'reversal', 'retailer collection', 'accessory sale',
    'customer due collection',
    'policy cashback (brand)', 'policy cashback (dealer)',
    'policy brand receipt',
    'policy sr payout (brand)', 'policy sr payout (dealer)',
    'policy retailer adjustment (brand)',
    'policy retailer adjustment (dealer)',
    'policy recovery',
    'shop rent', 'electricity bill', 'internet bill', 'staff salary',
    'food', 'transport', 'cleaning', 'repair', 'marketing', 'other'
  )
$$;
REVOKE ALL ON FUNCTION public.is_reserved_manual_income_category(text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_reserved_manual_income_category(text)
  TO authenticated;

-- --------------------------------- sale-type insert guard (C1)
-- customer_credit may only be created by create_customer_credit_sale
-- (which sets erp.customer_credit_create), retailer_credit only by
-- create_retailer_credit_sale (erp.retailer_credit_op). Direct
-- create_sale / apply_offline_op / table inserts are refused.
CREATE OR REPLACE FUNCTION public.guard_credit_sale_insert()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  IF NEW.sale_type = 'customer_credit'
     AND coalesce(current_setting('erp.customer_credit_create', true),
                  '') <> '1' THEN
    RAISE EXCEPTION 'Customer due (বাকি) sales must go through the Customer Due POS flow (Super Admin / Dealer House Admin)'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.sale_type = 'retailer_credit'
     AND coalesce(current_setting('erp.retailer_credit_op', true),
                  '') <> '1' THEN
    RAISE EXCEPTION 'Retailer credit sales must go through the retailer credit flow'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_credit_sale_insert()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_guard_credit_sale_insert ON public.sales;
CREATE TRIGGER trg_guard_credit_sale_insert
  BEFORE INSERT ON public.sales
  FOR EACH ROW EXECUTE FUNCTION public.guard_credit_sale_insert();

-- create_retailer_credit_sale inserts directly, so it is wrapped
-- below to set the guard flag around the original body.


-- Retailer credit RPC: set the guard flag (rename-once wrapper).
DO $$
BEGIN
  IF to_regprocedure(
       'public.create_retailer_credit_sale_0104_inner(uuid,jsonb,numeric,text,text,text)')
     IS NULL THEN
    ALTER FUNCTION public.create_retailer_credit_sale(
      uuid, jsonb, numeric, text, text, text)
      RENAME TO create_retailer_credit_sale_0104_inner;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.create_retailer_credit_sale_0104_inner(
  uuid, jsonb, numeric, text, text, text)
  FROM PUBLIC, anon, authenticated;
CREATE OR REPLACE FUNCTION public.create_retailer_credit_sale(
  _assignment uuid, _items jsonb, _paid numeric, _method text,
  _override_reason text, _note text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v jsonb;
BEGIN
  PERFORM set_config('erp.retailer_credit_op', '1', true);
  v := public.create_retailer_credit_sale_0104_inner(
    _assignment, _items, _paid, _method, _override_reason, _note);
  PERFORM set_config('erp.retailer_credit_op', '', true);
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION public.create_retailer_credit_sale(
  uuid, jsonb, numeric, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_retailer_credit_sale(
  uuid, jsonb, numeric, text, text, text) TO authenticated;

-- --------------------------- credit_limit direct-update guard (C3)
CREATE OR REPLACE FUNCTION public.guard_customer_credit_limit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL
     OR NEW.credit_limit IS NOT DISTINCT FROM OLD.credit_limit
     OR coalesce(current_setting('erp.customer_due_op', true), '') = '1'
  THEN
    RETURN NEW;
  END IF;
  IF NOT public.customer_due_is_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Only Super Admin or Dealer House Admin can change a credit limit'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_customer_credit_limit()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_guard_customer_credit_limit
  ON public.customers;
CREATE TRIGGER trg_guard_customer_credit_limit
  BEFORE UPDATE OF credit_limit ON public.customers
  FOR EACH ROW EXECUTE FUNCTION public.guard_customer_credit_limit();

-- ------------- return/delete customer_credit admin-only (H7) +
-- existing collection guard, in one trigger function.
CREATE OR REPLACE FUNCTION public.guard_customer_credit_sale()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL
     OR coalesce(current_setting('erp.customer_due_op', true), '') = '1'
     OR OLD.sale_type <> 'customer_credit' THEN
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

-- --------------------------------- manager invisibility RLS (C2)
DROP POLICY IF EXISTS "read sales" ON public.sales;
CREATE POLICY "read sales" ON public.sales
  FOR SELECT TO authenticated
  USING ((public.can_access_branch(auth.uid(), branch_id)
          OR sr_user_id = auth.uid())
         AND (sale_type <> 'customer_credit'
              OR public.customer_due_is_admin(auth.uid())));
DROP POLICY IF EXISTS "read sale items" ON public.sale_items;
CREATE POLICY "read sale items" ON public.sale_items
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.sales s
                  WHERE s.id = sale_items.sale_id
                    AND (public.can_access_branch(auth.uid(),
                                                  s.branch_id)
                         OR s.sr_user_id = auth.uid())
                    AND (s.sale_type <> 'customer_credit'
                         OR public.customer_due_is_admin(
                              auth.uid()))));
DROP POLICY IF EXISTS "read tx" ON public.transactions;
CREATE POLICY "read tx" ON public.transactions
  FOR SELECT TO authenticated
  USING (public.can_access_branch(auth.uid(), branch_id)
         AND (category <> 'Customer due collection'
              OR public.customer_due_is_admin(auth.uid())));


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
   WHERE id = _customer FOR UPDATE;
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
  PERFORM 1 FROM public.customers
   WHERE id = v_c.customer_id FOR UPDATE;
  PERFORM public.customer_due_reverse_collection(_collection);
  UPDATE public.customer_collections
     SET status = 'void', reason = trim(_reason),
         cheque_status = CASE WHEN method = 'cheque' THEN 'void'
                              ELSE cheque_status END,
         cleared_on = NULL, updated_at = now()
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
           AND cheque_status NOT IN ('pending','bounced','void')
           AND coalesce(cleared_on, collected_on) = v_today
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
                     cc.status, cc.reason, cc.collected_on, cc.cleared_on, cc.note,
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


-- customer_dues: বাকি portion visible to admin + owner/auditor/
-- accountant (boss register), never manager/sales/SR; credit_amount
-- labels the বাকি part; truncated flag restored (0056).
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
           public.customer_sale_due(s.id), s.due_date,
           public.customer_sale_due(s.id)
      FROM public.sales s
     WHERE s.sale_type = 'customer_credit' AND s.status = 'completed'
       AND s.customer_id IS NOT NULL
       AND v_see_credit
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

-- Nightly combined (owner) dues incl. বাকি, labelled credit_amount.
-- The legacy nightly_customer_dues (manager branch files) is
-- unchanged and excludes customer credit.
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
           public.customer_sale_due(s.id), s.due_date,
           public.customer_sale_due(s.id)
      FROM public.sales s
     WHERE s.sale_type = 'customer_credit' AND s.status = 'completed'
       AND s.customer_id IS NOT NULL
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

-- Per-sale write-off amounts for boss/owner registers (due =
-- total - paid - written_off). Admin/owner/auditor/accountant only.
CREATE OR REPLACE FUNCTION public.customer_credit_writeoffs(
  _branch uuid DEFAULT NULL)
RETURNS TABLE(sale_id uuid, written_off numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.customer_due_has_role(
       auth.uid(), ARRAY['super_admin','dealer_admin','owner',
                         'auditor','accountant']) THEN
    RAISE EXCEPTION 'Not allowed' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT a.sale_id, sum(a.amount)::numeric
    FROM public.customer_collection_allocations a
    JOIN public.customer_collections c ON c.id = a.collection_id
   WHERE c.kind = 'write_off' AND c.status = 'active'
     AND (_branch IS NULL OR c.branch_id = _branch)
   GROUP BY a.sale_id;
END $$;
REVOKE ALL ON FUNCTION public.customer_credit_writeoffs(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.customer_credit_writeoffs(uuid)
  TO authenticated;



-- ------------------------------------------------------- policy helpers
-- Post a policy cash movement to the branch cash book (ordinary
-- transaction; Accounts page file untouched, managers see the row
-- like any cash row — policy itself is manager-visible by design).
CREATE OR REPLACE FUNCTION public.policy_post_transaction(
  _branch uuid, _kind text, _category text, _amount numeric,
  _method text, _note text, _ref uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_id uuid;
BEGIN
  IF coalesce(_amount, 0) <= 0 OR _branch IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.transactions
    (branch_id, kind, category, amount, note, ref_id, method,
     created_by)
  VALUES (_branch, _kind, _category, _amount, _note, _ref,
          CASE WHEN _method IN ('cash','bkash','nagad','bank',
                                'cheque','rocket','card','online')
               THEN _method ELSE 'cash' END,
          auth.uid())
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.policy_post_transaction(
  uuid, text, text, numeric, text, text, uuid)
  FROM PUBLIC, anon, authenticated;

-- Record cashback actually given for one accrual: paid-out leg +
-- settlement + shop-cash transaction, exactly once.
CREATE OR REPLACE FUNCTION public.policy_mark_cashback_given(
  _accrual uuid, _method text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE a public.policy_accruals%ROWTYPE; v_tx uuid; v_settle uuid;
BEGIN
  SELECT * INTO a FROM public.policy_accruals
   WHERE id = _accrual FOR UPDATE;
  IF NOT FOUND OR a.cashback_given THEN RETURN; END IF;
  UPDATE public.policy_accruals
     SET cashback_given = true, cashback_method = _method,
         cashback_given_on =
           (now() AT TIME ZONE 'Asia/Dhaka')::date,
         paid_out_amount = amount, updated_at = now()
   WHERE id = _accrual RETURNING * INTO a;
  IF _method <> 'price_reduction' THEN
    v_tx := public.policy_post_transaction(
      a.branch_id, 'expense',
      CASE WHEN a.funder = 'brand'
           THEN 'Policy cashback (brand)'
           ELSE 'Policy cashback (dealer)' END,
      a.amount, _method,
      'Policy cashback given ' || coalesce(a.imei, ''), a.id);
  END IF;
  INSERT INTO public.policy_settlements
    (accrual_id, amount, method, kind, transaction_id, created_by)
  VALUES (_accrual, a.amount,
          CASE WHEN _method IN ('cash','bkash','nagad','bank',
                                'cheque','rocket','card','online')
               THEN _method ELSE 'adjustment' END,
          'cashback_given', v_tx, auth.uid())
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_settle;
END $$;
REVOKE ALL ON FUNCTION public.policy_mark_cashback_given(uuid, text)
  FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public.upsert_policy(uuid, text, text, uuid, text, uuid, date, date, text, text, text, numeric, numeric, jsonb, integer, boolean, boolean, date, text[], text);
CREATE OR REPLACE FUNCTION public.upsert_policy(
  _id uuid, _name text, _brand text, _product uuid, _model text,
  _branch uuid, _starts_on date, _ends_on date, _policy_type text,
  _beneficiary text, _funder text, _fixed_amount numeric,
  _percent numeric, _slab jsonb, _min_qty integer, _stacking boolean,
  _active boolean, _claim_deadline date, _sale_types text[],
  _note text, _expected_days integer DEFAULT 30,
  _sr_route text DEFAULT 'via_dealer_house')
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_id uuid; v_cancelled timestamptz;
BEGIN
  IF NOT public.policy_is_admin(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can manage policies';
  END IF;
  IF trim(coalesce(_name, '')) = '' OR trim(coalesce(_brand, '')) = '' THEN
    RAISE EXCEPTION 'Policy name and brand are required';
  END IF;
  IF _starts_on IS NOT NULL AND _ends_on IS NOT NULL
     AND _ends_on < _starts_on THEN
    RAISE EXCEPTION 'Policy end date is before its start date';
  END IF;
  IF _id IS NULL THEN
    INSERT INTO public.policy_master (
      name, brand, product_id, model, branch_id, starts_on, ends_on,
      policy_type, beneficiary, funder, fixed_amount, percent, slab,
      min_qty, stacking, active, claim_deadline, sale_types, note,
      expected_days, sr_route, created_by)
    VALUES (
      trim(_name), trim(_brand), _product,
      nullif(trim(coalesce(_model, '')), ''), _branch, _starts_on,
      _ends_on, _policy_type, _beneficiary, _funder,
      coalesce(_fixed_amount, 0), coalesce(_percent, 0), _slab,
      greatest(coalesce(_min_qty, 1), 1), coalesce(_stacking, true),
      coalesce(_active, true), _claim_deadline,
      coalesce(nullif(_sale_types, ARRAY[]::text[]), ARRAY['all']),
      nullif(trim(coalesce(_note, '')), ''),
      greatest(coalesce(_expected_days, 30), 1),
      coalesce(nullif(_sr_route, ''), 'via_dealer_house'), auth.uid())
    RETURNING id INTO v_id;
  ELSE
    SELECT cancelled_at INTO v_cancelled FROM public.policy_master
     WHERE id = _id;
    IF v_cancelled IS NOT NULL AND coalesce(_active, true) THEN
      RAISE EXCEPTION 'This policy was cancelled — create a new policy instead of reactivating it';
    END IF;
    UPDATE public.policy_master SET
      name = trim(_name), brand = trim(_brand),
      product_id = _product,
      model = nullif(trim(coalesce(_model, '')), ''),
      branch_id = _branch, starts_on = _starts_on, ends_on = _ends_on,
      policy_type = _policy_type, beneficiary = _beneficiary,
      funder = _funder, fixed_amount = coalesce(_fixed_amount, 0),
      percent = coalesce(_percent, 0), slab = _slab,
      min_qty = greatest(coalesce(_min_qty, 1), 1),
      stacking = coalesce(_stacking, true),
      active = coalesce(_active, true),
      claim_deadline = _claim_deadline,
      sale_types = coalesce(nullif(_sale_types, ARRAY[]::text[]),
                            ARRAY['all']),
      note = nullif(trim(coalesce(_note, '')), ''),
      expected_days = greatest(coalesce(_expected_days, 30), 1),
      sr_route = coalesce(nullif(_sr_route, ''), 'via_dealer_house'),
      updated_at = now()
     WHERE id = _id
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN RAISE EXCEPTION 'Policy not found'; END IF;
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'upsert_policy',
          jsonb_build_object('policy', v_id, 'name', trim(_name),
                             'brand', trim(_brand),
                             'type', _policy_type,
                             'beneficiary', _beneficiary,
                             'funder', _funder));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.upsert_policy(
  uuid, text, text, uuid, text, uuid, date, date, text, text, text,
  numeric, numeric, jsonb, integer, boolean, boolean, date, text[],
  text, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_policy(
  uuid, text, text, uuid, text, uuid, date, date, text, text, text,
  numeric, numeric, jsonb, integer, boolean, boolean, date, text[],
  text, integer, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.set_policy_active(
  _id uuid, _active boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_cancelled timestamptz;
BEGIN
  IF NOT public.policy_is_admin(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can manage policies';
  END IF;
  SELECT cancelled_at INTO v_cancelled FROM public.policy_master
   WHERE id = _id;
  IF v_cancelled IS NOT NULL AND _active THEN
    RAISE EXCEPTION 'This policy was cancelled — create a new policy instead of reactivating it';
  END IF;
  UPDATE public.policy_master
     SET active = _active, updated_at = now() WHERE id = _id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Policy not found'; END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'set_policy_active',
          jsonb_build_object('policy', _id, 'active', _active));
END $$;
REVOKE ALL ON FUNCTION public.set_policy_active(uuid, boolean)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_policy_active(uuid, boolean)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.record_policy_accruals_for_sale(
  _sale uuid, _cashback_given boolean DEFAULT false,
  _cashback_method text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  s public.sales%ROWTYPE;
  v_created integer := 0;
  v_total numeric := 0;
  v_lines jsonb;
  v_skipped_sr integer := 0;
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF NOT (public.policy_is_admin(auth.uid())
          OR public.can_operate_branch(auth.uid(), s.branch_id)) THEN
    RAISE EXCEPTION 'Not allowed to record policy accruals for this sale';
  END IF;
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
           l.is_cashback AND coalesce(_cashback_given, false),
           CASE WHEN l.is_cashback AND coalesce(_cashback_given, false)
                THEN _cashback_method END,
           CASE WHEN l.is_cashback AND coalesce(_cashback_given, false)
                THEN (now() AT TIME ZONE 'Asia/Dhaka')::date END,
           (s.created_at AT TIME ZONE 'Asia/Dhaka')::date,
           l.sr_route, auth.uid()
      FROM lines l
     WHERE (l.beneficiary NOT IN ('sr','salesman')
            OR s.sr_user_id IS NOT NULL)
       AND NOT EXISTS (
             SELECT 1 FROM public.policy_accruals a
              WHERE a.policy_id = l.policy_id
                AND a.status NOT IN ('reversed','rejected')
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
END $$;
REVOKE ALL ON FUNCTION public.record_policy_accruals_for_sale(
  uuid, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_policy_accruals_for_sale(
  uuid, boolean, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.record_cashback_given(
  _sale uuid, _method text, _amount numeric DEFAULT NULL,
  _policy uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  s public.sales%ROWTYPE;
  v_result jsonb;
  v_count integer;
BEGIN
  SELECT * INTO s FROM public.sales WHERE id = _sale;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF NOT (public.policy_is_admin(auth.uid())
          OR public.can_operate_branch(auth.uid(), s.branch_id)) THEN
    RAISE EXCEPTION 'Not allowed to record cashback for this sale';
  END IF;
  IF coalesce(_method, '') = '' THEN
    RAISE EXCEPTION 'Choose how the cashback was given';
  END IF;

  v_result := public.record_policy_accruals_for_sale(
                _sale, true, _method);
  PERFORM public.policy_mark_cashback_given(a.id, _method)
    FROM public.policy_accruals a
    JOIN public.policy_master pm ON pm.id = a.policy_id
   WHERE a.sale_id = _sale
     AND (pm.policy_type = 'cashback' OR a.beneficiary = 'customer')
     AND NOT a.cashback_given
     AND a.status NOT IN ('reversed','rejected')
     AND (_policy IS NULL OR a.policy_id = _policy);
  IF NOT EXISTS (
    SELECT 1 FROM public.policy_accruals a
    JOIN public.policy_master pm ON pm.id = a.policy_id
   WHERE a.sale_id = _sale AND a.cashback_given
     AND a.status NOT IN ('reversed','rejected')
     AND (pm.policy_type = 'cashback' OR a.beneficiary = 'customer')
     AND (_policy IS NULL OR a.policy_id = _policy)) THEN
    RAISE EXCEPTION
      'No matching cashback policy for this sale; create the policy first';
  END IF;

  IF _amount IS NOT NULL THEN
    IF _amount <= 0 THEN
      RAISE EXCEPTION 'Cashback amount must be greater than zero';
    END IF;
    SELECT count(*) INTO v_count
      FROM public.policy_accruals a
      JOIN public.policy_master pm ON pm.id = a.policy_id
     WHERE a.sale_id = _sale AND a.cashback_given
       AND a.status IN ('pending','submitted')
       AND a.claim_id IS NULL
       AND (pm.policy_type = 'cashback' OR a.beneficiary = 'customer')
       AND (_policy IS NULL OR a.policy_id = _policy);
    IF v_count = 0 THEN
      RAISE EXCEPTION
        'No matching cashback policy for this sale; create the policy first';
    END IF;
    IF v_count > 1 THEN
      RAISE EXCEPTION
        'Several cashback lines match; choose the policy to set the amount';
    END IF;
    UPDATE public.policy_accruals a
       SET amount = _amount, updated_at = now()
      FROM public.policy_master pm
     WHERE a.policy_id = pm.id AND a.sale_id = _sale
       AND a.cashback_given AND a.status IN ('pending','submitted')
       AND a.claim_id IS NULL
       AND (pm.policy_type = 'cashback' OR a.beneficiary = 'customer')
       AND (_policy IS NULL OR a.policy_id = _policy);
  END IF;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'record_cashback_given',
          jsonb_build_object('sale', s.id, 'invoice', s.invoice_no,
                             'method', _method, 'amount', _amount,
                             'policy', _policy));
  RETURN v_result;
END $$;
REVOKE ALL ON FUNCTION public.record_cashback_given(
  uuid, text, numeric, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_cashback_given(
  uuid, text, numeric, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.record_manual_policy_accrual(
  _policy uuid, _branch uuid, _amount numeric, _imei text,
  _sr uuid, _retailer uuid, _customer uuid, _note text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE pm public.policy_master%ROWTYPE; v_id uuid;
BEGIN
  IF NOT public.policy_is_admin(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can record manual accruals';
  END IF;
  SELECT * INTO pm FROM public.policy_master WHERE id = _policy;
  IF NOT FOUND THEN RAISE EXCEPTION 'Policy not found'; END IF;
  IF coalesce(_amount, 0) <= 0 THEN
    RAISE EXCEPTION 'Amount must be greater than zero';
  END IF;
  IF _branch IS NULL THEN RAISE EXCEPTION 'Choose a branch'; END IF;
  IF pm.beneficiary IN ('sr','salesman') AND _sr IS NULL THEN
    RAISE EXCEPTION 'Choose the SR / salesman for this accrual';
  END IF;
  IF pm.beneficiary = 'retailer' AND _retailer IS NULL THEN
    RAISE EXCEPTION 'Choose the retailer for this accrual';
  END IF;
  IF pm.beneficiary = 'customer' AND _customer IS NULL THEN
    RAISE EXCEPTION 'Choose the customer for this accrual';
  END IF;
  INSERT INTO public.policy_accruals (
    policy_id, imei, branch_id, brand, beneficiary, funder,
    sr_user_id, retailer_id, customer_id, amount, note, sr_route,
    created_by)
  VALUES (_policy, nullif(trim(coalesce(_imei, '')), ''), _branch,
          pm.brand, pm.beneficiary, pm.funder, _sr, _retailer,
          _customer, _amount,
          nullif(trim(coalesce(_note, '')), ''), pm.sr_route,
          auth.uid())
  RETURNING id INTO v_id;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'record_manual_policy_accrual',
          jsonb_build_object('accrual', v_id, 'policy', _policy,
                             'amount', _amount));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.record_manual_policy_accrual(
  uuid, uuid, numeric, text, uuid, uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_manual_policy_accrual(
  uuid, uuid, numeric, text, uuid, uuid, uuid, text) TO authenticated;

DROP FUNCTION IF EXISTS public.create_policy_claim(text, date, date, uuid);
CREATE OR REPLACE FUNCTION public.create_policy_claim(
  _brand text, _period_start date, _period_end date,
  _branch uuid DEFAULT NULL, _expected_days integer DEFAULT 30,
  _proof_note text DEFAULT NULL,
  _attachment_urls text[] DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_claim uuid; v_no text; v_total numeric; v_count integer;
BEGIN
  IF NOT public.policy_is_admin(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can create claims';
  END IF;
  IF trim(coalesce(_brand, '')) = '' OR _period_start IS NULL
     OR _period_end IS NULL OR _period_end < _period_start THEN
    RAISE EXCEPTION 'Choose a brand and a valid claim period';
  END IF;
  PERFORM 1 FROM public.policy_accruals
   WHERE lower(trim(brand)) = lower(trim(_brand))
     AND funder = 'brand' AND status IN ('pending','partial')
     AND sr_route <> 'direct_brand'
     AND claim_id IS NULL AND brand_received_amount < amount
     AND sale_date BETWEEN _period_start AND _period_end
     AND (_branch IS NULL OR branch_id = _branch)
   FOR UPDATE;
  SELECT coalesce(sum(amount - brand_received_amount), 0), count(*)
    INTO v_total, v_count
    FROM public.policy_accruals
   WHERE lower(trim(brand)) = lower(trim(_brand))
     AND funder = 'brand' AND status IN ('pending','partial')
     AND sr_route <> 'direct_brand'
     AND claim_id IS NULL AND brand_received_amount < amount
     AND sale_date BETWEEN _period_start AND _period_end
     AND (_branch IS NULL OR branch_id = _branch);
  IF v_count = 0 THEN
    RAISE EXCEPTION
      'No pending brand accruals for % in this period', trim(_brand);
  END IF;
  INSERT INTO public.policy_claims (
    brand, branch_id, period_start, period_end, total_amount,
    expected_days, due_date, proof_note, attachment_urls, created_by)
  VALUES (trim(_brand), _branch, _period_start, _period_end,
          v_total, greatest(coalesce(_expected_days, 30), 1),
          (now() AT TIME ZONE 'Asia/Dhaka')::date
            + greatest(coalesce(_expected_days, 30), 1),
          nullif(trim(coalesce(_proof_note, '')), ''),
          coalesce(_attachment_urls, ARRAY[]::text[]), auth.uid())
  RETURNING id, claim_no INTO v_claim, v_no;
  UPDATE public.policy_accruals
     SET claim_id = v_claim,
         status = CASE WHEN paid_out_amount > 0
                            OR brand_received_amount > 0
                       THEN 'partial' ELSE 'submitted' END,
         updated_at = now()
   WHERE lower(trim(brand)) = lower(trim(_brand))
     AND funder = 'brand' AND status IN ('pending','partial')
     AND sr_route <> 'direct_brand'
     AND claim_id IS NULL AND brand_received_amount < amount
     AND sale_date BETWEEN _period_start AND _period_end
     AND (_branch IS NULL OR branch_id = _branch);
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'create_policy_claim',
          jsonb_build_object('claim', v_claim, 'claim_no', v_no,
                             'brand', trim(_brand), 'total', v_total,
                             'accruals', v_count));
  RETURN jsonb_build_object('id', v_claim, 'claim_no', v_no,
                            'total', v_total, 'accruals', v_count);
END $$;
REVOKE ALL ON FUNCTION public.create_policy_claim(
  text, date, date, uuid, integer, text, text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_policy_claim(
  text, date, date, uuid, integer, text, text[]) TO authenticated;

CREATE OR REPLACE FUNCTION public.set_policy_claim_status(
  _claim uuid, _status text, _approved_amount numeric DEFAULT NULL,
  _note text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE c public.policy_claims%ROWTYPE;
BEGIN
  IF NOT public.policy_is_admin(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can change claim status';
  END IF;
  SELECT * INTO c FROM public.policy_claims
   WHERE id = _claim FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Claim not found'; END IF;
  IF _status = 'submitted' AND c.status = 'draft' THEN
    UPDATE public.policy_claims
       SET status = 'submitted',
           submitted_on = (now() AT TIME ZONE 'Asia/Dhaka')::date,
           due_date = (now() AT TIME ZONE 'Asia/Dhaka')::date
                      + expected_days,
           note = coalesce(nullif(trim(coalesce(_note, '')), ''), note),
           updated_at = now()
     WHERE id = _claim;
  ELSIF _status IN ('approved','partial')
        AND c.status IN ('draft','submitted','partial','approved') THEN
    IF coalesce(_approved_amount, c.total_amount) < c.received_amount
       OR coalesce(_approved_amount, c.total_amount) > c.total_amount
    THEN
      RAISE EXCEPTION
        'Approved amount must be between the received % and the claim total %',
        c.received_amount, c.total_amount;
    END IF;
    IF _status = 'partial'
       AND (coalesce(_approved_amount, -1) < 0
            OR _approved_amount >= c.total_amount) THEN
      RAISE EXCEPTION
        'Partial approval needs an approved amount below the claim total';
    END IF;
    UPDATE public.policy_claims
       SET status = _status,
           approved_amount = CASE WHEN _status = 'approved'
               THEN coalesce(_approved_amount, c.total_amount)
               ELSE _approved_amount END,
           decided_on = (now() AT TIME ZONE 'Asia/Dhaka')::date,
           note = coalesce(nullif(trim(coalesce(_note, '')), ''), note),
           updated_at = now()
     WHERE id = _claim;
    UPDATE public.policy_accruals
       SET status = CASE WHEN brand_received_amount >= amount
                              OR paid_out_amount > 0 THEN 'partial'
                         WHEN _status = 'approved' THEN 'approved'
                         ELSE 'partial' END,
           updated_at = now()
     WHERE claim_id = _claim
       AND status IN ('submitted','approved','partial')
       AND brand_received_amount < amount;
  ELSIF _status = 'rejected'
        AND c.status IN ('draft','submitted','partial','approved') THEN
    IF c.received_amount > 0 THEN
      RAISE EXCEPTION
        'Money already received on this claim — release, reject or write off only the remainder';
    END IF;
    IF trim(coalesce(_note, '')) = '' THEN
      RAISE EXCEPTION 'Write the reason the brand rejected this claim';
    END IF;
    UPDATE public.policy_claims
       SET status = 'rejected', approved_amount = 0,
           decided_on = (now() AT TIME ZONE 'Asia/Dhaka')::date,
           note = trim(_note), updated_at = now()
     WHERE id = _claim;
    UPDATE public.policy_accruals
       SET status = 'rejected', updated_at = now()
     WHERE claim_id = _claim
       AND status IN ('submitted','approved','partial');
  ELSIF _status = 'closed'
        AND c.status IN ('received','partial','approved') THEN
    IF c.received_amount
         < coalesce(c.approved_amount, c.total_amount) THEN
      RAISE EXCEPTION
        'Claim still has % outstanding — receive it or release/reject/write off the remainder first',
        coalesce(c.approved_amount, c.total_amount)
          - c.received_amount;
    END IF;
    UPDATE public.policy_claims
       SET status = 'closed', updated_at = now() WHERE id = _claim;
  ELSE
    RAISE EXCEPTION 'Claim cannot move from % to %', c.status, _status;
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'set_policy_claim_status',
          jsonb_build_object('claim', _claim, 'claim_no', c.claim_no,
                             'from', c.status, 'to', _status,
                             'approved_amount', _approved_amount));
END $$;
REVOKE ALL ON FUNCTION public.set_policy_claim_status(
  uuid, text, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_policy_claim_status(
  uuid, text, numeric, text) TO authenticated;


CREATE OR REPLACE FUNCTION public.release_policy_claim_remainder(
  _claim uuid, _mode text, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  c public.policy_claims%ROWTYPE; a record; v_remainder numeric;
  v_total numeric := 0;
BEGIN
  IF NOT public.policy_is_admin(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can release a claim remainder';
  END IF;
  IF _mode NOT IN ('release','reject','writeoff') THEN
    RAISE EXCEPTION 'Choose release, reject or writeoff';
  END IF;
  IF trim(coalesce(_reason, '')) = '' THEN
    RAISE EXCEPTION 'Write the reason';
  END IF;
  SELECT * INTO c FROM public.policy_claims
   WHERE id = _claim FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Claim not found'; END IF;
  IF c.status IN ('draft','rejected','closed') THEN
    RAISE EXCEPTION 'This claim has no releasable remainder';
  END IF;
  v_remainder := coalesce(c.approved_amount, c.total_amount)
                 - c.received_amount;
  IF v_remainder < 0 THEN
    RAISE EXCEPTION 'Received exceeds approved on this claim';
  END IF;
  -- Unapproved excess (total - approved) is also remainder.
  v_remainder := v_remainder
    + greatest(c.total_amount
               - coalesce(c.approved_amount, c.total_amount), 0);
  IF v_remainder <= 0 THEN
    RAISE EXCEPTION 'This claim has no remainder';
  END IF;
  FOR a IN
    SELECT * FROM public.policy_accruals
     WHERE claim_id = _claim AND brand_received_amount < amount
     ORDER BY sale_date, created_at, id FOR UPDATE
  LOOP
    v_total := v_total + (a.amount - a.brand_received_amount);
    IF _mode = 'release' THEN
      UPDATE public.policy_accruals
         SET claim_id = NULL,
             status = CASE WHEN brand_received_amount > 0
                                OR paid_out_amount > 0
                           THEN 'partial' ELSE 'pending' END,
             flagged = true,
             flag_reason = 'Claim remainder released: '
                           || trim(_reason),
             updated_at = now()
       WHERE id = a.id;
    ELSIF a.brand_received_amount > 0 THEN
      -- Split: received part stays, remainder becomes rejected
      -- (write-off also books the loss settlement).
      INSERT INTO public.policy_accruals (
        policy_id, sale_id, sale_item_id, imei, branch_id, brand,
        beneficiary, funder, sr_user_id, retailer_id, customer_id,
        amount, settled_amount, status, cashback_given,
        cashback_method, cashback_given_on, sale_date, note,
        sr_route, flagged, flag_reason, created_by)
      VALUES (a.policy_id, a.sale_id, a.sale_item_id, a.imei,
        a.branch_id, a.brand, a.beneficiary, a.funder, a.sr_user_id,
        a.retailer_id, a.customer_id,
        a.amount - a.brand_received_amount, 0, 'rejected',
        a.cashback_given, a.cashback_method, a.cashback_given_on,
        a.sale_date,
        coalesce(a.note || ' · ', '') || 'Claim remainder '
          || _mode || ': ' || trim(_reason),
        a.sr_route, true, 'Claim remainder ' || _mode, auth.uid());
      IF _mode = 'writeoff' THEN
        INSERT INTO public.policy_settlements
          (accrual_id, claim_id, amount, method, kind, reason,
           created_by)
        VALUES (a.id, _claim, a.amount - a.brand_received_amount,
                'adjustment', 'writeoff_loss', trim(_reason),
                auth.uid());
      END IF;
      UPDATE public.policy_accruals
         SET amount = brand_received_amount,
             paid_out_amount = least(paid_out_amount,
                                     brand_received_amount),
             settled_amount = brand_received_amount,
             status = 'received', updated_at = now()
       WHERE id = a.id;
    ELSE
      IF _mode = 'writeoff' THEN
        INSERT INTO public.policy_settlements
          (accrual_id, claim_id, amount, method, kind, reason,
           created_by)
        VALUES (a.id, _claim, a.amount, 'adjustment',
                'writeoff_loss', trim(_reason), auth.uid());
      END IF;
      UPDATE public.policy_accruals
         SET status = 'rejected', claim_id = NULL,
             note = coalesce(note || ' · ', '') || 'Claim remainder '
                    || _mode || ': ' || trim(_reason),
             updated_at = now()
       WHERE id = a.id;
    END IF;
  END LOOP;
  UPDATE public.policy_claims
     SET approved_amount = received_amount,
         status = CASE WHEN received_amount > 0 THEN 'closed'
                       WHEN _mode = 'release' THEN 'closed'
                       ELSE 'rejected' END,
         note = coalesce(note || ' · ', '') || 'Remainder ' || _mode
                || ': ' || trim(_reason),
         updated_at = now()
   WHERE id = _claim;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'release_policy_claim_remainder',
    jsonb_build_object('claim', _claim, 'claim_no', c.claim_no,
      'mode', _mode, 'remainder', v_total, 'reason', trim(_reason)));
  RETURN jsonb_build_object('claim_no', c.claim_no, 'mode', _mode,
                            'remainder', v_total);
END $$;
REVOKE ALL ON FUNCTION public.release_policy_claim_remainder(
  uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_policy_claim_remainder(
  uuid, text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.reclaim_rejected_accrual(
  _accrual uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE a public.policy_accruals%ROWTYPE;
BEGIN
  IF NOT public.policy_is_admin(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can re-claim an accrual';
  END IF;
  SELECT * INTO a FROM public.policy_accruals
   WHERE id = _accrual FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Accrual not found'; END IF;
  IF a.status <> 'rejected' THEN
    RAISE EXCEPTION 'Only a rejected accrual can be re-claimed';
  END IF;
  BEGIN
    UPDATE public.policy_accruals
       SET status = CASE WHEN brand_received_amount > 0
                              OR paid_out_amount > 0
                         THEN 'partial' ELSE 'pending' END,
           claim_id = NULL, flagged = false, flag_reason = NULL,
           updated_at = now()
     WHERE id = _accrual;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION
      'A newer accrual already covers this IMEI/item for the policy';
  END;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'reclaim_rejected_accrual',
    jsonb_build_object('accrual', _accrual, 'amount', a.amount));
END $$;
REVOKE ALL ON FUNCTION public.reclaim_rejected_accrual(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reclaim_rejected_accrual(uuid)
  TO authenticated;

DROP FUNCTION IF EXISTS public.record_policy_bank_receipt(
  uuid, numeric, text, text, text, date, uuid);
CREATE OR REPLACE FUNCTION public.record_policy_bank_receipt(
  _claim uuid, _amount numeric, _method text DEFAULT 'bank',
  _reference text DEFAULT NULL, _bank_account text DEFAULT NULL,
  _received_on date DEFAULT NULL,
  _bank_account_id uuid DEFAULT NULL,
  _override_reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  c public.policy_claims%ROWTYPE;
  ba public.brand_bank_accounts%ROWTYPE;
  v_cap numeric; v_left numeric; a record; v_take numeric;
  v_method text := coalesce(nullif(_method, ''), 'bank');
  v_settle uuid; v_tx uuid;
BEGIN
  IF NOT public.policy_is_admin(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can record bank receipts';
  END IF;
  SELECT * INTO c FROM public.policy_claims
   WHERE id = _claim FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Claim not found'; END IF;
  IF c.status IN ('draft','rejected','closed') THEN
    RAISE EXCEPTION 'Submit the claim before recording a receipt';
  END IF;
  IF coalesce(_amount, 0) <= 0 THEN
    RAISE EXCEPTION 'Receipt amount must be greater than zero';
  END IF;
  IF _bank_account_id IS NOT NULL THEN
    SELECT * INTO ba FROM public.brand_bank_accounts
     WHERE id = _bank_account_id AND active;
    IF NOT FOUND THEN RAISE EXCEPTION 'Brand bank account not found'; END IF;
    IF lower(trim(ba.brand)) <> lower(trim(c.brand)) THEN
      RAISE EXCEPTION
        'This bank account belongs to %, not %', ba.brand, c.brand;
    END IF;
  END IF;
  IF (v_method <> 'bank' OR _bank_account_id IS NULL)
     AND trim(coalesce(_override_reason, '')) = '' THEN
    RAISE EXCEPTION
      'Brand money must land in the brand bank account (method bank + account) — or write an override reason';
  END IF;
  IF _received_on IS NOT NULL
     AND _received_on > (now() AT TIME ZONE 'Asia/Dhaka')::date THEN
    RAISE EXCEPTION 'Receipt date cannot be in the future';
  END IF;
  v_cap := coalesce(c.approved_amount, c.total_amount)
           - c.received_amount;
  IF _amount > v_cap THEN
    RAISE EXCEPTION
      'Receipt % is more than the outstanding % on this claim',
      _amount, v_cap;
  END IF;
  INSERT INTO public.policy_settlements (
    claim_id, amount, method, reference, kind, settled_on, reason,
    created_by)
  VALUES (_claim, _amount, v_method,
          nullif(trim(coalesce(_reference, '')), ''),
          'brand_receipt',
          coalesce(_received_on,
                   (now() AT TIME ZONE 'Asia/Dhaka')::date),
          nullif(trim(coalesce(_override_reason, '')), ''),
          auth.uid())
  RETURNING id INTO v_settle;
  v_left := _amount;
  FOR a IN
    SELECT * FROM public.policy_accruals
     WHERE claim_id = _claim
       AND status IN ('submitted','approved','partial')
       AND brand_received_amount < amount
     ORDER BY sale_date, created_at, id
     FOR UPDATE
  LOOP
    EXIT WHEN v_left <= 0;
    v_take := least(a.amount - a.brand_received_amount, v_left);
    UPDATE public.policy_accruals
       SET brand_received_amount = brand_received_amount + v_take,
           settled_amount = greatest(settled_amount,
             least(amount, brand_received_amount + v_take)),
           status = CASE
             WHEN brand_received_amount + v_take >= amount
                  AND (beneficiary IN
                         ('dealer_house','shop_owner','customer')
                       OR paid_out_amount >= amount)
               THEN 'received' ELSE 'partial' END,
           updated_at = now()
     WHERE id = a.id;
    v_tx := public.policy_post_transaction(
      a.branch_id, 'income', 'Policy brand receipt', v_take,
      v_method, 'Brand policy receipt ' || c.claim_no, v_settle);
    v_left := v_left - v_take;
  END LOOP;
  IF v_left > 0 THEN
    RAISE EXCEPTION
      'Receipt exceeds the unreceived accruals on this claim';
  END IF;
  UPDATE public.policy_claims
     SET received_amount = received_amount + _amount,
         bank_account_id = coalesce(_bank_account_id, bank_account_id),
         bank_account = coalesce(
           CASE WHEN _bank_account_id IS NOT NULL
                THEN ba.bank_name || ' · ' || ba.account_number
                ELSE nullif(trim(coalesce(_bank_account, '')), '')
           END, bank_account),
         bank_ref = coalesce(
           nullif(trim(coalesce(_reference, '')), ''), bank_ref),
         received_on = coalesce(_received_on,
           (now() AT TIME ZONE 'Asia/Dhaka')::date),
         status = CASE WHEN received_amount + _amount
                            >= coalesce(approved_amount, total_amount)
                       THEN 'received' ELSE 'partial' END,
         updated_at = now()
   WHERE id = _claim
  RETURNING * INTO c;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'record_policy_bank_receipt',
          jsonb_build_object('claim', _claim, 'claim_no', c.claim_no,
                             'amount', _amount, 'method', _method,
                             'reference', _reference));
  RETURN jsonb_build_object('claim_no', c.claim_no,
                            'received', c.received_amount,
                            'status', c.status,
                            'outstanding',
                            coalesce(c.approved_amount, c.total_amount)
                            - c.received_amount);
END $$;
REVOKE ALL ON FUNCTION public.record_policy_bank_receipt(
  uuid, numeric, text, text, text, date, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_policy_bank_receipt(
  uuid, numeric, text, text, text, date, uuid, text) TO authenticated;


CREATE OR REPLACE FUNCTION public.settle_policy_accrual(
  _accrual uuid, _amount numeric, _method text, _reference text,
  _kind text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  a public.policy_accruals%ROWTYPE;
  v_tx uuid; v_method text; v_kind text; v_cap numeric;
BEGIN
  IF NOT public.policy_is_admin(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can settle accruals';
  END IF;
  IF _kind NOT IN ('brand_receipt','sr_payout','retailer_adjustment') THEN
    RAISE EXCEPTION 'Invalid settlement kind';
  END IF;
  SELECT * INTO a FROM public.policy_accruals
   WHERE id = _accrual FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Accrual not found'; END IF;
  IF a.status IN ('rejected','reversed') THEN
    RAISE EXCEPTION 'This accrual is % and cannot be settled', a.status;
  END IF;
  v_kind := CASE WHEN a.sr_route = 'direct_brand'
                      AND _kind = 'sr_payout'
                 THEN 'brand_direct_sr' ELSE _kind END;
  v_cap := CASE WHEN _kind = 'brand_receipt'
                THEN a.amount - a.brand_received_amount
                ELSE a.amount - a.paid_out_amount END;
  IF coalesce(_amount, 0) <= 0 OR _amount > v_cap THEN
    RAISE EXCEPTION 'Amount must be within the outstanding %', v_cap;
  END IF;
  v_method := CASE WHEN a.sr_route = 'direct_brand'
                   THEN 'adjustment'
                   ELSE coalesce(nullif(_method, ''), 'cash') END;
  IF _kind = 'brand_receipt' AND v_method <> 'bank'
     AND trim(coalesce(_reference, '')) = '' THEN
    RAISE EXCEPTION
      'Brand receipt must be bank, or write the override reason as reference';
  END IF;
  IF v_kind <> 'brand_direct_sr' AND v_method <> 'adjustment' THEN
    v_tx := public.policy_post_transaction(
      a.branch_id,
      CASE WHEN _kind = 'brand_receipt' THEN 'income'
           ELSE 'expense' END,
      CASE WHEN _kind = 'brand_receipt'
             THEN 'Policy brand receipt'
           WHEN _kind = 'sr_payout' AND a.funder = 'brand'
             THEN 'Policy SR payout (brand)'
           WHEN _kind = 'sr_payout'
             THEN 'Policy SR payout (dealer)'
           WHEN a.funder = 'brand'
             THEN 'Policy retailer adjustment (brand)'
           ELSE 'Policy retailer adjustment (dealer)' END,
      _amount, v_method,
      'Policy ' || _kind || ' ' || coalesce(a.imei, ''), a.id);
  END IF;
  INSERT INTO public.policy_settlements (
    accrual_id, amount, method, reference, kind, transaction_id,
    created_by)
  VALUES (_accrual, _amount, v_method,
          nullif(trim(coalesce(_reference, '')), ''), v_kind, v_tx,
          auth.uid());
  UPDATE public.policy_accruals
     SET brand_received_amount = brand_received_amount
           + CASE WHEN _kind = 'brand_receipt'
                       OR v_kind = 'brand_direct_sr'
                  THEN _amount ELSE 0 END,
         paid_out_amount = paid_out_amount
           + CASE WHEN _kind IN ('sr_payout','retailer_adjustment')
                  THEN _amount ELSE 0 END,
         settled_amount = least(amount, greatest(
           brand_received_amount
             + CASE WHEN _kind = 'brand_receipt'
                         OR v_kind = 'brand_direct_sr'
                    THEN _amount ELSE 0 END,
           paid_out_amount
             + CASE WHEN _kind IN ('sr_payout',
                                   'retailer_adjustment')
                    THEN _amount ELSE 0 END)),
         status = CASE
           WHEN funder = 'brand' AND sr_route <> 'direct_brand'
                AND brand_received_amount
                    + CASE WHEN _kind = 'brand_receipt'
                           THEN _amount ELSE 0 END >= amount
                AND (beneficiary IN
                       ('dealer_house','shop_owner','customer')
                     OR paid_out_amount
                        + CASE WHEN _kind IN
                                 ('sr_payout','retailer_adjustment')
                               THEN _amount ELSE 0 END >= amount)
             THEN 'received'
           WHEN paid_out_amount
                + CASE WHEN _kind IN
                         ('sr_payout','retailer_adjustment')
                       THEN _amount ELSE 0 END >= amount
                AND (funder <> 'brand'
                     OR sr_route = 'direct_brand')
             THEN 'settled'
           ELSE 'partial' END,
         updated_at = now()
   WHERE id = _accrual
  RETURNING * INTO a;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'settle_policy_accrual',
          jsonb_build_object('accrual', _accrual, 'amount', _amount,
                             'kind', _kind, 'method', _method));
  RETURN jsonb_build_object('status', a.status,
    'brand_received_amount', a.brand_received_amount,
    'paid_out_amount', a.paid_out_amount,
    'outstanding', a.amount - a.brand_received_amount,
    'payable_outstanding', a.amount - a.paid_out_amount);
END $$;
REVOKE ALL ON FUNCTION public.settle_policy_accrual(
  uuid, numeric, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.settle_policy_accrual(
  uuid, numeric, text, text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.reject_or_writeoff_accrual(
  _accrual uuid, _kind text, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE a public.policy_accruals%ROWTYPE; v_left numeric;
BEGIN
  IF NOT public.policy_is_admin(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can reject or write off';
  END IF;
  IF trim(coalesce(_reason, '')) = '' THEN
    RAISE EXCEPTION 'Write the reason';
  END IF;
  SELECT * INTO a FROM public.policy_accruals
   WHERE id = _accrual FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Accrual not found'; END IF;
  IF a.status IN ('rejected','reversed','settled','received') THEN
    RAISE EXCEPTION 'This accrual is already %', a.status;
  END IF;
  v_left := a.amount - greatest(a.brand_received_amount,
                                a.paid_out_amount);
  IF v_left <= 0 THEN
    RAISE EXCEPTION 'Nothing left to reject or write off on this accrual';
  END IF;
  IF _kind = 'writeoff' THEN
    INSERT INTO public.policy_settlements (
      accrual_id, amount, method, kind, reason, created_by)
    VALUES (_accrual, v_left, 'adjustment', 'writeoff_loss',
            trim(_reason), auth.uid());
    UPDATE public.policy_accruals
       SET settled_amount = amount,
           status = CASE WHEN brand_received_amount > 0
                         THEN 'received' ELSE 'settled' END,
           note = coalesce(note || ' · ', '') || 'Write-off: '
                  || trim(_reason),
           updated_at = now()
     WHERE id = _accrual;
  ELSIF _kind = 'rejected' THEN
    UPDATE public.policy_accruals
       SET status = 'rejected',
           note = coalesce(note || ' · ', '') || 'Rejected: '
                  || trim(_reason),
           updated_at = now()
     WHERE id = _accrual;
  ELSE
    RAISE EXCEPTION 'Invalid kind';
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'reject_or_writeoff_accrual',
          jsonb_build_object('accrual', _accrual, 'kind', _kind,
                             'amount', v_left, 'reason', trim(_reason)));
END $$;
REVOKE ALL ON FUNCTION public.reject_or_writeoff_accrual(
  uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reject_or_writeoff_accrual(
  uuid, text, text) TO authenticated;


CREATE OR REPLACE FUNCTION public.approve_income_recognition(
  _claim uuid DEFAULT NULL, _accrual uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  c public.policy_claims%ROWTYPE;
  a record; v_increment numeric := 0; v_take numeric;
  v_has_bank boolean;
BEGIN
  IF NOT public.policy_has_role(auth.uid(), ARRAY['super_admin']) THEN
    RAISE EXCEPTION
      'Only Super Admin can approve income recognition';
  END IF;
  IF _claim IS NOT NULL THEN
    SELECT * INTO c FROM public.policy_claims
     WHERE id = _claim FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Claim not found'; END IF;
    SELECT EXISTS (
      SELECT 1 FROM public.policy_settlements st
       WHERE st.claim_id = _claim AND st.kind = 'brand_receipt'
         AND (st.method = 'bank' OR c.bank_account_id IS NOT NULL))
      INTO v_has_bank;
    IF c.received_amount <= 0 OR NOT v_has_bank THEN
      RAISE EXCEPTION
        'Income can be recognised only after brand money arrives in the bank';
    END IF;
    FOR a IN
      SELECT * FROM public.policy_accruals
       WHERE claim_id = _claim AND funder = 'brand'
         AND beneficiary IN ('dealer_house','shop_owner')
         AND brand_received_amount > income_recognized_amount
       ORDER BY sale_date, created_at, id FOR UPDATE
    LOOP
      v_take := a.brand_received_amount - a.income_recognized_amount;
      UPDATE public.policy_accruals
         SET income_recognized_amount = brand_received_amount,
             income_recognized_at = now(),
             income_recognized_by = auth.uid(), updated_at = now()
       WHERE id = a.id;
      INSERT INTO public.policy_income_recognitions
        (claim_id, accrual_id, amount, recognized_by)
      VALUES (_claim, a.id, v_take, auth.uid());
      v_increment := v_increment + v_take;
    END LOOP;
    IF v_increment <= 0 THEN
      RAISE EXCEPTION
        'No new dealer-house/shop-owner income to recognise on this claim (already recognised, or beneficiary is SR/retailer/customer)';
    END IF;
    UPDATE public.policy_claims
       SET income_recognized_amount =
             income_recognized_amount + v_increment,
           income_recognized_at = now(),
           income_recognized_by = auth.uid(), updated_at = now()
     WHERE id = _claim;
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'approve_income_recognition',
            jsonb_build_object('claim', _claim, 'claim_no', c.claim_no,
                               'amount', v_increment));
    RETURN jsonb_build_object('claim_no', c.claim_no,
                              'recognized', v_increment);
  ELSIF _accrual IS NOT NULL THEN
    SELECT * INTO a FROM public.policy_accruals
     WHERE id = _accrual FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Accrual not found'; END IF;
    IF a.funder <> 'brand'
       OR a.beneficiary NOT IN ('dealer_house','shop_owner') THEN
      RAISE EXCEPTION
        'Only brand-funded dealer-house / shop-owner incentive is recognised as income';
    END IF;
    SELECT EXISTS (
      SELECT 1 FROM public.policy_settlements st
       WHERE st.kind = 'brand_receipt' AND st.method = 'bank'
         AND (st.accrual_id = _accrual
              OR (a.claim_id IS NOT NULL
                  AND st.claim_id = a.claim_id)))
      INTO v_has_bank;
    IF a.brand_received_amount <= 0 OR NOT v_has_bank THEN
      RAISE EXCEPTION
        'Income can be recognised only after brand money arrives in the bank';
    END IF;
    v_increment := a.brand_received_amount
                   - a.income_recognized_amount;
    IF v_increment <= 0 THEN
      RAISE EXCEPTION 'This income is already recognised';
    END IF;
    UPDATE public.policy_accruals
       SET income_recognized_amount = brand_received_amount,
           income_recognized_at = now(),
           income_recognized_by = auth.uid(), updated_at = now()
     WHERE id = _accrual;
    INSERT INTO public.policy_income_recognitions
      (claim_id, accrual_id, amount, recognized_by)
    VALUES (a.claim_id, _accrual, v_increment, auth.uid());
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'approve_income_recognition',
            jsonb_build_object('accrual', _accrual,
                               'amount', v_increment));
    RETURN jsonb_build_object('accrual', _accrual,
                              'recognized', v_increment);
  END IF;
  RAISE EXCEPTION 'Choose a claim or an accrual';
END $$;
REVOKE ALL ON FUNCTION public.approve_income_recognition(uuid, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_income_recognition(uuid, uuid)
  TO authenticated;


CREATE OR REPLACE FUNCTION public.policy_reverse_on_sale_return()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE a record; v_recovery numeric;
BEGIN
  IF NEW.status = 'returned' AND OLD.status IS DISTINCT FROM 'returned' THEN
    FOR a IN
      SELECT * FROM public.policy_accruals
       WHERE sale_id = NEW.id AND status <> 'reversed'
       FOR UPDATE
    LOOP
      -- Un-recognise recognised income (negative recognition row).
      IF a.income_recognized_amount > 0 THEN
        INSERT INTO public.policy_income_recognitions
          (claim_id, accrual_id, amount, recognized_by)
        VALUES (a.claim_id, a.id, -a.income_recognized_amount,
                auth.uid());
      END IF;
      -- Money already out / received on a returned sale is a
      -- recovery to chase, flagged with the amount.
      v_recovery := greatest(a.paid_out_amount
                             - a.brand_received_amount, 0)
        + CASE WHEN a.cashback_given
                    AND a.brand_received_amount > 0
               THEN a.brand_received_amount ELSE 0 END;
      IF v_recovery > 0 THEN
        INSERT INTO public.policy_settlements
          (accrual_id, claim_id, amount, method, kind, reason,
           created_by)
        VALUES (a.id, a.claim_id, v_recovery, 'adjustment',
                'recovery',
                'Sale returned — recover cashback/payout or repay brand',
                auth.uid());
      END IF;
      UPDATE public.policy_accruals
         SET status = 'reversed',
             income_recognized_amount = 0,
             income_recognized_at = NULL,
             income_recognized_by = NULL,
             flagged = true,
             flag_reason = 'Sale returned'
               || CASE WHEN v_recovery > 0
                       THEN ' — recovery due ' || v_recovery::text
                       ELSE '' END
               || CASE WHEN a.claim_id IS NOT NULL
                            AND a.brand_received_amount > 0
                       THEN ' — claim variance: brand already paid'
                       ELSE '' END,
             note = coalesce(note || ' · ', '')
                    || 'Auto-reversed: sale returned',
             updated_at = now()
       WHERE id = a.id;
    END LOOP;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.policy_reverse_on_sale_return()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS tr_policy_reverse_on_sale_return
  ON public.sales;
CREATE TRIGGER tr_policy_reverse_on_sale_return
  AFTER UPDATE OF status ON public.sales
  FOR EACH ROW EXECUTE FUNCTION public.policy_reverse_on_sale_return();

-- Sale delete: reverse accruals before the sale row goes (FK would
-- SET NULL and orphan them). Edit: flag accruals for variance check.
CREATE OR REPLACE FUNCTION public.policy_reverse_on_sale_delete()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  UPDATE public.policy_accruals
     SET status = 'reversed', flagged = true,
         flag_reason = 'Sale deleted — check recovery / claim variance',
         note = coalesce(note || ' · ', '')
                || 'Auto-reversed: sale deleted',
         updated_at = now()
   WHERE sale_id = OLD.id AND status <> 'reversed';
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION public.policy_reverse_on_sale_delete()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS tr_policy_reverse_on_sale_delete
  ON public.sales;
CREATE TRIGGER tr_policy_reverse_on_sale_delete
  BEFORE DELETE ON public.sales
  FOR EACH ROW EXECUTE FUNCTION public.policy_reverse_on_sale_delete();

CREATE OR REPLACE FUNCTION public.policy_centre(
  _branch uuid DEFAULT NULL, _from date DEFAULT NULL,
  _to date DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_admin boolean := public.policy_is_admin(auth.uid());
  v_manager boolean := public.policy_has_role(
                         auth.uid(), ARRAY['branch_manager']);
  v_sr boolean := public.policy_has_role(auth.uid(), ARRAY['sr']);
  v_branch uuid := _branch;
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_from date := coalesce(_from, date_trunc('month',
                    (now() AT TIME ZONE 'Asia/Dhaka'))::date);
  v_to date := coalesce(_to, v_today);
  v jsonb;
BEGIN
  IF NOT (v_admin OR v_manager OR v_sr) THEN
    RAISE EXCEPTION 'Policy centre is not available for your role';
  END IF;
  IF v_manager AND NOT v_admin THEN
    v_branch := public.user_branch(auth.uid());
    IF v_branch IS NULL THEN
      RAISE EXCEPTION 'No branch is assigned to your account';
    END IF;
  END IF;

  WITH acc AS (
    SELECT a.* FROM public.policy_accruals a
     WHERE (v_admin AND (v_branch IS NULL OR a.branch_id = v_branch))
        OR (v_manager AND NOT v_admin AND a.branch_id = v_branch)
        OR (v_sr AND NOT v_admin AND NOT v_manager
            AND a.sr_user_id = auth.uid())
  ),
  open_acc AS (
    SELECT * FROM acc
     WHERE status IN ('pending','submitted','approved','partial')
  )
  SELECT jsonb_build_object(
    'today', v_today,
    'from', v_from, 'to', v_to,
    'accruals_truncated', (SELECT count(*) FROM acc) > 5000,
    'accruals_total', (SELECT count(*) FROM acc),
    'is_admin', v_admin,
    'summary', jsonb_build_object(
      'brand_receivable', coalesce((SELECT sum(amount - brand_received_amount)
        FROM open_acc WHERE funder = 'brand'
          AND sr_route <> 'direct_brand'), 0),
      'sr_direct_pending', coalesce((SELECT sum(amount - paid_out_amount)
        FROM open_acc WHERE sr_route = 'direct_brand'), 0),
      'flagged_count', (SELECT count(*) FROM acc WHERE flagged
        AND status IN ('pending','submitted','approved','partial')),
      'overdue_claims', CASE WHEN v_admin THEN coalesce((
        SELECT count(*) FROM public.policy_claims
         WHERE due_date IS NOT NULL AND due_date < v_today
           AND status IN ('submitted','approved','partial')
           AND coalesce(approved_amount, total_amount)
               > received_amount), 0) ELSE 0 END,
      'overdue_claim_amount', CASE WHEN v_admin THEN coalesce((
        SELECT sum(coalesce(approved_amount, total_amount)
                   - received_amount)
          FROM public.policy_claims
         WHERE due_date IS NOT NULL AND due_date < v_today
           AND status IN ('submitted','approved','partial')), 0)
        ELSE 0 END,
      'income_recognized', CASE WHEN v_admin THEN coalesce((
        SELECT sum(income_recognized_amount) FROM acc
         WHERE beneficiary IN ('dealer_house','shop_owner')), 0)
        ELSE 0 END,
      'income_pending_approval', CASE WHEN v_admin THEN coalesce((
        SELECT sum(brand_received_amount - income_recognized_amount)
          FROM acc
         WHERE funder = 'brand'
           AND beneficiary IN ('dealer_house','shop_owner')
           AND brand_received_amount > income_recognized_amount), 0)
        ELSE 0 END,
      'cashback_outstanding', coalesce((
        SELECT sum(amount - brand_received_amount) FROM open_acc
         WHERE cashback_given AND funder = 'brand'), 0),
      'sr_payable', coalesce((SELECT sum(
          greatest(least(brand_received_amount, amount)
                   - paid_out_amount, 0))
        FROM acc WHERE beneficiary IN ('sr','salesman')
          AND sr_route <> 'direct_brand'
          AND status NOT IN ('reversed','rejected')), 0),
      'sr_payable_unfunded', coalesce((SELECT sum(
          greatest(amount - paid_out_amount
                   - greatest(least(brand_received_amount, amount)
                              - paid_out_amount, 0), 0))
        FROM acc WHERE beneficiary IN ('sr','salesman')
          AND sr_route <> 'direct_brand' AND funder = 'brand'
          AND status NOT IN ('reversed','rejected')), 0),
      'retailer_payable', coalesce((SELECT sum(amount - paid_out_amount)
        FROM acc WHERE beneficiary = 'retailer'
          AND status NOT IN ('reversed','rejected')), 0),
      'pending_count', (SELECT count(*) FROM open_acc),
      'received_this_month', CASE WHEN v_admin THEN coalesce((
        SELECT sum(st.amount) FROM public.policy_settlements st
         WHERE st.kind = 'brand_receipt'
           AND st.settled_on >= date_trunc('month', v_today)::date), 0)
        ELSE 0 END,
      'written_off_total', coalesce((SELECT sum(st.amount)
        FROM public.policy_settlements st
        JOIN acc ON acc.id = st.accrual_id
       WHERE st.kind = 'writeoff_loss'), 0),
      'rejected_total', coalesce((SELECT sum(amount) FROM acc
        WHERE status = 'rejected'), 0),
      'ageing', jsonb_build_object(
        'd0_30', coalesce((SELECT sum(amount - settled_amount)
          FROM open_acc WHERE funder = 'brand'
            AND sr_route <> 'direct_brand'
            AND v_today - sale_date <= 30), 0),
        'd31_60', coalesce((SELECT sum(amount - settled_amount)
          FROM open_acc WHERE funder = 'brand'
            AND sr_route <> 'direct_brand'
            AND v_today - sale_date BETWEEN 31 AND 60), 0),
        'd61_90', coalesce((SELECT sum(amount - settled_amount)
          FROM open_acc WHERE funder = 'brand'
            AND sr_route <> 'direct_brand'
            AND v_today - sale_date BETWEEN 61 AND 90), 0),
        'd90_plus', coalesce((SELECT sum(amount - settled_amount)
          FROM open_acc WHERE funder = 'brand'
            AND sr_route <> 'direct_brand'
            AND v_today - sale_date > 90), 0)),
      'by_brand', coalesce((SELECT jsonb_agg(jsonb_build_object(
          'brand', brand, 'receivable', receivable,
          'accruals', n) ORDER BY receivable DESC)
        FROM (SELECT brand, sum(amount - brand_received_amount) AS receivable,
                     count(*) AS n
                FROM open_acc WHERE funder = 'brand'
                 AND sr_route <> 'direct_brand'
               GROUP BY brand) b), '[]'::jsonb),
      'by_beneficiary', coalesce((SELECT jsonb_agg(jsonb_build_object(
          'beneficiary', beneficiary, 'open_amount', open_amount,
          'accruals', n) ORDER BY open_amount DESC)
        FROM (SELECT beneficiary,
                     sum(amount - greatest(brand_received_amount, paid_out_amount)) AS open_amount,
                     count(*) AS n
                FROM open_acc GROUP BY beneficiary) b), '[]'::jsonb)
    ),
    -- Profit incl. policy + retailer margin (admin only; retailer
    -- margin is counted WITHIN profit and shown separately, never
    -- deducted — the client helper profitWithPolicy does the math).
    'profit', CASE WHEN NOT v_admin THEN NULL ELSE jsonb_build_object(
      'revenue', coalesce((SELECT sum(total) FROM public.sales
        WHERE status <> 'returned'
          AND (v_branch IS NULL OR branch_id = v_branch)
          AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
              BETWEEN v_from AND v_to), 0),
      'cogs', coalesce((SELECT sum(ii.purchase_price)
        FROM public.sale_items si
        JOIN public.sales s ON s.id = si.sale_id
        JOIN public.inventory_items ii ON ii.id = si.item_id
       WHERE s.status <> 'returned'
         AND (v_branch IS NULL OR s.branch_id = v_branch)
         AND (s.created_at AT TIME ZONE 'Asia/Dhaka')::date
             BETWEEN v_from AND v_to), 0),
      'retailer_margin', coalesce((SELECT sum(discount)
        FROM public.sales
       WHERE status <> 'returned' AND sale_type = 'retailer_credit'
         AND (v_branch IS NULL OR branch_id = v_branch)
         AND (created_at AT TIME ZONE 'Asia/Dhaka')::date
             BETWEEN v_from AND v_to), 0),
      'policy_income', coalesce((SELECT sum(r.amount)
        FROM public.policy_income_recognitions r
        JOIN acc ON acc.id = r.accrual_id
       WHERE (r.created_at AT TIME ZONE 'Asia/Dhaka')::date
             BETWEEN v_from AND v_to), 0),
      'pending_policy_income', coalesce((SELECT sum(amount - brand_received_amount)
        FROM acc
       WHERE funder = 'brand'
         AND beneficiary IN ('dealer_house','shop_owner')
         AND status IN ('pending','submitted','approved','partial')
         AND sale_date BETWEEN v_from AND v_to), 0)
        + coalesce((SELECT sum(brand_received_amount
                               - income_recognized_amount) FROM acc
       WHERE funder = 'brand'
         AND beneficiary IN ('dealer_house','shop_owner')
         AND brand_received_amount > income_recognized_amount), 0),
      'dealer_funded_cost', coalesce((SELECT sum(
          CASE WHEN cashback_given THEN amount
               ELSE paid_out_amount END) FROM acc
        WHERE funder = 'dealer_house'
          AND status NOT IN ('reversed','rejected')
          AND sale_date BETWEEN v_from AND v_to), 0),
      'cashback_given', coalesce((SELECT sum(amount) FROM acc
        WHERE cashback_given AND funder = 'brand'
          AND status NOT IN ('reversed','rejected')
          AND sale_date BETWEEN v_from AND v_to), 0),
      'brand_received', coalesce((SELECT sum(st.amount)
        FROM public.policy_settlements st
        LEFT JOIN public.policy_accruals ba ON ba.id = st.accrual_id
        LEFT JOIN public.policy_claims bc ON bc.id = st.claim_id
       WHERE st.kind = 'brand_receipt'
         AND st.settled_on BETWEEN v_from AND v_to
         AND (v_branch IS NULL OR ba.branch_id = v_branch
              OR bc.branch_id = v_branch OR bc.branch_id IS NULL)), 0),
      'writeoff_loss', coalesce((SELECT sum(st.amount)
        FROM public.policy_settlements st
        JOIN acc ON acc.id = st.accrual_id
       WHERE st.kind = 'writeoff_loss'
         AND st.settled_on BETWEEN v_from AND v_to), 0)
        + coalesce((SELECT sum(amount - brand_received_amount)
        FROM acc
       WHERE status = 'rejected' AND cashback_given
         AND funder = 'brand'
         AND sale_date BETWEEN v_from AND v_to
         AND NOT EXISTS (SELECT 1 FROM public.policy_settlements st
                          WHERE st.accrual_id = acc.id
                            AND st.kind = 'writeoff_loss')), 0)
    ) END,
    'policies', CASE WHEN v_sr AND NOT v_admin AND NOT v_manager
      THEN '[]'::jsonb ELSE coalesce((
      SELECT jsonb_agg(to_jsonb(p) ORDER BY p.brand, p.name)
        FROM (SELECT pm.*, b.name AS branch_name,
                     pr.brand AS product_brand, pr.model AS product_model
                FROM public.policy_master pm
                LEFT JOIN public.branches b ON b.id = pm.branch_id
                LEFT JOIN public.products pr ON pr.id = pm.product_id
               WHERE v_admin
                  OR (pm.active AND (pm.branch_id IS NULL
                                     OR pm.branch_id = v_branch))
               ORDER BY pm.brand, pm.name LIMIT 500) p), '[]'::jsonb) END,
    'accruals', coalesce((
      SELECT jsonb_agg(row_to_json(x) ORDER BY x.sale_date DESC,
                       x.created_at DESC)
        FROM (SELECT a.id, a.policy_id, pm.name AS policy_name,
                     pm.policy_type, a.sale_id, s.invoice_no,
                     a.sale_item_id, a.imei, a.branch_id,
                     b.name AS branch_name, a.brand, a.beneficiary,
                     a.funder, a.sr_user_id,
                     pf.full_name AS sr_name, a.retailer_id,
                     r.shop_name AS retailer_name, a.customer_id,
                     cu.name AS customer_name, cu.phone AS customer_phone,
                     a.sr_route, a.flagged, a.flag_reason,
                     a.proof_photo_url, a.proof_note,
                     a.income_recognized_at, a.amount,
                     a.settled_amount,
                     a.brand_received_amount, a.paid_out_amount,
                     a.income_recognized_amount,
                     a.amount - a.brand_received_amount AS outstanding,
                     a.amount - a.paid_out_amount
                       AS payable_outstanding,
                     a.status, a.cashback_given, a.cashback_method,
                     a.cashback_given_on, a.claim_id,
                     cl.claim_no, a.sale_date, a.note, a.created_at
                FROM acc a
                JOIN public.policy_master pm ON pm.id = a.policy_id
                LEFT JOIN public.sales s ON s.id = a.sale_id
                LEFT JOIN public.branches b ON b.id = a.branch_id
                LEFT JOIN public.profiles pf ON pf.id = a.sr_user_id
                LEFT JOIN public.retailers r ON r.id = a.retailer_id
                LEFT JOIN public.customers cu ON cu.id = a.customer_id
                LEFT JOIN public.policy_claims cl ON cl.id = a.claim_id
               ORDER BY a.sale_date DESC, a.created_at DESC
               LIMIT 5000) x), '[]'::jsonb),
    'claims', CASE WHEN NOT v_admin THEN '[]'::jsonb ELSE coalesce((
      SELECT jsonb_agg(row_to_json(x) ORDER BY x.created_at DESC)
        FROM (SELECT c.id, c.claim_no, c.brand, c.branch_id,
                     c.period_start, c.period_end, c.total_amount,
                     c.approved_amount, c.received_amount, c.status,
                     CASE WHEN c.bank_account IS NULL THEN NULL
                          ELSE '····' || right(
                            regexp_replace(c.bank_account, '\D', '', 'g'), 4)
                     END AS bank_account,
                     c.bank_ref, c.submitted_on, c.decided_on,
                     c.received_on, c.note, c.created_by, c.created_at,
                     c.updated_at, c.expected_days, c.due_date,
                     c.proof_note, c.attachment_urls,
                     c.income_recognized_at, c.income_recognized_by,
                     c.bank_account_id, c.income_recognized_amount,
                     b.name AS branch_name,
                     coalesce(c.approved_amount, c.total_amount)
                       - c.received_amount AS outstanding,
                     (SELECT count(*) FROM public.policy_accruals a
                       WHERE a.claim_id = c.id) AS accrual_count,
                     (c.due_date IS NOT NULL AND c.due_date < v_today
                      AND c.status IN ('submitted','approved',
                                       'partial')
                      AND coalesce(c.approved_amount, c.total_amount)
                          > c.received_amount) AS is_overdue,
                     CASE WHEN c.due_date IS NULL THEN NULL
                          ELSE v_today - c.due_date END AS days_overdue
                FROM public.policy_claims c
                LEFT JOIN public.branches b ON b.id = c.branch_id
               WHERE v_branch IS NULL OR c.branch_id = v_branch
                  OR c.branch_id IS NULL
               ORDER BY c.created_at DESC LIMIT 500) x),
      '[]'::jsonb) END,
    'settlements', coalesce((
      SELECT jsonb_agg(row_to_json(x) ORDER BY x.settled_on DESC,
                       x.created_at DESC)
        FROM (SELECT st.id, st.accrual_id, st.claim_id, cl.claim_no,
                     st.amount, st.method, st.reference, st.kind,
                     st.reason, st.settled_on, st.created_at,
                     a.brand, a.beneficiary, a.imei
                FROM public.policy_settlements st
                LEFT JOIN public.policy_accruals a
                       ON a.id = st.accrual_id
                LEFT JOIN public.policy_claims cl
                       ON cl.id = st.claim_id
               WHERE v_admin
                  OR a.id IN (SELECT id FROM acc)
               ORDER BY st.settled_on DESC, st.created_at DESC
               LIMIT 1000) x), '[]'::jsonb),
    'bank_accounts', CASE WHEN NOT v_admin THEN '[]'::jsonb
      ELSE coalesce((
      SELECT jsonb_agg(row_to_json(x) ORDER BY x.brand, x.bank_name)
        FROM (SELECT id, brand, bank_name, account_name,
                     '····' || right(regexp_replace(account_number, '\D', '', 'g'), 4) AS account_number, branch_name, active, note,
                     created_at
                FROM public.brand_bank_accounts
               ORDER BY brand, bank_name LIMIT 200) x),
      '[]'::jsonb) END,
    'recent_sales', CASE WHEN v_sr AND NOT v_admin AND NOT v_manager
      THEN '[]'::jsonb ELSE coalesce((
      SELECT jsonb_agg(row_to_json(x) ORDER BY x.created_at DESC)
        FROM (SELECT s.id, s.invoice_no, s.branch_id,
                     b.name AS branch_name, s.sale_type, s.total,
                     s.status, s.created_at, s.customer_id,
                     cu.name AS customer_name, s.retailer_id,
                     r.shop_name AS retailer_name,
                     (SELECT count(*) FROM public.policy_accruals a
                       WHERE a.sale_id = s.id
                         AND a.status <> 'reversed')
                       AS accrual_count
                FROM public.sales s
                LEFT JOIN public.branches b ON b.id = s.branch_id
                LEFT JOIN public.customers cu ON cu.id = s.customer_id
                LEFT JOIN public.retailers r ON r.id = s.retailer_id
               WHERE (v_branch IS NULL OR s.branch_id = v_branch)
               ORDER BY s.created_at DESC LIMIT 500) x),
      '[]'::jsonb) END
  ) INTO v;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION public.policy_centre(uuid, date, date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.policy_centre(uuid, date, date)
  TO authenticated;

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
                              'Retailer collection','Accessory sale',
                              'Customer due collection',
                              'Policy brand receipt',
                              'Policy recovery')),0)
      + coalesce((SELECT sum(r.amount)
                    FROM public.policy_income_recognitions r
                    JOIN public.policy_accruals pa
                      ON pa.id = r.accrual_id
                   WHERE (_branch IS NULL OR pa.branch_id = _branch)
                     AND (r.created_at AT TIME ZONE 'Asia/Dhaka')::date
                         BETWEEN v_from AND v_to), 0),
    'expenses_by_category', coalesce((SELECT jsonb_agg(
        jsonb_build_object('category', category, 'total', total)
        ORDER BY total DESC)
       FROM (SELECT category, sum(total) AS total FROM (
              SELECT category, total FROM tx_period
               WHERE kind='expense'
                 AND category NOT IN ('Purchase payment',
                   'Supplier advance','Sale refund','Reversal',
                   'HQ deposit','Retailer sale refund',
                   'Policy cashback (brand)',
                   'Policy SR payout (brand)',
                   'Policy retailer adjustment (brand)')
              UNION ALL
              SELECT 'Customer due write-off', sum(amount)
                FROM public.customer_collections
               WHERE kind = 'write_off' AND status = 'active'
                 AND (_branch IS NULL OR branch_id = _branch)
                 AND collected_on BETWEEN v_from AND v_to
              UNION ALL
              SELECT 'Policy write-off loss', sum(st.amount)
                FROM public.policy_settlements st
                JOIN public.policy_accruals pa
                  ON pa.id = st.accrual_id
               WHERE st.kind = 'writeoff_loss'
                 AND pa.funder = 'brand'
                 AND (_branch IS NULL OR pa.branch_id = _branch)
                 AND st.settled_on BETWEEN v_from AND v_to
             ) x WHERE total IS NOT NULL AND total <> 0
              GROUP BY category) e), '[]'::jsonb),
    'expenses_total', coalesce((SELECT sum(total) FROM tx_period
       WHERE kind='expense'
         AND category NOT IN ('Purchase payment','Supplier advance',
           'Sale refund','Reversal','HQ deposit',
           'Retailer sale refund','Policy cashback (brand)',
           'Policy SR payout (brand)',
           'Policy retailer adjustment (brand)')),0)
      + coalesce((SELECT sum(amount)
                    FROM public.customer_collections
                   WHERE kind = 'write_off' AND status = 'active'
                     AND (_branch IS NULL OR branch_id = _branch)
                     AND collected_on BETWEEN v_from AND v_to), 0)
      + coalesce((SELECT sum(st.amount)
                    FROM public.policy_settlements st
                    JOIN public.policy_accruals pa
                      ON pa.id = st.accrual_id
                   WHERE st.kind = 'writeoff_loss'
                     AND pa.funder = 'brand'
                     AND (_branch IS NULL OR pa.branch_id = _branch)
                     AND st.settled_on BETWEEN v_from AND v_to), 0),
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
    'customer_credit_receivable', coalesce((SELECT
        sum(public.customer_sale_due(s.id))
       FROM public.sales s
      WHERE s.sale_type = 'customer_credit' AND s.status = 'completed'
        AND (_branch IS NULL OR s.branch_id = _branch)),0),
    'customer_writeoff_expense', coalesce((SELECT sum(amount)
       FROM public.customer_collections
      WHERE kind = 'write_off' AND status = 'active'
        AND (_branch IS NULL OR branch_id = _branch)
        AND collected_on BETWEEN v_from AND v_to),0),
    'policy_brand_receivable', coalesce((SELECT
        sum(amount - brand_received_amount)
       FROM public.policy_accruals
      WHERE funder = 'brand' AND sr_route <> 'direct_brand'
        AND status IN ('pending','submitted','approved','partial')
        AND (_branch IS NULL OR branch_id = _branch)),0),
    'policy_payable', coalesce((SELECT
        sum(greatest(amount - paid_out_amount, 0))
       FROM public.policy_accruals
      WHERE beneficiary IN ('sr','salesman','retailer')
        AND sr_route <> 'direct_brand'
        AND status NOT IN ('reversed','rejected','settled')
        AND (_branch IS NULL OR branch_id = _branch)),0),
    'policy_income_recognized', coalesce((SELECT sum(r.amount)
       FROM public.policy_income_recognitions r
       JOIN public.policy_accruals pa ON pa.id = r.accrual_id
      WHERE (_branch IS NULL OR pa.branch_id = _branch)
        AND (r.created_at AT TIME ZONE 'Asia/Dhaka')::date
            BETWEEN v_from AND v_to),0),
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


-- ---------------------------------------------- purchase fixes
-- M1: omit null keys so inner keeps stored values.
CREATE OR REPLACE FUNCTION public.update_inventory_item_360(
  _item_id uuid,
  _imei text DEFAULT NULL,
  _imei2 text DEFAULT NULL,
  _product_id uuid DEFAULT NULL,
  _branch_id uuid DEFAULT NULL,
  _status text DEFAULT NULL,
  _condition text DEFAULT NULL,
  _shelf_location text DEFAULT NULL,
  _received_on date DEFAULT NULL,
  _supplier_id uuid DEFAULT NULL,
  _damage_note text DEFAULT NULL,
  _purchase_price numeric DEFAULT NULL,
  _reason text DEFAULT NULL)
RETURNS uuid
LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  SELECT public.update_inventory_item_360(
    _item_id,
    jsonb_strip_nulls(jsonb_build_object(
      'imei', _imei, 'imei2', _imei2, 'product_id', _product_id,
      'branch_id', _branch_id, 'status', _status,
      'condition', _condition, 'shelf_location', _shelf_location,
      'received_on', _received_on, 'supplier_id', _supplier_id,
      'damage_note', _damage_note,
      'purchase_price', _purchase_price)),
    _reason)
$$;
REVOKE ALL ON FUNCTION public.update_inventory_item_360(
  uuid, text, text, uuid, uuid, text, text, text, date, uuid, text,
  numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_inventory_item_360(
  uuid, text, text, uuid, uuid, text, text, text, date, uuid, text,
  numeric, text) TO authenticated;

-- M3: role check BEFORE supplier-link check (no info leak to
-- non-super callers); M2 supplier change guard lives in
-- update_purchase below.
CREATE OR REPLACE FUNCTION public.update_purchase_payment(
  _payment uuid, _amount numeric, _method text, _day date, _reason text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can edit a purchase payment'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.purchase_payments pp
    WHERE pp.id = _payment AND pp.supplier_entry_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'This payment came from the supplier account — edit it from Supplier Accounts, not from the purchase'
      USING ERRCODE = '42501';
  END IF;
  RETURN public.update_purchase_payment_0099_inner(
    _payment, _amount, _method, _day, _reason);
END $$;
REVOKE ALL ON FUNCTION public.update_purchase_payment(
  uuid, numeric, text, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_purchase_payment(
  uuid, numeric, text, date, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_purchase_payment(
  _payment uuid, _reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete a purchase payment'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.purchase_payments pp
    WHERE pp.id = _payment AND pp.supplier_entry_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'This payment came from the supplier account — delete it from Supplier Accounts, not from the purchase'
      USING ERRCODE = '42501';
  END IF;
  PERFORM public.delete_purchase_payment_0099_inner(_payment, _reason);
END $$;
REVOKE ALL ON FUNCTION public.delete_purchase_payment(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_purchase_payment(uuid, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_purchase(
  _purchase uuid, _reason text, _force_paid boolean DEFAULT false)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can delete a purchase'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.purchase_payments pp
    WHERE pp.purchase_id = _purchase
      AND pp.supplier_entry_id IS NOT NULL
  ) OR EXISTS (
    SELECT 1 FROM public.supplier_entry_allocations sea
    WHERE sea.purchase_id = _purchase
  ) THEN
    RAISE EXCEPTION 'This purchase has supplier account payments/allocations — reverse them from Supplier Accounts first, then delete the purchase'
      USING ERRCODE = '42501';
  END IF;
  PERFORM public.delete_purchase_0099_inner(
    _purchase, _reason, _force_paid);
END $$;
REVOKE ALL ON FUNCTION public.delete_purchase(uuid, text, boolean)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_purchase(uuid, text, boolean)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.update_purchase(
  _purchase uuid, _supplier uuid, _note text, _day date, _reason text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  p public.purchases;
  v_new_supplier uuid;
  v_new_note text;
  v_new_created_at timestamptz;
  v_today date;
  v_old jsonb;
  v_new jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only a Super Admin can edit a purchase';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to edit a purchase';
  END IF;

  SELECT * INTO p FROM public.purchases WHERE id = _purchase FOR UPDATE;
  IF p.id IS NULL THEN RAISE EXCEPTION 'Purchase not found'; END IF;

  v_new_supplier := coalesce(_supplier, p.supplier_id);
  IF v_new_supplier IS DISTINCT FROM p.supplier_id AND (
       EXISTS (SELECT 1 FROM public.supplier_entry_allocations sea
                WHERE sea.purchase_id = _purchase)
       OR EXISTS (SELECT 1 FROM public.purchase_payments pp
                   WHERE pp.purchase_id = _purchase
                     AND pp.supplier_entry_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'Supplier cannot be changed while supplier account allocations/payments exist — reverse them from Supplier Accounts first'
      USING ERRCODE = '42501';
  END IF;
  IF _supplier IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.suppliers WHERE id = _supplier
  ) THEN
    RAISE EXCEPTION 'Supplier not found';
  END IF;
  v_new_note := CASE WHEN _note IS NULL THEN p.note ELSE nullif(trim(_note), '') END;

  v_new_created_at := p.created_at;
  IF _day IS NOT NULL THEN
    v_today := (now() AT TIME ZONE 'Asia/Dhaka')::date;
    IF _day > v_today THEN
      RAISE EXCEPTION 'Purchase date cannot be in the future';
    END IF;
    -- Noon on the Dhaka day, so the row lands on that day no matter
    -- which timezone reads it (0029's day boundary is the Dhaka date).
    v_new_created_at := ((_day::timestamp + time '12:00') AT TIME ZONE 'Asia/Dhaka');
  END IF;

  v_old := jsonb_build_object(
    'supplier_id', p.supplier_id, 'note', p.note,
    'day', (p.created_at AT TIME ZONE 'Asia/Dhaka')::date,
    'created_at', p.created_at
  );
  v_new := jsonb_build_object(
    'supplier_id', v_new_supplier, 'note', v_new_note,
    'day', (v_new_created_at AT TIME ZONE 'Asia/Dhaka')::date,
    'created_at', v_new_created_at
  );

  -- total/paid/returned are deliberately untouched: they are derived
  -- from the purchase lines and the payments, never typed here.
  UPDATE public.purchases
     SET supplier_id = v_new_supplier, note = v_new_note,
         created_at = v_new_created_at
   WHERE id = _purchase;

  PERFORM public.audit_crud_edit('update_purchase', _purchase, v_old, v_new, _reason);

  RETURN _purchase;
END;
$$;

REVOKE ALL ON FUNCTION public.update_purchase(uuid, uuid, text, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_purchase(uuid, uuid, text, date, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'chat_conversation_members', 'chat_call_signals'] $$;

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
    WHEN 'operational' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash']
    WHEN 'master' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'chat_conversation_members', 'chat_call_signals']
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
    RAISE EXCEPTION '0104 NOT APPLIED: unclassified public tables: %',
      v_unclassified;
  END IF;
  IF array_length(public.backup_v2_tables(), 1) <> 91 THEN
    RAISE EXCEPTION '0104 NOT APPLIED: backup allowlist is not 91 tables';
  END IF;
  IF NOT has_function_privilege('authenticated',
       'public.policy_has_role(uuid,text[])', 'EXECUTE') THEN
    RAISE EXCEPTION '0104 NOT APPLIED: policy_has_role not executable';
  END IF;
  IF NOT public.is_reserved_manual_income_category(
       'Customer due collection') THEN
    RAISE EXCEPTION '0104 NOT APPLIED: reserved category missing';
  END IF;
END $$;
