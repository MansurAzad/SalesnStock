-- 0116 — DOA / brand return / warranty claim 360 (Package 1,
-- user ordered remaining dealer-house features sequentially
-- 2026-12-27; standing approval push+PR+merge+migration).
--
-- Additive only. Brand-shop Accounts page code is untouched
-- (accounts.tsx sha256 ba7e95d4…); Daily Cash is untouched.
--
-- What this adds:
-- 1) device_claims + device_claim_events: claim intake for DOA /
--    warranty / damage / brand-return (RMA) from a retailer, a
--    customer or branch stock. IMEI lookup auto-fills the sale,
--    retailer/SR assignment, customer, purchase, supplier and
--    warranty snapshot. Problem, accessories checklist (jsonb)
--    and photo URLs are recorded at intake.
-- 2) Lifecycle, enforced in SECURITY DEFINER RPCs:
--    received -> sent_to_brand -> decision_made (repair /
--    replacement / refund / credit_note / rejected / write_off)
--    -> returned / restocked / replaced / refunded /
--    credit_note / write_off / rejected. Every step writes an
--    immutable event row + an audit_logs row. Ageing and
--    overdue (expected_return_date passed, or open > 14 days
--    with no expected date) are computed on read.
-- 3) Stock safety: the claimed IMEI moves to the new inventory
--    status 'in_claim' at intake, so it can never be sold or
--    transferred while the claim is open. A trigger blocks any
--    other path from moving an IMEI into/out of 'in_claim'.
--    Repair/rejected returns restore the pre-claim status
--    (sold back to the source, or in_stock restock); a
--    replacement IMEI is linked and handed over (sold to the
--    retailer/customer, or in_stock for branch stock) while the
--    old IMEI stays 'returned' with the brand; write-off marks
--    the IMEI damaged/dead.
-- 4) Money exactly once, through the EXISTING subledgers (so
--    full accounting counts it once and only once):
--    - retailer ledger credit (entry_type 'adjustment') OR a
--      cash refund transaction — never both for one claim;
--    - supplier credit note via supplier_account_entries +
--      supplier_apply_entry (payable reduction, no cash row);
--    - cash refund via one transactions expense row with the
--      true payment method (Daily Cash sees it only when the
--      method is cash, exactly like every other refund).
--    Guards: a sale already returned or written off cannot
--    also take a claim ledger credit (amount is capped at
--    sale price - returns - write-offs), and while a claim is
--    open the sale cannot be returned / written off through
--    the old paths either (triggers below). Finalize is
--    status-guarded and every money leg is a unique FK on the
--    claim, so a double click cannot double-post. An optional
--    policy_accrual_id links the claim to a policy accrual;
--    no policy income is recognised here.
-- 5) Permissions: Super Admin / Dealer Admin / Dealer Manager
--    manage everything. SRs intake and see ONLY their own
--    retailers' claims. Branch managers intake/act only on
--    their own branch. Accountant sees the financial view
--    (all claims, read-only). Owner/auditor read-only.
--    Purchase cost is masked server-side except for
--    super_admin/dealer_admin/dealer_manager/accountant/
--    auditor/owner (same audience as dealer price, 0114);
--    direct table SELECT is limited to that audience and all
--    other reads go through get_device_claims(), which masks.
-- 6) Reports RPC: open ageing buckets, open by brand /
--    retailer / SR, DOA rate by model, turnaround by brand
--    and decision — all visibility-scoped like the list.
-- 7) Accounting: acct_subledger_totals() gains claim keys
--    (open claim count/value, refunds in period) WITHOUT
--    changing any existing total — the money itself already
--    flows through retailer/supplier/cash subledgers above.
-- 8) Backup: the two new tables join backup_v2_tables (103)
--    and BACKUP_SCHEMA_VERSION becomes 116; older backups
--    restore with the new tables empty.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- ------------------------------------------------------------ tables
CREATE TABLE IF NOT EXISTS public.device_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_no text NOT NULL UNIQUE DEFAULT
    ('CLM-' || to_char(now(), 'YYMMDD') || '-'
     || substr(gen_random_uuid()::text, 1, 8)),
  claim_type text NOT NULL
    CHECK (claim_type IN ('doa','warranty','damage','brand_return')),
  source_type text NOT NULL
    CHECK (source_type IN ('retailer','customer','branch_stock')),
  status text NOT NULL DEFAULT 'received'
    CHECK (status IN ('received','sent_to_brand','decision_made',
      'returned','restocked','replaced','refunded','credit_note',
      'write_off','rejected','cancelled')),
  decision text NOT NULL DEFAULT 'pending'
    CHECK (decision IN ('pending','repair','replacement','refund',
      'credit_note','rejected','write_off')),
  -- Receiving / holding branch (where the device physically is).
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  item_id uuid NOT NULL REFERENCES public.inventory_items(id)
    ON DELETE RESTRICT,
  imei text NOT NULL,
  imei2 text,
  product_id uuid REFERENCES public.products(id) ON DELETE SET NULL,
  brand text NOT NULL,
  product_label text NOT NULL,
  retailer_id uuid REFERENCES public.retailers(id) ON DELETE SET NULL,
  assignment_id uuid
    REFERENCES public.retailer_sr_assignments(id) ON DELETE SET NULL,
  sr_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  customer_id uuid REFERENCES public.customers(id) ON DELETE SET NULL,
  contact_name text,
  contact_phone text,
  sale_id uuid REFERENCES public.sales(id) ON DELETE SET NULL,
  invoice_no text,
  sale_date date,
  sale_price numeric(14,2),
  purchase_id uuid REFERENCES public.purchases(id) ON DELETE SET NULL,
  supplier_id uuid REFERENCES public.suppliers(id) ON DELETE SET NULL,
  -- Cost snapshot; masked on read for non-cost audiences.
  purchase_cost numeric(14,2),
  warranty_months integer,
  warranty_start date,
  warranty_end date,
  warranty_status text
    CHECK (warranty_status IS NULL OR warranty_status IN
      ('active','expired','not_configured','not_recorded','none')),
  problem text NOT NULL CHECK (length(trim(problem)) > 0),
  diagnosis text,
  accessories jsonb NOT NULL DEFAULT '{}'::jsonb,
  photo_urls text[] NOT NULL DEFAULT '{}',
  received_on date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  expected_return_date date,
  sent_to text,
  rma_no text,
  sent_on date,
  decision_on date,
  decision_amount numeric(14,2)
    CHECK (decision_amount IS NULL OR decision_amount >= 0),
  decision_note text,
  settlement_mode text NOT NULL DEFAULT 'none'
    CHECK (settlement_mode IN ('none','ledger_credit','cash_refund',
      'supplier_credit_note','replacement','repair_return')),
  replacement_item_id uuid
    REFERENCES public.inventory_items(id) ON DELETE SET NULL,
  replacement_imei text,
  supplier_entry_id uuid
    REFERENCES public.supplier_account_entries(id) ON DELETE SET NULL,
  retailer_ledger_id uuid
    REFERENCES public.retailer_ledger(id) ON DELETE SET NULL,
  refund_transaction_id uuid
    REFERENCES public.transactions(id) ON DELETE SET NULL,
  policy_accrual_id uuid
    REFERENCES public.policy_accruals(id) ON DELETE SET NULL,
  stock_status_before text NOT NULL,
  closed_on date,
  closed_by uuid,
  cancel_reason text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (source_type <> 'retailer' OR retailer_id IS NOT NULL),
  CHECK (expected_return_date IS NULL
         OR expected_return_date >= received_on)
);
-- One OPEN claim per IMEI, ever: a second intake for the same
-- device while a claim is open is impossible at the DB level.
CREATE UNIQUE INDEX IF NOT EXISTS uq_device_claims_open_item
  ON public.device_claims (item_id)
  WHERE status IN ('received','sent_to_brand','decision_made');
