import { describe, expect, it } from "vitest";
import {
  balanceSheetAsOfXlsxSheets,
  buildBalanceSheetAsOf,
  compareBalanceSheets,
  EMPTY_SUBLEDGER,
  type AccountingData,
  type BalanceSheetAsOfTotals,
  type ChartAccount,
} from "@/lib/full-accounting";
import journal from "../../drizzle/migrations/meta/_journal.json";
import mig107 from "../../drizzle/migrations/0107_balance_sheet_as_of.sql?raw";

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
  ["1240", "Policy brand receivable", "asset", "debit"],
  ["1300", "Fixed assets", "asset", "debit"],
  ["1310", "Accumulated depreciation", "asset", "credit"],
  ["2000", "Supplier payable", "liability", "credit"],
  ["2100", "Loans and borrowings", "liability", "credit"],
  ["2200", "Other payable", "liability", "credit"],
  ["2210", "Policy payable", "liability", "credit"],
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

// Dated fixture: capital 1 Jan, asset 15 Jan, loan 1 Feb, loan
// payment 1 Mar, journal + drawings in June. The RPC totals below
// are what acct_balance_sheet_as_of returns for each date.
function fixtureData(): AccountingData {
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
    assets: [
      {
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
      },
    ],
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
    period: { ...EMPTY_SUBLEDGER },
    allTime: { ...EMPTY_SUBLEDGER },
  };
}

const totalsAt = (over: Partial<BalanceSheetAsOfTotals>): BalanceSheetAsOfTotals => ({
  ...EMPTY_SUBLEDGER,
  as_of: "2026-02-28",
  branch_id: null,
  warnings: [
    { code: "inventory_no_received_date", count: 3, amount: null },
    { code: "supplier_opening_undated", count: 1, amount: 40000 },
  ],
  ...over,
});

// 28 Feb: before the March loan payment, June journal and drawings;
// stock still high, receivables/payables at February levels.
const febTotals = totalsAt({
  sales_revenue: 400000,
  cogs: 280000,
  other_income: 2000,
  expenses_total: 30000,
  cash_net: 40000,
  bank_net: 20000,
  mfs_net: 5000,
  inventory_cost: 700000,
  inventory_phones: 40,
  accessory_cost: 10000,
  customer_receivable: 80000,
  partner_receivable: 50000,
  retailer_receivable: 20000,
  supplier_payable: 250000,
  supplier_advance: 10000,
  policy_brand_receivable: 15000,
  policy_payable: 6000,
});
// 30 Jun ("today"): stock sold down, receivables collected/grown,
// supplier payable up, profit accumulated.
const junTotals = totalsAt({
  as_of: "2026-06-30",
  sales_revenue: 2000000,
  cogs: 1400000,
  other_income: 10000,
  expenses_total: 160000,
  cash_net: 120000,
  bank_net: 80000,
  mfs_net: 30000,
  inventory_cost: 900000,
  inventory_phones: 55,
  accessory_cost: 20000,
  customer_receivable: 150000,
  partner_receivable: 200000,
  retailer_receivable: 60000,
  supplier_payable: 400000,
  supplier_advance: 25000,
  policy_brand_receivable: 30000,
  policy_payable: 12000,
});

