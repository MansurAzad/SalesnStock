import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OutboxOp } from "@/lib/offline";
import { SUPABASE_PROJECT_ID } from "@/integrations/supabase/config";
import {
  addCreditDays,
  buildRetailerCollectionOfflinePayload,
  buildRetailerCreditSaleOfflinePayload,
  provisionalOfflineRef,
  queuedRetailerNetByAssignment,
  queuedRetailerOps,
} from "@/lib/retailer-credit";
import { decryptOfflineOperations, encryptOfflineOperations } from "@/lib/offline-backup";

/**
 * 0111 — retailer credit sale / collection offline queue: payload
 * contract, provisional reference, projected queued balance, outbox
 * behaviour (enqueue returns the op, pending IMEI hidden, sync
 * applied/conflict), encrypted-backup whitelist, and the migration
 * contract (kind CHECK, replay-aware Dhaka date, public-RPC replay
 * with IMEI naming, approver resolve).
 */
const mocks = vi.hoisted(() => ({
  store: new Map<string, OutboxOp[]>(),
  get: vi.fn<(key: string) => Promise<OutboxOp[] | undefined>>(),
  set: vi.fn<(key: string, value: OutboxOp[]) => Promise<void>>(),
  getSession: vi.fn(),
  rpc: vi.fn(),
  from: vi.fn(),
}));

vi.mock("idb-keyval", () => ({ get: mocks.get, set: mocks.set, del: vi.fn(), clear: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: { getSession: mocks.getSession },
    rpc: mocks.rpc,
    from: mocks.from,
  },
}));

const KEY = `erp-outbox:${SUPABASE_PROJECT_ID}`;
const USER_ID = "sr-1";

