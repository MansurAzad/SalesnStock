-- 0118 — SR field package (Package 3, user ordered remaining
-- dealer-house features sequentially 2026-12-27; standing
-- approval push+PR+merge+migration).
--
-- Additive only. Brand-shop Accounts page code is untouched
-- (accounts.tsx sha256 ba7e95d4…); Daily Cash is untouched.
--
-- Scope: weekday route/beat plans with an ordered retailer
-- sequence per SR; workday check-in/out; retailer visit
-- check-in/out with outcome (order taken, collection, stock
-- check, no-order reason, follow-up date, shop closed, owner
-- absent, new retailer); visit links to the sales order /
-- collection / new retailer created; daily activity report
-- (planned / done / missed, orders, collections, new
-- retailers); manager dashboard list with coordinates + map
-- link (no external map CDN); monthly target vs actual
-- (visits / order value / new retailers here, collection
-- target from the existing sr_collection_targets); offline
-- visit queue (outbox kind 'sr_visit', idempotent replay);
-- optional visit photo in a private bucket (0084 pattern);
-- retailer latitude/longitude capture.
--
-- GPS PRIVACY (hard rule): NO always-on tracking. A location
-- is stored only (a) at workday/visit check-in and check-out,
-- and (b) as explicit route points while the SR is checked
-- in to a workday AND has given explicit GPS consent for
-- that workday (consent timestamp + notice version stored).
-- Coordinates sent without consent are dropped, never stored.
-- The Bangla privacy notice is shown in the app before the
-- consent checkbox; consent can be withheld and every visit
-- function still works without GPS.
--
-- Permissions: SR own routes/visits/workdays only (check-in
-- is always own — nobody checks in for another SR); dealer
-- admin / dealer manager / super admin manage routes and
-- targets and view all; accountant/auditor/owner read-only
-- all; branch_manager and sales get NOTHING here. Direct
-- table writes revoked; every write is a SECURITY DEFINER
-- RPC writing an audit_logs row.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- ------------------------------------------- retailer location
ALTER TABLE public.retailers
  ADD COLUMN IF NOT EXISTS latitude numeric(10,7),
  ADD COLUMN IF NOT EXISTS longitude numeric(10,7),
  ADD COLUMN IF NOT EXISTS location_accuracy_m numeric(10,2),
  ADD COLUMN IF NOT EXISTS location_captured_at timestamptz,
  ADD COLUMN IF NOT EXISTS location_captured_by uuid;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.retailers'::regclass
                    AND conname = 'retailers_lat_lng_check') THEN
    ALTER TABLE public.retailers
      ADD CONSTRAINT retailers_lat_lng_check CHECK (
        (latitude IS NULL AND longitude IS NULL)
        OR (latitude BETWEEN -90 AND 90
            AND longitude BETWEEN -180 AND 180));
  END IF;
END $$;

-- ------------------------------------------------------------ tables
-- Weekday: 0 = Sunday … 6 = Saturday (extract(dow), JS getDay).
CREATE TABLE IF NOT EXISTS public.sr_routes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sr_user_id uuid NOT NULL REFERENCES public.profiles(id)
    ON DELETE CASCADE,
  name text NOT NULL,
  weekday integer NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  area text,
  active boolean NOT NULL DEFAULT true,
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sr_routes_sr_weekday_name
  ON public.sr_routes (sr_user_id, weekday, lower(name));
CREATE INDEX IF NOT EXISTS idx_sr_routes_sr_weekday
  ON public.sr_routes (sr_user_id, weekday, active);

