-- 0096 — Daily Cash day book came back empty live (2026-12-14)
--
-- Live symptom: Accounts -> Xiaomi Showroom Konabari -> Daily Cash showed
-- "Could not build the day book: The day book came back empty for this
-- branch" and Retry did the same, for a Super Admin.
--
-- Evidence: every repo version of daily_cash_reconciliation(uuid, date)
-- (0024, 0029, current 0054) ends in an unconditional
-- RETURN QUERY SELECT b, d, ... with no FROM — it returns exactly one
-- row, or raises (Not allowed / No branch assigned). It can never
-- return zero rows. The client passes the branch UUID (BranchPicker
-- SelectItem value=b.id) and a YYYY-MM-DD day, and boss-daily calls the
-- same RPC the same way. So an empty result means the LIVE database
-- does not hold this function as the only overload: a leftover overload
-- from before 0024 (0024 only dropped the (uuid, date) signature) or a
-- non-setof variant is answering PostgREST instead, returning an empty
-- set / a shape the client cannot read as a row.
--
-- Fix, in this migration:
--   1. Drop EVERY overload of public.daily_cash_reconciliation,
--      INCLUDING (uuid, date) — dynamically, whatever signatures and
--      return types exist live.
--   2. Recreate (uuid, date) with the canonical 0054 body verbatim:
--      deposit, opening carry-forward, closing identity, counted /
--      variance / balanced are byte-for-byte the same formulas.
--   3. Revoke/grant as before, then a guard that fails the apply if
--      anything other than exactly one (uuid, date) SECURITY DEFINER
--      overload remains.
-- Idempotent: re-applying drops and recreates the same body.
-- The client also normalizes a single-object RPC result now, so either
-- shape reads as the one day-book row.
--
-- REVISED 2026-12-14 after the first apply attempt failed live with
-- ERROR 42P13 "cannot change return type of existing function / HINT:
-- Use DROP FUNCTION daily_cash_reconciliation(uuid,date) first".
-- That proved the live (uuid, date) overload exists but with a
-- DIFFERENT return type than 0054 (an older shape PostgREST answers
-- with an empty/unreadable result), so CREATE OR REPLACE cannot
-- replace it. The first version of this file kept (uuid, date) and
-- therefore never applied; this revision drops it too. Same filename
-- and journal idx 96 — 0096 has never been applied anywhere.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- 1. Remove ALL overloads, canonical signature included (its live
-- return type differs, so it cannot be CREATE OR REPLACE'd).
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'daily_cash_reconciliation'
  LOOP
    EXECUTE 'DROP FUNCTION ' || r.sig::text;
  END LOOP;
END $$;

-- 2. Canonical function (0054 body verbatim).
CREATE FUNCTION public.daily_cash_reconciliation(_branch uuid, _day date)
RETURNS TABLE(
  branch_id uuid, day date,
  opening_cash numeric,
  cash_sales numeric, bank_card_sales numeric, mfs_sales numeric,
  credit_sales numeric,
  collections numeric, cash_collections numeric, mfs_collections numeric,
  other_income numeric, cash_other_income numeric,
  expenses numeric, cash_expenses numeric,
  hq_deposits numeric, cash_deposits numeric,
  closing_cash numeric, counted_cash numeric, variance numeric, balanced boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  b uuid; d date;
  v_open numeric; v_counted numeric;
  v_rec_open numeric; v_rec_counted numeric;
  v_prev_day date; v_prev_open numeric; v_prev_counted numeric;
  v_from date;
  v_cash_sales numeric := 0; v_bank_sales numeric := 0; v_mfs_sales numeric := 0;
  v_credit numeric := 0;
  v_coll numeric := 0; v_coll_cash numeric := 0; v_coll_mfs numeric := 0;
  v_other numeric := 0; v_other_cash numeric := 0;
  v_exp numeric := 0; v_exp_cash numeric := 0; v_dep numeric := 0; v_dep_cash numeric := 0;
  v_close numeric;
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
  d := coalesce(_day, (now() AT TIME ZONE 'Asia/Dhaka')::date);

  -- Today's money movements, split by where the cash actually landed. The day
  -- boundary is the Dhaka calendar day, not the server's UTC one.
  SELECT
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'income'
                                   AND t.category IN ('Sales','Down payment')
                                   AND t.method = 'cash'), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'income'
                                   AND t.category IN ('Sales','Down payment')
                                   AND t.method IN ('bank','card','cheque')), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'income'
                                   AND t.category IN ('Sales','Down payment')
                                   AND t.method IN ('bkash','nagad','rocket')), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'income' AND t.category = 'Installment'), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'income' AND t.category = 'Installment'
                                   AND t.method = 'cash'), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'income' AND t.category = 'Installment'
                                   AND t.method IN ('bkash','nagad','rocket')), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'income'
                                   AND t.category NOT IN ('Sales','Down payment','Installment')), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'income'
                                   AND t.category NOT IN ('Sales','Down payment','Installment')
                                   AND t.method = 'cash'), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'expense' AND t.category <> 'HQ deposit'), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'expense' AND t.category <> 'HQ deposit'
                                   AND t.method = 'cash'), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'expense' AND t.category = 'HQ deposit'), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.kind = 'expense' AND t.category = 'HQ deposit'
                                   AND t.method = 'cash'), 0)
    INTO v_cash_sales, v_bank_sales, v_mfs_sales,
         v_coll, v_coll_cash, v_coll_mfs,
         v_other, v_other_cash,
         v_exp, v_exp_cash, v_dep, v_dep_cash
  FROM public.transactions t
  WHERE (b IS NULL OR t.branch_id = b)
    AND (t.created_at AT TIME ZONE 'Asia/Dhaka')::date = d;

  -- L-1: a returned sale is no longer credit for the day. Its cash
  -- already left through the 'Sale refund' expense row above; only this
  -- memo line kept counting the receivable.
  SELECT coalesce(sum(s.total - s.paid), 0) INTO v_credit
    FROM public.sales s
   WHERE (b IS NULL OR s.branch_id = b)
     AND s.sale_type = 'installment'
     AND s.status <> 'returned'
     AND (s.created_at AT TIME ZONE 'Asia/Dhaka')::date = d;

  -- The opening balance. A typed record for the day always wins. Otherwise
  -- the till starts with what it physically closed with last time: the counted
  -- drawer if there was one, else that day's computed closing. Cash movements
  -- on the days between that record and today are added on top, so a branch
  -- that only writes the day book once a week still keeps a continuous book.
  v_open := 0;
  v_counted := NULL;
  IF b IS NOT NULL THEN
    SELECT x.opening_cash, x.counted_cash INTO v_rec_open, v_rec_counted
      FROM public.daily_cash_records x WHERE x.branch_id = b AND x.day = d;
    IF FOUND THEN
      v_open := v_rec_open;
      v_counted := v_rec_counted;
    ELSE
      SELECT y.day, y.opening_cash, y.counted_cash INTO v_prev_day, v_prev_open, v_prev_counted
        FROM public.daily_cash_records y
       WHERE y.branch_id = b AND y.day < d
       ORDER BY y.day DESC LIMIT 1;
      IF FOUND THEN
        v_open := coalesce(v_prev_counted, v_prev_open);
        -- A counted drawer already includes that day's movements; an uncounted
        -- day's opening does not, so its own cash net has to be added.
        v_from := CASE WHEN v_prev_counted IS NOT NULL THEN v_prev_day + 1 ELSE v_prev_day END;
      ELSE
        v_open := 0;
        v_from := DATE '0001-01-01';
      END IF;
      SELECT v_open + coalesce(sum(CASE WHEN t.kind = 'income' THEN t.amount ELSE -t.amount END), 0)
        INTO v_open
        FROM public.transactions t
       WHERE t.branch_id = b AND t.method = 'cash'
         AND (t.created_at AT TIME ZONE 'Asia/Dhaka')::date >= v_from
         AND (t.created_at AT TIME ZONE 'Asia/Dhaka')::date < d;
    END IF;
  END IF;

  -- The drawer only ever holds cash, so the identity is built from the cash
  -- column of every line and nothing else:
  --   closing = opening + cash sales + cash collections + other cash in
  --             - cash expenses - cash paid to head office
  v_close := v_open + v_cash_sales + v_coll_cash + v_other_cash
             - v_exp_cash - v_dep_cash;

  RETURN QUERY SELECT
    b, d,
    v_open::numeric,
    v_cash_sales::numeric, v_bank_sales::numeric, v_mfs_sales::numeric,
    v_credit::numeric,
    v_coll::numeric, v_coll_cash::numeric, v_coll_mfs::numeric,
    v_other::numeric, v_other_cash::numeric,
    v_exp::numeric, v_exp_cash::numeric,
    v_dep::numeric, v_dep_cash::numeric,
    v_close::numeric,
    v_counted::numeric,
    (v_counted - v_close)::numeric,
    (v_counted IS NOT NULL AND abs(v_counted - v_close) < 0.005);
END $$;
REVOKE ALL ON FUNCTION public.daily_cash_reconciliation(uuid, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.daily_cash_reconciliation(uuid, date) TO authenticated;

-- 3. Guard: exactly one overload, canonical signature, SECURITY DEFINER.
DO $$
DECLARE n int; sd boolean;
BEGIN
  SELECT count(*), bool_and(p.prosecdef) INTO n, sd
    FROM pg_proc p
    JOIN pg_namespace ns ON ns.oid = p.pronamespace
   WHERE ns.nspname = 'public' AND p.proname = 'daily_cash_reconciliation';
  IF n <> 1 THEN
    RAISE EXCEPTION '0096 NOT APPLIED: % daily_cash_reconciliation overloads remain', n;
  END IF;
  IF NOT sd THEN
    RAISE EXCEPTION '0096 NOT APPLIED: daily_cash_reconciliation is not SECURITY DEFINER';
  END IF;
  PERFORM 'public.daily_cash_reconciliation(uuid, date)'::regprocedure;
  RAISE NOTICE '0096 guard: single daily_cash_reconciliation(uuid, date) present';
END $$;
