import { supabase } from "@/integrations/supabase/client";
import { dhakaDate, dhakaDayEndIso, dhakaDayStartIso } from "@/lib/date";
import { fetchAllPages, untypedFrom } from "@/lib/paginated-query";
import { netSalesBreakdown, type PartnerCaseRow } from "@/lib/sales-breakdown";
import { fetchItemCosts } from "@/lib/cost";
import { dailyCashRow } from "@/lib/daily-cash-row";
import { cappedPartnerPending, isZeroCostLine, lineCost, lineQty } from "@/lib/report-math";

/**
 * Boss dashboard — Phase 1 data layer (daily screens only).
 *
 * Everything here is fetched with DIRECT Supabase calls and held in plain
 * component state — never useQuery / the persisted TanStack cache. The
 * audit's H-1 fix showed the IndexedDB-persisted cache keeps money rows
 * for up to 7 days, so a boss screen built on it could show yesterday's
 * (or last week's) figures as today's. The IMEI page (src/lib/imei-detail.ts)
 * set the pattern: direct fetch, no cache key, refresh re-fetches.
 *
 * All day boundaries are Dhaka calendar days (Asia/Dhaka, M-8): the server
 * runs in UTC, so `dhakaDayStartIso`/`dhakaDayEndIso` build the range in a
 * timezone-independent way — a boss phone in another timezone buckets the
 * same sales as a Dhaka device.
 *
 * Branch lists ALWAYS come from the `branches` table — branch names and
 * counts are never hardcoded. The dealer house is flagged by
 * `branches.is_dealer_house` (migration 0043); see isDealerHouseBranch.
 *
 * Profit is two numbers on purpose (boss decision 2026-12-05):
 * - provisional = sales (incl. partner receivables, accrued) − COGS − expenses
 * - confirmed   = cash actually collected today − COGS − expenses
 * A partner sale counts in full on the provisional line the day it is made,
 * and only its down payment (plus later settlements, when they arrive) on
 * the confirmed line. Both lines subtract the same COGS — the purchase
 * price of the phones sold today (Reports computes profit the same way:
 * item price − inventory_items.purchase_price) — and the same expenses.
 */

// ---------------------------------------------------------------------------
// Branch helpers
// ---------------------------------------------------------------------------

export type BossBranch = {
  id: string;
  name: string;
  brand: string | null;
  is_dealer_house: boolean;
  active: boolean;
};

/** The minimal branch reference the daily screens take as a prop. */
export type BossBranchRef = {
  id: string;
  name: string;
  /** Brand the shop sells (from branches.brand); null for the dealer house. */
  brand?: string | null;
};

/**
 * The dealer house is the branch with `is_dealer_house` set — never a
 * name match. Konabari is the current one, but the flag is what decides
 * which screens a branch gets, so a renamed or second house just works.
 */
export function isDealerHouseBranch(
  b: { is_dealer_house?: boolean | null } | null | undefined,
): boolean {
  return !!b && !!b.is_dealer_house;
}

/** Pick the screen kind for a branch: dealer house gets 3 screens, a brand shop gets 1. */
export function bossScreenKind(
  b: { is_dealer_house?: boolean | null } | null | undefined,
): "dealer-house" | "brand-shop" {
  return isDealerHouseBranch(b) ? "dealer-house" : "brand-shop";
}

/** All active branches, dealer house first — the boss's branch list. Never hardcoded. */
export async function fetchBossBranches(): Promise<BossBranch[]> {
  const rows = await fetchAllPages(
    supabase
      .from("branches")
      .select("id,name,brand,is_dealer_house,active")
      .eq("active", true)
      .order("is_dealer_house", { ascending: false })
      .order("name"),
    1000,
    { tiebreaker: "id" },
  );
  return rows.map((b) => ({
    id: b.id as string,
    name: b.name as string,
    brand: (b.brand as string | null) ?? null,
    is_dealer_house: !!(b.is_dealer_house as boolean | null),
    active: true,
  }));
}

// ---------------------------------------------------------------------------
// Dhaka date helpers
// ---------------------------------------------------------------------------

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Weekday of a YYYY-MM-DD Dhaka date, computed in UTC so the device timezone cannot shift it. */
export function dhakaWeekday(day: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day ?? "");
  if (!m) return "";
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return WEEKDAYS[d.getUTCDay()] ?? "";
}

/** "Sat, 5 Dec 2026" for a YYYY-MM-DD Dhaka date. */
export function formatDhakaDate(day: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day ?? "");
  if (!m) return day;
  return `${dhakaWeekday(day).slice(0, 3)}, ${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? ""} ${m[1]}`;
}

