// Full-CRUD Phase 2 (0074–0075) UI flows: reversal-row eligibility, the
// 0032 payment cap, RPC names/args, and reason gating.
//
// The RPC behaviour itself is proven by the live apply + psql run against
// a fresh local Postgres; these tests pin the client side: which payment
// rows show Edit/Delete, what the dialogs send, and that the cap is
// checked before any RPC call is made (plan §5.2.3 + §5.2.5).
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rpcCalls: [] as Array<{ name: string; args: unknown }>,
  rpcError: null as { message: string } | null,
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    rpc: async (name: string, args: unknown) => {
      state.rpcCalls.push({ name, args });
      return { data: null, error: state.rpcError };
    },
  },
}));

import {
  deletePurchasePayment,
  isDeletablePurchasePayment,
  isEditablePurchasePayment,
  isReversalPayment,
  maxPayableAfterEdit,
  updatePurchase,
  updatePurchasePayment,
  validatePurchasePaymentAmount,
} from "@/lib/full-crud-phase2";

function resetState() {
  state.rpcCalls = [];
  state.rpcError = null;
}

const totals = { total: 50000, returned: 0, paid: 20000 };

describe("reversal payment rows (0075 L-7) are never editable", () => {
  it("a negative row is a reversal", () => {
    expect(isReversalPayment({ id: "r1", amount: -20000, method: "cash", created_at: "" })).toBe(
      true,
    );
    expect(isReversalPayment({ id: "p1", amount: 20000, method: "cash", created_at: "" })).toBe(
      false,
    );
    expect(isReversalPayment({ id: "p2", amount: 0, method: "cash", created_at: "" })).toBe(false);
  });

  it("real payments offer edit and delete; reversal rows offer neither", () => {
    const real = { id: "p1", amount: 20000, method: "cash", created_at: "" };
    const reversal = { id: "r1", amount: -20000, method: "cash", created_at: "" };
    expect(isEditablePurchasePayment(real)).toBe(true);
    expect(isDeletablePurchasePayment(real)).toBe(true);
    expect(isEditablePurchasePayment(reversal)).toBe(false);
    expect(isDeletablePurchasePayment(reversal)).toBe(false);
  });
});

describe("payment cap — client version of 0032's pay_supplier formula", () => {
  it("the new total paid may not pass total − returned", () => {
    // paid 20000, editing the 20000 payment: at most 50000 total.
    expect(maxPayableAfterEdit(totals, 20000)).toBe(50000);
    expect(validatePurchasePaymentAmount(50000, totals, 20000)).toBeNull();
    expect(validatePurchasePaymentAmount(50001, totals, 20000)).toBe("Amount exceeds supplier due");
  });

  it("returns lower the cap: total 50000, returned 10000, paid 20000, old 20000 → at most 40000", () => {
    const withReturn = { total: 50000, returned: 10000, paid: 20000 };
    expect(maxPayableAfterEdit(withReturn, 20000)).toBe(40000);
    expect(validatePurchasePaymentAmount(40000, withReturn, 20000)).toBeNull();
    expect(validatePurchasePaymentAmount(40001, withReturn, 20000)).toBe(
      "Amount exceeds supplier due",
    );
  });

  it("a partial edit keeps the other payments in the cap", () => {
    // paid 35000 across two payments; editing a 15000 one up to 30000
    // leaves 20000 + 30000 = 50000 — exactly the total.
    const two = { total: 50000, returned: 0, paid: 35000 };
    expect(validatePurchasePaymentAmount(30000, two, 15000)).toBeNull();
    expect(validatePurchasePaymentAmount(30001, two, 15000)).toBe("Amount exceeds supplier due");
  });

  it("a zero or negative amount is refused before the cap is even checked", () => {
    expect(validatePurchasePaymentAmount(0, totals, 20000)).toBe(
      "Enter an amount greater than zero",
    );
    expect(validatePurchasePaymentAmount(-5, totals, 20000)).toBe(
      "Enter an amount greater than zero",
    );
  });
});

