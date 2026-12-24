import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { PersistedClient } from "@tanstack/react-query-persist-client";

/**
 * H-1 (audit §6/§8): money lists were persisted in IndexedDB for 7 days
 * (maxAge + gcTime) and nothing ever invalidated them on a server-side
 * delete, so a deleted sale/customer could reappear on screen for up to a
 * week. This module is the single place that defines which queries are
 * money lists and how fresh they are kept.
 *
 * The fix has three legs, all wired here:
 *  (a) Shorter cache life for money lists only — MONEY_CACHE_TTL_MS below.
 *      Non-money queries (me, branches, settings, ...) keep the global
 *      7-day cache in src/router.tsx / src/routes/__root.tsx.
 *  (b) Delete-success invalidation — invalidateMoneyQueries(), called after
 *      every delete mutation (0045 RPCs and direct deletes).
 *  (c) Realtime DELETE subscriptions — see src/lib/realtime-money.ts,
 *      which invalidates through invalidateMoneyQueries().
 */

// ---------------------------------------------------------------------------
// (a) Cache life for money lists
// ---------------------------------------------------------------------------

/**
 * How long a money list may live, in memory (gcTime) and on disk
 * (persisted-restore filter), before it is dropped and must be refetched.
 *
 * One full shop day. Rationale: a showroom works a whole day on one set of
 * lists, including with the network down — data fetched this morning is
 * still there this evening while offline. Anything older than a day is
 * dropped instead of shown, so a server-side delete (SQL Editor, another
 * device) can resurface from the cache for at most 24 hours, and only
 * while the device stays offline: as soon as it is online, mount-refetch
 * (staleTime is 0) and the Realtime DELETE subscription correct the lists
 * within seconds. Deliberately NOT 0 and NOT global: the app must keep
 * serving cached lists while offline (see the router.tsx comment), and
 * non-money queries are unaffected.
 */
export const MONEY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * First element of a query key, matched by prefix. A key is a money-list
 * query when its first element starts with one of these. The list is
 * deliberately prefix-based so new filtered variants (["sales", branch,
 * ...], ["rep-kisti", branch, ...]) are covered without editing this file.
 *
 * NOT money lists (keep the 7-day cache): "me", "branches", "settings",
 * "users", "employees", "offline-conflicts". Over-matching is harmless
 * here: it only shortens a list's persisted life to a day.
 */
export const MONEY_QUERY_KEY_PREFIXES = [
  "sales", // ["sales", ...], ["sales-partner-map", ...]
  "sale-", // ["sale-print", ...]
  "customer", // ["customers", ...], ["customer", id]
  "inventory", // ["inventory", ...], ["inventory-low-stock-counts", ...]
  "product", // ["products"], ["product-imeis", ...]
  "purchase", // ["purchases", ...], ["purchase-payments", ...], ["purchase-orders", ...]
  "supplier", // ["suppliers"], ["supplier-dues", ...]
  "transaction", // ["transactions", ...], ["transaction-source", ...]
  "finance", // ["finance-cases", ...]
  "partner", // ["partners"], ["partner-accounts", ...]
  "daily-cash", // ["daily-cash", ...]
  "transfers", // ["transfers", ...]
  "rep-", // all Reports aggregates: rep-sales, rep-dues, rep-kisti, rep-inv, ...
  "installment", // ["installment-plans", ...], ["installment-plan-rows", ...], ["installment-partner-map", ...] — the legacy kisti list (0078); also covers any future ["installments", ...] key
  "expenses", // no such key yet — future-proofing
  "service-case", // ["service-cases", ...], ["service-case-events", ...]
  "policy", // ["policy-centre", ...], ["pos-active-policies", ...] is pos- (short-lived anyway)
  "pos-active-policies",
] as const;

/** True when the query holds money data (a sale/customer/stock/purchase/cash list or aggregate). */
export function isMoneyQueryKey(key: QueryKey): boolean {
  const first = key[0];
  return (
    typeof first === "string" && MONEY_QUERY_KEY_PREFIXES.some((prefix) => first.startsWith(prefix))
  );
}

// ---------------------------------------------------------------------------
// (b) Invalidation
// ---------------------------------------------------------------------------

/**
 * Mark every money-list query stale (active ones refetch immediately).
 * Called after any delete that touches money data, and by the Realtime
 * DELETE handler. Scoped to money queries on purpose: the old code called
 * qc.invalidateQueries() with no filter, which also refetched session and
 * master data on every delete.
 */
export function invalidateMoneyQueries(queryClient: QueryClient): Promise<void> {
  return queryClient.invalidateQueries({
    predicate: (query) => isMoneyQueryKey(query.queryKey),
  });
}

/**
 * Mark the queries of one page stale — the "Refresh from server" button in
 * a page header. `roots` are exact first key elements, e.g.
 * ["sales", "sales-partner-map", "partners"].
 */
export function invalidateQueryRoots(
  queryClient: QueryClient,
  roots: readonly string[],
): Promise<void> {
  return Promise.all(roots.map((root) => queryClient.invalidateQueries({ queryKey: [root] }))).then(
    () => undefined,
  );
}

// ---------------------------------------------------------------------------
// (a, continued) Persisted-restore filter
// ---------------------------------------------------------------------------

/**
 * Drop persisted money-list queries older than MONEY_CACHE_TTL_MS from a
 * restored client. The stock persister only knows one global maxAge (7
 * days, compared against the whole blob's save time), so __root.tsx wraps
 * its restoreClient with this filter to bound each money query by its own
 * dataUpdatedAt instead. Non-money queries pass through untouched, and a
 * money query with no fetch timestamp (nothing to show) is dropped.
 */
/**
 * The persisted cache belongs to the user who was signed in when it was
 * written. Signing out already clears it, but a session can also be
 * replaced without a sign-out (another cashier signs in on the shared
 * device, token swapped) — then the previous user's cached lists must not
 * be restored or kept. True only when both ids are known and differ: an
 * unknown owner (first run) or unknown current user (session still
 * loading) never triggers a wipe on its own.
 */
export function persistedCacheOwnerMismatch(
  cacheOwnerId: string | null | undefined,
  currentUserId: string | null | undefined,
): boolean {
  return !!cacheOwnerId && !!currentUserId && cacheOwnerId !== currentUserId;
}

export function dropStaleMoneyQueries(
  client: PersistedClient,
  now: number = Date.now(),
): PersistedClient {
  return {
    ...client,
    clientState: {
      ...client.clientState,
      queries: client.clientState.queries.filter((query) => {
        if (!isMoneyQueryKey(query.queryKey)) return true;
        return now - (query.state.dataUpdatedAt ?? 0) <= MONEY_CACHE_TTL_MS;
      }),
    },
  };
}
