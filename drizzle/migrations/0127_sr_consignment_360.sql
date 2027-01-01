-- 0127 — SR consignment / van-sales 360 (Central Dealer House).
--
-- User model (voice call 2027-01-02): an SR first takes goods from
-- Central Dealer House into his own custody, sells to retailers on
-- route, returns unsold goods, gives account of sold goods and
-- deposits the money; whatever remains unpaid stays as RETAILER due.
-- "Three sixty degree fully featured", with quantity AND taka value
-- for every category in one settlement summary: issued, sold,
-- returned, deposited by method, retailer due remaining, discount,
-- still in hand, shortage/damage.
--
-- Accounting integrity:
--   * Issue / return / in-hand: NO sale, NO P&L. Phone stock moves
--     in_stock -> with_sr (branch stays the dealer house, so the
--     goods are still house-owned; available house stock excludes
--     custody, total owned includes it). Accessory qty leaves
--     accessory_stock through an 'out' movement and returns 'in'.
--   * Route sale: phones go through the EXISTING
--     create_retailer_credit_sale RPC (retailer ledger, credit
--     limit/overdue/override, price-list minimum check, atomic
--     policy accrual) with paid = 0: money the retailer handed the
--     SR is recorded as received_now on the consignment sale, NOT
--     as house cash, until the SR deposits it at settlement.
--     Accessory lines create a retailer_credit sales row + ledger
--     debit + an accessory 'sale' movement (COGS) with no cash
--     transaction, so revenue/receivable/COGS each land once.
--   * Deposit: the EXISTING record_retailer_collection RPC (FIFO /
--     manual allocation, cheque pending until clear, bounce voids,
--     commission accrues on collection — the existing rule).
--     Only cash counts as cash; method is recorded as deposited.
--   * Shortage/damage: SR liability rows, manager acceptance with
--     reason, NO automatic salary/commission deduction.
--   * Reversal: Super Admin void of a consignment sale / deposit
--     reuses delete_retailer_credit_sale / delete_retailer_collection
--     and puts phones back into SR custody; issue cancel restores
--     house stock. Nothing double-counts stock or money.
--
-- Roles: dealer approvers (super_admin/dealer_admin/dealer_manager)
-- manage; SR sees and sells only own custody and own retailers;
-- accountant/auditor/owner read the complete picture (owner via the
-- menu gate, like sales orders); branch manager / sales get
-- nothing. Cost/dealer price never leaves the server for SR.
-- Accounts / Daily Cash untouched. Additive only.

-- ------------------------------------------------------------ tables
CREATE TABLE IF NOT EXISTS public.sr_consignment_issues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  challan_no text NOT NULL UNIQUE DEFAULT
    ('SRCH-' || to_char(now(), 'YYMMDD') || '-'
     || substr(gen_random_uuid()::text, 1, 8)),
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  sr_user_id uuid NOT NULL REFERENCES public.profiles(id),
  brand text NOT NULL,
  status text NOT NULL DEFAULT 'issued'
    CHECK (status IN ('issued','partially_settled','settled',
                      'cancelled')),
  issued_on date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  approved_by uuid,
  approved_at timestamptz,
  acknowledged_by uuid,
  acknowledged_at timestamptz,
  cancelled_by uuid,
  cancelled_at timestamptz,
  cancel_reason text,
  note text,
  client_ref uuid UNIQUE,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sr_consignment_issues_sr
  ON public.sr_consignment_issues (sr_user_id, issued_on DESC);
CREATE INDEX IF NOT EXISTS idx_sr_consignment_issues_status
  ON public.sr_consignment_issues (status, issued_on DESC);

