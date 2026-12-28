-- 0121 — VAT / Mushak module (ADDITIVE ONLY, DEFAULT OFF).
-- Package 6 of the Dealer House sequence.
--
-- Owner decision (2026-12-28): build the module but DO NOT
-- enable it. VAT registration (BIN) and the applicable rates
-- are unconfirmed, so this migration only prepares the
-- machinery:
--
-- * app_settings.vat_enabled defaults FALSE and nothing in
--   this migration turns it on. While OFF: no VAT entry can
--   be generated, no credit/debit note can be created, no
--   VAT journal can be posted, and NO existing flow changes
--   — create_sale / POS / installment / retailer credit /
--   accessory sale / purchase RPCs are not touched, invoice
--   totals are byte-for-byte what they were, and Accounts /
--   Daily Cash are untouched. The module is a separate
--   ledger that READS sales/purchases after the fact; it
--   never writes back into them, even when ON.
-- * Enabling is Super Admin only, requires an explicit
--   confirmation flag, a BIN (9-13 digits) and at least one
--   active rate row, and is audit-logged. The settings page
--   shows a plain Bangla warning before enabling.
-- * Rates are configurable per product category (phone /
--   accessory / all) and optionally per brand, with an
--   effective-from date and treatment standard / reduced /
--   zero-rated / exempt. No rate is seeded: the owner must
--   confirm the real rates (standard rate in Bangladesh is
--   commonly 15%, but nothing here assumes it).
-- * Price mode: 'inclusive' (existing prices already contain
--   VAT: taxable = gross*100/(100+rate)) or 'exclusive'
--   (VAT added on top in the VAT ledger only — collected
--   invoice totals still do not change; the owner must
--   decide pricing before choosing exclusive).
-- * When ON, vat_generate(from,to) builds output VAT
--   entries from completed sales (cash/POS, installment,
--   retailer credit — one Mushak 6.3-style number per sale)
--   and accessory sales, and input VAT entries from
--   purchases (Mushak 6.1-style). Generation is idempotent
--   per source line. Registers 6.1/6.2, the 6.3 tax
--   invoice print, credit/debit notes (6.7/6.8-style
--   adjustments) and the monthly return summary
--   (output - input = payable / refund-carried, Mushak
--   9.1-style helper) all read these entries.
-- * VAT accounting ledger: vat_post_accounting(from,to)
--   posts ONE balanced summary journal per period (only
--   when ON, only when a manager clicks it): output VAT
--   Dr Sales revenue / Cr VAT payable (2310), input VAT
--   Dr VAT input credit (1250) / Cr Inventory (inclusive)
--   or Supplier payable (exclusive). Chart accounts 1250 /
--   2310 are created only by that first posting.
-- * Permissions: super_admin / dealer_admin / accountant
--   manage (rates, generate, notes, posting); enabling /
--   disabling and BIN settings are Super Admin only;
--   dealer_manager is read-only; every other role gets
--   nothing (no menu, no RPC, no RLS read).
-- * Helper, not legal filing: no NBR / vat.gov.bd
--   integration, no credentials, no submission. Forms are
--   labelled "-style" registers/invoice for the owner's
--   accountant to file from.
-- * Backup grows 118 -> 121 tables (vat_rates, vat_entries,
--   vat_notes); schema version 121. Factory reset clears
--   them and restores VAT to OFF with no BIN.

-- ------------------------------------------------------------ settings
ALTER TABLE public.app_settings
  ADD COLUMN IF NOT EXISTS vat_enabled
    boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS vat_bin text,
  ADD COLUMN IF NOT EXISTS vat_registered_name text,
  ADD COLUMN IF NOT EXISTS vat_registered_address text,
  ADD COLUMN IF NOT EXISTS vat_price_mode text
    NOT NULL DEFAULT 'inclusive',
  ADD COLUMN IF NOT EXISTS vat_enabled_at timestamptz,
  ADD COLUMN IF NOT EXISTS vat_enabled_by uuid;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
      WHERE conname = 'app_settings_vat_price_mode_check') THEN
    ALTER TABLE public.app_settings
      ADD CONSTRAINT app_settings_vat_price_mode_check
      CHECK (vat_price_mode IN ('inclusive','exclusive'));
  END IF;
END $$;