/** Today's Dhaka date (YYYY-MM-DD). */
export function bossToday(): string {
  return dhakaDate();
}

// ---------------------------------------------------------------------------
// Pure aggregates (unit-tested in src/test/boss-daily.test.ts)
// ---------------------------------------------------------------------------

export type DailySaleItemRow = {
  price: number | string;
  /** Quantity/button/accessory lines: pieces on the line (IMEI = 1). */
  qty?: number | string | null;
  /** Quantity lines only: cost per piece. Never fetched for managers. */
  unit_cost?: number | string | null;
  item_id?: string | null;
  product_id?: string | null;
  products?: { brand?: string | null; model?: string | null; variant?: string | null } | null;
  inventory_items?: {
    id?: string;
    /** Merged from the inventory_item_costs RPC (0091), never selected. */
    purchase_price?: number | string | null;
    products?: { brand?: string | null; model?: string | null; variant?: string | null } | null;
  } | null;
};

/**
 * Merge item costs into sale rows fetched without purchase_price (the
 * column is revoked from authenticated, 0091). Boss roles are all
 * can_see_cost, so the RPC returns every row; a caller without the role
 * gets an empty map and COGS of 0 rather than an error. Shared by the
 * daily and monthly boss fetches so COGS is computed identically.
 */
export async function mergeSaleItemCosts<T extends DailySaleRow>(sales: T[]): Promise<T[]> {
  const costs = await fetchItemCosts(
    sales.flatMap((sale) => (sale.sale_items ?? []).map((i) => i.inventory_items?.id)),
  );
  return sales.map((sale) => ({
    ...sale,
    sale_items: (sale.sale_items ?? []).map((i) => ({
      ...i,
      inventory_items: i.inventory_items
        ? {
            ...i.inventory_items,
            purchase_price: i.inventory_items.id ? costs.get(i.inventory_items.id) : undefined,
          }
        : i.inventory_items,
    })),
  }));
}

export type DailySaleRow = {
  id?: string;
  total: number | string;
  paid: number | string;
  status: string;
  sale_items?: readonly DailySaleItemRow[] | null;
};

export type DailySalesSummary = {
  /** Σ total over non-returned sales — includes partner receivables (H-6 headline). */
  total: number;
  /** Σ paid — down payments / cash actually taken at sale time. */
  paid: number;
  /** Σ (total − paid) — partner receivable created today. */
  receivable: number;
  /** Number of non-returned invoices. */
  count: number;
  /** Units sold (qty summed — a 20-pc button-phone line counts 20). */
  phones: number;
  /** Σ line cost — IMEI purchase_price + unit_cost*qty quantity lines. */
  cogs: number;
  /** Sold units with zero/unknown cost — profit is overstated. */
  zeroCostUnits: number;
};

export type DailyTotals = {
  /** Σ total over non-returned sales (netSalesBreakdown headline). */
  salesTotal: number;
  /** Money actually received that day, every method (cash-book moneyIn). */
  cashCollected: number;
};

/**
 * Light previous-day totals for the "compared with yesterday" line:
 * headline sales + cash collected, nothing else. No sale_items are
 * needed — totals need no items, so the fetch selects id/total/paid/
 * status only. A null cash row (no cash book yet) is a zero day, not
 * an error.
 */
export function aggregateDailyTotals(
  sales: readonly DailySaleRow[],
  cashRow: DailyCashRow | null | undefined,
): DailyTotals {
  return {
    salesTotal: netSalesBreakdown(sales).total,
    cashCollected: aggregateCashPosition(cashRow).moneyIn,
  };
}

/**
 * One day's sales: headline total, cash taken, partner receivable, phone
 * count and COGS. Returned sales are excluded from every figure, matching
 * netSalesBreakdown and the Dashboard/Reports queries.
 */
export function aggregateDailySales(
  sales: readonly DailySaleRow[],
  cases?: readonly PartnerCaseRow[],
): DailySalesSummary {
  const breakdown = netSalesBreakdown(sales, cases);
  const active = sales.filter((s) => s.status !== "returned");
  let phones = 0;
  let cogs = 0;
  let zeroCostUnits = 0;
  for (const s of active) {
    for (const item of s.sale_items ?? []) {
      phones += lineQty(item);
      cogs += lineCost(item);
      if (isZeroCostLine(item)) zeroCostUnits += lineQty(item);
    }
  }
  return {
    total: breakdown.total,
    paid: breakdown.paid,
    receivable: breakdown.receivable,
    count: breakdown.count,
    phones,
    cogs,
    zeroCostUnits,
  };
}

