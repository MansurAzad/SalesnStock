ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS warranty_months smallint NOT NULL DEFAULT 0;

ALTER TABLE public.products
  DROP CONSTRAINT IF EXISTS products_warranty_months_check;
ALTER TABLE public.products
  ADD CONSTRAINT products_warranty_months_check
  CHECK (warranty_months BETWEEN 0 AND 120);

COMMENT ON COLUMN public.products.warranty_months IS
  'Warranty duration snapshotted when a device is sold; zero means no policy was configured.';

CREATE TABLE public.device_warranties (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id uuid NOT NULL REFERENCES public.inventory_items(id),
  sale_id uuid NOT NULL REFERENCES public.sales(id),
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  customer_id uuid REFERENCES public.customers(id) ON DELETE SET NULL,
  warranty_months smallint NOT NULL CHECK (warranty_months BETWEEN 0 AND 120),
  warranty_start date NOT NULL,
  warranty_end date,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sale_id, item_id),
  CHECK ((warranty_months = 0 AND warranty_end IS NULL)
    OR (warranty_months > 0 AND warranty_end IS NOT NULL))
);

CREATE INDEX device_warranties_item_idx ON public.device_warranties (item_id, warranty_start DESC);
CREATE INDEX device_warranties_branch_idx ON public.device_warranties (branch_id, warranty_start DESC);
ALTER TABLE public.device_warranties ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.device_warranties FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.device_warranties TO authenticated;

CREATE POLICY "read device warranties by branch" ON public.device_warranties
  FOR SELECT TO authenticated
  USING (public.can_access_branch((SELECT auth.uid()), branch_id));

CREATE OR REPLACE FUNCTION public.record_device_warranty()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.device_warranties (
    item_id, sale_id, branch_id, customer_id, warranty_months, warranty_start, warranty_end
  )
  SELECT
    NEW.item_id,
    s.id,
    s.branch_id,
    s.customer_id,
    p.warranty_months,
    timezone('Asia/Dhaka', s.created_at)::date,
    CASE
      WHEN p.warranty_months > 0
        THEN (timezone('Asia/Dhaka', s.created_at)::date + make_interval(months => p.warranty_months))::date
      ELSE NULL
    END
  FROM public.sales s
  JOIN public.inventory_items i ON i.id = NEW.item_id
  JOIN public.products p ON p.id = i.product_id
  WHERE s.id = NEW.sale_id
  ON CONFLICT (sale_id, item_id) DO NOTHING;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.record_device_warranty() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER tr_record_device_warranty
  AFTER INSERT ON public.sale_items
  FOR EACH ROW EXECUTE FUNCTION public.record_device_warranty();

CREATE TABLE public.service_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  item_id uuid NOT NULL REFERENCES public.inventory_items(id),
  sale_id uuid NOT NULL REFERENCES public.sales(id),
  warranty_id uuid REFERENCES public.device_warranties(id) ON DELETE SET NULL,
  customer_id uuid REFERENCES public.customers(id) ON DELETE SET NULL,
  imei text NOT NULL,
  product_label text NOT NULL,
  invoice_no text NOT NULL,
  sale_date date NOT NULL,
  contact_name text NOT NULL,
  contact_phone text NOT NULL,
  case_type text NOT NULL CHECK (case_type IN ('repair', 'warranty_claim')),
  issue text NOT NULL CHECK (length(trim(issue)) > 0),
  warranty_recorded boolean NOT NULL DEFAULT false,
  warranty_months smallint CHECK (warranty_months BETWEEN 0 AND 120),
  warranty_start date,
  warranty_end date,
  claim_decision text NOT NULL DEFAULT 'not_applicable'
    CHECK (claim_decision IN ('not_applicable', 'pending', 'approved', 'denied')),
  status text NOT NULL DEFAULT 'received'
    CHECK (status IN ('received', 'diagnosing', 'waiting_parts', 'repairing', 'ready', 'handed_over', 'cancelled')),
  diagnosis text,
  resolution text,
  expected_return_date date,
  handed_over_to text,
  handed_over_phone text,
  handed_over_at timestamptz,
  handed_over_by uuid,
  created_by uuid NOT NULL DEFAULT auth.uid(),
  updated_by uuid NOT NULL DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (case_type = 'repair' AND claim_decision = 'not_applicable')
    OR (case_type = 'warranty_claim' AND claim_decision <> 'not_applicable')
  ),
  CHECK (
    (warranty_recorded AND warranty_months IS NOT NULL)
    OR (NOT warranty_recorded AND warranty_months IS NULL)
  ),
  CHECK (
    (status = 'handed_over' AND handed_over_to IS NOT NULL AND handed_over_at IS NOT NULL)
    OR (status <> 'handed_over' AND handed_over_at IS NULL)
  )
);

