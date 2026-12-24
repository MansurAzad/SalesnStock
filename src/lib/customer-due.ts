import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { whatsappLink } from "@/lib/retailer-credit";

// Customer due 360 (বাকি দেওয়া + বাকি আদায়), migrations 0101+0108.
//
// User rule 2026-12-24 evening (supersedes the same-day admin-only
// rule): Super Admin and Dealer House Admin (dealer_admin) keep
// every branch and full control (credit-limit override, write-off,
// void, credit limits). A branch manager may give due (cash sale
// and down-payment due on partner-financed sales), collect it and
// open the Due Centre for THEIR OWN BRANCH ONLY. The 0108 RPCs/RLS
// enforce the scope server-side; the client gates here only hide
// the UI from everyone else.
// The generated Database type does not include the 0101 RPCs yet,
// so the untyped handle is used (same pattern as retailer-credit).
const db = supabase as unknown as SupabaseClient;

export const CUSTOMER_CREDIT_SALE_TYPE = "customer_credit";

/** Full-control roles: every branch, override/write-off/void/limit. */
export const CUSTOMER_DUE_ADMIN_ROLES = ["super_admin", "dealer_admin"] as const;

/** Roles that may use customer due at all (manager = own branch). */
export const CUSTOMER_DUE_ROLES = [
  "super_admin",
  "dealer_admin",
  "branch_manager",
] as const;

export function canAdminCustomerDue(roles: readonly string[]): boolean {
  return roles.some((r) =>
    (CUSTOMER_DUE_ADMIN_ROLES as readonly string[]).includes(r),
  );
}

export function canUseCustomerDue(roles: readonly string[]): boolean {
  return roles.some((r) =>
    (CUSTOMER_DUE_ROLES as readonly string[]).includes(r),
  );
}

/** May this user give/collect due at `branchId`? Admins: any branch.
 *  Branch manager: only their own branch. Mirrors the 0108 RPCs. */
export function canUseCustomerDueAtBranch(
  me: { roles: readonly string[]; branch_id: string | null } | null | undefined,
  branchId: string | null | undefined,
): boolean {
  if (!me || !branchId) return false;
  if (canAdminCustomerDue(me.roles)) return true;
  return me.roles.includes("branch_manager") && me.branch_id === branchId;
}

export type DownPaymentSplit = {
  baseDownPayment: number;
  discount: number;
  due: number;
  paidNow: number;
  partnerReceivable: number;
  valid: boolean;
  error: string | null;
};

/**
 * Split a partner-financed down payment into paid now + discount +
 * due (0108). Partner receivable stays subtotal - base down payment;
 * the due is a customer receivable, never a discount.
 */
export function splitDownPayment(opts: {
  subtotal: number;
  baseDownPayment: number;
  discount: number;
  due: number;
}): DownPaymentSplit {
  const base = Math.max(0, opts.baseDownPayment);
  const discount = Math.max(0, opts.discount);
  const due = Math.max(0, opts.due);
  const paidNow = base - discount - due;
  const partnerReceivable = Math.max(0, opts.subtotal - base);
  let error: string | null = null;
  if (!(base > 0) || base >= opts.subtotal)
    error = "Down payment must be greater than zero and less than the subtotal.";
  else if (discount > base) error = "Discount cannot exceed the down payment.";
  else if (due > base - discount)
    error = "Due cannot exceed the down payment after discount.";
  else if (paidNow < 0)
    error = "Paid now + discount + due must equal the down payment.";
  return {
    baseDownPayment: base,
    discount,
    due,
    paidNow: Math.max(0, paidNow),
    partnerReceivable,
    valid: error === null,
    error,
  };
}

export const CUSTOMER_DUE_METHODS = [
  "cash",
  "bkash",
  "nagad",
  "bank",
  "cheque",
  "rocket",
  "card",
  "online",
] as const;

export type CustomerDueCustomer = {
  customer_id: string;
  name: string;
  phone: string;
  branch_id: string;
  branch_name: string;
  credit_limit: number | null;
  due: number;
  overdue: number;
  pending_cheque: number;
  invoice_count: number;
  oldest_due_date: string | null;
  not_yet_due: number;
  age_1_30: number;
  age_31_60: number;
  age_61_90: number;
  age_over_90: number;
  kisti_due: number;
};

export type CustomerDueInvoice = {
  sale_id: string;
  invoice_no: string;
  customer_id: string;
  branch_id: string;
  /** 'customer_credit' (cash due) or 'installment' (down-payment due). */
  sale_type: string;
  due_kind: "cash_due" | "down_payment";
  /** Amount the due is measured against: sale total, or the
   *  down-payment obligation amount. */
  due_base: number;
  total: number;
  paid: number;
  due: number;
  written_off: number;
  pending_cheque: number;
  due_date: string | null;
  created_at: string;
  overdue_days: number;
};

