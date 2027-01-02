/**
 * SR consignment / van-sales 360 (0127) — pure helpers + RPC
 * wrappers.
 *
 * Central Dealer House issues IMEI phones + accessory quantity to
 * a named SR (issue challan, NOT a sale; stock moves house -> SR
 * custody, still house-owned). The SR sells from custody to his
 * own assigned retailers; the route sale reuses the existing
 * retailer credit sale server-side (retailer ledger, credit
 * limit/overdue/override, price-list minimum, atomic policy
 * accrual), money received from the retailer stays with the SR
 * until deposit, and deposit reuses the existing retailer
 * collection (FIFO, cheque pending until clear, commission on
 * collection). Unsold goods return to house stock at settlement;
 * shortage/damage becomes an SR liability (no automatic salary
 * deduction). Every summary shows quantity AND taka value for
 * every category: issued, sold, returned, deposited by method,
 * retailer due remaining, discount, still in hand, shortage.
 */
import { supabase } from "@/integrations/supabase/client";
import { enqueue } from "@/lib/offline";

export const SC_MANAGE_ROLES = ["super_admin", "dealer_admin", "dealer_manager"] as const;
export const SC_VIEW_ALL_ROLES = [
  "super_admin",
  "dealer_admin",
  "dealer_manager",
  "accountant",
  "auditor",
  "owner",
] as const;
export const SC_PAGE_ROLES = [...SC_VIEW_ALL_ROLES, "sr"] as const;

export function canManageConsignment(roles: readonly string[]): boolean {
  return roles.some((r) => (SC_MANAGE_ROLES as readonly string[]).includes(r));
}
export function canViewConsignmentPage(roles: readonly string[]): boolean {
  return roles.some((r) => (SC_PAGE_ROLES as readonly string[]).includes(r));
}
/** Accountant / auditor / owner: complete picture, read-only. */
export function isConsignmentReadOnly(roles: readonly string[]): boolean {
  return !canManageConsignment(roles) && !roles.includes("sr");
}

export type ConsignmentSummary = {
  sr_user_id: string | null;
  from: string;
  to: string;
  issued_qty: number;
  issued_value: number;
  sold_qty: number;
  sold_value: number;
  sold_gross_value: number;
  discount: number;
  received_from_retailer: number;
  returned_qty: number;
  returned_value: number;
  in_hand_qty: number;
  in_hand_value: number;
  shortage_qty: number;
  shortage_value: number;
  damaged_qty: number;
  damaged_value: number;
  deposited_total: number;
  deposited_by_method: Record<string, number>;
  cash_deposited: number;
  cheque_pending: number;
  retailer_due_remaining: number;
  consignment_unpaid: number;
  cash_with_sr: number;
  open_liability_qty: number;
  open_liability_amount: number;
  ageing: {
    days_0_3_qty: number;
    days_4_7_qty: number;
    days_8_plus_qty: number;
    days_8_plus_value: number;
  };
};

export type ConsignmentLine = {
  id: string;
  kind: "phone" | "accessory" | "button_phone";
  item_id: string | null;
  product_id: string;
  product_label: string;
  imei: string | null;
  brand: string;
  qty_issued: number;
  qty_sold: number;
  qty_returned: number;
  qty_shortage: number;
  qty_damaged: number;
  qty_in_hand: number;
  unit_price: number;
  sold_value: number;
  status: string;
  age_days: number;
};

export type ConsignmentIssue = {
  id: string;
  challan_no: string;
  sr_user_id: string;
  sr_name: string | null;
  brand: string;
  status: string;
  issued_on: string;
  acknowledged_at: string | null;
  note: string | null;
  qty: number;
  value: number;
  sold_qty: number;
  sold_value: number;
  returned_qty: number;
  returned_value: number;
  in_hand_qty: number;
  in_hand_value: number;
  shortage_qty: number;
  shortage_value: number;
  lines: ConsignmentLine[];
};

export type ConsignmentCustody = {
  id: string;
  issue_id: string;
  challan_no: string;
  sr_user_id: string;
  sr_name: string | null;
  brand: string;
  kind: "phone" | "accessory" | "button_phone";
  item_id: string | null;
  product_id: string;
  product_label: string;
  imei: string | null;
  qty_in_hand: number;
  unit_price: number;
  value: number;
  issued_on: string;
  age_days: number;
};

