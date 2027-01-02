import { truncateGraphemes } from "@/lib/boss-nightly";
import type { DealerNightlySection } from "@/lib/nightly-dealer";

import {
  shapeCustomerDues,
  shapePartnerReceivables,
  shapePurchaseRegister,
  shapeSalesRegister,
  shapeStockDetails,
  type CustomerDueReportRow,
  type PartnerGroup,
  type RawCustomerDueRow,
  type PurchaseRegisterRow,
  type RawFinanceCaseRow,
  type RawPurchaseRow,
  type RawSaleRow,
  type RawStockRow,
  type SalesRegisterRow,
  type StockDetailRow,
} from "@/lib/owner-reports";
import { partnerDueBySale } from "@/lib/report-math";

export { truncateGraphemes };

/**
 * Nightly 11pm branch reports — pure model + shaping (2026-12-12).
 *
 * Every night at 23:00 Dhaka the server builds, per active branch
 * (dealer house + every brand shop): ONE PDF + FOUR PNG images
 * (sales / stock / expense / due), plus a combined all-branches
 * PDF + 5 images (summary + the same four categories) for Super
 * Admin. Files land in the private `nightly-reports` storage bucket
 * with a `nightly_reports` metadata row each (migration 0086);
 * managers get a push and can auto-save to their phone (see
 * src/lib/nightly-auto-save.ts for the honest platform limits).
 *
 * Definitions (user defaults, 2026-12-12):
 *  - sales + expense = that Dhaka day;
 *  - stock + due = current position at generation time (the
 *    stock_on_hand / customer_dues RPCs have no as-of date);
 *  - stock NEVER carries IMEI numbers (no query selects imei);
 *  - branch files NEVER carry purchase cost / profit (cost-price
 *    masking for managers — the render layer drops cost columns
 *    unless `includeCost` is set, which only the combined
 *    Super Admin files use).
 *
 * This module is pure (no Supabase, no browser APIs) so the shaping
 * is unit-tested from fixtures; fetching + file generation live in
 * nightly-reports.server.ts / nightly-reports-render.server.ts.
 */

export const NIGHTLY_REPORTS_BUCKET = "nightly-reports";

/** Vercel cron (UTC) for 23:00 Asia/Dhaka — see vercel.json. */
export const NIGHTLY_REPORTS_CRON = "0 17 * * *";

export type NightlyReportKind =
  | "pdf"
  | "image_sales"
  | "image_stock"
  | "image_expense"
  | "image_due"
  | "image_dealer"
  | "combined_pdf"
  | "combined_image_summary"
  | "combined_image_sales"
  | "combined_image_stock"
  | "combined_image_expense"
  | "combined_image_due"
  | "combined_image_dealer"
  | "monthly_pdf"
  | "combined_monthly_pdf";

export const BRANCH_REPORT_KINDS: readonly NightlyReportKind[] = [
  "pdf",
  "image_sales",
  "image_stock",
  "image_expense",
  "image_due",
];

export const COMBINED_REPORT_KINDS: readonly NightlyReportKind[] = [
  "combined_pdf",
  "combined_image_summary",
  "combined_image_sales",
  "combined_image_stock",
  "combined_image_expense",
  "combined_image_due",
  "combined_image_dealer",
];

/**
 * 0110: the dealer house branch gets one extra image (safe dealer
 * section, no policy); brand shops never do. Combined gets the full
 * dealer image. Kinds are gated by migration 0110's check constraint.
 */
export function branchReportKinds(isDealerHouse: boolean): NightlyReportKind[] {
  return isDealerHouse ? [...BRANCH_REPORT_KINDS, "image_dealer"] : [...BRANCH_REPORT_KINDS];
}

export type ReportCategory = "sales" | "stock" | "expense" | "due";

export const REPORT_CATEGORIES: readonly ReportCategory[] = ["sales", "stock", "expense", "due"];

export const CATEGORY_LABEL_BN: Record<ReportCategory, string> = {
  sales: "বিক্রি রিপোর্ট",
  stock: "স্টক রিপোর্ট",
  expense: "খরচ রিপোর্ট",
  due: "বকেয়া রিপোর্ট",
};

