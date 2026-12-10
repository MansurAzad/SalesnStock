// Full-CRUD Phase 5 (0078) UI flows: kisti collection eligibility,
// the amount/method validation, the plan-status previews, and RPC
// names/args with reason gating. The server side (cap rejection,
// missing-transactions-row refusal, status recompute both directions,
// delete restoring the status, audit rows) is proven by the live
// apply + psql run against a fresh local Postgres; these tests pin
// the client side: which kistis show Edit/Delete, what the dialog
// sends, and that the preview maths run before any RPC call is made
// (plan §5.2.3 + §5.2.5). H-8's "Collected" sum is pinned here too.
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
  deleteKistiPayment,
  isDeletableKistiPayment,
  isEditableKistiPayment,
  previewKistiPaymentDelete,
  previewKistiPaymentEdit,
  sumKistiCollected,
  updateKistiPayment,
  validateKistiPaymentAmount,
  validateKistiPaymentMethod,
  type KistiPaymentRow,
} from "@/lib/full-crud-phase5";

function resetState() {
  state.rpcCalls = [];
  state.rpcError = null;
}

function row(over: Partial<KistiPaymentRow> = {}): KistiPaymentRow {
  return {
    id: "k1",
    plan_id: "p1",
    seq: 1,
    amount: 5000,
    paid_amount: 5000,
    paid_at: "2026-11-02T06:00:00.000Z",
    cancelled: false,
    planStatus: "active",
    ...over,
  };
}

describe("kisti collection eligibility (0078)", () => {
  it("a fully paid kisti offers edit and delete", () => {
    const k = row();
    expect(isEditableKistiPayment(k)).toBe(true);
    expect(isDeletableKistiPayment(k)).toBe(true);
  });

  it("a partially paid kisti offers edit and delete too", () => {
    const k = row({ paid_amount: 2000, paid_at: null });
    expect(isEditableKistiPayment(k)).toBe(true);
    expect(isDeletableKistiPayment(k)).toBe(true);
  });

  it("an unpaid kisti offers neither — there is no collection to correct", () => {
    const k = row({ paid_amount: 0, paid_at: null });
    expect(isEditableKistiPayment(k)).toBe(false);
    expect(isDeletableKistiPayment(k)).toBe(false);
  });

  it("a cancelled kisti (returned sale) offers neither — return_sale already refunded it", () => {
    const k = row({ cancelled: true });
    expect(isEditableKistiPayment(k)).toBe(false);
    expect(isDeletableKistiPayment(k)).toBe(false);
  });

  it("a kisti on a cancelled plan offers neither", () => {
    const k = row({ planStatus: "cancelled" });
    expect(isEditableKistiPayment(k)).toBe(false);
    expect(isDeletableKistiPayment(k)).toBe(false);
  });
});

describe("validateKistiPaymentAmount — the new TOTAL paid, not a delta", () => {
  it("accepts a partial or full amount inside the kisti amount", () => {
    expect(validateKistiPaymentAmount(1, 5000)).toBeNull();
    expect(validateKistiPaymentAmount(2500, 5000)).toBeNull();
    expect(validateKistiPaymentAmount(5000, 5000)).toBeNull();
  });

  it("refuses zero — removing a collection is the delete flow, and transactions.amount has CHECK (amount > 0)", () => {
    expect(validateKistiPaymentAmount(0, 5000)).toMatch(/delete the collection/);
  });

  it("refuses a negative amount", () => {
    expect(validateKistiPaymentAmount(-100, 5000)).toMatch(/greater than zero/);
  });

  it("refuses more than the kisti amount (paid can never exceed the kisti)", () => {
    expect(validateKistiPaymentAmount(5001, 5000)).toMatch(/cannot exceed the kisti amount/);
  });
});

