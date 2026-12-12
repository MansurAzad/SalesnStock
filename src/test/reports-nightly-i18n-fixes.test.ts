import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { profitExpensesFromTransactions } from "@/lib/boss-daily";
import { aggregateMonthCashFlow, aggregateMonthDues, monthRange } from "@/lib/boss-monthly";
import { truncateGraphemes } from "@/lib/boss-nightly";
import { escapeHtml, nightlyEmailHtml } from "@/lib/boss-nightly.server";
import { buildDailySummary, buildMonthlySummary } from "@/lib/manager-report";
import {
  combineBranchReports,
  isValidCalendarDate,
  missingBranchesWarning,
  reportRangeError,
  shapeBranchMonthlyReport,
  shapeBranchReport,
} from "@/lib/nightly-reports";
import { monthlySummaryLines, monthlyTables } from "@/lib/nightly-reports-render.server";
import {
  allocateDiscount,
  partnerReceivableFromCases,
  shapeCustomerDues,
  shapePartnerReceivables,
} from "@/lib/owner-reports";
import { toCsv } from "@/lib/csv";
import { buildXlsx, isPhoneLike, sheetName, stripControlChars } from "@/lib/xlsx";

import bossRaw from "@/routes/_authenticated/boss.tsx?raw";
import dailyScreenRaw from "@/components/boss/DailyBranchScreen.tsx?raw";
import realtimeRaw from "@/lib/boss-realtime.ts?raw";
import nightlySectionRaw from "@/components/NightlyReportsSection.tsx?raw";
import bossNightlyServerRaw from "@/lib/boss-nightly.server.ts?raw";
import renderRaw from "@/lib/nightly-reports-render.server.ts?raw";
import runRaw from "@/routes/api/nightly-reports/run.ts?raw";
import i18nRaw from "@/lib/i18n.tsx?raw";

const SOURCES: Record<string, string> = {
  "src/routes/_authenticated/boss.tsx": bossRaw,
  "src/components/boss/DailyBranchScreen.tsx": dailyScreenRaw,
  "src/lib/boss-realtime.ts": realtimeRaw,
  "src/components/NightlyReportsSection.tsx": nightlySectionRaw,
  "src/lib/boss-nightly.server.ts": bossNightlyServerRaw,
  "src/lib/nightly-reports-render.server.ts": renderRaw,
  "src/routes/api/nightly-reports/run.ts": runRaw,
  "src/lib/i18n.tsx": i18nRaw,
};
const read = (p: string) => SOURCES[p] ?? readFileSync(p, "utf8");

describe("A-H4 profit expenses exclude double-count categories", () => {
  const tx = [
    { kind: "expense", amount: 8000, category: "Rent" },
    { kind: "expense", amount: 50000, category: "Purchase payment" },
    { kind: "expense", amount: 3000, category: "Sale refund" },
    { kind: "expense", amount: -8000, category: "Reversal" },
    { kind: "expense", amount: 15000, category: "HQ deposit" },
    { kind: "income", amount: 99999, category: "Sales" },
  ];
  it("daily helper", () => {
    expect(profitExpensesFromTransactions(tx)).toBe(8000);
  });
  it("monthly cash flow carries profitExpenses beside cash expenses", () => {
    const flow = aggregateMonthCashFlow({
      opening: 0,
      tx: tx.map((t) => ({ ...t, method: "cash" })),
    });
    expect(flow.profitExpenses).toBe(8000);
    expect(flow.expenses).toBe(8000 + 50000 + 3000 - 8000);
    expect(flow.hqDeposits).toBe(15000);
  });
});

describe("C-H2 partner paid this month = settled within the month", () => {
  it("excludes cases settled before the month", () => {
    const range = monthRange("2026-12");
    const dues = aggregateMonthDues({
      sales: [],
      cases: [
        {
          sale_id: "old",
          amount: 10000,
          status: "settled",
          created_at: "2026-10-05T10:00:00.000Z",
          settled_at: "2026-11-20T10:00:00.000Z",
        },
        {
          sale_id: "new",
          amount: 12199,
          status: "settled",
          created_at: "2026-11-25T10:00:00.000Z",
          settled_at: "2026-12-20T10:00:00.000Z",
        },
      ],
      purchases: [],
      plans: [],
      installments: [],
      monthEndIso: range.endIso,
      monthStartIso: range.startIso,
    });
    expect(dues.partner.collected).toBe(12199);
  });
});

