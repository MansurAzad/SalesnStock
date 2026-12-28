import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  MANAGER_ESSENTIAL_MESSAGES,
  MANAGER_ESSENTIAL_PATHS,
  TwoFingerTapGestureTracker,
  TwoFingerTripleTapDetector,
  filterEssentialNav,
  isLongPress,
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
        { clientX: 20, clientY: 200 },
        { clientX: 240, clientY: 200 },
      ]),
    ).toBe(false);
    // Long press.
    expect(
      isTwoFingerTap(start, 1800, [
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
    expect(e.registerTap(1000)).toBe(false);
    // Third tap after too long a gap starts over.
    expect(e.registerTap(2600)).toBe(false);
    expect(e.count).toBe(1);
  });

  it("forgiving limits: slower, wobblier taps still count", () => {
    // 600ms hold, ~40px wobble: a real manager tap, not a pinch.
    expect(
      isTwoFingerTap(start, 1600, [
        { clientX: 132, clientY: 224 },
        { clientX: 128, clientY: 176 },
      ]),
    ).toBe(true);
    const d = new TwoFingerTripleTapDetector();
    expect(d.registerTap(0)).toBe(false);
    expect(d.registerTap(1000)).toBe(false);
    expect(d.registerTap(2000)).toBe(true);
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
    expect(libRaw).toContain("passive: true");
    // Touch handlers never preventDefault (only the desktop shortcut does).
    expect(libRaw.match(/\.preventDefault\(\)/g)).toHaveLength(1);
  });
});

describe("real phone touch sequences", () => {
  const f1 = { identifier: 1, clientX: 100, clientY: 300 };
  const f2 = { identifier: 2, clientX: 170, clientY: 300 };

  /** One realistic tap: fingers land and lift one after the other. */
  function tap(
    tr: TwoFingerTapGestureTracker,
    t: number,
    opts: { stagger?: number; hold?: number; wobble?: number } = {},
  ) {
    const stagger = opts.stagger ?? 90;
    const hold = opts.hold ?? 140;
    const w = opts.wobble ?? 6;
    // First finger lands alone — this used to wipe the tap count.
    tr.touchStart(t, [f1]);
    tr.touchStart(t + stagger, [f1, f2]);
    tr.touchMove([
      { ...f1, clientX: f1.clientX + w },
      { ...f2, clientX: f2.clientX - w },
    ]);
    // Fingers lift one after the other.
    const mid = tr.touchEnd(
      t + stagger + hold,
      [f2],
      [{ ...f1, clientX: f1.clientX + w, clientY: f1.clientY + w }],
    );
    expect(mid.toggled).toBe(false);
    return tr.touchEnd(
      t + stagger + hold + 70,
      [],
      [{ ...f2, clientX: f2.clientX - w, clientY: f2.clientY - w }],
    );
  }

  it("REGRESSION 2026-12-28: staggered fingers accumulate to a toggle", () => {
    const tr = new TwoFingerTapGestureTracker();
    expect(tap(tr, 0)).toEqual({ tapCount: 1, toggled: false });
    expect(tap(tr, 500)).toEqual({ tapCount: 2, toggled: false });
    expect(tap(tr, 1000)).toEqual({ tapCount: 0, toggled: true });
    // And again to hide.
    expect(tap(tr, 1600).tapCount).toBe(1);
    expect(tap(tr, 2100).tapCount).toBe(2);
    expect(tap(tr, 2600).toggled).toBe(true);
  });

  it("one-finger touches between taps never reset the count", () => {
    const tr = new TwoFingerTapGestureTracker();
    tap(tr, 0);
    // Ordinary one-finger tap and scroll in between.
    tr.touchStart(400, [f1]);
    tr.touchEnd(480, [], [f1]);
    tr.touchStart(520, [f1]);
    tr.touchMove([{ ...f1, clientY: 180 }]);
    tr.touchEnd(700, [], [{ ...f1, clientY: 180 }]);
    expect(tap(tr, 800).tapCount).toBe(2);
    expect(tap(tr, 1300).toggled).toBe(true);
  });

  it("slow, wobbly, late-second-finger taps still count", () => {
    const tr = new TwoFingerTapGestureTracker();
    expect(tap(tr, 0, { stagger: 350, hold: 550, wobble: 35 }).tapCount).toBe(1);
    expect(tap(tr, 1400, { stagger: 250, hold: 300, wobble: 30 }).tapCount).toBe(2);
    expect(tap(tr, 2600, { stagger: 120, hold: 200 }).toggled).toBe(true);
  });

  it("pinch, two-finger scroll, long hold and 3 fingers never toggle", () => {
    const tr = new TwoFingerTapGestureTracker();
    tap(tr, 0);
    tap(tr, 500);
    // Pinch: fingers spread far apart.
    tr.touchStart(1000, [f1]);
    tr.touchStart(1080, [f1, f2]);
    tr.touchMove([
      { ...f1, clientX: 10 },
      { ...f2, clientX: 280 },
    ]);
    tr.touchEnd(1250, [f2], [{ ...f1, clientX: 10 }]);
    const pinch = tr.touchEnd(1300, [], [{ ...f2, clientX: 280 }]);
    expect(pinch).toEqual({ tapCount: 0, toggled: false });
    // Long two-finger hold.
    tap(tr, 1600);
    tr.touchStart(2100, [f1]);
    tr.touchStart(2180, [f1, f2]);
    tr.touchEnd(3100, [f2], [f1]);
    expect(tr.touchEnd(3150, [], [f2]).tapCount).toBe(0);
    // Three fingers.
    tap(tr, 3400);
    const three = tr.touchStart(3900, [f1, f2, { identifier: 3, clientX: 240, clientY: 300 }]);
    expect(three.tapCount).toBe(0);
  });

  it("touchcancel keeps counted taps; very late second finger is no tap", () => {
    const tr = new TwoFingerTapGestureTracker();
    tap(tr, 0);
    tr.touchStart(500, [f1]);
    tr.touchStart(580, [f1, f2]);
    expect(tr.touchCancel().tapCount).toBe(1);
    // Second finger 600ms after the first: not one tap, count kept
    // only if still in time — here the gap rule decides on next tap.
    const tr2 = new TwoFingerTapGestureTracker();
    expect(tap(tr2, 0, { stagger: 600 }).tapCount).toBe(0);
  });

  it("works anywhere: no typing-target exclusion on touch", () => {
    // The tracker takes no target at all; the hook must not filter
    // touch by target either (keyboard shortcut still does).
    expect(libRaw).not.toMatch(/onTouchStart[\s\S]{0,200}isTypingTarget/);
    expect(libRaw).toContain("capture: true");
    expect(libRaw).toContain("passive: true");
  });

  it("long-press Menu backup: 800ms threshold", () => {
    expect(isLongPress(1000, 1700)).toBe(false);
    expect(isLongPress(1000, 1800)).toBe(true);
    expect(isLongPress(1000, 2600)).toBe(true);
    expect(routeRaw).toContain("MENU_LONG_PRESS_MS");
    expect(routeRaw).toContain("menuLongPressed");
    expect(routeRaw).toContain("Tap with two fingers 2 more times");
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
