-- 0122 — WhatsApp centre: queue / templates / reminders
-- (ADDITIVE ONLY, preview + approval mode, NO fake sent).
-- Package 7 of the Dealer House sequence.
--
-- Owner decision (2026-12-28): build the WhatsApp queue now,
-- real sending later. This migration therefore ships:
--
-- * Templates (Bangla + English) for retailer due reminder,
--   collection receipt, invoice, customer due, claim/policy,
--   price list, order/delivery and warranty status, with
--   {{variable}} placeholders. Seeded once; owner edits are
--   never overwritten by a re-run.
-- * A queue generated from real dues / overdue installments /
--   claims / orders / warranties / recent invoices and
--   collections, ALWAYS as a preview first: rows land as
--   'queued', a person approves / rejects / edits them, and
--   nothing is ever marked sent by generation or approval.
-- * Manual send fallback: an approved row opens a wa.me link;
--   only the user's explicit "I sent it" action (confirm flag)
--   marks it 'manual_sent'. Opening the link alone changes
--   nothing.
-- * Provider structure for the WhatsApp Business Platform
--   (Meta Cloud API) WITHOUT credentials: no token, phone
--   number id or secret is stored in the database, in code or
--   in chat. The server route reads WHATSAPP_ACCESS_TOKEN /
--   WHATSAPP_PHONE_NUMBER_ID (and optional
--   WHATSAPP_BUSINESS_ACCOUNT_ID / WHATSAPP_GRAPH_API_VERSION)
--   from Vercel environment variables only, and stays
--   disabled until they exist AND Super Admin enables the API
--   switch here. 'api_sent' can only be written by the
--   service-role result recorder with a real provider message
--   id — never from the browser, never without a provider
--   response.
-- * Bangladesh phone validation/normalisation (01… / 8801… /
--   +8801… -> 8801…), an opt-out list checked on every
--   enqueue, duplicate guard (same dedupe key cannot queue
--   twice while open) and throttle guards (daily cap +
--   per-phone daily cap, Super Admin configurable).
-- * Scheduled reminders: scheduled_for on each row; manual /
--   API send is refused before that time.
-- * Permissions: super_admin / dealer_admin / dealer_manager
--   manage the whole queue and templates; an SR sees/creates
--   only their own retailers' queue (approval stays with
--   dealer approvers); a branch manager sees/approves only
--   their own branch's customer queue; sales is limited to
--   viewing own-branch customer rows and creating their own,
--   with no approval, template or settings rights. Provider
--   settings are Super Admin only. Every action is
--   audit-logged. Never granted through extra_menus.
-- * Accounts / Daily Cash untouched; no existing RPC, sale,
--   collection or invoice flow is modified. This module only
--   READS dues/claims/orders to draft messages.
-- * Backup grows 121 -> 124 tables (whatsapp_templates,
--   whatsapp_queue, whatsapp_opt_outs); schema version 122.
--   Operational reset clears queue + opt-outs (templates
--   survive), master/factory clear templates too and factory
--   restores the API switch OFF.

-- ------------------------------------------------------------ settings
ALTER TABLE public.app_settings
  ADD COLUMN IF NOT EXISTS whatsapp_api_enabled
    boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS whatsapp_business_number text,
  ADD COLUMN IF NOT EXISTS whatsapp_daily_cap integer
    NOT NULL DEFAULT 200,
  ADD COLUMN IF NOT EXISTS whatsapp_per_phone_daily_cap integer
    NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS whatsapp_duplicate_window_days integer
    NOT NULL DEFAULT 7;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
      WHERE conname = 'app_settings_whatsapp_caps_check') THEN
    ALTER TABLE public.app_settings
      ADD CONSTRAINT app_settings_whatsapp_caps_check
      CHECK (whatsapp_daily_cap BETWEEN 1 AND 10000
         AND whatsapp_per_phone_daily_cap BETWEEN 1 AND 50
         AND whatsapp_duplicate_window_days BETWEEN 0 AND 90);
  END IF;
END $$;

-- ------------------------------------------------------------ tables
CREATE TABLE IF NOT EXISTS public.whatsapp_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN
    ('retailer_due','collection_receipt','invoice',
     'customer_due','claim_policy','price_list',
     'order_delivery','warranty_status')),
  lang text NOT NULL CHECK (lang IN ('bn','en')),
  title text NOT NULL,
  body text NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 4000),
  -- Meta-approved template name for future Cloud API template
  -- messages (not a secret; the token never lives here).
  meta_template_name text,
  active boolean NOT NULL DEFAULT true,
  created_by uuid,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, lang)
);

CREATE TABLE IF NOT EXISTS public.whatsapp_opt_outs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_normalized text NOT NULL UNIQUE
    CHECK (phone_normalized ~ '^8801[3-9][0-9]{8}$'),
  recipient_name text,
  reason text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.whatsapp_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id uuid REFERENCES public.whatsapp_templates(id)
    ON DELETE SET NULL,
  template_kind text NOT NULL CHECK (template_kind IN
    ('retailer_due','collection_receipt','invoice',
     'customer_due','claim_policy','price_list',
     'order_delivery','warranty_status','custom')),
  lang text NOT NULL DEFAULT 'bn' CHECK (lang IN ('bn','en')),
  recipient_type text NOT NULL DEFAULT 'other'
    CHECK (recipient_type IN ('retailer','customer','other')),
  recipient_name text,
  recipient_phone_raw text,
  phone_normalized text NOT NULL
    CHECK (phone_normalized ~ '^8801[3-9][0-9]{8}$'),
  retailer_id uuid REFERENCES public.retailers(id)
    ON DELETE SET NULL,
  customer_id uuid REFERENCES public.customers(id)
    ON DELETE SET NULL,
  branch_id uuid REFERENCES public.branches(id)
    ON DELETE SET NULL,
  sr_user_id uuid REFERENCES public.profiles(id)
    ON DELETE SET NULL,
  source_type text,
  source_id uuid,
  source_ref text,
  dedupe_key text,
  message_body text NOT NULL
    CHECK (length(trim(message_body)) BETWEEN 1 AND 4000),
  variables jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN
    ('queued','approved','rejected','manual_sent',
     'api_sent','failed','cancelled')),
  scheduled_for timestamptz NOT NULL DEFAULT now(),
  approved_by uuid,
  approved_at timestamptz,
  rejected_by uuid,
  rejected_at timestamptz,
  reject_reason text,
  manual_sent_by uuid,
  manual_sent_at timestamptz,
  provider_message_id text,
  provider_status text,
  failure_reason text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- api_sent is impossible without a provider message id.
  CHECK (status <> 'api_sent'
         OR (provider_message_id IS NOT NULL
             AND length(trim(provider_message_id)) > 0)),
  CHECK (status <> 'manual_sent' OR manual_sent_at IS NOT NULL)
);
-- Duplicate guard: one OPEN row per dedupe key.
CREATE UNIQUE INDEX IF NOT EXISTS uq_whatsapp_queue_open_dedupe
  ON public.whatsapp_queue (dedupe_key)
  WHERE dedupe_key IS NOT NULL
    AND status IN ('queued','approved');
CREATE INDEX IF NOT EXISTS idx_whatsapp_queue_status_sched
  ON public.whatsapp_queue (status, scheduled_for);
CREATE INDEX IF NOT EXISTS idx_whatsapp_queue_phone_created
  ON public.whatsapp_queue (phone_normalized, created_at);
CREATE INDEX IF NOT EXISTS idx_whatsapp_queue_branch
  ON public.whatsapp_queue (branch_id, status);
CREATE INDEX IF NOT EXISTS idx_whatsapp_queue_sr
  ON public.whatsapp_queue (sr_user_id, status);
CREATE INDEX IF NOT EXISTS idx_whatsapp_queue_retailer
  ON public.whatsapp_queue (retailer_id, status)
  WHERE retailer_id IS NOT NULL;

-- ------------------------------------------------------------ seed templates
-- ON CONFLICT DO NOTHING: re-running never overwrites edits.
INSERT INTO public.whatsapp_templates (kind, lang, title, body) VALUES
('retailer_due','bn','রিটেইলার বকেয়া রিমাইন্ডার',
 'আসসালামু আলাইকুম {{name}}, {{company}} থেকে জানানো হচ্ছে — আপনার বকেয়া ৳{{amount}} ({{brand}})। অনুগ্রহ করে {{due_date}} তারিখের মধ্যে পরিশোধ করুন। ধন্যবাদ।'),
