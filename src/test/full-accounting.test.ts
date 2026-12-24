import { describe, expect, it } from "vitest";
import {
  accumulatedDepreciation,
  accountingXlsxSheets,
  assetBookValue,
  buildReports,
  canManageCapital,
  canViewAccounting,
  depreciationInPeriod,
  EMPTY_SUBLEDGER,
  generalLedger,
  interestPaidInPeriod,
  loanBalance,
  loanInterestAccrued,
  validateJournalLines,
  wholeMonthsBetween,
  type AccountingData,
  type ChartAccount,
  type FixedAsset,
} from "@/lib/full-accounting";
import { BACKUP_SCHEMA_VERSION, BACKUP_TABLES, RESET_SCOPE_TABLES } from "@/lib/admin-backup";
import journal from "../../drizzle/migrations/meta/_journal.json";
import mig97 from "../../drizzle/migrations/0097_full_accounting.sql?raw";

const chartSeed: [string, string, ChartAccount["account_type"], "debit" | "credit"][] = [
  ["1000", "Cash in hand", "asset", "debit"],
  ["1010", "Bank balance", "asset", "debit"],
  ["1020", "Mobile banking (bKash/Nagad/Rocket)", "asset", "debit"],
  ["1100", "Inventory — phones", "asset", "debit"],
  ["1110", "Inventory — accessories", "asset", "debit"],
  ["1200", "Customer receivable (kisti)", "asset", "debit"],
  ["1210", "Finance partner receivable", "asset", "debit"],
  ["1220", "Retailer receivable", "asset", "debit"],
  ["1230", "Supplier advance", "asset", "debit"],
  ["1300", "Fixed assets", "asset", "debit"],
  ["1310", "Accumulated depreciation", "asset", "credit"],
  ["2000", "Supplier payable", "liability", "credit"],
  ["2100", "Loans and borrowings", "liability", "credit"],
  ["2200", "Other payable", "liability", "credit"],
  ["3000", "Owner capital", "equity", "credit"],
  ["3010", "Owner drawings", "equity", "debit"],
  ["3020", "Retained earnings", "equity", "credit"],
  ["4000", "Sales revenue", "income", "credit"],
  ["4010", "Other income", "income", "credit"],
  ["5000", "Cost of goods sold", "expense", "debit"],
  ["5100", "Operating expenses", "expense", "debit"],
  ["5110", "Depreciation expense", "expense", "debit"],
  ["5120", "Interest expense", "expense", "debit"],
];
const chart: ChartAccount[] = chartSeed.map(([code, name, type, normal]) => ({
  id: `acct-${code}`,
  code,
  name,
  account_type: type,
  normal_balance: normal,
  opening_debit: 0,
  opening_credit: 0,
  branch_id: null,
  is_system: true,
  is_active: true,
  note: null,
}));

const asset: FixedAsset = {
  id: "a1",
  name: "Showroom AC",
  category: "Equipment",
  branch_id: null,
  purchase_date: "2026-01-15",
  cost: 120000,
  salvage_value: 0,
  life_months: 60,
  disposed_on: null,
  disposal_amount: 0,
  note: null,
};

