import { supabase } from "@/integrations/supabase/client";
import { dhakaDate, dhakaDayEndIso, dhakaDayStartIso } from "@/lib/date";
import { fetchAllPages } from "@/lib/paginated-query";
import {
  aggregateDailySales,
  aggregateManagerDailySales,
  aggregatePurchases,
  aggregateStockMovement,
  computeDailyProfit,
  mergeSaleItemCosts,
  PROFIT_EXCLUDED_EXPENSE_CATEGORIES,
  type DailyProfit,
  type DailySaleRow,
  type StockReconRow,
} from "@/lib/boss-daily";
import { partnerReceivable } from "@/lib/customer-outstanding";
import type { PartnerCaseRow } from "@/lib/sales-breakdown";
import { fetchProductCosts } from "@/lib/cost";
import { lineProductLabel, lineQty, livePartnerSaleIds, saleKindFor } from "@/lib/report-math";

/**
 * Boss dashboard — monthly deck data (Worker 2).
 *
 * Same rules as src/lib/boss-daily.ts: direct Supabase reads, plain
 * component state, no useQuery / persisted cache; every date is a Dhaka
 * calendar date (M-8).
 *
 * Definitions, so the deck and the daily screens never disagree:
 * - Profit uses computeDailyProfit from boss-daily.ts — the SAME labelled
 *   split as the daily profit: provisional = month sales total (incl.
 *   partner receivables) − COGS − expenses; confirmed = month cash
 *   collected (Σ income transactions, every method) − the same COGS and
 *   expenses. A partner sale counts in full on the provisional line the
 *   month it is made, and only as its cash arrives on the confirmed line.
 * - COGS = Σ purchase_price of the phones sold in the month (Reports'
 *   definition, via aggregateDailySales).
 * - Expenses = Σ transactions kind='expense' excluding category 'HQ
 *   deposit' in the month — exactly the daily_cash_reconciliation
 *   `expenses` bucket (0024), summed over the month. Approving an expense
 *   writes that transaction row (decide_expense, 0026), so this is the
 *   same money as the approved-expenses list; the by-category slide reads
 *   the expenses table itself (approved, by expense_date).
 * - Cash flow mirrors the daily_cash_reconciliation identity:
 *   closing = opening + cash in − cash out, where the cash legs count
 *   method='cash' transactions only. Opening is the daily_cash_records
 *   opening for the 1st of the month, else the most recent earlier
 *   record — the RPC's own carry-forward rule.
 * - Dues are as-of the last day of the month: a finance case settled
 *   after month-end still counts as pending at month-end; a case settled
 *   in the month counts as collected. Customer dues use the H-9
 *   decision-A definition (legacy kisti dues only — the partner's share
 *   never lands in the customer's due).
 * - Stock movement (received / sold / month-end pcs) comes from the
 *   stock_reconciliation movement ledger (0025), so transfers, returns
 *   and damage are counted correctly. Month-end value is closing pcs ×
 *   the product's current purchase_price, labelled "at current cost".
 * - Slow stock is the phones still on the shelf at month-end that were
 *   received more than 60 days before month-end; phones sold after
 *   month-end are not in it, so for a past month it is a slight
 *   undercount — the current month is exact.
 */

/** A month as 'YYYY-MM'. */
export type MonthString = string;

const MONTHS_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** This month, Dhaka calendar. */
export function currentMonth(): MonthString {
  return dhakaDate().slice(0, 7);
}

export function isValidMonth(s: string): boolean {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(s ?? "");
  return !!m;
}

function monthParts(month: MonthString): { y: number; mo: number } {
  const m = /^(\d{4})-(\d{2})$/.exec(month ?? "");
  return { y: m ? Number(m[1]) : 1970, mo: m ? Number(m[2]) : 1 };
}

/** A date range a period fetch runs over (a month or a year). */
export type PeriodRange = {
  /** First day, 'YYYY-MM-DD'. */
  start: string;
  /** Last day, 'YYYY-MM-DD'. */
  end: string;
  /** Dhaka day-start / day-end instants for timestamptz filters. */
  startIso: string;
  endIso: string;
};

export type MonthRange = PeriodRange & {
  month: MonthString;
};

/** First/last day of a month plus Dhaka ISO bounds for range filters. */
export function monthRange(month: MonthString): MonthRange {
  const { y, mo } = monthParts(month);
  const lastDay = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const start = `${month}-01`;
  const end = `${month}-${String(lastDay).padStart(2, "0")}`;
  return { month, start, end, startIso: dhakaDayStartIso(start), endIso: dhakaDayEndIso(end) };
}

/** 'Dec 2026' for '2026-12'. */
export function monthLabel(month: MonthString): string {
  const { y, mo } = monthParts(month);
  return `${MONTHS_SHORT[mo - 1]} ${y}`;
}

