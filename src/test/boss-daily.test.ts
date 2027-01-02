import { describe, expect, it } from "vitest";
import {
  aggregateBankTransactions,
  aggregateCashPosition,
  aggregateCustomerDues,
  aggregateDailySales,
  aggregateDailyTotals,
  aggregatePartnerPending,
  aggregatePurchases,
  aggregateStockMovement,
  aggregateStockOnHand,
  bossScreenKind,
  computeDailyProfit,
  dhakaWeekday,
  formatDhakaDate,
  isDealerHouseBranch,
} from "@/lib/boss-daily";

// One partner sale (TECNO Spark Go 3, the 2026-12-05 live case): total
// ৳16,999, down payment ৳4,800, cost ৳12,000. One cash sale: ৳30,000
// paid in full, cost ৳25,000. One returned sale, which must count nowhere.
const returnedSale = {
  total: 9999,
  paid: 9999,
  status: "returned",
  sale_items: [{ price: 9999, inventory_items: { purchase_price: 8000 } }],
};
const salesRows = [
  {
    total: 16999,
    paid: 4800,
    status: "active",
    sale_items: [{ price: 16999, inventory_items: { purchase_price: 12000 } }],
  },
  {
    total: 30000,
    paid: 30000,
    status: "active",
    sale_items: [{ price: 30000, inventory_items: { purchase_price: 25000 } }],
  },
  returnedSale,
];

describe("aggregateDailySales", () => {
  it("splits total / paid / partner receivable and counts phones + COGS", () => {
    const s = aggregateDailySales(salesRows);
    expect(s.total).toBe(46999);
    expect(s.paid).toBe(34800);
    expect(s.receivable).toBe(12199);
    expect(s.count).toBe(2);
    expect(s.phones).toBe(2);
    expect(s.cogs).toBe(37000);
  });

  it("excludes returned sales from every figure", () => {
    const s = aggregateDailySales([returnedSale]);
    expect(s).toEqual({
      total: 0,
      paid: 0,
      receivable: 0,
      count: 0,
      phones: 0,
      cogs: 0,
      zeroCostUnits: 0,
    });
  });

  it("handles sales with no items (accessory / legacy rows)", () => {
    const s = aggregateDailySales([{ total: 500, paid: 500, status: "active" }]);
    expect(s.total).toBe(500);
    expect(s.phones).toBe(0);
    expect(s.cogs).toBe(0);
  });
});

describe("aggregateDailyTotals", () => {
  // Same cash book as the aggregateCashPosition fixture below: money in
  // = cash 20000 + card 10000 + MFS 4800 + collections 3000 + other
  // income 12199 = 49999.
  const cashRow = {
    opening_cash: 50000,
    cash_sales: 20000,
    bank_card_sales: 10000,
    mfs_sales: 4800,
    collections: 3000,
    cash_collections: 2000,
    mfs_collections: 1000,
    other_income: 12199,
    cash_other_income: 0,
    expenses: 5000,
    cash_expenses: 4000,
    hq_deposits: 10000,
    cash_deposits: 10000,
    closing_cash: 58000,
    counted_cash: null,
    variance: null,
    balanced: false,
  };

  it("totals headline sales and all-methods cash collected", () => {
    const t = aggregateDailyTotals(salesRows, cashRow);
    expect(t).toEqual({ salesTotal: 46999, cashCollected: 49999 });
  });

  it("excludes returned sales and tolerates a missing cash row", () => {
    expect(aggregateDailyTotals([returnedSale], cashRow)).toEqual({
      salesTotal: 0,
      cashCollected: 49999,
    });
    expect(aggregateDailyTotals(salesRows, null)).toEqual({
      salesTotal: 46999,
      cashCollected: 0,
    });
  });

  it("returns zeros for an empty day", () => {
    expect(aggregateDailyTotals([], null)).toEqual({ salesTotal: 0, cashCollected: 0 });
    expect(aggregateDailyTotals([], undefined)).toEqual({ salesTotal: 0, cashCollected: 0 });
  });
});

