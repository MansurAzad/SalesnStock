// Full-CRUD Phase 1 (0071–0073) UI flows: Super Admin-only visibility,
// confirm + reason gating, RPC names/args, and onSuccess invalidation.
//
// The RPC behaviour itself is proven by the live apply + psql run against
// a fresh local Postgres; these tests pin the client side: who sees the
// buttons, what the dialogs send, and that every mutation invalidates the
// money lists AND the audit log (plan §5.2.3 + §5.2.5).
import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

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
  askDeleteReason,
  deleteDailyCashRecord,
  deleteExpense,
  deleteHqDeposit,
  deleteManualIncome,
  dhakaDayOf,
  invalidateAfterCrud,
  isDeletableExpense,
  isDeletableManualIncome,
  isEditableApprovedExpense,
  isEditableManualIncome,
  isHqDepositRow,
  isSuperAdmin,
  trimmedReason,
  updateApprovedExpense,
  updateHqDeposit,
  updateManualIncome,
  validateCrudAmount,
  validateCrudDay,
  validateExpenseCategory,
  validatePaymentMethod,
} from "@/lib/full-crud-phase1";

function resetState() {
  state.rpcCalls = [];
  state.rpcError = null;
}

const manualRow = (over: Record<string, unknown> = {}) => ({
  id: "tx1",
  kind: "income",
  category: "Other income",
  ref_id: null,
  ...over,
});

describe("isSuperAdmin — button visibility by role", () => {
  it("admits exactly super_admin", () => {
    expect(isSuperAdmin({ roles: ["super_admin"] })).toBe(true);
    expect(isSuperAdmin({ roles: ["super_admin", "branch_manager"] })).toBe(true);
  });

  it("hides the buttons from dealer_admin, owner, branch staff and signed-out users", () => {
    expect(isSuperAdmin({ roles: ["dealer_admin"] })).toBe(false);
    expect(isSuperAdmin({ roles: ["owner"] })).toBe(false);
    expect(isSuperAdmin({ roles: ["branch_manager", "accountant"] })).toBe(false);
    expect(isSuperAdmin({ roles: [] })).toBe(false);
    expect(isSuperAdmin(null)).toBe(false);
    expect(isSuperAdmin(undefined)).toBe(false);
  });
});

describe("manual income row eligibility (0072 mirror)", () => {
  const ids = new Set(["tx1"]);

  it("edits a true manual income row that add_manual_income created", () => {
    expect(isEditableManualIncome(manualRow(), ids)).toBe(true);
  });

  it("never offers edit for a non-income row, a linked row or a Reversal", () => {
    expect(isEditableManualIncome(manualRow({ kind: "expense" }), ids)).toBe(false);
    expect(isEditableManualIncome(manualRow({ ref_id: "sale-1" }), ids)).toBe(false);
    expect(isEditableManualIncome(manualRow({ category: "Reversal" }), ids)).toBe(false);
  });

  it("never offers edit for a row with no add_manual_income audit row — e.g. a payroll salary row", () => {
    expect(isEditableManualIncome(manualRow(), new Set(["other"]))).toBe(false);
    expect(isEditableManualIncome(manualRow(), null)).toBe(false);
  });

  it("delete additionally refuses a row that already has a Reversal", () => {
    expect(isDeletableManualIncome(manualRow(), ids, new Set())).toBe(true);
    expect(isDeletableManualIncome(manualRow(), ids, new Set(["tx1"]))).toBe(false);
  });

  it("delete refuses the same non-manual rows as edit", () => {
    expect(isDeletableManualIncome(manualRow({ kind: "expense" }), ids, new Set())).toBe(false);
    expect(isDeletableManualIncome(manualRow(), new Set(["other"]), new Set())).toBe(false);
  });
});

describe("HQ deposit + expense row eligibility", () => {
  it("an HQ deposit row is kind expense + category 'HQ deposit'", () => {
    expect(isHqDepositRow({ kind: "expense", category: "HQ deposit" })).toBe(true);
    expect(isHqDepositRow({ kind: "income", category: "HQ deposit" })).toBe(false);
    expect(isHqDepositRow({ kind: "expense", category: "Shop rent" })).toBe(false);
  });

  it("only approved expenses are editable; pending keeps the old flow and rejected is re-submitted", () => {
    expect(isEditableApprovedExpense({ status: "approved" })).toBe(true);
    expect(isEditableApprovedExpense({ status: "pending" })).toBe(false);
    expect(isEditableApprovedExpense({ status: "rejected" })).toBe(false);
  });

  it("pending, approved and rejected expenses can all be deleted", () => {
    expect(isDeletableExpense({ status: "pending" })).toBe(true);
    expect(isDeletableExpense({ status: "approved" })).toBe(true);
    expect(isDeletableExpense({ status: "rejected" })).toBe(true);
    expect(isDeletableExpense({ status: "unknown" })).toBe(false);
  });
});