describe("C-H1 manager monthly PDF cost masking", () => {
  const monthly = shapeBranchMonthlyReport({
    branch: { id: "b1", name: "TECNO", brand: "TECNO", is_dealer_house: false },
    month: "2026-12",
    sales: [],
    purchases: [
      {
        id: "p1",
        created_at: "2026-12-05T05:00:00Z",
        branch_id: "b1",
        supplier_invoice: "SI-1",
        total: 100000,
        paid: 60000,
        returned: 0,
        suppliers: { name: "Supplier", phone: "" },
        purchase_items: [],
      },
    ],
    expenses: [],
    transactions: [],
    openingCash: 0,
    stock: [],
    customerDues: [],
    financeCases: [],
    partnerName: () => "PalmPay",
  });
  it("no purchase table or summary line without includeCost", () => {
    expect(monthlyTables(monthly, false).map((t) => t.title)).not.toContain("ক্রয় রিপোর্ট");
    expect(monthlySummaryLines(monthly, false).map(([l]) => l)).not.toContain("মাসের ক্রয়");
  });
  it("combined (includeCost) keeps both", () => {
    expect(monthlyTables(monthly, true).map((t) => t.title)).toContain("ক্রয় রিপোর্ট");
    expect(monthlySummaryLines(monthly, true).map(([l]) => l)).toContain("মাসের ক্রয়");
  });
  it("stock/due labelled as-of generation, not month-end (C-M3)", () => {
    const labels = monthlySummaryLines(monthly, false)
      .map(([l]) => l)
      .join(" ");
    expect(labels).toContain("তৈরির সময়");
    expect(labels).not.toContain("মাস শেষে)");
    const subtitles = monthlyTables(monthly, false)
      .map((t) => t.subtitle ?? "")
      .join(" ");
    expect(subtitles).toContain("রিপোর্ট তৈরির সময়ের");
  });
});

describe("C-H4 combined missing-branches stamp", () => {
  it("warning names the missing branches; silent when complete", () => {
    expect(missingBranchesWarning([])).toBeNull();
    expect(missingBranchesWarning(undefined)).toBeNull();
    expect(missingBranchesWarning(["Vivo Mouchak"])).toContain("Vivo Mouchak");
    const branch = shapeBranchReport({
      branch: { id: "b1", name: "TECNO", brand: "TECNO", is_dealer_house: false },
      date: "2026-12-12",
      sales: [],
      stock: [],
      expenses: [],
      customerDues: [],
      financeCases: [],
      partnerName: () => "—",
    });
    const combined = combineBranchReports("2026-12-12", [branch], ["Vivo Mouchak"]);
    expect(combined.missingBranches).toEqual(["Vivo Mouchak"]);
    // Render layer stamps it on PDF + PNG.
    const render = read("src/lib/nightly-reports-render.server.ts");
    expect(
      render.match(/missingBranchesWarning\(c\.missingBranches\)/g)?.length,
    ).toBeGreaterThanOrEqual(3);
  });
});

describe("C-M1 manager summary attribution + month label", () => {
  it("partner dues are not attributed to customers", () => {
    const s = buildDailySummary(
      {
        phones: 2,
        invoices: 2,
        salesTotal: 30000,
        cashCollected: 10000,
        duesTotal: 20000,
        customersOwing: 3,
        partnerDueTotal: 15000,
      },
      "en",
    );
    expect(s.line2).toContain("from 3 customers");
    expect(s.line2).toContain("partner company");
    const partnerOnly = buildDailySummary(
      {
        phones: 1,
        invoices: 1,
        salesTotal: 15000,
        cashCollected: 5000,
        duesTotal: 10000,
        customersOwing: 0,
        partnerDueTotal: 10000,
      },
      "bn",
    );
    expect(partnerOnly.line2).toContain("পার্টনার কোম্পানির কাছে");
    expect(partnerOnly.line2).not.toContain("কাস্টমারের কাছে");
  });
  it("monthly summary names the viewed month", () => {
    const s = buildMonthlySummary(
      {
        phones: 5,
        salesTotal: 90000,
        cashCollected: 90000,
        duesTotal: 0,
        customersOwing: 0,
        monthLabel: "Nov 2026",
      },
      "en",
    );
    expect(s.line1).toContain("Nov 2026");
    expect(s.line1).not.toContain("This month");
  });
});

