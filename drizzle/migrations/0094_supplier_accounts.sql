-- 0094 — Dealer House 360 Phase 5-7: supplier profile, opening
-- payable, ledger/statement, advance/on-account payment with FIFO
-- allocation, cheque pending/clear/bounce, rebate/credit note,
-- payable ageing source data, Super Admin edit/delete with audit.
--
-- Accounting model:
--   Payable balance = opening + purchases(total-returned)
--                     - legacy purchase_payments (unlinked)
--                     - cleared supplier entries
--                     (payment/advance/rebate/credit_note)
--   A cleared payment/advance/rebate/credit entry allocates FIFO
--   opening -> oldest purchase due; purchase allocations move
--   purchases.paid and write a linked purchase_payments row so all
--   existing due reports stay correct. Unallocated remainder is
--   advance/credit balance, applicable later via
--   apply_supplier_advance(). Cash-book: payment/advance write ONE
--   expense transaction on the paying branch; rebate/credit note
--   are non-cash (no transaction). Cheque entries reserve their
--   allocations but have NO money effect until cleared; bounced
--   never has an effect.
-- Writes only through SECURITY DEFINER RPCs (audit-logged).

-- ---------------------------------------------------------- profile
ALTER TABLE public.suppliers
  ADD COLUMN IF NOT EXISTS company text,
  ADD COLUMN IF NOT EXISTS contact_person text,
  ADD COLUMN IF NOT EXISTS email text,
  ADD COLUMN IF NOT EXISTS tin text,
  ADD COLUMN IF NOT EXISTS trade_licence text,
  ADD COLUMN IF NOT EXISTS bank_account text,
  ADD COLUMN IF NOT EXISTS mfs_account text,
  ADD COLUMN IF NOT EXISTS credit_days integer NOT NULL DEFAULT 0
    CHECK (credit_days >= 0 AND credit_days <= 365),
  ADD COLUMN IF NOT EXISTS credit_limit numeric(14,2) NOT NULL DEFAULT 0
    CHECK (credit_limit >= 0),
  ADD COLUMN IF NOT EXISTS opening_payable numeric(14,2) NOT NULL DEFAULT 0
    CHECK (opening_payable >= 0),
  ADD COLUMN IF NOT EXISTS branch_id uuid
    REFERENCES public.branches(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS note text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE public.purchases
  ADD COLUMN IF NOT EXISTS due_date date;
UPDATE public.purchases p
   SET due_date = (p.created_at AT TIME ZONE 'Asia/Dhaka')::date
                  + coalesce(s.credit_days, 0)
  FROM public.suppliers s
 WHERE s.id = p.supplier_id AND p.due_date IS NULL;

ALTER TABLE public.purchase_payments
  ADD COLUMN IF NOT EXISTS supplier_entry_id uuid;

-- ------------------------------------------------------------ tables
CREATE TABLE IF NOT EXISTS public.supplier_account_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  voucher_no text NOT NULL UNIQUE DEFAULT
    ('SPV-' || to_char(now(), 'YYMMDD') || '-'
     || substr(gen_random_uuid()::text, 1, 8)),
  supplier_id uuid NOT NULL
    REFERENCES public.suppliers(id) ON DELETE CASCADE,
  branch_id uuid REFERENCES public.branches(id) ON DELETE SET NULL,
  kind text NOT NULL CHECK (kind IN
    ('opening','payment','advance','rebate','credit_note')),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  method text CHECK (method IN
    ('cash','bkash','nagad','bank','cheque','rocket','card','online')),
  status text NOT NULL DEFAULT 'cleared'
    CHECK (status IN ('cleared','pending','bounced')),
  reference text,
  cheque_no text,
  cheque_date date,
  entry_date date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  note text,
  transaction_id uuid REFERENCES public.transactions(id)
    ON DELETE SET NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'opening' OR method IS NOT NULL),
  CHECK (status <> 'pending' OR method = 'cheque')
);
CREATE INDEX IF NOT EXISTS idx_supplier_entries_supplier
  ON public.supplier_account_entries (supplier_id, entry_date);
CREATE UNIQUE INDEX IF NOT EXISTS idx_supplier_entries_one_opening
  ON public.supplier_account_entries (supplier_id)
  WHERE kind = 'opening';

