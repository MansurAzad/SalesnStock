import { describe, expect, it } from "vitest";
import { customerOutstanding, partnerReceivable } from "@/lib/customer-outstanding";

describe("partner receivable on the customer page (H-9)", () => {
  it("partner sale before settlement: outstanding excludes the partner portion and the separate line shows it", () => {
    const sales = [{ id: "sale-1", total: 129997, paid: 0, status: "active" }];
    const cases = [{ sale_id: "sale-1", amount: 129997, status: "pending" }];

    const { financed, owesUs } = partnerReceivable(sales, cases);
    expect(financed).toBe(129997);
    expect(owesUs).toBe(129997);
    // The customer paid nothing and owes nothing themself; the 129,997 is
    // the partner's, not a customer due.
    expect(customerOutstanding(129997, 0, 0, financed)).toBe(0);
  });
  it("partner sale after settlement: outstanding still excludes it and the separate line shows 0 (settled)", () => {
    const sales = [{ id: "sale-1", total: 129997, paid: 0, status: "active" }];
    const cases = [{ sale_id: "sale-1", amount: 129997, status: "settled" }];

    const { financed, owesUs } = partnerReceivable(sales, cases);
    // The share stays out of the customer's due — settle_finance never
    // touches sales, so without this the due would jump back to 129,997.
    expect(financed).toBe(129997);
    expect(customerOutstanding(129997, 0, 0, financed)).toBe(0);
    // ...but the partner has paid, so nothing is still owed by the partner.
    expect(owesUs).toBe(0);
  });
  it("plain cash sale and legacy kisti sale are unchanged", () => {
    // Cash sale, no case at all.
    expect(
      partnerReceivable([{ id: "s1", total: 50000, paid: 50000, status: "active" }], []),
    ).toEqual({
      financed: 0,
      owesUs: 0,
    });
    expect(customerOutstanding(50000, 50000, 0, 0)).toBe(0);
    // Legacy kisti sale: total 60,000, DP 10,000 paid, 20,000 collected on
    // installments — the remaining 30,000 is still the customer's own due.
    expect(
      partnerReceivable([{ id: "s2", total: 60000, paid: 10000, status: "active" }], []),
    ).toEqual({ financed: 0, owesUs: 0 });
    expect(customerOutstanding(60000, 10000, 20000, 0)).toBe(30000);
  });
  it("cancelled case does not keep subtracting (partner off the hook, customer owes it)", () => {
    const sales = [{ id: "sale-1", total: 80000, paid: 20000, status: "active" }];
    const cases = [{ sale_id: "sale-1", amount: 60000, status: "cancelled" }];

    expect(partnerReceivable(sales, cases)).toEqual({ financed: 0, owesUs: 0 });
    expect(customerOutstanding(80000, 20000, 0, 0)).toBe(60000);
  });
  it("returned sale contributes nothing", () => {
    const sales = [{ id: "sale-1", total: 129997, paid: 0, status: "returned" }];
    const cases = [{ sale_id: "sale-1", amount: 129997, status: "reversed" }];

    expect(partnerReceivable(sales, cases)).toEqual({ financed: 0, owesUs: 0 });
  });
  it("case amount above the sale balance and duplicate cases never double-subtract", () => {
    // Edited case amount (M-3) larger than total - paid, and two cases on
    // one sale: the share is capped at the sale's unpaid balance.
    const sales = [{ id: "sale-1", total: 100000, paid: 30000, status: "active" }];
    const cases = [
      { sale_id: "sale-1", amount: 90000, status: "pending" },
      { sale_id: "sale-1", amount: 90000, status: "pending" },
    ];

    expect(partnerReceivable(sales, cases)).toEqual({ financed: 70000, owesUs: 70000 });
    expect(customerOutstanding(100000, 30000, 0, 70000)).toBe(0);
  });
  it("partially settled partner sale: settled share stays excluded, pending share still owed", () => {
    // One sale, two cases: 40,000 already settled, 30,000 still pending.
    const sales = [{ id: "sale-1", total: 100000, paid: 30000, status: "active" }];
    const cases = [
      { sale_id: "sale-1", amount: 40000, status: "settled" },
      { sale_id: "sale-1", amount: 30000, status: "pending" },
    ];

    const { financed, owesUs } = partnerReceivable(sales, cases);
    expect(financed).toBe(70000);
    expect(owesUs).toBe(30000);
    expect(customerOutstanding(100000, 30000, 0, financed)).toBe(0);
  });
});