export type ConsignmentSale = {
  id: string;
  sr_user_id: string;
  sr_name: string | null;
  assignment_id: string;
  retailer_id: string;
  retailer_name: string | null;
  brand: string;
  invoice_no: string | null;
  accessory_invoice_no: string | null;
  sale_id?: string | null;
  accessory_sale_id?: string | null;
  qty: number;
  gross_value: number;
  discount: number;
  total: number;
  received_now: number;
  received_method: string | null;
  retailer_due: number;
  status: string;
  created_at: string;
};

export type ConsignmentSettlement = {
  id: string;
  settlement_no: string;
  sr_user_id: string;
  sr_name: string | null;
  status: string;
  opened_on: string;
  closed_at: string | null;
  summary: ConsignmentSummary | null;
  note: string | null;
};

export type ConsignmentDeposit = {
  id: string;
  settlement_id: string | null;
  sr_user_id: string;
  sr_name: string | null;
  retailer_name: string | null;
  amount: number;
  method: string;
  reference: string | null;
  receipt_no: string | null;
  status: string;
  deposited_on: string;
  cheque_status: string | null;
};

export type CommissionChartRow = {
  id: string;
  product_id: string;
  brand: string;
  model: string;
  variant: string | null;
  commission_type: "percent" | "fixed";
  rate: number;
  base_type: "collected" | "sale_price";
  effective_from: string;
  effective_to: string | null;
  active: boolean;
  note: string | null;
};

export type CommissionPayout = {
  id: string;
  voucher_no: string;
  sr_user_id: string;
  sr_name: string | null;
  amount: number;
  method: string;
  paid_on: string;
  reference: string | null;
  status: string;
};

export type SrLiability = {
  id: string;
  sr_user_id: string;
  sr_name: string | null;
  kind: "shortage" | "damage";
  qty: number;
  amount: number;
  status: string;
  reason: string;
  settlement_id: string | null;
  decision_type: string;
  decision_amount: number | null;
  responsible_name: string | null;
  decision_note: string | null;
  created_at: string;
};

export type ConsignmentDashboard = {
  summary: ConsignmentSummary;
  stock_locations: {
    dealer_house_qty: number;
    sr_custody_qty: number;
    sr_custody_value: number;
    shop_qty: number;
    total_owned_qty: number;
  } | null;
  can_manage: boolean;
  is_super_admin: boolean;
  sr_summaries: { sr_user_id: string; sr_name: string | null; summary: ConsignmentSummary }[];
  issues: ConsignmentIssue[];
  custody: ConsignmentCustody[];
  sales: ConsignmentSale[];
  settlements: ConsignmentSettlement[];
  deposits: ConsignmentDeposit[];
  liabilities: SrLiability[];
  ageing_days: number;
  commission_chart: CommissionChartRow[];
  commission: {
    calculated_pending: number;
    paid_received: number;
    remaining_to_give: number;
    payouts: CommissionPayout[];
  };
  alerts: {
    type: string;
    sr_user_id: string;
    sr_name: string | null;
    imei: string | null;
    product_label: string;
    qty: number;
    value: number;
    age_days: number;
  }[];
};

const num = (v: unknown) => Number(v ?? 0) || 0;

export function normalizeSummary(
  raw: Record<string, unknown> | null | undefined,
): ConsignmentSummary {
  const s = (raw ?? {}) as Partial<ConsignmentSummary>;
  const ageing = s.ageing ?? ({} as ConsignmentSummary["ageing"]);
  return {
    sr_user_id: (s.sr_user_id as string | null) ?? null,
    from: String(s.from ?? ""),
    to: String(s.to ?? ""),
    issued_qty: num(s.issued_qty),
    issued_value: num(s.issued_value),
    sold_qty: num(s.sold_qty),
    sold_value: num(s.sold_value),
    sold_gross_value: num(s.sold_gross_value),
    discount: num(s.discount),
    received_from_retailer: num(s.received_from_retailer),
    returned_qty: num(s.returned_qty),
    returned_value: num(s.returned_value),
    in_hand_qty: num(s.in_hand_qty),
    in_hand_value: num(s.in_hand_value),
    shortage_qty: num(s.shortage_qty),
    shortage_value: num(s.shortage_value),
    damaged_qty: num(s.damaged_qty),
    damaged_value: num(s.damaged_value),
    deposited_total: num(s.deposited_total),
    deposited_by_method: Object.fromEntries(
      Object.entries(s.deposited_by_method ?? {}).map(([k, v]) => [k, num(v)]),
    ),
    cash_deposited: num(s.cash_deposited),
    cheque_pending: num(s.cheque_pending),
    retailer_due_remaining: num(s.retailer_due_remaining),
    consignment_unpaid: num(s.consignment_unpaid),
    cash_with_sr: num(s.cash_with_sr),
    open_liability_qty: num(s.open_liability_qty),
    open_liability_amount: num(s.open_liability_amount),
    ageing: {
      days_0_3_qty: num(ageing.days_0_3_qty),
      days_4_7_qty: num(ageing.days_4_7_qty),
      days_8_plus_qty: num(ageing.days_8_plus_qty),
      days_8_plus_value: num(ageing.days_8_plus_value),
    },
  };
}