CREATE TABLE IF NOT EXISTS public.supplier_entry_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_id uuid NOT NULL
    REFERENCES public.supplier_account_entries(id) ON DELETE CASCADE,
  purchase_id uuid REFERENCES public.purchases(id) ON DELETE CASCADE,
  allocation_type text NOT NULL
    CHECK (allocation_type IN ('purchase','opening')),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((allocation_type = 'purchase') = (purchase_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_supplier_alloc_entry
  ON public.supplier_entry_allocations (entry_id);
CREATE INDEX IF NOT EXISTS idx_supplier_alloc_purchase
  ON public.supplier_entry_allocations (purchase_id)
  WHERE purchase_id IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'purchase_payments_supplier_entry_fk') THEN
    ALTER TABLE public.purchase_payments
      ADD CONSTRAINT purchase_payments_supplier_entry_fk
      FOREIGN KEY (supplier_entry_id)
      REFERENCES public.supplier_account_entries(id) ON DELETE SET NULL;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_purchase_payments_supplier_entry
  ON public.purchase_payments (supplier_entry_id)
  WHERE supplier_entry_id IS NOT NULL;

-- ------------------------------------------------------------- RLS
ALTER TABLE public.supplier_account_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.supplier_entry_allocations ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.supplier_account_entries,
  public.supplier_entry_allocations TO authenticated;
GRANT ALL ON public.supplier_account_entries,
  public.supplier_entry_allocations TO service_role;
REVOKE INSERT, UPDATE, DELETE ON public.supplier_account_entries,
  public.supplier_entry_allocations FROM authenticated, anon;

DROP POLICY IF EXISTS "read supplier entries"
  ON public.supplier_account_entries;
CREATE POLICY "read supplier entries"
  ON public.supplier_account_entries FOR SELECT TO authenticated
  USING (public.is_hq(auth.uid())
         OR (branch_id IS NOT NULL
             AND public.can_access_branch(auth.uid(), branch_id))
         OR EXISTS (SELECT 1 FROM public.suppliers s
                     WHERE s.id = supplier_id
                       AND (s.branch_id IS NULL
                            OR public.can_access_branch(
                                 auth.uid(), s.branch_id))));
DROP POLICY IF EXISTS "read supplier allocations"
  ON public.supplier_entry_allocations;
CREATE POLICY "read supplier allocations"
  ON public.supplier_entry_allocations FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.supplier_account_entries e
                  WHERE e.id = entry_id
                    AND (public.is_hq(auth.uid())
                         OR (e.branch_id IS NOT NULL
                             AND public.can_access_branch(
                                   auth.uid(), e.branch_id)))));

-- Supplier visibility: branch-scoped suppliers only for their
-- branch (HQ sees all); global suppliers (branch_id NULL) for all.
DROP POLICY IF EXISTS "read suppliers" ON public.suppliers;
CREATE POLICY "read suppliers" ON public.suppliers
  FOR SELECT TO authenticated
  USING (branch_id IS NULL
         OR public.can_access_branch(auth.uid(), branch_id));
REVOKE INSERT, UPDATE, DELETE ON public.suppliers FROM authenticated, anon;

-- ---------------------------------------------------------- helpers
CREATE OR REPLACE FUNCTION public.can_manage_supplier_accounts(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.user_roles
                  WHERE user_id = _uid
                    AND role IN ('super_admin','dealer_admin',
                                 'dealer_manager','accountant'))
