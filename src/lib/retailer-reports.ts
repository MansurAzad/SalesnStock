import type { Retailer, RetailerSrAssignment } from "@/lib/retailers";
import {
  dueReminders,
  num,
  type RetailerCollection,
  type RetailerCollectionAllocation,
  type RetailerCreditSale,
  type RetailerLedgerEntry,
  type RetailerWriteOffAllocation,
  type StatementRow,
} from "@/lib/retailer-credit";
import type { XlsxSheet } from "@/lib/xlsx";

// Retailer reports package: closing-balance list (one row per retailer),
// group subtotals, filters, statement date range and a custom report
// builder. Pure functions over the rows the viewer already received —
// RLS + visibleAssignments upstream scope an SR to their own
// assignments, so every total here is built only from visible rows and
// SR isolation is preserved by construction.
//
// Money identity per assignment (and therefore per retailer/group):
//   opening + sales − collections + other = closing
// where opening is the ledger balance before the period (the opening
// due when no From date is set), sales/collections are the period's
// 'sale' debits / 'collection' credits, and other is the net of every
// remaining period entry (returns, adjustments, write-offs).

const round2 = (n: number) => Math.round(n * 100) / 100;

export type DueStatusFilter = "all" | "due" | "overdue" | "advance" | "zero";

export type RetailerReportFilters = {
  /** YYYY-MM-DD, inclusive; empty = from the beginning. */
  from: string;
  /** YYYY-MM-DD, inclusive; empty = up to today/all entries. */
  to: string;
  srUserId: string; // "" = all
  brand: string; // "" = all
  area: string; // "" = all
  assignmentId: string; // "" = all
  dueStatus: DueStatusFilter;
  search: string;
};

export const EMPTY_REPORT_FILTERS: RetailerReportFilters = {
  from: "",
  to: "",
  srUserId: "",
  brand: "",
  area: "",
  assignmentId: "",
  dueStatus: "all",
  search: "",
};

export type AssignmentReportRow = {
  assignment_id: string;
  retailer_id: string;
  shop_name: string;
  owner_name: string;
  area: string;
  phone: string;
  sr_user_id: string;
  brand: string;
  opening: number;
  sales: number;
  collections: number;
  other: number;
  closing: number;
  overdue: number;
  last_transaction: string | null;
  /** Inactive assignments stay visible (due may remain) but flagged. */
  active: boolean;
};

export type RetailerBalanceRow = {
  retailer_id: string;
  shop_name: string;
  owner_name: string;
  area: string;
  phone: string;
  assignments: AssignmentReportRow[];
  opening: number;
  sales: number;
  collections: number;
  other: number;
  closing: number;
  overdue: number;
  last_transaction: string | null;
};

export type ReportTotals = {
  opening: number;
  sales: number;
  collections: number;
  other: number;
  closing: number;
  overdue: number;
  retailers: number;
  assignments: number;
};

const entryDay = (e: RetailerLedgerEntry) => (e.entry_date ?? e.created_at ?? "").slice(0, 10);

function matchesDueStatus(closing: number, overdue: number, status: DueStatusFilter): boolean {
  switch (status) {
    case "due":
      return closing > 0.005;
    case "overdue":
      return overdue > 0.005;
    case "advance":
      return closing < -0.005;
    case "zero":
      return Math.abs(closing) <= 0.005;
    default:
      return true;
  }
}

/**
 * One row per visible assignment with the period money columns.
 * Filters narrow assignments first (SR/brand/area/assignment/search),
 * then the due-status filter applies to the computed row.
 */
