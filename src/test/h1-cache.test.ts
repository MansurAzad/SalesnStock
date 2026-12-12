import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import type { PersistedClient } from "@tanstack/react-query-persist-client";
import {
  MONEY_CACHE_TTL_MS,
  dropStaleMoneyQueries,
  invalidateMoneyQueries,
  invalidateQueryRoots,
  isMoneyQueryKey,
} from "@/lib/query-invalidation";
import {
  MONEY_REALTIME_CHANNEL,
  REALTIME_MONEY_EVENTS,
  REALTIME_MONEY_TABLES,
  useMoneyRealtime,
} from "@/lib/realtime-money";

// H-1 (audit §6/§8): money lists must stop serving rows deleted on the
// server. The three legs — (a) 24h cache bound, (b) delete invalidation,
// (c) Realtime subscriptions — are unit-tested here. Phase 7 extended
// leg (c) from DELETE-only on 9 tables to INSERT/UPDATE/DELETE on all
// 20 money tables (plan §5.2.2); the assertions below pin the full
// coverage. Live behaviour (a real server-side change reaching the UI)
// cannot be tested without a live Supabase project; see the fix-round
// report for the live checklist.

// ---------------------------------------------------------------------------
// (a) Cache bound
// ---------------------------------------------------------------------------

describe("MONEY_CACHE_TTL_MS", () => {
  it("is one day: long enough for a full offline shop day, far short of the old 7 days", () => {
    expect(MONEY_CACHE_TTL_MS).toBe(24 * 60 * 60 * 1000);
  });
});

describe("isMoneyQueryKey", () => {
  const moneyKeys: Array<unknown[]> = [
    ["sales", "vivo", "30"],
    ["sales-partner-map", "vivo"],
    ["sale-print", "INV-1"],
    ["customers", "vivo"],
    ["customer", "cust-1"],
    ["inventory", "vivo", "in_stock"],
    ["inventory-low-stock-counts", "vivo"],
    ["products"],
    ["product-imeis", "prod-1", "vivo"],
    ["purchases", "vivo"],
    ["purchase-payments", "po-1"],
    ["purchase-orders", "vivo"],
    ["purchase-order-items", ["a"]],
    ["purchase-order-receipts", ["a"]],
    ["purchase-order-products", "vivo"],
    ["purchase-print", "PO-1"],
    ["suppliers"],
    ["supplier-dues", "vivo"],
    ["transactions", "vivo"],
    ["transaction-source", "tx-1"],
    ["finance-cases", "vivo"],
    ["partner-accounts", "vivo"],
    ["partners"],
    ["daily-cash", "vivo"],
    ["transfers", "a", "b"],
    ["rep-sales", "vivo"],
    ["rep-dues", "vivo"],
    ["rep-kisti", "vivo"],
    ["rep-kisti-overdue", "vivo"],
    ["rep-kisti-collected", "vivo"],
    ["installment-plans", "vivo"],
    ["installment-plan-rows", "vivo", "a,b"],
    ["installment-partner-map", "vivo"],
    ["rep-inv", "vivo"],
    ["rep-expenses", "vivo"],
    ["rep-stock-on-hand", "vivo"],
    ["service-cases", "item-1"],
    ["service-case-events", "case-1"],
  ];
  for (const key of moneyKeys) {
    it(`treats ${JSON.stringify(key)} as a money query`, () => {
      expect(isMoneyQueryKey(key)).toBe(true);
    });
  }

  for (const key of [
    ["me"],
    ["branches"],
    ["settings"],
    ["users"],
    ["employees"],
    ["offline-conflicts"],
  ]) {
    it(`treats ${JSON.stringify(key)} as a non-money query (keeps the 7-day cache)`, () => {
      expect(isMoneyQueryKey(key)).toBe(false);
    });
  }

  it("treats an empty or non-string first element as non-money", () => {
    expect(isMoneyQueryKey([])).toBe(false);
    expect(isMoneyQueryKey([42])).toBe(false);
  });
});

function persistedClientWith(
  queries: Array<{ queryKey: unknown[]; dataUpdatedAt: number }>,
): PersistedClient {
  return {
    timestamp: Date.now(),
    buster: "v3",
    clientState: {
      queries: queries.map((q, i) => ({
        queryHash: `["${String(q.queryKey[0])}"]#${i}`,
        queryKey: q.queryKey,
        state: {
          data: [{ id: `row-${i}` }],
          dataUpdatedAt: q.dataUpdatedAt,
          dataUpdateCount: 1,
          error: null,
          errorUpdatedAt: 0,
          errorUpdateCount: 0,
          fetchFailureCount: 0,
          fetchFailureReason: null,
          fetchStatus: "idle",
          isInvalidated: false,
          status: "success",
        },
      })),
      mutations: [],
    },
  } as unknown as PersistedClient;
}