export function kindForCategory(category: ReportCategory, combined: boolean): NightlyReportKind {
  return (combined ? `combined_image_${category}` : `image_${category}`) as NightlyReportKind;
}

export function isCombinedKind(kind: string): boolean {
  return kind.startsWith("combined_");
}

export function kindLabelBn(kind: string): string {
  switch (kind) {
    case "pdf":
    case "combined_pdf":
      return "PDF রিপোর্ট";
    case "monthly_pdf":
    case "combined_monthly_pdf":
      return "মাসিক PDF রিপোর্ট";
    case "combined_image_summary":
      return "সারসংক্ষেপ ছবি";
    case "image_dealer":
    case "combined_image_dealer":
      return "ডিলার হাউস রিপোর্ট (ছবি)";
    default: {
      const cat = REPORT_CATEGORIES.find((c) => kind.endsWith(`_${c}`));
      return cat ? `${CATEGORY_LABEL_BN[cat]} (ছবি)` : kind;
    }
  }
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

export type RawExpenseRow = {
  id: string;
  expense_date: string;
  category: string;
  amount: number | string;
  method: string;
  status: string;
  note: string | null;
  voucher_no: string | null;
  bill_no: string | null;
};

export type ExpenseReportRow = {
  id: string;
  category: string;
  note: string;
  voucher: string;
  method: string;
  status: string;
  amount: number;
};

export type BranchNightlyReport = {
  branchId: string;
  branchName: string;
  brand: string | null;
  isDealerHouse: boolean;
  /** Dhaka date YYYY-MM-DD the report is for. */
  date: string;
  sales: SalesRegisterRow[];
  salesTotals: {
    count: number;
    qty: number;
    subtotal: number;
    discount: number;
    total: number;
    paid: number;
    due: number;
    customerDue: number;
    partnerDue: number;
    retailerDue: number;
    returned: number;
  };
  stock: StockDetailRow[];
  stockTotals: {
    products: number;
    qty: number;
    costValue: number;
    retailValue: number;
    damagedQty: number;
    inTransitQty: number;
  };
  expenses: ExpenseReportRow[];
  expenseTotal: number;
  /** Expenses still pending approval — shown separately, never in the total. */
  pendingExpenseTotal: number;
  customerDues: CustomerDueReportRow[];
  customerDueTotal: number;
  /** বাকি portion — combined (owner) files only; branch/manager
   *  shaping passes legacy dues so this stays 0 there. */
  customerCreditDueTotal: number;
  customerOverdueTotal: number;
  /** Legacy (manager-safe) dues for branch files; combined uses
   *  customerDues which includes বাকি. */
  managerCustomerDues?: CustomerDueReportRow[];
  managerCustomerDueTotal?: number;
  partnerGroups: PartnerGroup[];
  partnerTotal: number;
  /** 0110 dealer section: SAFE variant on the dealer house branch
   *  report, absent on brand shops. */
  dealer?: DealerNightlySection | null;
  /** Stamped on the files when the dealer fetch failed. */
  dealerError?: string | null;
};

export type CombinedNightlyReport = {
  date: string;
  branches: BranchNightlyReport[];
  /** C-H4: active branches that failed to load and are NOT in the
   * totals — stamped on every combined file so a partial combined
   * report never reads as complete. */
  missingBranches?: string[];
  /** 0110 dealer section, FULL variant (combined audience only). */
  dealer?: DealerNightlySection | null;
  dealerError?: string | null;
  totals: {
    salesCount: number;
    salesTotal: number;
    salesPaid: number;
    salesDue: number;
    salesCustomerDue: number;
    salesPartnerDue: number;
    salesRetailerDue: number;
    expenseTotal: number;
    stockQty: number;
    stockCostValue: number;
    stockRetailValue: number;
    customerDueTotal: number;
    customerCreditDueTotal: number;
    partnerTotal: number;
  };
};

const num = (v: number | string | null | undefined) => Number(v ?? 0);

/**
 * Expense shaping: approved expenses are the report (same rule as
 * the boss nightly job — pending/rejected never reach the cash
 * book). Pending rows are totalled separately so the manager sees
 * what is waiting; rejected rows are dropped entirely.
 */
export function shapeExpenses(rows: readonly RawExpenseRow[]): {
  rows: ExpenseReportRow[];
  total: number;
  pendingTotal: number;
} {
  const approved: ExpenseReportRow[] = [];
  let pendingTotal = 0;
  for (const r of rows) {
    if (r.status === "rejected") continue;
    if (r.status === "pending") {
      pendingTotal += num(r.amount);
      continue;
    }
    approved.push({
      id: r.id,
      category: r.category || "—",
      note: r.note ?? "",
      voucher: r.voucher_no || r.bill_no || "",
      method: r.method || "",
      status: r.status,
      amount: num(r.amount),
    });
  }
  approved.sort((a, b) => b.amount - a.amount);
  return { rows: approved, total: approved.reduce((a, r) => a + r.amount, 0), pendingTotal };
}

export type BranchReportRaw = {
  branch: { id: string; name: string; brand: string | null; is_dealer_house: boolean | null };
  date: string;
  sales: readonly RawSaleRow[];
  stock: readonly RawStockRow[];
  expenses: readonly RawExpenseRow[];
  customerDues: readonly RawCustomerDueRow[];
  managerCustomerDues?: readonly RawCustomerDueRow[];
  financeCases: readonly RawFinanceCaseRow[];
  writeoffsBySale?: ReadonlyMap<string, number>;
  partnerName: (id: string) => string;
};

const partnerMap = (cases: readonly RawFinanceCaseRow[]) =>
  partnerDueBySale(
    cases.map((c) => ({
      sale_id: c.sale_id ?? null,
      amount: Number(c.amount),
      status: c.status,
      sales: c.sales
        ? {
            total: Number(c.sales.total ?? 0),
            paid: Number(c.sales.paid ?? 0),
            status: c.sales.status ?? null,
          }
        : null,
    })),
  );

/** Shape one branch's raw rows into the report model (pure). */
export function shapeBranchReport(raw: BranchReportRaw): BranchNightlyReport {
  const branchName = () => raw.branch.name;
  const sales = shapeSalesRegister(
    raw.sales,
    branchName,
    raw.writeoffsBySale,
    partnerMap(raw.financeCases),
  );
  const stock = shapeStockDetails(raw.stock);
  const expenses = shapeExpenses(raw.expenses);
  const dues = shapeCustomerDues(raw.customerDues, branchName);
  const partners = shapePartnerReceivables(raw.financeCases, raw.partnerName, branchName);
  return {
    branchId: raw.branch.id,
    branchName: raw.branch.name,
    brand: raw.branch.brand,
    isDealerHouse: raw.branch.is_dealer_house ?? false,
    date: raw.date,
    sales: sales.rows,
    salesTotals: sales.totals,
    stock: stock.rows,
    stockTotals: stock.totals,
    expenses: expenses.rows,
    expenseTotal: expenses.total,
    pendingExpenseTotal: expenses.pendingTotal,
    customerDues: dues.rows,
    customerDueTotal: dues.total,
    customerCreditDueTotal: dues.creditTotal,
    customerOverdueTotal: dues.overdueTotal,
    ...(raw.managerCustomerDues
      ? (() => {
          const m = shapeCustomerDues(raw.managerCustomerDues, branchName);
          return {
            managerCustomerDues: m.rows,
            managerCustomerDueTotal: m.total,
          };
        })()
      : {}),
    partnerGroups: partners.groups,
    partnerTotal: partners.total,
  };
}

/** Combined all-branches model: per-branch sections + grand totals. */
export function combineBranchReports(
  date: string,
  branches: readonly BranchNightlyReport[],
  missingBranches: readonly string[] = [],
  dealer?: { section: DealerNightlySection | null; error: string | null },
): CombinedNightlyReport {
  const sum = (pick: (b: BranchNightlyReport) => number) =>
    branches.reduce((a, b) => a + pick(b), 0);
  return {
    date,
    branches: [...branches],
    missingBranches: [...missingBranches],
    dealer: dealer?.section ?? null,
    dealerError: dealer?.error ?? null,
    totals: {
      salesCount: sum((b) => b.salesTotals.count),
      salesTotal: sum((b) => b.salesTotals.total),
      salesPaid: sum((b) => b.salesTotals.paid),
      salesDue: sum((b) => b.salesTotals.due),
      salesCustomerDue: sum((b) => b.salesTotals.customerDue),
      salesPartnerDue: sum((b) => b.salesTotals.partnerDue),
      salesRetailerDue: sum((b) => b.salesTotals.retailerDue),
      expenseTotal: sum((b) => b.expenseTotal),
      stockQty: sum((b) => b.stockTotals.qty),
      stockCostValue: sum((b) => b.stockTotals.costValue),
      stockRetailValue: sum((b) => b.stockTotals.retailValue),
      customerDueTotal: sum((b) => b.customerDueTotal),
      customerCreditDueTotal: sum((b) => b.customerCreditDueTotal),
      partnerTotal: sum((b) => b.partnerTotal),
    },
  };
}

// ---------------------------------------------------------------------------
// File naming / storage paths
// ---------------------------------------------------------------------------

/** ASCII-safe slug for file names (branch names may carry Bangla). */
export function reportSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "branch";
}

