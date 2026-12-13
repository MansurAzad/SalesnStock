// Cost-price masking client helpers (migration 0091): role gate,
// chunked RPC merge, and the POS below-cost boolean.
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rpcCalls: [] as Array<{ name: string; args: { _ids?: string[] } }>,
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    rpc: async (name: string, args: { _ids?: string[]; _item?: string; _price?: number }) => {
      state.rpcCalls.push({ name, args });
      if (name === "item_below_cost") return { data: (args._price ?? 0) < 100, error: null };
      return {
        data: (args._ids ?? []).map((id) => ({ id, purchase_price: "123.45" })),
        error: null,
      };
    },
  },
}));

import {
  canSeeCost,
  fetchItemCosts,
  fetchProductCosts,
  itemBelowCost,
  mergeCosts,
} from "@/lib/cost";

describe("canSeeCost mirrors the server role list", () => {
  it("accepts exactly the can_see_cost roles", () => {
    for (const role of [
      "super_admin",
      "dealer_admin",
      "dealer_manager",
      "accountant",
      "auditor",
      "owner",
    ]) {
      expect(canSeeCost([role])).toBe(true);
    }
    for (const role of ["branch_manager", "sales", "sr"]) {
      expect(canSeeCost([role])).toBe(false);
    }
    expect(canSeeCost([])).toBe(false);
    expect(canSeeCost(null)).toBe(false);
    expect(canSeeCost(undefined)).toBe(false);
    expect(canSeeCost(["sales", "accountant"])).toBe(true);
  });
});

describe("cost fetchers", () => {
  it("dedupes, drops empty ids, and returns a numeric map", async () => {
    state.rpcCalls = [];
    const costs = await fetchItemCosts(["a", "a", null, undefined, "", "b"]);
    expect([...costs.entries()]).toEqual([
      ["a", 123.45],
      ["b", 123.45],
    ]);
    expect(state.rpcCalls).toEqual([{ name: "inventory_item_costs", args: { _ids: ["a", "b"] } }]);
  });

  it("chunks large id sets", async () => {
    state.rpcCalls = [];
    const ids = Array.from({ length: 1201 }, (_, i) => `id-${i}`);
    const costs = await fetchProductCosts(ids);
    expect(costs.size).toBe(1201);
    expect(state.rpcCalls.map((c) => c.args._ids?.length)).toEqual([500, 500, 201]);
    expect(state.rpcCalls.every((c) => c.name === "product_costs")).toBe(true);
  });

  it("mergeCosts leaves invisible costs undefined, not zero", () => {
    const rows = mergeCosts([{ id: "a" }, { id: "b" }], new Map([["a", 10]]));
    expect(rows).toEqual([
      { id: "a", purchase_price: 10 },
      { id: "b", purchase_price: undefined },
    ]);
  });

  it("itemBelowCost returns only the boolean", async () => {
    await expect(itemBelowCost("item-1", 99)).resolves.toBe(true);
    await expect(itemBelowCost("item-1", 100)).resolves.toBe(false);
  });
});
