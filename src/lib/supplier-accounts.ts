/**
 * Dealer House 360 Phase 5-7 — supplier accounts pure core + RPCs.
 * Money writes go through migration 0094 SECURITY DEFINER RPCs;
 * this module holds types, balance/ageing math and fetchers.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { fetchAllPages } from "@/lib/paginated-query";
import { whatsappLink } from "@/lib/retailer-credit";

export { whatsappLink };

const db = supabase as unknown as SupabaseClient;

export const SUPPLIER_METHODS = [
  "cash",
  "bank",
  "bkash",
  "nagad",
  "cheque",
  "rocket",
  "card",
  "online",
] as const;
export type SupplierMethod = (typeof SUPPLIER_METHODS)[number];
export const SUPPLIER_METHOD_LABELS: Record<string, string> = {
  cash: "Cash",
  bank: "Bank transfer",
  bkash: "bKash",
  nagad: "Nagad",
  cheque: "Cheque",
  rocket: "Rocket",
  card: "Card",
  online: "Online",
};
export type SupplierEntryKind = "opening" | "payment" | "advance" | "rebate" | "credit_note";
export const SUPPLIER_KIND_LABELS: Record<string, string> = {
  opening: "Opening payable",
  payment: "Payment",
  advance: "Advance payment",
  rebate: "Rebate",
  credit_note: "Credit note",
  purchase: "Purchase",
  return: "Purchase return",
};

export type Supplier = {
  id: string;
  name: string;
  phone: string | null;
  address: string | null;
  company: string | null;
  contact_person: string | null;
  email: string | null;
  tin: string | null;
  trade_licence: string | null;
  bank_account: string | null;
  mfs_account: string | null;
  credit_days: number;
  credit_limit: number;
  opening_payable: number;
  branch_id: string | null;
  is_active: boolean;
  note: string | null;
  created_at: string;
};
export type SupplierEntry = {
  id: string;
  voucher_no: string;
  supplier_id: string;
  branch_id: string | null;
  kind: SupplierEntryKind;
  amount: number;
  method: string | null;
  status: "cleared" | "pending" | "bounced";
  reference: string | null;
  cheque_no: string | null;
  cheque_date: string | null;
  entry_date: string;
  note: string | null;
  transaction_id: string | null;
  created_by: string | null;
  created_at: string;
};
export type SupplierAllocation = {
  id: string;
  entry_id: string;
  purchase_id: string | null;
  allocation_type: "purchase" | "opening";
  amount: number;
};
export type SupplierPurchase = {
  id: string;
  supplier_id: string;
  branch_id: string;
  supplier_invoice: string | null;
  total: number;
  returned: number;
  paid: number;
  due_date: string | null;
  created_at: string;
};
export type SupplierLedgerRow = {
  entry_date: string;
  kind: string;
  ref: string;
  branch_id: string | null;
  debit: number;
  credit: number;
  note: string | null;
  source_id: string;
  status: string;
};

export const num = (v: number | string | null | undefined): number => Number(v ?? 0) || 0;

export function canManageSuppliers(roles: readonly string[]): boolean {
  return roles.some((r) =>
    ["super_admin", "dealer_admin", "dealer_manager", "accountant"].includes(r),
  );
}
export function isSuperAdminRole(roles: readonly string[]): boolean {
  return roles.includes("super_admin");
}

/** Payable balance: positive = we owe supplier, negative = advance. */
export function supplierBalance(input: {
  purchases: readonly SupplierPurchase[];
  entries: readonly SupplierEntry[];
  legacyPayments: number;
}): number {
  const purchases = input.purchases.reduce((s, p) => s + num(p.total) - num(p.returned), 0);
  const opening = input.entries
    .filter((e) => e.kind === "opening")
    .reduce((s, e) => s + num(e.amount), 0);
  const cleared = input.entries
    .filter((e) => e.kind !== "opening" && e.status === "cleared")
    .reduce((s, e) => s + num(e.amount), 0);
  return opening + purchases - input.legacyPayments - cleared;
}