export type CustomerDueCollection = {
  id: string;
  receipt_no: string;
  customer_id: string;
  customer_name: string;
  customer_phone: string;
  branch_id: string;
  branch_name: string;
  kind: "collection" | "write_off";
  amount: number;
  method: string | null;
  reference: string | null;
  cheque_no: string | null;
  cheque_date: string | null;
  cheque_status: string;
  status: string;
  reason: string | null;
  collected_on: string;
  note: string | null;
  created_at: string;
};

export type CustomerDueFollowup = {
  id: string;
  customer_id: string;
  customer_name: string;
  branch_id: string;
  sale_id: string | null;
  channel: string;
  outcome: string;
  promised_date: string | null;
  promised_amount: number | null;
  note: string;
  created_at: string;
};

export type CustomerDueCentre = {
  today: string;
  summary: {
    total_due: number;
    overdue: number;
    pending_cheque: number;
    customers: number;
    invoices: number;
    collected_today: number;
    written_off_total: number;
  };
  customers: CustomerDueCustomer[];
  invoices: CustomerDueInvoice[];
  collections: CustomerDueCollection[];
  followups: CustomerDueFollowup[];
};

export type CustomerDueSummary = {
  customer_id: string;
  branch_id: string;
  due: number;
  overdue: number;
  pending_cheque: number;
  credit_limit: number | null;
};

const num = (v: unknown) => Number(v ?? 0);

/** Normalise the centre payload: numerics may arrive as strings and
 *  a persisted-cache round trip must stay plain JSON (no Map/Set). */
export function shapeCustomerDueCentre(raw: unknown): CustomerDueCentre {
  const r = (raw ?? {}) as Partial<CustomerDueCentre> & {
    summary?: Record<string, unknown>;
  };
  const s: Record<string, unknown> = r.summary ?? {};
  return {
    today: String(r.today ?? ""),
    summary: {
      total_due: num(s["total_due"]),
      overdue: num(s["overdue"]),
      pending_cheque: num(s["pending_cheque"]),
      customers: num(s["customers"]),
      invoices: num(s["invoices"]),
      collected_today: num(s["collected_today"]),
      written_off_total: num(s["written_off_total"]),
    },
    customers: (r.customers ?? []).map((c) => ({
      ...c,
      credit_limit: c.credit_limit === null ? null : num(c.credit_limit),
      due: num(c.due),
      overdue: num(c.overdue),
      pending_cheque: num(c.pending_cheque),
      invoice_count: num(c.invoice_count),
      not_yet_due: num(c.not_yet_due),
      age_1_30: num(c.age_1_30),
      age_31_60: num(c.age_31_60),
      age_61_90: num(c.age_61_90),
      age_over_90: num(c.age_over_90),
      kisti_due: num(c.kisti_due),
    })),
    invoices: (r.invoices ?? []).map((i) => ({
      ...i,
      sale_type: i.sale_type ?? "customer_credit",
      due_kind: i.due_kind ?? "cash_due",
      due_base: num(i.due_base ?? i.total),
      total: num(i.total),
      paid: num(i.paid),
      due: num(i.due),
      written_off: num(i.written_off),
      pending_cheque: num(i.pending_cheque),
      overdue_days: num(i.overdue_days),
    })),
    collections: (r.collections ?? []).map((c) => ({
      ...c,
      amount: num(c.amount),
    })),
    followups: (r.followups ?? []).map((f) => ({
      ...f,
      promised_amount:
        f.promised_amount === null ? null : num(f.promised_amount),
    })),
  };
}

export type AgeingBucket =
  | "not_yet_due"
  | "age_1_30"
  | "age_31_60"
  | "age_61_90"
  | "age_over_90";

/** Ageing bucket for an invoice, by whole days past its due date. */
export function ageingBucket(
  dueDate: string | null,
  today: string,
): AgeingBucket {
  if (!dueDate || dueDate >= today) return "not_yet_due";
  const days = Math.floor(
    (Date.parse(today) - Date.parse(dueDate)) / 86_400_000,
  );
  if (days <= 30) return "age_1_30";
  if (days <= 60) return "age_31_60";
  if (days <= 90) return "age_61_90";
  return "age_over_90";
}

/**
 * FIFO allocation preview (oldest due date first), mirroring the
 * server's customer_due_build_allocations: availability per invoice
 * is open due minus pending-cheque reservation. Returns null when
 * the amount exceeds total availability (advance is not accepted).
 */
export function fifoAllocations(
  invoices: readonly CustomerDueInvoice[],
  amount: number,
): { sale_id: string; invoice_no: string; amount: number }[] | null {
  if (!(amount > 0)) return null;
  const open = invoices
    .map((i) => ({ ...i, avail: i.due - i.pending_cheque }))
    .filter((i) => i.avail > 0)
    .sort(
      (a, b) =>
        (a.due_date ?? "9999-12-31").localeCompare(b.due_date ?? "9999-12-31") ||
        a.created_at.localeCompare(b.created_at),
    );
  let left = amount;
  const out: { sale_id: string; invoice_no: string; amount: number }[] = [];
  for (const inv of open) {
    if (left <= 0) break;
    const take = Math.min(inv.avail, left);
    out.push({ sale_id: inv.sale_id, invoice_no: inv.invoice_no, amount: take });
    left -= take;
  }
  return left > 0 ? null : out;
}

