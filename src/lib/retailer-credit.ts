import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { fetchAllPages } from "@/lib/paginated-query";
import type { RetailerSrAssignment } from "@/lib/retailers";
import type { OutboxOp } from "@/lib/offline";

// Dealer House 360° Phase 2+3: retailer credit sales, collections,
// ledger/statement, ageing and SR commission accruals.
//
// DB contract (migration 0093, built in parallel):
//   sales gains retailer_id / assignment_id / sr_user_id / due_date and
//   sale_type = 'retailer_credit'; new tables retailer_collections,
//   retailer_collection_allocations, retailer_ledger and
//   sr_commission_accruals. Every write goes through a SECURITY DEFINER
//   RPC that re-checks the caller's role server-side, so the client
//   gates in the component are display only. Reads are RLS-scoped: an
//   SR only ever receives their own assignment rows.
//
// The generated Database type does not include these tables/columns/
// RPCs yet, so the typed client's `.from()` / `.rpc()` would reject
// them at compile time. The untyped handle accepts any name; drop this
// cast after the types are regenerated post-apply (same pattern as
// src/lib/retailers.ts).
const db = supabase as unknown as SupabaseClient;

// ---------------------------------------------------------------------------
// Types (mirror the 0093 contract; numeric columns may arrive as strings)
// ---------------------------------------------------------------------------

export const RETAILER_CREDIT_SALE_TYPE = "retailer_credit";

/** Methods a retailer payment / collection can arrive in. */
export const RETAILER_PAYMENT_METHODS = ["cash", "bkash", "nagad", "bank", "cheque"] as const;
export type RetailerPaymentMethod = (typeof RETAILER_PAYMENT_METHODS)[number];

export const RETAILER_METHOD_LABELS: Record<string, string> = {
  cash: "Cash",
  bkash: "bKash",
  nagad: "Nagad",
  bank: "Bank",
  cheque: "Cheque",
};

export type AllocationType = "invoice" | "opening" | "advance";
export type ChequeStatus = "pending" | "cleared" | "bounced";

export type RetailerCreditSale = {
  id: string;
  invoice_no: string;
  branch_id: string;
  retailer_id: string;
  assignment_id: string;
  sr_user_id: string;
  sale_type: string;
  subtotal: number;
  discount: number;
  total: number;
  /** Amount paid at the time of sale (collections allocate on top). */
  paid: number;
  payment_method: string;
  status: string;
  due_date: string | null;
  created_at: string;
  returned_at?: string | null;
};

export type RetailerCreditSaleItem = {
  id: string;
  sale_id: string;
  item_id: string;
  price: number;
  imei: string | null;
  brand: string | null;
  model: string | null;
  variant: string | null;
};

export type RetailerCollection = {
  id: string;
  receipt_no: string;
  assignment_id: string;
  retailer_id: string;
  sr_user_id: string;
  branch_id: string | null;
  amount: number;
  method: string;
  reference: string | null;
  cheque_no: string | null;
  cheque_date: string | null;
  cheque_status: string | null;
  status: string;
  collected_by: string | null;
  collected_on: string;
  note: string | null;
  transaction_id: string | null;
  created_at: string;
};

export type RetailerCollectionAllocation = {
  id?: string;
  collection_id: string;
  sale_id: string | null;
  allocation_type: AllocationType | string;
  amount: number;
};

export type RetailerLedgerEntry = {
  id: string;
  assignment_id: string;
  retailer_id: string;
  sr_user_id: string;
  entry_type: string;
  debit: number;
  credit: number;
  balance_after: number | null;
  sale_id: string | null;
  collection_id: string | null;
  write_off_id?: string | null;
  entry_date: string;
  note: string | null;
  created_at: string;
};

/** Retailer due write-off / বাকি মাফ (migration 0109, Super Admin). */
export type RetailerWriteOff = {
  id: string;
  voucher_no: string;
  assignment_id: string;
  retailer_id: string;
  sr_user_id: string;
  branch_id: string | null;
  amount: number;
  reason: string;
  status: string;
  written_off_on: string;
  commission_paid_flag: boolean;
  created_by: string | null;
  voided_on: string | null;
  void_reason: string | null;
  created_at: string;
};

export type RetailerWriteOffAllocation = {
  id?: string;
  write_off_id: string;
  sale_id: string | null;
  allocation_type: "invoice" | "opening" | string;
  amount: number;
};

/** Allocations of ACTIVE write-offs only (void ones restore due). */
export function activeWriteOffAllocations(
  writeOffs: readonly RetailerWriteOff[],
  allocations: readonly RetailerWriteOffAllocation[],
): RetailerWriteOffAllocation[] {
  const active = new Set(writeOffs.filter((w) => w.status === "active").map((w) => w.id));
  return allocations.filter((a) => active.has(a.write_off_id));
}

/** Active write-off total against one invoice. */
export function saleWrittenOff(
  saleId: string,
  writeOffAllocations: readonly RetailerWriteOffAllocation[] = [],
): number {
  return round2(
    writeOffAllocations
      .filter((a) => a.allocation_type === "invoice" && a.sale_id === saleId)
      .reduce((sum, a) => sum + num(a.amount), 0),
  );
}

export type SrCommissionAccrual = {
  id: string;
  sr_user_id: string;
  assignment_id: string;
  retailer_id: string;
  sale_id: string | null;
  collection_id: string | null;
  base_amount: number;
  commission_pct: number;
  amount: number;
  status: string;
  created_at: string;
};

/** One in-stock dealer-house phone, flattened for the sale picker. */
export type DealerStockItem = {
  id: string;
  imei: string;
  imei2: string | null;
  branch_id: string;
  product_id: string;
  brand: string;
  model: string;
  variant: string | null;
  sale_price: number;
};

