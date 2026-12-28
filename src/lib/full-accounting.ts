import { supabase } from "@/integrations/supabase/client";
import type { SupabaseClient } from "@supabase/supabase-js";

// The 0097 tables/RPCs are not in the generated Supabase types yet
// (same pattern as retailers.ts / supplier-accounts.ts).
const db = supabase as unknown as SupabaseClient;
import { fetchAllPages } from "@/lib/paginated-query";
import type { XlsxSheet } from "@/lib/xlsx";

// Full accounting system (0097), ADDITIVE ONLY. Pure report math over
// the new accounting tables plus the read-only sub-ledger totals RPC
// (acct_subledger_totals) that maps the existing cash-book / sales /
// stock / receivables / payables. No existing flow is changed.
//
// Balance identity: assets = liabilities + capital + retained. The
// existing business ran for months before capital/opening balances
// were recorded here, so any residual is shown explicitly as
// "Opening / balancing retained earnings" — entering the real
// opening capital and opening balances drives it to zero. It is
// never hidden inside another line.

const round2 = (n: number) => Math.round(n * 100) / 100;
export const acctNum = (v: number | string | null | undefined) => Number(v ?? 0) || 0;

export type AccountType = "asset" | "liability" | "equity" | "income" | "expense";

export type ChartAccount = {
  id: string;
  code: string;
  name: string;
  account_type: AccountType;
  normal_balance: "debit" | "credit";
  opening_debit: number | string;
  opening_credit: number | string;
  branch_id: string | null;
  is_system: boolean;
  is_active: boolean;
  note: string | null;
};

export type CapitalEntry = {
  id: string;
  kind: "introduced" | "drawings";
  amount: number | string;
  method: string;
  branch_id: string | null;
  entry_date: string;
  note: string | null;
};

export type FixedAsset = {
  id: string;
  name: string;
  category: string;
  branch_id: string | null;
  purchase_date: string;
  cost: number | string;
  salvage_value: number | string;
  life_months: number;
  disposed_on: string | null;
  disposal_amount: number | string;
  note: string | null;
};

export type Loan = {
  id: string;
  lender: string;
  branch_id: string | null;
  principal: number | string;
  annual_rate_pct: number | string;
  start_date: string;
  term_months: number;
  note: string | null;
};

export type LoanPayment = {
  id: string;
  loan_id: string;
  pay_date: string;
  amount: number | string;
  principal_part: number | string;
  interest_part: number | string;
  method: string;
  note: string | null;
};

export type BankAccount = {
  id: string;
  name: string;
  bank_name: string | null;
  account_no: string | null;
  branch_id: string | null;
  opening_balance: number | string;
  is_active: boolean;
  note: string | null;
};

export type BankReconciliation = {
  id: string;
  bank_account_id: string;
  statement_date: string;
  statement_balance: number | string;
  book_balance: number | string;
  difference: number | string;
  note: string | null;
};

export type JournalEntry = {
  id: string;
  voucher_no: string;
  entry_date: string;
  branch_id: string | null;
  memo: string | null;
  source: string;
};

export type JournalLine = {
  id: string;
  entry_id: string;
  account_id: string;
  debit: number | string;
  credit: number | string;
  note: string | null;
};

export type SubledgerTotals = {
  sales_revenue: number;
  sales_invoices: number;
  cogs: number;
  other_income: number;
  expenses_by_category: { category: string; total: number }[];
  expenses_total: number;
  cash_net: number;
  bank_net: number;
  mfs_net: number;
  other_method_net: number;
  inventory_cost: number;
  inventory_phones: number;
  accessory_cost: number;
  customer_receivable: number;
  customer_credit_receivable?: number;
  customer_writeoff_expense?: number;
  retailer_writeoff_expense?: number;
  policy_brand_receivable?: number;
  policy_payable?: number;
  /** 0112: branch view only — consolidated returns 0 (eliminated). */
  internal_receivable?: number;
  internal_payable?: number;
  internal_receivable_gross?: number;
  internal_payable_gross?: number;
  internal_eliminated?: number;
  internal_pending_cheque?: number;
  internal_in_transit_value?: number;
  policy_income_recognized?: number;
  accessory_revenue?: number;
  accessory_cogs?: number;
  sim_spare_revenue?: number;
  sim_spare_cogs?: number;
  sim_spare_inventory_cost?: number;
  sim_spare_units?: number;
  partner_receivable: number;
  retailer_receivable: number;
  supplier_payable: number;
  supplier_advance: number;
  purchases_period: number;
  cash_in_period: number;
  cash_out_period: number;
};

export const EMPTY_SUBLEDGER: SubledgerTotals = {
  sales_revenue: 0,
  sales_invoices: 0,
  cogs: 0,
  other_income: 0,
  expenses_by_category: [],
  expenses_total: 0,
  cash_net: 0,
  bank_net: 0,
  mfs_net: 0,
  other_method_net: 0,
  inventory_cost: 0,
  inventory_phones: 0,
  accessory_cost: 0,
  customer_receivable: 0,
  partner_receivable: 0,
  retailer_receivable: 0,
  supplier_payable: 0,
  supplier_advance: 0,
  purchases_period: 0,
  cash_in_period: 0,
  cash_out_period: 0,
};

export type AccountingData = {
  chart: ChartAccount[];
  capital: CapitalEntry[];
  assets: FixedAsset[];
  loans: Loan[];
  loanPayments: LoanPayment[];
  bankAccounts: BankAccount[];
  reconciliations: BankReconciliation[];
  journals: JournalEntry[];
  journalLines: JournalLine[];
  period: SubledgerTotals;
  allTime: SubledgerTotals;
};

