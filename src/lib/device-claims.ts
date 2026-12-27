/**
 * DOA / brand return / warranty claim 360 (0116) — pure helpers
 * + RPC wrappers.
 *
 * Purchase cost is masked SERVER-side (get_device_claims returns
 * null purchase_cost for SR / branch_manager); this module never
 * invents it. Print / WhatsApp / Excel are built only from rows
 * the server returned, so a masked user cannot export cost.
 * Money posts only through finalize_device_claim, which writes
 * at most one leg into the existing retailer / supplier / cash
 * subledgers — accounting therefore counts it exactly once.
 */
import { supabase } from "@/integrations/supabase/client";

export const CLAIM_MANAGE_ROLES = ["super_admin", "dealer_admin", "dealer_manager"] as const;
export const CLAIM_VIEW_ALL_ROLES = [
  "super_admin",
  "dealer_admin",
  "dealer_manager",
  "accountant",
  "auditor",
  "owner",
] as const;
export const CLAIM_COST_ROLES = CLAIM_VIEW_ALL_ROLES;
export const CLAIM_PAGE_ROLES = [...CLAIM_VIEW_ALL_ROLES, "branch_manager", "sr"] as const;

export function canManageClaims(roles: readonly string[]): boolean {
  return roles.some((r) => (CLAIM_MANAGE_ROLES as readonly string[]).includes(r));
}
export function canSeeClaimCost(roles: readonly string[]): boolean {
  return roles.some((r) => (CLAIM_COST_ROLES as readonly string[]).includes(r));
}
export function canViewClaimsPage(roles: readonly string[]): boolean {
  return roles.some((r) => (CLAIM_PAGE_ROLES as readonly string[]).includes(r));
}
/** Accountant / auditor / owner: read-only financial view. */
export function isClaimReadOnly(roles: readonly string[]): boolean {
  return !canManageClaims(roles) && !roles.includes("branch_manager") && !roles.includes("sr");
}

export const CLAIM_TYPES = [
  { key: "doa", label: "DOA (dead on arrival)" },
  { key: "warranty", label: "Warranty claim" },
  { key: "damage", label: "Damage" },
  { key: "brand_return", label: "Brand return / RMA" },
] as const;

export const CLAIM_SOURCES = [
  { key: "retailer", label: "Retailer" },
  { key: "customer", label: "Customer" },
  { key: "branch_stock", label: "Branch stock" },
] as const;

export const CLAIM_STATUSES = [
  "received",
  "sent_to_brand",
  "decision_made",
  "returned",
  "restocked",
  "replaced",
  "refunded",
  "credit_note",
  "write_off",
  "rejected",
  "cancelled",
] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

export const OPEN_CLAIM_STATUSES: readonly string[] = [
  "received",
  "sent_to_brand",
  "decision_made",
];

export function isOpenClaim(status: string): boolean {
  return OPEN_CLAIM_STATUSES.includes(status);
}

export const CLAIM_STATUS_LABELS: Record<string, string> = {
  received: "Received",
  sent_to_brand: "Sent to brand / service",
  decision_made: "Decision made",
  returned: "Returned to source",
  restocked: "Restocked",
  replaced: "Replaced",
  refunded: "Refunded",
  credit_note: "Credit note issued",
  write_off: "Written off",
  rejected: "Rejected — returned",
  cancelled: "Cancelled",
};

export const CLAIM_DECISIONS = [
  { key: "repair", label: "Repair" },
  { key: "replacement", label: "Replacement" },
  { key: "refund", label: "Refund" },
  { key: "credit_note", label: "Credit note" },
  { key: "rejected", label: "Rejected" },
  { key: "write_off", label: "Write-off" },
] as const;

export const CLAIM_DECISION_LABELS: Record<string, string> = {
  pending: "Pending",
  repair: "Repair",
  replacement: "Replacement",
  refund: "Refund",
  credit_note: "Credit note",
  rejected: "Rejected",
  write_off: "Write-off",
};

/** Decisions that move money/stock out — managers only (0116 RPC). */
export const CLAIM_FINANCIAL_DECISIONS: readonly string[] = [
  "replacement",
  "refund",
  "credit_note",
  "write_off",
];

/**
 * Settlement choices for a refund / credit-note decision.
 * Retailer: ledger credit OR cash refund — never both (the RPC
 * posts exactly one leg). Branch stock: supplier credit note or
 * cash. Customer: cash refund only.
 */