export type CreateCreditSaleResult = {
  sale_id: string;
  invoice_no: string;
  total: number;
  discount: number;
  due_date: string | null;
  balance: number;
  /** Recorded atomically inside the sale transaction (0109). */
  policy_accruals?: {
    created: number;
    total: number;
    warning?: string | null;
  };
};

export type RecordWriteOffResult = {
  write_off_id: string;
  voucher_no: string;
  amount: number;
  allocations: RetailerWriteOffAllocation[];
  commission_paid_flag: boolean;
  balance: number;
};

export type RecordCollectionResult = {
  collection_id: string;
  receipt_no: string;
  balance: number;
  cheque_status: string | null;
};

// ---------------------------------------------------------------------------
// Small pure utilities
// ---------------------------------------------------------------------------

export const num = (value: number | string | null | undefined): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/** YYYY-MM-DD for a Date in local time (never UTC — staff are UTC+6). */
export function creditLocalDate(d: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Whole days from `from` to `to` (both YYYY-MM-DD); NaN-safe → 0. */
export function daysBetween(from: string | null | undefined, to: string): number {
  if (!from) return 0;
  const a = Date.parse(`${from.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${to.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

export function isSuperAdmin(roles: readonly string[]): boolean {
  return roles.includes("super_admin");
}

/**
 * Who may transact (new credit sale / record collection / return) on an
 * assignment: an approver on any assignment, an SR only on their own.
 * Read-only roles (accountant/auditor/owner) never transact.
 */
export function canTransactAssignment(
  assignment: Pick<RetailerSrAssignment, "sr_user_id" | "active">,
  viewer: { id: string; roles: readonly string[] },
  approver: boolean,
): boolean {
  if (!assignment.active) return false;
  if (approver) return true;
  return viewer.roles.includes("sr") && assignment.sr_user_id === viewer.id;
}

/** wa.me link for a Bangladeshi retailer phone, or null if unusable. */
export function whatsappLink(phone: string | null | undefined, text: string): string | null {
  const digits = (phone ?? "").replace(/\D/g, "");
  if (digits.length < 7) return null;
  let intl = digits;
  if (intl.startsWith("0")) intl = `880${intl.slice(1)}`;
  else if (intl.length === 10 && intl.startsWith("1")) intl = `880${intl}`;
  return `https://wa.me/${intl}?text=${encodeURIComponent(text)}`;
}

// ---------------------------------------------------------------------------
// Balances, unpaid invoices, ageing, statement, reminders, commission
// ---------------------------------------------------------------------------

// Matches recompute_retailer_ledger: opening first, then created_at/id,
// so the running balance lines up with the stored balance_after.
const byEntryOrder = (a: RetailerLedgerEntry, b: RetailerLedgerEntry) =>
  (a.entry_type === "opening" ? 0 : 1) - (b.entry_type === "opening" ? 0 : 1) ||
  a.created_at.localeCompare(b.created_at) ||
  a.id.localeCompare(b.id);

/**
 * Current balance for one assignment from its ledger: the latest
 * balance_after when present, otherwise debit − credit summed. With no
 * assignmentId, the whole ledger is treated as one account (tests /
 * single-assignment views).
 */
export function assignmentBalance(
  ledger: readonly RetailerLedgerEntry[],
  assignmentId?: string,
): number {
  const rows = ledger
    .filter((e) => !assignmentId || e.assignment_id === assignmentId)
    .slice()
    .sort(byEntryOrder);
  for (let i = rows.length - 1; i >= 0; i--) {
    const after = rows[i]?.balance_after;
    if (after !== null && after !== undefined) return round2(num(after));
  }
  return round2(rows.reduce((sum, e) => sum + num(e.debit) - num(e.credit), 0));
}

/** Balance per assignment id, from the ledger. */
export function assignmentBalances(ledger: readonly RetailerLedgerEntry[]): Map<string, number> {
  const ids = [...new Set(ledger.map((e) => e.assignment_id))];
  return new Map(ids.map((id) => [id, assignmentBalance(ledger, id)]));
}

export function isReturnedSale(sale: Pick<RetailerCreditSale, "status" | "returned_at">): boolean {
  return sale.status === "returned" || !!sale.returned_at;
}

/** Collection money allocated to one invoice (all collections). */
export function saleAllocated(
  saleId: string,
  allocations: readonly RetailerCollectionAllocation[],
): number {
  return round2(
    allocations
      .filter((a) => a.allocation_type === "invoice" && a.sale_id === saleId)
      .reduce((sum, a) => sum + num(a.amount), 0),
  );
}

/**
 * Allocations reserved by pending-cheque collections. Applied
 * collections already raised sales.paid (retailer_apply_collection),
 * so only pending-cheque reservations still have to be subtracted —
 * exactly how retailer_build_allocations measures availability.
 */
export function salePendingAllocated(
  saleId: string,
  allocations: readonly RetailerCollectionAllocation[],
  collections: readonly RetailerCollection[],
): number {
  const pending = new Set(
    collections
      .filter((c) => c.status === "active" && c.cheque_status === "pending")
      .map((c) => c.id),
  );
  return round2(
    allocations
      .filter(
        (a) =>
          a.allocation_type === "invoice" && a.sale_id === saleId && pending.has(a.collection_id),
      )
      .reduce((sum, a) => sum + num(a.amount), 0),
  );
}

/**
 * What can still be collected against one invoice: total − sales.paid
 * (maintained by applied collections, including the paid-at-sale
 * collection) − pending-cheque reservations. A returned sale owes
 * nothing.
 */
export function saleBalance(
  sale: RetailerCreditSale,
  allocations: readonly RetailerCollectionAllocation[] = [],
  collections: readonly RetailerCollection[] = [],
  writeOffAllocations: readonly RetailerWriteOffAllocation[] = [],
): number {
  if (isReturnedSale(sale)) return 0;
  return round2(
    Math.max(
      0,
      num(sale.total) -
        num(sale.paid) -
        saleWrittenOff(sale.id, writeOffAllocations) -
        salePendingAllocated(sale.id, allocations, collections),
    ),
  );
}

/** Paid so far on one invoice (sales.paid, maintained server-side). */
export function salePaidTotal(sale: RetailerCreditSale): number {
  return round2(Math.min(num(sale.total), Math.max(0, num(sale.paid))));
}

export type UnpaidInvoice = {
  sale: RetailerCreditSale;
  balance: number;
  daysOverdue: number;
};

/** Invoices with money still owed, oldest due date first (FIFO order). */
export function unpaidInvoices(
  sales: readonly RetailerCreditSale[],
  allocations: readonly RetailerCollectionAllocation[],
  today: string = creditLocalDate(),
  assignmentId?: string,
  collections: readonly RetailerCollection[] = [],
  writeOffAllocations: readonly RetailerWriteOffAllocation[] = [],
): UnpaidInvoice[] {
  return sales
    .filter((s) => !assignmentId || s.assignment_id === assignmentId)
    .map((sale) => ({
      sale,
      balance: saleBalance(sale, allocations, collections, writeOffAllocations),
      daysOverdue: sale.due_date ? daysBetween(sale.due_date, today) : 0,
    }))
    .filter((u) => u.balance > 0.005)
    .sort(
      (a, b) =>
        (a.sale.due_date ?? "9999-12-31").localeCompare(b.sale.due_date ?? "9999-12-31") ||
        a.sale.created_at.localeCompare(b.sale.created_at),
    );
}

/**
 * Opening due still unpaid per assignment: the assignment's opening_due
 * minus 'opening' allocations on collections of that assignment.
 */
export function openingUnpaidPerAssignment(
  assignments: readonly RetailerSrAssignment[],
  collections: readonly RetailerCollection[],
  allocations: readonly RetailerCollectionAllocation[],
  writeOffs: readonly RetailerWriteOff[] = [],
  writeOffAllocations: readonly RetailerWriteOffAllocation[] = [],
): Map<string, number> {
  const collectionAssignment = new Map(
    collections.filter((c) => c.status === "active").map((c) => [c.id, c.assignment_id]),
  );
  const allocated = new Map<string, number>();
  for (const a of allocations) {
    if (a.allocation_type !== "opening") continue;
    const assignmentId = collectionAssignment.get(a.collection_id);
    if (!assignmentId) continue;
    allocated.set(assignmentId, (allocated.get(assignmentId) ?? 0) + num(a.amount));
  }
  const writtenOff = new Map<string, number>();
  const writeOffAssignment = new Map(writeOffs.map((w) => [w.id, w.assignment_id]));
  for (const a of writeOffAllocations) {
    if (a.allocation_type !== "opening") continue;
    const assignmentId = writeOffAssignment.get(a.write_off_id);
    if (!assignmentId) continue;
    writtenOff.set(assignmentId, (writtenOff.get(assignmentId) ?? 0) + num(a.amount));
  }
  const result = new Map<string, number>();
  for (const assignment of assignments) {
    result.set(
      assignment.id,
      round2(
        Math.max(
          0,
          num(assignment.opening_due) -
            (allocated.get(assignment.id) ?? 0) -
            (writtenOff.get(assignment.id) ?? 0),
        ),
      ),
    );
  }
  return result;
}

export type AgingBuckets = {
  current: number;
  d1_7: number;
  d8_15: number;
  d16_30: number;
  d30plus: number;
  total: number;
};

export type AgingRow = AgingBuckets & { assignment_id: string };

const emptyBuckets = (): AgingBuckets => ({
  current: 0,
  d1_7: 0,
  d8_15: 0,
  d16_30: 0,
  d30plus: 0,
  total: 0,
});

function addToBucket(buckets: AgingBuckets, daysOverdue: number, amount: number) {
  if (daysOverdue <= 0) buckets.current += amount;
  else if (daysOverdue <= 7) buckets.d1_7 += amount;
  else if (daysOverdue <= 15) buckets.d8_15 += amount;
  else if (daysOverdue <= 30) buckets.d16_30 += amount;
  else buckets.d30plus += amount;
  buckets.total += amount;
}

const finishBuckets = (b: AgingBuckets): AgingBuckets => ({
  current: round2(b.current),
  d1_7: round2(b.d1_7),
  d8_15: round2(b.d8_15),
  d16_30: round2(b.d16_30),
  d30plus: round2(b.d30plus),
  total: round2(b.total),
});

/**
 * Ageing of unpaid invoices by days past due_date
 * (current / 1–7 / 8–15 / 16–30 / 30+). Unpaid opening due has no due
 * date, so it sits in "current". Returns totals plus one row per
 * assignment that owes anything.
 */
export function agingReport(input: {
  sales: readonly RetailerCreditSale[];
  allocations: readonly RetailerCollectionAllocation[];
  assignments: readonly RetailerSrAssignment[];
  collections: readonly RetailerCollection[];
  today?: string;
  writeOffs?: readonly RetailerWriteOff[];
  writeOffAllocations?: readonly RetailerWriteOffAllocation[];
}): { totals: AgingBuckets; rows: AgingRow[] } {
  const today = input.today ?? creditLocalDate();
  const totals = emptyBuckets();
  const perAssignment = new Map<string, AgingBuckets>();
  const bucketFor = (assignmentId: string) => {
    let b = perAssignment.get(assignmentId);
    if (!b) {
      b = emptyBuckets();
      perAssignment.set(assignmentId, b);
    }
    return b;
  };

  for (const unpaid of unpaidInvoices(
    input.sales,
    input.allocations,
    today,
    undefined,
    input.collections,
    input.writeOffAllocations ?? [],
  )) {
    addToBucket(totals, unpaid.daysOverdue, unpaid.balance);
    addToBucket(bucketFor(unpaid.sale.assignment_id), unpaid.daysOverdue, unpaid.balance);
  }
  const opening = openingUnpaidPerAssignment(
    input.assignments,
    input.collections,
    input.allocations,
    input.writeOffs ?? [],
    input.writeOffAllocations ?? [],
  );
  for (const [assignmentId, amount] of opening) {
    if (amount <= 0.005) continue;
    addToBucket(totals, 0, amount);
    addToBucket(bucketFor(assignmentId), 0, amount);
  }

  return {
    totals: finishBuckets(totals),
    rows: [...perAssignment.entries()]
      .map(([assignment_id, b]) => ({ assignment_id, ...finishBuckets(b) }))
      .sort((a, b) => b.total - a.total),
  };
}

export type StatementRow = RetailerLedgerEntry & { running_balance: number };

/** Ledger rows for one assignment with a recomputed running balance. */
export function statementRows(
  ledger: readonly RetailerLedgerEntry[],
  assignmentId: string,
): StatementRow[] {
  let running = 0;
  return ledger
    .filter((e) => e.assignment_id === assignmentId)
    .slice()
    .sort(byEntryOrder)
    .map((entry) => {
      running = round2(running + num(entry.debit) - num(entry.credit));
      return { ...entry, running_balance: running };
    });
}

/** Overdue unpaid invoices, most overdue first — the reminder list. */
export function dueReminders(
  sales: readonly RetailerCreditSale[],
  allocations: readonly RetailerCollectionAllocation[],
  today: string = creditLocalDate(),
  collections: readonly RetailerCollection[] = [],
  writeOffAllocations: readonly RetailerWriteOffAllocation[] = [],
): UnpaidInvoice[] {
  return unpaidInvoices(sales, allocations, today, undefined, collections, writeOffAllocations)
    .filter((u) => u.daysOverdue > 0)
    .sort((a, b) => b.daysOverdue - a.daysOverdue || b.balance - a.balance);
}

/**
 * Money actually applied: active and not a pending/bounced cheque
 * (a pending cheque is only a reservation until it clears).
 */
export function isActiveCollection(collection: RetailerCollection): boolean {
  if (collection.status !== "active") return false;
  if (collection.cheque_status === "pending" || collection.cheque_status === "bounced")
    return false;
  return true;
}

/** Active collections total inside one calendar month (YYYY-MM). */
export function collectionsInMonth(
  collections: readonly RetailerCollection[],
  month: string,
): number {
  return round2(
    collections
      .filter((c) => isActiveCollection(c) && (c.collected_on ?? "").slice(0, 7) === month)
      .reduce((sum, c) => sum + num(c.amount), 0),
  );
}

export type CommissionTotal = {
  sr_user_id: string;
  accrued: number;
  paid: number;
  total: number;
  count: number;
};

/** Commission totals per SR; reversed/cancelled accruals are excluded. */
export function commissionTotalsPerSr(accruals: readonly SrCommissionAccrual[]): CommissionTotal[] {
  const perSr = new Map<string, CommissionTotal>();
  for (const accrual of accruals) {
    if (["reversed", "cancelled", "void"].includes(accrual.status)) continue;
    let row = perSr.get(accrual.sr_user_id);
    if (!row) {
      row = { sr_user_id: accrual.sr_user_id, accrued: 0, paid: 0, total: 0, count: 0 };
      perSr.set(accrual.sr_user_id, row);
    }
    if (accrual.status === "paid") row.paid += num(accrual.amount);
    else row.accrued += num(accrual.amount);
    row.total += num(accrual.amount);
    row.count += 1;
  }
  return [...perSr.values()]
    .map((row) => ({
      ...row,
      accrued: round2(row.accrued),
      paid: round2(row.paid),
      total: round2(row.total),
    }))
    .sort((a, b) => b.total - a.total);
}

export type AllocationDraft = {
  allocation_type: AllocationType;
  sale_id: string | null;
  amount: number;
};

/**
 * FIFO preview of how a collection will be applied when no manual
 * allocations are given: opening due first (oldest money), then
 * invoices oldest due date first, any remainder as advance.
 */
export function fifoAllocationPreview(
  amount: number,
  unpaid: readonly UnpaidInvoice[],
  openingUnpaid = 0,
): AllocationDraft[] {
  let remaining = round2(Math.max(0, num(amount)));
  const drafts: AllocationDraft[] = [];
  const take = (allocation_type: AllocationType, sale_id: string | null, owed: number) => {
    if (remaining <= 0.005 || owed <= 0.005) return;
    const applied = round2(Math.min(remaining, owed));
    drafts.push({ allocation_type, sale_id, amount: applied });
    remaining = round2(remaining - applied);
  };
  take("opening", null, openingUnpaid);
  for (const invoice of unpaid) take("invoice", invoice.sale.id, invoice.balance);
  if (remaining > 0.005)
    drafts.push({ allocation_type: "advance", sale_id: null, amount: remaining });
  return drafts;
}

// ---------------------------------------------------------------------------
// Sale preview + validation (English messages; the UI runs them via t())
// ---------------------------------------------------------------------------

export type CreditSalePreview = {
  subtotal: number;
  discount: number;
  total: number;
  due: number;
};

/** Discount is the retailer's discount % applied to the item prices. */
export function creditSalePreview(
  prices: readonly number[],
  discountPct: number,
  paid: number,
): CreditSalePreview {
  const subtotal = round2(prices.reduce((sum, p) => sum + num(p), 0));
  const discount = round2((subtotal * num(discountPct)) / 100);
  const total = round2(subtotal - discount);
  return { subtotal, discount, total, due: round2(Math.max(0, total - num(paid))) };
}

export function validateCreditSaleInput(input: {
  assignmentId: string;
  items: readonly { item_id: string; price: number }[];
  paid: number;
  method: string;
  discountPct: number;
}): string[] {
  const errors: string[] = [];
  if (!input.assignmentId) errors.push("Select a retailer assignment");
  if (input.items.length === 0) errors.push("Select at least one phone");
  if (input.items.some((i) => !Number.isFinite(i.price) || i.price <= 0))
    errors.push("Every selected phone needs a price above zero");
  const ids = input.items.map((i) => i.item_id);
  if (new Set(ids).size !== ids.length) errors.push("The same phone is selected twice");
  if (!Number.isFinite(input.paid) || input.paid < 0) errors.push("Paid amount cannot be negative");
  const preview = creditSalePreview(
    input.items.map((i) => i.price),
    input.discountPct,
    input.paid,
  );
  if (input.paid > preview.total) errors.push("Paid amount cannot be more than the total");
  if (!(RETAILER_PAYMENT_METHODS as readonly string[]).includes(input.method))
    errors.push("Select a payment method");
  return errors;
}

export function validateCollectionInput(input: {
  assignmentId: string;
  amount: number;
  method: string;
  collectedOn: string;
  chequeNo?: string;
  chequeDate?: string;
  allocations?: readonly AllocationDraft[] | null;
  unpaidBalances?: ReadonlyMap<string, number>;
  openingUnpaid?: number;
}): string[] {
  const errors: string[] = [];
  if (!input.assignmentId) errors.push("Select a retailer assignment");
  if (!Number.isFinite(input.amount) || input.amount <= 0)
    errors.push("Collection amount must be above zero");
  if (!(RETAILER_PAYMENT_METHODS as readonly string[]).includes(input.method))
    errors.push("Select a payment method");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.collectedOn ?? ""))
    errors.push("Select the collection date");
  else if (input.collectedOn > creditLocalDate())
    errors.push("Collection date cannot be in the future");
  if (input.method === "cheque") {
    if (!input.chequeNo?.trim()) errors.push("Cheque number is required");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.chequeDate ?? "")) errors.push("Cheque date is required");
  }
  if (input.allocations && input.allocations.length > 0) {
    if (input.allocations.some((a) => !Number.isFinite(a.amount) || a.amount <= 0))
      errors.push("Every allocation must be above zero");
    const allocated = round2(input.allocations.reduce((sum, a) => sum + num(a.amount), 0));
    if (allocated > round2(input.amount) + 0.005)
      errors.push("Allocations cannot be more than the collection amount");
    for (const allocation of input.allocations) {
      if (allocation.allocation_type === "invoice" && allocation.sale_id && input.unpaidBalances) {
        const owed = input.unpaidBalances.get(allocation.sale_id);
        if (owed !== undefined && allocation.amount > owed + 0.005)
          errors.push("An allocation is more than that invoice balance");
      }
      if (
        allocation.allocation_type === "opening" &&
        input.openingUnpaid !== undefined &&
        allocation.amount > input.openingUnpaid + 0.005
      )
        errors.push("Opening allocation is more than the opening due");
    }
  }
  return errors;
}

