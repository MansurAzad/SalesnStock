/**
 * POS discount-limit mirror (L-5) and the below-cost warning (L-21).
 */

/** Postgres `round(x, 2)` on a non-negative amount. */
export function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Mirror of the server's discount-limit check — the server stays the final
 * authority at checkout, this copy only stops the POS misleading the user
 * into an extra approval round-trip or a false rejection.
 *
 * - Cash sale (`create_sale`, 0017:186-200): the *effective* discount
 *   (`list_sub - total`, so an edited line price counts as a discount too)
 *   is capped against the catalogue subtotal: `list_sub * maxpct / 100`.
 * - Partner-financed sale (`create_partner_financed_sale`, 0030:109-118):
 *   the down-payment discount is ALSO capped against the down payment
 *   itself (`down_payment * maxpct / 100`), and the call then delegates to
 *   `create_sale`, so the effective-discount-vs-list-subtotal check applies
 *   on top. Both limits bind — approval is needed when either is exceeded.
 *
 * The old POS code compared the effective discount against the
 * down-payment limit for partner sales, which was wrong both ways: it
 * demanded a manager when line prices were edited down (effective discount
 * above the down-payment limit but inside the list limit), and it waved
 * through a down-payment discount above its own limit when line prices were
 * edited up (effective discount near zero).
 */
export function posDiscountNeedsApproval(args: {
  saleType: "cash" | "installment";
  /** The discount the user typed (cash) / the down-payment discount (partner). */
  discountAmount: number;
  /** `max(listSubtotal - total, 0)` — the server's effective discount. */
  effectiveDiscount: number;
  listSubtotal: number;
  baseDownPayment: number;
  maxDiscountPct: number;
  belowCost: boolean;
}): boolean {
  const listLimit = roundMoney((args.listSubtotal * args.maxDiscountPct) / 100);
  if (args.saleType === "installment") {
    const downPaymentLimit = roundMoney((args.baseDownPayment * args.maxDiscountPct) / 100);
    return (
      args.discountAmount > downPaymentLimit || args.effectiveDiscount > listLimit || args.belowCost
    );
  }
  return args.effectiveDiscount > listLimit || args.belowCost;
}

/**
 * Below-cost warning (L-21). What the shop paid for a handset is HQ-only
 * knowledge — the Inventory cost column is gated on `me?.isHq`, and a
 * `sales` user must not be able to read the cost off this warning by
 * edging the price down. Non-HQ roles get the generic wording with no
 * amount; HQ keeps the amount, as before.
 */
export function belowCostMessage(isHq: boolean, formattedCost: string): string {
  return isHq
    ? `This price is below what the shop paid (${formattedCost}) — a reason is required.`
    : "This price is below what the shop paid — a reason is required, and a manager has to complete the sale.";
}