/** One row per category: label, quantity, taka value. The complete
 * picture the owner asked for — used on screen, print, WhatsApp
 * and Excel so every surface shows the same numbers. */
export type SummaryRow = { label: string; qty: number | null; value: number };

export function summaryRows(s: ConsignmentSummary): SummaryRow[] {
  const rows: SummaryRow[] = [
    { label: "Goods given to SR", qty: s.issued_qty, value: s.issued_value },
    { label: "Goods sold", qty: s.sold_qty, value: s.sold_value },
    { label: "Discount given", qty: null, value: s.discount },
    { label: "Money received from retailer", qty: null, value: s.received_from_retailer },
    { label: "Goods returned to house", qty: s.returned_qty, value: s.returned_value },
    {
      label: "Returned goods + money deposited together",
      qty: s.returned_qty,
      value: s.returned_value + s.deposited_total,
    },
    { label: "Money deposited", qty: null, value: s.deposited_total },
  ];
  for (const [method, amount] of Object.entries(s.deposited_by_method).sort()) {
    rows.push({ label: `Deposited by ${method}`, qty: null, value: amount });
  }
  rows.push(
    { label: "Cheque pending (not cleared)", qty: null, value: s.cheque_pending },
    { label: "Retailer due remaining", qty: null, value: s.retailer_due_remaining },
    { label: "Cash still with SR", qty: null, value: s.cash_with_sr },
    { label: "Still in SR hand", qty: s.in_hand_qty, value: s.in_hand_value },
    { label: "Shortage", qty: s.shortage_qty, value: s.shortage_value },
    { label: "Damaged", qty: s.damaged_qty, value: s.damaged_value },
    { label: "SR liability open", qty: s.open_liability_qty, value: s.open_liability_amount },
  );
  return rows;
}

/** Reconciliation equations; true when the account balances. */
export function summaryBalances(s: ConsignmentSummary): {
  qtyOk: boolean;
  moneyOk: boolean;
} {
  const qtyOk =
    s.issued_qty === s.sold_qty + s.returned_qty + s.in_hand_qty + s.shortage_qty + s.damaged_qty;
  // Sold total = deposited (cleared part) + consignment unpaid;
  // cheque pending is inside deposited_total but not yet cleared.
  const moneyOk =
    Math.abs(s.sold_value - (s.deposited_total - s.cheque_pending + s.consignment_unpaid)) < 0.01 ||
    s.sold_value === 0;
  return { qtyOk, moneyOk };
}

export function consignmentWhatsAppText(
  title: string,
  s: ConsignmentSummary,
  fmt: (n: number) => string,
): string {
  const lines = summaryRows(s).map(
    (r) => `${r.label}: ${r.qty === null ? "" : `${r.qty} pcs, `}${fmt(r.value)}`,
  );
  return [title, ...lines].join("\n");
}

export function consignmentExcelRows(title: string, s: ConsignmentSummary): (string | number)[][] {
  return [
    [title],
    ["Category", "Quantity", "Taka value"],
    ...summaryRows(s).map((r) => [r.label, r.qty ?? "", r.value] as (string | number)[]),
  ];
}

const esc = (v: unknown) =>
  String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

