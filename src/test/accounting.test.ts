import { describe, expect, it } from "vitest";
import { filterLedgerRows, summarizeLedger, summarizeLedgerCategories } from "@/lib/accounting";

const entries = [
  { kind: "income", method: "cash", amount: 100 },
  { kind: "income", method: "bank", amount: "250" },
  { kind: "expense", method: "bank", amount: 40 },
  { kind: "expense", method: null, amount: 10 },
];

describe("account ledger drill-down", () => {
  it("filters by direction and payment method, treating legacy null methods as cash", () => {
    expect(filterLedgerRows(entries, "income", "bank")).toEqual([entries[1]]);
    expect(filterLedgerRows(entries, "expense", "cash")).toEqual([entries[3]]);
    expect(filterLedgerRows(entries, "all", "all")).toEqual(entries);
  });

  it("keeps net movement separate from cash-only totals", () => {
    const summary = summarizeLedger(entries);

    expect(summary.income).toBe(350);
    expect(summary.expense).toBe(50);
    expect(summary.netMovement).toBe(300);
    expect(summary.byMethod.find((method) => method.method === "cash")).toMatchObject({
      in: 100,
      out: 10,
      net: 90,
    });
    expect(summary.byMethod.find((method) => method.method === "bank")).toMatchObject({
      in: 250,
      out: 40,
      net: 210,
    });
  });

  it("summarizes ledger entries by accounting category", () => {
    const categoryEntries = [
      { kind: "income", method: "cash", amount: 100, category: "Sales" },
      { kind: "expense", method: "bank", amount: 40, category: "Purchase payment" },
      { kind: "income", method: "bank", amount: 50, category: "Sales" },
    ];

    const categories = summarizeLedgerCategories(categoryEntries);
    expect(categories.find((row) => row.category === "Sales")).toMatchObject({
      in: 150,
      out: 0,
      net: 150,
    });
  });
});
