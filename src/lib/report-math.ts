/**
 * Shared report maths (reports/profit audit 2027-01-02).
 *
 * Money semantics, everywhere:
 * - sales.subtotal is GROSS, discount applies ONCE,
 *   total = subtotal - discount.
 * - Partner sale identity: paid + partner + dp_due = total
 *   (Xiaomi: subtotal 24,000, discount 1,000, total 23,000,
 *   paid/down-payment-paid 2,800, partner 20,200).
 * - sale_items.price is the LINE TOTAL already net of the invoice
 *   discount share — never multiply it by qty, never subtract the
 *   invoice discount from it again.
 * - Quantity / button-phone / accessory lines carry qty and
 *   unit_cost on the line, item_id null, product_id direct.
 *   Cost = unit_cost * qty, units = qty (not 1 row).
 */

export type ReportProductRef =
  | {
      brand?: string | null;
      model?: string | null;
      variant?: string | null;
      kind?: string | null;
      tracking_mode?: string | null;
      sale_price?: number | string | null | undefined;
    }
  | null
  | undefined;

export type ReportSaleItem = {
  price?: number | string | null | undefined;
  qty?: number | string | null | undefined;
  unit_cost?: number | string | null | undefined;
  item_id?: string | null | undefined;
  product_id?: string | null | undefined;
  products?: ReportProductRef;
  inventory_items?:
    | {
        id?: string | null | undefined;
        imei?: string | null | undefined;
        purchase_price?: number | string | null | undefined;
        products?: ReportProductRef;
      }
    | null
    | undefined;
};

/** Pieces on a sale line: quantity lines carry qty, IMEI lines are 1. */
export function lineQty(item: { qty?: number | string | null | undefined }): number {
  const q = Number(item?.qty ?? 1);
  return Number.isFinite(q) && q > 0 ? q : 1;
}

/** True for quantity/button/accessory lines (no IMEI item). */
export function isQuantityLine(item: ReportSaleItem): boolean {
  if (!item || item.item_id || item.inventory_items?.id) return false;
  // Legacy/partial rows carrying an IMEI cost are IMEI lines.
  if (item.inventory_items?.purchase_price != null) return false;
  return Boolean(item.product_id || item.unit_cost != null || lineQty(item) > 1);
}

/**
 * Line cost. Quantity line: unit_cost * qty. IMEI line: the item's
 * purchase price (explicit override wins, e.g. cost-RPC values).
 * Unknown cost is 0 — callers flag it via isZeroCostLine.
 */
export function lineCost(item: ReportSaleItem, imeiCostOverride?: number | null): number {
  if (isQuantityLine(item)) {
    return (Number(item.unit_cost ?? 0) || 0) * lineQty(item);
  }
  if (imeiCostOverride != null) return Number(imeiCostOverride) || 0;
  return Number(item.inventory_items?.purchase_price ?? 0) || 0;
}

/** Sold line whose cost is unknown/zero — profit is overstated. */
export function isZeroCostLine(item: ReportSaleItem, imeiCostOverride?: number | null): boolean {
  return lineCost(item, imeiCostOverride) <= 0;
}

export function productLabel(p: ReportProductRef): string {
  if (!p) return "";
  return [p.brand, p.model, p.variant].filter(Boolean).join(" ").trim();
}

/** Product label for a line: direct product wins, else IMEI product. */
export function lineProductLabel(item: ReportSaleItem): string {
  return productLabel(item?.products) || productLabel(item?.inventory_items?.products) || "—";
}

export function lineBrand(item: ReportSaleItem): string {
  return item?.products?.brand ?? item?.inventory_items?.products?.brand ?? "";
}

/**
 * Allocate the invoice discount across lines for DISPLAY only.
 * Line prices are already net, so the allocated share is shown in
 * the Discount column but must NOT be subtracted again from profit.
 * Shares are proportional to net line price and sum to the invoice
 * discount (last line absorbs rounding).
 */
export function allocateInvoiceDiscount(
  linePrices: readonly number[],
  invoiceDiscount: number,
): number[] {
  const discount = Math.max(Number(invoiceDiscount) || 0, 0);
  const weights = linePrices.map((p) => Math.max(Number(p) || 0, 0));
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  if (discount <= 0 || weights.length === 0) return weights.map(() => 0);
  if (totalWeight <= 0) {
    // No price weight: put it all on the first line.
    return weights.map((_, i) => (i === 0 ? discount : 0));
  }
  const shares = weights.map((w) => Math.round((discount * w) / totalWeight));
  const drift = discount - shares.reduce((a, b) => a + b, 0);
  const last = shares.length - 1;
  shares[last] = Math.max((shares[last] ?? 0) + drift, 0);
  return shares;
}

export type PartnerCapCase = {
  sale_id?: string | null;
  amount?: number | null;
  status?: string | null;
  sales?: {
    total?: number | null;
    paid?: number | null;
    status?: string | null;
  } | null;
};