describe("validateKistiPaymentMethod — null keeps the row's method", () => {
  it("accepts null and empty (keep current)", () => {
    expect(validateKistiPaymentMethod(null)).toBeNull();
    expect(validateKistiPaymentMethod("")).toBeNull();
  });

  it("accepts the 8 methods and refuses anything else", () => {
    expect(validateKistiPaymentMethod("bank")).toBeNull();
    expect(validateKistiPaymentMethod("bkash")).toBeNull();
    expect(validateKistiPaymentMethod("cheque")).toBeNull();
    expect(validateKistiPaymentMethod("wallet")).toMatch(/Unknown payment method/);
  });
});

describe("previewKistiPaymentEdit — client version of the 0078 recompute", () => {
  it("finishing the last unpaid kisti completes the plan", () => {
    expect(
      previewKistiPaymentEdit({
        installments: [
          row({ id: "k1", paid_amount: 2000, paid_at: null }),
          row({ id: "k2", seq: 2 }),
        ],
        editingId: "k1",
        newAmount: 5000,
      }),
    ).toEqual({ newPlanStatus: "completed", error: null });
  });

  it("editing one kisti back to partial reopens a completed plan", () => {
    expect(
      previewKistiPaymentEdit({
        installments: [row({ id: "k1" }), row({ id: "k2", seq: 2 })],
        editingId: "k1",
        newAmount: 3000,
      }),
    ).toEqual({ newPlanStatus: "active", error: null });
  });

  it("a plan with another unpaid kisti stays active even when this one is finished", () => {
    expect(
      previewKistiPaymentEdit({
        installments: [
          row({ id: "k1", paid_amount: 2000, paid_at: null }),
          row({ id: "k2", seq: 2, paid_amount: 1000, paid_at: null }),
        ],
        editingId: "k1",
        newAmount: 5000,
      }),
    ).toEqual({ newPlanStatus: "active", error: null });
  });

  it("a cancelled kisti never blocks completion — only live rows count", () => {
    expect(
      previewKistiPaymentEdit({
        installments: [
          row({ id: "k1", paid_amount: 2000, paid_at: null }),
          row({ id: "k2", seq: 2, paid_amount: 0, paid_at: null, cancelled: true }),
        ],
        editingId: "k1",
        newAmount: 5000,
      }),
    ).toEqual({ newPlanStatus: "completed", error: null });
  });

  it("a cancelled plan stays cancelled in the preview", () => {
    expect(
      previewKistiPaymentEdit({
        installments: [row({ planStatus: "cancelled" })],
        editingId: "k1",
        newAmount: 4000,
      }),
    ).toEqual({ newPlanStatus: "cancelled", error: null });
  });

  it("an invalid amount is an error, not a preview", () => {
    expect(
      previewKistiPaymentEdit({ installments: [row()], editingId: "k1", newAmount: 6000 }),
    ).toEqual({ newPlanStatus: "active", error: expect.stringMatching(/cannot exceed/) });
  });

  it("an unknown kisti is an error, not a preview", () => {
    expect(
      previewKistiPaymentEdit({ installments: [row()], editingId: "nope", newAmount: 1000 }),
    ).toEqual({ newPlanStatus: "active", error: "Kisti not found" });
  });
});

describe("previewKistiPaymentDelete — the plan reopens", () => {
  it("deleting a collection reopens the plan to active", () => {
    expect(
      previewKistiPaymentDelete({
        installments: [row(), row({ id: "k2", seq: 2 })],
        deletingId: "k1",
      }),
    ).toEqual({ newPlanStatus: "active" });
  });

  it("a cancelled plan stays cancelled in the preview", () => {
    expect(
      previewKistiPaymentDelete({
        installments: [row({ planStatus: "cancelled" })],
        deletingId: "k1",
      }),
    ).toEqual({ newPlanStatus: "cancelled" });
  });
});

