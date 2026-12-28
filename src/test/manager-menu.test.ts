import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  MANAGER_ESSENTIAL_MESSAGES,
  MANAGER_ESSENTIAL_PATHS,
  TwoFingerTripleTapDetector,
  filterEssentialNav,
  isManagerMenuSimplified,
  isMenuToggleShortcut,
  isTwoFingerTap,
} from "@/lib/manager-menu";
import { canAccessMenu } from "@/lib/erp";
import accountsRaw from "../routes/_authenticated/accounts.tsx?raw";
import routeRaw from "../routes/_authenticated/route.tsx?raw";
import libRaw from "../lib/manager-menu.ts?raw";

describe("manager essential menus", () => {
  it("is exactly the user's list, plus Messages", () => {
    expect([...MANAGER_ESSENTIAL_PATHS]).toEqual([
      "/dashboard",
      "/pos",
      "/inventory",
      "/purchases",
      "/sales",
      "/customers",
      "/customer-due",
      "/accounts",
      "/expenses",
      "/reports",
      "/nightly-reports",
      "/audit",
    ]);
    expect(MANAGER_ESSENTIAL_MESSAGES).toBe(true);
  });

  it("applies to branch and dealer managers only", () => {
    expect(isManagerMenuSimplified(["branch_manager"])).toBe(true);
    expect(isManagerMenuSimplified(["dealer_manager"])).toBe(true);
    expect(isManagerMenuSimplified(["branch_manager", "sales"])).toBe(true);
    // Higher/admin roles and everyone else are unchanged.
    expect(isManagerMenuSimplified(["super_admin"])).toBe(false);
    expect(isManagerMenuSimplified(["dealer_admin"])).toBe(false);
    expect(isManagerMenuSimplified(["owner"])).toBe(false);
    expect(isManagerMenuSimplified(["branch_manager", "super_admin"])).toBe(false);
    expect(isManagerMenuSimplified(["dealer_manager", "dealer_admin"])).toBe(false);
    expect(isManagerMenuSimplified(["sales"])).toBe(false);
    expect(isManagerMenuSimplified(["sr"])).toBe(false);
    expect(isManagerMenuSimplified(["accountant"])).toBe(false);
    expect(isManagerMenuSimplified([])).toBe(false);
  });

  it("narrows a permitted nav without adding anything", () => {
    const permitted = [
      { to: "/dashboard" },
      { to: "/my-shop-report" },
      { to: "/pos" },
      { to: "/inventory" },
      { to: "/service" },
      { to: "/transfers" },
      { to: "/customer-due" },
      { to: "/retailers" },
      { to: "/accounts" },
      { to: "/nightly-reports" },
      { to: "/sync" },
    ];
    expect(filterEssentialNav(permitted).map((n) => n.to)).toEqual([
      "/dashboard",
      "/pos",
      "/inventory",
      "/customer-due",
      "/accounts",
      "/nightly-reports",
    ]);
    // Service history shares the inventory key but is not essential.
    expect(filterEssentialNav([{ to: "/service" }])).toEqual([]);
    expect(filterEssentialNav([])).toEqual([]);
  });

  it("never grants access: audit stays HQ-only for managers", () => {
    const branch = { roles: ["branch_manager"], canWriteHq: false, menuGrants: [] };
    const dealer = { roles: ["dealer_manager"], canWriteHq: false, menuGrants: [] };
    // Essential list contains /audit, but permission still decides.
    expect(canAccessMenu("audit", branch)).toBe(false);
    expect(canAccessMenu("audit", dealer)).toBe(false);
    // Customer Due: branch manager own branch yes, dealer manager no.
    expect(canAccessMenu("customer-due", branch)).toBe(true);
    expect(canAccessMenu("customer-due", dealer)).toBe(false);
    expect(canAccessMenu("nightly-reports", branch)).toBe(true);
    expect(canAccessMenu("nightly-reports", dealer)).toBe(true);
  });
});