export function canViewAccounting(roles: readonly string[]): boolean {
  return roles.some((r) => ["super_admin", "owner", "accountant", "auditor"].includes(r));
}
export function canManageCapital(roles: readonly string[]): boolean {
  return roles.some((r) => ["super_admin", "owner"].includes(r));
}
export function canManageBooks(roles: readonly string[]): boolean {
  return roles.some((r) => ["super_admin", "accountant"].includes(r));
}
export function isAccountingSuperAdmin(roles: readonly string[]): boolean {
  return roles.includes("super_admin");
}

// ------------------------------------------------------------ dates
const dayMs = 86_400_000;
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  return new Date(d.getTime() + n * dayMs).toISOString().slice(0, 10);
}
/** Whole calendar months from a to b (b >= a), day-of-month aware. */
export function wholeMonthsBetween(a: string, b: string): number {
  if (b < a) return 0;
  const [ay, am, ad] = a.split("-").map(Number);
  const [by, bm, bd] = b.split("-").map(Number);
  let months = (by! - ay!) * 12 + (bm! - am!);
  if (bd! < ad!) months -= 1;
  return Math.max(0, months);
}

// ------------------------------------------------------- depreciation
export function monthlyDepreciation(asset: FixedAsset): number {
  const depreciable = Math.max(0, acctNum(asset.cost) - acctNum(asset.salvage_value));
  return asset.life_months > 0 ? depreciable / asset.life_months : 0;
}

/** Accumulated straight-line depreciation as of a date (inclusive). */
export function accumulatedDepreciation(asset: FixedAsset, asOf: string): number {
  const end = asset.disposed_on && asset.disposed_on < asOf ? asset.disposed_on : asOf;
  if (end < asset.purchase_date) return 0;
  // The purchase month counts as the first month of use.
  const months = Math.min(asset.life_months, wholeMonthsBetween(asset.purchase_date, end) + 1);
  const cap = Math.max(0, acctNum(asset.cost) - acctNum(asset.salvage_value));
  return round2(Math.min(cap, monthlyDepreciation(asset) * months));
}

export function assetBookValue(asset: FixedAsset, asOf: string): number {
  if (asset.disposed_on && asset.disposed_on <= asOf) return 0;
  return round2(acctNum(asset.cost) - accumulatedDepreciation(asset, asOf));
}

export function depreciationInPeriod(
  assets: readonly FixedAsset[],
  from: string,
  to: string,
): number {
  const before = addDays(from, -1);
  return round2(
    assets.reduce(
      (sum, a) => sum + accumulatedDepreciation(a, to) - accumulatedDepreciation(a, before),
      0,
    ),
  );
}

// -------------------------------------------------------------- loans
export function loanBalance(loan: Loan, payments: readonly LoanPayment[], asOf: string): number {
  const repaid = payments
    .filter((p) => p.loan_id === loan.id && p.pay_date <= asOf)
    .reduce((s, p) => s + acctNum(p.principal_part), 0);
  return round2(Math.max(0, acctNum(loan.principal) - repaid));
}

/** Simple interest accrued on the outstanding balance for a period. */
export function loanInterestAccrued(
  loan: Loan,
  payments: readonly LoanPayment[],
  from: string,
  to: string,
): number {
  const start = loan.start_date > from ? loan.start_date : from;
  if (to < start) return 0;
  const balance = loanBalance(loan, payments, to);
  const days =
    (new Date(`${to}T00:00:00Z`).getTime() - new Date(`${start}T00:00:00Z`).getTime()) / dayMs + 1;
  return round2((balance * acctNum(loan.annual_rate_pct) * days) / (100 * 365));
}

export function interestPaidInPeriod(
  payments: readonly LoanPayment[],
  from: string,
  to: string,
): number {
  return round2(
    payments
      .filter((p) => p.pay_date >= from && p.pay_date <= to)
      .reduce((s, p) => s + acctNum(p.interest_part), 0),
  );
}

// ------------------------------------------------------------ journal
export function validateJournalLines(
  lines: readonly { account_id: string; debit: number; credit: number }[],
): string[] {
  const errors: string[] = [];
  if (lines.length < 2) errors.push("A journal entry needs at least two lines");
  let debit = 0;
  let credit = 0;
  for (const l of lines) {
    if (!l.account_id) errors.push("Every line needs an account");
    if (l.debit > 0 === l.credit > 0)
      errors.push("Each line is either a debit or a credit, not both");
    debit += l.debit;
    credit += l.credit;
  }
  if (Math.abs(debit - credit) >= 0.005 || debit <= 0)
    errors.push(`Journal must balance: debit ${round2(debit)} <> credit ${round2(credit)}`);
  return [...new Set(errors)];
}

// ------------------------------------------------------------- reports
export type ReportFilters = { from: string; to: string; branchId: string };

const inBranch = (branchId: string | null, filter: string) => !filter || branchId === filter;

export type TrialBalanceRow = {
  code: string;
  name: string;
  type: AccountType;
  debit: number;
  credit: number;
};

