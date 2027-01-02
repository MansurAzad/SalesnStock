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
      paidAtSale: 25000,
      receivable: 140487,
      settled: 0,
      otherDue: 0,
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
      paidAtSale: 5000,
      receivable: 10490,
      settled: 0,
      otherDue: 0,
      count: 1,
    });
  });
  it("all-cash sales have zero receivable", () => {
    expect(
      netSalesBreakdown([
        { total: 45000, paid: 45000, status: "completed" },
        { total: 12000, paid: 12000, status: "completed" },
      ]),
    ).toEqual({
      total: 57000,
      paid: 57000,
      paidAtSale: 57000,
      receivable: 0,
      settled: 0,
      otherDue: 0,
      count: 2,
    });
  });
  it("empty list is all zeros", () => {
    expect(netSalesBreakdown([])).toEqual({
      total: 0,
      paid: 0,
      paidAtSale: 0,
      receivable: 0,
      settled: 0,
      otherDue: 0,
      count: 0,
    });
  });
  it("settled partner case is collected, not receivable (2026-12-15 Honor ৳30,348)", () => {
    const sales = [
      { id: "a", total: 17999, paid: 4550, status: "completed" },
      { id: "b", total: 25999, paid: 9100, status: "completed" },
      { id: "c", total: 20000, paid: 5000, status: "completed" },
      { id: "d", total: 10000, paid: 2000, status: "completed" }, // kisti, no case
      { id: "e", total: 30000, paid: 10000, status: "returned" },
    ];
    const cases = [
      { sale_id: "a", amount: 13449, status: "settled" },
      { sale_id: "b", amount: 16899, status: "settled" },
      { sale_id: "c", amount: 15000, status: "pending" },
      { sale_id: "e", amount: 20000, status: "pending" },
      { sale_id: null, amount: 9999, status: "pending" },
    ];
    const r = netSalesBreakdown(sales, cases);
    expect(r.receivable).toBe(15000);
    expect(r.settled).toBe(30348);
    expect(r.paid).toBe(4550 + 9100 + 5000 + 2000 + 30348);
    expect(r.otherDue).toBe(8000);
    expect(r.paid + r.receivable + r.otherDue).toBe(r.total);
  });
  it("case amount capped at total minus down payment", () => {
    const r = netSalesBreakdown(
      [{ id: "a", total: 10000, paid: 4000, status: "completed" }],
      [{ sale_id: "a", amount: 9000, status: "pending" }],
    );
    expect(r.receivable).toBe(6000);
    expect(r.otherDue).toBe(0);
  });
});
