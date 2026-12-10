// Full-CRUD Phase 4 (0077) UI flows: partner-sale eligibility (settled
// cases included), the swap preview, and RPC names/args with reason
// gating. The settled-case edit dialog (EditPartnerSaleDialog) reuses
// the 0062 preview (calculatePartnerFinancing) — its new behaviour
// (settled allowed, reason always required) is proven by the live
// apply + psql run against a fresh local Postgres; these tests pin
// the client side: which sales show Edit/Swap, what the dialogs send,
// and that the preview/receivable maths run before any RPC call is
// made (plan §5.2.3 + §5.2.5).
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
  isEditablePartnerSale,
  isSwappablePartnerSale,
  previewPartnerSaleItemSwap,
  updatePartnerSaleItems,
} from "@/lib/full-crud-phase4";

function resetState() {
  state.rpcCalls = [];
  state.rpcError = null;
}

describe("partner-sale eligibility (0077)", () => {
  it("a pending partner sale offers edit and swap", () => {
    const sale = { id: "s1", sale_type: "installment", status: "completed", caseStatus: "pending" };
    expect(isEditablePartnerSale(sale)).toBe(true);
    expect(isSwappablePartnerSale(sale)).toBe(true);
  });

  it("a settled partner sale offers edit and swap too (0077 opens settled cases)", () => {
    const sale = { id: "s2", sale_type: "installment", status: "completed", caseStatus: "settled" };
    expect(isEditablePartnerSale(sale)).toBe(true);
    expect(isSwappablePartnerSale(sale)).toBe(true);
  });

  it("a cancelled or reversed case offers neither edit nor swap", () => {
    const cancelled = {
      id: "s3",
      sale_type: "installment",
      status: "completed",
      caseStatus: "cancelled",
    };
    const reversed = {
      id: "s4",
      sale_type: "installment",
      status: "returned",
      caseStatus: "reversed",
    };
    expect(isEditablePartnerSale(cancelled)).toBe(false);
    expect(isSwappablePartnerSale(cancelled)).toBe(false);
    expect(isEditablePartnerSale(reversed)).toBe(false);
    expect(isSwappablePartnerSale(reversed)).toBe(false);
  });

  it("a cash sale keeps the 0076 dialog, never this one", () => {
    const sale = { id: "s5", sale_type: "cash", status: "completed", caseStatus: null };
    expect(isEditablePartnerSale(sale)).toBe(false);
    expect(isSwappablePartnerSale(sale)).toBe(false);
  });

  it("a returned partner sale offers neither edit nor swap", () => {
    const sale = { id: "s6", sale_type: "installment", status: "returned", caseStatus: "pending" };
    expect(isEditablePartnerSale(sale)).toBe(false);
    expect(isSwappablePartnerSale(sale)).toBe(false);
  });

  it("an unknown case status still shows the button — the RPC re-checks server-side", () => {
    const sale = { id: "s7", sale_type: "installment", status: "completed", caseStatus: null };
    expect(isEditablePartnerSale(sale)).toBe(true);
    expect(isSwappablePartnerSale(sale)).toBe(true);
  });
});

describe("swap preview — client version of the 0077 recompute", () => {
  it("same-model swap: the total and the paid amount do not move, the receivable does not move", () => {
    expect(
      previewPartnerSaleItemSwap({
        subtotal: 18000,
        downPaymentDiscount: 0,
        baseDownPayment: 5000,
        oldListPrice: 18000,
        newListPrice: 18000,
        otherLinesTotal: 0,
      }),
    ).toEqual({
      newSubtotal: 18000,
      newTotal: 18000,
      newPaid: 5000,
      newReceivable: 13000,
      newLinePrice: 18000,
      error: null,
    });
  });

  it("price-change swap: only the price difference moves the total and the receivable", () => {
    expect(
      previewPartnerSaleItemSwap({
        subtotal: 25000,
        downPaymentDiscount: 0,
        baseDownPayment: 5000,
        oldListPrice: 25000,
        newListPrice: 18000,
        otherLinesTotal: 0,
      }),
    ).toEqual({
      newSubtotal: 18000,
      newTotal: 18000,
      newPaid: 5000,
      newReceivable: 13000,
      newLinePrice: 18000,
      error: null,
    });
  });

  it("a discounted down payment stays put and the receivable follows the new subtotal", () => {
    expect(
      previewPartnerSaleItemSwap({
        subtotal: 36000,
        downPaymentDiscount: 1000,
        baseDownPayment: 6000,
        oldListPrice: 18000,
        newListPrice: 25000,
        otherLinesTotal: 17000,
      }),
    ).toEqual({
      newSubtotal: 43000,
      newTotal: 42000,
      newPaid: 5000,
      newReceivable: 37000,
      newLinePrice: 25000,
      error: null,
    });
  });

  it("a swap that would leave no receivable is refused", () => {
    expect(
      previewPartnerSaleItemSwap({
        subtotal: 18000,
        downPaymentDiscount: 0,
        baseDownPayment: 18000,
        oldListPrice: 18000,
        newListPrice: 15000,
        otherLinesTotal: 0,
      }).error,
    ).toBe("Partner receivable must be positive");
  });

  it("a replacement too cheap for the other lines is refused", () => {
    // New total 35,000 (36,000 subtotal − 1,000 discount) against
    // 35,000 of other lines leaves 0 for the swapped line.
    expect(
      previewPartnerSaleItemSwap({
        subtotal: 36000,
        downPaymentDiscount: 1000,
        baseDownPayment: 6000,
        oldListPrice: 18000,
        newListPrice: 18000,
        otherLinesTotal: 35000,
      }).error,
    ).toBe("The replacement phone is too cheap for this sale's discount");
  });
});

describe("updatePartnerSaleItems — RPC wrapper with reason gating", () => {
  it("calls update_partner_sale_items with the sale, both items and the reason", async () => {
    resetState();
    await updatePartnerSaleItems({
      sale: "sale-1",
      oldItem: "item-old",
      newItem: "item-new",
      reason: "wrong IMEI printed on the invoice",
    });
    expect(state.rpcCalls).toEqual([
      {
        name: "update_partner_sale_items",
        args: {
          _sale: "sale-1",
          _old_item: "item-old",
          _new_item: "item-new",
          _reason: "wrong IMEI printed on the invoice",
        },
      },
    ]);
  });

  it("refuses a blank reason before any RPC call", async () => {
    resetState();
    await expect(
      updatePartnerSaleItems({ sale: "sale-1", oldItem: "a", newItem: "b", reason: "   " }),
    ).rejects.toThrow("A reason is required");
    expect(state.rpcCalls).toEqual([]);
  });

  it("refuses swapping a phone for itself before any RPC call", async () => {
    resetState();
    await expect(
      updatePartnerSaleItems({ sale: "sale-1", oldItem: "a", newItem: "a", reason: "test" }),
    ).rejects.toThrow("The replacement phone is the same as the current one");
    expect(state.rpcCalls).toEqual([]);
  });

  it("surfaces the server error (e.g. the one-case guard) to the caller", async () => {
    resetState();
    state.rpcError = { message: "This sale has multiple finance cases — refusing to edit" };
    await expect(
      updatePartnerSaleItems({ sale: "sale-1", oldItem: "a", newItem: "b", reason: "test" }),
    ).rejects.toThrow("This sale has multiple finance cases — refusing to edit");
  });
});
