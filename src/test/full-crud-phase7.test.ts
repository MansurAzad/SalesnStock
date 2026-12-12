// Full-CRUD Phase 7 (plan §6 Phase 7, §7): lists/UI + real-time completion.
//
//   (a) Audit-log diff view — diffAuditDetails turns a Phase 1–6
//       audit_crud_edit details value ({id, old, new, reason}) into
//       changed-fields-only rows for audit.tsx: edits, hard deletes
//       (new null), tombstones (new.deleted), and undo-style rows where
//       old/new are both objects.
//   (b) Real-time completion — useMoneyRealtime now subscribes INSERT +
//       UPDATE + DELETE on all 20 money tables (§5.2.2), and
//       useBossRealtime (§5.2.4) bumps a refreshToken for the boss and
//       manager pages, which read Supabase directly into state.
//   (c) List audit — the one gap found: HQ deposit rows in the accounts
//       cashbook table had Edit/Delete only in the DailyCash section.
//       The cashbook buttons reuse the 0072 dialog/RPC, gated by the
//       already-tested isHqDepositRow; the wiring precondition (a
//       cashbook TransactionRow carries exactly the HqDepositEntry
//       fields the dialog needs) is pinned here.
//
// The RPC behaviour itself is proven by the live apply + psql run
// against a fresh local Postgres; these tests pin the client side.
import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import { diffAuditDetails, formatAuditValue, humanizeAuditField } from "@/lib/audit-diff";
import { isHqDepositRow } from "@/lib/full-crud-phase1";

// ---------------------------------------------------------------------------
// (a) Audit-log diff view
// ---------------------------------------------------------------------------

describe("diffAuditDetails — edit rows (0072/0073/0074/0076/0077)", () => {
  it("shows only the changed fields, old struck through, new after", () => {
    const diff = diffAuditDetails({
      id: "tx-1",
      old: { amount: 1000, method: "cash", note: "same", branch: "b1" },
      new: { amount: 1500, method: "bank", note: "same", branch: "b1" },
      reason: "wrong amount",
    });
    expect(diff.isCrud).toBe(true);
    expect(diff.deleted).toBe(false);
    expect(diff.reason).toBe("wrong amount");
    expect(diff.rows).toEqual([
      { key: "amount", oldValue: 1000, newValue: 1500, status: "changed" },
      { key: "method", oldValue: "cash", newValue: "bank", status: "changed" },
    ]);
  });

  it("omits unchanged fields and treats null → value as a change", () => {
    const diff = diffAuditDetails({
      id: "s-1",
      old: { discount: 0, method: "cash", day: "2026-12-10" },
      new: { discount: 500, method: "cash", day: "2026-12-10" },
      reason: "r",
    });
    expect(diff.rows).toEqual([{ key: "discount", oldValue: 0, newValue: 500, status: "changed" }]);
  });

  it("reports added and removed fields, and compares objects by value", () => {
    const diff = diffAuditDetails({
      id: "o-1",
      old: { lines: [{ sku: "a" }], note: "gone" },
      new: { lines: [{ sku: "a" }], extra: "new" },
      reason: "r",
    });
    expect(diff.rows).toEqual([
      { key: "note", oldValue: "gone", newValue: undefined, status: "removed" },
      { key: "extra", oldValue: undefined, newValue: "new", status: "added" },
    ]);
  });
});

