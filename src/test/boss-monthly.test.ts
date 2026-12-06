import { describe, expect, it } from "vitest";
import { computeDailyProfit } from "@/lib/boss-daily";
import {
  aggregateExpenses,
  aggregateMonthCashFlow,
  aggregateMonthDues,
  aggregateMonthSales,
  aggregateMonthStock,
  aggregatePeriodCashCollected,
  aggregatePeriodSalesTotal,
  buildMonthlyPL,
  currentMonth,
  isValidMonth,
  monthLabel,
  monthOptions,
  monthRange,
  slowStock,
  topModels,
} from "@/lib/boss-monthly";

describe("month helpers", () => {
  it("monthRange covers the whole calendar month", () => {
    const feb = monthRange("2026-02");
    expect(feb.start).toBe("2026-02-01");
    expect(feb.end).toBe("2026-02-28"); // 2026 is not a leap year
    expect(monthRange("2026-12").end).toBe("2026-12-31");
    expect(monthRange("2024-02").end).toBe("2024-02-29"); // leap year
    expect(feb.startIso).toMatch(/T18:00:00/); // Dhaka day-start is 18:00Z the day before
    expect(feb.endIso).toMatch(/T17:59:59/);
  });

  it("validates YYYY-MM strictly", () => {
    expect(isValidMonth("2026-01")).toBe(true);
    expect(isValidMonth("2026-12")).toBe(true);
    expect(isValidMonth("2026-13")).toBe(false);
    expect(isValidMonth("2026-1")).toBe(false);
    expect(isValidMonth("26-01")).toBe(false);
    expect(isValidMonth("")).toBe(false);
  });

  it("monthOptions lists newest first, back N months", () => {
    expect(monthOptions(3, "2026-03")).toEqual(["2026-03", "2026-02", "2026-01"]);
    expect(monthOptions(2, "2026-01")).toEqual(["2026-01", "2025-12"]);
    expect(monthOptions(24)).toHaveLength(24);
    expect(monthOptions(1)[0]).toBe(currentMonth());
  });

  it("monthLabel formats Dec 2026", () => {
    expect(monthLabel("2026-12")).toBe("Dec 2026");
    expect(monthLabel("2026-01")).toBe("Jan 2026");
  });
});

describe("aggregateMonthSales", () => {
  const sale = (over: Record<string, unknown>) => ({
    id: "s1",
    total: 20000,
    paid: 20000,
    status: "completed",
    sale_type: "cash",
    created_at: "2026-12-05T10:00:00.000Z",
    sale_items: [],
    ...over,
  });

  it("splits cash / partner / kisti and excludes returned sales", () => {
    const sales = [
      sale({ id: "cash", total: 20000, paid: 20000 }),
      sale({ id: "partner", total: 15490, paid: 5000, sale_items: [] }),
      sale({ id: "kisti", total: 23999, paid: 6513, sale_type: "installment" }),
      sale({ id: "gone", total: 80000, paid: 80000, status: "returned" }),
    ];
    const agg = aggregateMonthSales(sales, new Set(["partner"]));
    expect(agg.total).toBe(59489);
    expect(agg.paid).toBe(31513);
    expect(agg.receivable).toBe(27976);
    expect(agg.count).toBe(3);
    expect(agg.cash).toBe(20000);
    expect(agg.partner).toBe(15490);
    expect(agg.kisti).toBe(23999);
  });

  it("buckets by Dhaka day, not UTC day", () => {
    const sales = [
      // 23:00 Dhaka on the 5th — still the 5th in Dhaka.
      sale({ id: "a", created_at: "2026-12-05T17:00:00.000Z", total: 10000, paid: 10000 }),
      // 01:30 Dhaka on the 6th, although 19:30 UTC on the 5th.
      sale({ id: "b", created_at: "2026-12-05T19:30:00.000Z", total: 5000, paid: 5000 }),
    ];
    const agg = aggregateMonthSales(sales, new Set());
    expect(agg.byDay).toEqual([
      { day: "2026-12-05", total: 10000, count: 1 },
      { day: "2026-12-06", total: 5000, count: 1 },
    ]);
  });
});

describe("monthly profit (same split as the daily profit)", () => {
  it("provisional counts receivables as earned, confirmed only cash received", () => {
    // The audit's example month: ৳15,490 partner sale, ৳5,000 DP, COGS ৳13,800, expenses ৳2,000.
    const profit = computeDailyProfit({
      salesTotal: 15490,
      cashCollected: 5000,
      cogs: 13800,
      expenses: 2000,
    });
    expect(profit.provisional).toBe(-310);
    expect(profit.confirmed).toBe(-10800);
  });

  it("fully-paid month: provisional equals confirmed", () => {
    const profit = computeDailyProfit({
      salesTotal: 60000,
      cashCollected: 60000,
      cogs: 45000,
      expenses: 3000,
    });
    expect(profit).toEqual({ provisional: 12000, confirmed: 12000 });
  });
});

