import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { invalidateAfterCrud, trimmedReason } from "@/lib/full-crud-phase1";
import { PAYMENT_METHODS } from "@/lib/payment-methods";

// Full-CRUD Phase 5 (migration 0078): legacy kisti collection
// corrections — update_kisti_payment / delete_kisti_payment. Super
// Admin only — the buttons are hidden for everyone else (isSuperAdmin
// in full-crud-phase1) and every RPC refuses non-Super-Admins
// server-side, so the client gate is display only. pay_installment
// stays revoked: this is correction of OLD collections only, never a
// new collection.
//
// The generated Database type does not include the 0078 RPCs yet, so
// the typed client's `.rpc()` would reject them at compile time. The
// untyped handle accepts any function name; drop this cast after the
// types are regenerated post-apply (same pattern as EditPartnerSaleDialog,
// 0062, and full-crud-phase1/2/3/4).
const db = supabase as unknown as SupabaseClient;

// ---------------------------------------------------------------------------
// Row-eligibility mirrors (client display only — each RPC re-checks)
// ---------------------------------------------------------------------------

export type KistiPaymentRow = {
  id: string;
  plan_id: string;
  seq: number;
  amount: number;
  paid_amount: number;
  paid_at: string | null;
  cancelled: boolean;
  /** installment_plans.status for the row's plan, when known. */
  planStatus?: string | null;
};

/**
 * Mirror of update/delete_kisti_payment (0078): only a collected kisti
 * (paid_amount > 0) that does not belong to a returned sale. A
 * cancelled plan is refused too — return_sale cancels the plan with
 * its installments, so the plan check is belt-and-braces for a row
 * whose own cancelled flag the list did not carry.
 */
export function isEditableKistiPayment(x: KistiPaymentRow): boolean {
  if (x.cancelled) return false;
  if (x.planStatus === "cancelled") return false;
  return Number(x.paid_amount) > 0;
}

/** Delete needs exactly the same row a correction needs: a real collection to remove. */
export function isDeletableKistiPayment(x: KistiPaymentRow): boolean {
  return isEditableKistiPayment(x);
}

// ---------------------------------------------------------------------------
// Validation (client-friendly versions of the RPC checks)
// ---------------------------------------------------------------------------

/**
 * The new TOTAL paid on the kisti (not a delta): inside [1, kisti
 * amount]. 0 is not an edit — transactions.amount has CHECK (amount
 * > 0), so removing a collection entirely is the delete flow.
 */
export function validateKistiPaymentAmount(amount: number, kistiAmount: number): string | null {
  if (!Number.isFinite(amount) || amount <= 0)
    return "Enter an amount greater than zero — delete the collection to remove it entirely";
  if (amount > Number(kistiAmount))
    return `Paid amount cannot exceed the kisti amount of ${Number(kistiAmount).toLocaleString("en-IN")}`;
  return null;
}

/** A supplied method must be one of the 8 (0023's list); null keeps the row's method. */
export function validateKistiPaymentMethod(method: string | null): string | null {
  if (method === null || method === "") return null;
  if (!(PAYMENT_METHODS as readonly string[]).includes(method)) return "Unknown payment method";
  return null;
}

// ---------------------------------------------------------------------------
// Edit preview (client version of the 0078 plan-status recompute)
// ---------------------------------------------------------------------------

export type KistiPaymentEditPreviewInput = {
  /** Every live installment of the plan (the row being edited included). */
  installments: readonly KistiPaymentRow[];
  /** The installment being edited. */
  editingId: string;
  /** The new TOTAL paid on it. */
  newAmount: number;
};

/**
 * Client version of recompute_kisti_plan_status (0078): 'completed'
 * when every non-cancelled kisti of the plan would be fully paid
 * after the edit, else 'active'. A cancelled plan stays cancelled —
 * the RPC refuses the edit there, so the preview never shows a
 * recompute for one.
 */
export function previewKistiPaymentEdit(input: KistiPaymentEditPreviewInput): {
  newPlanStatus: "active" | "completed" | "cancelled";
  error: string | null;
} {
  const editing = input.installments.find((i) => i.id === input.editingId);
  if (!editing) return { newPlanStatus: "active", error: "Kisti not found" };
  const amountError = validateKistiPaymentAmount(input.newAmount, Number(editing.amount));
  if (amountError) return { newPlanStatus: "active", error: amountError };
  if (editing.planStatus === "cancelled") return { newPlanStatus: "cancelled", error: null };
  const allPaid = input.installments
    .filter((i) => !i.cancelled)
    .every(
      (i) =>
        (i.id === input.editingId ? input.newAmount : Number(i.paid_amount)) >= Number(i.amount),
    );
  return { newPlanStatus: allPaid ? "completed" : "active", error: null };
}

/** Client version of the delete recompute: the deleted kisti goes back to unpaid, so its plan reopens to 'active' — the deleted row itself is the unpaid one. A cancelled plan stays cancelled (and the RPC refuses the delete there). */
export function previewKistiPaymentDelete(input: {
  installments: readonly KistiPaymentRow[];
  deletingId: string;
}): { newPlanStatus: "active" | "cancelled" } {
  const deleting = input.installments.find((i) => i.id === input.deletingId);
  if (deleting?.planStatus === "cancelled") return { newPlanStatus: "cancelled" };
  return { newPlanStatus: "active" };
}

// ---------------------------------------------------------------------------
// H-8 (0078): "Collected" is the money that actually arrived inside the
// selected period — the Installment cash-book rows — not the lifetime
// paid_amount of the kistis due in the period. A kisti due this month
// but partly paid last month used to count its old payment as this
// month's collection, and a kisti paid this month but due next month
// counted nothing. The rows come from the transactions query in
// KistiReport (kind income, category Installment, created_at inside
// the Dhaka range); this helper is only the sum, so the rule is
// unit-testable without a database. It lives here, not in reports.tsx,
// so the route file gains no new react-refresh export warning.
// ---------------------------------------------------------------------------

export function sumKistiCollected(rows: readonly { amount: number | string }[]): number {
  return rows.reduce((a, r) => a + Number(r.amount ?? 0), 0);
}

// ---------------------------------------------------------------------------
// RPC wrappers — each throws the server message on failure, and refuses
// a blank reason (or an invalid amount/method) before any RPC call.
// ---------------------------------------------------------------------------

async function callRpc(name: string, args: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw new Error(error.message);
  return data;
}

export async function updateKistiPayment(input: {
  installment: string;
  amount: number;
  /** Null keeps the cash-book row's method (legacy rows carry the 'cash' default). */
  method: string | null;
  reason: string;
  kistiAmount: number;
}): Promise<void> {
  const reason = trimmedReason(input.reason);
  if (reason === null) throw new Error("A reason is required");
  const amountError = validateKistiPaymentAmount(input.amount, input.kistiAmount);
  if (amountError) throw new Error(amountError);
  const methodError = validateKistiPaymentMethod(input.method);
  if (methodError) throw new Error(methodError);
  await callRpc("update_kisti_payment", {
    _installment: input.installment,
    _amount: input.amount,
    _method: input.method,
    _reason: reason,
  });
}

export async function deleteKistiPayment(installment: string, reason: string): Promise<void> {
  const value = trimmedReason(reason);
  if (value === null) throw new Error("A reason is required");
  await callRpc("delete_kisti_payment", { _installment: installment, _reason: value });
}

export { invalidateAfterCrud };