export type DailyCashRow = {
  opening_cash: number | string;
  cash_sales: number | string;
  bank_card_sales: number | string;
  mfs_sales: number | string;
  collections: number | string;
  cash_collections: number | string;
  mfs_collections: number | string;
  other_income: number | string;
  cash_other_income: number | string;
  expenses: number | string;
  cash_expenses: number | string;
  hq_deposits: number | string;
  cash_deposits: number | string;
  closing_cash: number | string;
  counted_cash: number | string | null;
  variance: number | string | null;
  balanced: boolean;
};

export type CashPosition = {
  /** Till at the start of the day (carry-forward from daily_cash_records). */
  openingCash: number;
  /** Cash actually in the drawer today: cash sales + cash kisti + cash other income. */
  cashIn: number;
  /** Cash actually out of the drawer today: cash expenses + cash HQ deposits. */
  cashOut: number;
  /** Drawer at close: opening + cashIn − cashOut (the RPC's own identity). */
  closingCash: number;
  /** All money in today, every method: sales paid + kisti collections + other income. */
  moneyIn: number;
  /** All money out today, every method: expenses + HQ deposits. */
  moneyOut: number;
  /** Today's expenses, every method (from the cash-book transactions). */
  expenses: number;
  /** Today's HQ deposits, every method. */
  hqDeposits: number;
  /** Sales paid by method, for the cash-position breakdown. */
  cashSales: number;
  bankCardSales: number;
  mfsSales: number;
  /** Kisti collected today (all methods) and its cash part. */
  collections: number;
  cashCollections: number;
  /** Other income today (incl. partner settlements of earlier sales). */
  otherIncome: number;
  countedCash: number | null;
  variance: number | null;
  balanced: boolean;
};

const ZERO_CASH: CashPosition = {
  openingCash: 0,
  cashIn: 0,
  cashOut: 0,
  closingCash: 0,
  moneyIn: 0,
  moneyOut: 0,
  expenses: 0,
  hqDeposits: 0,
  cashSales: 0,
  bankCardSales: 0,
  mfsSales: 0,
  collections: 0,
  cashCollections: 0,
  otherIncome: 0,
  countedCash: null,
  variance: null,
  balanced: false,
};

/**
 * Cash position from one `daily_cash_reconciliation` row (0024, M-15).
 * The RPC buckets the ledger by the Dhaka day and proves the closing
 * figure; this only re-labels its buckets — no money is re-added here.
 * `cashCollected` (moneyIn) is the confirmed-profit input: every taka that
 * actually arrived today, whatever method it came in by.
 */
export function aggregateCashPosition(row: DailyCashRow | null | undefined): CashPosition {
  if (!row) return { ...ZERO_CASH };
  const n = (v: number | string | null | undefined) => Number(v ?? 0);
  const cashSales = n(row.cash_sales);
  const cashCollections = n(row.cash_collections);
  const cashOtherIncome = n(row.cash_other_income);
  const cashExpenses = n(row.cash_expenses);
  const cashDeposits = n(row.cash_deposits);
  const collections = n(row.collections);
  const otherIncome = n(row.other_income);
  const expenses = n(row.expenses);
  const hqDeposits = n(row.hq_deposits);
  return {
    openingCash: n(row.opening_cash),
    cashIn: cashSales + cashCollections + cashOtherIncome,
    cashOut: cashExpenses + cashDeposits,
    closingCash: n(row.closing_cash),
    moneyIn: cashSales + n(row.bank_card_sales) + n(row.mfs_sales) + collections + otherIncome,
    moneyOut: expenses + hqDeposits,
    expenses,
    hqDeposits,
    cashSales,
    bankCardSales: n(row.bank_card_sales),
    mfsSales: n(row.mfs_sales),
    collections,
    cashCollections,
    otherIncome,
    countedCash: row.counted_cash === null ? null : n(row.counted_cash),
    variance: row.variance === null ? null : n(row.variance),
    balanced: !!row.balanced,
  };
}

export type StockReconRow = {
  product_id: string;
  brand: string;
  model: string;
  variant: string | null;
  opening: number | string;
  receive: number | string;
  transfer_in: number | string;
  transfer_out: number | string;
  sales: number | string;
  sales_return: number | string;
  purchase_return: number | string;
  damage: number | string;
  damage_restore: number | string;
  adjustment: number | string;
  closing: number | string;
  on_shelf: number | string;
};

