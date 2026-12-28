/**
 * SR field package (0118) — pure helpers + RPC wrappers.
 *
 * Weekday route/beat plans, workday + visit check-in/out,
 * visit outcomes linked to sales orders / collections / new
 * retailers, daily activity + target-vs-actual reports.
 *
 * GPS PRIVACY (hard rule): no always-on tracking. Location is
 * captured only at workday/visit check-in and check-out, plus
 * explicit route points while checked in to a workday with
 * the SR's explicit consent for that day (Bangla notice below
 * is shown before the consent checkbox). Without consent the
 * server drops any coordinates and every visit function still
 * works. Nothing here starts a background watcher: the only
 * geolocation call is a one-shot getCurrentPosition behind a
 * button the SR taps.
 */
import { supabase } from "@/integrations/supabase/client";
import { enqueue, type OutboxOp } from "@/lib/offline";
import { resizeAvatarImage } from "@/lib/avatar";

export const SF_MANAGE_ROLES = ["super_admin", "dealer_admin", "dealer_manager"] as const;
export const SF_VIEW_ALL_ROLES = [
  "super_admin",
  "dealer_admin",
  "dealer_manager",
  "accountant",
  "auditor",
  "owner",
] as const;
export const SF_PAGE_ROLES = [...SF_VIEW_ALL_ROLES, "sr"] as const;

export function canManageSrField(roles: readonly string[]): boolean {
  return roles.some((r) => (SF_MANAGE_ROLES as readonly string[]).includes(r));
}
export function canViewSrFieldPage(roles: readonly string[]): boolean {
  return roles.some((r) => (SF_PAGE_ROLES as readonly string[]).includes(r));
}
/** Accountant / auditor / owner: read-only. Branch manager: nothing. */
export function isSrFieldReadOnly(roles: readonly string[]): boolean {
  return !canManageSrField(roles) && !roles.includes("sr");
}

/** Bangla GPS privacy notice shown before the consent checkbox. */
export const GPS_PRIVACY_NOTICE_BN =
  "লোকেশন (GPS) শুধু কাজের সময় নেওয়া হবে — কাজ শুরু/শেষ আর দোকানে চেক-ইন/চেক-আউটের সময়, " +
  "আর আপনি চাইলে রুটের মাঝে নিজে বোতাম চেপে। কাজের বাইরে বা সবসময় লোকেশন নেওয়া হবে না। " +
  "সম্মতি না দিলেও ভিজিট, অর্ডার ও কালেকশনের সব কাজ চলবে — শুধু লোকেশন জমা হবে না।";
export const GPS_PRIVACY_NOTICE_EN =
  "Location (GPS) is taken only during work — at workday start/end and shop check-in/out, " +
  "and when you tap the route-point button yourself. It is never tracked outside work or " +
  "all the time. Without consent every visit, order and collection still works — " +
  "only the location is not saved.";

/** Weekday 0 = Sunday … 6 = Saturday (matches SQL extract(dow)). */
export const WEEKDAY_LABELS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

export const VISIT_OUTCOMES = [
  "order_taken",
  "collection",
  "order_and_collection",
  "stock_check",
  "no_order",
  "shop_closed",
  "owner_absent",
  "follow_up",
  "new_retailer",
  "other",
] as const;
export type VisitOutcome = (typeof VISIT_OUTCOMES)[number];

export const OUTCOME_LABELS: Record<string, string> = {
  order_taken: "Order taken",
  collection: "Collection",
  order_and_collection: "Order + collection",
  stock_check: "Stock check",
  no_order: "No order",
  shop_closed: "Shop closed",
  owner_absent: "Owner absent",
  follow_up: "Follow-up",
  new_retailer: "New retailer",
  other: "Other",
};

export function outcomeNeedsReason(outcome: string): boolean {
  return outcome === "no_order";
}
export function outcomeNeedsFollowUp(outcome: string): boolean {
  return outcome === "follow_up";
}