/** Download file name shown on the phone, e.g. tecno-konabari_2026-12-12_sales.png */
export function nightlyReportFileName(input: {
  branchName: string | null;
  date: string;
  kind: NightlyReportKind;
}): string {
  const base = input.branchName ? reportSlug(input.branchName) : "all-branches";
  const ext = input.kind.endsWith("pdf") ? "pdf" : "png";
  const part = input.kind.replace(/^combined_/, "").replace(/^image_/, "");
  return `${base}_${input.date}_${part}.${ext}`;
}

/**
 * Storage object path. Deterministic per (date, branch, kind) so a
 * same-date regeneration overwrites the same object (upsert) and
 * never leaves orphans: `2026-12-12/<branch-id>/image_sales.png`,
 * combined under `2026-12-12/combined/combined_pdf.pdf`.
 */
export function nightlyReportStoragePath(input: {
  date: string;
  branchId: string | null;
  kind: NightlyReportKind;
}): string {
  const ext = input.kind.endsWith("pdf") ? "pdf" : "png";
  const folder = input.branchId ?? "combined";
  return `${input.date}/${folder}/${input.kind}.${ext}`;
}

export function nightlyReportContentType(kind: NightlyReportKind): string {
  return kind.endsWith("pdf") ? "application/pdf" : "image/png";
}