/**
 * Partner pending receivable, capped per sale at total - paid and
 * shared across that sale's pending cases. Returned sales are 0.
 * Cases without linked-sale info keep the legacy uncapped sum so
 * older callers/tests that never fetched the sale still work.
 */
export function cappedPartnerPending(
  cases: readonly PartnerCapCase[],
  statuses: readonly string[] = ["pending"],
): { amount: number; count: number } {
  const bySale = new Map<string, { pending: number; cap: number }>();
  let amount = 0;
  let count = 0;
  for (const c of cases) {
    if (!statuses.includes(c.status ?? "")) continue;
    count += 1;
    const amt = Number(c.amount ?? 0) || 0;
    if (!c.sale_id || !c.sales) {
      amount += amt;
      continue;
    }
    if (c.sales.status === "returned") continue;
    const cap = Math.max((Number(c.sales.total ?? 0) || 0) - (Number(c.sales.paid ?? 0) || 0), 0);
    const entry = bySale.get(c.sale_id) ?? { pending: 0, cap };
    entry.pending += amt;
    entry.cap = Math.min(entry.cap, cap);
    bySale.set(c.sale_id, entry);
  }
  for (const e of bySale.values()) amount += Math.min(e.pending, e.cap);
  return { amount, count };
}

/** Per-sale partner receivable map (pending, capped, returned = 0). */
export function partnerDueBySale(cases: readonly PartnerCapCase[]): Map<string, number> {
  const bySale = new Map<string, { pending: number; cap: number }>();
  for (const c of cases) {
    if (c.status !== "pending" || !c.sale_id) continue;
    if (c.sales?.status === "returned") continue;
    const cap = c.sales
      ? Math.max((Number(c.sales.total ?? 0) || 0) - (Number(c.sales.paid ?? 0) || 0), 0)
      : Number.POSITIVE_INFINITY;
    const entry = bySale.get(c.sale_id) ?? { pending: 0, cap };
    entry.pending += Number(c.amount ?? 0) || 0;
    entry.cap = Math.min(entry.cap, cap);
    bySale.set(c.sale_id, entry);
  }
  const out = new Map<string, number>();
  for (const [id, e] of bySale) out.set(id, Math.min(e.pending, e.cap));
  return out;
}

export type SaleKind = "cash" | "partner" | "kisti" | "due" | "retailer";

/**
 * Cash-bucket classification. customer_credit is বাকি (due),
 * retailer_credit is retailer — neither is cash. A cancelled or
 * reversed finance case does NOT make the sale a partner sale:
 * only pending/settled cases count.
 */
export function saleKindFor(
  saleType: string | null | undefined,
  hasLivePartnerCase: boolean,
): SaleKind {
  if (hasLivePartnerCase) return "partner";
  if (saleType === "customer_credit") return "due";
  if (saleType === "retailer_credit") return "retailer";
  if (saleType === "installment") return "kisti";
  return "cash";
}

/** Sale ids with a live (pending/settled) finance case. */
export function livePartnerSaleIds(
  cases: readonly { sale_id?: string | null; status?: string | null }[],
): Set<string> {
  const ids = new Set<string>();
  for (const c of cases) {
    if (c.sale_id && (c.status === "pending" || c.status === "settled")) {
      ids.add(c.sale_id);
    }
  }
  return ids;
}

/**
 * Latest live partner per sale (pending/settled only; cancelled /
 * reversed cases never win, newest created_at wins).
 */
export function latestPartnerBySale<
  T extends {
    sale_id?: string | null;
    status?: string | null;
    created_at?: string | null;
  },
>(cases: readonly T[]): Map<string, T> {
  const sorted = [...cases]
    .filter((c) => c.sale_id && (c.status === "pending" || c.status === "settled"))
    .sort((a, b) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")));
  const map = new Map<string, T>();
  for (const c of sorted) map.set(c.sale_id as string, c);
  return map;
}

/**
 * Down-payment gross for the sales detail: what the customer owed
 * at the counter before discount. paid rises as dp-due is
 * collected and open dp-due falls by the same amount, so
 * gross = paid + discount + open dp_due holds throughout.
 */
export function downPaymentGross(paid: number, discount: number, openDpDue: number): number {
  return (Number(paid) || 0) + (Number(discount) || 0) + Math.max(Number(openDpDue) || 0, 0);
}

/** Human label for a sale_type (owner register / exports). */
export function saleTypeLabel(saleType: string | null | undefined): string {
  switch (saleType) {
    case "cash":
      return "Cash";
    case "installment":
      return "Installment (kisti)";
    case "customer_credit":
      return "Customer due (বাকি)";
    case "retailer_credit":
      return "Retailer credit";
    default:
      return saleType ?? "";
  }
}
