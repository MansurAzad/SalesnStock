import { describe, expect, it } from "vitest";
import {
  isReversibleTransaction,
  type ReversibleTransactionRow,
} from "@/routes/_authenticated/accounts";

// The Reverse button must mirror reverse_manual_transaction
// (drizzle/migrations/0029): a row is reversible only when it is an income
// row with ref_id NULL, not a Reversal, not already reversed, the caller
// passes the RPC's role gate, AND an add_manual_income audit-log row names
// it. Legacy rows inserted directly through the pre-C-1 open income policy
// pass every column check but have no audit row, so the RPC rejects them.

function row(overrides: Partial<ReversibleTransactionRow> = {}): ReversibleTransactionRow {
  return {
    id: "tx-manual-1",
    kind: "income",
    category: "Other income",
    ref_id: null,
    ...overrides,
  };
}

const EMPTY = new Set<string>();

describe("isReversibleTransaction", () => {
  it("shows Reverse for a genuine manual-income row named in the audit log", () => {
    expect(
      isReversibleTransaction(row(), {
        canReverseRole: true,
        manualIncomeIds: new Set(["tx-manual-1"]),
        reversedIds: EMPTY,
      }),
    ).toBe(true);
  });

  it("hides Reverse for a legacy direct-insert 'Sales' row with ref_id NULL but no audit row", () => {
    expect(
      isReversibleTransaction(row({ id: "tx-fake-1", category: "Sales" }), {
        canReverseRole: true,
        manualIncomeIds: new Set(["tx-manual-1"]),
        reversedIds: EMPTY,
      }),
    ).toBe(false);
  });

  it("hides Reverse for a legacy 'finance_settlement' row with ref_id NULL but no audit row", () => {
    expect(
      isReversibleTransaction(row({ id: "tx-fake-2", category: "finance_settlement" }), {
        canReverseRole: true,
        manualIncomeIds: new Set(["tx-manual-1"]),
        reversedIds: EMPTY,
      }),
    ).toBe(false);
  });

  it("hides Reverse for a finance_settlement row linked to a case (ref_id set)", () => {
    expect(
      isReversibleTransaction(
        row({ id: "tx-settle-1", category: "finance_settlement", ref_id: "case-1" }),
        {
          canReverseRole: true,
          manualIncomeIds: new Set(["tx-settle-1"]),
          reversedIds: EMPTY,
        },
      ),
    ).toBe(false);
  });

  it("hides Reverse for a Sales row linked to a sale (ref_id set)", () => {
    expect(
      isReversibleTransaction(row({ id: "tx-sale-1", category: "Sales", ref_id: "sale-1" }), {
        canReverseRole: true,
        manualIncomeIds: new Set(["tx-sale-1"]),
        reversedIds: EMPTY,
      }),
    ).toBe(false);
  });

  it("hides Reverse for a Reversal row itself", () => {
    expect(
      isReversibleTransaction(
        row({ id: "tx-rev-1", category: "Reversal", ref_id: "tx-manual-1" }),
        {
          canReverseRole: true,
          manualIncomeIds: new Set(["tx-rev-1"]),
          reversedIds: EMPTY,
        },
      ),
    ).toBe(false);
  });

  it("hides Reverse for a manual row that has already been reversed", () => {
    expect(
      isReversibleTransaction(row(), {
        canReverseRole: true,
        manualIncomeIds: new Set(["tx-manual-1"]),
        reversedIds: new Set(["tx-manual-1"]),
      }),
    ).toBe(false);
  });

  it("hides Reverse for an expense row even with ref_id NULL (e.g. HQ deposit)", () => {
    expect(
      isReversibleTransaction(row({ id: "tx-hq-1", kind: "expense", category: "HQ deposit" }), {
        canReverseRole: true,
        manualIncomeIds: new Set(["tx-hq-1"]),
        reversedIds: EMPTY,
      }),
    ).toBe(false);
  });

  it("hides Reverse when the caller fails the RPC role gate", () => {
    expect(
      isReversibleTransaction(row(), {
        canReverseRole: false,
        manualIncomeIds: new Set(["tx-manual-1"]),
        reversedIds: EMPTY,
      }),
    ).toBe(false);
  });

  it("hides Reverse for every row when the HQ audit lookup is loaded and empty", () => {
    expect(
      isReversibleTransaction(row(), {
        canReverseRole: true,
        manualIncomeIds: EMPTY,
        reversedIds: EMPTY,
      }),
    ).toBe(false);
  });

  it("falls back to the column checks for branch staff (audit log not readable, null set)", () => {
    // Non-HQ users cannot read audit_logs (RLS "hq read audit"), so the
    // button keeps the old column behaviour for them and the RPC stays the
    // final guard. A manual-looking row still shows Reverse; linked rows
    // and Reversal rows still do not.
    expect(
      isReversibleTransaction(row(), {
        canReverseRole: true,
        manualIncomeIds: null,
        reversedIds: EMPTY,
      }),
    ).toBe(true);
    expect(
      isReversibleTransaction(row({ category: "Sales", ref_id: "sale-1" }), {
        canReverseRole: true,
        manualIncomeIds: null,
        reversedIds: EMPTY,
      }),
    ).toBe(false);
    expect(
      isReversibleTransaction(row({ category: "Reversal", ref_id: "tx-manual-1" }), {
        canReverseRole: true,
        manualIncomeIds: null,
        reversedIds: EMPTY,
      }),
    ).toBe(false);
  });
});