-- ------------------------------------------------------------ tables
CREATE TABLE IF NOT EXISTS public.vat_rates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category text NOT NULL DEFAULT 'all'
    CHECK (category IN ('phone','accessory','all')),
  brand text,
  rate_pct numeric(6,3) NOT NULL DEFAULT 0
    CHECK (rate_pct >= 0 AND rate_pct <= 100),
  treatment text NOT NULL DEFAULT 'standard'
    CHECK (treatment IN ('standard','reduced','zero','exempt')),
  effective_from date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  active boolean NOT NULL DEFAULT true,
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (treatment NOT IN ('zero','exempt') OR rate_pct = 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_vat_rates_scope
  ON public.vat_rates (category, coalesce(lower(brand), ''),
                       effective_from);

CREATE TABLE IF NOT EXISTS public.vat_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_date date NOT NULL,
  direction text NOT NULL CHECK (direction IN ('output','input')),
  source_type text NOT NULL CHECK (source_type IN
    ('sale','accessory_sale','purchase','credit_note','debit_note')),
  source_kind text,
  source_id uuid,
  source_line_id uuid,
  branch_id uuid REFERENCES public.branches(id) ON DELETE SET NULL,
  mushak_no text,
  invoice_no text,
  party_name text,
  party_bin text,
  party_address text,
  description text,
  brand text,
  category text,
  qty numeric(12,2) NOT NULL DEFAULT 1,
  taxable_value numeric(14,2) NOT NULL DEFAULT 0,
  rate_pct numeric(6,3) NOT NULL DEFAULT 0,
  treatment text NOT NULL DEFAULT 'standard'
    CHECK (treatment IN ('standard','reduced','zero','exempt')),
  vat_amount numeric(14,2) NOT NULL DEFAULT 0,
  total_value numeric(14,2) NOT NULL DEFAULT 0,
  price_mode text NOT NULL DEFAULT 'inclusive'
    CHECK (price_mode IN ('inclusive','exclusive')),
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_vat_entries_source_line
  ON public.vat_entries (source_type, source_line_id)
  WHERE source_line_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_vat_entries_date
  ON public.vat_entries (entry_date, direction);
CREATE INDEX IF NOT EXISTS idx_vat_entries_branch
  ON public.vat_entries (branch_id, entry_date);
CREATE INDEX IF NOT EXISTS idx_vat_entries_mushak
  ON public.vat_entries (mushak_no) WHERE mushak_no IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.vat_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  note_type text NOT NULL CHECK (note_type IN ('credit','debit')),
  note_no text NOT NULL UNIQUE,
  note_date date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  original_entry_id uuid REFERENCES public.vat_entries(id)
    ON DELETE SET NULL,
  reason text NOT NULL,
  taxable_value numeric(14,2) NOT NULL CHECK (taxable_value > 0),
  rate_pct numeric(6,3) NOT NULL DEFAULT 0,
  vat_amount numeric(14,2) NOT NULL DEFAULT 0,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE SEQUENCE IF NOT EXISTS public.vat_mushak_seq;
CREATE SEQUENCE IF NOT EXISTS public.vat_note_seq;

-- ------------------------------------------------------------ helpers
CREATE OR REPLACE FUNCTION public.vat_can_manage(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND (
    public.has_role(_uid, 'super_admin') OR
    public.has_role(_uid, 'dealer_admin') OR
    public.has_role(_uid, 'accountant'))
$$;
REVOKE ALL ON FUNCTION public.vat_can_manage(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.vat_can_view(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT public.vat_can_manage(_uid) OR
    (_uid IS NOT NULL AND public.has_role(_uid, 'dealer_manager'))
$$;
REVOKE ALL ON FUNCTION public.vat_can_view(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.vat_is_enabled()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT coalesce(
    (SELECT s.vat_enabled FROM public.app_settings s
      WHERE s.id = 1), false)
$$;
REVOKE ALL ON FUNCTION public.vat_is_enabled()
  FROM PUBLIC, anon, authenticated;

-- Most specific active rate for a line: brand+category beats
-- brand-only / category-only beats all; newest effective
-- date wins inside the same specificity.
CREATE OR REPLACE FUNCTION public.vat_rate_for(
  _category text, _brand text, _on date)
RETURNS public.vat_rates LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT r.* FROM public.vat_rates r
   WHERE r.active AND r.effective_from <= _on
     AND (r.category = 'all' OR r.category = _category)
     AND (r.brand IS NULL
          OR lower(r.brand) = lower(coalesce(_brand, '')))
   ORDER BY (r.brand IS NOT NULL) DESC,
            (r.category <> 'all') DESC,
            r.effective_from DESC
   LIMIT 1
$$;
REVOKE ALL ON FUNCTION public.vat_rate_for(text, text, date)
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------ RLS
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['vat_rates','vat_entries','vat_notes']
  LOOP
    EXECUTE format(
      'ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I',
                   'vat view ' || t, t);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated '
      'USING (public.vat_can_view(auth.uid()))',
      'vat view ' || t, t);
    EXECUTE format(
      'REVOKE INSERT, UPDATE, DELETE ON public.%I FROM authenticated', t);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', t);
    EXECUTE format('GRANT ALL ON public.%I TO service_role', t);
  END LOOP;
END $$;

-- ------------------------------------------------------------ settings RPC
-- Super Admin only. Enabling needs _confirm plus a BIN and
-- at least one active rate; disabling never deletes entries.
CREATE OR REPLACE FUNCTION public.vat_set_settings(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_enabled boolean := coalesce((p->>'enabled')::boolean, false);
  v_bin text := nullif(regexp_replace(
    coalesce(p->>'bin', ''), '\D', '', 'g'), '');
  v_mode text := coalesce(nullif(p->>'price_mode', ''), 'inclusive');
  v_was boolean;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can change VAT settings';
  END IF;
  IF v_mode NOT IN ('inclusive','exclusive') THEN
    RAISE EXCEPTION 'Price mode must be inclusive or exclusive';
  END IF;
  SELECT vat_enabled INTO v_was FROM public.app_settings WHERE id = 1;
  IF v_enabled AND NOT coalesce(v_was, false) THEN
    IF NOT coalesce((p->>'confirm')::boolean, false) THEN
      RAISE EXCEPTION 'VAT enabling needs explicit confirmation';
    END IF;
    IF v_bin IS NULL OR length(v_bin) NOT BETWEEN 9 AND 13 THEN
      RAISE EXCEPTION 'A valid BIN (9-13 digits) is required before enabling VAT';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.vat_rates WHERE active) THEN
      RAISE EXCEPTION 'Add at least one active VAT rate before enabling VAT';
    END IF;
  END IF;
  IF v_enabled AND (v_bin IS NULL
      OR length(v_bin) NOT BETWEEN 9 AND 13) THEN
    RAISE EXCEPTION 'A valid BIN (9-13 digits) is required while VAT is on';
  END IF;
  UPDATE public.app_settings SET
    vat_enabled = v_enabled,
    vat_bin = v_bin,
    vat_registered_name = nullif(trim(coalesce(p->>'registered_name','')), ''),
    vat_registered_address = nullif(trim(coalesce(p->>'registered_address','')), ''),
    vat_price_mode = v_mode,
    vat_enabled_at = CASE WHEN v_enabled AND NOT coalesce(v_was,false)
                          THEN now() ELSE vat_enabled_at END,
    vat_enabled_by = CASE WHEN v_enabled AND NOT coalesce(v_was,false)
                          THEN auth.uid() ELSE vat_enabled_by END,
    updated_at = now()
   WHERE id = 1;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'vat_settings',
          jsonb_build_object('enabled', v_enabled,
                             'was_enabled', coalesce(v_was,false),
                             'price_mode', v_mode,
                             'bin_set', v_bin IS NOT NULL));
  RETURN jsonb_build_object('enabled', v_enabled,
                            'price_mode', v_mode,
                            'bin', v_bin);
END $$;
REVOKE ALL ON FUNCTION public.vat_set_settings(jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.vat_set_settings(jsonb)
  TO authenticated;

-- ------------------------------------------------------------ rates RPC
-- Managers may prepare rates while VAT is still OFF; rates
-- alone create no entries and change no invoice.
CREATE OR REPLACE FUNCTION public.vat_upsert_rate(p jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_id uuid := nullif(p->>'id','')::uuid;
  v_category text := coalesce(nullif(p->>'category',''), 'all');
  v_brand text := nullif(trim(coalesce(p->>'brand','')), '');
  v_rate numeric := coalesce((p->>'rate_pct')::numeric, 0);
  v_treatment text := coalesce(nullif(p->>'treatment',''), 'standard');
  v_from date := coalesce(nullif(p->>'effective_from','')::date,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
BEGIN
  IF NOT public.vat_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only Super Admin, Dealer House Admin or Accountant can manage VAT rates';
  END IF;
  IF v_category NOT IN ('phone','accessory','all') THEN
    RAISE EXCEPTION 'Category must be phone, accessory or all';
  END IF;
  IF v_treatment NOT IN ('standard','reduced','zero','exempt') THEN
    RAISE EXCEPTION 'Invalid VAT treatment';
  END IF;
  IF v_rate < 0 OR v_rate > 100 THEN
    RAISE EXCEPTION 'VAT rate must be between 0 and 100';
  END IF;
  IF v_treatment IN ('zero','exempt') THEN v_rate := 0; END IF;
  IF v_id IS NULL THEN
    INSERT INTO public.vat_rates
      (category, brand, rate_pct, treatment, effective_from,
       active, note, created_by)
    VALUES (v_category, v_brand, v_rate, v_treatment, v_from,
            coalesce((p->>'active')::boolean, true),
            nullif(trim(coalesce(p->>'note','')), ''), auth.uid())
    ON CONFLICT (category, coalesce(lower(brand), ''), effective_from)
    DO UPDATE SET rate_pct = EXCLUDED.rate_pct,
                  treatment = EXCLUDED.treatment,
                  active = EXCLUDED.active,
                  note = EXCLUDED.note, updated_at = now()
    RETURNING id INTO v_id;
  ELSE
    UPDATE public.vat_rates SET
      category = v_category, brand = v_brand,
      rate_pct = v_rate, treatment = v_treatment,
      effective_from = v_from,
      active = coalesce((p->>'active')::boolean, true),
      note = nullif(trim(coalesce(p->>'note','')), ''),
      updated_at = now()
     WHERE id = v_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'VAT rate not found'; END IF;
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'vat_rate_upsert',
          jsonb_build_object('id', v_id, 'category', v_category,
                             'brand', v_brand, 'rate_pct', v_rate,
                             'treatment', v_treatment));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.vat_upsert_rate(jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.vat_upsert_rate(jsonb)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.vat_delete_rate(_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF NOT public.vat_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only Super Admin, Dealer House Admin or Accountant can manage VAT rates';
  END IF;
  DELETE FROM public.vat_rates WHERE id = _id;
  IF NOT FOUND THEN RAISE EXCEPTION 'VAT rate not found'; END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'vat_rate_delete',
          jsonb_build_object('id', _id));
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.vat_delete_rate(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.vat_delete_rate(uuid)
  TO authenticated;

-- ------------------------------------------------------------ generate
-- Builds VAT entries from existing sales / accessory sales /
-- purchases. Blocked while OFF. Idempotent per source line.
-- Never writes to sales, purchases or transactions.
CREATE OR REPLACE FUNCTION public.vat_generate(
  _from date, _to date)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_mode text;
  v_created int := 0;
  v_skipped int := 0;
  v_unrated int := 0;
  v_n int;
  s record;
  l record;
  v_rate public.vat_rates;
  v_gross numeric;
  v_taxable numeric;
  v_vat numeric;
  v_mushak text;
BEGIN
  IF NOT public.vat_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only Super Admin, Dealer House Admin or Accountant can generate VAT entries';
  END IF;
  IF NOT public.vat_is_enabled() THEN
    RAISE EXCEPTION 'VAT is OFF. Super Admin must enable it with BIN and confirmed rates first';
  END IF;
  IF _from IS NULL OR _to IS NULL OR _to < _from THEN
    RAISE EXCEPTION 'Invalid date range';
  END IF;
  SELECT vat_price_mode INTO v_mode
    FROM public.app_settings WHERE id = 1;

  -- Output: completed sales (cash/POS, installment, retailer
  -- credit). Discount is spread over lines by total/subtotal.
  FOR s IN
    SELECT sa.*, b.name AS branch_name,
           coalesce(r.shop_name, cu.name, 'Walk-in customer')
             AS party_name,
           coalesce(r.address, cu.address) AS party_address,
           (sa.created_at AT TIME ZONE 'Asia/Dhaka')::date AS sale_date
      FROM public.sales sa
      LEFT JOIN public.branches b ON b.id = sa.branch_id
      LEFT JOIN public.retailers r ON r.id = sa.retailer_id
      LEFT JOIN public.customers cu ON cu.id = sa.customer_id
     WHERE sa.status <> 'returned'
       AND (sa.created_at AT TIME ZONE 'Asia/Dhaka')::date
           BETWEEN _from AND _to
     ORDER BY sa.created_at
  LOOP
    v_mushak := NULL;
    FOR l IN
      SELECT si.id AS line_id, si.price, ii.imei,
             pr.brand, pr.model, pr.variant, pr.kind
        FROM public.sale_items si
        JOIN public.inventory_items ii ON ii.id = si.item_id
        JOIN public.products pr ON pr.id = ii.product_id
       WHERE si.sale_id = s.id
    LOOP
      IF EXISTS (SELECT 1 FROM public.vat_entries e
                  WHERE e.source_type = 'sale'
                    AND e.source_line_id = l.line_id) THEN
        v_skipped := v_skipped + 1;
        CONTINUE;
      END IF;
      v_rate := public.vat_rate_for(l.kind, l.brand, s.sale_date);
      IF v_rate.id IS NULL THEN
        v_unrated := v_unrated + 1;
        CONTINUE;
      END IF;
      v_gross := round(l.price * CASE WHEN s.subtotal > 0
                       THEN s.total / s.subtotal ELSE 1 END, 2);
      IF v_rate.treatment IN ('zero','exempt') THEN
        v_taxable := v_gross; v_vat := 0;
      ELSIF v_mode = 'inclusive' THEN
        v_taxable := round(v_gross * 100 / (100 + v_rate.rate_pct), 2);
        v_vat := round(v_gross - v_taxable, 2);
      ELSE
        v_taxable := v_gross;
        v_vat := round(v_gross * v_rate.rate_pct / 100, 2);
      END IF;
      IF v_mushak IS NULL THEN
        v_mushak := 'M63-' || to_char(s.sale_date, 'YYYYMM')
          || '-' || lpad(nextval('public.vat_mushak_seq')::text, 6, '0');
      END IF;
      INSERT INTO public.vat_entries
        (entry_date, direction, source_type, source_kind,
         source_id, source_line_id, branch_id, mushak_no,
         invoice_no, party_name, party_address, description,
         brand, category, qty, taxable_value, rate_pct,
         treatment, vat_amount, total_value, price_mode,
         created_by)
      VALUES
        (s.sale_date, 'output', 'sale', s.sale_type,
         s.id, l.line_id, s.branch_id, v_mushak,
         s.invoice_no, s.party_name, s.party_address,
         trim(l.brand || ' ' || l.model || ' '
              || coalesce(l.variant, '') || ' · IMEI ' || l.imei),
         l.brand, l.kind, 1, v_taxable, v_rate.rate_pct,
         v_rate.treatment, v_vat, v_taxable + v_vat, v_mode,
         auth.uid())
      ON CONFLICT (source_type, source_line_id)
        WHERE source_line_id IS NOT NULL DO NOTHING;
      GET DIAGNOSTICS v_n = ROW_COUNT;
      v_created := v_created + v_n;
      IF v_n = 0 THEN v_skipped := v_skipped + 1; END IF;
    END LOOP;
  END LOOP;

  -- Output: accessory sales (quantity stock movements).
  FOR l IN
    SELECT am.id AS line_id, am.branch_id, am.moved_on,
           abs(am.qty_delta) AS qty, am.sale_price,
           pr.brand, pr.model, pr.variant, pr.kind
      FROM public.accessory_movements am
      JOIN public.products pr ON pr.id = am.product_id
     WHERE am.movement_type = 'sale'
       AND am.reversed_at IS NULL
       AND am.moved_on BETWEEN _from AND _to
     ORDER BY am.created_at
  LOOP
    IF EXISTS (SELECT 1 FROM public.vat_entries e
                WHERE e.source_type = 'accessory_sale'
                  AND e.source_line_id = l.line_id) THEN
      v_skipped := v_skipped + 1;
      CONTINUE;
    END IF;
    v_rate := public.vat_rate_for(l.kind, l.brand, l.moved_on);
    IF v_rate.id IS NULL THEN
      v_unrated := v_unrated + 1;
      CONTINUE;
    END IF;
    v_gross := round(coalesce(l.sale_price, 0) * l.qty, 2);
    IF v_rate.treatment IN ('zero','exempt') THEN
      v_taxable := v_gross; v_vat := 0;
    ELSIF v_mode = 'inclusive' THEN
      v_taxable := round(v_gross * 100 / (100 + v_rate.rate_pct), 2);
      v_vat := round(v_gross - v_taxable, 2);
    ELSE
      v_taxable := v_gross;
      v_vat := round(v_gross * v_rate.rate_pct / 100, 2);
    END IF;
    v_mushak := 'M63-' || to_char(l.moved_on, 'YYYYMM')
      || '-' || lpad(nextval('public.vat_mushak_seq')::text, 6, '0');
    INSERT INTO public.vat_entries
      (entry_date, direction, source_type, source_kind,
       source_id, source_line_id, branch_id, mushak_no,
       party_name, description, brand, category, qty,
       taxable_value, rate_pct, treatment, vat_amount,
       total_value, price_mode, created_by)
    VALUES
      (l.moved_on, 'output', 'accessory_sale', 'accessory',
       l.line_id, l.line_id, l.branch_id, v_mushak,
       'Accessory customer',
       trim(l.brand || ' ' || l.model || ' '
            || coalesce(l.variant, '')),
       l.brand, l.kind, l.qty, v_taxable, v_rate.rate_pct,
       v_rate.treatment, v_vat, v_taxable + v_vat, v_mode,
       auth.uid())
    ON CONFLICT (source_type, source_line_id)
      WHERE source_line_id IS NOT NULL DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_created := v_created + v_n;
    IF v_n = 0 THEN v_skipped := v_skipped + 1; END IF;
  END LOOP;

  -- Input: purchases (non-returned items).
  FOR l IN
    SELECT pi.id AS line_id, pi.cost, pu.id AS purchase_id,
           pu.branch_id, pu.supplier_invoice,
           (pu.created_at AT TIME ZONE 'Asia/Dhaka')::date
             AS purchase_date,
           su.name AS party_name, su.address AS party_address,
           ii.imei, pr.brand, pr.model, pr.variant, pr.kind
      FROM public.purchase_items pi
      JOIN public.purchases pu ON pu.id = pi.purchase_id
      JOIN public.suppliers su ON su.id = pu.supplier_id
      JOIN public.inventory_items ii ON ii.id = pi.item_id
      JOIN public.products pr ON pr.id = ii.product_id
     WHERE NOT pi.returned
       AND (pu.created_at AT TIME ZONE 'Asia/Dhaka')::date
           BETWEEN _from AND _to
     ORDER BY pu.created_at
  LOOP
    IF EXISTS (SELECT 1 FROM public.vat_entries e
                WHERE e.source_type = 'purchase'
                  AND e.source_line_id = l.line_id) THEN
      v_skipped := v_skipped + 1;
      CONTINUE;
    END IF;
    v_rate := public.vat_rate_for(l.kind, l.brand, l.purchase_date);
    IF v_rate.id IS NULL THEN
      v_unrated := v_unrated + 1;
      CONTINUE;
    END IF;
    v_gross := round(l.cost, 2);
    IF v_rate.treatment IN ('zero','exempt') THEN
      v_taxable := v_gross; v_vat := 0;
    ELSIF v_mode = 'inclusive' THEN
      v_taxable := round(v_gross * 100 / (100 + v_rate.rate_pct), 2);
      v_vat := round(v_gross - v_taxable, 2);
    ELSE
      v_taxable := v_gross;
      v_vat := round(v_gross * v_rate.rate_pct / 100, 2);
    END IF;
    INSERT INTO public.vat_entries
      (entry_date, direction, source_type, source_kind,
       source_id, source_line_id, branch_id, invoice_no,
       party_name, party_address, description, brand,
       category, qty, taxable_value, rate_pct, treatment,
       vat_amount, total_value, price_mode, created_by)
    VALUES
      (l.purchase_date, 'input', 'purchase', 'purchase',
       l.purchase_id, l.line_id, l.branch_id,
       l.supplier_invoice, l.party_name, l.party_address,
       trim(l.brand || ' ' || l.model || ' '
            || coalesce(l.variant, '') || ' · IMEI ' || l.imei),
       l.brand, l.kind, 1, v_taxable, v_rate.rate_pct,
       v_rate.treatment, v_vat, v_taxable + v_vat, v_mode,
       auth.uid())
    ON CONFLICT (source_type, source_line_id)
      WHERE source_line_id IS NOT NULL DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_created := v_created + v_n;
    IF v_n = 0 THEN v_skipped := v_skipped + 1; END IF;
  END LOOP;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'vat_generate',
          jsonb_build_object('from', _from, 'to', _to,
                             'created', v_created,
                             'skipped', v_skipped,
                             'unrated', v_unrated));
  RETURN jsonb_build_object('created', v_created,
                            'skipped', v_skipped,
                            'unrated', v_unrated,
                            'price_mode', v_mode);
END $$;
REVOKE ALL ON FUNCTION public.vat_generate(date, date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.vat_generate(date, date)
  TO authenticated;

-- ------------------------------------------------------------ notes
-- Credit note (6.7-style) reduces the original direction;
-- debit note (6.8-style) increases it. Signed entry rows.
CREATE OR REPLACE FUNCTION public.vat_create_note(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_orig public.vat_entries;
  v_type text := nullif(p->>'note_type','');
  v_taxable numeric := coalesce((p->>'taxable_value')::numeric, 0);
  v_reason text := nullif(trim(coalesce(p->>'reason','')), '');
  v_date date := coalesce(nullif(p->>'note_date','')::date,
    (now() AT TIME ZONE 'Asia/Dhaka')::date);
  v_vat numeric;
  v_sign int;
  v_note_no text;
  v_note_id uuid;
  v_credited numeric;
BEGIN
  IF NOT public.vat_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only Super Admin, Dealer House Admin or Accountant can create VAT notes';
  END IF;
  IF NOT public.vat_is_enabled() THEN
    RAISE EXCEPTION 'VAT is OFF. Notes can only be created while VAT is on';
  END IF;
  IF v_type NOT IN ('credit','debit') THEN
    RAISE EXCEPTION 'Note type must be credit or debit';
  END IF;
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'A reason is required for a VAT note';
  END IF;
  IF v_taxable <= 0 THEN
    RAISE EXCEPTION 'Note taxable value must be greater than zero';
  END IF;
  SELECT * INTO v_orig FROM public.vat_entries
   WHERE id = nullif(p->>'original_entry_id','')::uuid;
  IF v_orig.id IS NULL THEN
    RAISE EXCEPTION 'Original VAT entry not found';
  END IF;
  IF v_orig.source_type IN ('credit_note','debit_note') THEN
    RAISE EXCEPTION 'A note cannot be made against another note';
  END IF;
  IF v_type = 'credit' THEN
    SELECT coalesce(sum(-e.taxable_value), 0) INTO v_credited
      FROM public.vat_entries e
      JOIN public.vat_notes n ON n.id = e.source_line_id
     WHERE e.source_type = 'credit_note'
       AND n.original_entry_id = v_orig.id;
    IF v_credited + v_taxable > v_orig.taxable_value + 0.005 THEN
      RAISE EXCEPTION 'Credit note exceeds the original taxable value';
    END IF;
  END IF;
  v_vat := CASE WHEN v_orig.treatment IN ('zero','exempt')
                THEN 0
                ELSE round(v_taxable * v_orig.rate_pct / 100, 2) END;
  v_sign := CASE WHEN v_type = 'credit' THEN -1 ELSE 1 END;
  v_note_no := (CASE WHEN v_type = 'credit' THEN 'CN-' ELSE 'DN-' END)
    || to_char(v_date, 'YYYYMM') || '-'
    || lpad(nextval('public.vat_note_seq')::text, 6, '0');
  INSERT INTO public.vat_notes
    (note_type, note_no, note_date, original_entry_id, reason,
     taxable_value, rate_pct, vat_amount, created_by)
  VALUES (v_type, v_note_no, v_date, v_orig.id, v_reason,
          v_taxable, v_orig.rate_pct, v_vat, auth.uid())
  RETURNING id INTO v_note_id;
  INSERT INTO public.vat_entries
    (entry_date, direction, source_type, source_kind,
     source_id, source_line_id, branch_id, mushak_no,
     invoice_no, party_name, party_bin, party_address,
     description, brand, category, qty, taxable_value,
     rate_pct, treatment, vat_amount, total_value,
     price_mode, note, created_by)
  VALUES
    (v_date, v_orig.direction,
     CASE WHEN v_type = 'credit' THEN 'credit_note'
          ELSE 'debit_note' END,
     v_orig.source_kind, v_orig.source_id, v_note_id,
     v_orig.branch_id, v_note_no, v_orig.invoice_no,
     v_orig.party_name, v_orig.party_bin, v_orig.party_address,
     v_orig.description, v_orig.brand, v_orig.category, 0,
     v_sign * v_taxable, v_orig.rate_pct, v_orig.treatment,
     v_sign * v_vat, v_sign * (v_taxable + v_vat),
     v_orig.price_mode, v_reason, auth.uid());
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'vat_note_create',
          jsonb_build_object('note_no', v_note_no,
                             'type', v_type,
                             'original_entry', v_orig.id,
                             'vat_amount', v_sign * v_vat));
  RETURN jsonb_build_object('id', v_note_id,
                            'note_no', v_note_no,
                            'vat_amount', v_sign * v_vat);
END $$;
REVOKE ALL ON FUNCTION public.vat_create_note(jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.vat_create_note(jsonb)
  TO authenticated;

-- Party BIN/address correction for the 6.3 print (buyer BIN
-- is needed for the buyer input credit). Manage only.
CREATE OR REPLACE FUNCTION public.vat_update_entry_party(p jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF NOT public.vat_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only Super Admin, Dealer House Admin or Accountant can edit VAT party details';
  END IF;
  UPDATE public.vat_entries SET
    party_name = coalesce(
      nullif(trim(coalesce(p->>'party_name','')), ''), party_name),
    party_bin = nullif(regexp_replace(
      coalesce(p->>'party_bin',''), '\D', '', 'g'), ''),
    party_address = nullif(trim(coalesce(p->>'party_address','')), '')
   WHERE id = nullif(p->>'id','')::uuid;
  IF NOT FOUND THEN RAISE EXCEPTION 'VAT entry not found'; END IF;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.vat_update_entry_party(jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.vat_update_entry_party(jsonb)
  TO authenticated;

-- ------------------------------------------------------------ centre
CREATE OR REPLACE FUNCTION public.vat_centre(
  _from date DEFAULT NULL, _to date DEFAULT NULL,
  _branch uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_from date := coalesce(_from, date_trunc('month',
                    (now() AT TIME ZONE 'Asia/Dhaka'))::date);
  v_to date := coalesce(_to, v_today);
  v jsonb;
BEGIN
  IF NOT public.vat_can_view(auth.uid()) THEN
    RAISE EXCEPTION 'VAT / Mushak is not available for your role';
  END IF;
  WITH e AS (
    SELECT en.*, b.name AS branch_name
      FROM public.vat_entries en
      LEFT JOIN public.branches b ON b.id = en.branch_id
     WHERE en.entry_date BETWEEN v_from AND v_to
       AND (_branch IS NULL OR en.branch_id = _branch)
  )
  SELECT jsonb_build_object(
    'from', v_from, 'to', v_to,
    'can_manage', public.vat_can_manage(auth.uid()),
    'is_super_admin', public.has_role(auth.uid(), 'super_admin'),
    'settings', (SELECT jsonb_build_object(
        'enabled', s.vat_enabled, 'bin', s.vat_bin,
        'registered_name', s.vat_registered_name,
        'registered_address', s.vat_registered_address,
        'price_mode', s.vat_price_mode,
        'company_name', s.company_name,
        'company_address', s.address,
        'enabled_at', s.vat_enabled_at)
      FROM public.app_settings s WHERE s.id = 1),
    'rates', coalesce((SELECT jsonb_agg(row_to_json(r)
        ORDER BY r.category, r.brand NULLS FIRST,
                 r.effective_from DESC)
      FROM public.vat_rates r), '[]'::jsonb),
    'entries_total', (SELECT count(*) FROM e),
    'entries_truncated', (SELECT count(*) FROM e) > 3000,
    'entries', coalesce((SELECT jsonb_agg(row_to_json(x)
        ORDER BY x.entry_date, x.created_at)
      FROM (SELECT * FROM e
             ORDER BY entry_date, created_at LIMIT 3000) x),
      '[]'::jsonb),
    'notes', coalesce((SELECT jsonb_agg(row_to_json(n)
        ORDER BY n.note_date DESC, n.created_at DESC)
      FROM (SELECT nt.* FROM public.vat_notes nt
             WHERE nt.note_date BETWEEN v_from AND v_to
             ORDER BY nt.note_date DESC, nt.created_at DESC
             LIMIT 500) n), '[]'::jsonb),
    'summary', jsonb_build_object(
      'output_taxable', coalesce((SELECT sum(taxable_value)
        FROM e WHERE direction = 'output'), 0),
      'output_vat', coalesce((SELECT sum(vat_amount)
        FROM e WHERE direction = 'output'), 0),
      'output_vat_base', coalesce((SELECT sum(vat_amount)
        FROM e WHERE direction = 'output'
          AND source_type IN ('sale','accessory_sale')), 0),
      'input_taxable', coalesce((SELECT sum(taxable_value)
        FROM e WHERE direction = 'input'), 0),
      'input_vat', coalesce((SELECT sum(vat_amount)
        FROM e WHERE direction = 'input'), 0),
      'input_vat_base', coalesce((SELECT sum(vat_amount)
        FROM e WHERE direction = 'input'
          AND source_type = 'purchase'), 0),
      'credit_note_vat', coalesce((SELECT sum(vat_amount)
        FROM e WHERE source_type = 'credit_note'), 0),
      'debit_note_vat', coalesce((SELECT sum(vat_amount)
        FROM e WHERE source_type = 'debit_note'), 0),
      'exempt_value', coalesce((SELECT sum(taxable_value)
        FROM e WHERE treatment = 'exempt'
          AND direction = 'output'), 0),
      'zero_value', coalesce((SELECT sum(taxable_value)
        FROM e WHERE treatment = 'zero'
          AND direction = 'output'), 0),
      'net_vat', coalesce((SELECT sum(vat_amount)
        FROM e WHERE direction = 'output'), 0)
        - coalesce((SELECT sum(vat_amount)
        FROM e WHERE direction = 'input'), 0),
      'payable', greatest(coalesce((SELECT sum(vat_amount)
        FROM e WHERE direction = 'output'), 0)
        - coalesce((SELECT sum(vat_amount)
        FROM e WHERE direction = 'input'), 0), 0),
      'refund_carried', greatest(coalesce((SELECT sum(vat_amount)
        FROM e WHERE direction = 'input'), 0)
        - coalesce((SELECT sum(vat_amount)
        FROM e WHERE direction = 'output'), 0), 0),
      'entry_count', (SELECT count(*) FROM e),
      'posted_to_accounting', EXISTS (
        SELECT 1 FROM public.journal_entries je
         WHERE je.memo = 'VAT period ' || v_from || ' to ' || v_to
           AND je.source = 'adjustment')
    )
  ) INTO v;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION public.vat_centre(date, date, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.vat_centre(date, date, uuid)
  TO authenticated;

-- ------------------------------------------------------------ accounting
-- One balanced summary journal per period, only when ON and
-- only on explicit manager action. Creates the VAT chart
-- accounts (1250 input credit / 2310 payable) on first use.
CREATE OR REPLACE FUNCTION public.vat_post_accounting(
  _from date, _to date)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_mode text;
  v_output numeric;
  v_input numeric;
  v_memo text;
  v_entry uuid;
  v_acct uuid;
  v_lines int := 0;
BEGIN
  IF NOT public.vat_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only Super Admin, Dealer House Admin or Accountant can post VAT to accounting';
  END IF;
  IF NOT public.vat_is_enabled() THEN
    RAISE EXCEPTION 'VAT is OFF. Nothing can be posted to accounting';
  END IF;
  IF _from IS NULL OR _to IS NULL OR _to < _from THEN
    RAISE EXCEPTION 'Invalid date range';
  END IF;
  v_memo := 'VAT period ' || _from || ' to ' || _to;
  IF EXISTS (SELECT 1 FROM public.journal_entries
              WHERE memo = v_memo AND source = 'adjustment') THEN
    RAISE EXCEPTION 'VAT for this period is already posted to accounting';
  END IF;
  SELECT vat_price_mode INTO v_mode
    FROM public.app_settings WHERE id = 1;
  SELECT coalesce(sum(vat_amount) FILTER
           (WHERE direction = 'output'), 0),
         coalesce(sum(vat_amount) FILTER
           (WHERE direction = 'input'), 0)
    INTO v_output, v_input
    FROM public.vat_entries
   WHERE entry_date BETWEEN _from AND _to;
  IF v_output = 0 AND v_input = 0 THEN
    RAISE EXCEPTION 'No VAT amount in this period to post';
  END IF;
  INSERT INTO public.chart_of_accounts
    (code, name, account_type, normal_balance, is_system)
  VALUES ('1250','VAT input credit','asset','debit',true),
         ('2310','VAT payable','liability','credit',true)
  ON CONFLICT (code) DO NOTHING;
  INSERT INTO public.journal_entries
    (entry_date, memo, source, created_by)
  VALUES (_to, v_memo, 'adjustment', auth.uid())
  RETURNING id INTO v_entry;
  -- Output VAT: Dr Sales revenue / Cr VAT payable (reverse
  -- when credit notes exceed output in the period).
  IF v_output <> 0 THEN
    SELECT id INTO v_acct FROM public.chart_of_accounts
     WHERE code = '4000';
    INSERT INTO public.journal_lines
      (entry_id, account_id, debit, credit, note)
    VALUES (v_entry, v_acct,
            CASE WHEN v_output > 0 THEN v_output ELSE 0 END,
            CASE WHEN v_output < 0 THEN -v_output ELSE 0 END,
            'Output VAT ' || v_memo);
    SELECT id INTO v_acct FROM public.chart_of_accounts
     WHERE code = '2310';
    INSERT INTO public.journal_lines
      (entry_id, account_id, debit, credit, note)
    VALUES (v_entry, v_acct,
            CASE WHEN v_output < 0 THEN -v_output ELSE 0 END,
            CASE WHEN v_output > 0 THEN v_output ELSE 0 END,
            'Output VAT payable ' || v_memo);
    v_lines := v_lines + 2;
  END IF;
  -- Input VAT: Dr VAT input credit / Cr Inventory
  -- (inclusive cost contained VAT) or Supplier payable
  -- (exclusive: VAT owed on top of purchase cost).
  IF v_input <> 0 THEN
    SELECT id INTO v_acct FROM public.chart_of_accounts
     WHERE code = '1250';
    INSERT INTO public.journal_lines
      (entry_id, account_id, debit, credit, note)
    VALUES (v_entry, v_acct,
            CASE WHEN v_input > 0 THEN v_input ELSE 0 END,
            CASE WHEN v_input < 0 THEN -v_input ELSE 0 END,
            'Input VAT credit ' || v_memo);
    SELECT id INTO v_acct FROM public.chart_of_accounts
     WHERE code = CASE WHEN v_mode = 'inclusive'
                       THEN '1100' ELSE '2000' END;
    INSERT INTO public.journal_lines
      (entry_id, account_id, debit, credit, note)
    VALUES (v_entry, v_acct,
            CASE WHEN v_input < 0 THEN -v_input ELSE 0 END,
            CASE WHEN v_input > 0 THEN v_input ELSE 0 END,
            'Input VAT ' || v_memo);
    v_lines := v_lines + 2;
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'vat_post_accounting',
          jsonb_build_object('from', _from, 'to', _to,
                             'output_vat', v_output,
                             'input_vat', v_input,
                             'journal_entry', v_entry));
  RETURN jsonb_build_object('journal_entry', v_entry,
                            'output_vat', v_output,
                            'input_vat', v_input,
                            'lines', v_lines);
END $$;
REVOKE ALL ON FUNCTION public.vat_post_accounting(date, date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.vat_post_accounting(date, date)
  TO authenticated;

-- ------------------------------------------------- backup + reset
-- backup_v2_tables is 0119 verbatim plus the three VAT
-- tables (118 -> 121). reset_admin_data_v2 is 0120
-- verbatim plus: vat_entries/vat_notes clear in every
-- scope, vat_rates clear in master/factory (rate config
-- survives operational reset), factory restores VAT OFF.
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'customer_due_obligations', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'sr_routes', 'sr_route_stops', 'sr_workdays', 'sr_visits', 'sr_location_points', 'sr_field_targets', 'bank_statement_accounts', 'bank_statement_imports', 'bank_statement_lines', 'bank_recon_matches', 'vat_rates', 'vat_entries', 'vat_notes', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'chat_conversation_members', 'chat_call_signals'] $$;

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
    WHEN 'operational' THEN ARRAY['vat_entries','vat_notes','bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash']
    WHEN 'master' THEN ARRAY['vat_entries','vat_notes','vat_rates','bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['vat_entries','vat_notes','vat_rates','bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'chat_conversation_members', 'chat_call_signals']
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
      vat_enabled_by = NULL, updated_at = now();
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
  IF v_count <> 121 THEN
    RAISE EXCEPTION '0121 NOT APPLIED: backup tables % <> 121',
      v_count;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'app_settings'
        AND column_name = 'vat_enabled'
        AND column_default LIKE '%false%') THEN
    RAISE EXCEPTION '0121 NOT APPLIED: vat_enabled must default false';
  END IF;
  IF EXISTS (SELECT 1 FROM public.vat_rates) AND
     NOT public.vat_is_enabled() AND
     EXISTS (SELECT 1 FROM public.app_settings
              WHERE id = 1 AND vat_enabled) THEN
    RAISE EXCEPTION '0121 NOT APPLIED: inconsistent VAT state';
  END IF;
  IF has_function_privilege('anon',
       'public.vat_centre(date,date,uuid)', 'EXECUTE')
     OR has_function_privilege('anon',
       'public.vat_generate(date,date)', 'EXECUTE')
     OR has_function_privilege('anon',
       'public.vat_set_settings(jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.vat_can_manage(uuid)', 'EXECUTE')
     OR has_table_privilege('authenticated',
       'public.vat_entries', 'INSERT')
     OR has_table_privilege('authenticated',
       'public.vat_rates', 'UPDATE') THEN
    RAISE EXCEPTION '0121 NOT APPLIED: privileges wrong';
  END IF;
END $$;
