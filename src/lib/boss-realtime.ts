import { useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { REALTIME_MONEY_EVENTS, REALTIME_MONEY_TABLES } from "./realtime-money";

/**
 * Full-CRUD Phase 7 (plan §5.2.4): the boss and manager pages do not use
 * useQuery — they read Supabase directly into component state, so
 * invalidateMoneyQueries() cannot reach them. This hook is their
 * equivalent: it subscribes to the same 20 money tables ×
 * INSERT/UPDATE/DELETE as useMoneyRealtime, on its own channel, and
 * bumps a refreshToken whenever any money row changes anywhere. The
 * page passes the token into its fetch effects (as a silent-refresh
 * trigger), so an edit made on another device updates the owner
 * dashboard and the manager's own-shop report without a refresh.
 *
 * Returns 0 until the first money change; pages treat 0 as "initial
 * load" and > 0 as "silent refresh" (no loading spinner). When
 * `enabled` is false (role not allowed, or no branch assigned) no
 * channel is opened and the token stays 0.
 */

export const BOSS_REALTIME_CHANNEL = "erp-boss-money";

/** C-M8: a burst of money events (one sale writes many rows) must
 * coalesce into ONE refresh, 1s after the last event. */
export const BOSS_REALTIME_DEBOUNCE_MS = 1000;

export function useBossRealtime(enabled: boolean): number {
  const [refreshToken, setRefreshToken] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const bump = () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        timer.current = null;
        setRefreshToken((n) => n + 1);
      }, BOSS_REALTIME_DEBOUNCE_MS);
    };
    const channel = supabase.channel(BOSS_REALTIME_CHANNEL);
    for (const table of REALTIME_MONEY_TABLES) {
      for (const event of REALTIME_MONEY_EVENTS) {
        channel.on("postgres_changes", { event, schema: "public", table }, bump);
      }
    }
    channel.subscribe((status, err) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        console.warn(`[boss-realtime] ${BOSS_REALTIME_CHANNEL} ${status}`, err);
      }
    });
    return () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      void supabase.removeChannel(channel);
    };
  }, [enabled]);
  return refreshToken;
}
