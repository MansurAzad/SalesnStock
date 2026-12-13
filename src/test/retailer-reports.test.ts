import { describe, expect, it } from "vitest";

import type { Retailer, RetailerSrAssignment } from "@/lib/retailers";
import type {
  RetailerCollection,
  RetailerCreditSale,
  RetailerLedgerEntry,
} from "@/lib/retailer-credit";
import {
  EMPTY_REPORT_FILTERS,
  assignmentReportRows,
  balanceListSheet,
  customReportRows,
  groupReportRows,
  parsePresets,
  reportTotals,
  retailerBalanceRows,
  sanitizeConfig,
  statementInRange,
  whatsappSummaryText,
  type RetailerReportFilters,
} from "@/lib/retailer-reports";

const TODAY = "2026-12-13";

const retailer = (patch: Partial<Retailer> & { id: string }): Retailer => ({
  shop_name: `Shop ${patch.id}`,
  owner_name: "Owner",
  phone: "01700000000",
  email: null,
  address: null,
  area: "Konabari",
  trade_licence: null,
  nid: null,
  credit_limit: 100000,
  discount_pct: 0,
  payment_days: 7,
  status: "active",
  approval_status: "approved",
  approved_by: null,
  approved_at: null,
  rejection_reason: null,
  notes: null,
  created_by: null,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
  ...patch,
});

const assignment = (
  patch: Partial<RetailerSrAssignment> & { id: string },
): RetailerSrAssignment => ({
  retailer_id: "r1",
  sr_user_id: "sr-a",
  brand: "TECNO",
  opening_due: 0,
  active: true,
  assigned_by: null,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
  ...patch,
});

const entry = (
  patch: Partial<RetailerLedgerEntry> & { id: string; assignment_id: string },
): RetailerLedgerEntry => ({
  retailer_id: "r1",
  sr_user_id: "sr-a",
  entry_type: "sale",
  debit: 0,
  credit: 0,
  balance_after: null,
  sale_id: null,
  collection_id: null,
  entry_date: "2026-12-05",
  note: null,
  created_at: "2026-12-05T00:00:00Z",
  ...patch,
});

const sale = (patch: Partial<RetailerCreditSale> & { id: string }): RetailerCreditSale => ({
  invoice_no: `INV-${patch.id}`,
  branch_id: "dealer-house",
  retailer_id: "r1",
  assignment_id: "a1",
  sr_user_id: "sr-a",
  sale_type: "retailer_credit",
  subtotal: 10000,
  discount: 0,
  total: 10000,
  paid: 0,
  payment_method: "cash",
  status: "active",
  due_date: "2026-12-10",
  created_at: "2026-12-03T00:00:00Z",
  returned_at: null,
  ...patch,
});

const retailers = [
  retailer({ id: "r1", shop_name: "Alpha Mobile", area: "Konabari" }),
  retailer({ id: "r2", shop_name: "Beta Telecom", area: "Mouchak" }),
];
// r1 has two SRs/brands (strictly separate accounts), r2 one.
const assignments = [
  assignment({
    id: "a1",
    retailer_id: "r1",
    sr_user_id: "sr-a",
    brand: "TECNO",
    opening_due: 5000,
  }),
  assignment({ id: "a2", retailer_id: "r1", sr_user_id: "sr-b", brand: "itel", opening_due: 2000 }),
  assignment({ id: "a3", retailer_id: "r2", sr_user_id: "sr-a", brand: "TECNO" }),
];
const ledger: RetailerLedgerEntry[] = [
  entry({
    id: "e1",
    assignment_id: "a1",
    entry_type: "opening",
    debit: 5000,
    entry_date: "2026-12-01",
  }),
  entry({
    id: "e2",
    assignment_id: "a1",
    entry_type: "sale",
    debit: 10000,
    entry_date: "2026-12-03",
  }),
  entry({
    id: "e3",
    assignment_id: "a1",
    entry_type: "collection",
    credit: 4000,
    entry_date: "2026-12-08",
  }),
  entry({
    id: "e4",
    assignment_id: "a2",
    retailer_id: "r1",
    sr_user_id: "sr-b",
    entry_type: "opening",
    debit: 2000,
    entry_date: "2026-12-01",
  }),
  entry({
    id: "e5",
    assignment_id: "a2",
    retailer_id: "r1",
    sr_user_id: "sr-b",
    entry_type: "collection",
    credit: 3000,
    entry_date: "2026-12-09",
  }),
  entry({
    id: "e6",
    assignment_id: "a3",
    retailer_id: "r2",
    entry_type: "sale",
    debit: 7000,
    entry_date: "2026-12-04",
  }),
  entry({
    id: "e7",
    assignment_id: "a3",
    retailer_id: "r2",
    entry_type: "return",
    credit: 1000,
    entry_date: "2026-12-06",
  }),
];
const sales = [sale({ id: "s1" })]; // a1, due 2026-12-10, unpaid 10000 → overdue
const collections: RetailerCollection[] = [];

const build = (filters: Partial<RetailerReportFilters> = {}, visible = assignments) =>
  assignmentReportRows({
    retailers,
    assignments: visible,
    ledger,
    sales,
    collections,
    allocations: [],
    filters: { ...EMPTY_REPORT_FILTERS, ...filters },
    today: TODAY,
  });

