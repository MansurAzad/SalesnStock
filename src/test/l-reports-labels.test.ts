import { describe, expect, it } from "vitest";
import {
  canAddManualIncome,
  canWriteDailyCash,
  isFreeTextManualIncome,
  manualIncomeSource,
} from "@/routes/_authenticated/accounts";
import {
  CUSTOMER_DUES_LIMIT,
  STOCK_LEDGER_LIMIT,
  isReversedPeriod,
  rowsTruncated,
  saleKind,
  summarizeExpenses,
  summarizeTransfers,
} from "@/routes/_authenticated/reports";
import { NET_MOVEMENT_LABEL } from "@/routes/_authenticated/dashboard";

// L-round (reports/accounts/dashboard client): the pure helpers behind
// L-3, L-11, L-12, L-13, L-14, L-15 and L-20.

describe("rowsTruncated (L-11)", () => {
  it("warns when any row carries truncated=true (new server flag)", () => {
    expect(rowsTruncated([{ truncated: true }], STOCK_LEDGER_LIMIT)).toBe(true);
    expect(rowsTruncated([{ truncated: false }, { truncated: true }], CUSTOMER_DUES_LIMIT)).toBe(
      true,
    );
  });

  it("falls back to warning when a page fills exactly to the LIMIT (older DB, no flag)", () => {
    const fullPage = Array.from({ length: STOCK_LEDGER_LIMIT }, () => ({}));
    expect(rowsTruncated(fullPage, STOCK_LEDGER_LIMIT)).toBe(true);
    const duesPage = Array.from({ length: CUSTOMER_DUES_LIMIT }, () => ({}));
    expect(rowsTruncated(duesPage, CUSTOMER_DUES_LIMIT)).toBe(true);
  });

  it("stays quiet below the LIMIT with no flag", () => {
    const page = Array.from({ length: STOCK_LEDGER_LIMIT - 1 }, () => ({}));
    expect(rowsTruncated(page, STOCK_LEDGER_LIMIT)).toBe(false);
    expect(rowsTruncated([], STOCK_LEDGER_LIMIT)).toBe(false);
    expect(rowsTruncated([{ truncated: false }], CUSTOMER_DUES_LIMIT)).toBe(false);
  });
});

describe("isReversedPeriod (L-12)", () => {
  it("flags from after to", () => {
    expect(isReversedPeriod("2026-12-05", "2026-12-01")).toBe(true);
  });

  it("accepts equal and open-ended ranges", () => {
    expect(isReversedPeriod("2026-12-01", "2026-12-01")).toBe(false);
    expect(isReversedPeriod("2026-12-01", "2026-12-05")).toBe(false);
    expect(isReversedPeriod("", "2026-12-05")).toBe(false);
    expect(isReversedPeriod("2026-12-01", "")).toBe(false);
  });
});

describe("summarizeExpenses (L-13)", () => {
  it("splits entries by status and shows the pending amount, not just the count", () => {
    expect(
      summarizeExpenses([
        { status: "approved", amount: 100 },
        { status: "approved", amount: "50" },
        { status: "pending", amount: 75 },
        { status: "rejected", amount: 25 },
        { status: "draft", amount: 999 },
      ]),
    ).toEqual({
      approvedCount: 2,
      pendingCount: 1,
      rejectedCount: 1,
      approvedAmount: 150,
      pendingAmount: 75,
      rejectedAmount: 25,
    });
  });

  it("is all zeros for no expenses", () => {
    expect(summarizeExpenses([])).toEqual({
      approvedCount: 0,
      pendingCount: 0,
      rejectedCount: 0,
      approvedAmount: 0,
      pendingAmount: 0,
      rejectedAmount: 0,
    });
  });
});

describe("saleKind (L-14a)", () => {
  const cases = new Set(["sale-partner-1"]);

  it("treats a case-linked installment sale as partner-financed, not kisti", () => {
    expect(saleKind({ id: "sale-partner-1", sale_type: "installment" }, cases)).toBe("partner");
  });

  it("treats an installment sale with no case as kisti", () => {
    expect(saleKind({ id: "sale-kisti-1", sale_type: "installment" }, cases)).toBe("kisti");
  });

  it("treats a cash sale as cash, and the case link wins over the type", () => {
    expect(saleKind({ id: "sale-cash-1", sale_type: "cash" }, cases)).toBe("cash");
    expect(saleKind({ id: "sale-partner-1", sale_type: "cash" }, cases)).toBe("partner");
  });
});

