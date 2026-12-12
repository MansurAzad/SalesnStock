import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { OutboxOp } from "@/lib/offline";
import { SUPABASE_PROJECT_ID } from "@/integrations/supabase/config";
import { fetchAllPages } from "@/lib/paginated-query";
import { validatePurchaseImeiRows } from "@/lib/purchase-imei";
import { persistedCacheOwnerMismatch } from "@/lib/query-invalidation";

/**
 * Money/POS/offline fix round: multi-tab outbox merge, transient vs
 * permanent replay classification, oldest-first replay, storage-failure
 * recovery, genuine-network-only queueing, stable paging tiebreaker,
 * purchase IMEI validation, cache-owner mismatch, realtime coalescing,
 * and useMe error surfacing.
 */
const mocks = vi.hoisted(() => ({
  store: new Map<string, OutboxOp[]>(),
  get: vi.fn<(key: string) => Promise<OutboxOp[] | undefined>>(),
  set: vi.fn<(key: string, value: OutboxOp[]) => Promise<void>>(),
  getSession: vi.fn(),
  getUser: vi.fn(),
  rpc: vi.fn(),
  from: vi.fn(),
  profileResult: { data: null as unknown, error: null as unknown },
  rolesResult: { data: [] as unknown, error: null as unknown },
}));

vi.mock("idb-keyval", () => ({ get: mocks.get, set: mocks.set, del: vi.fn(), clear: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: { getSession: mocks.getSession, getUser: mocks.getUser },
    rpc: mocks.rpc,
    from: mocks.from,
    channel: vi.fn(() => ({ on: vi.fn().mockReturnThis(), subscribe: vi.fn() })),
    removeChannel: vi.fn(() => Promise.resolve("ok")),
  },
}));

const KEY = `erp-outbox:${SUPABASE_PROJECT_ID}`;
const USER_ID = "cashier-1";

function operation(ref: string, queued_at = "2026-01-01T09:00:00.000Z"): OutboxOp {
  return {
    client_ref: ref,
    kind: "expense",
    payload: { amount: 100 },
    queued_at,
    label: ref,
    state: "pending",
    user_id: USER_ID,
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  mocks.store.clear();
  mocks.get.mockImplementation(async (key) => structuredClone(mocks.store.get(key)));
  mocks.set.mockImplementation(async (key, value) => {
    mocks.store.set(key, structuredClone(value));
  });
  mocks.getSession.mockResolvedValue({ data: { session: { user: { id: USER_ID } } }, error: null });
  mocks.rpc.mockResolvedValue({ data: { status: "applied" }, error: null });
  mocks.profileResult = { data: null, error: null };
  mocks.rolesResult = { data: [], error: null };
  mocks.from.mockImplementation((table: string) => {
    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: () => chain,
      maybeSingle: async () => mocks.profileResult,
      then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
        Promise.resolve(table === "user_roles" ? mocks.rolesResult : mocks.profileResult).then(
          resolve,
          reject,
        ),
    };
    return chain;
  });
  vi.stubGlobal("indexedDB", {});
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  localStorage.setItem("erp-device", "test-device");
});