export type AccountingReports = {
  trialBalance: { rows: TrialBalanceRow[]; totalDebit: number; totalCredit: number };
  balanceSheet: {
    assets: { label: string; amount: number }[];
    totalAssets: number;
    liabilities: { label: string; amount: number }[];
    totalLiabilities: number;
    equity: { label: string; amount: number }[];
    totalEquity: number;
    balancingRetained: number;
    balanced: boolean;
  };
  profitLoss: {
    revenue: number;
    accessoryRevenue: number;
    accessoryCogs: number;
    otherIncome: number;
    cogs: number;
    grossProfit: number;
    expenses: { label: string; amount: number }[];
    depreciation: number;
    interest: number;
    journalNet: number;
    totalExpenses: number;
    netProfit: number;
  };
  cashFlow: {
    operating: { label: string; amount: number }[];
    operatingNet: number;
    investing: { label: string; amount: number }[];
    investingNet: number;
    financing: { label: string; amount: number }[];
    financingNet: number;
    netChange: number;
    /** Actual cash-book movement in the period (in - out). */
    cashBookChange: number;
    /** netChange sections vs cash book: non-cash capital/loan/asset
     * entries (no cash-book row) land here, never hidden. */
    reconciliationDifference: number;
  };
  equity: {
    openingCapital: number;
    introduced: number;
    drawings: number;
    netProfit: number;
    balancingRetained: number;
    /** Plug so the statement foots: opening + introduced - drawings
     * + net profit + other = closing (0106; balancingRetained alone
     * double-counted retained profit). */
    otherEquityMovements: number;
    closingEquity: number;
  };
  capitalTotals: { introduced: number; drawings: number; net: number };
  fixedAssetTotals: { cost: number; accumulated: number; bookValue: number };
  loanTotals: { principal: number; balance: number; interestPaid: number };
};

