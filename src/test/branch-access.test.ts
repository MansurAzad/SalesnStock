import { describe, expect, it } from "vitest";
import { isHqUser } from "@/lib/erp";

describe("branch-scoped HQ access", () => {
  it("keeps branch-assigned accountants and auditors scoped to their branch", () => {
    expect(isHqUser(["accountant"], "branch-a")).toBe(false);
    expect(isHqUser(["auditor"], "branch-a")).toBe(false);
  });

  it("keeps branchless HQ finance roles and admins cross-branch", () => {
    expect(isHqUser(["accountant"], null)).toBe(true);
    expect(isHqUser(["auditor"], null)).toBe(true);
    expect(isHqUser(["dealer_admin"], "branch-a")).toBe(true);
  });
});