describe("validation — client versions of the RPC checks", () => {
  it("amount must be a finite number greater than zero", () => {
    expect(validateCrudAmount(100)).toBeNull();
    expect(validateCrudAmount(0)).toBe("Enter an amount greater than zero");
    expect(validateCrudAmount(-5)).toBe("Enter an amount greater than zero");
    expect(validateCrudAmount(Number.NaN)).toBe("Enter an amount greater than zero");
  });

  it("a deposit/expense date may not be in the future", () => {
    expect(validateCrudDay("2026-12-10", "2026-12-10")).toBeNull();
    expect(validateCrudDay("2026-12-09", "2026-12-10")).toBeNull();
    expect(validateCrudDay("2026-12-11", "2026-12-10")).toBe("The date cannot be in the future");
    expect(validateCrudDay("not-a-date", "2026-12-10")).toBe("Enter a valid date");
  });

  it("expense category must be one of the ten heads", () => {
    expect(validateExpenseCategory("Shop rent")).toBeNull();
    expect(validateExpenseCategory("Other")).toBeNull();
    expect(validateExpenseCategory("Rent")).toBe("Unknown expense category");
  });

  it("payment method must be one of the eight methods", () => {
    expect(validatePaymentMethod("cash")).toBeNull();
    expect(validatePaymentMethod("cheque")).toBeNull();
    expect(validatePaymentMethod("paypal")).toBe("Unknown payment method");
  });

  it("dhakaDayOf reads the Dhaka calendar day, not the UTC day", () => {
    // 20:00 UTC on 9 Dec is 02:00 Dhaka on 10 Dec.
    expect(dhakaDayOf("2026-12-09T20:00:00Z")).toBe("2026-12-10");
    expect(dhakaDayOf("2026-12-10T05:00:00Z")).toBe("2026-12-10");
  });

  it("a blank or whitespace-only reason is no reason", () => {
    expect(trimmedReason("  fix typo ")).toBe("fix typo");
    expect(trimmedReason("   ")).toBeNull();
    expect(trimmedReason("")).toBeNull();
    expect(trimmedReason(null)).toBeNull();
  });
});

describe("askDeleteReason — confirm + reason gating", () => {
  it("returns null and never prompts when the confirm is declined", () => {
    const prompt = vi.fn();
    expect(askDeleteReason("Delete?", "Why?", () => false, prompt)).toBeNull();
    expect(prompt).not.toHaveBeenCalled();
  });

  it("returns null when the reason prompt is cancelled or left blank", () => {
    expect(
      askDeleteReason(
        "Delete?",
        "Why?",
        () => true,
        () => null,
      ),
    ).toBeNull();
    expect(
      askDeleteReason(
        "Delete?",
        "Why?",
        () => true,
        () => "   ",
      ),
    ).toBeNull();
  });

  it("returns the trimmed reason when confirmed with a reason", () => {
    expect(
      askDeleteReason(
        "Delete?",
        "Why?",
        () => true,
        () => "  wrong entry ",
      ),
    ).toBe("wrong entry");
  });
});

