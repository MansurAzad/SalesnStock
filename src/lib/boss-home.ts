import { supabase } from "@/integrations/supabase/client";
import { dhakaDayEndIso, dhakaDayStartIso } from "@/lib/date";
import { fetchAllPages } from "@/lib/paginated-query";
import {
  aggregateDailySales,
  mergeSaleItemCosts,
  type BossBranch,
  type DailySaleRow,
  type DailySalesSummary,
} from "@/lib/boss-daily";
import type { PartnerCaseRow } from "@/lib/sales-breakdown";

/**
 * Boss dashboard — home grid data (Worker 2).
 *
 * Direct Supabase reads held in plain component state, never useQuery /
 * the persisted TanStack cache — the same rule as src/lib/boss-daily.ts
 * (audit H-1: the IndexedDB-persisted cache can serve last week's money
 * rows as today's). Branch list comes from src/lib/boss-daily.ts
 * (fetchBossBranches).
 *
 * All day boundaries are Dhaka calendar days (M-8).
 */

export type BranchToday = {
  branch: BossBranch;
  /** Today's sales for this branch (aggregateDailySales — same maths as the daily screens). */
  sales: DailySalesSummary;
};

/** One direct query for every branch's sales today; grouping happens in memory. */
export async function fetchTodaySales(
  date: string,
): Promise<(DailySaleRow & { branch_id: string })[]> {
  const rows = await fetchAllPages(
    supabase
      .from("sales")
      .select(
        "id,branch_id,total,paid,status,sale_items(price,qty,unit_cost,item_id,product_id,products(brand,model,variant),inventory_items(id,products(brand,model,variant)))",
      )
      .gte("created_at", dhakaDayStartIso(date))
      .lte("created_at", dhakaDayEndIso(date)),
    1000,
    { tiebreaker: "id" },
  );
  // IMEI costs via the cost RPC; quantity lines carry unit_cost.
  return mergeSaleItemCosts(rows as unknown as (DailySaleRow & { branch_id: string })[]);
}

/** Finance cases for today's sales, for the partner split. */
export async function fetchTodayCases(saleIds: readonly string[]): Promise<PartnerCaseRow[]> {
  if (saleIds.length === 0) return [];
  const rows = await fetchAllPages(
    supabase
      .from("finance_cases")
      .select("id,sale_id,amount,status,created_at,settled_at")
      .in("sale_id", [...saleIds]),
    1000,
    { tiebreaker: "id" },
  );
  return rows as unknown as PartnerCaseRow[];
}

/** Per-branch today totals, in the same order as `branches` (dealer house first). */
export function todayTotalsByBranch(
  branches: readonly BossBranch[],
  rows: readonly (DailySaleRow & { branch_id: string })[],
  cases?: readonly PartnerCaseRow[],
): BranchToday[] {
  const branchOf = new Map(rows.map((r) => [r.id, r.branch_id]));
  return branches.map((branch) => ({
    branch,
    sales: aggregateDailySales(
      rows.filter((r) => r.branch_id === branch.id),
      (cases ?? []).filter((c) => branchOf.get(c.sale_id ?? "") === branch.id),
    ),
  }));
}

/** All branches' today totals combined, for the one line above the grid. */
export function combinedTodayTotals(list: readonly BranchToday[]): DailySalesSummary {
  return list.reduce<DailySalesSummary>(
    (acc, b) => ({
      total: acc.total + b.sales.total,
      paid: acc.paid + b.sales.paid,
      receivable: acc.receivable + b.sales.receivable,
      count: acc.count + b.sales.count,
      phones: acc.phones + b.sales.phones,
      cogs: acc.cogs + b.sales.cogs,
      zeroCostUnits: acc.zeroCostUnits + b.sales.zeroCostUnits,
    }),
    { total: 0, paid: 0, receivable: 0, count: 0, phones: 0, cogs: 0, zeroCostUnits: 0 },
  );
}