describe("computeDailyProfit", () => {
  it("counts the partner receivable in provisional profit but not in confirmed", () => {
    // Sales ৳46,999 (incl. ৳12,199 partner receivable), cash collected
    // ৳34,800, COGS ৳37,000, expenses ৳2,000.
    const p = computeDailyProfit({
      salesTotal: 46999,
      cashCollected: 34800,
      cogs: 37000,
      expenses: 2000,
    });
    expect(p.provisional).toBe(46999 - 37000 - 2000); // 7,999
    expect(p.confirmed).toBe(34800 - 37000 - 2000); // −4,200
    expect(p.provisional - p.confirmed).toBe(12199); // exactly the receivable
  });

  it("agrees when everything is cash (no receivable)", () => {
    const p = computeDailyProfit({
      salesTotal: 30000,
      cashCollected: 30000,
      cogs: 25000,
      expenses: 1000,
    });
    expect(p.provisional).toBe(4000);
    expect(p.confirmed).toBe(4000);
  });

  it("confirmed profit rises when a partner settlement lands (other income)", () => {
    const before = computeDailyProfit({
      salesTotal: 0,
      cashCollected: 0,
      cogs: 0,
      expenses: 0,
    });
    const after = computeDailyProfit({
      salesTotal: 0,
      cashCollected: 12199,
      cogs: 0,
      expenses: 0,
    });
    expect(after.confirmed - before.confirmed).toBe(12199);
  });
});

describe("aggregateCashPosition", () => {
  const row = {
    opening_cash: 50000,
    cash_sales: 20000,
    bank_card_sales: 10000,
    mfs_sales: 4800,
    collections: 3000,
    cash_collections: 2000,
    mfs_collections: 1000,
    other_income: 12199,
    cash_other_income: 0,
    expenses: 5000,
    cash_expenses: 4000,
    hq_deposits: 10000,
    cash_deposits: 10000,
    closing_cash: 58000,
    counted_cash: null,
    variance: null,
    balanced: false,
  };

  it("builds the drawer identity from the cash buckets only", () => {
    const c = aggregateCashPosition(row);
    expect(c.openingCash).toBe(50000);
    expect(c.cashIn).toBe(20000 + 2000 + 0);
    expect(c.cashOut).toBe(4000 + 10000);
    expect(c.closingCash).toBe(58000);
    expect(c.openingCash + c.cashIn - c.cashOut).toBe(c.closingCash);
  });

  it("counts all-methods money in for the confirmed-profit input", () => {
    const c = aggregateCashPosition(row);
    expect(c.moneyIn).toBe(20000 + 10000 + 4800 + 3000 + 12199);
    expect(c.moneyOut).toBe(5000 + 10000);
    expect(c.expenses).toBe(5000);
  });

  it("returns zeros (not a crash) when the RPC returns no row", () => {
    const c = aggregateCashPosition(null);
    expect(c.openingCash).toBe(0);
    expect(c.moneyIn).toBe(0);
    expect(c.countedCash).toBeNull();
  });
});

describe("aggregateStockMovement", () => {
  it("sums the movement-ledger rows for the day", () => {
    const m = aggregateStockMovement([
      {
        product_id: "p1",
        brand: "Vivo",
        model: "Y05",
        variant: "64",
        opening: 10,
        receive: 5,
        transfer_in: 2,
        transfer_out: 1,
        sales: 4,
        sales_return: 0,
        purchase_return: 0,
        damage: 1,
        damage_restore: 0,
        adjustment: 0,
        closing: 11,
        on_shelf: 11,
      },
      {
        product_id: "p2",
        brand: "Oppo",
        model: "A3",
        variant: null,
        opening: 3,
        receive: 0,
        transfer_in: 0,
        transfer_out: 0,
        sales: 1,
        sales_return: 1,
        purchase_return: 0,
        damage: 0,
        damage_restore: 0,
        adjustment: 0,
        closing: 3,
        on_shelf: 3,
      },
    ]);
    expect(m.opening).toBe(13);
    expect(m.received).toBe(5);
    expect(m.transferredIn).toBe(2);
    expect(m.transferredOut).toBe(1);
    expect(m.sold).toBe(5);
    expect(m.returned).toBe(1);
    expect(m.damaged).toBe(1);
    expect(m.closing).toBe(14);
    expect(m.onShelf).toBe(14);
  });
});

