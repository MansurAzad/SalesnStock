import { describe, expect, it } from "vitest";
import { receiptDiscountRows } from "@/lib/receipt-math";
import { belowCostMessage, posDiscountNeedsApproval, roundMoney } from "@/lib/pos-discount";
import { overdueKistiTotal } from "@/lib/customer-outstanding";

/** The receipt rows must always explain the gap: subtotal + rows = total. */
function rowsAddUp(subtotal: number, rows: [string, number][], total: number): boolean {
  const sum = rows.reduce((a, [, v]) => a + v, 0);
  return Math.abs(subtotal + sum - total) < 0.005;
}

describe("receipt discount rows (L-4)", () => {
  it("cash sale: the discount line is subtotal - total", () => {
    const rows = receiptDiscountRows({
      saleType: "cash",
      subtotal: 50000,
      total: 49000,
      downPaymentDiscount: 0,
    });
    expect(rows).toEqual([["Discount", -1000]]);
    expect(rowsAddUp(50000, rows, 49000)).toBe(true);
  });

  it("partner sale at catalogue prices: only the down-payment discount shows", () => {
    const rows = receiptDiscountRows({
      saleType: "installment",
      subtotal: 15490,
      total: 14990,
      downPaymentDiscount: 500,
    });
    expect(rows).toEqual([["Down payment discount", -500]]);
    expect(rowsAddUp(15490, rows, 14990)).toBe(true);
  });

  it("partner sale with till prices edited DOWN: the rest is a price adjustment", () => {
    // Catalogue 15,000, till 14,800, DP discount 500 -> total 14,300.
    const rows = receiptDiscountRows({
      saleType: "installment",
      subtotal: 15000,
      total: 14300,
      downPaymentDiscount: 500,
    });
    expect(rows).toEqual([
      ["Price adjustment", -200],
      ["Down payment discount", -500],
    ]);
    expect(rowsAddUp(15000, rows, 14300)).toBe(true);
  });

  it("partner sale with till prices edited ABOVE catalogue: rows still add up (audit case)", () => {
    // Catalogue 15,000, till 15,500, DP discount 500 -> total 15,000 and the
    // stored effective discount is 0. The old
    // `max(discount - down_payment_discount, 0)` split showed a -500 DP line
    // against a 15,000 subtotal, so the rows summed to 14,500, not 15,000.
    const rows = receiptDiscountRows({
      saleType: "installment",
      subtotal: 15000,
      total: 15000,
      downPaymentDiscount: 500,
    });
    expect(rows).toEqual([["Down payment discount", 0]]);
    expect(rowsAddUp(15000, rows, 15000)).toBe(true);
  });

  it("never shows a down-payment discount larger than the subtotal-total gap", () => {
    const rows = receiptDiscountRows({
      saleType: "installment",
      subtotal: 15000,
      total: 14800,
      downPaymentDiscount: 500,
    });
    // Gap is only 200, so the DP line is capped at 200, not 500.
    expect(rows).toEqual([["Down payment discount", -200]]);
    expect(rowsAddUp(15000, rows, 14800)).toBe(true);
  });
});