describe("C-M2 reports partner receivable + discount allocation", () => {
  it("pending cases only, capped per sale, kisti excluded", () => {
    const sales = [
      { id: "s1", total: 20000, paid: 5000 },
      { id: "s2", total: 10000, paid: 2000 },
    ];
    const cases = [
      { sale_id: "s1", amount: 99999, status: "pending" },
      { sale_id: "s1", amount: 5000, status: "pending" },
      { sale_id: "s2", amount: 8000, status: "settled" },
      { sale_id: "elsewhere", amount: 7000, status: "pending" },
    ];
    expect(partnerReceivableFromCases(sales, cases)).toBe(15000);
  });
  it("discount shares sum to the invoice discount", () => {
    const shares = allocateDiscount([10000, 30000], 1000);
    expect(shares).toEqual([250, 750]);
    expect(allocateDiscount([0, 0], 1000)).toEqual([0, 0]);
    expect(allocateDiscount([5000], 0)).toEqual([0]);
  });
});

describe("C-M3 date validation", () => {
  it("rejects impossible and future dates", () => {
    expect(isValidCalendarDate("2026-02-30")).toBe(false);
    expect(isValidCalendarDate("2026-12-12")).toBe(true);
    expect(reportRangeError("2026-12-01", "2026-12-12", "2026-12-12")).toBeNull();
    expect(reportRangeError("2026-12-01", "2026-12-13", "2026-12-12")).toBe(
      "Dates cannot be in the future.",
    );
    expect(reportRangeError("2026-13-01", "2026-12-12", "2026-12-12")).toBe("Enter a valid date.");
    expect(reportRangeError("2026-12-12", "2026-12-01", "2026-12-12")).toBe(
      "The From date cannot be after the To date.",
    );
  });
  it("run route validates before generating", () => {
    const run = read("src/routes/api/nightly-reports/run.ts");
    expect(run).toContain("isValidCalendarDate(date) || date > today");
    expect(run).toContain("monthly > today.slice(0, 7)");
  });
});

describe("C-M5 owner partner cap / grouping / multi-branch label", () => {
  const base = {
    created_at: "2026-12-05T05:00:00Z",
    branch_id: "b1",
    customer_name: "Rahim",
    customer_phone: "",
    status: "pending",
  };
  it("caps per sale across cases and groups by partner id", () => {
    const { groups, total } = shapePartnerReceivables(
      [
        {
          ...base,
          id: "c1",
          partner_id: "p1",
          sale_id: "s1",
          amount: 99999,
          sales: { invoice_no: "INV-1", total: 20000, paid: 5000, status: "completed" },
        },
        {
          ...base,
          id: "c2",
          partner_id: "p2",
          sale_id: "s1",
          amount: 5000,
          sales: { invoice_no: "INV-1", total: 20000, paid: 5000, status: "completed" },
        },
        {
          ...base,
          id: "c3",
          partner_id: "p3",
          sale_id: "s2",
          amount: 7000,
          sales: { invoice_no: "INV-2", total: 10000, paid: 0, status: "returned" },
        },
      ],
      () => "Same Name",
      () => "Branch",
    );
    // Same display name, three partner ids = three groups.
    expect(groups).toHaveLength(3);
    expect(total).toBe(15000);
  });
  it("customer owing at two branches is labelled with both", () => {
    const { rows } = shapeCustomerDues(
      [
        {
          customer_id: "cu1",
          name: "Rahim",
          phone: "",
          branch_id: "b1",
          due_count: 1,
          due_amount: 5000,
          overdue_count: 0,
          overdue_amount: 0,
          oldest_due_date: "2026-12-01",
        },
        {
          customer_id: "cu1",
          name: "Rahim",
          phone: "",
          branch_id: "b2",
          due_count: 1,
          due_amount: 3000,
          overdue_count: 0,
          overdue_amount: 0,
          oldest_due_date: "2026-11-01",
        },
      ],
      (id) => (id === "b1" ? "TECNO" : "Vivo"),
    );
    expect(rows[0]?.branch).toBe("Multiple branches: TECNO, Vivo");
    expect(rows[0]?.due).toBe(8000);
  });
});

