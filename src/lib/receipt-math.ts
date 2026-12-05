/**
 * Discount rows for the printed receipt (L-4).
 *
 * The rows must add up: Subtotal + discount rows = Total. The only number
 * that guarantees that is the gap itself, `subtotal - total`. The old code
 * split it as `max(sales.discount - down_payment_discount, 0)` for the price
 * adjustment, but `sales.discount` is the *effective* catalogue discount
 * (`greatest(list_sub - tot, 0)` in create_sale, 0017:186-190) — it is 0 when
 * the till prices were edited above catalogue, while the down-payment
 * discount the customer actually got is still real. The rows then summed to
 * `Total - down_payment_discount` (e.g. ৳500 short) while the Total line
 * still showed `Total`.
 *
 * Deriving the split from the gap fixes it in both directions: the
 * down-payment discount is capped at the gap (it can never exceed the
 * discount the receipt actually shows), and whatever is left of the gap is
 * the price adjustment. `sales.total` / `sales.paid` were never wrong —
 * this is display-only.
 */
export type ReceiptDiscountRow = [string, number];

export function receiptDiscountRows(args: {
  saleType: string;
  subtotal: number;
  total: number;
  downPaymentDiscount: number;
}): ReceiptDiscountRow[] {
  const totalDiscount = Math.max(Number(args.subtotal) - Number(args.total), 0);
  if (args.saleType === "cash") {
    return [["Discount", -totalDiscount || 0]];
  }
  const dpDiscount = Math.min(Math.max(Number(args.downPaymentDiscount), 0), totalDiscount);
  const priceAdjustment = totalDiscount - dpDiscount;
  const rows: ReceiptDiscountRow[] = [];
  if (priceAdjustment > 0) rows.push(["Price adjustment", -priceAdjustment]);
  rows.push(["Down payment discount", -dpDiscount || 0]);
  return rows;
}
