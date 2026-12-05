-- 0056 — silent truncation caps gain a `truncated` flag (audit §10 L-11)
--
-- stock_imei_ledger caps at 5000 rows (0025) and customer_dues at 500
-- (0020, M-12 in 0050), and neither told the caller the list was cut
-- short — Reports showed "5000 rows" with no warning. Each function now
-- returns one extra column, `truncated boolean`, on EVERY row: true when
-- the query hit its LIMIT, false otherwise. The UI renders its warning
-- from this flag (separate worker); the contract here is exactly the
-- extra column, last in the row, same value on every row of one call.
--
-- How the flag is computed: the inner query fetches LIMIT + 1 rows and
-- the outer query counts them (count(*) OVER ()) before cutting back to
-- LIMIT — so `truncated` is true exactly when more rows existed than
-- the cap allows. No extra round trip, no separate count query, and the
-- row order and cap are unchanged.
--
-- Both functions change return type, so DROP + CREATE (CREATE OR REPLACE
-- cannot change the return type). The extra column is additive, so
-- existing callers reading the old columns are unaffected. Re-applying
-- this file is idempotent (DROP IF EXISTS + CREATE OR REPLACE).

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- ---------------------------------------------------------------------------
-- L-11 — stock_imei_ledger (0025 body): `truncated` is true when the
-- ledger hit its 5000-row cap. Only the RETURN QUERY changes.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.stock_imei_ledger(uuid, date, date);
CREATE OR REPLACE FUNCTION public.stock_imei_ledger(_branch uuid, _from date, _to date)
RETURNS TABLE(
  branch_id uuid, imei text, imei2 text, brand text, model text, variant text,
  movement_type text, qty integer, voucher_no text, reason text,
  ref_type text, ref_id uuid, moved_at timestamptz, status text, truncated boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b uuid; d1 date; d2 date;
BEGIN
  b := _branch;
  IF b IS NULL THEN
    IF public.is_hq(auth.uid()) THEN b := NULL;
    ELSE
      b := public.user_branch(auth.uid());
      IF b IS NULL THEN RAISE EXCEPTION 'No branch is assigned to your account'; END IF;
    END IF;
  ELSIF NOT public.can_access_branch(auth.uid(), b) THEN
    RAISE EXCEPTION 'Not allowed for this branch';
  END IF;
  d2 := coalesce(_to, (now() AT TIME ZONE 'Asia/Dhaka')::date);
  d1 := coalesce(_from, d2);
  IF d1 > d2 THEN RAISE EXCEPTION 'The start date must not be after the end date'; END IF;

  -- L-11: the inner query fetches one row past the cap; the window count
  -- sees all of them, so truncated is true exactly when the ledger was
  -- cut short. The outer LIMIT keeps the returned rows at 5000.
  RETURN QUERY
  SELECT s.branch_id, s.imei, s.imei2, s.brand, s.model, s.variant,
         s.movement_type, s.qty, s.voucher_no, s.reason, s.ref_type, s.ref_id,
         s.moved_at, s.status, (count(*) OVER () > 5000)::boolean
    FROM (
      SELECT m.branch_id, i.imei, i.imei2, pr.brand, pr.model, pr.variant,
             m.movement_type, m.qty, m.voucher_no, m.reason, m.ref_type, m.ref_id,
             m.moved_at, i.status
        FROM public.inventory_movements m
        JOIN public.inventory_items i ON i.id = m.item_id
        JOIN public.products pr ON pr.id = m.product_id
       WHERE (b IS NULL OR m.branch_id = b)
         AND (m.moved_at AT TIME ZONE 'Asia/Dhaka')::date BETWEEN d1 AND d2
       ORDER BY i.imei, m.moved_at, m.seq
       LIMIT 5001
    ) s
   LIMIT 5000;
END $$;
REVOKE ALL ON FUNCTION public.stock_imei_ledger(uuid, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.stock_imei_ledger(uuid, date, date) TO authenticated;

-- ---------------------------------------------------------------------------
-- L-11 — customer_dues (0050 body, M-12/M-13): `truncated` is true when
-- the dues list hit its 500-row cap. Only the RETURN QUERY changes.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.customer_dues(uuid);
CREATE OR REPLACE FUNCTION public.customer_dues(_branch uuid)
RETURNS TABLE(
  customer_id uuid, name text, phone text, branch_id uuid,
  due_count bigint, due_amount numeric,
  overdue_count bigint, overdue_amount numeric, oldest_due_date date,
  truncated boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b uuid; v_today date;
BEGIN
  b := _branch;
  IF b IS NULL THEN
    IF public.is_hq(auth.uid()) THEN
      b := NULL; -- every branch
    ELSE
      b := public.user_branch(auth.uid());
      IF b IS NULL THEN RAISE EXCEPTION 'No branch is assigned to your account'; END IF;
    END IF;
  ELSIF NOT public.can_access_branch(auth.uid(), b) THEN
    RAISE EXCEPTION 'Not allowed for this branch';
  END IF;
  v_today := (now() AT TIME ZONE 'Asia/Dhaka')::date;

  -- L-11: same LIMIT + 1 / window-count shape as stock_imei_ledger
  -- above, at this function's 500-row cap.
  RETURN QUERY
  SELECT s.customer_id, s.name, s.phone, s.branch_id,
         s.due_count, s.due_amount,
         s.overdue_count, s.overdue_amount, s.oldest_due_date,
         (count(*) OVER () > 500)::boolean
    FROM (
      SELECT c.id AS customer_id, c.name AS name, c.phone AS phone, c.branch_id AS branch_id,
             count(*)::bigint AS due_count,
             coalesce(sum(greatest(i.amount - i.paid_amount, 0)), 0)::numeric AS due_amount,
             count(*) FILTER (WHERE i.due_date < v_today)::bigint AS overdue_count,
             coalesce(sum(greatest(i.amount - i.paid_amount, 0)) FILTER (WHERE i.due_date < v_today), 0)::numeric AS overdue_amount,
             min(i.due_date) AS oldest_due_date
        FROM public.installments i
        JOIN public.installment_plans p ON p.id = i.plan_id
        JOIN public.customers c ON c.id = p.customer_id
       WHERE i.cancelled = false
         AND i.paid_amount < i.amount
         AND (b IS NULL OR i.branch_id = b)
       GROUP BY c.id, c.name, c.phone, c.branch_id
       ORDER BY 6 DESC
       LIMIT 501
    ) s
   LIMIT 500;
END $$;
REVOKE ALL ON FUNCTION public.customer_dues(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.customer_dues(uuid) TO authenticated;