describe("POS discount limit mirror (L-5)", () => {
  it("cash sale: effective discount capped against the catalogue subtotal", () => {
    const base = {
      saleType: "cash" as const,
      discountAmount: 1000,
      listSubtotal: 50000,
      baseDownPayment: 0,
      maxDiscountPct: 10,
      belowCost: false,
    };
    expect(posDiscountNeedsApproval({ ...base, effectiveDiscount: 5000 })).toBe(false);
    expect(posDiscountNeedsApproval({ ...base, effectiveDiscount: 5001 })).toBe(true);
  });

  it("partner sale: down-payment discount capped against the down payment", () => {
    const base = {
      saleType: "installment" as const,
      listSubtotal: 50000,
      baseDownPayment: 10000,
      maxDiscountPct: 10,
      belowCost: false,
      effectiveDiscount: 900,
    };
    // 10% of the 10,000 down payment is 1,000.
    expect(posDiscountNeedsApproval({ ...base, discountAmount: 1000 })).toBe(false);
    expect(posDiscountNeedsApproval({ ...base, discountAmount: 1001 })).toBe(true);
  });

  it("partner sale: no false approval when lines were edited down (old code demanded a manager)", () => {
    // List 50,000, down payment 10,000, 10% limit. The till prices were
    // edited down so the effective discount is 4,000 — above the
    // down-payment limit (1,000) but inside the list limit (5,000) — while
    // the down-payment discount itself is only 400. The server (0030 outer
    // check + create_sale inner check) approves this without a manager; the
    // old POS compared the 4,000 effective discount against the 1,000
    // down-payment limit and demanded one.
    expect(
      posDiscountNeedsApproval({
        saleType: "installment",
        discountAmount: 400,
        effectiveDiscount: 4000,
        listSubtotal: 50000,
        baseDownPayment: 10000,
        maxDiscountPct: 10,
        belowCost: false,
      }),
    ).toBe(false);
  });

  it("partner sale: no false pass when lines were edited up (old code waved it through)", () => {
    // List 15,000, till 16,000, down payment 5,000, DP discount 1,000,
    // 10% limit. The effective discount is 0 (till above catalogue), so the
    // old POS saw nothing over the 500 down-payment limit — but the server's
    // 0030 check rejects a 1,000 discount against a 500 limit without a
    // manager, and checkout would have failed server-side.
    expect(
      posDiscountNeedsApproval({
        saleType: "installment",
        discountAmount: 1000,
        effectiveDiscount: 0,
        listSubtotal: 15000,
        baseDownPayment: 5000,
        maxDiscountPct: 10,
        belowCost: false,
      }),
    ).toBe(true);
  });

  it("below cost always needs approval, whatever the discount", () => {
    expect(
      posDiscountNeedsApproval({
        saleType: "cash",
        discountAmount: 0,
        effectiveDiscount: 0,
        listSubtotal: 50000,
        baseDownPayment: 0,
        maxDiscountPct: 10,
        belowCost: true,
      }),
    ).toBe(true);
  });

  it("rounds the limit to 2 decimals like the server's round(x, 2)", () => {
    expect(roundMoney(774.75)).toBe(774.75);
    expect(roundMoney(774.755)).toBe(774.76);
    // 5% of 15,495 is 774.75 — an effective discount of exactly that is fine.
    expect(
      posDiscountNeedsApproval({
        saleType: "cash",
        discountAmount: 774.75,
        effectiveDiscount: 774.75,
        listSubtotal: 15495,
        baseDownPayment: 0,
        maxDiscountPct: 5,
        belowCost: false,
      }),
    ).toBe(false);
    expect(
      posDiscountNeedsApproval({
        saleType: "cash",
        discountAmount: 774.76,
        effectiveDiscount: 774.76,
        listSubtotal: 15495,
        baseDownPayment: 0,
        maxDiscountPct: 5,
        belowCost: false,
      }),
    ).toBe(true);
  });
});

describe("below-cost warning (L-21, POS half)", () => {
  it("HQ sees the amount the shop paid", () => {
    expect(belowCostMessage(true, "৳13,800")).toContain("৳13,800");
  });

  it("non-HQ roles get the generic wording with no amount", () => {
    const msg = belowCostMessage(false, "৳13,800");
    expect(msg).not.toContain("13,800");
    expect(msg).not.toContain("৳");
    expect(msg).toMatch(/below what the shop paid/i);
    expect(msg).toMatch(/manager/i);
  });
});

describe("overdue kisti total (L-17)", () => {
  const today = "2026-12-05";
  it("sums only overdue, unpaid, non-cancelled installments", () => {
    expect(
      overdueKistiTotal(
        [
          { amount: 10000, paid_amount: 4000, due_date: "2026-12-01" },
          { amount: 5000, paid_amount: 5000, due_date: "2026-12-01" },
          { amount: 8000, paid_amount: 0, due_date: "2026-12-10" },
          { amount: 7000, paid_amount: 1000, due_date: "2026-11-20", cancelled: true },
        ],
        today,
      ),
    ).toBe(6000);
  });

  it("an overpaid legacy installment never drags the total down", () => {
    // Fully overpaid (paid > amount) is filtered out, and the per-row
    // max(0, ...) clamp means no row can contribute a negative amount.
    expect(
      overdueKistiTotal(
        [
          { amount: 10000, paid_amount: 12000, due_date: "2026-12-01" },
          { amount: 5000, paid_amount: 2000, due_date: "2026-12-01" },
        ],
        today,
      ),
    ).toBe(3000);
    expect(
      overdueKistiTotal([{ amount: 10000, paid_amount: 12000, due_date: "2026-12-01" }], today),
    ).toBe(0);
  });

  it("returns 0 when nothing is overdue", () => {
    expect(overdueKistiTotal([], today)).toBe(0);
    expect(
      overdueKistiTotal([{ amount: 5000, paid_amount: 0, due_date: "2026-12-05" }], today),
    ).toBe(0);
  });
});