// ---------------------------------------------------------------------------
// Formatting (Bangla-first, Latin digits — staff read both; amounts
// match the in-app taka() grouping)
// ---------------------------------------------------------------------------

export function formatTaka(n: number): string {
  const body = Math.abs(n).toLocaleString("en-IN", { maximumFractionDigits: 2 });
  return n < 0 ? `-৳${body}` : `৳${body}`;
}

const BN_MONTHS = [
  "জানুয়ারি",
  "ফেব্রুয়ারি",
  "মার্চ",
  "এপ্রিল",
  "মে",
  "জুন",
  "জুলাই",
  "আগস্ট",
  "সেপ্টেম্বর",
  "অক্টোবর",
  "নভেম্বর",
  "ডিসেম্বর",
];

/** "2026-12-12" -> "12 ডিসেম্বর 2026" */
export function formatDateBn(day: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return day;
  const month = BN_MONTHS[Number(m[2]) - 1] ?? m[2];
  return `${Number(m[3])} ${month} ${m[1]}`;
}

/** C-H4 warning stamped on combined files when branches are missing. */
export function missingBranchesWarning(missing: readonly string[] | undefined): string | null {
  if (!missing || missing.length === 0) return null;
  return `⚠ অসম্পূর্ণ রিপোর্ট — এই শাখাগুলো বাদ পড়েছে: ${missing.join(", ")}`;
}