export function validateReason(reason: string): string[] {
  return reason.trim() ? [] : ["A reason is required"];
}

/** Super-Admin write-off / মাফ input (server re-checks everything). */
export function validateWriteOffInput(input: {
  assignmentId: string;
  amount: number;
  reason: string;
  outstanding: number;
}): string[] {
  const errors: string[] = [];
  if (!input.assignmentId) errors.push("Select a retailer assignment");
  if (!Number.isFinite(input.amount) || input.amount <= 0)
    errors.push("Write-off amount must be above zero");
  if (input.amount > round2(Math.max(0, input.outstanding)) + 0.005)
    errors.push("Write-off amount cannot be more than the outstanding due");
  if (!input.reason.trim()) errors.push("A reason is required for a write-off");
  return errors;
}

// ---------------------------------------------------------------------------
// Dealer stock picker helpers
// ---------------------------------------------------------------------------

/** Stock of the assignment's brand only (case-insensitive brand match). */
export function stockForBrand(stock: readonly DealerStockItem[], brand: string): DealerStockItem[] {
  const wanted = brand.trim().toLowerCase();
  if (!wanted) return [...stock];
  return stock.filter((item) => item.brand.trim().toLowerCase() === wanted);
}

export function searchStock(stock: readonly DealerStockItem[], query: string): DealerStockItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...stock];
  return stock.filter((item) =>
    [item.imei, item.imei2 ?? "", item.brand, item.model, item.variant ?? ""]
      .join(" ")
      .toLowerCase()
      .includes(q),
  );
}

