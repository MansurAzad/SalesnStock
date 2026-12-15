import { useSyncExternalStore } from "react";

/**
 * One global branch selection for the whole app (user decision
 * 2026-12-15): the branch chosen on the Dashboard — or on any page —
 * stays selected on every page. "all" means All branches; a branch id
 * means that branch; null means nothing chosen yet (page defaults
 * apply until the user picks something).
 *
 * Persisted in localStorage so the choice survives reloads. Pages
 * that cannot work with "all" (POS sale) adapt: they keep their own
 * single-branch default while the global choice stays "all" for
 * every other page. Branch-locked staff never write here — their
 * picker stays locked to their own branch (fail-closed, unchanged).
 */
export const GLOBAL_BRANCH_KEY = "salesnstock.globalBranch";

let current: string | null = readStored();
const listeners = new Set<() => void>();

function readStored(): string | null {
  try {
    const v = globalThis.localStorage?.getItem(GLOBAL_BRANCH_KEY);
    return v && v.trim() ? v : null;
  } catch {
    return null;
  }
}

export function getGlobalBranch(): string | null {
  return current;
}

export function setGlobalBranch(value: string): void {
  if (!value || value === current) return;
  current = value;
  try {
    globalThis.localStorage?.setItem(GLOBAL_BRANCH_KEY, value);
  } catch {
    // storage unavailable (private mode) — in-memory value still syncs pages
  }
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useGlobalBranch(): string | null {
  return useSyncExternalStore(subscribe, getGlobalBranch, () => null);
}

/**
 * Adapt the global choice to a page. Returns the value the page
 * should show, or null when the page should keep its own default:
 * - allowAll pages take the global choice as-is ("all" or a branch)
 * - single-branch pages take a chosen branch, but keep their default
 *   when the global choice is "all" (they need one branch to work)
 * - a stored branch id that no longer exists / is not accessible
 *   (not in `branchIds`) is ignored, never forced
 */
export function adaptGlobalBranch(
  global: string | null,
  allowAll: boolean,
  branchIds: readonly string[],
): string | null {
  if (!global) return null;
  if (global === "all") return allowAll ? "all" : null;
  return branchIds.includes(global) ? global : null;
}

/**
 * Resolve what a BranchPicker should do on mount / global change.
 * Returns the value to apply via onChange, or null to leave the page
 * alone. Crucially, while the branch list is still loading
 * (branchIds empty) NOTHING is applied — the old code fell through
 * to page defaults ("all" / own branch) in that window, and a
 * default "all" could then be recorded as the global choice,
 * wiping the branch the user picked on the Dashboard.
 */
export function resolvePickerBranch(
  global: string | null,
  allowAll: boolean,
  branchIds: readonly string[],
  value: string,
): string | null {
  if (branchIds.length === 0) return null;
  const adapted = adaptGlobalBranch(global, allowAll, branchIds);
  if (adapted) return value === adapted ? null : adapted;
  return null;
}