export function buildReports(data: AccountingData, filters: ReportFilters): AccountingReports {
  const { from, to, branchId } = filters;
  const capital = data.capital.filter((c) => inBranch(c.branch_id, branchId));
  const assets = data.assets.filter((a) => inBranch(a.branch_id, branchId));
  const loans = data.loans.filter((l) => inBranch(l.branch_id, branchId));
  const loanIds = new Set(loans.map((l) => l.id));
  const payments = data.loanPayments.filter((p) => loanIds.has(p.loan_id));
  const bankAccounts = data.bankAccounts.filter((b) => inBranch(b.branch_id, branchId));
  const journals = data.journals.filter((j) => inBranch(j.branch_id, branchId));
  const journalIds = new Set(journals.filter((j) => j.entry_date <= to).map((j) => j.id));
  const journalPeriodIds = new Set(
    journals.filter((j) => j.entry_date >= from && j.entry_date <= to).map((j) => j.id),
  );
  const linesTo = data.journalLines.filter((l) => journalIds.has(l.entry_id));
  const linesPeriod = data.journalLines.filter((l) => journalPeriodIds.has(l.entry_id));
  const chartById = new Map(data.chart.map((c) => [c.id, c]));
  const chartByCode = new Map(data.chart.map((c) => [c.code, c]));

  const introducedTo = capital
    .filter((c) => c.kind === "introduced" && c.entry_date <= to)
    .reduce((s, c) => s + acctNum(c.amount), 0);
  const drawingsTo = capital
    .filter((c) => c.kind === "drawings" && c.entry_date <= to)
    .reduce((s, c) => s + acctNum(c.amount), 0);
  const introducedPeriod = capital
    .filter((c) => c.kind === "introduced" && c.entry_date >= from && c.entry_date <= to)
    .reduce((s, c) => s + acctNum(c.amount), 0);
  const drawingsPeriod = capital
    .filter((c) => c.kind === "drawings" && c.entry_date >= from && c.entry_date <= to)
    .reduce((s, c) => s + acctNum(c.amount), 0);
  const openingCapital = capital
    .filter((c) => c.entry_date < from)
    .reduce((s, c) => s + (c.kind === "introduced" ? acctNum(c.amount) : -acctNum(c.amount)), 0);

  const activeAssets = assets.filter(
    (a) => a.purchase_date <= to && !(a.disposed_on && a.disposed_on <= to),
  );
  const assetCost = activeAssets.reduce((s, a) => s + acctNum(a.cost), 0);
  const accumDep = activeAssets.reduce((s, a) => s + accumulatedDepreciation(a, to), 0);
  const depreciationPeriod = depreciationInPeriod(assets, from, to);
  const depreciationAll = depreciationInPeriod(assets, "2000-01-01", to);

  const loanBalanceTotal = loans
    .filter((l) => l.start_date <= to)
    .reduce((s, l) => s + loanBalance(l, payments, to), 0);
  const interestPeriod = interestPaidInPeriod(payments, from, to);
  const interestAll = interestPaidInPeriod(payments, "2000-01-01", to);

  const bankOpening = bankAccounts.reduce((s, b) => s + acctNum(b.opening_balance), 0);

  const journalByAccount = new Map<string, number>(); // debit-positive
  for (const l of linesTo) {
    journalByAccount.set(
      l.account_id,
      (journalByAccount.get(l.account_id) ?? 0) + acctNum(l.debit) - acctNum(l.credit),
    );
  }
  let journalIncomePeriod = 0;
  let journalExpensePeriod = 0;
  for (const l of linesPeriod) {
    const acct = chartById.get(l.account_id);
    if (!acct) continue;
    if (acct.account_type === "income") journalIncomePeriod += acctNum(l.credit) - acctNum(l.debit);
    if (acct.account_type === "expense")
      journalExpensePeriod += acctNum(l.debit) - acctNum(l.credit);
  }

  // Cumulative retained profit from the sub-ledgers (all-time to `to`).
  const retainedProfit =
    data.allTime.sales_revenue +
    (data.allTime.accessory_revenue ?? 0) -
    (data.allTime.accessory_cogs ?? 0) +
    (data.allTime.sim_spare_revenue ?? 0) -
    (data.allTime.sim_spare_cogs ?? 0) +
    data.allTime.other_income -
    data.allTime.cogs -
    data.allTime.expenses_total -
    depreciationAll -
    interestAll;

  // Signed debit-positive balance per account code.
  const bal = new Map<string, number>();
  const add = (code: string, amount: number) => bal.set(code, (bal.get(code) ?? 0) + amount);
  add("1000", data.allTime.cash_net);
  add("1010", data.allTime.bank_net + bankOpening);
  add("1020", data.allTime.mfs_net + data.allTime.other_method_net);
  add("1100", data.allTime.inventory_cost);
  add("1110", data.allTime.accessory_cost + (data.allTime.sim_spare_inventory_cost ?? 0));
  add("1200", data.allTime.customer_receivable);
  add("1210", data.allTime.partner_receivable);
  add("1220", Math.max(0, data.allTime.retailer_receivable));
  add("1230", data.allTime.supplier_advance);
  add("1240", data.allTime.policy_brand_receivable ?? 0);
  // 0112 internal transfer ledger: a branch shows its receivable /
  // payable; consolidated totals arrive as 0 (eliminated server-side),
  // so internal stock movement never grosses up group assets or
  // creates revenue/profit.
  add("1250", data.allTime.internal_receivable ?? 0);
  add("1300", assetCost);
  add("1310", -accumDep);
  add("2000", -data.allTime.supplier_payable);
  add("2210", -(data.allTime.policy_payable ?? 0));
  add("2220", -(data.allTime.internal_payable ?? 0));
  add("2100", -loanBalanceTotal);
  add("3000", -introducedTo);
  add("3010", drawingsTo);
  add("3020", -retainedProfit);
  // Chart opening balances + journal lines (custom accounts included).
  for (const c of data.chart) {
    if (!inBranch(c.branch_id, branchId)) continue;
    add(c.code, acctNum(c.opening_debit) - acctNum(c.opening_credit));
  }
  for (const [accountId, amount] of journalByAccount) {
    const acct = chartById.get(accountId);
    if (acct) add(acct.code, amount);
  }
  // Retailer advance (negative receivable) is a liability.
  const retailerAdvance = Math.max(0, -data.allTime.retailer_receivable);
  if (retailerAdvance > 0) add("2200", -retailerAdvance);

  const rowsBeforePlug: TrialBalanceRow[] = [];
  for (const [code, amount] of [...bal.entries()].sort()) {
    if (Math.abs(amount) < 0.005) continue;
    const acct = chartByCode.get(code);
    rowsBeforePlug.push({
      code,
      name: acct?.name ?? code,
      type: acct?.account_type ?? "asset",
      debit: amount > 0 ? round2(amount) : 0,
      credit: amount < 0 ? round2(-amount) : 0,
    });
  }
  const debitSum = rowsBeforePlug.reduce((s, r) => s + r.debit, 0);
  const creditSum = rowsBeforePlug.reduce((s, r) => s + r.credit, 0);
  // Positive plug = extra credit needed (retained earnings);
  // negative plug = opening deficit on the debit side.
  const balancingRetained = round2(debitSum - creditSum);
  const trialRows = [...rowsBeforePlug];
  if (Math.abs(balancingRetained) >= 0.005) {
    trialRows.push({
      code: "3021",
      name: "Opening / balancing retained earnings",
      type: "equity",
      debit: balancingRetained < 0 ? -balancingRetained : 0,
      credit: balancingRetained > 0 ? balancingRetained : 0,
    });
  }
  const totalDebit = round2(trialRows.reduce((s, r) => s + r.debit, 0));
  const totalCredit = round2(trialRows.reduce((s, r) => s + r.credit, 0));

  // Balance sheet from the same signed balances.
  const assetLines: { label: string; amount: number }[] = [];
  const liabilityLines: { label: string; amount: number }[] = [];
  const equityLines: { label: string; amount: number }[] = [];
  for (const row of rowsBeforePlug) {
    const signed = row.debit - row.credit;
    if (row.type === "asset") assetLines.push({ label: row.name, amount: signed });
    else if (row.type === "liability") liabilityLines.push({ label: row.name, amount: -signed });
    else if (row.type === "equity") equityLines.push({ label: row.name, amount: -signed });
    // income/expense journal balances fold into retained via the plug
  }
  const totalAssets = round2(assetLines.reduce((s, l) => s + l.amount, 0));
  const totalLiabilities = round2(liabilityLines.reduce((s, l) => s + l.amount, 0));
  // The balance-sheet plug differs from the trial-balance plug by the
  // journal income/expense balances (in the trial balance, folded
  // into retained earnings here).
  const bsBalancingRetained = round2(
    totalAssets - totalLiabilities - equityLines.reduce((sum, l) => sum + l.amount, 0),
  );
  if (Math.abs(bsBalancingRetained) >= 0.005)
    equityLines.push({
      label: "Opening / balancing retained earnings",
      amount: bsBalancingRetained,
    });
  const totalEquity = round2(equityLines.reduce((s, l) => s + l.amount, 0));

  // P&L for the period.
  const expenses = data.period.expenses_by_category.map((e) => ({
    label: e.category,
    amount: round2(e.total),
  }));
  const accessoryRevenue = round2(data.period.accessory_revenue ?? 0);
  const accessoryCogs = round2(data.period.accessory_cogs ?? 0);
  const simSpareRevenue = round2(data.period.sim_spare_revenue ?? 0);
  const simSpareCogs = round2(data.period.sim_spare_cogs ?? 0);
  const grossProfit = round2(
    data.period.sales_revenue +
      accessoryRevenue +
      simSpareRevenue -
      data.period.cogs -
      accessoryCogs -
      simSpareCogs,
  );
  const totalExpenses = round2(
    data.period.expenses_total + depreciationPeriod + interestPeriod + journalExpensePeriod,
  );
  const netProfit = round2(
    grossProfit + data.period.other_income + journalIncomePeriod - totalExpenses,
  );

  // Cash flow for the period (direct method from the cash book).
  const assetPurchases = assets
    .filter((a) => a.purchase_date >= from && a.purchase_date <= to)
    .reduce((s, a) => s + acctNum(a.cost), 0);
  const disposalProceeds = assets
    .filter((a) => a.disposed_on && a.disposed_on >= from && a.disposed_on <= to)
    .reduce((s, a) => s + acctNum(a.disposal_amount), 0);
  const loansReceived = loans
    .filter((l) => l.start_date >= from && l.start_date <= to)
    .reduce((s, l) => s + acctNum(l.principal), 0);
  const principalRepaid = payments
    .filter((p) => p.pay_date >= from && p.pay_date <= to)
    .reduce((s, p) => s + acctNum(p.principal_part), 0);
  const operating = [
    {
      label: "Cash received (sales, collections, other income)",
      amount: round2(data.period.cash_in_period),
    },
    {
      label: "Cash paid (purchases, expenses, deposits)",
      amount: round2(-data.period.cash_out_period),
    },
  ];
  const investing = [
    { label: "Fixed assets purchased", amount: round2(-assetPurchases) },
    { label: "Fixed asset disposal proceeds", amount: round2(disposalProceeds) },
  ];
  const financing = [
    { label: "Owner capital introduced", amount: round2(introducedPeriod) },
    { label: "Owner drawings", amount: round2(-drawingsPeriod) },
    { label: "Loans received", amount: round2(loansReceived) },
    { label: "Loan principal repaid", amount: round2(-principalRepaid) },
    { label: "Loan interest paid", amount: round2(-interestPeriod) },
  ];
  const sumLines = (ls: { amount: number }[]) => round2(ls.reduce((s, l) => s + l.amount, 0));

  return {
    trialBalance: { rows: trialRows, totalDebit, totalCredit },
    balanceSheet: {
      assets: assetLines,
      totalAssets,
      liabilities: liabilityLines,
      totalLiabilities,
      equity: equityLines,
      totalEquity,
      balancingRetained: bsBalancingRetained,
      balanced: Math.abs(totalAssets - totalLiabilities - totalEquity) < 0.01,
    },
    profitLoss: {
      revenue: round2(data.period.sales_revenue),
      accessoryRevenue,
      accessoryCogs,
      otherIncome: round2(data.period.other_income),
      cogs: round2(data.period.cogs),
      grossProfit,
      expenses,
      depreciation: depreciationPeriod,
      interest: interestPeriod,
      journalNet: round2(journalIncomePeriod - journalExpensePeriod),
      totalExpenses,
      netProfit,
    },
    cashFlow: {
      operating,
      operatingNet: sumLines(operating),
      investing,
      investingNet: sumLines(investing),
      financing,
      financingNet: sumLines(financing),
      netChange: round2(sumLines(operating) + sumLines(investing) + sumLines(financing)),
      cashBookChange: round2(data.period.cash_in_period - data.period.cash_out_period),
      reconciliationDifference: round2(
        data.period.cash_in_period -
          data.period.cash_out_period -
          (sumLines(operating) + sumLines(investing) + sumLines(financing)),
      ),
    },
    equity: {
      openingCapital: round2(openingCapital),
      introduced: round2(introducedPeriod),
      drawings: round2(drawingsPeriod),
      netProfit,
      balancingRetained: bsBalancingRetained,
      otherEquityMovements: round2(
        totalEquity - (openingCapital + introducedPeriod - drawingsPeriod + netProfit),
      ),
      closingEquity: totalEquity,
    },
    capitalTotals: {
      introduced: round2(introducedTo),
      drawings: round2(drawingsTo),
      net: round2(introducedTo - drawingsTo),
    },
    fixedAssetTotals: {
      cost: round2(assetCost),
      accumulated: round2(accumDep),
      bookValue: round2(assetCost - accumDep),
    },
    loanTotals: {
      principal: round2(loans.reduce((s, l) => s + acctNum(l.principal), 0)),
      balance: round2(loanBalanceTotal),
      interestPaid: round2(interestAll),
    },
  };
}