export function settlementOptions(
  decision: string,
  sourceType: string,
): { key: string; label: string }[] {
  if (decision === "refund") {
    return sourceType === "retailer"
      ? [
          { key: "cash_refund", label: "Cash / mobile / bank refund" },
          { key: "ledger_credit", label: "Credit to retailer ledger" },
        ]
      : [{ key: "cash_refund", label: "Cash / mobile / bank refund" }];
  }
  if (decision === "credit_note") {
    if (sourceType === "retailer")
      return [
        { key: "ledger_credit", label: "Credit to retailer ledger" },
        { key: "supplier_credit_note", label: "Supplier / brand credit note" },
      ];
    if (sourceType === "branch_stock")
      return [{ key: "supplier_credit_note", label: "Supplier / brand credit note" }];
    return [];
  }
  return [];
}

export const ACCESSORY_ITEMS = [
  { key: "box", label: "Box" },
  { key: "charger", label: "Charger" },
  { key: "cable", label: "Cable" },
  { key: "earphone", label: "Earphone" },
  { key: "cover", label: "Cover / case" },
  { key: "warranty_card", label: "Warranty card" },
  { key: "invoice_copy", label: "Invoice copy" },
  { key: "sim_tray_pin", label: "SIM tray / pin" },
] as const;

export type ClaimRow = {
  id: string;
  claim_no: string;
  claim_type: string;
  source_type: string;
  status: string;
  decision: string;
  branch_id: string;
  branch_name: string | null;
  item_id: string;
  imei: string;
  imei2: string | null;
  product_id: string | null;
  brand: string;
  product_label: string;
  retailer_id: string | null;
  retailer_name: string | null;
  retailer_phone: string | null;
  assignment_id: string | null;
  sr_user_id: string | null;
  sr_name: string | null;
  customer_id: string | null;
  contact_name: string | null;
  contact_phone: string | null;
  sale_id: string | null;
  invoice_no: string | null;
  sale_date: string | null;
  sale_price: number | null;
  supplier_id: string | null;
  supplier_name: string | null;
  purchase_cost: number | null;
  warranty_months: number | null;
  warranty_start: string | null;
  warranty_end: string | null;
  warranty_status: string | null;
  problem: string;
  diagnosis: string | null;
  accessories: Record<string, boolean>;
  photo_urls: string[];
  received_on: string;
  expected_return_date: string | null;
  sent_to: string | null;
  rma_no: string | null;
  sent_on: string | null;
  decision_on: string | null;
  decision_amount: number | null;
  decision_note: string | null;
  settlement_mode: string;
  replacement_imei: string | null;
  policy_accrual_id: string | null;
  closed_on: string | null;
  cancel_reason: string | null;
  age_days: number | null;
  overdue: boolean;
  turnaround_days: number | null;
  created_at: string;
};

export type ClaimLookup = {
  item_id: string;
  imei: string;
  imei2: string | null;
  item_status: string;
  branch_id: string;
  branch_name: string | null;
  product_id: string;
  brand: string;
  product_label: string;
  sale_id: string | null;
  invoice_no: string | null;
  sale_date: string | null;
  sale_price: number | null;
  retailer_id: string | null;
  retailer_name: string | null;
  assignment_id: string | null;
  sr_user_id: string | null;
  sr_name: string | null;
  customer_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  purchase_id: string | null;
  supplier_id: string | null;
  supplier_name: string | null;
  purchase_cost: number | null;
  warranty_months: number | null;
  warranty_start: string | null;
  warranty_end: string | null;
  warranty_status: string;
  open_claim_no: string | null;
  suggested_source: string;
};

export type ClaimEvent = {
  id: string;
  event_type: string;
  status_from: string | null;
  status_to: string;
  decision_from: string | null;
  decision_to: string | null;
  note: string | null;
  amount: number | null;
  created_by_name: string | null;
  created_at: string;
};

export type ClaimReports = {
  from: string;
  to: string;
  can_see_cost: boolean;
  open_count: number;
  overdue_count: number;
  open_value: number;
  ageing: { d0_7: number; d8_14: number; d15_30: number; d30_plus: number };
  open_by_brand: { brand: string; open: number; overdue: number; value: number }[];
  open_by_retailer: { retailer_id: string; retailer_name: string | null; open: number }[];
  open_by_sr: { sr_user_id: string; sr_name: string | null; open: number }[];
  by_type: { claim_type: string; count: number }[];
  by_decision: { decision: string; count: number; amount: number }[];
  doa_by_model: {
    brand: string;
    product_label: string;
    doa_claims: number;
    sold_qty: number;
    doa_rate_pct: number;
  }[];
  turnaround_by_brand: {
    brand: string;
    closed: number;
    avg_days: number;
    max_days: number;
  }[];
  turnaround_overall: { closed: number; avg_days: number };
};