afterEach(() => {
  localStorage.removeItem("erp-device");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("offline outbox multi-tab merge", () => {
  it("keeps an op queued by another tab when this tab saves", async () => {
    const { enqueue, dismiss } = await import("@/lib/offline");
    await enqueue("expense", { amount: 1 }, "mine", USER_ID);
    const mine = mocks.store.get(KEY)![0]!;
    // Another tab queues its own op directly into IndexedDB.
    mocks.store.set(KEY, [...mocks.store.get(KEY)!, operation("other-tab-op")]);

    await dismiss(mine.client_ref);

    expect(mocks.store.get(KEY)!.map((o) => o.client_ref)).toEqual(["other-tab-op"]);
  });

  it("does not resurrect an op another tab removed", async () => {
    const a = operation("a");
    const b = operation("b");
    mocks.store.set(KEY, [a, b]);
    const { enqueue } = await import("@/lib/offline");
    await enqueue("expense", { amount: 2 }, "mine", USER_ID);
    // Other tab synced/dismissed "a" after this tab loaded.
    mocks.store.set(
      KEY,
      mocks.store.get(KEY)!.filter((o) => o.client_ref !== "a"),
    );

    await enqueue("expense", { amount: 3 }, "mine-2", USER_ID);

    const refs = mocks.store.get(KEY)!.map((o) => o.client_ref);
    expect(refs).not.toContain("a");
    expect(refs).toContain("b");
    expect(refs).toHaveLength(3);
  });
});

describe("offline replay classification and order", () => {
  it("keeps transient failures pending with attempts, conflicts permanent ones", async () => {
    mocks.store.set(KEY, [operation("transient-op")]);
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { code: "503", message: "Service unavailable", status: 503 },
    });
    const { syncNow } = await import("@/lib/offline");

    await expect(syncNow()).resolves.toEqual({ applied: 0, conflicts: 0 });
    expect(mocks.store.get(KEY)).toEqual([
      expect.objectContaining({ state: "pending", attempts: 1, error: "Service unavailable" }),
    ]);

    mocks.rpc.mockResolvedValue({
      data: null,
      error: { code: "23514", message: "IMEI already sold" },
    });
    await expect(syncNow()).resolves.toEqual({ applied: 0, conflicts: 1 });
    expect(mocks.store.get(KEY)).toEqual([
      expect.objectContaining({ state: "conflict", attempts: 2, error: "IMEI already sold" }),
    ]);
  });

  it("replays oldest queued_at first regardless of stored order", async () => {
    mocks.store.set(KEY, [
      operation("newest", "2026-01-03T09:00:00.000Z"),
      operation("oldest", "2026-01-01T09:00:00.000Z"),
      operation("middle", "2026-01-02T09:00:00.000Z"),
    ]);
    const { syncNow } = await import("@/lib/offline");

    await syncNow();

    expect(mocks.rpc.mock.calls.map((c) => (c[1] as { _client_ref: string })._client_ref)).toEqual([
      "oldest",
      "middle",
      "newest",
    ]);
  });

  it("classifies genuine fetch failures as network, server validation as not", async () => {
    const { isNetworkError, classifyOfflineError } = await import("@/lib/offline");
    // Even with the OS link down, a server validation message is not a
    // network error — it must be surfaced, not queued.
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    expect(isNetworkError({ message: "Discount reason is required" })).toBe(false);
    expect(classifyOfflineError({ message: "Discount reason is required" })).toBe("permanent");
    expect(isNetworkError(new TypeError("Failed to fetch"))).toBe(true);
    expect(classifyOfflineError({ message: "fetch failed" })).toBe("transient");
    expect(classifyOfflineError({ code: "40001", message: "serialization failure" })).toBe(
      "transient",
    );
    expect(classifyOfflineError({ code: "42501", message: "permission denied" })).toBe("permanent");
  });
});

describe("offline storage failure recovery", () => {
  it("recovers from a failed initial read on enqueue, preserving stored ops", async () => {
    mocks.store.set(KEY, [operation("stored-op")]);
    mocks.get.mockRejectedValueOnce(new Error("idb unavailable"));
    const { enqueue } = await import("@/lib/offline");

    await enqueue("expense", { amount: 5 }, "recovered", USER_ID);

    const refs = mocks.store.get(KEY)!.map((o) => o.client_ref);
    expect(refs).toContain("stored-op");
    expect(refs).toHaveLength(2);
  });

  it("surfaces a save failure and retries the same change on the next save", async () => {
    const { enqueue, dismiss, getOwnedOutboxOperations } = await import("@/lib/offline");
    await enqueue("expense", { amount: 1 }, "first", USER_ID);
    const first = mocks.store.get(KEY)![0]!;

    mocks.set.mockRejectedValueOnce(new Error("quota exceeded"));
    await expect(enqueue("expense", { amount: 2 }, "second", USER_ID)).rejects.toThrow(
      /Could not save the offline queue/,
    );
    // The unsaved op is still held locally…
    expect((await getOwnedOutboxOperations(USER_ID)).map((o) => o.label)).toEqual([
      "first",
      "second",
    ]);
    // …and the next successful save persists it too.
    await dismiss(first.client_ref);
    expect(mocks.store.get(KEY)!.map((o) => o.label)).toEqual(["second"]);
  });

  it("syncNow returns an error instead of throwing when storage fails", async () => {
    mocks.store.set(KEY, [operation("op")]);
    mocks.get.mockRejectedValue(new Error("idb gone"));
    const { syncNow } = await import("@/lib/offline");

    const result = await syncNow();
    expect(result.applied).toBe(0);
    expect(result.error).toMatch(/Could not read the offline queue/);
  });
});

