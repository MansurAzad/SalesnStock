/**
 * Discount rows for the sale detail Payment section (0062 display fix).
 *
 * A partner-financed sale stores the same amount twice: `sales.discount`
 * (the effective catalogue discount, create_sale 0054) and
 * `sales.down_payment_discount` (the discount on the down payment,
 * create_partner_financed_sale 0030). For a normal partner sale they are
 * the same number, and the detail used to render both — "Discount" and
 * "Down-payment discount" — so a reader adding the lines got a total one
 * discount lower than the Total line. The money was never wrong (the
 * total is subtotal minus the discount once); the display was.
 *
 * The split mirrors receipt-math.ts: the down-payment discount is capped
 * at the stored discount, and whatever is left of it is a price
 * adjustment (line prices edited below catalogue). A cash sale has no
 * down-payment discount, so it keeps its plain "Discount" line.
 */
export type SaleDiscountRow = {
  label: string;
  value: number;
  reason?: string;
};

export function salePaymentDiscountRows(args: {
  discount: number;
  downPaymentDiscount: number;
  discountReason?: string | null;
}): SaleDiscountRow[] {
  const totalDiscount = Math.max(Number(args.discount) || 0, 0);
  const dpDiscount = Math.min(Math.max(Number(args.downPaymentDiscount) || 0, 0), totalDiscount);
  const reason = args.discountReason?.trim() ? args.discountReason.trim() : undefined;
  const withReason = (row: SaleDiscountRow): SaleDiscountRow =>
    reason === undefined ? row : { ...row, reason };
  if (dpDiscount > 0) {
    const rows: SaleDiscountRow[] = [];
    const priceAdjustment = totalDiscount - dpDiscount;
    if (priceAdjustment > 0) {
      rows.push({ label: "Price adjustment", value: priceAdjustment });
    }
    rows.push(withReason({ label: "Down-payment discount", value: dpDiscount }));
    return rows;
  }
  if (totalDiscount > 0) {
    return [withReason({ label: "Discount", value: totalDiscount })];
  }
  return [];
}
