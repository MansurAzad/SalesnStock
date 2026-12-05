import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OutboxOp } from "@/lib/offline";
import { SUPABASE_PROJECT_ID } from "@/integrations/supabase/config";

/**
 * M-2 (0049): syncNow's 23505 branch must re-read the offline_ops row and
 * only drop/count the op as applied when the server says 'applied'.
 * A 23505 used to be counted as applied unconditionally, so an op whose
 * replay had lost the claim and landed as a conflict silently vanished
 * from the outbox.
 */
const mocks = vi.hoisted(() => ({
  store: new Map<string, OutboxOp[]>(),
  get: vi.fn<(key: string) => Promise<OutboxOp[] | undefined>>(),
  set: vi.fn<(key: string, value: OutboxOp[]) => Promise<void>>(),
  del: vi.fn(),
  clear: vi.fn(),
  getSession: vi.fn(),
  rpc: vi.fn(),
  from: vi.fn(),
  maybeSingle: vi.fn(),
  fetch: vi.fn<typeof fetch>(),
}));

vi.mock("idb-keyval", () => ({
  get: mocks.get,
  set: mocks.set,
  del: mocks.del,
  clear: mocks.clear,
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { auth: { getSession: mocks.getSession }, rpc: mocks.rpc, from: mocks.from },
}));

const PROJECT_KEY = `erp-outbox:${SUPABASE_PROJECT_ID}`;
const USER_ID = "cashier-current";

function operation(client_ref: string): OutboxOp {
  return {
    client_ref,
    kind: "expense",
    payload: { amount: 100, category: "transport" },
    queued_at: "2026-01-01T09:00:00.000Z",
    label: client_ref,
    state: "pending",
    user_id: USER_ID,
  };
}

const duplicateKeyError = {
  code: "23505",
  message: 'duplicate key value violates unique constraint "offline_ops_pkey"',
};

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  mocks.store.clear();
  mocks.get.mockImplementation(async (key) => structuredClone(mocks.store.get(key)));
  mocks.set.mockImplementation(async (key, value) => {
    mocks.store.set(key, structuredClone(value));
  });
  mocks.del.mockImplementation(async (key: string) => {
    mocks.store.delete(key);
  });
  mocks.clear.mockImplementation(async () => {
    mocks.store.clear();
  });
  mocks.getSession.mockResolvedValue({ data: { session: { user: { id: USER_ID } } } });
  mocks.fetch.mockRejectedValue(new Error("Unexpected network request"));
  vi.stubGlobal("fetch", mocks.fetch);
  vi.stubGlobal("indexedDB", {});
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  localStorage.setItem("erp-device", "regression-device");
  // supabase.from("offline_ops").select(...).eq(...).maybeSingle()
  const chain = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    maybeSingle: mocks.maybeSingle,
  };
  mocks.from.mockReturnValue(chain);
});

afterEach(() => {
  localStorage.removeItem("erp-device");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("syncNow 23505 handling (M-2)", () => {
  it("drops the op and counts it applied only when the server row says applied", async () => {
    const op = operation("already-applied-op");
    mocks.store.set(PROJECT_KEY, [op]);
    mocks.rpc.mockResolvedValue({ data: null, error: duplicateKeyError });
    mocks.maybeSingle.mockResolvedValue({
      data: { status: "applied", error: null },
      error: null,
    });
    const { syncNow } = await import("@/lib/offline");

    await expect(syncNow()).resolves.toEqual({ applied: 1, conflicts: 0 });

    expect(mocks.from).toHaveBeenCalledWith("offline_ops");
    expect(mocks.store.get(PROJECT_KEY)).toEqual([]);
  });

  it("keeps the op as a conflict with the stored error when the server row says conflict", async () => {
    const op = operation("conflicted-op");
    mocks.store.set(PROJECT_KEY, [op]);
    mocks.rpc.mockResolvedValue({ data: null, error: duplicateKeyError });
    mocks.maybeSingle.mockResolvedValue({
      data: { status: "conflict", error: "IMEI already sold" },
      error: null,
    });
    const { syncNow } = await import("@/lib/offline");

    await expect(syncNow()).resolves.toEqual({ applied: 0, conflicts: 1 });

    expect(mocks.store.get(PROJECT_KEY)).toEqual([
      expect.objectContaining({
        client_ref: op.client_ref,
        state: "conflict",
        error: "IMEI already sold",
      }),
    ]);
  });

  it("keeps the op as a conflict with a fallback message when the server row cannot be read", async () => {
    const op = operation("unreadable-op");
    mocks.store.set(PROJECT_KEY, [op]);
    mocks.rpc.mockResolvedValue({ data: null, error: duplicateKeyError });
    mocks.maybeSingle.mockResolvedValue({ data: null, error: { message: "row not found" } });
    const { syncNow } = await import("@/lib/offline");

    await expect(syncNow()).resolves.toEqual({ applied: 0, conflicts: 1 });

    const kept = mocks.store.get(PROJECT_KEY);
    expect(kept).toHaveLength(1);
    expect(kept![0]!.state).toBe("conflict");
    expect(kept![0]!.error).toMatch(/already synced by another device/);
  });
});
