import { useCallback, useEffect, useRef, useState } from "react";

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

/**
 * Forgiving limits, tuned for real phones (fix 2026-12-28: the first
 * version never fired because every tap's FIRST finger landing alone
 * reset the tap count, and the limits were too strict besides).
 * Two real fingers never land in the same event, so the second
 * finger may follow the first by up to STAGGER_MAX_MS; the tap clock
 * runs from when both fingers are down. A one-finger touch NEVER
 * resets the count — only a genuine invalid two/three-finger
 * gesture (pinch/scroll movement, long hold, 3+ fingers) does.
 */
export const TAP_MAX_MS = 700;
export const TAP_MAX_MOVE_PX = 56;
export const TAP_STAGGER_MAX_MS = 400;
/** Three taps must land inside this window, with no long gap. */
export const TRIPLE_TAP_WINDOW_MS = 2500;
export const TRIPLE_TAP_MAX_GAP_MS = 1100;
/** Backup for managers: long-press the bottom Menu button. */
export const MENU_LONG_PRESS_MS = 800;

export interface TouchPointLike {
  clientX: number;
  clientY: number;
}

export interface TwoFingerTapStart {
  /** When the SECOND finger landed (both fingers down). */
  time: number;
  points: [TouchPointLike, TouchPointLike];
}

/**
 * Decide whether a finished touch sequence was one clean two-finger
 * tap: both fingers lifted within TAP_MAX_MS of both being down,
 * and neither finger travelled far (so pinch-zoom and two-finger
 * scroll, which move a lot, never count; a slight wobble does).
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

  /** Taps counted so far toward the next toggle (0, 1 or 2). */
  get count(): number {
    return this.taps.length;
  }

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

/** One touch as the tracker sees it (identifier survives lift order). */
export interface GestureTouch extends TouchPointLike {
  identifier: number;
}

export interface GestureResult {
  /** Taps counted toward the next toggle after this event. */
  tapCount: number;
  /** True when this event completed the third tap (toggle now). */
  toggled: boolean;
}

interface Candidate {
  firstDownTime: number;
  /** When the second finger landed; null while only one is down. */
  bothDownTime: number | null;
  starts: Map<number, TouchPointLike>;
  lifted: Map<number, TouchPointLike>;
  /** Pinch/scroll movement or a late second finger spoiled it. */
  spoiled: boolean;
}

/**
 * Whole-gesture state machine over raw touch events, extracted so
 * realistic phone event sequences are unit-testable: fingers land
 * one after the other (staggered), lift one after the other, wobble
 * slightly, and tap anywhere — including on inputs. Feed it every
 * touchstart/move/end/cancel with the touches still down after the
 * event and the touches that changed.
 */
export class TwoFingerTapGestureTracker {
  readonly detector = new TwoFingerTripleTapDetector();
  private candidate: Candidate | null = null;

  private result(toggled = false): GestureResult {
    return { tapCount: this.detector.count, toggled };
  }

  touchStart(time: number, touches: readonly GestureTouch[]): GestureResult {
    if (touches.length >= 3) {
      // Genuine invalid gesture: forget any taps in progress.
      this.candidate = null;
      this.detector.reset();
      return this.result();
    }
    if (touches.length === 1) {
      // First finger of a possible tap. NEVER resets the count —
      // that was the 2026-12-28 bug: it wiped every previous tap.
      const t = touches[0];
      if (t && !this.candidate) {
        this.candidate = {
          firstDownTime: time,
          bothDownTime: null,
          starts: new Map([[t.identifier, { clientX: t.clientX, clientY: t.clientY }]]),
          lifted: new Map(),
          spoiled: false,
        };
      }
      return this.result();
    }
    // Exactly two fingers down.
    if (!this.candidate) {
      // Both landed before we saw a single-finger start (rare):
      // treat this event as both-down.
      this.candidate = {
        firstDownTime: time,
        bothDownTime: time,
        starts: new Map(
          touches.map((t) => [t.identifier, { clientX: t.clientX, clientY: t.clientY }]),
        ),
        lifted: new Map(),
        spoiled: false,
      };
      return this.result();
    }
    const c = this.candidate;
    for (const t of touches) {
      if (!c.starts.has(t.identifier)) {
        c.starts.set(t.identifier, { clientX: t.clientX, clientY: t.clientY });
        if (c.bothDownTime === null) {
          c.bothDownTime = time;
          // Second finger too late after the first: not one tap.
          if (time - c.firstDownTime > TAP_STAGGER_MAX_MS) c.spoiled = true;
        } else {
          // A new finger joined after one lifted: not a clean tap.
          c.spoiled = true;
        }
      }
    }
    return this.result();
  }

  touchMove(touches: readonly GestureTouch[]): GestureResult {
    const c = this.candidate;
    if (c && c.bothDownTime !== null) {
      for (const t of touches) {
        const s = c.starts.get(t.identifier);
        if (s && Math.hypot(t.clientX - s.clientX, t.clientY - s.clientY) > TAP_MAX_MOVE_PX) {
          c.spoiled = true; // pinch-zoom / two-finger scroll
        }
      }
    }
    return this.result();
  }