-- Each money leg can belong to at most one claim.
CREATE UNIQUE INDEX IF NOT EXISTS uq_device_claims_supplier_entry
  ON public.device_claims (supplier_entry_id)
  WHERE supplier_entry_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_device_claims_retailer_ledger
  ON public.device_claims (retailer_ledger_id)
  WHERE retailer_ledger_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_device_claims_refund_txn
  ON public.device_claims (refund_transaction_id)
  WHERE refund_transaction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_device_claims_status_received
  ON public.device_claims (status, received_on);
CREATE INDEX IF NOT EXISTS idx_device_claims_brand_status
  ON public.device_claims (lower(brand), status);
CREATE INDEX IF NOT EXISTS idx_device_claims_retailer
  ON public.device_claims (retailer_id) WHERE retailer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_device_claims_sr
  ON public.device_claims (sr_user_id) WHERE sr_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_device_claims_branch
  ON public.device_claims (branch_id, status);
CREATE INDEX IF NOT EXISTS idx_device_claims_imei
  ON public.device_claims (imei);

CREATE TABLE IF NOT EXISTS public.device_claim_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id uuid NOT NULL
    REFERENCES public.device_claims(id) ON DELETE CASCADE,
  event_type text NOT NULL CHECK (event_type IN
    ('created','sent_to_brand','decision','note','finalized',
     'cancelled')),
  status_from text,
  status_to text NOT NULL,
  decision_from text,
  decision_to text,
  note text,
  amount numeric(14,2),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_device_claim_events_claim
  ON public.device_claim_events (claim_id, created_at, id);

-- Claimed phones are not saleable: a status of their own.
ALTER TABLE public.inventory_items
  DROP CONSTRAINT IF EXISTS inventory_items_status_check;
ALTER TABLE public.inventory_items
  ADD CONSTRAINT inventory_items_status_check
  CHECK (status IN ('in_stock','in_transit','sold','returned',
                    'damaged','lost','in_claim'));

-- ------------------------------------------------------------ helpers
CREATE OR REPLACE FUNCTION public.claim_today()
RETURNS date LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date
$$;
REVOKE ALL ON FUNCTION public.claim_today()
  FROM PUBLIC, anon, authenticated;

-- Manage = Super Admin / Dealer Admin / Dealer Manager.
CREATE OR REPLACE FUNCTION public.claim_can_manage(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
     WHERE user_id = _uid
       AND role::text IN ('super_admin','dealer_admin',
                          'dealer_manager'))
$$;
REVOKE ALL ON FUNCTION public.claim_can_manage(uuid)
  FROM PUBLIC, anon, authenticated;

-- See every claim (read): managers + accountant (financial
-- view) + auditor + owner (read-only).
CREATE OR REPLACE FUNCTION public.claim_can_view_all(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
     WHERE user_id = _uid
       AND role::text IN ('super_admin','dealer_admin',
         'dealer_manager','accountant','auditor','owner'))
$$;
REVOKE ALL ON FUNCTION public.claim_can_view_all(uuid)
  FROM PUBLIC, anon, authenticated;

-- Cost audience = dealer-price audience (0114).
CREATE OR REPLACE FUNCTION public.claim_can_see_cost(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
     WHERE user_id = _uid
       AND role::text IN ('super_admin','dealer_admin',
         'dealer_manager','accountant','auditor','owner'))
$$;
REVOKE ALL ON FUNCTION public.claim_can_see_cost(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.claim_has_role(_uid uuid, _role text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
     WHERE user_id = _uid AND role::text = _role)
$$;
REVOKE ALL ON FUNCTION public.claim_has_role(uuid, text)
  FROM PUBLIC, anon, authenticated;

-- Row visibility: view-all roles, the claim's own SR, or a
-- branch manager of the holding branch. Nobody else.
CREATE OR REPLACE FUNCTION public.claim_visible(
  _uid uuid, _branch uuid, _sr uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT public.claim_can_view_all(_uid)
      OR (_sr IS NOT NULL AND _sr = _uid
          AND public.claim_has_role(_uid, 'sr'))
      OR (public.claim_has_role(_uid, 'branch_manager')
          AND public.user_branch(_uid) = _branch)
$$;
REVOKE ALL ON FUNCTION public.claim_visible(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.claim_is_open(_status text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT _status IN ('received','sent_to_brand','decision_made')
$$;
REVOKE ALL ON FUNCTION public.claim_is_open(text)
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------ guards
-- Only claim RPCs may move an IMEI into/out of 'in_claim'
-- (they set app.claim_op for the transaction). Service-role /
-- backup-restore work (auth.uid() IS NULL) is exempt, exactly
-- like the retailer-credit guards (0093).
CREATE OR REPLACE FUNCTION public.guard_claim_stock_status()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NOT NULL
     AND coalesce(current_setting('app.claim_op', true), '') <> '1'
     AND (OLD.status = 'in_claim' OR NEW.status = 'in_claim')
     AND OLD.status IS DISTINCT FROM NEW.status THEN
    RAISE EXCEPTION
      'This IMEI is in an open DOA/warranty claim — close the claim first';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_guard_claim_stock_status
  ON public.inventory_items;
CREATE TRIGGER trg_guard_claim_stock_status
  BEFORE UPDATE OF status ON public.inventory_items
  FOR EACH ROW EXECUTE FUNCTION public.guard_claim_stock_status();

-- No double-count, other direction: while a claim is open on a
-- sale, the old return / write-off paths cannot also credit it.
CREATE OR REPLACE FUNCTION public.guard_claim_sale_return()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NOT NULL
     AND coalesce(current_setting('app.claim_op', true), '') <> '1'
     AND NEW.status = 'returned'
     AND OLD.status IS DISTINCT FROM 'returned'
     AND EXISTS (SELECT 1 FROM public.device_claims c
                  WHERE c.sale_id = NEW.id
                    AND public.claim_is_open(c.status)) THEN
    RAISE EXCEPTION
      'This sale has an open DOA/warranty claim — close the claim before returning the sale';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_guard_claim_sale_return ON public.sales;
CREATE TRIGGER trg_guard_claim_sale_return
  BEFORE UPDATE OF status ON public.sales
  FOR EACH ROW EXECUTE FUNCTION public.guard_claim_sale_return();

CREATE OR REPLACE FUNCTION public.guard_claim_retailer_credit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NOT NULL
     AND coalesce(current_setting('app.claim_op', true), '') <> '1'
     AND NEW.entry_type IN ('return','writeoff')
     AND NEW.sale_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.device_claims c
                  WHERE c.sale_id = NEW.sale_id
                    AND public.claim_is_open(c.status)) THEN
    RAISE EXCEPTION
      'This sale has an open DOA/warranty claim — close the claim before a retailer return/write-off';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_guard_claim_retailer_credit
  ON public.retailer_ledger;
CREATE TRIGGER trg_guard_claim_retailer_credit
  BEFORE INSERT ON public.retailer_ledger
  FOR EACH ROW EXECUTE FUNCTION public.guard_claim_retailer_credit();

CREATE OR REPLACE FUNCTION public.guard_claim_write_off()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NOT NULL
     AND coalesce(current_setting('app.claim_op', true), '') <> '1'
     AND NEW.sale_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.device_claims c
                  WHERE c.sale_id = NEW.sale_id
                    AND public.claim_is_open(c.status)) THEN
    RAISE EXCEPTION
      'This sale has an open DOA/warranty claim — close the claim before writing it off';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_guard_claim_write_off
  ON public.retailer_write_off_allocations;
CREATE TRIGGER trg_guard_claim_write_off
  BEFORE INSERT ON public.retailer_write_off_allocations
  FOR EACH ROW EXECUTE FUNCTION public.guard_claim_write_off();

-- Claim history is append-only.
CREATE OR REPLACE FUNCTION public.claim_event_immutable_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  RAISE EXCEPTION 'Claim history is immutable';
END $$;
DROP TRIGGER IF EXISTS trg_device_claim_events_immutable
  ON public.device_claim_events;
CREATE TRIGGER trg_device_claim_events_immutable
  BEFORE UPDATE OR DELETE ON public.device_claim_events
  FOR EACH ROW EXECUTE FUNCTION public.claim_event_immutable_guard();

-- ------------------------------------------------------------ RLS
ALTER TABLE public.device_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.device_claim_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.device_claims, public.device_claim_events
  FROM PUBLIC, anon, authenticated;
-- Direct SELECT only for the cost audience (the table carries
-- purchase_cost); SR / branch manager read via the masked RPC.
GRANT SELECT ON public.device_claims TO authenticated;
GRANT SELECT ON public.device_claim_events TO authenticated;
GRANT ALL ON public.device_claims, public.device_claim_events
  TO service_role;
DROP POLICY IF EXISTS device_claims_select_cost_audience
  ON public.device_claims;
CREATE POLICY device_claims_select_cost_audience
  ON public.device_claims FOR SELECT TO authenticated
  USING (public.claim_can_see_cost(auth.uid()));
DROP POLICY IF EXISTS device_claim_events_select_visible
  ON public.device_claim_events;
CREATE POLICY device_claim_events_select_visible
  ON public.device_claim_events FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.device_claims c
                  WHERE c.id = claim_id
                    AND public.claim_visible(
                          auth.uid(), c.branch_id, c.sr_user_id)));