/** Newest-first list of months for the picker: current month back `count` months. */
export function monthOptions(count = 24, fromMonth: MonthString = currentMonth()): MonthString[] {
  const { y, mo } = monthParts(fromMonth);
  const out: MonthString[] = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(Date.UTC(y, mo - 1 - i, 1));
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sales (slide 1 + 2)
// ---------------------------------------------------------------------------

export type MonthSaleRow = DailySaleRow & {
  id: string;
  sale_type: string;
  created_at: string;
};

export type MonthSalesAgg = {
  /** Σ total over non-returned sales — includes partner receivables (H-6 headline). */
  total: number;
  /** Σ paid — cash / down payments actually collected at sale time. */
  paid: number;
  /** Σ (total − paid) — partner receivable created this month. */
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
  /** Customer due sales (বাকি, sale_type customer_credit). */
  due: number;
  /** Retailer credit sales. */
  retailer: number;
  /** Sold units with zero/unknown cost — profit is overstated. */
  zeroCostUnits: number;
  /** Sales per Dhaka day, ascending. */
  byDay: { day: string; total: number; count: number }[];
};

/** One period's sales, bucketed by a caller-chosen label (day or month). */
export type PeriodSalesAgg = {
  /** Σ total over non-returned sales — includes partner receivables (H-6 headline). */
  total: number;
  /** Σ paid — cash / down payments actually collected at sale time. */
  paid: number;
  /** Σ (total − paid) — partner receivable created in the period. */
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
  /** Customer due sales (বাকি, sale_type customer_credit). */
  due: number;
  /** Retailer credit sales. */
  retailer: number;
  /** Sold units with zero/unknown cost — profit is overstated. */
  zeroCostUnits: number;
  /** Buckets ascending by label. */
  byBucket: { label: string; total: number; count: number }[];
};

/**
 * Shared sales split for a month or a year. `bucket` labels each sale —
 * a Dhaka day ('YYYY-MM-DD') for the monthly deck, a month ('YYYY-MM')
 * for the yearly deck. Returned sales are excluded from every figure.
 * A sale with a finance case counts under `partner` even when its
 * sale_type is 'installment' — the partner, not the customer, owes that
 * share (H-9).
 */
export function aggregatePeriodSales(
  sales: readonly MonthSaleRow[],
  caseSaleIds: ReadonlySet<string>,
  bucket: (sale: MonthSaleRow) => string,
  cases?: readonly PartnerCaseRow[],
): PeriodSalesAgg {
  const base = aggregateDailySales(sales, cases);
  const active = sales.filter((s) => s.status !== "returned");
  let cash = 0;
  let partner = 0;
  let kisti = 0;
  let due = 0;
  let retailer = 0;
  const bucketMap = new Map<string, { total: number; count: number }>();
  for (const s of active) {
    const total = Number(s.total);
    // caseSaleIds = live (pending/settled) cases only; বাকি and
    // retailer credit are never cash.
    const kind = saleKindFor(s.sale_type, caseSaleIds.has(s.id));
    if (kind === "partner") partner += total;
    else if (kind === "kisti") kisti += total;
    else if (kind === "due") due += total;
    else if (kind === "retailer") retailer += total;
    else cash += total;
    const label = bucket(s);
    const b = bucketMap.get(label) ?? { total: 0, count: 0 };
    b.total += total;
    b.count += 1;
    bucketMap.set(label, b);
  }
  return {
    total: base.total,
    paid: base.paid,
    receivable: base.receivable,
    count: base.count,
    phones: base.phones,
    cogs: base.cogs,
    cash,
    partner,
    kisti,
    due,
    retailer,
    zeroCostUnits: base.zeroCostUnits,
    byBucket: [...bucketMap.entries()]
      .map(([label, v]) => ({ label, total: v.total, count: v.count }))
      .sort((a, b) => (a.label < b.label ? -1 : 1)),
  };
}

/**
 * One month's sales. Returned sales are excluded from every figure.
 * A sale with a finance case counts under `partner` even when its
 * sale_type is 'installment' — the partner, not the customer, owes that
 * share (H-9).
 */
export function aggregateMonthSales(
  sales: readonly MonthSaleRow[],
  caseSaleIds: ReadonlySet<string>,
): MonthSalesAgg {
  const { byBucket, ...rest } = aggregatePeriodSales(sales, caseSaleIds, (s) =>
    dhakaDate(new Date(s.created_at)),
  );
  return {
    ...rest,
    byDay: byBucket.map((b) => ({ day: b.label, total: b.total, count: b.count })),
  };
}

// ---------------------------------------------------------------------------
// Expenses (slides 1 + 6)
// ---------------------------------------------------------------------------

export type MonthExpenseRow = {
  category: string;
  amount: number | string;
};

export type ExpensesAgg = {
  total: number;
  byCategory: { category: string; amount: number }[];
};

/** Approved expenses, grouped by category, biggest first. */
export function aggregateExpenses(rows: readonly MonthExpenseRow[]): ExpensesAgg {
  const map = new Map<string, number>();
  for (const r of rows) {
    const category = (r.category ?? "").trim() || "Other";
    map.set(category, (map.get(category) ?? 0) + Number(r.amount));
  }
  const byCategory = [...map.entries()]
    .map(([category, amount]) => ({ category, amount }))
    .sort((a, b) => b.amount - a.amount);
  return { total: byCategory.reduce((a, c) => a + c.amount, 0), byCategory };
}

// ---------------------------------------------------------------------------
// Cash flow (slide 4)
// ---------------------------------------------------------------------------

export type MonthTxRow = {
  kind: string;
  amount: number | string;
  method: string;
  category: string;
};

export type MonthCashFlow = {
  opening: number;
  /** All money in, every method (Σ income transactions). */
  moneyIn: number;
  /** All money out, every method (Σ expense transactions). */
  moneyOut: number;
  /** Expenses excluding HQ deposits (cash-book view). */
  expenses: number;
  /** A-H4: expenses counted against profit — also excludes Purchase
   * payment / Sale refund / Reversal rows, which double-count COGS or
   * reverse revenue. The P&L expenses row uses this figure. */
  profitExpenses: number;
  hqDeposits: number;
  /** Cash-method money in (the drawer). */
  cashIn: number;
  /** Cash-method money out (the drawer). */
  cashOut: number;
  /** opening + cashIn − cashOut (the 0024 identity). */
  closingCash: number;
};

/** Month cash flow from the month's transactions plus the opening figure. */
export function aggregateMonthCashFlow(o: {
  opening: number;
  tx: readonly MonthTxRow[];
}): MonthCashFlow {
  let moneyIn = 0;
  let moneyOut = 0;
  let expenses = 0;
  let profitExpenses = 0;
  let hqDeposits = 0;
  let cashIn = 0;
  let cashOut = 0;
  for (const t of o.tx) {
    const amount = Number(t.amount);
    if (t.kind === "income") {
      moneyIn += amount;
      if (t.method === "cash") cashIn += amount;
    } else {
      moneyOut += amount;
      if (t.method === "cash") cashOut += amount;
      if (t.category === "HQ deposit") hqDeposits += amount;
      else expenses += amount;
      if (!PROFIT_EXCLUDED_EXPENSE_CATEGORIES.has(t.category)) profitExpenses += amount;
    }
  }
  return {
    opening: o.opening,
    moneyIn,
    moneyOut,
    expenses,
    profitExpenses,
    hqDeposits,
    cashIn,
    cashOut,
    closingCash: o.opening + cashIn - cashOut,
  };
}

// ---------------------------------------------------------------------------
// Dues (slide 5)
// ---------------------------------------------------------------------------

export type DuesSaleRow = {
  id: string;
  customer_id: string | null;
  total: number | string;
  paid: number | string;
  status: string;
  sale_type?: string | null;
  created_at?: string | null;
};

export type DuesDpObligationRow = {
  sale_id: string;
  customer_id: string | null;
  amount: number | string;
  paid_now_amount: number | string;
};

export type DuesCaseRow = {
  sale_id: string | null;
  amount: number | string;
  status: string;
  created_at: string;
  settled_at: string | null;
};

export type DuesPurchaseRow = {
  total: number | string;
  paid: number | string;
  returned: number | string;
  created_at: string;
};

export type DuesPlanRow = {
  id: string;
  customer_id: string;
  created_at: string;
  status?: string | null;
};

export type DuesInstallmentRow = {
  plan_id: string;
  amount: number | string;
  paid_amount: number | string;
  cancelled: boolean | null;
};

export type MonthDues = {
  /** Kisti + বাকি (customer_credit) + down-payment due — what
   * customers themselves owe. Partner share never included. */
  customerDues: number;
  customersOwing: number;
  partner: {
    /** What partners still owe us at month-end (pending cases). */
    receivable: number;
    /** Settled WITHIN this period (C-H2 — "Partner paid this month"). */
    collected: number;
    /** Pending at month-end. */
    pending: number;
  };
  supplier: { total: number; paid: number; returned: number; due: number };
};

/**
 * Dues as-of the end of `monthEndIso`. Sales/cases/purchases created
 * after month-end are ignored, so a past month shows what was actually
 * owed then — a case settled after month-end still counts as pending.
 *
 * Customer dues follow the customer_dues RPC (0020) exactly: the unpaid
 * kisti schedule, Σ (amount − paid_amount) over open installments of
 * plans created in or before the month. paid_amount is the live value —
 * the tables keep no per-payment history — so for a past month this is
 * the plans that existed then at today's payment state; the current
 * month is exact. The partner's share never lands in the customer's
 * due (H-9 decision A).
 */
export function aggregateMonthDues(o: {
  sales: readonly DuesSaleRow[];
  cases: readonly DuesCaseRow[];
  purchases: readonly DuesPurchaseRow[];
  plans: readonly DuesPlanRow[];
  installments: readonly DuesInstallmentRow[];
  monthEndIso: string;
  /** Period start (inclusive). Collected counts only cases settled in
   * [monthStartIso, monthEndIso]; omitted = no lower bound (legacy). */
  monthStartIso?: string;
  /** Down-payment obligations (open part counts as customer due). */
  dpObligations?: readonly DuesDpObligationRow[];
  /** Write-offs per sale — reduce বাকি/dp due, never paid. */
  writeoffsBySale?: ReadonlyMap<string, number>;
  /** Supplier opening payable net of opening allocations. */
  supplierOpeningPayable?: number;
  /** Actual partner cash received in period (ledger 'received');
   * when provided it replaces the settled-case-amount sum. */
  partnerLedgerReceived?: number;
}): MonthDues {
  const end = o.monthEndIso;
  // As-of status per case: settled only if settled_at is within the month.
  const asOfCases = o.cases
    .filter((c) => c.created_at <= end)
    .map((c) => ({
      sale_id: c.sale_id,
      amount: Number(c.amount),
      status:
        c.status === "settled"
          ? c.settled_at && c.settled_at <= end
            ? "settled"
            : "pending"
          : c.status === "pending"
            ? "pending"
            : "other",
    }))
    .filter((c) => c.status === "settled" || c.status === "pending");

  // Customer dues: unpaid kisti schedule per customer (customer_dues RPC).
  const planCustomer = new Map<string, string>();
  for (const p of o.plans) {
    // A cancelled plan owes nothing.
    if (p.created_at <= end && p.status !== "cancelled") {
      planCustomer.set(p.id, p.customer_id);
    }
  }
  const dueByCustomer = new Map<string, number>();
  for (const inst of o.installments) {
    if (inst.cancelled) continue;
    const customerId = planCustomer.get(inst.plan_id);
    if (!customerId) continue;
    const remaining = Math.max(0, Number(inst.amount) - Number(inst.paid_amount));
    if (remaining <= 0) continue;
    dueByCustomer.set(customerId, (dueByCustomer.get(customerId) ?? 0) + remaining);
  }
  // বাকি (customer_credit) + down-payment due join the kisti due:
  // all three are the customer's own money. Returned sales owe 0;
  // write-offs reduce the due without moving paid.
  const saleById = new Map(o.sales.map((x) => [x.id, x]));
  for (const sale of o.sales) {
    if (sale.sale_type !== "customer_credit" || sale.status === "returned") continue;
    if (sale.created_at && sale.created_at > end) continue;
    const open = Math.max(
      Number(sale.total) - Number(sale.paid) - (o.writeoffsBySale?.get(sale.id) ?? 0),
      0,
    );
    if (open <= 0 || !sale.customer_id) continue;
    dueByCustomer.set(sale.customer_id, (dueByCustomer.get(sale.customer_id) ?? 0) + open);
  }
  for (const ob of o.dpObligations ?? []) {
    const sale = saleById.get(ob.sale_id);
    if (!sale || sale.status === "returned" || sale.sale_type === "customer_credit") continue;
    if (sale.created_at && sale.created_at > end) continue;
    const collected = Math.max(Number(sale.paid) - Number(ob.paid_now_amount), 0);
    const open = Math.max(
      Number(ob.amount) - collected - (o.writeoffsBySale?.get(ob.sale_id) ?? 0),
      0,
    );
    const customerId = ob.customer_id ?? sale.customer_id;
    if (open <= 0 || !customerId) continue;
    dueByCustomer.set(customerId, (dueByCustomer.get(customerId) ?? 0) + open);
  }
  let customerDues = 0;
  for (const due of dueByCustomer.values()) customerDues += due;

  // C-H2: "paid this month" = settled within the period, not every
  // case settled since the beginning of time. asOfCases has already
  // dropped settled_at, so read the raw cases for the window.
  // Actual settled cash (ledger received) when the caller fetched
  // it — case amount can differ by commission/fees.
  const partnerCollected =
    o.partnerLedgerReceived ??
    o.cases
      .filter(
        (c) =>
          c.status === "settled" &&
          c.settled_at !== null &&
          c.settled_at <= end &&
          (o.monthStartIso === undefined || c.settled_at >= o.monthStartIso),
      )
      .reduce((a, c) => a + Number(c.amount), 0);
  // Partner receivable at month-end: pending cases, capped per sale at
  // total − paid — the same cap partnerReceivable applies.
  const { owesUs } = partnerReceivable(
    o.sales.map((s) => ({
      id: s.id,
      total: Number(s.total),
      paid: Number(s.paid),
      status: s.status,
    })),
    asOfCases,
  );

  const supplierPurchases = o.purchases.filter((p) => p.created_at <= end);
  const supplier = {
    total: supplierPurchases.reduce((a, p) => a + Number(p.total), 0),
    paid: supplierPurchases.reduce((a, p) => a + Number(p.paid), 0),
    returned: supplierPurchases.reduce((a, p) => a + Number(p.returned), 0),
    // Clamp per purchase (an overpaid purchase must not hide
    // another purchase's due) + opening payable still owed.
    due:
      supplierPurchases.reduce(
        (a, p) => a + Math.max(Number(p.total) - Number(p.returned) - Number(p.paid), 0),
        0,
      ) + Math.max(o.supplierOpeningPayable ?? 0, 0),
  };

  return {
    customerDues,
    customersOwing: dueByCustomer.size,
    partner: { receivable: owesUs, collected: partnerCollected, pending: owesUs },
    supplier,
  };
}

// ---------------------------------------------------------------------------
// Stock (slide 3)
// ---------------------------------------------------------------------------

export type MonthStock = {
  received: number;
  sold: number;
  transferredIn: number;
  transferredOut: number;
  /** Month-end stock, pcs (movement-ledger closing). */
  stockPcs: number;
  /** Month-end stock value at current cost (closing pcs × product purchase_price). */
  stockValue: number;
  /** Per-product month-end lines, biggest stock first. */
  byProduct: { label: string; pcs: number; value: number }[];
};

/**
 * Stock from the movement ledger (0025) plus current product costs.
 * `productCosts` maps product_id → current purchase_price.
 */
export function aggregateMonthStock(o: {
  recon: readonly StockReconRow[];
  productCosts: ReadonlyMap<string, number>;
}): MonthStock {
  const movement = aggregateStockMovement(o.recon);
  const byProduct = o.recon
    .filter((r) => Number(r.closing) > 0)
    .map((r) => {
      const pcs = Number(r.closing);
      const cost = o.productCosts.get(r.product_id) ?? 0;
      const label = `${r.brand} ${r.model}${r.variant ? " " + r.variant : ""}`;
      return { label, pcs, value: pcs * cost };
    })
    .sort((a, b) => b.pcs - a.pcs);
  return {
    received: movement.received,
    sold: movement.sold,
    transferredIn: movement.transferredIn,
    transferredOut: movement.transferredOut,
    stockPcs: movement.closing,
    stockValue: byProduct.reduce((a, p) => a + p.value, 0),
    byProduct,
  };
}

export type SlowStockRow = {
  label: string;
  count: number;
  /** Age in days of the oldest phone in the group, at `asOf`. */
  oldestDays: number;
};

/**
 * Phones still on the shelf at `asOf` (a YYYY-MM-DD date) that were
 * received more than `days` before it, grouped by model. Age is measured
 * against the month-end date, not today, so a past month's slow stock
 * is the slow stock that month actually ended with.
 */
export function slowStock(
  items: readonly { label: string; created_at: string }[],
  asOf: string,
  days = 60,
): SlowStockRow[] {
  const asOfMs = Date.parse(`${asOf}T00:00:00Z`);
  const groups = new Map<string, { count: number; oldestDays: number }>();
  for (const item of items) {
    const ageDays = Math.floor((asOfMs - Date.parse(item.created_at)) / 86_400_000);
    if (ageDays <= days) continue;
    const g = groups.get(item.label) ?? { count: 0, oldestDays: 0 };
    g.count += 1;
    g.oldestDays = Math.max(g.oldestDays, ageDays);
    groups.set(item.label, g);
  }
  return [...groups.entries()]
    .map(([label, g]) => ({ label, count: g.count, oldestDays: g.oldestDays }))
    .sort((a, b) => b.count - a.count || b.oldestDays - a.oldestDays);
}

export type TopModelRow = {
  label: string;
  count: number;
  amount: number;
};

/** Best-selling models in the month, by phones sold then by amount. */
export function topModels(
  items: readonly {
    label: string;
    price: number | string;
    qty?: number | string | null | undefined;
  }[],
  limit = 5,
): TopModelRow[] {
  const map = new Map<string, { count: number; amount: number }>();
  for (const item of items) {
    const g = map.get(item.label) ?? { count: 0, amount: 0 };
    g.count += lineQty(item);
    g.amount += Number(item.price);
    map.set(item.label, g);
  }
  return [...map.entries()]
    .map(([label, g]) => ({ label, count: g.count, amount: g.amount }))
    .sort((a, b) => b.count - a.count || b.amount - a.amount)
    .slice(0, limit);
}

// ---------------------------------------------------------------------------
// P&L (slide 6)
// ---------------------------------------------------------------------------

export type MonthlyPL = {
  revenue: number;
  cogs: number;
  grossProfit: number;
  expenses: number;
  /** Accrued-basis net profit — identical to the provisional profit line. */
  netProfit: number;
};

/** Full P&L: revenue − COGS = gross profit; gross − expenses = net profit. */
export function buildMonthlyPL(o: { revenue: number; cogs: number; expenses: number }): MonthlyPL {
  const grossProfit = o.revenue - o.cogs;
  return {
    revenue: o.revenue,
    cogs: o.cogs,
    grossProfit,
    expenses: o.expenses,
    netProfit: grossProfit - o.expenses,
  };
}

// ---------------------------------------------------------------------------
// Period totals — light previous-period comparison (Worker 2)
// ---------------------------------------------------------------------------

/** The two figures a previous-period comparison needs: nothing else. */
export type PeriodTotals = {
  /** Σ total over non-returned sales in the period (H-6 headline). */
  salesTotal: number;
  /** Σ income transactions in the period, every method (cashFlow.moneyIn). */
  cashCollected: number;
};

export type PeriodSaleTotalRow = {
  total: number | string;
  status: string;
};

export type PeriodTxRow = {
  kind: string;
  amount: number | string;
};

/**
 * Σ total over non-returned sales — the same figure as
 * aggregatePeriodSales' `total` (netSalesBreakdown), without the
 * sale_items join, buckets or splits. Returned sales are excluded.
 */
export function aggregatePeriodSalesTotal(sales: readonly PeriodSaleTotalRow[]): number {
  return sales.filter((s) => s.status !== "returned").reduce((a, s) => a + Number(s.total), 0);
}

/**
 * Σ income transactions — the same figure as aggregateMonthCashFlow's
 * `moneyIn`. Expense rows are ignored.
 */
export function aggregatePeriodCashCollected(tx: readonly PeriodTxRow[]): number {
  return tx.filter((t) => t.kind === "income").reduce((a, t) => a + Number(t.amount), 0);
}

/**
 * Light previous-period totals for one branch + one month: two narrow
 * selects only (sales "id,total,paid,status", transactions
 * "kind,amount") — no sale_items, stock, dues or expenses, so this
 * costs a fraction of a full fetchMonthlyBranchData. Mirrors exactly
 * the two figures the deck compares: sales.total and
 * cashFlow.moneyIn.
 */
export async function fetchPeriodTotals(
  branchId: string,
  month: MonthString,
): Promise<PeriodTotals> {
  const range = monthRange(month);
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

// ---------------------------------------------------------------------------
// Fetch — one branch + one month, direct Supabase reads, no cache.
// ---------------------------------------------------------------------------

/** Dues extras: dp obligations, write-offs, supplier opening net,
 * actual partner cash received in the period. */
async function fetchDuesExtras(branchId: string, range: PeriodRange) {
  const [obligations, writeoffRes, suppliers, openingAllocs, ledger] = await Promise.all([
    fetchAllPages(
      supabase
        .from("customer_due_obligations" as never)
        .select("sale_id,customer_id,amount,paid_now_amount")
        .eq("branch_id", branchId),
      1000,
      { tiebreaker: "id" },
    ).catch(() => [] as unknown[]),
    (
      supabase as unknown as {
        rpc: (
          n: string,
          a: Record<string, unknown>,
        ) => Promise<{
          data: { sale_id: string; written_off: number | string }[] | null;
          error: Error | null;
        }>;
      }
    ).rpc("customer_credit_writeoffs", { _branch: branchId }),
    fetchAllPages(
      supabase
        .from("suppliers")
        .select("id,branch_id,opening_payable")
        .or(`branch_id.eq.${branchId},branch_id.is.null`),
      1000,
      { tiebreaker: "id" },
    ).catch(() => [] as unknown[]),
    fetchAllPages(
      supabase
        .from("supplier_entry_allocations" as never)
        .select("amount,supplier_account_entries(supplier_id,status,branch_id)")
        .eq("allocation_type", "opening"),
      1000,
      { tiebreaker: "id" },
    ).catch(() => [] as unknown[]),
    fetchAllPages(
      supabase
        .from("finance_partner_ledger")
        .select("amount")
        .eq("branch_id", branchId)
        .eq("kind", "received")
        .gte("created_at", range.startIso)
        .lte("created_at", range.endIso),
      1000,
      { tiebreaker: "id" },
    ).catch(() => [] as unknown[]),
  ]);
  const writeoffsBySale = new Map<string, number>();
  for (const row of writeoffRes.data ?? []) {
    writeoffsBySale.set(row.sale_id, Number(row.written_off ?? 0));
  }
  const supplierIds = new Set((suppliers as { id: string }[]).map((x) => x.id));
  const openingAllocated = (
    openingAllocs as {
      amount: number | string;
      supplier_account_entries?: {
        supplier_id?: string;
        status?: string;
        branch_id?: string | null;
      } | null;
    }[]
  )
    .filter(
      (a) =>
        a.supplier_account_entries?.status === "cleared" &&
        supplierIds.has(a.supplier_account_entries?.supplier_id ?? "") &&
        (a.supplier_account_entries?.branch_id == null ||
          a.supplier_account_entries?.branch_id === branchId),
    )
    .reduce((a, x) => a + Number(x.amount), 0);
  const supplierOpeningPayable = Math.max(
    (suppliers as { opening_payable: number | string }[]).reduce(
      (a, x) => a + Number(x.opening_payable ?? 0),
      0,
    ) - openingAllocated,
    0,
  );
  return {
    dpObligations: obligations as unknown as DuesDpObligationRow[],
    writeoffsBySale,
    supplierOpeningPayable,
    partnerLedgerReceived: (ledger as { amount: number | string }[]).reduce(
      (a, x) => a + Number(x.amount),
      0,
    ),
  };
}

/** Every figure a period deck shows for one branch + one range (a month or a year). */
export type PeriodBranchData = {
  branchId: string;
  range: PeriodRange;
  sales: PeriodSalesAgg;
  /** Same labelled split as the daily profit (computeDailyProfit). */
  profit: DailyProfit;
  purchases: { count: number; total: number; paid: number };
  expenses: ExpensesAgg;
  cashFlow: MonthCashFlow;
  /** The day the opening figure comes from (null when no record exists). */
  openingDay: string | null;
  /** False when no daily_cash record exists on or before period start. */
  openingKnown: boolean;
  dues: MonthDues;
  stock: MonthStock;
  slow: SlowStockRow[];
  top: TopModelRow[];
};

export type MonthlyBranchData = {
  branchId: string;
  month: MonthString;
  range: MonthRange;
  sales: MonthSalesAgg;
  /** Same labelled split as the daily profit (computeDailyProfit). */
  profit: DailyProfit;
  purchases: { count: number; total: number; paid: number };
  expenses: ExpensesAgg;
  cashFlow: MonthCashFlow;
  /** The day the opening figure comes from (null when no record exists). */
  openingDay: string | null;
  /** False when no daily_cash record exists on or before month start. */
  openingKnown: boolean;
  dues: MonthDues;
  stock: MonthStock;
  slow: SlowStockRow[];
  top: TopModelRow[];
};

const productLabel = (
  p?: {
    brand?: string | null;
    model?: string | null;
    variant?: string | null;
  } | null,
) => (p ? `${p.brand ?? ""} ${p.model ?? ""}${p.variant ? " " + p.variant : ""}`.trim() : "—");

/**
 * Opening cash for a period. An exact period-start record wins.
 * Otherwise the last earlier record's opening plus every cash-
 * method flow from that day up to (not including) period start —
 * i.e. that record's closing carried forward. Using the stale
 * opening alone understated opening whenever days were skipped.
 */
export function openingCashForPeriod(o: {
  record: { day: string; opening_cash: number | string } | null | undefined;
  periodStart: string;
  /** Cash-method net flow in [record.day, periodStart). */
  cashNetSinceRecord?: number;
}): { opening: number; known: boolean } {
  if (!o.record) return { opening: 0, known: false };
  const opening = Number(o.record.opening_cash);
  if (o.record.day >= o.periodStart) return { opening, known: true };
  return { opening: opening + (o.cashNetSinceRecord ?? 0), known: true };
}

/**
 * Every figure a period deck shows for one branch + one range (a month
 * or a year). Parallel reads; each is the same source the matching app
 * screen already trusts (Reports for sales/COGS, the transactions
 * ledger for cash, stock_reconciliation for movement, the expenses book
 * for categories). Throws on any RPC/query error so the deck shows the
 * failure instead of silently wrong numbers. `bucketBy` groups the
 * sales chart by Dhaka day ("day", monthly deck) or by month ("month",
 * yearly deck).
 */
export async function fetchPeriodBranchData(
  branchId: string,
  range: PeriodRange,
  bucketBy: "day" | "month",
): Promise<PeriodBranchData> {
  const [salesRows, purchasesToDate, expensesRows, txRows, openingRows, reconRows] =
    await Promise.all([
      fetchAllPages(
        supabase
          .from("sales")
          .select(
            "id,total,paid,status,sale_type,created_at,sale_items(price,qty,unit_cost,item_id,product_id,products(brand,model,variant),inventory_items(id,products(brand,model,variant)))",
          )
          .eq("branch_id", branchId)
          .gte("created_at", range.startIso)
          .lte("created_at", range.endIso)
          .order("created_at", { ascending: false }),
        1000,
        { tiebreaker: "id" },
      ),
      fetchAllPages(
        supabase
          .from("purchases")
          .select("id,total,paid,returned,created_at")
          .eq("branch_id", branchId)
          .lte("created_at", range.endIso)
          .order("created_at", { ascending: false }),
        1000,
        { tiebreaker: "id" },
      ),
      fetchAllPages(
        supabase
          .from("expenses")
          .select("category,amount")
          .eq("branch_id", branchId)
          .eq("status", "approved")
          .gte("expense_date", range.start)
          .lte("expense_date", range.end),
        1000,
        { tiebreaker: "id" },
      ),
      fetchAllPages(
        supabase
          .from("transactions")
          .select("kind,amount,method,category")
          .eq("branch_id", branchId)
          .gte("created_at", range.startIso)
          .lte("created_at", range.endIso),
        1000,
        { tiebreaker: "id" },
      ),
      supabase
        .from("daily_cash_records")
        .select("day,opening_cash")
        .eq("branch_id", branchId)
        .lte("day", range.start)
        .order("day", { ascending: false })
        .limit(1),
      supabase.rpc("stock_reconciliation", {
        _branch: branchId,
        _from: range.start,
        _to: range.end,
      }),
    ]);
  if (openingRows.error) throw openingRows.error;
  if (reconRows.error) throw reconRows.error;

  // COGS costs merged from the inventory_item_costs RPC (0091); boss
  // roles are all can_see_cost.
  const sales = await mergeSaleItemCosts(salesRows as unknown as MonthSaleRow[]);
  const saleIds = sales.map((s) => s.id);

  // Finance cases for the month's sales (partner split) + all cases up to
  // month-end (dues as-of), sales up to month-end (dues as-of), and the
  // stock lists. These depend on the first batch, so they run second.
  const [monthCases, duesSales, duesCases, duesPlans, duesInstallments, stockItems, reconProducts] =
    await Promise.all([
      saleIds.length > 0
        ? fetchAllPages(
            supabase
              .from("finance_cases")
              .select("id,sale_id,amount,status,created_at,settled_at")
              .in("sale_id", saleIds),
            1000,
            { tiebreaker: "id" },
          )
        : Promise.resolve([] as unknown[]),
      fetchAllPages(
        supabase
          .from("sales")
          .select("id,customer_id,total,paid,status,sale_type,created_at")
          .eq("branch_id", branchId)
          .lte("created_at", range.endIso),
        1000,
        { tiebreaker: "id" },
      ),
      fetchAllPages(
        supabase
          .from("finance_cases")
          .select("sale_id,amount,status,created_at,settled_at")
          .eq("branch_id", branchId)
          .lte("created_at", range.endIso),
        1000,
        { tiebreaker: "id" },
      ),
      fetchAllPages(
        supabase
          .from("installment_plans")
          .select("id,customer_id,created_at,status")
          .eq("branch_id", branchId)
          .lte("created_at", range.endIso),
        1000,
        { tiebreaker: "id" },
      ),
      fetchAllPages(
        supabase
          .from("installments")
          .select("plan_id,amount,paid_amount,cancelled")
          .eq("branch_id", branchId),
        1000,
        { tiebreaker: "id" },
      ),
      fetchAllPages(
        supabase
          .from("inventory_items")
          .select("id,product_id,created_at")
          .eq("branch_id", branchId)
          .eq("status", "in_stock")
          .lte("created_at", range.endIso),
        1000,
        { tiebreaker: "id" },
      ),
      (() => {
        const productIds = [
          ...new Set((reconRows.data ?? []).map((r) => (r as StockReconRow).product_id)),
        ];
        return productIds.length > 0
          ? fetchAllPages(
              supabase.from("products").select("id,brand,model,variant").in("id", productIds),
              1000,
              { tiebreaker: "id" },
            )
          : Promise.resolve([] as unknown[]);
      })(),
    ]);

  const recon = (reconRows.data ?? []) as unknown as StockReconRow[];
  // Current product costs from the product_costs RPC (0091) — the
  // products.purchase_price column itself is no longer selectable.
  const productCosts = await fetchProductCosts(
    (reconProducts as { id: string }[]).map((p) => p.id),
  );
  const productLabels = new Map<string, string>(
    (reconProducts as { id: string; brand: string; model: string; variant: string | null }[]).map(
      (p) => [p.id, productLabel(p)],
    ),
  );

  const caseSaleIds = livePartnerSaleIds(
    monthCases as { sale_id: string | null; status: string }[],
  );
  const salesAgg = aggregatePeriodSales(
    sales,
    caseSaleIds,
    bucketBy === "day"
      ? (s) => dhakaDate(new Date(s.created_at))
      : (s) => dhakaDate(new Date(s.created_at)).slice(0, 7),
    monthCases as unknown as PartnerCaseRow[],
  );

  const purchasesMonth = (purchasesToDate as DuesPurchaseRow[]).filter(
    (p) => p.created_at >= range.startIso,
  );
  const purchases = aggregatePurchases(
    purchasesMonth.map((p) => ({ total: p.total, paid: p.paid })),
  );
  const expenses = aggregateExpenses(expensesRows as MonthExpenseRow[]);

  const openingRow = (openingRows.data ?? [])[0] as
    { day: string; opening_cash: number | string } | undefined;
  // Stale opening record: carry its closing forward with the cash
  // flows between that day and period start.
  let cashNetSinceRecord = 0;
  if (openingRow && openingRow.day < range.start) {
    const gapTx = await fetchAllPages(
      supabase
        .from("transactions")
        .select("kind,amount")
        .eq("branch_id", branchId)
        .eq("method", "cash")
        .gte("created_at", dhakaDayStartIso(openingRow.day))
        .lt("created_at", range.startIso),
      1000,
      { tiebreaker: "id" },
    );
    cashNetSinceRecord = gapTx.reduce(
      (a, t) => a + (t.kind === "income" ? Number(t.amount) : -Number(t.amount)),
      0,
    );
  }
  const opening = openingCashForPeriod({
    record: openingRow,
    periodStart: range.start,
    cashNetSinceRecord,
  });
  const cashFlow = aggregateMonthCashFlow({
    opening: opening.opening,
    tx: txRows as MonthTxRow[],
  });

  const dues = aggregateMonthDues({
    sales: duesSales as unknown as DuesSaleRow[],
    cases: duesCases as unknown as DuesCaseRow[],
    purchases: purchasesToDate as unknown as DuesPurchaseRow[],
    plans: duesPlans as unknown as DuesPlanRow[],
    installments: duesInstallments as unknown as DuesInstallmentRow[],
    monthEndIso: range.endIso,
    monthStartIso: range.startIso,
    ...(await fetchDuesExtras(branchId, range)),
  });

  const stock = aggregateMonthStock({ recon, productCosts });

  const slow = slowStock(
    (stockItems as { product_id: string; created_at: string }[]).map((i) => ({
      label: productLabels.get(i.product_id) ?? "—",
      created_at: i.created_at,
    })),
    range.end,
  );

  const top = topModels(
    sales
      .filter((s) => s.status !== "returned")
      .flatMap((s) =>
        (s.sale_items ?? []).map((item) => ({
          label: lineProductLabel(item),
          price: item.price,
          qty: item.qty,
        })),
      ),
  );

  return {
    branchId,
    range,
    sales: salesAgg,
    profit: computeDailyProfit({
      salesTotal: salesAgg.total,
      cashCollected: cashFlow.moneyIn,
      cogs: salesAgg.cogs,
      expenses: cashFlow.profitExpenses,
    }),
    purchases,
    expenses,
    cashFlow,
    openingDay: openingRow?.day ?? null,
    openingKnown: opening.known,
    dues,
    stock,
    slow,
    top,
  };
}

/** Every figure the monthly deck shows for one branch + one month. */
export async function fetchMonthlyBranchData(
  branchId: string,
  month: MonthString,
): Promise<MonthlyBranchData> {
  const range = monthRange(month);
  const p = await fetchPeriodBranchData(branchId, range, "day");
  const { byBucket, ...salesRest } = p.sales;
  return {
    branchId,
    month,
    range,
    sales: {
      ...salesRest,
      byDay: byBucket.map((b) => ({ day: b.label, total: b.total, count: b.count })),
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

// ---------------------------------------------------------------------------
// Manager shop report — monthly (sales / cash / dues ONLY)
// ---------------------------------------------------------------------------

/**
 * Manager mode, monthly: same rule as the daily manager fetch — the
 * sales select has NO inventory_items join, so no purchase_price, no
 * COGS and no profit ever reach a manager's client. No purchases, no
 * expenses, no stock reads. Cash collected is Σ income transactions
 * for the month (every method). Dues reuse aggregateMonthDues with an
 * empty purchases list, so no supplier dues are ever computed — the
 * manager sees customer dues and the partner receivable only.
 */
export type ManagerMonthSaleRow = {
  id: string;
  total: number | string;
  paid: number | string;
  status: string;
  sale_type: string;
  created_at: string;
  sale_items?:
    readonly { price: number | string; qty?: number | string | null | undefined }[] | null;
};

export type ManagerMonthSales = {
  /** Σ total over non-returned sales — includes partner receivables (H-6 headline). */
  total: number;
  /** Σ paid — cash / down payments actually collected at sale time. */
  paid: number;
  /** Σ (total − paid) — partner receivable created this month. */
  receivable: number;
  count: number;
  phones: number;
  /** Cash sales (sale_type cash, no finance case). */
  cash: number;
  /** Partner-financed sales (a finance case exists for the sale). */
  partner: number;
  /** Kisti sales (sale_type installment). */
  kisti: number;
  /** Customer due sales (বাকি, sale_type customer_credit). */
  due: number;
  /** Retailer credit sales. */
  retailer: number;
  /** Sold units with zero/unknown cost — profit is overstated. */
  zeroCostUnits: number;
  /** Sales per Dhaka day, ascending. */
  byDay: { day: string; total: number; count: number }[];
};

/**
 * One month's sales for a manager, split cash / partner / kisti. A sale
 * with a finance case counts under `partner` even when its sale_type is
 * 'installment' (H-9). There is deliberately NO cogs field here.
 */
export function aggregateManagerMonthSales(
  sales: readonly ManagerMonthSaleRow[],
  caseSaleIds: ReadonlySet<string>,
  cases?: readonly PartnerCaseRow[],
): ManagerMonthSales {
  const base = aggregateManagerDailySales(sales, cases);
  const active = sales.filter((s) => s.status !== "returned");
  let cash = 0;
  let partner = 0;
  let kisti = 0;
  let due = 0;
  let retailer = 0;
  const bucketMap = new Map<string, { total: number; count: number }>();
  for (const s of active) {
    const total = Number(s.total);
    // caseSaleIds = live (pending/settled) cases only; বাকি and
    // retailer credit are never cash.
    const kind = saleKindFor(s.sale_type, caseSaleIds.has(s.id));
    if (kind === "partner") partner += total;
    else if (kind === "kisti") kisti += total;
    else if (kind === "due") due += total;
    else if (kind === "retailer") retailer += total;
    else cash += total;
    const label = dhakaDate(new Date(s.created_at));
    const b = bucketMap.get(label) ?? { total: 0, count: 0 };
    b.total += total;
    b.count += 1;
    bucketMap.set(label, b);
  }
  return {
    ...base,
    cash,
    partner,
    kisti,
    due,
    retailer,
    zeroCostUnits: 0,
    byDay: [...bucketMap.entries()]
      .map(([day, v]) => ({ day, total: v.total, count: v.count }))
      .sort((a, b) => (a.day < b.day ? -1 : 1)),
  };
}

export type ManagerMonthDues = {
  /** Legacy kisti dues only (H-9 decision A) — what customers themself owe. */
  customerDues: number;
  customersOwing: number;
  partner: {
    /** What partners still owe us at month-end (pending cases). */
    receivable: number;
    /** Settled within this month (C-H2). */
    collected: number;
    /** Pending at month-end. */
    pending: number;
  };
};

/** Every figure a manager's monthly report shows for one branch + one month. */
export type ManagerMonthlyData = {
  branchId: string;
  month: MonthString;
  range: MonthRange;
  sales: ManagerMonthSales;
  /** All money in this month, every method (Σ income transactions). */
  cashCollected: number;
  dues: ManagerMonthDues;
};

/** Every figure a manager's monthly report shows for one branch + one month. */
export async function fetchManagerMonthlyBranchData(
  branchId: string,
  month: MonthString,
): Promise<ManagerMonthlyData> {
  const range = monthRange(month);
  const [salesRows, txRows] = await Promise.all([
    fetchAllPages(
      supabase
        .from("sales")
        .select("id,total,paid,status,sale_type,created_at,sale_items(price,qty)")
        .eq("branch_id", branchId)
        .gte("created_at", range.startIso)
        .lte("created_at", range.endIso)
        .order("created_at", { ascending: false }),
      1000,
      { tiebreaker: "id" },
    ),
    fetchAllPages(
      supabase
        .from("transactions")
        .select("kind,amount,method,category")
        .eq("branch_id", branchId)
        .gte("created_at", range.startIso)
        .lte("created_at", range.endIso),
      1000,
      { tiebreaker: "id" },
    ),
  ]);

  const sales = salesRows as unknown as ManagerMonthSaleRow[];
  const saleIds = sales.map((s) => s.id);

  // Finance cases for the month's sales (partner split) + the dues
  // as-of inputs. These depend on the first batch, so they run second.
  const [monthCases, duesSales, duesCases, duesPlans, duesInstallments] = await Promise.all([
    saleIds.length > 0
      ? fetchAllPages(
          supabase
            .from("finance_cases")
            .select("id,sale_id,amount,status,created_at,settled_at")
            .in("sale_id", saleIds),
          1000,
          { tiebreaker: "id" },
        )
      : Promise.resolve([] as unknown[]),
    fetchAllPages(
      supabase
        .from("sales")
        .select("id,customer_id,total,paid,status,sale_type,created_at")
        .eq("branch_id", branchId)
        .lte("created_at", range.endIso),
      1000,
      { tiebreaker: "id" },
    ),
    fetchAllPages(
      supabase
        .from("finance_cases")
        .select("sale_id,amount,status,created_at,settled_at")
        .eq("branch_id", branchId)
        .lte("created_at", range.endIso),
      1000,
      { tiebreaker: "id" },
    ),
    fetchAllPages(
      supabase
        .from("installment_plans")
        .select("id,customer_id,created_at,status")
        .eq("branch_id", branchId)
        .lte("created_at", range.endIso),
      1000,
      { tiebreaker: "id" },
    ),
    fetchAllPages(
      supabase
        .from("installments")
        .select("plan_id,amount,paid_amount,cancelled")
        .eq("branch_id", branchId),
      1000,
      { tiebreaker: "id" },
    ),
  ]);

  const caseSaleIds = livePartnerSaleIds(
    monthCases as { sale_id: string | null; status: string }[],
  );
  const salesAgg = aggregateManagerMonthSales(
    sales,
    caseSaleIds,
    monthCases as unknown as PartnerCaseRow[],
  );

  // Cash collected: income transactions only. No expense, purchase or
  // stock figure is read here at all.
  const cashCollected = (txRows as MonthTxRow[])
    .filter((t) => t.kind === "income")
    .reduce((a, t) => a + Number(t.amount), 0);

  const extras = await fetchDuesExtras(branchId, range);
  const dues = aggregateMonthDues({
    sales: duesSales as unknown as DuesSaleRow[],
    cases: duesCases as unknown as DuesCaseRow[],
    // No purchases are read for a manager, so supplier dues are never
    // computed — the manager sees customer + partner dues only.
    purchases: [],
    plans: duesPlans as unknown as DuesPlanRow[],
    installments: duesInstallments as unknown as DuesInstallmentRow[],
    monthEndIso: range.endIso,
    monthStartIso: range.startIso,
    dpObligations: extras.dpObligations,
    writeoffsBySale: extras.writeoffsBySale,
    partnerLedgerReceived: extras.partnerLedgerReceived,
  });

  return {
    branchId,
    month,
    range,
    sales: salesAgg,
    cashCollected,
    dues: {
      customerDues: dues.customerDues,
      customersOwing: dues.customersOwing,
      partner: dues.partner,
    },
  };
}