describe("aggregateExpenses", () => {
  it("groups by category, biggest first", () => {
    expect(
      aggregateExpenses([
        { category: "Rent", amount: 20000 },
        { category: "Salary", amount: 35000 },
        { category: "Rent", amount: 5000 },
        { category: "  ", amount: 100 },
      ]),
    ).toEqual({
      total: 60100,
      byCategory: [
        { category: "Salary", amount: 35000 },
        { category: "Rent", amount: 25000 },
        { category: "Other", amount: 100 },
      ],
    });
  });
});

describe("aggregateMonthCashFlow", () => {
  it("closing = opening + cash in − cash out; HQ deposits are not expenses", () => {
    const flow = aggregateMonthCashFlow({
      opening: 10000,
      tx: [
        { kind: "income", amount: 50000, method: "cash", category: "Sales" },
        { kind: "income", amount: 20000, method: "bank", category: "Finance settlement" },
        { kind: "expense", amount: 8000, method: "cash", category: "Rent" },
        { kind: "expense", amount: 15000, method: "cash", category: "HQ deposit" },
        { kind: "expense", amount: 4000, method: "bkash", category: "Salary" },
      ],
    });
    expect(flow.moneyIn).toBe(70000);
    expect(flow.moneyOut).toBe(27000);
    expect(flow.expenses).toBe(12000);
    expect(flow.hqDeposits).toBe(15000);
    expect(flow.cashIn).toBe(50000);
    expect(flow.cashOut).toBe(23000);
    expect(flow.closingCash).toBe(37000);
  });
});

describe("aggregateMonthDues", () => {
  const endIso = monthRange("2026-12").endIso;

  it("customer dues follow the unpaid kisti schedule (customer_dues RPC)", () => {
    const dues = aggregateMonthDues({
      sales: [],
      cases: [],
      purchases: [],
      plans: [
        { id: "p1", customer_id: "c1", created_at: "2026-12-02T10:00:00.000Z" },
        { id: "p2", customer_id: "c2", created_at: "2026-12-03T10:00:00.000Z" },
        // Plan created after the month — not this month's dues.
        { id: "p3", customer_id: "c3", created_at: "2027-01-02T10:00:00.000Z" },
      ],
      installments: [
        { plan_id: "p1", amount: 5000, paid_amount: 5000, cancelled: false },
        { plan_id: "p1", amount: 5000, paid_amount: 2000, cancelled: false },
        { plan_id: "p1", amount: 5000, paid_amount: 0, cancelled: true },
        { plan_id: "p2", amount: 4000, paid_amount: 0, cancelled: false },
        { plan_id: "p3", amount: 9000, paid_amount: 0, cancelled: false },
      ],
      monthEndIso: endIso,
    });
    expect(dues.customerDues).toBe(3000 + 4000);
    expect(dues.customersOwing).toBe(2);
  });

  it("partner: settled-in-month is collected, settled-later is still pending", () => {
    const dues = aggregateMonthDues({
      sales: [
        { id: "s1", customer_id: "c1", total: 16999, paid: 4800, status: "completed" },
        { id: "s2", customer_id: "c2", total: 23999, paid: 6513, status: "completed" },
      ],
      cases: [
        {
          sale_id: "s1",
          amount: 12199,
          status: "settled",
          created_at: "2026-12-05T10:00:00.000Z",
          settled_at: "2026-12-20T10:00:00.000Z",
        },
        {
          sale_id: "s2",
          amount: 17486,
          status: "settled",
          created_at: "2026-12-06T10:00:00.000Z",
          settled_at: "2027-01-04T10:00:00.000Z",
        },
      ],
      purchases: [],
      plans: [],
      installments: [],
      monthEndIso: endIso,
    });
    expect(dues.partner.collected).toBe(12199);
    expect(dues.partner.pending).toBe(17486);
    expect(dues.partner.receivable).toBe(17486);
  });

  it("supplier due is total − returned − paid", () => {
    const dues = aggregateMonthDues({
      sales: [],
      cases: [],
      purchases: [
        { total: 100000, paid: 60000, returned: 5000, created_at: "2026-12-10T10:00:00.000Z" },
        { total: 50000, paid: 50000, returned: 0, created_at: "2026-12-11T10:00:00.000Z" },
        // Bought after the month — not this month's dues.
        { total: 99999, paid: 0, returned: 0, created_at: "2027-01-01T10:00:00.000Z" },
      ],
      plans: [],
      installments: [],
      monthEndIso: endIso,
    });
    expect(dues.supplier).toEqual({ total: 150000, paid: 110000, returned: 5000, due: 35000 });
  });
});