describe("retailer closing balance list", () => {
  it("one row per retailer, assignments summed, money identity holds", () => {
    const rows = retailerBalanceRows(build());
    expect(rows.map((r) => r.shop_name)).toEqual(["Alpha Mobile", "Beta Telecom"]);
    const alpha = rows[0]!;
    expect(alpha.opening).toBe(7000);
    expect(alpha.sales).toBe(10000);
    expect(alpha.collections).toBe(7000);
    expect(alpha.closing).toBe(10000); // 7000 + 10000 − 7000
    expect(alpha.overdue).toBe(10000);
    expect(alpha.last_transaction).toBe("2026-12-09");
    expect(alpha.assignments).toHaveLength(2);
    const beta = rows[1]!;
    expect(beta.closing).toBe(6000); // sale 7000 − return 1000 (other)
    expect(beta.other).toBe(-1000);
    for (const row of rows)
      expect(row.opening + row.sales - row.collections + row.other).toBeCloseTo(row.closing, 2);
  });

  it("SR isolation: only own assignments are totalled", () => {
    // SR-B sees only a2 (RLS/visibleAssignments upstream) → advance −1000.
    const rows = retailerBalanceRows(
      build(
        {},
        assignments.filter((a) => a.sr_user_id === "sr-b"),
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.closing).toBe(-1000);
    expect(rows[0]!.overdue).toBe(0);
    // SR-A never sees SR-B's brand account for the same retailer.
    const aRows = retailerBalanceRows(
      build(
        {},
        assignments.filter((a) => a.sr_user_id === "sr-a"),
      ),
    );
    expect(aRows.find((r) => r.retailer_id === "r1")!.closing).toBe(11000);
  });

  it("date range: opening is balance before period, closing at period end", () => {
    const rows = build({ from: "2026-12-05", to: "2026-12-08" });
    const a1 = rows.find((r) => r.assignment_id === "a1")!;
    expect(a1.opening).toBe(15000); // opening 5000 + sale 10000 before 05th
    expect(a1.sales).toBe(0);
    expect(a1.collections).toBe(4000);
    expect(a1.closing).toBe(11000);
  });

  it("filters: SR, brand, area, due status, search", () => {
    expect(build({ srUserId: "sr-b" }).map((r) => r.assignment_id)).toEqual(["a2"]);
    expect(build({ brand: "itel" }).map((r) => r.assignment_id)).toEqual(["a2"]);
    expect(build({ area: "Mouchak" }).map((r) => r.assignment_id)).toEqual(["a3"]);
    expect(build({ dueStatus: "advance" }).map((r) => r.assignment_id)).toEqual(["a2"]);
    expect(build({ dueStatus: "overdue" }).map((r) => r.assignment_id)).toEqual(["a1"]);
    expect(
      build({ dueStatus: "due" })
        .map((r) => r.assignment_id)
        .sort(),
    ).toEqual(["a1", "a3"]);
    expect(build({ search: "beta" }).map((r) => r.assignment_id)).toEqual(["a3"]);
  });
});

describe("group subtotals and custom report", () => {
  it("groups by SR / brand / area with totals matching the list", () => {
    const rows = build();
    const bySr = groupReportRows(rows, "sr", (id) => id.toUpperCase());
    expect(bySr.find((g) => g.key === "sr-a")!.closing).toBe(17000);
    expect(bySr.find((g) => g.key === "sr-b")!.closing).toBe(-1000);
    expect(bySr.reduce((s, g) => s + g.closing, 0)).toBe(reportTotals(rows).closing);
    expect(groupReportRows(rows, "brand", (id) => id).find((g) => g.key === "TECNO")!.closing).toBe(
      17000,
    );
    expect(
      groupReportRows(rows, "area", (id) => id).find((g) => g.key === "Konabari")!.retailers,
    ).toBe(1);
    expect(groupReportRows(rows, "none", (id) => id)[0]!.closing).toBe(16000);
  });

  it("custom rows group, sort and expose chosen columns", () => {
    const rows = customReportRows(
      build(),
      { groupBy: "sr", sortBy: "closing", sortDir: "asc" },
      (id) => id,
    );
    expect(rows.map((r) => r.sr)).toEqual(["sr-b", "sr-a"]);
    const ungrouped = customReportRows(
      build(),
      { groupBy: "none", sortBy: "shop_name", sortDir: "asc" },
      (id) => id,
    );
    expect(ungrouped).toHaveLength(3);
    expect(ungrouped[0]!.brand).toBeDefined();
  });

  it("presets parse/sanitize safely", () => {
    expect(parsePresets(null)).toEqual([]);
    expect(parsePresets("not json")).toEqual([]);
    const config = sanitizeConfig({
      columns: ["closing", "bogus" as never],
      groupBy: "sr",
      sortBy: "bogus" as never,
      sortDir: "asc",
      filters: EMPTY_REPORT_FILTERS,
    });
    expect(config.columns).toEqual(["closing"]);
    expect(config.sortBy).toBe("closing");
  });
});

describe("statement range and export", () => {
  it("statement opening/running/closing inside a range", () => {
    const ranged = statementInRange(ledger, "a1", "2026-12-05", "2026-12-31");
    expect(ranged.openingBalance).toBe(15000);
    expect(ranged.rows).toHaveLength(1);
    expect(ranged.closingBalance).toBe(11000);
    const all = statementInRange(ledger, "a1", "", "");
    expect(all.rows).toHaveLength(3);
    expect(all.closingBalance).toBe(11000);
  });

  it("excel sheet + whatsapp summary carry the totals", () => {
    const rows = retailerBalanceRows(build());
    const sheet = balanceListSheet(rows);
    expect(sheet.rows[0]).toContain("Closing balance");
    expect(sheet.rows.at(-1)).toContain(16000);
    const text = whatsappSummaryText({
      title: "Balances",
      totals: reportTotals(build()),
      topDue: rows,
      taka: (n) => `Tk${n}`,
    });
    expect(text).toContain("Alpha Mobile: Tk10000");
    expect(text).toContain("Overdue: Tk10000");
  });
});
