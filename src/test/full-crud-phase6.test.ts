// Full-CRUD Phase 6 (0079) UI flows: sale-return undo eligibility,
// service-case and purchase-order delete eligibility, and RPC
// names/args with reason gating. The server side (refund reversal,
// restock + movement row, warranty re-creation, kisti/case restore,
// the confirmed-refund refusal, the draft-only PO rule, audit rows)
// is proven by the live apply + psql run against a fresh local
// Postgres; these tests pin the client side: which rows show the
// buttons, what the dialog sends, and that a blank reason never
// reaches the RPC (plan §5.2.3 + §5.2.5).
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
  ACTIVE_SERVICE_CASE_STATUSES,
  deletePurchaseOrder,
  deleteSaleReturn,
  deleteServiceCase,
  isDeletablePurchaseOrder,
  isDeletableServiceCase,
  isUndoableReturnSale,
} from "@/lib/full-crud-phase6";

function resetState() {
  state.rpcCalls = [];
  state.rpcError = null;
}

describe("isUndoableReturnSale — only a returned sale (0079)", () => {
  it("a returned sale offers Undo return", () => {
    expect(isUndoableReturnSale({ status: "returned" })).toBe(true);
  });

  it("a live sale does not offer Undo return", () => {
    expect(isUndoableReturnSale({ status: "sold" })).toBe(false);
    expect(isUndoableReturnSale({ status: "completed" })).toBe(false);
  });
});

describe("isDeletableServiceCase — the five active statuses (0079)", () => {
  it("each active status is deletable", () => {
    for (const status of ACTIVE_SERVICE_CASE_STATUSES) {
      expect(isDeletableServiceCase({ status })).toBe(true);
    }
  });

  it("handed_over and cancelled are not deletable", () => {
    expect(isDeletableServiceCase({ status: "handed_over" })).toBe(false);
    expect(isDeletableServiceCase({ status: "cancelled" })).toBe(false);
  });

  it("an unknown status is not deletable", () => {
    expect(isDeletableServiceCase({ status: "open" })).toBe(false);
  });
});

describe("isDeletablePurchaseOrder — draft only (0079)", () => {
  it("a draft order is deletable", () => {
    expect(isDeletablePurchaseOrder({ status: "draft" })).toBe(true);
  });

  it("submitted, approved, partially_received, received and cancelled are not", () => {
    for (const status of ["submitted", "approved", "partially_received", "received", "cancelled"]) {
      expect(isDeletablePurchaseOrder({ status })).toBe(false);
    }
  });
});

describe("deleteSaleReturn — RPC wrapper with reason gating", () => {
  it("calls delete_sale_return with the sale and trimmed reason", async () => {
    resetState();
    await deleteSaleReturn("sale-1", "  the return was entered by mistake  ");
    expect(state.rpcCalls).toEqual([
      {
        name: "delete_sale_return",
        args: { _sale: "sale-1", _reason: "the return was entered by mistake" },
      },
    ]);
  });

  it("refuses a blank reason before any RPC call", async () => {
    resetState();
    await expect(deleteSaleReturn("sale-1", "   ")).rejects.toThrow("A reason is required");
    expect(state.rpcCalls).toEqual([]);
  });

  it("throws the server message on failure", async () => {
    resetState();
    state.rpcError = {
      message: "The partner refund for sale INV-1 was already sent back to the partner",
    };
    await expect(deleteSaleReturn("sale-1", "undo")).rejects.toThrow(
      "The partner refund for sale INV-1 was already sent back",
    );
  });
});

describe("deleteServiceCase — RPC wrapper with reason gating", () => {
  it("calls delete_service_case with the case and trimmed reason", async () => {
    resetState();
    await deleteServiceCase("case-1", "  duplicate case  ");
    expect(state.rpcCalls).toEqual([
      {
        name: "delete_service_case",
        args: { _case: "case-1", _reason: "duplicate case" },
      },
    ]);
  });

  it("refuses a blank reason before any RPC call", async () => {
    resetState();
    await expect(deleteServiceCase("case-1", "")).rejects.toThrow("A reason is required");
    expect(state.rpcCalls).toEqual([]);
  });

  it("throws the server message on failure", async () => {
    resetState();
    state.rpcError = { message: "This service case was handed over" };
    await expect(deleteServiceCase("case-1", "undo")).rejects.toThrow("handed over");
  });
});

describe("deletePurchaseOrder — RPC wrapper with reason gating", () => {
  it("calls delete_purchase_order with the order and trimmed reason", async () => {
    resetState();
    await deletePurchaseOrder("po-1", "  wrong supplier  ");
    expect(state.rpcCalls).toEqual([
      {
        name: "delete_purchase_order",
        args: { _order: "po-1", _reason: "wrong supplier" },
      },
    ]);
  });

  it("refuses a blank reason before any RPC call", async () => {
    resetState();
    await expect(deletePurchaseOrder("po-1", "   ")).rejects.toThrow("A reason is required");
    expect(state.rpcCalls).toEqual([]);
  });

  it("throws the server message on failure", async () => {
    resetState();
    state.rpcError = { message: "Only a draft purchase order can be deleted" };
    await expect(deletePurchaseOrder("po-1", "undo")).rejects.toThrow("Only a draft");
  });
});