function sampleData(): AccountingData {
  return {
    chart,
    capital: [
      {
        id: "c1",
        kind: "introduced",
        amount: 500000,
        method: "bank",
        branch_id: null,
        entry_date: "2026-01-01",
        note: null,
      },
      {
        id: "c2",
        kind: "drawings",
        amount: 20000,
        method: "cash",
        branch_id: null,
        entry_date: "2026-06-10",
        note: null,
      },
    ],
    assets: [asset],
    loans: [
      {
        id: "l1",
        lender: "Bank loan",
        branch_id: null,
        principal: 300000,
        annual_rate_pct: 12,
        start_date: "2026-02-01",
        term_months: 24,
        note: null,
      },
    ],
    loanPayments: [
      {
        id: "p1",
        loan_id: "l1",
        pay_date: "2026-03-01",
        amount: 15000,
        principal_part: 12000,
        interest_part: 3000,
        method: "bank",
        note: null,
      },
    ],
    bankAccounts: [
      {
        id: "b1",
        name: "Main",
        bank_name: "Bank",
        account_no: "123",
        branch_id: null,
        opening_balance: 50000,
        is_active: true,
        note: null,
      },
    ],
    reconciliations: [],
    journals: [
      {
        id: "j1",
        voucher_no: "JV-1",
        entry_date: "2026-06-05",
        branch_id: null,
        memo: "Accrued rent",
        source: "manual",
      },
    ],
    journalLines: [
      { id: "jl1", entry_id: "j1", account_id: "acct-5100", debit: 10000, credit: 0, note: null },
      { id: "jl2", entry_id: "j1", account_id: "acct-2200", debit: 0, credit: 10000, note: null },
    ],
    period: {
      ...EMPTY_SUBLEDGER,
      sales_revenue: 1000000,
      cogs: 700000,
      other_income: 5000,
      expenses_total: 80000,
      expenses_by_category: [{ category: "Shop rent", total: 80000 }],
      cash_in_period: 900000,
      cash_out_period: 850000,
    },
    allTime: {
      ...EMPTY_SUBLEDGER,
      sales_revenue: 2000000,
      cogs: 1400000,
      other_income: 10000,
      expenses_total: 160000,
      cash_net: 120000,
      bank_net: 80000,
      mfs_net: 30000,
      inventory_cost: 900000,
      accessory_cost: 20000,
      customer_receivable: 150000,
      partner_receivable: 200000,
      retailer_receivable: 60000,
      supplier_payable: 400000,
      supplier_advance: 25000,
    },
  };
}

describe("depreciation (straight line)", () => {
  it("whole months + accumulated + book value", () => {
    expect(wholeMonthsBetween("2026-01-15", "2026-06-14")).toBe(4);
    expect(wholeMonthsBetween("2026-01-15", "2026-06-15")).toBe(5);
    // Jan..Jun inclusive = 6 months x 2000
    expect(accumulatedDepreciation(asset, "2026-06-30")).toBe(12000);
    expect(assetBookValue(asset, "2026-06-30")).toBe(108000);
    expect(depreciationInPeriod([asset], "2026-06-01", "2026-06-30")).toBe(2000);
    // capped at depreciable amount
    expect(accumulatedDepreciation(asset, "2035-01-01")).toBe(120000);
  });
});

describe("loans", () => {
  it("balance, interest paid and accrual", () => {
    const data = sampleData();
    expect(loanBalance(data.loans[0]!, data.loanPayments, "2026-06-30")).toBe(288000);
    expect(interestPaidInPeriod(data.loanPayments, "2026-03-01", "2026-03-31")).toBe(3000);
    const accrued = loanInterestAccrued(
      data.loans[0]!,
      data.loanPayments,
      "2026-06-01",
      "2026-06-30",
    );
    expect(accrued).toBeCloseTo((288000 * 12 * 30) / (100 * 365), 2);
  });
});

describe("journal double-entry", () => {
  it("rejects unbalanced, single-line and two-sided lines", () => {
    expect(
      validateJournalLines([
        { account_id: "a", debit: 100, credit: 0 },
        { account_id: "b", debit: 0, credit: 90 },
      ]).join(" "),
    ).toContain("must balance");
    expect(validateJournalLines([{ account_id: "a", debit: 100, credit: 0 }])).not.toHaveLength(0);
    expect(
      validateJournalLines([
        { account_id: "a", debit: 100, credit: 100 },
        { account_id: "b", debit: 0, credit: 100 },
      ]),
    ).not.toHaveLength(0);
    expect(
      validateJournalLines([
        { account_id: "a", debit: 100, credit: 0 },
        { account_id: "b", debit: 0, credit: 100 },
      ]),
    ).toHaveLength(0);
  });
});