describe("diffAuditDetails — delete rows", () => {
  it("hard delete (new null, 0072/0073): every old field is removed", () => {
    const diff = diffAuditDetails({
      id: "tx-9",
      old: { branch: "b1", amount: 34500, method: "cash", note: "Yasin vai" },
      new: null,
      reason: "wrong entry",
    });
    expect(diff.isCrud).toBe(true);
    expect(diff.deleted).toBe(true);
    expect(diff.rows).toEqual([
      { key: "branch", oldValue: "b1", newValue: undefined, status: "removed" },
      { key: "amount", oldValue: 34500, newValue: undefined, status: "removed" },
      { key: "method", oldValue: "cash", newValue: undefined, status: "removed" },
      { key: "note", oldValue: "Yasin vai", newValue: undefined, status: "removed" },
    ]);
  });

  it("tombstone (new.deleted, 0079 service case / PO): badge + dropped fields, no 'deleted' row", () => {
    const diff = diffAuditDetails({
      id: "c-1",
      old: {
        case: "c-1",
        branch: "b1",
        imei: "123",
        status: "open",
        issue: "screen",
        events: 2,
      },
      new: { deleted: true, case: "c-1", imei: "123", events_deleted: 2 },
      reason: "duplicate case",
    });
    expect(diff.deleted).toBe(true);
    expect(diff.rows.map((r) => r.key)).not.toContain("deleted");
    expect(diff.rows).toContainEqual({
      key: "status",
      oldValue: "open",
      newValue: undefined,
      status: "removed",
    });
    expect(diff.rows).toContainEqual({
      key: "events",
      oldValue: 2,
      newValue: undefined,
      status: "removed",
    });
    // Identifiers carried by the tombstone are unchanged, so omitted.
    expect(diff.rows.map((r) => r.key)).not.toContain("case");
    expect(diff.rows.map((r) => r.key)).not.toContain("imei");
    // The tombstone's own count is new information.
    expect(diff.rows).toContainEqual({
      key: "events_deleted",
      oldValue: undefined,
      newValue: 2,
      status: "added",
    });
  });

  it("undo-style delete (0078/0079): old/new are both objects, diffed like an edit", () => {
    const diff = diffAuditDetails({
      id: "s-2",
      old: { status: "returned", total: 50000, refund_deleted: 50000 },
      new: { status: "completed", total: 50000, refund_deleted: 50000 },
      reason: "wrong return",
    });
    expect(diff.deleted).toBe(false);
    expect(diff.rows).toEqual([
      { key: "status", oldValue: "returned", newValue: "completed", status: "changed" },
    ]);
  });
});

describe("diffAuditDetails — non-CRUD rows fall back to raw JSON", () => {
  it("returns isCrud false for pre-CRUD shapes and for null/strings", () => {
    expect(diffAuditDetails({ action: "create_sale", sale: "s-1" }).isCrud).toBe(false);
    expect(diffAuditDetails(null).isCrud).toBe(false);
    expect(diffAuditDetails("plain text").isCrud).toBe(false);
    expect(diffAuditDetails({ old: null, new: null, reason: "r" }).isCrud).toBe(false);
  });

  it("blank reason is null, not an empty string", () => {
    const diff = diffAuditDetails({
      id: "x",
      old: { amount: 1 },
      new: { amount: 2 },
      reason: "   ",
    });
    expect(diff.reason).toBeNull();
  });
});

describe("formatAuditValue / humanizeAuditField", () => {
  it("renders null as an em dash and objects as compact JSON", () => {
    expect(formatAuditValue(null)).toBe("—");
    expect(formatAuditValue(undefined)).toBe("—");
    expect(formatAuditValue(1500)).toBe("1500");
    expect(formatAuditValue("cash")).toBe("cash");
    expect(formatAuditValue({ a: 1 })).toBe('{"a":1}');
    expect(formatAuditValue([1, 2])).toBe("[1,2]");
  });

  it("humanizes snake_case field names", () => {
    expect(humanizeAuditField("expense_date")).toBe("Expense date");
    expect(humanizeAuditField("paid_after")).toBe("Paid after");
    expect(humanizeAuditField("amount")).toBe("Amount");
  });
});

// ---------------------------------------------------------------------------
// (b) Real-time completion — one mocked channel per file, as in
// h1-cache.test.ts. The mock records every .on call so the tests can
// assert the exact table × event coverage.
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

import {
  MONEY_REALTIME_CHANNEL,
  REALTIME_MONEY_EVENTS,
  REALTIME_MONEY_TABLES,
  useMoneyRealtime,
} from "@/lib/realtime-money";
import { BOSS_REALTIME_CHANNEL, useBossRealtime } from "@/lib/boss-realtime";

const EXPECTED_TABLES = [
  "sales",
  "sale_items",
  "customers",
  "inventory_items",
  "purchases",
  "purchase_items",
  "purchase_payments",
  "transactions",
  "finance_cases",
  "finance_partner_ledger",
  "expenses",
  "installments",
  "installment_plans",
  "daily_cash_records",
  "products",
  "suppliers",
  "service_cases",
  "stock_transfers",
  "transfer_items",
  "purchase_orders",
];

describe("REALTIME_MONEY_TABLES — all 20 money tables (0071 publication)", () => {
  it("is exactly the 20 tables in the supabase_realtime publication", () => {
    expect([...REALTIME_MONEY_TABLES]).toEqual(EXPECTED_TABLES);
    expect(REALTIME_MONEY_EVENTS).toEqual(["INSERT", "UPDATE", "DELETE"]);
  });
});

