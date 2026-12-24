-- 0103 — Policy 360 follow-up answers (user, 2026-12-24).
--
--   * Cashback is paid at sale time from SHOP CASH, customer gets
--     cash (default method cash; bKash / price-reduction remain).
--     It also applies to partner-financed installment sales — the
--     POS hook already records accruals/cashback after a partner
--     sale, and the module calculate-for-sale covers installment
--     sales too (sale_types 'installment' / 'all').
--   * Claim proof to the brand — IMEI list, invoice copy, customer
--     name/number, photo — ALL optional: proof note + attachment
--     URLs on the claim, photo URL + note on each accrual; claim
--     export carries IMEI + customer name/number.
--   * Brand usually pays in 7 / 14 / 30 days (any): expected_days
--     on policy + claim, claim due date, overdue-claim ageing and
--     alerts. Delay/cancellation happens (a brand cancelled a
--     policy once): cancel_policy flags open accruals for
--     write-off/loss with reason.
--   * Brand money lands in a bank account, a SEPARATE account per
--     brand: brand_bank_accounts (admin-only) + claim receipt
--     selects the brand's account.
--   * Incentive income is recognised ONLY when the money has
--     arrived in the bank AND the Super Admin approves the
--     settlement. Received != income until then; profit/report
--     shows recognised vs pending separately. Only super_admin
--     approves income recognition (dealer_admin prepares/records).
--   * Branch manager CAN see offers/cashback and apply at sale
--     (own branch; no policy edit/claim/settle/income approval) —
--     already the 0102 bound, kept.
--   * SR incentive: brand pays the SR directly AND often through
--     the dealer house — sr_route per policy. Direct: tracked,
--     marked paid-by-brand, never dealer cash/receivable/payable.
--     Via dealer house: brand receivable -> SR payable -> payout.
-- Additive only; Accounts / Daily Cash untouched.

-- ------------------------------------------------------- new columns
ALTER TABLE public.policy_master
  ADD COLUMN IF NOT EXISTS expected_days integer NOT NULL DEFAULT 30
    CHECK (expected_days > 0 AND expected_days <= 365),
  ADD COLUMN IF NOT EXISTS sr_route text NOT NULL
    DEFAULT 'via_dealer_house'
    CHECK (sr_route IN ('direct_brand','via_dealer_house')),
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancellation_reason text;

ALTER TABLE public.policy_accruals
  ADD COLUMN IF NOT EXISTS sr_route text NOT NULL
    DEFAULT 'via_dealer_house'
    CHECK (sr_route IN ('direct_brand','via_dealer_house')),
  ADD COLUMN IF NOT EXISTS flagged boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS flag_reason text,
  ADD COLUMN IF NOT EXISTS proof_photo_url text,
  ADD COLUMN IF NOT EXISTS proof_note text,
  ADD COLUMN IF NOT EXISTS income_recognized_at timestamptz,
  ADD COLUMN IF NOT EXISTS income_recognized_by uuid;

ALTER TABLE public.policy_claims
  ADD COLUMN IF NOT EXISTS expected_days integer NOT NULL DEFAULT 30
    CHECK (expected_days > 0 AND expected_days <= 365),
  ADD COLUMN IF NOT EXISTS due_date date,
  ADD COLUMN IF NOT EXISTS proof_note text,
  ADD COLUMN IF NOT EXISTS attachment_urls text[] NOT NULL
    DEFAULT ARRAY[]::text[],
  ADD COLUMN IF NOT EXISTS income_recognized_at timestamptz,
  ADD COLUMN IF NOT EXISTS income_recognized_by uuid;

-- ------------------------------------------- brand bank accounts
CREATE TABLE IF NOT EXISTS public.brand_bank_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand text NOT NULL CHECK (length(trim(brand)) BETWEEN 1 AND 100),
  bank_name text NOT NULL CHECK (length(trim(bank_name)) BETWEEN 1 AND 150),
  account_name text,
  account_number text NOT NULL
    CHECK (length(trim(account_number)) BETWEEN 3 AND 50),
  branch_name text,
  active boolean NOT NULL DEFAULT true,
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_brand_bank_accounts_brand
  ON public.brand_bank_accounts (lower(brand), active);

