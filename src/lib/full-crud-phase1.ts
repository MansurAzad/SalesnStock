import type { QueryClient } from "@tanstack/react-query";
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { invalidateMoneyQueries, invalidateQueryRoots } from "@/lib/query-invalidation";
import { EXPENSE_HEADS } from "@/lib/expense-heads";
import { PAYMENT_METHODS } from "@/lib/payment-methods";
import { dhakaDate } from "@/lib/date";

// Full-CRUD Phase 1 (migrations 0071–0073): HQ deposits, manual income,
// approved expenses and day-book records. Super Admin only — the buttons
// are hidden for everyone else (isSuperAdmin below) and every RPC refuses
// non-Super-Admins server-side, so the client gate is display only.
//
// The generated Database type does not include the 0072/0073 RPCs yet, so
// the typed client's `.rpc()` would reject them at compile time. The
// untyped handle accepts any function name; drop this cast after the types
// are regenerated post-apply (same pattern as EditPartnerSaleDialog, 0062).
const db = supabase as unknown as SupabaseClient;

// ---------------------------------------------------------------------------
// Role + reason gating
// ---------------------------------------------------------------------------

/** The 0062 rule, reused: exactly the super_admin role — dealer_admin and owner are NOT admitted. */
export function isSuperAdmin(me: { roles: readonly string[] } | null | undefined): boolean {
  return !!me && me.roles.includes("super_admin");
}

/** Trimmed reason, or null when it is missing — the RPCs reject a blank reason. */
export function trimmedReason(reason: string | null | undefined): string | null {
  const value = reason?.trim() ?? "";
  return value === "" ? null : value;
}

// ---------------------------------------------------------------------------
// Row-eligibility mirrors (client display only — each RPC re-checks)
// ---------------------------------------------------------------------------

export type ManualIncomeRow = {
  id: string;
  kind: string;
  category: string;
  ref_id: string | null;
};

/**
 * Mirror of update/delete_manual_income (0072): a true manual income row —
 * kind income, unlinked, not a Reversal — that add_manual_income actually
 * created (the audit_logs check). A payroll salary row looks the same but
 * has no such audit row, so it must never show Edit/Delete.
 */
export function isEditableManualIncome(
  x: ManualIncomeRow,
  manualIncomeIds: ReadonlySet<string> | null,
): boolean {
  if (x.kind !== "income") return false;
  if (x.ref_id !== null) return false;
  if (x.category === "Reversal") return false;
  if (manualIncomeIds === null) return false;
  return manualIncomeIds.has(x.id);
}

/**
 * Delete adds one more 0072 rule: a row that already has a Reversal must
 * not be deleted as well — the cash book would count the money twice.
 */
export function isDeletableManualIncome(
  x: ManualIncomeRow,
  manualIncomeIds: ReadonlySet<string> | null,
  reversedIds: ReadonlySet<string>,
): boolean {
  if (reversedIds.has(x.id)) return false;
  return isEditableManualIncome(x, manualIncomeIds);
}

/**
 * Rebuild the manual-income id Set from the query's persisted shape.
 * The React Query cache is persisted to IndexedDB as JSON, so the
 * Accounts query returns string[] and this runs in `select`. Anything
 * that is not an array (e.g. the {} a pre-fix Set degraded to in
 * IndexedDB — which crashed Accounts render on reload for HQ users)
 * becomes an empty set instead of crashing; the background refetch
 * then fills in the real ids.
 */
export function toManualIncomeIdSet(ids: unknown): Set<string> {
  if (!Array.isArray(ids)) return new Set<string>();
  return new Set(ids.filter((id): id is string => typeof id === "string"));
}

export type HqDepositRow = { kind: string; category: string };

/** Mirror of update/delete_hq_deposit (0072): kind expense + 'HQ deposit'. */
export function isHqDepositRow(x: HqDepositRow): boolean {
  return x.kind === "expense" && x.category === "HQ deposit";
}

export type ExpenseRow = { status: string };

/** Mirror of update_approved_expense (0073): approved only. Pending keeps the existing update_pending_expense flow; rejected is re-submitted, not edited. */
export function isEditableApprovedExpense(x: ExpenseRow): boolean {
  return x.status === "approved";
}

/** Mirror of delete_expense (0073): pending, approved and rejected can all be deleted. */
export function isDeletableExpense(x: ExpenseRow): boolean {
  return x.status === "pending" || x.status === "approved" || x.status === "rejected";
}

// ---------------------------------------------------------------------------
// Validation (client-friendly versions of the RPC checks)
// ---------------------------------------------------------------------------

/** Dhaka calendar day of a created_at timestamp — the day the ledger buckets by. */
export function dhakaDayOf(createdAt: string): string {
  return dhakaDate(new Date(createdAt));
}

export function validateCrudAmount(amount: number): string | null {
  if (!Number.isFinite(amount) || amount <= 0) return "Enter an amount greater than zero";
  return null;
}

/** A deposit/expense date may not be in the future (0072/0073 reject it server-side). */
export function validateCrudDay(day: string, today: string = dhakaDate()): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return "Enter a valid date";
  if (day > today) return "The date cannot be in the future";
  return null;
}