describe("summarizeTransfers (L-14c)", () => {
  it("excludes cancelled transfers from Transfers and Units moved, into their own bucket", () => {
    expect(
      summarizeTransfers([
        { status: "in_transit", units: 3 },
        { status: "received", units: 2 },
        { status: "cancelled", units: 5 },
      ]),
    ).toEqual({
      transfers: 2,
      unitsMoved: 5,
      inTransit: 1,
      received: 1,
      cancelled: 1,
    });
  });

  it("counts zero active transfers when everything is cancelled", () => {
    expect(
      summarizeTransfers([
        { status: "cancelled", units: 1 },
        { status: "cancelled", units: 2 },
      ]),
    ).toEqual({
      transfers: 0,
      unitsMoved: 0,
      inTransit: 0,
      received: 0,
      cancelled: 2,
    });
  });
});

describe("manual income drill-down (L-3)", () => {
  it("treats a free-text income category as manual income with no separate source", () => {
    const tx = {
      id: "tx-legacy-1",
      branch_id: "b1",
      kind: "income",
      category: "Other income",
      amount: 5000,
      note: "old entry",
      ref_id: "some-legacy-ref",
      method: "cash",
      created_by: null,
      created_at: "2026-11-01T00:00:00Z",
    };
    expect(isFreeTextManualIncome(tx)).toBe(true);
    const source = manualIncomeSource(tx);
    expect(source.title).toBe("Manual income entry");
    expect(source.fields).toContainEqual(["Category", "Other income"]);
    expect(source.fields).toContainEqual(["Amount", "৳5,000"]);
    expect(
      source.fields.some(([label, value]) => label === "Source" && value.includes("itself")),
    ).toBe(true);
  });

  it("does not treat system categories or expenses as free-text manual income", () => {
    expect(isFreeTextManualIncome({ kind: "income", category: "Sales" })).toBe(false);
    expect(isFreeTextManualIncome({ kind: "income", category: "Shop rent" })).toBe(false);
    expect(
      isFreeTextManualIncome({ kind: "income", category: "finance_settlement_reversal" }),
    ).toBe(false);
    expect(isFreeTextManualIncome({ kind: "expense", category: "Custom thing" })).toBe(false);
  });
});

describe("manual income and day-book gates (L-20)", () => {
  const manager = { canWriteHq: false, branch_id: "b1", roles: ["branch_manager"] };
  const accountant = { canWriteHq: false, branch_id: "b1", roles: ["accountant"] };
  const sales = { canWriteHq: false, branch_id: "b1", roles: ["sales"] };
  const hq = { canWriteHq: true, branch_id: null, roles: ["admin"] };

  it("lets a branch manager add manual income on their own branch (server 0022 allows it)", () => {
    expect(canAddManualIncome(manager, "b1")).toBe(true);
    expect(canAddManualIncome(accountant, "b1")).toBe(true);
  });

  it("lets the day book be written by the same people (server 0024/0029 allow it)", () => {
    expect(canWriteDailyCash(manager, "b1")).toBe(true);
    expect(canWriteDailyCash(accountant, "b1")).toBe(true);
  });

  it("refuses sales staff, other branches, 'all branches', and no user", () => {
    for (const gate of [canAddManualIncome, canWriteDailyCash]) {
      expect(gate(sales, "b1")).toBe(false);
      expect(gate(manager, "b2")).toBe(false);
      expect(gate(manager, "all")).toBe(false);
      expect(gate(hq, "all")).toBe(false);
      expect(gate(null, "b1")).toBe(false);
      expect(gate(manager, "")).toBe(false);
    }
  });

  it("lets HQ write on a single branch", () => {
    expect(canAddManualIncome(hq, "b1")).toBe(true);
    expect(canWriteDailyCash(hq, "b1")).toBe(true);
  });
});

describe("net movement label (L-15)", () => {
  it("never presents the figure as a balance", () => {
    expect(NET_MOVEMENT_LABEL).toContain("(not a balance)");
    expect(NET_MOVEMENT_LABEL).not.toContain("All-time");
  });
});
