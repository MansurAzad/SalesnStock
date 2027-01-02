import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";

// 0129 — sale / purchase detailed invoice + full CRUD (Super Admin).
// One detail RPC per document returns every section (items with
// qty/IMEI, customer/retailer/SR/branch, partner case, kisti,
// due obligations, collections, retailer ledger, policy, SR
// commission, consignment link, cash-book rows; purchase: supplier,
// items, payments, supplier allocations, PO receipts). Full edit
// goes through update_sale_full / update_purchase_full; delete
// through the existing delete_sale / delete_purchase (now
// quantity-safe and retailer-aware server-side).

const db = supabase as unknown as SupabaseClient;

export type DetailItem = {
  id: string;
  item_id: string | null;
  product_id: string | null;
  brand: string | null;
  model: string | null;
  variant: string | null;
  kind: string | null;
  tracking_mode: string | null;
  imei: string | null;
  imei2: string | null;
  item_status: string | null;
  qty: number;
  price?: number;
  unit_price?: number | null;
  cost?: number | null;
  line_cost?: number | null;
  unit_cost?: number | null;
  returned?: boolean;
  sold_sale_id?: string | null;
  commission_type?: string | null;
  commission_rate?: number | null;
  commission_base?: string | null;
  commission_amount?: number | null;
};

export type SaleDetail = {
  sale: Record<string, unknown> & {
    id: string;
    invoice_no: string;
    sale_type: string;
    status: string;
    branch_id: string;
    customer_id: string | null;
    retailer_id: string | null;
    subtotal: number;
    discount: number;
    down_payment_discount: number;
    total: number;
    paid: number;
    payment_method: string;
    due_date: string | null;
    discount_reason: string | null;
    created_at: string;
  };
  branch: { id: string; name: string; address?: string | null; phone?: string | null } | null;
  customer: {
    id: string;
    name: string;
    phone?: string | null;
    nid?: string | null;
    address?: string | null;
  } | null;
  retailer: {
    id: string;
    shop_name: string;
    owner_name?: string | null;
    phone?: string | null;
    address?: string | null;
  } | null;
  sr: { id: string; full_name: string; email: string } | null;
  created_by_profile: { id: string; full_name: string; email: string } | null;
  items: DetailItem[];
  finance_case:
    | (Record<string, unknown> & {
        id: string;
        partner_id: string;
        partner_name?: string;
        amount: number;
        commission: number;
        status: string;
        payer_name?: string | null;
        ref_no?: string | null;
      })
    | null;
  finance_ledger: Record<string, unknown>[];
  installment_plan: Record<string, unknown> | null;
  installments: Record<string, unknown>[];
  due_obligations: Record<string, unknown>[];
  customer_collections: Record<string, unknown>[];
  retailer_ledger: Record<string, unknown>[];
  retailer_collections: Record<string, unknown>[];
  policy_accruals: Record<string, unknown>[];
  sr_commission: Record<string, unknown>[];
  consignment: Record<string, unknown>[];
  transactions: Record<string, unknown>[];
  can_edit: boolean;
  cost_visible: boolean;
};

export type PurchaseDetail = {
  purchase: Record<string, unknown> & {
    id: string;
    supplier_id: string;
    branch_id: string;
    supplier_invoice: string | null;
    total: number;
    returned: number;
    paid: number;
    note: string | null;
    due_date: string | null;
    created_at: string;
    seq_no: number | null;
  };
  branch: { id: string; name: string } | null;
  supplier: { id: string; name: string; phone?: string | null; address?: string | null } | null;
  created_by_profile: { id: string; full_name: string; email: string } | null;
  items: DetailItem[];
  payments: {
    id: string;
    amount: number;
    method: string;
    created_at: string;
    supplier_entry_id?: string | null;
  }[];
  supplier_allocations: Record<string, unknown>[];
  purchase_order_receipts: Record<string, unknown>[];
  transactions: Record<string, unknown>[];
  can_edit: boolean;
  cost_visible: boolean;
};

async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw new Error(error.message);
  return data as T;
}

export function fetchSaleDetail(saleId: string): Promise<SaleDetail> {
  return rpc<SaleDetail>("get_sale_detail", { _sale: saleId });
}

export function fetchPurchaseDetail(purchaseId: string): Promise<PurchaseDetail> {
  return rpc<PurchaseDetail>("get_purchase_detail", { _purchase: purchaseId });
}

export type SaleLineInput = {
  item_id?: string | null;
  product_id?: string | null;
  qty: number;
  price: number;
};

export type PurchaseLineInput = {
  item_id?: string | null;
  product_id?: string | null;
  qty: number;
  cost: number;
  returned?: boolean;
};

