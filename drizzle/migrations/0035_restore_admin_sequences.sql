-- Keep the existing destructive restore implementation, but make sequence
-- high-water marks consistent before the restore RPC returns.
ALTER FUNCTION public.restore_admin_payload(jsonb, text)
  RENAME TO restore_admin_payload_unsequenced;

REVOKE ALL ON FUNCTION public.restore_admin_payload_unsequenced(jsonb, text)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.restore_admin_payload(_payload jsonb, _confirmation text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_result jsonb;
  v_max bigint;
  v_last bigint;
  v_called boolean;
  v_sequence text;
BEGIN
  v_result := public.restore_admin_payload_unsequenced(_payload, _confirmation);

  SELECT last_value, is_called INTO v_last, v_called FROM public.sales_seq_no_seq;
  SELECT GREATEST(
    coalesce(max(seq_no), 0),
    CASE WHEN v_called OR v_last > 1 THEN v_last ELSE 0 END
  ) INTO v_max FROM public.sales;
  IF v_max > 0 THEN
    PERFORM setval('public.sales_seq_no_seq', v_max, true);
  ELSE
    PERFORM setval('public.sales_seq_no_seq', 1, false);
  END IF;

  SELECT last_value, is_called INTO v_last, v_called FROM public.purchases_seq_no_seq;
  SELECT GREATEST(
    coalesce(max(seq_no), 0),
    CASE WHEN v_called OR v_last > 1 THEN v_last ELSE 0 END
  ) INTO v_max FROM public.purchases;
  IF v_max > 0 THEN
    PERFORM setval('public.purchases_seq_no_seq', v_max, true);
  ELSE
    PERFORM setval('public.purchases_seq_no_seq', 1, false);
  END IF;

  v_sequence := pg_get_serial_sequence('public.inventory_movements', 'seq');
  IF v_sequence IS NULL THEN
    RAISE EXCEPTION 'Inventory movement sequence is missing';
  END IF;
  EXECUTE format('SELECT last_value, is_called FROM %s', v_sequence)
    INTO v_last, v_called;
  SELECT GREATEST(
    coalesce(max(seq), 0),
    CASE WHEN v_called OR v_last > 1 THEN v_last ELSE 0 END
  ) INTO v_max FROM public.inventory_movements;
  IF v_max > 0 THEN
    PERFORM setval(v_sequence::regclass, v_max, true);
  ELSE
    PERFORM setval(v_sequence::regclass, 1, false);
  END IF;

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