export function assignmentReportRows(input: {
  retailers: readonly Retailer[];
  assignments: readonly RetailerSrAssignment[];
  ledger: readonly RetailerLedgerEntry[];
  sales: readonly RetailerCreditSale[];
  collections: readonly RetailerCollection[];
  allocations: readonly RetailerCollectionAllocation[];
  writeOffAllocations?: readonly RetailerWriteOffAllocation[];
  filters: RetailerReportFilters;
  today: string;
}): AssignmentReportRow[] {
  const { filters } = input;
  const retailerById = new Map(input.retailers.map((r) => [r.id, r]));
  const search = filters.search.trim().toLowerCase();

  // Overdue AS OF period end: later sales/collections must not change
  // a past period's overdue figure.
  const asOf = filters.to || input.today;
  const collectionsAsOf = input.collections.filter(
    (c) => (c.collected_on ?? "").slice(0, 10) <= asOf,
  );
  const collectionIdsAsOf = new Set(collectionsAsOf.map((c) => c.id));
  const overdueByAssignment = new Map<string, number>();
  for (const reminder of dueReminders(
    input.sales.filter((sale) => (sale.created_at ?? "").slice(0, 10) <= asOf),
    input.allocations.filter((a) => collectionIdsAsOf.has(a.collection_id)),
    asOf,
    collectionsAsOf,
    input.writeOffAllocations ?? [],
  )) {
    const id = reminder.sale.assignment_id;
    overdueByAssignment.set(id, round2((overdueByAssignment.get(id) ?? 0) + reminder.balance));
  }

  const ledgerByAssignment = new Map<string, RetailerLedgerEntry[]>();
  for (const entry of input.ledger) {
    const list = ledgerByAssignment.get(entry.assignment_id) ?? [];
    list.push(entry);
    ledgerByAssignment.set(entry.assignment_id, list);
  }

  const rows: AssignmentReportRow[] = [];
  for (const assignment of input.assignments) {
    const retailer = retailerById.get(assignment.retailer_id);
    if (!retailer) continue;
    if (filters.assignmentId && assignment.id !== filters.assignmentId) continue;
    if (filters.srUserId && assignment.sr_user_id !== filters.srUserId) continue;
    if (filters.brand && assignment.brand !== filters.brand) continue;
    if (filters.area && (retailer.area ?? "") !== filters.area) continue;
    if (
      search &&
      ![retailer.shop_name, retailer.owner_name ?? "", retailer.phone ?? "", retailer.area ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(search)
    )
      continue;

    let opening = 0;
    let sales = 0;
    let collections = 0;
    let other = 0;
    let last: string | null = null;
    for (const entry of ledgerByAssignment.get(assignment.id) ?? []) {
      const day = entryDay(entry);
      if (filters.to && day > filters.to) continue;
      if (!last || day > last) last = day;
      const net = num(entry.debit) - num(entry.credit);
      if (entry.entry_type === "opening") {
        // Opening due is opening even when dated inside the period.
        opening += net;
      } else if (filters.from && day < filters.from) {
        opening += net;
      } else if (entry.entry_type === "sale") {
        sales += num(entry.debit) - num(entry.credit);
      } else if (entry.entry_type === "collection") {
        collections += num(entry.credit) - num(entry.debit);
      } else {
        other += net;
      }
    }
    const closing = round2(opening + sales - collections + other);
    const overdue = overdueByAssignment.get(assignment.id) ?? 0;
    if (!matchesDueStatus(closing, overdue, filters.dueStatus)) continue;
    rows.push({
      assignment_id: assignment.id,
      retailer_id: retailer.id,
      shop_name: retailer.shop_name,
      owner_name: retailer.owner_name ?? "",
      area: retailer.area ?? "",
      phone: retailer.phone ?? "",
      sr_user_id: assignment.sr_user_id,
      brand: assignment.brand,
      opening: round2(opening),
      sales: round2(sales),
      collections: round2(collections),
      other: round2(other),
      closing,
      overdue,
      last_transaction: last,
      active: assignment.active !== false,
    });
  }
  return rows.sort((a, b) => b.closing - a.closing || a.shop_name.localeCompare(b.shop_name));
}

/** Roll assignment rows up to one row per retailer (visible rows only). */
export function retailerBalanceRows(rows: readonly AssignmentReportRow[]): RetailerBalanceRow[] {
  const byRetailer = new Map<string, RetailerBalanceRow>();
  for (const row of rows) {
    let retailer = byRetailer.get(row.retailer_id);
    if (!retailer) {
      retailer = {
        retailer_id: row.retailer_id,
        shop_name: row.shop_name,
        owner_name: row.owner_name,
        area: row.area,
        phone: row.phone,
        assignments: [],
        opening: 0,
        sales: 0,
        collections: 0,
        other: 0,
        closing: 0,
        overdue: 0,
        last_transaction: null,
      };
      byRetailer.set(row.retailer_id, retailer);
    }
    retailer.assignments.push(row);
    retailer.opening = round2(retailer.opening + row.opening);
    retailer.sales = round2(retailer.sales + row.sales);
    retailer.collections = round2(retailer.collections + row.collections);
    retailer.other = round2(retailer.other + row.other);
    retailer.closing = round2(retailer.closing + row.closing);
    retailer.overdue = round2(retailer.overdue + row.overdue);
    if (
      row.last_transaction &&
      (!retailer.last_transaction || row.last_transaction > retailer.last_transaction)
    )
      retailer.last_transaction = row.last_transaction;
  }
  return [...byRetailer.values()].sort(
    (a, b) => b.closing - a.closing || a.shop_name.localeCompare(b.shop_name),
  );
}

export function reportTotals(rows: readonly AssignmentReportRow[]): ReportTotals {
  const sum = (pick: (r: AssignmentReportRow) => number) =>
    round2(rows.reduce((total, r) => total + pick(r), 0));
  return {
    opening: sum((r) => r.opening),
    sales: sum((r) => r.sales),
    collections: sum((r) => r.collections),
    other: sum((r) => r.other),
    closing: sum((r) => r.closing),
    overdue: sum((r) => r.overdue),
    retailers: new Set(rows.map((r) => r.retailer_id)).size,
    assignments: rows.length,
  };
}

// ---------------------------------------------------------------------------
// Group subtotals + custom report
// ---------------------------------------------------------------------------

export type ReportGroupBy = "retailer" | "sr" | "brand" | "area" | "none";

export type GroupReportRow = {
  key: string;
  label: string;
  retailers: number;
  assignments: number;
  opening: number;
  sales: number;
  collections: number;
  other: number;
  closing: number;
  overdue: number;
  last_transaction: string | null;
};

export function groupReportRows(
  rows: readonly AssignmentReportRow[],
  groupBy: ReportGroupBy,
  srName: (userId: string) => string,
): GroupReportRow[] {
  if (groupBy === "none") {
    const totals = reportTotals(rows);
    return rows.length
      ? [
          {
            key: "all",
            label: "All retailers",
            retailers: totals.retailers,
            assignments: totals.assignments,
            opening: totals.opening,
            sales: totals.sales,
            collections: totals.collections,
            other: totals.other,
            closing: totals.closing,
            overdue: totals.overdue,
            last_transaction:
              rows
                .map((r) => r.last_transaction)
                .filter(Boolean)
                .sort()
                .at(-1) ?? null,
          },
        ]
      : [];
  }
  const keyOf = (row: AssignmentReportRow): { key: string; label: string } => {
    switch (groupBy) {
      case "sr":
        return { key: row.sr_user_id, label: srName(row.sr_user_id) };
      case "brand":
        return { key: row.brand, label: row.brand };
      case "area":
        return { key: row.area || "—", label: row.area || "—" };
      default:
        return { key: row.retailer_id, label: row.shop_name };
    }
  };
  const groups = new Map<string, GroupReportRow & { retailerIds: Set<string> }>();
  for (const row of rows) {
    const { key, label } = keyOf(row);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        label,
        retailers: 0,
        assignments: 0,
        opening: 0,
        sales: 0,
        collections: 0,
        other: 0,
        closing: 0,
        overdue: 0,
        last_transaction: null,
        retailerIds: new Set(),
      };
      groups.set(key, group);
    }
    group.retailerIds.add(row.retailer_id);
    group.assignments += 1;
    group.opening = round2(group.opening + row.opening);
    group.sales = round2(group.sales + row.sales);
    group.collections = round2(group.collections + row.collections);
    group.other = round2(group.other + row.other);
    group.closing = round2(group.closing + row.closing);
    group.overdue = round2(group.overdue + row.overdue);
    if (
      row.last_transaction &&
      (!group.last_transaction || row.last_transaction > group.last_transaction)
    )
      group.last_transaction = row.last_transaction;
  }
  return [...groups.values()]
    .map(({ retailerIds, ...group }) => ({ ...group, retailers: retailerIds.size }))
    .sort((a, b) => b.closing - a.closing || a.label.localeCompare(b.label));
}