export function validateExpenseCategory(category: string): string | null {
  if (!(EXPENSE_HEADS as readonly string[]).includes(category)) return "Unknown expense category";
  return null;
}

export function validatePaymentMethod(method: string): string | null {
  if (!(PAYMENT_METHODS as readonly string[]).includes(method)) return "Unknown payment method";
  return null;
}

// ---------------------------------------------------------------------------
// Delete confirm + reason flow (window.confirm, then window.prompt — the
// delete_sale pattern in sales.tsx). The prompt/confirm functions are
// injectable so the gating is unit-testable without a DOM.
// ---------------------------------------------------------------------------

export function askDeleteReason(
  confirmMessage: string,
  promptMessage: string,
  confirmFn: (message: string) => boolean = window.confirm,
  promptFn: (message: string) => string | null = window.prompt,
): string | null {
  if (!confirmFn(confirmMessage)) return null;
  return trimmedReason(promptFn(promptMessage));
}

// ---------------------------------------------------------------------------
// RPC wrappers — each throws the server message on failure, and refuses a
// blank reason (or an invalid amount/date) before any RPC call is made.
// ---------------------------------------------------------------------------

async function callRpc(name: string, args: Record<string, unknown>): Promise<void> {
  const { error } = await db.rpc(name, args);
  if (error) throw new Error(error.message);
}

function requireValidEdit(input: {
  amount: number;
  method?: string;
  day?: string | null;
  /** Expense-head category (0073) — only validated when isExpenseCategory is set; manual income categories are free text (0072). */
  category?: string;
  isExpenseCategory?: boolean;
  reason: string;
}): string {
  const reason = trimmedReason(input.reason);
  if (reason === null) throw new Error("A reason is required");
  const amountError = validateCrudAmount(input.amount);
  if (amountError) throw new Error(amountError);
  if (input.method !== undefined) {
    const methodError = validatePaymentMethod(input.method);
    if (methodError) throw new Error(methodError);
  }
  if (input.day) {
    const dayError = validateCrudDay(input.day);
    if (dayError) throw new Error(dayError);
  }
  if (input.category !== undefined && input.isExpenseCategory) {
    const categoryError = validateExpenseCategory(input.category);
    if (categoryError) throw new Error(categoryError);
  }
  return reason;
}

export async function updateHqDeposit(input: {
  transaction: string;
  amount: number;
  method: string;
  note: string;
  /** YYYY-MM-DD, or null to keep the stored date. */
  day: string | null;
  reason: string;
}): Promise<void> {
  const reason = requireValidEdit(input);
  await callRpc("update_hq_deposit", {
    _transaction: input.transaction,
    _amount: input.amount,
    _method: input.method,
    _note: input.note,
    _day: input.day,
    _reason: reason,
  });
}

export async function deleteHqDeposit(transaction: string, reason: string): Promise<void> {
  const value = trimmedReason(reason);
  if (value === null) throw new Error("A reason is required");
  await callRpc("delete_hq_deposit", { _transaction: transaction, _reason: value });
}

export async function updateManualIncome(input: {
  transaction: string;
  category: string;
  amount: number;
  note: string;
  method: string;
  reason: string;
}): Promise<void> {
  const reason = requireValidEdit(input);
  if (!input.category.trim()) throw new Error("Enter a category");
  await callRpc("update_manual_income", {
    _transaction: input.transaction,
    _category: input.category.trim(),
    _amount: input.amount,
    _note: input.note,
    _method: input.method,
    _reason: reason,
  });
}

export async function deleteManualIncome(transaction: string, reason: string): Promise<void> {
  const value = trimmedReason(reason);
  if (value === null) throw new Error("A reason is required");
  await callRpc("delete_manual_income", { _transaction: transaction, _reason: value });
}

export async function updateApprovedExpense(input: {
  expense: string;
  amount: number;
  category: string;
  method: string;
  /** YYYY-MM-DD, or null to keep the stored expense date. */
  day: string | null;
  reason: string;
}): Promise<void> {
  const reason = requireValidEdit({ ...input, isExpenseCategory: true });
  await callRpc("update_approved_expense", {
    _expense: input.expense,
    _amount: input.amount,
    _category: input.category,
    _method: input.method,
    _day: input.day,
    _reason: reason,
  });
}

export async function deleteExpense(expense: string, reason: string): Promise<void> {
  const value = trimmedReason(reason);
  if (value === null) throw new Error("A reason is required");
  await callRpc("delete_expense", { _expense: expense, _reason: value });
}

export async function deleteDailyCashRecord(input: {
  branch: string;
  day: string;
  reason: string;
}): Promise<void> {
  const value = trimmedReason(input.reason);
  if (value === null) throw new Error("A reason is required");
  await callRpc("delete_daily_cash_record", {
    _branch: input.branch,
    _day: input.day,
    _reason: value,
  });
}

// ---------------------------------------------------------------------------
// Invalidation — plan §5.2.3 + §5.2.5: every new mutation's onSuccess
// invalidates all money lists AND the audit log (["audit", ...] is not a
// money prefix, so it needs its own root invalidation).
// ---------------------------------------------------------------------------

export async function invalidateAfterCrud(queryClient: QueryClient): Promise<void> {
  await invalidateMoneyQueries(queryClient);
  await invalidateQueryRoots(queryClient, ["audit"]);
}
