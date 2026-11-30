CREATE TABLE public.due_reminder_preferences (
  customer_id uuid PRIMARY KEY REFERENCES public.customers(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  preferred_channel text NOT NULL DEFAULT 'none'
    CHECK (preferred_channel IN ('none', 'sms', 'telegram', 'email')),
  sms_consent boolean NOT NULL DEFAULT false,
  telegram_consent boolean NOT NULL DEFAULT false,
  email_consent boolean NOT NULL DEFAULT false,
  telegram_chat_id text,
  email_address text,
  consent_source text NOT NULL DEFAULT 'staff_recorded'
    CHECK (consent_source IN ('staff_recorded', 'verbal', 'written', 'customer_portal')),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (telegram_chat_id IS NULL OR (length(telegram_chat_id) <= 32 AND telegram_chat_id ~ '^-?[0-9]+$')),
  CHECK (email_address IS NULL OR (
    length(email_address) <= 254
    AND email_address ~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
  ))
);

CREATE TABLE public.due_reminder_consent_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  channel text NOT NULL CHECK (channel IN ('sms', 'telegram', 'email')),
  consent boolean NOT NULL,
  consent_source text NOT NULL
    CHECK (consent_source IN ('staff_recorded', 'verbal', 'written', 'customer_portal')),
  recorded_by uuid NOT NULL DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.due_reminders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  installment_id uuid NOT NULL REFERENCES public.installments(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  channel text NOT NULL CHECK (channel IN ('sms', 'telegram', 'email')),
  event_type text NOT NULL
    CHECK (event_type IN ('before_due', 'due_today', 'overdue_3d', 'overdue_7d', 'overdue_14d')),
  scheduled_for timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'retry', 'sent', 'failed', 'cancelled')),
  attempt_count smallint NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 3),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  provider_message_id text,
  last_error text,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (installment_id, channel, event_type)
);

CREATE TABLE public.due_reminder_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reminder_id uuid NOT NULL REFERENCES public.due_reminders(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  attempt_no smallint NOT NULL CHECK (attempt_no BETWEEN 1 AND 3),
  status text NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed')),
  provider_message_id text,
  error_code text,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (reminder_id, attempt_no)
);

