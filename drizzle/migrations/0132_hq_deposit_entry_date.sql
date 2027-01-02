-- 0132 HQ deposit flexible/backdated entry date.
--
-- Owner-approved scoped exception (2027-01-02): HQ deposit entry
-- inside Accounts gets the same Troyee-style entry date as every
-- other entry form (0131), and the HQ deposit list gets Excel/PDF
-- export (UI only). Nothing else on Accounts/Daily Cash changes:
-- record_hq_deposit itself is untouched, deposit / cash-matching /
-- opening / closing behaviour is identical.
--
-- record_hq_deposit_dated wraps record_hq_deposit + apply_entry_date
-- in ONE transaction: if the chosen date is refused (future, or a
-- counted-cash day without Super Admin + reason) the whole deposit
-- rolls back, so no deposit is ever left behind on the wrong date.
-- counted_cash itself is never touched (0131 guarantee). Audit:
-- record_hq_deposit logs the deposit; apply_entry_date logs
-- 'backdated_entry' with actual entry time, chosen date and who.
-- Idempotent: CREATE OR REPLACE only, no data change on apply.

CREATE OR REPLACE FUNCTION public.record_hq_deposit_dated(
  _branch uuid, _amount numeric, _method text, _note text,
  _date date DEFAULT NULL, _reason text DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_tx uuid;
BEGIN
  IF _date IS NOT NULL AND _date > v_today THEN
    RAISE EXCEPTION 'Entry date cannot be in the future';
  END IF;
  v_tx := public.record_hq_deposit(_branch, _amount, _method, _note);
  IF _date IS NOT NULL AND _date <> v_today THEN
    PERFORM public.apply_entry_date('transaction', v_tx, _date, _reason);
  END IF;
  RETURN v_tx;
END $$;
REVOKE ALL ON FUNCTION public.record_hq_deposit_dated(uuid, numeric, text, text, date, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_hq_deposit_dated(uuid, numeric, text, text, date, text)
  TO authenticated;