describe("aggregateStockOnHand", () => {
  it("totals qty and cost / retail value, keeping damaged separate", () => {
    const s = aggregateStockOnHand([
      {
        product_id: "p1",
        brand: "Vivo",
        model: "Y05",
        variant: "64",
        qty: 10,
        cost_value: 120000,
        retail_value: 169990,
        damaged_qty: 1,
        damaged_cost_value: 12000,
        in_transit_qty: 2,
        in_transit_cost_value: 24000,
      },
    ]);
    expect(s.qty).toBe(10);
    expect(s.costValue).toBe(120000);
    expect(s.retailValue).toBe(169990);
    expect(s.damagedQty).toBe(1);
    expect(s.inTransitQty).toBe(2);
  });
});

describe("aggregateCustomerDues", () => {
  it("sums legacy kisti dues only and counts owing customers", () => {
    const d = aggregateCustomerDues([
      { customer_id: "c1", due_amount: 5000, overdue_amount: 2000 },
      { customer_id: "c2", due_amount: 0, overdue_amount: 0 },
      { customer_id: "c3", due_amount: 7500, overdue_amount: 7500 },
    ]);
    expect(d.total).toBe(12500);
    expect(d.overdue).toBe(9500);
    expect(d.customers).toBe(2);
  });
});

describe("aggregatePartnerPending", () => {
  it("counts pending cases only — settled money is no longer owed", () => {
    const p = aggregatePartnerPending([
      { id: "a", amount: 12199, status: "pending" },
      { id: "b", amount: 17486, status: "pending" },
      { id: "c", amount: 9000, status: "settled" },
      { id: "d", amount: 5000, status: "cancelled" },
    ]);
    expect(p.total).toBe(12199 + 17486);
    expect(p.count).toBe(2);
  });
});

describe("aggregatePurchases / aggregateBankTransactions", () => {
  it("totals purchases created today", () => {
    const p = aggregatePurchases([
      { total: 100000, paid: 60000 },
      { total: 50000, paid: 50000 },
    ]);
    expect(p).toEqual({ count: 2, total: 150000, paid: 110000 });
  });

  it("splits bank transactions in / out by kind", () => {
    const b = aggregateBankTransactions([
      {
        id: "1",
        kind: "income",
        amount: 50000,
        method: "bank",
        category: "Sales",
        note: null,
        created_at: "",
        ref_id: null,
      },
      {
        id: "2",
        kind: "expense",
        amount: 20000,
        method: "bank",
        category: "Supplier",
        note: null,
        created_at: "",
        ref_id: null,
      },
    ]);
    expect(b).toEqual({ in: 50000, out: 20000, count: 2 });
  });
});

describe("Dhaka-date handling", () => {
  it("names the weekday of a Dhaka date without the device timezone", () => {
    expect(dhakaWeekday("2026-12-05")).toBe("Saturday");
    expect(dhakaWeekday("2026-12-06")).toBe("Sunday");
    expect(dhakaWeekday("2026-01-01")).toBe("Thursday");
  });

  it("formats a Dhaka date for the screen header", () => {
    expect(formatDhakaDate("2026-12-05")).toBe("Sat, 5 Dec 2026");
  });

  it("returns empty for a broken date instead of throwing", () => {
    expect(dhakaWeekday("not-a-date")).toBe("");
    expect(formatDhakaDate("")).toBe("");
  });
});

describe("dealer-house vs brand-shop selection", () => {
  it("uses the is_dealer_house flag, never the branch name", () => {
    expect(isDealerHouseBranch({ is_dealer_house: true })).toBe(true);
    expect(isDealerHouseBranch({ is_dealer_house: false })).toBe(false);
    expect(isDealerHouseBranch({})).toBe(false);
    expect(isDealerHouseBranch(null)).toBe(false);
    expect(isDealerHouseBranch(undefined)).toBe(false);
  });

  it("sends the dealer house to 3 screens and a brand shop to 1", () => {
    expect(bossScreenKind({ is_dealer_house: true })).toBe("dealer-house");
    expect(bossScreenKind({ is_dealer_house: false })).toBe("brand-shop");
    expect(bossScreenKind({ name: "Konabari Dealer House" } as never)).toBe("brand-shop");
  });
});
