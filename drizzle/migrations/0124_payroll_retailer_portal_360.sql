-- 0124 — Package 8b: payroll detail + retailer self-service
-- secure view. ADDITIVE ONLY. Accounts / Daily Cash untouched
-- (byte-identical); the old Employees-page payroll (run_payroll,
-- employee_payroll) keeps working — paying here also writes the
-- legacy employee_payroll row so the old page shows the salary as
-- paid and cannot double-pay the same month.
--
-- Payroll privacy decision: Super Admin / Dealer Admin /
-- Accountant manage; Owner/Auditor read all; Branch Manager sees
-- ONLY own-branch staff lines (never other branches, cannot edit
-- salary structure, approve or pay); Dealer Manager, Sales and SR
-- get no payroll. Approval is Super Admin only.
-- SR commission is shown as a REFERENCE amount only and is never
-- added to net pay (commission is paid through its own payout
-- flow — no double pay).
--
-- Retailer portal: secure token link. Only the SHA-256 hash is
-- stored; the plain token is shown once at creation. Tokens
-- expire, are revocable, every access is audit-logged and rate
-- limited. A retailer sees only their own statement / balance /
-- orders / invoices / receipts and the RETAILER price list
-- (never dealer price or cost), and can place an order request
-- that becomes a pending-approval sales order (credit checks
-- still happen at approval — no bypass).
-- Backup grows 132 -> 138 tables, schema 124.

CREATE TABLE IF NOT EXISTS public.employee_salary_structures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  profile_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  basic_salary numeric(14,2) NOT NULL DEFAULT 0 CHECK (basic_salary >= 0),
  house_allowance numeric(14,2) NOT NULL DEFAULT 0 CHECK (house_allowance >= 0),
  transport_allowance numeric(14,2) NOT NULL DEFAULT 0 CHECK (transport_allowance >= 0),
  other_allowance numeric(14,2) NOT NULL DEFAULT 0 CHECK (other_allowance >= 0),
  fixed_deduction numeric(14,2) NOT NULL DEFAULT 0 CHECK (fixed_deduction >= 0),
  payment_method text NOT NULL DEFAULT 'cash' CHECK (payment_method IN
    ('cash','bkash','nagad','bank','cheque','rocket','card','online')),
  payment_reference text,
  effective_from date NOT NULL DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  active boolean NOT NULL DEFAULT true,
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_salary_structure_active
  ON public.employee_salary_structures (employee_id) WHERE active;

CREATE TABLE IF NOT EXISTS public.employee_advances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  balance numeric(14,2) NOT NULL CHECK (balance >= 0),
  method text NOT NULL DEFAULT 'cash' CHECK (method IN
    ('cash','bkash','nagad','bank','cheque','rocket','card','online')),
  reference text,
  note text,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','settled','void')),
  transaction_id uuid REFERENCES public.transactions(id) ON DELETE SET NULL,
  given_on date NOT NULL DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (balance <= amount)
);

CREATE TABLE IF NOT EXISTS public.payroll_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  period text NOT NULL CHECK (period ~ '^\d{4}-\d{2}$'),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','approved','paid','void')),
  leave_deduct boolean NOT NULL DEFAULT false,
  total_gross numeric(14,2) NOT NULL DEFAULT 0,
  total_deductions numeric(14,2) NOT NULL DEFAULT 0,
  total_net numeric(14,2) NOT NULL DEFAULT 0,
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_by uuid,
  approved_at timestamptz,
  paid_by uuid,
  paid_at timestamptz,
  voided_by uuid,
  voided_at timestamptz,
  void_reason text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_payroll_run_open
  ON public.payroll_runs (branch_id, period) WHERE status <> 'void';

CREATE TABLE IF NOT EXISTS public.payroll_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES public.payroll_runs(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  payslip_no text NOT NULL UNIQUE DEFAULT
    ('PAY-' || to_char(now(), 'YYMM') || '-'
     || substr(gen_random_uuid()::text, 1, 8)),
  basic_salary numeric(14,2) NOT NULL DEFAULT 0,
  allowances numeric(14,2) NOT NULL DEFAULT 0,
  gross numeric(14,2) NOT NULL DEFAULT 0,
  present_days integer NOT NULL DEFAULT 0,
  absent_days integer NOT NULL DEFAULT 0,
  leave_days integer NOT NULL DEFAULT 0,
  attendance_deduction numeric(14,2) NOT NULL DEFAULT 0,
  fixed_deduction numeric(14,2) NOT NULL DEFAULT 0,
  advance_deduction numeric(14,2) NOT NULL DEFAULT 0,
  loan_deduction numeric(14,2) NOT NULL DEFAULT 0,
  other_deduction numeric(14,2) NOT NULL DEFAULT 0,
  other_allowance numeric(14,2) NOT NULL DEFAULT 0,
  -- Reference only: SR commission for the month, paid through the
  -- commission payout flow. NEVER included in net.
  commission_reference numeric(14,2) NOT NULL DEFAULT 0,
  net numeric(14,2) NOT NULL DEFAULT 0,
  method text NOT NULL DEFAULT 'cash' CHECK (method IN
    ('cash','bkash','nagad','bank','cheque','rocket','card','online')),
  reference text,
  advance_allocations jsonb NOT NULL DEFAULT '[]'::jsonb,
  edit_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, employee_id)
);

CREATE TABLE IF NOT EXISTS public.retailer_portal_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  retailer_id uuid NOT NULL REFERENCES public.retailers(id) ON DELETE CASCADE,
  label text,
  token_hash text NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_by uuid,
  last_used_at timestamptz,
  access_count integer NOT NULL DEFAULT 0,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_portal_tokens_retailer
  ON public.retailer_portal_tokens (retailer_id, revoked_at);

