import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";

// CRUD + new-system integration completion (migration 0105).
// Every write below is Super Admin only server-side with a required
// reason and an audit-log row; the buttons are hidden for everyone
// else (display only). sale_due_badges is read-only and role-gated
// inside the RPC: admins/owner/auditor/accountant as before, and
// (0108) a branch manager for their own branch only.

const db = supabase as unknown as SupabaseClient;

async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw error;
  return data as T;
}

export function isSuperAdminRole(roles: readonly string[] | null | undefined): boolean {
  return !!roles && roles.includes("super_admin");
}

/** Roles that may see বাকি amounts in lists. Mirrors sale_due_badges
 * / customer_dues credit visibility — a branch manager sees only
 * their own branch's rows (enforced in the RPC, 0108). */
export const DUE_BADGE_ROLES = [
  "super_admin",
  "dealer_admin",
  "owner",
  "auditor",
  "accountant",
  "branch_manager",
] as const;

export function canSeeDueBadges(roles: readonly string[] | null | undefined): boolean {
  return !!roles && roles.some((r) => (DUE_BADGE_ROLES as readonly string[]).includes(r));
}

export type SaleDueBadge = { sale_id: string; due_amount: number; overdue: boolean };

// 0106: badge queries feed the persisted (IndexedDB) query cache, so
// they must return a plain JSON-safe record — a Map JSON-round-trips to
// {} and crashed the sales page on reload (dueBadges.get is not a
// function). Callers rebuild the Map in useQuery's select step.
export async function fetchSaleDueBadges(
  saleIds: readonly string[],
): Promise<Record<string, SaleDueBadge>> {
  const creditIds = [...new Set(saleIds)].filter(Boolean);
  if (creditIds.length === 0) return {};
  const rows = await rpc<SaleDueBadge[]>("sale_due_badges", { _sales: creditIds });
  return Object.fromEntries(
    (rows ?? []).map((r) => [r.sale_id, { ...r, due_amount: Number(r.due_amount) }]),
  );
}

/** Rebuild a badge Map from the persisted record. Tolerates the
 * corrupted {} a pre-0106 persisted Map left behind (and null). */
export function badgeRecordToMap<T>(record: Record<string, T> | null | undefined): Map<string, T> {
  if (!record || typeof record !== "object") return new Map();
  return new Map(Object.entries(record));
}

export type PolicyBadge = { count: number; total: number; cashbackGiven: boolean };

/** Aggregate policy accrual rows (already RLS-scoped) per sale for the
 * sales-list badge. Reversed/rejected rows never count. */
export function aggregatePolicyBadges(
  rows: readonly {
    sale_id: string | null;
    amount: number | string;
    status: string;
    cashback_given: boolean;
  }[],
): Record<string, PolicyBadge> {
  const record: Record<string, PolicyBadge> = {};
  for (const r of rows) {
    if (!r.sale_id || r.status === "reversed" || r.status === "rejected") continue;
    const cur = record[r.sale_id] ?? { count: 0, total: 0, cashbackGiven: false };
    cur.count += 1;
    cur.total += Number(r.amount) || 0;
    cur.cashbackGiven = cur.cashbackGiven || !!r.cashback_given;
    record[r.sale_id] = cur;
  }
  return record;
}

export async function fetchPolicyBadges(
  saleIds: readonly string[],
): Promise<Record<string, PolicyBadge>> {
  const ids = [...new Set(saleIds)].filter(Boolean);
  if (ids.length === 0) return {};
  const { data, error } = await db
    .from("policy_accruals")
    .select("sale_id, amount, status, cashback_given")
    .in("sale_id", ids);
  if (error) throw error;
  return aggregatePolicyBadges(data ?? []);
}

/** Client mirror of update_customer_credit_sale's discount guard. */
export function validateCreditSaleEdit(input: {
  subtotal: number;
  discount: number;
  paid: number;
}): string | null {
  if (!Number.isFinite(input.discount) || input.discount < 0)
    return "Discount must be at least 0";
  if (input.discount >= input.subtotal)
    return "Discount must be less than the subtotal";
  if (input.subtotal - input.discount < input.paid)
    return "New total is below money already collected — void a collection first";
  return null;
}

export function updateCustomerCreditSale(input: {
  saleId: string;
  discount: number;
  dueDate: string | null;
  reason: string;
}): Promise<{ total: number; due: number }> {
  return rpc("update_customer_credit_sale", {
    _sale: input.saleId,
    _discount: input.discount,
    _due_date: input.dueDate,
    _reason: input.reason.trim(),
  });
}

export function updateCustomerDueFollowup(input: {
  followupId: string;
  channel: string;
  outcome: string;
  promisedDate: string | null;
  promisedAmount: number | null;
  note: string;
  reason: string;
}): Promise<void> {
  return rpc("update_customer_due_followup", {
    _followup: input.followupId,
    _channel: input.channel,
    _outcome: input.outcome,
    _promised_date: input.promisedDate,
    _promised_amount: input.promisedAmount,
    _note: input.note.trim(),
    _reason: input.reason.trim(),
  });
}

export function deleteCustomerDueFollowup(followupId: string, reason: string): Promise<void> {
  return rpc("delete_customer_due_followup", {
    _followup: followupId,
    _reason: reason.trim(),
  });
}

export function deleteEmployeeRecord(employeeId: string, reason: string): Promise<void> {
  return rpc("delete_employee_record", { _employee: employeeId, _reason: reason.trim() });
}

export function deleteRetailerRecord(retailerId: string, reason: string): Promise<void> {
  return rpc("delete_retailer_record", { _retailer: retailerId, _reason: reason.trim() });
}

export function deletePolicyClaim(
  claimId: string,
  reason: string,
): Promise<{ released_accruals: number }> {
  return rpc("delete_policy_claim", { _claim: claimId, _reason: reason.trim() });
}

export function updateManualPolicyAccrual(input: {
  accrualId: string;
  amount: number;
  imei: string | null;
  note: string | null;
  reason: string;
}): Promise<void> {
  return rpc("update_manual_policy_accrual", {
    _accrual: input.accrualId,
    _amount: input.amount,
    _imei: input.imei,
    _note: input.note,
    _reason: input.reason.trim(),
  });
}

export function deleteManualPolicyAccrual(accrualId: string, reason: string): Promise<void> {
  return rpc("delete_manual_policy_accrual", {
    _accrual: accrualId,
    _reason: reason.trim(),
  });
}

/** A manual accrual (no sale) that is still pending/unclaimed can be
 * corrected or removed by a Super Admin; sale accruals follow the sale
 * (0105 recalc trigger) and never show these buttons. */
export function isEditableManualAccrual(a: {
  sale_id?: string | null;
  invoice_no?: string | null;
  status: string;
  claim_id?: string | null;
  claim_no?: string | null;
  cashback_given: boolean;
}): boolean {
  const manual = a.sale_id ? false : !a.invoice_no;
  return (
    manual &&
    a.status === "pending" &&
    !a.claim_id &&
    !a.claim_no &&
    !a.cashback_given
  );
}
