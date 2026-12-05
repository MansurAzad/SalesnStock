import { describe, expect, it } from "vitest";
import { canDeleteBranchRecord } from "@/lib/erp";

// Who may permanently delete a branch record (product, sale, purchase,
// inventory item): HQ writers, or a branch manager for records of their
// own branch only. See src/lib/erp.ts canDeleteBranchRecord and the
// delete-cascade RPCs in migration 0045.

const hq = { canWriteHq: true, roles: ["super_admin"], branch_id: "house" };
const hqNoBranch = { canWriteHq: true, roles: ["dealer_admin"], branch_id: null };
const vivoMgr = { canWriteHq: false, roles: ["branch_manager"], branch_id: "vivo" };
const vivoMgrMultiRole = {
  canWriteHq: false,
  roles: ["sales", "branch_manager"],
  branch_id: "vivo",
};
const vivoMgrNoBranch = { canWriteHq: false, roles: ["branch_manager"], branch_id: null };
const vivoSales = { canWriteHq: false, roles: ["sales"], branch_id: "vivo" };
const vivoAccountant = { canWriteHq: false, roles: ["accountant"], branch_id: "vivo" };
const vivoAuditor = { canWriteHq: false, roles: ["auditor"], branch_id: "vivo" };
const superAdminNoHqFlag = { canWriteHq: false, roles: ["super_admin"], branch_id: "vivo" };

describe("canDeleteBranchRecord", () => {
  it("HQ user can delete any branch record", () => {
    expect(canDeleteBranchRecord(hq, "vivo")).toBe(true);
    expect(canDeleteBranchRecord(hq, "house")).toBe(true);
    expect(canDeleteBranchRecord(hq, "oppo")).toBe(true);
  });

  it("HQ user can delete a record with a null branch", () => {
    expect(canDeleteBranchRecord(hq, null)).toBe(true);
    expect(canDeleteBranchRecord(hqNoBranch, null)).toBe(true);
  });

  it("HQ user can delete with an undefined branch id", () => {
    expect(canDeleteBranchRecord(hq, undefined)).toBe(true);
  });

  it("branch_manager can delete a record of their own branch", () => {
    expect(canDeleteBranchRecord(vivoMgr, "vivo")).toBe(true);
  });

  it("branch_manager with extra roles can still delete their own branch", () => {
    expect(canDeleteBranchRecord(vivoMgrMultiRole, "vivo")).toBe(true);
  });

  it("branch_manager cannot delete another branch's record", () => {
    expect(canDeleteBranchRecord(vivoMgr, "oppo")).toBe(false);
    expect(canDeleteBranchRecord(vivoMgr, "house")).toBe(false);
  });

  it("branch_manager cannot delete a record with a null branch", () => {
    expect(canDeleteBranchRecord(vivoMgr, null)).toBe(false);
  });

  it("branch_manager cannot delete a record with an undefined branch id", () => {
    expect(canDeleteBranchRecord(vivoMgr, undefined)).toBe(false);
  });

  it("branch_manager with no branch cannot delete anything", () => {
    expect(canDeleteBranchRecord(vivoMgrNoBranch, "vivo")).toBe(false);
    expect(canDeleteBranchRecord(vivoMgrNoBranch, null)).toBe(false);
  });

  it("sales staff cannot delete even their own branch's record", () => {
    expect(canDeleteBranchRecord(vivoSales, "vivo")).toBe(false);
  });

  it("accountant cannot delete even their own branch's record", () => {
    expect(canDeleteBranchRecord(vivoAccountant, "vivo")).toBe(false);
  });

  it("auditor cannot delete even their own branch's record", () => {
    expect(canDeleteBranchRecord(vivoAuditor, "vivo")).toBe(false);
  });

  it("a super_admin role without the HQ-write flag cannot delete", () => {
    expect(canDeleteBranchRecord(superAdminNoHqFlag, "vivo")).toBe(false);
  });

  it("null me cannot delete", () => {
    expect(canDeleteBranchRecord(null, "vivo")).toBe(false);
    expect(canDeleteBranchRecord(null, null)).toBe(false);
  });

  it("undefined me cannot delete", () => {
    expect(canDeleteBranchRecord(undefined, "vivo")).toBe(false);
    expect(canDeleteBranchRecord(undefined, undefined)).toBe(false);
  });
});
