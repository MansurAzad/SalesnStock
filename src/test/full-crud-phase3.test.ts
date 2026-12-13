// Full-CRUD Phase 3 (0076) UI flows: cash-sale eligibility, the
// discount checks, the swap preview, the IMEI lookup, and RPC
// names/args with reason gating.
//
// The RPC behaviour itself is proven by the live apply + psql run
// against a fresh local Postgres; these tests pin the client side:
// which sales show Edit/Swap, what the dialogs send, and that the
// discount/cap checks run before any RPC call is made (plan §5.2.3
// + §5.2.5).
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rpcCalls: [] as Array<{ name: string; args: unknown }>,
  rpcError: null as { message: string } | null,
  lookupResult: { data: null, error: null } as {
    data: unknown;
    error: { message: string } | null;
  },
}));

const chain = vi.hoisted(() => ({
  eq: () => chain,
  maybeSingle: async () => state.lookupResult,
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    rpc: async (name: string, args: unknown) => {
      state.rpcCalls.push({ name, args });
      // 0091: the swap candidate's cost comes from inventory_item_costs,
      // not the inventory_items select.
      if (name === "inventory_item_costs") {
        return { data: [{ id: "item-new", purchase_price: 15000 }], error: null };
      }
      return { data: null, error: state.rpcError };
    },
    from: () => ({ select: () => chain }),
  },
}));

import {
  isEditableCashSale,
  isSwappableCashSale,
  lookupSwapCandidate,
  previewCashSaleEdit,
  previewCashSaleItemSwap,
  updateCashSale,
  updateCashSaleItems,
  validateCashSaleDiscount,
} from "@/lib/full-crud-phase3";

function resetState() {
  state.rpcCalls = [];
  state.rpcError = null;
  state.lookupResult = { data: null, error: null };
}

describe("cash-sale eligibility (0076)", () => {
  it("a completed cash sale offers edit and swap", () => {
    const sale = { id: "s1", sale_type: "cash", status: "completed" };
    expect(isEditableCashSale(sale)).toBe(true);
    expect(isSwappableCashSale(sale)).toBe(true);
  });

  it("a partner-financed sale keeps the 0062 dialog, never this one", () => {
    const sale = { id: "s2", sale_type: "installment", status: "completed" };
    expect(isEditableCashSale(sale)).toBe(false);
    expect(isSwappableCashSale(sale)).toBe(false);
  });

  it("a returned cash sale offers neither edit nor swap", () => {
    const sale = { id: "s3", sale_type: "cash", status: "returned" };
    expect(isEditableCashSale(sale)).toBe(false);
    expect(isSwappableCashSale(sale)).toBe(false);
  });
});

describe("discount validation — client version of 0054's rule", () => {
  it("a discount must sit between zero and the subtotal", () => {
    expect(validateCashSaleDiscount(-1, 36000)).toBe("Discount cannot be negative");
    expect(validateCashSaleDiscount(36000, 36000)).toBe(
      "Discount must be less than the sale subtotal",
    );
    expect(validateCashSaleDiscount(36001, 36000)).toBe(
      "Discount must be less than the sale subtotal",
    );
    expect(validateCashSaleDiscount(0, 36000)).toBeNull();
    expect(validateCashSaleDiscount(3000, 36000)).toBeNull();
  });

  it("the preview recomputes total and paid together", () => {
    expect(previewCashSaleEdit(36000, 3000)).toEqual({ total: 33000, paid: 33000 });
    expect(previewCashSaleEdit(18000, 0)).toEqual({ total: 18000, paid: 18000 });
  });
});

describe("swap preview — client version of the 0076 recompute", () => {
  it("same-model swap: the total does not move", () => {
    expect(
      previewCashSaleItemSwap({
        subtotal: 18000,
        discount: 0,
        oldListPrice: 18000,
        newListPrice: 18000,
        otherLinesTotal: 0,
      }),
    ).toEqual({
      newSubtotal: 18000,
      newTotal: 18000,
      newPaid: 18000,
      newLinePrice: 18000,
      error: null,
    });
  });

  it("a cheaper replacement moves the total by the price difference, discount kept", () => {
    // Subtotal 25000, discount 2000, total 23000; new phone lists 18000.
    expect(
      previewCashSaleItemSwap({
        subtotal: 25000,
        discount: 2000,
        oldListPrice: 25000,
        newListPrice: 18000,
        otherLinesTotal: 0,
      }),
    ).toEqual({
      newSubtotal: 18000,
      newTotal: 16000,
      newPaid: 16000,
      newLinePrice: 16000,
      error: null,
    });
  });

  it("a multi-item sale keeps the other lines untouched", () => {
    // Two lines (18000 + 17000), discount 1000, total 35000; the 18000
    // phone is swapped for one listing 25000.
    expect(
      previewCashSaleItemSwap({
        subtotal: 36000,
        discount: 1000,
        oldListPrice: 18000,
        newListPrice: 25000,
        otherLinesTotal: 17000,
      }),
    ).toEqual({
      newSubtotal: 43000,
      newTotal: 42000,
      newPaid: 42000,
      newLinePrice: 25000,
      error: null,
    });
  });

  it("a replacement too cheap for the discount is refused in the preview", () => {
    const tooCheap = previewCashSaleItemSwap({
      subtotal: 18000,
      discount: 17000,
      oldListPrice: 18000,
      newListPrice: 18000,
      otherLinesTotal: 17000,
    });
    expect(tooCheap.error).toBe("The replacement phone is too cheap for this sale's discount");
    const noTotal = previewCashSaleItemSwap({
      subtotal: 18000,
      discount: 18000,
      oldListPrice: 18000,
      newListPrice: 18000,
      otherLinesTotal: 0,
    });
    expect(noTotal.error).toBe("Sale total must be greater than zero");
  });
});

