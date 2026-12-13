import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import {
  invalidateAfterCrud,
  trimmedReason,
  validateCrudDay,
  validatePaymentMethod,
} from "@/lib/full-crud-phase1";
import { productLabel } from "@/lib/erp";
import { fetchItemCosts } from "@/lib/cost";

// Full-CRUD Phase 3 (migration 0076): cash-sale edits — discount /
// method / date (update_cash_sale) and one-IMEI swaps
// (update_cash_sale_items). Super Admin only — the buttons are hidden
// for everyone else (isSuperAdmin in full-crud-phase1) and every RPC
// refuses non-Super-Admins server-side, so the client gate is display
// only.
//
// The generated Database type does not include the 0076 RPCs yet, so
// the typed client's `.rpc()` would reject them at compile time. The
// untyped handle accepts any function name; drop this cast after the
// types are regenerated post-apply (same pattern as EditPartnerSaleDialog,
// 0062, and full-crud-phase1/2).
const db = supabase as unknown as SupabaseClient;

// ---------------------------------------------------------------------------
// Row-eligibility mirrors (client display only — each RPC re-checks)
// ---------------------------------------------------------------------------

export type CashSaleRow = {
  id: string;
  sale_type: string;
  status: string;
};

/**
 * Mirror of update_cash_sale (0076): cash sales only, never returned.
 * Partner-financed sales keep the 0062 dialog; returned sales are
 * corrected by delete, not by edit.
 */
export function isEditableCashSale(x: CashSaleRow): boolean {
  return x.sale_type === "cash" && x.status !== "returned";
}

/** Mirror of update_cash_sale_items (0076): same sale-level condition, per line. */
export function isSwappableCashSale(x: CashSaleRow): boolean {
  return isEditableCashSale(x);
}

// ---------------------------------------------------------------------------
// Validation + previews (client-friendly versions of the RPC checks)
// ---------------------------------------------------------------------------

export type CashSaleTotals = {
  subtotal: number;
  discount: number;
  total: number;
};

/** Client version of update_cash_sale's discount checks: 0 <= discount < subtotal. */
export function validateCashSaleDiscount(discount: number, subtotal: number): string | null {
  if (!Number.isFinite(discount) || discount < 0) return "Discount cannot be negative";
  if (discount >= subtotal) return "Discount must be less than the sale subtotal";
  return null;
}

/** New total/paid for a discount edit: total = subtotal − discount, paid = total (cash sale). */
export function previewCashSaleEdit(
  subtotal: number,
  discount: number,
): { total: number; paid: number } {
  const total = Number(subtotal) - Number(discount);
  return { total, paid: total };
}

export type ItemSwapPreviewInput = {
  /** Catalogue subtotal of the sale (sum of products.sale_price over its items). */
  subtotal: number;
  /** Stored (effective) discount — carried over unchanged by the swap. */
  discount: number;
  /** Catalogue sale_price of the old phone's product. */
  oldListPrice: number;
  /** Catalogue sale_price of the new phone's product. */
  newListPrice: number;
  /** Sum of the other lines' stored prices (all lines except the swapped one). */
  otherLinesTotal: number;
};

/**
 * Client version of update_cash_sale_items' recompute: the new total
 * moves only by the catalogue price difference between the phones,
 * and the swapped line takes the new total minus the other lines so
 * the lines always add up to the total (create_sale's rule).
 */
export function previewCashSaleItemSwap(input: ItemSwapPreviewInput): {
  newSubtotal: number;
  newTotal: number;
  newPaid: number;
  newLinePrice: number;
  error: string | null;
} {
  const newSubtotal =
    Number(input.subtotal) - Number(input.oldListPrice) + Number(input.newListPrice);
  const newTotal = newSubtotal - Number(input.discount);
  if (newTotal <= 0) {
    return {
      newSubtotal,
      newTotal,
      newPaid: newTotal,
      newLinePrice: 0,
      error: "Sale total must be greater than zero",
    };
  }
  const newLinePrice = newTotal - Number(input.otherLinesTotal);
  if (newLinePrice <= 0) {
    return {
      newSubtotal,
      newTotal,
      newPaid: newTotal,
      newLinePrice,
      error: "The replacement phone is too cheap for this sale's discount",
    };
  }
  return { newSubtotal, newTotal, newPaid: newTotal, newLinePrice, error: null };
}

