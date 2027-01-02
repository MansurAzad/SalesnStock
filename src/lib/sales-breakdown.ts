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
  id?: string;
  total: number | string;
  paid: number | string;
  status: string;
};

export type PartnerCaseRow = {
  sale_id: string | null;
  amount: number | string;
  status: string;
};

export type NetSalesBreakdown = {
  /** Σ total over non-returned sales — includes partner receivables. */
  total: number;
  /**
   * Collected against these sales whenever it arrived:
   * paidAtSale + settled partner receipts. A partner settlement
   * that lands AFTER the sale period is included here — this is
   * NOT "cash collected in the period" (that is the cash-book
   * money-in figure). Label it as such wherever shown.
   */
  paid: number;
  /** Σ sales.paid — down payments / cash taken at sale time. */
  paidAtSale: number;
  /** Pending partner cases for these sales — still owed by partners.
   * Settled cases are collected, never receivable (2026-12-15 fix:
   * Dashboard counted 2 settled Honor cases, ৳30,348, as still owed). */
  receivable: number;
  /** Settled partner receipts included in `paid`. */
  settled: number;
  /** Remainder owed by customers (kisti / partial cash), not partners. */
  otherDue: number;
  /** Number of non-returned sales counted. */
  count: number;
};

/**
 * Split a set of sales into collected vs partner-receivable. Returned
 * sales are excluded from every figure, matching the `status <>
 * 'returned'` filter the Dashboard and Reports queries already apply.
 */
export function netSalesBreakdown(
  sales: readonly NetSaleRow[],
  cases?: readonly PartnerCaseRow[],
): NetSalesBreakdown {
  const active = sales.filter((s) => s.status !== "returned");
  const total = active.reduce((a, s) => a + Number(s.total), 0);
  const paidAtSale = active.reduce((a, s) => a + Number(s.paid), 0);
  if (!cases) {
    // Legacy callers that only need the headline total.
    return {
      total,
      paid: paidAtSale,
      paidAtSale,
      receivable: total - paidAtSale,
      settled: 0,
      otherDue: 0,
      count: active.length,
    };
  }
  // Cap each sale's cases at total − paid (down payment already taken),
  // pending → receivable, settled → collected. Cancelled/reversed: neither.
  const capLeft = new Map<string, number>();
  for (const sale of active) {
    if (sale.id) capLeft.set(sale.id, Math.max(Number(sale.total) - Number(sale.paid), 0));
  }
  let receivable = 0;
  let settled = 0;
  for (const c of cases) {
    if (!c.sale_id || (c.status !== "pending" && c.status !== "settled")) continue;
    const left = capLeft.get(c.sale_id);
    if (left === undefined) continue;
    const take = Math.min(Math.max(Number(c.amount), 0), left);
    capLeft.set(c.sale_id, left - take);
    if (c.status === "pending") receivable += take;
    else settled += take;
  }
  const paid = paidAtSale + settled;
  return {
    total,
    paid,
    paidAtSale,
    receivable,
    settled,
    otherDue: Math.max(total - paid - receivable, 0),
    count: active.length,
  };
}