describe("updateKistiPayment — RPC wrapper with reason gating", () => {
  it("calls update_kisti_payment with the installment, amount, method and reason", async () => {
    resetState();
    await updateKistiPayment({
      installment: "k1",
      amount: 4000,
      method: "bank",
      reason: "collection was mistyped",
      kistiAmount: 5000,
    });
    expect(state.rpcCalls).toEqual([
      {
        name: "update_kisti_payment",
        args: {
          _installment: "k1",
          _amount: 4000,
          _method: "bank",
          _reason: "collection was mistyped",
        },
      },
    ]);
  });

  it("passes a null method through — the server keeps the row's method", async () => {
    resetState();
    await updateKistiPayment({
      installment: "k1",
      amount: 4000,
      method: null,
      reason: "collection was mistyped",
      kistiAmount: 5000,
    });
    expect(state.rpcCalls).toEqual([
      {
        name: "update_kisti_payment",
        args: {
          _installment: "k1",
          _amount: 4000,
          _method: null,
          _reason: "collection was mistyped",
        },
      },
    ]);
  });

  it("refuses a blank reason before any RPC call", async () => {
    resetState();
    await expect(
      updateKistiPayment({
        installment: "k1",
        amount: 4000,
        method: null,
        reason: "   ",
        kistiAmount: 5000,
      }),
    ).rejects.toThrow("A reason is required");
    expect(state.rpcCalls).toEqual([]);
  });

  it("refuses zero and over-cap amounts before any RPC call", async () => {
    resetState();
    await expect(
      updateKistiPayment({
        installment: "k1",
        amount: 0,
        method: null,
        reason: "test",
        kistiAmount: 5000,
      }),
    ).rejects.toThrow(/delete the collection/);
    await expect(
      updateKistiPayment({
        installment: "k1",
        amount: 6000,
        method: null,
        reason: "test",
        kistiAmount: 5000,
      }),
    ).rejects.toThrow(/cannot exceed the kisti amount/);
    expect(state.rpcCalls).toEqual([]);
  });

  it("refuses an unknown method before any RPC call", async () => {
    resetState();
    await expect(
      updateKistiPayment({
        installment: "k1",
        amount: 4000,
        method: "wallet",
        reason: "test",
        kistiAmount: 5000,
      }),
    ).rejects.toThrow("Unknown payment method");
    expect(state.rpcCalls).toEqual([]);
  });

  it("surfaces the server error (e.g. the missing-cash-book-row refusal) to the caller", async () => {
    resetState();
    state.rpcError = {
      message: "This kisti collection has no unambiguous cash-book entry — refusing to edit",
    };
    await expect(
      updateKistiPayment({
        installment: "k1",
        amount: 4000,
        method: null,
        reason: "test",
        kistiAmount: 5000,
      }),
    ).rejects.toThrow("no unambiguous cash-book entry");
  });
});

describe("deleteKistiPayment — RPC wrapper with reason gating", () => {
  it("calls delete_kisti_payment with the installment and the reason", async () => {
    resetState();
    await deleteKistiPayment("k1", "collection never happened");
    expect(state.rpcCalls).toEqual([
      {
        name: "delete_kisti_payment",
        args: { _installment: "k1", _reason: "collection never happened" },
      },
    ]);
  });

  it("refuses a blank reason before any RPC call", async () => {
    resetState();
    await expect(deleteKistiPayment("k1", "   ")).rejects.toThrow("A reason is required");
    expect(state.rpcCalls).toEqual([]);
  });

  it("surfaces the server error (e.g. the returned-sale refusal) to the caller", async () => {
    resetState();
    state.rpcError = {
      message: "This installment belongs to a returned sale — its collection cannot be deleted",
    };
    await expect(deleteKistiPayment("k1", "test")).rejects.toThrow("returned sale");
  });
});

describe("sumKistiCollected (H-8) — the period flow, not lifetime paid", () => {
  it("sums the Installment cash-book rows of the period", () => {
    expect(sumKistiCollected([{ amount: 5000 }, { amount: 2500 }])).toBe(7500);
  });

  it("accepts string amounts (numeric columns arrive as strings over the wire)", () => {
    expect(sumKistiCollected([{ amount: "5000" }, { amount: "2500.50" }])).toBe(7500.5);
  });

  it("is zero when nothing was collected in the period — even when kistis due then were paid earlier", () => {
    expect(sumKistiCollected([])).toBe(0);
  });
});