describe("historical balance sheet (0107)", () => {
  const data = fixtureData();
  const feb = buildBalanceSheetAsOf(data, "2026-02-28", "", febTotals);
  const jun = buildBalanceSheetAsOf(data, "2026-06-30", "", junTotals);
  const line = (bs: typeof feb, section: "assets" | "liabilities" | "equity", label: string) =>
    bs.balanceSheet[section].find((l) => l.label === label)?.amount ?? 0;

  it("past date differs correctly from today and both balance", () => {
    for (const bs of [feb, jun]) {
      expect(bs.balanceSheet.balanced).toBe(true);
      expect(bs.balanceSheet.totalAssets).toBeCloseTo(
        bs.balanceSheet.totalLiabilities + bs.balanceSheet.totalEquity,
        2,
      );
    }
    // stock / receivables / payables follow the date, not today
    expect(line(feb, "assets", "Inventory — phones")).toBe(700000);
    expect(line(jun, "assets", "Inventory — phones")).toBe(900000);
    expect(line(feb, "assets", "Customer receivable (kisti)")).toBe(80000);
    expect(line(feb, "liabilities", "Supplier payable")).toBe(250000);
    expect(line(feb, "assets", "Policy brand receivable")).toBe(15000);
    expect(line(feb, "liabilities", "Policy payable")).toBe(6000);
    expect(feb.balanceSheet.totalAssets).not.toBe(jun.balanceSheet.totalAssets);
  });

  it("dated capital/loan/journal/depreciation stop at the date", () => {
    // loan: 300k in Feb, 288k after the 1 Mar principal payment
    expect(line(feb, "liabilities", "Loans and borrowings")).toBe(300000);
    expect(line(jun, "liabilities", "Loans and borrowings")).toBe(288000);
    // drawings (10 Jun) absent in Feb, present in Jun as negative equity
    expect(line(feb, "equity", "Owner drawings")).toBe(0);
    expect(line(jun, "equity", "Owner drawings")).toBe(-20000);
    // June journal other-payable absent in Feb
    expect(line(feb, "liabilities", "Other payable")).toBe(0);
    expect(line(jun, "liabilities", "Other payable")).toBe(10000);
    // depreciation: Jan+Feb = 2 x 2000 in Feb, Jan..Jun = 12000 in Jun
    expect(line(feb, "assets", "Accumulated depreciation")).toBe(-4000);
    expect(line(jun, "assets", "Accumulated depreciation")).toBe(-12000);
    // cumulative profit grows with the date
    expect(feb.profitUpToDate).toBeLessThan(jun.profitUpToDate);
    expect(feb.profitUpToDate).toBe(400000 - 280000 + 2000 - 30000 - 4000);
  });

  it("residual is labelled, warnings carry undated items", () => {
    const codes = feb.warnings.map((w) => w.code);
    expect(codes).toContain("inventory_no_received_date");
    expect(codes).toContain("supplier_opening_undated");
    expect(codes).toContain("bank_opening_undated"); // client-side, 50k
    expect(codes).toContain("deleted_or_edited_history");
    // residual line exists whenever it is non-zero and is named
    if (feb.balanceSheet.balancingRetained !== 0)
      expect(
        feb.balanceSheet.equity.some((l) => l.label === "Opening / balancing retained earnings"),
      ).toBe(true);
  });

  it("compare two dates: change column foots to the totals", () => {
    const rows = compareBalanceSheets(jun, feb);
    const inv = rows.find((r) => r.label === "Inventory — phones")!;
    expect(inv).toMatchObject({ amount: 900000, compareAmount: 700000, change: 200000 });
    const assetChange = rows
      .filter((r) => r.section === "assets")
      .reduce((s, r) => s + (r.change ?? 0), 0);
    expect(assetChange).toBeCloseTo(jun.balanceSheet.totalAssets - feb.balanceSheet.totalAssets, 2);
  });

  it("excel sheet has both dates, balance check and approximations", () => {
    const [sheet] = balanceSheetAsOfXlsxSheets(jun, feb);
    const text = JSON.stringify(sheet!.rows);
    expect(sheet!.name).toBe("Balance Sheet (as of)");
    expect(text).toContain("2026-06-30");
    expect(text).toContain("2026-02-28");
    expect(text).toContain("Balanced (Assets = Liabilities + Equity)");
    expect(text).toContain("APPROXIMATIONS / UNDATED ITEMS");
    expect(text).toContain("no received date");
  });

  it("branch filter excludes other-branch capital/assets/loans", () => {
    const branchData = fixtureData();
    branchData.capital = branchData.capital.map((c) => ({ ...c, branch_id: "branch-a" }));
    const other = buildBalanceSheetAsOf(branchData, "2026-06-30", "branch-b", junTotals);
    expect(line(other, "equity", "Owner capital")).toBe(0);
    const own = buildBalanceSheetAsOf(branchData, "2026-06-30", "branch-a", junTotals);
    expect(line(own, "equity", "Owner capital")).toBe(500000);
  });
});

describe("0107 migration contract", () => {
  const sql = mig107.toLowerCase();
  it("journal idx 107 after 106", () => {
    const entries = (journal as { entries: { idx: number; tag: string }[] }).entries;
    const at = entries.findIndex((e) => e.idx === 107);
    expect(entries[at]).toMatchObject({ idx: 107, tag: "0107_balance_sheet_as_of" });
    expect(entries[at - 1]).toMatchObject({ idx: 106 });
  });

  it("additive RPC only, role + branch gated, warnings returned", () => {
    expect(sql).toContain("create or replace function public.acct_balance_sheet_as_of");
    expect(sql).toContain("acct_assert_view()");
    expect(sql).toContain("can_access_branch(auth.uid(), _branch)");
    expect(sql).toContain("is_hq(auth.uid())");
    expect(sql).toContain("'warnings'");
    expect(sql).toContain("grant execute on function public.acct_balance_sheet_as_of(date, uuid)");
    // no existing object changed
    expect(sql).not.toContain("alter table");
    expect(sql).not.toContain("create or replace function public.acct_subledger_totals");
    expect(sql).not.toContain("drop table");
    expect(sql).not.toContain("update public.");
    expect(sql).not.toContain("insert into public.");
    expect(sql).not.toContain("delete from public.");
  });
});
