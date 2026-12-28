/**
 * Sales order 360 (0117) — pure helpers + RPC wrappers.
 *
 * Order -> approval (credit-limit/overdue check) -> IMEI
 * allocation/reservation -> challan + delivery, which converts
 * to a retailer credit invoice through the EXISTING
 * create_retailer_credit_sale RPC server-side. Nothing here
 * posts stock, ledger or policy accrual: that happens exactly
 * once, at delivery/invoice, inside deliver_sales_order.
 * A reserved IMEI stays in_stock but cannot be allocated twice
 * or sold/transferred through any other path (0117 guards).
 */
import { supabase } from "@/integrations/supabase/client";
import { enqueue, type OutboxOp } from "@/lib/offline";

export const SO_MANAGE_ROLES = ["super_admin", "dealer_admin", "dealer_manager"] as const;
export const SO_VIEW_ALL_ROLES = [
  "super_admin",
  "dealer_admin",
  "dealer_manager",
  "accountant",
  "auditor",
  "owner",
] as const;
export const SO_PAGE_ROLES = [...SO_VIEW_ALL_ROLES, "sr"] as const;

export function canManageSalesOrders(roles: readonly string[]): boolean {
  return roles.some((r) => (SO_MANAGE_ROLES as readonly string[]).includes(r));
}
export function canViewSalesOrdersPage(roles: readonly string[]): boolean {
  return roles.some((r) => (SO_PAGE_ROLES as readonly string[]).includes(r));
}
/** Accountant / auditor / owner: read-only. */
export function isSalesOrderReadOnly(roles: readonly string[]): boolean {
  return !canManageSalesOrders(roles) && !roles.includes("sr");
}

export const SO_STATUSES = [
  "pending_approval",
  "approved",
  "partially_invoiced",
  "completed",
  "rejected",
  "cancelled",
  "expired",
] as const;
export type SalesOrderStatus = (typeof SO_STATUSES)[number];

export const SO_OPEN_STATUSES: readonly string[] = [
  "pending_approval",
  "approved",
  "partially_invoiced",
];
export function isOpenSalesOrder(status: string): boolean {
  return SO_OPEN_STATUSES.includes(status);
}

export const SO_STATUS_LABELS: Record<string, string> = {
  pending_approval: "Pending approval",
  approved: "Approved",
  partially_invoiced: "Partially delivered",
  completed: "Completed",
  rejected: "Rejected",
  cancelled: "Cancelled",
  expired: "Expired",
};

export type SalesOrderLine = {
  id: string;
  product_id: string;
  product_label: string;
  qty_ordered: number;
  unit_price: number;
  qty_delivered: number;
  qty_reserved: number;
  available_stock: number;
};

export type SalesOrderAllocation = {
  id: string;
  line_id: string;
  inventory_item_id: string;
  imei: string;
  status: "reserved" | "released" | "delivered";
  sale_id: string | null;
  challan_id: string | null;
  reserved_at: string;
  delivered_at: string | null;
};

export type SalesOrderChallan = {
  id: string;
  challan_no: string;
  sale_id: string | null;
  invoice_no: string | null;
  qty: number;
  gross_value: number;
  net_value: number;
  receiver_name: string | null;
  vehicle: string | null;
  issued_on: string;
};

export type SalesOrderCredit = {
  credit_limit: number;
  balance: number;
  pending_orders_value: number;
  amount: number;
  available: number;
  overdue: boolean;
  overdue_amount: number;
  needs_override: boolean;
};

export type SalesOrderRow = {
  id: string;
  order_no: string;
  status: SalesOrderStatus;
  assignment_id: string;
  retailer_id: string;
  retailer_name: string | null;
  retailer_phone: string | null;
  sr_user_id: string;
  sr_name: string | null;
  branch_id: string | null;
  branch_name: string | null;
  brand: string;
  order_date: string;
  valid_until: string;
  age_days: number;
  days_to_expiry: number;
  subtotal: number;
  discount_pct: number;
  discount: number;
  total: number;
  remaining_value: number;
  note: string | null;
  credit: SalesOrderCredit;
  approved_by: string | null;
  approved_at: string | null;
  approval_override_reason: string | null;
  rejection_reason: string | null;
  cancel_reason: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  qty_ordered: number;
  qty_delivered: number;
  qty_reserved: number;
  lines: SalesOrderLine[];
  allocations: SalesOrderAllocation[];
  challans: SalesOrderChallan[];
};