describe("reports identity", () => {
  const filters = { from: "2026-06-01", to: "2026-06-30", branchId: "" };
  const reports = buildReports(sampleData(), filters);

  it("trial balance balances", () => {
    expect(reports.trialBalance.totalDebit).toBe(reports.trialBalance.totalCredit);
    expect(reports.trialBalance.totalDebit).toBeGreaterThan(0);
  });

  it("balance sheet: assets = liabilities + equity", () => {
    const bs = reports.balanceSheet;
    expect(bs.balanced).toBe(true);
    expect(bs.totalAssets).toBeCloseTo(bs.totalLiabilities + bs.totalEquity, 2);
    // cash 120k + bank (80k+50k opening) + mfs 30k + inventory 900k
    // + accessory 20k + receivables 410k + supplier advance 25k
    // + fixed assets 120k - accum dep 12k
    expect(bs.totalAssets).toBe(120000 + 130000 + 30000 + 900000 + 20000 + 410000 + 25000 + 108000);
    // supplier payable 400k + loan 288k + journal other payable 10k
    expect(bs.totalLiabilities).toBe(698000);
  });

  it("P&L identity: revenue - cogs + other - expenses = net", () => {
    const pl = reports.profitLoss;
    expect(pl.grossProfit).toBe(300000);
    expect(pl.depreciation).toBe(2000);
    expect(pl.interest).toBe(0); // paid in March, outside June period
    expect(pl.journalNet).toBe(-10000);
    expect(pl.netProfit).toBe(300000 + 5000 - 80000 - 2000 - 10000);
  });

  it("cash flow sections sum to net change", () => {
    const cf = reports.cashFlow;
    expect(cf.operatingNet).toBe(50000);
    expect(cf.financingNet).toBe(-20000); // June drawings
    expect(cf.netChange).toBe(cf.operatingNet + cf.investingNet + cf.financingNet);
  });

  it("equity + capital totals", () => {
    expect(reports.capitalTotals).toEqual({ introduced: 500000, drawings: 20000, net: 480000 });
    expect(reports.equity.openingCapital).toBe(500000);
    expect(reports.equity.closingEquity).toBe(reports.balanceSheet.totalEquity);
  });

  it("general ledger running balance", () => {
    const lines = generalLedger(sampleData(), "acct-2200", filters);
    expect(lines[lines.length - 1]!.balance).toBe(-10000); // credit balance
  });

  it("excel sheets cover every report", () => {
    const sheets = accountingXlsxSheets(reports, sampleData(), filters);
    expect(sheets.map((s) => s.name)).toEqual([
      "Trial Balance",
      "Balance Sheet",
      "Profit and Loss",
      "Cash Flow",
      "Equity",
      "Journal",
    ]);
  });
});

describe("permissions", () => {
  it("view = owner/super/accountant/auditor; capital = owner/super", () => {
    for (const r of ["owner", "super_admin", "accountant", "auditor"])
      expect(canViewAccounting([r])).toBe(true);
    for (const r of ["branch_manager", "sales", "sr", "dealer_admin"])
      expect(canViewAccounting([r])).toBe(false);
    expect(canManageCapital(["owner"])).toBe(true);
    expect(canManageCapital(["accountant"])).toBe(false);
  });
});

describe("0097 migration contract", () => {
  const sql = mig97.toLowerCase();
  it("journal idx 97 after 96, backup 89 tables / schema 102 (0102 policy incentive)", () => {
    const entries = (journal as { entries: { idx: number; tag: string }[] }).entries;
    const at = entries.findIndex((e) => e.idx === 97);
    expect(entries[at]).toMatchObject({ idx: 97, tag: "0097_full_accounting" });
    expect(entries[at - 1]).toMatchObject({ idx: 96 });
    expect(BACKUP_SCHEMA_VERSION).toBe(102);
    expect(BACKUP_TABLES).toHaveLength(89);
    for (const t of [
      "chart_of_accounts",
      "capital_entries",
      "fixed_assets",
      "loans",
      "loan_payments",
      "bank_accounts",
      "bank_reconciliations",
      "journal_entries",
      "journal_lines",
    ]) {
      expect(BACKUP_TABLES).toContain(t);
      expect(sql).toContain(`create table if not exists public.${t}`);
      expect(RESET_SCOPE_TABLES.operational).toContain(t);
      expect(RESET_SCOPE_TABLES.master).toContain(t);
      expect(RESET_SCOPE_TABLES.factory).toContain(t);
    }
    expect(sql).toContain("backup allowlist is not 82 tables");
  });

  it("additive: no existing table altered, double-entry guard present", () => {
    expect(sql).not.toContain("alter table public.sales");
    expect(sql).not.toContain("alter table public.transactions");
    expect(sql).not.toContain("alter table public.accounts");
    expect(sql).toContain("trg_acct_journal_balance");
    expect(sql).toContain("journal entry must balance");
    expect(sql).toContain("acct_subledger_totals");
    // seed is idempotent
    expect(sql).toContain("on conflict (code) do nothing");
  });
});
