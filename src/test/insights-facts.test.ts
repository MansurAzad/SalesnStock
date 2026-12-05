import { describe, expect, it } from "vitest";
import { dhakaDayOf, summariseOtherStock, summarisePartnerReceivables } from "@/lib/insights-facts";

describe("dhakaDayOf (M-9: Insights buckets on the Dhaka calendar day)", () => {
  it("puts a 01:00 Dhaka sale on the Dhaka date, not the UTC date", () => {
    // 2026-12-02 01:00 Dhaka == 2026-12-01 19:00Z.
    expect(dhakaDayOf("2026-12-01T19:00:00.000Z")).toBe("2026-12-02");
  });

  it("keeps a 23:30 Dhaka sale on the same Dhaka date", () => {
    // 2026-12-02 23:30 Dhaka == 2026-12-02 17:30Z.
    expect(dhakaDayOf("2026-12-02T17:30:00.000Z")).toBe("2026-12-02");
  });

  it("puts a 00:00 Dhaka sale on the new day", () => {
    expect(dhakaDayOf("2026-12-01T18:00:00.000Z")).toBe("2026-12-02");
  });
});

describe("summarisePartnerReceivables (M-10)", () => {
  const partnerNames = new Map([
    ["p1", "Partner One"],
    ["p2", "Partner Two"],
  ]);
  const branchNames = new Map([
    ["b1", "Vivo Showroom"],
    ["b2", "Oppo Showroom"],
  ]);

  it("counts only pending cases as owed, grouped by partner and branch", () => {
    const out = summarisePartnerReceivables({
      cases: [
        { status: "pending", amount: 100000, partner_id: "p1", branch_id: "b1" },
        { status: "pending", amount: 29997, partner_id: "p1", branch_id: "b1" },
        { status: "pending", amount: 50000, partner_id: "p2", branch_id: "b2" },
        { status: "settled", amount: 80000, partner_id: "p1", branch_id: "b1" },
        { status: "cancelled", amount: 40000, partner_id: "p2", branch_id: "b2" },
        { status: "reversed", amount: 60000, partner_id: "p1", branch_id: "b1" },
      ],
      ledger: [],
      partnerNames,
      branchNames,
    });
    expect(out.pending_cases).toBe(3);
    expect(out.pending_amount).toBe(179997);
    expect(out.by_partner).toEqual([
      { partner: "Partner One", cases: 2, amount: 129997 },
      { partner: "Partner Two", cases: 1, amount: 50000 },
    ]);
    expect(out.by_branch).toEqual({
      "Vivo Showroom": { cases: 2, amount: 129997 },
      "Oppo Showroom": { cases: 1, amount: 50000 },
    });
    expect(out.settled_cash_in_window).toEqual({ amount: 0, events: 0, by_partner: [] });
  });

  it("takes settled cash from the ledger, not from case amounts", () => {
    const out = summarisePartnerReceivables({
      cases: [{ status: "settled", amount: 129997, partner_id: "p1", branch_id: "b1" }],
      ledger: [
        { kind: "received", amount: 129997, partner_id: "p1", branch_id: "b1" },
        { kind: "received", amount: 50000, partner_id: "p2", branch_id: "b2" },
        // A reversal must never count as settlement cash.
        { kind: "paid", amount: 129997, partner_id: "p1", branch_id: "b1" },
      ],
      partnerNames,
      branchNames,
    });
    expect(out.pending_cases).toBe(0);
    expect(out.pending_amount).toBe(0);
    expect(out.settled_cash_in_window.amount).toBe(179997);
    expect(out.settled_cash_in_window.events).toBe(2);
    expect(out.settled_cash_in_window.by_partner).toEqual([
      { partner: "Partner One", events: 1, amount: 129997 },
      { partner: "Partner Two", events: 1, amount: 50000 },
    ]);
  });
});

describe("summariseOtherStock (M-15)", () => {
  it("values damaged and in-transit stock at cost, separately from in-stock", () => {
    const out = summariseOtherStock([
      { status: "in_stock", purchase_price: 13800 },
      { status: "damaged", purchase_price: 13800 },
      { status: "damaged", purchase_price: 13800 },
      { status: "in_transit", purchase_price: 20000 },
      { status: "sold", purchase_price: 13800 },
      { status: "returned", purchase_price: 13800 },
    ]);
    expect(out).toEqual({
      damaged: { units: 2, value_cost: 27600 },
      in_transit: { units: 1, value_cost: 20000 },
    });
  });

  it("is zero when there is no damaged or in-transit stock", () => {
    expect(summariseOtherStock([{ status: "in_stock", purchase_price: 100 }])).toEqual({
      damaged: { units: 0, value_cost: 0 },
      in_transit: { units: 0, value_cost: 0 },
    });
  });
});