CREATE TABLE public.due_follow_ups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  installment_id uuid NOT NULL REFERENCES public.installments(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  contact_channel text NOT NULL
    CHECK (contact_channel IN ('phone', 'sms', 'telegram', 'email', 'in_person', 'other')),
  outcome text NOT NULL
    CHECK (outcome IN ('reached', 'no_answer', 'promised_to_pay', 'disputed', 'paid', 'other')),
  note text NOT NULL CHECK (length(trim(note)) BETWEEN 1 AND 2000),
  created_by uuid NOT NULL DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX due_reminder_preferences_branch_idx
  ON public.due_reminder_preferences (branch_id);
CREATE INDEX due_reminder_consent_customer_idx
  ON public.due_reminder_consent_events (customer_id, created_at DESC);
CREATE INDEX due_reminders_queue_idx
  ON public.due_reminders (next_attempt_at, scheduled_for)
  WHERE status IN ('pending', 'retry');
CREATE INDEX due_reminders_branch_customer_idx
  ON public.due_reminders (branch_id, customer_id, scheduled_for DESC);
CREATE INDEX due_reminder_attempts_reminder_idx
  ON public.due_reminder_attempts (reminder_id, attempt_no DESC);
CREATE INDEX due_follow_ups_customer_idx
  ON public.due_follow_ups (branch_id, customer_id, created_at DESC);
CREATE INDEX due_follow_ups_installment_idx
  ON public.due_follow_ups (installment_id, created_at DESC);

ALTER TABLE public.due_reminder_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.due_reminder_consent_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.due_reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.due_reminder_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.due_follow_ups ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.due_reminder_preferences, public.due_reminder_consent_events,
  public.due_reminders, public.due_reminder_attempts, public.due_follow_ups
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.due_reminder_preferences, public.due_reminder_consent_events,
  public.due_reminders, public.due_reminder_attempts, public.due_follow_ups
  TO authenticated;

CREATE POLICY "read due reminder preferences by branch" ON public.due_reminder_preferences
  FOR SELECT TO authenticated
  USING (public.can_access_branch((SELECT auth.uid()), branch_id));
CREATE POLICY "read due reminder consent by branch" ON public.due_reminder_consent_events
  FOR SELECT TO authenticated
  USING (public.can_access_branch((SELECT auth.uid()), branch_id));
CREATE POLICY "read due reminders by branch" ON public.due_reminders
  FOR SELECT TO authenticated
  USING (public.can_access_branch((SELECT auth.uid()), branch_id));
CREATE POLICY "read due reminder attempts by branch" ON public.due_reminder_attempts
  FOR SELECT TO authenticated
  USING (public.can_access_branch((SELECT auth.uid()), branch_id));
CREATE POLICY "read due follow-ups by branch" ON public.due_follow_ups
  FOR SELECT TO authenticated
  USING (public.can_access_branch((SELECT auth.uid()), branch_id));

CREATE OR REPLACE FUNCTION public.set_due_reminder_preferences(
  _customer uuid,
  _preferred_channel text,
  _sms_consent boolean,
  _telegram_consent boolean,
  _email_consent boolean,
  _telegram_chat_id text DEFAULT NULL,
  _email_address text DEFAULT NULL,
  _consent_source text DEFAULT 'staff_recorded'
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_customer public.customers;
  v_old public.due_reminder_preferences;
BEGIN
  SELECT * INTO v_customer
  FROM public.customers
  WHERE id = _customer
  FOR UPDATE;
  IF v_customer.id IS NULL THEN
    RAISE EXCEPTION 'Customer not found';
  END IF;
  IF NOT public.can_operate_branch(auth.uid(), v_customer.branch_id) THEN
    RAISE EXCEPTION 'Not allowed to manage reminders for this branch';
  END IF;
  IF _preferred_channel IS NULL OR _preferred_channel NOT IN ('none', 'sms', 'telegram', 'email') THEN
    RAISE EXCEPTION 'Choose a valid reminder channel';
  END IF;
  IF _consent_source IS NULL
     OR _consent_source NOT IN ('staff_recorded', 'verbal', 'written', 'customer_portal') THEN
    RAISE EXCEPTION 'Choose a valid consent source';
  END IF;
  IF _preferred_channel = 'sms'
     AND (NOT coalesce(_sms_consent, false) OR nullif(trim(v_customer.phone), '') IS NULL) THEN
    RAISE EXCEPTION 'SMS reminders require customer consent and a phone number';
  END IF;
  IF _preferred_channel = 'telegram'
     AND (NOT coalesce(_telegram_consent, false)
       OR nullif(trim(coalesce(_telegram_chat_id, '')), '') IS NULL) THEN
    RAISE EXCEPTION 'Telegram reminders require customer consent and a chat ID';
  END IF;
  IF _preferred_channel = 'email'
     AND (NOT coalesce(_email_consent, false)
       OR nullif(trim(coalesce(_email_address, '')), '') IS NULL) THEN
    RAISE EXCEPTION 'Email reminders require customer consent and an email address';
  END IF;

  SELECT * INTO v_old
  FROM public.due_reminder_preferences
  WHERE customer_id = _customer
  FOR UPDATE;

  INSERT INTO public.due_reminder_preferences (
    customer_id, branch_id, preferred_channel, sms_consent, telegram_consent,
    email_consent, telegram_chat_id, email_address, consent_source, updated_by, updated_at
  )
  VALUES (
    _customer, v_customer.branch_id, _preferred_channel, coalesce(_sms_consent, false),
    coalesce(_telegram_consent, false), coalesce(_email_consent, false),
    nullif(trim(_telegram_chat_id), ''), nullif(trim(_email_address), ''),
    _consent_source, auth.uid(), now()
  )
  ON CONFLICT (customer_id) DO UPDATE
  SET branch_id = EXCLUDED.branch_id,
      preferred_channel = EXCLUDED.preferred_channel,
      sms_consent = EXCLUDED.sms_consent,
      telegram_consent = EXCLUDED.telegram_consent,
      email_consent = EXCLUDED.email_consent,
      telegram_chat_id = EXCLUDED.telegram_chat_id,
      email_address = EXCLUDED.email_address,
      consent_source = EXCLUDED.consent_source,
      updated_by = EXCLUDED.updated_by,
      updated_at = EXCLUDED.updated_at;

  IF v_old.sms_consent IS DISTINCT FROM coalesce(_sms_consent, false) THEN
    INSERT INTO public.due_reminder_consent_events (
      customer_id, branch_id, channel, consent, consent_source, recorded_by
    ) VALUES (_customer, v_customer.branch_id, 'sms', coalesce(_sms_consent, false), _consent_source, auth.uid());
  END IF;
  IF v_old.telegram_consent IS DISTINCT FROM coalesce(_telegram_consent, false) THEN
    INSERT INTO public.due_reminder_consent_events (
      customer_id, branch_id, channel, consent, consent_source, recorded_by
    ) VALUES (_customer, v_customer.branch_id, 'telegram', coalesce(_telegram_consent, false), _consent_source, auth.uid());
  END IF;
  IF v_old.email_consent IS DISTINCT FROM coalesce(_email_consent, false) THEN
    INSERT INTO public.due_reminder_consent_events (
      customer_id, branch_id, channel, consent, consent_source, recorded_by
    ) VALUES (_customer, v_customer.branch_id, 'email', coalesce(_email_consent, false), _consent_source, auth.uid());
  END IF;

  UPDATE public.due_reminders
  SET status = 'cancelled',
      locked_at = NULL,
      last_error = 'Customer reminder preference changed'
  WHERE customer_id = _customer
    AND status IN ('pending', 'retry')
    AND NOT (
      channel = _preferred_channel
      AND CASE channel
        WHEN 'sms' THEN coalesce(_sms_consent, false)
        WHEN 'telegram' THEN coalesce(_telegram_consent, false)
        WHEN 'email' THEN coalesce(_email_consent, false)
        ELSE false
      END
    );
END;
$$;

REVOKE ALL ON FUNCTION public.set_due_reminder_preferences(uuid, text, boolean, boolean, boolean, text, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_due_reminder_preferences(uuid, text, boolean, boolean, boolean, text, text, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.record_installment_follow_up(
  _installment uuid,
  _contact_channel text,
  _outcome text,
  _note text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_installment public.installments;
  v_plan public.installment_plans;
  v_follow_up uuid;
BEGIN
  SELECT * INTO v_installment
  FROM public.installments
  WHERE id = _installment;
  IF v_installment.id IS NULL THEN
    RAISE EXCEPTION 'Installment not found';
  END IF;
  SELECT * INTO v_plan
  FROM public.installment_plans
  WHERE id = v_installment.plan_id;
  IF v_plan.id IS NULL
     OR v_plan.branch_id <> v_installment.branch_id
     OR NOT EXISTS (
       SELECT 1
       FROM public.customers
       WHERE id = v_plan.customer_id
         AND branch_id = v_installment.branch_id
     )
     OR NOT public.can_operate_branch(auth.uid(), v_installment.branch_id) THEN
    RAISE EXCEPTION 'Not allowed to follow up this installment';
  END IF;
  IF _contact_channel NOT IN ('phone', 'sms', 'telegram', 'email', 'in_person', 'other') THEN
    RAISE EXCEPTION 'Choose a valid follow-up channel';
  END IF;
  IF _outcome NOT IN ('reached', 'no_answer', 'promised_to_pay', 'disputed', 'paid', 'other') THEN
    RAISE EXCEPTION 'Choose a valid follow-up outcome';
  END IF;
  IF length(trim(coalesce(_note, ''))) = 0 OR length(_note) > 2000 THEN
    RAISE EXCEPTION 'Add a follow-up note (maximum 2000 characters)';
  END IF;

  INSERT INTO public.due_follow_ups (
    installment_id, customer_id, branch_id, contact_channel, outcome, note, created_by
  )
  VALUES (
    v_installment.id, v_plan.customer_id, v_installment.branch_id,
    _contact_channel, _outcome, trim(_note), auth.uid()
  )
  RETURNING id INTO v_follow_up;

  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (
    auth.uid(),
    'record_installment_follow_up',
    jsonb_build_object('follow_up', v_follow_up, 'installment', v_installment.id, 'outcome', _outcome)
  );
  RETURN v_follow_up;
END;
$$;

REVOKE ALL ON FUNCTION public.record_installment_follow_up(uuid, text, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_installment_follow_up(uuid, text, text, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.enqueue_due_reminders(
  _as_of timestamptz DEFAULT now(),
  _branch uuid DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today date := timezone('Asia/Dhaka', _as_of)::date;
  v_inserted integer;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Only the reminder worker can schedule deliveries';
  END IF;

  INSERT INTO public.due_reminders (
    installment_id, customer_id, branch_id, channel, event_type, scheduled_for
  )
  SELECT
    i.id,
    p.customer_id,
    i.branch_id,
    pref.preferred_channel,
    schedule.event_type,
    (schedule.send_on::timestamp + time '09:00') AT TIME ZONE 'Asia/Dhaka'
  FROM public.installments i
  JOIN public.installment_plans p
    ON p.id = i.plan_id AND p.status = 'active' AND p.branch_id = i.branch_id
  JOIN public.sales s
    ON s.id = p.sale_id AND s.branch_id = i.branch_id AND s.status IS DISTINCT FROM 'returned'
  JOIN public.customers c ON c.id = p.customer_id AND c.branch_id = i.branch_id
  JOIN public.due_reminder_preferences pref
    ON pref.customer_id = p.customer_id AND pref.branch_id = i.branch_id
  CROSS JOIN LATERAL (
    VALUES
      ('before_due'::text, i.due_date - 3),
      ('due_today'::text, i.due_date),
      ('overdue_3d'::text, i.due_date + 3),
      ('overdue_7d'::text, i.due_date + 7),
      ('overdue_14d'::text, i.due_date + 14)
  ) AS schedule(event_type, send_on)
  WHERE NOT i.cancelled
    AND i.amount > i.paid_amount
    AND (_branch IS NULL OR i.branch_id = _branch)
    AND schedule.send_on BETWEEN v_today AND v_today + 3
    AND pref.preferred_channel <> 'none'
    AND CASE pref.preferred_channel
      WHEN 'sms' THEN pref.sms_consent AND nullif(trim(c.phone), '') IS NOT NULL
      WHEN 'telegram' THEN pref.telegram_consent AND pref.telegram_chat_id IS NOT NULL
      WHEN 'email' THEN pref.email_consent AND pref.email_address IS NOT NULL
      ELSE false
    END
  ON CONFLICT (installment_id, channel, event_type) DO UPDATE
  SET status = 'pending',
      scheduled_for = EXCLUDED.scheduled_for,
      next_attempt_at = EXCLUDED.scheduled_for,
      locked_at = NULL,
      last_error = NULL
  WHERE due_reminders.status = 'cancelled';

  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN v_inserted;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_due_reminders(
  _limit integer DEFAULT 20,
  _branch uuid DEFAULT NULL
)
RETURNS TABLE (
  attempt_id uuid,
  reminder_id uuid,
  channel text,
  recipient text,
  installment_seq integer,
  due_date date,
  amount_due numeric,
  event_type text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := now();
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Only the reminder worker can claim deliveries';
  END IF;

  UPDATE public.due_reminder_attempts a
  SET status = 'failed',
      error_code = 'worker_timeout',
      completed_at = v_now
  FROM public.due_reminders r
  WHERE r.status = 'sending'
    AND r.locked_at < v_now - interval '20 minutes'
    AND a.reminder_id = r.id
    AND a.attempt_no = r.attempt_count
    AND a.status = 'sending';

  UPDATE public.due_reminders r
  SET status = CASE WHEN r.attempt_count >= 3 THEN 'failed' ELSE 'retry' END,
      next_attempt_at = CASE
        WHEN r.attempt_count = 1 THEN v_now + interval '1 day'
        WHEN r.attempt_count = 2 THEN v_now + interval '3 days'
        ELSE v_now
      END,
      locked_at = NULL,
      last_error = 'Reminder worker timed out'
  WHERE r.status = 'sending'
    AND r.locked_at < v_now - interval '20 minutes';

  UPDATE public.due_reminders r
  SET status = 'cancelled',
      locked_at = NULL,
      last_error = 'Installment is no longer due or customer opted out'
  WHERE r.status IN ('pending', 'retry')
    AND (_branch IS NULL OR r.branch_id = _branch)
    AND NOT EXISTS (
      SELECT 1
      FROM public.installments i
      JOIN public.installment_plans p ON p.id = i.plan_id
      JOIN public.sales s ON s.id = p.sale_id
      JOIN public.due_reminder_preferences pref ON pref.customer_id = p.customer_id
      WHERE i.id = r.installment_id
        AND i.branch_id = r.branch_id
        AND NOT i.cancelled
        AND i.amount > i.paid_amount
        AND p.status = 'active'
        AND p.branch_id = r.branch_id
        AND s.status IS DISTINCT FROM 'returned'
        AND s.branch_id = r.branch_id
        AND EXISTS (
          SELECT 1
          FROM public.customers c
          WHERE c.id = p.customer_id AND c.branch_id = r.branch_id
        )
        AND pref.preferred_channel = r.channel
        AND pref.branch_id = r.branch_id
        AND CASE r.channel
          WHEN 'sms' THEN pref.sms_consent
          WHEN 'telegram' THEN pref.telegram_consent
          WHEN 'email' THEN pref.email_consent
          ELSE false
        END
    );

  RETURN QUERY
  WITH candidates AS (
    SELECT r.id
    FROM public.due_reminders r
    JOIN public.installments i ON i.id = r.installment_id AND i.branch_id = r.branch_id
    JOIN public.installment_plans p ON p.id = i.plan_id AND p.branch_id = r.branch_id
    JOIN public.sales s ON s.id = p.sale_id AND s.branch_id = r.branch_id
    JOIN public.customers customer ON customer.id = p.customer_id AND customer.branch_id = r.branch_id
    JOIN public.due_reminder_preferences pref
      ON pref.customer_id = p.customer_id AND pref.branch_id = r.branch_id
    WHERE r.status IN ('pending', 'retry')
      AND r.next_attempt_at <= v_now
      AND r.scheduled_for <= v_now
      AND r.attempt_count < 3
      AND NOT i.cancelled
      AND i.amount > i.paid_amount
      AND p.status = 'active'
      AND s.status IS DISTINCT FROM 'returned'
      AND r.customer_id = p.customer_id
      AND pref.preferred_channel = r.channel
      AND CASE r.channel
        WHEN 'sms' THEN pref.sms_consent
        WHEN 'telegram' THEN pref.telegram_consent
        WHEN 'email' THEN pref.email_consent
        ELSE false
      END
    ORDER BY r.scheduled_for, r.created_at
    LIMIT LEAST(GREATEST(coalesce(_limit, 20), 1), 50)
    FOR UPDATE OF r SKIP LOCKED
  ),
  claimed AS (
    UPDATE public.due_reminders r
    SET status = 'sending',
        attempt_count = r.attempt_count + 1,
        locked_at = v_now,
        last_error = NULL
    FROM candidates c
    WHERE r.id = c.id
    RETURNING r.id, r.branch_id, r.channel, r.customer_id, r.installment_id,
      r.event_type, r.attempt_count
  ),
  new_attempts AS (
    INSERT INTO public.due_reminder_attempts (reminder_id, branch_id, attempt_no)
    SELECT c.id, c.branch_id, c.attempt_count
    FROM claimed c
    RETURNING id, reminder_id
  )
  SELECT
    a.id,
    c.id,
    c.channel,
    CASE c.channel
      WHEN 'sms' THEN customer.phone
      WHEN 'telegram' THEN pref.telegram_chat_id
      WHEN 'email' THEN pref.email_address
    END,
    installment.seq,
    installment.due_date,
    greatest(installment.amount - installment.paid_amount, 0),
    c.event_type
  FROM claimed c
  JOIN new_attempts a ON a.reminder_id = c.id
  JOIN public.installments installment ON installment.id = c.installment_id
  JOIN public.due_reminder_preferences pref ON pref.customer_id = c.customer_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_due_reminder(
  _attempt uuid,
  _success boolean,
  _provider_message_id text DEFAULT NULL,
  _error_code text DEFAULT NULL,
  _retryable boolean DEFAULT true
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_attempt public.due_reminder_attempts;
  v_reminder public.due_reminders;
  v_status text;
  v_next_attempt timestamptz;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Only the reminder worker can complete deliveries';
  END IF;

  SELECT * INTO v_attempt
  FROM public.due_reminder_attempts
  WHERE id = _attempt
  FOR UPDATE;
  IF v_attempt.id IS NULL OR v_attempt.status <> 'sending' THEN
    RAISE EXCEPTION 'Reminder attempt is not active';
  END IF;
  SELECT * INTO v_reminder
  FROM public.due_reminders
  WHERE id = v_attempt.reminder_id
  FOR UPDATE;
  IF v_reminder.status <> 'sending' OR v_reminder.attempt_count <> v_attempt.attempt_no THEN
    RAISE EXCEPTION 'Reminder attempt is stale';
  END IF;

  IF coalesce(_success, false) THEN
    UPDATE public.due_reminder_attempts
    SET status = 'sent',
        provider_message_id = nullif(trim(_provider_message_id), ''),
        completed_at = now()
    WHERE id = v_attempt.id;
    UPDATE public.due_reminders
    SET status = 'sent',
        provider_message_id = nullif(trim(_provider_message_id), ''),
        sent_at = now(),
        locked_at = NULL,
        last_error = NULL
    WHERE id = v_reminder.id;
    RETURN 'sent';
  END IF;

  v_status := CASE
    WHEN NOT coalesce(_retryable, false) OR v_attempt.attempt_no >= 3 THEN 'failed'
    ELSE 'retry'
  END;
  v_next_attempt := CASE v_attempt.attempt_no
    WHEN 1 THEN now() + interval '1 day'
    WHEN 2 THEN now() + interval '3 days'
    ELSE now()
  END;
  UPDATE public.due_reminder_attempts
  SET status = 'failed',
      error_code = left(coalesce(nullif(trim(_error_code), ''), 'provider_error'), 160),
      completed_at = now()
  WHERE id = v_attempt.id;
  UPDATE public.due_reminders
  SET status = v_status,
      next_attempt_at = v_next_attempt,
      locked_at = NULL,
      last_error = left(coalesce(nullif(trim(_error_code), ''), 'provider_error'), 500)
  WHERE id = v_reminder.id;
  RETURN v_status;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_due_reminders(timestamptz, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_due_reminders(integer, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_due_reminder(uuid, boolean, text, text, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_due_reminders(timestamptz, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_due_reminders(integer, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_due_reminder(uuid, boolean, text, text, boolean)
  TO service_role;

ALTER FUNCTION public.create_admin_backup(text)
  RENAME TO create_admin_backup_with_due_reminders;
REVOKE ALL ON FUNCTION public.create_admin_backup_with_due_reminders(text)
  FROM PUBLIC, anon, authenticated;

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
  v_id := public.create_admin_backup_with_due_reminders(_label);
  SELECT payload, row_count INTO v_payload, v_rows
  FROM public.admin_backups
  WHERE id = v_id
  FOR UPDATE;

  v_added :=
    (SELECT count(*) FROM public.due_reminder_preferences) +
    (SELECT count(*) FROM public.due_reminder_consent_events) +
    (SELECT count(*) FROM public.due_reminders) +
    (SELECT count(*) FROM public.due_reminder_attempts) +
    (SELECT count(*) FROM public.due_follow_ups);
  v_payload := (v_payload - 'checksum') || jsonb_build_object(
    'due_reminder_preferences', coalesce(
      (SELECT jsonb_agg(to_jsonb(x)) FROM public.due_reminder_preferences x), '[]'::jsonb
    ),
    'due_reminder_consent_events', coalesce(
      (SELECT jsonb_agg(to_jsonb(x)) FROM public.due_reminder_consent_events x), '[]'::jsonb
    ),
    'due_reminders', coalesce(
      (SELECT jsonb_agg(to_jsonb(x)) FROM public.due_reminders x), '[]'::jsonb
    ),
    'due_reminder_attempts', coalesce(
      (SELECT jsonb_agg(to_jsonb(x)) FROM public.due_reminder_attempts x), '[]'::jsonb
    ),
    'due_follow_ups', coalesce(
      (SELECT jsonb_agg(to_jsonb(x)) FROM public.due_follow_ups x), '[]'::jsonb
    )
  );
  v_checksum := md5(v_payload::text);
  v_payload := v_payload || jsonb_build_object('checksum', v_checksum);
  UPDATE public.admin_backups
  SET payload = v_payload,
      checksum = v_checksum,
      row_count = v_rows + v_added
  WHERE id = v_id;
  UPDATE public.audit_logs
  SET details = coalesce(details, '{}'::jsonb) || jsonb_build_object('rows', v_rows + v_added)
  WHERE action = 'create_admin_backup'
    AND details->>'backup' = v_id::text;
  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_admin_backup(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_admin_backup(text) TO authenticated;

ALTER FUNCTION public.restore_admin_payload(jsonb, text)
  RENAME TO restore_admin_payload_with_due_reminders;
REVOKE ALL ON FUNCTION public.restore_admin_payload_with_due_reminders(jsonb, text)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.restore_admin_payload(_payload jsonb, _confirmation text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_payload jsonb;
  v_result jsonb;
BEGIN
  IF NOT public.can_write_hq(auth.uid()) THEN
    RAISE EXCEPTION 'Only a Super Admin or Dealer Admin can restore backups';
  END IF;
  IF trim(coalesce(_confirmation, '')) <> 'RESTORE' THEN
    RAISE EXCEPTION 'Type RESTORE exactly to confirm backup restoration';
  END IF;
  IF _payload IS NULL OR jsonb_typeof(_payload) <> 'object'
     OR _payload->>'format' <> 'salesnstock-full-backup-v1' THEN
    RAISE EXCEPTION 'Invalid SalesnStock backup format';
  END IF;

  v_payload := _payload - 'checksum';
  IF _payload->>'checksum' IS NULL OR md5(v_payload::text) <> (_payload->>'checksum') THEN
    RAISE EXCEPTION 'Backup checksum mismatch; the file may be damaged';
  END IF;
  IF (v_payload ? 'due_reminder_preferences'
        AND jsonb_typeof(v_payload->'due_reminder_preferences') <> 'array')
     OR (v_payload ? 'due_reminder_consent_events'
        AND jsonb_typeof(v_payload->'due_reminder_consent_events') <> 'array')
     OR (v_payload ? 'due_reminders'
        AND jsonb_typeof(v_payload->'due_reminders') <> 'array')
     OR (v_payload ? 'due_reminder_attempts'
        AND jsonb_typeof(v_payload->'due_reminder_attempts') <> 'array')
     OR (v_payload ? 'due_follow_ups'
        AND jsonb_typeof(v_payload->'due_follow_ups') <> 'array') THEN
    RAISE EXCEPTION 'Invalid due-reminder data in backup';
  END IF;
  v_payload := v_payload || jsonb_build_object(
    'due_reminder_preferences', coalesce(v_payload->'due_reminder_preferences', '[]'::jsonb),
    'due_reminder_consent_events', coalesce(v_payload->'due_reminder_consent_events', '[]'::jsonb),
    'due_reminders', coalesce(v_payload->'due_reminders', '[]'::jsonb),
    'due_reminder_attempts', coalesce(v_payload->'due_reminder_attempts', '[]'::jsonb),
    'due_follow_ups', coalesce(v_payload->'due_follow_ups', '[]'::jsonb)
  );
  v_payload := v_payload || jsonb_build_object('checksum', md5(v_payload::text));
  v_result := public.restore_admin_payload_with_due_reminders(v_payload, _confirmation);
  v_payload := v_payload - 'checksum';

  INSERT INTO public.due_reminder_preferences
  SELECT * FROM jsonb_populate_recordset(
    NULL::public.due_reminder_preferences,
    coalesce(v_payload->'due_reminder_preferences', '[]'::jsonb)
  );
  INSERT INTO public.due_reminder_consent_events
  SELECT * FROM jsonb_populate_recordset(
    NULL::public.due_reminder_consent_events,
    coalesce(v_payload->'due_reminder_consent_events', '[]'::jsonb)
  );
  INSERT INTO public.due_reminders
  SELECT * FROM jsonb_populate_recordset(
    NULL::public.due_reminders,
    coalesce(v_payload->'due_reminders', '[]'::jsonb)
  );
  INSERT INTO public.due_reminder_attempts
  SELECT * FROM jsonb_populate_recordset(
    NULL::public.due_reminder_attempts,
    coalesce(v_payload->'due_reminder_attempts', '[]'::jsonb)
  );
  INSERT INTO public.due_follow_ups
  SELECT * FROM jsonb_populate_recordset(
    NULL::public.due_follow_ups,
    coalesce(v_payload->'due_follow_ups', '[]'::jsonb)
  );
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.restore_admin_payload(jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_admin_payload(jsonb, text) TO authenticated;