// ---------------------------------------------------------------------------
// Push payload (manager notification after generation)
// ---------------------------------------------------------------------------

export interface NightlyReportPushPayload {
  type: "nightly-report";
  title: string;
  body: string;
  tag: string;
  /** Deep link into the reports section; save=1 offers auto-save. */
  url: string;
  date: string;
  branchId: string;
}

export function buildNightlyReportPushPayload(input: {
  branchId: string;
  branchName: string;
  date: string;
  isDealerHouse?: boolean;
}): NightlyReportPushPayload {
  return {
    type: "nightly-report",
    title: "আজকের রিপোর্ট তৈরি",
    body: input.isDealerHouse
      ? `${input.branchName} — বিক্রি, স্টক, খরচ, বকেয়া ও ডিলার হাউস রিপোর্ট (PDF + ৫টি ছবি) তৈরি। ট্যাপ করে দেখুন / সেভ করুন।`
      : `${input.branchName} — বিক্রি, স্টক, খরচ ও বকেয়া রিপোর্ট (PDF + ৪টি ছবি) তৈরি। ট্যাপ করে দেখুন / সেভ করুন।`,
    tag: `nightly-report-${input.date}-${input.branchId}`,
    url: `/nightly-reports?date=${encodeURIComponent(input.date)}&save=1`,
    date: input.date,
    branchId: input.branchId,
  };
}

// ---------------------------------------------------------------------------
// Auto-save bookkeeping (pure part; storage IO in nightly-auto-save.ts)
// ---------------------------------------------------------------------------

export type NightlyReportFileRow = {
  id: string;
  period_type: "daily" | "monthly";
  report_date: string;
  branch_id: string | null;
  kind: string;
  storage_path: string;
  size_bytes: number;
  created_at: string;
};

/** Files not yet saved on this device (by metadata row id). */
export function pendingAutoSaveFiles<T extends { id: string }>(
  files: readonly T[],
  savedIds: ReadonlySet<string> | readonly string[],
): T[] {
  const saved = savedIds instanceof Set ? savedIds : new Set(savedIds);
  return files.filter((f) => !saved.has(f.id));
}

// ---------------------------------------------------------------------------
// Monthly reports (last night of the month + Super Admin manual run)
// ---------------------------------------------------------------------------

/** "2026-12-31" -> true when it is the last day of its month. */
export function isLastDayOfMonth(day: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return false;
  const last = new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate();
  return Number(m[3]) === last;
}

