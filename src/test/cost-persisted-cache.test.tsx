// Regression: Inventory → Products tab crashed with the root
// "Something went wrong" screen after a reload (branch=all, clicking
// Products). useProductCosts returned a Map from its queryFn; the React
// Query cache is persisted to IndexedDB as JSON, where a Map degrades to
// {}. On restore, ProductsTab called productCosts.get(...) on that plain
// object → TypeError → error boundary (same class as the PR #39 Accounts
// Set crash). Cost queries now persist a plain record and rebuild the Map
// in `select`; a poisoned pre-fix {} reads as an empty Map.
import { describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    rpc: async (_name: string, args: { _ids?: string[] }) => ({
      data: (args._ids ?? []).map((id) => ({ id, purchase_price: "250.5" })),
      error: null,
    }),
  },
}));

import { toCostMap, toCostRecord, useItemCosts, useProductCosts } from "@/lib/cost";

describe("cost persisted shape", () => {
  it("survives the IndexedDB JSON round-trip with values intact", () => {
    const record = toCostRecord(
      new Map([
        ["p1", 123.45],
        ["p2", 0],
      ]),
    );
    const restored: unknown = JSON.parse(JSON.stringify(record));
    const costs = toCostMap(restored);
    expect(costs).toBeInstanceOf(Map);
    expect(costs.get("p1")).toBe(123.45);
    expect(costs.get("p2")).toBe(0);
    expect(costs.get("missing")).toBeUndefined();
  });

  it("reads a poisoned pre-fix Map (persisted as {}) as an empty Map, not a crash", () => {
    // Exactly what the old queryFn left in IndexedDB:
    const poisoned: unknown = JSON.parse(JSON.stringify(new Map([["p1", 10]])));
    expect(poisoned).toEqual({});
    const costs = toCostMap(poisoned);
    expect(costs).toBeInstanceOf(Map);
    expect(costs.size).toBe(0);
    expect(() => costs.get("p1")).not.toThrow();
  });

  it("tolerates garbage and drops non-numeric prices", () => {
    for (const bad of [null, undefined, "x", 42, [], ["p1"]]) {
      expect(toCostMap(bad).size).toBe(0);
    }
    const costs = toCostMap({ a: "99.5", b: null, c: "", d: "nope", e: 7 });
    expect([...costs.entries()]).toEqual([
      ["a", 99.5],
      ["e", 7],
    ]);
  });
});

describe("useProductCosts / useItemCosts after reload", () => {
  function wrapper(client: QueryClient) {
    return function Wrapper({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    };
  }

  it("does not crash on a restored poisoned {} and refetches real costs", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Restored-from-IndexedDB entry left by the pre-fix Map queryFn.
    client.setQueryData(["product-costs", "p1,p2"], {});
    const { result } = renderHook(() => useProductCosts(["p2", "p1"], true), {
      wrapper: wrapper(client),
    });
    // First render (the Products-tab click) must already be a real Map.
    expect(result.current.data).toBeInstanceOf(Map);
    expect(() => result.current.data?.get("p1")).not.toThrow();
    await waitFor(() => expect(result.current.data?.get("p1")).toBe(250.5));
    expect(result.current.data?.get("p2")).toBe(250.5);
    // What gets persisted now is the JSON-safe record, not a Map.
    const persisted = client.getQueryData(["product-costs", "p1,p2"]);
    expect(JSON.parse(JSON.stringify(persisted))).toEqual({ p1: 250.5, p2: 250.5 });
  });

  it("item-cost twin behaves the same", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["item-costs", "i1"], {});
    const { result } = renderHook(() => useItemCosts(["i1"], true), {
      wrapper: wrapper(client),
    });
    expect(result.current.data).toBeInstanceOf(Map);
    await waitFor(() => expect(result.current.data?.get("i1")).toBe(250.5));
  });
});
