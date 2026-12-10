import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { invalidateAfterCrud, trimmedReason } from "@/lib/full-crud-phase1";

// Full-CRUD Phase 6 (migration 0079): sale-return undo, service-case
// delete, purchase-order delete. Super Admin only — the buttons are
// hidden for everyone else (isSuperAdmin in full-crud-phase1) and
// every RPC refuses non-Super-Admins server-side, so the client gate
// is display only.
//
// The generated Database type does not include the 0079 RPCs yet, so
// the typed client's `.rpc()` would reject them at compile time. The
// untyped handle accepts any function name; drop this cast after the
// types are regenerated post-apply (same pattern as EditPartnerSaleDialog,
// 0062, and full-crud-phase1/2/3/4/5).
const db = supabase as unknown as SupabaseClient;

// ---------------------------------------------------------------------------
// Row-eligibility mirrors (client display only — each RPC re-checks)
// ---------------------------------------------------------------------------

export type ReturnedSaleRow = { status: string };

/** Mirror of delete_sale_return (0079): only a returned sale can be un-returned. */
export function isUndoableReturnSale(x: ReturnedSaleRow): boolean {
  return x.status === "returned";
}

/**
 * The five active service-case statuses (0036). The plan's "only `open`"
 * has no such status in the code — "open" is these five, exactly the
 * partial-unique-index set (service_cases_one_active_item_idx).
 * handed_over (completed repair, handover recorded) and cancelled
 * (already dead) are refused by the RPC.
 */
export const ACTIVE_SERVICE_CASE_STATUSES = [
  "received",
  "diagnosing",
  "waiting_parts",
  "repairing",
  "ready",
] as const;

export type ServiceCaseRow = { status: string };

/** Mirror of delete_service_case (0079): active cases only. */
export function isDeletableServiceCase(x: ServiceCaseRow): boolean {
  return (ACTIVE_SERVICE_CASE_STATUSES as readonly string[]).includes(x.status);
}

export type PurchaseOrderRow = { status: string };

/**
 * Mirror of delete_purchase_order (0079): draft only. The plan also
 * allows 'cancelled', but a cancelled order may already have receipts
 * (cancel is allowed from approved/partially_received), so the RPC
 * refuses everything that is not a draft.
 */
export function isDeletablePurchaseOrder(x: PurchaseOrderRow): boolean {
  return x.status === "draft";
}

// ---------------------------------------------------------------------------
// RPC wrappers — each throws the server message on failure, and refuses
// a blank reason before any RPC call is made.
// ---------------------------------------------------------------------------

async function callRpc(name: string, args: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw new Error(error.message);
  return data;
}

/**
 * Undo a sale return: the sale goes back to sold, the items return to
 * stock, the refund row is removed, kisti plans/cases/warranties are
 * restored. The RPC refuses when the partner refund was already sent
 * back, when an item has since been re-sold or moved, or when the
 * return has no audit trail — the wrapper only gates the reason.
 */
export async function deleteSaleReturn(sale: string, reason: string): Promise<void> {
  const value = trimmedReason(reason);
  if (value === null) throw new Error("A reason is required");
  await callRpc("delete_sale_return", { _sale: sale, _reason: value });
}

/** Delete an open service case; its events cascade. The sale itself is untouched. */
export async function deleteServiceCase(caseId: string, reason: string): Promise<void> {
  const value = trimmedReason(reason);
  if (value === null) throw new Error("A reason is required");
  await callRpc("delete_service_case", { _case: caseId, _reason: value });
}

/** Delete a draft purchase order; its lines cascade. Never a received order. */
export async function deletePurchaseOrder(order: string, reason: string): Promise<void> {
  const value = trimmedReason(reason);
  if (value === null) throw new Error("A reason is required");
  await callRpc("delete_purchase_order", { _order: order, _reason: value });
}

export { invalidateAfterCrud };