describe("RPC wrappers — names, args and reason gating", () => {
  it("updateHqDeposit calls the 0072 RPC with the exact args", async () => {
    resetState();
    await updateHqDeposit({
      transaction: "tx1",
      amount: 34500,
      method: "cash",
      note: "Yasin vai",
      day: "2026-12-09",
      reason: "wrong entry",
    });
    expect(state.rpcCalls).toEqual([
      {
        name: "update_hq_deposit",
        args: {
          _transaction: "tx1",
          _amount: 34500,
          _method: "cash",
          _note: "Yasin vai",
          _day: "2026-12-09",
          _reason: "wrong entry",
        },
      },
    ]);
  });

  it("updateHqDeposit passes _day null to keep the stored date", async () => {
    resetState();
    await updateHqDeposit({
      transaction: "tx1",
      amount: 100,
      method: "bank",
      note: "",
      day: null,
      reason: "fix method",
    });
    expect(state.rpcCalls[0]?.args).toMatchObject({ _day: null });
  });

  it("deleteHqDeposit calls the 0072 RPC", async () => {
    resetState();
    await deleteHqDeposit("tx1", "wrong entry");
    expect(state.rpcCalls).toEqual([
      { name: "delete_hq_deposit", args: { _transaction: "tx1", _reason: "wrong entry" } },
    ]);
  });

  it("updateManualIncome calls the 0072 RPC with the exact args", async () => {
    resetState();
    await updateManualIncome({
      transaction: "tx1",
      category: "Other income",
      amount: 5000,
      note: "",
      method: "bkash",
      reason: "wrong amount",
    });
    expect(state.rpcCalls).toEqual([
      {
        name: "update_manual_income",
        args: {
          _transaction: "tx1",
          _category: "Other income",
          _amount: 5000,
          _note: "",
          _method: "bkash",
          _reason: "wrong amount",
        },
      },
    ]);
  });

  it("deleteManualIncome calls the 0072 RPC", async () => {
    resetState();
    await deleteManualIncome("tx1", "duplicate entry");
    expect(state.rpcCalls).toEqual([
      { name: "delete_manual_income", args: { _transaction: "tx1", _reason: "duplicate entry" } },
    ]);
  });

  it("updateApprovedExpense calls the 0073 RPC with the exact args", async () => {
    resetState();
    await updateApprovedExpense({
      expense: "ex1",
      amount: 15000,
      category: "Shop rent",
      method: "cash",
      day: "2026-12-10",
      reason: "wrong amount",
    });
    expect(state.rpcCalls).toEqual([
      {
        name: "update_approved_expense",
        args: {
          _expense: "ex1",
          _amount: 15000,
          _category: "Shop rent",
          _method: "cash",
          _day: "2026-12-10",
          _reason: "wrong amount",
        },
      },
    ]);
  });

  it("deleteExpense calls the 0073 RPC", async () => {
    resetState();
    await deleteExpense("ex1", "test entry");
    expect(state.rpcCalls).toEqual([
      { name: "delete_expense", args: { _expense: "ex1", _reason: "test entry" } },
    ]);
  });

  it("deleteDailyCashRecord calls the 0073 RPC", async () => {
    resetState();
    await deleteDailyCashRecord({ branch: "b1", day: "2026-12-05", reason: "wrong count" });
    expect(state.rpcCalls).toEqual([
      {
        name: "delete_daily_cash_record",
        args: { _branch: "b1", _day: "2026-12-05", _reason: "wrong count" },
      },
    ]);
  });

  it("a blank reason throws before any RPC call is made", async () => {
    resetState();
    await expect(deleteHqDeposit("tx1", "   ")).rejects.toThrow("A reason is required");
    await expect(deleteManualIncome("tx1", "")).rejects.toThrow("A reason is required");
    await expect(deleteExpense("ex1", "")).rejects.toThrow("A reason is required");
    await expect(
      deleteDailyCashRecord({ branch: "b1", day: "2026-12-05", reason: "" }),
    ).rejects.toThrow("A reason is required");
    await expect(
      updateHqDeposit({
        transaction: "tx1",
        amount: 100,
        method: "cash",
        note: "",
        day: null,
        reason: "",
      }),
    ).rejects.toThrow("A reason is required");
    expect(state.rpcCalls).toEqual([]);
  });

  it("an invalid amount or a future date throws before any RPC call is made", async () => {
    resetState();
    await expect(
      updateHqDeposit({
        transaction: "tx1",
        amount: 0,
        method: "cash",
        note: "",
        day: null,
        reason: "x",
      }),
    ).rejects.toThrow("Enter an amount greater than zero");
    await expect(
      updateApprovedExpense({
        expense: "ex1",
        amount: 100,
        category: "Shop rent",
        method: "cash",
        day: "2999-01-01",
        reason: "x",
      }),
    ).rejects.toThrow("The date cannot be in the future");
    expect(state.rpcCalls).toEqual([]);
  });

  it("an approved-expense edit rejects a category outside the ten heads, but a manual-income edit accepts free text", async () => {
    resetState();
    await expect(
      updateApprovedExpense({
        expense: "ex1",
        amount: 100,
        category: "Rent",
        method: "cash",
        day: null,
        reason: "x",
      }),
    ).rejects.toThrow("Unknown expense category");
    // Free-text income categories are valid — the ten-heads check is
    // expenses only (regression: this used to throw here too).
    await updateManualIncome({
      transaction: "tx1",
      category: "Festival collection",
      amount: 100,
      note: "",
      method: "cash",
      reason: "x",
    });
    expect(state.rpcCalls).toHaveLength(1);
    expect(state.rpcCalls[0]?.name).toBe("update_manual_income");
  });

  it("an RPC refusal surfaces as an error — e.g. a non-Super-Admin gate", async () => {
    resetState();
    state.rpcError = { message: "Only a Super Admin can delete an HQ deposit" };
    await expect(deleteHqDeposit("tx1", "wrong entry")).rejects.toThrow(
      "Only a Super Admin can delete an HQ deposit",
    );
  });
});

describe("invalidateAfterCrud — onSuccess invalidation", () => {
  it("invalidates every money list AND the audit log, but not session data", async () => {
    const qc = new QueryClient();
    qc.setQueryData(["transactions", "b1"], []);
    qc.setQueryData(["daily-cash", "b1", "2026-12-10"], {});
    qc.setQueryData(["expenses", "b1"], []);
    qc.setQueryData(["audit", "2026-12-01", "2026-12-31"], []);
    qc.setQueryData(["me"], {});
    await invalidateAfterCrud(qc);
    expect(qc.getQueryState(["transactions", "b1"])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(["daily-cash", "b1", "2026-12-10"])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(["expenses", "b1"])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(["audit", "2026-12-01", "2026-12-31"])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(["me"])?.isInvalidated).toBe(false);
  });
});