describe("two-finger triple tap", () => {
  const start = {
    time: 1000,
    points: [
      { clientX: 100, clientY: 200 },
      { clientX: 160, clientY: 200 },
    ] as [{ clientX: number; clientY: number }, { clientX: number; clientY: number }],
  };

  it("accepts a quick, still two-finger tap", () => {
    expect(
      isTwoFingerTap(start, 1150, [
        { clientX: 102, clientY: 201 },
        { clientX: 158, clientY: 199 },
      ]),
    ).toBe(true);
  });

  it("rejects pinch/scroll movement, slow presses and wrong finger counts", () => {
    // Fingers spread apart = pinch zoom, not a tap.
    expect(
      isTwoFingerTap(start, 1150, [
        { clientX: 40, clientY: 200 },
        { clientX: 220, clientY: 200 },
      ]),
    ).toBe(false);
    // Long press.
    expect(
      isTwoFingerTap(start, 1600, [
        { clientX: 100, clientY: 200 },
        { clientX: 160, clientY: 200 },
      ]),
    ).toBe(false);
    // One or three fingers.
    expect(isTwoFingerTap(start, 1150, [{ clientX: 100, clientY: 200 }])).toBe(false);
    expect(
      isTwoFingerTap(start, 1150, [
        { clientX: 100, clientY: 200 },
        { clientX: 160, clientY: 200 },
        { clientX: 220, clientY: 200 },
      ]),
    ).toBe(false);
  });

  it("toggles only on the third tap in time, then starts over", () => {
    const d = new TwoFingerTripleTapDetector();
    expect(d.registerTap(0)).toBe(false);
    expect(d.registerTap(300)).toBe(false);
    expect(d.registerTap(600)).toBe(true);
    // Next gesture hides again: another three taps.
    expect(d.registerTap(1000)).toBe(false);
    expect(d.registerTap(1300)).toBe(false);
    expect(d.registerTap(1600)).toBe(true);
  });

  it("slow taps never accumulate into a toggle", () => {
    const d = new TwoFingerTripleTapDetector();
    expect(d.registerTap(0)).toBe(false);
    expect(d.registerTap(2000)).toBe(false);
    expect(d.registerTap(4000)).toBe(false);
    const e = new TwoFingerTripleTapDetector();
    expect(e.registerTap(0)).toBe(false);
    expect(e.registerTap(600)).toBe(false);
    // Third tap too late for the window.
    expect(e.registerTap(1500)).toBe(false);
  });

  it("desktop shortcut is Ctrl/Cmd+Shift+M only", () => {
    const base = { key: "M", ctrlKey: true, metaKey: false, shiftKey: true, altKey: false };
    expect(isMenuToggleShortcut(base)).toBe(true);
    expect(isMenuToggleShortcut({ ...base, ctrlKey: false, metaKey: true })).toBe(true);
    expect(isMenuToggleShortcut({ ...base, shiftKey: false })).toBe(false);
    expect(isMenuToggleShortcut({ ...base, key: "n" })).toBe(false);
    expect(isMenuToggleShortcut({ ...base, altKey: true })).toBe(false);
  });

  it("state is memory-only: no storage, refresh resets to hidden", () => {
    expect(libRaw).not.toMatch(/localStorage\s*\./);
    expect(libRaw).not.toMatch(/sessionStorage\s*\./);
    expect(libRaw).toContain("useState(false)");
    // Passive listeners: scroll/zoom/scanning are never blocked.
    expect(libRaw).toContain("{ passive: true }");
    // Touch handlers never preventDefault (only the desktop shortcut does).
    expect(libRaw.match(/\.preventDefault\(\)/g)).toHaveLength(1);
  });
});

describe("layout wiring", () => {
  it("filters after permission, for sidebar and bottom nav alike", () => {
    expect(routeRaw).toContain("permittedNav");
    expect(routeRaw).toContain("filterEssentialNav(permittedNav)");
    expect(routeRaw).toContain("visibleNav.slice(0, 3)");
    expect(routeRaw).toContain("All menus shown");
    // Messages button stays visible (essential).
    expect(routeRaw).toContain('t("Messages")');
  });

  it("Accounts page is byte-identical", () => {
    const hash = createHash("sha256").update(accountsRaw).digest("hex");
    expect(hash.startsWith("ba7e95d4")).toBe(true);
  });
});
