import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { invalidateAfterCrud, trimmedReason } from "@/lib/full-crud-phase1";
import { lookupSwapCandidate, type SwapCandidate } from "@/lib/full-crud-phase3";

// Full-CRUD Phase 4 (migration 0077): partner-financed sale edits —
// settled cases included (update_partner_financed_sale, extended from
// 0062) and one-IMEI swaps (update_partner_sale_items). Super Admin
// only — the buttons are hidden for everyone else (isSuperAdmin in
// full-crud-phase1) and every RPC refuses non-Super-Admins
// server-side, so the client gate is display only.
//
// The generated Database type does not include the 0077 RPCs yet, so
// the typed client's `.rpc()` would reject them at compile time. The
// untyped handle accepts any function name; drop this cast after the
// types are regenerated post-apply (same pattern as EditPartnerSaleDialog,
// 0062, and full-crud-phase1/2/3).
const db = supabase as unknown as SupabaseClient;

export { lookupSwapCandidate };
export type { SwapCandidate };

// ---------------------------------------------------------------------------
// Row-eligibility mirrors (client display only — each RPC re-checks)
// ---------------------------------------------------------------------------

export type PartnerSaleRow = {
  id: string;
  sale_type: string;
  status: string;
  /** finance_cases.status for the sale's single case, when known. */
  caseStatus?: string | null;
};

/**
 * Mirror of update_partner_financed_sale (0077): installment sales
 * only, never returned, with a pending or settled case. A cancelled
 * or reversed case belongs to a dead receivable / a returned sale,
 * and the RPC refuses those — so the button stays hidden for them.
 * (0062 allowed pending only; 0077 opens settled cases too.)
 */
export function isEditablePartnerSale(x: PartnerSaleRow): boolean {
  if (x.sale_type !== "installment") return false;
  if (x.status === "returned") return false;
  if (x.caseStatus === undefined || x.caseStatus === null) return true;
  return x.caseStatus === "pending" || x.caseStatus === "settled";
}

/** Mirror of update_partner_sale_items (0077): same sale-level condition, per line. */
export function isSwappablePartnerSale(x: PartnerSaleRow): boolean {
  return isEditablePartnerSale(x);
}

// ---------------------------------------------------------------------------
// Swap preview (client version of the 0077 recompute)
// ---------------------------------------------------------------------------

export type PartnerSwapPreviewInput = {
  /** Catalogue subtotal of the sale (sum of products.sale_price over its items). */
  subtotal: number;
  /** Down-payment discount (Firoza-funded) — unchanged by the swap. */
  downPaymentDiscount: number;
  /** Base down payment (paid + down-payment discount) — unchanged by the swap. */
  baseDownPayment: number;
  /** Catalogue sale_price of the old phone's product. */
  oldListPrice: number;
  /** Catalogue sale_price of the new phone's product. */
  newListPrice: number;
  /** Sum of the other lines' stored prices (all lines except the swapped one). */
  otherLinesTotal: number;
};

/**
 * Client version of update_partner_sale_items' recompute: the new
 * total moves only by the catalogue price difference between the
 * phones, the paid amount never moves in a swap (the down payment
 * is already in hand), and the partner receivable follows the new
 * subtotal (subtotal − base down payment). The swapped line takes
 * the new total minus the other lines so the lines always add up to
 * the total (create_sale's rule).
 */
export function previewPartnerSaleItemSwap(input: PartnerSwapPreviewInput): {
  newSubtotal: number;
  newTotal: number;
  newPaid: number;
  newReceivable: number;
  newLinePrice: number;
  error: string | null;
} {
  const newSubtotal =
    Number(input.subtotal) - Number(input.oldListPrice) + Number(input.newListPrice);
  const newTotal = newSubtotal - Number(input.downPaymentDiscount);
  const newReceivable = newSubtotal - Number(input.baseDownPayment);
  if (newTotal <= 0) {
    return {
      newSubtotal,
      newTotal,
      newPaid: 0,
      newReceivable,
      newLinePrice: 0,
      error: "Sale total must be greater than zero",
    };
  }
  if (newReceivable <= 0) {
    return {
      newSubtotal,
      newTotal,
      newPaid: 0,
      newReceivable,
      newLinePrice: 0,
      error: "Partner receivable must be positive",
    };
  }
  const newLinePrice = newTotal - Number(input.otherLinesTotal);
  if (newLinePrice <= 0) {
    return {
      newSubtotal,
      newTotal,
      newPaid: 0,
      newReceivable,
      newLinePrice,
      error: "The replacement phone is too cheap for this sale's discount",
    };
  }
  return {
    newSubtotal,
    newTotal,
    // Paid never moves in a swap: the customer already paid the
    // (discounted) down payment, so it stays base DP − discount.
    newPaid: Number(input.baseDownPayment) - Number(input.downPaymentDiscount),
    newReceivable,
    newLinePrice,
    error: null,
  };
}

// ---------------------------------------------------------------------------
// RPC wrapper — throws the server message on failure, and refuses a
// blank reason (or the same phone) before any RPC call is made.
// ---------------------------------------------------------------------------

async function callRpc(name: string, args: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw new Error(error.message);
  return data;
}

export async function updatePartnerSaleItems(input: {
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
  await callRpc("update_partner_sale_items", {
    _sale: input.sale,
    _old_item: input.oldItem,
    _new_item: input.newItem,
    _reason: reason,
  });
}

export { invalidateAfterCrud };
