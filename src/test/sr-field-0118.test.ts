import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  GPS_PRIVACY_NOTICE_BN,
  canManageSrField,
  canViewSrFieldPage,
  haversineM,
  isSrFieldReadOnly,
  isValidCoords,
  mapLink,
  srDayWhatsAppText,
  srReportExcelRows,
  srVisitExcelRows,
  targetPct,
  validateVisitOutcome,
  type SrDayRow,
  type SrReportRow,
  type SrVisit,
} from "@/lib/sr-field";
import { canAccessMenu, menuKeyForPath } from "@/lib/erp";
import { BACKUP_SCHEMA_VERSION, BACKUP_TABLES, BACKUP_TABLE_SINCE } from "@/lib/admin-backup";
import mig from "../../drizzle/migrations/0118_sr_field_360.sql?raw";
import journal from "../../drizzle/migrations/meta/_journal.json";
import accountsRaw from "../routes/_authenticated/accounts.tsx?raw";
import pageRaw from "../routes/_authenticated/sr-field.tsx?raw";
import libRaw from "../lib/sr-field.ts?raw";
import offlineRaw from "../lib/offline.ts?raw";

const visit = (over: Partial<SrVisit> = {}): SrVisit => ({
  id: "v1",
  sr_user_id: "sr1",
  sr_name: "Rakib",
  retailer_id: "r1",
  retailer_name: "Afifa Telecom",
  retailer_phone: "01700000000",
  retailer_area: "Konabari",
  retailer_latitude: 23.9,
  retailer_longitude: 90.4,
  assignment_id: "a1",
  brand: "TECNO",
  route_id: "rt1",
  route_name: "Konabari beat",
  route_stop_id: "s1",
  workday_id: "w1",
  visit_date: "2026-12-28",
  status: "completed",
  is_planned: true,
  check_in_at: "2026-12-28T04:00:00Z",
  check_out_at: "2026-12-28T04:20:00Z",
  minutes: 20,
  check_in_latitude: 23.9001,
  check_in_longitude: 90.4001,
  check_in_accuracy_m: 8,
  check_out_latitude: 23.9001,
  check_out_longitude: 90.4001,
  distance_from_retailer_m: 15.7,
  outcome: "order_taken",
  no_order_reason: null,
  follow_up_date: null,
  stock_check_note: null,
  note: null,
  sales_order_id: "o1",
  sales_order_no: "SO-261228-abcd1234",
  sales_order_total: 22000,
  collection_id: null,
  collection_receipt_no: null,
  collection_amount: null,
  new_retailer_id: null,
  new_retailer_name: null,
  photo_path: "sr1/v1-photo.jpg",
  cancel_reason: null,
  created_at: "2026-12-28T04:00:00Z",
  ...over,
});

const dayRow = (): SrDayRow => ({
  sr_user_id: "sr1",
  sr_name: "Rakib",
  territory: "Konabari",
  workday: null,
  planned: [],
  visits: [visit()],
  summary: {
    planned: 5,
    done: 4,
    done_planned: 4,
    in_progress: 0,
    missed: 1,
    orders_count: 2,
    orders_value: 44000,
    collections_count: 1,
    collections_amount: 10000,
    new_retailers: 1,
    follow_ups_due: 0,
  },
});

describe("SR field roles and menu", () => {
  it("manage = super/dealer admin/dealer manager; SR own; branch manager nothing", () => {
    expect(canManageSrField(["dealer_manager"])).toBe(true);
    expect(canManageSrField(["dealer_admin"])).toBe(true);
    expect(canManageSrField(["sr"])).toBe(false);
    expect(canViewSrFieldPage(["sr"])).toBe(true);
    expect(canViewSrFieldPage(["branch_manager"])).toBe(false);
    expect(canViewSrFieldPage(["sales"])).toBe(false);
    expect(isSrFieldReadOnly(["accountant"])).toBe(true);
    expect(isSrFieldReadOnly(["owner"])).toBe(true);
    expect(isSrFieldReadOnly(["sr"])).toBe(false);
  });

  it("menu access follows the same bound, never extra_menus", () => {
    const user = (roles: string[]) => ({ roles, canWriteHq: false, menuGrants: [] });
    expect(canAccessMenu("sr-field", user(["sr"]))).toBe(true);
    expect(canAccessMenu("sr-field", user(["dealer_manager"]))).toBe(true);
    expect(canAccessMenu("sr-field", user(["accountant"]))).toBe(true);
    expect(canAccessMenu("sr-field", user(["branch_manager"]))).toBe(false);
    expect(canAccessMenu("sr-field", user(["sales"]))).toBe(false);
    expect(menuKeyForPath("/sr-field")).toBe("sr-field");
  });
});

