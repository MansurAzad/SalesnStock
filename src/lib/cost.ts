import { useQuery } from "@tanstack/react-query";
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";

/**
 * Cost-price masking, client side (migration 0091).
 *
 * The server revokes column SELECT on inventory_items.purchase_price and
 * products.purchase_price from `authenticated`, so any direct select of
 * that column — or `select *` on either table — errors for every signed-in
 * user. Cost is readable only through the SECURITY DEFINER RPCs
 * inventory_item_costs / product_costs, which return rows only when the
 * caller holds a can_see_cost role and an empty set otherwise, and
 * item_below_cost, which answers a boolean and reveals no amount.
 *
 * Rules for callers:
 * - Never put purchase_price in a .select() string. Select the row id and
 *   merge the cost in with the fetchers below.
 * - Only call the cost fetchers (and only render cost/profit) when
 *   canSeeCost(roles) is true. The RPCs are safe to call regardless —
 *   they return nothing for other roles — but skipping the call keeps
 *   branch-staff devices from ever requesting cost data.
 * - Writing purchase_price (product create/edit) is unaffected: INSERT /
 *   UPDATE on the column stays granted.
 */

/** Roles the server's can_see_cost() accepts (migration 0091). */
export const COST_ROLES = [
  "super_admin",
  "dealer_admin",
  "dealer_manager",
  "accountant",
  "auditor",
  "owner",
] as const;

/** Client mirror of public.can_see_cost — display gating only. */
export function canSeeCost(roles: readonly string[] | null | undefined): boolean {
  return !!roles && roles.some((role) => (COST_ROLES as readonly string[]).includes(role));
}

// The generated Database type does not include the 0091 RPCs yet, so the
// typed client's .rpc() would reject them at compile time. The untyped
// handle accepts any function name (same pattern as full-crud-phase1..6);
// drop the cast after the types are regenerated post-apply.
const db = supabase as unknown as SupabaseClient;

/** Ids per RPC call — keeps request bodies bounded on month/year reports. */
const CHUNK = 500;

async function fetchCosts(
  rpc: "inventory_item_costs" | "product_costs",
  ids: readonly (string | null | undefined)[],
  client?: SupabaseClient,
): Promise<Map<string, number>> {
  const unique = [...new Set(ids.filter((id): id is string => !!id))];
  const out = new Map<string, number>();
  const handle = client ?? db;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const { data, error } = await handle.rpc(rpc, { _ids: unique.slice(i, i + CHUNK) });
    if (error) throw new Error(error.message);
    for (const row of (data ?? []) as { id: string; purchase_price: number | string }[]) {
      out.set(row.id, Number(row.purchase_price));
    }
  }
  return out;
}

/**
 * inventory_items.id → purchase_price for the given items. Empty map when
 * the caller may not see cost (the RPC returns no rows) — merge code can
 * treat "absent" as "not shown", never as zero cost, wherever the
 * distinction matters.
 */
export function fetchItemCosts(
  ids: readonly (string | null | undefined)[],
  client?: SupabaseClient,
): Promise<Map<string, number>> {
  return fetchCosts("inventory_item_costs", ids, client);
}

/** products.id → purchase_price (dealer price) for the given products. */
export function fetchProductCosts(
  ids: readonly (string | null | undefined)[],
  client?: SupabaseClient,
): Promise<Map<string, number>> {
  return fetchCosts("product_costs", ids, client);
}

/**
 * POS below-cost check without revealing cost: true when `price` is below
 * the item's purchase price. Callable by any authenticated user; the
 * answer is one boolean. Throws on RPC error — callers decide whether to
 * fail open (the sale RPC re-checks server-side) or closed.
 */
export async function itemBelowCost(itemId: string, price: number): Promise<boolean> {
  const { data, error } = await db.rpc("item_below_cost", { _item: itemId, _price: price });
  if (error) throw new Error(error.message);
  return data === true;
}

/**
 * Merge fetched costs into rows that carry an `id`, producing the
 * purchase_price field the pre-0091 selects used to return. Rows whose id
 * is absent from the map get `purchase_price: undefined` (cost not
 * visible), so renderers must gate on canSeeCost rather than printing ৳0.
 */
export function mergeCosts<T extends { id: string }>(
  rows: readonly T[],
  costs: ReadonlyMap<string, number>,
): (T & { purchase_price: number | undefined })[] {
  return rows.map((row) => ({ ...row, purchase_price: costs.get(row.id) }));
}

/**
 * Product costs as a query, for components that list products via
 * useProducts (which no longer carries purchase_price). Disabled — and
 * therefore empty — unless `enabled` (pass canSeeCost(me?.roles)).
 * The query key carries the id set, so a different product list refetches
 * instead of serving another list's costs.
 */
export function useProductCosts(ids: readonly string[], enabled: boolean) {
  const key = [...new Set(ids)].sort().join(",");
  return useQuery({
    queryKey: ["product-costs", key],
    enabled: enabled && key.length > 0,
    queryFn: () => fetchProductCosts(key.split(",")),
  });
}

/** Item-cost twin of useProductCosts, for IMEI lists. */
export function useItemCosts(ids: readonly string[], enabled: boolean) {
  const key = [...new Set(ids)].sort().join(",");
  return useQuery({
    queryKey: ["item-costs", key],
    enabled: enabled && key.length > 0,
    queryFn: () => fetchItemCosts(key.split(",")),
  });
}
