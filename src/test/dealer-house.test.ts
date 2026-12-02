import { describe, expect, it } from "vitest";
import { isDealerHouseManager } from "@/lib/erp";

const branches = [
  { id: "house", is_dealer_house: true },
  { id: "vivo", is_dealer_house: false },
  { id: "oppo", is_dealer_house: false },
];

describe("isDealerHouseManager", () => {
  it("is true for a branch_manager on the dealer house", () => {
    expect(isDealerHouseManager(["branch_manager"], "house", branches)).toBe(true);
  });

  it("is false for a branch_manager on a showroom branch", () => {
    expect(isDealerHouseManager(["branch_manager"], "vivo", branches)).toBe(false);
  });

  it("is false for sales staff on the dealer house", () => {
    expect(isDealerHouseManager(["sales"], "house", branches)).toBe(false);
  });

  it("is false for an accountant on the dealer house", () => {
    expect(isDealerHouseManager(["accountant"], "house", branches)).toBe(false);
  });

  it("is false when the user has no branch", () => {
    expect(isDealerHouseManager(["branch_manager"], null, branches)).toBe(false);
  });

  it("is false for a super_admin even on the dealer house", () => {
    expect(isDealerHouseManager(["super_admin"], "house", branches)).toBe(false);
  });

  it("is false when the branch list is empty", () => {
    expect(isDealerHouseManager(["branch_manager"], "house", [])).toBe(false);
  });

  it("is false when the branch id is unknown", () => {
    expect(isDealerHouseManager(["branch_manager"], "missing", branches)).toBe(false);
  });
});