/** Would giving `newDue` more need an override reason? Mirrors the
 *  server: over the credit limit (null = no limit, 0 = no credit)
 *  or any old due already overdue. */
export function dueNeedsOverride(opts: {
  existingDue: number;
  overdueDue: number;
  newDue: number;
  creditLimit: number | null;
}): boolean {
  return (
    (opts.creditLimit !== null &&
      opts.existingDue + opts.newDue > opts.creditLimit) ||
    opts.overdueDue > 0
  );
}

/** WhatsApp reminder link with the customer's due summary. */
export function customerDueWhatsapp(
  customer: Pick<CustomerDueCustomer, "name" | "phone" | "due" | "overdue" | "oldest_due_date">,
  branchName?: string,
): string | null {
  const lines = [
    `আসসালামু আলাইকুম ${customer.name},`,
    branchName ? `${branchName} থেকে জানানো হচ্ছে।` : "",
    `আপনার বাকি আছে ৳${customer.due.toLocaleString("en-IN")}` +
      (customer.overdue > 0
        ? `, যার মধ্যে ৳${customer.overdue.toLocaleString("en-IN")} মেয়াদোত্তীর্ণ।`
        : "।"),
    customer.oldest_due_date
      ? `সবচেয়ে পুরোনো বাকির তারিখ: ${customer.oldest_due_date}।`
      : "",
    "অনুগ্রহ করে বাকি পরিশোধ করুন। ধন্যবাদ।",
  ].filter(Boolean);
  return whatsappLink(customer.phone, lines.join("\n"));
}

async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw error;
  return data as T;
}

const orNull = (v: string | null | undefined) => v?.trim() || null;

export async function fetchCustomerDueCentre(
  branch: string | null,
): Promise<CustomerDueCentre> {
  const raw = await rpc<unknown>("customer_due_centre", { _branch: branch });
  return shapeCustomerDueCentre(raw);
}

export async function fetchCustomerDueSummary(
  customerId: string,
): Promise<CustomerDueSummary> {
  const raw = await rpc<Record<string, unknown>>("customer_due_summary", {
    _customer: customerId,
  });
  return {
    customer_id: String(raw["customer_id"]),
    branch_id: String(raw["branch_id"]),
    due: num(raw["due"]),
    overdue: num(raw["overdue"]),
    pending_cheque: num(raw["pending_cheque"]),
    credit_limit:
      raw["credit_limit"] === null ? null : num(raw["credit_limit"]),
  };
}

export type CollectionResult = {
  id: string;
  receipt_no: string;
  amount: number;
  method?: string;
  cheque_status?: string;
  allocations?: { sale_id: string; invoice_no: string; amount: number }[];
  remaining_due: number;
};

export function recordCustomerCollection(input: {
  customerId: string;
  amount: number;
  method: string;
  reference?: string;
  chequeNo?: string;
  chequeDate?: string;
  collectedOn?: string;
  note?: string;
}): Promise<CollectionResult> {
  return rpc<CollectionResult>("record_customer_collection", {
    _customer: input.customerId,
    _amount: input.amount,
    _method: input.method,
    _reference: orNull(input.reference),
    _cheque_no: orNull(input.chequeNo),
    _cheque_date: orNull(input.chequeDate),
    _collected_on: orNull(input.collectedOn),
    _note: orNull(input.note),
    _allocations: null,
  });
}

export function recordCustomerWriteOff(input: {
  customerId: string;
  amount: number;
  reason: string;
}): Promise<CollectionResult> {
  return rpc<CollectionResult>("record_customer_write_off", {
    _customer: input.customerId,
    _amount: input.amount,
    _reason: input.reason,
    _allocations: null,
  });
}

export function setCustomerChequeStatus(
  collectionId: string,
  status: "cleared" | "bounced",
): Promise<void> {
  return rpc<void>("set_customer_cheque_status", {
    _collection: collectionId,
    _status: status,
  });
}

export function voidCustomerCollection(
  collectionId: string,
  reason: string,
): Promise<void> {
  return rpc<void>("void_customer_collection", {
    _collection: collectionId,
    _reason: reason,
  });
}

export function setCustomerCreditLimit(
  customerId: string,
  limit: number | null,
): Promise<void> {
  return rpc<void>("set_customer_credit_limit", {
    _customer: customerId,
    _limit: limit,
  });
}

export function recordCustomerDueFollowup(input: {
  customerId: string;
  channel: string;
  outcome: string;
  note: string;
  promisedDate?: string;
  promisedAmount?: number | undefined;
}): Promise<string> {
  return rpc<string>("record_customer_due_followup", {
    _customer: input.customerId,
    _channel: input.channel,
    _outcome: input.outcome,
    _note: input.note,
    _sale: null,
    _promised_date: orNull(input.promisedDate),
    _promised_amount: input.promisedAmount ?? null,
  });
}
