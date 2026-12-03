import { describe, expect, it } from "vitest";
import { defaultPickerBranch, isDealerHouseManager } from "@/lib/erp";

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

describe("defaultPickerBranch", () => {
  const allBranches = [{ id: "house" }, { id: "vivo" }, { id: "oppo" }];

  it("HQ with defaultOwnBranch lands on their own branch", () => {
    expect(
      defaultPickerBranch({
        isHq: true,
        ownBranchId: "house",
        branches: allBranches,
        allowAll: true,
        defaultOwnBranch: true,
      }),
    ).toBe("house");
  });

  it("HQ with defaultOwnBranch and no own branch lands on the first branch", () => {
    expect(
      defaultPickerBranch({
        isHq: true,
        ownBranchId: null,
        branches: allBranches,
        allowAll: true,
        defaultOwnBranch: true,
      }),
    ).toBe("house");
  });

  it("HQ with defaultOwnBranch and no branches lands on empty", () => {
    expect(
      defaultPickerBranch({
        isHq: true,
        ownBranchId: null,
        branches: [],
        allowAll: true,
        defaultOwnBranch: true,
      }),
    ).toBe("");
  });

  it("HQ without defaultOwnBranch still lands on all when allowed", () => {
    expect(
      defaultPickerBranch({
        isHq: true,
        ownBranchId: "house",
        branches: allBranches,
        allowAll: true,
        defaultOwnBranch: false,
      }),
    ).toBe("all");
  });

  it("HQ without allowAll lands on the first branch", () => {
    expect(
      defaultPickerBranch({
        isHq: true,
        ownBranchId: "house",
        branches: allBranches,
        allowAll: false,
        defaultOwnBranch: false,
      }),
    ).toBe("house");
  });

  it("non-HQ always lands on their own branch", () => {
    expect(
      defaultPickerBranch({
        isHq: false,
        ownBranchId: "vivo",
        branches: allBranches,
        allowAll: true,
        defaultOwnBranch: false,
      }),
    ).toBe("vivo");
    expect(
      defaultPickerBranch({
        isHq: false,
        ownBranchId: null,
        branches: allBranches,
        allowAll: true,
        defaultOwnBranch: false,
      }),
    ).toBe("");
  });
});