describe("aggregateMonthStock", () => {
  it("movement ledger gives received/sold/closing; value at current cost", () => {
    const stock = aggregateMonthStock({
      recon: [
        {
          product_id: "prod-1",
          brand: "TECNO",
          model: "Spark Go 3",
          variant: null,
          opening: 10,
          receive: 20,
          transfer_in: 0,
          transfer_out: 2,
          sales: 8,
          sales_return: 0,
          purchase_return: 0,
          damage: 0,
          damage_restore: 0,
          adjustment: 0,
          closing: 20,
          on_shelf: 20,
        },
      ],
      productCosts: new Map([["prod-1", 13800]]),
    });
    expect(stock.received).toBe(20);
    expect(stock.sold).toBe(8);
    expect(stock.stockPcs).toBe(20);
    expect(stock.stockValue).toBe(276000);
    expect(stock.byProduct).toEqual([{ label: "TECNO Spark Go 3", pcs: 20, value: 276000 }]);
  });
});

describe("slowStock", () => {
  it("groups phones older than 60 days at month-end", () => {
    const rows = slowStock(
      [
        { label: "Vivo Y28", created_at: "2026-09-01T10:00:00.000Z" },
        { label: "Vivo Y28", created_at: "2026-10-15T10:00:00.000Z" },
        { label: "Vivo Y28", created_at: "2026-12-20T10:00:00.000Z" },
        { label: "Oppo A79", created_at: "2026-10-30T10:00:00.000Z" },
      ],
      "2026-12-31",
    );
    expect(rows).toEqual([
      { label: "Vivo Y28", count: 2, oldestDays: 120 },
      { label: "Oppo A79", count: 1, oldestDays: 61 },
    ]);
  });
});

describe("topModels", () => {
  it("orders by phones sold, then amount, top 5", () => {
    const rows = topModels([
      { label: "A", price: 10000 },
      { label: "B", price: 20000 },
      { label: "A", price: 10000 },
      { label: "B", price: 20000 },
      { label: "C", price: 50000 },
    ]);
    expect(rows).toEqual([
      { label: "B", count: 2, amount: 40000 },
      { label: "A", count: 2, amount: 20000 },
      { label: "C", count: 1, amount: 50000 },
    ]);
  });
});

describe("buildMonthlyPL", () => {
  it("revenue − COGS = gross; gross − expenses = net", () => {
    expect(buildMonthlyPL({ revenue: 100000, cogs: 70000, expenses: 12000 })).toEqual({
      revenue: 100000,
      cogs: 70000,
      grossProfit: 30000,
      expenses: 12000,
      netProfit: 18000,
    });
  });
});

describe("period totals (previous-month comparison)", () => {
  it("sums non-returned sales, string totals included", () => {
    expect(
      aggregatePeriodSalesTotal([
        { total: 20000, status: "completed" },
        { total: "15490", status: "active" },
        { total: 80000, status: "returned" },
      ]),
    ).toBe(35490);
  });

  it("excludes returned sales from every figure — a returned-only period is zero", () => {
    expect(aggregatePeriodSalesTotal([{ total: 9999, status: "returned" }])).toBe(0);
  });

  it("an empty period totals zero", () => {
    expect(aggregatePeriodSalesTotal([])).toBe(0);
    expect(aggregatePeriodCashCollected([])).toBe(0);
  });

  it("sums income transactions only, every method", () => {
    expect(
      aggregatePeriodCashCollected([
        { kind: "income", amount: 20000 },
        { kind: "income", amount: "5000" },
        { kind: "expense", amount: 90000 },
        { kind: "expense", amount: 3000 },
      ]),
    ).toBe(25000);
  });

  it("matches the full aggregates on the same rows", () => {
    // The light totals must agree with sales.total / cashFlow.moneyIn
    // of the full month fetch — same rows, same rules.
    const sales = [
      {
        id: "a",
        total: 20000,
        paid: 20000,
        status: "completed",
        sale_type: "cash",
        created_at: "2026-12-05T10:00:00.000Z",
        sale_items: [],
      },
      {
        id: "b",
        total: 15490,
        paid: 5000,
        status: "completed",
        sale_type: "installment",
        created_at: "2026-12-06T10:00:00.000Z",
        sale_items: [],
      },
      {
        id: "c",
        total: 80000,
        paid: 80000,
        status: "returned",
        sale_type: "cash",
        created_at: "2026-12-07T10:00:00.000Z",
        sale_items: [],
      },
    ];
    const tx = [
      { kind: "income", amount: 20000, method: "cash", category: "" },
      { kind: "income", amount: 5000, method: "bkash", category: "" },
      { kind: "expense", amount: 3000, method: "cash", category: "Rent" },
    ];
    expect(aggregatePeriodSalesTotal(sales)).toBe(aggregateMonthSales(sales, new Set()).total);
    expect(aggregatePeriodCashCollected(tx)).toBe(
      aggregateMonthCashFlow({ opening: 0, tx }).moneyIn,
    );
  });
});
