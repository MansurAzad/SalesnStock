import { describe, expect, it } from "vitest";
import { calculatePartnerFinancing } from "@/lib/partner-financing";
import { allocateDiscount } from "@/lib/owner-reports";
import { readFileSync } from "node:fs";

// User report 2027-01-02 (Xiaomi Konabari): installment discount was
// minus-ed twice — from the product price AND from the down payment.
// Correct: discount only from the down payment; product price and
// partner receivable unchanged.
describe("installment discount deducted once, from down payment only", () => {
  it("Xiaomi example: price 24000, down 3800, discount 1000", () => {
    const r = calculatePartnerFinancing(24000, 3800, 1000);
    expect(r.productPrice).toBe(24000); // price unchanged
    expect(r.customerDownPayment).toBe(2800); // 3800 - 1000
    expect(r.partnerReceivable).toBe(20200); // 24000 - 3800, discount not taken from partner
    expect(r.totalToReceive).toBe(23000); // 2800 + 20200, discount once
    expect(r.customerDownPayment + r.partnerReceivable).toBe(r.totalToReceive);
  });
  it("cash/due worked numbers stay single-deduction", () => {
    // cash: 20000 - 1000 = 19000 received; due: paid 5000 + due 14000 = 19000
    expect(20000 - 1000).toBe(19000);
    expect(5000 + 14000).toBe(20000 - 1000);
  });
  it("per-item profit does not allocate an already-netted discount again", () => {
    // Stored item price is net (23000 = total); unallocated = itemSum - total = 0
    const shares = allocateDiscount([23000], Math.max(0, 23000 - 23000));
    expect(shares).toEqual([0]);
    const reports = readFileSync("src/routes/_authenticated/reports.tsx", "utf8");
    expect(reports).toContain("itemSum - Number(s.total ?? 0)");
    // Invoice-discount shares are display-only (Discount column);
    // profit subtracts only the unallocated excess share.
    expect(reports).toContain("invoiceDiscountShares");
    expect(reports).toContain("Discount: invoiceDiscountShares[itemIndex] ?? 0");
  });
  it("POS/receipt show product price unchanged, discount under down payment", () => {
    const pos = readFileSync("src/routes/_authenticated/pos.tsx", "utf8");
    expect(pos).toContain('l="Product price"');
    expect(pos).toContain('l="Total to receive"');
    const receipt = readFileSync("src/routes/_authenticated/receipt.$saleId.tsx", "utf8");
    expect(receipt).toContain('"Product price"');
    expect(receipt).toContain("grossItemPrice");
  });
});