$$;
REVOKE ALL ON FUNCTION public.can_manage_supplier_accounts(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_manage_supplier_accounts(uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.supplier_opening_unpaid(_supplier uuid)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT greatest(coalesce((
    SELECT e.amount - coalesce((
      SELECT sum(a.amount)
        FROM public.supplier_entry_allocations a
        JOIN public.supplier_account_entries x ON x.id = a.entry_id
       WHERE a.allocation_type = 'opening'
         AND x.supplier_id = _supplier AND x.status = 'cleared'), 0)
      FROM public.supplier_account_entries e
     WHERE e.supplier_id = _supplier AND e.kind = 'opening'), 0), 0)
$$;
REVOKE ALL ON FUNCTION public.supplier_opening_unpaid(uuid)
  FROM PUBLIC, anon, authenticated;

-- FIFO allocation plan for an amount: opening first, then oldest
-- purchase due (due_date, created_at), subtracting amounts already
-- reserved by pending cheques. Returns jsonb array of
-- {type, purchase_id, amount}; remainder stays unallocated.
CREATE OR REPLACE FUNCTION public.supplier_fifo_plan(
  _supplier uuid, _amount numeric, _exclude_entry uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_left numeric := _amount;
  v_plan jsonb := '[]'::jsonb;
  v_open numeric;
  r record;
  v_take numeric;
BEGIN
  v_open := public.supplier_opening_unpaid(_supplier)
    - coalesce((SELECT sum(a.amount)
                  FROM public.supplier_entry_allocations a
                  JOIN public.supplier_account_entries x
                    ON x.id = a.entry_id
                 WHERE a.allocation_type = 'opening'
                   AND x.supplier_id = _supplier
                   AND x.status = 'pending'
                   AND (_exclude_entry IS NULL
                        OR x.id <> _exclude_entry)), 0);
  IF v_open > 0 AND v_left > 0 THEN
    v_take := least(v_open, v_left);
    v_plan := v_plan || jsonb_build_object(
      'type', 'opening', 'purchase_id', NULL, 'amount', v_take);
    v_left := v_left - v_take;
  END IF;
  FOR r IN
    SELECT p.id,
           (p.total - p.returned - p.paid
            - coalesce((SELECT sum(a.amount)
                          FROM public.supplier_entry_allocations a
                          JOIN public.supplier_account_entries x
                            ON x.id = a.entry_id
                         WHERE a.purchase_id = p.id
                           AND x.status = 'pending'
                           AND (_exclude_entry IS NULL
                                OR x.id <> _exclude_entry)), 0)) AS due
      FROM public.purchases p
     WHERE p.supplier_id = _supplier
     ORDER BY coalesce(p.due_date,
                (p.created_at AT TIME ZONE 'Asia/Dhaka')::date),
              p.created_at, p.id
  LOOP
    EXIT WHEN v_left <= 0;
    CONTINUE WHEN r.due <= 0;
    v_take := least(r.due, v_left);
    v_plan := v_plan || jsonb_build_object(
      'type', 'purchase', 'purchase_id', r.id, 'amount', v_take);
    v_left := v_left - v_take;
  END LOOP;
  RETURN v_plan;
END $$;
REVOKE ALL ON FUNCTION public.supplier_fifo_plan(uuid, numeric, uuid)
  FROM PUBLIC, anon, authenticated;

-- Apply a cleared entry: allocations (existing reserved rows, or a
-- fresh FIFO plan), purchases.paid + linked purchase_payments, and
-- one cash-book expense for payment/advance.
CREATE OR REPLACE FUNCTION public.supplier_apply_entry(_entry uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  e public.supplier_account_entries;
  v_plan jsonb;
  a jsonb;
  v_tx uuid;
BEGIN
  SELECT * INTO e FROM public.supplier_account_entries
   WHERE id = _entry FOR UPDATE;
  IF e.id IS NULL OR e.status <> 'cleared' OR e.kind = 'opening' THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.supplier_entry_allocations
                  WHERE entry_id = _entry) THEN
    v_plan := public.supplier_fifo_plan(e.supplier_id, e.amount, e.id);
    FOR a IN SELECT * FROM jsonb_array_elements(v_plan) LOOP
      INSERT INTO public.supplier_entry_allocations
        (entry_id, purchase_id, allocation_type, amount)
      VALUES (_entry, nullif(a->>'purchase_id','')::uuid,
              a->>'type', (a->>'amount')::numeric);
    END LOOP;
  END IF;
  FOR a IN
    SELECT to_jsonb(x) FROM public.supplier_entry_allocations x
     WHERE x.entry_id = _entry AND x.allocation_type = 'purchase'
  LOOP
    UPDATE public.purchases
       SET paid = paid + (a->>'amount')::numeric
     WHERE id = (a->>'purchase_id')::uuid;
    INSERT INTO public.purchase_payments
      (purchase_id, amount, method, created_by, supplier_entry_id)
    VALUES ((a->>'purchase_id')::uuid, (a->>'amount')::numeric,
            coalesce(e.method, 'cash'), e.created_by, _entry);
  END LOOP;
  IF e.kind IN ('payment','advance') AND e.transaction_id IS NULL THEN
    IF e.branch_id IS NULL THEN
      RAISE EXCEPTION 'Paying branch is required for supplier payment';
    END IF;
    INSERT INTO public.transactions
      (branch_id, kind, category, amount, note, ref_id, created_by)
    VALUES (e.branch_id, 'expense',
            CASE WHEN e.kind = 'advance' THEN 'Supplier advance'
                 ELSE 'Purchase payment' END,
            e.amount,
            'Supplier ' || e.kind || ' ' || e.voucher_no
              || coalesce(' — ' || e.note, ''),
            _entry, e.created_by)
    RETURNING id INTO v_tx;
    UPDATE public.supplier_account_entries
       SET transaction_id = v_tx, updated_at = now()
     WHERE id = _entry;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.supplier_apply_entry(uuid)
  FROM PUBLIC, anon, authenticated;

-- Reverse a cleared entry's money effects (allocations kept as
-- reserved rows only when _keep_allocations, e.g. cheque bounce is
-- handled by status alone and never applied).
CREATE OR REPLACE FUNCTION public.supplier_reverse_entry(
  _entry uuid, _keep_allocations boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE e public.supplier_account_entries; a record;
BEGIN
  PERFORM set_config('erp.supplier_op', '1', true);
  SELECT * INTO e FROM public.supplier_account_entries
   WHERE id = _entry FOR UPDATE;
  IF e.id IS NULL THEN RETURN; END IF;
  IF e.status = 'cleared' AND e.kind <> 'opening' THEN
    FOR a IN SELECT * FROM public.supplier_entry_allocations
              WHERE entry_id = _entry
                AND allocation_type = 'purchase' LOOP
      UPDATE public.purchases
         SET paid = greatest(paid - a.amount, 0)
       WHERE id = a.purchase_id;
    END LOOP;
    DELETE FROM public.purchase_payments
     WHERE supplier_entry_id = _entry;
    IF e.transaction_id IS NOT NULL THEN
      DELETE FROM public.transactions WHERE id = e.transaction_id;
      UPDATE public.supplier_account_entries
         SET transaction_id = NULL WHERE id = _entry;
    END IF;
  END IF;
  IF NOT _keep_allocations THEN
    DELETE FROM public.supplier_entry_allocations
     WHERE entry_id = _entry;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.supplier_reverse_entry(uuid, boolean)
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------- RPCs
CREATE OR REPLACE FUNCTION public.upsert_supplier(_data jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_id uuid := nullif(_data->>'id','')::uuid; v_old jsonb;
BEGIN
  IF NOT public.can_manage_supplier_accounts(auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed to manage suppliers';
  END IF;
  IF coalesce(trim(_data->>'name'),'') = '' THEN
    RAISE EXCEPTION 'Supplier name is required';
  END IF;
  IF v_id IS NULL THEN
    INSERT INTO public.suppliers
      (name, phone, address, company, contact_person, email, tin,
       trade_licence, bank_account, mfs_account, credit_days,
       credit_limit, branch_id, is_active, note)
    VALUES (trim(_data->>'name'), nullif(_data->>'phone',''),
      nullif(_data->>'address',''), nullif(_data->>'company',''),
      nullif(_data->>'contact_person',''), nullif(_data->>'email',''),
      nullif(_data->>'tin',''), nullif(_data->>'trade_licence',''),
      nullif(_data->>'bank_account',''), nullif(_data->>'mfs_account',''),
      coalesce((_data->>'credit_days')::integer, 0),
      coalesce((_data->>'credit_limit')::numeric, 0),
      nullif(_data->>'branch_id','')::uuid,
      coalesce((_data->>'is_active')::boolean, true),
      nullif(_data->>'note',''))
    RETURNING id INTO v_id;
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'create_supplier',
            jsonb_build_object('supplier', v_id,
                               'name', trim(_data->>'name')));
  ELSE
    SELECT to_jsonb(s) INTO v_old FROM public.suppliers s
     WHERE id = v_id FOR UPDATE;
    IF v_old IS NULL THEN RAISE EXCEPTION 'Supplier not found'; END IF;
    UPDATE public.suppliers SET
      name = trim(_data->>'name'),
      phone = nullif(_data->>'phone',''),
      address = nullif(_data->>'address',''),
      company = nullif(_data->>'company',''),
      contact_person = nullif(_data->>'contact_person',''),
      email = nullif(_data->>'email',''),
      tin = nullif(_data->>'tin',''),
      trade_licence = nullif(_data->>'trade_licence',''),
      bank_account = nullif(_data->>'bank_account',''),
      mfs_account = nullif(_data->>'mfs_account',''),
      credit_days = coalesce((_data->>'credit_days')::integer, 0),
      credit_limit = coalesce((_data->>'credit_limit')::numeric, 0),
      branch_id = nullif(_data->>'branch_id','')::uuid,
      is_active = coalesce((_data->>'is_active')::boolean, true),
      note = nullif(_data->>'note',''),
      updated_at = now()
     WHERE id = v_id;
    PERFORM public.audit_crud_edit('update_supplier', v_id, v_old,
      (SELECT to_jsonb(s) FROM public.suppliers s WHERE id = v_id),
      coalesce(nullif(_data->>'reason',''), 'Supplier profile update'));
  END IF;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.upsert_supplier(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_supplier(jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_supplier(_supplier uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_old jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can delete a supplier';
  END IF;
  IF coalesce(trim(_reason),'') = '' THEN
    RAISE EXCEPTION 'Reason is required';
  END IF;
  IF EXISTS (SELECT 1 FROM public.purchases WHERE supplier_id = _supplier)
     OR EXISTS (SELECT 1 FROM public.supplier_account_entries
                 WHERE supplier_id = _supplier AND kind <> 'opening') THEN
    RAISE EXCEPTION 'Supplier has transaction history and cannot be deleted';
  END IF;
  SELECT to_jsonb(s) INTO v_old FROM public.suppliers s
   WHERE id = _supplier;
  IF v_old IS NULL THEN RAISE EXCEPTION 'Supplier not found'; END IF;
  DELETE FROM public.suppliers WHERE id = _supplier;
  PERFORM public.audit_crud_edit('delete_supplier', _supplier, v_old,
    jsonb_build_object('deleted', true), _reason);
END $$;
REVOKE ALL ON FUNCTION public.delete_supplier(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_supplier(uuid, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.set_supplier_opening(
  _supplier uuid, _amount numeric, _date date, _note text, _reason text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE e public.supplier_account_entries; v_allocated numeric;
BEGIN
  IF NOT public.can_manage_supplier_accounts(auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;
  IF coalesce(trim(_reason),'') = '' THEN
    RAISE EXCEPTION 'Reason is required for opening payable';
  END IF;
  IF _amount IS NULL OR _amount < 0 THEN
    RAISE EXCEPTION 'Invalid opening amount';
  END IF;
  SELECT * INTO e FROM public.supplier_account_entries
   WHERE supplier_id = _supplier AND kind = 'opening' FOR UPDATE;
  SELECT coalesce(sum(a.amount),0) INTO v_allocated
    FROM public.supplier_entry_allocations a
    JOIN public.supplier_account_entries x ON x.id = a.entry_id
   WHERE a.allocation_type = 'opening'
     AND x.supplier_id = _supplier AND x.status = 'cleared';
  IF _amount < v_allocated THEN
    RAISE EXCEPTION 'Opening cannot be less than already allocated %',
      v_allocated;
  END IF;
  IF e.id IS NULL THEN
    IF _amount = 0 THEN RETURN NULL; END IF;
    INSERT INTO public.supplier_account_entries
      (supplier_id, kind, amount, status, entry_date, note, created_by)
    VALUES (_supplier, 'opening', _amount, 'cleared',
            coalesce(_date, (now() AT TIME ZONE 'Asia/Dhaka')::date),
            _note, auth.uid())
    RETURNING id INTO e.id;
  ELSIF _amount = 0 THEN
    DELETE FROM public.supplier_account_entries WHERE id = e.id;
    e.id := NULL;
  ELSE
    UPDATE public.supplier_account_entries
       SET amount = _amount,
           entry_date = coalesce(_date, entry_date),
           note = _note, updated_at = now()
     WHERE id = e.id;
  END IF;
  UPDATE public.suppliers SET opening_payable = _amount,
    updated_at = now() WHERE id = _supplier;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'set_supplier_opening',
          jsonb_build_object('supplier', _supplier, 'amount', _amount,
                             'reason', _reason));
  RETURN e.id;
END $$;
REVOKE ALL ON FUNCTION public.set_supplier_opening(
  uuid, numeric, date, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_supplier_opening(
  uuid, numeric, date, text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.record_supplier_entry(
  _supplier uuid, _branch uuid, _kind text, _amount numeric,
  _method text, _date date, _reference text, _cheque_no text,
  _cheque_date date, _note text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_id uuid; v_status text; v_plan jsonb; a jsonb;
BEGIN
  IF NOT public.can_manage_supplier_accounts(auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed to record supplier payments';
  END IF;
  IF _kind NOT IN ('payment','advance','rebate','credit_note') THEN
    RAISE EXCEPTION 'Invalid entry kind';
  END IF;
  IF _amount IS NULL OR _amount <= 0 THEN
    RAISE EXCEPTION 'Invalid amount';
  END IF;
  IF _kind IN ('rebate','credit_note') THEN
    _method := coalesce(nullif(_method,''), 'bank');
  END IF;
  IF _method IS NULL OR _method NOT IN
     ('cash','bkash','nagad','bank','cheque','rocket','card','online') THEN
    RAISE EXCEPTION 'Invalid payment method';
  END IF;
  IF _kind IN ('payment','advance') AND _branch IS NULL THEN
    RAISE EXCEPTION 'Paying branch is required';
  END IF;
  IF _branch IS NOT NULL
     AND NOT public.can_access_branch(auth.uid(), _branch) THEN
    RAISE EXCEPTION 'Not allowed for this branch';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.suppliers WHERE id = _supplier) THEN
    RAISE EXCEPTION 'Supplier not found';
  END IF;
  v_status := CASE WHEN _method = 'cheque' THEN 'pending'
                   ELSE 'cleared' END;
  INSERT INTO public.supplier_account_entries
    (supplier_id, branch_id, kind, amount, method, status, reference,
     cheque_no, cheque_date, entry_date, note, created_by)
  VALUES (_supplier, _branch, _kind, _amount, _method, v_status,
          nullif(_reference,''), nullif(_cheque_no,''), _cheque_date,
          coalesce(_date, (now() AT TIME ZONE 'Asia/Dhaka')::date),
          nullif(_note,''), auth.uid())
  RETURNING id INTO v_id;
  IF v_status = 'pending' THEN
    -- Reserve FIFO allocations; no money effect until cleared.
    v_plan := public.supplier_fifo_plan(_supplier, _amount, v_id);
    FOR a IN SELECT * FROM jsonb_array_elements(v_plan) LOOP
      INSERT INTO public.supplier_entry_allocations
        (entry_id, purchase_id, allocation_type, amount)
      VALUES (v_id, nullif(a->>'purchase_id','')::uuid,
              a->>'type', (a->>'amount')::numeric);
    END LOOP;
  ELSE
    PERFORM public.supplier_apply_entry(v_id);
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'record_supplier_entry',
          jsonb_build_object('entry', v_id, 'supplier', _supplier,
                             'kind', _kind, 'amount', _amount,
                             'method', _method, 'status', v_status));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.record_supplier_entry(
  uuid, uuid, text, numeric, text, date, text, text, date, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_supplier_entry(
  uuid, uuid, text, numeric, text, date, text, text, date, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.set_supplier_cheque_status(
  _entry uuid, _status text, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE e public.supplier_account_entries;
BEGIN
  IF NOT public.can_manage_supplier_accounts(auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;
  IF _status NOT IN ('cleared','bounced') THEN
    RAISE EXCEPTION 'Invalid cheque status';
  END IF;
  SELECT * INTO e FROM public.supplier_account_entries
   WHERE id = _entry FOR UPDATE;
  IF e.id IS NULL OR e.method <> 'cheque' OR e.status <> 'pending' THEN
    RAISE EXCEPTION 'Cheque is not pending';
  END IF;
  UPDATE public.supplier_account_entries
     SET status = _status, updated_at = now() WHERE id = _entry;
  IF _status = 'cleared' THEN
    PERFORM public.supplier_apply_entry(_entry);
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'supplier_cheque_' || _status,
          jsonb_build_object('entry', _entry, 'amount', e.amount,
                             'reason', _reason));
END $$;
REVOKE ALL ON FUNCTION public.set_supplier_cheque_status(uuid, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_supplier_cheque_status(uuid, text, text)
  TO authenticated;

-- Apply unallocated cleared advance/credit to current dues.
CREATE OR REPLACE FUNCTION public.apply_supplier_advance(_supplier uuid)
RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE e record; v_free numeric; v_plan jsonb; a jsonb;
        v_total numeric := 0; v_used numeric;
BEGIN
  IF NOT public.can_manage_supplier_accounts(auth.uid()) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;
  FOR e IN SELECT * FROM public.supplier_account_entries
            WHERE supplier_id = _supplier AND status = 'cleared'
              AND kind IN ('payment','advance','rebate','credit_note')
            ORDER BY entry_date, created_at FOR UPDATE LOOP
    SELECT e.amount - coalesce(sum(amount),0) INTO v_free
      FROM public.supplier_entry_allocations WHERE entry_id = e.id;
    CONTINUE WHEN v_free <= 0;
    v_plan := public.supplier_fifo_plan(_supplier, v_free, e.id);
    v_used := 0;
    FOR a IN SELECT * FROM jsonb_array_elements(v_plan) LOOP
      INSERT INTO public.supplier_entry_allocations
        (entry_id, purchase_id, allocation_type, amount)
      VALUES (e.id, nullif(a->>'purchase_id','')::uuid,
              a->>'type', (a->>'amount')::numeric);
      v_used := v_used + (a->>'amount')::numeric;
      IF a->>'type' = 'purchase' THEN
        UPDATE public.purchases
           SET paid = paid + (a->>'amount')::numeric
         WHERE id = (a->>'purchase_id')::uuid;
        INSERT INTO public.purchase_payments
          (purchase_id, amount, method, created_by, supplier_entry_id)
        VALUES ((a->>'purchase_id')::uuid,
                (a->>'amount')::numeric,
                coalesce(e.method,'cash'), e.created_by, e.id);
      END IF;
    END LOOP;
    v_total := v_total + v_used;
  END LOOP;
  IF v_total > 0 THEN
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'apply_supplier_advance',
            jsonb_build_object('supplier', _supplier,
                               'allocated', v_total));
  END IF;
  RETURN v_total;
END $$;
REVOKE ALL ON FUNCTION public.apply_supplier_advance(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_supplier_advance(uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.update_supplier_entry(
  _entry uuid, _amount numeric, _method text, _date date,
  _reference text, _cheque_no text, _cheque_date date, _note text,
  _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE e public.supplier_account_entries; v_old jsonb; v_plan jsonb;
        a jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can edit supplier entries';
  END IF;
  IF coalesce(trim(_reason),'') = '' THEN
    RAISE EXCEPTION 'Reason is required';
  END IF;
  IF _amount IS NULL OR _amount <= 0 THEN
    RAISE EXCEPTION 'Invalid amount';
  END IF;
  SELECT * INTO e FROM public.supplier_account_entries
   WHERE id = _entry FOR UPDATE;
  IF e.id IS NULL OR e.kind = 'opening' THEN
    RAISE EXCEPTION 'Entry not found';
  END IF;
  v_old := to_jsonb(e);
  PERFORM public.supplier_reverse_entry(_entry, false);
  UPDATE public.supplier_account_entries SET
    amount = _amount,
    method = coalesce(nullif(_method,''), method),
    entry_date = coalesce(_date, entry_date),
    reference = nullif(_reference,''),
    cheque_no = nullif(_cheque_no,''),
    cheque_date = _cheque_date,
    note = nullif(_note,''),
    status = CASE WHEN coalesce(nullif(_method,''), method) = 'cheque'
                   AND status = 'pending' THEN 'pending'
                  WHEN status = 'bounced' THEN 'bounced'
                  ELSE 'cleared' END,
    updated_at = now()
   WHERE id = _entry
   RETURNING * INTO e;
  IF e.status = 'pending' THEN
    v_plan := public.supplier_fifo_plan(e.supplier_id, e.amount, e.id);
    FOR a IN SELECT * FROM jsonb_array_elements(v_plan) LOOP
      INSERT INTO public.supplier_entry_allocations
        (entry_id, purchase_id, allocation_type, amount)
      VALUES (e.id, nullif(a->>'purchase_id','')::uuid,
              a->>'type', (a->>'amount')::numeric);
    END LOOP;
  ELSIF e.status = 'cleared' THEN
    PERFORM public.supplier_apply_entry(_entry);
  END IF;
  PERFORM public.audit_crud_edit('update_supplier_entry', _entry, v_old,
    (SELECT to_jsonb(x) FROM public.supplier_account_entries x
      WHERE id = _entry), _reason);
END $$;
REVOKE ALL ON FUNCTION public.update_supplier_entry(
  uuid, numeric, text, date, text, text, date, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_supplier_entry(
  uuid, numeric, text, date, text, text, date, text, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_supplier_entry(
  _entry uuid, _reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE e public.supplier_account_entries; v_old jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can delete supplier entries';
  END IF;
  IF coalesce(trim(_reason),'') = '' THEN
    RAISE EXCEPTION 'Reason is required';
  END IF;
  SELECT * INTO e FROM public.supplier_account_entries
   WHERE id = _entry FOR UPDATE;
  IF e.id IS NULL THEN RAISE EXCEPTION 'Entry not found'; END IF;
  v_old := to_jsonb(e);
  PERFORM public.supplier_reverse_entry(_entry, false);
  DELETE FROM public.supplier_account_entries WHERE id = _entry;
  IF e.kind = 'opening' THEN
    UPDATE public.suppliers SET opening_payable = 0, updated_at = now()
     WHERE id = e.supplier_id;
  END IF;
  PERFORM public.audit_crud_edit('delete_supplier_entry', _entry, v_old,
    jsonb_build_object('deleted', true), _reason);
END $$;
REVOKE ALL ON FUNCTION public.delete_supplier_entry(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_supplier_entry(uuid, text)
  TO authenticated;

-- Ledger rows (debit = payable down, credit = payable up).
CREATE OR REPLACE FUNCTION public.supplier_ledger(_supplier uuid)
RETURNS TABLE(entry_date date, kind text, ref text, branch_id uuid,
              debit numeric, credit numeric, note text,
              source_id uuid, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT * FROM (
  SELECT e.entry_date AS d, 'opening' AS k, e.voucher_no AS r,
         e.branch_id AS b, 0::numeric AS dr, e.amount AS cr,
         e.note AS n, e.id AS sid, e.status AS st
    FROM public.supplier_account_entries e
   WHERE e.supplier_id = _supplier AND e.kind = 'opening'
  UNION ALL
  SELECT (p.created_at AT TIME ZONE 'Asia/Dhaka')::date, 'purchase',
         coalesce(p.supplier_invoice, 'Purchase'), p.branch_id,
         0::numeric, p.total, p.note, p.id, 'cleared'
    FROM public.purchases p WHERE p.supplier_id = _supplier
  UNION ALL
  SELECT (p.created_at AT TIME ZONE 'Asia/Dhaka')::date, 'return',
         coalesce(p.supplier_invoice, 'Purchase return'), p.branch_id,
         p.returned, 0::numeric, NULL, p.id, 'cleared'
    FROM public.purchases p
   WHERE p.supplier_id = _supplier AND p.returned > 0
  UNION ALL
  SELECT (pp.created_at AT TIME ZONE 'Asia/Dhaka')::date, 'payment',
         'Purchase payment', p.branch_id, pp.amount, 0::numeric,
         pp.method, pp.id, 'cleared'
    FROM public.purchase_payments pp
    JOIN public.purchases p ON p.id = pp.purchase_id
   WHERE p.supplier_id = _supplier AND pp.supplier_entry_id IS NULL
     AND pp.amount > 0
  UNION ALL
  SELECT e.entry_date, e.kind, e.voucher_no, e.branch_id,
         CASE WHEN e.status = 'cleared' THEN e.amount ELSE 0 END,
         0::numeric,
         coalesce(e.note, e.reference, e.method), e.id, e.status
    FROM public.supplier_account_entries e
   WHERE e.supplier_id = _supplier AND e.kind <> 'opening'
  ) rows
  ORDER BY d, CASE k WHEN 'opening' THEN 0
    WHEN 'purchase' THEN 1 WHEN 'return' THEN 2 ELSE 3 END, sid
$$;
REVOKE ALL ON FUNCTION public.supplier_ledger(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.supplier_ledger(uuid) TO authenticated;


-- ------------------------------------------------------------ guards
CREATE OR REPLACE FUNCTION public.guard_supplier_linked_payment()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL
     OR coalesce(current_setting('erp.supplier_op', true), '') = '1'
     OR OLD.supplier_entry_id IS NULL THEN
    RETURN coalesce(NEW, OLD);
  END IF;
  RAISE EXCEPTION 'Supplier account payments can only be changed from the supplier account (Super Admin)'
    USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION public.guard_supplier_linked_payment()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_guard_supplier_linked_payment
  ON public.purchase_payments;
CREATE TRIGGER trg_guard_supplier_linked_payment
  BEFORE UPDATE OR DELETE ON public.purchase_payments
  FOR EACH ROW EXECUTE FUNCTION public.guard_supplier_linked_payment();

CREATE OR REPLACE FUNCTION public.guard_supplier_purchase_supplier()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL OR NEW.supplier_id = OLD.supplier_id THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM public.supplier_entry_allocations
              WHERE purchase_id = OLD.id) THEN
    RAISE EXCEPTION 'Purchase has supplier account allocations; supplier cannot be changed'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_supplier_purchase_supplier()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_guard_supplier_purchase_supplier
  ON public.purchases;
CREATE TRIGGER trg_guard_supplier_purchase_supplier
  BEFORE UPDATE OF supplier_id ON public.purchases
  FOR EACH ROW EXECUTE FUNCTION public.guard_supplier_purchase_supplier();

-- ---------------------------------------------------------- realtime
DO $$
DECLARE v_table text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication
              WHERE pubname = 'supabase_realtime') THEN
    FOREACH v_table IN ARRAY ARRAY['supplier_account_entries',
      'supplier_entry_allocations'] LOOP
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
-- 61 tables: the two new ones after transactions (FK: suppliers,
-- purchases, purchase_payments, branches, transactions all before).
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_accruals', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log'] $$;

-- Reset scopes clear the new tables too (0093 body + supplier tables).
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
    WHEN 'operational' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_accruals', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs']
    WHEN 'master' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_accruals', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_accruals', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions']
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
DECLARE v_unclassified text; v_missing text;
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
    RAISE EXCEPTION '0094 NOT APPLIED: unclassified public tables: %',
      v_unclassified;
  END IF;
  IF array_length(public.backup_v2_tables(), 1) <> 61 THEN
    RAISE EXCEPTION '0094 NOT APPLIED: backup allowlist is not 61 tables';
  END IF;
  SELECT string_agg(t, ', ') INTO v_missing
    FROM unnest(ARRAY['supplier_account_entries',
                      'supplier_entry_allocations']) AS t
   WHERE NOT EXISTS (SELECT 1 FROM pg_class c
                      JOIN pg_namespace n ON n.oid = c.relnamespace
                     WHERE n.nspname = 'public' AND c.relname = t
                       AND c.relrowsecurity);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '0094 NOT APPLIED: RLS not enabled on: %', v_missing;
  END IF;
  IF has_table_privilege('authenticated',
                         'public.supplier_account_entries', 'INSERT')
     OR has_table_privilege('authenticated',
                            'public.supplier_entry_allocations', 'DELETE')
     OR has_table_privilege('authenticated',
                            'public.suppliers', 'UPDATE') THEN
    RAISE EXCEPTION '0094 NOT APPLIED: direct client writes still granted';
  END IF;
  SELECT string_agg(sig, ', ') INTO v_missing
    FROM unnest(ARRAY[
      'public.upsert_supplier(jsonb)',
      'public.delete_supplier(uuid,text)',
      'public.set_supplier_opening(uuid,numeric,date,text,text)',
      'public.record_supplier_entry(uuid,uuid,text,numeric,text,date,text,text,date,text)',
      'public.set_supplier_cheque_status(uuid,text,text)',
      'public.apply_supplier_advance(uuid)',
      'public.update_supplier_entry(uuid,numeric,text,date,text,text,date,text,text)',
      'public.delete_supplier_entry(uuid,text)',
      'public.supplier_ledger(uuid)'
    ]) AS sig
   WHERE to_regprocedure(sig) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '0094 NOT APPLIED: missing RPCs: %', v_missing;
  END IF;
  IF has_function_privilege('authenticated',
       'public.supplier_apply_entry(uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.supplier_reverse_entry(uuid,boolean)', 'EXECUTE') THEN
    RAISE EXCEPTION '0094 NOT APPLIED: internal helpers executable';
  END IF;
  RAISE NOTICE '0094 guard: supplier accounts + RPCs + RLS present, backup allowlist 61 tables';
END $$;