// -------------------------------------------------------- general ledger
export type LedgerLine = {
  date: string;
  voucher: string;
  memo: string;
  debit: number;
  credit: number;
  balance: number; // debit-positive running balance
};

export function generalLedger(
  data: AccountingData,
  accountId: string,
  filters: ReportFilters,
): LedgerLine[] {
  const acct = data.chart.find((c) => c.id === accountId);
  if (!acct) return [];
  const journals = new Map(
    data.journals.filter((j) => inBranch(j.branch_id, filters.branchId)).map((j) => [j.id, j]),
  );
  const lines = data.journalLines
    .filter((l) => l.account_id === accountId && journals.has(l.entry_id))
    .map((l) => ({ line: l, entry: journals.get(l.entry_id)! }))
    .sort((a, b) =>
      a.entry.entry_date === b.entry.entry_date
        ? a.entry.voucher_no.localeCompare(b.entry.voucher_no)
        : a.entry.entry_date.localeCompare(b.entry.entry_date),
    );
  let balance = acctNum(acct.opening_debit) - acctNum(acct.opening_credit);
  const out: LedgerLine[] = [
    {
      date: filters.from,
      voucher: "Opening",
      memo: "Opening balance",
      debit: acctNum(acct.opening_debit),
      credit: acctNum(acct.opening_credit),
      balance: round2(balance),
    },
  ];
  for (const { line, entry } of lines) {
    if (entry.entry_date < filters.from) {
      balance += acctNum(line.debit) - acctNum(line.credit);
      out[0]!.balance = round2(balance);
      continue;
    }
    if (entry.entry_date > filters.to) continue;
    balance += acctNum(line.debit) - acctNum(line.credit);
    out.push({
      date: entry.entry_date,
      voucher: entry.voucher_no,
      memo: line.note || entry.memo || "",
      debit: acctNum(line.debit),
      credit: acctNum(line.credit),
      balance: round2(balance),
    });
  }
  return out;
}

