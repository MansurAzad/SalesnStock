import { describe, expect, it } from "vitest";
import {
  buildReturnSaleArgs,
  effectivePartnerRefundMethod,
  partnerRefundOwed,
  settlementMethod,
  settledCases,
} from "@/lib/return-sale";

describe("return_sale dialog logic (H-3)", () => {
  it("no settled case: confirmed=false, method=null — dialog behaves exactly as before", () => {
    // Cash sale, pending case, or already-cancelled case: no partner
    // section is shown, so nothing partner-related is ever passed.
    expect(
      buildReturnSaleArgs({
        saleId: "sale-1",
        reason: "defective",
        method: "cash",
        hasSettledCase: false,
        partnerConfirmed: false,
        partnerMethod: null,
      }),
    ).toEqual({
      _sale: "sale-1",
      _reason: "defective",
      _method: "cash",
      _partner_refund_confirmed: false,
      _partner_refund_method: null,
    });
  });
  it("customer-refund method is never copied into the partner-refund method", () => {
    // The dialog prefills the customer refund with the sale method
    // (cash here); that prefill must NOT carry over to the partner leg.
    const args = buildReturnSaleArgs({
      saleId: "sale-1",
      reason: "defective",
      method: "cash",
      hasSettledCase: true,
      partnerConfirmed: true,
      partnerMethod: null,
    });
    expect(args._method).toBe("cash");
    expect(args._partner_refund_method).toBeNull();
  });
  it("settled case, box unchecked: confirmed=false but the picked method is still passed", () => {
    // 0047 validates a supplied partner method even when unconfirmed,
    // so the dialog passes it through; the server simply writes no
    // `paid` leg and records the refund as PENDING instead.
    expect(
      buildReturnSaleArgs({
        saleId: "sale-1",
        reason: "defective",
        method: "bkash",
        hasSettledCase: true,
        partnerConfirmed: false,
        partnerMethod: "bank",
      }),
    ).toEqual({
      _sale: "sale-1",
      _reason: "defective",
      _method: "bkash",
      _partner_refund_confirmed: false,
      _partner_refund_method: "bank",
    });
  });
  it("settled case, box checked with a picked method: confirmed=true and that method", () => {
    expect(
      buildReturnSaleArgs({
        saleId: "sale-1",
        reason: "defective",
        method: "cash",
        hasSettledCase: true,
        partnerConfirmed: true,
        partnerMethod: "cash",
      }),
    ).toEqual({
      _sale: "sale-1",
      _reason: "defective",
      _method: "cash",
      _partner_refund_confirmed: true,
      _partner_refund_method: "cash",
    });
  });
  it("settled case, box checked with no method picked: confirmed=true, method=null", () => {
    // NULL means the server falls back to the settlement method, then
    // 'bank' — a confirmed return with no method still works.
    expect(
      buildReturnSaleArgs({
        saleId: "sale-1",
        reason: "defective",
        method: "cash",
        hasSettledCase: true,
        partnerConfirmed: true,
        partnerMethod: null,
      }),
    ).toEqual({
      _sale: "sale-1",
      _reason: "defective",
      _method: "cash",
      _partner_refund_confirmed: true,
      _partner_refund_method: null,
    });
  });
  it("settledCases picks only status='settled'", () => {
    const cases = [
      { id: "c1", status: "pending" },
      { id: "c2", status: "settled" },
      { id: "c3", status: "cancelled" },
      { id: "c4", status: "reversed" },
    ];
    expect(settledCases(cases)).toEqual([{ id: "c2", status: "settled" }]);
  });
  it("partnerRefundOwed sums only the received rows of settled cases", () => {
    // Legacy partial settlement: the case is for ৳129,997 but only
    // ৳120,000 was ever received — only ৳120,000 can be owed back.
    // A received row pointing at a non-settled case is ignored.
    const received = [
      { case_id: "c2", amount: 120000, method: "bank", created_at: "2026-11-20T10:00:00Z" },
      { case_id: "c1", amount: 50000, method: "cash", created_at: "2026-11-21T10:00:00Z" },
      { case_id: null, amount: 999, method: "cash", created_at: "2026-11-22T10:00:00Z" },
    ];
    expect(partnerRefundOwed(["c2"], received)).toBe(120000);
  });
  it("partnerRefundOwed is 0 for a legacy zero settlement (nothing was ever received)", () => {
    expect(partnerRefundOwed(["c2"], [])).toBe(0);
  });
  it("settlementMethod is the latest received row's method; null when none", () => {
    const received = [
      { case_id: "c2", amount: 60000, method: "bank", created_at: "2026-11-20T10:00:00Z" },
      { case_id: "c2", amount: 69997, method: "cash", created_at: "2026-11-21T10:00:00Z" },
    ];
    expect(settlementMethod(received)).toBe("cash");
    expect(settlementMethod([])).toBeNull();
  });
  it("effectivePartnerRefundMethod: picked wins, then settlement, then bank", () => {
    expect(effectivePartnerRefundMethod("cash", "bank")).toBe("cash");
    expect(effectivePartnerRefundMethod(null, "bank")).toBe("bank");
    expect(effectivePartnerRefundMethod("", "  ")).toBe("bank");
    expect(effectivePartnerRefundMethod(null, null)).toBe("bank");
  });
});