CREATE UNIQUE INDEX service_cases_one_active_item_idx
  ON public.service_cases (item_id)
  WHERE status IN ('received', 'diagnosing', 'waiting_parts', 'repairing', 'ready');
CREATE INDEX service_cases_branch_created_idx ON public.service_cases (branch_id, created_at DESC);
CREATE INDEX service_cases_imei_idx ON public.service_cases (imei, created_at DESC);

CREATE TABLE public.service_case_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id uuid NOT NULL REFERENCES public.service_cases(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  event_type text NOT NULL CHECK (event_type IN ('opened', 'progress', 'handover')),
  status_from text,
  status_to text NOT NULL,
  claim_decision_from text,
  claim_decision_to text NOT NULL,
  note text,
  diagnosis text,
  resolution text,
  handover_to text,
  handover_phone text,
  created_by uuid NOT NULL DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX service_case_events_case_created_idx
  ON public.service_case_events (case_id, created_at, id);
ALTER TABLE public.service_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_case_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.service_cases, public.service_case_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.service_cases, public.service_case_events TO authenticated;

CREATE POLICY "read service cases by branch" ON public.service_cases
  FOR SELECT TO authenticated
  USING (public.can_access_branch((SELECT auth.uid()), branch_id));
CREATE POLICY "read service events by branch" ON public.service_case_events
  FOR SELECT TO authenticated
  USING (public.can_access_branch((SELECT auth.uid()), branch_id));

CREATE OR REPLACE FUNCTION public.lookup_device_warranty(_imei text, _branch uuid DEFAULT NULL)
RETURNS TABLE (
  item_id uuid,
  imei text,
  branch_id uuid,
  product_label text,
  sale_id uuid,
  invoice_no text,
  customer_id uuid,
  customer_name text,
  customer_phone text,
  sale_date date,
  warranty_recorded boolean,
  warranty_months smallint,
  warranty_start date,
  warranty_end date,
  warranty_status text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF trim(coalesce(_imei, '')) = '' THEN
    RAISE EXCEPTION 'Enter an IMEI to search';
  END IF;

  RETURN QUERY
  SELECT
    i.id,
    i.imei,
    s.branch_id,
    concat_ws(' ', p.brand, p.model, p.variant),
    s.id,
    s.invoice_no,
    s.customer_id,
    c.name,
    c.phone,
    timezone('Asia/Dhaka', s.created_at)::date,
    w.id IS NOT NULL,
    w.warranty_months,
    w.warranty_start,
    w.warranty_end,
    CASE
      WHEN w.id IS NULL THEN 'not_recorded'
      WHEN w.warranty_months = 0 THEN 'not_configured'
      WHEN timezone('Asia/Dhaka', now())::date <= w.warranty_end THEN 'active'
      ELSE 'expired'
    END
  FROM public.inventory_items i
  JOIN public.sale_items si ON si.item_id = i.id
  JOIN public.sales s ON s.id = si.sale_id
  JOIN public.products p ON p.id = i.product_id
  LEFT JOIN public.customers c ON c.id = s.customer_id
  LEFT JOIN public.device_warranties w ON w.item_id = i.id AND w.sale_id = s.id
  WHERE (i.imei = trim(_imei) OR i.imei2 = trim(_imei))
    AND i.status = 'sold'
    AND s.status <> 'returned'
    AND (_branch IS NULL OR s.branch_id = _branch)
    AND public.can_access_branch(auth.uid(), s.branch_id)
  ORDER BY s.created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No accessible sold device was found for this IMEI';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.create_service_case(
  _imei text,
  _case_type text,
  _issue text,
  _contact_name text DEFAULT NULL,
  _contact_phone text DEFAULT NULL,
  _expected_return_date date DEFAULT NULL,
  _branch uuid DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  d record;
  v_customer_name text;
  v_customer_phone text;
  v_id uuid;
  v_claim_decision text;
BEGIN
  IF _case_type NOT IN ('repair', 'warranty_claim') THEN
    RAISE EXCEPTION 'Invalid service case type';
  END IF;
  IF length(trim(coalesce(_issue, ''))) = 0 OR length(trim(_issue)) > 4000 THEN
    RAISE EXCEPTION 'Describe the reported issue (maximum 4000 characters)';
  END IF;

  SELECT * INTO d
  FROM public.lookup_device_warranty(_imei, _branch)
  LIMIT 1;
  IF d.item_id IS NULL THEN
    RAISE EXCEPTION 'No accessible sold device was found for this IMEI';
  END IF;
  IF _case_type = 'warranty_claim' AND d.warranty_status <> 'active' THEN
    RAISE EXCEPTION 'A warranty claim can only be opened while the recorded warranty is active';
  END IF;
  IF NOT public.can_operate_branch(auth.uid(), d.branch_id) THEN
    RAISE EXCEPTION 'Not allowed to open a service case for this branch';
  END IF;

  v_customer_name := coalesce(nullif(trim(_contact_name), ''), d.customer_name);
  v_customer_phone := coalesce(nullif(trim(_contact_phone), ''), d.customer_phone);
  IF nullif(trim(coalesce(v_customer_name, '')), '') IS NULL
    OR nullif(trim(coalesce(v_customer_phone, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Contact name and phone are required';
  END IF;

  v_claim_decision := CASE WHEN _case_type = 'warranty_claim' THEN 'pending' ELSE 'not_applicable' END;
  INSERT INTO public.service_cases (
    branch_id, item_id, sale_id, warranty_id, customer_id, imei, product_label,
    invoice_no, sale_date, contact_name, contact_phone, case_type, issue,
    warranty_recorded, warranty_months, warranty_start, warranty_end,
    claim_decision, expected_return_date, created_by, updated_by
  )
  SELECT
    d.branch_id, d.item_id, d.sale_id, w.id, d.customer_id, d.imei, d.product_label,
    d.invoice_no, d.sale_date, v_customer_name, v_customer_phone, _case_type, trim(_issue),
    d.warranty_recorded, d.warranty_months, d.warranty_start, d.warranty_end,
    v_claim_decision, _expected_return_date, auth.uid(), auth.uid()
  FROM (SELECT 1) seed
  LEFT JOIN public.device_warranties w ON w.item_id = d.item_id AND w.sale_id = d.sale_id
  RETURNING id INTO v_id;

  INSERT INTO public.service_case_events (
    case_id, branch_id, event_type, status_from, status_to,
    claim_decision_from, claim_decision_to, note, created_by
  )
  VALUES (
    v_id, d.branch_id, 'opened', NULL, 'received',
    NULL, v_claim_decision, trim(_issue), auth.uid()
  );

  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'create_service_case',
    jsonb_build_object('case', v_id, 'item', d.item_id, 'sale', d.sale_id, 'type', _case_type));

  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.update_service_case(
  _case uuid,
  _next_status text,
  _claim_decision text DEFAULT NULL,
  _note text DEFAULT NULL,
  _diagnosis text DEFAULT NULL,
  _resolution text DEFAULT NULL,
  _handover_to text DEFAULT NULL,
  _handover_phone text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c public.service_cases;
  v_decision text;
  v_event_type text;
BEGIN
  SELECT * INTO c FROM public.service_cases WHERE id = _case FOR UPDATE;
  IF c.id IS NULL THEN
    RAISE EXCEPTION 'Service case not found';
  END IF;
  IF NOT public.can_operate_branch(auth.uid(), c.branch_id) THEN
    RAISE EXCEPTION 'Not allowed to update this service case';
  END IF;
  IF _next_status NOT IN ('received', 'diagnosing', 'waiting_parts', 'repairing', 'ready', 'handed_over', 'cancelled') THEN
    RAISE EXCEPTION 'Invalid service status';
  END IF;

  IF c.status IN ('handed_over', 'cancelled') THEN
    RAISE EXCEPTION 'This service case is closed';
  END IF;

  IF NOT (
    (_next_status = c.status)
    OR (c.status = 'received' AND _next_status IN ('diagnosing', 'cancelled'))
    OR (c.status = 'diagnosing' AND _next_status IN ('waiting_parts', 'repairing', 'ready', 'cancelled'))
    OR (c.status = 'waiting_parts' AND _next_status IN ('repairing', 'cancelled'))
    OR (c.status = 'repairing' AND _next_status IN ('waiting_parts', 'ready', 'cancelled'))
    OR (c.status = 'ready' AND _next_status IN ('repairing', 'handed_over'))
  ) THEN
    RAISE EXCEPTION 'Invalid service status transition from % to %', c.status, _next_status;
  END IF;

  v_decision := c.claim_decision;
  IF _claim_decision IS NOT NULL THEN
    IF c.case_type <> 'warranty_claim' OR _claim_decision NOT IN ('pending', 'approved', 'denied') THEN
      RAISE EXCEPTION 'Invalid warranty claim decision';
    END IF;
    IF c.claim_decision <> 'pending' AND _claim_decision <> c.claim_decision THEN
      RAISE EXCEPTION 'A warranty claim decision cannot be changed after it is finalized';
    END IF;
    v_decision := _claim_decision;
  END IF;

  IF _next_status = 'ready'
    AND nullif(trim(coalesce(_resolution, c.resolution, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Record a resolution before marking the device ready';
  END IF;
  IF _next_status = 'cancelled' AND nullif(trim(coalesce(_note, '')), '') IS NULL THEN
    RAISE EXCEPTION 'A reason is required to cancel a service case';
  END IF;
  IF _next_status = 'handed_over' THEN
    IF c.status <> 'ready' OR nullif(trim(coalesce(_handover_to, '')), '') IS NULL THEN
      RAISE EXCEPTION 'Mark the device ready and record who received it';
    END IF;
  END IF;
  IF _next_status = c.status
    AND nullif(trim(coalesce(_note, '')), '') IS NULL
    AND _diagnosis IS NULL
    AND _resolution IS NULL
    AND v_decision = c.claim_decision THEN
    RAISE EXCEPTION 'Add a progress note or make a case update';
  END IF;

  v_event_type := CASE WHEN _next_status = 'handed_over' THEN 'handover' ELSE 'progress' END;
  UPDATE public.service_cases
  SET status = _next_status,
      claim_decision = v_decision,
      diagnosis = CASE WHEN _diagnosis IS NULL THEN diagnosis ELSE nullif(trim(_diagnosis), '') END,
      resolution = CASE WHEN _resolution IS NULL THEN resolution ELSE nullif(trim(_resolution), '') END,
      handed_over_to = CASE WHEN _next_status = 'handed_over' THEN trim(_handover_to) ELSE handed_over_to END,
      handed_over_phone = CASE WHEN _next_status = 'handed_over' THEN nullif(trim(_handover_phone), '') ELSE handed_over_phone END,
      handed_over_at = CASE WHEN _next_status = 'handed_over' THEN now() ELSE handed_over_at END,
      handed_over_by = CASE WHEN _next_status = 'handed_over' THEN auth.uid() ELSE handed_over_by END,
      updated_by = auth.uid(),
      updated_at = now()
  WHERE id = _case;

  INSERT INTO public.service_case_events (
    case_id, branch_id, event_type, status_from, status_to,
    claim_decision_from, claim_decision_to, note, diagnosis, resolution,
    handover_to, handover_phone, created_by
  )
  VALUES (
    c.id, c.branch_id, v_event_type, c.status, _next_status,
    c.claim_decision, v_decision, nullif(trim(_note), ''),
    nullif(trim(_diagnosis), ''), nullif(trim(_resolution), ''),
    CASE WHEN _next_status = 'handed_over' THEN trim(_handover_to) ELSE NULL END,
    CASE WHEN _next_status = 'handed_over' THEN nullif(trim(_handover_phone), '') ELSE NULL END,
    auth.uid()
  );

  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'update_service_case',
    jsonb_build_object('case', c.id, 'from', c.status, 'to', _next_status, 'claim_decision', v_decision));
END;
$$;

REVOKE ALL ON FUNCTION public.lookup_device_warranty(text, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.create_service_case(text, text, text, text, text, date, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.update_service_case(uuid, text, text, text, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lookup_device_warranty(text, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.create_service_case(text, text, text, text, text, date, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_service_case(uuid, text, text, text, text, text, text, text) TO authenticated;

ALTER FUNCTION public.create_admin_backup(text) RENAME TO create_admin_backup_without_service;
REVOKE ALL ON FUNCTION public.create_admin_backup_without_service(text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.create_admin_backup(_label text DEFAULT 'Application data backup')
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_payload jsonb;
  v_checksum text;
  v_rows integer;
  v_added integer;
BEGIN
  IF NOT public.can_write_hq(auth.uid()) THEN
    RAISE EXCEPTION 'Only a Super Admin or Dealer Admin can create backups';
  END IF;

  v_id := public.create_admin_backup_without_service(_label);
  SELECT payload, row_count INTO v_payload, v_rows
  FROM public.admin_backups
  WHERE id = v_id
  FOR UPDATE;

  v_added :=
    (SELECT count(*) FROM public.device_warranties) +
    (SELECT count(*) FROM public.service_cases) +
    (SELECT count(*) FROM public.service_case_events);
  v_payload := (v_payload - 'checksum') || jsonb_build_object(
    'device_warranties', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.device_warranties x), '[]'::jsonb),
    'service_cases', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.service_cases x), '[]'::jsonb),
    'service_case_events', coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM public.service_case_events x), '[]'::jsonb)
  );
  v_checksum := md5(v_payload::text);
  v_payload := v_payload || jsonb_build_object('checksum', v_checksum);

  UPDATE public.admin_backups
  SET payload = v_payload, checksum = v_checksum, row_count = v_rows + v_added
  WHERE id = v_id;
  UPDATE public.audit_logs
  SET details = coalesce(details, '{}'::jsonb) || jsonb_build_object('rows', v_rows + v_added)
  WHERE action = 'create_admin_backup' AND details->>'backup' = v_id::text;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_admin_backup(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_admin_backup(text) TO authenticated;

ALTER FUNCTION public.restore_admin_payload(jsonb, text) RENAME TO restore_admin_payload_with_sequences;
REVOKE ALL ON FUNCTION public.restore_admin_payload_with_sequences(jsonb, text)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.restore_admin_payload(_payload jsonb, _confirmation text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_result jsonb;
  v_payload jsonb;
  v_products jsonb;
BEGIN
  IF NOT public.can_write_hq(auth.uid()) THEN
    RAISE EXCEPTION 'Only a Super Admin or Dealer Admin can restore backups';
  END IF;
  IF trim(coalesce(_confirmation, '')) <> 'RESTORE' THEN
    RAISE EXCEPTION 'Type RESTORE exactly to confirm backup restoration';
  END IF;
  IF _payload IS NULL OR jsonb_typeof(_payload) <> 'object' THEN
    RAISE EXCEPTION 'Invalid SalesnStock backup format';
  END IF;
  IF _payload->>'format' <> 'salesnstock-full-backup-v1' THEN
    RAISE EXCEPTION 'Invalid SalesnStock backup format';
  END IF;
  v_payload := _payload - 'checksum';
  IF _payload->>'checksum' IS NULL OR md5(v_payload::text) <> (_payload->>'checksum') THEN
    RAISE EXCEPTION 'Backup checksum mismatch; the file may be damaged';
  END IF;
  IF jsonb_typeof(v_payload->'products') = 'array' THEN
    SELECT coalesce(
      jsonb_agg(
        p.product || jsonb_build_object(
          'warranty_months',
          CASE
            WHEN p.product ? 'warranty_months'
              AND p.product->'warranty_months' <> 'null'::jsonb
              THEN p.product->'warranty_months'
            ELSE '0'::jsonb
          END
        )
      ),
      '[]'::jsonb
    )
    INTO v_products
    FROM jsonb_array_elements(v_payload->'products') AS p(product);
    v_payload := jsonb_set(v_payload, '{products}', v_products, true);
  END IF;
  v_payload := v_payload || jsonb_build_object('checksum', md5(v_payload::text));
  ALTER TABLE public.sale_items DISABLE TRIGGER tr_record_device_warranty;
  v_result := public.restore_admin_payload_with_sequences(v_payload, _confirmation);
  ALTER TABLE public.sale_items ENABLE TRIGGER tr_record_device_warranty;
  v_payload := v_payload - 'checksum';

  INSERT INTO public.device_warranties
  SELECT * FROM jsonb_populate_recordset(
    NULL::public.device_warranties, coalesce(v_payload->'device_warranties', '[]'::jsonb)
  );
  INSERT INTO public.service_cases
  SELECT * FROM jsonb_populate_recordset(
    NULL::public.service_cases, coalesce(v_payload->'service_cases', '[]'::jsonb)
  );
  INSERT INTO public.service_case_events
  SELECT * FROM jsonb_populate_recordset(
    NULL::public.service_case_events, coalesce(v_payload->'service_case_events', '[]'::jsonb)
  );

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.restore_admin_payload(jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_admin_payload(jsonb, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.restore_admin_backup(_backup_id uuid, _confirmation text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_payload jsonb;
BEGIN
  IF NOT public.can_write_hq(auth.uid()) THEN
    RAISE EXCEPTION 'Only a Super Admin or Dealer Admin can restore backups';
  END IF;
  SELECT payload INTO v_payload FROM public.admin_backups WHERE id = _backup_id;
  IF v_payload IS NULL THEN
    RAISE EXCEPTION 'Backup not found';
  END IF;
  RETURN public.restore_admin_payload(v_payload, _confirmation);
END;
$$;

REVOKE ALL ON FUNCTION public.restore_admin_backup(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_admin_backup(uuid, text) TO authenticated;