export type SalesOrderEvent = {
  id: string;
  event_type: string;
  status_from: string | null;
  status_to: string;
  note: string | null;
  details: Record<string, unknown>;
  created_by: string | null;
  created_by_name: string | null;
  created_at: string;
};

export type SalesOrderReports = {
  open_count: number;
  open_value: number;
  pending_approval_count: number;
  pending_approval_value: number;
  approved_count: number;
  approved_value: number;
  reserved_imeis: number;
  expiring_2d_count: number;
  expiring_2d_value: number;
  by_status: { status: string; orders: number; value: number }[];
  pending_by_sr: { sr_user_id: string; sr_name: string | null; orders: number; value: number }[];
  pending_by_brand: { brand: string; orders: number; value: number }[];
  pending_by_retailer: {
    retailer_id: string;
    retailer_name: string | null;
    orders: number;
    value: number;
  }[];
  ageing: { bucket: string; orders: number; value: number }[];
  delivered_period: { challans: number; qty: number; value: number };
  created_period: {
    orders: number;
    value: number;
    completed: number;
    cancelled: number;
    expired: number;
    rejected: number;
  };
};

export type SalesOrderLineInput = {
  product_id: string;
  qty: number;
  unit_price?: number | null;
};

/** Remaining qty to deliver on one line. */
export function lineRemaining(line: Pick<SalesOrderLine, "qty_ordered" | "qty_delivered">): number {
  return Math.max(line.qty_ordered - line.qty_delivered, 0);
}
/** Qty still needing an IMEI reservation on one line. */
export function lineUnallocated(
  line: Pick<SalesOrderLine, "qty_ordered" | "qty_delivered" | "qty_reserved">,
): number {
  return Math.max(line.qty_ordered - line.qty_delivered - line.qty_reserved, 0);
}

export function orderAgeingBucket(ageDays: number): string {
  if (ageDays <= 3) return "0-3 days";
  if (ageDays <= 7) return "4-7 days";
  if (ageDays <= 14) return "8-14 days";
  return "15+ days";
}

export function isExpiringSoon(row: Pick<SalesOrderRow, "status" | "days_to_expiry">): boolean {
  return isOpenSalesOrder(row.status) && row.days_to_expiry >= 0 && row.days_to_expiry <= 2;
}

