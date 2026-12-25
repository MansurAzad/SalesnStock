import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { aggregatePolicyBadges, badgeRecordToMap } from "@/lib/crud-integration-0105";
import { buildReports, EMPTY_SUBLEDGER, type AccountingData } from "@/lib/full-accounting";
import { aggregateCustomerDues, profitExpensesFromTransactions } from "@/lib/boss-daily";
import { escSearchPattern } from "@/lib/global-search";
import { isHqUser } from "@/lib/erp";
import { previewCashSaleEdit, previewCashSaleItemSwap } from "@/lib/full-crud-phase3";
import { previewPartnerSaleItemSwap } from "@/lib/full-crud-phase4";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const mig = read("drizzle/migrations/0106_e2e_audit_fixes.sql");
const journal = JSON.parse(read("drizzle/migrations/meta/_journal.json")) as {
  entries: { idx: number; tag: string }[];
};

describe("0106 #1 persisted-cache Map crash", () => {
  it("badge record survives JSON round-trip; corrupted {} is safe", () => {
    const record = aggregatePolicyBadges([
      { sale_id: "s1", amount: 500, status: "pending", cashback_given: true },
    ]);
    const restored = JSON.parse(JSON.stringify(record)) as typeof record;
    expect(badgeRecordToMap(restored).get("s1")?.total).toBe(500);
    // Pre-0106 poisoned cache: a Map JSON-round-tripped to {}.
    const poisoned = JSON.parse(JSON.stringify(new Map([["s1", 1]]))) as Record<string, never>;
    expect(poisoned).toEqual({});
    expect(badgeRecordToMap(poisoned).size).toBe(0);
    expect(badgeRecordToMap(null).size).toBe(0);
  });
  it("sales page uses select transform and buster v5", () => {
    const sales = read("src/routes/_authenticated/sales.tsx");
    expect(sales).toContain("select: badgeRecordToMap");
    expect(read("src/routes/__root.tsx")).toContain('buster: "v5"');
    const lib = read("src/lib/crud-integration-0105.ts");
    expect(lib).not.toContain("Promise<Map<");
  });
});

describe("0106 migration contract", () => {
  it("is journalled idx 106", () => {
    expect(journal.entries.some((e) => e.idx === 106 && e.tag === "0106_e2e_audit_fixes")).toBe(
      true,
    );
  });
  it.each([
    // #2 accounting exclusions + accessory
    "'finance_settlement','Supplier refund'",
    "'Finance partner receipt'",
    "'finance_settlement_reversal'",
    "'accessory_revenue'",
    "'accessory_cogs'",
    // #3 cashback cash book + override alignment
    "false, NULL, NULL,",
    "paid_out_amount = _amount",
    // #4 retailer double-refund + clawback + returned cheque
    "s.total - s.paid",
    "status IN ('accrued','paid')",
    "cannot be cleared into it",
    // #5 income recognition caps
    "v_bank_left",
    "status NOT IN ('reversed','rejected')",
    // #6 reversal helper + un-return restore
    "policy_reverse_accrual_0106",
    "Return undone: ",
    // #7 stock360 freeze + cost sync
    "sold / on a sale / in transit",
    "UPDATE public.purchase_items SET cost",
    // #8 supplier ledger gate
    "Not allowed to view this supplier ledger",
    // #9 cheque approver + commission re-earn
    "not the recording SR",
    "never re-earn commission",
    // #10 partner base
    "v_subtotal := s.total + coalesce(s.down_payment_discount, 0)",
    // #11 finance case
    "Finance cases are only for installment",
    "finance_cases_read_0106",
    // #12 SR branch
    "IF _role = 'sr' THEN _branch := NULL; END IF;",
    // #13 credit limit insert + dealer_manager operate
    "TG_OP = 'INSERT'",
    "has_role(_uid, 'dealer_manager')",
    // #16 audit triggers
    "audit_row_change_0106",
    // #17 purchase integrity
    "Duplicate IMEI/IMEI2 in list",
    "due date from the supplier",
    "Only an in-transit transfer can be received",
    "policy_master SET product_id = _target_id",
  ])("migration contains %s", (needle) => {
    expect(mig).toContain(needle);
  });
  it("never touches the Accounts page RPCs", () => {
    expect(mig).not.toContain("daily_cash_reconciliation");
  });
});

