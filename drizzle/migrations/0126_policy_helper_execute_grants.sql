-- 0126: grant EXECUTE on RLS policy helper functions to authenticated.
--
-- BUG (reported 2027-01-02): Super Admin could not delete call
-- recordings. deleteCallRecording() removes the storage object
-- first; that DELETE on storage.objects evaluates EVERY delete
-- policy, including "sr visit photos delete own" (0118), which calls
-- public.sf_is_super(auth.uid()). Migration 0118 revoked EXECUTE on
-- sf_is_super from authenticated, so the whole storage DELETE died
-- with 42501 "permission denied for function sf_is_super" — for
-- every bucket, not just sr-visit-photos. The recording row was
-- never reached, so nothing was deleted and the UI only showed the
-- raw error.
--
-- RLS policies evaluate as the signed-in user, so any helper a
-- policy calls must be executable by authenticated (0118 already
-- did this for sf_can_view_all / sf_is_sr and says so in a comment;
-- sf_is_super was missed). The same miss exists in 0114/0116/0117/
-- 0118/0119/0121/0122 for the helpers below: direct table reads
-- under those SELECT policies fail the same way today (the app
-- mostly reads through SECURITY DEFINER RPCs, so it went unnoticed).
--
-- These helpers only answer a yes/no visibility question about the
-- caller's own uid; granting EXECUTE to authenticated (never anon)
-- does not widen who can see or delete anything — the policies
-- themselves are unchanged. Call-recording delete stays Super
-- Admin only, exactly as 0085 designed.
--
-- Idempotent: GRANT/REVOKE are safe to run twice. Guarded so a bare
-- test database that has not applied 0114-0122 yet still passes
-- (each grant only runs when the function exists), and the final
-- guard re-checks every helper that exists.

DO $$
DECLARE
  v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'public.sf_is_super(uuid)',
    'public.sf_visible(uuid, uuid)',
    'public.so_visible(uuid, uuid)',
    'public.claim_visible(uuid, uuid, uuid)',
    'public.claim_can_see_cost(uuid)',
    'public.price_can_see_dealer(uuid)',
    'public.br_account_visible(uuid, uuid)',
    'public.vat_can_view(uuid)',
    'public.wa_can_manage(uuid)',
    'public.wa_can_use(uuid)',
    'public.wa_row_visible(uuid, uuid, uuid, uuid, uuid, text)'
  ]
  LOOP
    IF to_regprocedure(v_sig) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', v_sig);
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', v_sig);
    END IF;
  END LOOP;
END $$;

-- ------------------------------------------------------------------- guard
DO $$
DECLARE
  v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'public.sf_is_super(uuid)',
    'public.sf_visible(uuid, uuid)',
    'public.so_visible(uuid, uuid)',
    'public.claim_visible(uuid, uuid, uuid)',
    'public.claim_can_see_cost(uuid)',
    'public.price_can_see_dealer(uuid)',
    'public.br_account_visible(uuid, uuid)',
    'public.vat_can_view(uuid)',
    'public.wa_can_manage(uuid)',
    'public.wa_can_use(uuid)',
    'public.wa_row_visible(uuid, uuid, uuid, uuid, uuid, text)'
  ]
  LOOP
    IF to_regprocedure(v_sig) IS NOT NULL THEN
      IF NOT has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
        RAISE EXCEPTION '0126 NOT APPLIED: authenticated cannot execute %', v_sig;
      END IF;
      IF has_function_privilege('anon', v_sig, 'EXECUTE') THEN
        RAISE EXCEPTION '0126 NOT APPLIED: anon must not execute %', v_sig;
      END IF;
    END IF;
  END LOOP;
  RAISE NOTICE '0126 guard: policy helpers executable by authenticated, not anon';
END $$;
