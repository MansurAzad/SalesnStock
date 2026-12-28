import { useEffect, useRef, useState } from "react";

/**
 * Manager menu simplification (user rule 2026-12-28).
 *
 * A branch manager / dealer manager normally sees ONLY the essential
 * menus below. The rest of the menus they are already permitted to
 * see stay hidden until they tap the screen three times with two
 * fingers at once (mobile) or press Ctrl/Cmd+Shift+M (desktop).
 * Repeating the gesture hides them again, and a refresh/reload also
 * hides them because the state lives in memory only — never in
 * localStorage, IndexedDB or the database.
 *
 * This is a display filter ONLY. It never grants access: the caller
 * first builds the permitted nav with canAccessMenu (RBAC), then this
 * filter narrows it. A menu the manager has no permission for (for
 * example Audit log, which is HQ-only) stays hidden even after the
 * gesture, and server-side RLS/RPC checks are untouched.
 */

/** Essential menu paths, exactly as the user listed them. */
export const MANAGER_ESSENTIAL_PATHS = [
  "/dashboard", // Dashboard
  "/pos", // POS
  "/inventory", // Inventory (not /service, which shares the key)
  "/purchases", // Purchases
  "/sales", // Sales
  "/customers", // Customers
  "/customer-due", // Customer Due
  "/accounts", // Accounts
  "/expenses", // Expenses
  "/reports", // Reports
  "/nightly-reports", // Nightly reports
  "/audit", // Audit log (only if already permitted — HQ-only today)
] as const;

/** Messages is an action button, not a route; it is always essential. */
export const MANAGER_ESSENTIAL_MESSAGES = true;

const ESSENTIAL = new Set<string>(MANAGER_ESSENTIAL_PATHS);

/**
 * Simplified menus apply to managers only. Anyone who also holds a
 * higher/admin role (Super Admin, Dealer House Admin, Owner) keeps
 * the full menu exactly as before, as do all non-manager roles.
 */
export function isManagerMenuSimplified(roles: readonly string[]): boolean {
  const isManager = roles.includes("branch_manager") || roles.includes("dealer_manager");
  if (!isManager) return false;
  return !roles.some((r) => ["super_admin", "dealer_admin", "owner"].includes(r));
}

/**
 * Narrow an already-permitted nav list to the essential menus.
 * Input order is preserved; nothing is ever added.
 */
export function filterEssentialNav<T extends { to: string }>(permitted: readonly T[]): T[] {
  return permitted.filter((item) => ESSENTIAL.has(item.to));
}

/* ------------------------------------------------------------------ */
/* Two-finger triple-tap gesture                                       */
/* ------------------------------------------------------------------ */

/** A two-finger tap must be quick and nearly still (not a pinch/scroll). */
export const TAP_MAX_MS = 350;
export const TAP_MAX_MOVE_PX = 28;
/** Three taps must land inside this window, with no long gap. */
export const TRIPLE_TAP_WINDOW_MS = 1400;
export const TRIPLE_TAP_MAX_GAP_MS = 650;

export interface TouchPointLike {
  clientX: number;
  clientY: number;
}

export interface TwoFingerTapStart {
  time: number;
  points: [TouchPointLike, TouchPointLike];
}

/**
 * Decide whether a finished touch sequence was one clean two-finger
 * tap: exactly two fingers down together, both lifted quickly, and
 * neither finger travelled (so pinch-zoom and two-finger scroll,
 * which move, never count).
 */
export function isTwoFingerTap(
  start: TwoFingerTapStart,
  endTime: number,
  endPoints: readonly TouchPointLike[],
): boolean {
  if (endPoints.length !== 2) return false;
  if (endTime - start.time > TAP_MAX_MS || endTime < start.time) return false;
  return start.points.every((p, i) => {
    const e = endPoints[i];
    return !!e && Math.hypot(e.clientX - p.clientX, e.clientY - p.clientY) <= TAP_MAX_MOVE_PX;
  });
}

/**
 * Counts two-finger taps and reports when the third one lands in
 * time. Pure and clock-injected so it is unit-testable.
 */
export class TwoFingerTripleTapDetector {
  private taps: number[] = [];