export function consignmentPrintHtml(
  title: string,
  s: ConsignmentSummary,
  fmt: (n: number) => string,
  detailLines: string[] = [],
): string {
  const rows = summaryRows(s)
    .map(
      (r) =>
        `<tr><td>${esc(r.label)}</td><td style="text-align:right">${r.qty === null ? "—" : r.qty}</td><td style="text-align:right">${esc(fmt(r.value))}</td></tr>`,
    )
    .join("");
  const detail = detailLines.length
    ? `<h3>Items</h3><pre style="font-family:inherit;white-space:pre-wrap">${esc(detailLines.join("\n"))}</pre>`
    : "";
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;padding:24px;color:#111}table{width:100%;border-collapse:collapse}td,th{border-bottom:1px solid #ddd;padding:6px 8px}th{text-align:left}</style>
</head><body><h2>${esc(title)}</h2>
<table><thead><tr><th>Category</th><th style="text-align:right">Quantity</th><th style="text-align:right">Taka value</th></tr></thead>
<tbody>${rows}</tbody></table>${detail}
<p style="color:#555;font-size:12px">SR consignment — Central Dealer House. Issue/return is not a sale; retailer due stays in the retailer ledger.</p>
</body></html>`;
}

export function openPrintWindow(html: string) {
  const w = window.open("", "_blank");
  if (!w) return;
  w.document.write(html);
  w.document.close();
  w.focus();
  w.print();
}

// ------------------------------------------------------------ RPC wrappers
async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(fn as never, args as never);
  if (error) throw error;
  return data as T;
}

export async function fetchConsignmentDashboard(
  sr: string | null,
  from: string | null,
  to: string | null,
): Promise<ConsignmentDashboard> {
  const raw = await rpc<Record<string, unknown>>("get_sr_consignment_dashboard", {
    _sr: sr,
    _from: from,
    _to: to,
  });
  const d = raw as unknown as ConsignmentDashboard;
  return {
    ...d,
    summary: normalizeSummary(raw["summary"] as Record<string, unknown>),
    sr_summaries: (d.sr_summaries ?? []).map((x) => ({
      ...x,
      summary: normalizeSummary(x.summary as unknown as Record<string, unknown>),
    })),
    settlements: (d.settlements ?? []).map((x) => ({
      ...x,
      summary: x.summary ? normalizeSummary(x.summary as unknown as Record<string, unknown>) : null,
    })),
  };
}

export function issueConsignment(input: {
  sr: string;
  brand: string;
  items: { imei?: string; item_id?: string }[];
  accessories: { product_id: string; qty: number }[];
  note?: string | undefined;
}) {
  return rpc<{ id: string; challan_no: string; qty: number; value: number }>(
    "issue_sr_consignment",
    {
      _sr: input.sr,
      _brand: input.brand,
      _items: input.items,
      _accessories: input.accessories,
      _note: input.note ?? null,
      _client_ref: crypto.randomUUID(),
    },
  );
}

export function acknowledgeConsignment(issue: string) {
  return rpc("acknowledge_sr_consignment", { _issue: issue });
}

export function cancelConsignmentIssue(issue: string, reason: string) {
  return rpc("cancel_sr_consignment_issue", { _issue: issue, _reason: reason });
}

export type ConsignmentSaleLineInput = { line_id: string; qty?: number; price?: number };

export function sellConsignment(input: {
  assignment: string;
  lines: ConsignmentSaleLineInput[];
  receivedNow: number;
  receivedMethod: string;
  overrideReason?: string | undefined;
  note?: string | undefined;
}) {
  return rpc<{
    id: string;
    sale_id: string | null;
    accessory_sale_id: string | null;
    invoice_no: string | null;
    qty: number;
    total: number;
    discount: number;
    received_now: number;
    retailer_due: number;
  }>("sell_sr_consignment", {
    _assignment: input.assignment,
    _lines: input.lines,
    _received_now: input.receivedNow,
    _received_method: input.receivedMethod,
    _override_reason: input.overrideReason ?? null,
    _note: input.note ?? null,
    _client_ref: crypto.randomUUID(),
  });
}

/** Offline route sale: queued on device, replayed through
 * apply_offline_op -> sell_sr_consignment (client_ref idempotent,
 * first sync wins, custody/credit re-checked at sync). */
export async function queueConsignmentSaleOffline(
  input: {
    assignment: string;
    lines: ConsignmentSaleLineInput[];
    receivedNow: number;
    receivedMethod: string;
    overrideReason?: string | undefined;
    note?: string | undefined;
  },
  label: string,
  userId?: string,
) {
  return enqueue(
    "sr_consignment_sale",
    {
      assignment_id: input.assignment,
      lines: input.lines,
      received_now: input.receivedNow,
      received_method: input.receivedMethod,
      override_reason: input.overrideReason ?? null,
      note: input.note ?? null,
    },
    label,
    userId,
  );
}

export function openSettlement(sr: string) {
  return rpc<{ id: string; settlement_no: string; status: string }>(
    "open_sr_consignment_settlement",
    { _sr: sr, _note: null },
  );
}

export function returnConsignment(
  settlement: string | null,
  lines: ConsignmentSaleLineInput[],
  note?: string,
) {
  return rpc<{ returned_qty: number; returned_value: number }>("return_sr_consignment", {
    _settlement: settlement,
    _lines: lines,
    _note: note ?? null,
  });
}

export function depositConsignment(input: {
  settlement: string | null;
  assignment: string;
  amount: number;
  method: string;
  reference?: string | undefined;
  chequeNo?: string | undefined;
  chequeDate?: string | undefined;
  note?: string | undefined;
}) {
  return rpc<{
    receipt_no: string;
    balance: number;
    cheque_status: string;
    collection_id: string;
    deposit_id: string;
  }>("deposit_sr_consignment", {
    _settlement: input.settlement,
    _assignment: input.assignment,
    _amount: input.amount,
    _method: input.method,
    _reference: input.reference ?? null,
    _allocations: null,
    _cheque_no: input.chequeNo ?? null,
    _cheque_date: input.chequeDate ?? null,
    _note: input.note ?? null,
  });
}

export function declareShortage(
  settlement: string | null,
  lines: ConsignmentSaleLineInput[],
  kind: "shortage" | "damage",
  reason: string,
  photoUrl?: string,
) {
  return rpc<{ qty: number; value: number }>("declare_sr_consignment_shortage", {
    _settlement: settlement,
    _lines: lines,
    _kind: kind,
    _reason: reason,
    _photo_url: photoUrl ?? null,
  });
}

export function acceptLiability(id: string) {
  return rpc("accept_sr_liability", { _liability: id, _note: null });
}

export function settleLiability(id: string, note: string) {
  return rpc("settle_sr_liability", { _liability: id, _note: note });
}

export function closeSettlement(id: string) {
  return rpc<{ settlement_no: string; summary: ConsignmentSummary }>(
    "close_sr_consignment_settlement",
    { _settlement: id, _note: null },
  );
}

export function voidConsignmentSale(id: string, reason: string) {
  return rpc("void_sr_consignment_sale", { _consignment_sale: id, _reason: reason });
}

export function voidConsignmentDeposit(id: string, reason: string) {
  return rpc("void_sr_consignment_deposit", { _deposit: id, _reason: reason });
}

export function upsertCommissionChart(input: {
  product: string;
  type: "percent" | "fixed";
  rate: number;
  base: "collected" | "sale_price";
  effectiveFrom?: string | undefined;
  note?: string | undefined;
}) {
  return rpc("upsert_sr_commission_chart", {
    _product: input.product,
    _type: input.type,
    _rate: input.rate,
    _base: input.base,
    _effective_from: input.effectiveFrom ?? null,
    _note: input.note ?? null,
  });
}

export function endCommissionChart(id: string) {
  return rpc("end_sr_commission_chart", { _chart: id });
}

/** Explicit Dealer House payout — the SR receives commission only
 * when this is recorded (existing payout flow, partial allowed). */
export function recordCommissionPayout(input: {
  sr: string;
  amount: number;
  method: string;
  reference?: string | undefined;
  paidOn?: string | undefined;
}) {
  return rpc<string>("record_sr_commission_payout", {
    _sr_user_id: input.sr,
    _amount: input.amount,
    _method: input.method,
    _paid_on: input.paidOn ?? null,
    _period: input.reference ?? null,
    _note: "SR consignment commission given by Dealer House",
  });
}

export function voidCommissionPayout(id: string, reason: string) {
  return rpc("delete_sr_commission_payout", { _id: id, _reason: reason });
}

export function decideLiability(
  id: string,
  decision: string,
  amount?: number | undefined,
  responsible?: string | undefined,
  note?: string | undefined,
) {
  return rpc("decide_sr_liability", {
    _liability: id,
    _decision: decision,
    _amount: amount ?? null,
    _responsible: responsible ?? null,
    _note: note ?? null,
  });
}

export function setAgeingDays(days: number) {
  return rpc("set_consignment_ageing_days", { _days: days });
}