/** Edit form shows unit price per piece; the RPC takes line amount. */
export function unitPriceFromLineTotal(lineTotal: number, qty: number): number {
  return Math.round((Number(lineTotal || 0) / Math.max(1, Number(qty || 1))) * 100) / 100;
}

export function lineTotalFromUnitPrice(unitPrice: number, qty: number): number {
  return Math.round(Number(unitPrice || 0) * Number(qty || 0) * 100) / 100;
}

export function validateSaleLines(lines: SaleLineInput[]): string | null {
  if (!lines.length) return "A sale needs at least one item line";
  const imeis = new Set<string>();
  for (const l of lines) {
    if (!Number.isFinite(l.qty) || l.qty <= 0) return "Every line needs quantity above zero";
    if (!Number.isFinite(l.price) || l.price < 0) return "Every line price must be at least zero";
    if (l.item_id) {
      if (l.qty !== 1) return "An IMEI phone line quantity must be 1";
      if (imeis.has(l.item_id)) return "The same IMEI appears twice in this sale";
      imeis.add(l.item_id);
    } else if (!l.product_id) {
      return "Every line needs an IMEI item or a product";
    }
  }
  return null;
}

export function validatePurchaseLines(lines: PurchaseLineInput[]): string | null {
  if (!lines.length) return "A purchase needs at least one item line";
  const imeis = new Set<string>();
  for (const l of lines) {
    if (!Number.isFinite(l.qty) || l.qty <= 0) return "Every line needs quantity above zero";
    if (!Number.isFinite(l.cost) || l.cost < 0) return "Every line cost must be at least zero";
    if (l.item_id) {
      if (l.qty !== 1) return "An IMEI phone line quantity must be 1";
      if (imeis.has(l.item_id)) return "The same IMEI appears twice in this purchase";
      imeis.add(l.item_id);
    } else if (!l.product_id) {
      return "Every line needs an IMEI item or a product";
    }
  }
  return null;
}

/**
 * Canonical totals preview. Installment: discount comes only from
 * the down payment — product price (subtotal) and partner
 * receivable (subtotal − down payment) never move with discount.
 */
export function previewSaleTotals(args: {
  saleType: string;
  lines: SaleLineInput[];
  discount: number;
  downPayment: number;
  downPaymentDiscount: number;
  paid: number;
}): {
  subtotal: number;
  total: number;
  paid: number;
  due: number;
  partnerReceivable: number | null;
} {
  const subtotal = args.lines.reduce((a, l) => a + Number(l.price || 0), 0);
  if (args.saleType === "installment") {
    const total = subtotal - args.downPaymentDiscount;
    const paid = args.downPayment - args.downPaymentDiscount;
    return {
      subtotal,
      total,
      paid,
      due: total - paid,
      partnerReceivable: subtotal - args.downPayment,
    };
  }
  const total = subtotal - args.discount;
  return { subtotal, total, paid: args.paid, due: total - args.paid, partnerReceivable: null };
}

export function previewPurchaseTotals(
  lines: PurchaseLineInput[],
  payments: { amount: number }[],
): { total: number; returned: number; paid: number; due: number } {
  const total = lines.reduce((a, l) => a + l.qty * Number(l.cost || 0), 0);
  const returned = lines
    .filter((l) => l.returned)
    .reduce((a, l) => a + l.qty * Number(l.cost || 0), 0);
  const paid = payments.reduce((a, p) => a + Number(p.amount || 0), 0);
  return { total, returned, paid, due: total - returned - paid };
}

export async function updateSaleFull(
  saleId: string,
  patch: Record<string, unknown>,
  reason: string,
): Promise<SaleDetail> {
  if (!reason.trim()) throw new Error("A reason is required to edit a sale");
  return rpc<SaleDetail>("update_sale_full", {
    _sale: saleId,
    _patch: patch,
    _reason: reason.trim(),
  });
}

export async function updatePurchaseFull(
  purchaseId: string,
  patch: Record<string, unknown>,
  reason: string,
): Promise<PurchaseDetail> {
  if (!reason.trim()) throw new Error("A reason is required to edit a purchase");
  return rpc<PurchaseDetail>("update_purchase_full", {
    _purchase: purchaseId,
    _patch: patch,
    _reason: reason.trim(),
  });
}

export async function deleteSaleFull(
  saleId: string,
  reason: string,
  forcePaid: boolean,
): Promise<void> {
  if (!reason.trim()) throw new Error("A reason is required to delete a sale");
  await rpc("delete_sale", {
    _sale: saleId,
    _reason: reason.trim(),
    _force_paid: forcePaid,
  });
}

