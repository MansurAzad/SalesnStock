import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatEntryDate, isFutureEntryDate, parseFlexibleDate } from "@/lib/entry-date";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const mig = read("drizzle/migrations/0131_backdated_entry_dates.sql");
const journal = JSON.parse(read("drizzle/migrations/meta/_journal.json")) as {
  entries: { idx: number; tag: string }[];
};

describe("flexible entry date parsing (Troyee-style)", () => {
  const today = "2027-01-02";
  it("day only -> current month/year", () => {
    expect(parseFlexibleDate("1", today)).toBe("2027-01-01");
    expect(parseFlexibleDate("31", "2027-01-31")).toBe("2027-01-31");
  });
  it("day/month -> current year", () => {
    expect(parseFlexibleDate("5/1", today)).toBe("2027-01-05");
    expect(parseFlexibleDate("31-12", today)).toBe("2027-12-31");
  });
  it("6 digits DDMMYY and 8 digits DDMMYYYY", () => {
    expect(parseFlexibleDate("311226", today)).toBe("2026-12-31");
    expect(parseFlexibleDate("31122026", today)).toBe("2026-12-31");
  });
  it("DD/MM/YYYY, DD/MM/YY and ISO", () => {
    expect(parseFlexibleDate("31/12/2026", today)).toBe("2026-12-31");
    expect(parseFlexibleDate("31/12/26", today)).toBe("2026-12-31");
    expect(parseFlexibleDate("2026-12-31", today)).toBe("2026-12-31");
  });
  it("invalid calendar dates are null", () => {
    expect(parseFlexibleDate("31/02/2026", today)).toBeNull();
    expect(parseFlexibleDate("32/01/2026", today)).toBeNull();
    expect(parseFlexibleDate("", today)).toBeNull();
    expect(parseFlexibleDate("abc", today)).toBeNull();
  });
  it("future detection and display format", () => {
    expect(isFutureEntryDate("2027-01-03", today)).toBe(true);
    expect(isFutureEntryDate("2027-01-02", today)).toBe(false);
    expect(isFutureEntryDate("2026-12-31", today)).toBe(false);
    expect(formatEntryDate("2026-12-31")).toBe("31/12/2026");
  });
});

describe("migration 0131 safeguards", () => {
  it("journal has idx 131", () => {
    expect(journal.entries.some((e) => e.idx === 131)).toBe(true);
  });
  it("blocks future, protects counted cash, never touches counted_cash", () => {
    expect(mig).toContain("Entry date cannot be in the future");
    expect(mig).toContain("v_counted IS NOT NULL");
    expect(mig).toContain("only Super Admin can backdate cash into that day");
    expect(mig).toContain("A reason is required to backdate cash into a counted day");
    expect(mig).not.toMatch(/SET counted_cash/);
  });
  it("permission scope is existing scope, SR own collection", () => {
    expect(mig).toContain("can_operate_branch");
    expect(mig).toContain("sr_user_id = v_uid");
    expect(mig).toContain("can_write_hq");
    expect(mig).toContain("REVOKE ALL ON FUNCTION public.apply_entry_date");
    expect(mig).toContain("FROM PUBLIC, anon");
  });
  it("audit log records entered_at + chosen date + who", () => {
    expect(mig).toContain("'backdated_entry'");
    expect(mig).toContain("'entered_at', now()");
    expect(mig).toContain("'entry_date', _date");
  });
  it("shifts every entity family", () => {
    for (const e of [
      "sale",
      "purchase",
      "customer_collection",
      "retailer_collection",
      "supplier_entry",
      "purchase_payment",
      "expense",
      "finance_settlement",
      "commission_payout",
      "transfer",
      "transaction",
      "stock_adjustment",
    ]) {
      expect(mig).toContain(`_entity = '${e}'`);
    }
  });
});

describe("entry forms wired with EntryDateField / applyEntryDate", () => {
  const cases: [string, string][] = [
    ["src/routes/_authenticated/pos.tsx", '"sale"'],
    ["src/routes/_authenticated/purchases.tsx", '"purchase"'],
    ["src/routes/_authenticated/purchases.tsx", '"purchase_payment"'],
    ["src/components/PurchaseOrders.tsx", '"purchase"'],
    ["src/components/ButtonPhoneSaleCards.tsx", '"sale"'],
    ["src/components/ButtonPhoneSaleCards.tsx", '"purchase"'],
    ["src/components/RetailerCreditSection.tsx", '"sale"'],
    ["src/components/RetailerCreditSection.tsx", '"retailer_collection"'],
    ["src/components/SupplierAccountsSection.tsx", '"supplier_entry"'],
    ["src/routes/_authenticated/customer-due.tsx", '"customer_collection"'],
    ["src/routes/_authenticated/finance.tsx", '"finance_settlement"'],
    ["src/routes/_authenticated/transfers.tsx", '"transfer"'],
    ["src/routes/_authenticated/sr-consignment.tsx", '"commission_payout"'],
    ["src/routes/_authenticated/inventory.tsx", '"stock_adjustment"'],
  ];
  it.each(cases)("%s applies %s", (file, entity) => {
    const src = read(file);
    expect(src).toContain("applyEntryDate");
    expect(src).toContain(entity);
  });
  it("Accounts page untouched (SHA proof)", () => {
    const sha = createHash("sha256")
      .update(read("src/routes/_authenticated/accounts.tsx"))
      .digest("hex");
    expect(sha.startsWith("ba7e95d4")).toBe(true);
  });
});
