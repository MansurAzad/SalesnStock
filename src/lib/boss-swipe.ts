/**
 * Boss screens — four-direction swipe navigation (owner fullscreen mode).
 *
 * Gesture mapping (documented in docs/boss-nightly.md):
 * - Swipe LEFT / RIGHT → previous / next showroom (branch).
 * - Swipe UP / DOWN → next / previous accounts screen within the
 *   showroom: daily → monthly → yearly (and back).
 * - Tapping the period tabs, the branch dots, or the arrow keys does the
 *   same — swipe is never the only way.
 *
 * The horizontal branch switch is the existing embla carousel; the
 * vertical period switch is a touch handler in boss.tsx that uses
 * classifySwipe below. A vertical swipe that starts on content which can
 * still scroll in that direction scrolls instead of switching the
 * period (shouldSwitchPeriodOnSwipe).
 */

export const BOSS_PERIODS = ["daily", "monthly", "yearly"] as const;
export type BossPeriod = (typeof BOSS_PERIODS)[number];

export type SwipeDirection = "up" | "down" | "left" | "right";

/**
 * Classify a touch drag into a swipe direction. A swipe must travel at
 * least `minDistance` px and be clearly dominant on one axis (1.2× the
 * other) — a short tap or a diagonal drag is not a swipe.
 * Sign convention: dx > 0 is a rightward drag, dy > 0 is a downward drag.
 */
export function classifySwipe(dx: number, dy: number, minDistance = 60): SwipeDirection | null {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax < minDistance && ay < minDistance) return null;
  if (ax > ay * 1.2) return dx > 0 ? "right" : "left";
  if (ay > ax * 1.2) return dy > 0 ? "down" : "up";
  return null;
}

/** Next period, clamped at "yearly" (no wrap — the ends stop). */
export function nextPeriod(period: BossPeriod): BossPeriod {
  const i = BOSS_PERIODS.indexOf(period);
  return BOSS_PERIODS[Math.min(i + 1, BOSS_PERIODS.length - 1)] ?? "yearly";
}

/** Previous period, clamped at "daily" (no wrap — the ends stop). */
export function prevPeriod(period: BossPeriod): BossPeriod {
  const i = BOSS_PERIODS.indexOf(period);
  return BOSS_PERIODS[Math.max(i - 1, 0)] ?? "daily";
}

/**
 * The nearest ancestor (or self) that scrolls vertically. Null when the
 * touch started on fixed content — a vertical swipe there always
 * switches the period.
 */
export function findScrollableAncestor(el: Element | null): HTMLElement | null {
  let node: Element | null = el;
  while (node && node instanceof HTMLElement) {
    if (node.scrollHeight > node.clientHeight + 1) return node;
    node = node.parentElement;
  }
  return null;
}

/**
 * Whether that scrollable element can still scroll in the swipe's
 * direction. A swipe up (finger moving up) needs the element to scroll
 * further down; at the bottom edge it cannot, so the swipe switches the
 * period instead. A swipe down needs room to scroll back up.
 */
export function canScrollInDirection(el: HTMLElement, direction: "up" | "down"): boolean {
  if (direction === "up") return el.scrollTop + el.clientHeight < el.scrollHeight - 1;
  return el.scrollTop > 0;
}

/**
 * Should a vertical swipe switch the period, or scroll the content
 * under the finger? False when the swipe started on a scrollable
 * element that can still scroll in that direction.
 */
export function shouldSwitchPeriodOnSwipe(
  startEl: Element | null,
  direction: "up" | "down",
): boolean {
  const scrollable = findScrollableAncestor(startEl);
  if (!scrollable) return true;
  return !canScrollInDirection(scrollable, direction);
}