/** Client-side mirror of the server outcome validation. */
export function validateVisitOutcome(input: {
  outcome: string;
  noOrderReason?: string | null;
  followUpDate?: string | null;
  visitDate?: string | null;
}): string[] {
  const errors: string[] = [];
  if (!(VISIT_OUTCOMES as readonly string[]).includes(input.outcome)) {
    errors.push("Choose a visit outcome");
  }
  if (outcomeNeedsReason(input.outcome) && !input.noOrderReason?.trim()) {
    errors.push("Give the no-order reason");
  }
  if (outcomeNeedsFollowUp(input.outcome) && !input.followUpDate) {
    errors.push("Give the follow-up date");
  }
  if (input.followUpDate && input.visitDate && input.followUpDate < input.visitDate) {
    errors.push("Follow-up date cannot be before the visit date");
  }
  return errors;
}

export type Coords = { lat: number; lng: number; accuracy: number | null };

export function isValidCoords(c: Partial<Coords> | null | undefined): c is Coords {
  return (
    !!c &&
    typeof c.lat === "number" &&
    typeof c.lng === "number" &&
    c.lat >= -90 &&
    c.lat <= 90 &&
    c.lng >= -180 &&
    c.lng <= 180
  );
}

/** Great-circle distance in metres (mirrors sf_haversine_m). */
export function haversineM(a: Coords, b: Coords): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return Math.round(6371000 * 2 * Math.asin(Math.sqrt(h)) * 100) / 100;
}

/** Plain map link for coordinates (no external map CDN in-app). */
export function mapLink(lat: number | null, lng: number | null): string | null {
  if (lat == null || lng == null) return null;
  return `https://www.google.com/maps?q=${lat},${lng}`;
}

export function targetPct(actual: number, target: number): number | null {
  if (!target || target <= 0) return null;
  return Math.round((actual / target) * 1000) / 10;
}

/**
 * One-shot GPS read behind an explicit button tap. Never a
 * watcher; rejects with a plain message when unavailable or
 * permission is denied, and callers continue without location.
 */
export function getCurrentCoords(timeoutMs = 10000): Promise<Coords> {
  return new Promise((resolve, reject) => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      reject(new Error("GPS is not available on this device"));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) =>
        resolve({
          lat: Math.round(pos.coords.latitude * 1e7) / 1e7,
          lng: Math.round(pos.coords.longitude * 1e7) / 1e7,
          accuracy: pos.coords.accuracy ?? null,
        }),
      (err) =>
        reject(
          new Error(
            err.code === err.PERMISSION_DENIED
              ? "Location permission denied — continuing without GPS"
              : "Could not get GPS location — continuing without GPS",
          ),
        ),
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 60000 },
    );
  });
}

// ------------------------------------------------------------------ types
export type RouteStop = {
  id: string;
  retailer_id: string;
  retailer_name: string | null;
  retailer_phone: string | null;
  retailer_area: string | null;
  retailer_address: string | null;
  latitude: number | null;
  longitude: number | null;
  assignment_id: string | null;
  brand: string | null;
  seq: number;
  planned_time: string | null;
  note: string | null;
};

export type SrRoute = {
  id: string;
  sr_user_id: string;
  sr_name: string | null;
  name: string;
  weekday: number;
  area: string | null;
  active: boolean;
  note: string | null;
  stops: RouteStop[];
};

export type SrVisit = {
  id: string;
  sr_user_id: string;
  sr_name: string | null;
  retailer_id: string;
  retailer_name: string | null;
  retailer_phone: string | null;
  retailer_area: string | null;
  retailer_latitude: number | null;
  retailer_longitude: number | null;
  assignment_id: string | null;
  brand: string | null;
  route_id: string | null;
  route_name: string | null;
  route_stop_id: string | null;
  workday_id: string | null;
  visit_date: string;
  status: "in_progress" | "completed" | "cancelled";
  is_planned: boolean;
  check_in_at: string;
  check_out_at: string | null;
  minutes: number | null;
  check_in_latitude: number | null;
  check_in_longitude: number | null;
  check_in_accuracy_m: number | null;
  check_out_latitude: number | null;
  check_out_longitude: number | null;
  distance_from_retailer_m: number | null;
  outcome: string | null;
  no_order_reason: string | null;
  follow_up_date: string | null;
  stock_check_note: string | null;
  note: string | null;
  sales_order_id: string | null;
  sales_order_no: string | null;
  sales_order_total: number | null;
  collection_id: string | null;
  collection_receipt_no: string | null;
  collection_amount: number | null;
  new_retailer_id: string | null;
  new_retailer_name: string | null;
  photo_path: string | null;
  cancel_reason: string | null;
  created_at: string;
};