export const CUSTOM_REPORT_COLUMNS = [
  "shop_name",
  "owner_name",
  "area",
  "phone",
  "brand",
  "sr",
  "retailers",
  "assignments",
  "opening",
  "sales",
  "collections",
  "other",
  "closing",
  "overdue",
  "last_transaction",
] as const;
export type CustomReportColumn = (typeof CUSTOM_REPORT_COLUMNS)[number];

export const CUSTOM_COLUMN_LABELS: Record<CustomReportColumn, string> = {
  shop_name: "Shop",
  owner_name: "Owner",
  area: "Area",
  phone: "Phone",
  brand: "Brand",
  sr: "SR",
  retailers: "Retailers",
  assignments: "Assignments",
  opening: "Opening",
  sales: "Sales",
  collections: "Collections",
  other: "Other",
  closing: "Closing balance",
  overdue: "Overdue",
  last_transaction: "Last transaction",
};

export const MONEY_COLUMNS: ReadonlySet<CustomReportColumn> = new Set([
  "opening",
  "sales",
  "collections",
  "other",
  "closing",
  "overdue",
]);

export type CustomReportConfig = {
  columns: CustomReportColumn[];
  groupBy: ReportGroupBy;
  sortBy: CustomReportColumn;
  sortDir: "asc" | "desc";
  filters: RetailerReportFilters;
};