/** Client-side order total preview (server recomputes exactly). */
export function previewOrderTotal(
  lines: readonly { qty: number; unit_price: number }[],
  discountPct: number,
): { subtotal: number; discount: number; total: number } {
  const subtotal = lines.reduce((s, l) => s + l.qty * l.unit_price, 0);
  const discount = Math.round(subtotal * discountPct) / 100;
  return { subtotal, discount, total: subtotal - discount };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const money = (n: number) => `Tk ${Number(n).toLocaleString("en-IN")}`;

/** Printable sales order (given to the retailer). */
export function salesOrderPrintHtml(row: SalesOrderRow, shopName = "Firoza Enterprise"): string {
  const head: [string, string][] = [
    ["Order no", row.order_no],
    ["Order date", row.order_date],
    ["Valid until", row.valid_until],
    ["Retailer", `${row.retailer_name ?? "—"} (${row.retailer_phone ?? "—"})`],
    ["SR", row.sr_name ?? "—"],
    ["Brand", row.brand],
    ["Status", SO_STATUS_LABELS[row.status] ?? row.status],
  ];
  const lines = row.lines
    .map(
      (l) =>
        `<tr><td>${esc(l.product_label)}</td><td>${l.qty_ordered}</td><td>${money(l.unit_price)}</td><td>${money(l.qty_ordered * l.unit_price)}</td><td>${l.qty_delivered}</td></tr>`,
    )
    .join("");
  return `<html><head><title>${esc(row.order_no)}</title><style>body{font-family:sans-serif;max-width:720px;margin:24px auto}table{width:100%;border-collapse:collapse;margin:12px 0}td,th{border:1px solid #999;padding:6px 8px;text-align:left}.sig{margin-top:48px;display:flex;justify-content:space-between}</style></head><body><h2>${esc(shopName)} — Sales order</h2><table>${head
    .map(
      ([k, v]) =>
        `<tr><td style="width:30%;background:#f3f3f3;font-weight:600">${esc(k)}</td><td>${esc(v)}</td></tr>`,
    )
    .join(
      "",
    )}</table><table><tr><th>Product</th><th>Qty</th><th>Rate</th><th>Amount</th><th>Delivered</th></tr>${lines}<tr><td colspan="3">Subtotal</td><td>${money(row.subtotal)}</td><td></td></tr>${
    row.discount > 0
      ? `<tr><td colspan="3">Discount (${row.discount_pct}%)</td><td>- ${money(row.discount)}</td><td></td></tr>`
      : ""
  }<tr><td colspan="3"><b>Total</b></td><td><b>${money(row.total)}</b></td><td></td></tr></table><p>This is a sales order, not an invoice. Invoice and challan are issued at delivery.</p><div class="sig"><span>For ${esc(shopName)}: ____________</span><span>Retailer: ____________</span></div><script>window.print()</script></body></html>`;
}

/** Printable delivery challan for one delivery of an order. */
export function salesOrderChallanHtml(
  row: SalesOrderRow,
  challan: SalesOrderChallan,
  shopName = "Firoza Enterprise",
): string {
  const imeis = row.allocations.filter((a) => a.challan_id === challan.id);
  const labelByLine = new Map(row.lines.map((l) => [l.id, l.product_label]));
  const priceByLine = new Map(row.lines.map((l) => [l.id, l.unit_price]));
  const head: [string, string][] = [
    ["Challan no", challan.challan_no],
    ["Order no", row.order_no],
    ["Invoice no", challan.invoice_no ?? "—"],
    ["Delivery date", challan.issued_on],
    ["Retailer", `${row.retailer_name ?? "—"} (${row.retailer_phone ?? "—"})`],
    ["SR", row.sr_name ?? "—"],
    ["Received by", challan.receiver_name ?? "—"],
    ...(challan.vehicle ? [["Vehicle", challan.vehicle] as [string, string]] : []),
  ];
  const lines = imeis
    .map(
      (a) =>
        `<tr><td>${esc(labelByLine.get(a.line_id) ?? row.brand)}</td><td>${esc(a.imei)}</td><td>${money(priceByLine.get(a.line_id) ?? 0)}</td></tr>`,
    )
    .join("");
  return `<html><head><title>Challan ${esc(challan.challan_no)}</title><style>body{font-family:sans-serif;max-width:720px;margin:24px auto}table{width:100%;border-collapse:collapse;margin:12px 0}td,th{border:1px solid #999;padding:6px 8px;text-align:left}.sig{margin-top:48px;display:flex;justify-content:space-between}</style></head><body><h2>${esc(shopName)} — Delivery challan</h2><table>${head
    .map(
      ([k, v]) =>
        `<tr><td style="width:30%;background:#f3f3f3;font-weight:600">${esc(k)}</td><td>${esc(v)}</td></tr>`,
    )
    .join(
      "",
    )}</table><table><tr><th>Product</th><th>IMEI</th><th>Rate</th></tr>${lines}<tr><td colspan="2"><b>Total (${challan.qty} pcs)</b></td><td><b>${money(challan.net_value)}</b></td></tr></table><div class="sig"><span>Delivered by: ____________</span><span>Received by: ____________</span></div><script>window.print()</script></body></html>`;
}

/** WhatsApp order/delivery text for the retailer. */
export function salesOrderWhatsAppText(row: SalesOrderRow): string {
  const lines = row.lines.map(
    (l) => `• ${l.product_label} × ${l.qty_ordered} @ ${money(l.unit_price)}`,
  );
  const lastChallan = row.challans[row.challans.length - 1];
  return [
    `আসসালামু আলাইকুম${row.retailer_name ? ` ${row.retailer_name}` : ""},`,
    `আপনার সেলস অর্ডার (${row.order_no}):`,
    ...lines,
    `মোট: ${money(row.total)}`,
    `অবস্থা: ${SO_STATUS_LABELS[row.status] ?? row.status}`,
    row.qty_delivered > 0
      ? `ডেলিভারি হয়েছে: ${row.qty_delivered}/${row.qty_ordered} পিস${lastChallan ? ` (চালান ${lastChallan.challan_no}, ইনভয়েস ${lastChallan.invoice_no ?? "—"})` : ""}`
      : null,
    isOpenSalesOrder(row.status) ? `অর্ডারের মেয়াদ: ${row.valid_until}` : null,
    `— Firoza Enterprise`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function salesOrderExcelRows(rows: readonly SalesOrderRow[]) {
  const head = [
    "Order no",
    "Status",
    "Order date",
    "Valid until",
    "Age days",
    "Retailer",
    "Phone",
    "SR",
    "Brand",
    "Qty ordered",
    "Qty reserved",
    "Qty delivered",
    "Subtotal",
    "Discount",
    "Total",
    "Remaining value",
    "Credit limit",
    "Balance",
    "Overdue",
    "Challans",
    "Invoices",
  ];
  const body = rows.map((r) => [
    r.order_no,
    SO_STATUS_LABELS[r.status] ?? r.status,
    r.order_date,
    r.valid_until,
    r.age_days,
    r.retailer_name ?? "",
    r.retailer_phone ?? "",
    r.sr_name ?? "",
    r.brand,
    r.qty_ordered,
    r.qty_reserved,
    r.qty_delivered,
    r.subtotal,
    r.discount,
    r.total,
    r.remaining_value,
    r.credit?.credit_limit ?? "",
    r.credit?.balance ?? "",
    r.credit?.overdue ? "YES" : "",
    r.challans.map((c) => c.challan_no).join(", "),
    r.challans.map((c) => c.invoice_no ?? "").join(", "),
  ]);
  return [head, ...body];
}

// ------------------------------------------------------------ RPCs
const db = supabase as unknown as {
  rpc: (
    fn: string,
    args?: Record<string, unknown>,
  ) => Promise<{ data: unknown; error: { message: string } | null }>;
};

async function rpc<T>(fn: string, args?: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(error.message);
  return data as T;
}

export type CreateSalesOrderResult = {
  order_id: string;
  order_no: string;
  status: string;
  total: number;
  valid_until: string;
  credit: SalesOrderCredit;
  duplicate: boolean;
};

export const createSalesOrder = (input: {
  assignment: string;
  lines: SalesOrderLineInput[];
  validDays: number;
  note?: string | null;
  overrideReason?: string | null;
}) =>
  rpc<CreateSalesOrderResult>("create_sales_order", {
    _assignment: input.assignment,
    _lines: input.lines,
    _valid_days: input.validDays,
    _note: input.note ?? null,
    _override_reason: input.overrideReason ?? null,
    _client_ref: null,
  });

/**
 * Queue an SR order on this device (0117 offline kind
 * 'sales_order'). Replay re-checks every online rule through
 * create_sales_order; the op client_ref is the order
 * idempotency key, so a re-sync never duplicates the order.
 */
export async function enqueueSalesOrder(
  input: {
    assignment: string;
    lines: SalesOrderLineInput[];
    validDays: number;
    note?: string | null;
    overrideReason?: string | null;
    branch?: string | null;
  },
  label: string,
  userId?: string,
): Promise<OutboxOp> {
  return enqueue(
    "sales_order",
    {
      assignment: input.assignment,
      lines: input.lines,
      valid_days: input.validDays,
      note: input.note ?? null,
      override_reason: input.overrideReason ?? null,
      branch: input.branch ?? null,
    },
    label,
    userId,
  );
}

export const approveSalesOrder = (order: string, approve: boolean, reason?: string | null) =>
  rpc<{ order_id: string; order_no: string; status: string; credit?: SalesOrderCredit }>(
    "approve_sales_order",
    { _order: order, _approve: approve, _reason: reason ?? null },
  );

export const allocateSalesOrderItems = (order: string, itemIds: string[]) =>
  rpc<{ allocated: number; reserved_total: number }>("allocate_sales_order_items", {
    _order: order,
    _item_ids: itemIds,
  });

export const allocateSalesOrderAuto = (order: string) =>
  rpc<{ allocated: number; reserved_total: number }>("allocate_sales_order_auto", {
    _order: order,
  });

export const releaseSalesOrderAllocation = (allocation: string, reason?: string | null) =>
  rpc<{ imei: string; status: string }>("release_sales_order_allocation", {
    _allocation: allocation,
    _reason: reason ?? null,
  });

export type DeliverSalesOrderResult = {
  order_id: string;
  order_no: string;
  status: string;
  challan_id: string;
  challan_no: string;
  sale_id: string;
  invoice_no: string;
  qty: number;
  total: number;
  due_date: string;
  balance: number;
  remaining_qty: number;
};

export const deliverSalesOrder = (input: {
  order: string;
  allocationIds?: string[] | null;
  paid: number;
  method: string;
  overrideReason?: string | null;
  receiverName?: string | null;
  vehicle?: string | null;
  note?: string | null;
}) =>
  rpc<DeliverSalesOrderResult>("deliver_sales_order", {
    _order: input.order,
    _allocation_ids: input.allocationIds ?? null,
    _paid: input.paid,
    _method: input.method,
    _override_reason: input.overrideReason ?? null,
    _receiver_name: input.receiverName ?? null,
    _vehicle: input.vehicle ?? null,
    _note: input.note ?? null,
  });

export const cancelSalesOrder = (order: string, reason: string) =>
  rpc<{ status: string; released_allocations: number }>("cancel_sales_order", {
    _order: order,
    _reason: reason,
  });

export const expireSalesOrders = () => rpc<{ expired: number }>("expire_sales_orders");

export const updateSalesOrder = (input: {
  order: string;
  lines: SalesOrderLineInput[];
  validDays?: number | null;
  note?: string | null;
  reason: string;
}) =>
  rpc<{ order_id: string; total: number }>("update_sales_order", {
    _order: input.order,
    _lines: input.lines,
    _valid_days: input.validDays ?? null,
    _note: input.note ?? null,
    _reason: input.reason,
  });

export const deleteSalesOrder = (order: string, reason: string) =>
  rpc<{ deleted: boolean }>("delete_sales_order", { _order: order, _reason: reason });

export const getSalesOrders = (filters: {
  status?: string | null;
  search?: string | null;
  from?: string | null;
  to?: string | null;
  sr?: string | null;
  brand?: string | null;
}) =>
  rpc<{ can_manage: boolean; can_view_all: boolean; is_super: boolean; rows: SalesOrderRow[] }>(
    "get_sales_orders",
    {
      _status: filters.status ?? null,
      _search: filters.search ?? null,
      _from: filters.from ?? null,
      _to: filters.to ?? null,
      _sr: filters.sr ?? null,
      _brand: filters.brand ?? null,
    },
  );

export const getSalesOrder = (order: string) =>
  rpc<{ can_manage: boolean; is_super: boolean; order: SalesOrderRow; events: SalesOrderEvent[] }>(
    "get_sales_order",
    { _order: order },
  );

export type SalesOrderStockOption = {
  item_id: string;
  imei: string;
  imei2: string | null;
  product_id: string;
  product_label: string;
  branch_id: string;
  branch_name: string;
};

export const salesOrderStockOptions = (order: string) =>
  rpc<{ items: SalesOrderStockOption[] }>("sales_order_stock_options", { _order: order });

export const getSalesOrderReports = (from: string | null, to: string | null) =>
  rpc<SalesOrderReports>("sales_order_reports", { _from: from, _to: to });