/** "2026-12" -> { from: "2026-12-01", to: "2026-12-31" } (Dhaka dates). */
export function monthRange(month: string): { from: string; to: string } {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) throw new Error(`Invalid month: ${month}`);
  const last = new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, "0")}` };
}

export function isValidMonth(month: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(month);
}

/** C-M3: a real calendar date in YYYY-MM-DD (2026-02-30 is rejected,
 * not silently rolled into March). */
export function isValidCalendarDate(day: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day ?? "");
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

/**
 * C-M3: validate a report date range against Dhaka today. Returns an
 * i18n message key, or null when the range may run. Future dates are
 * rejected — a report for tomorrow would stamp today's stock/due
 * under tomorrow's date.
 */
export function reportRangeError(from: string, to: string, today: string): string | null {
  if (!isValidCalendarDate(from) || !isValidCalendarDate(to)) {
    return "Enter a valid date.";
  }
  if (from > to) return "The From date cannot be after the To date.";
  if (to > today || from > today) return "Dates cannot be in the future.";
  return null;
}

/** "2026-12" -> "ডিসেম্বর 2026" */
export function formatMonthBn(month: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return month;
  return `${BN_MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}`;
}

export type RawTransactionRow = {
  kind: string;
  amount: number | string;
  method: string;
  category: string;
};

export type CashSummary = {
  opening: number;
  moneyIn: number;
  moneyOut: number;
  /** Expense transactions excluding HQ deposits (boss-monthly definition). */
  expenses: number;
  hqDeposits: number;
  cashIn: number;
  cashOut: number;
  closingCash: number;
};

/** Same identity as boss-monthly aggregateMonthCashFlow / 0024. */
export function shapeCashSummary(opening: number, tx: readonly RawTransactionRow[]): CashSummary {
  let moneyIn = 0;
  let moneyOut = 0;
  let expenses = 0;
  let hqDeposits = 0;
  let cashIn = 0;
  let cashOut = 0;
  for (const t of tx) {
    const amount = num(t.amount);
    if (t.kind === "income") {
      moneyIn += amount;
      if (t.method === "cash") cashIn += amount;
    } else {
      moneyOut += amount;
      if (t.method === "cash") cashOut += amount;
      if (t.category === "HQ deposit") hqDeposits += amount;
      else expenses += amount;
    }
  }
  return {
    opening,
    moneyIn,
    moneyOut,
    expenses,
    hqDeposits,
    cashIn,
    cashOut,
    closingCash: opening + cashIn - cashOut,
  };
}

export type BranchMonthlyReport = {
  branchId: string;
  branchName: string;
  brand: string | null;
  isDealerHouse: boolean;
  /** YYYY-MM */
  month: string;
  from: string;
  to: string;
  sales: SalesRegisterRow[];
  salesTotals: BranchNightlyReport["salesTotals"];
  purchases: PurchaseRegisterRow[];
  purchaseTotals: { count: number; qty: number; total: number; paid: number; due: number };
  expenses: ExpenseReportRow[];
  expenseTotal: number;
  pendingExpenseTotal: number;
  cash: CashSummary;
  /** Month-end position (current at generation). */
  stock: StockDetailRow[];
  stockTotals: BranchNightlyReport["stockTotals"];
  customerDues: CustomerDueReportRow[];
  customerDueTotal: number;
  customerCreditDueTotal: number;
  customerOverdueTotal: number;
  /** Legacy (manager-safe) dues for branch files; combined uses
   *  customerDues which includes বাকি. */
  managerCustomerDues?: CustomerDueReportRow[];
  managerCustomerDueTotal?: number;
  partnerGroups: PartnerGroup[];
  partnerTotal: number;
  /** 0110 dealer section as of month end: SAFE on the dealer house
   *  branch monthly PDF, absent on brand shops. */
  dealer?: DealerNightlySection | null;
  dealerError?: string | null;
};

export type CombinedMonthlyReport = {
  month: string;
  from: string;
  to: string;
  branches: BranchMonthlyReport[];
  /** C-H4: see CombinedNightlyReport.missingBranches. */
  missingBranches?: string[];
  /** 0110 dealer section, FULL variant. */
  dealer?: DealerNightlySection | null;
  dealerError?: string | null;
  totals: {
    salesCount: number;
    salesTotal: number;
    salesPaid: number;
    purchaseTotal: number;
    purchasePaid: number;
    expenseTotal: number;
    hqDeposits: number;
    closingCash: number;
    stockQty: number;
    stockCostValue: number;
    customerDueTotal: number;
    customerCreditDueTotal: number;
    partnerTotal: number;
  };
};

export type BranchMonthlyRaw = {
  branch: { id: string; name: string; brand: string | null; is_dealer_house: boolean | null };
  month: string;
  sales: readonly RawSaleRow[];
  purchases: readonly RawPurchaseRow[];
  expenses: readonly RawExpenseRow[];
  transactions: readonly RawTransactionRow[];
  openingCash: number;
  stock: readonly RawStockRow[];
  customerDues: readonly RawCustomerDueRow[];
  managerCustomerDues?: readonly RawCustomerDueRow[];
  financeCases: readonly RawFinanceCaseRow[];
  writeoffsBySale?: ReadonlyMap<string, number>;
  partnerName: (id: string) => string;
};

export function shapeBranchMonthlyReport(raw: BranchMonthlyRaw): BranchMonthlyReport {
  const { from, to } = monthRange(raw.month);
  const branchName = () => raw.branch.name;
  const sales = shapeSalesRegister(
    raw.sales,
    branchName,
    raw.writeoffsBySale,
    partnerMap(raw.financeCases),
  );
  const purchases = shapePurchaseRegister(raw.purchases, branchName);
  const expenses = shapeExpenses(raw.expenses);
  const stock = shapeStockDetails(raw.stock);
  const dues = shapeCustomerDues(raw.customerDues, branchName);
  const partners = shapePartnerReceivables(raw.financeCases, raw.partnerName, branchName);
  return {
    branchId: raw.branch.id,
    branchName: raw.branch.name,
    brand: raw.branch.brand,
    isDealerHouse: raw.branch.is_dealer_house ?? false,
    month: raw.month,
    from,
    to,
    sales: sales.rows,
    salesTotals: sales.totals,
    purchases: purchases.rows,
    purchaseTotals: purchases.totals,
    expenses: expenses.rows,
    expenseTotal: expenses.total,
    pendingExpenseTotal: expenses.pendingTotal,
    cash: shapeCashSummary(raw.openingCash, raw.transactions),
    stock: stock.rows,
    stockTotals: stock.totals,
    customerDues: dues.rows,
    customerDueTotal: dues.total,
    customerCreditDueTotal: dues.creditTotal,
    customerOverdueTotal: dues.overdueTotal,
    ...(raw.managerCustomerDues
      ? (() => {
          const m = shapeCustomerDues(raw.managerCustomerDues, branchName);
          return {
            managerCustomerDues: m.rows,
            managerCustomerDueTotal: m.total,
          };
        })()
      : {}),
    partnerGroups: partners.groups,
    partnerTotal: partners.total,
  };
}

export function combineMonthlyReports(
  month: string,
  branches: readonly BranchMonthlyReport[],
  missingBranches: readonly string[] = [],
  dealer?: { section: DealerNightlySection | null; error: string | null },
): CombinedMonthlyReport {
  const { from, to } = monthRange(month);
  const sum = (pick: (b: BranchMonthlyReport) => number) =>
    branches.reduce((a, b) => a + pick(b), 0);
  return {
    month,
    from,
    to,
    branches: [...branches],
    missingBranches: [...missingBranches],
    dealer: dealer?.section ?? null,
    dealerError: dealer?.error ?? null,
    totals: {
      salesCount: sum((b) => b.salesTotals.count),
      salesTotal: sum((b) => b.salesTotals.total),
      salesPaid: sum((b) => b.salesTotals.paid),
      purchaseTotal: sum((b) => b.purchaseTotals.total),
      purchasePaid: sum((b) => b.purchaseTotals.paid),
      expenseTotal: sum((b) => b.expenseTotal),
      hqDeposits: sum((b) => b.cash.hqDeposits),
      closingCash: sum((b) => b.cash.closingCash),
      stockQty: sum((b) => b.stockTotals.qty),
      stockCostValue: sum((b) => b.stockTotals.costValue),
      customerDueTotal: sum((b) => b.customerDueTotal),
      customerCreditDueTotal: sum((b) => b.customerCreditDueTotal),
      partnerTotal: sum((b) => b.partnerTotal),
    },
  };
}

/** Monthly push payload (manager own branch / Super Admin combined). */
export function buildMonthlyReportPushPayload(input: {
  branchId: string | null;
  branchName: string | null;
  month: string;
}): NightlyReportPushPayload {
  const combined = input.branchId === null;
  return {
    type: "nightly-report",
    title: "মাসিক রিপোর্ট তৈরি",
    body: combined
      ? `সব শাখার ${formatMonthBn(input.month)} মাসের হিসাবের PDF তৈরি। ট্যাপ করে দেখুন / সেভ করুন।`
      : `${input.branchName} — ${formatMonthBn(input.month)} মাসের পুরো হিসাবের PDF তৈরি। ট্যাপ করে দেখুন / সেভ করুন।`,
    tag: `monthly-report-${input.month}-${input.branchId ?? "combined"}`,
    url: `/nightly-reports?tab=monthly&month=${encodeURIComponent(input.month)}&save=1`,
    date: monthRange(input.month).to,
    branchId: input.branchId ?? "combined",
  };
}