describe("0106 #2/#18 accounting client", () => {
  const data = (over: Partial<AccountingData> = {}): AccountingData => ({
    chart: [],
    capital: [],
    assets: [],
    loans: [],
    loanPayments: [],
    bankAccounts: [],
    reconciliations: [],
    journals: [],
    journalLines: [],
    period: {
      ...EMPTY_SUBLEDGER,
      sales_revenue: 10000,
      cogs: 7000,
      accessory_revenue: 2000,
      accessory_cogs: 1200,
      other_income: 500,
      expenses_total: 1000,
      cash_in_period: 12500,
      cash_out_period: 1000,
    },
    allTime: {
      ...EMPTY_SUBLEDGER,
      sales_revenue: 10000,
      cogs: 7000,
      accessory_revenue: 2000,
      accessory_cogs: 1200,
      other_income: 500,
      expenses_total: 1000,
      cash_net: 11500,
    },
    ...over,
  });
  it("accessory margin is in gross/net profit exactly once", () => {
    const r = buildReports(data(), { from: "2026-12-01", to: "2026-12-31", branchId: "" });
    expect(r.profitLoss.grossProfit).toBe(10000 + 2000 - 7000 - 1200);
    expect(r.profitLoss.netProfit).toBe(3800 + 500 - 1000);
  });
  it("equity statement foots and cash flow reconciles to cash book", () => {
    const r = buildReports(data(), { from: "2026-12-01", to: "2026-12-31", branchId: "" });
    const e = r.equity;
    expect(
      e.openingCapital + e.introduced - e.drawings + e.netProfit + e.otherEquityMovements,
    ).toBeCloseTo(e.closingEquity, 2);
    expect(r.cashFlow.cashBookChange).toBe(11500);
    expect(r.cashFlow.netChange + r.cashFlow.reconciliationDifference).toBeCloseTo(
      r.cashFlow.cashBookChange,
      2,
    );
  });
});

describe("0106 #10/#13/#14/#15 client mirrors", () => {
  it("partner swap below catalogue does not invent money", () => {
    // Actual base 9000 (catalogue 10000), dp 2000, discount 0.
    const p = previewPartnerSaleItemSwap({
      subtotal: 9000,
      downPaymentDiscount: 0,
      baseDownPayment: 2000,
      oldListPrice: 10000,
      newListPrice: 10000,
      otherLinesTotal: 0,
    });
    expect(p.newTotal).toBe(9000);
    expect(p.newReceivable).toBe(7000);
  });
  it("cash swap same catalogue keeps premium; cash edit idempotent", () => {
    const p = previewCashSaleItemSwap({
      subtotal: 12000,
      discount: 0,
      oldListPrice: 10000,
      newListPrice: 10000,
      otherLinesTotal: 0,
    });
    expect(p.newTotal).toBe(12000);
    expect(previewCashSaleEdit(12000, 0)).toEqual({ total: 12000, paid: 12000 });
  });
  it("dealer_manager is HQ client-side", () => {
    expect(isHqUser(["dealer_manager"], "branch-1")).toBe(true);
    expect(isHqUser(["sr"], "branch-1")).toBe(false);
  });
  it("boss profit exclusions align with accounting", () => {
    const total = profitExpensesFromTransactions([
      { kind: "expense", amount: 100, category: "Food" },
      { kind: "expense", amount: 999, category: "Retailer sale refund" },
      { kind: "expense", amount: 999, category: "Policy cashback (brand)" },
      { kind: "expense", amount: 999, category: "finance_settlement_reversal" },
    ]);
    expect(total).toBe(100);
  });
  it("dues truncated flag surfaces", () => {
    const d = aggregateCustomerDues([
      { customer_id: "c1", due_amount: 10, overdue_amount: 0, truncated: true },
    ]);
    expect(d.truncated).toBe(true);
  });
  it("global search pattern quotes comma/parens", () => {
    expect(escSearchPattern("Rahim, Md (Jr)")).toBe('"%Rahim, Md (Jr)%"');
    expect(escSearchPattern('a"b%c_d')).toBe('"%a\\"b\\%c\\_d%"');
  });
  it("PWA start_url is / and chat composer is text-base + safe-area", () => {
    expect(read("public/manifest.webmanifest")).toContain('"start_url":"/"');
    const composer = read("src/components/ChatComposer.tsx");
    expect(composer).toContain("text-base");
    expect(composer).toContain("env(safe-area-inset-bottom)");
  });
  it("missing Bangla strings exist", () => {
    const i18n = read("src/lib/i18n.tsx");
    for (const k of [
      "Cashback given",
      "Due sale updated",
      "Edit due sale",
      "Retailer deleted",
      "Follow-up updated",
      "Payment voucher",
      "phones ready",
      "Saved",
      "No commission accrued yet",
    ]) {
      expect(i18n).toMatch(new RegExp(`(^|\\s)"?${k}"?:`, "m"));
    }
  });
  it("nightly per-leg + manager dues error + owner writeoff throw", () => {
    expect(read("src/lib/nightly-catchup.server.ts")).toContain("readDeliveryLegs");
    expect(read("src/lib/nightly-reports.server.ts")).toContain("managerDues.error");
    expect(read("src/lib/owner-reports.ts")).not.toContain("manager scope: no");
  });
});