DO $$
DECLARE v_table text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication
              WHERE pubname = 'supabase_realtime') THEN
    FOREACH v_table IN ARRAY ARRAY['device_claims',
      'device_claim_events'] LOOP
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

-- ------------------------------------------------- IMEI lookup
-- Auto-fill for intake: item, product, latest sale (retailer /
-- customer), assignment + SR, purchase + supplier, warranty.
-- Visibility-scoped: an SR only finds their own retailers'
-- devices, a branch manager only their branch's; everyone else
-- with claim access finds any. Cost masked for non-cost roles.
CREATE OR REPLACE FUNCTION public.lookup_claim_imei(_imei text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_item public.inventory_items%ROWTYPE;
  v_product public.products%ROWTYPE;
  v_sale public.sales%ROWTYPE;
  v_sale_price numeric;
  v_purchase public.purchases%ROWTYPE;
  v_cost numeric;
  v_warranty public.device_warranties%ROWTYPE;
  v_open_claim text;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  SELECT * INTO v_item FROM public.inventory_items
   WHERE imei = trim(_imei) OR imei2 = trim(_imei)
   ORDER BY (imei = trim(_imei)) DESC LIMIT 1;
  IF v_item.id IS NULL THEN
    RAISE EXCEPTION 'No device found for this IMEI';
  END IF;
  SELECT * INTO v_product FROM public.products
   WHERE id = v_item.product_id;
  SELECT s.* INTO v_sale
    FROM public.sales s
    JOIN public.sale_items si ON si.sale_id = s.id
   WHERE si.item_id = v_item.id AND s.status = 'completed'
   ORDER BY s.created_at DESC LIMIT 1;
  IF v_sale.id IS NOT NULL THEN
    SELECT price INTO v_sale_price FROM public.sale_items
     WHERE sale_id = v_sale.id AND item_id = v_item.id LIMIT 1;
  END IF;
  -- Visibility: no leak to other SRs / other branches.
  IF NOT public.claim_can_view_all(v_uid) THEN
    IF public.claim_has_role(v_uid, 'sr') THEN
      IF v_sale.sr_user_id IS DISTINCT FROM v_uid
         AND NOT EXISTS (
           SELECT 1 FROM public.retailer_sr_assignments a
            WHERE a.id = v_sale.assignment_id
              AND a.sr_user_id = v_uid) THEN
        RAISE EXCEPTION 'No device found for this IMEI';
      END IF;
    ELSIF public.claim_has_role(v_uid, 'branch_manager') THEN
      IF public.user_branch(v_uid) IS DISTINCT FROM v_item.branch_id
         AND public.user_branch(v_uid) IS DISTINCT FROM v_sale.branch_id THEN
        RAISE EXCEPTION 'No device found for this IMEI';
      END IF;
    ELSE
      RAISE EXCEPTION 'Not allowed to look up claim devices';
    END IF;
  END IF;
  SELECT p.* INTO v_purchase
    FROM public.purchases p
    JOIN public.purchase_items pi ON pi.purchase_id = p.id
   WHERE pi.item_id = v_item.id
   ORDER BY p.created_at DESC LIMIT 1;
  IF v_purchase.id IS NOT NULL THEN
    SELECT cost INTO v_cost FROM public.purchase_items
     WHERE purchase_id = v_purchase.id AND item_id = v_item.id
     LIMIT 1;
  END IF;
  v_cost := coalesce(v_cost, v_item.purchase_price);
  SELECT * INTO v_warranty FROM public.device_warranties
   WHERE item_id = v_item.id
   ORDER BY warranty_start DESC LIMIT 1;
  SELECT claim_no INTO v_open_claim FROM public.device_claims
   WHERE item_id = v_item.id AND public.claim_is_open(status)
   LIMIT 1;
  RETURN jsonb_build_object(
    'item_id', v_item.id, 'imei', v_item.imei, 'imei2', v_item.imei2,
    'item_status', v_item.status, 'condition', v_item.condition,
    'branch_id', v_item.branch_id,
    'branch_name', (SELECT name FROM public.branches
                     WHERE id = v_item.branch_id),
    'product_id', v_product.id, 'brand', v_product.brand,
    'product_label', trim(v_product.brand || ' ' || v_product.model
      || coalesce(' ' || v_product.variant, '')),
    'sale_id', v_sale.id, 'invoice_no', v_sale.invoice_no,
    'sale_date', CASE WHEN v_sale.id IS NULL THEN NULL
      ELSE (v_sale.created_at AT TIME ZONE 'Asia/Dhaka')::date END,
    'sale_price', v_sale_price, 'sale_branch_id', v_sale.branch_id,
    'retailer_id', v_sale.retailer_id,
    'retailer_name', (SELECT shop_name FROM public.retailers
                       WHERE id = v_sale.retailer_id),
    'assignment_id', v_sale.assignment_id,
    'sr_user_id', coalesce(v_sale.sr_user_id,
      (SELECT sr_user_id FROM public.retailer_sr_assignments
        WHERE id = v_sale.assignment_id)),
    'sr_name', (SELECT full_name FROM public.profiles
                 WHERE id = coalesce(v_sale.sr_user_id,
                   (SELECT sr_user_id
                      FROM public.retailer_sr_assignments
                     WHERE id = v_sale.assignment_id))),
    'customer_id', v_sale.customer_id,
    'customer_name', (SELECT name FROM public.customers
                       WHERE id = v_sale.customer_id),
    'customer_phone', (SELECT phone FROM public.customers
                        WHERE id = v_sale.customer_id),
    'purchase_id', v_purchase.id,
    'supplier_id', coalesce(v_purchase.supplier_id, v_item.supplier_id),
    'supplier_name', (SELECT name FROM public.suppliers
                       WHERE id = coalesce(v_purchase.supplier_id,
                                           v_item.supplier_id)),
    'purchase_cost', CASE WHEN public.claim_can_see_cost(v_uid)
                          THEN v_cost ELSE NULL END,
    'warranty_months', v_warranty.warranty_months,
    'warranty_start', v_warranty.warranty_start,
    'warranty_end', v_warranty.warranty_end,
    'warranty_status', CASE
      WHEN v_sale.id IS NULL THEN 'none'
      WHEN v_warranty.id IS NULL THEN 'not_recorded'
      WHEN v_warranty.warranty_months = 0 THEN 'not_configured'
      WHEN v_warranty.warranty_end >= public.claim_today()
        THEN 'active' ELSE 'expired' END,
    'open_claim_no', v_open_claim,
    'suggested_source', CASE
      WHEN v_sale.retailer_id IS NOT NULL THEN 'retailer'
      WHEN v_sale.id IS NOT NULL THEN 'customer'
      ELSE 'branch_stock' END);
END $$;
REVOKE ALL ON FUNCTION public.lookup_claim_imei(text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lookup_claim_imei(text)
  TO authenticated;

-- ------------------------------------------------- intake
CREATE OR REPLACE FUNCTION public.create_device_claim(_data jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_imei text := nullif(trim(coalesce(_data->>'imei','')), '');
  v_type text := coalesce(_data->>'claim_type', '');
  v_problem text := nullif(trim(coalesce(_data->>'problem','')), '');
  v_branch uuid := nullif(_data->>'branch_id','')::uuid;
  v_lookup jsonb;
  v_item public.inventory_items%ROWTYPE;
  v_source text;
  v_id uuid;
  v_photos text[];
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF v_imei IS NULL THEN RAISE EXCEPTION 'IMEI is required'; END IF;
  IF v_type NOT IN ('doa','warranty','damage','brand_return') THEN
    RAISE EXCEPTION 'Invalid claim type';
  END IF;
  IF v_problem IS NULL THEN
    RAISE EXCEPTION 'Describe the problem before opening a claim';
  END IF;
  -- Lookup enforces SR / branch visibility and snapshots.
  v_lookup := public.lookup_claim_imei(v_imei);
  SELECT * INTO v_item FROM public.inventory_items
   WHERE id = (v_lookup->>'item_id')::uuid FOR UPDATE;
  IF v_item.status IN ('in_transit','lost','in_claim') THEN
    RAISE EXCEPTION
      'This IMEI is % — it cannot enter a claim now', v_item.status;
  END IF;
  IF v_lookup->>'open_claim_no' IS NOT NULL THEN
    RAISE EXCEPTION 'This IMEI already has open claim %',
      v_lookup->>'open_claim_no';
  END IF;
  v_source := coalesce(nullif(_data->>'source_type',''),
                       v_lookup->>'suggested_source');
  IF v_source NOT IN ('retailer','customer','branch_stock') THEN
    RAISE EXCEPTION 'Invalid claim source';
  END IF;
  IF v_source = 'retailer'
     AND (v_lookup->>'retailer_id') IS NULL THEN
    RAISE EXCEPTION
      'This IMEI was not sold to a retailer — source cannot be retailer';
  END IF;
  IF v_source = 'customer' AND (v_lookup->>'sale_id') IS NULL THEN
    RAISE EXCEPTION
      'This IMEI has no sale — source cannot be customer';
  END IF;
  -- Who may intake where.
  IF public.claim_can_manage(v_uid) THEN
    v_branch := coalesce(v_branch, v_item.branch_id);
  ELSIF public.claim_has_role(v_uid, 'branch_manager') THEN
    v_branch := public.user_branch(v_uid);
    IF v_branch IS NULL THEN
      RAISE EXCEPTION 'Your account has no branch assigned';
    END IF;
  ELSIF public.claim_has_role(v_uid, 'sr') THEN
    IF v_source <> 'retailer' THEN
      RAISE EXCEPTION 'An SR can only open claims for their retailers';
    END IF;
    v_branch := coalesce(public.dealer_house_branch(),
                         v_item.branch_id);
  ELSE
    RAISE EXCEPTION 'Not allowed to open claims';
  END IF;
  SELECT coalesce(array_agg(x), '{}') INTO v_photos
    FROM jsonb_array_elements_text(
           coalesce(_data->'photo_urls', '[]'::jsonb)) x
   WHERE length(trim(x)) > 0;
  PERFORM set_config('app.claim_op', '1', true);
  INSERT INTO public.device_claims (
    claim_type, source_type, branch_id, item_id, imei, imei2,
    product_id, brand, product_label, retailer_id, assignment_id,
    sr_user_id, customer_id, contact_name, contact_phone, sale_id,
    invoice_no, sale_date, sale_price, purchase_id, supplier_id,
    purchase_cost, warranty_months, warranty_start, warranty_end,
    warranty_status, problem, accessories, photo_urls, received_on,
    expected_return_date, stock_status_before, created_by)
  VALUES (
    v_type, v_source, v_branch, v_item.id, v_item.imei, v_item.imei2,
    v_item.product_id, v_lookup->>'brand', v_lookup->>'product_label',
    nullif(v_lookup->>'retailer_id','')::uuid,
    nullif(v_lookup->>'assignment_id','')::uuid,
    nullif(v_lookup->>'sr_user_id','')::uuid,
    nullif(v_lookup->>'customer_id','')::uuid,
    coalesce(nullif(trim(coalesce(_data->>'contact_name','')),''),
             v_lookup->>'retailer_name', v_lookup->>'customer_name'),
    coalesce(nullif(trim(coalesce(_data->>'contact_phone','')),''),
             v_lookup->>'customer_phone'),
    nullif(v_lookup->>'sale_id','')::uuid,
    v_lookup->>'invoice_no',
    nullif(v_lookup->>'sale_date','')::date,
    nullif(v_lookup->>'sale_price','')::numeric,
    nullif(v_lookup->>'purchase_id','')::uuid,
    nullif(v_lookup->>'supplier_id','')::uuid,
    -- True cost snapshot even when the intake user cannot see it:
    -- read it from the item/purchase, never from masked lookup.
    coalesce((SELECT pi.cost FROM public.purchase_items pi
               JOIN public.purchases pu ON pu.id = pi.purchase_id
               WHERE pi.item_id = v_item.id
               ORDER BY pu.created_at DESC LIMIT 1),
             v_item.purchase_price),
    nullif(v_lookup->>'warranty_months','')::integer,
    nullif(v_lookup->>'warranty_start','')::date,
    nullif(v_lookup->>'warranty_end','')::date,
    v_lookup->>'warranty_status',
    v_problem,
    coalesce(_data->'accessories', '{}'::jsonb),
    v_photos,
    coalesce(nullif(_data->>'received_on','')::date,
             public.claim_today()),
    nullif(_data->>'expected_return_date','')::date,
    v_item.status, v_uid)
  RETURNING id INTO v_id;
  -- Not saleable while the claim is open.
  UPDATE public.inventory_items
     SET status = 'in_claim', branch_id = v_branch
   WHERE id = v_item.id;
  INSERT INTO public.device_claim_events
    (claim_id, event_type, status_from, status_to, decision_to,
     note, created_by)
  VALUES (v_id, 'created', NULL, 'received', 'pending',
          v_problem, v_uid);
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (v_uid, 'create_device_claim',
    jsonb_build_object('claim', v_id, 'imei', v_item.imei,
      'claim_type', v_type, 'source_type', v_source));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.create_device_claim(jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_device_claim(jsonb)
  TO authenticated;

-- ------------------------------------------- progress / decision
-- Actions: send_to_brand, record_decision, add_note, cancel.
-- Money/stock finalization is finalize_device_claim below.
CREATE OR REPLACE FUNCTION public.update_device_claim_progress(
  _claim uuid, _action text, _data jsonb DEFAULT '{}'::jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  c public.device_claims%ROWTYPE;
  v_decision text;
  v_can_act boolean;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  SELECT * INTO c FROM public.device_claims
   WHERE id = _claim FOR UPDATE;
  IF c.id IS NULL
     OR NOT public.claim_visible(v_uid, c.branch_id, c.sr_user_id) THEN
    RAISE EXCEPTION 'Claim not found';
  END IF;
  v_can_act := public.claim_can_manage(v_uid)
    OR (public.claim_has_role(v_uid, 'branch_manager')
        AND public.user_branch(v_uid) = c.branch_id);
  IF _action = 'add_note' THEN
    IF NOT (v_can_act OR c.sr_user_id = v_uid) THEN
      RAISE EXCEPTION 'Not allowed to update this claim';
    END IF;
    IF nullif(trim(coalesce(_data->>'note','')),'') IS NULL THEN
      RAISE EXCEPTION 'Write a note first';
    END IF;
    INSERT INTO public.device_claim_events
      (claim_id, event_type, status_from, status_to,
       decision_from, decision_to, note, created_by)
    VALUES (c.id, 'note', c.status, c.status, c.decision,
            c.decision, trim(_data->>'note'), v_uid);
    RETURN;
  END IF;
  IF NOT v_can_act THEN
    RAISE EXCEPTION 'Not allowed to update this claim';
  END IF;
  IF NOT public.claim_is_open(c.status) THEN
    RAISE EXCEPTION 'This claim is already closed (%)', c.status;
  END IF;
  PERFORM set_config('app.claim_op', '1', true);
  IF _action = 'send_to_brand' THEN
    IF c.status <> 'received' THEN
      RAISE EXCEPTION 'Only a received claim can be sent to the brand';
    END IF;
    UPDATE public.device_claims SET
      status = 'sent_to_brand',
      sent_to = coalesce(nullif(trim(coalesce(_data->>'sent_to','')),''),
                         c.brand || ' service / brand'),
      rma_no = nullif(trim(coalesce(_data->>'rma_no','')),''),
      sent_on = coalesce(nullif(_data->>'sent_on','')::date,
                         public.claim_today()),
      expected_return_date = coalesce(
        nullif(_data->>'expected_return_date','')::date,
        c.expected_return_date),
      updated_at = now()
     WHERE id = c.id;
    INSERT INTO public.device_claim_events
      (claim_id, event_type, status_from, status_to, decision_to,
       note, created_by)
    VALUES (c.id, 'sent_to_brand', c.status, 'sent_to_brand',
            c.decision,
            nullif(trim(coalesce(_data->>'note','')),''), v_uid);
  ELSIF _action = 'record_decision' THEN
    v_decision := coalesce(_data->>'decision','');
    IF v_decision NOT IN ('repair','replacement','refund',
                          'credit_note','rejected','write_off') THEN
      RAISE EXCEPTION 'Invalid claim decision';
    END IF;
    UPDATE public.device_claims SET
      status = 'decision_made', decision = v_decision,
      decision_on = coalesce(nullif(_data->>'decision_on','')::date,
                             public.claim_today()),
      decision_amount = nullif(_data->>'decision_amount','')::numeric,
      decision_note = nullif(trim(coalesce(_data->>'note','')),''),
      diagnosis = coalesce(
        nullif(trim(coalesce(_data->>'diagnosis','')),''), c.diagnosis),
      policy_accrual_id = coalesce(
        nullif(_data->>'policy_accrual_id','')::uuid,
        c.policy_accrual_id),
      updated_at = now()
     WHERE id = c.id;
    INSERT INTO public.device_claim_events
      (claim_id, event_type, status_from, status_to,
       decision_from, decision_to, note, amount, created_by)
    VALUES (c.id, 'decision', c.status, 'decision_made', c.decision,
            v_decision, nullif(trim(coalesce(_data->>'note','')),''),
            nullif(_data->>'decision_amount','')::numeric, v_uid);
  ELSIF _action = 'cancel' THEN
    IF nullif(trim(coalesce(_data->>'note','')),'') IS NULL THEN
      RAISE EXCEPTION 'A reason is required to cancel a claim';
    END IF;
    -- Device goes back exactly where it was before intake.
    UPDATE public.inventory_items
       SET status = c.stock_status_before
     WHERE id = c.item_id AND status = 'in_claim';
    UPDATE public.device_claims SET
      status = 'cancelled', closed_on = public.claim_today(),
      closed_by = v_uid, cancel_reason = trim(_data->>'note'),
      updated_at = now()
     WHERE id = c.id;
    INSERT INTO public.device_claim_events
      (claim_id, event_type, status_from, status_to, decision_to,
       note, created_by)
    VALUES (c.id, 'cancelled', c.status, 'cancelled', c.decision,
            trim(_data->>'note'), v_uid);
  ELSE
    RAISE EXCEPTION 'Unknown claim action %', _action;
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (v_uid, 'update_device_claim_progress',
    jsonb_build_object('claim', c.id, 'claim_no', c.claim_no,
      'action', _action));
END $$;
REVOKE ALL ON FUNCTION
  public.update_device_claim_progress(uuid, text, jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.update_device_claim_progress(uuid, text, jsonb)
  TO authenticated;

-- ------------------------------------------------- finalize
-- Closes the claim and posts AT MOST one money leg, through
-- the existing retailer / supplier / cash subledgers.
-- _data: settlement_mode, amount, method, replacement_imei,
--        note, policy_accrual_id, supplier_id (override)
CREATE OR REPLACE FUNCTION public.finalize_device_claim(
  _claim uuid, _data jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  c public.device_claims%ROWTYPE;
  v_mode text := coalesce(nullif(_data->>'settlement_mode',''), '');
  v_amount numeric := nullif(_data->>'amount','')::numeric;
  v_method text := nullif(trim(coalesce(_data->>'method','')),'');
  v_status text;
  v_ledger uuid;
  v_supplier_entry uuid;
  v_txn uuid;
  v_repl public.inventory_items%ROWTYPE;
  v_cap numeric;
  v_already numeric;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  SELECT * INTO c FROM public.device_claims
   WHERE id = _claim FOR UPDATE;
  IF c.id IS NULL
     OR NOT public.claim_visible(v_uid, c.branch_id, c.sr_user_id) THEN
    RAISE EXCEPTION 'Claim not found';
  END IF;
  IF NOT public.claim_is_open(c.status) THEN
    RAISE EXCEPTION 'This claim is already closed (%)', c.status;
  END IF;
  IF c.decision = 'pending' THEN
    RAISE EXCEPTION 'Record the brand decision before closing';
  END IF;
  -- Money / stock-out decisions: managers only. A plain
  -- repair/rejected return may also be closed by the holding
  -- branch's manager.
  IF c.decision IN ('replacement','refund','credit_note','write_off')
     AND NOT public.claim_can_manage(v_uid) THEN
    RAISE EXCEPTION
      'Only Super Admin / Dealer Admin / Dealer Manager can close a % claim',
      c.decision;
  END IF;
  IF NOT (public.claim_can_manage(v_uid)
          OR (public.claim_has_role(v_uid, 'branch_manager')
              AND public.user_branch(v_uid) = c.branch_id)) THEN
    RAISE EXCEPTION 'Not allowed to close this claim';
  END IF;
  PERFORM set_config('app.claim_op', '1', true);
  v_amount := coalesce(v_amount, c.decision_amount);

  IF c.decision IN ('repair','rejected') THEN
    v_mode := 'repair_return';
    IF c.source_type = 'branch_stock' THEN
      UPDATE public.inventory_items SET status = 'in_stock'
       WHERE id = c.item_id AND status = 'in_claim';
      v_status := 'restocked';
    ELSE
      UPDATE public.inventory_items SET status = 'sold'
       WHERE id = c.item_id AND status = 'in_claim';
      v_status := CASE WHEN c.decision = 'rejected'
                       THEN 'rejected' ELSE 'returned' END;
    END IF;

  ELSIF c.decision = 'write_off' THEN
    v_mode := 'none';
    UPDATE public.inventory_items
       SET status = 'damaged', condition = 'dead'
     WHERE id = c.item_id AND status = 'in_claim';
    v_status := 'write_off';

  ELSIF c.decision = 'replacement' THEN
    v_mode := 'replacement';
    SELECT * INTO v_repl FROM public.inventory_items
     WHERE imei = trim(coalesce(_data->>'replacement_imei',''))
     FOR UPDATE;
    IF v_repl.id IS NULL THEN
      RAISE EXCEPTION 'Replacement IMEI not found';
    END IF;
    IF v_repl.id = c.item_id THEN
      RAISE EXCEPTION 'Replacement IMEI is the claimed device itself';
    END IF;
    IF v_repl.status <> 'in_stock' THEN
      RAISE EXCEPTION 'Replacement IMEI is % — not in stock',
        v_repl.status;
    END IF;
    IF v_repl.product_id IS DISTINCT FROM c.product_id
       AND nullif(trim(coalesce(_data->>'note','')),'') IS NULL THEN
      RAISE EXCEPTION
        'Replacement is a different model — write the reason in the note';
    END IF;
    -- Old device stays with the brand; replacement is handed
    -- over. No new sale, no ledger change: the source already
    -- paid / owes for one device and still has one device.
    UPDATE public.inventory_items SET status = 'returned'
     WHERE id = c.item_id AND status = 'in_claim';
    UPDATE public.inventory_items
       SET status = CASE WHEN c.source_type = 'branch_stock'
                         THEN 'in_stock' ELSE 'sold' END,
           branch_id = c.branch_id
     WHERE id = v_repl.id;
    v_status := 'replaced';

  ELSIF c.decision IN ('refund','credit_note') THEN
    IF v_mode = '' THEN
      v_mode := CASE
        WHEN c.decision = 'credit_note' AND c.source_type = 'retailer'
          THEN 'ledger_credit'
        WHEN c.decision = 'credit_note' THEN 'supplier_credit_note'
        ELSE 'cash_refund' END;
    END IF;
    IF v_mode NOT IN ('ledger_credit','cash_refund',
                      'supplier_credit_note') THEN
      RAISE EXCEPTION 'Invalid settlement mode %', v_mode;
    END IF;
    IF v_amount IS NULL OR v_amount <= 0 THEN
      RAISE EXCEPTION 'Enter the % amount', c.decision;
    END IF;

    IF v_mode = 'ledger_credit' THEN
      IF c.source_type <> 'retailer' OR c.assignment_id IS NULL THEN
        RAISE EXCEPTION
          'Ledger credit needs a retailer claim with an SR assignment';
      END IF;
      -- No double-count with retailer return / write-off: the
      -- credit is capped at what the retailer still owes for
      -- this device after returns and write-offs.
      SELECT coalesce(sum(credit), 0) INTO v_already
        FROM public.retailer_ledger
       WHERE sale_id = c.sale_id
         AND entry_type IN ('return','writeoff');
      v_already := v_already
        + coalesce(public.retailer_sale_written_off(c.sale_id), 0);
      v_cap := coalesce(c.sale_price, 0) - v_already;
      IF EXISTS (SELECT 1 FROM public.sales
                  WHERE id = c.sale_id AND status = 'returned') THEN
        RAISE EXCEPTION
          'This sale was already returned — no claim ledger credit';
      END IF;
      IF v_amount > v_cap THEN
        RAISE EXCEPTION
          'Claim credit % exceeds the remaining sale value % (returns/write-offs already credited)',
          v_amount, v_cap;
      END IF;
      INSERT INTO public.retailer_ledger
        (assignment_id, retailer_id, sr_user_id, branch_id,
         entry_type, debit, credit, sale_id, entry_date, note,
         created_by)
      VALUES (c.assignment_id, c.retailer_id, c.sr_user_id,
              c.branch_id, 'adjustment', 0, v_amount, c.sale_id,
              public.claim_today(),
              'DOA/warranty claim ' || c.claim_no
                || ' credit (' || c.imei || ')', v_uid)
      RETURNING id INTO v_ledger;
      PERFORM public.recompute_retailer_ledger(c.assignment_id);
      UPDATE public.inventory_items SET status = 'returned'
       WHERE id = c.item_id AND status = 'in_claim';
      v_status := 'credit_note';

    ELSIF v_mode = 'supplier_credit_note' THEN
      c.supplier_id := coalesce(
        nullif(_data->>'supplier_id','')::uuid, c.supplier_id);
      IF c.supplier_id IS NULL THEN
        RAISE EXCEPTION
          'No supplier is linked to this device — pick the supplier for the credit note';
      END IF;
      IF EXISTS (SELECT 1 FROM public.supplier_account_entries e
                  WHERE e.supplier_id = c.supplier_id
                    AND e.kind = 'credit_note'
                    AND e.reference = c.claim_no) THEN
        RAISE EXCEPTION
          'A supplier credit note for % already exists', c.claim_no;
      END IF;
      INSERT INTO public.supplier_account_entries
        (supplier_id, branch_id, kind, amount, method, status,
         reference, entry_date, note, created_by)
      VALUES (c.supplier_id, c.branch_id, 'credit_note', v_amount,
              'bank', 'cleared', c.claim_no, public.claim_today(),
              'DOA/warranty claim ' || c.claim_no || ' (' || c.imei
                || coalesce(', RMA ' || c.rma_no, '') || ')', v_uid)
      RETURNING id INTO v_supplier_entry;
      PERFORM public.supplier_apply_entry(v_supplier_entry);
      UPDATE public.inventory_items SET status = 'returned'
       WHERE id = c.item_id AND status = 'in_claim';
      v_status := 'credit_note';

    ELSE -- cash_refund, through the existing cash book only
      IF v_method IS NULL OR v_method NOT IN
         ('cash','bkash','nagad','bank','cheque','rocket','card',
          'online') THEN
        RAISE EXCEPTION 'Pick how the refund was paid';
      END IF;
      v_cap := CASE WHEN c.source_type = 'branch_stock'
                    THEN coalesce(c.purchase_cost, v_amount)
                    ELSE coalesce(c.sale_price, v_amount) END;
      IF v_amount > v_cap THEN
        RAISE EXCEPTION 'Refund % exceeds the device value %',
          v_amount, v_cap;
      END IF;
      INSERT INTO public.transactions
        (branch_id, kind, category, amount, note, ref_id,
         created_by, method, reference)
      VALUES (c.branch_id, 'expense',
              'DOA / warranty claim refund', v_amount,
              'Claim ' || c.claim_no || ' refund (' || c.imei || ')',
              c.id, v_uid, v_method, c.claim_no)
      RETURNING id INTO v_txn;
      UPDATE public.inventory_items SET status = 'returned'
       WHERE id = c.item_id AND status = 'in_claim';
      v_status := 'refunded';
    END IF;
  END IF;

  UPDATE public.device_claims SET
    status = v_status, settlement_mode = v_mode,
    decision_amount = coalesce(v_amount, decision_amount),
    replacement_item_id = v_repl.id,
    replacement_imei = v_repl.imei,
    retailer_ledger_id = v_ledger,
    supplier_entry_id = v_supplier_entry,
    supplier_id = coalesce(c.supplier_id, supplier_id),
    refund_transaction_id = v_txn,
    policy_accrual_id = coalesce(
      nullif(_data->>'policy_accrual_id','')::uuid,
      policy_accrual_id),
    closed_on = public.claim_today(), closed_by = v_uid,
    updated_at = now()
   WHERE id = c.id;
  INSERT INTO public.device_claim_events
    (claim_id, event_type, status_from, status_to,
     decision_from, decision_to, note, amount, created_by)
  VALUES (c.id, 'finalized', c.status, v_status, c.decision,
          c.decision,
          nullif(trim(coalesce(_data->>'note','')),''),
          v_amount, v_uid);
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (v_uid, 'finalize_device_claim',
    jsonb_build_object('claim', c.id, 'claim_no', c.claim_no,
      'decision', c.decision, 'settlement_mode', v_mode,
      'amount', v_amount, 'status', v_status));
  RETURN jsonb_build_object('claim_id', c.id, 'claim_no', c.claim_no,
    'status', v_status, 'settlement_mode', v_mode,
    'amount', v_amount);
END $$;
REVOKE ALL ON FUNCTION public.finalize_device_claim(uuid, jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finalize_device_claim(uuid, jsonb)
  TO authenticated;

-- ------------------------------------------------- reads (masked)
CREATE OR REPLACE FUNCTION public.claim_row_json(
  c public.device_claims, _can_cost boolean)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT jsonb_build_object(
    'id', c.id, 'claim_no', c.claim_no,
    'claim_type', c.claim_type, 'source_type', c.source_type,
    'status', c.status, 'decision', c.decision,
    'branch_id', c.branch_id,
    'branch_name', (SELECT name FROM public.branches
                     WHERE id = c.branch_id),
    'item_id', c.item_id, 'imei', c.imei, 'imei2', c.imei2,
    'product_id', c.product_id, 'brand', c.brand,
    'product_label', c.product_label,
    'retailer_id', c.retailer_id,
    'retailer_name', (SELECT shop_name FROM public.retailers
                       WHERE id = c.retailer_id),
    'retailer_phone', (SELECT phone FROM public.retailers
                        WHERE id = c.retailer_id),
    'assignment_id', c.assignment_id, 'sr_user_id', c.sr_user_id,
    'sr_name', (SELECT full_name FROM public.profiles
                 WHERE id = c.sr_user_id),
    'customer_id', c.customer_id,
    'contact_name', c.contact_name, 'contact_phone', c.contact_phone,
    'sale_id', c.sale_id, 'invoice_no', c.invoice_no,
    'sale_date', c.sale_date, 'sale_price', c.sale_price,
    'supplier_id', c.supplier_id,
    'supplier_name', (SELECT name FROM public.suppliers
                       WHERE id = c.supplier_id),
    'purchase_cost', CASE WHEN _can_cost THEN c.purchase_cost
                          ELSE NULL END,
    'warranty_months', c.warranty_months,
    'warranty_start', c.warranty_start,
    'warranty_end', c.warranty_end,
    'warranty_status', c.warranty_status)
  || jsonb_build_object(
    'problem', c.problem, 'diagnosis', c.diagnosis,
    'accessories', c.accessories, 'photo_urls', c.photo_urls,
    'received_on', c.received_on,
    'expected_return_date', c.expected_return_date,
    'sent_to', c.sent_to, 'rma_no', c.rma_no, 'sent_on', c.sent_on,
    'decision_on', c.decision_on,
    'decision_amount', c.decision_amount,
    'decision_note', c.decision_note,
    'settlement_mode', c.settlement_mode,
    'replacement_imei', c.replacement_imei,
    'policy_accrual_id', c.policy_accrual_id,
    'closed_on', c.closed_on, 'cancel_reason', c.cancel_reason,
    'age_days', CASE WHEN public.claim_is_open(c.status)
      THEN public.claim_today() - c.received_on ELSE NULL END,
    'overdue', public.claim_is_open(c.status) AND (
      (c.expected_return_date IS NOT NULL
        AND c.expected_return_date < public.claim_today())
      OR (c.expected_return_date IS NULL
        AND public.claim_today() - c.received_on > 14)),
    'turnaround_days', CASE WHEN c.closed_on IS NOT NULL
      THEN c.closed_on - c.received_on ELSE NULL END,
    'created_at', c.created_at)
$$;
REVOKE ALL ON FUNCTION
  public.claim_row_json(public.device_claims, boolean)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_device_claims(
  _status text DEFAULT NULL, _brand text DEFAULT NULL,
  _search text DEFAULT NULL, _from date DEFAULT NULL,
  _to date DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_cost boolean;
  v_rows jsonb;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  v_cost := public.claim_can_see_cost(v_uid);
  SELECT coalesce(jsonb_agg(
           public.claim_row_json(c, v_cost)
           ORDER BY c.received_on DESC, c.created_at DESC),
         '[]'::jsonb)
    INTO v_rows
    FROM public.device_claims c
   WHERE public.claim_visible(v_uid, c.branch_id, c.sr_user_id)
     AND (_status IS NULL OR _status = ''
          OR (_status = 'open' AND public.claim_is_open(c.status))
          OR (_status = 'overdue' AND public.claim_is_open(c.status)
              AND ((c.expected_return_date IS NOT NULL
                    AND c.expected_return_date < public.claim_today())
                   OR (c.expected_return_date IS NULL
                    AND public.claim_today() - c.received_on > 14)))
          OR c.status = _status)
     AND (_brand IS NULL OR _brand = ''
          OR lower(c.brand) = lower(_brand))
     AND (_from IS NULL OR c.received_on >= _from)
     AND (_to IS NULL OR c.received_on <= _to)
     AND (_search IS NULL OR _search = ''
          OR c.imei ILIKE '%' || _search || '%'
          OR c.claim_no ILIKE '%' || _search || '%'
          OR coalesce(c.rma_no,'') ILIKE '%' || _search || '%'
          OR coalesce(c.invoice_no,'') ILIKE '%' || _search || '%'
          OR c.product_label ILIKE '%' || _search || '%');
  RETURN jsonb_build_object(
    'can_manage', public.claim_can_manage(v_uid),
    'can_see_cost', v_cost,
    'is_sr', public.claim_has_role(v_uid, 'sr'),
    'is_branch_manager',
      public.claim_has_role(v_uid, 'branch_manager'),
    'rows', v_rows);
END $$;
REVOKE ALL ON FUNCTION
  public.get_device_claims(text, text, text, date, date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.get_device_claims(text, text, text, date, date)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.get_device_claim(_claim uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  c public.device_claims%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.device_claims WHERE id = _claim;
  IF c.id IS NULL
     OR NOT public.claim_visible(v_uid, c.branch_id, c.sr_user_id) THEN
    RAISE EXCEPTION 'Claim not found';
  END IF;
  RETURN jsonb_build_object(
    'claim', public.claim_row_json(c, public.claim_can_see_cost(v_uid)),
    'can_manage', public.claim_can_manage(v_uid),
    'events', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'id', e.id, 'event_type', e.event_type,
               'status_from', e.status_from,
               'status_to', e.status_to,
               'decision_from', e.decision_from,
               'decision_to', e.decision_to, 'note', e.note,
               'amount', e.amount, 'created_by', e.created_by,
               'created_by_name', (SELECT full_name
                                     FROM public.profiles
                                    WHERE id = e.created_by),
               'created_at', e.created_at)
             ORDER BY e.created_at, e.id)
        FROM public.device_claim_events e
       WHERE e.claim_id = c.id), '[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION public.get_device_claim(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_device_claim(uuid)
  TO authenticated;

-- ------------------------------------------------- reports
CREATE OR REPLACE FUNCTION public.claim_reports(
  _from date DEFAULT NULL, _to date DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_from date := coalesce(_from, public.claim_today() - 365);
  v_to date := coalesce(_to, public.claim_today());
  v_cost boolean := public.claim_can_see_cost(v_uid);
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  RETURN (
  WITH vis AS (
    SELECT c.* FROM public.device_claims c
     WHERE public.claim_visible(v_uid, c.branch_id, c.sr_user_id)
  ), period AS (
    SELECT * FROM vis WHERE received_on BETWEEN v_from AND v_to
  ), open_claims AS (
    SELECT * FROM vis WHERE public.claim_is_open(status)
  )
  SELECT jsonb_build_object(
    'from', v_from, 'to', v_to, 'can_see_cost', v_cost,
    'open_count', (SELECT count(*) FROM open_claims),
    'overdue_count', (SELECT count(*) FROM open_claims
      WHERE (expected_return_date IS NOT NULL
             AND expected_return_date < public.claim_today())
         OR (expected_return_date IS NULL
             AND public.claim_today() - received_on > 14)),
    'open_value', (SELECT coalesce(sum(coalesce(sale_price,
        CASE WHEN v_cost THEN purchase_cost END, 0)), 0)
      FROM open_claims),
    'ageing', (SELECT jsonb_build_object(
        'd0_7', count(*) FILTER (
          WHERE public.claim_today() - received_on <= 7),
        'd8_14', count(*) FILTER (
          WHERE public.claim_today() - received_on BETWEEN 8 AND 14),
        'd15_30', count(*) FILTER (
          WHERE public.claim_today() - received_on BETWEEN 15 AND 30),
        'd30_plus', count(*) FILTER (
          WHERE public.claim_today() - received_on > 30))
      FROM open_claims),
    'open_by_brand', coalesce((SELECT jsonb_agg(x ORDER BY x->>'brand')
      FROM (SELECT jsonb_build_object('brand', brand,
              'open', count(*),
              'overdue', count(*) FILTER (WHERE
                (expected_return_date IS NOT NULL
                 AND expected_return_date < public.claim_today())
                OR (expected_return_date IS NULL
                 AND public.claim_today() - received_on > 14)),
              'value', coalesce(sum(coalesce(sale_price,
                CASE WHEN v_cost THEN purchase_cost END, 0)), 0)) x
              FROM open_claims GROUP BY brand) s), '[]'::jsonb),
    'open_by_retailer', coalesce((
      SELECT jsonb_agg(x ORDER BY (x->>'open')::int DESC)
      FROM (SELECT jsonb_build_object(
              'retailer_id', o.retailer_id,
              'retailer_name', (SELECT shop_name FROM public.retailers
                                 WHERE id = o.retailer_id),
              'open', count(*)) x
              FROM open_claims o WHERE o.retailer_id IS NOT NULL
             GROUP BY o.retailer_id) s), '[]'::jsonb),
    'open_by_sr', coalesce((
      SELECT jsonb_agg(x ORDER BY (x->>'open')::int DESC)
      FROM (SELECT jsonb_build_object(
              'sr_user_id', o.sr_user_id,
              'sr_name', (SELECT full_name FROM public.profiles
                           WHERE id = o.sr_user_id),
              'open', count(*)) x
              FROM open_claims o WHERE o.sr_user_id IS NOT NULL
             GROUP BY o.sr_user_id) s), '[]'::jsonb),
    'by_type', coalesce((SELECT jsonb_agg(x)
      FROM (SELECT jsonb_build_object('claim_type', claim_type,
              'count', count(*)) x
              FROM period GROUP BY claim_type) s), '[]'::jsonb),
    'by_decision', coalesce((SELECT jsonb_agg(x)
      FROM (SELECT jsonb_build_object('decision', decision,
              'count', count(*),
              'amount', coalesce(sum(decision_amount), 0)) x
              FROM period WHERE decision <> 'pending'
             GROUP BY decision) s), '[]'::jsonb),
    -- DOA rate by model: DOA claims in period / devices of that
    -- model sold in period. Visibility: an SR/branch manager
    -- only counts sales they may see (their own / their branch).
    'doa_by_model', coalesce((
      SELECT jsonb_agg(x ORDER BY (x->>'doa_rate_pct')::numeric DESC)
      FROM (
        SELECT jsonb_build_object(
          'brand', p.brand, 'product_label',
            trim(p.brand || ' ' || p.model
                 || coalesce(' ' || p.variant, '')),
          'doa_claims', coalesce(d.n, 0),
          'sold_qty', coalesce(s.n, 0),
          'doa_rate_pct', CASE WHEN coalesce(s.n, 0) = 0 THEN 0
            ELSE round(coalesce(d.n, 0) * 100.0 / s.n, 2) END) x
        FROM public.products p
        LEFT JOIN (SELECT product_id, count(*) n FROM period
                    WHERE claim_type = 'doa'
                    GROUP BY product_id) d ON d.product_id = p.id
        LEFT JOIN (
          SELECT i.product_id, count(*) n
            FROM public.sale_items si
            JOIN public.sales sa ON sa.id = si.sale_id
            JOIN public.inventory_items i ON i.id = si.item_id
           WHERE sa.status = 'completed'
             AND (sa.created_at AT TIME ZONE 'Asia/Dhaka')::date
                 BETWEEN v_from AND v_to
             AND (public.claim_can_view_all(v_uid)
                  OR (public.claim_has_role(v_uid, 'sr')
                      AND sa.sr_user_id = v_uid)
                  OR (public.claim_has_role(v_uid, 'branch_manager')
                      AND sa.branch_id = public.user_branch(v_uid)))
           GROUP BY i.product_id) s ON s.product_id = p.id
        WHERE coalesce(d.n, 0) > 0 OR coalesce(s.n, 0) > 0
      ) t), '[]'::jsonb),
    'turnaround_by_brand', coalesce((
      SELECT jsonb_agg(x ORDER BY x->>'brand')
      FROM (SELECT jsonb_build_object('brand', brand,
              'closed', count(*),
              'avg_days', round(avg(closed_on - received_on)::numeric, 1),
              'max_days', max(closed_on - received_on)) x
              FROM period
             WHERE closed_on IS NOT NULL AND status <> 'cancelled'
             GROUP BY brand) s), '[]'::jsonb),
    'turnaround_overall', (
      SELECT jsonb_build_object('closed', count(*),
        'avg_days', coalesce(
          round(avg(closed_on - received_on)::numeric, 1), 0))
        FROM period
       WHERE closed_on IS NOT NULL AND status <> 'cancelled')
  ));
END $$;
REVOKE ALL ON FUNCTION public.claim_reports(date, date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_reports(date, date)
  TO authenticated;

-- ------------------------------------------- accounting (keys only)
-- Wrap acct_subledger_totals: existing totals are NOT changed
-- (claim money already flows through retailer/supplier/cash
-- subledgers exactly once); claim visibility keys are added.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'acct_subledger_totals_0116_inner') THEN
    ALTER FUNCTION public.acct_subledger_totals(date, date, uuid)
      RENAME TO acct_subledger_totals_0116_inner;
  END IF;
END $$;
REVOKE ALL ON FUNCTION
  public.acct_subledger_totals_0116_inner(date, date, uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.acct_subledger_totals(
  _from date, _to date, _branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v jsonb;
  v_to date := coalesce(_to, public.claim_today());
BEGIN
  v := public.acct_subledger_totals_0116_inner(_from, _to, _branch);
  RETURN v || jsonb_build_object(
    'claim_open_count', (SELECT count(*) FROM public.device_claims c
      WHERE public.claim_is_open(c.status)
        AND c.received_on <= v_to
        AND (_branch IS NULL OR c.branch_id = _branch)),
    'claim_open_value', (SELECT coalesce(
        sum(coalesce(c.decision_amount, c.purchase_cost,
                     c.sale_price, 0)), 0)
      FROM public.device_claims c
      WHERE public.claim_is_open(c.status)
        AND c.received_on <= v_to
        AND (_branch IS NULL OR c.branch_id = _branch)),
    'claim_refunds_period', (SELECT coalesce(sum(t.amount), 0)
      FROM public.transactions t
      WHERE t.kind = 'expense'
        AND t.category = 'DOA / warranty claim refund'
        AND (_branch IS NULL OR t.branch_id = _branch)
        AND (t.created_at AT TIME ZONE 'Asia/Dhaka')::date
            BETWEEN coalesce(_from, '2000-01-01'::date) AND v_to));
END $$;
REVOKE ALL ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  TO authenticated;

-- ------------------------------------------------- backup allowlist
-- 103 tables (101 + device_claims + device_claim_events).
-- FK order: claims after branches/items/products/retailers/
-- assignments/profiles/customers/sales/purchases/suppliers/
-- supplier entries/retailer ledger/transactions/policy
-- accruals (all earlier); events after claims.
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'customer_due_obligations', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'chat_conversation_members', 'chat_call_signals'] $$;

-- ------------------------------------------------------------ guard
DO $$
DECLARE v_count integer;
BEGIN
  SELECT count(*) INTO v_count
    FROM unnest(public.backup_v2_tables()) AS t;
  IF v_count <> 103 THEN
    RAISE EXCEPTION '0116 NOT APPLIED: backup tables % <> 103',
      v_count;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('lookup_claim_imei', 'create_device_claim',
          'update_device_claim_progress', 'finalize_device_claim',
          'get_device_claims', 'get_device_claim', 'claim_reports',
          'acct_subledger_totals_0116_inner')
      GROUP BY n.nspname HAVING count(*) = 8) THEN
    RAISE EXCEPTION '0116 NOT APPLIED: missing 0116 RPCs';
  END IF;
  IF has_function_privilege('anon',
       'public.create_device_claim(jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.acct_subledger_totals_0116_inner(date,date,uuid)',
       'EXECUTE') THEN
    RAISE EXCEPTION '0116 NOT APPLIED: privileges wrong';
  END IF;
  RAISE NOTICE '0116 guard: DOA/warranty claim 360 present, backup 103 tables';
END $$;
