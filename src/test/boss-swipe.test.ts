import { describe, expect, it } from "vitest";
import {
  BOSS_PERIODS,
  classifySwipe,
  nextPeriod,
  prevPeriod,
  shouldSwitchPeriodOnSwipe,
} from "@/lib/boss-swipe";

describe("classifySwipe", () => {
  it("reads the four directions", () => {
    expect(classifySwipe(100, 10)).toBe("right");
    expect(classifySwipe(-100, 5)).toBe("left");
    expect(classifySwipe(5, -100)).toBe("up");
    expect(classifySwipe(0, 120)).toBe("down");
  });

  it("ignores short drags", () => {
    expect(classifySwipe(10, 10)).toBeNull();
    expect(classifySwipe(0, 59)).toBeNull();
    expect(classifySwipe(-59, 0)).toBeNull();
  });

  it("a near-diagonal drag is neither direction", () => {
    // 100 across, 90 down: the cross-axis is over the 1.2x dominance band.
    expect(classifySwipe(100, 90)).toBeNull();
    expect(classifySwipe(90, 100)).toBeNull();
  });

  it("a mostly-horizontal drag with a little vertical drift still counts", () => {
    expect(classifySwipe(100, 50)).toBe("right");
    expect(classifySwipe(50, -100)).toBe("up");
  });

  it("custom minDistance is honoured", () => {
    expect(classifySwipe(30, 0, 20)).toBe("right");
    expect(classifySwipe(30, 0, 40)).toBeNull();
  });
});

describe("period stepping (daily → monthly → yearly, clamped)", () => {
  it("BOSS_PERIODS is the three periods in order", () => {
    expect([...BOSS_PERIODS]).toEqual(["daily", "monthly", "yearly"]);
  });

  it("nextPeriod walks forward and stops at yearly", () => {
    expect(nextPeriod("daily")).toBe("monthly");
    expect(nextPeriod("monthly")).toBe("yearly");
    expect(nextPeriod("yearly")).toBe("yearly");
  });

  it("prevPeriod walks back and stops at daily", () => {
    expect(prevPeriod("yearly")).toBe("monthly");
    expect(prevPeriod("monthly")).toBe("daily");
    expect(prevPeriod("daily")).toBe("daily");
  });
});

describe("shouldSwitchPeriodOnSwipe (scroll-vs-swipe edge rule)", () => {
  // jsdom has no layout, so scroll sizes are stubbed onto the element.
  function scrollable(scrollTop: number, scrollHeight: number, clientHeight: number) {
    const el = document.createElement("div");
    el.style.overflowY = "auto";
    Object.defineProperty(el, "scrollHeight", { value: scrollHeight, configurable: true });
    Object.defineProperty(el, "clientHeight", { value: clientHeight, configurable: true });
    Object.defineProperty(el, "scrollTop", {
      value: scrollTop,
      writable: true,
      configurable: true,
    });
    const child = document.createElement("span");
    el.appendChild(child);
    return { el, child };
  }

  it("switches when the content cannot scroll at all", () => {
    const { child } = scrollable(0, 100, 100);
    expect(shouldSwitchPeriodOnSwipe(child, "up")).toBe(true);
    expect(shouldSwitchPeriodOnSwipe(child, "down")).toBe(true);
  });

  it("at the top, a down swipe switches but an up swipe scrolls", () => {
    const { child } = scrollable(0, 500, 100);
    expect(shouldSwitchPeriodOnSwipe(child, "down")).toBe(true);
    expect(shouldSwitchPeriodOnSwipe(child, "up")).toBe(false);
  });

  it("at the bottom, an up swipe switches but a down swipe scrolls", () => {
    const { child } = scrollable(400, 500, 100);
    expect(shouldSwitchPeriodOnSwipe(child, "up")).toBe(true);
    expect(shouldSwitchPeriodOnSwipe(child, "down")).toBe(false);
  });

  it("in the middle, both directions scroll instead of switching", () => {
    const { child } = scrollable(200, 500, 100);
    expect(shouldSwitchPeriodOnSwipe(child, "up")).toBe(false);
    expect(shouldSwitchPeriodOnSwipe(child, "down")).toBe(false);
  });

  it("a null target always switches", () => {
    expect(shouldSwitchPeriodOnSwipe(null, "up")).toBe(true);
    expect(shouldSwitchPeriodOnSwipe(null, "down")).toBe(true);
  });
});