export const DEFAULT_CUSTOM_REPORT: CustomReportConfig = {
  columns: ["shop_name", "area", "opening", "sales", "collections", "closing", "overdue"],
  groupBy: "retailer",
  sortBy: "closing",
  sortDir: "desc",
  filters: EMPTY_REPORT_FILTERS,
};

export type CustomReportRow = Partial<Record<CustomReportColumn, string | number>> & {
  key: string;
};

/**
 * Build custom-report rows. Grouped modes aggregate assignment rows;
 * "retailer" keeps shop detail, other groups expose their label in the
 * matching column (sr/brand/area/shop). Ungrouped = assignment rows.
 */
export function customReportRows(
  rows: readonly AssignmentReportRow[],
  config: Pick<CustomReportConfig, "groupBy" | "sortBy" | "sortDir">,
  srName: (userId: string) => string,
): CustomReportRow[] {
  let result: CustomReportRow[];
  if (config.groupBy === "none") {
    result = rows.map((row) => ({
      key: row.assignment_id,
      shop_name: row.shop_name,
      owner_name: row.owner_name,
      area: row.area,
      phone: row.phone,
      brand: row.brand,
      sr: srName(row.sr_user_id),
      retailers: 1,
      assignments: 1,
      opening: row.opening,
      sales: row.sales,
      collections: row.collections,
      other: row.other,
      closing: row.closing,
      overdue: row.overdue,
      last_transaction: row.last_transaction ?? "",
    }));
  } else {
    const retailerDetail = new Map(
      retailerBalanceRows(rows).map((r) => [r.retailer_id, r] as const),
    );
    result = groupReportRows(rows, config.groupBy, srName).map((group) => {
      const detail = config.groupBy === "retailer" ? retailerDetail.get(group.key) : undefined;
      return {
        key: group.key,
        shop_name: config.groupBy === "retailer" || config.groupBy === "none" ? group.label : "",
        owner_name: detail?.owner_name ?? "",
        area: config.groupBy === "area" ? group.label : (detail?.area ?? ""),
        phone: detail?.phone ?? "",
        brand: config.groupBy === "brand" ? group.label : "",
        sr: config.groupBy === "sr" ? group.label : "",
        retailers: group.retailers,
        assignments: group.assignments,
        opening: group.opening,
        sales: group.sales,
        collections: group.collections,
        other: group.other,
        closing: group.closing,
        overdue: group.overdue,
        last_transaction: group.last_transaction ?? "",
      };
    });
  }
  const dir = config.sortDir === "asc" ? 1 : -1;
  return result.sort((a, b) => {
    const av = a[config.sortBy];
    const bv = b[config.sortBy];
    if (typeof av === "number" && typeof bv === "number") return (av - bv) * dir;
    return String(av ?? "").localeCompare(String(bv ?? "")) * dir;
  });
}

// ---------------------------------------------------------------------------
// Statement date range
// ---------------------------------------------------------------------------

export function statementInRange(
  ledger: readonly RetailerLedgerEntry[],
  assignmentId: string,
  from: string,
  to: string,
): { openingBalance: number; rows: StatementRow[]; closingBalance: number } {
  const sorted = ledger
    .filter((e) => e.assignment_id === assignmentId)
    .slice()
    .sort(
      (a, b) =>
        entryDay(a).localeCompare(entryDay(b)) ||
        (a.entry_type === "opening" ? 0 : 1) - (b.entry_type === "opening" ? 0 : 1) ||
        a.created_at.localeCompare(b.created_at) ||
        a.id.localeCompare(b.id),
    );
  let running = 0;
  const rows: StatementRow[] = [];
  for (const entry of sorted) {
    const day = entryDay(entry);
    if (to && day > to) continue;
    running = round2(running + num(entry.debit) - num(entry.credit));
    if (from && day < from) continue;
    rows.push({ ...entry, running_balance: running });
  }
  const openingBalance = rows.length
    ? round2(rows[0]!.running_balance - (num(rows[0]!.debit) - num(rows[0]!.credit)))
    : running;
  return { openingBalance, rows, closingBalance: running };
}