// ------------------------------------------------------------- exports
export function accountingXlsxSheets(
  reports: AccountingReports,
  data: AccountingData,
  filters: ReportFilters,
): XlsxSheet[] {
  const tb = reports.trialBalance;
  const bs = reports.balanceSheet;
  const pl = reports.profitLoss;
  const cf = reports.cashFlow;
  const eq = reports.equity;
  return [
    {
      name: "Trial Balance",
      headerRow: 2,
      widths: [10, 42, 14, 16, 16],
      rows: [
        [`Trial Balance as of ${filters.to}`],
        ["Code", "Account", "Type", "Debit", "Credit"],
        ...tb.rows.map((r) => [r.code, r.name, r.type, r.debit || null, r.credit || null]),
        ["", "Total", "", tb.totalDebit, tb.totalCredit],
      ],
    },
    {
      name: "Balance Sheet",
      headerRow: 2,
      widths: [48, 18],
      rows: [
        [`Balance Sheet as of ${filters.to}`],
        ["Item", "Amount"],
        ["ASSETS", null],
        ...bs.assets.map((l) => [l.label, l.amount]),
        ["Total assets", bs.totalAssets],
        ["LIABILITIES", null],
        ...bs.liabilities.map((l) => [l.label, l.amount]),
        ["Total liabilities", bs.totalLiabilities],
        ["EQUITY", null],
        ...bs.equity.map((l) => [l.label, l.amount]),
        ["Total equity", bs.totalEquity],
        ["Liabilities + Equity", round2(bs.totalLiabilities + bs.totalEquity)],
      ],
    },
    {
      name: "Profit and Loss",
      headerRow: 2,
      widths: [48, 18],
      rows: [
        [`Profit & Loss ${filters.from} to ${filters.to}`],
        ["Item", "Amount"],
        ["Sales revenue", pl.revenue],
        ["Cost of goods sold", -pl.cogs],
        ["Gross profit", pl.grossProfit],
        ["Other income", pl.otherIncome],
        ...pl.expenses.map((e) => [e.label, -e.amount]),
        ["Depreciation", -pl.depreciation],
        ["Interest", -pl.interest],
        ["Journal income/expense (net)", pl.journalNet],
        ["Net profit", pl.netProfit],
      ],
    },
    {
      name: "Cash Flow",
      headerRow: 2,
      widths: [52, 18],
      rows: [
        [`Cash Flow ${filters.from} to ${filters.to}`],
        ["Item", "Amount"],
        ["OPERATING", null],
        ...cf.operating.map((l) => [l.label, l.amount]),
        ["Net operating", cf.operatingNet],
        ["INVESTING", null],
        ...cf.investing.map((l) => [l.label, l.amount]),
        ["Net investing", cf.investingNet],
        ["FINANCING", null],
        ...cf.financing.map((l) => [l.label, l.amount]),
        ["Net financing", cf.financingNet],
        ["Net change in cash", cf.netChange],
      ],
    },
    {
      name: "Equity",
      headerRow: 2,
      widths: [48, 18],
      rows: [
        [`Equity Statement ${filters.from} to ${filters.to}`],
        ["Item", "Amount"],
        ["Opening capital (net)", eq.openingCapital],
        ["Capital introduced", eq.introduced],
        ["Drawings", -eq.drawings],
        ["Net profit for the period", eq.netProfit],
        ["Opening / balancing retained earnings", eq.balancingRetained],
        ["Closing equity", eq.closingEquity],
      ],
    },
    {
      name: "Journal",
      headerRow: 2,
      widths: [12, 16, 10, 36, 16, 16, 30],
      rows: [
        [`Journal Register ${filters.from} to ${filters.to}`],
        ["Date", "Voucher", "Code", "Account", "Debit", "Credit", "Memo"],
        ...data.journals
          .filter(
            (j) =>
              j.entry_date >= filters.from &&
              j.entry_date <= filters.to &&
              inBranch(j.branch_id, filters.branchId),
          )
          .flatMap((j) =>
            data.journalLines
              .filter((l) => l.entry_id === j.id)
              .map((l) => {
                const acct = data.chart.find((c) => c.id === l.account_id);
                return [
                  j.entry_date,
                  j.voucher_no,
                  acct?.code ?? "",
                  acct?.name ?? "",
                  acctNum(l.debit) || null,
                  acctNum(l.credit) || null,
                  l.note || j.memo || "",
                ];
              }),
          ),
      ],
    },
  ];
}

// ---------------------------------------------------------------- fetch
async function rpcTotals(from: string, to: string, branchId: string): Promise<SubledgerTotals> {
  const { data, error } = await db.rpc("acct_subledger_totals", {
    _from: from || null,
    _to: to || null,
    _branch: branchId || null,
  });
  if (error) throw error;
  return { ...EMPTY_SUBLEDGER, ...(data as SubledgerTotals) };
}

