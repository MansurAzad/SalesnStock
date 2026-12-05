import { useEffect } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { invalidateMoneyQueries } from "./query-invalidation";

/**
 * H-1 (audit §6/§8), fix (c): Supabase Realtime DELETE subscriptions for
 * the money tables. Invalidation alone (fix (b)) only covers deletes made
 * inside this app; a row deleted in the SQL Editor or on another device
 * fires no mutation here, so without this the lists could show it until
 * the next refetch. A DELETE event on any of these tables marks every
 * money-list query stale — a deleted sale also changes customer dues,
 * stock counts and report aggregates, so scoping the invalidation to one
 * table's own list would leave the derived numbers stale.
 *
 * Only DELETE is subscribed: INSERT/UPDATE freshness on other devices is
 * pre-existing behaviour and out of scope for H-1.
 *
 * LIVE SETUP REQUIRED — postgres_changes only fires for tables in the
 * `supabase_realtime` publication, and no migration enables that (H-1
 * forbids migrations in this round). Run once in the Supabase SQL Editor:
 *
 *   alter publication supabase_realtime add table
 *     sales, customers, inventory_items, purchases, purchase_payments,
 *     transactions, finance_cases, products, suppliers;
 *
 * Until that runs, this hook subscribes but receives no events, and the
 * lists fall back to the 24-hour cache bound (fix (a)) plus mount-refetch
 * and the manual refresh button. Realtime honours RLS, so a user only
 * receives DELETEs for rows their role may read.
 */

/** Money tables whose DELETE must clear the money lists on every device. */
export const REALTIME_MONEY_TABLES = [
  "sales",
  "customers",
  "inventory_items",
  "purchases",
  "purchase_payments",
  "transactions",
  "finance_cases",
  "products",
  "suppliers",
] as const;

export const MONEY_DELETE_CHANNEL = "erp-money-deletes";

/**
 * Subscribe once (mounted in the root route) and invalidate the money
 * lists whenever a money row is deleted anywhere. The channel is removed
 * on unmount. Takes the QueryClient from the root route context so this
 * hook does not depend on being rendered inside the query provider.
 */
export function useMoneyRealtime(queryClient: QueryClient): void {
  useEffect(() => {
    const channel = supabase.channel(MONEY_DELETE_CHANNEL);
    for (const table of REALTIME_MONEY_TABLES) {
      channel.on("postgres_changes", { event: "DELETE", schema: "public", table }, () => {
        void invalidateMoneyQueries(queryClient);
      });
    }
    channel.subscribe((status, err) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        console.warn(`[realtime-money] ${MONEY_DELETE_CHANNEL} ${status}`, err);
      }
    });
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [queryClient]);
}