describe("dropStaleMoneyQueries", () => {
  const now = Date.now();
  const hour = 60 * 60 * 1000;

  it("drops a money query older than 24h but keeps a fresh one", () => {
    const kept = persistedClientWith([
      { queryKey: ["sales", "vivo"], dataUpdatedAt: now - 25 * hour },
      { queryKey: ["sales", "vivo"], dataUpdatedAt: now - 1 * hour },
    ]);
    const out = dropStaleMoneyQueries(kept, now);
    expect(out.clientState.queries.map((q) => q.state.dataUpdatedAt)).toEqual([now - 1 * hour]);
  });

  it("keeps a non-money query even when it is 8 days old (global 7-day maxAge still governs it)", () => {
    const kept = persistedClientWith([
      { queryKey: ["branches"], dataUpdatedAt: now - 8 * 24 * hour },
      { queryKey: ["settings"], dataUpdatedAt: now - 8 * 24 * hour },
    ]);
    const out = dropStaleMoneyQueries(kept, now);
    expect(out.clientState.queries).toHaveLength(2);
  });

  it("drops a money query with no fetch timestamp (nothing worth showing)", () => {
    const kept = persistedClientWith([{ queryKey: ["inventory", "vivo"], dataUpdatedAt: 0 }]);
    const out = dropStaleMoneyQueries(kept, now);
    expect(out.clientState.queries).toHaveLength(0);
  });

  it("keeps a money query just inside 24h and drops one just outside it", () => {
    const kept = persistedClientWith([
      { queryKey: ["customers", "vivo"], dataUpdatedAt: now - MONEY_CACHE_TTL_MS + 1000 },
      { queryKey: ["customers", "vivo"], dataUpdatedAt: now - MONEY_CACHE_TTL_MS - 1000 },
    ]);
    const out = dropStaleMoneyQueries(kept, now);
    expect(out.clientState.queries).toHaveLength(1);
    expect(out.clientState.queries[0]?.state.dataUpdatedAt).toBe(now - MONEY_CACHE_TTL_MS + 1000);
  });

  it("does not mutate the input client", () => {
    const kept = persistedClientWith([
      { queryKey: ["sales", "vivo"], dataUpdatedAt: now - 25 * hour },
    ]);
    const before = kept.clientState.queries.length;
    dropStaleMoneyQueries(kept, now);
    expect(kept.clientState.queries).toHaveLength(before);
  });
});

// ---------------------------------------------------------------------------
// (b) Delete invalidation
// ---------------------------------------------------------------------------

function seededClient(): QueryClient {
  const qc = new QueryClient();
  // Money lists (what a delete must stale) …
  qc.setQueryData(["sales", "vivo", "30"], [{ id: "s1" }]);
  qc.setQueryData(["sales-partner-map", "vivo"], [{ sale_id: "s1" }]);
  qc.setQueryData(["customers", "vivo"], [{ id: "c1" }]);
  qc.setQueryData(["inventory", "vivo", "in_stock"], [{ id: "i1" }]);
  qc.setQueryData(["inventory-low-stock-counts", "vivo"], [{ product_id: "p1" }]);
  qc.setQueryData(["products"], [{ id: "p1" }]);
  qc.setQueryData(["purchases", "vivo"], [{ id: "po1" }]);
  qc.setQueryData(["suppliers"], [{ id: "sup1" }]);
  qc.setQueryData(["transactions", "vivo"], [{ id: "t1" }]);
  qc.setQueryData(["rep-sales", "vivo"], [{ total: 1 }]);
  // … and non-money queries (what a delete must NOT touch).
  qc.setQueryData(["me"], { id: "u1" });
  qc.setQueryData(["branches"], [{ id: "vivo" }]);
  qc.setQueryData(["settings"], { lang: "en" });
  return qc;
}

describe("invalidateMoneyQueries", () => {
  it("invalidates every money list and leaves me/branches/settings alone", async () => {
    const qc = seededClient();
    await invalidateMoneyQueries(qc);
    for (const key of [
      ["sales", "vivo", "30"],
      ["sales-partner-map", "vivo"],
      ["customers", "vivo"],
      ["inventory", "vivo", "in_stock"],
      ["inventory-low-stock-counts", "vivo"],
      ["products"],
      ["purchases", "vivo"],
      ["suppliers"],
      ["transactions", "vivo"],
      ["rep-sales", "vivo"],
    ]) {
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
    }
    for (const key of [["me"], ["branches"], ["settings"]]) {
      expect(qc.getQueryState(key)?.isInvalidated).toBe(false);
    }
  });
});

