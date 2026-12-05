import { describe, expect, it } from "vitest";
import { isPaidDeleteRefusal, paidAmountFromRefusal } from "@/lib/force-delete";

describe("M-4 paid-delete refusal helpers", () => {
  it("recognises the 0053 paid refusal for a sale", () => {
    const msg =
      "Cannot delete sale INV-261205-abc123 with ৳154900 already paid — confirm force delete to remove the paid money";
    expect(isPaidDeleteRefusal(msg)).toBe(true);
    expect(paidAmountFromRefusal(msg)).toBe(154900);
  });

  it("recognises the 0053 paid refusal for a purchase", () => {
    const msg =
      "Cannot delete purchase SUP-99 with ৳414000 already paid to the supplier — confirm force delete to remove the paid money";
    expect(isPaidDeleteRefusal(msg)).toBe(true);
    expect(paidAmountFromRefusal(msg)).toBe(414000);
  });

  it("parses a decimal paid amount", () => {
    expect(
      paidAmountFromRefusal("Cannot delete sale INV-1 with ৳12999.50 already paid — confirm"),
    ).toBe(12999.5);
  });

  it("does not match other delete refusals", () => {
    expect(isPaidDeleteRefusal("Sale has a service case — resolve the service case first")).toBe(
      false,
    );
    expect(isPaidDeleteRefusal("Reason is required")).toBe(false);
    expect(
      isPaidDeleteRefusal(
        "Cannot delete: cash entries for 2026-12-05 are already recorded in the day book — re-count / re-enter that day first, then delete",
      ),
    ).toBe(false);
    expect(paidAmountFromRefusal("Reason is required")).toBeNull();
  });

  it("returns null when no amount is present", () => {
    expect(paidAmountFromRefusal("already paid")).toBeNull();
  });
});