/** Whole days between two YYYY-MM-DD dates (invalid → 0). */
export function claimDaysBetween(from: string, to: string): number {
  const a = Date.parse(`${from.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${to.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

/** Overdue = expected date passed, or open >14 days with none. */
export function claimIsOverdue(
  row: Pick<ClaimRow, "status" | "received_on" | "expected_return_date">,
  today: string,
): boolean {
  if (!isOpenClaim(row.status)) return false;
  if (row.expected_return_date) return row.expected_return_date < today;
  return claimDaysBetween(row.received_on, today) > 14;
}

export function ageingBucket(ageDays: number): "d0_7" | "d8_14" | "d15_30" | "d30_plus" {
  if (ageDays <= 7) return "d0_7";
  if (ageDays <= 14) return "d8_14";
  if (ageDays <= 30) return "d15_30";
  return "d30_plus";
}

/** DOA warning only — brand windows vary, intake is never blocked. */
export function doaWindowWarning(
  claimType: string,
  saleDate: string | null,
  receivedOn: string,
): string | null {
  if (claimType !== "doa" || !saleDate) return null;
  const days = claimDaysBetween(saleDate, receivedOn);
  if (days > 30)
    return `Sold ${days} days ago — outside the usual 30-day DOA window. The brand may treat this as warranty.`;
  return null;
}

export function accessoriesSummary(accessories: Record<string, boolean>): string {
  const got = ACCESSORY_ITEMS.filter((a) => accessories?.[a.key]).map((a) => a.label);
  return got.length ? got.join(", ") : "None recorded";
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Printable claim receipt (given to retailer/customer). */
export function claimReceiptHtml(row: ClaimRow, shopName = "Firoza Enterprise"): string {
  const lines: [string, string][] = [
    ["Claim no", row.claim_no],
    ["Received on", row.received_on],
    ["Branch", row.branch_name ?? "—"],
    ["Device", row.product_label],
    ["IMEI", row.imei],
    ["Claim type", CLAIM_TYPES.find((t) => t.key === row.claim_type)?.label ?? row.claim_type],
    ["Received from", row.retailer_name ?? row.contact_name ?? row.source_type.replace("_", " ")],
    ["Phone", row.contact_phone ?? row.retailer_phone ?? "—"],
    ["Invoice", row.invoice_no ?? "—"],
    ["Problem", row.problem],
    ["Accessories received", accessoriesSummary(row.accessories)],
    ["Expected return", row.expected_return_date ?? "To be confirmed"],
    ["Status", CLAIM_STATUS_LABELS[row.status] ?? row.status],
  ];
  return `<html><head><title>${esc(row.claim_no)}</title><style>body{font-family:sans-serif;max-width:640px;margin:24px auto}table{width:100%;border-collapse:collapse}td{border:1px solid #999;padding:6px 8px}td:first-child{width:38%;background:#f3f3f3;font-weight:600}</style></head><body><h2>${esc(shopName)} — Claim receipt</h2><table>${lines
    .map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`)
    .join(
      "",
    )}</table><p>Please keep this receipt and quote the claim number for any update.</p><script>window.print()</script></body></html>`;
}

/** Printable challan sent with the device to brand/service. */
export function claimChallanHtml(row: ClaimRow, shopName = "Firoza Enterprise"): string {
  const lines: [string, string][] = [
    ["Challan / Claim no", row.claim_no],
    ["RMA no", row.rma_no ?? "—"],
    ["Sent to", row.sent_to ?? `${row.brand} service / brand`],
    ["Sent on", row.sent_on ?? "—"],
    ["From branch", row.branch_name ?? "—"],
    ["Device", row.product_label],
    ["IMEI", row.imei],
    ...(row.imei2 ? [["IMEI 2", row.imei2] as [string, string]] : []),
    ["Claim type", CLAIM_TYPES.find((t) => t.key === row.claim_type)?.label ?? row.claim_type],
    ["Invoice / sale date", `${row.invoice_no ?? "—"} / ${row.sale_date ?? "—"}`],
    [
      "Warranty",
      `${row.warranty_status ?? "—"}${row.warranty_end ? ` (ends ${row.warranty_end})` : ""}`,
    ],
    ["Problem", row.problem],
    ["Accessories sent", accessoriesSummary(row.accessories)],
    ["Expected return", row.expected_return_date ?? "—"],
  ];
  return `<html><head><title>Challan ${esc(row.claim_no)}</title><style>body{font-family:sans-serif;max-width:640px;margin:24px auto}table{width:100%;border-collapse:collapse}td{border:1px solid #999;padding:6px 8px}td:first-child{width:38%;background:#f3f3f3;font-weight:600}.sig{margin-top:48px;display:flex;justify-content:space-between}</style></head><body><h2>${esc(shopName)} — Brand / service challan</h2><table>${lines
    .map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`)
    .join(
      "",
    )}</table><div class="sig"><span>Sent by: ____________</span><span>Received by: ____________</span></div><script>window.print()</script></body></html>`;
}

/** WhatsApp status text for the retailer/customer. */
export function claimWhatsAppText(row: ClaimRow): string {
  const who = row.retailer_name ?? row.contact_name;
  return [
    `আসসালামু আলাইকুম${who ? ` ${who}` : ""},`,
    `আপনার ডিভাইসের ক্লেইম আপডেট (${row.claim_no}):`,
    `${row.product_label} · IMEI ${row.imei}`,
    `অবস্থা: ${CLAIM_STATUS_LABELS[row.status] ?? row.status}`,
    row.decision !== "pending"
      ? `সিদ্ধান্ত: ${CLAIM_DECISION_LABELS[row.decision] ?? row.decision}`
      : null,
    row.replacement_imei ? `নতুন IMEI: ${row.replacement_imei}` : null,
    row.expected_return_date && isOpenClaim(row.status)
      ? `সম্ভাব্য ফেরতের তারিখ: ${row.expected_return_date}`
      : null,
    `— Firoza Enterprise`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function claimExcelRows(rows: readonly ClaimRow[], canSeeCost: boolean) {
  const head = [
    "Claim no",
    "Type",
    "Source",
    "Status",
    "Decision",
    "Brand",
    "Model",
    "IMEI",
    "Retailer",
    "SR",
    "Branch",
    "Received",
    "Age days",
    "Overdue",
    "Expected return",
    "RMA",
    "Invoice",
    "Sale price",
    ...(canSeeCost ? ["Purchase cost"] : []),
    "Decision amount",
    "Settlement",
    "Replacement IMEI",
    "Closed",
    "Turnaround days",
    "Problem",
  ];
  const body = rows.map((r) => [
    r.claim_no,
    r.claim_type,
    r.source_type,
    r.status,
    r.decision,
    r.brand,
    r.product_label,
    r.imei,
    r.retailer_name ?? "",
    r.sr_name ?? "",
    r.branch_name ?? "",
    r.received_on,
    r.age_days ?? "",
    r.overdue ? "YES" : "",
    r.expected_return_date ?? "",
    r.rma_no ?? "",
    r.invoice_no ?? "",
    r.sale_price ?? "",
    ...(canSeeCost ? [r.purchase_cost ?? ""] : []),
    r.decision_amount ?? "",
    r.settlement_mode,
    r.replacement_imei ?? "",
    r.closed_on ?? "",
    r.turnaround_days ?? "",
    r.problem,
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

export const lookupClaimImei = (imei: string) =>
  rpc<ClaimLookup>("lookup_claim_imei", { _imei: imei });

export const createDeviceClaim = (data: Record<string, unknown>) =>
  rpc<string>("create_device_claim", { _data: data });

export const updateClaimProgress = (
  claim: string,
  action: string,
  data: Record<string, unknown> = {},
) => rpc<void>("update_device_claim_progress", { _claim: claim, _action: action, _data: data });

export const finalizeDeviceClaim = (claim: string, data: Record<string, unknown>) =>
  rpc<{ status: string; settlement_mode: string; amount: number | null }>("finalize_device_claim", {
    _claim: claim,
    _data: data,
  });

export const getDeviceClaims = (filters: {
  status?: string | null;
  brand?: string | null;
  search?: string | null;
  from?: string | null;
  to?: string | null;
}) =>
  rpc<{ can_manage: boolean; can_see_cost: boolean; rows: ClaimRow[] }>("get_device_claims", {
    _status: filters.status ?? null,
    _brand: filters.brand ?? null,
    _search: filters.search ?? null,
    _from: filters.from ?? null,
    _to: filters.to ?? null,
  });

export const getDeviceClaim = (claim: string) =>
  rpc<{ claim: ClaimRow; can_manage: boolean; events: ClaimEvent[] }>("get_device_claim", {
    _claim: claim,
  });

export const getClaimReports = (from: string | null, to: string | null) =>
  rpc<ClaimReports>("claim_reports", { _from: from, _to: to });