  touchEnd(
    time: number,
    touches: readonly GestureTouch[],
    changed: readonly GestureTouch[],
  ): GestureResult {
    const c = this.candidate;
    if (!c) return this.result();
    for (const t of changed) {
      if (c.starts.has(t.identifier)) {
        c.lifted.set(t.identifier, { clientX: t.clientX, clientY: t.clientY });
      }
    }
    if (touches.length > 0) return this.result(); // fingers lift one by one
    this.candidate = null;
    if (c.bothDownTime === null) {
      // Plain one-finger tap/scroll: not ours, count untouched.
      return this.result();
    }
    const starts = [...c.starts.entries()];
    const endPoints = starts.map(([id]) => c.lifted.get(id));
    const clean =
      !c.spoiled &&
      endPoints.every((p): p is TouchPointLike => !!p) &&
      isTwoFingerTap(
        {
          time: c.bothDownTime,
          points: [starts[0]![1], starts[1]![1]],
        },
        time,
        endPoints as TouchPointLike[],
      );
    if (!clean) {
      // Two-finger pinch/scroll/long hold: genuine invalid gesture.
      this.detector.reset();
      return this.result();
    }
    return this.result(this.detector.registerTap(time));
  }

  touchCancel(): GestureResult {
    // Browser interrupted the touch (e.g. scroll takeover). Drop the
    // candidate but keep taps already counted.
    this.candidate = null;
    return this.result();
  }
}

/** Pure long-press check for the bottom Menu button backup. */
export function isLongPress(startTime: number, endTime: number): boolean {
  return endTime - startTime >= MENU_LONG_PRESS_MS;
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

export interface ManagerMenuToggle {
  showAll: boolean;
  /** Two-finger taps counted so far (1 or 2 while tapping). */
  tapCount: number;
  /** Toggle all menus (long-press Menu backup). */
  toggleMenus: () => void;
}

/**
 * In-memory show-all state for simplified managers. Starts hidden on
 * every mount, so a refresh/reload always returns to essential menus.
 * Touch listeners are passive, capture-phase and never
 * preventDefault, so scrolling, pinch-zoom, POS scanning, chat,
 * drawer overlays and dialogs keep working normally — and the tap
 * works anywhere on screen, inputs included. Only the desktop
 * shortcut still ignores typing fields.
 */
export function useManagerMenuToggle(
  enabled: boolean,
  onToggle?: (showAll: boolean) => void,
): ManagerMenuToggle {
  const [showAll, setShowAll] = useState(false);
  const [tapCount, setTapCount] = useState(0);
  const trackerRef = useRef(new TwoFingerTapGestureTracker());
  const showAllRef = useRef(false);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const onToggleRef = useRef(onToggle);
  onToggleRef.current = onToggle;
  const clearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const toggleMenus = useCallback(() => {
    if (!enabledRef.current) return;
    const next = !showAllRef.current;
    showAllRef.current = next;
    setShowAll(next);
    setTapCount(0);
    onToggleRef.current?.(next);
  }, []);

  useEffect(() => {
    if (!enabled) {
      showAllRef.current = false;
      setShowAll(false);
      setTapCount(0);
      trackerRef.current = new TwoFingerTapGestureTracker();
      return;
    }
    const toGesture = (list: TouchList): GestureTouch[] =>
      Array.from(list).map((t) => ({
        identifier: t.identifier,
        clientX: t.clientX,
        clientY: t.clientY,
      }));
    const apply = (r: GestureResult) => {
      if (clearTimerRef.current) clearTimeout(clearTimerRef.current);
      if (r.toggled) {
        toggleMenus();
        return;
      }
      setTapCount(r.tapCount);
      if (r.tapCount > 0) {
        // Progress dots fade once the next tap would be too late.
        clearTimerRef.current = setTimeout(() => setTapCount(0), TRIPLE_TAP_MAX_GAP_MS + 150);
      }
    };
    const onTouchStart = (e: TouchEvent) =>
      apply(trackerRef.current.touchStart(e.timeStamp, toGesture(e.touches)));
    const onTouchMove = (e: TouchEvent) =>
      apply(trackerRef.current.touchMove(toGesture(e.touches)));
    const onTouchEnd = (e: TouchEvent) =>
      apply(
        trackerRef.current.touchEnd(e.timeStamp, toGesture(e.touches), toGesture(e.changedTouches)),
      );
    const onTouchCancel = () => apply(trackerRef.current.touchCancel());
    const onKey = (e: KeyboardEvent) => {
      if (isMenuToggleShortcut(e) && !isTypingTarget(e.target)) {
        e.preventDefault();
        toggleMenus();
      }
    };

    const opts = { passive: true, capture: true } as const;
    window.addEventListener("touchstart", onTouchStart, opts);
    window.addEventListener("touchmove", onTouchMove, opts);
    window.addEventListener("touchend", onTouchEnd, opts);
    window.addEventListener("touchcancel", onTouchCancel, opts);
    window.addEventListener("keydown", onKey);
    return () => {
      if (clearTimerRef.current) clearTimeout(clearTimerRef.current);
      window.removeEventListener("touchstart", onTouchStart, opts);
      window.removeEventListener("touchmove", onTouchMove, opts);
      window.removeEventListener("touchend", onTouchEnd, opts);
      window.removeEventListener("touchcancel", onTouchCancel, opts);
      window.removeEventListener("keydown", onKey);
    };
  }, [enabled, toggleMenus]);

  return { showAll, tapCount, toggleMenus };
}
