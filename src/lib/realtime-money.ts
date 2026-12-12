import { useEffect } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { invalidateMoneyQueries } from "./query-invalidation";

/**
 * H-1 (audit §6/§8), fix (c) — Supabase Realtime subscriptions for the
 * money tables, completed in full-CRUD Phase 7 (plan §5.2.2).
 *
 * What used to be DELETE-only on 9 tables is now INSERT + UPDATE +
 * DELETE on all 20 money tables: an edit made on another device (or in
 * the SQL Editor) must reach an open list without a refresh, and a
 * single-table scope would leave derived numbers stale — an edited sale
 * also changes customer dues, stock counts and report aggregates, so
 * every event marks every money-list query stale, exactly like the
 * post-mutation invalidation in invalidateAfterCrud().
 *
 * LIVE SETUP: postgres_changes only fires for tables in the
 * `supabase_realtime` publication. Migration 0071 added all 20 tables
 * to the publication (idempotent DO blocks), so no manual SQL step is
 * needed after 0071 is applied. Until it is applied, this hook
 * subscribes but receives no events, and the lists fall back to the
 * 24-hour cache bound (fix (a)) plus mount-refetch and the manual
 * refresh button. Realtime honours RLS, so a user only receives events
 * for rows their role may read.
 */

/**
 * The 20 money tables (plan §5.2.1, migration 0071) — every table whose
 * rows are money entries or feed a money list/aggregate. This is the
 * single source of truth; useBossRealtime subscribes to the same list.
 */
export const REALTIME_MONEY_TABLES = [
  "sales",
  "sale_items",
  "customers",
  "inventory_items",
  "purchases",
  "purchase_items",
  "purchase_payments",
  "transactions",
  "finance_cases",
  "finance_partner_ledger",
  "expenses",
  "installments",
  "installment_plans",
  "daily_cash_records",
  "products",
  "suppliers",
  "service_cases",
  "stock_transfers",
  "transfer_items",
  "purchase_orders",
] as const;

/** Every change that must refresh the money lists — Phase 7 added INSERT/UPDATE. */
export const REALTIME_MONEY_EVENTS = ["INSERT", "UPDATE", "DELETE"] as const;

export const MONEY_REALTIME_CHANNEL = "erp-money-changes";

/**
 * Kept for the H-1 tests, which import the old name: the channel used
 * to carry DELETEs only and was named for them. It now carries all
 * three events; prefer MONEY_REALTIME_CHANNEL in new code.
 */
export const MONEY_DELETE_CHANNEL = MONEY_REALTIME_CHANNEL;

/**
 * Subscribe once (mounted in the root route) and invalidate the money
 * lists whenever a money row is inserted, updated or deleted anywhere.
 * The channel is removed on unmount. Takes the QueryClient from the
 * root route context so this hook does not depend on being rendered
 * inside the query provider.
 */
/** Burst window for coalescing realtime invalidations (see below). */
export const MONEY_REALTIME_DEBOUNCE_MS = 500;

/**
 * Coalescing scheduler: one money mutation fans out into many row events
 * (sale + items + ledger + stock …), and invalidating on every event made
 * every open list refetch repeatedly for a single change. The first event
 * opens a fixed 500ms window; further events inside it are absorbed, then
 * one invalidation runs. A fixed window (not a resetting debounce) bounds
 * the delay even under a continuous event stream.
 */
export function createMoneyInvalidationScheduler(
  queryClient: QueryClient,
  delayMs: number = MONEY_REALTIME_DEBOUNCE_MS,
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    schedule() {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        void invalidateMoneyQueries(queryClient);
      }, delayMs);
    },
    cancel() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}

export function useMoneyRealtime(queryClient: QueryClient): void {
  useEffect(() => {
    const scheduler = createMoneyInvalidationScheduler(queryClient);
    const channel = supabase.channel(MONEY_REALTIME_CHANNEL);
    for (const table of REALTIME_MONEY_TABLES) {
      for (const event of REALTIME_MONEY_EVENTS) {
        channel.on("postgres_changes", { event, schema: "public", table }, () => {
          scheduler.schedule();
        });
      }
    }
    channel.subscribe((status, err) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        console.warn(`[realtime-money] ${MONEY_REALTIME_CHANNEL} ${status}`, err);
      }
    });
    return () => {
      scheduler.cancel();
      void supabase.removeChannel(channel);
    };
  }, [queryClient]);
}