  /** Feed one two-finger tap time; returns true on the third in time. */
  registerTap(time: number): boolean {
    const last = this.taps[this.taps.length - 1];
    if (last !== undefined && time - last > TRIPLE_TAP_MAX_GAP_MS) this.taps = [];
    this.taps.push(time);
    this.taps = this.taps.filter((t) => time - t <= TRIPLE_TAP_WINDOW_MS);
    if (this.taps.length >= 3) {
      this.taps = [];
      return true;
    }
    return false;
  }

  reset(): void {
    this.taps = [];
  }
}

/** Desktop equivalent: Ctrl+Shift+M (Cmd+Shift+M on macOS). */
export function isMenuToggleShortcut(e: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}): boolean {
  return (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "m";
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.closest("input, textarea, select, [contenteditable='true']") !== null
  );
}

/**
 * In-memory show-all state for simplified managers. Starts hidden on
 * every mount, so a refresh/reload always returns to essential menus.
 * Listeners are passive and never preventDefault, so scrolling,
 * pinch-zoom, POS scanning and chat keep working normally; touches
 * that begin in a typing field are ignored.
 */
export function useManagerMenuToggle(enabled: boolean, onToggle?: (showAll: boolean) => void) {
  const [showAll, setShowAll] = useState(false);
  const detectorRef = useRef(new TwoFingerTripleTapDetector());
  const startRef = useRef<TwoFingerTapStart | null>(null);
  const liftedRef = useRef<TouchPointLike[]>([]);
  const onToggleRef = useRef(onToggle);
  onToggleRef.current = onToggle;

  useEffect(() => {
    if (!enabled) {
      setShowAll(false);
      return;
    }
    const toggle = () =>
      setShowAll((prev) => {
        onToggleRef.current?.(!prev);
        return !prev;
      });

    const onTouchStart = (e: TouchEvent) => {
      const [first, second] = [e.touches[0], e.touches[1]];
      if (e.touches.length === 2 && first && second && !isTypingTarget(e.target)) {
        startRef.current = {
          time: e.timeStamp,
          points: [
            { clientX: first.clientX, clientY: first.clientY },
            { clientX: second.clientX, clientY: second.clientY },
          ],
        };
        liftedRef.current = [];
      } else {
        // One finger (scroll/tap), three+ fingers, or typing: not our tap.
        startRef.current = null;
        if (e.touches.length !== 2) detectorRef.current.reset();
      }
    };
    const onTouchEnd = (e: TouchEvent) => {
      const start = startRef.current;
      if (!start) return;
      // Fingers usually lift one after the other: collect each lift
      // and judge the whole tap once both fingers are up.
      liftedRef.current.push(
        ...Array.from(e.changedTouches).map((t) => ({
          clientX: t.clientX,
          clientY: t.clientY,
        })),
      );
      if (e.touches.length > 0) return;
      startRef.current = null;
      const endPoints = liftedRef.current.slice(-2);
      liftedRef.current = [];
      // Match each lifted finger to its nearest start point so lift
      // order does not matter.
      const [liftA, liftB] = endPoints;
      const ordered: TouchPointLike[] =
        liftA &&
        liftB &&
        Math.hypot(
          liftA.clientX - start.points[1].clientX,
          liftA.clientY - start.points[1].clientY,
        ) <
          Math.hypot(
            liftA.clientX - start.points[0].clientX,
            liftA.clientY - start.points[0].clientY,
          )
          ? [liftB, liftA]
          : endPoints;
      if (isTwoFingerTap(start, e.timeStamp, ordered)) {
        if (detectorRef.current.registerTap(e.timeStamp)) toggle();
      } else {
        detectorRef.current.reset();
      }
    };
    const onTouchCancel = () => {
      startRef.current = null;
      liftedRef.current = [];
      detectorRef.current.reset();
    };
    const onKey = (e: KeyboardEvent) => {
      if (isMenuToggleShortcut(e) && !isTypingTarget(e.target)) {
        e.preventDefault();
        toggle();
      }
    };

    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchend", onTouchEnd, { passive: true });
    window.addEventListener("touchcancel", onTouchCancel, { passive: true });
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("touchcancel", onTouchCancel);
      window.removeEventListener("keydown", onKey);
    };
  }, [enabled]);

  return showAll;
}
