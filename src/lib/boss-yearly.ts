import { supabase } from "@/integrations/supabase/client";
import { dhakaDate, dhakaDayEndIso, dhakaDayStartIso } from "@/lib/date";
import { fetchAllPages } from "@/lib/paginated-query";
import {
  aggregatePeriodCashCollected,
  aggregatePeriodSalesTotal,
  aggregatePeriodSales,
  fetchPeriodBranchData,
  type MonthSaleRow,
  type PeriodBranchData,
  type PeriodRange,
  type PeriodSaleTotalRow,
  type PeriodTotals,
  type PeriodTxRow,
} from "@/lib/boss-monthly";

// The previous-year comparison reuses the monthly deck's light totals
// helpers — same two figures (sales.total, cashFlow.moneyIn), same
// returned-sale and income-only rules.
export {
  aggregatePeriodCashCollected,
  aggregatePeriodSalesTotal,
  type PeriodSaleTotalRow,
  type PeriodTotals,
  type PeriodTxRow,
} from "@/lib/boss-monthly";

/**
 * Boss dashboard — yearly deck data.
 *
 * Same rules and definitions as src/lib/boss-monthly.ts, at year
 * granularity: direct Supabase reads, plain component state, no useQuery
 * / persisted cache; every date is a Dhaka calendar date.
 *
 * The yearly deck reuses the monthly aggregations through
 * fetchPeriodBranchData (same queries, same sources — Reports for
 * sales/COGS, the transactions ledger for cash, stock_reconciliation
 * for movement, the expenses book for categories). Only the bucketing
 * differs: sales chart by month instead of by day.
 *
 * Approximations, labelled exactly as the monthly deck labels them:
 * - Dues are as-of Dec 31: a finance case settled after year-end still
 *   counts as pending at year-end. Customer dues use the live
 *   paid_amount (no per-payment history), so a past year shows the
 *   plans that existed then at today's payment state; the current year
 *   is exact. The partner's share never lands in the customer's due
 *   (H-9 decision A).
 * - Slow stock is the phones still on the shelf at Dec 31 that were
 *   received more than 60 days before it; phones sold after year-end
 *   are not in it, so a past year is a slight undercount — the current
 *   year is exact.
 * - Year-end stock value is closing pcs × the product's current
 *   purchase_price, labelled "at current cost".
 * - Profit uses the same labelled split as the daily profit:
 *   provisional = year sales total (incl. partner receivables) − COGS
 *   − expenses; confirmed = year cash collected − the same COGS and
 *   expenses.
 */

/** A year as 'YYYY'. */
export type YearString = string;

/** This year, Dhaka calendar. */
export function currentYear(): YearString {
  return dhakaDate().slice(0, 4);
}

export function isValidYear(s: string): boolean {
  return /^(19|20)\d{2}$/.test(s ?? "");
}

export type YearRange = PeriodRange & {
  year: YearString;
};

/** Jan 1 – Dec 31 plus Dhaka ISO bounds for range filters. */
export function yearRange(year: YearString): YearRange {
  const start = `${year}-01-01`;
  const end = `${year}-12-31`;
  return { year, start, end, startIso: dhakaDayStartIso(start), endIso: dhakaDayEndIso(end) };
}

/** The year itself, e.g. '2026'. */
export function yearLabel(year: YearString): string {
  return year;
}

/** Newest-first list of years for the picker: current year back `count` years. */
export function yearOptions(count = 6, fromYear: YearString = currentYear()): YearString[] {
  const y = Number(fromYear) || 1970;
  const out: YearString[] = [];
  for (let i = 0; i < count; i++) out.push(String(y - i));
  return out;
}

// ---------------------------------------------------------------------------
// Sales (slide 1 + 2)
// ---------------------------------------------------------------------------

export type YearSalesAgg = {
  /** Σ total over non-returned sales — includes partner receivables (H-6 headline). */
  total: number;
  /** Σ paid — cash / down payments actually collected at sale time. */
  paid: number;
  /** Σ (total − paid) — partner receivable created this year. */
  receivable: number;
  count: number;
  phones: number;
  /** Σ purchase_price of the phones sold — COGS. */
  cogs: number;
  /** Cash sales (sale_type cash, no finance case). */
  cash: number;
  /** Partner-financed sales (a finance case exists for the sale). */
  partner: number;
  /** Kisti sales (sale_type installment). */
  kisti: number;
  /** Customer due sales (বাকি). */
  due: number;
  /** Retailer credit sales. */
  retailer: number;
  /** Sold units with zero/unknown cost — profit is overstated. */
  zeroCostUnits: number;
  /** Sales per month, ascending. */
  byMonth: { month: string; total: number; count: number }[];
};

/** One year's sales, bucketed by month. Same split as aggregateMonthSales. */
export function aggregateYearSales(
  sales: readonly MonthSaleRow[],
  caseSaleIds: ReadonlySet<string>,
): YearSalesAgg {
  const { byBucket, ...rest } = aggregatePeriodSales(sales, caseSaleIds, (s) =>
    dhakaDate(new Date(s.created_at)).slice(0, 7),
  );
  return {
    ...rest,
    byMonth: byBucket.map((b) => ({ month: b.label, total: b.total, count: b.count })),
  };
}

// ---------------------------------------------------------------------------
// Fetch — one branch + one year, direct Supabase reads, no cache.
// ---------------------------------------------------------------------------

export type YearlyBranchData = Omit<PeriodBranchData, "range" | "sales"> & {
  year: YearString;
  range: YearRange;
  sales: YearSalesAgg;
};

/** Every figure the yearly deck shows for one branch + one year. */
export async function fetchYearlyBranchData(
  branchId: string,
  year: YearString,
): Promise<YearlyBranchData> {
  const range = yearRange(year);
  const p = await fetchPeriodBranchData(branchId, range, "month");
  const { byBucket, ...salesRest } = p.sales;
  return {
    branchId,
    year,
    range,
    sales: {
      ...salesRest,
      byMonth: byBucket.map((b) => ({ month: b.label, total: b.total, count: b.count })),
    },
    profit: p.profit,
    purchases: p.purchases,
    expenses: p.expenses,
    cashFlow: p.cashFlow,
    openingDay: p.openingDay,
    openingKnown: p.openingKnown,
    dues: p.dues,
    stock: p.stock,
    slow: p.slow,
    top: p.top,
  };
}

/**
 * Light previous-year totals for one branch + one year — the same two
 * narrow selects as fetchPeriodTotals, over the year range: no
 * sale_items, stock, dues or expenses. Mirrors exactly the two figures
 * the deck compares: sales.total and cashFlow.moneyIn of
 * fetchYearlyBranchData.
 */
export async function fetchYearTotals(branchId: string, year: YearString): Promise<PeriodTotals> {
  const range = yearRange(year);
  const [salesRows, txRows] = await Promise.all([
    fetchAllPages(
      supabase
        .from("sales")
        .select("id,total,paid,status")
        .eq("branch_id", branchId)
        .gte("created_at", range.startIso)
        .lte("created_at", range.endIso),
      1000,
      { tiebreaker: "id" },
    ),
    fetchAllPages(
      supabase
        .from("transactions")
        .select("kind,amount")
        .eq("branch_id", branchId)
        .gte("created_at", range.startIso)
        .lte("created_at", range.endIso),
      1000,
      { tiebreaker: "id" },
    ),
  ]);
  return {
    salesTotal: aggregatePeriodSalesTotal(salesRows as unknown as PeriodSaleTotalRow[]),
    cashCollected: aggregatePeriodCashCollected(txRows as unknown as PeriodTxRow[]),
  };
}