describe("SR field helpers", () => {
  it("outcome validation mirrors the server", () => {
    expect(validateVisitOutcome({ outcome: "order_taken" })).toEqual([]);
    expect(validateVisitOutcome({ outcome: "no_order" })).toContain("Give the no-order reason");
    expect(validateVisitOutcome({ outcome: "no_order", noOrderReason: "Stock full" })).toEqual([]);
    expect(validateVisitOutcome({ outcome: "follow_up" })).toContain("Give the follow-up date");
    expect(
      validateVisitOutcome({
        outcome: "follow_up",
        followUpDate: "2026-12-27",
        visitDate: "2026-12-28",
      }),
    ).toContain("Follow-up date cannot be before the visit date");
    expect(validateVisitOutcome({ outcome: "bogus" })).toContain("Choose a visit outcome");
  });

  it("coords, haversine, map link and target pct", () => {
    expect(isValidCoords({ lat: 23.9, lng: 90.4, accuracy: 5 })).toBe(true);
    expect(isValidCoords({ lat: 91, lng: 90.4 })).toBe(false);
    expect(isValidCoords(null)).toBe(false);
    const d = haversineM(
      { lat: 23.9, lng: 90.4, accuracy: null },
      { lat: 23.9001, lng: 90.4001, accuracy: null },
    );
    expect(d).toBeGreaterThan(10);
    expect(d).toBeLessThan(25);
    expect(mapLink(23.9, 90.4)).toContain("23.9,90.4");
    expect(mapLink(null, 90.4)).toBeNull();
    expect(targetPct(30, 40)).toBe(75);
    expect(targetPct(30, 0)).toBeNull();
  });

  it("Bangla privacy notice states work-only, consent, no always-on", () => {
    expect(GPS_PRIVACY_NOTICE_BN).toContain("শুধু কাজের সময়");
    expect(GPS_PRIVACY_NOTICE_BN).toContain("সবসময় লোকেশন নেওয়া হবে না");
    expect(GPS_PRIVACY_NOTICE_BN).toContain("সম্মতি না দিলেও");
    // No background watcher anywhere in lib or page.
    expect(libRaw).not.toContain("watchPosition");
    expect(pageRaw).not.toContain("watchPosition");
    expect(libRaw).toContain("getCurrentPosition");
  });

  it("WhatsApp daily text and Excel rows carry the facts", () => {
    const wa = srDayWhatsAppText(dayRow(), "2026-12-28");
    expect(wa).toContain("planned 5, done 4, missed 1");
    expect(wa).toContain("Orders: 2");
    const excel = srVisitExcelRows([visit()]);
    expect(excel[0]).toContain("Outcome");
    expect(excel[1]).toContain("Afifa Telecom");
    expect(excel[1]).toContain("SO-261228-abcd1234");
    const report = srReportExcelRows([
      {
        sr_user_id: "sr1",
        sr_name: "Rakib",
        territory: "Konabari",
        planned: 20,
        done: 18,
        done_planned: 17,
        missed: 2,
        orders_count: 10,
        orders_value: 220000,
        collections_count: 8,
        collections_amount: 150000,
        new_retailers: 2,
        workdays: 6,
        gps_consent_days: 6,
        avg_visit_minutes: 18,
        outcomes: [{ outcome: "order_taken", visits: 10 }],
        follow_ups_overdue: 1,
        target: {
          month: "2026-12-01",
          visit_target: 100,
          visits_actual: 80,
          order_target_amount: 1000000,
          orders_actual: 700000,
          new_retailer_target: 5,
          new_retailers_actual: 3,
          collection_target: 800000,
          collections_actual: 600000,
        },
      } satisfies SrReportRow,
    ]);
    expect(report[0]).toContain("Visit target");
    expect(report[1]).toContain("Rakib");
    expect(report[1]).toContain(100);
  });
});