describe("invalidateQueryRoots", () => {
  it("invalidates only the named page roots (the header Refresh button)", async () => {
    const qc = seededClient();
    await invalidateQueryRoots(qc, ["sales", "sales-partner-map", "partners"]);
    expect(qc.getQueryState(["sales", "vivo", "30"])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(["sales-partner-map", "vivo"])?.isInvalidated).toBe(true);
    // Same page family but not named: untouched.
    expect(qc.getQueryState(["customers", "vivo"])?.isInvalidated).toBe(false);
    expect(qc.getQueryState(["inventory", "vivo", "in_stock"])?.isInvalidated).toBe(false);
    expect(qc.getQueryState(["me"])?.isInvalidated).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// (c) Realtime INSERT/UPDATE/DELETE subscriptions (Phase 7: all 20 tables)
// ---------------------------------------------------------------------------

const { channelMock, supabaseMock } = vi.hoisted(() => {
  type Cb = () => void;
  const onCalls: Array<{ event: string; filter: unknown; cb: Cb }> = [];
  const channel = {
    on: vi.fn((event: string, filter: unknown, cb: Cb) => {
      onCalls.push({ event, filter, cb });
      return channel;
    }),
    subscribe: vi.fn((_cb: (status: string, err?: unknown) => void) => "SUBSCRIBED"),
  };
  const supabase = {
    channel: vi.fn(() => channel),
    removeChannel: vi.fn(() => Promise.resolve("ok")),
  };
  return { channelMock: channel, supabaseMock: supabase, onCalls };
});

vi.mock("@/integrations/supabase/client", () => ({ supabase: supabaseMock }));

describe("useMoneyRealtime", () => {
  // Clear call counts between tests; the mock implementations (which record
  // the .on callbacks) are kept — clearAllMocks only resets call history.
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("subscribes one INSERT/UPDATE/DELETE listener per money table on a single channel", () => {
    const qc = new QueryClient();
    const { unmount } = renderHook(() => useMoneyRealtime(qc));
    expect(supabaseMock.channel).toHaveBeenCalledWith(MONEY_REALTIME_CHANNEL);
    expect(supabaseMock.channel).toHaveBeenCalledTimes(1);
    expect(channelMock.on).toHaveBeenCalledTimes(
      REALTIME_MONEY_TABLES.length * REALTIME_MONEY_EVENTS.length,
    );
    for (const table of REALTIME_MONEY_TABLES) {
      for (const event of REALTIME_MONEY_EVENTS) {
        expect(channelMock.on).toHaveBeenCalledWith(
          "postgres_changes",
          { event, schema: "public", table },
          expect.any(Function),
        );
      }
    }
    expect(channelMock.subscribe).toHaveBeenCalledTimes(1);
    unmount();
    expect(supabaseMock.removeChannel).toHaveBeenCalledTimes(1);
  });

  it("invalidates the money lists when a DELETE event arrives, and not the session queries", async () => {
    vi.useFakeTimers();
    try {
      const qc = seededClient();
      renderHook(() => useMoneyRealtime(qc));
      const salesDelete = channelMock.on.mock.calls.find(
        (call) =>
          (call[1] as { table?: string }).table === "sales" &&
          (call[1] as { event?: string }).event === "DELETE",
      );
      expect(salesDelete).toBeDefined();
      const cb = salesDelete?.[2] as () => void;
      // Events are coalesced over a 500ms window: a burst (here: the same
      // event fired repeatedly, as one mutation fans out over many tables)
      // produces exactly one invalidation, after the window.
      const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
      act(() => {
        cb();
        cb();
        cb();
      });
      expect(invalidateSpy).not.toHaveBeenCalled();
      expect(qc.getQueryState(["sales", "vivo", "30"])?.isInvalidated).toBe(false);
      await act(async () => {
        vi.advanceTimersByTime(500);
      });
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
      expect(qc.getQueryState(["sales", "vivo", "30"])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(["customers", "vivo"])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(["inventory", "vivo", "in_stock"])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(["transactions", "vivo"])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(["me"])?.isInvalidated).toBe(false);
      expect(qc.getQueryState(["branches"])?.isInvalidated).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
