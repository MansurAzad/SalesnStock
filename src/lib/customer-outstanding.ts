export type CustomerSaleLike = {
  id: string;
  total: number;
  paid: number;
  status?: string | null;
};

export type CustomerFinanceCaseLike = {
  sale_id: string | null;
  amount: number;
  status: string;
};

/**
 * Partner-financed portion of a customer's sales (H-9).
 *
 * A partner-financed sale's `total - paid` is money the partner owes the
 * showroom, not the customer — but the old outstanding formula counted it as
 * the customer's due, and settle_finance never touches `sales`, so it stayed
 * there forever. This splits it out per live (non-returned) sale:
 *
 * - `financed`: the partner's share of the sale, pending + settled. This is
 *   what the customer's outstanding must exclude: the customer never owed it,
 *   whether the partner has paid us yet or not.
 * - `owesUs`: the part still to collect from the partner (pending cases
 *   only). Once settle_finance records the receipt the partner owes nothing,
 *   even though the share stays excluded from the customer's due.
 *
 * Status set (pending + settled only): a reversed case's sale was returned,
 * so the sale is already out of the totals; a cancelled case means the
 * partner is off the hook for that share, so it falls back to the customer's
 * own due instead of vanishing silently. Each sale's share is capped at
 * `total - paid`, so an edited case amount (M-3) or several cases on one sale
 * can never subtract more than the sale's unpaid balance.
 */
export function partnerReceivable(
  sales: CustomerSaleLike[],
  cases: CustomerFinanceCaseLike[],
): { financed: number; owesUs: number } {
  let financed = 0;
  let owesUs = 0;
  for (const sale of sales) {
    if (sale.status === "returned") continue;
    const headroom = Math.max(0, Number(sale.total) - Number(sale.paid));
    if (headroom === 0) continue;
    const saleCases = cases.filter((c) => c.sale_id === sale.id);
    const settledForSale = Math.min(
      saleCases.filter((c) => c.status === "settled").reduce((sum, c) => sum + Number(c.amount), 0),
      headroom,
    );
    const pendingForSale = Math.min(
      saleCases.filter((c) => c.status === "pending").reduce((sum, c) => sum + Number(c.amount), 0),
      headroom - settledForSale,
    );
    financed += settledForSale + pendingForSale;
    owesUs += pendingForSale;
  }
  return { financed, owesUs };
}

/**
 * What the customer themself still owes. This is the same definition Reports
 * `customer_dues` (0020) uses — legacy kisti dues only — so the customer page
 * and the Reports "Who owes what" list now agree; the partner's share is
 * shown separately and never lands in this number (decision A).
 */
export function customerOutstanding(
  totalBought: number,
  totalPaid: number,
  kistiPaid: number,
  partnerFinanced: number,
): number {
  return Math.max(0, totalBought - totalPaid - kistiPaid - partnerFinanced);
}
