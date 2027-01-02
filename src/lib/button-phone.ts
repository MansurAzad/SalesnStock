/**
 * Button phone (IMEI ছাড়া) — quantity-tracked phones.
 *
 * A button/feature phone has an IMEI physically, but the owner
 * sells them fast without IMEI accounting or scanning anywhere:
 * adding/purchasing, SR issue, selling, returning. Products marked
 * tracking_mode='quantity' (kind stays 'phone') move quantity-wise
 * on the accessory quantity ledger (migration 0128). IMEI phones
 * are unchanged.
 */
export type TrackingMode = "imei" | "quantity";

/**
 * Who may see the button-phone (IMEI ছাড়া) sections (owner,
 * 2027-01-02): Central Dealer House accounts and SRs only, plus
 * Super Admin / Dealer Admin / Dealer Manager oversight. Brand
 * showroom managers/sales never see the section. Server RPCs
 * enforce the same rule for button-phone lines (migration 0133);
 * accessory quantity lines are unaffected.
 */
export const BUTTON_PHONE_ROLES = ["super_admin", "dealer_admin", "dealer_manager", "sr"] as const;

export function canSeeButtonPhoneSection(
  roles: readonly string[] | null | undefined,
  ownBranchId: string | null | undefined,
  branches: readonly { id: string; is_dealer_house?: boolean | null }[],
): boolean {
  if ((roles ?? []).some((r) => (BUTTON_PHONE_ROLES as readonly string[]).includes(r))) {
    return true;
  }
  return !!ownBranchId && branches.some((b) => b.id === ownBranchId && !!b.is_dealer_house);
}

/**
 * POS fast-sale card additionally needs the selected branch to be
 * the Dealer House (a showroom context never shows it), unless the
 * signed-in account is an SR.
 */
export function canSeeButtonPhonePosCard(
  roles: readonly string[] | null | undefined,
  selectedBranchId: string | null | undefined,
  branches: readonly { id: string; is_dealer_house?: boolean | null }[],
): boolean {
  if ((roles ?? []).includes("sr")) return true;
  return (
    !!selectedBranchId && branches.some((b) => b.id === selectedBranchId && !!b.is_dealer_house)
  );
}

export function isButtonPhone(p: { kind?: string | null; tracking_mode?: string | null }): boolean {
  return p.kind === "phone" && p.tracking_mode === "quantity";
}

export function isQuantityProduct(p: {
  kind?: string | null;
  tracking_mode?: string | null;
}): boolean {
  return p.kind === "accessory" || p.tracking_mode === "quantity";
}

export function quantityProductLabel(p: {
  brand: string;
  model: string;
  variant?: string | null;
  kind?: string | null;
  tracking_mode?: string | null;
}): string {
  const base = `${p.brand} ${p.model}${p.variant ? " " + p.variant : ""}`;
  return isButtonPhone(p) ? `${base} · Button phone (IMEI ছাড়া)` : base;
}

export type MarkingRow = {
  product_id: string;
  brand: string;
  model: string;
  variant: string | null;
  kind: string;
  tracking_mode: TrackingMode;
  sale_price: number;
  imei_in_stock_qty: number;
  imei_in_stock_value: number;
  quantity_stock_qty: number;
  quantity_damaged_qty: number;
  sr_custody_qty: number;
};

/** Models that look like button/feature phones, for the marking
 *  screen's quick filter only — never auto-marked. */
export function looksLikeButtonPhone(p: {
  brand: string;
  model: string;
  sale_price?: number | null;
}): boolean {
  const brand = p.brand.trim().toLowerCase();
  const model = p.model.trim().toLowerCase();
  if (brand === "walton" && /nextg|a1100|i700|mm30|x300/.test(model)) return true;
  if (brand === "itel" && (p.sale_price ?? 99999) < 4000) return true;
  return /button|feature phone/.test(model);
}

export function markingTotals(rows: MarkingRow[]) {
  return rows.reduce(
    (a, r) => ({
      models: a.models + 1,
      imeiQty: a.imeiQty + Number(r.imei_in_stock_qty || 0),
      imeiValue: a.imeiValue + Number(r.imei_in_stock_value || 0),
      quantityQty: a.quantityQty + Number(r.quantity_stock_qty || 0),
      custodyQty: a.custodyQty + Number(r.sr_custody_qty || 0),
    }),
    { models: 0, imeiQty: 0, imeiValue: 0, quantityQty: 0, custodyQty: 0 },
  );
}