describe("fetchAllPages tiebreaker", () => {
  it("appends the unique-column order before paging", async () => {
    const order = vi.fn();
    const query = {
      order: (column: string, options?: { ascending?: boolean }) => {
        order(column, options);
        return query;
      },
      range: async () => ({ data: [{ id: 1 }], error: null }),
    };
    await expect(fetchAllPages(query, 1000, { tiebreaker: "id" })).resolves.toEqual([{ id: 1 }]);
    expect(order).toHaveBeenCalledWith("id", { ascending: true });
  });
});

describe("validatePurchaseImeiRows", () => {
  const valid = "356938035643809";
  const valid2 = "490154203237518";
  it("accepts valid distinct IMEI/IMEI2 rows", () => {
    expect(validatePurchaseImeiRows([{ imei: valid, imei2: valid2, cost: 1 }])).toEqual([]);
  });
  it("rejects invalid IMEI2 and duplicates across IMEI/IMEI2", () => {
    const problems = validatePurchaseImeiRows([
      { imei: valid, imei2: "123456789012345", cost: 1 },
      { imei: valid2, imei2: valid, cost: 1 },
      { imei: valid, imei2: valid, cost: 1 },
    ]);
    expect(problems.some((p) => p.includes("Invalid IMEI2"))).toBe(true);
    expect(problems.filter((p) => p.includes("Duplicate"))).toHaveLength(3);
  });
});

describe("persistedCacheOwnerMismatch", () => {
  it("only mismatches when both ids are known and differ", () => {
    expect(persistedCacheOwnerMismatch("a", "b")).toBe(true);
    expect(persistedCacheOwnerMismatch("a", "a")).toBe(false);
    expect(persistedCacheOwnerMismatch(null, "b")).toBe(false);
    expect(persistedCacheOwnerMismatch("a", null)).toBe(false);
    expect(persistedCacheOwnerMismatch(undefined, undefined)).toBe(false);
  });
});

describe("realtime invalidation scheduler", () => {
  it("coalesces a burst into one invalidation after 500ms", async () => {
    vi.useFakeTimers();
    const { createMoneyInvalidationScheduler } = await import("@/lib/realtime-money");
    const qc = new QueryClient();
    qc.setQueryData(["sales"], []);
    const spy = vi.spyOn(qc, "invalidateQueries");
    const scheduler = createMoneyInvalidationScheduler(qc);

    scheduler.schedule();
    scheduler.schedule();
    scheduler.schedule();
    vi.advanceTimersByTime(499);
    expect(spy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(spy).toHaveBeenCalledTimes(1);

    // A later burst schedules again; cancel drops a pending one.
    scheduler.schedule();
    scheduler.cancel();
    vi.advanceTimersByTime(1000);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("useMe error surfacing", () => {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {children}
    </QueryClientProvider>
  );

  it("returns null only for a missing session", async () => {
    mocks.getUser.mockResolvedValue({
      data: { user: null },
      error: { name: "AuthSessionMissingError", message: "Auth session missing!" },
    });
    const { useMe } = await import("@/lib/erp");
    const { result } = renderHook(() => useMe(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toBeNull();
  });

  it("throws (error state) on a roles read failure instead of empty roles", async () => {
    mocks.getUser.mockResolvedValue({
      data: { user: { id: USER_ID, email: "a@b.c" } },
      error: null,
    });
    mocks.profileResult = {
      data: { email: "a@b.c", full_name: "A", branch_id: null, avatar_url: null },
      error: null,
    };
    mocks.rolesResult = { data: null, error: { message: "roles read failed" } };
    const { useMe } = await import("@/lib/erp");
    const { result } = renderHook(() => useMe(), { wrapper });
    // useMe retries twice before surfacing, so allow for the backoff.
    await waitFor(() => expect(result.current.isError).toBe(true), { timeout: 10000 });
    expect((result.current.error as { message: string }).message).toBe("roles read failed");
  });
});