describe("RPC wrappers — names, args and reason gating", () => {
  it("updatePurchase calls the 0074 RPC with the exact args", async () => {
    resetState();
    await updatePurchase({
      purchase: "pu1",
      supplier: "sup2",
      note: "corrected supplier",
      day: "2026-12-09",
      reason: "wrong supplier",
    });
    expect(state.rpcCalls).toEqual([
      {
        name: "update_purchase",
        args: {
          _purchase: "pu1",
          _supplier: "sup2",
          _note: "corrected supplier",
          _day: "2026-12-09",
          _reason: "wrong supplier",
        },
      },
    ]);
  });

  it("updatePurchase passes _supplier/_day null to keep the stored values", async () => {
    resetState();
    await updatePurchase({
      purchase: "pu1",
      supplier: null,
      note: "",
      day: null,
      reason: "fix note",
    });
    expect(state.rpcCalls[0]?.args).toMatchObject({ _supplier: null, _day: null });
  });

  it("updatePurchasePayment calls the 0074 RPC with the exact args", async () => {
    resetState();
    await updatePurchasePayment({
      payment: "pay1",
      amount: 15000,
      method: "bkash",
      day: "2026-12-10",
      reason: "wrong amount",
      purchase: totals,
      oldAmount: 20000,
    });
    expect(state.rpcCalls).toEqual([
      {
        name: "update_purchase_payment",
        args: {
          _payment: "pay1",
          _amount: 15000,
          _method: "bkash",
          _day: "2026-12-10",
          _reason: "wrong amount",
        },
      },
    ]);
  });

  it("updatePurchasePayment passes _day null to keep the stored date", async () => {
    resetState();
    await updatePurchasePayment({
      payment: "pay1",
      amount: 15000,
      method: "cash",
      day: null,
      reason: "fix method",
      purchase: totals,
      oldAmount: 20000,
    });
    expect(state.rpcCalls[0]?.args).toMatchObject({ _day: null });
  });

  it("deletePurchasePayment calls the 0074 RPC", async () => {
    resetState();
    await deletePurchasePayment("pay1", "duplicate payment");
    expect(state.rpcCalls).toEqual([
      { name: "delete_purchase_payment", args: { _payment: "pay1", _reason: "duplicate payment" } },
    ]);
  });

  it("a blank reason throws before any RPC call is made", async () => {
    resetState();
    await expect(deletePurchasePayment("pay1", "   ")).rejects.toThrow("A reason is required");
    await expect(
      updatePurchase({ purchase: "pu1", supplier: null, note: "", day: null, reason: "" }),
    ).rejects.toThrow("A reason is required");
    await expect(
      updatePurchasePayment({
        payment: "pay1",
        amount: 15000,
        method: "cash",
        day: null,
        reason: "",
        purchase: totals,
        oldAmount: 20000,
      }),
    ).rejects.toThrow("A reason is required");
    expect(state.rpcCalls).toEqual([]);
  });

  it("an over-cap amount, an unknown method or a future date throws before any RPC call", async () => {
    resetState();
    await expect(
      updatePurchasePayment({
        payment: "pay1",
        amount: 50001,
        method: "cash",
        day: null,
        reason: "x",
        purchase: totals,
        oldAmount: 20000,
      }),
    ).rejects.toThrow("Amount exceeds supplier due");
    await expect(
      updatePurchasePayment({
        payment: "pay1",
        amount: 15000,
        method: "crypto",
        day: null,
        reason: "x",
        purchase: totals,
        oldAmount: 20000,
      }),
    ).rejects.toThrow("Unknown payment method");
    await expect(
      updatePurchase({
        purchase: "pu1",
        supplier: null,
        note: "",
        day: "2999-01-01",
        reason: "x",
      }),
    ).rejects.toThrow("The date cannot be in the future");
    expect(state.rpcCalls).toEqual([]);
  });

  it("an RPC refusal surfaces as an error — e.g. a non-Super-Admin gate", async () => {
    resetState();
    state.rpcError = { message: "Only a Super Admin can edit a purchase" };
    await expect(
      updatePurchase({ purchase: "pu1", supplier: null, note: "", day: null, reason: "x" }),
    ).rejects.toThrow("Only a Super Admin can edit a purchase");
  });
});
