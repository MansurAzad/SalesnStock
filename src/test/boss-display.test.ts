import { describe, expect, it } from "vitest";
import { taka } from "@/lib/erp";
import { countLabel } from "@/components/boss/deck-shared";

describe("boss display formatting", () => {
  it("taka puts the minus sign before the currency sign", () => {
    expect(taka(-31832.77)).toBe("-৳31,832.77");
    expect(taka("-5")).toBe("-৳5");
    expect(taka(0)).toBe("৳0");
    expect(taka(129997)).toBe("৳1,29,997");
    expect(taka(null)).toBe("৳0");
    expect(taka(undefined)).toBe("৳0");
  });

  it("countLabel uses the singular for exactly one", () => {
    expect(countLabel(1, "phone", "phones")).toBe("1 phone");
    expect(countLabel(0, "phone", "phones")).toBe("0 phones");
    expect(countLabel(2, "phone", "phones")).toBe("2 phones");
    expect(countLabel(1, "invoice", "invoices")).toBe("1 invoice");
    expect(countLabel(3, "purchase", "purchases")).toBe("3 purchases");
  });
});