describe("low: grapheme truncation, email escape, xlsx/csv hygiene", () => {
  it("never splits a grapheme cluster", () => {
    const family = "a👨‍👩‍👧‍👦b";
    expect(truncateGraphemes(family, 2)).toBe("a…");
    expect(truncateGraphemes("ক্ষমা", 10)).toBe("ক্ষমা");
    expect(truncateGraphemes("hello", 3)).toBe("he…");
  });
  it("email HTML escapes the branch name", () => {
    expect(escapeHtml(`<b>"x"</b> & 'y'`)).toBe(
      "&lt;b&gt;&quot;x&quot;&lt;/b&gt; &amp; &#39;y&#39;",
    );
    const html = nightlyEmailHtml({
      branchId: "b1",
      branchName: "<script>alert(1)</script>",
      brand: null,
      isDealerHouse: false,
      date: "2026-12-12",
      salesCount: 0,
      totalSales: 0,
      cashCollected: 0,
      partnerReceivable: 0,
      expenses: 0,
      profit: 0,
      inStockCount: 0,
      inStockValue: 0,
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain("Gross profit today (before expenses)");
  });
  it("xlsx strips control chars and exempts phones", () => {
    expect(stripControlChars("a\u0001b\u001fc\td")).toBe("abc\td");
    expect(isPhoneLike("+8801712345678")).toBe(true);
    expect(isPhoneLike("=SUM(A1:A2)")).toBe(false);
    const bytes = buildXlsx([
      { name: "S\u0001heet", rows: [["+8801712345678", "bad\u0002name", "=1+1"]] },
    ]);
    const text = new TextDecoder().decode(bytes);
    expect(text).not.toContain("bad\u0002name");
    expect(text).toContain("badname");
    expect(text).not.toContain("S\u0001heet");
    expect(text).toContain("+8801712345678");
    expect(text).not.toContain("'+8801712345678");
    expect(text).toContain("&apos;=1+1");
    expect(sheetName("a".repeat(40))).toHaveLength(31);
  });
  it("csv exempts phones but still neutralises formulas", () => {
    const csv = toCsv([{ Phone: "+8801712345678", Note: "=cmd" }]);
    expect(csv).toContain("+8801712345678");
    expect(csv).not.toContain("'+8801712345678");
    expect(csv).toContain("'=cmd");
  });
});

describe("UI guards (source-level)", () => {
  it("C-H5 owner export disabled while loading / selection mismatch", () => {
    const boss = read("src/routes/_authenticated/boss.tsx");
    expect(boss).toContain(
      "const exportDisabled = !data || loading || fetching || !selectionMatches",
    );
    expect(boss.match(/disabled=\{exportDisabled\}/g)?.length).toBe(2);
  });
  it("C-M6 print: scoped landscape, light reset, controls hidden, overflow visible", () => {
    const css = read("src/styles.css");
    expect(css).toContain("@page register-landscape");
    expect(css).toMatch(/\.owner-reports,\s*\.reports-print \{\s*page: register-landscape;/);
    expect(css).not.toMatch(/@page \{\s*size: A4 landscape/);
    expect(css).toContain("color-scheme: light");
    expect(css).toContain("overflow: visible !important");
    expect(css).toMatch(/button,\s*input,\s*select,\s*textarea,/);
  });
  it("C-M7 manager stat clamp + C-M8 realtime debounce 1s + C-M9 combinedError toast", () => {
    expect(read("src/components/boss/DailyBranchScreen.tsx")).toContain(
      "clamp(1rem,5.2vw,1.875rem)",
    );
    const realtime = read("src/lib/boss-realtime.ts");
    expect(realtime).toContain("BOSS_REALTIME_DEBOUNCE_MS = 1000");
    expect(realtime).toContain("clearTimeout(timer.current)");
    expect(read("src/components/NightlyReportsSection.tsx")).toContain("combinedError");
  });
  it("C-H3 telegram fetch paginates and reads pending finance cases", () => {
    const server = read("src/lib/boss-nightly.server.ts");
    expect(server).toContain("fetchAllPages");
    expect(server).toContain('.from("finance_cases")');
    expect(server).not.toContain('sale_type === "installment"');
  });
  it("i18n dictionary covers every literal t() key", () => {
    const dict = read("src/lib/i18n.tsx");
    for (const key of [
      "Add product",
      "IMEI not found",
      "No transactions yet.",
      "Enter a valid date.",
      "Dates cannot be in the future.",
      "Combined report failed",
    ]) {
      expect(dict).toContain(JSON.stringify(key));
    }
  });
});