export type StockMovementSummary = {
  opening: number;
  received: number;
  transferredIn: number;
  transferredOut: number;
  sold: number;
  returned: number;
  damaged: number;
  closing: number;
  onShelf: number;
};

/**
 * One day's stock movement, summed from the `stock_reconciliation` RPC
 * (the movement ledger, M-11 — a phone received last month and sold today
 * counts here, receipt-date counting would miss it).
 */
export function aggregateStockMovement(rows: readonly StockReconRow[]): StockMovementSummary {
  const sum = (pick: (r: StockReconRow) => number | string) =>
    rows.reduce((a, r) => a + Number(pick(r) ?? 0), 0);
  return {
    opening: sum((r) => r.opening),
    received: sum((r) => r.receive),
    transferredIn: sum((r) => r.transfer_in),
    transferredOut: sum((r) => r.transfer_out),
    sold: sum((r) => r.sales),
    returned: sum((r) => r.sales_return),
    damaged: sum((r) => r.damage),
    closing: sum((r) => r.closing),
    onShelf: sum((r) => r.on_shelf),
  };
}

export type StockOnHandRow = {
  product_id: string;
  brand: string;
  model: string;
  variant: string | null;
  qty: number | string;
  cost_value: number | string;
  retail_value: number | string;
  damaged_qty: number | string;
  damaged_cost_value: number | string;
  in_transit_qty: number | string;
  in_transit_cost_value: number | string;
};

export type StockOnHandSummary = {
  /** Sellable units right now (IMEI phones + quantity stock). */
  qty: number;
  /** Cost value (IMEI purchase_price + quantity avg_cost*qty). */
  costValue: number;
  /** Quantity/button/accessory part of qty/costValue. */
  quantityQty: number;
  quantityCostValue: number;
  /** Their retail value (Σ sale_price). */
  retailValue: number;
  damagedQty: number;
  inTransitQty: number;
};

/** Current stock totals from the `stock_on_hand` RPC (M-15). */
export function aggregateStockOnHand(rows: readonly StockOnHandRow[]): StockOnHandSummary {
  const sum = (pick: (r: StockOnHandRow) => number | string) =>
    rows.reduce((a, r) => a + Number(pick(r) ?? 0), 0);
  return {
    qty: sum((r) => r.qty),
    costValue: sum((r) => r.cost_value),
    quantityQty: 0,
    quantityCostValue: 0,
    retailValue: sum((r) => r.retail_value),
    damagedQty: sum((r) => r.damaged_qty),
    inTransitQty: sum((r) => r.in_transit_qty),
  };
}

export type CustomerDueRow = {
  customer_id: string;
  due_amount: number | string;
  overdue_amount: number | string;
  truncated?: boolean | null;
};

export type DuesSummary = {
  /** Legacy kisti dues only — the customer_dues RPC definition (H-9 decision A). */
  total: number;
  overdue: number;
  customers: number;
  /** 0106: RPC capped at 500 customers — totals are a floor. */
  truncated: boolean;
};

/** Who owes what, summed from the `customer_dues` RPC (0020). */
export function aggregateCustomerDues(rows: readonly CustomerDueRow[]): DuesSummary {
  const owing = rows.filter((r) => Number(r.due_amount) > 0);
  return {
    total: owing.reduce((a, r) => a + Number(r.due_amount), 0),
    overdue: owing.reduce((a, r) => a + Number(r.overdue_amount), 0),
    customers: owing.length,
    truncated: rows.some((r) => r.truncated === true),
  };
}

export type FinanceCaseRow = {
  id: string;
  amount: number | string;
  status: string;
  sale_id?: string | null;
  sales?: {
    total?: number | string | null;
    paid?: number | string | null;
    status?: string | null;
  } | null;
};

export type PartnerPendingSummary = {
  /** Pending finance cases — money partners still owe us (H-9: never a customer due). */
  total: number;
  count: number;
};