ALTER TABLE public.policy_claims
  ADD COLUMN IF NOT EXISTS bank_account_id uuid
    REFERENCES public.brand_bank_accounts(id) ON DELETE SET NULL;

ALTER TABLE public.brand_bank_accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.brand_bank_accounts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.brand_bank_accounts TO authenticated;
GRANT ALL ON public.brand_bank_accounts TO service_role;
DROP POLICY IF EXISTS "read brand bank accounts admin"
  ON public.brand_bank_accounts;
CREATE POLICY "read brand bank accounts admin"
  ON public.brand_bank_accounts
  FOR SELECT TO authenticated USING (
    public.policy_is_admin(auth.uid())
  );

CREATE OR REPLACE FUNCTION public.upsert_brand_bank_account(
  _id uuid, _brand text, _bank_name text, _account_name text,
  _account_number text, _branch_name text, _active boolean,
  _note text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT public.policy_is_admin(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can manage brand bank accounts';
  END IF;
  IF trim(coalesce(_brand, '')) = ''
     OR trim(coalesce(_bank_name, '')) = ''
     OR trim(coalesce(_account_number, '')) = '' THEN
    RAISE EXCEPTION 'Brand, bank name and account number are required';
  END IF;
  IF _id IS NULL THEN
    INSERT INTO public.brand_bank_accounts (
      brand, bank_name, account_name, account_number, branch_name,
      active, note, created_by)
    VALUES (trim(_brand), trim(_bank_name),
            nullif(trim(coalesce(_account_name, '')), ''),
            trim(_account_number),
            nullif(trim(coalesce(_branch_name, '')), ''),
            coalesce(_active, true),
            nullif(trim(coalesce(_note, '')), ''), auth.uid())
    RETURNING id INTO v_id;
  ELSE
    UPDATE public.brand_bank_accounts SET
      brand = trim(_brand), bank_name = trim(_bank_name),
      account_name = nullif(trim(coalesce(_account_name, '')), ''),
      account_number = trim(_account_number),
      branch_name = nullif(trim(coalesce(_branch_name, '')), ''),
      active = coalesce(_active, true),
      note = nullif(trim(coalesce(_note, '')), ''),
      updated_at = now()
     WHERE id = _id
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN RAISE EXCEPTION 'Bank account not found'; END IF;
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'upsert_brand_bank_account',
          jsonb_build_object('account', v_id, 'brand', trim(_brand),
                             'bank', trim(_bank_name)));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.upsert_brand_bank_account(
  uuid, text, text, text, text, text, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_brand_bank_account(
  uuid, text, text, text, text, text, boolean, text) TO authenticated;

-- Settlement kind for brand paying an SR directly (tracked only,
-- never dealer-house cash).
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
      'ALTER TABLE public.policy_settlements DROP CONSTRAINT %I', v_con);
  END LOOP;
  ALTER TABLE public.policy_settlements
    ADD CONSTRAINT policy_settlements_kind_check
    CHECK (kind IN ('brand_receipt','sr_payout','retailer_adjustment',
                    'writeoff_loss','brand_direct_sr'));
END $$;

-- --------------------------------------------- policy cancellation
-- Brand cancelled the policy: stop it applying and FLAG every open
-- accrual so admin can write off / chase with a reason. Money
-- already received/settled is untouched.
CREATE OR REPLACE FUNCTION public.cancel_policy(
  _id uuid, _reason text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_count integer;
BEGIN
  IF NOT public.policy_is_admin(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can cancel a policy';
  END IF;
  IF trim(coalesce(_reason, '')) = '' THEN
    RAISE EXCEPTION 'Write the cancellation reason';
  END IF;
  UPDATE public.policy_master
     SET active = false, cancelled_at = now(),
         cancellation_reason = trim(_reason), updated_at = now()
   WHERE id = _id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Policy not found'; END IF;
  UPDATE public.policy_accruals
     SET flagged = true,
         flag_reason = 'Policy cancelled: ' || trim(_reason),
         updated_at = now()
   WHERE policy_id = _id
     AND status IN ('pending','submitted','approved','partial');
  GET DIAGNOSTICS v_count = ROW_COUNT;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'cancel_policy',
          jsonb_build_object('policy', _id, 'reason', trim(_reason),
                             'flagged_accruals', v_count));
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION public.cancel_policy(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_policy(uuid, text)
  TO authenticated;

-- --------------------------------------------------------- proof
CREATE OR REPLACE FUNCTION public.set_policy_claim_proof(
  _claim uuid, _proof_note text, _attachment_urls text[])
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF NOT public.policy_is_admin(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin or Dealer House Admin can set claim proof';
  END IF;
  UPDATE public.policy_claims
     SET proof_note = nullif(trim(coalesce(_proof_note, '')), ''),
         attachment_urls = coalesce(_attachment_urls, ARRAY[]::text[]),
         updated_at = now()
   WHERE id = _claim;
  IF NOT FOUND THEN RAISE EXCEPTION 'Claim not found'; END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'set_policy_claim_proof',
          jsonb_build_object('claim', _claim,
                             'attachments',
                             coalesce(cardinality(_attachment_urls), 0)));
END $$;
REVOKE ALL ON FUNCTION public.set_policy_claim_proof(uuid, text, text[])
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_policy_claim_proof(uuid, text, text[])
  TO authenticated;

-- Photo/note proof on one accrual; a branch manager may attach
-- proof for their own branch's accruals (collected at the shop).
CREATE OR REPLACE FUNCTION public.set_accrual_proof(
  _accrual uuid, _photo_url text, _note text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE a public.policy_accruals%ROWTYPE;
BEGIN
  SELECT * INTO a FROM public.policy_accruals WHERE id = _accrual;
  IF NOT FOUND THEN RAISE EXCEPTION 'Accrual not found'; END IF;
  IF NOT (public.policy_is_admin(auth.uid())
          OR (public.policy_has_role(auth.uid(),
                ARRAY['branch_manager'])
              AND a.branch_id = public.user_branch(auth.uid()))) THEN
    RAISE EXCEPTION 'Not allowed to set proof on this accrual';
  END IF;
  UPDATE public.policy_accruals
     SET proof_photo_url = nullif(trim(coalesce(_photo_url, '')), ''),
         proof_note = nullif(trim(coalesce(_note, '')), ''),
         updated_at = now()
   WHERE id = _accrual;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'set_accrual_proof',
          jsonb_build_object('accrual', _accrual));
END $$;
REVOKE ALL ON FUNCTION public.set_accrual_proof(uuid, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_accrual_proof(uuid, text, text)
  TO authenticated;

-- ------------------------------------------- income recognition
-- Income counts ONLY when bank money has arrived AND the Super
-- Admin approves the settlement. dealer_admin may record the
-- receipt; only super_admin recognises the income.
CREATE OR REPLACE FUNCTION public.approve_income_recognition(
  _claim uuid DEFAULT NULL, _accrual uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  c public.policy_claims%ROWTYPE;
  a public.policy_accruals%ROWTYPE;
  v_amount numeric := 0;
BEGIN
  IF NOT public.policy_has_role(auth.uid(), ARRAY['super_admin']) THEN
    RAISE EXCEPTION
      'Only Super Admin can approve income recognition';
  END IF;
  IF _claim IS NOT NULL THEN
    SELECT * INTO c FROM public.policy_claims
     WHERE id = _claim FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Claim not found'; END IF;
    IF c.received_amount <= 0
       OR c.status NOT IN ('partial','received','closed') THEN
      RAISE EXCEPTION
        'Income can be recognised only after bank money arrives';
    END IF;
    UPDATE public.policy_claims
       SET income_recognized_at = now(),
           income_recognized_by = auth.uid(), updated_at = now()
     WHERE id = _claim;
    UPDATE public.policy_accruals
       SET income_recognized_at = now(),
           income_recognized_by = auth.uid(), updated_at = now()
     WHERE claim_id = _claim AND settled_amount > 0
       AND income_recognized_at IS NULL;
    v_amount := c.received_amount;
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'approve_income_recognition',
            jsonb_build_object('claim', _claim, 'claim_no', c.claim_no,
                               'amount', v_amount));
    RETURN jsonb_build_object('claim_no', c.claim_no,
                              'recognized', v_amount);
  ELSIF _accrual IS NOT NULL THEN
    SELECT * INTO a FROM public.policy_accruals
     WHERE id = _accrual FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Accrual not found'; END IF;
    IF a.settled_amount <= 0
       OR a.status NOT IN ('partial','received','settled') THEN
      RAISE EXCEPTION
        'Income can be recognised only after money is received/settled';
    END IF;
    UPDATE public.policy_accruals
       SET income_recognized_at = now(),
           income_recognized_by = auth.uid(), updated_at = now()
     WHERE id = _accrual;
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'approve_income_recognition',
            jsonb_build_object('accrual', _accrual,
                               'amount', a.settled_amount));
    RETURN jsonb_build_object('accrual', _accrual,
                              'recognized', a.settled_amount);
  END IF;
  RAISE EXCEPTION 'Choose a claim or an accrual';
END $$;
REVOKE ALL ON FUNCTION public.approve_income_recognition(uuid, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_income_recognition(uuid, uuid)
  TO authenticated;

-- -------------------------------------- updated 0102 functions
DROP FUNCTION IF EXISTS public.policy_compute_sale_lines(uuid);
CREATE OR REPLACE FUNCTION public.policy_compute_sale_lines(_sale uuid)
RETURNS TABLE (
  policy_id uuid, policy_name text, policy_type text,
  sale_item_id uuid, imei text, brand text, beneficiary text,
  funder text, amount numeric, is_cashback boolean, sr_route text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH s AS (SELECT * FROM public.sales WHERE id = _sale),
  items AS (
    SELECT si.id AS sale_item_id, si.price, ii.imei,
           p.id AS product_id, p.brand, p.model
      FROM public.sale_items si
      JOIN public.inventory_items ii ON ii.id = si.item_id
      JOIN public.products p ON p.id = ii.product_id
     WHERE si.sale_id = _sale
  ),
  matched AS (
    SELECT pm.id AS policy_id, pm.name AS policy_name,
           pm.policy_type, pm.beneficiary, pm.funder, pm.stacking, pm.sr_route,
           pm.fixed_amount, pm.percent, pm.slab, pm.min_qty,
           i.sale_item_id, i.imei, i.brand, i.price,
           count(*) OVER (PARTITION BY pm.id) AS qty,
           row_number() OVER (PARTITION BY pm.id
                              ORDER BY i.sale_item_id) AS rn
      FROM public.policy_master pm
      CROSS JOIN s
      JOIN items i
        ON lower(trim(pm.brand)) = lower(trim(i.brand))
       AND (pm.product_id IS NULL OR pm.product_id = i.product_id)
       AND (pm.model IS NULL OR trim(pm.model) = ''
            OR lower(trim(pm.model)) = lower(trim(i.model)))
       AND (pm.branch_id IS NULL OR pm.branch_id = s.branch_id)
       AND (pm.starts_on IS NULL
            OR (s.created_at AT TIME ZONE 'Asia/Dhaka')::date
               >= pm.starts_on)
       AND (pm.ends_on IS NULL
            OR (s.created_at AT TIME ZONE 'Asia/Dhaka')::date
               <= pm.ends_on)
       AND (pm.sale_types IS NULL OR cardinality(pm.sale_types) = 0
            OR 'all' = ANY (pm.sale_types)
            OR s.sale_type = ANY (pm.sale_types))
     WHERE pm.active
  ),
  tiered AS (
    SELECT m.*,
      CASE WHEN m.policy_type = 'slab' AND m.slab IS NOT NULL THEN
        coalesce((SELECT (t->>'fixed_amount')::numeric
                    FROM jsonb_array_elements(m.slab) t
                   WHERE coalesce((t->>'min_qty')::int, 0) <= m.qty
                   ORDER BY coalesce((t->>'min_qty')::int, 0) DESC
                   LIMIT 1), m.fixed_amount)
      ELSE m.fixed_amount END AS eff_fixed,
      CASE WHEN m.policy_type = 'slab' AND m.slab IS NOT NULL THEN
        coalesce((SELECT (t->>'percent')::numeric
                    FROM jsonb_array_elements(m.slab) t
                   WHERE coalesce((t->>'min_qty')::int, 0) <= m.qty
                   ORDER BY coalesce((t->>'min_qty')::int, 0) DESC
                   LIMIT 1), m.percent)
      ELSE m.percent END AS eff_percent,
      CASE WHEN m.policy_type = 'slab' AND m.slab IS NOT NULL
                AND m.rn = 1 THEN
        coalesce((SELECT (t->>'bonus')::numeric
                    FROM jsonb_array_elements(m.slab) t
                   WHERE coalesce((t->>'min_qty')::int, 0) <= m.qty
                   ORDER BY coalesce((t->>'min_qty')::int, 0) DESC
                   LIMIT 1), 0)
      ELSE 0 END AS eff_bonus
      FROM matched m
     WHERE m.qty >= m.min_qty
  ),
  priced AS (
    SELECT t.*,
      round(t.eff_fixed + t.price * t.eff_percent / 100
            + t.eff_bonus, 2) AS amt,
      (t.policy_type = 'cashback' OR t.beneficiary = 'customer')
        AS cb
      FROM tiered t
  ),
  ranked AS (
    SELECT p.*,
      CASE WHEN p.stacking THEN 1
           ELSE row_number() OVER (
                  PARTITION BY p.sale_item_id, p.beneficiary,
                               p.stacking
                  ORDER BY p.amt DESC, p.policy_id)
      END AS keep_rank
      FROM priced p
     WHERE p.amt > 0
  )
  SELECT policy_id, policy_name, policy_type, sale_item_id, imei,
         brand, beneficiary, funder, amt, cb, sr_route
    FROM ranked WHERE keep_rank = 1
$$;
REVOKE ALL ON FUNCTION public.policy_compute_sale_lines(uuid)
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------- policy CRUD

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
DECLARE v_id uuid;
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
                THEN coalesce(s.sr_user_id, s.created_by) END,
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
     WHERE NOT EXISTS (
             SELECT 1 FROM public.policy_accruals a
              WHERE a.policy_id = l.policy_id
                AND a.status NOT IN ('reversed','rejected')
                AND ((l.sale_item_id IS NOT NULL
                      AND a.sale_item_id = l.sale_item_id
                      AND a.beneficiary = l.beneficiary)
                     OR (l.imei IS NOT NULL AND a.imei = l.imei)))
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

  IF v_created > 0 THEN
    INSERT INTO public.audit_logs (user_id, action, details)
    VALUES (auth.uid(), 'record_policy_accruals',
            jsonb_build_object('sale', s.id, 'invoice', s.invoice_no,
                               'created', v_created, 'total', v_total,
                               'cashback_given',
                               coalesce(_cashback_given, false)));
  END IF;
  RETURN jsonb_build_object('created', v_created, 'total', v_total,
                            'lines', v_lines);
END $$;
REVOKE ALL ON FUNCTION public.record_policy_accruals_for_sale(
  uuid, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_policy_accruals_for_sale(
  uuid, boolean, text) TO authenticated;

-- Record OPTIONAL cashback actually given for a sale. This is the
-- moment the brand receivable enters the accounts. _amount may
-- override the policy amount (single cashback line / chosen policy).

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

-- ------------------------------------------------------------ claims
-- Bundle every pending brand-funded accrual of one brand (and
-- optionally one branch) whose sale date falls in the period into
-- a draft claim; accruals move to 'submitted' under the claim.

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
  SELECT coalesce(sum(amount - settled_amount), 0), count(*)
    INTO v_total, v_count
    FROM public.policy_accruals
   WHERE lower(trim(brand)) = lower(trim(_brand))
     AND funder = 'brand' AND status = 'pending'
     AND sr_route <> 'direct_brand'
     AND claim_id IS NULL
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
     SET claim_id = v_claim, status = 'submitted', updated_at = now()
   WHERE lower(trim(brand)) = lower(trim(_brand))
     AND funder = 'brand' AND status = 'pending'
     AND sr_route <> 'direct_brand'
     AND claim_id IS NULL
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
        AND c.status IN ('draft','submitted','partial') THEN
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
       SET status = CASE WHEN _status = 'approved'
                         THEN 'approved' ELSE 'partial' END,
           updated_at = now()
     WHERE claim_id = _claim AND status = 'submitted';
  ELSIF _status = 'rejected'
        AND c.status IN ('draft','submitted','partial') THEN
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
  ELSIF _status = 'closed' AND c.status IN ('received','partial') THEN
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

-- Brand money arriving in the owner's bank (partial allowed). The
-- receipt is allocated FIFO across the claim's accruals; each
-- accrual becomes 'received' when fully covered, else 'partial'.

DROP FUNCTION IF EXISTS public.record_policy_bank_receipt(uuid, numeric, text, text, text, date);
CREATE OR REPLACE FUNCTION public.record_policy_bank_receipt(
  _claim uuid, _amount numeric, _method text DEFAULT 'bank',
  _reference text DEFAULT NULL, _bank_account text DEFAULT NULL,
  _received_on date DEFAULT NULL,
  _bank_account_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  c public.policy_claims%ROWTYPE;
  ba public.brand_bank_accounts%ROWTYPE;
  v_cap numeric; v_left numeric; a record; v_take numeric;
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
  v_cap := coalesce(c.approved_amount, c.total_amount)
           - c.received_amount;
  IF _amount > v_cap THEN
    RAISE EXCEPTION
      'Receipt % is more than the outstanding % on this claim',
      _amount, v_cap;
  END IF;
  INSERT INTO public.policy_settlements (
    claim_id, amount, method, reference, kind, settled_on, created_by)
  VALUES (_claim, _amount, coalesce(nullif(_method, ''), 'bank'),
          nullif(trim(coalesce(_reference, '')), ''),
          'brand_receipt',
          coalesce(_received_on,
                   (now() AT TIME ZONE 'Asia/Dhaka')::date),
          auth.uid());
  v_left := _amount;
  FOR a IN
    SELECT * FROM public.policy_accruals
     WHERE claim_id = _claim
       AND status IN ('submitted','approved','partial')
       AND settled_amount < amount
     ORDER BY sale_date, created_at, id
     FOR UPDATE
  LOOP
    EXIT WHEN v_left <= 0;
    v_take := least(a.amount - a.settled_amount, v_left);
    UPDATE public.policy_accruals
       SET settled_amount = settled_amount + v_take,
           status = CASE WHEN settled_amount + v_take >= amount
                         THEN 'received' ELSE 'partial' END,
           updated_at = now()
     WHERE id = a.id;
    v_left := v_left - v_take;
  END LOOP;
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
  uuid, numeric, text, text, text, date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_policy_bank_receipt(
  uuid, numeric, text, text, text, date, uuid) TO authenticated;

-- ---------------------------------------------- settle / write off
-- Pay an SR/salesman, adjust a retailer, or record a single brand
-- receipt against one accrual. Partial allowed; capped at the
-- outstanding amount.

CREATE OR REPLACE FUNCTION public.settle_policy_accrual(
  _accrual uuid, _amount numeric, _method text, _reference text,
  _kind text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE a public.policy_accruals%ROWTYPE;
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
  IF a.status IN ('rejected','reversed','settled','received') THEN
    RAISE EXCEPTION 'This accrual is % and cannot be settled', a.status;
  END IF;
  IF coalesce(_amount, 0) <= 0
     OR _amount > a.amount - a.settled_amount THEN
    RAISE EXCEPTION 'Amount must be within the outstanding %',
      a.amount - a.settled_amount;
  END IF;
  INSERT INTO public.policy_settlements (
    accrual_id, amount, method, reference, kind, created_by)
  VALUES (_accrual, _amount,
          CASE WHEN a.sr_route = 'direct_brand' THEN 'adjustment'
               ELSE coalesce(nullif(_method, ''), 'cash') END,
          nullif(trim(coalesce(_reference, '')), ''),
          CASE WHEN a.sr_route = 'direct_brand'
                    AND _kind = 'sr_payout'
               THEN 'brand_direct_sr' ELSE _kind END,
          auth.uid());
  UPDATE public.policy_accruals
     SET settled_amount = settled_amount + _amount,
         status = CASE WHEN settled_amount + _amount >= amount
                       THEN CASE WHEN _kind = 'brand_receipt'
                                 THEN 'received' ELSE 'settled' END
                       ELSE 'partial' END,
         updated_at = now()
   WHERE id = _accrual
  RETURNING * INTO a;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'settle_policy_accrual',
          jsonb_build_object('accrual', _accrual, 'amount', _amount,
                             'kind', _kind, 'method', _method));
  RETURN jsonb_build_object('status', a.status,
                            'outstanding', a.amount - a.settled_amount);
END $$;
REVOKE ALL ON FUNCTION public.settle_policy_accrual(
  uuid, numeric, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.settle_policy_accrual(
  uuid, numeric, text, text, text) TO authenticated;

-- Reject (brand will not pay / not valid) or write off as a loss
-- (cashback was given but the brand never paid). Reason required.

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
    'is_admin', v_admin,
    'summary', jsonb_build_object(
      'brand_receivable', coalesce((SELECT sum(amount - settled_amount)
        FROM open_acc WHERE funder = 'brand'
          AND sr_route <> 'direct_brand'), 0),
      'sr_direct_pending', coalesce((SELECT sum(amount - settled_amount)
        FROM open_acc WHERE sr_route = 'direct_brand'), 0),
      'flagged_count', (SELECT count(*) FROM acc WHERE flagged
        AND status IN ('pending','submitted','approved','partial')),
      'overdue_claims', CASE WHEN v_admin THEN coalesce((
        SELECT count(*) FROM public.policy_claims
         WHERE due_date IS NOT NULL AND due_date < v_today
           AND status IN ('draft','submitted','approved','partial')
           AND coalesce(approved_amount, total_amount)
               > received_amount), 0) ELSE 0 END,
      'overdue_claim_amount', CASE WHEN v_admin THEN coalesce((
        SELECT sum(coalesce(approved_amount, total_amount)
                   - received_amount)
          FROM public.policy_claims
         WHERE due_date IS NOT NULL AND due_date < v_today
           AND status IN ('draft','submitted','approved','partial')), 0)
        ELSE 0 END,
      'income_recognized', CASE WHEN v_admin THEN coalesce((
        SELECT sum(settled_amount) FROM acc
         WHERE income_recognized_at IS NOT NULL
           AND beneficiary IN ('dealer_house','shop_owner')), 0)
        ELSE 0 END,
      'income_pending_approval', CASE WHEN v_admin THEN coalesce((
        SELECT sum(settled_amount) FROM acc
         WHERE income_recognized_at IS NULL AND settled_amount > 0
           AND beneficiary IN ('dealer_house','shop_owner')
           AND status IN ('partial','received','settled')), 0)
        ELSE 0 END,
      'cashback_outstanding', coalesce((
        SELECT sum(amount - settled_amount) FROM open_acc
         WHERE cashback_given AND funder = 'brand'), 0),
      'sr_payable', coalesce((SELECT sum(amount - settled_amount)
        FROM open_acc WHERE beneficiary IN ('sr','salesman')
          AND sr_route <> 'direct_brand'), 0),
      'retailer_payable', coalesce((SELECT sum(amount - settled_amount)
        FROM open_acc WHERE beneficiary = 'retailer'), 0),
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
        FROM (SELECT brand, sum(amount - settled_amount) AS receivable,
                     count(*) AS n
                FROM open_acc WHERE funder = 'brand'
                 AND sr_route <> 'direct_brand'
               GROUP BY brand) b), '[]'::jsonb),
      'by_beneficiary', coalesce((SELECT jsonb_agg(jsonb_build_object(
          'beneficiary', beneficiary, 'open_amount', open_amount,
          'accruals', n) ORDER BY open_amount DESC)
        FROM (SELECT beneficiary,
                     sum(amount - settled_amount) AS open_amount,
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
      'policy_income', coalesce((SELECT sum(settled_amount) FROM acc
        WHERE funder = 'brand'
          AND beneficiary IN ('dealer_house','shop_owner')
          AND income_recognized_at IS NOT NULL
          AND (income_recognized_at AT TIME ZONE 'Asia/Dhaka')::date
              BETWEEN v_from AND v_to), 0),
      'pending_policy_income', coalesce((SELECT sum(amount - settled_amount)
        FROM acc
       WHERE funder = 'brand'
         AND beneficiary IN ('dealer_house','shop_owner')
         AND status IN ('pending','submitted','approved','partial')
         AND sale_date BETWEEN v_from AND v_to), 0)
        + coalesce((SELECT sum(settled_amount) FROM acc
       WHERE funder = 'brand'
         AND beneficiary IN ('dealer_house','shop_owner')
         AND income_recognized_at IS NULL AND settled_amount > 0
         AND status IN ('partial','received','settled')), 0),
      'dealer_funded_cost', coalesce((SELECT sum(amount) FROM acc
        WHERE funder = 'dealer_house'
          AND status NOT IN ('reversed','rejected')
          AND sale_date BETWEEN v_from AND v_to), 0),
      'cashback_given', coalesce((SELECT sum(amount) FROM acc
        WHERE cashback_given
          AND status NOT IN ('reversed','rejected')
          AND sale_date BETWEEN v_from AND v_to), 0),
      'brand_received', coalesce((SELECT sum(amount)
        FROM public.policy_settlements
       WHERE kind = 'brand_receipt'
         AND settled_on BETWEEN v_from AND v_to), 0),
      'writeoff_loss', coalesce((SELECT sum(st.amount)
        FROM public.policy_settlements st
        JOIN acc ON acc.id = st.accrual_id
       WHERE st.kind = 'writeoff_loss'
         AND st.settled_on BETWEEN v_from AND v_to), 0)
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
                     a.amount - a.settled_amount AS outstanding,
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
               LIMIT 1000) x), '[]'::jsonb),
    'claims', CASE WHEN NOT v_admin THEN '[]'::jsonb ELSE coalesce((
      SELECT jsonb_agg(row_to_json(x) ORDER BY x.created_at DESC)
        FROM (SELECT c.*, b.name AS branch_name,
                     coalesce(c.approved_amount, c.total_amount)
                       - c.received_amount AS outstanding,
                     (SELECT count(*) FROM public.policy_accruals a
                       WHERE a.claim_id = c.id) AS accrual_count,
                     (c.due_date IS NOT NULL AND c.due_date < v_today
                      AND c.status IN ('draft','submitted','approved',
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
                     account_number, branch_name, active, note,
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
               ORDER BY s.created_at DESC LIMIT 100) x),
      '[]'::jsonb) END
  ) INTO v;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION public.policy_centre(uuid, date, date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.policy_centre(uuid, date, date)
  TO authenticated;

-- ------------------------------------------------- backup classify
-- The four new tables join the 360 backup (89 tables, FK-safe
-- order: policy tables after customers/retailers/sales exist).

-- ------------------------------------------------- backup classify
-- brand_bank_accounts joins the 360 backup (90 tables).
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'policy_claims', 'policy_accruals', 'policy_settlements', 'brand_bank_accounts', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'chat_conversation_members', 'chat_call_signals'] $$;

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
    WHEN 'operational' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'policy_claims', 'policy_accruals', 'policy_settlements', 'brand_bank_accounts', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash']
    WHEN 'master' THEN ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'policy_claims', 'policy_accruals', 'policy_settlements', 'brand_bank_accounts', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'policy_claims', 'policy_accruals', 'policy_settlements', 'brand_bank_accounts', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'chat_conversation_members', 'chat_call_signals']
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
    RAISE EXCEPTION '0103 NOT APPLIED: unclassified public tables: %',
      v_unclassified;
  END IF;
  IF array_length(public.backup_v2_tables(), 1) <> 90 THEN
    RAISE EXCEPTION '0103 NOT APPLIED: backup allowlist is not 90 tables';
  END IF;
  IF has_table_privilege('authenticated',
       'public.brand_bank_accounts', 'INSERT') THEN
    RAISE EXCEPTION '0103 NOT APPLIED: direct writes to brand bank accounts must stay revoked';
  END IF;
END $$;

-- Phase 4 completeness: a returned/cancelled sale auto-reverses
-- its policy accruals (settled money stays in settlements for
-- recovery tracking). Additive trigger on the new tables only;
-- the return flow itself is unchanged.
CREATE OR REPLACE FUNCTION public.policy_reverse_on_sale_return()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF NEW.status = 'returned' AND OLD.status IS DISTINCT FROM 'returned' THEN
    UPDATE public.policy_accruals
       SET status = 'reversed',
           note = coalesce(note || ' · ', '')
                  || 'Auto-reversed: sale returned',
           updated_at = now()
     WHERE sale_id = NEW.id AND status <> 'reversed';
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