/** Unallocated cleared money = advance / credit balance. */
export function advanceBalance(
  entries: readonly SupplierEntry[],
  allocations: readonly SupplierAllocation[],
): number {
  const allocated = new Map<string, number>();
  for (const a of allocations)
    allocated.set(a.entry_id, (allocated.get(a.entry_id) ?? 0) + num(a.amount));
  return entries
    .filter((e) => e.kind !== "opening" && e.status === "cleared")
    .reduce((s, e) => s + Math.max(num(e.amount) - (allocated.get(e.id) ?? 0), 0), 0);
}

export type AgeingBuckets = {
  current: number;
  d1_7: number;
  d8_15: number;
  d16_30: number;
  d30p: number;
  total: number;
};
const emptyBuckets = (): AgeingBuckets => ({
  current: 0,
  d1_7: 0,
  d8_15: 0,
  d16_30: 0,
  d30p: 0,
  total: 0,
});
export function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}
/** Ageing of unpaid purchase dues (+ unpaid opening in Current). */
export function payableAgeing(input: {
  purchases: readonly SupplierPurchase[];
  openingUnpaid: number;
  today: string;
}): AgeingBuckets {
  const out = emptyBuckets();
  out.current += Math.max(input.openingUnpaid, 0);
  out.total += Math.max(input.openingUnpaid, 0);
  for (const p of input.purchases) {
    const due = num(p.total) - num(p.returned) - num(p.paid);
    if (due <= 0) continue;
    const dueDate = p.due_date ?? p.created_at.slice(0, 10);
    const overdue = daysBetween(dueDate, input.today);
    if (overdue <= 0) out.current += due;
    else if (overdue <= 7) out.d1_7 += due;
    else if (overdue <= 15) out.d8_15 += due;
    else if (overdue <= 30) out.d16_30 += due;
    else out.d30p += due;
    out.total += due;
  }
  return out;
}

export type StatementRow = SupplierLedgerRow & { running: number };
export function statementRows(rows: readonly SupplierLedgerRow[]): StatementRow[] {
  const sorted = [...rows].sort((a, b) =>
    a.entry_date === b.entry_date
      ? a.kind === "opening"
        ? -1
        : b.kind === "opening"
          ? 1
          : 0
      : a.entry_date < b.entry_date
        ? -1
        : 1,
  );
  let running = 0;
  return sorted.map((r) => {
    running += num(r.credit) - num(r.debit);
    return { ...r, running };
  });
}