CREATE TABLE IF NOT EXISTS public.sr_route_stops (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  route_id uuid NOT NULL REFERENCES public.sr_routes(id)
    ON DELETE CASCADE,
  retailer_id uuid NOT NULL REFERENCES public.retailers(id)
    ON DELETE RESTRICT,
  assignment_id uuid
    REFERENCES public.retailer_sr_assignments(id)
    ON DELETE SET NULL,
  seq integer NOT NULL CHECK (seq > 0),
  planned_time time,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (route_id, retailer_id),
  UNIQUE (route_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_sr_route_stops_retailer
  ON public.sr_route_stops (retailer_id);

CREATE TABLE IF NOT EXISTS public.sr_workdays (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sr_user_id uuid NOT NULL REFERENCES public.profiles(id)
    ON DELETE CASCADE,
  work_date date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  status text NOT NULL DEFAULT 'checked_in'
    CHECK (status IN ('checked_in', 'checked_out')),
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  start_latitude numeric(10,7),
  start_longitude numeric(10,7),
  start_accuracy_m numeric(10,2),
  end_latitude numeric(10,7),
  end_longitude numeric(10,7),
  end_accuracy_m numeric(10,2),
  -- Explicit per-workday GPS consent (privacy rule above).
  gps_consent boolean NOT NULL DEFAULT false,
  gps_consent_at timestamptz,
  gps_notice_version text,
  client_ref uuid UNIQUE,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sr_user_id, work_date),
  CHECK (ended_at IS NULL OR ended_at >= started_at)
);
CREATE INDEX IF NOT EXISTS idx_sr_workdays_date
  ON public.sr_workdays (work_date, status);

CREATE TABLE IF NOT EXISTS public.sr_visits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sr_user_id uuid NOT NULL REFERENCES public.profiles(id)
    ON DELETE CASCADE,
  retailer_id uuid NOT NULL REFERENCES public.retailers(id)
    ON DELETE RESTRICT,
  assignment_id uuid
    REFERENCES public.retailer_sr_assignments(id)
    ON DELETE SET NULL,
  route_id uuid REFERENCES public.sr_routes(id)
    ON DELETE SET NULL,
  route_stop_id uuid REFERENCES public.sr_route_stops(id)
    ON DELETE SET NULL,
  workday_id uuid REFERENCES public.sr_workdays(id)
    ON DELETE SET NULL,
  visit_date date NOT NULL
    DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  status text NOT NULL DEFAULT 'in_progress'
    CHECK (status IN ('in_progress', 'completed', 'cancelled')),
  is_planned boolean NOT NULL DEFAULT false,
  check_in_at timestamptz NOT NULL DEFAULT now(),
  check_out_at timestamptz,
  check_in_latitude numeric(10,7),
  check_in_longitude numeric(10,7),
  check_in_accuracy_m numeric(10,2),
  check_out_latitude numeric(10,7),
  check_out_longitude numeric(10,7),
  check_out_accuracy_m numeric(10,2),
  -- Distance from the retailer's captured location at
  -- check-in (metres), when both coordinates exist.
  distance_from_retailer_m numeric(12,2),
  outcome text CHECK (outcome IN (
    'order_taken', 'collection', 'order_and_collection',
    'stock_check', 'no_order', 'shop_closed', 'owner_absent',
    'follow_up', 'new_retailer', 'other')),
  no_order_reason text,
  follow_up_date date,
  stock_check_note text,
  note text,
  sales_order_id uuid REFERENCES public.sales_orders(id)
    ON DELETE SET NULL,
  collection_id uuid REFERENCES public.retailer_collections(id)
    ON DELETE SET NULL,
  new_retailer_id uuid REFERENCES public.retailers(id)
    ON DELETE SET NULL,
  photo_path text,
  cancel_reason text,
  client_ref uuid UNIQUE,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (check_out_at IS NULL OR check_out_at >= check_in_at),
  CHECK (outcome IS DISTINCT FROM 'no_order'
         OR nullif(trim(coalesce(no_order_reason, '')), '')
            IS NOT NULL),
  CHECK (outcome IS DISTINCT FROM 'follow_up'
         OR follow_up_date IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_sr_visits_sr_date
  ON public.sr_visits (sr_user_id, visit_date, status);
CREATE INDEX IF NOT EXISTS idx_sr_visits_retailer_date
  ON public.sr_visits (retailer_id, visit_date);
CREATE INDEX IF NOT EXISTS idx_sr_visits_follow_up
  ON public.sr_visits (follow_up_date)
  WHERE follow_up_date IS NOT NULL AND status = 'completed';
-- One open visit per SR at a time.
CREATE UNIQUE INDEX IF NOT EXISTS uq_sr_visits_one_open
  ON public.sr_visits (sr_user_id) WHERE status = 'in_progress';

CREATE TABLE IF NOT EXISTS public.sr_location_points (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sr_user_id uuid NOT NULL REFERENCES public.profiles(id)
    ON DELETE CASCADE,
  workday_id uuid NOT NULL REFERENCES public.sr_workdays(id)
    ON DELETE CASCADE,
  visit_id uuid REFERENCES public.sr_visits(id)
    ON DELETE SET NULL,
  captured_at timestamptz NOT NULL DEFAULT now(),
  latitude numeric(10,7) NOT NULL
    CHECK (latitude BETWEEN -90 AND 90),
  longitude numeric(10,7) NOT NULL
    CHECK (longitude BETWEEN -180 AND 180),
  accuracy_m numeric(10,2),
  source text NOT NULL CHECK (source IN (
    'workday_check_in', 'workday_check_out',
    'visit_check_in', 'visit_check_out',
    'route_point', 'retailer_capture')),
  client_ref uuid UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sr_location_points_workday
  ON public.sr_location_points (workday_id, captured_at);
CREATE INDEX IF NOT EXISTS idx_sr_location_points_sr
  ON public.sr_location_points (sr_user_id, captured_at);

CREATE TABLE IF NOT EXISTS public.sr_field_targets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sr_user_id uuid NOT NULL REFERENCES public.profiles(id)
    ON DELETE CASCADE,
  month date NOT NULL
    CHECK (month = date_trunc('month', month)::date),
  visit_target integer NOT NULL DEFAULT 0
    CHECK (visit_target >= 0),
  order_target_amount numeric(14,2) NOT NULL DEFAULT 0
    CHECK (order_target_amount >= 0),
  new_retailer_target integer NOT NULL DEFAULT 0
    CHECK (new_retailer_target >= 0),
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sr_user_id, month)
);

-- ------------------------------------------------------------ helpers
CREATE OR REPLACE FUNCTION public.sf_today()
RETURNS date LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date
$$;
REVOKE ALL ON FUNCTION public.sf_today()
  FROM PUBLIC, anon, authenticated;

-- Manage = Super Admin / Dealer Admin / Dealer Manager.
CREATE OR REPLACE FUNCTION public.sf_can_manage(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT public.is_dealer_approver(_uid)
$$;
REVOKE ALL ON FUNCTION public.sf_can_manage(uuid)
  FROM PUBLIC, anon, authenticated;

-- View-all = manage + accountant/auditor/owner (read-only).
-- branch_manager and sales are deliberately absent.
CREATE OR REPLACE FUNCTION public.sf_can_view_all(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
     WHERE user_id = _uid
       AND role::text IN ('super_admin','dealer_admin',
         'dealer_manager','accountant','auditor','owner'))
$$;
REVOKE ALL ON FUNCTION public.sf_can_view_all(uuid)
  FROM PUBLIC, anon;
-- Storage policies evaluate as the signed-in user.
GRANT EXECUTE ON FUNCTION public.sf_can_view_all(uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.sf_is_super(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
     WHERE user_id = _uid AND role::text = 'super_admin')
$$;
REVOKE ALL ON FUNCTION public.sf_is_super(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.sf_is_sr(_uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_roles
     WHERE user_id = _uid AND role::text = 'sr')
$$;
REVOKE ALL ON FUNCTION public.sf_is_sr(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sf_is_sr(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.sf_visible(_uid uuid, _sr uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT public.sf_can_view_all(_uid)
      OR (_sr IS NOT NULL AND _sr = _uid
          AND public.sf_is_sr(_uid))
$$;
REVOKE ALL ON FUNCTION public.sf_visible(uuid, uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.sf_haversine_m(
  _lat1 numeric, _lng1 numeric, _lat2 numeric, _lng2 numeric)
RETURNS numeric LANGUAGE sql IMMUTABLE
SET search_path = public AS $$
  SELECT CASE WHEN _lat1 IS NULL OR _lng1 IS NULL
                OR _lat2 IS NULL OR _lng2 IS NULL THEN NULL
    ELSE round((6371000 * 2 * asin(sqrt(
      power(sin(radians((_lat2 - _lat1)::double precision) / 2), 2)
      + cos(radians(_lat1::double precision))
        * cos(radians(_lat2::double precision))
        * power(sin(radians((_lng2 - _lng1)::double precision)
                    / 2), 2))))::numeric, 2)
  END
$$;
REVOKE ALL ON FUNCTION
  public.sf_haversine_m(numeric, numeric, numeric, numeric)
  FROM PUBLIC, anon, authenticated;

-- Validate an optional coordinate pair; returns true when a
-- usable pair was supplied. Raises on a half/out-of-range pair
-- so bad GPS data never lands silently.
CREATE OR REPLACE FUNCTION public.sf_coords_ok(
  _lat numeric, _lng numeric)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE
SET search_path = public AS $$
BEGIN
  IF _lat IS NULL AND _lng IS NULL THEN RETURN false; END IF;
  IF _lat IS NULL OR _lng IS NULL
     OR _lat < -90 OR _lat > 90
     OR _lng < -180 OR _lng > 180 THEN
    RAISE EXCEPTION 'Invalid GPS coordinates';
  END IF;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.sf_coords_ok(numeric, numeric)
  FROM PUBLIC, anon, authenticated;

-- Resolve an event timestamp (offline replay carries the real
-- device time): default now, reject far future / >30 days old.
CREATE OR REPLACE FUNCTION public.sf_event_at(_at timestamptz)
RETURNS timestamptz LANGUAGE plpgsql STABLE
SET search_path = public AS $$
DECLARE v_at timestamptz := coalesce(_at, now());
BEGIN
  IF v_at > now() + interval '1 day' THEN
    RAISE EXCEPTION 'Event time is in the future — check the device clock';
  END IF;
  IF v_at < now() - interval '30 days' THEN
    RAISE EXCEPTION 'Event time is more than 30 days old';
  END IF;
  RETURN v_at;
END $$;
REVOKE ALL ON FUNCTION public.sf_event_at(timestamptz)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.sf_audit(
  _action text, _details jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (auth.uid(), _action, coalesce(_details, '{}'::jsonb));
END $$;
REVOKE ALL ON FUNCTION public.sf_audit(text, jsonb)
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------ RLS
ALTER TABLE public.sr_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sr_route_stops ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sr_workdays ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sr_visits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sr_location_points ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sr_field_targets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sr_routes, public.sr_route_stops,
  public.sr_workdays, public.sr_visits,
  public.sr_location_points, public.sr_field_targets
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.sr_routes, public.sr_route_stops,
  public.sr_workdays, public.sr_visits,
  public.sr_location_points, public.sr_field_targets
  TO authenticated;
GRANT ALL ON public.sr_routes, public.sr_route_stops,
  public.sr_workdays, public.sr_visits,
  public.sr_location_points, public.sr_field_targets
  TO service_role;

DROP POLICY IF EXISTS sr_routes_select_visible
  ON public.sr_routes;
CREATE POLICY sr_routes_select_visible ON public.sr_routes
  FOR SELECT TO authenticated
  USING (public.sf_visible(auth.uid(), sr_user_id));
DROP POLICY IF EXISTS sr_route_stops_select_visible
  ON public.sr_route_stops;
CREATE POLICY sr_route_stops_select_visible
  ON public.sr_route_stops FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.sr_routes r
                  WHERE r.id = route_id
                    AND public.sf_visible(auth.uid(),
                                          r.sr_user_id)));
DROP POLICY IF EXISTS sr_workdays_select_visible
  ON public.sr_workdays;
CREATE POLICY sr_workdays_select_visible ON public.sr_workdays
  FOR SELECT TO authenticated
  USING (public.sf_visible(auth.uid(), sr_user_id));
DROP POLICY IF EXISTS sr_visits_select_visible
  ON public.sr_visits;
CREATE POLICY sr_visits_select_visible ON public.sr_visits
  FOR SELECT TO authenticated
  USING (public.sf_visible(auth.uid(), sr_user_id));
DROP POLICY IF EXISTS sr_location_points_select_visible
  ON public.sr_location_points;
CREATE POLICY sr_location_points_select_visible
  ON public.sr_location_points FOR SELECT TO authenticated
  USING (public.sf_visible(auth.uid(), sr_user_id));
DROP POLICY IF EXISTS sr_field_targets_select_visible
  ON public.sr_field_targets;
CREATE POLICY sr_field_targets_select_visible
  ON public.sr_field_targets FOR SELECT TO authenticated
  USING (public.sf_visible(auth.uid(), sr_user_id));

DO $$
DECLARE v_table text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication
              WHERE pubname = 'supabase_realtime') THEN
    FOREACH v_table IN ARRAY ARRAY['sr_routes',
      'sr_route_stops', 'sr_workdays', 'sr_visits',
      'sr_location_points', 'sr_field_targets'] LOOP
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

-- ------------------------------------------- visit photo bucket
-- Private bucket, own-folder insert, view-all read (0084
-- avatar pattern). Guarded for bare-Postgres test DBs.
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    EXECUTE $sql$
      INSERT INTO storage.buckets
        (id, name, public, file_size_limit, allowed_mime_types)
      VALUES ('sr-visit-photos', 'sr-visit-photos', false,
              5242880,
              ARRAY['image/jpeg', 'image/png', 'image/webp'])
      ON CONFLICT (id) DO UPDATE
        SET public = false,
            file_size_limit = 5242880,
            allowed_mime_types =
              ARRAY['image/jpeg', 'image/png', 'image/webp']
    $sql$;
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('storage.objects') IS NULL THEN
    RAISE NOTICE '0118: storage.objects absent (local test DB) — visit photo policies skipped';
    RETURN;
  END IF;

  EXECUTE 'DROP POLICY IF EXISTS "sr visit photos read" ON storage.objects';
  EXECUTE $sql$
    CREATE POLICY "sr visit photos read"
      ON storage.objects FOR SELECT TO authenticated
      USING (
        bucket_id = 'sr-visit-photos'
        AND ((storage.foldername(name))[1]
               = (SELECT auth.uid())::text
             OR public.sf_can_view_all((SELECT auth.uid())))
      )
  $sql$;

  EXECUTE 'DROP POLICY IF EXISTS "sr visit photos insert own" ON storage.objects';
  EXECUTE $sql$
    CREATE POLICY "sr visit photos insert own"
      ON storage.objects FOR INSERT TO authenticated
      WITH CHECK (
        bucket_id = 'sr-visit-photos'
        AND (storage.foldername(name))[1]
              = (SELECT auth.uid())::text
        AND public.sf_is_sr((SELECT auth.uid()))
      )
  $sql$;

  EXECUTE 'DROP POLICY IF EXISTS "sr visit photos delete own" ON storage.objects';
  EXECUTE $sql$
    CREATE POLICY "sr visit photos delete own"
      ON storage.objects FOR DELETE TO authenticated
      USING (
        bucket_id = 'sr-visit-photos'
        AND ((storage.foldername(name))[1]
               = (SELECT auth.uid())::text
             OR public.sf_is_super((SELECT auth.uid())))
      )
  $sql$;
END $$;

-- ------------------------------------------------------------ routes
-- Manage any SR, or an SR their own route plan.
CREATE OR REPLACE FUNCTION public.upsert_sr_route(
  _id uuid, _sr uuid, _name text, _weekday integer,
  _area text, _active boolean, _note text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_sr uuid := coalesce(_sr, v_uid);
  v_id uuid;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF NOT public.sf_can_manage(v_uid)
     AND NOT (public.sf_is_sr(v_uid) AND v_sr = v_uid) THEN
    RAISE EXCEPTION 'Only dealer admin/manager or the SR can manage this route plan'
      USING ERRCODE = '42501';
  END IF;
  IF NOT public.sf_is_sr(v_sr) THEN
    RAISE EXCEPTION 'Selected user does not have the SR role';
  END IF;
  IF coalesce(trim(_name), '') = '' THEN
    RAISE EXCEPTION 'Route name is required';
  END IF;
  IF _weekday IS NULL OR _weekday < 0 OR _weekday > 6 THEN
    RAISE EXCEPTION 'Weekday must be 0 (Sunday) to 6 (Saturday)';
  END IF;
  IF _id IS NULL THEN
    INSERT INTO public.sr_routes
      (sr_user_id, name, weekday, area, active, note, created_by)
    VALUES (v_sr, trim(_name), _weekday,
            nullif(trim(coalesce(_area, '')), ''),
            coalesce(_active, true),
            nullif(trim(coalesce(_note, '')), ''), v_uid)
    RETURNING id INTO v_id;
  ELSE
    UPDATE public.sr_routes
       SET sr_user_id = v_sr, name = trim(_name),
           weekday = _weekday,
           area = nullif(trim(coalesce(_area, '')), ''),
           active = coalesce(_active, active),
           note = nullif(trim(coalesce(_note, '')), ''),
           updated_at = now()
     WHERE id = _id
       AND (public.sf_can_manage(v_uid) OR sr_user_id = v_uid)
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN
      RAISE EXCEPTION 'Route not found or not yours';
    END IF;
  END IF;
  PERFORM public.sf_audit('upsert_sr_route', jsonb_build_object(
    'route', v_id, 'sr', v_sr, 'weekday', _weekday,
    'name', trim(_name)));
  RETURN jsonb_build_object('route_id', v_id);
END $$;
REVOKE ALL ON FUNCTION public.upsert_sr_route(
  uuid, uuid, text, integer, text, boolean, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_sr_route(
  uuid, uuid, text, integer, text, boolean, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_sr_route(
  _route uuid, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_uid uuid := auth.uid(); r public.sr_routes%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to delete a route';
  END IF;
  SELECT * INTO r FROM public.sr_routes WHERE id = _route;
  IF r.id IS NULL THEN RAISE EXCEPTION 'Route not found'; END IF;
  IF NOT public.sf_can_manage(v_uid) AND r.sr_user_id <> v_uid THEN
    RAISE EXCEPTION 'Not your route plan' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.sr_routes WHERE id = _route;
  PERFORM public.sf_audit('delete_sr_route', jsonb_build_object(
    'route', _route, 'sr', r.sr_user_id, 'name', r.name,
    'weekday', r.weekday, 'reason', trim(_reason)));
  RETURN jsonb_build_object('deleted', true);
END $$;
REVOKE ALL ON FUNCTION public.delete_sr_route(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_sr_route(uuid, text)
  TO authenticated;

-- Replace the whole ordered stop list of one route atomically.
-- Stops: [{retailer_id, assignment_id?, seq, planned_time?,
-- note?}]. Every retailer must be actively assigned to the
-- route's SR (a beat plan cannot point at another SR's shop).
CREATE OR REPLACE FUNCTION public.set_sr_route_stops(
  _route uuid, _stops jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  r public.sr_routes%ROWTYPE;
  rec record;
  v_count integer := 0;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  SELECT * INTO r FROM public.sr_routes WHERE id = _route;
  IF r.id IS NULL THEN RAISE EXCEPTION 'Route not found'; END IF;
  IF NOT public.sf_can_manage(v_uid) AND r.sr_user_id <> v_uid THEN
    RAISE EXCEPTION 'Not your route plan' USING ERRCODE = '42501';
  END IF;
  IF _stops IS NULL OR jsonb_typeof(_stops) <> 'array' THEN
    RAISE EXCEPTION 'Stops must be a list';
  END IF;
  DELETE FROM public.sr_route_stops WHERE route_id = _route;
  FOR rec IN
    SELECT * FROM jsonb_to_recordset(_stops) AS x(
      retailer_id uuid, assignment_id uuid, seq integer,
      planned_time time, note text)
  LOOP
    IF rec.retailer_id IS NULL OR coalesce(rec.seq, 0) <= 0 THEN
      RAISE EXCEPTION 'Each stop needs a retailer and a sequence number';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.retailer_sr_assignments a
       WHERE a.retailer_id = rec.retailer_id
         AND a.sr_user_id = r.sr_user_id AND a.active
         AND (rec.assignment_id IS NULL
              OR a.id = rec.assignment_id)) THEN
      RAISE EXCEPTION 'Retailer is not assigned to this SR';
    END IF;
    INSERT INTO public.sr_route_stops
      (route_id, retailer_id, assignment_id, seq,
       planned_time, note)
    VALUES (_route, rec.retailer_id,
      coalesce(rec.assignment_id, (
        SELECT a.id FROM public.retailer_sr_assignments a
         WHERE a.retailer_id = rec.retailer_id
           AND a.sr_user_id = r.sr_user_id AND a.active
         ORDER BY a.created_at LIMIT 1)),
      rec.seq, rec.planned_time,
      nullif(trim(coalesce(rec.note, '')), ''));
    v_count := v_count + 1;
  END LOOP;
  UPDATE public.sr_routes SET updated_at = now()
   WHERE id = _route;
  PERFORM public.sf_audit('set_sr_route_stops',
    jsonb_build_object('route', _route, 'sr', r.sr_user_id,
                       'stops', v_count));
  RETURN jsonb_build_object('route_id', _route, 'stops', v_count);
END $$;
REVOKE ALL ON FUNCTION public.set_sr_route_stops(uuid, jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_sr_route_stops(uuid, jsonb)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.get_sr_routes(
  _sr uuid DEFAULT NULL, _weekday integer DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_sr uuid := _sr;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF NOT public.sf_can_view_all(v_uid) THEN
    IF NOT public.sf_is_sr(v_uid) THEN
      RAISE EXCEPTION 'SR field access denied'
        USING ERRCODE = '42501';
    END IF;
    v_sr := v_uid; -- SR always sees only their own plan
  END IF;
  RETURN jsonb_build_object(
    'can_manage', public.sf_can_manage(v_uid),
    'can_view_all', public.sf_can_view_all(v_uid),
    'routes', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', r.id, 'sr_user_id', r.sr_user_id,
        'sr_name', p.full_name, 'name', r.name,
        'weekday', r.weekday, 'area', r.area,
        'active', r.active, 'note', r.note,
        'stops', coalesce((
          SELECT jsonb_agg(jsonb_build_object(
            'id', s.id, 'retailer_id', s.retailer_id,
            'retailer_name', rt.shop_name,
            'retailer_phone', rt.phone,
            'retailer_area', rt.area,
            'retailer_address', rt.address,
            'latitude', rt.latitude,
            'longitude', rt.longitude,
            'assignment_id', s.assignment_id,
            'brand', a.brand,
            'seq', s.seq,
            'planned_time', s.planned_time,
            'note', s.note) ORDER BY s.seq)
            FROM public.sr_route_stops s
            JOIN public.retailers rt ON rt.id = s.retailer_id
            LEFT JOIN public.retailer_sr_assignments a
              ON a.id = s.assignment_id
           WHERE s.route_id = r.id), '[]'::jsonb))
        ORDER BY r.weekday, r.name)
        FROM public.sr_routes r
        LEFT JOIN public.profiles p ON p.id = r.sr_user_id
       WHERE (v_sr IS NULL OR r.sr_user_id = v_sr)
         AND (_weekday IS NULL OR r.weekday = _weekday)),
      '[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION public.get_sr_routes(uuid, integer)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_sr_routes(uuid, integer)
  TO authenticated;

-- ------------------------------------------------------------ targets
CREATE OR REPLACE FUNCTION public.upsert_sr_field_target(
  _sr uuid, _month date, _visit_target integer,
  _order_target_amount numeric, _new_retailer_target integer,
  _note text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_uid uuid := auth.uid(); v_id uuid;
  v_month date := date_trunc('month',
    coalesce(_month, public.sf_today()))::date;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF NOT public.sf_can_manage(v_uid) THEN
    RAISE EXCEPTION 'Only dealer admin/manager can set SR targets'
      USING ERRCODE = '42501';
  END IF;
  IF NOT public.sf_is_sr(_sr) THEN
    RAISE EXCEPTION 'Selected user does not have the SR role';
  END IF;
  INSERT INTO public.sr_field_targets
    (sr_user_id, month, visit_target, order_target_amount,
     new_retailer_target, note, created_by)
  VALUES (_sr, v_month, greatest(coalesce(_visit_target, 0), 0),
          greatest(coalesce(_order_target_amount, 0), 0),
          greatest(coalesce(_new_retailer_target, 0), 0),
          nullif(trim(coalesce(_note, '')), ''), v_uid)
  ON CONFLICT (sr_user_id, month) DO UPDATE
    SET visit_target = EXCLUDED.visit_target,
        order_target_amount = EXCLUDED.order_target_amount,
        new_retailer_target = EXCLUDED.new_retailer_target,
        note = EXCLUDED.note, updated_at = now()
  RETURNING id INTO v_id;
  PERFORM public.sf_audit('upsert_sr_field_target',
    jsonb_build_object('target', v_id, 'sr', _sr,
                       'month', v_month));
  RETURN jsonb_build_object('target_id', v_id, 'month', v_month);
END $$;
REVOKE ALL ON FUNCTION public.upsert_sr_field_target(
  uuid, date, integer, numeric, integer, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_sr_field_target(
  uuid, date, integer, numeric, integer, text)
  TO authenticated;

-- ------------------------------------------- workday check-in/out
-- Own SR only. GPS is stored only with explicit consent for
-- this workday; coordinates without consent are dropped.
CREATE OR REPLACE FUNCTION public.sr_workday_check_in(
  _gps_consent boolean, _lat numeric, _lng numeric,
  _accuracy numeric, _client_ref uuid DEFAULT NULL,
  _at timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_at timestamptz := public.sf_event_at(_at);
  v_date date := (v_at AT TIME ZONE 'Asia/Dhaka')::date;
  w public.sr_workdays%ROWTYPE;
  v_coords boolean := public.sf_coords_ok(_lat, _lng);
  v_save boolean;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF NOT public.sf_is_sr(v_uid) THEN
    RAISE EXCEPTION 'Only an SR can check in to a workday'
      USING ERRCODE = '42501';
  END IF;
  IF _client_ref IS NOT NULL THEN
    SELECT * INTO w FROM public.sr_workdays
     WHERE client_ref = _client_ref;
    IF w.id IS NOT NULL THEN
      IF w.sr_user_id <> v_uid THEN
        RAISE EXCEPTION 'This offline entry belongs to another SR';
      END IF;
      RETURN jsonb_build_object('workday_id', w.id,
        'work_date', w.work_date, 'status', w.status,
        'gps_consent', w.gps_consent, 'duplicate', true);
    END IF;
  END IF;
  SELECT * INTO w FROM public.sr_workdays
   WHERE sr_user_id = v_uid AND work_date = v_date
   FOR UPDATE;
  IF w.id IS NULL THEN
    INSERT INTO public.sr_workdays
      (sr_user_id, work_date, status, started_at,
       gps_consent, gps_consent_at, gps_notice_version,
       client_ref, created_by)
    VALUES (v_uid, v_date, 'checked_in', v_at,
            coalesce(_gps_consent, false),
            CASE WHEN _gps_consent THEN v_at END,
            CASE WHEN _gps_consent THEN 'gps-notice-v1' END,
            _client_ref, v_uid)
    RETURNING * INTO w;
  ELSE
    -- Re-open a checked-out day; first start time is kept.
    UPDATE public.sr_workdays
       SET status = 'checked_in', ended_at = NULL,
           end_latitude = NULL, end_longitude = NULL,
           end_accuracy_m = NULL,
           gps_consent = gps_consent OR coalesce(_gps_consent, false),
           gps_consent_at = CASE
             WHEN _gps_consent AND gps_consent_at IS NULL
             THEN v_at ELSE gps_consent_at END,
           gps_notice_version = CASE
             WHEN _gps_consent AND gps_notice_version IS NULL
             THEN 'gps-notice-v1' ELSE gps_notice_version END,
           updated_at = now()
     WHERE id = w.id
    RETURNING * INTO w;
  END IF;
  v_save := v_coords AND w.gps_consent;
  IF v_save AND w.start_latitude IS NULL THEN
    UPDATE public.sr_workdays
       SET start_latitude = _lat, start_longitude = _lng,
           start_accuracy_m = _accuracy, updated_at = now()
     WHERE id = w.id RETURNING * INTO w;
  END IF;
  IF v_save THEN
    INSERT INTO public.sr_location_points
      (sr_user_id, workday_id, captured_at, latitude,
       longitude, accuracy_m, source, client_ref)
    VALUES (v_uid, w.id, v_at, _lat, _lng, _accuracy,
            'workday_check_in',
            CASE WHEN _client_ref IS NULL THEN NULL
                 ELSE md5(_client_ref::text || ':wd-in')::uuid END)
    ON CONFLICT (client_ref) DO NOTHING;
  END IF;
  PERFORM public.sf_audit('sr_workday_check_in',
    jsonb_build_object('workday', w.id, 'work_date', v_date,
      'gps_consent', w.gps_consent,
      'location_saved', v_save));
  RETURN jsonb_build_object('workday_id', w.id,
    'work_date', w.work_date, 'status', w.status,
    'started_at', w.started_at, 'gps_consent', w.gps_consent,
    'location_saved', v_save, 'duplicate', false);
END $$;
REVOKE ALL ON FUNCTION public.sr_workday_check_in(
  boolean, numeric, numeric, numeric, uuid, timestamptz)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sr_workday_check_in(
  boolean, numeric, numeric, numeric, uuid, timestamptz)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.sr_workday_check_out(
  _lat numeric, _lng numeric, _accuracy numeric,
  _at timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_at timestamptz := public.sf_event_at(_at);
  w public.sr_workdays%ROWTYPE;
  v_coords boolean := public.sf_coords_ok(_lat, _lng);
  v_save boolean;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF NOT public.sf_is_sr(v_uid) THEN
    RAISE EXCEPTION 'Only an SR can check out of a workday'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO w FROM public.sr_workdays
   WHERE sr_user_id = v_uid AND status = 'checked_in'
     AND work_date <= (v_at AT TIME ZONE 'Asia/Dhaka')::date
   ORDER BY work_date DESC LIMIT 1 FOR UPDATE;
  IF w.id IS NULL THEN
    RAISE EXCEPTION 'No open workday to check out from';
  END IF;
  IF v_at < w.started_at THEN
    RAISE EXCEPTION 'Check-out time is before workday start';
  END IF;
  v_save := v_coords AND w.gps_consent;
  UPDATE public.sr_workdays
     SET status = 'checked_out', ended_at = v_at,
         end_latitude = CASE WHEN v_save THEN _lat END,
         end_longitude = CASE WHEN v_save THEN _lng END,
         end_accuracy_m = CASE WHEN v_save THEN _accuracy END,
         updated_at = now()
   WHERE id = w.id RETURNING * INTO w;
  IF v_save THEN
    INSERT INTO public.sr_location_points
      (sr_user_id, workday_id, captured_at, latitude,
       longitude, accuracy_m, source)
    VALUES (v_uid, w.id, v_at, _lat, _lng, _accuracy,
            'workday_check_out');
  END IF;
  PERFORM public.sf_audit('sr_workday_check_out',
    jsonb_build_object('workday', w.id,
      'work_date', w.work_date, 'location_saved', v_save));
  RETURN jsonb_build_object('workday_id', w.id,
    'work_date', w.work_date, 'status', w.status,
    'started_at', w.started_at, 'ended_at', w.ended_at,
    'location_saved', v_save);
END $$;
REVOKE ALL ON FUNCTION public.sr_workday_check_out(
  numeric, numeric, numeric, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sr_workday_check_out(
  numeric, numeric, numeric, timestamptz) TO authenticated;

-- Explicit route point while checked in + consented. This is
-- the ONLY mid-workday location path; there is no background
-- or always-on tracking anywhere in this package.
CREATE OR REPLACE FUNCTION public.record_sr_location_point(
  _lat numeric, _lng numeric, _accuracy numeric,
  _captured_at timestamptz DEFAULT NULL,
  _client_ref uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_at timestamptz := public.sf_event_at(_captured_at);
  w public.sr_workdays%ROWTYPE;
  v_id uuid;
  v_count integer;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF NOT public.sf_is_sr(v_uid) THEN
    RAISE EXCEPTION 'Only an SR can record a route point'
      USING ERRCODE = '42501';
  END IF;
  IF NOT public.sf_coords_ok(_lat, _lng) THEN
    RAISE EXCEPTION 'GPS coordinates are required';
  END IF;
  IF _client_ref IS NOT NULL THEN
    SELECT id INTO v_id FROM public.sr_location_points
     WHERE client_ref = _client_ref;
    IF v_id IS NOT NULL THEN
      RETURN jsonb_build_object('point_id', v_id,
                                'duplicate', true);
    END IF;
  END IF;
  SELECT * INTO w FROM public.sr_workdays
   WHERE sr_user_id = v_uid
     AND work_date = (v_at AT TIME ZONE 'Asia/Dhaka')::date;
  IF w.id IS NULL OR NOT w.gps_consent THEN
    RAISE EXCEPTION 'GPS consent for this workday is required before recording location';
  END IF;
  IF w.status <> 'checked_in'
     AND (w.ended_at IS NULL OR v_at > w.ended_at) THEN
    RAISE EXCEPTION 'Workday is checked out — location is not recorded after work';
  END IF;
  IF v_at < w.started_at THEN
    RAISE EXCEPTION 'Location time is before workday start';
  END IF;
  SELECT count(*) INTO v_count FROM public.sr_location_points
   WHERE workday_id = w.id AND source = 'route_point';
  IF v_count >= 500 THEN
    RAISE EXCEPTION 'Route point limit for this workday reached';
  END IF;
  INSERT INTO public.sr_location_points
    (sr_user_id, workday_id, visit_id, captured_at, latitude,
     longitude, accuracy_m, source, client_ref)
  VALUES (v_uid, w.id,
    (SELECT id FROM public.sr_visits
      WHERE sr_user_id = v_uid AND status = 'in_progress'),
    v_at, _lat, _lng, _accuracy, 'route_point', _client_ref)
  ON CONFLICT (client_ref) DO NOTHING
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('point_id', v_id,
    'workday_id', w.id, 'duplicate', v_id IS NULL);
END $$;
REVOKE ALL ON FUNCTION public.record_sr_location_point(
  numeric, numeric, numeric, timestamptz, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_sr_location_point(
  numeric, numeric, numeric, timestamptz, uuid)
  TO authenticated;

-- Capture / refresh a retailer's shop location. Assigned SR
-- or dealer manager/admin; explicit action, audit-logged.
CREATE OR REPLACE FUNCTION public.capture_retailer_location(
  _retailer uuid, _lat numeric, _lng numeric,
  _accuracy numeric)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_uid uuid := auth.uid(); r public.retailers%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF NOT public.sf_coords_ok(_lat, _lng) THEN
    RAISE EXCEPTION 'GPS coordinates are required';
  END IF;
  SELECT * INTO r FROM public.retailers WHERE id = _retailer;
  IF r.id IS NULL THEN RAISE EXCEPTION 'Retailer not found'; END IF;
  IF NOT public.sf_can_manage(v_uid)
     AND NOT public.sr_assigned_to_retailer(v_uid, _retailer)
     AND r.created_by IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'Retailer is not assigned to you'
      USING ERRCODE = '42501';
  END IF;
  UPDATE public.retailers
     SET latitude = _lat, longitude = _lng,
         location_accuracy_m = _accuracy,
         location_captured_at = now(),
         location_captured_by = v_uid, updated_at = now()
   WHERE id = _retailer;
  PERFORM public.sf_audit('capture_retailer_location',
    jsonb_build_object('retailer', _retailer,
      'latitude', _lat, 'longitude', _lng));
  RETURN jsonb_build_object('retailer_id', _retailer,
    'latitude', _lat, 'longitude', _lng);
END $$;
REVOKE ALL ON FUNCTION public.capture_retailer_location(
  uuid, numeric, numeric, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.capture_retailer_location(
  uuid, numeric, numeric, numeric) TO authenticated;

-- SR registers a NEW retailer found in the field: created
-- pending approval (existing approval flow unchanged) and
-- assigned to this SR for the brand. Credit sale still needs
-- dealer approval exactly as before.
CREATE OR REPLACE FUNCTION public.sr_register_new_retailer(
  _shop_name text, _phone text, _owner_name text,
  _area text, _address text, _brand text,
  _lat numeric, _lng numeric, _accuracy numeric,
  _client_ref uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_retailer uuid;
  v_assignment uuid;
  v_coords boolean := public.sf_coords_ok(_lat, _lng);
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF NOT public.sf_is_sr(v_uid) THEN
    RAISE EXCEPTION 'Only an SR can register a field retailer'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_shop_name), '') = ''
     OR coalesce(trim(_phone), '') = ''
     OR coalesce(trim(_brand), '') = '' THEN
    RAISE EXCEPTION 'Shop name, phone and brand are required';
  END IF;
  -- Idempotent offline replay: same SR + phone + pending shop
  -- created by this SR is the same registration.
  SELECT id INTO v_retailer FROM public.retailers
   WHERE created_by = v_uid AND phone = trim(_phone)
     AND lower(shop_name) = lower(trim(_shop_name))
   ORDER BY created_at LIMIT 1;
  IF v_retailer IS NOT NULL AND _client_ref IS NOT NULL THEN
    SELECT id INTO v_assignment
      FROM public.retailer_sr_assignments
     WHERE retailer_id = v_retailer AND sr_user_id = v_uid
       AND brand = trim(_brand);
    RETURN jsonb_build_object('retailer_id', v_retailer,
      'assignment_id', v_assignment,
      'approval_status', 'pending', 'duplicate', true);
  END IF;
  INSERT INTO public.retailers
    (shop_name, owner_name, phone, address, area, status,
     approval_status, latitude, longitude,
     location_accuracy_m, location_captured_at,
     location_captured_by, created_by)
  VALUES (trim(_shop_name),
          nullif(trim(coalesce(_owner_name, '')), ''),
          trim(_phone),
          nullif(trim(coalesce(_address, '')), ''),
          nullif(trim(coalesce(_area, '')), ''),
          'pending', 'pending',
          CASE WHEN v_coords THEN _lat END,
          CASE WHEN v_coords THEN _lng END,
          CASE WHEN v_coords THEN _accuracy END,
          CASE WHEN v_coords THEN now() END,
          CASE WHEN v_coords THEN v_uid END,
          v_uid)
  RETURNING id INTO v_retailer;
  INSERT INTO public.retailer_sr_assignments
    (retailer_id, sr_user_id, brand, opening_due,
     active, assigned_by)
  VALUES (v_retailer, v_uid, trim(_brand), 0, true, v_uid)
  ON CONFLICT (retailer_id, sr_user_id, brand) DO UPDATE
    SET active = true, updated_at = now()
  RETURNING id INTO v_assignment;
  PERFORM public.sf_audit('sr_register_new_retailer',
    jsonb_build_object('retailer', v_retailer,
      'assignment', v_assignment, 'brand', trim(_brand),
      'location_saved', v_coords));
  RETURN jsonb_build_object('retailer_id', v_retailer,
    'assignment_id', v_assignment,
    'approval_status', 'pending', 'duplicate', false);
END $$;
REVOKE ALL ON FUNCTION public.sr_register_new_retailer(
  text, text, text, text, text, text, numeric, numeric,
  numeric, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sr_register_new_retailer(
  text, text, text, text, text, text, numeric, numeric,
  numeric, uuid) TO authenticated;

-- ------------------------------------------------------------ visits
-- Own SR only. Retailer must be assigned to this SR (or a new
-- pending retailer this SR registered). A missing workday is
-- opened automatically WITHOUT GPS consent; consent given
-- here turns it on for the day. Coordinates are stored only
-- when consent exists for the workday.
CREATE OR REPLACE FUNCTION public.sr_visit_check_in(
  _retailer uuid, _assignment uuid, _route_stop uuid,
  _gps_consent boolean, _lat numeric, _lng numeric,
  _accuracy numeric, _client_ref uuid DEFAULT NULL,
  _at timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_at timestamptz := public.sf_event_at(_at);
  v_date date := (v_at AT TIME ZONE 'Asia/Dhaka')::date;
  r public.retailers%ROWTYPE;
  a public.retailer_sr_assignments%ROWTYPE;
  s public.sr_route_stops%ROWTYPE;
  w public.sr_workdays%ROWTYPE;
  v public.sr_visits%ROWTYPE;
  v_coords boolean := public.sf_coords_ok(_lat, _lng);
  v_save boolean;
  v_distance numeric;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF NOT public.sf_is_sr(v_uid) THEN
    RAISE EXCEPTION 'Only an SR can check in to a visit'
      USING ERRCODE = '42501';
  END IF;
  IF _client_ref IS NOT NULL THEN
    SELECT * INTO v FROM public.sr_visits
     WHERE client_ref = _client_ref;
    IF v.id IS NOT NULL THEN
      IF v.sr_user_id <> v_uid THEN
        RAISE EXCEPTION 'This offline entry belongs to another SR';
      END IF;
      RETURN jsonb_build_object('visit_id', v.id,
        'status', v.status, 'visit_date', v.visit_date,
        'is_planned', v.is_planned, 'duplicate', true);
    END IF;
  END IF;
  SELECT * INTO r FROM public.retailers WHERE id = _retailer;
  IF r.id IS NULL THEN RAISE EXCEPTION 'Retailer not found'; END IF;
  IF _assignment IS NOT NULL THEN
    SELECT * INTO a FROM public.retailer_sr_assignments
     WHERE id = _assignment AND retailer_id = _retailer
       AND sr_user_id = v_uid AND active;
    IF a.id IS NULL THEN
      RAISE EXCEPTION 'Assignment is not yours for this retailer';
    END IF;
  ELSE
    SELECT * INTO a FROM public.retailer_sr_assignments
     WHERE retailer_id = _retailer AND sr_user_id = v_uid
       AND active
     ORDER BY created_at LIMIT 1;
  END IF;
  IF a.id IS NULL AND r.created_by IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'Retailer is not assigned to you'
      USING ERRCODE = '42501';
  END IF;
  IF _route_stop IS NOT NULL THEN
    SELECT st.* INTO s FROM public.sr_route_stops st
      JOIN public.sr_routes rt ON rt.id = st.route_id
     WHERE st.id = _route_stop
       AND st.retailer_id = _retailer
       AND rt.sr_user_id = v_uid;
    IF s.id IS NULL THEN
      RAISE EXCEPTION 'Route stop does not match this retailer';
    END IF;
  ELSE
    -- Auto-match today's beat plan stop for this retailer.
    SELECT st.* INTO s FROM public.sr_route_stops st
      JOIN public.sr_routes rt ON rt.id = st.route_id
     WHERE st.retailer_id = _retailer
       AND rt.sr_user_id = v_uid AND rt.active
       AND rt.weekday = extract(dow FROM v_date)::integer
     ORDER BY st.seq LIMIT 1;
  END IF;
  SELECT * INTO v FROM public.sr_visits
   WHERE sr_user_id = v_uid AND status = 'in_progress';
  IF v.id IS NOT NULL THEN
    RAISE EXCEPTION 'Finish the open visit at % first',
      coalesce((SELECT shop_name FROM public.retailers
                 WHERE id = v.retailer_id), 'the previous shop');
  END IF;
  -- Workday (auto-open without consent unless given here).
  INSERT INTO public.sr_workdays
    (sr_user_id, work_date, status, started_at, gps_consent,
     gps_consent_at, gps_notice_version, created_by)
  VALUES (v_uid, v_date, 'checked_in', v_at,
          coalesce(_gps_consent, false),
          CASE WHEN _gps_consent THEN v_at END,
          CASE WHEN _gps_consent THEN 'gps-notice-v1' END,
          v_uid)
  ON CONFLICT (sr_user_id, work_date) DO UPDATE
    SET gps_consent = public.sr_workdays.gps_consent
                      OR coalesce(_gps_consent, false),
        gps_consent_at = CASE
          WHEN _gps_consent
               AND public.sr_workdays.gps_consent_at IS NULL
          THEN v_at
          ELSE public.sr_workdays.gps_consent_at END,
        gps_notice_version = CASE
          WHEN _gps_consent
               AND public.sr_workdays.gps_notice_version IS NULL
          THEN 'gps-notice-v1'
          ELSE public.sr_workdays.gps_notice_version END,
        updated_at = now()
  RETURNING * INTO w;
  v_save := v_coords AND w.gps_consent;
  v_distance := CASE WHEN v_save THEN
    public.sf_haversine_m(_lat, _lng, r.latitude, r.longitude)
  END;
  INSERT INTO public.sr_visits
    (sr_user_id, retailer_id, assignment_id, route_id,
     route_stop_id, workday_id, visit_date, status,
     is_planned, check_in_at, check_in_latitude,
     check_in_longitude, check_in_accuracy_m,
     distance_from_retailer_m, client_ref, created_by)
  VALUES (v_uid, _retailer, a.id, s.route_id, s.id, w.id,
          v_date, 'in_progress', s.id IS NOT NULL, v_at,
          CASE WHEN v_save THEN _lat END,
          CASE WHEN v_save THEN _lng END,
          CASE WHEN v_save THEN _accuracy END,
          v_distance, _client_ref, v_uid)
  RETURNING * INTO v;
  IF v_save THEN
    INSERT INTO public.sr_location_points
      (sr_user_id, workday_id, visit_id, captured_at,
       latitude, longitude, accuracy_m, source, client_ref)
    VALUES (v_uid, w.id, v.id, v_at, _lat, _lng, _accuracy,
            'visit_check_in',
            CASE WHEN _client_ref IS NULL THEN NULL
                 ELSE md5(_client_ref::text || ':visit-in')::uuid
            END)
    ON CONFLICT (client_ref) DO NOTHING;
  END IF;
  PERFORM public.sf_audit('sr_visit_check_in',
    jsonb_build_object('visit', v.id, 'retailer', _retailer,
      'planned', v.is_planned, 'location_saved', v_save,
      'distance_m', v_distance));
  RETURN jsonb_build_object('visit_id', v.id,
    'status', v.status, 'visit_date', v.visit_date,
    'is_planned', v.is_planned, 'workday_id', w.id,
    'gps_consent', w.gps_consent,
    'location_saved', v_save,
    'distance_from_retailer_m', v_distance,
    'duplicate', false);
END $$;
REVOKE ALL ON FUNCTION public.sr_visit_check_in(
  uuid, uuid, uuid, boolean, numeric, numeric, numeric,
  uuid, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sr_visit_check_in(
  uuid, uuid, uuid, boolean, numeric, numeric, numeric,
  uuid, timestamptz) TO authenticated;

-- Validate a visit link set against the visit's SR/retailer.
CREATE OR REPLACE FUNCTION public.sf_validate_visit_links(
  _sr uuid, _retailer uuid, _sales_order uuid,
  _collection uuid, _new_retailer uuid)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF _sales_order IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.sales_orders o
     WHERE o.id = _sales_order AND o.sr_user_id = _sr
       AND o.retailer_id = _retailer) THEN
    RAISE EXCEPTION 'Sales order does not belong to this SR and retailer';
  END IF;
  IF _collection IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.retailer_collections c
     WHERE c.id = _collection AND c.sr_user_id = _sr
       AND c.retailer_id = _retailer) THEN
    RAISE EXCEPTION 'Collection does not belong to this SR and retailer';
  END IF;
  IF _new_retailer IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.retailers rt
     WHERE rt.id = _new_retailer
       AND (rt.created_by = _sr
            OR public.sr_assigned_to_retailer(_sr, rt.id))) THEN
    RAISE EXCEPTION 'New retailer does not belong to this SR';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.sf_validate_visit_links(
  uuid, uuid, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.sr_visit_check_out(
  _visit uuid, _outcome text, _no_order_reason text,
  _follow_up_date date, _stock_check_note text, _note text,
  _sales_order uuid, _collection uuid, _new_retailer uuid,
  _lat numeric, _lng numeric, _accuracy numeric,
  _at timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_at timestamptz := public.sf_event_at(_at);
  v public.sr_visits%ROWTYPE;
  w public.sr_workdays%ROWTYPE;
  v_coords boolean := public.sf_coords_ok(_lat, _lng);
  v_save boolean;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  SELECT * INTO v FROM public.sr_visits
   WHERE id = _visit FOR UPDATE;
  IF v.id IS NULL THEN RAISE EXCEPTION 'Visit not found'; END IF;
  IF v.sr_user_id <> v_uid THEN
    RAISE EXCEPTION 'Only the SR can check out of their visit'
      USING ERRCODE = '42501';
  END IF;
  IF v.status = 'completed' THEN
    RETURN jsonb_build_object('visit_id', v.id,
      'status', v.status, 'outcome', v.outcome,
      'duplicate', true);
  END IF;
  IF v.status <> 'in_progress' THEN
    RAISE EXCEPTION 'Visit is % and cannot be checked out',
      v.status;
  END IF;
  IF _outcome IS NULL OR _outcome NOT IN (
    'order_taken', 'collection', 'order_and_collection',
    'stock_check', 'no_order', 'shop_closed', 'owner_absent',
    'follow_up', 'new_retailer', 'other') THEN
    RAISE EXCEPTION 'Choose a visit outcome';
  END IF;
  IF _outcome = 'no_order'
     AND coalesce(trim(_no_order_reason), '') = '' THEN
    RAISE EXCEPTION 'Give the no-order reason';
  END IF;
  IF _outcome = 'follow_up' AND _follow_up_date IS NULL THEN
    RAISE EXCEPTION 'Give the follow-up date';
  END IF;
  IF _follow_up_date IS NOT NULL
     AND _follow_up_date < v.visit_date THEN
    RAISE EXCEPTION 'Follow-up date cannot be before the visit date';
  END IF;
  IF v_at < v.check_in_at THEN
    RAISE EXCEPTION 'Check-out time is before check-in';
  END IF;
  PERFORM public.sf_validate_visit_links(
    v.sr_user_id, v.retailer_id, _sales_order, _collection,
    _new_retailer);
  SELECT * INTO w FROM public.sr_workdays WHERE id = v.workday_id;
  v_save := v_coords AND coalesce(w.gps_consent, false);
  UPDATE public.sr_visits
     SET status = 'completed', check_out_at = v_at,
         check_out_latitude = CASE WHEN v_save THEN _lat END,
         check_out_longitude = CASE WHEN v_save THEN _lng END,
         check_out_accuracy_m =
           CASE WHEN v_save THEN _accuracy END,
         outcome = _outcome,
         no_order_reason =
           nullif(trim(coalesce(_no_order_reason, '')), ''),
         follow_up_date = _follow_up_date,
         stock_check_note =
           nullif(trim(coalesce(_stock_check_note, '')), ''),
         note = nullif(trim(coalesce(_note, '')), ''),
         sales_order_id = coalesce(_sales_order, sales_order_id),
         collection_id = coalesce(_collection, collection_id),
         new_retailer_id =
           coalesce(_new_retailer, new_retailer_id),
         updated_at = now()
   WHERE id = v.id RETURNING * INTO v;
  IF v_save AND w.id IS NOT NULL THEN
    INSERT INTO public.sr_location_points
      (sr_user_id, workday_id, visit_id, captured_at,
       latitude, longitude, accuracy_m, source)
    VALUES (v_uid, w.id, v.id, v_at, _lat, _lng, _accuracy,
            'visit_check_out');
  END IF;
  PERFORM public.sf_audit('sr_visit_check_out',
    jsonb_build_object('visit', v.id, 'outcome', _outcome,
      'sales_order', v.sales_order_id,
      'collection', v.collection_id,
      'location_saved', v_save));
  RETURN jsonb_build_object('visit_id', v.id,
    'status', v.status, 'outcome', v.outcome,
    'minutes', round(extract(epoch FROM
      (v.check_out_at - v.check_in_at)) / 60),
    'location_saved', v_save,
    'missing_order_link',
      _outcome IN ('order_taken', 'order_and_collection')
      AND v.sales_order_id IS NULL,
    'missing_collection_link',
      _outcome IN ('collection', 'order_and_collection')
      AND v.collection_id IS NULL,
    'duplicate', false);
END $$;
REVOKE ALL ON FUNCTION public.sr_visit_check_out(
  uuid, text, text, date, text, text, uuid, uuid, uuid,
  numeric, numeric, numeric, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sr_visit_check_out(
  uuid, text, text, date, text, text, uuid, uuid, uuid,
  numeric, numeric, numeric, timestamptz) TO authenticated;

-- Link an order/collection/new retailer created during (or
-- after sync of) the visit. Own SR or dealer manager/admin.
CREATE OR REPLACE FUNCTION public.link_sr_visit(
  _visit uuid, _sales_order uuid, _collection uuid,
  _new_retailer uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_uid uuid := auth.uid(); v public.sr_visits%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  SELECT * INTO v FROM public.sr_visits WHERE id = _visit;
  IF v.id IS NULL THEN RAISE EXCEPTION 'Visit not found'; END IF;
  IF NOT public.sf_can_manage(v_uid)
     AND v.sr_user_id <> v_uid THEN
    RAISE EXCEPTION 'Not your visit' USING ERRCODE = '42501';
  END IF;
  PERFORM public.sf_validate_visit_links(
    v.sr_user_id, v.retailer_id, _sales_order, _collection,
    _new_retailer);
  UPDATE public.sr_visits
     SET sales_order_id = coalesce(_sales_order, sales_order_id),
         collection_id = coalesce(_collection, collection_id),
         new_retailer_id =
           coalesce(_new_retailer, new_retailer_id),
         updated_at = now()
   WHERE id = v.id RETURNING * INTO v;
  PERFORM public.sf_audit('link_sr_visit',
    jsonb_build_object('visit', v.id,
      'sales_order', v.sales_order_id,
      'collection', v.collection_id,
      'new_retailer', v.new_retailer_id));
  RETURN jsonb_build_object('visit_id', v.id,
    'sales_order_id', v.sales_order_id,
    'collection_id', v.collection_id,
    'new_retailer_id', v.new_retailer_id);
END $$;
REVOKE ALL ON FUNCTION public.link_sr_visit(
  uuid, uuid, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.link_sr_visit(
  uuid, uuid, uuid, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.cancel_sr_visit(
  _visit uuid, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_uid uuid := auth.uid(); v public.sr_visits%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to cancel a visit';
  END IF;
  SELECT * INTO v FROM public.sr_visits
   WHERE id = _visit FOR UPDATE;
  IF v.id IS NULL THEN RAISE EXCEPTION 'Visit not found'; END IF;
  IF v.status = 'in_progress' THEN
    IF v.sr_user_id <> v_uid
       AND NOT public.sf_can_manage(v_uid) THEN
      RAISE EXCEPTION 'Not your visit' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT public.sf_can_manage(v_uid) THEN
    RAISE EXCEPTION 'Only dealer admin/manager can cancel a completed visit'
      USING ERRCODE = '42501';
  END IF;
  IF v.status = 'cancelled' THEN
    RETURN jsonb_build_object('visit_id', v.id,
                              'status', v.status,
                              'duplicate', true);
  END IF;
  UPDATE public.sr_visits
     SET status = 'cancelled', cancel_reason = trim(_reason),
         updated_at = now()
   WHERE id = v.id RETURNING * INTO v;
  PERFORM public.sf_audit('cancel_sr_visit',
    jsonb_build_object('visit', v.id,
                       'reason', trim(_reason)));
  RETURN jsonb_build_object('visit_id', v.id,
                            'status', v.status,
                            'duplicate', false);
END $$;
REVOKE ALL ON FUNCTION public.cancel_sr_visit(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_sr_visit(uuid, text)
  TO authenticated;

-- Manager correction of outcome/notes (reason + audit).
CREATE OR REPLACE FUNCTION public.update_sr_visit(
  _visit uuid, _outcome text, _no_order_reason text,
  _follow_up_date date, _stock_check_note text, _note text,
  _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_uid uuid := auth.uid(); v public.sr_visits%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF NOT public.sf_can_manage(v_uid) THEN
    RAISE EXCEPTION 'Only dealer admin/manager can edit a visit'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to edit a visit';
  END IF;
  SELECT * INTO v FROM public.sr_visits
   WHERE id = _visit FOR UPDATE;
  IF v.id IS NULL THEN RAISE EXCEPTION 'Visit not found'; END IF;
  IF _outcome IS NOT NULL AND _outcome NOT IN (
    'order_taken', 'collection', 'order_and_collection',
    'stock_check', 'no_order', 'shop_closed', 'owner_absent',
    'follow_up', 'new_retailer', 'other') THEN
    RAISE EXCEPTION 'Invalid visit outcome';
  END IF;
  UPDATE public.sr_visits
     SET outcome = coalesce(_outcome, outcome),
         no_order_reason = coalesce(
           nullif(trim(coalesce(_no_order_reason, '')), ''),
           no_order_reason),
         follow_up_date =
           coalesce(_follow_up_date, follow_up_date),
         stock_check_note = coalesce(
           nullif(trim(coalesce(_stock_check_note, '')), ''),
           stock_check_note),
         note = coalesce(
           nullif(trim(coalesce(_note, '')), ''), note),
         updated_at = now()
   WHERE id = v.id RETURNING * INTO v;
  PERFORM public.sf_audit('update_sr_visit',
    jsonb_build_object('visit', v.id, 'outcome', v.outcome,
                       'reason', trim(_reason)));
  RETURN jsonb_build_object('visit_id', v.id,
                            'outcome', v.outcome);
END $$;
REVOKE ALL ON FUNCTION public.update_sr_visit(
  uuid, text, text, date, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_sr_visit(
  uuid, text, text, date, text, text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_sr_visit(
  _visit uuid, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_uid uuid := auth.uid(); v public.sr_visits%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF NOT public.sf_is_super(v_uid) THEN
    RAISE EXCEPTION 'Only Super Admin can delete a visit'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required to delete a visit';
  END IF;
  SELECT * INTO v FROM public.sr_visits WHERE id = _visit;
  IF v.id IS NULL THEN RAISE EXCEPTION 'Visit not found'; END IF;
  DELETE FROM public.sr_visits WHERE id = _visit;
  PERFORM public.sf_audit('delete_sr_visit',
    jsonb_build_object('visit', _visit, 'sr', v.sr_user_id,
      'retailer', v.retailer_id, 'reason', trim(_reason)));
  RETURN jsonb_build_object('deleted', true,
                            'photo_path', v.photo_path);
END $$;
REVOKE ALL ON FUNCTION public.delete_sr_visit(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_sr_visit(uuid, text)
  TO authenticated;

-- Attach/clear the optional visit photo. The file must live
-- in the visit SR's own sr-visit-photos folder (bucket policy
-- enforces the same on upload/read).
CREATE OR REPLACE FUNCTION public.set_sr_visit_photo(
  _visit uuid, _path text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v public.sr_visits%ROWTYPE;
  v_old text;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  SELECT * INTO v FROM public.sr_visits WHERE id = _visit;
  IF v.id IS NULL THEN RAISE EXCEPTION 'Visit not found'; END IF;
  IF NOT public.sf_can_manage(v_uid)
     AND v.sr_user_id <> v_uid THEN
    RAISE EXCEPTION 'Not your visit' USING ERRCODE = '42501';
  END IF;
  IF _path IS NOT NULL AND (
       _path NOT LIKE v.sr_user_id::text || '/%'
       OR _path !~* '\.(jpg|jpeg|png|webp)$') THEN
    RAISE EXCEPTION 'Photo path must be in the SR folder with an image extension';
  END IF;
  v_old := v.photo_path;
  UPDATE public.sr_visits
     SET photo_path = _path, updated_at = now()
   WHERE id = v.id;
  PERFORM public.sf_audit('set_sr_visit_photo',
    jsonb_build_object('visit', v.id, 'path', _path));
  RETURN jsonb_build_object('visit_id', v.id,
    'photo_path', _path, 'old_photo_path', v_old);
END $$;
REVOKE ALL ON FUNCTION public.set_sr_visit_photo(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_sr_visit_photo(uuid, text)
  TO authenticated;

-- ------------------------------------------------------------ reads
CREATE OR REPLACE FUNCTION public.sf_visit_json(_visit uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT jsonb_build_object(
    'id', v.id, 'sr_user_id', v.sr_user_id,
    'sr_name', sp.full_name,
    'retailer_id', v.retailer_id,
    'retailer_name', rt.shop_name,
    'retailer_phone', rt.phone,
    'retailer_area', rt.area,
    'retailer_latitude', rt.latitude,
    'retailer_longitude', rt.longitude,
    'assignment_id', v.assignment_id,
    'brand', a.brand,
    'route_id', v.route_id, 'route_name', ro.name,
    'route_stop_id', v.route_stop_id,
    'workday_id', v.workday_id,
    'visit_date', v.visit_date, 'status', v.status,
    'is_planned', v.is_planned,
    'check_in_at', v.check_in_at,
    'check_out_at', v.check_out_at,
    'minutes', CASE WHEN v.check_out_at IS NULL THEN NULL
      ELSE round(extract(epoch FROM
        (v.check_out_at - v.check_in_at)) / 60) END,
    'check_in_latitude', v.check_in_latitude,
    'check_in_longitude', v.check_in_longitude,
    'check_in_accuracy_m', v.check_in_accuracy_m,
    'check_out_latitude', v.check_out_latitude,
    'check_out_longitude', v.check_out_longitude,
    'distance_from_retailer_m', v.distance_from_retailer_m,
    'outcome', v.outcome,
    'no_order_reason', v.no_order_reason,
    'follow_up_date', v.follow_up_date,
    'stock_check_note', v.stock_check_note,
    'note', v.note,
    'sales_order_id', v.sales_order_id,
    'sales_order_no', so.order_no,
    'sales_order_total', so.total,
    'collection_id', v.collection_id,
    'collection_receipt_no', rc.receipt_no,
    'collection_amount', rc.amount,
    'new_retailer_id', v.new_retailer_id,
    'new_retailer_name', nr.shop_name,
    'photo_path', v.photo_path,
    'cancel_reason', v.cancel_reason,
    'created_at', v.created_at)
    FROM public.sr_visits v
    JOIN public.retailers rt ON rt.id = v.retailer_id
    LEFT JOIN public.profiles sp ON sp.id = v.sr_user_id
    LEFT JOIN public.retailer_sr_assignments a
      ON a.id = v.assignment_id
    LEFT JOIN public.sr_routes ro ON ro.id = v.route_id
    LEFT JOIN public.sales_orders so ON so.id = v.sales_order_id
    LEFT JOIN public.retailer_collections rc
      ON rc.id = v.collection_id
    LEFT JOIN public.retailers nr ON nr.id = v.new_retailer_id
   WHERE v.id = _visit
$$;
REVOKE ALL ON FUNCTION public.sf_visit_json(uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_sr_visit(_visit uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_uid uuid := auth.uid(); v public.sr_visits%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  SELECT * INTO v FROM public.sr_visits WHERE id = _visit;
  IF v.id IS NULL THEN RAISE EXCEPTION 'Visit not found'; END IF;
  IF NOT public.sf_visible(v_uid, v.sr_user_id) THEN
    RAISE EXCEPTION 'Visit access denied' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object(
    'can_manage', public.sf_can_manage(v_uid),
    'is_super', public.sf_is_super(v_uid),
    'visit', public.sf_visit_json(_visit),
    'location_points', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', lp.id, 'captured_at', lp.captured_at,
        'latitude', lp.latitude, 'longitude', lp.longitude,
        'accuracy_m', lp.accuracy_m, 'source', lp.source)
        ORDER BY lp.captured_at)
        FROM public.sr_location_points lp
       WHERE lp.visit_id = _visit), '[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION public.get_sr_visit(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_sr_visit(uuid)
  TO authenticated;

-- One day, per SR: beat plan (planned stops in sequence with
-- done/pending/missed state), visits, workday, and the daily
-- activity summary (orders, collections, new retailers,
-- follow-ups due). SR sees only their own row; view-all roles
-- see every SR (manager dashboard list, coordinates included
-- for a map link — no external map CDN).
CREATE OR REPLACE FUNCTION public.get_sr_field_day(
  _date date DEFAULT NULL, _sr uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_date date := coalesce(_date, public.sf_today());
  v_weekday integer := extract(dow FROM v_date)::integer;
  v_sr uuid := _sr;
  v_rows jsonb;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF NOT public.sf_can_view_all(v_uid) THEN
    IF NOT public.sf_is_sr(v_uid) THEN
      RAISE EXCEPTION 'SR field access denied'
        USING ERRCODE = '42501';
    END IF;
    v_sr := v_uid;
  END IF;
  SELECT coalesce(jsonb_agg(row_json ORDER BY sr_name), '[]'::jsonb)
    INTO v_rows
    FROM (
      SELECT p.full_name AS sr_name, jsonb_build_object(
        'sr_user_id', p.id, 'sr_name', p.full_name,
        'territory', sp.territory,
        'workday', (
          SELECT jsonb_build_object(
            'id', w.id, 'status', w.status,
            'started_at', w.started_at,
            'ended_at', w.ended_at,
            'gps_consent', w.gps_consent,
            'start_latitude', w.start_latitude,
            'start_longitude', w.start_longitude,
            'end_latitude', w.end_latitude,
            'end_longitude', w.end_longitude,
            'location_points', (SELECT count(*)
              FROM public.sr_location_points lp
             WHERE lp.workday_id = w.id))
            FROM public.sr_workdays w
           WHERE w.sr_user_id = p.id
             AND w.work_date = v_date),
        'planned', coalesce((
          SELECT jsonb_agg(jsonb_build_object(
            'route_id', ro.id, 'route_name', ro.name,
            'route_stop_id', st.id, 'seq', st.seq,
            'planned_time', st.planned_time,
            'retailer_id', st.retailer_id,
            'retailer_name', rt.shop_name,
            'retailer_phone', rt.phone,
            'retailer_area', rt.area,
            'latitude', rt.latitude,
            'longitude', rt.longitude,
            'assignment_id', st.assignment_id,
            'state', CASE
              WHEN EXISTS (SELECT 1 FROM public.sr_visits vv
                WHERE vv.sr_user_id = p.id
                  AND vv.retailer_id = st.retailer_id
                  AND vv.visit_date = v_date
                  AND vv.status = 'completed') THEN 'done'
              WHEN EXISTS (SELECT 1 FROM public.sr_visits vv
                WHERE vv.sr_user_id = p.id
                  AND vv.retailer_id = st.retailer_id
                  AND vv.visit_date = v_date
                  AND vv.status = 'in_progress')
                THEN 'in_progress'
              WHEN v_date < public.sf_today() THEN 'missed'
              ELSE 'pending' END)
            ORDER BY ro.name, st.seq)
            FROM public.sr_routes ro
            JOIN public.sr_route_stops st
              ON st.route_id = ro.id
            JOIN public.retailers rt ON rt.id = st.retailer_id
           WHERE ro.sr_user_id = p.id AND ro.active
             AND ro.weekday = v_weekday), '[]'::jsonb),
        'visits', coalesce((
          SELECT jsonb_agg(public.sf_visit_json(vv.id)
                           ORDER BY vv.check_in_at)
            FROM public.sr_visits vv
           WHERE vv.sr_user_id = p.id
             AND vv.visit_date = v_date), '[]'::jsonb),
        'summary', jsonb_build_object(
          'planned', (SELECT count(*)
            FROM public.sr_routes ro
            JOIN public.sr_route_stops st
              ON st.route_id = ro.id
           WHERE ro.sr_user_id = p.id AND ro.active
             AND ro.weekday = v_weekday),
          'done', (SELECT count(*) FROM public.sr_visits vv
            WHERE vv.sr_user_id = p.id
              AND vv.visit_date = v_date
              AND vv.status = 'completed'),
          'done_planned', (SELECT count(*)
            FROM public.sr_visits vv
            WHERE vv.sr_user_id = p.id
              AND vv.visit_date = v_date
              AND vv.status = 'completed' AND vv.is_planned),
          'in_progress', (SELECT count(*)
            FROM public.sr_visits vv
            WHERE vv.sr_user_id = p.id
              AND vv.visit_date = v_date
              AND vv.status = 'in_progress'),
          'missed', CASE WHEN v_date >= public.sf_today()
            THEN 0 ELSE (SELECT count(*)
            FROM public.sr_routes ro
            JOIN public.sr_route_stops st
              ON st.route_id = ro.id
           WHERE ro.sr_user_id = p.id AND ro.active
             AND ro.weekday = v_weekday
             AND NOT EXISTS (SELECT 1 FROM public.sr_visits vv
               WHERE vv.sr_user_id = p.id
                 AND vv.retailer_id = st.retailer_id
                 AND vv.visit_date = v_date
                 AND vv.status IN ('completed',
                                   'in_progress'))) END,
          'orders_count', (SELECT count(*)
            FROM public.sales_orders o
            WHERE o.sr_user_id = p.id
              AND o.order_date = v_date
              AND o.status NOT IN ('cancelled', 'rejected')),
          'orders_value', (SELECT coalesce(sum(o.total), 0)
            FROM public.sales_orders o
            WHERE o.sr_user_id = p.id
              AND o.order_date = v_date
              AND o.status NOT IN ('cancelled', 'rejected')),
          'collections_count', (SELECT count(*)
            FROM public.retailer_collections c
            WHERE c.sr_user_id = p.id
              AND c.collected_on = v_date
              AND c.status = 'active'
              AND c.cheque_status <> 'bounced'),
          'collections_amount', (SELECT coalesce(sum(c.amount), 0)
            FROM public.retailer_collections c
            WHERE c.sr_user_id = p.id
              AND c.collected_on = v_date
              AND c.status = 'active'
              AND c.cheque_status <> 'bounced'),
          'new_retailers', (SELECT count(*)
            FROM public.retailers rt
            WHERE rt.created_by = p.id
              AND (rt.created_at AT TIME ZONE 'Asia/Dhaka')::date
                  = v_date),
          'follow_ups_due', (SELECT count(*)
            FROM public.sr_visits vv
            WHERE vv.sr_user_id = p.id
              AND vv.status = 'completed'
              AND vv.follow_up_date = v_date))
      ) AS row_json
        FROM public.profiles p
        JOIN public.user_roles ur
          ON ur.user_id = p.id AND ur.role::text = 'sr'
        LEFT JOIN public.sr_profiles sp ON sp.user_id = p.id
       WHERE v_sr IS NULL OR p.id = v_sr
    ) rows;
  RETURN jsonb_build_object(
    'date', v_date, 'weekday', v_weekday,
    'can_manage', public.sf_can_manage(v_uid),
    'can_view_all', public.sf_can_view_all(v_uid),
    'is_sr', public.sf_is_sr(v_uid),
    'rows', v_rows);
END $$;
REVOKE ALL ON FUNCTION public.get_sr_field_day(date, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_sr_field_day(date, uuid)
  TO authenticated;

-- Period report per SR + monthly target vs actual. Planned
-- counts every beat-plan occurrence in the range; missed is
-- planned occurrences before today with no visit that day.
CREATE OR REPLACE FUNCTION public.sr_field_reports(
  _from date DEFAULT NULL, _to date DEFAULT NULL,
  _sr uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_to date := coalesce(_to, public.sf_today());
  v_from date := coalesce(_from, v_to - 29);
  v_month date := date_trunc('month', v_to)::date;
  v_sr uuid := _sr;
  v_rows jsonb;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  IF v_from > v_to THEN
    RAISE EXCEPTION 'From date is after to date';
  END IF;
  IF NOT public.sf_can_view_all(v_uid) THEN
    IF NOT public.sf_is_sr(v_uid) THEN
      RAISE EXCEPTION 'SR field access denied'
        USING ERRCODE = '42501';
    END IF;
    v_sr := v_uid;
  END IF;
  SELECT coalesce(jsonb_agg(row_json ORDER BY sr_name),
                  '[]'::jsonb)
    INTO v_rows
    FROM (
      SELECT p.full_name AS sr_name, jsonb_build_object(
        'sr_user_id', p.id, 'sr_name', p.full_name,
        'territory', sp.territory,
        'planned', (SELECT count(*)
          FROM generate_series(v_from, v_to,
                 interval '1 day') d(day)
          JOIN public.sr_routes ro
            ON ro.sr_user_id = p.id AND ro.active
           AND ro.weekday = extract(dow FROM d.day)::integer
          JOIN public.sr_route_stops st
            ON st.route_id = ro.id),
        'done', (SELECT count(*) FROM public.sr_visits vv
          WHERE vv.sr_user_id = p.id
            AND vv.visit_date BETWEEN v_from AND v_to
            AND vv.status = 'completed'),
        'done_planned', (SELECT count(*)
          FROM public.sr_visits vv
          WHERE vv.sr_user_id = p.id
            AND vv.visit_date BETWEEN v_from AND v_to
            AND vv.status = 'completed' AND vv.is_planned),
        'missed', (SELECT count(*)
          FROM generate_series(v_from,
                 least(v_to, public.sf_today() - 1),
                 interval '1 day') d(day)
          JOIN public.sr_routes ro
            ON ro.sr_user_id = p.id AND ro.active
           AND ro.weekday = extract(dow FROM d.day)::integer
          JOIN public.sr_route_stops st
            ON st.route_id = ro.id
          WHERE NOT EXISTS (SELECT 1 FROM public.sr_visits vv
            WHERE vv.sr_user_id = p.id
              AND vv.retailer_id = st.retailer_id
              AND vv.visit_date = d.day::date
              AND vv.status IN ('completed', 'in_progress'))),
        'orders_count', (SELECT count(*)
          FROM public.sales_orders o
          WHERE o.sr_user_id = p.id
            AND o.order_date BETWEEN v_from AND v_to
            AND o.status NOT IN ('cancelled', 'rejected')),
        'orders_value', (SELECT coalesce(sum(o.total), 0)
          FROM public.sales_orders o
          WHERE o.sr_user_id = p.id
            AND o.order_date BETWEEN v_from AND v_to
            AND o.status NOT IN ('cancelled', 'rejected')),
        'collections_count', (SELECT count(*)
          FROM public.retailer_collections c
          WHERE c.sr_user_id = p.id
            AND c.collected_on BETWEEN v_from AND v_to
            AND c.status = 'active'
            AND c.cheque_status <> 'bounced'),
        'collections_amount',
          (SELECT coalesce(sum(c.amount), 0)
          FROM public.retailer_collections c
          WHERE c.sr_user_id = p.id
            AND c.collected_on BETWEEN v_from AND v_to
            AND c.status = 'active'
            AND c.cheque_status <> 'bounced'),
        'new_retailers', (SELECT count(*)
          FROM public.retailers rt
          WHERE rt.created_by = p.id
            AND (rt.created_at AT TIME ZONE 'Asia/Dhaka')::date
                BETWEEN v_from AND v_to),
        'workdays', (SELECT count(*)
          FROM public.sr_workdays w
          WHERE w.sr_user_id = p.id
            AND w.work_date BETWEEN v_from AND v_to),
        'gps_consent_days', (SELECT count(*)
          FROM public.sr_workdays w
          WHERE w.sr_user_id = p.id
            AND w.work_date BETWEEN v_from AND v_to
            AND w.gps_consent),
        'avg_visit_minutes', (SELECT
          round(avg(extract(epoch FROM
            (vv.check_out_at - vv.check_in_at)) / 60))
          FROM public.sr_visits vv
          WHERE vv.sr_user_id = p.id
            AND vv.visit_date BETWEEN v_from AND v_to
            AND vv.status = 'completed'
            AND vv.check_out_at IS NOT NULL),
        'outcomes', coalesce((
          SELECT jsonb_agg(jsonb_build_object(
            'outcome', x.outcome, 'visits', x.n)
            ORDER BY x.n DESC)
            FROM (SELECT vv.outcome, count(*) AS n
                    FROM public.sr_visits vv
                   WHERE vv.sr_user_id = p.id
                     AND vv.visit_date BETWEEN v_from AND v_to
                     AND vv.status = 'completed'
                     AND vv.outcome IS NOT NULL
                   GROUP BY vv.outcome) x), '[]'::jsonb),
        'follow_ups_overdue', (SELECT count(*)
          FROM public.sr_visits vv
          WHERE vv.sr_user_id = p.id
            AND vv.status = 'completed'
            AND vv.follow_up_date < public.sf_today()
            AND NOT EXISTS (SELECT 1 FROM public.sr_visits nv
              WHERE nv.sr_user_id = p.id
                AND nv.retailer_id = vv.retailer_id
                AND nv.visit_date > vv.visit_date
                AND nv.status = 'completed')),
        'target', jsonb_build_object(
          'month', v_month,
          'visit_target', coalesce(ft.visit_target, 0),
          'visits_actual', (SELECT count(*)
            FROM public.sr_visits vv
            WHERE vv.sr_user_id = p.id
              AND vv.visit_date >= v_month
              AND vv.visit_date <= v_to
              AND vv.status = 'completed'),
          'order_target_amount',
            coalesce(ft.order_target_amount, 0),
          'orders_actual', (SELECT coalesce(sum(o.total), 0)
            FROM public.sales_orders o
            WHERE o.sr_user_id = p.id
              AND o.order_date >= v_month
              AND o.order_date <= v_to
              AND o.status NOT IN ('cancelled', 'rejected')),
          'new_retailer_target',
            coalesce(ft.new_retailer_target, 0),
          'new_retailers_actual', (SELECT count(*)
            FROM public.retailers rt
            WHERE rt.created_by = p.id
              AND (rt.created_at AT TIME ZONE 'Asia/Dhaka')::date
                  >= v_month
              AND (rt.created_at AT TIME ZONE 'Asia/Dhaka')::date
                  <= v_to),
          'collection_target', coalesce((
            SELECT ct.target_amount
              FROM public.sr_collection_targets ct
             WHERE ct.sr_user_id = p.id
               AND ct.month = v_month), 0),
          'collections_actual',
            (SELECT coalesce(sum(c.amount), 0)
            FROM public.retailer_collections c
            WHERE c.sr_user_id = p.id
              AND c.collected_on >= v_month
              AND c.collected_on <= v_to
              AND c.status = 'active'
              AND c.cheque_status <> 'bounced'))
      ) AS row_json
        FROM public.profiles p
        JOIN public.user_roles ur
          ON ur.user_id = p.id AND ur.role::text = 'sr'
        LEFT JOIN public.sr_profiles sp ON sp.user_id = p.id
        LEFT JOIN public.sr_field_targets ft
          ON ft.sr_user_id = p.id AND ft.month = v_month
       WHERE v_sr IS NULL OR p.id = v_sr
    ) rows;
  RETURN jsonb_build_object(
    'from', v_from, 'to', v_to, 'month', v_month,
    'can_manage', public.sf_can_manage(v_uid),
    'can_view_all', public.sf_can_view_all(v_uid),
    'rows', v_rows);
END $$;
REVOKE ALL ON FUNCTION public.sr_field_reports(date, date, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sr_field_reports(date, date, uuid)
  TO authenticated;

-- ------------------------------------------------- reset scopes
-- reset_admin_data_v2 body is 0117 verbatim plus the six
-- 0118 SR-field tables in every scope (operational data;
-- leaving them out would FK-block a reset once rows exist).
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
    WHEN 'operational' THEN ARRAY['sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash']
    WHEN 'master' THEN ARRAY['sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log']
    ELSE ARRAY['sr_routes','sr_route_stops','sr_workdays','sr_visits','sr_location_points','sr_field_targets', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'retailers', 'retailer_sr_assignments', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_due_obligations', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'offline_ops', 'audit_logs', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'employees', 'sr_brands', 'sr_profiles', 'products', 'suppliers', 'finance_partners', 'branches', 'nightly_reports', 'nightly_delivery_log', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'chat_conversation_members', 'chat_call_signals']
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
      auto_backup_local_enabled = false, updated_at = now();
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

-- ------------------------------------------------- offline visits
-- SR field actions queue offline (outbox kind 'sr_visit');
-- replay goes through the public RPCs above so every online
-- rule (own SR, assignment, outcome, GPS consent) is
-- re-checked at sync and a clash conflicts visibly.
-- apply_offline_op body is 0117 verbatim plus the sr_visit
-- branch and dealer-house branch fill.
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
                     'accessory_sale', 'sales_order', 'sr_visit'));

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
END $$;
REVOKE ALL ON FUNCTION public.apply_offline_op(uuid, text, jsonb, timestamptz, text, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_offline_op(uuid, text, jsonb, timestamptz, text, uuid)
  TO authenticated;

-- ------------------------------------------------- accounting info
-- Visits/routes post NOTHING to accounting (orders and
-- collections post through their existing flows exactly
-- once). acct_subledger_totals only gains information keys;
-- no existing total changes. Rename-once wrapper, idempotent.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'acct_subledger_totals_0118_inner') THEN
    ALTER FUNCTION public.acct_subledger_totals(date, date, uuid)
      RENAME TO acct_subledger_totals_0118_inner;
  END IF;
END $$;
REVOKE ALL ON FUNCTION
  public.acct_subledger_totals_0118_inner(date, date, uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.acct_subledger_totals(
  _from date, _to date, _branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v jsonb;
  v_from date := coalesce(_from, date_trunc('month',
    coalesce(_to, public.sf_today()))::date);
  v_to date := coalesce(_to, public.sf_today());
BEGIN
  v := public.acct_subledger_totals_0118_inner(_from, _to, _branch);
  RETURN v || jsonb_build_object(
    'sr_visits_completed_period', (SELECT count(*)
      FROM public.sr_visits vv
     WHERE vv.status = 'completed'
       AND vv.visit_date BETWEEN v_from AND v_to),
    'sr_workdays_period', (SELECT count(*)
      FROM public.sr_workdays w
     WHERE w.work_date BETWEEN v_from AND v_to),
    'sr_active_routes', (SELECT count(*)
      FROM public.sr_routes r WHERE r.active));
END $$;
REVOKE ALL ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acct_subledger_totals(date, date, uuid)
  TO authenticated;

-- ------------------------------------------------- backup allowlist
-- 114 tables (108 + 6 SR-field tables). FK order: routes
-- after profiles; stops after routes/retailers/assignments;
-- workdays after profiles; visits after retailers/
-- assignments/routes/stops/workdays/sales_orders/
-- retailer_collections; location points after workdays/
-- visits; field targets after profiles.
CREATE OR REPLACE FUNCTION public.backup_v2_tables()
RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['app_settings', 'branches', 'finance_partners', 'suppliers', 'profiles', 'user_roles', 'retailers', 'sr_profiles', 'sr_brands', 'retailer_sr_assignments', 'products', 'employees', 'customers', 'inventory_items', 'purchases', 'purchase_items', 'purchase_orders', 'purchase_order_items', 'purchase_order_receipts', 'purchase_order_receipt_items', 'purchase_payments', 'sales', 'sale_items', 'installment_plans', 'installments', 'finance_cases', 'finance_partner_ledger', 'stock_transfers', 'transfer_items', 'inventory_movements', 'expenses', 'transactions', 'supplier_account_entries', 'supplier_entry_allocations', 'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'retailer_write_offs', 'retailer_write_off_allocations', 'customer_collections', 'customer_collection_allocations', 'customer_due_followups', 'customer_due_obligations', 'policy_master', 'brand_bank_accounts', 'policy_claims', 'policy_accruals', 'policy_settlements', 'policy_income_recognitions', 'sr_commission_payouts', 'sr_commission_accruals', 'sr_collection_targets', 'accessory_stock', 'accessory_movements', 'stock_counts', 'stock_count_lines', 'attendance', 'employee_payroll', 'daily_cash_records', 'device_warranties', 'service_cases', 'service_case_events', 'due_reminder_preferences', 'due_reminder_consent_events', 'due_reminders', 'due_reminder_attempts', 'due_follow_ups', 'offline_ops', 'audit_logs', 'chat_conversations', 'chat_participants', 'chat_messages', 'chat_message_deliveries', 'chat_presence', 'chat_calls', 'call_recordings', 'push_subscriptions', 'nightly_reports', 'nightly_delivery_log', 'chart_of_accounts', 'capital_entries', 'fixed_assets', 'loans', 'loan_payments', 'bank_accounts', 'bank_reconciliations', 'journal_entries', 'journal_lines', 'internal_transfer_obligations', 'internal_transfer_lines', 'internal_transfer_settlements', 'internal_transfer_allocations', 'product_prices', 'price_protection_claims', 'price_protection_lines', 'device_claims', 'device_claim_events', 'sales_orders', 'sales_order_lines', 'sales_order_challans', 'sales_order_allocations', 'sales_order_events', 'sr_routes', 'sr_route_stops', 'sr_workdays', 'sr_visits', 'sr_location_points', 'sr_field_targets', 'transfers', 'employee_attendance', 'salary_payments', 'daily_cash', 'chat_conversation_members', 'chat_call_signals'] $$;

-- ------------------------------------------------------------ guard
DO $$
DECLARE v_count integer; v_def text;
BEGIN
  SELECT count(*) INTO v_count
    FROM unnest(public.backup_v2_tables()) AS t;
  IF v_count <> 114 THEN
    RAISE EXCEPTION '0118 NOT APPLIED: backup tables % <> 114',
      v_count;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('upsert_sr_route', 'delete_sr_route',
          'set_sr_route_stops', 'get_sr_routes',
          'upsert_sr_field_target', 'sr_workday_check_in',
          'sr_workday_check_out', 'record_sr_location_point',
          'capture_retailer_location',
          'sr_register_new_retailer', 'sr_visit_check_in',
          'sr_visit_check_out', 'link_sr_visit',
          'cancel_sr_visit', 'update_sr_visit',
          'delete_sr_visit', 'set_sr_visit_photo',
          'get_sr_visit', 'get_sr_field_day',
          'sr_field_reports',
          'acct_subledger_totals_0118_inner')
      GROUP BY n.nspname HAVING count(*) = 21) THEN
    RAISE EXCEPTION '0118 NOT APPLIED: missing 0118 RPCs';
  END IF;
  SELECT pg_get_constraintdef(oid) INTO v_def
    FROM pg_constraint
   WHERE conrelid = 'public.offline_ops'::regclass
     AND conname = 'offline_ops_kind_check';
  IF v_def IS NULL OR v_def NOT LIKE '%sr_visit%' THEN
    RAISE EXCEPTION '0118 NOT APPLIED: offline kind CHECK missing sr_visit';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'retailers'
        AND column_name = 'latitude') THEN
    RAISE EXCEPTION '0118 NOT APPLIED: retailers.latitude missing';
  END IF;
  IF has_function_privilege('anon',
       'public.sr_visit_check_in(uuid,uuid,uuid,boolean,numeric,numeric,numeric,uuid,timestamptz)',
       'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.sf_validate_visit_links(uuid,uuid,uuid,uuid,uuid)',
       'EXECUTE')
     OR has_table_privilege('authenticated',
       'public.sr_visits', 'INSERT')
     OR has_table_privilege('authenticated',
       'public.sr_location_points', 'INSERT') THEN
    RAISE EXCEPTION '0118 NOT APPLIED: privileges wrong';
  END IF;
  RAISE NOTICE '0118 guard: SR field 360 present, backup 114 tables';
END $$;
