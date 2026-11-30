import { describe, expect, it } from "vitest";
import { canAccessMenu, isHqUser, menuKeyForPath, navPathForLocation } from "@/lib/erp";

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

  it("limits default menus by role and honors explicit admin grants", () => {
    const user = {
      roles: ["sales"],
      isHq: false,
      canWriteHq: false,
      menuGrants: [] as string[],
    };
    expect(canAccessMenu("pos", user)).toBe(true);
    expect(canAccessMenu("accounts", user)).toBe(false);
    expect(canAccessMenu("accounts", { ...user, menuGrants: ["accounts"] })).toBe(true);
    expect(canAccessMenu("settings", { ...user, menuGrants: ["settings"] })).toBe(false);
    expect(canAccessMenu("settings", { ...user, canWriteHq: true })).toBe(true);
  });

  it("maps detail pages to the menu that owns them", () => {
    expect(menuKeyForPath("/receipt/sale-1")).toBe("sales");
    expect(menuKeyForPath("/purchase-print/purchase-1")).toBe("purchases");
    expect(menuKeyForPath("/customers_/customer-1")).toBe("customers");
    expect(menuKeyForPath("/kisti-receipt/installment-1")).toBe("installments");
  });

  it("keeps the parent navigation item active on printable detail pages", () => {
    expect(navPathForLocation("/receipt/sale-1")).toBe("/sales");
    expect(navPathForLocation("/purchase-print/purchase-1")).toBe("/purchases");
    expect(navPathForLocation("/kisti-receipt/installment-1")).toBe("/installments");
    expect(navPathForLocation("/service")).toBe("/service");
  });
});
