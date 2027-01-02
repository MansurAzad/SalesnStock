import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const mig = read("drizzle/migrations/0132_hq_deposit_entry_date.sql");
const dailyCash = read("src/components/DailyCash.tsx");
const journal = JSON.parse(read("drizzle/migrations/meta/_journal.json")) as {
  entries: { idx: number; tag: string }[];
};

describe("HQ deposit entry date + export (0132, owner-approved scoped exception)", () => {
  it("journal has idx 132 in order", () => {
    expect(
      journal.entries.some((e) => e.idx === 132 && e.tag === "0132_hq_deposit_entry_date"),
    ).toBe(true);
    expect(journal.entries.map((e) => e.idx)).toEqual(journal.entries.map((_, i) => i));
  });

  it("dated deposit is atomic: record + apply_entry_date in one function", () => {
    expect(mig).toContain("record_hq_deposit_dated");
    expect(mig).toContain("public.record_hq_deposit(_branch, _amount, _method, _note)");
    expect(mig).toContain("apply_entry_date('transaction', v_tx, _date, _reason)");
    expect(mig).toContain("Entry date cannot be in the future");
    // Existing deposit function and counted cash are never redefined/touched.
    expect(mig).not.toContain("CREATE OR REPLACE FUNCTION public.record_hq_deposit(");
    expect(mig).not.toMatch(/SET counted_cash/);
    expect(mig).toContain("FROM PUBLIC, anon");
    expect(mig).toContain("TO authenticated");
  });

  it("DailyCash deposit form has flexible entry date, default today", () => {
    expect(dailyCash).toContain("EntryDateField");
    expect(dailyCash).toContain('id="dc-dep-date"');
    expect(dailyCash).toContain("useState(() => localToday())");
    expect(dailyCash).toContain("record_hq_deposit_dated");
    expect(dailyCash).toContain("isFutureEntryDate(depDate)");
    expect(dailyCash).toContain("depReason");
  });

  it("HQ deposit list exports Excel + PDF with totals, branch and day", () => {
    expect(dailyCash).toContain("ExportButtons");
    expect(dailyCash).toContain('title={`${t("HQ deposits")} ${day}`}');
    expect(dailyCash).toContain("rows={deposits}");
    expect(dailyCash).toContain("branch={branchName}");
    expect(dailyCash).toContain("total: true");
  });

  it("Accounts page itself is byte-identical (sha proof)", () => {
    const sha = createHash("sha256")
      .update(read("src/routes/_authenticated/accounts.tsx"))
      .digest("hex");
    expect(sha.startsWith("ba7e95d4")).toBe(true);
  });
});