// ---------------------------------------------------------------------------
// Replacement-phone lookup (by IMEI, same branch, in stock)
// ---------------------------------------------------------------------------

export type SwapCandidate = {
  id: string;
  imei: string;
  branch_id: string;
  status: string;
  /** From the inventory_item_costs RPC (0091); undefined when not visible. */
  purchase_price: number | undefined;
  product_id: string;
  label: string;
  listPrice: number;
};

/**
 * Find the phone a swap would sell, by IMEI. Returns null when no
 * phone with that IMEI sits in this branch — the RPC re-checks
 * existence, branch and in_stock status server-side.
 */
export async function lookupSwapCandidate(
  imei: string,
  branchId: string,
): Promise<SwapCandidate | null> {
  const code = imei.trim();
  if (!code) return null;
  const { data, error } = await supabase
    .from("inventory_items")
    .select("id,imei,branch_id,status,product_id,products(brand,model,variant,sale_price)")
    .eq("imei", code)
    .eq("branch_id", branchId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  // Cost via the gated RPC (0091) — these dialogs are Super Admin only,
  // so it resolves; anyone else would get undefined, never the amount.
  const costs = await fetchItemCosts([data.id]);
  const product = (
    data as {
      products?: {
        brand?: string;
        model?: string;
        variant?: string | null;
        sale_price?: number;
      } | null;
    }
  ).products;
  return {
    id: data.id,
    imei: data.imei,
    branch_id: data.branch_id,
    status: data.status,
    purchase_price: costs.get(data.id),
    product_id: data.product_id,
    label: productLabel(
      product
        ? {
            brand: product.brand ?? "",
            model: product.model ?? "",
            variant: product.variant ?? null,
          }
        : null,
    ),
    listPrice: Number(product?.sale_price ?? 0),
  };
}

// ---------------------------------------------------------------------------
// RPC wrappers — each throws the server message on failure, and refuses a
// blank reason (or an invalid discount/method/date) before any RPC call.
// ---------------------------------------------------------------------------

async function callRpc(name: string, args: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw new Error(error.message);
  return data;
}

export async function updateCashSale(input: {
  sale: string;
  /** Null keeps the stored discount. */
  discount: number | null;
  /** Null keeps the stored method. */
  method: string | null;
  /** YYYY-MM-DD, or null to keep the stored date. */
  day: string | null;
  reason: string;
  /** Sale subtotal, for the client-side discount check (the RPC re-checks). */
  subtotal: number;
}): Promise<void> {
  const reason = trimmedReason(input.reason);
  if (reason === null) throw new Error("A reason is required");
  if (input.discount !== null) {
    const discountError = validateCashSaleDiscount(input.discount, input.subtotal);
    if (discountError) throw new Error(discountError);
  }
  if (input.method !== null) {
    const methodError = validatePaymentMethod(input.method);
    if (methodError) throw new Error(methodError);
  }
  if (input.day) {
    const dayError = validateCrudDay(input.day);
    if (dayError) throw new Error(dayError);
  }
  await callRpc("update_cash_sale", {
    _sale: input.sale,
    _discount: input.discount,
    _method: input.method,
    _day: input.day,
    _reason: reason,
  });
}

export async function updateCashSaleItems(input: {
  sale: string;
  oldItem: string;
  newItem: string;
  reason: string;
}): Promise<void> {
  const reason = trimmedReason(input.reason);
  if (reason === null) throw new Error("A reason is required");
  if (!input.oldItem || !input.newItem) throw new Error("Choose the phone to swap in");
  if (input.oldItem === input.newItem) {
    throw new Error("The replacement phone is the same as the current one");
  }
  await callRpc("update_cash_sale_items", {
    _sale: input.sale,
    _old_item: input.oldItem,
    _new_item: input.newItem,
    _reason: reason,
  });
}

export { invalidateAfterCrud };
