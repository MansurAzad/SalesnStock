import { describe, expect, it } from "vitest";

import {
  BOSS_ROLES,
  HQ_WRITE,
  ROLE_MENU_DEFAULTS,
  canAccessBoss,
  canAccessMenu,
  isHqUser,
  roleLabel,
} from "@/lib/erp";

const user = (roles: string[], canWriteHq: boolean, menuGrants: string[] = []) => ({
  roles,
  canWriteHq,
  menuGrants,
});

describe("owner role — read-only boss account (migrations 0059/0060)", () => {
  it("roleLabel names the owner", () => {
    expect(roleLabel["owner"]).toBe("Owner");
  });

  it("the owner is a boss role and can open the boss dashboard", () => {
    expect(BOSS_ROLES).toContain("owner");
    expect(canAccessBoss(["owner"])).toBe(true);
    expect(canAccessMenu("boss", user(["owner"], false))).toBe(true);
  });

  it("the owner's only menu default is the boss dashboard — no clutter", () => {
    expect(ROLE_MENU_DEFAULTS["owner"]).toEqual(["boss"]);
  });

  it("the owner gets settings (for the nightly card) and nothing else", () => {
    const owner = user(["owner"], false);
    expect(canAccessMenu("settings", owner)).toBe(true);
    for (const menu of [
      "dashboard",
      "pos",
      "inventory",
      "purchases",
      "transfers",
      "sales",
      "customers",
      "installments",
      "accounts",
      "expenses",
      "finance",
      "employees",
      "labels",
      "reports",
      "insights",
      "sync",
      "branches",
      "users",
      "audit",
    ] as const) {
      expect(canAccessMenu(menu, owner)).toBe(false);
    }
  });

  it("no extra_menus grant can open another menu for the owner", () => {
    expect(canAccessMenu("sales", user(["owner"], false, ["sales", "dashboard", "users"]))).toBe(
      false,
    );
    expect(canAccessMenu("users", user(["owner"], false, ["users"]))).toBe(false);
    // The boss menu itself still comes from the role, not the grant.
    expect(canAccessMenu("boss", user(["owner"], false, ["boss"]))).toBe(true);
  });

  it("the owner is in no write-side role list", () => {
    expect(HQ_WRITE).not.toContain("owner");
    // useMe derives canWriteHq from HQ_WRITE, so an owner user has none.
    expect(user(["owner"], false).canWriteHq).toBe(false);
  });

  it("the owner reads every branch (HQ-read, with or without a branch)", () => {
    expect(isHqUser(["owner"], null)).toBe(true);
    expect(isHqUser(["owner"], "branch-1")).toBe(true);
  });

  it("other roles are unchanged by the owner round", () => {
    expect(canAccessBoss(["branch_manager"])).toBe(false);
    expect(canAccessBoss(["sales"])).toBe(false);
    expect(canAccessMenu("boss", user(["branch_manager"], false))).toBe(false);
    expect(canAccessMenu("sales", user(["sales"], false))).toBe(true);
    expect(isHqUser(["accountant"], null)).toBe(true);
    expect(isHqUser(["accountant"], "branch-1")).toBe(false);
    expect(isHqUser(["branch_manager"], "branch-1")).toBe(false);
  });
});
