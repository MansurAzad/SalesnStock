// Full-CRUD audit fix: every t("...") key the CRUD dialogs and
// full-crud-phase*.ts helpers use must have a Bangla dictionary entry.
// t() falls back to the English key when one is missing, so a missing
// entry is silent in Bangla mode — "Subtotal" shipped that way in
// Phase 7 (FullCrudDialogs.tsx used it three times with no dict entry).
// This test pins the full key set in bn mode: each key must translate
// to something other than itself.
import { describe, expect, it, beforeEach } from "vitest";
import { render } from "@testing-library/react";
import { LangProvider, useT } from "@/lib/i18n";

// Every t("...") key used by src/components/FullCrudDialogs.tsx and
// src/lib/full-crud-phase1..6.ts (audit 2026-12-11). Keep in sync when
// a dialog gains a new string.
const CRUD_KEYS = [
  "Active",
  "Amount",
  "Cash sale updated",
  "Category",
  "Check phone",
  "Checking…",
  "Connect to the internet to edit or delete entries",
  "Deposit date",
  "Deposit updated",
  "Discount",
  "Edit approved expense",
  "Edit cash sale",
  "Edit deposit",
  "Edit income entry",
  "Edit kisti payment",
  "Edit purchase",
  "Edit supplier payment",
  "Expense date",
  "Expense updated",
  "Income category",
  "Income entry updated",
  "Keep current method",
  "Kisti amount",
  "Kisti payment updated",
  "Method",
  "New IMEI",
  "New line price",
  "No phone with this IMEI in this branch",
  "Note",
  "Only Super Admin can edit or delete entries",
  "Paid",
  "Paid after this edit",
  "Paid amount",
  "Partner receivable",
  "Payment date",
  "Plan status after this edit",
  "Purchase date",
  "Purchase updated",
  "Reason",
  "Reason is required",
  "Sale date",
  "Sale item swapped",
  "Save changes",
  "Scan IMEI",
  "Subtotal",
  "Supplier",
  "Supplier payment updated",
  "Swap sale item",
  "That phone is not in stock",
  "The replacement phone is the same as the current one",
  "Total",
  "Total paid on this purchase is currently",
  "after this edit at most",
  "currently paid",
] as const;

function Probe({ onT }: { onT: (t: (s: string) => string) => void }) {
  const { t } = useT();
  onT(t);
  return null;
}

describe("full-CRUD i18n keys", () => {
  beforeEach(() => {
    window.localStorage.setItem("lang", "bn");
  });

  it("every CRUD dialog key has a Bangla translation", () => {
    let captured: ((s: string) => string) | null = null;
    render(
      <LangProvider>
        <Probe
          onT={(t) => {
            captured = t;
          }}
        />
      </LangProvider>,
    );
    expect(captured).not.toBeNull();
    const t = captured as unknown as (s: string) => string;
    const untranslated = CRUD_KEYS.filter((k) => t(k) === k);
    expect(untranslated).toEqual([]);
  });

  it("Subtotal translates to সাবটোটাল", () => {
    let captured: ((s: string) => string) | null = null;
    render(
      <LangProvider>
        <Probe
          onT={(t) => {
            captured = t;
          }}
        />
      </LangProvider>,
    );
    const t = captured as unknown as (s: string) => string;
    expect(t("Subtotal")).toBe("সাবটোটাল");
  });
});