export async function fetchAccountingData(filters: ReportFilters): Promise<AccountingData> {
  const [
    chart,
    capital,
    assets,
    loans,
    loanPayments,
    bankAccounts,
    reconciliations,
    journals,
    journalLines,
    period,
    allTime,
  ] = await Promise.all([
    fetchAllPages(db.from("chart_of_accounts").select("*").order("code")),
    fetchAllPages(db.from("capital_entries").select("*").order("entry_date")),
    fetchAllPages(db.from("fixed_assets").select("*").order("purchase_date")),
    fetchAllPages(db.from("loans").select("*").order("start_date")),
    fetchAllPages(db.from("loan_payments").select("*").order("pay_date")),
    fetchAllPages(db.from("bank_accounts").select("*").order("name")),
    fetchAllPages(db.from("bank_reconciliations").select("*").order("statement_date")),
    fetchAllPages(db.from("journal_entries").select("*").order("entry_date")),
    fetchAllPages(db.from("journal_lines").select("*")),
    rpcTotals(filters.from, filters.to, filters.branchId),
    rpcTotals("2000-01-01", filters.to, filters.branchId),
  ]);
  return {
    chart: chart as ChartAccount[],
    capital: capital as CapitalEntry[],
    assets: assets as FixedAsset[],
    loans: loans as Loan[],
    loanPayments: loanPayments as LoanPayment[],
    bankAccounts: bankAccounts as BankAccount[],
    reconciliations: reconciliations as BankReconciliation[],
    journals: journals as JournalEntry[],
    journalLines: journalLines as JournalLine[],
    period,
    allTime,
  };
}

async function rpcSave(fn: string, p: Record<string, unknown>) {
  const { data, error } = await db.rpc(fn, { p });
  if (error) throw error;
  return data as string;
}
export const saveChartAccount = (p: Record<string, unknown>) =>
  rpcSave("acct_save_chart_account", p);
export const saveCapitalEntry = (p: Record<string, unknown>) => rpcSave("acct_save_capital", p);
export const saveFixedAsset = (p: Record<string, unknown>) => rpcSave("acct_save_fixed_asset", p);
export const saveLoan = (p: Record<string, unknown>) => rpcSave("acct_save_loan", p);
export const saveLoanPayment = (p: Record<string, unknown>) => rpcSave("acct_save_loan_payment", p);
export const saveBankAccount = (p: Record<string, unknown>) => rpcSave("acct_save_bank_account", p);
export const saveBankReconciliation = (p: Record<string, unknown>) =>
  rpcSave("acct_save_bank_reconciliation", p);
export const saveJournalEntry = (p: Record<string, unknown>) => rpcSave("acct_save_journal", p);

export async function deleteAccountingEntry(entity: string, id: string, reason: string) {
  const { error } = await db.rpc("acct_delete_entry", {
    _entity: entity,
    _id: id,
    _reason: reason,
  });
  if (error) throw error;
}

export async function fetchBankBookBalance(accountId: string, asOf: string): Promise<number> {
  const { data, error } = await db.rpc("acct_bank_book_balance", {
    _account: accountId,
    _as_of: asOf || null,
  });
  if (error) throw error;
  return acctNum(data as number);
}

// ------------------------------------------- historical balance sheet
// 0107: as-of date balance sheet. The server RPC reconstructs every
// sub-ledger balance from dated rows up to the chosen date (stock,
// receivables, payables, cash/bank, revenue/COGS/profit inputs);
// capital, fixed assets/depreciation, loans and journal are already
// dated and filtered by buildReports at `to = asOf`. The existing
// current-snapshot reports are unchanged.
export type AsOfWarning = {
  code: string;
  count: number;
  amount: number | null;
};

export type BalanceSheetAsOfTotals = SubledgerTotals & {
  as_of: string;
  branch_id: string | null;
  warnings: AsOfWarning[];
};

export const AS_OF_WARNING_TEXT: Record<string, string> = {
  inventory_no_received_date: "phones have no received date — their entry date was used",
  inventory_cost_current_price:
    "historical stock is valued at the current purchase price (price edits after that date cannot be undone)",
  accessory_cost_estimated: "accessory movements have no unit cost — current average cost was used",
  installment_payment_history_mismatch:
    "kisti plans whose cash-book payments do not match the paid amount — payment history may be incomplete",
  installment_cancelled_undated:
    "cancelled kisti rows have no cancellation date — excluded at every date",
  customer_collection_void_undated:
    "void customer collections have no void date — treated as never collected",
  finance_case_cancelled_undated:
    "cancelled finance cases have no cancellation date — excluded at every date",
  supplier_opening_undated: "supplier opening payable has no opening date — included at every date",
  purchase_returns_undated:
    "purchase returns have no return date — deducted from the purchase date",
  policy_reversed_undated:
    "reversed/rejected policy accruals have no reversal date — excluded at every date",
  sale_returned_undated: "returned sales have no return date — excluded at every date",
  chart_opening_undated: "chart-of-accounts opening balances have no date — included at every date",
  bank_opening_undated: "bank opening balances have no date — included at every date",
  deleted_or_edited_history:
    "records deleted or edited after the chosen date cannot be reconstructed",
};

export type BalanceSheetAsOf = {
  asOf: string;
  branchId: string;
  balanceSheet: AccountingReports["balanceSheet"];
  /** Cumulative net profit from the start of the books to asOf. */
  profitUpToDate: number;
  warnings: AsOfWarning[];
};