CREATE TABLE IF NOT EXISTS public.sr_consignment_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_id uuid NOT NULL
    REFERENCES public.sr_consignment_issues(id) ON DELETE CASCADE,
  sr_user_id uuid NOT NULL REFERENCES public.profiles(id),
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  brand text NOT NULL,
  kind text NOT NULL DEFAULT 'phone'
    CHECK (kind IN ('phone','accessory')),
  item_id uuid REFERENCES public.inventory_items(id),
  product_id uuid NOT NULL REFERENCES public.products(id),
  product_label text NOT NULL,
  imei text,
  qty_issued integer NOT NULL CHECK (qty_issued > 0),
  qty_sold integer NOT NULL DEFAULT 0 CHECK (qty_sold >= 0),
  qty_returned integer NOT NULL DEFAULT 0 CHECK (qty_returned >= 0),
  qty_shortage integer NOT NULL DEFAULT 0 CHECK (qty_shortage >= 0),
  qty_damaged integer NOT NULL DEFAULT 0 CHECK (qty_damaged >= 0),
  unit_price numeric(14,2) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  sold_value numeric(14,2) NOT NULL DEFAULT 0 CHECK (sold_value >= 0),
  status text NOT NULL DEFAULT 'with_sr'
    CHECK (status IN ('with_sr','partially_settled','sold',
                      'returned','shortage','damaged','closed',
                      'cancelled')),
  sale_id uuid REFERENCES public.sales(id) ON DELETE SET NULL,
  assignment_id uuid
    REFERENCES public.retailer_sr_assignments(id) ON DELETE SET NULL,
  retailer_id uuid REFERENCES public.retailers(id) ON DELETE SET NULL,
  sold_on date,
  returned_at timestamptz,
  shortage_reason text,
  damage_note text,
  damage_photo_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (qty_sold + qty_returned + qty_shortage + qty_damaged
         <= qty_issued),
  CHECK ((kind = 'phone' AND item_id IS NOT NULL AND qty_issued = 1)
         OR (kind = 'accessory' AND item_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_sr_consignment_lines_issue
  ON public.sr_consignment_lines (issue_id);
CREATE INDEX IF NOT EXISTS idx_sr_consignment_lines_sr_status
  ON public.sr_consignment_lines (sr_user_id, status);
CREATE INDEX IF NOT EXISTS idx_sr_consignment_lines_item
  ON public.sr_consignment_lines (item_id)
  WHERE item_id IS NOT NULL;
-- One phone can sit in only one SR's custody at a time.
CREATE UNIQUE INDEX IF NOT EXISTS uq_sr_consignment_custody_item
  ON public.sr_consignment_lines (item_id)
  WHERE item_id IS NOT NULL
    AND qty_sold + qty_returned + qty_shortage + qty_damaged
        < qty_issued
    AND status NOT IN ('cancelled','closed');

CREATE TABLE IF NOT EXISTS public.sr_consignment_sales (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sr_user_id uuid NOT NULL REFERENCES public.profiles(id),
  assignment_id uuid NOT NULL
    REFERENCES public.retailer_sr_assignments(id),
  retailer_id uuid NOT NULL REFERENCES public.retailers(id),
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  brand text NOT NULL,
  sale_id uuid REFERENCES public.sales(id) ON DELETE SET NULL,
  accessory_sale_id uuid REFERENCES public.sales(id)
    ON DELETE SET NULL,
  invoice_no text,
  accessory_invoice_no text,
  qty integer NOT NULL DEFAULT 0 CHECK (qty >= 0),
  gross_value numeric(14,2) NOT NULL DEFAULT 0,
  discount numeric(14,2) NOT NULL DEFAULT 0,
  total numeric(14,2) NOT NULL DEFAULT 0,
  received_now numeric(14,2) NOT NULL DEFAULT 0
    CHECK (received_now >= 0),
  received_method text,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','void')),
  settlement_id uuid,
  client_ref uuid UNIQUE,
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sr_consignment_sales_sr
  ON public.sr_consignment_sales (sr_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sr_consignment_sales_assignment
  ON public.sr_consignment_sales (assignment_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.sr_consignment_settlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_no text NOT NULL UNIQUE DEFAULT
    ('SRST-' || to_char(now(), 'YYMMDD') || '-'
     || substr(gen_random_uuid()::text, 1, 8)),
  sr_user_id uuid NOT NULL REFERENCES public.profiles(id),
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','closed','cancelled')),
  opened_on date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  opened_by uuid,
  closed_by uuid,
  closed_at timestamptz,
  summary jsonb,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sr_consignment_settlements_sr
  ON public.sr_consignment_settlements (sr_user_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sr_consignment_one_open_settlement
  ON public.sr_consignment_settlements (sr_user_id)
  WHERE status = 'open';

ALTER TABLE public.sr_consignment_sales
  DROP CONSTRAINT IF EXISTS sr_consignment_sales_settlement_fk;
ALTER TABLE public.sr_consignment_sales
  ADD CONSTRAINT sr_consignment_sales_settlement_fk
  FOREIGN KEY (settlement_id)
  REFERENCES public.sr_consignment_settlements(id)
  ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS public.sr_consignment_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_id uuid
    REFERENCES public.sr_consignment_settlements(id)
    ON DELETE SET NULL,
  sr_user_id uuid NOT NULL REFERENCES public.profiles(id),
  assignment_id uuid NOT NULL
    REFERENCES public.retailer_sr_assignments(id),
  retailer_id uuid NOT NULL REFERENCES public.retailers(id),
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  method text NOT NULL CHECK (method IN
    ('cash','bkash','nagad','bank','cheque','rocket','card',
     'online')),
  reference text,
  cheque_no text,
  cheque_date date,
  collection_id uuid REFERENCES public.retailer_collections(id)
    ON DELETE SET NULL,
  receipt_no text,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','void')),
  deposited_on date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sr_consignment_deposits_sr
  ON public.sr_consignment_deposits (sr_user_id, deposited_on DESC);
CREATE INDEX IF NOT EXISTS idx_sr_consignment_deposits_settlement
  ON public.sr_consignment_deposits (settlement_id);

CREATE TABLE IF NOT EXISTS public.sr_liabilities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sr_user_id uuid NOT NULL REFERENCES public.profiles(id),
  issue_id uuid REFERENCES public.sr_consignment_issues(id)
    ON DELETE SET NULL,
  line_id uuid REFERENCES public.sr_consignment_lines(id)
    ON DELETE SET NULL,
  settlement_id uuid
    REFERENCES public.sr_consignment_settlements(id)
    ON DELETE SET NULL,
  kind text NOT NULL CHECK (kind IN
    ('shortage','damage','cash_shortage')),
  qty integer NOT NULL DEFAULT 0 CHECK (qty >= 0),
  amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','accepted','settled','void')),
  reason text,
  accepted_by uuid,
  accepted_at timestamptz,
  settled_by uuid,
  settled_at timestamptz,
  settle_note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sr_liabilities_sr
  ON public.sr_liabilities (sr_user_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.sr_consignment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_id uuid REFERENCES public.sr_consignment_issues(id)
    ON DELETE CASCADE,
  line_id uuid REFERENCES public.sr_consignment_lines(id)
    ON DELETE CASCADE,
  settlement_id uuid
    REFERENCES public.sr_consignment_settlements(id)
    ON DELETE SET NULL,
  sr_user_id uuid,
  event_type text NOT NULL CHECK (event_type IN
    ('issued','acknowledged','sold','returned','deposited',
     'shortage','damage','settlement_opened','settlement_closed',
     'cancelled','voided','liability_accepted','liability_settled',
     'liability_decided')),
  qty integer NOT NULL DEFAULT 0,
  value numeric(14,2) NOT NULL DEFAULT 0,
  note text,
  details jsonb,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sr_consignment_events_issue
  ON public.sr_consignment_events (issue_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sr_consignment_events_sr
  ON public.sr_consignment_events (sr_user_id, created_at DESC);

-- Custody is a stock status of its own: not saleable from the
-- house, not sold, still house-owned at the dealer-house branch.
ALTER TABLE public.inventory_items
  DROP CONSTRAINT IF EXISTS inventory_items_status_check;
ALTER TABLE public.inventory_items
  ADD CONSTRAINT inventory_items_status_check
  CHECK (status IN ('in_stock','in_transit','sold','returned',
                    'damaged','lost','in_claim','with_sr'));

-- ------------------------------------------------------------ helpers
CREATE OR REPLACE FUNCTION public.consignment_can_manage(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT public.is_dealer_approver(_uid)
$$;
REVOKE ALL ON FUNCTION public.consignment_can_manage(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.consignment_can_manage(uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.consignment_can_read_all(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
     WHERE user_id = _uid
       AND role IN ('super_admin','dealer_admin','dealer_manager',
                    'accountant','auditor','owner'))
$$;
REVOKE ALL ON FUNCTION public.consignment_can_read_all(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.consignment_can_read_all(uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.consignment_today()
RETURNS date LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT public.retailer_dhaka_today()
$$;
REVOKE ALL ON FUNCTION public.consignment_today()
  FROM PUBLIC, anon, authenticated;

-- Retailer price in force today (price list), else catalogue price.
CREATE OR REPLACE FUNCTION public.consignment_unit_price(_product uuid)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT coalesce(
    (SELECT pp.retailer_price FROM public.product_prices pp
      WHERE pp.product_id = _product
        AND pp.effective_from <= public.price_today()
      ORDER BY pp.effective_from DESC, pp.created_at DESC
      LIMIT 1),
    (SELECT p.sale_price FROM public.products p WHERE p.id = _product),
    0)
$$;
REVOKE ALL ON FUNCTION public.consignment_unit_price(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.consignment_line_in_hand(
  l public.sr_consignment_lines)
RETURNS integer LANGUAGE sql IMMUTABLE AS $$
  SELECT l.qty_issued - l.qty_sold - l.qty_returned
         - l.qty_shortage - l.qty_damaged
$$;
REVOKE ALL ON FUNCTION public.consignment_line_in_hand(
  public.sr_consignment_lines) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.consignment_refresh_issue(_issue uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_in_hand integer; v_any boolean;
BEGIN
  SELECT coalesce(sum(public.consignment_line_in_hand(l)), 0),
         bool_or(l.qty_sold + l.qty_returned + l.qty_shortage
                 + l.qty_damaged > 0)
    INTO v_in_hand, v_any
    FROM public.sr_consignment_lines l WHERE l.issue_id = _issue;
  UPDATE public.sr_consignment_issues
     SET status = CASE
           WHEN status = 'cancelled' THEN status
           WHEN coalesce(v_in_hand, 0) = 0 THEN 'settled'
           WHEN coalesce(v_any, false) THEN 'partially_settled'
           ELSE 'issued' END,
         updated_at = now()
   WHERE id = _issue;
END $$;
REVOKE ALL ON FUNCTION public.consignment_refresh_issue(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.consignment_refresh_line(_line uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  UPDATE public.sr_consignment_lines l
     SET status = CASE
           WHEN l.status = 'cancelled' THEN l.status
           WHEN public.consignment_line_in_hand(l) > 0
                AND l.qty_sold + l.qty_returned + l.qty_shortage
                    + l.qty_damaged > 0
             THEN 'partially_settled'
           WHEN public.consignment_line_in_hand(l) > 0 THEN 'with_sr'
           WHEN l.qty_sold = l.qty_issued THEN 'sold'
           WHEN l.qty_returned = l.qty_issued THEN 'returned'
           WHEN l.qty_shortage = l.qty_issued THEN 'shortage'
           WHEN l.qty_damaged = l.qty_issued THEN 'damaged'
           ELSE 'closed' END,
         updated_at = now()
   WHERE l.id = _line;
END $$;
REVOKE ALL ON FUNCTION public.consignment_refresh_line(uuid)
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------ RLS
ALTER TABLE public.sr_consignment_issues ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sr_consignment_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sr_consignment_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sr_consignment_settlements
  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sr_consignment_deposits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sr_liabilities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sr_consignment_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.sr_consignment_issues,
  public.sr_consignment_lines, public.sr_consignment_sales,
  public.sr_consignment_settlements, public.sr_consignment_deposits,
  public.sr_liabilities, public.sr_consignment_events
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.sr_consignment_issues,
  public.sr_consignment_lines, public.sr_consignment_sales,
  public.sr_consignment_settlements, public.sr_consignment_deposits,
  public.sr_liabilities, public.sr_consignment_events
  TO authenticated;
GRANT ALL ON public.sr_consignment_issues,
  public.sr_consignment_lines, public.sr_consignment_sales,
  public.sr_consignment_settlements, public.sr_consignment_deposits,
  public.sr_liabilities, public.sr_consignment_events
  TO service_role;

DROP POLICY IF EXISTS sr_consignment_issues_read
  ON public.sr_consignment_issues;
CREATE POLICY sr_consignment_issues_read
  ON public.sr_consignment_issues FOR SELECT TO authenticated
  USING (public.consignment_can_read_all(auth.uid())
         OR sr_user_id = auth.uid());
DROP POLICY IF EXISTS sr_consignment_lines_read
  ON public.sr_consignment_lines;
CREATE POLICY sr_consignment_lines_read
  ON public.sr_consignment_lines FOR SELECT TO authenticated
  USING (public.consignment_can_read_all(auth.uid())
         OR sr_user_id = auth.uid());
DROP POLICY IF EXISTS sr_consignment_sales_read
  ON public.sr_consignment_sales;
CREATE POLICY sr_consignment_sales_read
  ON public.sr_consignment_sales FOR SELECT TO authenticated
  USING (public.consignment_can_read_all(auth.uid())
         OR sr_user_id = auth.uid());
DROP POLICY IF EXISTS sr_consignment_settlements_read
  ON public.sr_consignment_settlements;
CREATE POLICY sr_consignment_settlements_read
  ON public.sr_consignment_settlements FOR SELECT TO authenticated
  USING (public.consignment_can_read_all(auth.uid())
         OR sr_user_id = auth.uid());
DROP POLICY IF EXISTS sr_consignment_deposits_read
  ON public.sr_consignment_deposits;
CREATE POLICY sr_consignment_deposits_read
  ON public.sr_consignment_deposits FOR SELECT TO authenticated
  USING (public.consignment_can_read_all(auth.uid())
         OR sr_user_id = auth.uid());
DROP POLICY IF EXISTS sr_liabilities_read ON public.sr_liabilities;
CREATE POLICY sr_liabilities_read ON public.sr_liabilities
  FOR SELECT TO authenticated
  USING (public.consignment_can_read_all(auth.uid())
         OR sr_user_id = auth.uid());
DROP POLICY IF EXISTS sr_consignment_events_read
  ON public.sr_consignment_events;
CREATE POLICY sr_consignment_events_read
  ON public.sr_consignment_events FOR SELECT TO authenticated
  USING (public.consignment_can_read_all(auth.uid())
         OR sr_user_id = auth.uid());

-- A custody phone cannot leave through any other path (POS,
-- direct retailer sale, transfer, claim): only the consignment
-- RPCs (app.sr_consignment_op = '1') may move it.
CREATE OR REPLACE FUNCTION public.guard_sr_consignment_stock()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NOT NULL
     AND coalesce(current_setting('app.sr_consignment_op', true), '')
           <> '1'
     AND OLD.status = 'with_sr'
     AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION
      'IMEI % is with an SR (consignment) — sell, return or settle it from SR consignment first',
      OLD.imei;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_sr_consignment_stock()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_guard_sr_consignment_stock
  ON public.inventory_items;
CREATE TRIGGER trg_guard_sr_consignment_stock
  BEFORE UPDATE OF status ON public.inventory_items
  FOR EACH ROW EXECUTE FUNCTION public.guard_sr_consignment_stock();

-- ------------------------------------------------- summary (qty + taka)
-- The complete picture the user asked for, quantity AND value for
-- every category. Value basis: retailer-price snapshot at issue;
-- sold value is the net invoice total (after retailer discount);
-- deposits split by method; retailer due remaining is the live
-- retailer-ledger balance of the SR's assignments plus the unpaid
-- part of consignment invoices. Internal: callers authorise.
CREATE OR REPLACE FUNCTION public.consignment_summary(
  _sr uuid DEFAULT NULL, _from date DEFAULT NULL, _to date DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_from date := coalesce(_from, '1900-01-01'::date);
  v_to date := coalesce(_to, public.consignment_today());
  v jsonb;
BEGIN
  WITH lines AS (
    SELECT l.* FROM public.sr_consignment_lines l
     WHERE (_sr IS NULL OR l.sr_user_id = _sr)
       AND l.status <> 'cancelled'
  ), sales AS (
    SELECT s.* FROM public.sr_consignment_sales s
     WHERE (_sr IS NULL OR s.sr_user_id = _sr)
       AND s.status = 'active'
       AND (s.created_at AT TIME ZONE 'Asia/Dhaka')::date
           BETWEEN v_from AND v_to
  ), deposits AS (
    SELECT d.* FROM public.sr_consignment_deposits d
     WHERE (_sr IS NULL OR d.sr_user_id = _sr)
       AND d.status = 'active'
       AND d.deposited_on BETWEEN v_from AND v_to
  ), issued AS (
    SELECT l.* FROM lines l
     JOIN public.sr_consignment_issues i ON i.id = l.issue_id
     WHERE i.issued_on BETWEEN v_from AND v_to
  )
  SELECT jsonb_build_object(
    'from', v_from, 'to', v_to, 'sr_user_id', _sr,
    'issued_qty', (SELECT coalesce(sum(qty_issued), 0) FROM issued),
    'issued_value', (SELECT coalesce(sum(qty_issued * unit_price), 0)
                       FROM issued),
    'sold_qty', (SELECT coalesce(sum(qty_sold), 0) FROM lines),
    'sold_value', (SELECT coalesce(sum(total), 0) FROM sales),
    'sold_gross_value', (SELECT coalesce(sum(gross_value), 0)
                           FROM sales),
    'discount', (SELECT coalesce(sum(discount), 0) FROM sales),
    'received_from_retailer',
      (SELECT coalesce(sum(received_now), 0) FROM sales),
    'returned_qty', (SELECT coalesce(sum(qty_returned), 0) FROM lines),
    'returned_value',
      (SELECT coalesce(sum(qty_returned * unit_price), 0) FROM lines),
    'in_hand_qty',
      (SELECT coalesce(sum(public.consignment_line_in_hand(l)), 0)
         FROM lines l),
    'in_hand_value',
      (SELECT coalesce(sum(public.consignment_line_in_hand(l)
                           * l.unit_price), 0) FROM lines l),
    'shortage_qty', (SELECT coalesce(sum(qty_shortage), 0) FROM lines),
    'shortage_value',
      (SELECT coalesce(sum(qty_shortage * unit_price), 0) FROM lines),
    'damaged_qty', (SELECT coalesce(sum(qty_damaged), 0) FROM lines),
    'damaged_value',
      (SELECT coalesce(sum(qty_damaged * unit_price), 0) FROM lines),
    'deposited_total', (SELECT coalesce(sum(amount), 0) FROM deposits),
    'deposited_by_method', coalesce((
      SELECT jsonb_object_agg(method, total) FROM (
        SELECT method, sum(amount) AS total FROM deposits
         GROUP BY method) m), '{}'::jsonb),
    'cash_deposited', (SELECT coalesce(sum(amount), 0) FROM deposits
                        WHERE method = 'cash'),
    'cheque_pending', (SELECT coalesce(sum(d.amount), 0)
                         FROM deposits d
                         JOIN public.retailer_collections c
                           ON c.id = d.collection_id
                        WHERE c.cheque_status = 'pending'),
    'retailer_due_remaining', coalesce((
      SELECT sum(greatest(public.retailer_assignment_balance_calc(a.id),
                          0))
        FROM public.retailer_sr_assignments a
       WHERE a.active AND (_sr IS NULL OR a.sr_user_id = _sr)), 0),
    'consignment_unpaid', coalesce((
      SELECT sum(greatest(
               coalesce(s1.total, 0) + coalesce(s2.total, 0)
               - coalesce(s1.paid, 0) - coalesce(s2.paid, 0), 0))
        FROM sales cs
        LEFT JOIN public.sales s1 ON s1.id = cs.sale_id
        LEFT JOIN public.sales s2 ON s2.id = cs.accessory_sale_id), 0),
    'cash_with_sr', greatest(
      (SELECT coalesce(sum(received_now), 0) FROM sales)
      - (SELECT coalesce(sum(amount), 0) FROM deposits
          WHERE method <> 'cheque'), 0),
    'open_liability_amount', coalesce((
      SELECT sum(amount) FROM public.sr_liabilities
       WHERE status IN ('open','accepted')
         AND (_sr IS NULL OR sr_user_id = _sr)), 0),
    'open_liability_qty', coalesce((
      SELECT sum(qty) FROM public.sr_liabilities
       WHERE status IN ('open','accepted')
         AND (_sr IS NULL OR sr_user_id = _sr)), 0),
    'ageing', jsonb_build_object(
      'days_0_3_qty', (SELECT coalesce(sum(
          public.consignment_line_in_hand(l)), 0)
        FROM lines l
        JOIN public.sr_consignment_issues i ON i.id = l.issue_id
        WHERE public.consignment_line_in_hand(l) > 0
          AND public.consignment_today() - i.issued_on <= 3),
      'days_4_7_qty', (SELECT coalesce(sum(
          public.consignment_line_in_hand(l)), 0)
        FROM lines l
        JOIN public.sr_consignment_issues i ON i.id = l.issue_id
        WHERE public.consignment_line_in_hand(l) > 0
          AND public.consignment_today() - i.issued_on BETWEEN 4 AND 7),
      'days_8_plus_qty', (SELECT coalesce(sum(
          public.consignment_line_in_hand(l)), 0)
        FROM lines l
        JOIN public.sr_consignment_issues i ON i.id = l.issue_id
        WHERE public.consignment_line_in_hand(l) > 0
          AND public.consignment_today() - i.issued_on > coalesce((SELECT sr_consignment_ageing_days FROM public.app_settings WHERE id = 1), 7)),
      'days_8_plus_value', (SELECT coalesce(sum(
          public.consignment_line_in_hand(l) * l.unit_price), 0)
        FROM lines l
        JOIN public.sr_consignment_issues i ON i.id = l.issue_id
        WHERE public.consignment_line_in_hand(l) > 0
          AND public.consignment_today() - i.issued_on > 7))
  ) INTO v;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION public.consignment_summary(uuid, date, date)
  FROM PUBLIC, anon, authenticated;

-- Stock location picture: house available / SR custody / shops.
CREATE OR REPLACE FUNCTION public.consignment_stock_locations()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT jsonb_build_object(
    'dealer_house_qty', (SELECT count(*) FROM public.inventory_items i
       JOIN public.branches b ON b.id = i.branch_id
      WHERE b.is_dealer_house AND i.status = 'in_stock'),
    'sr_custody_qty', (SELECT count(*) FROM public.inventory_items
      WHERE status = 'with_sr'),
    'sr_custody_value', (SELECT coalesce(sum(
        public.consignment_line_in_hand(l) * l.unit_price), 0)
       FROM public.sr_consignment_lines l
      WHERE l.status <> 'cancelled'),
    'shop_qty', (SELECT count(*) FROM public.inventory_items i
       JOIN public.branches b ON b.id = i.branch_id
      WHERE NOT b.is_dealer_house AND i.status = 'in_stock'),
    'total_owned_qty', (SELECT count(*) FROM public.inventory_items
      WHERE status IN ('in_stock','with_sr','in_transit','in_claim')))
$$;
REVOKE ALL ON FUNCTION public.consignment_stock_locations()
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------ issue
CREATE OR REPLACE FUNCTION public.issue_sr_consignment(
  _sr uuid, _brand text, _items jsonb, _accessories jsonb,
  _note text DEFAULT NULL, _client_ref uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_branch uuid := public.dealer_house_branch();
  v_issue uuid; v_challan text; v_qty integer := 0;
  v_value numeric := 0; rec record; v_line uuid; v_price numeric;
  v_existing public.sr_consignment_issues%ROWTYPE;
BEGIN
  IF NOT public.consignment_can_manage(auth.uid()) THEN
    RAISE EXCEPTION
      'Only Super Admin / Dealer Admin / Dealer Manager can issue goods to an SR'
      USING ERRCODE = '42501';
  END IF;
  IF _client_ref IS NOT NULL THEN
    SELECT * INTO v_existing FROM public.sr_consignment_issues
     WHERE client_ref = _client_ref;
    IF FOUND THEN
      RETURN jsonb_build_object('id', v_existing.id,
        'challan_no', v_existing.challan_no, 'duplicate', true);
    END IF;
  END IF;
  IF v_branch IS NULL THEN
    RAISE EXCEPTION 'No active dealer-house branch exists';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.sr_profiles
                  WHERE user_id = _sr AND active) THEN
    RAISE EXCEPTION 'SR profile is not active — create/activate the SR profile first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sr_brands WHERE user_id = _sr)
     AND NOT EXISTS (SELECT 1 FROM public.sr_brands
                      WHERE user_id = _sr
                        AND lower(trim(brand))
                            = lower(trim(_brand))) THEN
    RAISE EXCEPTION 'This SR is not assigned brand %', _brand;
  END IF;
  IF coalesce(jsonb_array_length(coalesce(_items, '[]'::jsonb)), 0)
     + coalesce(jsonb_array_length(coalesce(_accessories, '[]'::jsonb)), 0)
     = 0 THEN
    RAISE EXCEPTION 'Select at least one phone (IMEI) or accessory';
  END IF;

  INSERT INTO public.sr_consignment_issues
    (branch_id, sr_user_id, brand, approved_by, approved_at, note,
     client_ref, created_by)
  VALUES (v_branch, _sr, trim(_brand), auth.uid(), now(),
          nullif(trim(coalesce(_note, '')), ''), _client_ref,
          auth.uid())
  RETURNING id, challan_no INTO v_issue, v_challan;

  PERFORM set_config('app.sr_consignment_op', '1', true);
  FOR rec IN
    SELECT DISTINCT ON (i.id) i.id AS item_id, i.imei,
           i.product_id, i.status, i.branch_id,
           p.brand, p.model, p.variant
      FROM jsonb_array_elements(coalesce(_items, '[]'::jsonb)) e
      JOIN public.inventory_items i
        ON i.id = nullif(e->>'item_id', '')::uuid
        OR (nullif(e->>'item_id', '') IS NULL
            AND i.imei = trim(e->>'imei'))
      JOIN public.products p ON p.id = i.product_id
     ORDER BY i.id
  LOOP
    IF rec.status <> 'in_stock' OR rec.branch_id <> v_branch
       OR lower(trim(rec.brand)) <> lower(trim(_brand)) THEN
      RAISE EXCEPTION
        'IMEI % is not available dealer-house stock for brand % (status %)',
        rec.imei, _brand, rec.status;
    END IF;
    IF EXISTS (SELECT 1 FROM public.sales_order_allocations al
                WHERE al.inventory_item_id = rec.item_id
                  AND al.status = 'reserved') THEN
      RAISE EXCEPTION
        'IMEI % is reserved for a sales order — release it first',
        rec.imei;
    END IF;
    v_price := public.consignment_unit_price(rec.product_id);
    INSERT INTO public.sr_consignment_lines
      (issue_id, sr_user_id, branch_id, brand, kind, item_id,
       product_id, product_label, imei, qty_issued, unit_price)
    VALUES (v_issue, _sr, v_branch, trim(_brand), 'phone',
            rec.item_id, rec.product_id,
            rec.brand || ' ' || rec.model
              || coalesce(' ' || rec.variant, ''),
            rec.imei, 1, v_price)
    RETURNING id INTO v_line;
    PERFORM public.inventory_movement_context(
      'sr_consignment_issue', 'Issued to SR', v_challan);
    UPDATE public.inventory_items SET status = 'with_sr'
     WHERE id = rec.item_id AND status = 'in_stock';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'IMEI % was just taken by another entry',
        rec.imei;
    END IF;
    INSERT INTO public.sr_consignment_events
      (issue_id, line_id, sr_user_id, event_type, qty, value, note,
       created_by)
    VALUES (v_issue, v_line, _sr, 'issued', 1, v_price,
            'IMEI ' || rec.imei, auth.uid());
    v_qty := v_qty + 1; v_value := v_value + v_price;
  END LOOP;

  FOR rec IN
    SELECT (e->>'product_id')::uuid AS product_id,
           sum((e->>'qty')::integer)::integer AS qty
      FROM jsonb_array_elements(coalesce(_accessories, '[]'::jsonb)) e
     WHERE nullif(e->>'product_id', '') IS NOT NULL
     GROUP BY 1
  LOOP
    DECLARE p public.products%ROWTYPE; v_avg numeric;
    BEGIN
      SELECT * INTO p FROM public.products WHERE id = rec.product_id;
      IF NOT FOUND OR p.kind <> 'accessory'
         OR lower(trim(p.brand)) <> lower(trim(_brand)) THEN
        RAISE EXCEPTION 'Accessory % is not a % accessory product',
          rec.product_id, _brand;
      END IF;
      IF coalesce(rec.qty, 0) <= 0 THEN
        RAISE EXCEPTION 'Accessory quantity must be greater than zero';
      END IF;
      v_price := public.consignment_unit_price(rec.product_id);
      -- 'out' movement: qty leaves house accessory stock into SR
      -- custody, no cash, no sale.
      v_avg := public.accessory_apply_delta(
        rec.product_id, v_branch, -rec.qty, 0, NULL);
      INSERT INTO public.accessory_movements
        (product_id, branch_id, movement_type, qty_delta, unit_cost,
         reference, reason, created_by)
      VALUES (rec.product_id, v_branch, 'out', -rec.qty, v_avg,
              v_challan, 'SR consignment issue', auth.uid());
      INSERT INTO public.sr_consignment_lines
        (issue_id, sr_user_id, branch_id, brand, kind, product_id,
         product_label, qty_issued, unit_price)
      VALUES (v_issue, _sr, v_branch, trim(_brand), 'accessory',
              rec.product_id,
              p.brand || ' ' || p.model
                || coalesce(' ' || p.variant, ''),
              rec.qty, v_price)
      RETURNING id INTO v_line;
      INSERT INTO public.sr_consignment_events
        (issue_id, line_id, sr_user_id, event_type, qty, value,
         created_by)
      VALUES (v_issue, v_line, _sr, 'issued', rec.qty,
              rec.qty * v_price, auth.uid());
      v_qty := v_qty + rec.qty;
      v_value := v_value + rec.qty * v_price;
    END;
  END LOOP;
  PERFORM set_config('app.sr_consignment_op', '', true);

  IF v_qty = 0 THEN
    RAISE EXCEPTION 'No valid goods were issued — check the IMEIs';
  END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'issue_sr_consignment', jsonb_build_object(
    'issue', v_issue, 'challan_no', v_challan, 'sr', _sr,
    'brand', _brand, 'qty', v_qty, 'value', v_value));
  RETURN jsonb_build_object('id', v_issue, 'challan_no', v_challan,
    'qty', v_qty, 'value', v_value, 'status', 'issued');
END $$;
REVOKE ALL ON FUNCTION public.issue_sr_consignment(
  uuid, text, jsonb, jsonb, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.issue_sr_consignment(
  uuid, text, jsonb, jsonb, text, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.acknowledge_sr_consignment(
  _issue uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE i public.sr_consignment_issues%ROWTYPE;
BEGIN
  SELECT * INTO i FROM public.sr_consignment_issues
   WHERE id = _issue FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Challan not found'; END IF;
  IF auth.uid() IS DISTINCT FROM i.sr_user_id
     AND NOT public.consignment_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only the SR or a dealer manager can acknowledge'
      USING ERRCODE = '42501';
  END IF;
  UPDATE public.sr_consignment_issues
     SET acknowledged_by = auth.uid(), acknowledged_at = now(),
         updated_at = now()
   WHERE id = _issue;
  INSERT INTO public.sr_consignment_events
    (issue_id, sr_user_id, event_type, created_by)
  VALUES (_issue, i.sr_user_id, 'acknowledged', auth.uid());
  RETURN jsonb_build_object('id', _issue, 'acknowledged', true);
END $$;
REVOKE ALL ON FUNCTION public.acknowledge_sr_consignment(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acknowledge_sr_consignment(uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.cancel_sr_consignment_issue(
  _issue uuid, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE i public.sr_consignment_issues%ROWTYPE; rec record;
BEGIN
  IF NOT public.consignment_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only a dealer manager/admin can cancel a challan'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to cancel a challan';
  END IF;
  SELECT * INTO i FROM public.sr_consignment_issues
   WHERE id = _issue FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Challan not found'; END IF;
  IF i.status = 'cancelled' THEN
    RETURN jsonb_build_object('id', _issue, 'cancelled', true,
      'duplicate', true);
  END IF;
  IF EXISTS (SELECT 1 FROM public.sr_consignment_lines l
              WHERE l.issue_id = _issue
                AND l.qty_sold + l.qty_shortage + l.qty_damaged > 0) THEN
    RAISE EXCEPTION
      'This challan already has sold/shortage/damaged goods — settle it instead of cancelling';
  END IF;
  PERFORM set_config('app.sr_consignment_op', '1', true);
  FOR rec IN
    SELECT * FROM public.sr_consignment_lines
     WHERE issue_id = _issue FOR UPDATE
  LOOP
    DECLARE v_hand integer :=
      (rec.qty_issued - rec.qty_sold - rec.qty_returned - rec.qty_shortage - rec.qty_damaged);
    BEGIN
      IF rec.kind = 'phone' AND v_hand > 0 THEN
        PERFORM public.inventory_movement_context(
          'sr_consignment_cancel', trim(_reason), i.challan_no);
        UPDATE public.inventory_items SET status = 'in_stock'
         WHERE id = rec.item_id AND status = 'with_sr';
      ELSIF rec.kind = 'accessory' AND v_hand > 0 THEN
        PERFORM public.accessory_apply_delta(
          rec.product_id, rec.branch_id, v_hand, 0, NULL);
        INSERT INTO public.accessory_movements
          (product_id, branch_id, movement_type, qty_delta,
           reference, reason, created_by)
        VALUES (rec.product_id, rec.branch_id, 'in', v_hand,
                i.challan_no, 'SR consignment challan cancelled',
                auth.uid());
      END IF;
      UPDATE public.sr_consignment_lines
         SET qty_returned = qty_returned + v_hand,
             status = 'cancelled', returned_at = now(),
             updated_at = now()
       WHERE id = rec.id;
    END;
  END LOOP;
  PERFORM set_config('app.sr_consignment_op', '', true);
  UPDATE public.sr_consignment_issues
     SET status = 'cancelled', cancelled_by = auth.uid(),
         cancelled_at = now(), cancel_reason = trim(_reason),
         updated_at = now()
   WHERE id = _issue;
  INSERT INTO public.sr_consignment_events
    (issue_id, sr_user_id, event_type, note, created_by)
  VALUES (_issue, i.sr_user_id, 'cancelled', trim(_reason),
          auth.uid());
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'cancel_sr_consignment_issue',
    jsonb_build_object('issue', _issue, 'challan_no', i.challan_no,
      'reason', trim(_reason)));
  RETURN jsonb_build_object('id', _issue, 'cancelled', true);
END $$;
REVOKE ALL ON FUNCTION public.cancel_sr_consignment_issue(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_sr_consignment_issue(
  uuid, text) TO authenticated;

-- ------------------------------------------------------------ route sale
-- Lines: [{line_id, qty?, price?}] — phone lines qty 1, accessory
-- lines qty up to in-hand. Phones reuse create_retailer_credit_sale
-- (paid 0; received_now is SR-held money until deposit).
CREATE OR REPLACE FUNCTION public.sell_sr_consignment(
  _assignment uuid, _lines jsonb, _received_now numeric DEFAULT 0,
  _received_method text DEFAULT 'cash',
  _override_reason text DEFAULT NULL, _note text DEFAULT NULL,
  _client_ref uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  a public.retailer_sr_assignments%ROWTYPE;
  r public.retailers%ROWTYPE;
  v_existing public.sr_consignment_sales%ROWTYPE;
  v_items jsonb := '[]'::jsonb;
  v_phone_qty integer := 0; v_acc_qty integer := 0;
  v_acc_gross numeric := 0; v_acc_discount numeric := 0;
  v_acc_total numeric := 0; v_acc_sale uuid; v_acc_invoice text;
  v_sale jsonb; v_sale_id uuid; v_invoice text;
  v_gross numeric := 0; v_discount numeric := 0; v_total numeric := 0;
  v_received numeric := coalesce(_received_now, 0);
  v_id uuid; rec record; v_today date := public.consignment_today();
  v_credit numeric; v_needs_override boolean := false;
BEGIN
  IF _client_ref IS NOT NULL THEN
    SELECT * INTO v_existing FROM public.sr_consignment_sales
     WHERE client_ref = _client_ref AND status = 'active';
    IF FOUND THEN
      RETURN jsonb_build_object('id', v_existing.id,
        'sale_id', v_existing.sale_id,
        'invoice_no', v_existing.invoice_no,
        'total', v_existing.total, 'duplicate', true);
    END IF;
  END IF;
  SELECT * INTO a FROM public.retailer_sr_assignments
   WHERE id = _assignment FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Assignment not found'; END IF;
  IF auth.uid() IS DISTINCT FROM a.sr_user_id
     AND NOT public.consignment_can_manage(auth.uid()) THEN
    RAISE EXCEPTION
      'Only the assigned SR or a dealer manager can sell from this custody'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO r FROM public.retailers WHERE id = a.retailer_id;
  IF _lines IS NULL OR jsonb_typeof(_lines) <> 'array'
     OR jsonb_array_length(_lines) = 0 THEN
    RAISE EXCEPTION 'Select at least one custody item to sell';
  END IF;
  IF v_received < 0 THEN
    RAISE EXCEPTION 'Received amount cannot be negative';
  END IF;
  IF v_received > 0 AND coalesce(_received_method, 'cash')
       NOT IN ('cash','bkash','nagad','bank','rocket','card',
               'online') THEN
    RAISE EXCEPTION
      'Money received from the retailer needs a method (cheque is recorded at deposit)';
  END IF;

  -- Lock + validate every custody line first.
  PERFORM 1 FROM public.sr_consignment_lines l
   WHERE l.id IN (SELECT (e->>'line_id')::uuid
                    FROM jsonb_array_elements(_lines) e)
   ORDER BY l.id FOR UPDATE;
  FOR rec IN
    SELECT l.*, coalesce((e->>'qty')::integer,
             CASE WHEN l.kind = 'phone' THEN 1 END) AS sell_qty,
           nullif(e->>'price', '')::numeric AS sell_price
      FROM jsonb_array_elements(_lines) e
      JOIN public.sr_consignment_lines l
        ON l.id = (e->>'line_id')::uuid
  LOOP
    IF rec.sr_user_id <> a.sr_user_id
       OR lower(trim(rec.brand)) <> lower(trim(a.brand))
       OR rec.status = 'cancelled' THEN
      RAISE EXCEPTION
        'Item % is not in this SR''s % custody',
        coalesce(rec.imei, rec.product_label), a.brand;
    END IF;
    IF rec.sell_qty IS NULL OR rec.sell_qty <= 0
       OR rec.sell_qty > (rec.qty_issued - rec.qty_sold - rec.qty_returned - rec.qty_shortage - rec.qty_damaged) THEN
      RAISE EXCEPTION 'Quantity for % is more than the SR holds (%)',
        coalesce(rec.imei, rec.product_label),
        (rec.qty_issued - rec.qty_sold - rec.qty_returned - rec.qty_shortage - rec.qty_damaged);
    END IF;
    IF coalesce(rec.sell_price, rec.unit_price) <= 0 THEN
      RAISE EXCEPTION 'Selling price for % must be greater than zero',
        coalesce(rec.imei, rec.product_label);
    END IF;
    IF rec.kind = 'phone' THEN
      v_phone_qty := v_phone_qty + 1;
      v_items := v_items || jsonb_build_object(
        'item_id', rec.item_id,
        'price', coalesce(rec.sell_price, rec.unit_price));
    ELSE
      v_acc_qty := v_acc_qty + rec.sell_qty;
      v_acc_gross := v_acc_gross
        + rec.sell_qty * coalesce(rec.sell_price, rec.unit_price);
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM jsonb_array_elements(_lines))
     <> (SELECT count(*) FROM jsonb_array_elements(_lines) e
          JOIN public.sr_consignment_lines l
            ON l.id = (e->>'line_id')::uuid) THEN
    RAISE EXCEPTION 'One of the selected custody items was not found';
  END IF;

  -- Accessory credit check mirrors the phone RPC (retailer-wide).
  IF v_acc_qty > 0 THEN
    v_acc_discount := round(v_acc_gross * r.discount_pct / 100, 2);
    v_acc_total := v_acc_gross - v_acc_discount;
  END IF;

  PERFORM set_config('app.sr_consignment_op', '1', true);
  IF v_phone_qty > 0 THEN
    -- Custody phones briefly return to in_stock so the existing
    -- retailer sale RPC validates and sells them atomically in
    -- this same transaction; a failure rolls everything back.
    UPDATE public.inventory_items i SET status = 'in_stock'
     WHERE i.id IN (SELECT (e->>'item_id')::uuid
                      FROM jsonb_array_elements(v_items) e)
       AND i.status = 'with_sr';
    v_sale := public.create_retailer_credit_sale(
      _assignment, v_items, 0, coalesce(_received_method, 'cash'),
      _override_reason,
      coalesce(nullif(trim(coalesce(_note, '')), ''),
               'SR consignment route sale'));
    v_sale_id := (v_sale->>'sale_id')::uuid;
    v_invoice := v_sale->>'invoice_no';
    v_gross := v_gross + (SELECT subtotal FROM public.sales
                           WHERE id = v_sale_id);
    v_discount := v_discount + coalesce(
      (v_sale->>'discount')::numeric, 0);
    v_total := v_total + coalesce((v_sale->>'total')::numeric, 0);
  END IF;

  IF v_acc_qty > 0 THEN
    v_credit := v_acc_total;
    v_needs_override :=
      r.credit_limit <= 0
      OR public.retailer_total_balance_calc(r.id) + v_credit
           > r.credit_limit
      OR EXISTS (SELECT 1 FROM public.sales s
                  WHERE s.retailer_id = r.id
                    AND s.sale_type = 'retailer_credit'
                    AND s.status = 'completed'
                    AND s.due_date < v_today AND s.total > s.paid);
    IF v_needs_override AND v_phone_qty = 0 THEN
      IF NOT public.consignment_can_manage(auth.uid()) THEN
        RAISE EXCEPTION
          'Credit limit exceeded or overdue invoice exists — a dealer manager must complete this sale with an override reason'
          USING ERRCODE = '42501';
      END IF;
      IF coalesce(trim(_override_reason), '') = '' THEN
        RAISE EXCEPTION 'An override reason is required for this credit sale';
      END IF;
    END IF;
    PERFORM set_config('erp.retailer_credit_op', '1', true);
    INSERT INTO public.sales
      (branch_id, customer_id, sale_type, subtotal, discount, total,
       paid, payment_method, created_by, retailer_id, assignment_id,
       sr_user_id, due_date, credit_approved_by,
       credit_override_reason)
    VALUES (public.dealer_house_branch(), NULL, 'retailer_credit',
            v_acc_gross, v_acc_discount, v_acc_total, 0,
            coalesce(_received_method, 'cash'), auth.uid(), r.id,
            a.id, a.sr_user_id, v_today + r.payment_days,
            CASE WHEN v_needs_override THEN auth.uid() END,
            CASE WHEN v_needs_override
                 THEN trim(_override_reason) END)
    RETURNING id, invoice_no INTO v_acc_sale, v_acc_invoice;
    INSERT INTO public.retailer_ledger
      (assignment_id, retailer_id, sr_user_id, branch_id, entry_type,
       debit, credit, sale_id, entry_date, note, created_by)
    VALUES (a.id, r.id, a.sr_user_id, public.dealer_house_branch(),
            'sale', v_acc_total, 0, v_acc_sale, v_today,
            'SR consignment accessory sale ' || v_acc_invoice,
            auth.uid());
    PERFORM public.recompute_retailer_ledger(a.id);
    PERFORM set_config('erp.retailer_credit_op', '', true);
    v_gross := v_gross + v_acc_gross;
    v_discount := v_discount + v_acc_discount;
    v_total := v_total + v_acc_total;
  END IF;
  PERFORM set_config('app.sr_consignment_op', '', true);

  IF v_received > v_total THEN
    RAISE EXCEPTION
      'Received amount (%) is more than the sale total (%)',
      v_received, v_total;
  END IF;

  INSERT INTO public.sr_consignment_sales
    (sr_user_id, assignment_id, retailer_id, branch_id, brand,
     sale_id, accessory_sale_id, invoice_no, accessory_invoice_no,
     qty, gross_value, discount, total, received_now,
     received_method, client_ref, note, created_by)
  VALUES (a.sr_user_id, a.id, r.id, public.dealer_house_branch(),
          a.brand, v_sale_id, v_acc_sale, v_invoice, v_acc_invoice,
          v_phone_qty + v_acc_qty, v_gross, v_discount, v_total,
          v_received,
          CASE WHEN v_received > 0
               THEN coalesce(_received_method, 'cash') END,
          _client_ref, nullif(trim(coalesce(_note, '')), ''),
          auth.uid())
  RETURNING id INTO v_id;

  FOR rec IN
    SELECT l.*, coalesce((e->>'qty')::integer,
             CASE WHEN l.kind = 'phone' THEN 1 END) AS sell_qty,
           nullif(e->>'price', '')::numeric AS sell_price
      FROM jsonb_array_elements(_lines) e
      JOIN public.sr_consignment_lines l
        ON l.id = (e->>'line_id')::uuid
  LOOP
    DECLARE v_line_value numeric;
    BEGIN
      IF rec.kind = 'phone' THEN
        SELECT si.price INTO v_line_value
          FROM public.sale_items si
         WHERE si.sale_id = v_sale_id AND si.item_id = rec.item_id;
      ELSE
        v_line_value := round(
          rec.sell_qty * coalesce(rec.sell_price, rec.unit_price)
          * (1 - r.discount_pct / 100), 2);
        -- COGS movement only: stock already left at issue, cash
        -- lands at deposit through the retailer collection.
        INSERT INTO public.accessory_movements
          (product_id, branch_id, movement_type, qty_delta, unit_cost,
           sale_price, reference, reason, created_by)
        VALUES (rec.product_id, rec.branch_id, 'sale', -rec.sell_qty,
                (SELECT avg_cost FROM public.accessory_stock
                  WHERE product_id = rec.product_id
                    AND branch_id = rec.branch_id),
                coalesce(rec.sell_price, rec.unit_price),
                v_acc_invoice, 'SR consignment route sale',
                auth.uid());
      END IF;
      UPDATE public.sr_consignment_lines
         SET qty_sold = qty_sold + rec.sell_qty,
             sold_value = sold_value + coalesce(v_line_value, 0),
             sale_id = coalesce(
               CASE WHEN rec.kind = 'phone' THEN v_sale_id
                    ELSE v_acc_sale END, sale_id),
             assignment_id = a.id, retailer_id = r.id,
             sold_on = v_today, updated_at = now()
       WHERE id = rec.id;
      PERFORM public.consignment_refresh_line(rec.id);
      PERFORM public.consignment_refresh_issue(rec.issue_id);
      -- Chart commission snapshot: pending until Dealer House
      -- actually pays it through the explicit payout flow.
      PERFORM public.consignment_accrue_commission(
        rec.id, rec.sell_qty, coalesce(v_line_value, 0), a.id, r.id,
        CASE WHEN rec.kind = 'phone' THEN v_sale_id
             ELSE v_acc_sale END);
      INSERT INTO public.sr_consignment_events
        (issue_id, line_id, sr_user_id, event_type, qty, value,
         note, details, created_by)
      VALUES (rec.issue_id, rec.id, a.sr_user_id, 'sold',
              rec.sell_qty, coalesce(v_line_value, 0),
              'Retailer ' || r.shop_name,
              jsonb_build_object('consignment_sale', v_id,
                'invoice_no', coalesce(v_invoice, v_acc_invoice),
                'received_now', v_received),
              auth.uid());
    END;
  END LOOP;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'sell_sr_consignment', jsonb_build_object(
    'consignment_sale', v_id, 'sale', v_sale_id,
    'accessory_sale', v_acc_sale, 'invoice_no', v_invoice,
    'assignment', a.id, 'retailer', r.id, 'sr', a.sr_user_id,
    'qty', v_phone_qty + v_acc_qty, 'total', v_total,
    'discount', v_discount, 'received_now', v_received,
    'retailer_due', v_total - v_received));
  RETURN jsonb_build_object('id', v_id, 'sale_id', v_sale_id,
    'accessory_sale_id', v_acc_sale, 'invoice_no', v_invoice,
    'accessory_invoice_no', v_acc_invoice,
    'qty', v_phone_qty + v_acc_qty, 'gross_value', v_gross,
    'discount', v_discount, 'total', v_total,
    'received_now', v_received,
    'retailer_due', v_total - v_received,
    'balance', public.retailer_assignment_balance_calc(a.id));
END $$;
REVOKE ALL ON FUNCTION public.sell_sr_consignment(
  uuid, jsonb, numeric, text, text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sell_sr_consignment(
  uuid, jsonb, numeric, text, text, text, uuid) TO authenticated;

-- ------------------------------------------------------------ settlement
CREATE OR REPLACE FUNCTION public.open_sr_consignment_settlement(
  _sr uuid, _note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_id uuid; v_no text; v_existing record;
BEGIN
  IF auth.uid() IS DISTINCT FROM _sr
     AND NOT public.consignment_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only the SR or a dealer manager can open a settlement'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_existing FROM public.sr_consignment_settlements
   WHERE sr_user_id = _sr AND status = 'open';
  IF FOUND THEN
    RETURN jsonb_build_object('id', v_existing.id,
      'settlement_no', v_existing.settlement_no, 'duplicate', true);
  END IF;
  INSERT INTO public.sr_consignment_settlements
    (sr_user_id, branch_id, opened_by, note)
  VALUES (_sr, public.dealer_house_branch(), auth.uid(),
          nullif(trim(coalesce(_note, '')), ''))
  RETURNING id, settlement_no INTO v_id, v_no;
  INSERT INTO public.sr_consignment_events
    (settlement_id, sr_user_id, event_type, created_by)
  VALUES (v_id, _sr, 'settlement_opened', auth.uid());
  RETURN jsonb_build_object('id', v_id, 'settlement_no', v_no,
    'status', 'open',
    'summary', public.consignment_summary(_sr, NULL, NULL));
END $$;
REVOKE ALL ON FUNCTION public.open_sr_consignment_settlement(
  uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.open_sr_consignment_settlement(
  uuid, text) TO authenticated;

-- Return unsold goods: manager receives them back into house stock.
CREATE OR REPLACE FUNCTION public.return_sr_consignment(
  _settlement uuid, _lines jsonb, _note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  st public.sr_consignment_settlements%ROWTYPE;
  rec record; v_qty integer := 0; v_value numeric := 0;
BEGIN
  IF NOT public.consignment_can_manage(auth.uid()) THEN
    RAISE EXCEPTION
      'Only a dealer manager/admin can receive returned goods'
      USING ERRCODE = '42501';
  END IF;
  IF _settlement IS NOT NULL THEN
    SELECT * INTO st FROM public.sr_consignment_settlements
     WHERE id = _settlement FOR UPDATE;
    IF NOT FOUND OR st.status <> 'open' THEN
      RAISE EXCEPTION 'Settlement is not open';
    END IF;
  END IF;
  PERFORM set_config('app.sr_consignment_op', '1', true);
  FOR rec IN
    SELECT l.*, coalesce((e->>'qty')::integer,
             CASE WHEN l.kind = 'phone' THEN 1 END) AS ret_qty
      FROM jsonb_array_elements(coalesce(_lines, '[]'::jsonb)) e
      JOIN public.sr_consignment_lines l
        ON l.id = (e->>'line_id')::uuid
     ORDER BY l.id
     FOR UPDATE OF l
  LOOP
    IF st.id IS NOT NULL AND rec.sr_user_id <> st.sr_user_id THEN
      RAISE EXCEPTION 'Item % belongs to another SR',
        coalesce(rec.imei, rec.product_label);
    END IF;
    IF rec.ret_qty IS NULL OR rec.ret_qty <= 0
       OR rec.ret_qty > (rec.qty_issued - rec.qty_sold - rec.qty_returned - rec.qty_shortage - rec.qty_damaged) THEN
      RAISE EXCEPTION 'Return quantity for % is more than the SR holds',
        coalesce(rec.imei, rec.product_label);
    END IF;
    IF rec.kind = 'phone' THEN
      PERFORM public.inventory_movement_context(
        'sr_consignment_return', 'Unsold goods returned',
        coalesce(st.settlement_no, ''));
      UPDATE public.inventory_items SET status = 'in_stock'
       WHERE id = rec.item_id AND status = 'with_sr';
      IF NOT FOUND THEN
        RAISE EXCEPTION 'IMEI % is not in SR custody', rec.imei;
      END IF;
    ELSE
      PERFORM public.accessory_apply_delta(
        rec.product_id, rec.branch_id, rec.ret_qty, 0, NULL);
      INSERT INTO public.accessory_movements
        (product_id, branch_id, movement_type, qty_delta, reference,
         reason, created_by)
      VALUES (rec.product_id, rec.branch_id, 'in', rec.ret_qty,
              st.settlement_no, 'SR consignment unsold return',
              auth.uid());
    END IF;
    UPDATE public.sr_consignment_lines
       SET qty_returned = qty_returned + rec.ret_qty,
           returned_at = now(), updated_at = now()
     WHERE id = rec.id;
    PERFORM public.consignment_refresh_line(rec.id);
    PERFORM public.consignment_refresh_issue(rec.issue_id);
    INSERT INTO public.sr_consignment_events
      (issue_id, line_id, settlement_id, sr_user_id, event_type,
       qty, value, note, created_by)
    VALUES (rec.issue_id, rec.id, _settlement, rec.sr_user_id,
            'returned', rec.ret_qty, rec.ret_qty * rec.unit_price,
            nullif(trim(coalesce(_note, '')), ''), auth.uid());
    v_qty := v_qty + rec.ret_qty;
    v_value := v_value + rec.ret_qty * rec.unit_price;
  END LOOP;
  PERFORM set_config('app.sr_consignment_op', '', true);
  IF v_qty = 0 THEN RAISE EXCEPTION 'No goods were returned'; END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'return_sr_consignment', jsonb_build_object(
    'settlement', _settlement, 'qty', v_qty, 'value', v_value));
  RETURN jsonb_build_object('returned_qty', v_qty,
    'returned_value', v_value);
END $$;
REVOKE ALL ON FUNCTION public.return_sr_consignment(
  uuid, jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.return_sr_consignment(
  uuid, jsonb, text) TO authenticated;

-- Deposit money the SR collected: existing retailer collection
-- (FIFO/manual, cheque pending, commission on collection).
CREATE OR REPLACE FUNCTION public.deposit_sr_consignment(
  _settlement uuid, _assignment uuid, _amount numeric, _method text,
  _reference text DEFAULT NULL, _allocations jsonb DEFAULT NULL,
  _cheque_no text DEFAULT NULL, _cheque_date date DEFAULT NULL,
  _note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  st public.sr_consignment_settlements%ROWTYPE;
  a public.retailer_sr_assignments%ROWTYPE;
  v jsonb; v_id uuid;
BEGIN
  SELECT * INTO a FROM public.retailer_sr_assignments
   WHERE id = _assignment;
  IF NOT FOUND THEN RAISE EXCEPTION 'Assignment not found'; END IF;
  IF auth.uid() IS DISTINCT FROM a.sr_user_id
     AND NOT public.consignment_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only the SR or a dealer manager can deposit'
      USING ERRCODE = '42501';
  END IF;
  IF _settlement IS NOT NULL THEN
    SELECT * INTO st FROM public.sr_consignment_settlements
     WHERE id = _settlement FOR UPDATE;
    IF NOT FOUND OR st.status <> 'open' THEN
      RAISE EXCEPTION 'Settlement is not open';
    END IF;
    IF st.sr_user_id <> a.sr_user_id THEN
      RAISE EXCEPTION 'This retailer belongs to another SR';
    END IF;
  END IF;
  v := public.record_retailer_collection(
    _assignment, _amount, _method, _reference,
    public.consignment_today(), _allocations,
    coalesce(nullif(trim(coalesce(_note, '')), ''),
             'SR consignment deposit'
               || coalesce(' ' || st.settlement_no, '')),
    _cheque_no, _cheque_date);
  INSERT INTO public.sr_consignment_deposits
    (settlement_id, sr_user_id, assignment_id, retailer_id,
     branch_id, amount, method, reference, cheque_no, cheque_date,
     collection_id, receipt_no, deposited_on, note, created_by)
  VALUES (_settlement, a.sr_user_id, a.id, a.retailer_id,
          public.dealer_house_branch(), _amount, _method,
          nullif(trim(coalesce(_reference, '')), ''),
          nullif(trim(coalesce(_cheque_no, '')), ''), _cheque_date,
          (v->>'collection_id')::uuid, v->>'receipt_no',
          public.consignment_today(),
          nullif(trim(coalesce(_note, '')), ''), auth.uid())
  RETURNING id INTO v_id;
  INSERT INTO public.sr_consignment_events
    (settlement_id, sr_user_id, event_type, value, note, details,
     created_by)
  VALUES (_settlement, a.sr_user_id, 'deposited', _amount,
          _method, jsonb_build_object('deposit', v_id,
            'collection', v->>'collection_id',
            'receipt_no', v->>'receipt_no',
            'cheque_status', v->>'cheque_status'), auth.uid());
  RETURN v || jsonb_build_object('deposit_id', v_id,
    'amount', _amount, 'method', _method);
END $$;
REVOKE ALL ON FUNCTION public.deposit_sr_consignment(
  uuid, uuid, numeric, text, text, jsonb, text, date, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.deposit_sr_consignment(
  uuid, uuid, numeric, text, text, jsonb, text, date, text)
  TO authenticated;

-- Shortage / damage declaration -> SR liability, manager accepts.
CREATE OR REPLACE FUNCTION public.declare_sr_consignment_shortage(
  _settlement uuid, _lines jsonb, _kind text, _reason text,
  _photo_url text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  st public.sr_consignment_settlements%ROWTYPE;
  rec record; v_qty integer := 0; v_value numeric := 0;
  v_liability uuid;
BEGIN
  IF NOT public.consignment_can_manage(auth.uid()) THEN
    RAISE EXCEPTION
      'Only a dealer manager/admin can declare shortage/damage'
      USING ERRCODE = '42501';
  END IF;
  IF _kind NOT IN ('shortage','damage') THEN
    RAISE EXCEPTION 'Kind must be shortage or damage';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required for shortage/damage';
  END IF;
  IF _settlement IS NOT NULL THEN
    SELECT * INTO st FROM public.sr_consignment_settlements
     WHERE id = _settlement FOR UPDATE;
    IF NOT FOUND OR st.status <> 'open' THEN
      RAISE EXCEPTION 'Settlement is not open';
    END IF;
  END IF;
  PERFORM set_config('app.sr_consignment_op', '1', true);
  FOR rec IN
    SELECT l.*, coalesce((e->>'qty')::integer,
             CASE WHEN l.kind = 'phone' THEN 1 END) AS bad_qty
      FROM jsonb_array_elements(coalesce(_lines, '[]'::jsonb)) e
      JOIN public.sr_consignment_lines l
        ON l.id = (e->>'line_id')::uuid
     ORDER BY l.id
     FOR UPDATE OF l
  LOOP
    IF rec.bad_qty IS NULL OR rec.bad_qty <= 0
       OR rec.bad_qty > (rec.qty_issued - rec.qty_sold - rec.qty_returned - rec.qty_shortage - rec.qty_damaged) THEN
      RAISE EXCEPTION 'Quantity for % is more than the SR holds',
        coalesce(rec.imei, rec.product_label);
    END IF;
    IF rec.kind = 'phone' THEN
      UPDATE public.inventory_items
         SET status = CASE WHEN _kind = 'damage'
                           THEN 'damaged' ELSE 'lost' END
       WHERE id = rec.item_id AND status = 'with_sr';
    ELSIF _kind = 'damage' THEN
      PERFORM public.accessory_apply_delta(
        rec.product_id, rec.branch_id, 0, rec.bad_qty, NULL);
      INSERT INTO public.accessory_movements
        (product_id, branch_id, movement_type, qty_delta,
         damaged_delta, reference, reason, created_by)
      VALUES (rec.product_id, rec.branch_id, 'damage', 0,
              rec.bad_qty, st.settlement_no,
              'SR consignment damage: ' || trim(_reason), auth.uid());
    END IF;
    UPDATE public.sr_consignment_lines
       SET qty_shortage = qty_shortage
             + CASE WHEN _kind = 'shortage' THEN rec.bad_qty ELSE 0 END,
           qty_damaged = qty_damaged
             + CASE WHEN _kind = 'damage' THEN rec.bad_qty ELSE 0 END,
           shortage_reason = CASE WHEN _kind = 'shortage'
                                  THEN trim(_reason)
                                  ELSE shortage_reason END,
           damage_note = CASE WHEN _kind = 'damage'
                              THEN trim(_reason) ELSE damage_note END,
           damage_photo_url = coalesce(
             nullif(trim(coalesce(_photo_url, '')), ''),
             damage_photo_url),
           updated_at = now()
     WHERE id = rec.id;
    PERFORM public.consignment_refresh_line(rec.id);
    PERFORM public.consignment_refresh_issue(rec.issue_id);
    INSERT INTO public.sr_liabilities
      (sr_user_id, issue_id, line_id, settlement_id, kind, qty,
       amount, reason, created_by)
    VALUES (rec.sr_user_id, rec.issue_id, rec.id, _settlement,
            _kind, rec.bad_qty, rec.bad_qty * rec.unit_price,
            trim(_reason), auth.uid())
    RETURNING id INTO v_liability;
    INSERT INTO public.sr_consignment_events
      (issue_id, line_id, settlement_id, sr_user_id, event_type,
       qty, value, note, details, created_by)
    VALUES (rec.issue_id, rec.id, _settlement, rec.sr_user_id,
            _kind, rec.bad_qty, rec.bad_qty * rec.unit_price,
            trim(_reason),
            jsonb_build_object('liability', v_liability), auth.uid());
    v_qty := v_qty + rec.bad_qty;
    v_value := v_value + rec.bad_qty * rec.unit_price;
  END LOOP;
  PERFORM set_config('app.sr_consignment_op', '', true);
  IF v_qty = 0 THEN RAISE EXCEPTION 'No shortage/damage declared'; END IF;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'declare_sr_consignment_' || _kind,
    jsonb_build_object('settlement', _settlement, 'qty', v_qty,
      'value', v_value, 'reason', trim(_reason)));
  RETURN jsonb_build_object('kind', _kind, 'qty', v_qty,
    'value', v_value);
END $$;
REVOKE ALL ON FUNCTION public.declare_sr_consignment_shortage(
  uuid, jsonb, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.declare_sr_consignment_shortage(
  uuid, jsonb, text, text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.accept_sr_liability(
  _liability uuid, _note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE l public.sr_liabilities%ROWTYPE;
BEGIN
  IF NOT public.consignment_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only a dealer manager/admin can accept a liability'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO l FROM public.sr_liabilities
   WHERE id = _liability FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Liability not found'; END IF;
  IF l.status = 'open' THEN
    UPDATE public.sr_liabilities
       SET status = 'accepted', accepted_by = auth.uid(),
           accepted_at = now(), updated_at = now()
     WHERE id = _liability;
    INSERT INTO public.sr_consignment_events
      (issue_id, line_id, settlement_id, sr_user_id, event_type,
       qty, value, note, created_by)
    VALUES (l.issue_id, l.line_id, l.settlement_id, l.sr_user_id,
            'liability_accepted', l.qty, l.amount,
            nullif(trim(coalesce(_note, '')), ''), auth.uid());
  END IF;
  RETURN jsonb_build_object('id', _liability, 'status', 'accepted',
    'amount', l.amount);
END $$;
REVOKE ALL ON FUNCTION public.accept_sr_liability(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.accept_sr_liability(uuid, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.settle_sr_liability(
  _liability uuid, _note text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE l public.sr_liabilities%ROWTYPE;
BEGIN
  IF NOT public.consignment_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only a dealer manager/admin can settle a liability'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_note), '') = '' THEN
    RAISE EXCEPTION
      'Write how the liability was settled (paid / forgiven / other)';
  END IF;
  SELECT * INTO l FROM public.sr_liabilities
   WHERE id = _liability FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Liability not found'; END IF;
  UPDATE public.sr_liabilities
     SET status = 'settled', settled_by = auth.uid(),
         settled_at = now(), settle_note = trim(_note),
         updated_at = now()
   WHERE id = _liability AND status IN ('open','accepted');
  INSERT INTO public.sr_consignment_events
    (issue_id, line_id, settlement_id, sr_user_id, event_type,
     qty, value, note, created_by)
  VALUES (l.issue_id, l.line_id, l.settlement_id, l.sr_user_id,
          'liability_settled', l.qty, l.amount, trim(_note),
          auth.uid());
  RETURN jsonb_build_object('id', _liability, 'status', 'settled');
END $$;
REVOKE ALL ON FUNCTION public.settle_sr_liability(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.settle_sr_liability(uuid, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.close_sr_consignment_settlement(
  _settlement uuid, _note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  st public.sr_consignment_settlements%ROWTYPE;
  v_summary jsonb; v_open integer;
BEGIN
  IF NOT public.consignment_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only a dealer manager/admin can close a settlement'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO st FROM public.sr_consignment_settlements
   WHERE id = _settlement FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Settlement not found'; END IF;
  IF st.status = 'closed' THEN
    RETURN jsonb_build_object('id', _settlement, 'status', 'closed',
      'summary', st.summary, 'duplicate', true);
  END IF;
  IF st.status <> 'open' THEN
    RAISE EXCEPTION 'Settlement is not open';
  END IF;
  SELECT count(*) INTO v_open FROM public.sr_liabilities
   WHERE settlement_id = _settlement AND status = 'open';
  IF v_open > 0 THEN
    RAISE EXCEPTION
      '% shortage/damage liability is not accepted yet — accept it before closing',
      v_open;
  END IF;
  v_summary := public.consignment_summary(st.sr_user_id, NULL, NULL)
    || jsonb_build_object(
      'settlement_no', st.settlement_no,
      'settlement_deposited', coalesce((
        SELECT sum(amount) FROM public.sr_consignment_deposits
         WHERE settlement_id = _settlement AND status = 'active'), 0),
      'settlement_returned_qty', coalesce((
        SELECT sum(qty) FROM public.sr_consignment_events
         WHERE settlement_id = _settlement
           AND event_type = 'returned'), 0),
      'settlement_returned_value', coalesce((
        SELECT sum(value) FROM public.sr_consignment_events
         WHERE settlement_id = _settlement
           AND event_type = 'returned'), 0));
  UPDATE public.sr_consignment_sales
     SET settlement_id = _settlement, updated_at = now()
   WHERE sr_user_id = st.sr_user_id AND status = 'active'
     AND settlement_id IS NULL;
  UPDATE public.sr_consignment_settlements
     SET status = 'closed', closed_by = auth.uid(),
         closed_at = now(), summary = v_summary,
         note = coalesce(nullif(trim(coalesce(_note, '')), ''), note),
         updated_at = now()
   WHERE id = _settlement;
  INSERT INTO public.sr_consignment_events
    (settlement_id, sr_user_id, event_type, note, details, created_by)
  VALUES (_settlement, st.sr_user_id, 'settlement_closed',
          nullif(trim(coalesce(_note, '')), ''), v_summary,
          auth.uid());
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'close_sr_consignment_settlement',
    jsonb_build_object('settlement', _settlement,
      'settlement_no', st.settlement_no, 'sr', st.sr_user_id,
      'summary', v_summary));
  RETURN jsonb_build_object('id', _settlement,
    'settlement_no', st.settlement_no, 'status', 'closed',
    'summary', v_summary);
END $$;
REVOKE ALL ON FUNCTION public.close_sr_consignment_settlement(
  uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.close_sr_consignment_settlement(
  uuid, text) TO authenticated;

-- ------------------------------------------------------------ reversal
CREATE OR REPLACE FUNCTION public.void_sr_consignment_sale(
  _consignment_sale uuid, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  cs public.sr_consignment_sales%ROWTYPE; rec record;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can void a consignment sale'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to void a sale';
  END IF;
  SELECT * INTO cs FROM public.sr_consignment_sales
   WHERE id = _consignment_sale FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Consignment sale not found'; END IF;
  IF cs.status = 'void' THEN
    RETURN jsonb_build_object('id', _consignment_sale,
      'void', true, 'duplicate', true);
  END IF;
  IF EXISTS (SELECT 1 FROM public.retailer_collection_allocations al
              WHERE al.sale_id IN (cs.sale_id, cs.accessory_sale_id)) THEN
    RAISE EXCEPTION
      'Money was already deposited against this sale — void the deposit first (Super Admin)';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sr_commission_accruals ac
              JOIN public.sr_consignment_lines l
                ON l.id = ac.consignment_line_id
             WHERE l.sale_id IN (cs.sale_id, cs.accessory_sale_id)
               AND ac.paid_amount > 0) THEN
    RAISE EXCEPTION
      'Commission for this sale was already paid by Dealer House — void that payout first (Super Admin)';
  END IF;
  UPDATE public.sr_commission_accruals ac SET status = 'void'
    FROM public.sr_consignment_lines l
   WHERE l.id = ac.consignment_line_id
     AND l.sale_id IN (cs.sale_id, cs.accessory_sale_id)
     AND ac.status = 'accrued';
  PERFORM set_config('app.sr_consignment_op', '1', true);
  IF cs.sale_id IS NOT NULL THEN
    PERFORM public.delete_retailer_credit_sale(cs.sale_id, _reason);
  END IF;
  IF cs.accessory_sale_id IS NOT NULL THEN
    PERFORM set_config('erp.retailer_credit_op', '1', true);
    DELETE FROM public.retailer_ledger
     WHERE sale_id = cs.accessory_sale_id;
    DELETE FROM public.sales WHERE id = cs.accessory_sale_id;
    PERFORM public.recompute_retailer_ledger(cs.assignment_id);
    PERFORM set_config('erp.retailer_credit_op', '', true);
  END IF;
  FOR rec IN
    SELECT * FROM public.sr_consignment_lines
     WHERE sale_id IN (cs.sale_id, cs.accessory_sale_id)
       AND qty_sold > 0
     ORDER BY id FOR UPDATE
  LOOP
    IF rec.kind = 'phone' THEN
      UPDATE public.inventory_items SET status = 'with_sr'
       WHERE id = rec.item_id AND status = 'in_stock';
      UPDATE public.sr_consignment_lines
         SET qty_sold = 0, sold_value = 0, sale_id = NULL,
             assignment_id = NULL, retailer_id = NULL,
             sold_on = NULL, updated_at = now()
       WHERE id = rec.id;
    ELSE
      INSERT INTO public.accessory_movements
        (product_id, branch_id, movement_type, qty_delta, reference,
         reason, created_by)
      VALUES (rec.product_id, rec.branch_id, 'sale',
              rec.qty_sold, cs.accessory_invoice_no,
              'SR consignment sale voided: ' || trim(_reason),
              auth.uid());
      UPDATE public.sr_consignment_lines
         SET qty_sold = 0, sold_value = 0, sale_id = NULL,
             assignment_id = NULL, retailer_id = NULL,
             sold_on = NULL, updated_at = now()
       WHERE id = rec.id;
    END IF;
    PERFORM public.consignment_refresh_line(rec.id);
    PERFORM public.consignment_refresh_issue(rec.issue_id);
    INSERT INTO public.sr_consignment_events
      (issue_id, line_id, sr_user_id, event_type, qty, note,
       created_by)
    VALUES (rec.issue_id, rec.id, cs.sr_user_id, 'voided',
            rec.qty_sold, trim(_reason), auth.uid());
  END LOOP;
  PERFORM set_config('app.sr_consignment_op', '', true);
  UPDATE public.sr_consignment_sales
     SET status = 'void', updated_at = now()
   WHERE id = _consignment_sale;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'void_sr_consignment_sale',
    jsonb_build_object('consignment_sale', _consignment_sale,
      'invoice_no', cs.invoice_no, 'reason', trim(_reason)));
  RETURN jsonb_build_object('id', _consignment_sale, 'void', true);
END $$;
REVOKE ALL ON FUNCTION public.void_sr_consignment_sale(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.void_sr_consignment_sale(uuid, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.void_sr_consignment_deposit(
  _deposit uuid, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE d public.sr_consignment_deposits%ROWTYPE;
BEGIN
  IF NOT public.has_role(auth.uid(), 'super_admin') THEN
    RAISE EXCEPTION 'Only Super Admin can void a deposit'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to void a deposit';
  END IF;
  SELECT * INTO d FROM public.sr_consignment_deposits
   WHERE id = _deposit FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Deposit not found'; END IF;
  IF d.status = 'void' THEN
    RETURN jsonb_build_object('id', _deposit, 'void', true,
      'duplicate', true);
  END IF;
  IF d.collection_id IS NOT NULL THEN
    PERFORM public.delete_retailer_collection(
      d.collection_id, _reason);
  END IF;
  UPDATE public.sr_consignment_deposits
     SET status = 'void', collection_id = NULL, updated_at = now()
   WHERE id = _deposit;
  INSERT INTO public.sr_consignment_events
    (settlement_id, sr_user_id, event_type, value, note, created_by)
  VALUES (d.settlement_id, d.sr_user_id, 'voided', d.amount,
          'Deposit voided: ' || trim(_reason), auth.uid());
  RETURN jsonb_build_object('id', _deposit, 'void', true);
END $$;
REVOKE ALL ON FUNCTION public.void_sr_consignment_deposit(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.void_sr_consignment_deposit(
  uuid, text) TO authenticated;

-- ------------------------------------------------------------ reads
CREATE OR REPLACE FUNCTION public.get_sr_consignment_dashboard(
  _sr uuid DEFAULT NULL, _from date DEFAULT NULL, _to date DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_all boolean := public.consignment_can_read_all(auth.uid());
  v_sr uuid := CASE WHEN v_all THEN _sr ELSE auth.uid() END;
BEGIN
  IF NOT v_all AND NOT EXISTS (
       SELECT 1 FROM public.user_roles
        WHERE user_id = auth.uid() AND role = 'sr') THEN
    RAISE EXCEPTION 'Not allowed to view SR consignment'
      USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object(
    'summary', public.consignment_summary(v_sr, _from, _to),
    'stock_locations', CASE WHEN v_all
      THEN public.consignment_stock_locations() END,
    'can_manage', public.consignment_can_manage(auth.uid()),
    'is_super_admin', public.has_role(auth.uid(), 'super_admin'),
    'sr_summaries', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'sr_user_id', p.id, 'sr_name', p.full_name,
               'summary', public.consignment_summary(p.id, _from, _to))
             ORDER BY p.full_name)
        FROM public.profiles p
        JOIN public.sr_profiles sp ON sp.user_id = p.id
       WHERE v_sr IS NULL OR p.id = v_sr), '[]'::jsonb),
    'issues', coalesce((
      SELECT jsonb_agg(row ORDER BY row->>'issued_on' DESC,
                       row->>'created_at' DESC)
        FROM (
          SELECT jsonb_build_object(
            'id', i.id, 'challan_no', i.challan_no,
            'sr_user_id', i.sr_user_id, 'sr_name', p.full_name,
            'brand', i.brand, 'status', i.status,
            'issued_on', i.issued_on,
            'acknowledged_at', i.acknowledged_at,
            'note', i.note, 'created_at', i.created_at,
            'qty', (SELECT coalesce(sum(qty_issued), 0)
                      FROM public.sr_consignment_lines l
                     WHERE l.issue_id = i.id),
            'value', (SELECT coalesce(sum(qty_issued * unit_price), 0)
                        FROM public.sr_consignment_lines l
                       WHERE l.issue_id = i.id),
            'sold_qty', (SELECT coalesce(sum(qty_sold), 0)
                           FROM public.sr_consignment_lines l
                          WHERE l.issue_id = i.id),
            'sold_value', (SELECT coalesce(sum(sold_value), 0)
                             FROM public.sr_consignment_lines l
                            WHERE l.issue_id = i.id),
            'returned_qty', (SELECT coalesce(sum(qty_returned), 0)
                               FROM public.sr_consignment_lines l
                              WHERE l.issue_id = i.id),
            'returned_value', (SELECT coalesce(
                                 sum(qty_returned * unit_price), 0)
                                 FROM public.sr_consignment_lines l
                                WHERE l.issue_id = i.id),
            'in_hand_qty', (SELECT coalesce(sum(
                              public.consignment_line_in_hand(l)), 0)
                              FROM public.sr_consignment_lines l
                             WHERE l.issue_id = i.id),
            'in_hand_value', (SELECT coalesce(sum(
                                public.consignment_line_in_hand(l)
                                * l.unit_price), 0)
                                FROM public.sr_consignment_lines l
                               WHERE l.issue_id = i.id),
            'shortage_qty', (SELECT coalesce(sum(qty_shortage), 0)
                               FROM public.sr_consignment_lines l
                              WHERE l.issue_id = i.id),
            'shortage_value', (SELECT coalesce(
                                 sum(qty_shortage * unit_price), 0)
                                 FROM public.sr_consignment_lines l
                                WHERE l.issue_id = i.id),
            'lines', coalesce((
              SELECT jsonb_agg(jsonb_build_object(
                       'id', l.id, 'kind', l.kind,
                       'item_id', l.item_id,
                       'product_id', l.product_id,
                       'product_label', l.product_label,
                       'imei', l.imei, 'brand', l.brand,
                       'qty_issued', l.qty_issued,
                       'qty_sold', l.qty_sold,
                       'qty_returned', l.qty_returned,
                       'qty_shortage', l.qty_shortage,
                       'qty_damaged', l.qty_damaged,
                       'qty_in_hand',
                         public.consignment_line_in_hand(l),
                       'unit_price', l.unit_price,
                       'sold_value', l.sold_value,
                       'status', l.status,
                       'age_days', public.consignment_today()
                                   - i.issued_on)
                     ORDER BY l.product_label, l.imei)
                FROM public.sr_consignment_lines l
               WHERE l.issue_id = i.id), '[]'::jsonb)
          ) AS row
            FROM public.sr_consignment_issues i
            LEFT JOIN public.profiles p ON p.id = i.sr_user_id
           WHERE (v_sr IS NULL OR i.sr_user_id = v_sr)
             AND (_from IS NULL OR i.issued_on >= _from)
             AND (_to IS NULL OR i.issued_on <= _to)
           ORDER BY i.issued_on DESC, i.created_at DESC
           LIMIT 200) s), '[]'::jsonb),
    'custody', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'id', l.id, 'issue_id', l.issue_id,
               'challan_no', i.challan_no,
               'sr_user_id', l.sr_user_id, 'sr_name', p.full_name,
               'brand', l.brand, 'kind', l.kind,
               'item_id', l.item_id, 'product_id', l.product_id,
               'product_label', l.product_label, 'imei', l.imei,
               'qty_in_hand', public.consignment_line_in_hand(l),
               'unit_price', l.unit_price,
               'value', public.consignment_line_in_hand(l)
                        * l.unit_price,
               'issued_on', i.issued_on,
               'age_days', public.consignment_today() - i.issued_on)
             ORDER BY i.issued_on, l.product_label)
        FROM public.sr_consignment_lines l
        JOIN public.sr_consignment_issues i ON i.id = l.issue_id
        LEFT JOIN public.profiles p ON p.id = l.sr_user_id
       WHERE public.consignment_line_in_hand(l) > 0
         AND l.status <> 'cancelled'
         AND (v_sr IS NULL OR l.sr_user_id = v_sr)), '[]'::jsonb),
    'sales', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'id', cs.id, 'sr_user_id', cs.sr_user_id,
               'sr_name', p.full_name,
               'assignment_id', cs.assignment_id,
               'retailer_id', cs.retailer_id,
               'retailer_name', r.shop_name,
               'brand', cs.brand, 'invoice_no', cs.invoice_no,
               'accessory_invoice_no', cs.accessory_invoice_no,
               'qty', cs.qty, 'gross_value', cs.gross_value,
               'discount', cs.discount, 'total', cs.total,
               'received_now', cs.received_now,
               'received_method', cs.received_method,
               'retailer_due', cs.total - cs.received_now,
               'status', cs.status, 'created_at', cs.created_at)
             ORDER BY cs.created_at DESC)
        FROM public.sr_consignment_sales cs
        LEFT JOIN public.profiles p ON p.id = cs.sr_user_id
        LEFT JOIN public.retailers r ON r.id = cs.retailer_id
       WHERE (v_sr IS NULL OR cs.sr_user_id = v_sr)
       LIMIT 200), '[]'::jsonb),
    'settlements', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'id', st.id, 'settlement_no', st.settlement_no,
               'sr_user_id', st.sr_user_id, 'sr_name', p.full_name,
               'status', st.status, 'opened_on', st.opened_on,
               'closed_at', st.closed_at, 'summary', st.summary,
               'note', st.note)
             ORDER BY st.created_at DESC)
        FROM public.sr_consignment_settlements st
        LEFT JOIN public.profiles p ON p.id = st.sr_user_id
       WHERE (v_sr IS NULL OR st.sr_user_id = v_sr)
       LIMIT 100), '[]'::jsonb),
    'deposits', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'id', d.id, 'settlement_id', d.settlement_id,
               'sr_user_id', d.sr_user_id, 'sr_name', p.full_name,
               'retailer_name', r.shop_name, 'amount', d.amount,
               'method', d.method, 'reference', d.reference,
               'receipt_no', d.receipt_no, 'status', d.status,
               'deposited_on', d.deposited_on,
               'cheque_status', c.cheque_status)
             ORDER BY d.created_at DESC)
        FROM public.sr_consignment_deposits d
        LEFT JOIN public.profiles p ON p.id = d.sr_user_id
        LEFT JOIN public.retailers r ON r.id = d.retailer_id
        LEFT JOIN public.retailer_collections c
          ON c.id = d.collection_id
       WHERE (v_sr IS NULL OR d.sr_user_id = v_sr)
       LIMIT 200), '[]'::jsonb),
    'liabilities', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'id', l.id, 'sr_user_id', l.sr_user_id,
               'sr_name', p.full_name, 'kind', l.kind,
               'qty', l.qty, 'amount', l.amount,
               'status', l.status, 'reason', l.reason,
               'settlement_id', l.settlement_id, 'decision_type', l.decision_type, 'decision_amount', l.decision_amount, 'responsible_name', l.responsible_name, 'decision_note', l.decision_note,
               'created_at', l.created_at)
             ORDER BY l.created_at DESC)
        FROM public.sr_liabilities l
        LEFT JOIN public.profiles p ON p.id = l.sr_user_id
       WHERE (v_sr IS NULL OR l.sr_user_id = v_sr)
       LIMIT 200), '[]'::jsonb),
    'ageing_days', coalesce((SELECT sr_consignment_ageing_days
                               FROM public.app_settings
                              WHERE id = 1), 7),
    'commission_chart', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'id', c.id, 'product_id', c.product_id,
               'brand', c.brand, 'model', c.model,
               'variant', c.variant,
               'commission_type', c.commission_type,
               'rate', c.rate, 'base_type', c.base_type,
               'effective_from', c.effective_from,
               'effective_to', c.effective_to,
               'active', c.active, 'note', c.note)
             ORDER BY c.brand, c.model, c.effective_from DESC)
        FROM public.sr_commission_chart c), '[]'::jsonb),
    'commission', jsonb_build_object(
      'calculated_pending', coalesce((
        SELECT sum(amount - paid_amount)
          FROM public.sr_commission_accruals
         WHERE status = 'accrued'
           AND (v_sr IS NULL OR sr_user_id = v_sr)), 0),
      'paid_received', coalesce((
        SELECT sum(amount) FROM public.sr_commission_payouts
         WHERE status = 'active'
           AND (v_sr IS NULL OR sr_user_id = v_sr)), 0),
      'remaining_to_give', coalesce((
        SELECT sum(amount - paid_amount)
          FROM public.sr_commission_accruals
         WHERE status = 'accrued'
           AND (v_sr IS NULL OR sr_user_id = v_sr)), 0),
      'payouts', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
                 'id', po.id, 'voucher_no', po.voucher_no,
                 'sr_user_id', po.sr_user_id,
                 'sr_name', p.full_name, 'amount', po.amount,
                 'method', po.method, 'paid_on', po.paid_on,
                 'reference', po.reference, 'status', po.status)
               ORDER BY po.created_at DESC)
          FROM public.sr_commission_payouts po
          LEFT JOIN public.profiles p ON p.id = po.sr_user_id
         WHERE (v_sr IS NULL OR po.sr_user_id = v_sr)
         LIMIT 100), '[]'::jsonb)),
    'alerts', coalesce((

      SELECT jsonb_agg(jsonb_build_object(
               'type', 'ageing', 'sr_user_id', l.sr_user_id,
               'sr_name', p.full_name, 'imei', l.imei,
               'product_label', l.product_label,
               'qty', public.consignment_line_in_hand(l),
               'value', public.consignment_line_in_hand(l)
                        * l.unit_price,
               'age_days', public.consignment_today() - i.issued_on)
             ORDER BY i.issued_on)
        FROM public.sr_consignment_lines l
        JOIN public.sr_consignment_issues i ON i.id = l.issue_id
        LEFT JOIN public.profiles p ON p.id = l.sr_user_id
       WHERE public.consignment_line_in_hand(l) > 0
         AND l.status <> 'cancelled'
         AND public.consignment_today() - i.issued_on > 7
         AND (v_sr IS NULL OR l.sr_user_id = v_sr)), '[]'::jsonb)
  );
END $$;
REVOKE ALL ON FUNCTION public.get_sr_consignment_dashboard(
  uuid, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_sr_consignment_dashboard(
  uuid, date, date) TO authenticated;

-- ------------------------------------------------------------ offline
-- Route sale queues offline (kind 'sr_consignment_sale'); replay
-- calls sell_sr_consignment with the op client_ref as idempotency
-- key, so custody/credit/price rules re-check at sync and a clash
-- conflicts visibly. First sync wins.
DO $$
DECLARE v_con name;
BEGIN
  SELECT conname INTO v_con FROM pg_constraint
   WHERE conrelid = 'public.offline_ops'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%kind%'
     AND pg_get_constraintdef(oid) LIKE '%sale%';
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.offline_ops DROP CONSTRAINT %I',
                   v_con);
  END IF;
END $$;
ALTER TABLE public.offline_ops ADD CONSTRAINT offline_ops_kind_check
  CHECK (status IN ('conflict', 'claimed')
         OR kind IN ('sale', 'kisti', 'expense',
                     'retailer_credit_sale', 'retailer_collection',
                     'accessory_sale', 'sales_order', 'sr_visit',
                     'sr_consignment_sale'));
CREATE OR REPLACE FUNCTION public.apply_offline_op(
  _client_ref uuid, _kind text, _payload jsonb, _queued_at timestamptz, _device text, _actor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE prev public.offline_ops; res jsonb; br uuid; cust uuid; sale_id uuid; st text; v_claimed boolean; v_move uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF _actor IS NOT NULL AND _actor <> auth.uid() THEN
    RAISE EXCEPTION 'This queue belongs to another account';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.offline_ops
                  WHERE client_ref = _client_ref) THEN
    IF _queued_at IS NULL
       OR _queued_at < now() - interval '30 days' THEN
      RAISE EXCEPTION 'This offline entry is more than 30 days old and can no longer be synced — enter it manually with today''s date and inform an admin'
        USING ERRCODE = '22023';
    END IF;
    IF _queued_at > now() + interval '1 day' THEN
      RAISE EXCEPTION 'This offline entry is dated in the future — check the device clock and sync again'
        USING ERRCODE = '22023';
    END IF;
  END IF;
  br := nullif(_payload->>'branch','')::uuid;
  IF br IS NULL AND _kind IN ('retailer_credit_sale',
                              'retailer_collection',
                              'sales_order', 'sr_visit') THEN
    br := public.dealer_house_branch();
  END IF;

  INSERT INTO public.offline_ops(client_ref, user_id, branch_id, kind, payload, device, queued_at, status)
  VALUES (_client_ref, auth.uid(), br, _kind, _payload, _device, _queued_at, 'claimed')
  ON CONFLICT (client_ref) DO NOTHING;
  v_claimed := FOUND;
  WHILE NOT v_claimed LOOP
    SELECT * INTO prev FROM public.offline_ops WHERE client_ref = _client_ref FOR UPDATE;
    IF NOT FOUND THEN
      INSERT INTO public.offline_ops(client_ref, user_id, branch_id, kind, payload, device, queued_at, status)
      VALUES (_client_ref, auth.uid(), br, _kind, _payload, _device, _queued_at, 'claimed')
      ON CONFLICT (client_ref) DO NOTHING;
      v_claimed := FOUND;
      CONTINUE;
    END IF;
    IF prev.status = 'claimed' THEN
      RETURN jsonb_build_object('status', 'conflict', 'error', 'This offline operation is already being replayed by another session');
    END IF;
    RETURN jsonb_build_object('status', prev.status, 'result', prev.result, 'error', prev.error);
  END LOOP;

  PERFORM public.set_offline_replay(_queued_at, auth.uid());

  BEGIN
    IF _kind = 'sale' THEN
      cust := nullif(_payload->>'customer','')::uuid;
      IF cust IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.customers WHERE id = cust AND branch_id = br) THEN
        cust := NULL;
      END IF;
      IF cust IS NULL AND coalesce(_payload->>'phone','') <> '' THEN
        IF NOT public.can_operate_branch(auth.uid(), br) THEN RAISE EXCEPTION 'Not allowed for this branch'; END IF;
        SELECT id INTO cust FROM public.customers WHERE phone = _payload->>'phone' AND branch_id = br ORDER BY created_at LIMIT 1;
        IF cust IS NULL THEN
          INSERT INTO public.customers(branch_id, name, phone, nid)
          VALUES (br, coalesce(nullif(_payload->>'cust_name',''), _payload->>'phone'), _payload->>'phone', nullif(_payload->>'nid',''))
          RETURNING id INTO cust;
        END IF;
      END IF;
      sale_id := public.create_sale(br, cust, _payload->'items', coalesce((_payload->>'discount')::numeric,0),
        coalesce((_payload->>'paid')::numeric,0), _payload->>'method', _payload->>'sale_type',
        nullif(_payload->>'months','')::int, nullif(_payload->>'discount_reason',''));
      res := jsonb_build_object('sale_id', sale_id);
    ELSIF _kind = 'kisti' THEN
      SELECT branch_id INTO br FROM public.installments WHERE id = (_payload->>'inst')::uuid;
      PERFORM public.pay_installment((_payload->>'inst')::uuid, (_payload->>'amount')::numeric,
        coalesce(nullif(_payload->>'method',''), 'cash'));
      res := '{}'::jsonb;
    ELSIF _kind = 'expense' THEN
      st := public.submit_expense(br, _payload->>'category', (_payload->>'amount')::numeric, (_payload->>'date')::date,
        _payload->>'method', coalesce(_payload->>'note',''), coalesce(_payload->>'attachment',''),
        nullif(_payload->>'bill_no',''));
      res := jsonb_build_object('expense_voucher', st);
    ELSIF _kind = 'retailer_credit_sale' THEN
      res := public.offline_apply_retailer_credit_sale(_payload, NULL)
             || jsonb_build_object('kind', _kind,
                                   'client_ref', _client_ref);
    ELSIF _kind = 'retailer_collection' THEN
      res := public.record_retailer_collection(
        nullif(_payload->>'assignment','')::uuid,
        (_payload->>'amount')::numeric,
        _payload->>'method',
        nullif(trim(coalesce(_payload->>'reference','')), ''),
        nullif(_payload->>'collected_on','')::date,
        CASE WHEN _payload->'allocations' IS NULL
                  OR _payload->'allocations' = 'null'::jsonb
             THEN NULL ELSE _payload->'allocations' END,
        nullif(trim(coalesce(_payload->>'note','')), ''),
        nullif(trim(coalesce(_payload->>'cheque_no','')), ''),
        nullif(_payload->>'cheque_date','')::date)
        || jsonb_build_object('kind', _kind,
                              'client_ref', _client_ref);
    ELSIF _kind = 'accessory_sale' THEN
      -- Public dialog RPC: branch permission, stock and method are
      -- re-checked at sync; method + reference ride the payload.
      v_move := public.record_accessory_movement(
        nullif(_payload->>'product','')::uuid,
        coalesce(br, nullif(_payload->>'branch','')::uuid),
        'sale',
        coalesce((_payload->>'qty')::integer, 0),
        NULL,
        nullif(_payload->>'moved_on','')::date,
        nullif(trim(coalesce(_payload->>'note','')), ''),
        coalesce(nullif(_payload->>'method',''), 'cash'),
        nullif(trim(coalesce(_payload->>'reference','')), ''),
        nullif(trim(coalesce(_payload->>'cheque_no','')), ''),
        nullif(_payload->>'cheque_date','')::date);
      res := jsonb_build_object('kind', _kind,
                                'client_ref', _client_ref,
                                'movement_id', v_move);
    ELSIF _kind = 'sales_order' THEN
      -- Public RPC inside: assigned-SR-or-approver, retailer
      -- approved/active, brand/price/minimum rules re-checked;
      -- the op client_ref is the order idempotency key, and the
      -- queued Dhaka date becomes the order date (0111 replay
      -- clock). No stock/ledger effect until delivery/invoice.
      res := public.create_sales_order(
        nullif(_payload->>'assignment','')::uuid,
        _payload->'lines',
        nullif(_payload->>'valid_days','')::integer,
        nullif(trim(coalesce(_payload->>'note','')), ''),
        nullif(trim(coalesce(_payload->>'override_reason','')), ''),
        _client_ref)
        || jsonb_build_object('kind', _kind,
                              'client_ref', _client_ref);
    ELSIF _kind = 'sr_visit' THEN
      -- Public RPCs inside: own-SR, assignment, outcome and
      -- GPS-consent rules re-checked at sync; the op client_ref
      -- is the idempotency key for check-in/workday/new
      -- retailer, and payload.visit_client_ref resolves a
      -- visit that was itself queued offline. Device event
      -- times ride the payload (queued_at fallback).
      IF _payload->>'action' = 'workday_check_in' THEN
        res := public.sr_workday_check_in(
          coalesce((_payload->>'gps_consent')::boolean, false),
          nullif(_payload->>'lat','')::numeric,
          nullif(_payload->>'lng','')::numeric,
          nullif(_payload->>'accuracy','')::numeric,
          _client_ref,
          coalesce(nullif(_payload->>'at','')::timestamptz,
                   _queued_at));
      ELSIF _payload->>'action' = 'workday_check_out' THEN
        res := public.sr_workday_check_out(
          nullif(_payload->>'lat','')::numeric,
          nullif(_payload->>'lng','')::numeric,
          nullif(_payload->>'accuracy','')::numeric,
          coalesce(nullif(_payload->>'at','')::timestamptz,
                   _queued_at));
      ELSIF _payload->>'action' = 'visit_check_in' THEN
        res := public.sr_visit_check_in(
          nullif(_payload->>'retailer','')::uuid,
          nullif(_payload->>'assignment','')::uuid,
          nullif(_payload->>'route_stop','')::uuid,
          coalesce((_payload->>'gps_consent')::boolean, false),
          nullif(_payload->>'lat','')::numeric,
          nullif(_payload->>'lng','')::numeric,
          nullif(_payload->>'accuracy','')::numeric,
          _client_ref,
          coalesce(nullif(_payload->>'at','')::timestamptz,
                   _queued_at));
      ELSIF _payload->>'action' = 'visit_check_out' THEN
        res := public.sr_visit_check_out(
          coalesce(nullif(_payload->>'visit','')::uuid,
            (SELECT id FROM public.sr_visits
              WHERE client_ref =
                nullif(_payload->>'visit_client_ref','')::uuid)),
          _payload->>'outcome',
          nullif(trim(coalesce(_payload->>'no_order_reason','')), ''),
          nullif(_payload->>'follow_up_date','')::date,
          nullif(trim(coalesce(_payload->>'stock_check_note','')), ''),
          nullif(trim(coalesce(_payload->>'note','')), ''),
          nullif(_payload->>'sales_order','')::uuid,
          nullif(_payload->>'collection','')::uuid,
          nullif(_payload->>'new_retailer','')::uuid,
          nullif(_payload->>'lat','')::numeric,
          nullif(_payload->>'lng','')::numeric,
          nullif(_payload->>'accuracy','')::numeric,
          coalesce(nullif(_payload->>'at','')::timestamptz,
                   _queued_at));
      ELSIF _payload->>'action' = 'location_point' THEN
        res := public.record_sr_location_point(
          nullif(_payload->>'lat','')::numeric,
          nullif(_payload->>'lng','')::numeric,
          nullif(_payload->>'accuracy','')::numeric,
          coalesce(nullif(_payload->>'at','')::timestamptz,
                   _queued_at),
          _client_ref);
      ELSIF _payload->>'action' = 'new_retailer' THEN
        res := public.sr_register_new_retailer(
          _payload->>'shop_name', _payload->>'phone',
          nullif(trim(coalesce(_payload->>'owner_name','')), ''),
          nullif(trim(coalesce(_payload->>'area','')), ''),
          nullif(trim(coalesce(_payload->>'address','')), ''),
          _payload->>'brand',
          nullif(_payload->>'lat','')::numeric,
          nullif(_payload->>'lng','')::numeric,
          nullif(_payload->>'accuracy','')::numeric,
          _client_ref);
      ELSE
        RAISE EXCEPTION 'Unknown SR field action';
      END IF;
      res := res || jsonb_build_object('kind', _kind,
                              'client_ref', _client_ref);
    ELSIF _kind = 'sr_consignment_sale' THEN
      res := public.sell_sr_consignment(
        (_payload->>'assignment_id')::uuid,
        _payload->'lines',
        coalesce((_payload->>'received_now')::numeric, 0),
        coalesce(_payload->>'received_method', 'cash'),
        nullif(_payload->>'override_reason', ''),
        nullif(_payload->>'note', ''), _client_ref);
    ELSE
      RAISE EXCEPTION 'Unknown offline action';
    END IF;
  EXCEPTION WHEN OTHERS THEN
    PERFORM public.clear_offline_replay();
    UPDATE public.offline_ops SET status = 'conflict', error = SQLERRM, synced_at = now()
     WHERE client_ref = _client_ref;
    INSERT INTO public.audit_logs(user_id, action, details)
    VALUES (auth.uid(), 'offline_conflict', jsonb_build_object('kind', _kind, 'error', SQLERRM, 'queued_at', _queued_at, 'device', _device));
    RETURN jsonb_build_object('status', 'conflict', 'error', SQLERRM);
  END;

  PERFORM public.clear_offline_replay();
  UPDATE public.offline_ops SET status = 'applied', result = res, synced_at = now()
   WHERE client_ref = _client_ref;
  INSERT INTO public.audit_logs(user_id, action, details)
  VALUES (auth.uid(), 'offline_sync', jsonb_build_object('kind', _kind, 'client_ref', _client_ref,
           'queued_at', _queued_at, 'result', res));
  RETURN jsonb_build_object('status', 'applied', 'result', res);
END $$;REVOKE ALL ON FUNCTION public.apply_offline_op(
  uuid, text, jsonb, timestamptz, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_offline_op(
  uuid, text, jsonb, timestamptz, text, uuid) TO authenticated;
-- ------------------------------------------------- commission chart
-- User rule (2027-01-02): SR commission is per product — sometimes
-- percentage, sometimes fixed per piece (৳10/20/40/50). The chart
-- sets type + rate + percentage base (sale price or collected
-- amount; default collected, matching the existing SR commission
-- policy) with effective dates/history like the price list. Every
-- sold line snapshots the rule used. Commission is calculated and
-- shown as pending, but the SR receives it ONLY when Central
-- Dealer House actually pays through the existing explicit payout
-- (record_sr_commission_payout: partial, method, voucher,
-- Super Admin void with reason). No second commission ledger:
-- chart commission accrues into sr_commission_accruals, and the
-- collection-time profile-% accrual is adjusted so consignment
-- money never accrues twice.
CREATE TABLE IF NOT EXISTS public.sr_commission_chart (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES public.products(id),
  brand text NOT NULL,
  model text NOT NULL,
  variant text,
  commission_type text NOT NULL
    CHECK (commission_type IN ('percent', 'fixed')),
  rate numeric NOT NULL CHECK (rate >= 0),
  base_type text NOT NULL DEFAULT 'collected'
    CHECK (base_type IN ('collected', 'sale_price')),
  effective_from date NOT NULL
    DEFAULT (now() AT TIME ZONE 'Asia/Dhaka')::date,
  effective_to date,
  active boolean NOT NULL DEFAULT true,
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, effective_from)
);
CREATE INDEX IF NOT EXISTS idx_sr_commission_chart_product
  ON public.sr_commission_chart (product_id, effective_from DESC);
ALTER TABLE public.sr_commission_chart ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sr_commission_chart_select
  ON public.sr_commission_chart;
CREATE POLICY sr_commission_chart_select
  ON public.sr_commission_chart FOR SELECT TO authenticated
  USING (public.consignment_can_read_all(auth.uid())
         OR public.has_role(auth.uid(), 'sr'));
REVOKE ALL ON public.sr_commission_chart FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE ON public.sr_commission_chart
  FROM authenticated;
GRANT SELECT ON public.sr_commission_chart TO authenticated;
GRANT ALL ON public.sr_commission_chart TO service_role;

ALTER TABLE public.sr_consignment_lines
  ADD COLUMN IF NOT EXISTS commission_type text,
  ADD COLUMN IF NOT EXISTS commission_rate numeric,
  ADD COLUMN IF NOT EXISTS commission_base text,
  ADD COLUMN IF NOT EXISTS commission_amount numeric;
ALTER TABLE public.sr_commission_accruals
  ADD COLUMN IF NOT EXISTS product_id uuid,
  ADD COLUMN IF NOT EXISTS consignment_line_id uuid,
  ADD COLUMN IF NOT EXISTS commission_type text,
  ADD COLUMN IF NOT EXISTS commission_rate numeric,
  ADD COLUMN IF NOT EXISTS commission_base text;

-- Ageing alert threshold (days). Unsold goods may stay with the
-- SR for a few days — alert only, never a block on the next issue.
ALTER TABLE public.app_settings
  ADD COLUMN IF NOT EXISTS sr_consignment_ageing_days integer
    NOT NULL DEFAULT 7;

CREATE OR REPLACE FUNCTION public.set_consignment_ageing_days(
  _days integer)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF NOT public.consignment_can_manage(auth.uid()) THEN
    RAISE EXCEPTION 'Only a dealer manager/admin can set this'
      USING ERRCODE = '42501';
  END IF;
  IF _days IS NULL OR _days < 1 OR _days > 90 THEN
    RAISE EXCEPTION 'Ageing alert days must be between 1 and 90';
  END IF;
  UPDATE public.app_settings
     SET sr_consignment_ageing_days = _days, updated_at = now()
   WHERE id = 1;
  RETURN _days;
END $$;
REVOKE ALL ON FUNCTION public.set_consignment_ageing_days(integer)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_consignment_ageing_days(integer)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.upsert_sr_commission_chart(
  _product uuid, _type text, _rate numeric, _base text,
  _effective_from date DEFAULT NULL, _note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  p public.products%ROWTYPE;
  v_from date := coalesce(_effective_from,
    public.consignment_today());
  v_id uuid;
BEGIN
  IF NOT (public.has_role(auth.uid(), 'super_admin')
          OR public.has_role(auth.uid(), 'dealer_admin')) THEN
    RAISE EXCEPTION
      'Only Super Admin / Dealer Admin can set the commission chart'
      USING ERRCODE = '42501';
  END IF;
  IF _type NOT IN ('percent', 'fixed') THEN
    RAISE EXCEPTION 'Commission type must be percent or fixed per piece';
  END IF;
  IF coalesce(_rate, -1) < 0 THEN
    RAISE EXCEPTION 'Commission rate cannot be negative';
  END IF;
  IF _type = 'percent' AND _rate > 100 THEN
    RAISE EXCEPTION 'Commission percentage cannot exceed 100';
  END IF;
  IF coalesce(_base, 'collected') NOT IN ('collected', 'sale_price') THEN
    RAISE EXCEPTION 'Percentage base must be collected or sale_price';
  END IF;
  SELECT * INTO p FROM public.products WHERE id = _product;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  -- Close the previous open row the day before the new rule.
  UPDATE public.sr_commission_chart
     SET effective_to = v_from - 1, updated_at = now()
   WHERE product_id = _product AND active
     AND effective_from < v_from
     AND (effective_to IS NULL OR effective_to >= v_from);
  INSERT INTO public.sr_commission_chart
    (product_id, brand, model, variant, commission_type, rate,
     base_type, effective_from, note, created_by)
  VALUES (_product, p.brand, p.model, p.variant, _type, _rate,
          CASE WHEN _type = 'fixed' THEN 'sale_price'
               ELSE coalesce(_base, 'collected') END,
          v_from, nullif(trim(coalesce(_note, '')), ''), auth.uid())
  ON CONFLICT (product_id, effective_from) DO UPDATE SET
    commission_type = EXCLUDED.commission_type,
    rate = EXCLUDED.rate, base_type = EXCLUDED.base_type,
    effective_to = NULL, active = true,
    note = EXCLUDED.note, updated_at = now()
  RETURNING id INTO v_id;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'upsert_sr_commission_chart',
    jsonb_build_object('chart', v_id, 'product', _product,
      'brand', p.brand, 'model', p.model, 'type', _type,
      'rate', _rate, 'base', _base, 'effective_from', v_from));
  RETURN jsonb_build_object('id', v_id, 'product_id', _product,
    'commission_type', _type, 'rate', _rate,
    'base_type', CASE WHEN _type = 'fixed' THEN 'sale_price'
                      ELSE coalesce(_base, 'collected') END,
    'effective_from', v_from);
END $$;
REVOKE ALL ON FUNCTION public.upsert_sr_commission_chart(
  uuid, text, numeric, text, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_sr_commission_chart(
  uuid, text, numeric, text, date, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.end_sr_commission_chart(
  _chart uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF NOT (public.has_role(auth.uid(), 'super_admin')
          OR public.has_role(auth.uid(), 'dealer_admin')) THEN
    RAISE EXCEPTION 'Only Super Admin / Dealer Admin can end a chart row'
      USING ERRCODE = '42501';
  END IF;
  UPDATE public.sr_commission_chart
     SET active = false,
         effective_to = public.consignment_today(),
         updated_at = now()
   WHERE id = _chart;
  RETURN jsonb_build_object('id', _chart, 'active', false);
END $$;
REVOKE ALL ON FUNCTION public.end_sr_commission_chart(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.end_sr_commission_chart(uuid)
  TO authenticated;

-- Snapshot + accrue chart commission for one sold consignment
-- line. Fixed-per-piece and percent-of-sale-price accrue now as
-- PENDING (status 'accrued' = calculated, to be given; received
-- only through explicit payout). Percent-of-collected accrues as
-- money is collected (collection adjustment below). No chart row
-- = existing profile % on collected, unchanged.
CREATE OR REPLACE FUNCTION public.consignment_accrue_commission(
  _line uuid, _qty integer, _sold_value numeric,
  _assignment uuid, _retailer uuid, _sale uuid)
RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  l public.sr_consignment_lines%ROWTYPE;
  c public.sr_commission_chart%ROWTYPE;
  v_amount numeric := 0;
BEGIN
  SELECT * INTO l FROM public.sr_consignment_lines WHERE id = _line;
  SELECT * INTO c FROM public.sr_commission_chart
   WHERE product_id = l.product_id AND active
     AND effective_from <= public.consignment_today()
     AND (effective_to IS NULL
          OR effective_to >= public.consignment_today())
   ORDER BY effective_from DESC LIMIT 1;
  IF NOT FOUND THEN
    UPDATE public.sr_consignment_lines
       SET commission_type = 'profile_percent',
           commission_base = 'collected', updated_at = now()
     WHERE id = _line;
    RETURN 0;
  END IF;
  IF c.commission_type = 'fixed' THEN
    v_amount := round(c.rate * _qty, 2);
  ELSIF c.base_type = 'sale_price' THEN
    v_amount := round(_sold_value * c.rate / 100, 2);
  END IF;
  UPDATE public.sr_consignment_lines
     SET commission_type = c.commission_type,
         commission_rate = c.rate, commission_base = c.base_type,
         commission_amount = coalesce(commission_amount, 0)
           + v_amount,
         updated_at = now()
   WHERE id = _line;
  IF v_amount > 0 THEN
    INSERT INTO public.sr_commission_accruals
      (sr_user_id, assignment_id, retailer_id, sale_id,
       base_amount, commission_pct, amount, status, product_id,
       consignment_line_id, commission_type, commission_rate,
       commission_base)
    VALUES (l.sr_user_id, _assignment, _retailer, _sale,
            CASE WHEN c.commission_type = 'fixed'
                 THEN _qty ELSE _sold_value END,
            CASE WHEN c.commission_type = 'percent'
                 THEN c.rate ELSE 0 END,
            v_amount, 'accrued', l.product_id, _line,
            c.commission_type, c.rate, c.base_type);
  END IF;
  RETURN v_amount;
END $$;
REVOKE ALL ON FUNCTION public.consignment_accrue_commission(
  uuid, integer, numeric, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;

-- Collection-time adjustment: the existing collection flow
-- accrues profile-% on the whole collection. Recompute that one
-- accrual from its allocations so consignment money follows the
-- chart snapshot and never accrues twice:
--   fixed / percent-of-sale-price line -> 0 here (accrued at sale)
--   percent-of-collected line         -> allocated x chart %
--   anything else                     -> allocated x profile %
CREATE OR REPLACE FUNCTION public.consignment_adjust_collection_accrual(
  _collection uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  a public.sr_commission_accruals%ROWTYPE;
  v_profile numeric;
  v_amount numeric;
  v_base numeric;
BEGIN
  SELECT * INTO a FROM public.sr_commission_accruals
   WHERE collection_id = _collection
   ORDER BY created_at DESC LIMIT 1;
  IF NOT FOUND OR a.paid_amount > 0 THEN RETURN; END IF;
  SELECT coalesce(commission_pct, 0) INTO v_profile
    FROM public.sr_profiles WHERE user_id = a.sr_user_id;
  SELECT
    coalesce(sum(al.amount * coalesce(f.factor,
      coalesce(v_profile, 0) / 100)), 0),
    coalesce(sum(al.amount), 0)
    INTO v_amount, v_base
    FROM public.retailer_collection_allocations al
    LEFT JOIN LATERAL (
      SELECT CASE
               WHEN NOT EXISTS (
                 SELECT 1 FROM public.sr_consignment_sales cs
                  WHERE cs.status = 'active'
                    AND al.sale_id IN (cs.sale_id,
                                       cs.accessory_sale_id))
                 THEN NULL
               ELSE coalesce((
                 SELECT sum(
                   (l.sold_value / nullif(t.total_value, 0))
                   * CASE
                       WHEN l.commission_type = 'percent'
                            AND l.commission_base = 'collected'
                         THEN coalesce(l.commission_rate, 0) / 100
                       WHEN l.commission_type IS NULL
                            OR l.commission_type = 'profile_percent'
                         THEN coalesce(v_profile, 0) / 100
                       ELSE 0 END)
                   FROM public.sr_consignment_lines l
                   CROSS JOIN (
                     SELECT sum(sold_value) AS total_value
                       FROM public.sr_consignment_lines
                      WHERE sale_id = al.sale_id
                        AND qty_sold > 0) t
                  WHERE l.sale_id = al.sale_id AND l.qty_sold > 0), 0)
             END AS factor
    ) f ON true
   WHERE al.collection_id = _collection;
  v_amount := round(v_amount, 2);
  IF v_amount <= 0 THEN
    DELETE FROM public.sr_commission_accruals WHERE id = a.id;
  ELSE
    UPDATE public.sr_commission_accruals
       SET amount = v_amount, base_amount = v_base
     WHERE id = a.id;
  END IF;
END $$;
REVOKE ALL ON FUNCTION
  public.consignment_adjust_collection_accrual(uuid)
  FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'record_retailer_collection_0127_inner') THEN
    ALTER FUNCTION public.record_retailer_collection(
      uuid, numeric, text, text, date, jsonb, text, text, date)
      RENAME TO record_retailer_collection_0127_inner;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'set_retailer_cheque_status_0127_inner') THEN
    ALTER FUNCTION public.set_retailer_cheque_status(uuid, text, text)
      RENAME TO set_retailer_cheque_status_0127_inner;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.record_retailer_collection_0127_inner(
  uuid, numeric, text, text, date, jsonb, text, text, date)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION
  public.set_retailer_cheque_status_0127_inner(uuid, text, text)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.record_retailer_collection(
  _assignment uuid, _amount numeric, _method text,
  _reference text DEFAULT NULL, _collected_on date DEFAULT NULL,
  _allocations jsonb DEFAULT NULL, _note text DEFAULT NULL,
  _cheque_no text DEFAULT NULL, _cheque_date date DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v jsonb;
BEGIN
  v := public.record_retailer_collection_0127_inner(
    _assignment, _amount, _method, _reference, _collected_on,
    _allocations, _note, _cheque_no, _cheque_date);
  IF (v->>'collection_id') IS NOT NULL THEN
    PERFORM public.consignment_adjust_collection_accrual(
      (v->>'collection_id')::uuid);
  END IF;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION public.record_retailer_collection(
  uuid, numeric, text, text, date, jsonb, text, text, date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_retailer_collection(
  uuid, numeric, text, text, date, jsonb, text, text, date)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.set_retailer_cheque_status(
  _collection uuid, _status text, _reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v jsonb;
BEGIN
  v := public.set_retailer_cheque_status_0127_inner(
    _collection, _status, _reason);
  PERFORM public.consignment_adjust_collection_accrual(_collection);
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION
  public.set_retailer_cheque_status(uuid, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.set_retailer_cheque_status(uuid, text, text)
  TO authenticated;

-- ------------------------------------------ shortage owner decision
-- User rule (2027-01-02): a shortage must NEVER be deducted from
-- SR commission or salary by default. Default state is pending
-- owner decision. Only an explicit owner/Super Admin decision
-- entry records how it is handled; even a decision to deduct is
-- recorded as a decision only — this system never nets it
-- against commission or payroll automatically.
ALTER TABLE public.sr_liabilities
  ADD COLUMN IF NOT EXISTS decision_type text NOT NULL
    DEFAULT 'pending_owner_decision'
    CHECK (decision_type IN ('pending_owner_decision',
      'institution_bears', 'sr_pays_separately',
      'responsible_pays', 'investigation', 'waived',
      'deduct_from_commission', 'deduct_from_salary')),
  ADD COLUMN IF NOT EXISTS decision_amount numeric,
  ADD COLUMN IF NOT EXISTS responsible_name text,
  ADD COLUMN IF NOT EXISTS decision_date date,
  ADD COLUMN IF NOT EXISTS decision_note text,
  ADD COLUMN IF NOT EXISTS decided_by uuid,
  ADD COLUMN IF NOT EXISTS decided_at timestamptz;

CREATE OR REPLACE FUNCTION public.decide_sr_liability(
  _liability uuid, _decision text, _amount numeric DEFAULT NULL,
  _responsible text DEFAULT NULL, _note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE l public.sr_liabilities%ROWTYPE;
BEGIN
  IF NOT (public.has_role(auth.uid(), 'super_admin')
          OR public.has_role(auth.uid(), 'owner')) THEN
    RAISE EXCEPTION
      'Only the owner / Super Admin can decide a shortage'
      USING ERRCODE = '42501';
  END IF;
  IF _decision NOT IN ('institution_bears', 'sr_pays_separately',
      'responsible_pays', 'investigation', 'waived',
      'deduct_from_commission', 'deduct_from_salary') THEN
    RAISE EXCEPTION 'Unknown shortage decision %', _decision;
  END IF;
  IF _decision IN ('deduct_from_commission', 'deduct_from_salary')
     AND coalesce(trim(_note), '') = '' THEN
    RAISE EXCEPTION
      'A reason is required when the owner decides to deduct';
  END IF;
  SELECT * INTO l FROM public.sr_liabilities
   WHERE id = _liability FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Liability not found'; END IF;
  UPDATE public.sr_liabilities
     SET decision_type = _decision,
         decision_amount = coalesce(_amount, l.amount),
         responsible_name = nullif(trim(coalesce(_responsible, '')), ''),
         decision_date = public.consignment_today(),
         decision_note = nullif(trim(coalesce(_note, '')), ''),
         decided_by = auth.uid(), decided_at = now(),
         status = CASE WHEN _decision IN
             ('institution_bears', 'waived')
           THEN 'settled' ELSE status END,
         settled_by = CASE WHEN _decision IN
             ('institution_bears', 'waived')
           THEN auth.uid() ELSE settled_by END,
         settled_at = CASE WHEN _decision IN
             ('institution_bears', 'waived')
           THEN now() ELSE settled_at END,
         updated_at = now()
   WHERE id = _liability;
  INSERT INTO public.sr_consignment_events
    (issue_id, line_id, settlement_id, sr_user_id, event_type,
     qty, value, note, details, created_by)
  VALUES (l.issue_id, l.line_id, l.settlement_id, l.sr_user_id,
          'liability_decided', l.qty,
          coalesce(_amount, l.amount),
          _decision || coalesce(': ' || nullif(trim(_note), ''), ''),
          jsonb_build_object('decision', _decision,
            'responsible', _responsible,
            'auto_deduction', false),
          auth.uid());
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), 'decide_sr_liability', jsonb_build_object(
    'liability', _liability, 'decision', _decision,
    'amount', coalesce(_amount, l.amount),
    'responsible', _responsible, 'note', _note,
    'auto_deduction', false));
  RETURN jsonb_build_object('id', _liability,
    'decision_type', _decision,
    'decision_amount', coalesce(_amount, l.amount),
    'auto_deduction', false);
END $$;
REVOKE ALL ON FUNCTION public.decide_sr_liability(
  uuid, text, numeric, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.decide_sr_liability(
  uuid, text, numeric, text, text) TO authenticated;

-- ------------------------------------------------- accounting info
-- Issue/return post NOTHING (custody stays house-owned); route
-- sale and deposit post through the existing retailer sale and
-- collection flows exactly once. acct_subledger_totals only gains
-- information keys; no existing total changes.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'acct_subledger_totals_0127_inner') THEN
    ALTER FUNCTION public.acct_subledger_totals(date, date, uuid)
      RENAME TO acct_subledger_totals_0127_inner;
  END IF;
END $$;
REVOKE ALL ON FUNCTION
  public.acct_subledger_totals_0127_inner(date, date, uuid)
  FROM PUBLIC, anon, authenticated;
CREATE OR REPLACE FUNCTION public.acct_subledger_totals(
  _from date, _to date, _branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v jsonb;
BEGIN
  v := public.acct_subledger_totals_0127_inner(_from, _to, _branch);
  RETURN v || jsonb_build_object(
    'sr_custody_qty', coalesce((
      SELECT sum(public.consignment_line_in_hand(l))
        FROM public.sr_consignment_lines l
       WHERE l.status <> 'cancelled'), 0),
    'sr_custody_value', coalesce((
      SELECT sum(public.consignment_line_in_hand(l) * l.unit_price)
        FROM public.sr_consignment_lines l
       WHERE l.status <> 'cancelled'), 0),
    'sr_liability_open', coalesce((
      SELECT sum(amount) FROM public.sr_liabilities
       WHERE status IN ('open','accepted')), 0));
END $$;
REVOKE ALL ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  TO authenticated;

-- ------------------------------------------------- backup + reset
-- 0124 list plus the seven consignment tables (138 -> 146);
-- reset clears them first in every scope (FK-safe order).
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'customer_due_obligations', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'sr_routes', 'sr_route_stops', 'sr_workdays', 'sr_visits', 'sr_location_points', 'sr_field_targets', 'bank_statement_accounts', 'bank_statement_imports', 'bank_statement_lines', 'bank_recon_matches', 'vat_rates', 'vat_entries', 'vat_notes', 'whatsapp_templates', 'whatsapp_opt_outs', 'whatsapp_queue', 'stock_locations', 'sim_spare_items', 'sim_spare_movements', 'stock_bin_assignments', 'bin_stocktakes', 'bin_stocktake_lines', 'import_batches', 'import_batch_rows', 'employee_salary_structures', 'employee_advances', 'payroll_runs', 'payroll_lines', 'retailer_portal_tokens', 'retailer_portal_access_log', 'sr_consignment_issues', 'sr_consignment_lines', 'sr_consignment_sales', 'sr_consignment_settlements', 'sr_consignment_deposits', 'sr_liabilities', 'sr_consignment_events', 'sr_commission_chart', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'chat_conversation_members', 'chat_call_signals'] $$;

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
    WHEN 'operational' THEN ARRAY['sr_consignment_events', 'sr_consignment_deposits', 'sr_liabilities', 'sr_consignment_sales', 'sr_consignment_lines', 'sr_consignment_settlements', 'sr_consignment_issues', 'sr_commission_chart', 'retailer_portal_access_log', 'retailer_portal_tokens', 'payroll_lines', 'payroll_runs', 'employee_advances', 'employee_salary_structures','import_batch_rows', 'import_batches', 'bin_stocktake_lines', 'bin_stocktakes', 'stock_bin_assignments', 'sim_spare_movements', 'sim_spare_items', 'stock_locations','whatsapp_queue','whatsapp_opt_outs','vat_entries','vat_notes','bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash']
    WHEN 'master' THEN ARRAY['sr_consignment_events', 'sr_consignment_deposits', 'sr_liabilities', 'sr_consignment_sales', 'sr_consignment_lines', 'sr_consignment_settlements', 'sr_consignment_issues', 'sr_commission_chart', 'retailer_portal_access_log', 'retailer_portal_tokens', 'payroll_lines', 'payroll_runs', 'employee_advances', 'employee_salary_structures','import_batch_rows', 'import_batches', 'bin_stocktake_lines', 'bin_stocktakes', 'stock_bin_assignments', 'sim_spare_movements', 'sim_spare_items', 'stock_locations','whatsapp_queue','whatsapp_opt_outs','whatsapp_templates','vat_entries','vat_notes','vat_rates','bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['sr_consignment_events', 'sr_consignment_deposits', 'sr_liabilities', 'sr_consignment_sales', 'sr_consignment_lines', 'sr_consignment_settlements', 'sr_consignment_issues', 'sr_commission_chart', 'retailer_portal_access_log', 'retailer_portal_tokens', 'payroll_lines', 'payroll_runs', 'employee_advances', 'employee_salary_structures','import_batch_rows', 'import_batches', 'bin_stocktake_lines', 'bin_stocktakes', 'stock_bin_assignments', 'sim_spare_movements', 'sim_spare_items', 'stock_locations','whatsapp_queue','whatsapp_opt_outs','whatsapp_templates','vat_entries','vat_notes','vat_rates','bank_recon_matches','bank_statement_lines','bank_statement_imports','bank_statement_accounts','sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'chat_conversation_members', 'chat_call_signals']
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
DECLARE v_count integer; v_def text;
BEGIN
  SELECT count(*) INTO v_count FROM unnest(public.backup_v2_tables()) AS t;
  IF v_count <> 146 THEN
    RAISE EXCEPTION '0127 NOT APPLIED: backup tables % <> 146', v_count;
  END IF;
  IF to_regclass('public.sr_consignment_issues') IS NULL
     OR to_regclass('public.sr_liabilities') IS NULL THEN
    RAISE EXCEPTION '0127 NOT APPLIED: tables missing';
  END IF;
  SELECT pg_get_constraintdef(oid) INTO v_def
    FROM pg_constraint
   WHERE conrelid = 'public.offline_ops'::regclass
     AND conname = 'offline_ops_kind_check';
  IF v_def IS NULL OR v_def NOT LIKE '%sr_consignment_sale%' THEN
    RAISE EXCEPTION '0127 NOT APPLIED: offline kind missing';
  END IF;
  IF has_table_privilege('anon', 'public.sr_consignment_lines', 'INSERT')
     OR NOT has_function_privilege('authenticated',
       'public.sell_sr_consignment(uuid,jsonb,numeric,text,text,text,uuid)',
       'EXECUTE')
     OR has_function_privilege('anon',
       'public.get_sr_consignment_dashboard(uuid,date,date)', 'EXECUTE') THEN
    RAISE EXCEPTION '0127 NOT APPLIED: privileges wrong';
  END IF;
END $$;
