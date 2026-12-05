import { describe, expect, it } from "vitest";
import { netSalesBreakdown } from "@/lib/sales-breakdown";

describe("net sales breakdown (H-6)", () => {
  it("mixed cash + partner sales: paid, receivable and total add up", () => {
    const sales = [
      // The audit's example: ৳15,490 partner sale, ৳5,000 DP — ৳10,490
      // is still owed by the partner, not cash in hand.
      { total: 15490, paid: 5000, status: "completed" },
      { total: 20000, paid: 20000, status: "completed" },
      { total: 129997, paid: 0, status: "completed" },
    ];

    expect(netSalesBreakdown(sales)).toEqual({
      total: 165487,
      paid: 25000,
      receivable: 140487,
      count: 3,
    });
  });
  it("returned sale is excluded from every figure", () => {
    const sales = [
      { total: 15490, paid: 5000, status: "completed" },
      // Returned after the fact: its full price, its DP and its
      // receivable must all disappear from the breakdown.
      { total: 80000, paid: 80000, status: "returned" },
      { total: 60000, paid: 10000, status: "returned" },
    ];

    expect(netSalesBreakdown(sales)).toEqual({
      total: 15490,
      paid: 5000,
      receivable: 10490,
      count: 1,
    });
  });
  it("all-cash sales have zero receivable", () => {
    expect(
      netSalesBreakdown([
        { total: 45000, paid: 45000, status: "completed" },
        { total: 12000, paid: 12000, status: "completed" },
      ]),
    ).toEqual({ total: 57000, paid: 57000, receivable: 0, count: 2 });
  });
  it("empty list is all zeros", () => {
    expect(netSalesBreakdown([])).toEqual({
      total: 0,
      paid: 0,
      receivable: 0,
      count: 0,
    });
  });
  it("a partner sale settled later still counts its receivable until the sale row changes", () => {
    // settle_finance never touches sales.paid, so the breakdown keeps
    // showing the receivable until the sale itself is returned — the
    // Accounts page is where the settlement cash lands. The label
    // "(incl. partner receivables)" is what makes that honest.
    expect(netSalesBreakdown([{ total: 129997, paid: 0, status: "completed" }])).toEqual({
      total: 129997,
      paid: 0,
      receivable: 129997,
      count: 1,
    });
  });
});