export function buildBalanceSheetAsOf(
  data: AccountingData,
  asOf: string,
  branchId: string,
  totals: BalanceSheetAsOfTotals,
): BalanceSheetAsOf {
  const reports = buildReports(
    { ...data, period: totals, allTime: totals },
    { from: "2000-01-01", to: asOf, branchId },
  );
  const warnings = [...(totals.warnings ?? [])];
  const chartOpening = data.chart
    .filter((c) => inBranch(c.branch_id, branchId))
    .reduce((s, c) => s + Math.abs(acctNum(c.opening_debit) - acctNum(c.opening_credit)), 0);
  if (chartOpening > 0)
    warnings.push({ code: "chart_opening_undated", count: 1, amount: round2(chartOpening) });
  const bankOpening = data.bankAccounts
    .filter((b) => inBranch(b.branch_id, branchId))
    .reduce((s, b) => s + acctNum(b.opening_balance), 0);
  if (bankOpening !== 0)
    warnings.push({ code: "bank_opening_undated", count: 1, amount: round2(bankOpening) });
  warnings.push({ code: "deleted_or_edited_history", count: 1, amount: null });
  return {
    asOf,
    branchId,
    balanceSheet: reports.balanceSheet,
    profitUpToDate: reports.profitLoss.netProfit,
    warnings,
  };
}

export type BalanceSheetCompareRow = {
  section: "assets" | "liabilities" | "equity";
  label: string;
  amount: number;
  compareAmount: number | null;
  change: number | null;
};

export function compareBalanceSheets(
  primary: BalanceSheetAsOf,
  compare: BalanceSheetAsOf | null,
): BalanceSheetCompareRow[] {
  const rows: BalanceSheetCompareRow[] = [];
  const sections = ["assets", "liabilities", "equity"] as const;
  for (const section of sections) {
    const compareByLabel = new Map(
      (compare?.balanceSheet[section] ?? []).map((l) => [l.label, l.amount]),
    );
    const seen = new Set<string>();
    for (const line of primary.balanceSheet[section]) {
      seen.add(line.label);
      const compareAmount = compare ? (compareByLabel.get(line.label) ?? 0) : null;
      rows.push({
        section,
        label: line.label,
        amount: line.amount,
        compareAmount,
        change: compareAmount === null ? null : round2(line.amount - compareAmount),
      });
    }
    if (compare)
      for (const line of compare.balanceSheet[section])
        if (!seen.has(line.label))
          rows.push({
            section,
            label: line.label,
            amount: 0,
            compareAmount: line.amount,
            change: round2(-line.amount),
          });
  }
  return rows;
}

export function balanceSheetAsOfXlsxSheets(
  primary: BalanceSheetAsOf,
  compare: BalanceSheetAsOf | null,
): XlsxSheet[] {
  const bs = primary.balanceSheet;
  const rows = compareBalanceSheets(primary, compare);
  const sectionRows = (section: BalanceSheetCompareRow["section"], title: string) => [
    [title, null, null, null],
    ...rows
      .filter((r) => r.section === section)
      .map((r) => [r.label, r.amount, r.compareAmount, r.change]),
  ];
  return [
    {
      name: "Balance Sheet (as of)",
      headerRow: 2,
      widths: [52, 18, 18, 18],
      rows: [
        [
          compare
            ? `Balance Sheet as of ${primary.asOf} (compared with ${compare.asOf})`
            : `Balance Sheet as of ${primary.asOf}`,
        ],
        ["Item", primary.asOf, compare?.asOf ?? null, compare ? "Change" : null],
        ...sectionRows("assets", "ASSETS"),
        [
          "Total assets",
          bs.totalAssets,
          compare?.balanceSheet.totalAssets ?? null,
          compare ? round2(bs.totalAssets - compare.balanceSheet.totalAssets) : null,
        ],
        ...sectionRows("liabilities", "LIABILITIES"),
        [
          "Total liabilities",
          bs.totalLiabilities,
          compare?.balanceSheet.totalLiabilities ?? null,
          compare ? round2(bs.totalLiabilities - compare.balanceSheet.totalLiabilities) : null,
        ],
        ...sectionRows("equity", "EQUITY"),
        [
          "Total equity",
          bs.totalEquity,
          compare?.balanceSheet.totalEquity ?? null,
          compare ? round2(bs.totalEquity - compare.balanceSheet.totalEquity) : null,
        ],
        ["Liabilities + Equity", round2(bs.totalLiabilities + bs.totalEquity), null, null],
        ["Balanced (Assets = Liabilities + Equity)", bs.balanced ? "Yes" : "No", null, null],
        [
          "Opening / balancing retained earnings (residual)",
          bs.balancingRetained,
          compare?.balanceSheet.balancingRetained ?? null,
          null,
        ],
        [
          "Cumulative net profit up to date",
          primary.profitUpToDate,
          compare?.profitUpToDate ?? null,
          null,
        ],
        ["APPROXIMATIONS / UNDATED ITEMS", null, null, null],
        ...primary.warnings.map((w) => [
          AS_OF_WARNING_TEXT[w.code] ?? w.code,
          w.count,
          w.amount,
          null,
        ]),
      ],
    },
  ];
}

export async function fetchBalanceSheetAsOf(
  asOf: string,
  branchId: string,
): Promise<BalanceSheetAsOfTotals> {
  const { data, error } = await db.rpc("acct_balance_sheet_as_of", {
    _as_of: asOf || null,
    _branch: branchId || null,
  });
  if (error) throw error;
  const totals = data as BalanceSheetAsOfTotals;
  // JSON-safe plain object only (persisted query cache).
  return { ...EMPTY_SUBLEDGER, ...totals, warnings: totals.warnings ?? [] };
}