describe("migration 0118 contract", () => {
  it("creates the six tables, retailer location and one-open-visit guard", () => {
    for (const t of [
      "sr_routes",
      "sr_route_stops",
      "sr_workdays",
      "sr_visits",
      "sr_location_points",
      "sr_field_targets",
    ]) {
      expect(mig).toContain(`CREATE TABLE IF NOT EXISTS public.${t}`);
    }
    expect(mig).toContain("ADD COLUMN IF NOT EXISTS latitude");
    expect(mig).toContain("uq_sr_visits_one_open");
    expect(mig).toContain("UNIQUE (route_id, seq)");
    expect(mig).toContain("UNIQUE (sr_user_id, work_date)");
  });

  it("GPS is consent-gated: no consent, no stored location", () => {
    expect(mig).toContain("gps_consent");
    expect(mig).toContain("gps-notice-v1");
    expect(mig).toContain("v_save := v_coords AND w.gps_consent");
    expect(mig).toContain("GPS consent for this workday is required before recording location");
    expect(mig).toContain("location is not recorded after work");
    expect(mig).toContain("NO always-on tracking");
  });

  it("visit outcomes, links and SR isolation are server-enforced", () => {
    for (const outcome of [
      "order_taken",
      "collection",
      "stock_check",
      "no_order",
      "shop_closed",
      "owner_absent",
      "follow_up",
      "new_retailer",
    ]) {
      expect(mig).toContain(`'${outcome}'`);
    }
    expect(mig).toContain("sf_validate_visit_links");
    expect(mig).toContain("Retailer is not assigned to you");
    expect(mig).toContain("branch_manager and sales are deliberately absent");
    expect(mig).toContain("sr_register_new_retailer");
    expect(mig).toContain("'pending', 'pending'");
  });

  it("offline kind replays through the public RPCs idempotently", () => {
    expect(mig).toContain("'sr_visit'");
    expect(mig).toContain("offline_ops_kind_check");
    expect(mig).toContain("visit_client_ref");
    expect(offlineRaw).toContain('"sr_visit"');
    expect(pageRaw).toContain("enqueueSrFieldAction");
  });

  it("photo bucket is private with own-folder insert", () => {
    expect(mig).toContain("'sr-visit-photos'");
    expect(mig).toContain("sr visit photos insert own");
    expect(mig).toContain("sf_can_view_all((SELECT auth.uid()))");
    expect(libRaw).toContain("uploadSrVisitPhoto");
  });

  it("accounting only gains information keys; backup is now 118 tables / schema 119 (0119)", () => {
    expect(mig).toContain("acct_subledger_totals_0118_inner");
    expect(mig).toContain("sr_visits_completed_period");
    expect(mig).toContain("backup tables % <> 114");
    expect(BACKUP_SCHEMA_VERSION).toBe(120);
    expect(BACKUP_TABLES).toHaveLength(118);
    for (const t of [
      "sr_routes",
      "sr_route_stops",
      "sr_workdays",
      "sr_visits",
      "sr_location_points",
      "sr_field_targets",
    ]) {
      expect(BACKUP_TABLES).toContain(t);
      expect(BACKUP_TABLE_SINCE[t]).toBe(118);
      expect(mig).toContain(`'${t}'`);
    }
    expect(BACKUP_TABLES.indexOf("sr_visits")).toBeGreaterThan(
      BACKUP_TABLES.indexOf("sales_orders"),
    );
    expect(BACKUP_TABLES.indexOf("sr_location_points")).toBeGreaterThan(
      BACKUP_TABLES.indexOf("sr_visits"),
    );
    // No second money leg: visits never write ledger/stock.
    expect(mig).not.toContain("INSERT INTO public.retailer_ledger");
    expect(mig).not.toContain("INSERT INTO public.policy_accruals");
    expect(mig).not.toContain("UPDATE public.inventory_items SET status");
  });

  it("journal registers 0118 after 0117 and Accounts page is byte-identical", () => {
    const entries = (journal as { entries: { idx: number; tag: string }[] }).entries;
    const at = entries.findIndex((e) => e.idx === 118);
    expect(entries[at]).toMatchObject({ idx: 118, tag: "0118_sr_field_360" });
    expect(entries[at - 1]).toMatchObject({ idx: 117, tag: "0117_sales_order_360" });
    const sha = createHash("sha256").update(accountsRaw).digest("hex");
    expect(sha.startsWith("ba7e95d4")).toBe(true);
  });
});