function seededClient(): QueryClient {
  const qc = new QueryClient();
  for (const key of [
    ["sales", "vivo", "30"],
    ["customers", "vivo"],
    ["transactions", "vivo"],
    ["finance-cases", "vivo"],
  ]) {
    qc.setQueryData(key, []);
  }
  return qc;
}

function findCall(table: string, event: string) {
  return channelMock.on.mock.calls.find(
    (call) =>
      (call[1] as { table?: string }).table === table &&
      (call[1] as { event?: string }).event === event,
  );
}

describe("useMoneyRealtime — INSERT/UPDATE/DELETE on all 20 tables", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("subscribes one listener per table × event on a single channel", () => {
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

  it("invalidates the money lists on INSERT and UPDATE too, not only DELETE", async () => {
    vi.useFakeTimers();
    const qc = seededClient();
    renderHook(() => useMoneyRealtime(qc));
    const insert = findCall("expenses", "INSERT");
    const update = findCall("finance_partner_ledger", "UPDATE");
    const del = findCall("service_cases", "DELETE");
    expect(insert).toBeDefined();
    expect(update).toBeDefined();
    expect(del).toBeDefined();
    await act(async () => {
      (insert?.[2] as () => void)();
      vi.advanceTimersByTime(600);
    });
    expect(qc.getQueryState(["sales", "vivo", "30"])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(["customers", "vivo"])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(["transactions", "vivo"])?.isInvalidated).toBe(true);
    await act(async () => {
      (update?.[2] as () => void)();
      vi.advanceTimersByTime(600);
    });
    expect(qc.getQueryState(["finance-cases", "vivo"])?.isInvalidated).toBe(true);
    vi.useRealTimers();
  });
});

describe("useBossRealtime — refreshToken for boss/manager pages (§5.2.4)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("starts at 0, subscribes to all 20 tables × 3 events, bumps on any money change", async () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useBossRealtime(true));
    expect(result.current).toBe(0);
    expect(supabaseMock.channel).toHaveBeenCalledWith(BOSS_REALTIME_CHANNEL);
    expect(channelMock.on).toHaveBeenCalledTimes(
      REALTIME_MONEY_TABLES.length * REALTIME_MONEY_EVENTS.length,
    );
    const saleInsert = findCall("sales", "INSERT");
    expect(saleInsert).toBeDefined();
    await act(async () => {
      (saleInsert?.[2] as () => void)();
      vi.advanceTimersByTime(1100);
    });
    expect(result.current).toBe(1);
    const expenseUpdate = findCall("expenses", "UPDATE");
    await act(async () => {
      (expenseUpdate?.[2] as () => void)();
      vi.advanceTimersByTime(1100);
    });
    expect(result.current).toBe(2);
    vi.useRealTimers();
    unmount();
    expect(supabaseMock.removeChannel).toHaveBeenCalledTimes(1);
  });

  it("subscribes to nothing when disabled (role not allowed / no branch)", () => {
    const { result, unmount } = renderHook(() => useBossRealtime(false));
    expect(result.current).toBe(0);
    expect(supabaseMock.channel).not.toHaveBeenCalled();
    expect(channelMock.on).not.toHaveBeenCalled();
    unmount();
    expect(supabaseMock.removeChannel).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// (c) List audit — HQ deposit buttons in the accounts cashbook table.
// The buttons are gated by isHqDepositRow on the cashbook row; the dialog
// needs exactly the TransactionRow fields (id/amount/method/note/
// created_at), so a cashbook row must satisfy both at once.
// ---------------------------------------------------------------------------

describe("accounts cashbook — HQ deposit rows are editable there (Phase 7 gap)", () => {
  it("a cashbook HQ deposit row passes the gate and carries the dialog fields", () => {
    const row = {
      id: "tx-dep-1",
      branch_id: "b1",
      kind: "expense",
      category: "HQ deposit",
      amount: 112400,
      note: "9 Dec",
      ref_id: null,
      method: "cash",
      created_by: "u1",
      created_at: "2026-12-10T06:00:00Z",
    };
    expect(isHqDepositRow(row)).toBe(true);
    // The EditHqDepositDialog takes {id, amount, method, note, created_at}
    // — all present on the cashbook row, so no mapping is needed.
    expect(typeof row.id).toBe("string");
    expect(typeof row.amount).toBe("number");
    expect(typeof row.created_at).toBe("string");
  });

  it("other cashbook rows do not get the deposit buttons", () => {
    expect(isHqDepositRow({ kind: "expense", category: "Shop rent" })).toBe(false);
    expect(isHqDepositRow({ kind: "income", category: "HQ deposit" })).toBe(false);
  });
});