export type PlannedStop = {
  route_id: string;
  route_name: string;
  route_stop_id: string;
  seq: number;
  planned_time: string | null;
  retailer_id: string;
  retailer_name: string | null;
  retailer_phone: string | null;
  retailer_area: string | null;
  latitude: number | null;
  longitude: number | null;
  assignment_id: string | null;
  state: "done" | "in_progress" | "missed" | "pending";
};

export type SrWorkday = {
  id: string;
  status: "checked_in" | "checked_out";
  started_at: string;
  ended_at: string | null;
  gps_consent: boolean;
  start_latitude: number | null;
  start_longitude: number | null;
  end_latitude: number | null;
  end_longitude: number | null;
  location_points: number;
};

export type SrDaySummary = {
  planned: number;
  done: number;
  done_planned: number;
  in_progress: number;
  missed: number;
  orders_count: number;
  orders_value: number;
  collections_count: number;
  collections_amount: number;
  new_retailers: number;
  follow_ups_due: number;
};

export type SrDayRow = {
  sr_user_id: string;
  sr_name: string | null;
  territory: string | null;
  workday: SrWorkday | null;
  planned: PlannedStop[];
  visits: SrVisit[];
  summary: SrDaySummary;
};

export type SrFieldDay = {
  date: string;
  weekday: number;
  can_manage: boolean;
  can_view_all: boolean;
  is_sr: boolean;
  rows: SrDayRow[];
};

export type SrTargetActual = {
  month: string;
  visit_target: number;
  visits_actual: number;
  order_target_amount: number;
  orders_actual: number;
  new_retailer_target: number;
  new_retailers_actual: number;
  collection_target: number;
  collections_actual: number;
};

export type SrReportRow = {
  sr_user_id: string;
  sr_name: string | null;
  territory: string | null;
  planned: number;
  done: number;
  done_planned: number;
  missed: number;
  orders_count: number;
  orders_value: number;
  collections_count: number;
  collections_amount: number;
  new_retailers: number;
  workdays: number;
  gps_consent_days: number;
  avg_visit_minutes: number | null;
  outcomes: { outcome: string; visits: number }[];
  follow_ups_overdue: number;
  target: SrTargetActual;
};

export type SrFieldReports = {
  from: string;
  to: string;
  month: string;
  can_manage: boolean;
  can_view_all: boolean;
  rows: SrReportRow[];
};

const money = (n: number) => `Tk ${Number(n).toLocaleString("en-IN")}`;