export function stockItemLabel(item: Pick<DealerStockItem, "brand" | "model" | "variant">): string {
  return [item.brand, item.model, item.variant].filter(Boolean).join(" ");
}

// ---------------------------------------------------------------------------
// Offline queue payloads (0111)
//
// A retailer credit sale / collection made without internet is queued in
// the shared outbox (src/lib/offline.ts) and replayed through
// apply_offline_op, which calls the same public RPCs as the online flow —
// so the server re-checks assignment/retailer status, stock/IMEI, credit
// limit, overdue and override at sync time (first sync wins; a clash is a
// visible conflict, never a silent drop). The payload mirrors the RPC
// arguments and carries a display snapshot taken from the cached data, so
// the provisional invoice/receipt (OFF-<ref8>) can be printed or sent on
// WhatsApp offline and re-printed after a reload. The snapshot is display
// only: totals/discount/due date are recomputed by the server from the
// queued date, and the final invoice number replaces the provisional one
// after sync.
// ---------------------------------------------------------------------------

export type RetailerOfflineSaleItemSnapshot = {
  item_id: string;
  imei: string;
  label: string;
  price: number;
};

export type RetailerOfflineDisplay = {
  retailer_name: string;
  retailer_phone: string | null;
  brand: string;
  sr_user_id: string;
  /** Sale snapshot (absent on a collection). */
  items?: RetailerOfflineSaleItemSnapshot[] | undefined;
  subtotal?: number | undefined;
  discount?: number | undefined;
  total?: number | undefined;
  due?: number | undefined;
  discount_pct?: number | undefined;
  payment_days?: number | undefined;
  /** Provisional: queued date + payment days; the server recomputes it. */
  due_date?: string | undefined;
};