export function voucherText(input: {
  supplierName: string;
  entry: SupplierEntry;
  balanceAfter: number;
}): string {
  const e = input.entry;
  return [
    `Payment voucher ${e.voucher_no}`,
    `Supplier: ${input.supplierName}`,
    `Type: ${SUPPLIER_KIND_LABELS[e.kind] ?? e.kind}`,
    `Amount: ৳${num(e.amount).toLocaleString("en-IN")}`,
    `Method: ${SUPPLIER_METHOD_LABELS[e.method ?? ""] ?? e.method ?? "-"}`,
    e.cheque_no ? `Cheque: ${e.cheque_no}` : null,
    `Date: ${e.entry_date}`,
    `Status: ${e.status}`,
    `Balance payable: ৳${input.balanceAfter.toLocaleString("en-IN")}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function validateEntryInput(input: {
  amount: number;
  method: string;
  kind: string;
  branchId: string;
}): string[] {
  const errors: string[] = [];
  if (!(input.amount > 0)) errors.push("Enter a valid amount");
  if (!SUPPLIER_METHODS.includes(input.method as SupplierMethod))
    errors.push("Choose a payment method");
  if ((input.kind === "payment" || input.kind === "advance") && !input.branchId)
    errors.push("Choose the paying branch");
  return errors;
}

/* --------------------------------------------------------- fetchers */
export async function fetchSupplierEntries(): Promise<SupplierEntry[]> {
  return fetchAllPages(db.from("supplier_account_entries").select("*").order("entry_date"), 1000, {
    tiebreaker: "id",
  }) as Promise<SupplierEntry[]>;
}
export async function fetchSupplierAllocations(): Promise<SupplierAllocation[]> {
  return fetchAllPages(db.from("supplier_entry_allocations").select("*"), 1000, {
    tiebreaker: "id",
  }) as Promise<SupplierAllocation[]>;
}
export async function fetchSupplierPurchases(): Promise<SupplierPurchase[]> {
  return fetchAllPages(
    db
      .from("purchases")
      .select("id,supplier_id,branch_id,supplier_invoice,total,returned,paid,due_date,created_at")
      .order("created_at"),
    1000,
    { tiebreaker: "id" },
  ) as Promise<SupplierPurchase[]>;
}
export async function fetchLegacyPayments(): Promise<
  { purchase_id: string; amount: number; supplier_entry_id: string | null }[]
> {
  return fetchAllPages(
    db.from("purchase_payments").select("purchase_id,amount,supplier_entry_id"),
    1000,
    { tiebreaker: "id" },
  ) as Promise<{ purchase_id: string; amount: number; supplier_entry_id: string | null }[]>;
}
export async function fetchSupplierLedger(supplierId: string): Promise<SupplierLedgerRow[]> {
  const { data, error } = await db.rpc("supplier_ledger", {
    _supplier: supplierId,
  });
  if (error) throw error;
  return (data ?? []) as SupplierLedgerRow[];
}

async function rpc(name: string, args: Record<string, unknown>) {
  const { data, error } = await db.rpc(name, args);
  if (error) throw error;
  return data;
}
export const upsertSupplier = (data: Record<string, unknown>) =>
  rpc("upsert_supplier", { _data: data });
export const deleteSupplierRpc = (id: string, reason: string) =>
  rpc("delete_supplier", { _supplier: id, _reason: reason });
export const setSupplierOpening = (a: {
  supplier: string;
  amount: number;
  date: string | null;
  note: string | null;
  reason: string;
}) =>
  rpc("set_supplier_opening", {
    _supplier: a.supplier,
    _amount: a.amount,
    _date: a.date,
    _note: a.note,
    _reason: a.reason,
  });
export const recordSupplierEntry = (a: {
  supplier: string;
  branch: string | null;
  kind: string;
  amount: number;
  method: string;
  date: string | null;
  reference: string | null;
  chequeNo: string | null;
  chequeDate: string | null;
  note: string | null;
}) =>
  rpc("record_supplier_entry", {
    _supplier: a.supplier,
    _branch: a.branch,
    _kind: a.kind,
    _amount: a.amount,
    _method: a.method,
    _date: a.date,
    _reference: a.reference,
    _cheque_no: a.chequeNo,
    _cheque_date: a.chequeDate,
    _note: a.note,
  });
export const setSupplierChequeStatus = (entry: string, status: string, reason: string) =>
  rpc("set_supplier_cheque_status", {
    _entry: entry,
    _status: status,
    _reason: reason,
  });
export const applySupplierAdvance = (supplier: string) =>
  rpc("apply_supplier_advance", { _supplier: supplier });
export const updateSupplierEntry = (a: {
  entry: string;
  amount: number;
  method: string;
  date: string | null;
  reference: string | null;
  chequeNo: string | null;
  chequeDate: string | null;
  note: string | null;
  reason: string;
}) =>
  rpc("update_supplier_entry", {
    _entry: a.entry,
    _amount: a.amount,
    _method: a.method,
    _date: a.date,
    _reference: a.reference,
    _cheque_no: a.chequeNo,
    _cheque_date: a.chequeDate,
    _note: a.note,
    _reason: a.reason,
  });
export const deleteSupplierEntry = (entry: string, reason: string) =>
  rpc("delete_supplier_entry", { _entry: entry, _reason: reason });