/** Pending partner receivable from finance_cases rows (status = 'pending'). */
export function aggregatePartnerPending(cases: readonly FinanceCaseRow[]): PartnerPendingSummary {
  // Capped per sale at total - paid (shared across cases); a
  // returned sale owes 0. Legacy rows without the linked sale
  // keep the uncapped sum.
  const capped = cappedPartnerPending(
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
  return { total: capped.amount, count: capped.count };
}

export type DailyProfitInput = {
  /** Headline sales incl. partner receivables (accrued). */
  salesTotal: number;
  /** Money actually received today, every method. */
  cashCollected: number;
  /** Purchase price of the phones sold today. */
  cogs: number;
  /** Today's expenses, every method. */
  expenses: number;
};

export type DailyProfit = {
  /**
   * Accrued view: the day's sales in full (partner receivables counted
   * as earned) minus today's COGS and expenses.
   */
  provisional: number;
  /**
   * Cash view: only money that actually arrived today minus the same
   * COGS and expenses. Lower than provisional while partner money is
   * still outstanding; catches up when settlements land.
   */
  confirmed: number;
};

/**
 * The two profit numbers. Same COGS and expenses on both lines — the
 * only difference is whether partner receivables count as earned today
 * (provisional) or only when the cash arrives (confirmed).
 */
/** Cash-book categories that are NOT profit expenses: purchase payments
 * double-count COGS, sale refunds reverse revenue already excluded,
 * reversals undo another row, and HQ deposits move cash between
 * branches. A-H4: provisional (and confirmed) profit must exclude all
 * four, even though the cash book still records the money out. */
export const PROFIT_EXCLUDED_EXPENSE_CATEGORIES: ReadonlySet<string> = new Set([
  "Purchase payment",
  "Supplier advance",
  "Sale refund",
  "Reversal",
  "HQ deposit",
  // 0106: align with acct_subledger_totals (0106) — retailer
  // refunds reverse excluded revenue, policy brand payouts are
  // pass-through, settlement reversal undoes a receipt.
  "Retailer sale refund",
  "Policy cashback (brand)",
  "Policy SR payout (brand)",
  "Policy retailer adjustment (brand)",
  "finance_settlement_reversal",
]);

export type ProfitExpenseTxRow = {
  kind: string;
  amount: number | string;
  category: string;
};

/** Σ expense transactions that count against profit (A-H4 exclusions). */
export function profitExpensesFromTransactions(tx: readonly ProfitExpenseTxRow[]): number {
  return tx
    .filter((t) => t.kind === "expense" && !PROFIT_EXCLUDED_EXPENSE_CATEGORIES.has(t.category))
    .reduce((a, t) => a + Number(t.amount), 0);
}

export function computeDailyProfit(input: DailyProfitInput): DailyProfit {
  return {
    provisional: input.salesTotal - input.cogs - input.expenses,
    confirmed: input.cashCollected - input.cogs - input.expenses,
  };
}

export type PurchaseSummary = {
  count: number;
  /** Σ total of purchases created today (stock bought, not yet necessarily paid). */
  total: number;
  /** Σ paid on those purchases today. */
  paid: number;
};

export function aggregatePurchases(
  rows: readonly { total: number | string; paid: number | string }[],
): PurchaseSummary {
  return {
    count: rows.length,
    total: rows.reduce((a, r) => a + Number(r.total), 0),
    paid: rows.reduce((a, r) => a + Number(r.paid), 0),
  };
}

export type BankTxRow = {
  id: string;
  kind: string;
  amount: number | string;
  method: string;
  category: string;
  note: string | null;
  created_at: string;
  ref_id: string | null;
};

export type BankSummary = {
  in: number;
  out: number;
  count: number;
};

/** Bank-method transactions, split in/out by kind. */
export function aggregateBankTransactions(rows: readonly BankTxRow[]): BankSummary {
  return {
    in: rows.filter((r) => r.kind === "income").reduce((a, r) => a + Number(r.amount), 0),
    out: rows.filter((r) => r.kind !== "income").reduce((a, r) => a + Number(r.amount), 0),
    count: rows.length,
  };
}

// ---------------------------------------------------------------------------
// Fetches — direct Supabase calls, no useQuery, no persisted cache.
// ---------------------------------------------------------------------------

export type DailyBranchData = {
  branchId: string;
  date: string;
  sales: DailySalesSummary;
  cash: CashPosition;
  /** Money actually received today, every method (cash-book moneyIn). */
  cashCollected: number;
  /** Partner receivable created by today's sales (== sales.receivable). */
  partnerReceivableToday: number;
  /** All pending partner cases — what partners owe us in total. */
  partnerPending: PartnerPendingSummary;
  purchases: PurchaseSummary;
  stockMovement: StockMovementSummary;
  stockOnHand: StockOnHandSummary;
  dues: DuesSummary;
  /** Expenses counted against profit (A-H4: excludes Purchase payment /
   * Sale refund / Reversal / HQ deposit cash-book rows). */
  profitExpenses: number;
  profit: DailyProfit;
};

export type DealerHouseData = DailyBranchData & {
  /** Per-product stock movement for the day (screen a). */
  stockRows: StockReconRow[];
  /** Current stock list, every product (screen c). */
  stockList: StockOnHandRow[];
  /** Bank-method transactions for the day, newest first (screen c). */
  bankTransactions: BankTxRow[];
  bank: BankSummary;
};

async function fetchSalesToday(branchId: string, date: string) {
  const rows = await fetchAllPages(
    supabase
      .from("sales")
      .select(
        "id,total,paid,status,sale_items(price,qty,unit_cost,item_id,product_id,products(brand,model,variant),inventory_items(id,products(brand,model,variant)))",
      )
      .eq("branch_id", branchId)
      .gte("created_at", dhakaDayStartIso(date))
      .lte("created_at", dhakaDayEndIso(date))
      .order("created_at", { ascending: false }),
    1000,
    { tiebreaker: "id" },
  );
  return mergeSaleItemCosts(rows as unknown as DailySaleRow[]);
}

/**
 * One branch + one Dhaka date, every figure the daily screens show.
 * Seven parallel reads; each is the same source the matching app screen
 * already trusts (Reports for sales/COGS, DailyCash's RPC for the cash
 * book, stock_reconciliation for movement, customer_dues for dues).
 */
export async function fetchDailyBranch(branchId: string, date: string): Promise<DailyBranchData> {
  const [
    salesRows,
    cashRows,
    reconRows,
    onHandRows,
    dueRows,
    caseRows,
    purchaseRows,
    txRows,
    qtyStockRows,
  ] = await Promise.all([
    fetchSalesToday(branchId, date),
    supabase.rpc("daily_cash_reconciliation", { _branch: branchId, _day: date }),
    supabase.rpc("stock_reconciliation", { _branch: branchId, _from: date, _to: date }),
    supabase.rpc("stock_on_hand", { _branch: branchId }),
    supabase.rpc("customer_dues", { _branch: branchId }),
    fetchAllPages(
      supabase
        .from("finance_cases")
        .select("id,amount,status,sale_id,sales(total,paid,status)")
        .eq("branch_id", branchId),
      1000,
      { tiebreaker: "id" },
    ),
    fetchAllPages(
      supabase
        .from("purchases")
        .select("id,total,paid")
        .eq("branch_id", branchId)
        .gte("created_at", dhakaDayStartIso(date))
        .lte("created_at", dhakaDayEndIso(date)),
      1000,
      { tiebreaker: "id" },
    ),
    // A-H4: profit expenses need the category split the cash RPC
    // bucket does not carry.
    fetchAllPages(
      supabase
        .from("transactions")
        .select("kind,amount,category")
        .eq("branch_id", branchId)
        .eq("kind", "expense")
        .gte("created_at", dhakaDayStartIso(date))
        .lte("created_at", dhakaDayEndIso(date)),
      1000,
      { tiebreaker: "id" },
    ),
    // Quantity/button/accessory stock (stock_on_hand is IMEI only).
    fetchAllPages<unknown>(
      untypedFrom(supabase, "accessory_stock")
        .select("id,qty_on_hand,qty_damaged,products(sale_price)")
        .eq("branch_id", branchId),
      1000,
      { tiebreaker: "id" },
    ).catch(() => [] as unknown[]),
  ]);
  for (const r of [cashRows, reconRows, onHandRows, dueRows]) {
    if (r.error) throw r.error;
  }

  const sales = aggregateDailySales(salesRows, caseRows as unknown as PartnerCaseRow[]);
  const cash = aggregateCashPosition(
    dailyCashRow(cashRows.data as DailyCashRow[] | DailyCashRow | null),
  );
  const stockMovement = aggregateStockMovement(
    (reconRows.data ?? []) as unknown as StockReconRow[],
  );
  const stockOnHand = aggregateStockOnHand((onHandRows.data ?? []) as StockOnHandRow[]);
  {
    const qtyRows = qtyStockRows as unknown as {
      id: string;
      qty_on_hand: number | string;
      qty_damaged: number | string;
      products?: { sale_price?: number | string | null } | null;
    }[];
    if (qtyRows.length > 0) {
      const { data: costData } = await (
        supabase as unknown as {
          rpc: (
            n: string,
            a: Record<string, unknown>,
          ) => Promise<{ data: { id: string; avg_cost: number | string }[] | null }>;
        }
      ).rpc("accessory_costs", { _ids: qtyRows.map((r) => r.id) });
      const costs = new Map((costData ?? []).map((c) => [c.id, Number(c.avg_cost ?? 0)]));
      for (const r of qtyRows) {
        const q = Number(r.qty_on_hand ?? 0);
        stockOnHand.quantityQty += q;
        stockOnHand.quantityCostValue += q * (costs.get(r.id) ?? 0);
        stockOnHand.qty += q;
        stockOnHand.costValue += q * (costs.get(r.id) ?? 0);
        stockOnHand.retailValue += q * Number(r.products?.sale_price ?? 0);
        stockOnHand.damagedQty += Number(r.qty_damaged ?? 0);
      }
    }
  }
  const dues = aggregateCustomerDues((dueRows.data ?? []) as CustomerDueRow[]);
  const partnerPending = aggregatePartnerPending(caseRows as unknown as FinanceCaseRow[]);
  const purchases = aggregatePurchases(purchaseRows as { total: number; paid: number }[]);
  const profitExpenses = profitExpensesFromTransactions(txRows as unknown as ProfitExpenseTxRow[]);

  return {
    branchId,
    date,
    sales,
    cash,
    cashCollected: cash.moneyIn,
    partnerReceivableToday: sales.receivable,
    partnerPending,
    purchases,
    stockMovement,
    stockOnHand,
    dues,
    profitExpenses,
    profit: computeDailyProfit({
      salesTotal: sales.total,
      cashCollected: cash.moneyIn,
      cogs: sales.cogs,
      expenses: profitExpenses,
    }),
  };
}

/**
 * Light previous-day totals for the "compared with yesterday" line on
 * the daily screens: headline sales + cash collected for one branch +
 * one Dhaka date. Two parallel reads; the sales select carries no
 * sale_items — totals need no items. Throws on RPC error, like
 * fetchDailyBranch; callers that must not fail the screen catch it.
 */
export async function fetchDailyTotals(branchId: string, date: string): Promise<DailyTotals> {
  const [salesRows, cashRows] = await Promise.all([
    fetchAllPages(
      supabase
        .from("sales")
        .select("id,total,paid,status")
        .eq("branch_id", branchId)
        .gte("created_at", dhakaDayStartIso(date))
        .lte("created_at", dhakaDayEndIso(date))
        .order("created_at", { ascending: false }),
      1000,
      { tiebreaker: "id" },
    ),
    supabase.rpc("daily_cash_reconciliation", { _branch: branchId, _day: date }),
  ]);
  if (cashRows.error) throw cashRows.error;
  return aggregateDailyTotals(
    salesRows as unknown as DailySaleRow[],
    dailyCashRow(cashRows.data as DailyCashRow[] | DailyCashRow | null),
  );
}

/**
 * The dealer-house daily view: the brand-shop figures plus the three
 * screens' lists — per-product movement, the full current stock list,
 * and the day's bank transactions. The stock list and bank list are
 * scoped to the house branch, never filtered by brand or category.
 */

// ---------------------------------------------------------------------------
// Manager shop report — daily (sales / cash / dues ONLY)
// ---------------------------------------------------------------------------

/**
 * Manager mode is a different fetch, not a filtered boss fetch: the
 * sales select below has NO inventory_items join, so no purchase_price
 * (and therefore no COGS and no profit) ever reaches the client for a
 * manager — the values are not hidden, they are never fetched or
 * computed. No stock RPC, no purchases read, no expenses read: the
 * manager view shows sales, cash and dues only. Branch scoping is the
 * caller's branch id (managerReportBranch in src/lib/erp.ts) plus RLS
 * and the RPCs' own can_access_branch guards.
 */
export type ManagerDailySaleRow = {
  id?: string;
  total: number | string;
  paid: number | string;
  status: string;
  sale_items?:
    readonly { price: number | string; qty?: number | string | null | undefined }[] | null;
};

export type ManagerDailySales = {
  /** Σ total over non-returned sales — includes partner receivables (H-6 headline). */
  total: number;
  /** Σ paid — down payments / cash actually taken at sale time. */
  paid: number;
  /** Σ (total − paid) — partner receivable created today. */
  receivable: number;
  /** Number of non-returned invoices. */
  count: number;
  /** Units sold (qty summed; quantity lines count their pieces). */
  phones: number;
};

/**
 * One day's sales for a manager: headline total, cash taken, partner
 * receivable and phone count. Returned sales are excluded from every
 * figure, matching netSalesBreakdown. There is deliberately NO cogs
 * field here — the aggregate never sees a purchase price.
 */
export function aggregateManagerDailySales(
  sales: readonly ManagerDailySaleRow[],
  cases?: readonly PartnerCaseRow[],
): ManagerDailySales {
  const breakdown = netSalesBreakdown(sales, cases);
  const active = sales.filter((s) => s.status !== "returned");
  let phones = 0;
  for (const s of active) for (const item of s.sale_items ?? []) phones += lineQty(item);
  return {
    total: breakdown.total,
    paid: breakdown.paid,
    receivable: breakdown.receivable,
    count: breakdown.count,
    phones,
  };
}

/** Every figure a manager's daily report shows for one branch + one day. */
export type ManagerDailyData = {
  branchId: string;
  date: string;
  sales: ManagerDailySales;
  cash: CashPosition;
  /** Money actually received today, every method (cash-book moneyIn). */
  cashCollected: number;
  /** Partner receivable created by today's sales (== sales.receivable). */
  partnerReceivableToday: number;
  /** All pending partner cases — what partners owe us in total. */
  partnerPending: PartnerPendingSummary;
  dues: DuesSummary;
};

async function fetchManagerSalesToday(branchId: string, date: string) {
  // NOTE: no inventory_items join — purchase_price must never reach a
  // manager's client. sale_items(price) is only used to count phones.
  const rows = await fetchAllPages(
    supabase
      .from("sales")
      .select("id,total,paid,status,sale_items(price,qty)")
      .eq("branch_id", branchId)
      .gte("created_at", dhakaDayStartIso(date))
      .lte("created_at", dhakaDayEndIso(date))
      .order("created_at", { ascending: false }),
    1000,
    { tiebreaker: "id" },
  );
  return rows as unknown as ManagerDailySaleRow[];
}

/**
 * One branch + one Dhaka date, manager scope: sales, cash and dues
 * only. Three parallel reads; each is the same source the boss daily
 * screen trusts (sales table, daily_cash_reconciliation RPC,
 * customer_dues RPC, pending finance_cases). No profit is computed —
 * the returned type has no profit field, so no component can render
 * one from this data.
 */
export async function fetchManagerDailyBranch(
  branchId: string,
  date: string,
): Promise<ManagerDailyData> {
  const [salesRows, cashRows, dueRows, caseRows] = await Promise.all([
    fetchManagerSalesToday(branchId, date),
    supabase.rpc("daily_cash_reconciliation", { _branch: branchId, _day: date }),
    supabase.rpc("customer_dues", { _branch: branchId }),
    fetchAllPages(
      supabase
        .from("finance_cases")
        .select("id,amount,status,sale_id,sales(total,paid,status)")
        .eq("branch_id", branchId),
      1000,
      { tiebreaker: "id" },
    ),
  ]);
  for (const r of [cashRows, dueRows]) {
    if (r.error) throw r.error;
  }

  const sales = aggregateManagerDailySales(salesRows, caseRows as unknown as PartnerCaseRow[]);
  const cash = aggregateCashPosition(
    dailyCashRow(cashRows.data as DailyCashRow[] | DailyCashRow | null),
  );
  const dues = aggregateCustomerDues((dueRows.data ?? []) as CustomerDueRow[]);
  const partnerPending = aggregatePartnerPending(caseRows as unknown as FinanceCaseRow[]);

  return {
    branchId,
    date,
    sales,
    cash,
    cashCollected: cash.moneyIn,
    partnerReceivableToday: sales.receivable,
    partnerPending,
    dues,
  };
}

export async function fetchDealerHouse(branchId: string, date: string): Promise<DealerHouseData> {
  const [base, reconRows, onHandRows, bankRows] = await Promise.all([
    fetchDailyBranch(branchId, date),
    supabase.rpc("stock_reconciliation", { _branch: branchId, _from: date, _to: date }),
    supabase.rpc("stock_on_hand", { _branch: branchId }),
    fetchAllPages(
      supabase
        .from("transactions")
        .select("id,kind,amount,method,category,note,created_at,ref_id")
        .eq("branch_id", branchId)
        .eq("method", "bank")
        .gte("created_at", dhakaDayStartIso(date))
        .lte("created_at", dhakaDayEndIso(date))
        .order("created_at", { ascending: false }),
      1000,
      { tiebreaker: "id" },
    ),
  ]);
  for (const r of [reconRows, onHandRows]) {
    if (r.error) throw r.error;
  }
  const bankTransactions = bankRows as unknown as BankTxRow[];
  return {
    ...base,
    stockRows: (reconRows.data ?? []) as unknown as StockReconRow[],
    stockList: (onHandRows.data ?? []) as StockOnHandRow[],
    bankTransactions,
    bank: aggregateBankTransactions(bankTransactions),
  };
}
