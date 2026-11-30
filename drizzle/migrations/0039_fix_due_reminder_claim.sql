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
    INSERT INTO public.due_reminder_attempts AS inserted_attempt (reminder_id, branch_id, attempt_no)
    SELECT c.id, c.branch_id, c.attempt_count
    FROM claimed c
    RETURNING inserted_attempt.id, inserted_attempt.reminder_id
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
  JOIN public.customers customer ON customer.id = c.customer_id AND customer.branch_id = c.branch_id
  JOIN public.due_reminder_preferences pref
    ON pref.customer_id = c.customer_id AND pref.branch_id = c.branch_id;
END;
$$;