CREATE TABLE IF NOT EXISTS public.retailer_portal_access_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_id uuid REFERENCES public.retailer_portal_tokens(id) ON DELETE CASCADE,
  retailer_id uuid REFERENCES public.retailers(id) ON DELETE CASCADE,
  action text NOT NULL CHECK (action IN ('view','order','denied')),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_portal_log_token_time
  ON public.retailer_portal_access_log (token_id, created_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['employee_salary_structures','employee_advances',
    'payroll_runs','payroll_lines','retailer_portal_tokens',
    'retailer_portal_access_log']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT ALL ON public.%I TO service_role', t);
  END LOOP;
END $$;

-- ------------------------------------------------------------ helpers
CREATE OR REPLACE FUNCTION public.pay8_is_super(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND public.has_role(_uid,'super_admin')
$$;
CREATE OR REPLACE FUNCTION public.pay8_can_manage(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND (public.has_role(_uid,'super_admin')
    OR public.has_role(_uid,'dealer_admin')
    OR public.has_role(_uid,'accountant'))
$$;
CREATE OR REPLACE FUNCTION public.pay8_can_view(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.pay8_can_manage(_uid) OR (_uid IS NOT NULL AND (
    public.has_role(_uid,'owner') OR public.has_role(_uid,'auditor')
    OR public.has_role(_uid,'branch_manager')))
$$;
CREATE OR REPLACE FUNCTION public.pay8_branch_ok(_uid uuid, _branch uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND _branch IS NOT NULL AND (
    public.pay8_can_manage(_uid) OR public.has_role(_uid,'owner')
    OR public.has_role(_uid,'auditor')
    OR (public.has_role(_uid,'branch_manager')
        AND public.user_branch(_uid) = _branch))
$$;
CREATE OR REPLACE FUNCTION public.portal8_can_manage(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND (public.has_role(_uid,'super_admin')
    OR public.has_role(_uid,'dealer_admin')
    OR public.has_role(_uid,'dealer_manager'))
$$;
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['pay8_is_super(uuid)','pay8_can_manage(uuid)',
    'pay8_can_view(uuid)','pay8_branch_ok(uuid,uuid)','portal8_can_manage(uuid)']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon, authenticated', f);
  END LOOP;
END $$;

-- ------------------------------------------------------------ payroll read
CREATE OR REPLACE FUNCTION public.pay8_centre(p jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_all boolean := public.pay8_can_manage(v_uid)
    OR public.has_role(v_uid,'owner') OR public.has_role(v_uid,'auditor');
  v_branch uuid := nullif(p->>'branch_id','')::uuid;
BEGIN
  IF NOT public.pay8_can_view(v_uid) THEN
    RAISE EXCEPTION 'You cannot open payroll';
  END IF;
  IF NOT v_all THEN v_branch := public.user_branch(v_uid); END IF;
  RETURN jsonb_build_object(
    'can_manage', public.pay8_can_manage(v_uid),
    'is_super', public.pay8_is_super(v_uid),
    'branches', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id',b.id,'name',b.name,'code',b.code) ORDER BY b.name)
      FROM public.branches b WHERE b.active
        AND (v_all OR b.id=public.user_branch(v_uid))),'[]'::jsonb),
    'employees', coalesce((SELECT jsonb_agg(x ORDER BY x->>'name') FROM (
        SELECT jsonb_build_object('id',e.id,'name',e.name,'phone',e.phone,
          'designation',e.designation,'branch_id',e.branch_id,
          'branch_name',br.name,'salary',e.salary,'active',e.active,
          'structure',(SELECT jsonb_build_object(
              'id',s.id,'profile_id',s.profile_id,
              'basic_salary',s.basic_salary,
              'house_allowance',s.house_allowance,
              'transport_allowance',s.transport_allowance,
              'other_allowance',s.other_allowance,
              'fixed_deduction',s.fixed_deduction,
              'payment_method',s.payment_method,
              'payment_reference',CASE WHEN public.pay8_can_manage(v_uid)
                THEN s.payment_reference END,
              'effective_from',s.effective_from)
            FROM public.employee_salary_structures s
            WHERE s.employee_id=e.id AND s.active),
          'advance_balance',(SELECT coalesce(sum(a.balance),0)
            FROM public.employee_advances a
            WHERE a.employee_id=e.id AND a.status='active')) AS x
        FROM public.employees e JOIN public.branches br ON br.id=e.branch_id
        WHERE (v_branch IS NULL OR e.branch_id=v_branch)
          AND (v_all OR e.branch_id=public.user_branch(v_uid))) s),'[]'::jsonb),
    'advances', coalesce((SELECT jsonb_agg(x ORDER BY x->>'created_at' DESC) FROM (
        SELECT jsonb_build_object('id',a.id,'employee_id',a.employee_id,
          'employee_name',e.name,'branch_id',a.branch_id,'amount',a.amount,
          'balance',a.balance,'method',a.method,'status',a.status,
          'given_on',a.given_on,'note',a.note,'created_at',a.created_at) AS x
        FROM public.employee_advances a
        JOIN public.employees e ON e.id=a.employee_id
        WHERE (v_branch IS NULL OR a.branch_id=v_branch)
          AND (v_all OR a.branch_id=public.user_branch(v_uid))
        ORDER BY a.created_at DESC LIMIT 200) s),'[]'::jsonb),
    'runs', coalesce((SELECT jsonb_agg(x ORDER BY x->>'period' DESC, x->>'created_at' DESC) FROM (
        SELECT jsonb_build_object('id',r.id,'branch_id',r.branch_id,
          'branch_name',br.name,'period',r.period,'status',r.status,
          'leave_deduct',r.leave_deduct,'total_gross',r.total_gross,
          'total_deductions',r.total_deductions,'total_net',r.total_net,
          'note',r.note,'created_at',r.created_at,
          'approved_at',r.approved_at,'paid_at',r.paid_at,
          'lines',(SELECT coalesce(jsonb_agg(jsonb_build_object(
              'id',l.id,'employee_id',l.employee_id,
              'employee_name',e.name,'designation',e.designation,
              'payslip_no',l.payslip_no,'basic_salary',l.basic_salary,
              'allowances',l.allowances,'gross',l.gross,
              'present_days',l.present_days,'absent_days',l.absent_days,
              'leave_days',l.leave_days,
              'attendance_deduction',l.attendance_deduction,
              'fixed_deduction',l.fixed_deduction,
              'advance_deduction',l.advance_deduction,
              'loan_deduction',l.loan_deduction,
              'other_deduction',l.other_deduction,
              'other_allowance',l.other_allowance,
              'commission_reference',l.commission_reference,
              'net',l.net,'method',l.method,'reference',l.reference)
              ORDER BY e.name),'[]'::jsonb)
            FROM public.payroll_lines l
            JOIN public.employees e ON e.id=l.employee_id
            WHERE l.run_id=r.id)) AS x
        FROM public.payroll_runs r JOIN public.branches br ON br.id=r.branch_id
        WHERE (v_branch IS NULL OR r.branch_id=v_branch)
          AND (v_all OR r.branch_id=public.user_branch(v_uid))
        ORDER BY r.period DESC LIMIT 60) s),'[]'::jsonb),
    'portal_tokens', CASE WHEN public.portal8_can_manage(v_uid) THEN
      coalesce((SELECT jsonb_agg(x ORDER BY x->>'created_at' DESC) FROM (
        SELECT jsonb_build_object('id',tk.id,'retailer_id',tk.retailer_id,
          'retailer_name',rt.shop_name,'label',tk.label,
          'expires_at',tk.expires_at,'revoked_at',tk.revoked_at,
          'last_used_at',tk.last_used_at,'access_count',tk.access_count,
          'created_at',tk.created_at) AS x
        FROM public.retailer_portal_tokens tk
        JOIN public.retailers rt ON rt.id=tk.retailer_id
        ORDER BY tk.created_at DESC LIMIT 200) s),'[]'::jsonb)
      ELSE '[]'::jsonb END,
    'retailers', CASE WHEN public.portal8_can_manage(v_uid) THEN
      coalesce((SELECT jsonb_agg(jsonb_build_object('id',rt.id,
          'shop_name',rt.shop_name,'phone',rt.phone,
          'approval_status',rt.approval_status) ORDER BY rt.shop_name)
        FROM public.retailers rt LIMIT 1000),'[]'::jsonb)
      ELSE '[]'::jsonb END,
    'can_portal', public.portal8_can_manage(v_uid)
  );
END $$;
REVOKE ALL ON FUNCTION public.pay8_centre(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pay8_centre(jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.pay8_structure_upsert(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_emp uuid := nullif(p->>'employee_id','')::uuid;
  e public.employees%ROWTYPE; s public.employee_salary_structures%ROWTYPE;
BEGIN
  IF NOT public.pay8_can_manage(v_uid) THEN
    RAISE EXCEPTION 'Only Super/Dealer Admin or Accountant can set salary structure';
  END IF;
  SELECT * INTO e FROM public.employees WHERE id=v_emp;
  IF NOT FOUND THEN RAISE EXCEPTION 'Employee not found'; END IF;
  UPDATE public.employee_salary_structures SET active=false, updated_at=now()
   WHERE employee_id=v_emp AND active;
  INSERT INTO public.employee_salary_structures
    (employee_id,profile_id,basic_salary,house_allowance,transport_allowance,
     other_allowance,fixed_deduction,payment_method,payment_reference,
     effective_from,note,created_by)
  VALUES (v_emp,nullif(p->>'profile_id','')::uuid,
    coalesce(public.stock8_num(p->>'basic_salary'),e.salary,0),
    coalesce(public.stock8_num(p->>'house_allowance'),0),
    coalesce(public.stock8_num(p->>'transport_allowance'),0),
    coalesce(public.stock8_num(p->>'other_allowance'),0),
    coalesce(public.stock8_num(p->>'fixed_deduction'),0),
    coalesce(public.stock8_method(p->>'payment_method'),'cash'),
    nullif(trim(coalesce(p->>'payment_reference','')),''),
    coalesce(nullif(p->>'effective_from','')::date,
             (now() AT TIME ZONE 'Asia/Dhaka')::date),
    nullif(trim(coalesce(p->>'note','')),''),v_uid)
  RETURNING * INTO s;
  PERFORM public.stock8_audit(v_uid,'pay8_structure_upsert',
    jsonb_build_object('employee_id',v_emp,'basic',s.basic_salary));
  RETURN jsonb_build_object('id',s.id,'employee_id',v_emp);
END $$;
REVOKE ALL ON FUNCTION public.pay8_structure_upsert(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pay8_structure_upsert(jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.pay8_advance_give(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_emp uuid := nullif(p->>'employee_id','')::uuid;
  v_amount numeric := public.stock8_num(p->>'amount');
  v_method text := public.stock8_method(p->>'method');
  e public.employees%ROWTYPE; a public.employee_advances%ROWTYPE; v_txn uuid;
BEGIN
  SELECT * INTO e FROM public.employees WHERE id=v_emp;
  IF NOT FOUND THEN RAISE EXCEPTION 'Employee not found'; END IF;
  IF NOT (public.pay8_can_manage(v_uid)
      OR (public.has_role(v_uid,'branch_manager')
          AND public.user_branch(v_uid)=e.branch_id)) THEN
    RAISE EXCEPTION 'You cannot give advances in this branch';
  END IF;
  IF coalesce(v_amount,0) <= 0 THEN RAISE EXCEPTION 'Advance amount must be positive'; END IF;
  IF v_method IS NULL THEN RAISE EXCEPTION 'Choose a valid payment method'; END IF;
  INSERT INTO public.transactions
    (branch_id,kind,category,amount,note,ref_id,method,reference,created_by)
  VALUES (e.branch_id,'expense','Staff advance',v_amount,
    'Staff advance: '||e.name,NULL,v_method,
    nullif(trim(coalesce(p->>'reference','')),''),v_uid)
  RETURNING id INTO v_txn;
  INSERT INTO public.employee_advances
    (employee_id,branch_id,amount,balance,method,reference,note,
     transaction_id,created_by)
  VALUES (v_emp,e.branch_id,v_amount,v_amount,v_method,
    nullif(trim(coalesce(p->>'reference','')),''),
    nullif(trim(coalesce(p->>'note','')),''),v_txn,v_uid)
  RETURNING * INTO a;
  UPDATE public.transactions SET ref_id=a.id WHERE id=v_txn;
  PERFORM public.stock8_audit(v_uid,'pay8_advance_give',
    jsonb_build_object('advance_id',a.id,'employee_id',v_emp,'amount',v_amount));
  RETURN jsonb_build_object('id',a.id,'balance',a.balance);
END $$;
REVOKE ALL ON FUNCTION public.pay8_advance_give(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pay8_advance_give(jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.pay8_recalc_run(_run uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE public.payroll_runs r SET
    total_gross=coalesce((SELECT sum(gross+other_allowance)
      FROM public.payroll_lines WHERE run_id=_run),0),
    total_deductions=coalesce((SELECT sum(attendance_deduction
      +fixed_deduction+advance_deduction+loan_deduction+other_deduction)
      FROM public.payroll_lines WHERE run_id=_run),0),
    total_net=coalesce((SELECT sum(net)
      FROM public.payroll_lines WHERE run_id=_run),0),
    updated_at=now()
  WHERE r.id=_run
$$;
REVOKE ALL ON FUNCTION public.pay8_recalc_run(uuid)
  FROM PUBLIC, anon, authenticated;

-- Generate a draft monthly run. Attendance deduction = basic/30
-- per absent day (leave too only when leave_deduct). Advance
-- deduction defaults to the full open balance capped at gross;
-- staff can edit lines before approval.
CREATE OR REPLACE FUNCTION public.pay8_generate(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_branch uuid := nullif(p->>'branch_id','')::uuid;
  v_period text := trim(coalesce(p->>'period',''));
  v_leave boolean := coalesce((p->>'leave_deduct')::boolean,false);
  v_from date; v_to date; r public.payroll_runs%ROWTYPE; e record;
  v_basic numeric; v_allow numeric; v_gross numeric;
  v_present integer; v_absent integer; v_leave_days integer;
  v_att_ded numeric; v_adv numeric; v_comm numeric; v_net numeric;
  v_method text; v_fixed numeric;
BEGIN
  IF v_period !~ '^\d{4}-\d{2}$' THEN
    RAISE EXCEPTION 'Period must look like 2026-01';
  END IF;
  IF NOT (public.pay8_can_manage(v_uid)
      OR (public.has_role(v_uid,'branch_manager')
          AND public.user_branch(v_uid)=v_branch)) THEN
    RAISE EXCEPTION 'You cannot generate payroll for this branch';
  END IF;
  v_from := (v_period||'-01')::date;
  v_to := (v_from + interval '1 month' - interval '1 day')::date;
  INSERT INTO public.payroll_runs(branch_id,period,leave_deduct,note,created_by)
  VALUES (v_branch,v_period,v_leave,
    nullif(trim(coalesce(p->>'note','')),''),v_uid)
  RETURNING * INTO r;
  FOR e IN SELECT emp.*, s.basic_salary AS s_basic, s.house_allowance,
      s.transport_allowance, s.other_allowance AS s_other,
      s.fixed_deduction AS s_fixed, s.payment_method AS s_method,
      s.profile_id AS s_profile
    FROM public.employees emp
    LEFT JOIN public.employee_salary_structures s
      ON s.employee_id=emp.id AND s.active
    WHERE emp.branch_id=v_branch AND emp.active
  LOOP
    v_basic := coalesce(e.s_basic, e.salary, 0);
    v_allow := coalesce(e.house_allowance,0)+coalesce(e.transport_allowance,0)
      +coalesce(e.s_other,0);
    v_gross := v_basic + v_allow;
    SELECT count(*) FILTER (WHERE status IN ('present','late')),
           count(*) FILTER (WHERE status='absent'),
           count(*) FILTER (WHERE status='leave')
      INTO v_present, v_absent, v_leave_days
      FROM public.attendance
     WHERE employee_id=e.id AND day BETWEEN v_from AND v_to;
    v_att_ded := round(v_basic/30.0 *
      (coalesce(v_absent,0) + CASE WHEN v_leave THEN coalesce(v_leave_days,0) ELSE 0 END),2);
    v_att_ded := least(v_att_ded, v_gross);
    v_fixed := least(coalesce(e.s_fixed,0), greatest(v_gross-v_att_ded,0));
    SELECT coalesce(sum(balance),0) INTO v_adv
      FROM public.employee_advances
     WHERE employee_id=e.id AND status='active';
    v_adv := least(v_adv, greatest(v_gross-v_att_ded-v_fixed,0));
    v_comm := 0;
    IF e.s_profile IS NOT NULL THEN
      SELECT coalesce(sum(amount),0) INTO v_comm
        FROM public.sr_commission_accruals
       WHERE sr_user_id=e.s_profile AND status='accrued'
         AND created_at::date BETWEEN v_from AND v_to;
    END IF;
    v_net := greatest(v_gross-v_att_ded-v_fixed-v_adv,0);
    v_method := coalesce(e.s_method,'cash');
    INSERT INTO public.payroll_lines
      (run_id,employee_id,basic_salary,allowances,gross,present_days,
       absent_days,leave_days,attendance_deduction,fixed_deduction,
       advance_deduction,commission_reference,net,method)
    VALUES (r.id,e.id,v_basic,v_allow,v_gross,coalesce(v_present,0),
      coalesce(v_absent,0),coalesce(v_leave_days,0),v_att_ded,v_fixed,
      v_adv,v_comm,v_net,v_method);
  END LOOP;
  PERFORM public.pay8_recalc_run(r.id);
  PERFORM public.stock8_audit(v_uid,'pay8_generate',
    jsonb_build_object('run_id',r.id,'branch_id',v_branch,'period',v_period));
  SELECT * INTO r FROM public.payroll_runs WHERE id=r.id;
  RETURN jsonb_build_object('id',r.id,'period',r.period,'status',r.status,
    'total_net',r.total_net,
    'lines',(SELECT count(*) FROM public.payroll_lines WHERE run_id=r.id));
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'A payroll run already exists for this branch and month';
END $$;
REVOKE ALL ON FUNCTION public.pay8_generate(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pay8_generate(jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.pay8_line_edit(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_line uuid := nullif(p->>'line_id','')::uuid;
  l public.payroll_lines%ROWTYPE; r public.payroll_runs%ROWTYPE;
BEGIN
  SELECT * INTO l FROM public.payroll_lines WHERE id=v_line FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payroll line not found'; END IF;
  SELECT * INTO r FROM public.payroll_runs WHERE id=l.run_id;
  IF r.status <> 'draft' THEN
    RAISE EXCEPTION 'Only draft payroll lines can be edited';
  END IF;
  IF NOT (public.pay8_can_manage(v_uid)
      OR (public.has_role(v_uid,'branch_manager')
          AND public.user_branch(v_uid)=r.branch_id)) THEN
    RAISE EXCEPTION 'You cannot edit this payroll';
  END IF;
  IF nullif(trim(coalesce(p->>'reason','')),'') IS NULL THEN
    RAISE EXCEPTION 'A reason is required to edit a payroll line';
  END IF;
  UPDATE public.payroll_lines SET
    attendance_deduction=coalesce(public.stock8_num(p->>'attendance_deduction'),attendance_deduction),
    advance_deduction=coalesce(public.stock8_num(p->>'advance_deduction'),advance_deduction),
    loan_deduction=coalesce(public.stock8_num(p->>'loan_deduction'),loan_deduction),
    other_deduction=coalesce(public.stock8_num(p->>'other_deduction'),other_deduction),
    other_allowance=coalesce(public.stock8_num(p->>'other_allowance'),other_allowance),
    method=coalesce(public.stock8_method(p->>'method'),method),
    reference=coalesce(nullif(trim(coalesce(p->>'reference','')),''),reference),
    edit_reason=trim(p->>'reason'), updated_at=now()
  WHERE id=v_line;
  UPDATE public.payroll_lines SET net=greatest(
    gross+other_allowance-attendance_deduction-fixed_deduction
    -advance_deduction-loan_deduction-other_deduction,0)
  WHERE id=v_line RETURNING * INTO l;
  PERFORM public.pay8_recalc_run(r.id);
  PERFORM public.stock8_audit(v_uid,'pay8_line_edit',
    jsonb_build_object('line_id',v_line,'run_id',r.id,'net',l.net,
      'reason',trim(p->>'reason')));
  RETURN jsonb_build_object('id',l.id,'net',l.net);
END $$;
REVOKE ALL ON FUNCTION public.pay8_line_edit(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pay8_line_edit(jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.pay8_approve(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_uid uuid := auth.uid(); r public.payroll_runs%ROWTYPE;
BEGIN
  IF NOT public.pay8_is_super(v_uid) THEN
    RAISE EXCEPTION 'Only Super Admin can approve payroll';
  END IF;
  SELECT * INTO r FROM public.payroll_runs
   WHERE id=nullif(p->>'run_id','')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payroll run not found'; END IF;
  IF r.status <> 'draft' THEN RAISE EXCEPTION 'Only a draft run can be approved'; END IF;
  UPDATE public.payroll_runs SET status='approved',approved_by=v_uid,
    approved_at=now(),updated_at=now() WHERE id=r.id RETURNING * INTO r;
  PERFORM public.stock8_audit(v_uid,'pay8_approve',
    jsonb_build_object('run_id',r.id,'total_net',r.total_net));
  RETURN jsonb_build_object('id',r.id,'status',r.status,'total_net',r.total_net);
END $$;
REVOKE ALL ON FUNCTION public.pay8_approve(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pay8_approve(jsonb) TO authenticated;

-- Pay an approved run: one cash-book expense per payment method
-- ('Staff salary'), advance balances reduced FIFO with allocations
-- recorded on each line, legacy employee_payroll rows written so
-- the old page cannot double-pay.
CREATE OR REPLACE FUNCTION public.pay8_pay(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid(); r public.payroll_runs%ROWTYPE; l record;
  a record; v_left numeric; v_take numeric; v_alloc jsonb; m record;
BEGIN
  IF NOT public.pay8_can_manage(v_uid) THEN
    RAISE EXCEPTION 'Only Super/Dealer Admin or Accountant can pay payroll';
  END IF;
  SELECT * INTO r FROM public.payroll_runs
   WHERE id=nullif(p->>'run_id','')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payroll run not found'; END IF;
  IF r.status <> 'approved' THEN
    RAISE EXCEPTION 'Payroll must be approved by Super Admin before payment';
  END IF;
  FOR l IN SELECT * FROM public.payroll_lines WHERE run_id=r.id LOOP
    IF EXISTS (SELECT 1 FROM public.employee_payroll ep
                WHERE ep.employee_id=l.employee_id AND ep.period=r.period
                  AND ep.amount > 0) THEN
      RAISE EXCEPTION 'Salary already paid for this month (old payroll page)';
    END IF;
    v_left := l.advance_deduction; v_alloc := '[]'::jsonb;
    IF v_left > 0 THEN
      FOR a IN SELECT * FROM public.employee_advances
                WHERE employee_id=l.employee_id AND status='active'
                  AND balance > 0 ORDER BY given_on, created_at FOR UPDATE
      LOOP
        EXIT WHEN v_left <= 0;
        v_take := least(a.balance, v_left);
        UPDATE public.employee_advances SET balance=balance-v_take,
          status=CASE WHEN balance-v_take<=0 THEN 'settled' ELSE 'active' END
        WHERE id=a.id;
        v_alloc := v_alloc || jsonb_build_object(
          'advance_id',a.id,'amount',v_take);
        v_left := v_left - v_take;
      END LOOP;
      IF v_left > 0 THEN
        RAISE EXCEPTION 'Advance deduction exceeds open advance balance';
      END IF;
      UPDATE public.payroll_lines SET advance_allocations=v_alloc
       WHERE id=l.id;
    END IF;
    INSERT INTO public.employee_payroll
      (employee_id,branch_id,period,amount,note,created_by)
    VALUES (l.employee_id,r.branch_id,r.period,l.net,
      'Payroll '||r.period||' · '||l.payslip_no,v_uid)
    ON CONFLICT (employee_id,period) DO UPDATE SET
      amount=EXCLUDED.amount, note=EXCLUDED.note, paid_at=now();
  END LOOP;
  FOR m IN SELECT method, sum(net) AS total FROM public.payroll_lines
            WHERE run_id=r.id GROUP BY method HAVING sum(net) > 0
  LOOP
    INSERT INTO public.transactions
      (branch_id,kind,category,amount,note,ref_id,method,created_by)
    VALUES (r.branch_id,'expense','Staff salary',m.total,
      'Payroll '||r.period,r.id,m.method,v_uid);
  END LOOP;
  UPDATE public.payroll_runs SET status='paid',paid_by=v_uid,paid_at=now(),
    updated_at=now() WHERE id=r.id RETURNING * INTO r;
  PERFORM public.stock8_audit(v_uid,'pay8_pay',
    jsonb_build_object('run_id',r.id,'period',r.period,'total_net',r.total_net));
  RETURN jsonb_build_object('id',r.id,'status',r.status,'total_net',r.total_net);
END $$;
REVOKE ALL ON FUNCTION public.pay8_pay(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pay8_pay(jsonb) TO authenticated;

-- Void: Super Admin only, reason required. Paid runs post the
-- exact reversal income per method and restore advance balances.
CREATE OR REPLACE FUNCTION public.pay8_void(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid(); r public.payroll_runs%ROWTYPE; l record;
  alloc jsonb; m record;
BEGIN
  IF NOT public.pay8_is_super(v_uid) THEN
    RAISE EXCEPTION 'Only Super Admin can void payroll';
  END IF;
  IF nullif(trim(coalesce(p->>'reason','')),'') IS NULL THEN
    RAISE EXCEPTION 'A reason is required to void payroll';
  END IF;
  SELECT * INTO r FROM public.payroll_runs
   WHERE id=nullif(p->>'run_id','')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payroll run not found'; END IF;
  IF r.status='void' THEN RAISE EXCEPTION 'Already void'; END IF;
  IF r.status='paid' THEN
    FOR m IN SELECT method, sum(net) AS total FROM public.payroll_lines
              WHERE run_id=r.id GROUP BY method HAVING sum(net) > 0
    LOOP
      INSERT INTO public.transactions
        (branch_id,kind,category,amount,note,ref_id,method,created_by)
      VALUES (r.branch_id,'income','Staff salary reversal',m.total,
        'Payroll void '||r.period||' — '||trim(p->>'reason'),
        r.id,m.method,v_uid);
    END LOOP;
    FOR l IN SELECT * FROM public.payroll_lines WHERE run_id=r.id LOOP
      FOR alloc IN SELECT * FROM jsonb_array_elements(l.advance_allocations) LOOP
        UPDATE public.employee_advances SET
          balance=balance+(alloc->>'amount')::numeric, status='active'
        WHERE id=(alloc->>'advance_id')::uuid;
      END LOOP;
      UPDATE public.employee_payroll SET amount=0,
        note='Voided payroll '||r.period
      WHERE employee_id=l.employee_id AND period=r.period;
    END LOOP;
  END IF;
  UPDATE public.payroll_runs SET status='void',voided_by=v_uid,
    voided_at=now(),void_reason=trim(p->>'reason'),updated_at=now()
  WHERE id=r.id RETURNING * INTO r;
  PERFORM public.stock8_audit(v_uid,'pay8_void',
    jsonb_build_object('run_id',r.id,'reason',trim(p->>'reason')));
  RETURN jsonb_build_object('id',r.id,'status',r.status);
END $$;
REVOKE ALL ON FUNCTION public.pay8_void(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pay8_void(jsonb) TO authenticated;

-- ------------------------------------------------------------ retailer portal
CREATE OR REPLACE FUNCTION public.portal8_hash(_token text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(coalesce(_token,'')::bytea),'hex')
$$;
REVOKE ALL ON FUNCTION public.portal8_hash(text)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.portal8_token_create(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_retailer uuid := nullif(p->>'retailer_id','')::uuid;
  v_days integer := least(greatest(coalesce((p->>'days')::integer,90),1),365);
  v_token text := replace(gen_random_uuid()::text,'-','')
               || replace(gen_random_uuid()::text,'-','');
  tk public.retailer_portal_tokens%ROWTYPE;
BEGIN
  IF NOT public.portal8_can_manage(v_uid) THEN
    RAISE EXCEPTION 'You cannot create retailer portal links';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.retailers WHERE id=v_retailer) THEN
    RAISE EXCEPTION 'Retailer not found';
  END IF;
  INSERT INTO public.retailer_portal_tokens
    (retailer_id,label,token_hash,expires_at,created_by)
  VALUES (v_retailer,nullif(trim(coalesce(p->>'label','')),''),
    public.portal8_hash(v_token), now()+make_interval(days=>v_days), v_uid)
  RETURNING * INTO tk;
  PERFORM public.stock8_audit(v_uid,'portal8_token_create',
    jsonb_build_object('token_id',tk.id,'retailer_id',v_retailer,
      'expires_at',tk.expires_at));
  -- Plain token returned ONCE; only its hash is stored.
  RETURN jsonb_build_object('id',tk.id,'token',v_token,
    'path','/retailer-portal/'||v_token,'expires_at',tk.expires_at);
END $$;
REVOKE ALL ON FUNCTION public.portal8_token_create(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.portal8_token_create(jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.portal8_token_revoke(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_uid uuid := auth.uid(); tk public.retailer_portal_tokens%ROWTYPE;
BEGIN
  IF NOT public.portal8_can_manage(v_uid) THEN
    RAISE EXCEPTION 'You cannot revoke retailer portal links';
  END IF;
  UPDATE public.retailer_portal_tokens SET revoked_at=now(),revoked_by=v_uid
   WHERE id=nullif(p->>'token_id','')::uuid AND revoked_at IS NULL
  RETURNING * INTO tk;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active token not found'; END IF;
  PERFORM public.stock8_audit(v_uid,'portal8_token_revoke',
    jsonb_build_object('token_id',tk.id,'retailer_id',tk.retailer_id));
  RETURN jsonb_build_object('id',tk.id,'revoked_at',tk.revoked_at);
END $$;
REVOKE ALL ON FUNCTION public.portal8_token_revoke(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.portal8_token_revoke(jsonb) TO authenticated;

-- Validate token + rate limit (120 views/hour, 20 orders/day per
-- token). Returns token row or raises a plain message.
CREATE OR REPLACE FUNCTION public.portal8_auth(_token text, _action text)
RETURNS public.retailer_portal_tokens
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE tk public.retailer_portal_tokens%ROWTYPE; v_count integer;
BEGIN
  IF coalesce(length(trim(_token)),0) < 32 THEN
    RAISE EXCEPTION 'This link is not valid';
  END IF;
  SELECT * INTO tk FROM public.retailer_portal_tokens
   WHERE token_hash=public.portal8_hash(trim(_token)) FOR UPDATE;
  IF NOT FOUND OR tk.revoked_at IS NOT NULL OR tk.expires_at <= now() THEN
    INSERT INTO public.retailer_portal_access_log(token_id,retailer_id,action,detail)
    VALUES (tk.id,tk.retailer_id,'denied',
      jsonb_build_object('reason','invalid_or_expired','wanted',_action));
    RAISE EXCEPTION 'This link is expired or revoked. Please ask the shop for a new link.';
  END IF;
  IF _action='order' THEN
    SELECT count(*) INTO v_count FROM public.retailer_portal_access_log
     WHERE token_id=tk.id AND action='order'
       AND created_at >= now()-interval '1 day';
    IF v_count >= 20 THEN
      RAISE EXCEPTION 'Too many orders today. Please contact the shop.';
    END IF;
  ELSE
    SELECT count(*) INTO v_count FROM public.retailer_portal_access_log
     WHERE token_id=tk.id AND action='view'
       AND created_at >= now()-interval '1 hour';
    IF v_count >= 120 THEN
      RAISE EXCEPTION 'Too many requests. Please try again later.';
    END IF;
  END IF;
  UPDATE public.retailer_portal_tokens SET last_used_at=now(),
    access_count=access_count+1 WHERE id=tk.id RETURNING * INTO tk;
  INSERT INTO public.retailer_portal_access_log(token_id,retailer_id,action)
  VALUES (tk.id,tk.retailer_id,_action);
  RETURN tk;
END $$;
REVOKE ALL ON FUNCTION public.portal8_auth(text,text)
  FROM PUBLIC, anon, authenticated;

-- Retailer self-service view. Retailer price only — dealer price
-- and cost are never selected here.
CREATE OR REPLACE FUNCTION public.portal8_view(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  tk public.retailer_portal_tokens%ROWTYPE;
  rt public.retailers%ROWTYPE;
BEGIN
  tk := public.portal8_auth(p->>'token','view');
  SELECT * INTO rt FROM public.retailers WHERE id=tk.retailer_id;
  RETURN jsonb_build_object(
    'company',(SELECT coalesce(nullif(trim(company_name),''),
        'Firoza Enterprise') FROM public.app_settings WHERE id=1),
    'retailer',jsonb_build_object('id',rt.id,'shop_name',rt.shop_name,
      'owner_name',rt.owner_name,'phone',rt.phone,'area',rt.area,
      'credit_limit',rt.credit_limit,'payment_days',rt.payment_days,
      'status',rt.status),
    'expires_at',tk.expires_at,
    'assignments',coalesce((SELECT jsonb_agg(x ORDER BY x->>'brand') FROM (
        SELECT jsonb_build_object('id',a.id,'brand',a.brand,
          'sr_name',(SELECT full_name FROM public.profiles WHERE id=a.sr_user_id),
          'balance',coalesce((SELECT sum(l.debit-l.credit)
            FROM public.retailer_ledger l WHERE l.assignment_id=a.id),0),
          'active',a.active) AS x
        FROM public.retailer_sr_assignments a
        WHERE a.retailer_id=rt.id) s),'[]'::jsonb),
    'total_balance',coalesce((SELECT sum(l.debit-l.credit)
      FROM public.retailer_ledger l WHERE l.retailer_id=rt.id),0),
    'ledger',coalesce((SELECT jsonb_agg(x ORDER BY x->>'created_at' DESC) FROM (
        SELECT jsonb_build_object('entry_type',l.entry_type,'debit',l.debit,
          'credit',l.credit,'balance_after',l.balance_after,
          'entry_date',l.entry_date,'note',l.note,
          'brand',(SELECT brand FROM public.retailer_sr_assignments a
                    WHERE a.id=l.assignment_id),
          'created_at',l.created_at) AS x
        FROM public.retailer_ledger l WHERE l.retailer_id=rt.id
        ORDER BY l.created_at DESC LIMIT 200) s),'[]'::jsonb),
    'invoices',coalesce((SELECT jsonb_agg(x ORDER BY x->>'created_at' DESC) FROM (
        SELECT jsonb_build_object('id',s.id,'invoice_no',s.invoice_no,
          'total',s.total,'paid',s.paid,'due',greatest(s.total-s.paid,0),
          'status',s.status,'created_at',s.created_at) AS x
        FROM public.sales s WHERE s.retailer_id=rt.id
        ORDER BY s.created_at DESC LIMIT 100) s),'[]'::jsonb),
    'receipts',coalesce((SELECT jsonb_agg(x ORDER BY x->>'created_at' DESC) FROM (
        SELECT jsonb_build_object('receipt_no',c.receipt_no,'amount',c.amount,
          'method',c.method,'cheque_status',c.cheque_status,
          'status',c.status,'collected_on',c.collected_on,
          'created_at',c.created_at) AS x
        FROM public.retailer_collections c WHERE c.retailer_id=rt.id
        ORDER BY c.created_at DESC LIMIT 100) s),'[]'::jsonb),
    'orders',coalesce((SELECT jsonb_agg(x ORDER BY x->>'created_at' DESC) FROM (
        SELECT jsonb_build_object('id',o.id,'order_no',o.order_no,
          'brand',o.brand,'status',o.status,'total',o.total,
          'order_date',o.order_date,'valid_until',o.valid_until,
          'created_at',o.created_at,
          'lines',(SELECT coalesce(jsonb_agg(jsonb_build_object(
              'product_label',ln.product_label,'qty_ordered',ln.qty_ordered,
              'unit_price',ln.unit_price,'qty_delivered',ln.qty_delivered)),
              '[]'::jsonb)
            FROM public.sales_order_lines ln WHERE ln.order_id=o.id)) AS x
        FROM public.sales_orders o WHERE o.retailer_id=rt.id
        ORDER BY o.created_at DESC LIMIT 100) s),'[]'::jsonb),
    'price_list',coalesce((SELECT jsonb_agg(x ORDER BY x->>'brand',x->>'model') FROM (
        SELECT DISTINCT ON (pr.id) jsonb_build_object(
          'product_id',pr.id,'brand',pr.brand,'model',pr.model,
          'variant',pr.variant,'kind',pr.kind,
          'retailer_price',pp.retailer_price,
          'retail_price',pp.retail_price) AS x
        FROM public.products pr
        JOIN public.product_prices pp ON pp.product_id=pr.id
        WHERE pp.effective_from <= (now() AT TIME ZONE 'Asia/Dhaka')::date
          AND EXISTS (SELECT 1 FROM public.retailer_sr_assignments a
                       WHERE a.retailer_id=rt.id AND a.active
                         AND lower(a.brand)=lower(pr.brand))
        ORDER BY pr.id, pp.effective_from DESC, pp.created_at DESC) s),
      '[]'::jsonb)
  );
END $$;
REVOKE ALL ON FUNCTION public.portal8_view(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.portal8_view(jsonb) TO anon, authenticated;

-- Order request -> pending-approval sales order at retailer price.
-- Approval (existing flow) still runs the credit check.
CREATE OR REPLACE FUNCTION public.portal8_place_order(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  tk public.retailer_portal_tokens%ROWTYPE;
  a public.retailer_sr_assignments%ROWTYPE;
  ln jsonb; pr public.products%ROWTYPE; v_price numeric;
  v_subtotal numeric := 0; v_order uuid; v_no text; v_count integer := 0;
BEGIN
  tk := public.portal8_auth(p->>'token','order');
  SELECT * INTO a FROM public.retailer_sr_assignments
   WHERE id=nullif(p->>'assignment_id','')::uuid
     AND retailer_id=tk.retailer_id AND active;
  IF NOT FOUND THEN RAISE EXCEPTION 'Choose one of your brand accounts'; END IF;
  IF jsonb_typeof(coalesce(p->'lines','[]'::jsonb)) <> 'array'
     OR jsonb_array_length(coalesce(p->'lines','[]'::jsonb)) = 0 THEN
    RAISE EXCEPTION 'Add at least one product';
  END IF;
  INSERT INTO public.sales_orders
    (assignment_id,retailer_id,sr_user_id,brand,status,order_date,
     valid_until,note,created_by)
  VALUES (a.id,tk.retailer_id,a.sr_user_id,a.brand,'pending_approval',
    (now() AT TIME ZONE 'Asia/Dhaka')::date,
    (now() AT TIME ZONE 'Asia/Dhaka')::date + 7,
    coalesce(nullif(trim(coalesce(p->>'note','')),''),
      'Retailer portal order request'),NULL)
  RETURNING id, order_no INTO v_order, v_no;
  FOR ln IN SELECT * FROM jsonb_array_elements(p->'lines') LOOP
    SELECT * INTO pr FROM public.products
     WHERE id=nullif(ln->>'product_id','')::uuid;
    IF NOT FOUND OR lower(pr.brand) <> lower(a.brand) THEN
      RAISE EXCEPTION 'Product does not belong to this brand account';
    END IF;
    IF coalesce((ln->>'qty')::integer,0) <= 0 THEN
      RAISE EXCEPTION 'Quantity must be positive';
    END IF;
    SELECT retailer_price INTO v_price FROM public.product_prices
     WHERE product_id=pr.id
       AND effective_from <= (now() AT TIME ZONE 'Asia/Dhaka')::date
     ORDER BY effective_from DESC, created_at DESC LIMIT 1;
    v_price := coalesce(nullif(v_price,0), pr.sale_price);
    IF coalesce(v_price,0) <= 0 THEN
      RAISE EXCEPTION 'No retailer price for %', pr.model;
    END IF;
    INSERT INTO public.sales_order_lines
      (order_id,product_id,product_label,qty_ordered,unit_price)
    VALUES (v_order,pr.id,
      pr.brand||' '||pr.model||coalesce(' '||pr.variant,''),
      (ln->>'qty')::integer,v_price)
    ON CONFLICT (order_id,product_id) DO UPDATE SET
      qty_ordered=public.sales_order_lines.qty_ordered+EXCLUDED.qty_ordered;
    v_subtotal := v_subtotal + v_price*(ln->>'qty')::integer;
    v_count := v_count + 1;
  END LOOP;
  UPDATE public.sales_orders SET subtotal=v_subtotal,total=v_subtotal,
    updated_at=now() WHERE id=v_order;
  INSERT INTO public.sales_order_events
    (order_id,event_type,status_from,status_to,note,details,created_by)
  VALUES (v_order,'created',NULL,'pending_approval',
    'Retailer portal order request',
    jsonb_build_object('portal_token_id',tk.id,'lines',v_count),NULL);
  INSERT INTO public.audit_logs(user_id,action,details)
  VALUES (NULL,'portal8_place_order',
    jsonb_build_object('order_id',v_order,'order_no',v_no,
      'retailer_id',tk.retailer_id,'total',v_subtotal));
  RETURN jsonb_build_object('id',v_order,'order_no',v_no,
    'status','pending_approval','total',v_subtotal);
END $$;
REVOKE ALL ON FUNCTION public.portal8_place_order(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.portal8_place_order(jsonb) TO anon, authenticated;

-- ------------------------------------------------- backup + reset
-- backup_v2_tables is 0123 plus the six 0124 tables
-- (132 -> 139 incl. legacy); reset clears them in every scope.
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'customer_due_obligations', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'sr_routes', 'sr_route_stops', 'sr_workdays', 'sr_visits', 'sr_location_points', 'sr_field_targets', 'bank_statement_accounts', 'bank_statement_imports', 'bank_statement_lines', 'bank_recon_matches', 'vat_rates', 'vat_entries', 'vat_notes', 'whatsapp_templates', 'whatsapp_opt_outs', 'whatsapp_queue', 'stock_locations', 'sim_spare_items', 'sim_spare_movements', 'stock_bin_assignments', 'bin_stocktakes', 'bin_stocktake_lines', 'import_batches', 'import_batch_rows', 'employee_salary_structures', 'employee_advances', 'payroll_runs', 'payroll_lines', 'retailer_portal_tokens', 'retailer_portal_access_log', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'chat_conversation_members', 'chat_call_signals'] $$;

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
    WHEN 'operational' THEN ARRAY['retailer_portal_access_log', 'retailer_portal_tokens', 'payroll_lines', 'payroll_runs', 'employee_advances', 'employee_salary_structures','import_batch_rows', 'import_batches', 'bin_stocktake_lines', 'bin_stocktakes', 'stock_bin_assignments', 'sim_spare_movements', 'sim_spare_items', 'stock_locations','whatsapp_queue','whatsapp_opt_outs','vat_entries','vat_notes','bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash']
    WHEN 'master' THEN ARRAY['retailer_portal_access_log', 'retailer_portal_tokens', 'payroll_lines', 'payroll_runs', 'employee_advances', 'employee_salary_structures','import_batch_rows', 'import_batches', 'bin_stocktake_lines', 'bin_stocktakes', 'stock_bin_assignments', 'sim_spare_movements', 'sim_spare_items', 'stock_locations','whatsapp_queue','whatsapp_opt_outs','whatsapp_templates','vat_entries','vat_notes','vat_rates','bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['retailer_portal_access_log', 'retailer_portal_tokens', 'payroll_lines', 'payroll_runs', 'employee_advances', 'employee_salary_structures','import_batch_rows', 'import_batches', 'bin_stocktake_lines', 'bin_stocktakes', 'stock_bin_assignments', 'sim_spare_movements', 'sim_spare_items', 'stock_locations','whatsapp_queue','whatsapp_opt_outs','whatsapp_templates','vat_entries','vat_notes','vat_rates','bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'chat_conversation_members', 'chat_call_signals']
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
      auto_backup_local_enabled = false,
      dealer_manager_readonly_view = true,
      vat_enabled = false, vat_bin = NULL,
      vat_registered_name = NULL, vat_registered_address = NULL,
      vat_price_mode = 'inclusive', vat_enabled_at = NULL,
      vat_enabled_by = NULL,
      whatsapp_api_enabled = false,
      whatsapp_business_number = NULL,
      whatsapp_daily_cap = 200,
      whatsapp_per_phone_daily_cap = 3,
      whatsapp_duplicate_window_days = 7,
      updated_at = now();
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




-- ------------------------------------------------------------ guard
DO $$
DECLARE v_count integer;
BEGIN
  SELECT count(*) INTO v_count FROM unnest(public.backup_v2_tables()) AS t;
  IF v_count <> 138 THEN
    RAISE EXCEPTION '0124 NOT APPLIED: backup tables % <> 138', v_count;
  END IF;
  IF to_regclass('public.payroll_runs') IS NULL
     OR to_regclass('public.retailer_portal_tokens') IS NULL THEN
    RAISE EXCEPTION '0124 NOT APPLIED: tables missing';
  END IF;
  IF has_table_privilege('authenticated','public.payroll_lines','SELECT')
     OR has_table_privilege('anon','public.retailer_portal_tokens','SELECT')
     OR has_function_privilege('anon','public.pay8_centre(jsonb)','EXECUTE')
     OR NOT has_function_privilege('anon','public.portal8_view(jsonb)','EXECUTE') THEN
    RAISE EXCEPTION '0124 NOT APPLIED: privileges wrong';
  END IF;
END $$;