// ---------------------------------------------------------------------------
// Export helpers (Excel sheets, WhatsApp summary, presets)
// ---------------------------------------------------------------------------

export function tableSheet(
  name: string,
  headers: readonly string[],
  rows: readonly (readonly (string | number | null)[])[],
  totalsRow?: readonly (string | number | null)[],
): XlsxSheet {
  return {
    name,
    headerRow: 1,
    widths: headers.map((h) => Math.max(12, Math.min(28, h.length + 6))),
    rows: [[...headers], ...rows.map((r) => [...r]), ...(totalsRow ? [[...totalsRow]] : [])],
  };
}

export function balanceListSheet(rows: readonly RetailerBalanceRow[]): XlsxSheet {
  const totals = {
    opening: round2(rows.reduce((s, r) => s + r.opening, 0)),
    sales: round2(rows.reduce((s, r) => s + r.sales, 0)),
    collections: round2(rows.reduce((s, r) => s + r.collections, 0)),
    other: round2(rows.reduce((s, r) => s + r.other, 0)),
    closing: round2(rows.reduce((s, r) => s + r.closing, 0)),
    overdue: round2(rows.reduce((s, r) => s + r.overdue, 0)),
  };
  return tableSheet(
    "Closing balances",
    [
      "Shop",
      "Owner",
      "Area",
      "Phone",
      "Opening",
      "Sales",
      "Collections",
      "Other",
      "Closing balance",
      "Overdue",
      "Last transaction",
    ],
    rows.map((r) => [
      r.shop_name,
      r.owner_name,
      r.area,
      r.phone,
      r.opening,
      r.sales,
      r.collections,
      r.other,
      r.closing,
      r.overdue,
      r.last_transaction ?? "",
    ]),
    [
      "Total",
      "",
      "",
      "",
      totals.opening,
      totals.sales,
      totals.collections,
      totals.other,
      totals.closing,
      totals.overdue,
      "",
    ],
  );
}

export function whatsappSummaryText(input: {
  title: string;
  totals: ReportTotals;
  topDue: readonly RetailerBalanceRow[];
  taka: (n: number) => string;
}): string {
  const lines = [
    input.title,
    `Retailers: ${input.totals.retailers}`,
    `Closing balance: ${input.taka(input.totals.closing)}`,
    `Overdue: ${input.taka(input.totals.overdue)}`,
    `Sales: ${input.taka(input.totals.sales)} · Collections: ${input.taka(input.totals.collections)}`,
  ];
  const top = input.topDue.filter((r) => r.closing > 0.005).slice(0, 5);
  if (top.length) {
    lines.push("", "Top due:");
    for (const row of top) lines.push(`• ${row.shop_name}: ${input.taka(row.closing)}`);
  }
  return lines.join("\n");
}

export type ReportPreset = { name: string; config: CustomReportConfig };

export const PRESET_STORAGE_KEY = "retailer-report-presets-v1";

export function parsePresets(raw: string | null): ReportPreset[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is ReportPreset =>
        !!p &&
        typeof p === "object" &&
        typeof (p as ReportPreset).name === "string" &&
        !!(p as ReportPreset).config &&
        Array.isArray((p as ReportPreset).config.columns),
    );
  } catch {
    return [];
  }
}

export function sanitizeConfig(config: CustomReportConfig): CustomReportConfig {
  const columns = config.columns.filter((c) =>
    (CUSTOM_REPORT_COLUMNS as readonly string[]).includes(c),
  );
  return {
    columns: columns.length ? columns : DEFAULT_CUSTOM_REPORT.columns,
    groupBy: (["retailer", "sr", "brand", "area", "none"] as const).includes(config.groupBy)
      ? config.groupBy
      : "retailer",
    sortBy: (CUSTOM_REPORT_COLUMNS as readonly string[]).includes(config.sortBy)
      ? config.sortBy
      : "closing",
    sortDir: config.sortDir === "asc" ? "asc" : "desc",
    filters: { ...EMPTY_REPORT_FILTERS, ...config.filters },
  };
}
