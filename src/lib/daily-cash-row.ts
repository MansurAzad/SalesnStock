/**
 * One row out of daily_cash_reconciliation, whatever shape PostgREST
 * hands back.
 *
 * The canonical function RETURNS TABLE, so supabase-js gives an array
 * and the day book is data[0]. Live on 2026-12-14 the Daily Cash card
 * instead got a result with no [0] ("The day book came back empty for
 * this branch") for a Super Admin with a branch selected — a
 * non-setof / leftover-overload variant answering as a single object
 * reads exactly like that. Migration 0096 repairs the database side
 * (one canonical overload); this normalizer makes the client read
 * either shape as the one row, so the card can never blank on shape
 * alone. A truly empty result still returns null and the caller
 * surfaces it as an error with Retry.
 */
export function dailyCashRow<T extends { opening_cash: unknown }>(
  data: T[] | T | null | undefined,
): T | null {
  if (Array.isArray(data)) return data[0] ?? null;
  if (data && typeof data === "object" && "opening_cash" in data) return data;
  return null;
}