export async function deletePurchaseFull(
  purchaseId: string,
  reason: string,
  forcePaid: boolean,
): Promise<void> {
  if (!reason.trim()) throw new Error("A reason is required to delete a purchase");
  await rpc("delete_purchase", {
    _purchase: purchaseId,
    _reason: reason.trim(),
    _force_paid: forcePaid,
  });
}

export function itemLabel(i: DetailItem): string {
  return [i.brand, i.model, i.variant].filter(Boolean).join(" ") || "Item";
}

export function saleTypeLabel(t: string): string {
  return (
    {
      cash: "Cash sale",
      installment: "Installment / partner-financed sale",
      customer_credit: "Due (বাকি) sale",
      retailer_credit: "Retailer credit sale",
    }[t] ?? t
  );
}

/** Excel/CSV rows for the detailed invoice. */
export function saleDetailCsvRows(d: SaleDetail): Record<string, unknown>[] {
  const s = d.sale;
  const head = {
    invoice_no: s.invoice_no,
    type: saleTypeLabel(s.sale_type),
    status: s.status,
    date: s.created_at,
    branch: d.branch?.name ?? "",
    customer: d.customer?.name ?? "",
    customer_phone: d.customer?.phone ?? "",
    retailer: d.retailer?.shop_name ?? "",
    sr: d.sr?.full_name ?? "",
    method: s.payment_method,
    subtotal: Number(s.subtotal),
    discount: Number(s.discount),
    down_payment_discount: Number(s.down_payment_discount),
    total: Number(s.total),
    paid: Number(s.paid),
    due: Number(s.total) - Number(s.paid),
    partner: d.finance_case?.partner_name ?? "",
    partner_receivable: d.finance_case ? Number(d.finance_case.amount) : "",
    due_date: s.due_date ?? "",
  };
  return d.items.map((i) => ({
    ...head,
    product: itemLabel(i),
    imei: i.imei ?? "",
    imei2: i.imei2 ?? "",
    qty: i.qty,
    unit_price: i.unit_price ?? "",
    line_price: Number(i.price ?? 0),
  }));
}

export function purchaseDetailCsvRows(d: PurchaseDetail): Record<string, unknown>[] {
  const p = d.purchase;
  const head = {
    purchase_no: p.seq_no ?? "",
    supplier_invoice: p.supplier_invoice ?? "",
    date: p.created_at,
    branch: d.branch?.name ?? "",
    supplier: d.supplier?.name ?? "",
    total: Number(p.total),
    returned: Number(p.returned),
    paid: Number(p.paid),
    supplier_due: Number(p.total) - Number(p.returned) - Number(p.paid),
    due_date: p.due_date ?? "",
    note: p.note ?? "",
  };
  return d.items.map((i) => ({
    ...head,
    product: itemLabel(i),
    imei: i.imei ?? "",
    imei2: i.imei2 ?? "",
    qty: i.qty,
    unit_cost: i.cost ?? "",
    line_cost: i.line_cost ?? "",
    returned: i.returned ? "yes" : "no",
    item_status: i.item_status ?? "",
  }));
}

export function saleWhatsAppText(d: SaleDetail): string {
  const s = d.sale;
  const lines = d.items.map(
    (i) =>
      `${itemLabel(i)}${i.imei ? ` (IMEI ${i.imei})` : ""} × ${i.qty} — ৳${Number(i.price ?? 0).toLocaleString("en-IN")}`,
  );
  return [
    `Invoice ${s.invoice_no} — ${saleTypeLabel(s.sale_type)}`,
    d.branch?.name ?? "",
    ...lines,
    `Total ৳${Number(s.total).toLocaleString("en-IN")} · Paid ৳${Number(s.paid).toLocaleString("en-IN")} · Due ৳${(Number(s.total) - Number(s.paid)).toLocaleString("en-IN")}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function purchaseWhatsAppText(d: PurchaseDetail): string {
  const p = d.purchase;
  const lines = d.items.map(
    (i) =>
      `${itemLabel(i)}${i.imei ? ` (IMEI ${i.imei})` : ""} × ${i.qty} — ৳${Number(i.line_cost ?? 0).toLocaleString("en-IN")}`,
  );
  return [
    `Purchase ${p.supplier_invoice || p.seq_no || ""} — ${d.supplier?.name ?? ""}`,
    d.branch?.name ?? "",
    ...lines,
    `Total ৳${Number(p.total).toLocaleString("en-IN")} · Paid ৳${Number(p.paid).toLocaleString("en-IN")} · Due ৳${(Number(p.total) - Number(p.returned) - Number(p.paid)).toLocaleString("en-IN")}`,
  ]
    .filter(Boolean)
    .join("\n");
}