('retailer_due','en','Retailer due reminder',
 'Assalamu alaikum {{name}}, this is {{company}}. Your outstanding balance is Tk {{amount}} ({{brand}}). Please pay by {{due_date}}. Thank you.'),
('collection_receipt','bn','আদায় রসিদ',
 'আসসালামু আলাইকুম {{name}}, {{company}} আপনার ৳{{amount}} আদায় পেয়েছে (রসিদ {{receipt_no}}, {{date}})। বর্তমান বকেয়া ৳{{balance}}। ধন্যবাদ।'),
('collection_receipt','en','Collection receipt',
 'Assalamu alaikum {{name}}, {{company}} received Tk {{amount}} from you (receipt {{receipt_no}}, {{date}}). Current balance Tk {{balance}}. Thank you.'),
('invoice','bn','ইনভয়েস',
 'আসসালামু আলাইকুম {{name}}, {{company}} — ইনভয়েস {{invoice_no}}, মোট ৳{{amount}}, পরিশোধ ৳{{paid}}, বকেয়া ৳{{due}}। ধন্যবাদ।'),
('invoice','en','Invoice',
 'Assalamu alaikum {{name}}, {{company}} — invoice {{invoice_no}}, total Tk {{amount}}, paid Tk {{paid}}, due Tk {{due}}. Thank you.'),
('customer_due','bn','কাস্টমার বকেয়া রিমাইন্ডার',
 'আসসালামু আলাইকুম {{name}}, {{company}} থেকে জানানো হচ্ছে — আপনার বকেয়া ৳{{amount}} ({{invoice_no}}), শেষ তারিখ {{due_date}}। অনুগ্রহ করে সময়মতো পরিশোধ করুন। ধন্যবাদ।'),
('customer_due','en','Customer due reminder',
 'Assalamu alaikum {{name}}, this is {{company}}. Your due is Tk {{amount}} ({{invoice_no}}), payable by {{due_date}}. Please pay on time. Thank you.'),
('claim_policy','bn','ক্লেইম / পলিসি আপডেট',
 'আসসালামু আলাইকুম {{name}}, {{company}} — আপনার ক্লেইম {{claim_no}} এর বর্তমান অবস্থা: {{status}}। পরিমাণ ৳{{amount}}। বিস্তারিত জানতে যোগাযোগ করুন। ধন্যবাদ।'),
('claim_policy','en','Claim / policy update',
 'Assalamu alaikum {{name}}, {{company}} — your claim {{claim_no}} status is now: {{status}}. Amount Tk {{amount}}. Please contact us for details. Thank you.'),
('price_list','bn','দামের তালিকা',
 'আসসালামু আলাইকুম {{name}}, {{company}} এর সর্বশেষ দামের তালিকা: {{price_list}}। অর্ডার করতে এই নম্বরে জানান। ধন্যবাদ।'),
('price_list','en','Price list',
 'Assalamu alaikum {{name}}, latest price list from {{company}}: {{price_list}}. Reply here to order. Thank you.'),
('order_delivery','bn','অর্ডার / ডেলিভারি আপডেট',
 'আসসালামু আলাইকুম {{name}}, {{company}} — আপনার অর্ডার {{order_no}} এর অবস্থা: {{status}}, মোট ৳{{amount}}। ধন্যবাদ।'),
('order_delivery','en','Order / delivery update',
 'Assalamu alaikum {{name}}, {{company}} — your order {{order_no}} status: {{status}}, total Tk {{amount}}. Thank you.'),
('warranty_status','bn','ওয়ারেন্টি অবস্থা',
 'আসসালামু আলাইকুম {{name}}, {{company}} — আপনার ডিভাইসের (IMEI {{imei}}) ওয়ারেন্টি {{warranty_end}} পর্যন্ত, অবস্থা: {{status}}। ধন্যবাদ।'),
('warranty_status','en','Warranty status',
 'Assalamu alaikum {{name}}, {{company}} — warranty for your device (IMEI {{imei}}) runs until {{warranty_end}}, status: {{status}}. Thank you.')
ON CONFLICT (kind, lang) DO NOTHING;

-- ------------------------------------------------------------ helpers
-- Bangladesh mobile normalisation: 01XXXXXXXXX,
-- +8801XXXXXXXXX, 8801XXXXXXXXX and 1XXXXXXXXX all become
-- 8801XXXXXXXXX. Anything else is invalid (NULL).
CREATE OR REPLACE FUNCTION public.wa_normalize_bd_phone(
  _raw text)
RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v text := regexp_replace(coalesce(_raw, ''), '\D', '', 'g');
BEGIN
  IF v LIKE '00%' THEN v := substr(v, 3); END IF;
  IF v ~ '^01[3-9][0-9]{8}$' THEN RETURN '880' || substr(v, 2); END IF;
  IF v ~ '^8801[3-9][0-9]{8}$' THEN RETURN v; END IF;
  IF v ~ '^1[3-9][0-9]{8}$' THEN RETURN '880' || v; END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.wa_normalize_bd_phone(text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.wa_normalize_bd_phone(text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.wa_render_template(
  _body text, _vars jsonb)
RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v text := coalesce(_body, ''); k text;
BEGIN
  FOR k IN SELECT jsonb_object_keys(coalesce(_vars, '{}'::jsonb))
  LOOP
    v := replace(v, '{{' || k || '}}',
                 coalesce(_vars->>k, ''));
  END LOOP;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION public.wa_render_template(text, jsonb)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.wa_is_admin(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND (
    public.has_role(_uid, 'super_admin') OR
    public.has_role(_uid, 'dealer_admin'))
$$;
REVOKE ALL ON FUNCTION public.wa_is_admin(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.wa_can_manage(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT public.wa_is_admin(_uid) OR
    (_uid IS NOT NULL AND public.has_role(_uid, 'dealer_manager'))
$$;
REVOKE ALL ON FUNCTION public.wa_can_manage(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.wa_can_use(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT public.wa_can_manage(_uid) OR (_uid IS NOT NULL AND (
    public.has_role(_uid, 'sr') OR
    public.has_role(_uid, 'branch_manager') OR
    public.has_role(_uid, 'sales')))
$$;
REVOKE ALL ON FUNCTION public.wa_can_use(uuid)
  FROM PUBLIC, anon, authenticated;

-- Row visibility: managers all; SR own retailers only;
-- branch manager own branch only; sales own-branch customer
-- rows + own creations only.
CREATE OR REPLACE FUNCTION public.wa_row_visible(
  _uid uuid, _sr uuid, _branch uuid, _created_by uuid,
  _retailer uuid, _recipient_type text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND (
    public.wa_can_manage(_uid)
    OR (public.has_role(_uid, 'sr') AND (
          _sr = _uid OR _created_by = _uid
          OR EXISTS (SELECT 1
                       FROM public.retailer_sr_assignments a
                      WHERE a.retailer_id = _retailer
                        AND a.sr_user_id = _uid AND a.active)))
    OR (public.has_role(_uid, 'branch_manager')
        AND _branch IS NOT NULL
        AND _branch = public.user_branch(_uid))
    OR (public.has_role(_uid, 'sales') AND (
          _created_by = _uid
          OR (_recipient_type = 'customer'
              AND _branch IS NOT NULL
              AND _branch = public.user_branch(_uid)))))
$$;
REVOKE ALL ON FUNCTION public.wa_row_visible(
  uuid, uuid, uuid, uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;

-- Approval: dealer approvers everywhere, branch manager own
-- branch only. SR and sales can never approve.
CREATE OR REPLACE FUNCTION public.wa_can_approve(
  _uid uuid, _branch uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND (
    public.wa_can_manage(_uid)
    OR (public.has_role(_uid, 'branch_manager')
        AND _branch IS NOT NULL
        AND _branch = public.user_branch(_uid)))
$$;
REVOKE ALL ON FUNCTION public.wa_can_approve(uuid, uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.wa_company_name()
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT coalesce(nullif(trim(company_name), ''), 'Firoza Enterprise')
    FROM public.app_settings WHERE id = 1
$$;
REVOKE ALL ON FUNCTION public.wa_company_name()
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------ RLS
DO $$
BEGIN
  ALTER TABLE public.whatsapp_templates
    ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS "wa templates view"
    ON public.whatsapp_templates;
  CREATE POLICY "wa templates view"
    ON public.whatsapp_templates FOR SELECT TO authenticated
    USING (public.wa_can_use(auth.uid()));
  REVOKE INSERT, UPDATE, DELETE
    ON public.whatsapp_templates FROM authenticated;
  GRANT SELECT ON public.whatsapp_templates TO authenticated;
  GRANT ALL ON public.whatsapp_templates TO service_role;

  ALTER TABLE public.whatsapp_queue ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS "wa queue view" ON public.whatsapp_queue;
  CREATE POLICY "wa queue view"
    ON public.whatsapp_queue FOR SELECT TO authenticated
    USING (public.wa_row_visible(auth.uid(), sr_user_id,
             branch_id, created_by, retailer_id, recipient_type));
  REVOKE INSERT, UPDATE, DELETE
    ON public.whatsapp_queue FROM authenticated;
  GRANT SELECT ON public.whatsapp_queue TO authenticated;
  GRANT ALL ON public.whatsapp_queue TO service_role;

  ALTER TABLE public.whatsapp_opt_outs
    ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS "wa optouts view"
    ON public.whatsapp_opt_outs;
  CREATE POLICY "wa optouts view"
    ON public.whatsapp_opt_outs FOR SELECT TO authenticated
    USING (public.wa_can_manage(auth.uid())
           OR public.has_role(auth.uid(), 'branch_manager'));
  REVOKE INSERT, UPDATE, DELETE
    ON public.whatsapp_opt_outs FROM authenticated;
  GRANT SELECT ON public.whatsapp_opt_outs TO authenticated;
  GRANT ALL ON public.whatsapp_opt_outs TO service_role;
END $$;

-- ------------------------------------------------------------ enqueue
-- Internal enqueue shared by manual create + generation.
-- Returns a status word instead of raising for the expected
-- guard outcomes so generation can count them; manual create
-- turns them into clear errors. Scope is enforced here, so
-- no caller can queue outside their own retailers/branch.
CREATE OR REPLACE FUNCTION public.wa_enqueue_internal(
  _actor uuid, p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_kind text := coalesce(nullif(p->>'template_kind', ''), 'custom');
  v_lang text := coalesce(nullif(p->>'lang', ''), 'bn');
  v_phone text := public.wa_normalize_bd_phone(p->>'phone');
  v_retailer uuid := nullif(p->>'retailer_id', '')::uuid;
  v_customer uuid := nullif(p->>'customer_id', '')::uuid;
  v_branch uuid := nullif(p->>'branch_id', '')::uuid;
  v_sr uuid := nullif(p->>'sr_user_id', '')::uuid;
  v_type text := coalesce(nullif(p->>'recipient_type', ''),
    CASE WHEN v_retailer IS NOT NULL THEN 'retailer'
         WHEN v_customer IS NOT NULL THEN 'customer'
         ELSE 'other' END);
  v_vars jsonb := coalesce(p->'variables', '{}'::jsonb)
    || jsonb_build_object('company', public.wa_company_name());
  v_tpl public.whatsapp_templates%ROWTYPE;
  v_body text := nullif(trim(coalesce(p->>'message_body', '')), '');
  v_dedupe text := nullif(trim(coalesce(p->>'dedupe_key', '')), '');
  v_sched timestamptz := coalesce(
    nullif(p->>'scheduled_for', '')::timestamptz, now());
  v_cap integer; v_phone_cap integer; v_window integer;
  v_existing uuid; v_id uuid; v_today date :=
    (now() AT TIME ZONE 'Asia/Dhaka')::date;
BEGIN
  IF NOT public.wa_can_use(_actor) THEN
    RETURN jsonb_build_object('status', 'forbidden');
  END IF;
  IF v_phone IS NULL THEN
    RETURN jsonb_build_object('status', 'invalid_phone');
  END IF;
  -- Scope: SR only own assigned retailers; branch manager /
  -- sales only own branch (forced when not supplied).
  IF public.has_role(_actor, 'sr')
     AND NOT public.wa_can_manage(_actor) THEN
    v_sr := _actor;
    IF v_retailer IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.retailer_sr_assignments a
         WHERE a.retailer_id = v_retailer
           AND a.sr_user_id = _actor AND a.active) THEN
      RETURN jsonb_build_object('status', 'forbidden');
    END IF;
  ELSIF (public.has_role(_actor, 'branch_manager')
         OR public.has_role(_actor, 'sales'))
        AND NOT public.wa_can_manage(_actor) THEN
    IF v_branch IS NULL THEN
      v_branch := public.user_branch(_actor);
    END IF;
    IF v_branch IS NULL
       OR v_branch <> public.user_branch(_actor) THEN
      RETURN jsonb_build_object('status', 'forbidden');
    END IF;
    IF public.has_role(_actor, 'sales')
       AND NOT public.has_role(_actor, 'branch_manager')
       AND v_type = 'retailer' THEN
      RETURN jsonb_build_object('status', 'forbidden');
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM public.whatsapp_opt_outs o
              WHERE o.phone_normalized = v_phone) THEN
    RETURN jsonb_build_object('status', 'opted_out',
                              'phone', v_phone);
  END IF;
  SELECT whatsapp_daily_cap, whatsapp_per_phone_daily_cap,
         whatsapp_duplicate_window_days
    INTO v_cap, v_phone_cap, v_window
    FROM public.app_settings WHERE id = 1;
  -- Duplicate guard: same dedupe key already open, or sent
  -- inside the duplicate window.
  IF v_dedupe IS NOT NULL THEN
    SELECT q.id INTO v_existing FROM public.whatsapp_queue q
     WHERE q.dedupe_key = v_dedupe
       AND (q.status IN ('queued', 'approved')
            OR (q.status IN ('manual_sent', 'api_sent')
                AND q.created_at >= now()
                    - make_interval(days => coalesce(v_window, 7))))
     ORDER BY q.created_at DESC LIMIT 1;
    IF v_existing IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'duplicate',
                                'id', v_existing);
    END IF;
  END IF;
  -- Throttle guards (Dhaka day).
  IF (SELECT count(*) FROM public.whatsapp_queue q
       WHERE (q.created_at AT TIME ZONE 'Asia/Dhaka')::date
             = v_today
         AND q.status IN ('queued','approved',
                          'manual_sent','api_sent'))
     >= coalesce(v_cap, 200) THEN
    RETURN jsonb_build_object('status', 'throttled_daily_cap');
  END IF;
  IF (SELECT count(*) FROM public.whatsapp_queue q
       WHERE q.phone_normalized = v_phone
         AND (q.created_at AT TIME ZONE 'Asia/Dhaka')::date
             = v_today
         AND q.status IN ('queued','approved',
                          'manual_sent','api_sent'))
     >= coalesce(v_phone_cap, 3) THEN
    RETURN jsonb_build_object('status', 'throttled_phone_cap');
  END IF;
  IF v_kind <> 'custom' THEN
    SELECT * INTO v_tpl FROM public.whatsapp_templates t
     WHERE t.kind = v_kind AND t.lang = v_lang AND t.active;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('status', 'no_template');
    END IF;
    IF v_body IS NULL THEN
      v_body := public.wa_render_template(v_tpl.body, v_vars);
    END IF;
  END IF;
  IF v_body IS NULL OR length(v_body) > 4000 THEN
    RETURN jsonb_build_object('status', 'invalid_body');
  END IF;
  INSERT INTO public.whatsapp_queue
    (template_id, template_kind, lang, recipient_type,
     recipient_name, recipient_phone_raw, phone_normalized,
     retailer_id, customer_id, branch_id, sr_user_id,
     source_type, source_id, source_ref, dedupe_key,
     message_body, variables, scheduled_for, created_by)
  VALUES
    (v_tpl.id, v_kind, v_lang, v_type,
     nullif(trim(coalesce(p->>'recipient_name', '')), ''),
     p->>'phone', v_phone,
     v_retailer, v_customer, v_branch, v_sr,
     nullif(p->>'source_type', ''),
     nullif(p->>'source_id', '')::uuid,
     nullif(p->>'source_ref', ''), v_dedupe,
     v_body, v_vars, v_sched, _actor)
  ON CONFLICT (dedupe_key)
    WHERE dedupe_key IS NOT NULL
      AND status IN ('queued', 'approved')
  DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    RETURN jsonb_build_object('status', 'duplicate');
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (_actor, 'whatsapp_queue_create',
          jsonb_build_object('id', v_id, 'kind', v_kind,
                             'phone', v_phone,
                             'source_type', p->>'source_type',
                             'source_ref', p->>'source_ref'));
  RETURN jsonb_build_object('status', 'queued', 'id', v_id,
                            'phone', v_phone);
END $$;
REVOKE ALL ON FUNCTION public.wa_enqueue_internal(uuid, jsonb)
  FROM PUBLIC, anon, authenticated;

-- Manual create from the WhatsApp centre (preview is the
-- form itself; the row still lands 'queued' for approval).
CREATE OR REPLACE FUNCTION public.wa_enqueue(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v jsonb := public.wa_enqueue_internal(auth.uid(), p);
BEGIN
  IF v->>'status' = 'queued' OR v->>'status' = 'duplicate' THEN
    RETURN v;
  END IF;
  RAISE EXCEPTION '%', CASE v->>'status'
    WHEN 'invalid_phone'
      THEN 'Invalid Bangladesh mobile number (use 01… or +8801…)'
    WHEN 'opted_out'
      THEN 'This number is on the WhatsApp opt-out list'
    WHEN 'throttled_daily_cap'
      THEN 'Daily WhatsApp queue cap reached'
    WHEN 'throttled_phone_cap'
      THEN 'Daily cap for this phone number reached'
    WHEN 'no_template'
      THEN 'No active template for this kind/language'
    WHEN 'invalid_body' THEN 'Message text is empty or too long'
    ELSE 'You cannot queue WhatsApp messages for this recipient'
  END;
END $$;
REVOKE ALL ON FUNCTION public.wa_enqueue(jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.wa_enqueue(jsonb)
  TO authenticated;

-- ------------------------------------------------------------ candidates
-- Draft candidates from real records. Pure read: preview and
-- generation share this, so what is previewed is exactly
-- what generation queues. Scope filtering happens here too.
CREATE OR REPLACE FUNCTION public.wa_candidates(
  _actor uuid, _kind text, _lang text, _limit integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_week text := to_char(v_today, 'IYYY-IW');
  v_lim integer := least(greatest(coalesce(_limit, 100), 1), 500);
  v_out jsonb := '[]'::jsonb;
BEGIN
  IF NOT public.wa_can_use(_actor) THEN RETURN v_out; END IF;

  IF _kind = 'retailer_due' THEN
    SELECT coalesce(jsonb_agg(c ORDER BY c->>'recipient_name'),
                    '[]'::jsonb) INTO v_out FROM (
      SELECT jsonb_build_object(
        'template_kind', 'retailer_due', 'lang', _lang,
        'recipient_type', 'retailer',
        'recipient_name', r.shop_name, 'phone', r.phone,
        'retailer_id', r.id, 'sr_user_id', a.sr_user_id,
        'branch_id', (SELECT l.branch_id
                        FROM public.retailer_ledger l
                       WHERE l.assignment_id = a.id
                         AND l.branch_id IS NOT NULL
                       ORDER BY l.created_at DESC LIMIT 1),
        'source_type', 'retailer_assignment',
        'source_id', a.id, 'source_ref', a.brand,
        'dedupe_key', 'retailer_due:' || a.id || ':' || v_week,
        'variables', jsonb_build_object(
          'name', r.shop_name, 'brand', a.brand,
          'amount', to_char(bal.balance, 'FM999999999990.00'),
          'due_date', coalesce(due.due_date::text, v_today::text))
      ) AS c
      FROM public.retailer_sr_assignments a
      JOIN public.retailers r ON r.id = a.retailer_id
      JOIN LATERAL (SELECT coalesce(sum(l.debit - l.credit), 0)
                             AS balance
                      FROM public.retailer_ledger l
                     WHERE l.assignment_id = a.id) bal
        ON bal.balance > 0
      LEFT JOIN LATERAL (SELECT min(s.due_date) AS due_date
                           FROM public.sales s
                          WHERE s.assignment_id = a.id
                            AND s.sale_type = 'retailer_credit'
                            AND s.status = 'completed'
                            AND s.total > s.paid) due ON true
      WHERE a.active AND r.approval_status = 'approved'
        AND r.status = 'active'
      LIMIT v_lim) s;

  ELSIF _kind = 'customer_due' THEN
    SELECT coalesce(jsonb_agg(c), '[]'::jsonb) INTO v_out FROM (
      SELECT jsonb_build_object(
        'template_kind', 'customer_due', 'lang', _lang,
        'recipient_type', 'customer',
        'recipient_name', cu.name, 'phone', cu.phone,
        'customer_id', cu.id, 'branch_id', s.branch_id,
        'source_type', 'sale', 'source_id', s.id,
        'source_ref', s.invoice_no,
        'dedupe_key', 'customer_due:' || s.id || ':' || v_week,
        'variables', jsonb_build_object(
          'name', cu.name, 'invoice_no', s.invoice_no,
          'amount', to_char(s.total - s.paid,
                            'FM999999999990.00'),
          'due_date', coalesce(s.due_date::text,
                               v_today::text))) AS c
      FROM public.sales s
      JOIN public.customers cu ON cu.id = s.customer_id
      WHERE s.sale_type = 'customer_credit'
        AND s.status = 'completed' AND s.total > s.paid
        AND coalesce(s.due_date, v_today) <= v_today + 7
      UNION ALL
      SELECT jsonb_build_object(
        'template_kind', 'customer_due', 'lang', _lang,
        'recipient_type', 'customer',
        'recipient_name', cu.name, 'phone', cu.phone,
        'customer_id', cu.id, 'branch_id', i.branch_id,
        'source_type', 'installment', 'source_id', i.id,
        'source_ref', s.invoice_no,
        'dedupe_key', 'customer_due:inst:' || i.id
                      || ':' || v_week,
        'variables', jsonb_build_object(
          'name', cu.name, 'invoice_no', s.invoice_no,
          'amount', to_char(i.amount - i.paid_amount,
                            'FM999999999990.00'),
          'due_date', i.due_date::text))
      FROM public.installments i
      JOIN public.installment_plans pl ON pl.id = i.plan_id
      JOIN public.sales s ON s.id = pl.sale_id
      JOIN public.customers cu ON cu.id = pl.customer_id
      WHERE pl.status = 'active'
        AND i.amount > i.paid_amount
        AND i.due_date <= v_today + 3
      LIMIT v_lim) s;

  ELSIF _kind = 'collection_receipt' THEN
    SELECT coalesce(jsonb_agg(c), '[]'::jsonb) INTO v_out FROM (
      SELECT jsonb_build_object(
        'template_kind', 'collection_receipt', 'lang', _lang,
        'recipient_type', 'retailer',
        'recipient_name', r.shop_name, 'phone', r.phone,
        'retailer_id', r.id, 'sr_user_id', rc.sr_user_id,
        'branch_id', rc.branch_id,
        'source_type', 'retailer_collection',
        'source_id', rc.id, 'source_ref', rc.receipt_no,
        'dedupe_key', 'collection_receipt:' || rc.id,
        'variables', jsonb_build_object(
          'name', r.shop_name, 'receipt_no', rc.receipt_no,
          'amount', to_char(rc.amount, 'FM999999999990.00'),
          'date', rc.collected_on::text,
          'balance', to_char(coalesce((
            SELECT sum(l.debit - l.credit)
              FROM public.retailer_ledger l
             WHERE l.assignment_id = rc.assignment_id), 0),
            'FM999999999990.00'))) AS c
      FROM public.retailer_collections rc
      JOIN public.retailers r ON r.id = rc.retailer_id
      WHERE rc.status = 'active'
        AND rc.cheque_status <> 'pending'
        AND rc.collected_on >= v_today - 7
      UNION ALL
      SELECT jsonb_build_object(
        'template_kind', 'collection_receipt', 'lang', _lang,
        'recipient_type', 'customer',
        'recipient_name', cu.name, 'phone', cu.phone,
        'customer_id', cu.id, 'branch_id', cc.branch_id,
        'source_type', 'customer_collection',
        'source_id', cc.id, 'source_ref', cc.receipt_no,
        'dedupe_key', 'collection_receipt:' || cc.id,
        'variables', jsonb_build_object(
          'name', cu.name, 'receipt_no', cc.receipt_no,
          'amount', to_char(cc.amount, 'FM999999999990.00'),
          'date', cc.collected_on::text, 'balance', '0.00'))
      FROM public.customer_collections cc
      JOIN public.customers cu ON cu.id = cc.customer_id
      WHERE cc.status = 'active' AND cc.kind = 'collection'
        AND cc.cheque_status <> 'pending'
        AND cc.collected_on >= v_today - 7
      LIMIT v_lim) s;

  ELSIF _kind = 'invoice' THEN
    SELECT coalesce(jsonb_agg(c), '[]'::jsonb) INTO v_out FROM (
      SELECT jsonb_build_object(
        'template_kind', 'invoice', 'lang', _lang,
        'recipient_type',
          CASE WHEN s.retailer_id IS NOT NULL
               THEN 'retailer' ELSE 'customer' END,
        'recipient_name',
          coalesce(r.shop_name, cu.name),
        'phone', coalesce(r.phone, cu.phone),
        'retailer_id', s.retailer_id,
        'customer_id', s.customer_id,
        'sr_user_id', s.sr_user_id, 'branch_id', s.branch_id,
        'source_type', 'sale', 'source_id', s.id,
        'source_ref', s.invoice_no,
        'dedupe_key', 'invoice:' || s.id,
        'variables', jsonb_build_object(
          'name', coalesce(r.shop_name, cu.name, ''),
          'invoice_no', s.invoice_no,
          'amount', to_char(s.total, 'FM999999999990.00'),
          'paid', to_char(s.paid, 'FM999999999990.00'),
          'due', to_char(greatest(s.total - s.paid, 0),
                         'FM999999999990.00'))) AS c
      FROM public.sales s
      LEFT JOIN public.retailers r ON r.id = s.retailer_id
      LEFT JOIN public.customers cu ON cu.id = s.customer_id
      WHERE s.status = 'completed'
        AND (s.retailer_id IS NOT NULL
             OR s.customer_id IS NOT NULL)
        AND (s.created_at AT TIME ZONE 'Asia/Dhaka')::date
            >= v_today - 7
      ORDER BY s.created_at DESC
      LIMIT v_lim) s;

  ELSIF _kind = 'claim_policy' THEN
    SELECT coalesce(jsonb_agg(c), '[]'::jsonb) INTO v_out FROM (
      SELECT jsonb_build_object(
        'template_kind', 'claim_policy', 'lang', _lang,
        'recipient_type',
          CASE WHEN dc.retailer_id IS NOT NULL
               THEN 'retailer' ELSE 'customer' END,
        'recipient_name', coalesce(dc.contact_name,
                                   r.shop_name, cu.name),
        'phone', coalesce(dc.contact_phone, r.phone, cu.phone),
        'retailer_id', dc.retailer_id,
        'customer_id', dc.customer_id,
        'sr_user_id', dc.sr_user_id, 'branch_id', dc.branch_id,
        'source_type', 'device_claim', 'source_id', dc.id,
        'source_ref', dc.claim_no,
        'dedupe_key', 'claim_policy:' || dc.id || ':'
                      || dc.status,
        'variables', jsonb_build_object(
          'name', coalesce(dc.contact_name, r.shop_name,
                           cu.name, ''),
          'claim_no', dc.claim_no, 'status', dc.status,
          'amount', to_char(coalesce(dc.decision_amount, 0),
                            'FM999999999990.00'))) AS c
      FROM public.device_claims dc
      LEFT JOIN public.retailers r ON r.id = dc.retailer_id
      LEFT JOIN public.customers cu ON cu.id = dc.customer_id
      WHERE dc.closed_on IS NULL
        AND dc.status NOT IN ('rejected', 'cancelled')
      UNION ALL
      SELECT jsonb_build_object(
        'template_kind', 'claim_policy', 'lang', _lang,
        'recipient_type', 'retailer',
        'recipient_name', r.shop_name, 'phone', r.phone,
        'retailer_id', r.id, 'sr_user_id', pa.sr_user_id,
        'branch_id', pa.branch_id,
        'source_type', 'policy_accrual', 'source_id', pa.id,
        'source_ref', pa.brand,
        'dedupe_key', 'claim_policy:accrual:' || pa.id
                      || ':' || pa.status,
        'variables', jsonb_build_object(
          'name', r.shop_name,
          'claim_no', pa.brand || ' policy',
          'status', pa.status,
          'amount', to_char(pa.amount - pa.settled_amount,
                            'FM999999999990.00')))
      FROM public.policy_accruals pa
      JOIN public.retailers r ON r.id = pa.retailer_id
      WHERE pa.beneficiary = 'retailer'
        AND pa.status IN ('pending', 'approved', 'partial')
        AND pa.amount > pa.settled_amount
      LIMIT v_lim) s;

  ELSIF _kind = 'order_delivery' THEN
    SELECT coalesce(jsonb_agg(c), '[]'::jsonb) INTO v_out FROM (
      SELECT jsonb_build_object(
        'template_kind', 'order_delivery', 'lang', _lang,
        'recipient_type', 'retailer',
        'recipient_name', r.shop_name, 'phone', r.phone,
        'retailer_id', r.id, 'sr_user_id', o.sr_user_id,
        'branch_id', o.branch_id,
        'source_type', 'sales_order', 'source_id', o.id,
        'source_ref', o.order_no,
        'dedupe_key', 'order_delivery:' || o.id || ':'
                      || o.status,
        'variables', jsonb_build_object(
          'name', r.shop_name, 'order_no', o.order_no,
          'status', o.status,
          'amount', to_char(o.total, 'FM999999999990.00'))) AS c
      FROM public.sales_orders o
      JOIN public.retailers r ON r.id = o.retailer_id
      WHERE o.status IN ('approved', 'partially_invoiced',
                         'completed')
        AND o.order_date >= v_today - 30
      ORDER BY o.order_date DESC
      LIMIT v_lim) s;

  ELSIF _kind = 'warranty_status' THEN
    SELECT coalesce(jsonb_agg(c), '[]'::jsonb) INTO v_out FROM (
      SELECT jsonb_build_object(
        'template_kind', 'warranty_status', 'lang', _lang,
        'recipient_type', 'customer',
        'recipient_name', cu.name, 'phone', cu.phone,
        'customer_id', cu.id, 'branch_id', w.branch_id,
        'source_type', 'device_warranty', 'source_id', w.id,
        'source_ref', ii.imei,
        'dedupe_key', 'warranty_status:' || w.id || ':'
                      || v_week,
        'variables', jsonb_build_object(
          'name', cu.name, 'imei', ii.imei,
          'warranty_end', w.warranty_end::text,
          'status', CASE WHEN w.warranty_end >= v_today
                         THEN 'active' ELSE 'expired' END)) AS c
      FROM public.device_warranties w
      JOIN public.customers cu ON cu.id = w.customer_id
      JOIN public.inventory_items ii ON ii.id = w.item_id
      WHERE w.warranty_end IS NOT NULL
        AND w.warranty_end BETWEEN v_today - 7 AND v_today + 30
      LIMIT v_lim) s;

  ELSIF _kind = 'price_list' THEN
    SELECT coalesce(jsonb_agg(c ORDER BY c->>'recipient_name'),
                    '[]'::jsonb) INTO v_out FROM (
      SELECT jsonb_build_object(
        'template_kind', 'price_list', 'lang', _lang,
        'recipient_type', 'retailer',
        'recipient_name', r.shop_name, 'phone', r.phone,
        'retailer_id', r.id,
        'sr_user_id', a.sr_user_id,
        'source_type', 'retailer', 'source_id', r.id,
        'source_ref', a.brand,
        'dedupe_key', 'price_list:' || a.id || ':' || v_week,
        'variables', jsonb_build_object(
          'name', r.shop_name,
          'price_list', a.brand
            || ' — latest prices available, please ask / '
            || 'সর্বশেষ দাম জানতে জিজ্ঞাসা করুন')) AS c
      FROM public.retailer_sr_assignments a
      JOIN public.retailers r ON r.id = a.retailer_id
      WHERE a.active AND r.approval_status = 'approved'
        AND r.status = 'active'
      LIMIT v_lim) s;
  END IF;

  -- Scope filter: managers see all candidates; SR own
  -- retailers; branch manager / sales own branch only.
  IF public.wa_can_manage(_actor) THEN
    RETURN v_out;
  END IF;
  SELECT coalesce(jsonb_agg(c), '[]'::jsonb) INTO v_out
    FROM jsonb_array_elements(v_out) AS c
   WHERE (public.has_role(_actor, 'sr')
          AND (c->>'sr_user_id' = _actor::text
               OR EXISTS (
                 SELECT 1 FROM public.retailer_sr_assignments a
                  WHERE a.retailer_id
                        = nullif(c->>'retailer_id', '')::uuid
                    AND a.sr_user_id = _actor AND a.active)))
      OR ((public.has_role(_actor, 'branch_manager')
           OR public.has_role(_actor, 'sales'))
          AND c->>'branch_id'
              = public.user_branch(_actor)::text);
  RETURN v_out;
END $$;
REVOKE ALL ON FUNCTION public.wa_candidates(
  uuid, text, text, integer)
  FROM PUBLIC, anon, authenticated;

-- Preview: candidates rendered with the template, flagged
-- for opt-out / invalid phone / duplicate. Inserts NOTHING.
CREATE OR REPLACE FUNCTION public.wa_preview_generate(p jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_kind text := coalesce(nullif(p->>'kind', ''), 'retailer_due');
  v_lang text := coalesce(nullif(p->>'lang', ''), 'bn');
  v_cands jsonb; v_tpl public.whatsapp_templates%ROWTYPE;
BEGIN
  IF NOT public.wa_can_use(auth.uid()) THEN
    RAISE EXCEPTION 'No WhatsApp centre access';
  END IF;
  SELECT * INTO v_tpl FROM public.whatsapp_templates t
   WHERE t.kind = v_kind AND t.lang = v_lang AND t.active;
  v_cands := public.wa_candidates(
    auth.uid(), v_kind, v_lang,
    coalesce((p->>'limit')::integer, 100));
  RETURN jsonb_build_object(
    'kind', v_kind, 'lang', v_lang,
    'template_found', v_tpl.id IS NOT NULL,
    'candidates', coalesce((
      SELECT jsonb_agg(c || jsonb_build_object(
        'phone_normalized',
          public.wa_normalize_bd_phone(c->>'phone'),
        'opted_out', EXISTS (
          SELECT 1 FROM public.whatsapp_opt_outs o
           WHERE o.phone_normalized
                 = public.wa_normalize_bd_phone(c->>'phone')),
        'duplicate', EXISTS (
          SELECT 1 FROM public.whatsapp_queue q
           WHERE q.dedupe_key = c->>'dedupe_key'
             AND q.status IN ('queued', 'approved')),
        'message_preview', CASE WHEN v_tpl.id IS NULL THEN ''
          ELSE public.wa_render_template(
            v_tpl.body,
            coalesce(c->'variables', '{}'::jsonb)
            || jsonb_build_object(
                 'company', public.wa_company_name()))
          END))
        FROM jsonb_array_elements(v_cands) AS c), '[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION public.wa_preview_generate(jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.wa_preview_generate(jsonb)
  TO authenticated;

-- Generate: queue the previewed candidates as 'queued'
-- (approval still required; nothing is sent). Scheduled
-- reminders pass scheduled_for.
CREATE OR REPLACE FUNCTION public.wa_generate(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_kind text := coalesce(nullif(p->>'kind', ''), 'retailer_due');
  v_lang text := coalesce(nullif(p->>'lang', ''), 'bn');
  v_cands jsonb; c jsonb; v jsonb;
  v_counts jsonb := '{}'::jsonb; v_key text;
BEGIN
  IF NOT public.wa_can_use(auth.uid()) THEN
    RAISE EXCEPTION 'No WhatsApp centre access';
  END IF;
  v_cands := public.wa_candidates(
    auth.uid(), v_kind, v_lang,
    coalesce((p->>'limit')::integer, 100));
  FOR c IN SELECT * FROM jsonb_array_elements(v_cands)
  LOOP
    v := public.wa_enqueue_internal(auth.uid(),
      c || jsonb_build_object(
        'scheduled_for', p->>'scheduled_for'));
    v_key := v->>'status';
    v_counts := jsonb_set(v_counts, ARRAY[v_key],
      to_jsonb(coalesce((v_counts->>v_key)::integer, 0) + 1));
  END LOOP;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'whatsapp_generate',
          jsonb_build_object('kind', v_kind, 'lang', v_lang,
                             'counts', v_counts));
  RETURN jsonb_build_object('kind', v_kind, 'counts', v_counts,
    'candidates', jsonb_array_length(v_cands));
END $$;
REVOKE ALL ON FUNCTION public.wa_generate(jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.wa_generate(jsonb)
  TO authenticated;

-- ------------------------------------------------------------ centre read
CREATE OR REPLACE FUNCTION public.wa_centre(p jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_status text := nullif(p->>'status', '');
  v_kind text := nullif(p->>'kind', '');
  v_lim integer := least(greatest(
    coalesce((p->>'limit')::integer, 200), 1), 1000);
BEGIN
  IF NOT public.wa_can_use(v_uid) THEN
    RAISE EXCEPTION 'No WhatsApp centre access';
  END IF;
  RETURN jsonb_build_object(
    'settings', (SELECT jsonb_build_object(
        'api_enabled', s.whatsapp_api_enabled,
        'business_number', s.whatsapp_business_number,
        'daily_cap', s.whatsapp_daily_cap,
        'per_phone_daily_cap', s.whatsapp_per_phone_daily_cap,
        'duplicate_window_days',
          s.whatsapp_duplicate_window_days,
        'company_name', s.company_name)
      FROM public.app_settings s WHERE s.id = 1),
    -- Env var NAMES only; values live in Vercel, never here.
    'provider_env_vars', jsonb_build_array(
      'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID',
      'WHATSAPP_BUSINESS_ACCOUNT_ID',
      'WHATSAPP_GRAPH_API_VERSION'),
    'can_manage', public.wa_can_manage(v_uid),
    'is_admin', public.wa_is_admin(v_uid),
    'is_super_admin', public.has_role(v_uid, 'super_admin'),
    'templates', coalesce((
      SELECT jsonb_agg(to_jsonb(t) ORDER BY t.kind, t.lang)
        FROM public.whatsapp_templates t), '[]'::jsonb),
    'queue', coalesce((
      SELECT jsonb_agg(to_jsonb(q)
               || jsonb_build_object(
                    'can_approve',
                      public.wa_can_approve(v_uid, q.branch_id),
                    'wa_link', 'https://wa.me/'
                      || q.phone_normalized || '?text='
                      || replace(replace(replace(
                           q.message_body, '%', '%25'),
                           ' ', '%20'), E'\n', '%0A'))
               ORDER BY q.scheduled_for, q.created_at DESC)
        FROM (SELECT * FROM public.whatsapp_queue
               WHERE public.wa_row_visible(v_uid, sr_user_id,
                       branch_id, created_by, retailer_id,
                       recipient_type)
                 AND (v_status IS NULL OR status = v_status)
                 AND (v_kind IS NULL
                      OR template_kind = v_kind)
               ORDER BY scheduled_for, created_at DESC
               LIMIT v_lim) q), '[]'::jsonb),
    'summary', coalesce((
      SELECT jsonb_object_agg(status, n) FROM (
        SELECT status, count(*)::integer AS n
          FROM public.whatsapp_queue
         WHERE public.wa_row_visible(v_uid, sr_user_id,
                 branch_id, created_by, retailer_id,
                 recipient_type)
         GROUP BY status) s), '{}'::jsonb),
    'opt_outs', CASE
      WHEN public.wa_can_manage(v_uid)
           OR public.has_role(v_uid, 'branch_manager')
      THEN coalesce((
        SELECT jsonb_agg(to_jsonb(o)
                 ORDER BY o.created_at DESC)
          FROM public.whatsapp_opt_outs o), '[]'::jsonb)
      ELSE '[]'::jsonb END,
    'opt_out_count', (SELECT count(*)::integer
                        FROM public.whatsapp_opt_outs));
END $$;
REVOKE ALL ON FUNCTION public.wa_centre(jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.wa_centre(jsonb)
  TO authenticated;

-- ------------------------------------------------------------ queue actions
-- approve / reject / edit / cancel / manual_sent / requeue.
-- manual_sent needs an APPROVED row, its scheduled time
-- reached, and an explicit confirm flag from the user who
-- actually sent it in WhatsApp. There is deliberately NO
-- action here that can set api_sent.
CREATE OR REPLACE FUNCTION public.wa_queue_action(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_id uuid := nullif(p->>'id', '')::uuid;
  v_action text := coalesce(p->>'action', '');
  q public.whatsapp_queue%ROWTYPE;
BEGIN
  SELECT * INTO q FROM public.whatsapp_queue WHERE id = v_id
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Queue row not found'; END IF;
  IF NOT public.wa_row_visible(v_uid, q.sr_user_id, q.branch_id,
         q.created_by, q.retailer_id, q.recipient_type) THEN
    RAISE EXCEPTION 'You cannot act on this queue row';
  END IF;

  IF v_action = 'approve' THEN
    IF NOT public.wa_can_approve(v_uid, q.branch_id) THEN
      RAISE EXCEPTION 'Only dealer approvers or the own-branch manager can approve';
    END IF;
    IF q.status <> 'queued' THEN
      RAISE EXCEPTION 'Only a queued message can be approved';
    END IF;
    IF EXISTS (SELECT 1 FROM public.whatsapp_opt_outs o
                WHERE o.phone_normalized = q.phone_normalized) THEN
      RAISE EXCEPTION 'This number is on the WhatsApp opt-out list';
    END IF;
    UPDATE public.whatsapp_queue SET status = 'approved',
      approved_by = v_uid, approved_at = now(),
      updated_at = now() WHERE id = v_id;
  ELSIF v_action = 'reject' THEN
    IF NOT (public.wa_can_approve(v_uid, q.branch_id)
            OR q.created_by = v_uid) THEN
      RAISE EXCEPTION 'You cannot reject this message';
    END IF;
    IF q.status NOT IN ('queued', 'approved') THEN
      RAISE EXCEPTION 'Only queued/approved messages can be rejected';
    END IF;
    UPDATE public.whatsapp_queue SET status = 'rejected',
      rejected_by = v_uid, rejected_at = now(),
      reject_reason = nullif(trim(coalesce(p->>'reason', '')), ''),
      updated_at = now() WHERE id = v_id;
  ELSIF v_action = 'edit' THEN
    IF NOT (public.wa_can_approve(v_uid, q.branch_id)
            OR q.created_by = v_uid) THEN
      RAISE EXCEPTION 'You cannot edit this message';
    END IF;
    IF q.status NOT IN ('queued', 'approved', 'rejected') THEN
      RAISE EXCEPTION 'Sent messages cannot be edited';
    END IF;
    IF nullif(trim(coalesce(p->>'message_body', '')), '') IS NULL
       OR length(p->>'message_body') > 4000 THEN
      RAISE EXCEPTION 'Message text is empty or too long';
    END IF;
    -- Editing returns the row to queued: it must be
    -- re-approved before any send.
    UPDATE public.whatsapp_queue SET status = 'queued',
      message_body = p->>'message_body',
      scheduled_for = coalesce(
        nullif(p->>'scheduled_for', '')::timestamptz,
        scheduled_for),
      approved_by = NULL, approved_at = NULL,
      rejected_by = NULL, rejected_at = NULL,
      reject_reason = NULL, updated_at = now()
     WHERE id = v_id;
  ELSIF v_action = 'cancel' THEN
    IF NOT (public.wa_can_approve(v_uid, q.branch_id)
            OR q.created_by = v_uid) THEN
      RAISE EXCEPTION 'You cannot cancel this message';
    END IF;
    IF q.status NOT IN ('queued', 'approved', 'failed') THEN
      RAISE EXCEPTION 'Only queued/approved/failed messages can be cancelled';
    END IF;
    UPDATE public.whatsapp_queue SET status = 'cancelled',
      updated_at = now() WHERE id = v_id;
  ELSIF v_action = 'manual_sent' THEN
    IF NOT coalesce((p->>'confirm')::boolean, false) THEN
      RAISE EXCEPTION 'Confirm that you actually sent this message in WhatsApp';
    END IF;
    IF q.status <> 'approved' THEN
      RAISE EXCEPTION 'Only an approved message can be marked manually sent';
    END IF;
    IF q.scheduled_for > now() THEN
      RAISE EXCEPTION 'This message is scheduled for later';
    END IF;
    IF EXISTS (SELECT 1 FROM public.whatsapp_opt_outs o
                WHERE o.phone_normalized = q.phone_normalized) THEN
      RAISE EXCEPTION 'This number is on the WhatsApp opt-out list';
    END IF;
    UPDATE public.whatsapp_queue SET status = 'manual_sent',
      manual_sent_by = v_uid, manual_sent_at = now(),
      attempts = attempts + 1, updated_at = now()
     WHERE id = v_id;
  ELSIF v_action = 'requeue' THEN
    IF NOT (public.wa_can_approve(v_uid, q.branch_id)
            OR q.created_by = v_uid) THEN
      RAISE EXCEPTION 'You cannot requeue this message';
    END IF;
    IF q.status NOT IN ('failed', 'rejected', 'cancelled') THEN
      RAISE EXCEPTION 'Only failed/rejected/cancelled messages can be requeued';
    END IF;
    UPDATE public.whatsapp_queue SET status = 'queued',
      failure_reason = NULL, approved_by = NULL,
      approved_at = NULL, updated_at = now()
     WHERE id = v_id;
  ELSE
    RAISE EXCEPTION 'Unknown WhatsApp queue action';
  END IF;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (v_uid, 'whatsapp_queue_' || v_action,
          jsonb_build_object('id', v_id,
                             'kind', q.template_kind,
                             'phone', q.phone_normalized,
                             'from_status', q.status));
  RETURN jsonb_build_object('id', v_id, 'action', v_action,
    'status', (SELECT status FROM public.whatsapp_queue
                WHERE id = v_id));
END $$;
REVOKE ALL ON FUNCTION public.wa_queue_action(jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.wa_queue_action(jsonb)
  TO authenticated;

-- ------------------------------------------------------------ templates
CREATE OR REPLACE FUNCTION public.wa_upsert_template(p jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT public.wa_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only Super Admin, Dealer House Admin or Dealer Manager can edit WhatsApp templates';
  END IF;
  IF coalesce(p->>'kind', '') NOT IN
       ('retailer_due','collection_receipt','invoice',
        'customer_due','claim_policy','price_list',
        'order_delivery','warranty_status')
     OR coalesce(p->>'lang', '') NOT IN ('bn', 'en')
     OR nullif(trim(coalesce(p->>'body', '')), '') IS NULL
     OR length(p->>'body') > 4000 THEN
    RAISE EXCEPTION 'Invalid WhatsApp template';
  END IF;
  INSERT INTO public.whatsapp_templates
    (kind, lang, title, body, meta_template_name, active,
     created_by, updated_by)
  VALUES (p->>'kind', p->>'lang',
    coalesce(nullif(trim(p->>'title'), ''), p->>'kind'),
    p->>'body',
    nullif(trim(coalesce(p->>'meta_template_name', '')), ''),
    coalesce((p->>'active')::boolean, true),
    auth.uid(), auth.uid())
  ON CONFLICT (kind, lang) DO UPDATE SET
    title = EXCLUDED.title, body = EXCLUDED.body,
    meta_template_name = EXCLUDED.meta_template_name,
    active = EXCLUDED.active, updated_by = auth.uid(),
    updated_at = now()
  RETURNING id INTO v_id;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'whatsapp_template_upsert',
          jsonb_build_object('id', v_id, 'kind', p->>'kind',
                             'lang', p->>'lang'));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.wa_upsert_template(jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.wa_upsert_template(jsonb)
  TO authenticated;

-- ------------------------------------------------------------ opt-outs
CREATE OR REPLACE FUNCTION public.wa_set_opt_out(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_phone text := public.wa_normalize_bd_phone(p->>'phone');
  v_opt_out boolean := coalesce((p->>'opt_out')::boolean, true);
BEGIN
  IF NOT public.wa_can_use(auth.uid()) THEN
    RAISE EXCEPTION 'No WhatsApp centre access';
  END IF;
  IF v_phone IS NULL THEN
    RAISE EXCEPTION 'Invalid Bangladesh mobile number (use 01… or +8801…)';
  END IF;
  IF v_opt_out THEN
    INSERT INTO public.whatsapp_opt_outs
      (phone_normalized, recipient_name, reason, created_by)
    VALUES (v_phone,
      nullif(trim(coalesce(p->>'recipient_name', '')), ''),
      nullif(trim(coalesce(p->>'reason', '')), ''), auth.uid())
    ON CONFLICT (phone_normalized) DO UPDATE SET
      recipient_name = EXCLUDED.recipient_name,
      reason = EXCLUDED.reason;
    -- Open rows for this number can no longer be sent.
    UPDATE public.whatsapp_queue SET status = 'cancelled',
      failure_reason = 'Recipient opted out',
      updated_at = now()
     WHERE phone_normalized = v_phone
       AND status IN ('queued', 'approved');
  ELSE
    IF NOT public.wa_can_manage(auth.uid()) THEN
      RAISE EXCEPTION 'Only dealer approvers can remove an opt-out';
    END IF;
    DELETE FROM public.whatsapp_opt_outs
     WHERE phone_normalized = v_phone;
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(),
          CASE WHEN v_opt_out THEN 'whatsapp_opt_out_add'
               ELSE 'whatsapp_opt_out_remove' END,
          jsonb_build_object('phone', v_phone));
  RETURN jsonb_build_object('phone', v_phone,
                            'opt_out', v_opt_out);
END $$;
REVOKE ALL ON FUNCTION public.wa_set_opt_out(jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.wa_set_opt_out(jsonb)
  TO authenticated;

-- ------------------------------------------------------------ settings
-- Super Admin only. Enabling the API switch alone sends
-- nothing: the server route also needs the Vercel env vars.
-- No credential is accepted or stored here, ever.
CREATE OR REPLACE FUNCTION public.wa_set_settings(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_enabled boolean :=
    coalesce((p->>'api_enabled')::boolean, false);
  v_was boolean;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can change WhatsApp settings';
  END IF;
  IF p ? 'access_token' OR p ? 'token'
     OR p ? 'phone_number_id' OR p ? 'secret' THEN
    RAISE EXCEPTION 'Credentials are never stored here; set them in Vercel environment variables';
  END IF;
  SELECT whatsapp_api_enabled INTO v_was
    FROM public.app_settings WHERE id = 1;
  IF v_enabled AND NOT coalesce(v_was, false)
     AND NOT coalesce((p->>'confirm')::boolean, false) THEN
    RAISE EXCEPTION 'Enabling the WhatsApp API needs explicit confirmation';
  END IF;
  UPDATE public.app_settings SET
    whatsapp_api_enabled = v_enabled,
    whatsapp_business_number =
      nullif(trim(coalesce(p->>'business_number', '')), ''),
    whatsapp_daily_cap = least(greatest(coalesce(
      (p->>'daily_cap')::integer, whatsapp_daily_cap), 1), 10000),
    whatsapp_per_phone_daily_cap = least(greatest(coalesce(
      (p->>'per_phone_daily_cap')::integer,
      whatsapp_per_phone_daily_cap), 1), 50),
    whatsapp_duplicate_window_days = least(greatest(coalesce(
      (p->>'duplicate_window_days')::integer,
      whatsapp_duplicate_window_days), 0), 90),
    updated_at = now()
   WHERE id = 1;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'whatsapp_settings',
          jsonb_build_object('api_enabled', v_enabled,
                             'was_enabled',
                               coalesce(v_was, false)));
  RETURN jsonb_build_object('api_enabled', v_enabled);
END $$;
REVOKE ALL ON FUNCTION public.wa_set_settings(jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.wa_set_settings(jsonb)
  TO authenticated;

-- ------------------------------------------------------------ API result
-- Service-role ONLY (the /api/whatsapp-send server route).
-- api_sent requires a real provider message id from Meta's
-- response; a failure records 'failed' with the reason.
-- The browser can never call this.
CREATE OR REPLACE FUNCTION public.wa_record_api_result(
  _id uuid, _actor uuid, _success boolean,
  _provider_message_id text, _error text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE q public.whatsapp_queue%ROWTYPE;
BEGIN
  SELECT * INTO q FROM public.whatsapp_queue WHERE id = _id
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Queue row not found'; END IF;
  IF q.status <> 'approved' THEN
    RAISE EXCEPTION 'Only an approved message can be API-sent';
  END IF;
  IF _success THEN
    IF nullif(trim(coalesce(_provider_message_id, '')), '')
         IS NULL THEN
      RAISE EXCEPTION 'Provider message id is required; refusing to mark sent without a provider response';
    END IF;
    UPDATE public.whatsapp_queue SET status = 'api_sent',
      provider_message_id = trim(_provider_message_id),
      provider_status = 'accepted', failure_reason = NULL,
      attempts = attempts + 1, updated_at = now()
     WHERE id = _id;
  ELSE
    UPDATE public.whatsapp_queue SET status = 'failed',
      provider_status = 'error',
      failure_reason = left(coalesce(_error, 'Provider error'),
                            1000),
      attempts = attempts + 1, updated_at = now()
     WHERE id = _id;
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (_actor,
          CASE WHEN _success THEN 'whatsapp_api_sent'
               ELSE 'whatsapp_api_failed' END,
          jsonb_build_object('id', _id,
            'provider_message_id', _provider_message_id,
            'error', left(coalesce(_error, ''), 500)));
  RETURN jsonb_build_object('id', _id,
    'status', CASE WHEN _success THEN 'api_sent'
                   ELSE 'failed' END);
END $$;
REVOKE ALL ON FUNCTION public.wa_record_api_result(
  uuid, uuid, boolean, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wa_record_api_result(
  uuid, uuid, boolean, text, text) TO service_role;

-- ------------------------------------------------- backup + reset
-- backup_v2_tables is 0121 verbatim plus the three
-- WhatsApp tables (121 -> 124). reset_admin_data_v2 is
-- 0121 verbatim plus: whatsapp_queue/whatsapp_opt_outs
-- clear in every scope, whatsapp_templates clear in
-- master/factory (template config survives operational
-- reset), factory restores the WhatsApp API switch OFF.
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'customer_due_obligations', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'sr_routes', 'sr_route_stops', 'sr_workdays', 'sr_visits', 'sr_location_points', 'sr_field_targets', 'bank_statement_accounts', 'bank_statement_imports', 'bank_statement_lines', 'bank_recon_matches', 'vat_rates', 'vat_entries', 'vat_notes', 'whatsapp_templates', 'whatsapp_opt_outs', 'whatsapp_queue', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'chat_conversation_members', 'chat_call_signals'] $$;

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
    WHEN 'operational' THEN ARRAY['whatsapp_queue','whatsapp_opt_outs','vat_entries','vat_notes','bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash']
    WHEN 'master' THEN ARRAY['whatsapp_queue','whatsapp_opt_outs','whatsapp_templates','vat_entries','vat_notes','vat_rates','bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['whatsapp_queue','whatsapp_opt_outs','whatsapp_templates','vat_entries','vat_notes','vat_rates','bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'chat_conversation_members', 'chat_call_signals']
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
  SELECT count(*) INTO v_count
    FROM unnest(public.backup_v2_tables()) AS t;
  IF v_count <> 124 THEN
    RAISE EXCEPTION '0122 NOT APPLIED: backup tables % <> 124',
      v_count;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'app_settings'
        AND column_name = 'whatsapp_api_enabled'
        AND column_default LIKE '%false%') THEN
    RAISE EXCEPTION '0122 NOT APPLIED: whatsapp_api_enabled must default false';
  END IF;
  IF (SELECT count(*) FROM public.whatsapp_templates) < 16 THEN
    RAISE EXCEPTION '0122 NOT APPLIED: templates not seeded';
  END IF;
  IF public.wa_normalize_bd_phone('01712345678')
       <> '8801712345678'
     OR public.wa_normalize_bd_phone('+880 1712-345678')
       <> '8801712345678'
     OR public.wa_normalize_bd_phone('12345') IS NOT NULL THEN
    RAISE EXCEPTION '0122 NOT APPLIED: BD phone normalisation wrong';
  END IF;
  IF has_function_privilege('anon',
       'public.wa_centre(jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.wa_record_api_result(uuid,uuid,boolean,text,text)',
       'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.wa_enqueue_internal(uuid,jsonb)', 'EXECUTE')
     OR has_table_privilege('authenticated',
       'public.whatsapp_queue', 'INSERT')
     OR has_table_privilege('authenticated',
       'public.whatsapp_templates', 'UPDATE') THEN
    RAISE EXCEPTION '0122 NOT APPLIED: privileges wrong';
  END IF;
END $$;
