import { QueryClient } from "@tanstack/react-query";
import { createRouter, rootRouteId } from "@tanstack/react-router";
import { describe, expect, it } from "vitest";

import { routeTree } from "@/routeTree.gen";
import { BOSS_ROLES, canAccessBoss, canAccessMenu, menuKeyForPath } from "@/lib/erp";

const user = (roles: string[], canWriteHq: boolean) => ({
  roles,
  canWriteHq,
  menuGrants: [] as string[],
});

describe("boss dashboard role gate", () => {
  it("BOSS_ROLES is exactly the six boss roles", () => {
    expect([...BOSS_ROLES].sort()).toEqual(
      ["accountant", "auditor", "dealer_admin", "dealer_manager", "owner", "super_admin"].sort(),
    );
  });

  it("allows exactly super_admin, dealer_admin, dealer_manager, auditor, accountant, owner", () => {
    for (const role of [
      "super_admin",
      "dealer_admin",
      "dealer_manager",
      "auditor",
      "accountant",
      "owner",
    ]) {
      expect(canAccessBoss([role])).toBe(true);
    }
  });

  it("denies branch_manager, sales, no role and unknown roles", () => {
    expect(canAccessBoss(["branch_manager"])).toBe(false);
    expect(canAccessBoss(["sales"])).toBe(false);
    expect(canAccessBoss(["sr"])).toBe(false);
    expect(canAccessBoss([])).toBe(false);
    expect(canAccessBoss(["dealer_house_admin"])).toBe(false);
  });

  it("canAccessMenu('boss') allows the six roles and no others", () => {
    // HQ writers get it through canWriteHq; auditor/accountant/owner through the role list.
    expect(canAccessMenu("boss", user(["super_admin"], true))).toBe(true);
    expect(canAccessMenu("boss", user(["dealer_admin"], true))).toBe(true);
    expect(canAccessMenu("boss", user(["dealer_manager"], false))).toBe(true);
    expect(canAccessMenu("boss", user(["auditor"], false))).toBe(true);
    expect(canAccessMenu("boss", user(["accountant"], false))).toBe(true);
    expect(canAccessMenu("boss", user(["owner"], false))).toBe(true);
    expect(canAccessMenu("boss", user(["branch_manager"], false))).toBe(false);
    expect(canAccessMenu("boss", user(["sales"], false))).toBe(false);
    expect(canAccessMenu("boss", user([], false))).toBe(false);
    // A user with several roles qualifies through any one boss role…
    expect(canAccessMenu("boss", user(["sales", "auditor"], false))).toBe(true);
    // …but extra_menus grants never open the boss dashboard.
    expect(
      canAccessMenu("boss", { roles: ["branch_manager"], canWriteHq: false, menuGrants: ["boss"] }),
    ).toBe(false);
  });

  it("maps /boss to the boss menu key", () => {
    expect(menuKeyForPath("/boss")).toBe("boss");
    expect(menuKeyForPath("/boss/anything")).toBe("boss");
  });

  it("routes /boss to the authenticated boss page", () => {
    const router = createRouter({ routeTree, context: { queryClient: new QueryClient() } });
    const matches = router.matchRoutes("/boss");
    expect(matches.at(-1)?.routeId).toBe("/_authenticated/boss");
    expect(matches.at(-1)?.routeId).not.toBe(rootRouteId);
  });
});
