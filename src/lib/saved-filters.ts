/**
 * Saved filters — named filter sets stored in localStorage, keyed by page.
 *
 * The API is generic: `TFilters` is whatever filter object a page uses
 * (it must be JSON-serialisable). One page's saved filters never leak into
 * another page's list because each page has its own storage key.
 *
 * Storage key: `salesnstock.saved-filters.v1:<pageId>`
 * (e.g. `salesnstock.saved-filters.v1:purchases`).
 *
 * Example — a Purchases page saving "this month's unpaid purchases":
 * ```ts
 * import { saveFilter, exampleUnpaidPurchasesThisMonth } from "@/lib/saved-filters";
 *
 * // Save the current filter state under a name the user typed:
 * saveFilter("purchases", "This month's unpaid purchases", exampleUnpaidPurchasesThisMonth());
 * // ...later, on another visit:
 * const saved = listSavedFilters("purchases");
 * const filters = applySavedFilter("purchases", saved[0].id); // → the filter object, or null
 * setFilters(filters); // page applies it to its own state
 * ```
 */

export interface SavedFilter<TFilters = Record<string, unknown>> {
  id: string;
  name: string;
  pageId: string;
  filters: TFilters;
  /** ISO timestamp of when the filter was saved. */
  createdAt: string;
}

const STORAGE_PREFIX = "salesnstock.saved-filters.v1";

function storageKey(pageId: string): string {
  return `${STORAGE_PREFIX}:${pageId}`;
}

function newId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `sf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isSavedFilter(value: unknown): value is SavedFilter {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v["id"] === "string" &&
    typeof v["name"] === "string" &&
    typeof v["pageId"] === "string" &&
    typeof v["createdAt"] === "string" &&
    "filters" in v
  );
}

function readAll<TFilters>(pageId: string): SavedFilter<TFilters>[] {
  try {
    const raw = localStorage.getItem(storageKey(pageId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isSavedFilter) as SavedFilter<TFilters>[];
  } catch {
    // Corrupt storage must never break the page; treat as no saved filters.
    return [];
  }
}

function writeAll<TFilters>(pageId: string, list: SavedFilter<TFilters>[]): void {
  try {
    localStorage.setItem(storageKey(pageId), JSON.stringify(list));
  } catch {
    // Storage full / unavailable (private mode): saving silently fails.
  }
}

/** All saved filters for a page, oldest first. Returns [] when none exist. */
export function listSavedFilters<TFilters = Record<string, unknown>>(
  pageId: string,
): SavedFilter<TFilters>[] {
  return readAll<TFilters>(pageId);
}

/** One saved filter by id, or null when it does not exist. */
export function getSavedFilter<TFilters = Record<string, unknown>>(
  pageId: string,
  id: string,
): SavedFilter<TFilters> | null {
  return readAll<TFilters>(pageId).find((f) => f.id === id) ?? null;
}

/**
 * Save a named filter set for a page. `name` is trimmed; an empty name
 * throws. Returns the stored entry (with its generated id).
 */
export function saveFilter<TFilters = Record<string, unknown>>(
  pageId: string,
  name: string,
  filters: TFilters,
): SavedFilter<TFilters> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("Filter name is required");
  const entry: SavedFilter<TFilters> = {
    id: newId(),
    name: trimmed,
    pageId,
    filters,
    createdAt: new Date().toISOString(),
  };
  writeAll(pageId, [...readAll<TFilters>(pageId), entry]);
  return entry;
}

/**
 * Return the stored filter values for a saved filter, or null when the id
 * is unknown. The page applies the returned object to its own filter state.
 */
export function applySavedFilter<TFilters = Record<string, unknown>>(
  pageId: string,
  id: string,
): TFilters | null {
  return getSavedFilter<TFilters>(pageId, id)?.filters ?? null;
}

/** Delete a saved filter. No-op when the id does not exist. */
export function deleteSavedFilter(pageId: string, id: string): void {
  writeAll(
    pageId,
    readAll(pageId).filter((f) => f.id !== id),
  );
}

/**
 * Built-in preset example: the filter object for "this month's unpaid
 * purchases" — status `unpaid` over the current calendar month (local dates,
 * `YYYY-MM-DD`). Pages copy this shape for their own presets; the `status`
 * and date-field names must match the page's own filter object.
 */
export function exampleUnpaidPurchasesThisMonth(): {
  status: string;
  dateFrom: string;
  dateTo: string;
} {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return {
    status: "unpaid",
    dateFrom: ymd(new Date(now.getFullYear(), now.getMonth(), 1)),
    dateTo: ymd(now),
  };
}