describe("replacement-phone lookup by IMEI", () => {
  it("an in-stock phone in the branch comes back as a candidate", async () => {
    resetState();
    state.lookupResult = {
      data: {
        id: "item-new",
        imei: "999999999999999",
        branch_id: "b1",
        status: "in_stock",
        product_id: "p1",
        products: { brand: "Tecno", model: "Spark 20", variant: null, sale_price: 18000 },
      },
      error: null,
    };
    await expect(lookupSwapCandidate("999999999999999", "b1")).resolves.toEqual({
      id: "item-new",
      imei: "999999999999999",
      branch_id: "b1",
      status: "in_stock",
      purchase_price: 15000,
      product_id: "p1",
      label: "Tecno Spark 20",
      listPrice: 18000,
    });
  });

  it("no phone with that IMEI returns null; a lookup error throws", async () => {
    resetState();
    await expect(lookupSwapCandidate("000000000000000", "b1")).resolves.toBeNull();
    state.lookupResult = { data: null, error: { message: "boom" } };
    await expect(lookupSwapCandidate("999999999999999", "b1")).rejects.toThrow("boom");
    await expect(lookupSwapCandidate("   ", "b1")).resolves.toBeNull();
  });
});

describe("RPC wrappers — names, args and reason gating", () => {
  it("updateCashSale calls the 0076 RPC with the exact args", async () => {
    resetState();
    await updateCashSale({
      sale: "s1",
      discount: 3000,
      method: "bkash",
      day: "2026-12-09",
      reason: "wrong discount",
      subtotal: 36000,
    });
    expect(state.rpcCalls).toEqual([
      {
        name: "update_cash_sale",
        args: {
          _sale: "s1",
          _discount: 3000,
          _method: "bkash",
          _day: "2026-12-09",
          _reason: "wrong discount",
        },
      },
    ]);
  });

  it("updateCashSale passes nulls to keep the stored values", async () => {
    resetState();
    await updateCashSale({
      sale: "s1",
      discount: null,
      method: null,
      day: null,
      reason: "fix method only",
      subtotal: 36000,
    });
    expect(state.rpcCalls[0]?.args).toMatchObject({
      _discount: null,
      _method: null,
      _day: null,
    });
  });

  it("updateCashSaleItems calls the 0076 RPC with the exact args", async () => {
    resetState();
    await updateCashSaleItems({
      sale: "s1",
      oldItem: "item-old",
      newItem: "item-new",
      reason: "wrong IMEI on the invoice",
    });
    expect(state.rpcCalls).toEqual([
      {
        name: "update_cash_sale_items",
        args: {
          _sale: "s1",
          _old_item: "item-old",
          _new_item: "item-new",
          _reason: "wrong IMEI on the invoice",
        },
      },
    ]);
  });

  it("a blank reason throws before any RPC call is made", async () => {
    resetState();
    await expect(
      updateCashSale({
        sale: "s1",
        discount: 1000,
        method: "cash",
        day: null,
        reason: "   ",
        subtotal: 36000,
      }),
    ).rejects.toThrow("A reason is required");
    await expect(
      updateCashSaleItems({ sale: "s1", oldItem: "a", newItem: "b", reason: "" }),
    ).rejects.toThrow("A reason is required");
    expect(state.rpcCalls).toEqual([]);
  });

  it("an invalid discount, an unknown method, a future date or the same phone throws before any RPC call", async () => {
    resetState();
    await expect(
      updateCashSale({
        sale: "s1",
        discount: 36000,
        method: "cash",
        day: null,
        reason: "x",
        subtotal: 36000,
      }),
    ).rejects.toThrow("Discount must be less than the sale subtotal");
    await expect(
      updateCashSale({
        sale: "s1",
        discount: -5,
        method: "cash",
        day: null,
        reason: "x",
        subtotal: 36000,
      }),
    ).rejects.toThrow("Discount cannot be negative");
    await expect(
      updateCashSale({
        sale: "s1",
        discount: 1000,
        method: "crypto",
        day: null,
        reason: "x",
        subtotal: 36000,
      }),
    ).rejects.toThrow("Unknown payment method");
    await expect(
      updateCashSale({
        sale: "s1",
        discount: 1000,
        method: "cash",
        day: "2999-01-01",
        reason: "x",
        subtotal: 36000,
      }),
    ).rejects.toThrow("The date cannot be in the future");
    await expect(
      updateCashSaleItems({ sale: "s1", oldItem: "a", newItem: "a", reason: "x" }),
    ).rejects.toThrow("The replacement phone is the same as the current one");
    expect(state.rpcCalls).toEqual([]);
  });

  it("an RPC refusal surfaces as an error — e.g. a non-Super-Admin gate", async () => {
    resetState();
    state.rpcError = { message: "Only a Super Admin can edit a cash sale" };
    await expect(
      updateCashSale({
        sale: "s1",
        discount: 1000,
        method: "cash",
        day: null,
        reason: "x",
        subtotal: 36000,
      }),
    ).rejects.toThrow("Only a Super Admin can edit a cash sale");
  });
});
