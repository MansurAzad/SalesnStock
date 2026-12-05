/**
 * H-6 — Net-sales breakdown (audit §8 H-6).
 *
 * Dashboard and Reports count the FULL net price of partner sales, but
 * create_sale writes only `paid` (the discounted down payment) into the
 * cash book; the partner receivable only lands there later, via
 * settle_finance. So a ৳15,490 partner sale with a ৳5,000 DP shows
 * +৳15,490 on Dashboard/Reports but +৳5,000 in Accounts — a ৳10,490
 * unexplained gap. This is display + labelling only: no money logic
 * changes. The breakdown keeps the headline total (which INCLUDES
 * partner receivables) and splits it into what was actually collected
 * and what is still owed by partners, so the Accounts figure can be
 * reconciled against the Dashboard/Reports figure by eye.
 */

/** One sale row as the Dashboard / Reports queries return it. */
export type NetSaleRow = {
  total: number | string;
  paid: number | string;
  status: string;
};

export type NetSalesBreakdown = {
  /** Σ total over non-returned sales — includes partner receivables. */
  total: number;
  /** Σ paid — cash / down payments actually collected. */
  paid: number;
  /** Σ (total − paid) — still owed by finance partners. */
  receivable: number;
  /** Number of non-returned sales counted. */
  count: number;
};

/**
 * Split a set of sales into collected vs partner-receivable. Returned
 * sales are excluded from every figure, matching the `status <>
 * 'returned'` filter the Dashboard and Reports queries already apply.
 */
export function netSalesBreakdown(sales: readonly NetSaleRow[]): NetSalesBreakdown {
  const active = sales.filter((s) => s.status !== "returned");
  const total = active.reduce((a, s) => a + Number(s.total), 0);
  const paid = active.reduce((a, s) => a + Number(s.paid), 0);
  return { total, paid, receivable: total - paid, count: active.length };
}
