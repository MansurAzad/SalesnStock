import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import {
  invalidateAfterCrud,
  trimmedReason,
  validateCrudAmount,
  validateCrudDay,
  validatePaymentMethod,
} from "@/lib/full-crud-phase1";

// Full-CRUD Phase 2 (migrations 0074–0075): purchases and supplier
// payments. Super Admin only — the buttons are hidden for everyone else
// (isSuperAdmin in full-crud-phase1) and every RPC refuses
// non-Super-Admins server-side, so the client gate is display only.
//
// The generated Database type does not include the 0074 RPCs yet, so the
// typed client's `.rpc()` would reject them at compile time. The untyped
// handle accepts any function name; drop this cast after the types are
// regenerated post-apply (same pattern as EditPartnerSaleDialog, 0062,
// and full-crud-phase1).
const db = supabase as unknown as SupabaseClient;

// ---------------------------------------------------------------------------
// Row-eligibility mirrors (client display only — each RPC re-checks)
// ---------------------------------------------------------------------------

export type PurchasePaymentRow = {
  id: string;
  amount: number;
  method: string;
  created_at: string;
  /** Set when the payment was written by Supplier Accounts (0094). */
  supplier_entry_id?: string | null;
};

/**
 * A negative payment row is a supplier-refund reversal written by
 * return_purchase_item (0075, L-7) — system bookkeeping that keeps
 * sum(purchase_payments) equal to purchases.paid. It is never edited
 * or deleted by hand; 0074 refuses it server-side too.
 */
export function isReversalPayment(x: PurchasePaymentRow): boolean {
  return Number(x.amount) < 0;
}

/** Mirror of update_purchase_payment (0074): real payments only. */
export function isEditablePurchasePayment(x: PurchasePaymentRow): boolean {
  // Supplier-account payments (0094) are guarded server-side and can
  // only be changed from the supplier account — offering Edit here
  // only produced a refusal toast.
  return !isReversalPayment(x) && !x.supplier_entry_id;
}

/** Mirror of delete_purchase_payment (0074): real payments only. */
export function isDeletablePurchasePayment(x: PurchasePaymentRow): boolean {
  return !isReversalPayment(x) && !x.supplier_entry_id;
}

// ---------------------------------------------------------------------------
// Validation (client-friendly versions of the RPC checks)
// ---------------------------------------------------------------------------

export type PurchaseTotals = {
  total: number;
  returned: number;
  paid: number;
};

/** The most a payment edit may leave paid at (0032's pay_supplier cap). */
export function maxPayableAfterEdit(p: PurchaseTotals, oldAmount: number): number {
  return Number(p.total) - Number(p.returned) - (Number(p.paid) - oldAmount);
}

/**
 * Client version of update_purchase_payment's amount checks: the amount
 * must be positive, and the new total paid (paid − old + new) must not
 * pass total − returned.
 */
export function validatePurchasePaymentAmount(
  newAmount: number,
  p: PurchaseTotals,
  oldAmount: number,
): string | null {
  const amountError = validateCrudAmount(newAmount);
  if (amountError) return amountError;
  if (Number(p.paid) - oldAmount + newAmount > Number(p.total) - Number(p.returned)) {
    return "Amount exceeds supplier due";
  }
  return null;
}

// ---------------------------------------------------------------------------
// RPC wrappers — each throws the server message on failure, and refuses a
// blank reason (or an invalid amount/date/cap) before any RPC call is made.
// ---------------------------------------------------------------------------

async function callRpc(name: string, args: Record<string, unknown>): Promise<void> {
  const { error } = await db.rpc(name, args);
  if (error) throw new Error(error.message);
}

export async function updatePurchase(input: {
  purchase: string;
  /** Null keeps the stored supplier. */
  supplier: string | null;
  note: string;
  /** YYYY-MM-DD, or null to keep the stored date. */
  day: string | null;
  reason: string;
}): Promise<void> {
  const reason = trimmedReason(input.reason);
  if (reason === null) throw new Error("A reason is required");
  if (input.day) {
    const dayError = validateCrudDay(input.day);
    if (dayError) throw new Error(dayError);
  }
  await callRpc("update_purchase", {
    _purchase: input.purchase,
    _supplier: input.supplier,
    _note: input.note,
    _day: input.day,
    _reason: reason,
  });
}

export async function updatePurchasePayment(input: {
  payment: string;
  amount: number;
  method: string;
  /** YYYY-MM-DD, or null to keep the stored date. */
  day: string | null;
  reason: string;
  /** Purchase totals, for the client-side cap check (the RPC re-checks). */
  purchase: PurchaseTotals;
  oldAmount: number;
}): Promise<void> {
  const reason = trimmedReason(input.reason);
  if (reason === null) throw new Error("A reason is required");
  const amountError = validatePurchasePaymentAmount(input.amount, input.purchase, input.oldAmount);
  if (amountError) throw new Error(amountError);
  const methodError = validatePaymentMethod(input.method);
  if (methodError) throw new Error(methodError);
  if (input.day) {
    const dayError = validateCrudDay(input.day);
    if (dayError) throw new Error(dayError);
  }
  await callRpc("update_purchase_payment", {
    _payment: input.payment,
    _amount: input.amount,
    _method: input.method,
    _day: input.day,
    _reason: reason,
  });
}

export async function deletePurchasePayment(payment: string, reason: string): Promise<void> {
  const value = trimmedReason(reason);
  if (value === null) throw new Error("A reason is required");
  await callRpc("delete_purchase_payment", { _payment: payment, _reason: value });
}

export { invalidateAfterCrud };