const mig = readFileSync(
  join(process.cwd(), "drizzle/migrations/0111_retailer_credit_offline_queue.sql"),
  "utf8",
);
const journal = JSON.parse(
  readFileSync(join(process.cwd(), "drizzle/migrations/meta/_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string }[] };
const sectionRaw = readFileSync(
  join(process.cwd(), "src/components/RetailerCreditSection.tsx"),
  "utf8",
);
const syncRaw = readFileSync(join(process.cwd(), "src/routes/_authenticated/sync.tsx"), "utf8");
const i18nRaw = readFileSync(join(process.cwd(), "src/lib/i18n.tsx"), "utf8");

function salePayload() {
  return buildRetailerCreditSaleOfflinePayload({
    assignmentId: "assign-1",
    branchId: "branch-house",
    items: [
      { item_id: "item-1", price: 10000 },
      { item_id: "item-2", price: 5000 },
    ],
    paid: 3000,
    method: "cash",
    overrideReason: "",
    note: "field sale",
    retailerName: "Afifa Telecom",
    retailerPhone: "01700000000",
    brand: "TECNO",
    srUserId: USER_ID,
    discountPct: 10,
    paymentDays: 15,
    queuedDate: "2026-12-27",
    itemSnapshots: [
      { item_id: "item-1", imei: "111", label: "TECNO Spark", price: 10000 },
      { item_id: "item-2", imei: "222", label: "TECNO Pop", price: 5000 },
    ],
  });
}

function op(patch: Partial<OutboxOp> = {}): OutboxOp {
  return {
    client_ref: "12345678-aaaa-bbbb-cccc-dddddddddddd",
    kind: "retailer_credit_sale",
    payload: salePayload(),
    queued_at: "2026-12-27T10:00:00.000Z",
    label: "Retailer credit sale",
    state: "pending",
    user_id: USER_ID,
    ...patch,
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
  mocks.getSession.mockResolvedValue({
    data: { session: { user: { id: USER_ID } } },
    error: null,
  });
  mocks.rpc.mockResolvedValue({ data: { status: "applied", result: {} }, error: null });
  vi.stubGlobal("indexedDB", {});
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  localStorage.setItem("erp-device", "test-device");
});

afterEach(() => {
  localStorage.removeItem("erp-device");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("retailer offline payload helpers (0111)", () => {
  it("sale payload mirrors the RPC arguments plus branch and display snapshot", () => {
    const payload = salePayload();
    expect(payload["branch"]).toBe("branch-house");
    expect(payload["assignment"]).toBe("assign-1");
    expect(payload["items"]).toEqual([
      { item_id: "item-1", price: 10000 },
      { item_id: "item-2", price: 5000 },
    ]);
    expect(payload["paid"]).toBe(3000);
    expect(payload["method"]).toBe("cash");
    expect(payload["override_reason"]).toBeNull();
    expect(payload["note"]).toBe("field sale");
    const display = payload["display"] as Record<string, unknown>;
    expect(display["retailer_name"]).toBe("Afifa Telecom");
    expect(display["subtotal"]).toBe(15000);
    expect(display["discount"]).toBe(1500);
    expect(display["total"]).toBe(13500);
    expect(display["due"]).toBe(10500);
    // Queued date + payment days; the server recomputes from queued_at.
    expect(display["due_date"]).toBe("2027-01-11");
  });

  it("collection payload mirrors the RPC arguments, cheque fields only for cheque", () => {
    const payload = buildRetailerCollectionOfflinePayload({
      assignmentId: "assign-1",
      branchId: null,
      amount: 4000,
      method: "bkash",
      reference: "TXN1",
      collectedOn: "2026-12-27",
      allocations: null,
      retailerName: "Afifa Telecom",
      retailerPhone: null,
      brand: "TECNO",
      srUserId: USER_ID,
      chequeNo: "should-drop",
      chequeDate: "2026-12-28",
    });
    expect(payload["allocations"]).toBeNull(); // FIFO at replay
    expect(payload["cheque_no"]).toBeNull();
    expect(payload["cheque_date"]).toBeNull();
    expect(payload["collected_on"]).toBe("2026-12-27");
  });

  it("provisional reference is OFF-<ref8>", () => {
    expect(provisionalOfflineRef("12345678-aaaa-bbbb-cccc-dddddddddddd")).toBe("OFF-12345678");
    expect(addCreditDays("2026-12-27", 15)).toBe("2027-01-11");
  });

  it("projected queued net adds sale due, subtracts collections, ignores conflicts", () => {
    const collection = op({
      client_ref: "22222222-aaaa-bbbb-cccc-dddddddddddd",
      kind: "retailer_collection",
      queued_at: "2026-12-27T11:00:00.000Z",
      payload: buildRetailerCollectionOfflinePayload({
        assignmentId: "assign-1",
        branchId: "branch-house",
        amount: 2500,
        method: "cash",
        collectedOn: "2026-12-27",
        allocations: null,
        retailerName: "Afifa Telecom",
        retailerPhone: null,
        brand: "TECNO",
        srUserId: USER_ID,
      }),
    });
    const conflicted = op({
      client_ref: "33333333-aaaa-bbbb-cccc-dddddddddddd",
      state: "conflict",
      error: "IMEI not available",
    });
    const net = queuedRetailerNetByAssignment([op(), collection, conflicted]);
    expect(net.get("assign-1")).toBe(10500 - 2500);
    expect(queuedRetailerOps([collection, op()]).map((o) => o.kind)).toEqual([
      "retailer_credit_sale",
      "retailer_collection",
    ]);
  });
});

describe("retailer offline outbox behaviour (0111)", () => {
  it("enqueue returns the op so the provisional number can be shown", async () => {
    const { enqueue } = await import("@/lib/offline");
    const queued = await enqueue("retailer_credit_sale", salePayload(), "sale", USER_ID);
    expect(queued.kind).toBe("retailer_credit_sale");
    expect(queued.state).toBe("pending");
    expect(provisionalOfflineRef(queued.client_ref)).toMatch(/^OFF-[a-zA-Z0-9]{8}$/);
    expect(mocks.store.get(KEY)).toHaveLength(1);
  });

  it("pending retailer-sale IMEIs are hidden from the stock picker", async () => {
    const { offlineSoldIds } = await import("@/lib/offline");
    const posSale = op({
      client_ref: "44444444-aaaa-bbbb-cccc-dddddddddddd",
      kind: "sale",
      payload: { items: [{ item_id: "pos-1" }] },
    });
    const conflicted = op({
      client_ref: "55555555-aaaa-bbbb-cccc-dddddddddddd",
      state: "conflict",
      payload: { items: [{ item_id: "conflict-1" }] },
    });
    const sold = offlineSoldIds([op(), posSale, conflicted]);
    expect([...sold].sort()).toEqual(["item-1", "item-2", "pos-1"]);
  });

  it("sync applies a retailer credit sale through apply_offline_op and clears it", async () => {
    mocks.store.set(KEY, [op()]);
    mocks.rpc.mockResolvedValue({
      data: { status: "applied", result: { sale_id: "sale-9", invoice_no: "INV-9" } },
      error: null,
    });
    const { syncNow } = await import("@/lib/offline");
    await expect(syncNow()).resolves.toEqual({ applied: 1, conflicts: 0 });
    expect(mocks.rpc).toHaveBeenCalledWith(
      "apply_offline_op",
      expect.objectContaining({ _kind: "retailer_credit_sale", _actor: USER_ID }),
    );
    expect(mocks.store.get(KEY)).toEqual([]);
  });

  it("a sync clash stays a visible conflict with the server error", async () => {
    mocks.store.set(KEY, [op()]);
    mocks.rpc.mockResolvedValue({
      data: {
        status: "conflict",
        error: "IMEI not available for this retailer sale (first sync wins): 111 (already sold)",
      },
      error: null,
    });
    const { syncNow } = await import("@/lib/offline");
    await expect(syncNow()).resolves.toEqual({ applied: 0, conflicts: 1 });
    expect(mocks.store.get(KEY)).toEqual([
      expect.objectContaining({ state: "conflict", error: expect.stringContaining("111") }),
    ]);
  });

  it("encrypted offline backup round-trips retailer kinds (whitelist)", async () => {
    const ops = [
      op(),
      op({ client_ref: "66666666-aaaa-bbbb-cccc-dddddddddddd", kind: "retailer_collection" }),
    ];
    const encrypted = await encryptOfflineOperations(
      ops,
      SUPABASE_PROJECT_ID,
      USER_ID,
      "correct horse battery",
    );
    const restored = await decryptOfflineOperations(
      encrypted,
      SUPABASE_PROJECT_ID,
      USER_ID,
      "correct horse battery",
    );
    expect(restored.map((o) => o.kind)).toEqual(["retailer_credit_sale", "retailer_collection"]);
  });
});

describe("retailer offline migration contract (0111)", () => {
  it("widens the offline_ops kind CHECK for retailer kinds", () => {
    expect(mig).toContain("offline_ops_kind_check");
    expect(mig).toContain("'retailer_credit_sale', 'retailer_collection'");
    expect(journal.entries.some((e) => e.tag === "0111_retailer_credit_offline_queue")).toBe(true);
  });

  it("retailer_dhaka_today honours the erp.replay_at GUC with sanity bounds", () => {
    expect(mig).toContain("current_setting('erp.replay_at', true)");
    expect(mig).toContain("interval '400 days'");
    expect(mig).toContain("AT TIME ZONE 'Asia/Dhaka'");
  });

  it("replay calls the public RPCs (atomic accrual, server rechecks)", () => {
    expect(mig).toContain("public.create_retailer_credit_sale(");
    expect(mig).toContain("public.record_retailer_collection(");
    // No direct sale/ledger writes bypassing the RPC guard flag.
    expect(mig).not.toContain("INSERT INTO public.sales");
    expect(mig).not.toContain("INSERT INTO public.retailer_ledger");
  });

  it("IMEI pre-check names the sold IMEI and locks stock in id order", () => {
    expect(mig).toContain("IMEI not available for this retailer sale (first sync wins): %");
    expect(mig).toContain("ORDER BY id FOR UPDATE");
    expect(mig).toContain("already ' || i.status");
  });

  it("approver resolve requires approver + reason, marks applied, audits", () => {
    expect(mig).toContain("resolve_offline_retailer_credit_sale");
    expect(mig).toContain("is_dealer_approver(auth.uid())");
    expect(mig).toContain("An override reason is required to apply this sale");
    expect(mig).toContain("status = 'applied', result = res, error = NULL");
    expect(mig).toContain("'resolve_offline_retailer_credit_sale'");
    expect(mig).toContain("set_offline_replay(op.queued_at, op.user_id)");
  });

  it("internal replay helper stays revoked from clients", () => {
    expect(mig).toContain(
      "REVOKE ALL ON FUNCTION public.offline_apply_retailer_credit_sale(\n  jsonb, text) FROM PUBLIC, anon, authenticated;",
    );
  });
});

describe("retailer offline UI contract (0111)", () => {
  it("section queues offline / on network error and shows provisional docs", () => {
    expect(sectionRaw).toContain("navigator.onLine");
    expect(sectionRaw).toContain("isNetworkError(error)");
    expect(sectionRaw).toContain('"retailer_credit_sale"');
    expect(sectionRaw).toContain('"retailer_collection"');
    expect(sectionRaw).toContain("Provisional retailer credit invoice");
    expect(sectionRaw).toContain("offlineSoldIds(box.ops)");
    expect(sectionRaw).toContain("projectedBalances");
    expect(sectionRaw).toContain("no saved retailer data on this device yet");
  });

  it("sync page labels retailer kinds and offers approver apply", () => {
    expect(syncRaw).toContain("Retailer credit sale (offline)");
    expect(syncRaw).toContain("Retailer collection (offline)");
    expect(syncRaw).toContain("resolveOfflineRetailerCreditSale");
    expect(syncRaw).toContain("Approve & apply");
  });

  it("Bangla strings exist for the new UI", () => {
    expect(i18nRaw).toContain("অস্থায়ী রিটেইলার বাকি ইনভয়েস");
    expect(i18nRaw).toContain("সিঙ্কের অপেক্ষায় (এই ডিভাইস)");
    expect(i18nRaw).toContain("অনুমোদন ও প্রয়োগ");
  });
});