/** Daily activity WhatsApp/text summary for one SR row. */
export function srDayWhatsAppText(row: SrDayRow, date: string): string {
  const s = row.summary;
  return [
    `SR daily activity — ${row.sr_name ?? "SR"} (${date})`,
    `Visits: planned ${s.planned}, done ${s.done}, missed ${s.missed}`,
    `Orders: ${s.orders_count} (${money(s.orders_value)})`,
    `Collections: ${s.collections_count} (${money(s.collections_amount)})`,
    `New retailers: ${s.new_retailers}`,
    s.follow_ups_due > 0 ? `Follow-ups due today: ${s.follow_ups_due}` : null,
    `— Firoza Enterprise`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function srVisitExcelRows(visits: readonly SrVisit[]) {
  const head = [
    "Date",
    "SR",
    "Retailer",
    "Phone",
    "Area",
    "Brand",
    "Planned",
    "Status",
    "Check-in",
    "Check-out",
    "Minutes",
    "Outcome",
    "No-order reason",
    "Follow-up",
    "Order no",
    "Order value",
    "Collection receipt",
    "Collection amount",
    "New retailer",
    "Distance from shop (m)",
    "Check-in lat",
    "Check-in lng",
    "Photo",
  ];
  const body = visits.map((v) => [
    v.visit_date,
    v.sr_name ?? "",
    v.retailer_name ?? "",
    v.retailer_phone ?? "",
    v.retailer_area ?? "",
    v.brand ?? "",
    v.is_planned ? "YES" : "",
    v.status,
    v.check_in_at,
    v.check_out_at ?? "",
    v.minutes ?? "",
    v.outcome ? (OUTCOME_LABELS[v.outcome] ?? v.outcome) : "",
    v.no_order_reason ?? "",
    v.follow_up_date ?? "",
    v.sales_order_no ?? "",
    v.sales_order_total ?? "",
    v.collection_receipt_no ?? "",
    v.collection_amount ?? "",
    v.new_retailer_name ?? "",
    v.distance_from_retailer_m ?? "",
    v.check_in_latitude ?? "",
    v.check_in_longitude ?? "",
    v.photo_path ?? "",
  ]);
  return [head, ...body];
}

export function srReportExcelRows(rows: readonly SrReportRow[]) {
  const head = [
    "SR",
    "Territory",
    "Planned",
    "Done",
    "Missed",
    "Orders",
    "Order value",
    "Collections",
    "Collection amount",
    "New retailers",
    "Workdays",
    "GPS consent days",
    "Avg visit minutes",
    "Follow-ups overdue",
    "Visit target",
    "Visits actual",
    "Order target",
    "Orders actual",
    "Collection target",
    "Collections actual",
  ];
  const body = rows.map((r) => [
    r.sr_name ?? "",
    r.territory ?? "",
    r.planned,
    r.done,
    r.missed,
    r.orders_count,
    r.orders_value,
    r.collections_count,
    r.collections_amount,
    r.new_retailers,
    r.workdays,
    r.gps_consent_days,
    r.avg_visit_minutes ?? "",
    r.follow_ups_overdue,
    r.target.visit_target,
    r.target.visits_actual,
    r.target.order_target_amount,
    r.target.orders_actual,
    r.target.collection_target,
    r.target.collections_actual,
  ]);
  return [head, ...body];
}

// ------------------------------------------------------------ RPCs
const db = supabase as unknown as {
  rpc: (
    fn: string,
    args?: Record<string, unknown>,
  ) => Promise<{ data: unknown; error: { message: string } | null }>;
};

async function rpc<T>(fn: string, args?: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(error.message);
  return data as T;
}

export const getSrRoutes = (sr?: string | null, weekday?: number | null) =>
  rpc<{ can_manage: boolean; can_view_all: boolean; routes: SrRoute[] }>("get_sr_routes", {
    _sr: sr ?? null,
    _weekday: weekday ?? null,
  });

export const upsertSrRoute = (input: {
  id?: string | null;
  sr: string;
  name: string;
  weekday: number;
  area?: string | null;
  active: boolean;
  note?: string | null;
}) =>
  rpc<{ route_id: string }>("upsert_sr_route", {
    _id: input.id ?? null,
    _sr: input.sr,
    _name: input.name,
    _weekday: input.weekday,
    _area: input.area ?? null,
    _active: input.active,
    _note: input.note ?? null,
  });

export const deleteSrRoute = (route: string, reason: string) =>
  rpc<{ deleted: boolean }>("delete_sr_route", { _route: route, _reason: reason });

export type RouteStopInput = {
  retailer_id: string;
  assignment_id?: string | null;
  seq: number;
  planned_time?: string | null;
  note?: string | null;
};

export const setSrRouteStops = (route: string, stops: RouteStopInput[]) =>
  rpc<{ route_id: string; stops: number }>("set_sr_route_stops", {
    _route: route,
    _stops: stops,
  });

export const upsertSrFieldTarget = (input: {
  sr: string;
  month: string;
  visitTarget: number;
  orderTargetAmount: number;
  newRetailerTarget: number;
  note?: string | null;
}) =>
  rpc<{ target_id: string; month: string }>("upsert_sr_field_target", {
    _sr: input.sr,
    _month: input.month,
    _visit_target: input.visitTarget,
    _order_target_amount: input.orderTargetAmount,
    _new_retailer_target: input.newRetailerTarget,
    _note: input.note ?? null,
  });

export type WorkdayResult = {
  workday_id: string;
  work_date: string;
  status: string;
  started_at?: string;
  ended_at?: string | null;
  gps_consent?: boolean;
  location_saved: boolean;
  duplicate?: boolean;
};

export const srWorkdayCheckIn = (input: { gpsConsent: boolean; coords?: Coords | null }) =>
  rpc<WorkdayResult>("sr_workday_check_in", {
    _gps_consent: input.gpsConsent,
    _lat: input.coords?.lat ?? null,
    _lng: input.coords?.lng ?? null,
    _accuracy: input.coords?.accuracy ?? null,
    _client_ref: null,
    _at: null,
  });

export const srWorkdayCheckOut = (coords?: Coords | null) =>
  rpc<WorkdayResult>("sr_workday_check_out", {
    _lat: coords?.lat ?? null,
    _lng: coords?.lng ?? null,
    _accuracy: coords?.accuracy ?? null,
    _at: null,
  });

export const recordSrLocationPoint = (coords: Coords) =>
  rpc<{ point_id: string | null; workday_id: string; duplicate: boolean }>(
    "record_sr_location_point",
    {
      _lat: coords.lat,
      _lng: coords.lng,
      _accuracy: coords.accuracy,
      _captured_at: null,
      _client_ref: null,
    },
  );

export const captureRetailerLocation = (retailer: string, coords: Coords) =>
  rpc<{ retailer_id: string; latitude: number; longitude: number }>("capture_retailer_location", {
    _retailer: retailer,
    _lat: coords.lat,
    _lng: coords.lng,
    _accuracy: coords.accuracy,
  });

export const srRegisterNewRetailer = (input: {
  shopName: string;
  phone: string;
  ownerName?: string | null;
  area?: string | null;
  address?: string | null;
  brand: string;
  coords?: Coords | null;
}) =>
  rpc<{ retailer_id: string; assignment_id: string; approval_status: string; duplicate: boolean }>(
    "sr_register_new_retailer",
    {
      _shop_name: input.shopName,
      _phone: input.phone,
      _owner_name: input.ownerName ?? null,
      _area: input.area ?? null,
      _address: input.address ?? null,
      _brand: input.brand,
      _lat: input.coords?.lat ?? null,
      _lng: input.coords?.lng ?? null,
      _accuracy: input.coords?.accuracy ?? null,
      _client_ref: null,
    },
  );

export type VisitCheckInResult = {
  visit_id: string;
  status: string;
  visit_date: string;
  is_planned: boolean;
  workday_id?: string;
  gps_consent?: boolean;
  location_saved?: boolean;
  distance_from_retailer_m?: number | null;
  duplicate: boolean;
};

export const srVisitCheckIn = (input: {
  retailer: string;
  assignment?: string | null;
  routeStop?: string | null;
  gpsConsent: boolean;
  coords?: Coords | null;
}) =>
  rpc<VisitCheckInResult>("sr_visit_check_in", {
    _retailer: input.retailer,
    _assignment: input.assignment ?? null,
    _route_stop: input.routeStop ?? null,
    _gps_consent: input.gpsConsent,
    _lat: input.coords?.lat ?? null,
    _lng: input.coords?.lng ?? null,
    _accuracy: input.coords?.accuracy ?? null,
    _client_ref: null,
    _at: null,
  });

export type VisitCheckOutResult = {
  visit_id: string;
  status: string;
  outcome: string;
  minutes?: number;
  location_saved?: boolean;
  missing_order_link?: boolean;
  missing_collection_link?: boolean;
  duplicate: boolean;
};

export const srVisitCheckOut = (input: {
  visit: string;
  outcome: string;
  noOrderReason?: string | null;
  followUpDate?: string | null;
  stockCheckNote?: string | null;
  note?: string | null;
  salesOrder?: string | null;
  collection?: string | null;
  newRetailer?: string | null;
  coords?: Coords | null;
}) =>
  rpc<VisitCheckOutResult>("sr_visit_check_out", {
    _visit: input.visit,
    _outcome: input.outcome,
    _no_order_reason: input.noOrderReason ?? null,
    _follow_up_date: input.followUpDate ?? null,
    _stock_check_note: input.stockCheckNote ?? null,
    _note: input.note ?? null,
    _sales_order: input.salesOrder ?? null,
    _collection: input.collection ?? null,
    _new_retailer: input.newRetailer ?? null,
    _lat: input.coords?.lat ?? null,
    _lng: input.coords?.lng ?? null,
    _accuracy: input.coords?.accuracy ?? null,
    _at: null,
  });

export const linkSrVisit = (input: {
  visit: string;
  salesOrder?: string | null;
  collection?: string | null;
  newRetailer?: string | null;
}) =>
  rpc<{ visit_id: string }>("link_sr_visit", {
    _visit: input.visit,
    _sales_order: input.salesOrder ?? null,
    _collection: input.collection ?? null,
    _new_retailer: input.newRetailer ?? null,
  });

export const cancelSrVisit = (visit: string, reason: string) =>
  rpc<{ visit_id: string; status: string }>("cancel_sr_visit", {
    _visit: visit,
    _reason: reason,
  });

export const updateSrVisit = (input: {
  visit: string;
  outcome?: string | null;
  noOrderReason?: string | null;
  followUpDate?: string | null;
  stockCheckNote?: string | null;
  note?: string | null;
  reason: string;
}) =>
  rpc<{ visit_id: string; outcome: string | null }>("update_sr_visit", {
    _visit: input.visit,
    _outcome: input.outcome ?? null,
    _no_order_reason: input.noOrderReason ?? null,
    _follow_up_date: input.followUpDate ?? null,
    _stock_check_note: input.stockCheckNote ?? null,
    _note: input.note ?? null,
    _reason: input.reason,
  });

export const deleteSrVisit = (visit: string, reason: string) =>
  rpc<{ deleted: boolean; photo_path: string | null }>("delete_sr_visit", {
    _visit: visit,
    _reason: reason,
  });

export const setSrVisitPhoto = (visit: string, path: string | null) =>
  rpc<{ visit_id: string; photo_path: string | null; old_photo_path: string | null }>(
    "set_sr_visit_photo",
    { _visit: visit, _path: path },
  );

export const getSrVisit = (visit: string) =>
  rpc<{
    can_manage: boolean;
    is_super: boolean;
    visit: SrVisit;
    location_points: {
      id: string;
      captured_at: string;
      latitude: number;
      longitude: number;
      accuracy_m: number | null;
      source: string;
    }[];
  }>("get_sr_visit", { _visit: visit });

export const getSrFieldDay = (date?: string | null, sr?: string | null) =>
  rpc<SrFieldDay>("get_sr_field_day", { _date: date ?? null, _sr: sr ?? null });

export const getSrFieldReports = (from?: string | null, to?: string | null, sr?: string | null) =>
  rpc<SrFieldReports>("sr_field_reports", {
    _from: from ?? null,
    _to: to ?? null,
    _sr: sr ?? null,
  });

/**
 * Queue an SR field action on this device (0118 offline kind
 * 'sr_visit'). Replay re-checks every online rule through the
 * same RPCs; the op client_ref is the idempotency key, so a
 * re-sync never duplicates a check-in or new retailer. A
 * queued check-out references its queued check-in by
 * visit_client_ref. Photos are online-only (attach after sync).
 */
export async function enqueueSrFieldAction(
  payload: Record<string, unknown>,
  label: string,
  userId?: string,
): Promise<OutboxOp> {
  return enqueue("sr_visit", { at: new Date().toISOString(), ...payload }, label, userId);
}

// ------------------------------------------------------------ photo
export const SR_VISIT_PHOTOS_BUCKET = "sr-visit-photos";

/**
 * Upload an optional visit photo (private bucket, own folder,
 * 0084 pattern): resize → upload → set_sr_visit_photo. On RPC
 * failure the orphan file is removed and the error surfaces.
 */
export async function uploadSrVisitPhoto(
  visitId: string,
  srUserId: string,
  file: File,
): Promise<string> {
  const blob = await resizeAvatarImage(file);
  const id =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const path = `${srUserId}/${visitId}-${id}.jpg`;
  const { error: uploadError } = await supabase.storage
    .from(SR_VISIT_PHOTOS_BUCKET)
    .upload(path, blob, { contentType: "image/jpeg", upsert: false });
  if (uploadError) {
    throw new Error(uploadError.message || "Photo upload failed");
  }
  try {
    await setSrVisitPhoto(visitId, path);
  } catch (e) {
    await supabase.storage.from(SR_VISIT_PHOTOS_BUCKET).remove([path]);
    throw e;
  }
  return path;
}

export async function srVisitPhotoSignedUrl(path: string): Promise<string> {
  const { data, error } = await supabase.storage
    .from(SR_VISIT_PHOTOS_BUCKET)
    .createSignedUrl(path, 3600);
  if (error || !data?.signedUrl) {
    throw new Error(error?.message || "Could not load the photo");
  }
  return data.signedUrl;
}