/** Provisional document number for a queued op, e.g. OFF-1a2b3c4d. */
export function provisionalOfflineRef(clientRef: string): string {
  const clean = clientRef.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8);
  return `OFF-${clean || "pending"}`;
}

/** YYYY-MM-DD + n days (UTC arithmetic on the date only, no TZ drift). */
export function addCreditDays(ymd: string, days: number): string {
  const base = Date.parse(`${ymd.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(base)) return ymd.slice(0, 10);
  return new Date(base + Math.trunc(days) * 86_400_000).toISOString().slice(0, 10);
}

export function buildRetailerCreditSaleOfflinePayload(input: {
  assignmentId: string;
  branchId: string | null;
  items: { item_id: string; price: number }[];
  paid: number;
  method: string;
  overrideReason?: string;
  note?: string;
  retailerName: string;
  retailerPhone: string | null;
  brand: string;
  srUserId: string;
  discountPct: number;
  paymentDays: number;
  /** Local (Dhaka) date the sale is being queued on, YYYY-MM-DD. */
  queuedDate: string;
  itemSnapshots: RetailerOfflineSaleItemSnapshot[];
}): Record<string, unknown> {
  const preview = creditSalePreview(
    input.items.map((i) => i.price),
    input.discountPct,
    input.paid,
  );
  const display: RetailerOfflineDisplay = {
    retailer_name: input.retailerName,
    retailer_phone: input.retailerPhone,
    brand: input.brand,
    sr_user_id: input.srUserId,
    items: input.itemSnapshots,
    subtotal: preview.subtotal,
    discount: preview.discount,
    total: preview.total,
    due: preview.due,
    discount_pct: num(input.discountPct),
    payment_days: Math.trunc(num(input.paymentDays)),
    due_date: addCreditDays(input.queuedDate, num(input.paymentDays)),
  };
  return {
    // apply_offline_op stores this as offline_ops.branch_id, which is what
    // lets a dealer approver/manager see the conflict on the Sync page.
    branch: input.branchId,
    assignment: input.assignmentId,
    items: input.items,
    paid: num(input.paid),
    method: input.method,
    override_reason: input.overrideReason?.trim() || null,
    note: input.note?.trim() || null,
    display,
  };
}

export function buildRetailerCollectionOfflinePayload(input: {
  assignmentId: string;
  branchId: string | null;
  amount: number;
  method: string;
  reference?: string;
  collectedOn: string;
  allocations: AllocationDraft[] | null;
  note?: string;
  chequeNo?: string;
  chequeDate?: string;
  retailerName: string;
  retailerPhone: string | null;
  brand: string;
  srUserId: string;
}): Record<string, unknown> {
  const display: RetailerOfflineDisplay = {
    retailer_name: input.retailerName,
    retailer_phone: input.retailerPhone,
    brand: input.brand,
    sr_user_id: input.srUserId,
  };
  return {
    branch: input.branchId,
    assignment: input.assignmentId,
    amount: num(input.amount),
    method: input.method,
    reference: input.reference?.trim() || null,
    collected_on: input.collectedOn,
    // null = FIFO at replay (opening, then oldest invoice). Manual
    // allocations are re-validated by the server; an invoice paid
    // meanwhile makes the op a visible conflict instead of over-applying.
    allocations: input.allocations,
    note: input.note?.trim() || null,
    cheque_no: input.method === "cheque" ? input.chequeNo?.trim() || null : null,
    cheque_date: input.method === "cheque" ? input.chequeDate || null : null,
    display,
  };
}

export function isRetailerOfflineOp(op: OutboxOp): boolean {
  return op.kind === "retailer_credit_sale" || op.kind === "retailer_collection";
}

/** This device's retailer ops (pending + conflict), oldest first. */
export function queuedRetailerOps(ops: readonly OutboxOp[]): OutboxOp[] {
  return ops
    .filter(isRetailerOfflineOp)
    .slice()
    .sort((a, b) => a.queued_at.localeCompare(b.queued_at));
}

export function retailerOfflineDisplay(op: OutboxOp): RetailerOfflineDisplay {
  const raw = op.payload["display"];
  const display = (raw && typeof raw === "object" ? raw : {}) as Partial<RetailerOfflineDisplay>;
  return {
    retailer_name: typeof display.retailer_name === "string" ? display.retailer_name : "",
    retailer_phone: typeof display.retailer_phone === "string" ? display.retailer_phone : null,
    brand: typeof display.brand === "string" ? display.brand : "",
    sr_user_id: typeof display.sr_user_id === "string" ? display.sr_user_id : "",
    items: Array.isArray(display.items) ? display.items : undefined,
    subtotal: display.subtotal === undefined ? undefined : num(display.subtotal),
    discount: display.discount === undefined ? undefined : num(display.discount),
    total: display.total === undefined ? undefined : num(display.total),
    due: display.due === undefined ? undefined : num(display.due),
    discount_pct: display.discount_pct === undefined ? undefined : num(display.discount_pct),
    payment_days: display.payment_days === undefined ? undefined : num(display.payment_days),
    due_date: typeof display.due_date === "string" ? display.due_date : undefined,
  };
}

/**
 * Net queued change per assignment from PENDING retailer ops: a queued
 * credit sale adds its unpaid due, a queued collection subtracts its
 * amount. Projected balance = server ledger balance + this. Conflicted
 * ops are excluded — they have not applied and may never apply; they are
 * listed separately with their error.
 */
export function queuedRetailerNetByAssignment(ops: readonly OutboxOp[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const op of ops) {
    if (!isRetailerOfflineOp(op) || op.state !== "pending") continue;
    const assignment = op.payload["assignment"];
    if (typeof assignment !== "string" || !assignment) continue;
    let delta = 0;
    if (op.kind === "retailer_credit_sale") {
      const display = retailerOfflineDisplay(op);
      delta =
        display.due !== undefined
          ? display.due
          : Math.max(0, num(display.total) - num(op.payload["paid"] as number));
    } else {
      delta = -num(op.payload["amount"] as number);
    }
    if (delta !== 0) map.set(assignment, round2((map.get(assignment) ?? 0) + delta));
  }
  return map;
}

// ---------------------------------------------------------------------------
// Reads (RLS scopes rows to what the viewer may see)
// ---------------------------------------------------------------------------

export async function fetchRetailerCreditSales(): Promise<RetailerCreditSale[]> {
  return fetchAllPages(
    db
      .from("sales")
      .select(
        "id,invoice_no,branch_id,retailer_id,assignment_id,sr_user_id,sale_type,subtotal,discount,total,paid,payment_method,status,due_date,created_at,returned_at",
      )
      .eq("sale_type", RETAILER_CREDIT_SALE_TYPE)
      .order("created_at", { ascending: false }),
    1000,
    { tiebreaker: "id" },
  ) as Promise<RetailerCreditSale[]>;
}

/** Items (with IMEI + product label) for the given credit sales. */
export async function fetchRetailerCreditSaleItems(
  saleIds: readonly string[],
): Promise<RetailerCreditSaleItem[]> {
  const items: RetailerCreditSaleItem[] = [];
  for (let i = 0; i < saleIds.length; i += 200) {
    const chunk = saleIds.slice(i, i + 200);
    const rows = (await fetchAllPages(
      db
        .from("sale_items")
        .select("id,sale_id,item_id,price,inventory_items(imei,products(brand,model,variant))")
        .in("sale_id", chunk)
        .order("sale_id"),
      1000,
      { tiebreaker: "id" },
    )) as unknown as {
      id: string;
      sale_id: string;
      item_id: string;
      price: number;
      inventory_items: {
        imei: string;
        products: { brand: string; model: string; variant: string | null } | null;
      } | null;
    }[];
    for (const row of rows) {
      items.push({
        id: row.id,
        sale_id: row.sale_id,
        item_id: row.item_id,
        price: num(row.price),
        imei: row.inventory_items?.imei ?? null,
        brand: row.inventory_items?.products?.brand ?? null,
        model: row.inventory_items?.products?.model ?? null,
        variant: row.inventory_items?.products?.variant ?? null,
      });
    }
  }
  return items;
}

export async function fetchRetailerCollections(): Promise<RetailerCollection[]> {
  return fetchAllPages(
    db.from("retailer_collections").select("*").order("collected_on", { ascending: false }),
    1000,
    { tiebreaker: "id" },
  ) as Promise<RetailerCollection[]>;
}

export async function fetchRetailerCollectionAllocations(): Promise<
  RetailerCollectionAllocation[]
> {
  return fetchAllPages(
    db.from("retailer_collection_allocations").select("*").order("collection_id"),
    1000,
    { tiebreaker: "id" },
  ) as Promise<RetailerCollectionAllocation[]>;
}

export async function fetchRetailerLedger(): Promise<RetailerLedgerEntry[]> {
  return fetchAllPages(db.from("retailer_ledger").select("*").order("entry_date"), 1000, {
    tiebreaker: "id",
  }) as Promise<RetailerLedgerEntry[]>;
}

export async function fetchRetailerWriteOffs(): Promise<RetailerWriteOff[]> {
  return fetchAllPages(
    db.from("retailer_write_offs").select("*").order("written_off_on", { ascending: false }),
    1000,
    { tiebreaker: "id" },
  ) as Promise<RetailerWriteOff[]>;
}

export async function fetchRetailerWriteOffAllocations(): Promise<RetailerWriteOffAllocation[]> {
  return fetchAllPages(
    db.from("retailer_write_off_allocations").select("*").order("write_off_id"),
    1000,
    { tiebreaker: "id" },
  ) as Promise<RetailerWriteOffAllocation[]>;
}

export async function fetchSrCommissionAccruals(): Promise<SrCommissionAccrual[]> {
  return fetchAllPages(
    db.from("sr_commission_accruals").select("*").order("created_at", { ascending: false }),
    1000,
    { tiebreaker: "id" },
  ) as Promise<SrCommissionAccrual[]>;
}

/**
 * In-stock phones at dealer-house branches (is_dealer_house), with the
 * product label and sale price. purchase_price is never selected
 * (cost masking, migration 0091).
 */
export async function fetchDealerStock(): Promise<DealerStockItem[]> {
  const branches = (await fetchAllPages(
    db.from("branches").select("id,name,is_dealer_house").eq("is_dealer_house", true),
    1000,
    { tiebreaker: "id" },
  )) as { id: string }[];
  if (branches.length === 0) return [];
  const rows = (await fetchAllPages(
    db
      .from("inventory_items")
      .select("id,imei,imei2,branch_id,product_id,products(brand,model,variant,sale_price)")
      .in(
        "branch_id",
        branches.map((b) => b.id),
      )
      .eq("status", "in_stock")
      .order("created_at"),
    1000,
    { tiebreaker: "id" },
  )) as unknown as {
    id: string;
    imei: string;
    imei2: string | null;
    branch_id: string;
    product_id: string;
    products: {
      brand: string;
      model: string;
      variant: string | null;
      sale_price: number;
    } | null;
  }[];
  return rows
    .filter((row) => row.products)
    .map((row) => ({
      id: row.id,
      imei: row.imei,
      imei2: row.imei2,
      branch_id: row.branch_id,
      product_id: row.product_id,
      brand: row.products?.brand ?? "",
      model: row.products?.model ?? "",
      variant: row.products?.variant ?? null,
      sale_price: num(row.products?.sale_price),
    }));
}

// ---------------------------------------------------------------------------
// Writes — RPCs (server re-checks role / limits / stock)
// ---------------------------------------------------------------------------

async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw error;
  return data as T;
}

const orNull = (value: string | null | undefined) => value?.trim() || null;

export function createRetailerCreditSale(input: {
  assignmentId: string;
  items: { item_id: string; price: number }[];
  paid: number;
  method: string;
  overrideReason?: string;
  note?: string;
}): Promise<CreateCreditSaleResult> {
  // 0109: policy accruals are recorded atomically inside this RPC's
  // transaction (the old best-effort client call was denied for the
  // SR and silently skipped). No second call, no silent failure.
  return rpc<CreateCreditSaleResult>("create_retailer_credit_sale", {
    _assignment: input.assignmentId,
    _items: input.items,
    _paid: input.paid,
    _method: input.method,
    _override_reason: orNull(input.overrideReason),
    _note: orNull(input.note),
  });
}

/**
 * Dealer approver only (server-enforced, 0111): apply an SR's conflicted
 * offline retailer credit sale with an override reason — e.g. it clashed
 * on the credit limit/overdue rule at sync. The sale keeps its queued
 * date; the op is marked applied and audit-logged. An IMEI clash still
 * fails (first sync wins) and the op stays a visible conflict.
 */
export function resolveOfflineRetailerCreditSale(input: {
  clientRef: string;
  overrideReason: string;
}): Promise<CreateCreditSaleResult & { client_ref: string; status: string }> {
  return rpc("resolve_offline_retailer_credit_sale", {
    _client_ref: input.clientRef,
    _override_reason: input.overrideReason.trim(),
  });
}

/** Super Admin only (server-enforced). FIFO oldest due first. */
export function recordRetailerWriteOff(input: {
  assignmentId: string;
  amount: number;
  reason: string;
}): Promise<RecordWriteOffResult> {
  return rpc<RecordWriteOffResult>("record_retailer_write_off", {
    _assignment: input.assignmentId,
    _amount: input.amount,
    _reason: input.reason.trim(),
    _allocations: null,
  });
}

/** Super Admin only (server-enforced). Restores the due. */
export function voidRetailerWriteOff(
  writeOffId: string,
  reason: string,
): Promise<{ write_off_id: string; voucher_no: string; amount: number; balance: number }> {
  return rpc("void_retailer_write_off", {
    _write_off: writeOffId,
    _reason: reason.trim(),
  });
}

export function recordRetailerCollection(input: {
  assignmentId: string;
  amount: number;
  method: string;
  reference?: string;
  collectedOn: string;
  /** null → server applies FIFO (opening, then oldest invoice). */
  allocations: AllocationDraft[] | null;
  note?: string;
  chequeNo?: string;
  chequeDate?: string;
}): Promise<RecordCollectionResult> {
  return rpc<RecordCollectionResult>("record_retailer_collection", {
    _assignment: input.assignmentId,
    _amount: input.amount,
    _method: input.method,
    _reference: orNull(input.reference),
    _collected_on: input.collectedOn,
    _allocations: input.allocations,
    _note: orNull(input.note),
    _cheque_no: input.method === "cheque" ? orNull(input.chequeNo) : null,
    _cheque_date: input.method === "cheque" ? orNull(input.chequeDate) : null,
  });
}

export function setRetailerChequeStatus(
  collectionId: string,
  status: ChequeStatus,
  reason: string,
): Promise<void> {
  return rpc<void>("set_retailer_cheque_status", {
    _collection: collectionId,
    _status: status,
    _reason: orNull(reason),
  });
}

/** Super Admin only (server-enforced). */
export function updateRetailerCollection(input: {
  collectionId: string;
  amount: number;
  method: string;
  reference?: string;
  collectedOn: string;
  allocations: AllocationDraft[] | null;
  note?: string;
  reason: string;
}): Promise<void> {
  return rpc<void>("update_retailer_collection", {
    _collection: input.collectionId,
    _amount: input.amount,
    _method: input.method,
    _reference: orNull(input.reference),
    _collected_on: input.collectedOn,
    _allocations: input.allocations,
    _note: orNull(input.note),
    _reason: input.reason.trim(),
  });
}

/** Super Admin only (server-enforced). */
export function deleteRetailerCollection(collectionId: string, reason: string): Promise<void> {
  return rpc<void>("delete_retailer_collection", {
    _collection: collectionId,
    _reason: reason.trim(),
  });
}

/** Super Admin only (server-enforced). Discount is an amount in ৳. */
export function updateRetailerCreditSale(input: {
  saleId: string;
  discount: number;
  dueDate: string | null;
  reason: string;
}): Promise<void> {
  return rpc<void>("update_retailer_credit_sale", {
    _sale: input.saleId,
    _discount: input.discount,
    _due_date: input.dueDate,
    _reason: input.reason.trim(),
  });
}

/** Super Admin only (server-enforced). */
export function deleteRetailerCreditSale(saleId: string, reason: string): Promise<void> {
  return rpc<void>("delete_retailer_credit_sale", {
    _sale: saleId,
    _reason: reason.trim(),
  });
}

export function returnRetailerCreditSale(input: {
  saleId: string;
  reason: string;
  refundMethod: string;
}): Promise<void> {
  return rpc<void>("return_retailer_credit_sale", {
    _sale: input.saleId,
    _reason: input.reason.trim(),
    _refund_method: input.refundMethod,
  });
}
