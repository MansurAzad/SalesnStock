import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";

// Incentive / Offer / Cashback / Policy 360, migration 0102.
//
// User decisions (2026-12-24):
//  * IMEI commission: the brand pays, amount varies by model.
//  * SR commission: sometimes per-piece fixed, sometimes %, sometimes
//    both — every policy carries fixed_amount AND percent, and the
//    accrual is fixed + percent of the item price.
//  * Festival discount funder: sometimes brand, sometimes dealer
//    house — per policy (`funder`).
//  * Stacking: per policy. Stacking policies always apply; among
//    non-stacking policies for the same beneficiary on the same item
//    only the best (largest) one applies.
//  * Retailer margin is NOT deducted from profit — counted within
//    profit, shown separately (profitWithPolicy below).
//  * Cashback is optional: only when actually given does it enter
//    the accounts as a brand receivable; the brand later pays the
//    owner's bank (claims + bank receipts track it).
//
// The pure functions here mirror policy_compute_sale_lines in SQL
// exactly, so the POS preview and the recorded accruals agree.
// Money moves only through the 0102 SECURITY DEFINER RPCs; every
// query return is plain JSON (no Map/Set) for the persisted cache.
const db = supabase as unknown as SupabaseClient;

export const POLICY_TYPES = [
  "per_imei",
  "percent",
  "slab",
  "model_percent",
  "model_fixed",
  "festival",
  "price_drop",
  "cashback",
] as const;
export type PolicyType = (typeof POLICY_TYPES)[number];

export const POLICY_BENEFICIARIES = [
  "dealer_house",
  "shop_owner",
  "sr",
  "salesman",
  "retailer",
  "customer",
] as const;
export type PolicyBeneficiary = (typeof POLICY_BENEFICIARIES)[number];

export const POLICY_FUNDERS = ["brand", "dealer_house"] as const;
export type PolicyFunder = (typeof POLICY_FUNDERS)[number];

export const ACCRUAL_STATUSES = [
  "pending",
  "submitted",
  "approved",
  "partial",
  "rejected",
  "received",
  "settled",
  "reversed",
] as const;

export const CLAIM_STATUSES = [
  "draft",
  "submitted",
  "approved",
  "partial",
  "rejected",
  "received",
  "closed",
] as const;

export const CASHBACK_METHODS = [
  "cash",
  "bkash",
  "nagad",
  "bank",
  "price_reduction",
  "rocket",
  "card",
  "cheque",
  "online",
] as const;

export const SETTLEMENT_METHODS = [
  "bank",
  "cash",
  "bkash",
  "nagad",
  "rocket",
  "cheque",
  "card",
  "online",
  "adjustment",
] as const;

export const SR_ROUTES = ["via_dealer_house", "direct_brand"] as const;
export type SrRoute = (typeof SR_ROUTES)[number];

export const EXPECTED_DAYS_OPTIONS = [7, 14, 30] as const;

export const POLICY_SALE_TYPES = [
  "all",
  "cash",
  "installment",
  "retailer_credit",
  "customer_credit",
] as const;

export const POLICY_ADMIN_ROLES = ["super_admin", "dealer_admin"] as const;

export function isPolicyAdmin(roles: readonly string[]): boolean {
  return roles.some((r) => (POLICY_ADMIN_ROLES as readonly string[]).includes(r));
}

/** Who may open the Policy centre: admins (full), branch managers
 *  (view/apply own branch) and SRs (own accruals only). */
export function canUsePolicyCentre(roles: readonly string[]): boolean {
  return roles.some((r) => ["super_admin", "dealer_admin", "branch_manager", "sr"].includes(r));
}

export type SlabTier = {
  min_qty: number;
  fixed_amount: number;
  percent: number;
  bonus: number;
};

export type PolicyMaster = {
  id: string;
  name: string;
  brand: string;
  product_id: string | null;
  model: string | null;
  branch_id: string | null;
  branch_name?: string | null;
  product_brand?: string | null;
  product_model?: string | null;
  starts_on: string | null;
  ends_on: string | null;
  policy_type: PolicyType;
  beneficiary: PolicyBeneficiary;
  funder: PolicyFunder;
  fixed_amount: number;
  percent: number;
  slab: SlabTier[] | null;
  min_qty: number;
  stacking: boolean;
  active: boolean;
  claim_deadline: string | null;
  sale_types: string[];
  expected_days: number;
  sr_route: SrRoute;
  cancelled_at: string | null;
  cancellation_reason: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
};

export type PolicyAccrual = {
  id: string;
  policy_id: string;
  policy_name: string;
  policy_type: string;
  sale_id: string | null;
  invoice_no: string | null;
  sale_item_id: string | null;
  imei: string | null;
  branch_id: string;
  branch_name: string | null;
  brand: string;
  beneficiary: string;
  funder: string;
  sr_user_id: string | null;
  sr_name: string | null;
  retailer_id: string | null;
  retailer_name: string | null;
  customer_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  sr_route: SrRoute;
  flagged: boolean;
  flag_reason: string | null;
  proof_photo_url: string | null;
  proof_note: string | null;
  income_recognized_at: string | null;
  amount: number;
  settled_amount: number;
  brand_received_amount: number;
  paid_out_amount: number;
  income_recognized_amount: number;
  outstanding: number;
  payable_outstanding: number;
  status: string;
  cashback_given: boolean;
  cashback_method: string | null;
  cashback_given_on: string | null;
  claim_id: string | null;
  claim_no: string | null;
  sale_date: string;
  note: string | null;
  created_at: string;
};

export type PolicyClaim = {
  id: string;
  claim_no: string;
  brand: string;
  branch_id: string | null;
  branch_name: string | null;
  period_start: string;
  period_end: string;
  total_amount: number;
  approved_amount: number | null;
  received_amount: number;
  outstanding: number;
  status: string;
  bank_account: string | null;
  bank_ref: string | null;
  submitted_on: string | null;
  decided_on: string | null;
  received_on: string | null;
  note: string | null;
  accrual_count: number;
  expected_days: number;
  income_recognized_amount?: number;
  due_date: string | null;
  proof_note: string | null;
  attachment_urls: string[];
  bank_account_id: string | null;
  income_recognized_at: string | null;
  is_overdue: boolean;
  days_overdue: number | null;
  created_at: string;
};

export type BrandBankAccount = {
  id: string;
  brand: string;
  bank_name: string;
  account_name: string | null;
  account_number: string;
  branch_name: string | null;
  active: boolean;
  note: string | null;
  created_at: string;
};

/** Mask an account number for lists: only the last 4 digits show. */
export function maskAccountNumber(accountNumber: string): string {
  const digits = accountNumber.replace(/\s/g, "");
  if (digits.length <= 4) return "••••";
  return `••••${digits.slice(-4)}`;
}

export type PolicySettlement = {
  id: string;
  accrual_id: string | null;
  claim_id: string | null;
  claim_no: string | null;
  amount: number;
  method: string;
  reference: string | null;
  kind: string;
  reason: string | null;
  settled_on: string;
  created_at: string;
  brand: string | null;
  beneficiary: string | null;
  imei: string | null;
};

export type PolicyRecentSale = {
  id: string;
  invoice_no: string;
  branch_id: string;
  branch_name: string | null;
  sale_type: string;
  total: number;
  status: string;
  created_at: string;
  customer_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  sr_route: SrRoute;
  flagged: boolean;
  flag_reason: string | null;
  proof_photo_url: string | null;
  proof_note: string | null;
  income_recognized_at: string | null;
  retailer_id: string | null;
  retailer_name: string | null;
  accrual_count: number;
};

export type PolicyCentre = {
  today: string;
  from: string;
  to: string;
  is_admin: boolean;
  summary: {
    brand_receivable: number;
    cashback_outstanding: number;
    sr_payable: number;
    sr_payable_unfunded: number;
    retailer_payable: number;
    pending_count: number;
    received_this_month: number;
    sr_direct_pending: number;
    flagged_count: number;
    overdue_claims: number;
    overdue_claim_amount: number;
    income_recognized: number;
    income_pending_approval: number;
    written_off_total: number;
    rejected_total: number;
    ageing: {
      d0_30: number;
      d31_60: number;
      d61_90: number;
      d90_plus: number;
    };
    by_brand: { brand: string; receivable: number; accruals: number }[];
    by_beneficiary: {
      beneficiary: string;
      open_amount: number;
      accruals: number;
    }[];
  };
  profit: {
    revenue: number;
    cogs: number;
    retailer_margin: number;
    policy_income: number;
    dealer_funded_cost: number;
    cashback_given: number;
    pending_policy_income: number;
    brand_received: number;
    writeoff_loss: number;
  } | null;
  policies: PolicyMaster[];
  accruals: PolicyAccrual[];
  accruals_truncated: boolean;
  accruals_total: number;
  claims: PolicyClaim[];
  settlements: PolicySettlement[];
  bank_accounts: BrandBankAccount[];
  recent_sales: PolicyRecentSale[];
};

const num = (v: unknown) => Number(v ?? 0);
const round2 = (v: number) => Math.round(v * 100) / 100;

/** Normalise the centre payload: numerics may arrive as strings and
 *  a persisted-cache round trip must stay plain JSON (no Map/Set). */
export function shapePolicyCentre(raw: unknown): PolicyCentre {
  const r = (raw ?? {}) as Record<string, unknown>;
  const s = (r["summary"] ?? {}) as Record<string, unknown>;
  const ageing = (s["ageing"] ?? {}) as Record<string, unknown>;
  const profit = (r["profit"] ?? null) as Record<string, unknown> | null;
  const policies = ((r["policies"] ?? []) as Record<string, unknown>[]).map((p) => ({
    ...(p as unknown as PolicyMaster),
    fixed_amount: num(p["fixed_amount"]),
    percent: num(p["percent"]),
    min_qty: num(p["min_qty"]) || 1,
    slab: Array.isArray(p["slab"])
      ? (p["slab"] as Record<string, unknown>[]).map((t) => ({
          min_qty: num(t["min_qty"]),
          fixed_amount: num(t["fixed_amount"]),
          percent: num(t["percent"]),
          bonus: num(t["bonus"]),
        }))
      : null,
    sale_types: Array.isArray(p["sale_types"]) ? (p["sale_types"] as string[]) : ["all"],
    expected_days: num(p["expected_days"]) || 30,
    sr_route: (p["sr_route"] === "direct_brand" ? "direct_brand" : "via_dealer_house") as SrRoute,
  }));
  return {
    today: String(r["today"] ?? ""),
    from: String(r["from"] ?? ""),
    to: String(r["to"] ?? ""),
    is_admin: Boolean(r["is_admin"]),
    summary: {
      brand_receivable: num(s["brand_receivable"]),
      cashback_outstanding: num(s["cashback_outstanding"]),
      sr_payable: num(s["sr_payable"]),
      sr_payable_unfunded: num(s["sr_payable_unfunded"]),
      retailer_payable: num(s["retailer_payable"]),
      pending_count: num(s["pending_count"]),
      received_this_month: num(s["received_this_month"]),
      sr_direct_pending: num(s["sr_direct_pending"]),
      flagged_count: num(s["flagged_count"]),
      overdue_claims: num(s["overdue_claims"]),
      overdue_claim_amount: num(s["overdue_claim_amount"]),
      income_recognized: num(s["income_recognized"]),
      income_pending_approval: num(s["income_pending_approval"]),
      written_off_total: num(s["written_off_total"]),
      rejected_total: num(s["rejected_total"]),
      ageing: {
        d0_30: num(ageing["d0_30"]),
        d31_60: num(ageing["d31_60"]),
        d61_90: num(ageing["d61_90"]),
        d90_plus: num(ageing["d90_plus"]),
      },
      by_brand: ((s["by_brand"] ?? []) as Record<string, unknown>[]).map((b) => ({
        brand: String(b["brand"] ?? ""),
        receivable: num(b["receivable"]),
        accruals: num(b["accruals"]),
      })),
      by_beneficiary: ((s["by_beneficiary"] ?? []) as Record<string, unknown>[]).map((b) => ({
        beneficiary: String(b["beneficiary"] ?? ""),
        open_amount: num(b["open_amount"]),
        accruals: num(b["accruals"]),
      })),
    },
    profit: profit
      ? {
          revenue: num(profit["revenue"]),
          cogs: num(profit["cogs"]),
          retailer_margin: num(profit["retailer_margin"]),
          policy_income: num(profit["policy_income"]),
          dealer_funded_cost: num(profit["dealer_funded_cost"]),
          cashback_given: num(profit["cashback_given"]),
          pending_policy_income: num(profit["pending_policy_income"]),
          brand_received: num(profit["brand_received"]),
          writeoff_loss: num(profit["writeoff_loss"]),
        }
      : null,
    policies,
    accruals_truncated: r["accruals_truncated"] === true,
    accruals_total: num(r["accruals_total"]),
    accruals: ((r["accruals"] ?? []) as Record<string, unknown>[]).map((a) => ({
      ...(a as unknown as PolicyAccrual),
      amount: num(a["amount"]),
      settled_amount: num(a["settled_amount"]),
      brand_received_amount: num(a["brand_received_amount"]),
      paid_out_amount: num(a["paid_out_amount"]),
      income_recognized_amount: num(a["income_recognized_amount"]),
      outstanding: num(a["outstanding"]),
      payable_outstanding: num(a["payable_outstanding"]),
    })),
    claims: ((r["claims"] ?? []) as Record<string, unknown>[]).map((c) => ({
      ...(c as unknown as PolicyClaim),
      total_amount: num(c["total_amount"]),
      approved_amount:
        c["approved_amount"] === null || c["approved_amount"] === undefined
          ? null
          : num(c["approved_amount"]),
      received_amount: num(c["received_amount"]),
      outstanding: num(c["outstanding"]),
      accrual_count: num(c["accrual_count"]),
      expected_days: num(c["expected_days"]) || 30,
      attachment_urls: Array.isArray(c["attachment_urls"])
        ? (c["attachment_urls"] as string[])
        : [],
      is_overdue: Boolean(c["is_overdue"]),
      days_overdue:
        c["days_overdue"] === null || c["days_overdue"] === undefined
          ? null
          : num(c["days_overdue"]),
    })),
    settlements: ((r["settlements"] ?? []) as Record<string, unknown>[]).map((x) => ({
      ...(x as unknown as PolicySettlement),
      amount: num(x["amount"]),
    })),
    bank_accounts: ((r["bank_accounts"] ?? []) as BrandBankAccount[]).map((b) => ({ ...b })),
    recent_sales: ((r["recent_sales"] ?? []) as Record<string, unknown>[]).map((x) => ({
      ...(x as unknown as PolicyRecentSale),
      total: num(x["total"]),
      accrual_count: num(x["accrual_count"]),
    })),
  };
}

/* ------------------------------------------------------ pure calc */

export type SaleItemInput = {
  sale_item_id?: string | null;
  imei?: string | null;
  product_id?: string | null;
  brand: string;
  model: string;
  /** Line total already net (quantity lines: qty * unit price). */
  price: number;
  /** Pieces on the line (quantity/button/accessory; IMEI = 1). */
  qty?: number | null;
};

export type SaleInput = {
  branch_id: string;
  sale_type: string;
  /** Dhaka sale date, YYYY-MM-DD. */
  date: string;
  items: SaleItemInput[];
};

export type AccrualPreviewLine = {
  policy_id: string;
  policy_name: string;
  policy_type: string;
  sale_item_id: string | null;
  imei: string | null;
  brand: string;
  beneficiary: string;
  funder: string;
  amount: number;
  is_cashback: boolean;
};

const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();

export function policyMatchesItem(
  policy: PolicyMaster,
  sale: SaleInput,
  item: SaleItemInput,
): boolean {
  if (!policy.active) return false;
  if (norm(policy.brand) !== norm(item.brand)) return false;
  if (policy.product_id && item.product_id && policy.product_id !== item.product_id) return false;
  if (policy.product_id && !item.product_id) return false;
  if (policy.model && norm(policy.model) !== norm(item.model)) return false;
  if (policy.branch_id && policy.branch_id !== sale.branch_id) return false;
  if (policy.starts_on && sale.date < policy.starts_on) return false;
  if (policy.ends_on && sale.date > policy.ends_on) return false;
  const types = policy.sale_types ?? ["all"];
  if (types.length > 0 && !types.includes("all") && !types.includes(sale.sale_type)) return false;
  return true;
}

/** Highest slab tier reached at this quantity, or null. */
export function slabTier(policy: PolicyMaster, qty: number): SlabTier | null {
  if (policy.policy_type !== "slab" || !policy.slab?.length) return null;
  const reached = policy.slab.filter((t) => t.min_qty <= qty).sort((a, b) => b.min_qty - a.min_qty);
  return reached[0] ?? null;
}

/**
 * Preview the accruals one sale creates — mirrors the SQL
 * policy_compute_sale_lines exactly (matching, min_qty, slab,
 * fixed + percent, stacking best-of for non-stacking policies).
 * Cashback lines are included and flagged; the caller decides
 * whether cashback was actually given.
 */
export function computeAccrualPreview(
  policies: readonly PolicyMaster[],
  sale: SaleInput,
): AccrualPreviewLine[] {
  const lines: (AccrualPreviewLine & { stacking: boolean })[] = [];
  for (const policy of policies) {
    const matched = sale.items.filter((item) => policyMatchesItem(policy, sale, item));
    // min_qty and slab tiers count PIECES: one 20-pc button-phone
    // line is 20, not 1.
    const pieces = matched.reduce((a, item) => a + Math.max(Number(item.qty ?? 1) || 1, 1), 0);
    if (matched.length === 0 || pieces < (policy.min_qty || 1)) continue;
    const tier = slabTier(policy, pieces);
    const fixed = tier ? tier.fixed_amount : policy.fixed_amount;
    const percent = tier ? tier.percent : policy.percent;
    matched.forEach((item, idx) => {
      const bonus = tier && idx === 0 ? tier.bonus : 0;
      // Fixed amount is per piece; percent is on the line total.
      const qty = Math.max(Number(item.qty ?? 1) || 1, 1);
      const amount = round2(fixed * qty + (item.price * percent) / 100 + bonus);
      if (amount <= 0) return;
      lines.push({
        policy_id: policy.id,
        policy_name: policy.name,
        policy_type: policy.policy_type,
        sale_item_id: item.sale_item_id ?? null,
        imei: item.imei ?? null,
        brand: item.brand,
        beneficiary: policy.beneficiary,
        funder: policy.funder,
        amount,
        is_cashback: policy.policy_type === "cashback" || policy.beneficiary === "customer",
        stacking: policy.stacking,
      });
    });
  }
  // Stacking rule: stacking lines always apply; per (item,
  // beneficiary) only the best non-stacking line applies.
  const bestNonStacking = new Map<string, number>();
  for (const line of lines) {
    if (line.stacking) continue;
    const key = `${line.sale_item_id ?? line.imei ?? ""}|${line.beneficiary}`;
    const prev = bestNonStacking.get(key);
    const prevLine = prev === undefined ? undefined : lines[prev];
    if (
      prevLine === undefined ||
      line.amount > prevLine.amount ||
      (line.amount === prevLine.amount && line.policy_id < prevLine.policy_id)
    )
      bestNonStacking.set(key, lines.indexOf(line));
  }
  return lines
    .filter((line, idx) => {
      if (line.stacking) return true;
      const key = `${line.sale_item_id ?? line.imei ?? ""}|${line.beneficiary}`;
      return bestNonStacking.get(key) === idx;
    })
    .map(({ stacking: _stacking, ...line }) => line);
}

/** Ageing bucket for a brand receivable, by days since the sale. */
export function policyAgeingBucket(
  saleDate: string,
  today: string,
): "d0_30" | "d31_60" | "d61_90" | "d90_plus" {
  const days = Math.floor((Date.parse(today) - Date.parse(saleDate)) / 86_400_000);
  if (days <= 30) return "d0_30";
  if (days <= 60) return "d31_60";
  if (days <= 90) return "d61_90";
  return "d90_plus";
}

export type ProfitWithPolicy = {
  grossProfit: number;
  /** Shown separately; counted WITHIN profit, never deducted. */
  retailerMargin: number;
  policyIncome: number;
  dealerFundedCost: number;
  writeoffLoss: number;
  netProfit: number;
};

/**
 * True profit including policy money. Retailer margin stays inside
 * the gross profit (user decision: not deducted) and is reported
 * alongside; brand policy income adds, dealer-funded offers and
 * write-off losses subtract.
 */
export function profitWithPolicy(input: {
  revenue: number;
  cogs: number;
  retailerMargin: number;
  policyIncome: number;
  dealerFundedCost: number;
  writeoffLoss: number;
}): ProfitWithPolicy {
  const grossProfit = round2(input.revenue - input.cogs);
  return {
    grossProfit,
    retailerMargin: round2(input.retailerMargin),
    policyIncome: round2(input.policyIncome),
    dealerFundedCost: round2(input.dealerFundedCost),
    writeoffLoss: round2(input.writeoffLoss),
    netProfit: round2(
      grossProfit + input.policyIncome - input.dealerFundedCost - input.writeoffLoss,
    ),
  };
}

export type StatementRow = {
  key: string;
  label: string;
  accruals: number;
  total: number;
  settled: number;
  outstanding: number;
  /** SR/retailer payable still outstanding (summed, not brand due). */
  payable_outstanding: number;
  cashback_given: number;
};

/** Group accruals into a statement (brand / SR / retailer /
 *  customer). Reversed and rejected rows never count as owed. */
export function statementRows(
  accruals: readonly PolicyAccrual[],
  groupBy: "brand" | "sr" | "retailer" | "customer",
): StatementRow[] {
  const rows = new Map<string, StatementRow>();
  for (const a of accruals) {
    const [key, label] =
      groupBy === "brand"
        ? [a.brand, a.brand]
        : groupBy === "sr"
          ? [a.sr_user_id ?? "", a.sr_name ?? "—"]
          : groupBy === "retailer"
            ? [a.retailer_id ?? "", a.retailer_name ?? "—"]
            : [a.customer_id ?? "", a.customer_name ?? "—"];
    if (!key) continue;
    const row = rows.get(key) ?? {
      key,
      label,
      accruals: 0,
      total: 0,
      settled: 0,
      outstanding: 0,
      payable_outstanding: 0,
      cashback_given: 0,
    };
    if (a.status !== "reversed" && a.status !== "rejected") {
      row.accruals += 1;
      row.total = round2(row.total + a.amount);
      row.settled = round2(row.settled + a.settled_amount);
      row.outstanding = round2(row.outstanding + a.outstanding);
      row.payable_outstanding = round2(row.payable_outstanding + (a.payable_outstanding ?? 0));
      if (a.cashback_given) row.cashback_given = round2(row.cashback_given + a.amount);
    }
    rows.set(key, row);
  }
  return [...rows.values()].sort((x, y) => y.outstanding - x.outstanding);
}

/** Parse slab tiers from the form text: one tier per line,
 *  "min_qty, fixed, percent, bonus" (bonus optional). */
export function parseSlabText(text: string): SlabTier[] | null {
  const tiers: SlabTier[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/[,\s]+/).map((p) => Number(p));
    if (parts.length < 2 || parts.some((p) => Number.isNaN(p) || p < 0)) return null;
    tiers.push({
      min_qty: Math.max(1, Math.round(parts[0] ?? 1)),
      fixed_amount: parts[1] ?? 0,
      percent: parts[2] ?? 0,
      bonus: parts[3] ?? 0,
    });
  }
  return tiers.length ? tiers : null;
}

export function slabToText(slab: SlabTier[] | null): string {
  return (slab ?? [])
    .map((t) => `${t.min_qty}, ${t.fixed_amount}, ${t.percent}, ${t.bonus}`)
    .join("\n");
}

/* -------------------------------------------------------- RPC calls */

async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw error;
  return data as T;
}

const orNull = (v: string | null | undefined) => v?.trim() || null;

export async function fetchPolicyCentre(
  branch: string | null,
  from?: string | null,
  to?: string | null,
): Promise<PolicyCentre> {
  const raw = await rpc<unknown>("policy_centre", {
    _branch: branch,
    _from: from || null,
    _to: to || null,
  });
  return shapePolicyCentre(raw);
}

export type PolicyInput = {
  id?: string | null;
  name: string;
  brand: string;
  productId?: string | null;
  model?: string;
  branchId?: string | null;
  startsOn?: string;
  endsOn?: string;
  policyType: string;
  beneficiary: string;
  funder: string;
  fixedAmount: number;
  percent: number;
  slab: SlabTier[] | null;
  minQty: number;
  stacking: boolean;
  active: boolean;
  claimDeadline?: string;
  saleTypes: string[];
  note?: string;
  expectedDays?: number;
  srRoute?: string;
};

export function upsertPolicy(input: PolicyInput): Promise<string> {
  return rpc<string>("upsert_policy", {
    _id: input.id || null,
    _name: input.name,
    _brand: input.brand,
    _product: input.productId || null,
    _model: orNull(input.model),
    _branch: input.branchId || null,
    _starts_on: orNull(input.startsOn),
    _ends_on: orNull(input.endsOn),
    _policy_type: input.policyType,
    _beneficiary: input.beneficiary,
    _funder: input.funder,
    _fixed_amount: input.fixedAmount,
    _percent: input.percent,
    _slab: input.slab,
    _min_qty: input.minQty,
    _stacking: input.stacking,
    _active: input.active,
    _claim_deadline: orNull(input.claimDeadline),
    _sale_types: input.saleTypes.length ? input.saleTypes : ["all"],
    _note: orNull(input.note),
    _expected_days: input.expectedDays ?? 30,
    _sr_route: input.srRoute || "via_dealer_house",
  });
}

export function cancelPolicy(id: string, reason: string): Promise<number> {
  return rpc<number>("cancel_policy", { _id: id, _reason: reason });
}

export function upsertBrandBankAccount(input: {
  id?: string | null;
  brand: string;
  bankName: string;
  accountName?: string;
  accountNumber: string;
  branchName?: string;
  active: boolean;
  note?: string;
}): Promise<string> {
  return rpc<string>("upsert_brand_bank_account", {
    _id: input.id || null,
    _brand: input.brand,
    _bank_name: input.bankName,
    _account_name: orNull(input.accountName),
    _account_number: input.accountNumber,
    _branch_name: orNull(input.branchName),
    _active: input.active,
    _note: orNull(input.note),
  });
}

export function setPolicyClaimProof(
  claimId: string,
  proofNote: string,
  attachmentUrls: string[],
): Promise<void> {
  return rpc<void>("set_policy_claim_proof", {
    _claim: claimId,
    _proof_note: orNull(proofNote),
    _attachment_urls: attachmentUrls,
  });
}

export function setAccrualProof(accrualId: string, photoUrl: string, note: string): Promise<void> {
  return rpc<void>("set_accrual_proof", {
    _accrual: accrualId,
    _photo_url: orNull(photoUrl),
    _note: orNull(note),
  });
}

/** Only Super Admin may approve income recognition (server-enforced). */
export function approveIncomeRecognition(input: {
  claimId?: string | null;
  accrualId?: string | null;
}): Promise<{ recognized: number }> {
  return rpc("approve_income_recognition", {
    _claim: input.claimId || null,
    _accrual: input.accrualId || null,
  });
}

export function isSuperAdmin(roles: readonly string[]): boolean {
  return roles.includes("super_admin");
}

export function setPolicyActive(id: string, active: boolean): Promise<void> {
  return rpc<void>("set_policy_active", { _id: id, _active: active });
}

export type RecordAccrualsResult = {
  created: number;
  total: number;
  lines: {
    id: string;
    policy_id: string;
    beneficiary: string;
    amount: number;
    imei: string | null;
    cashback_given: boolean;
  }[];
};

export function recordPolicyAccrualsForSale(
  saleId: string,
  cashbackGiven = false,
  cashbackMethod?: string | null,
): Promise<RecordAccrualsResult> {
  return rpc<RecordAccrualsResult>("record_policy_accruals_for_sale", {
    _sale: saleId,
    _cashback_given: cashbackGiven,
    _cashback_method: cashbackGiven ? cashbackMethod || null : null,
  });
}

/** Admin repair: record missing accruals for retailer sales (0109). */
export function backfillRetailerPolicyAccruals(): Promise<{
  sales_checked: number;
  accruals_created: number;
  total: number;
}> {
  return rpc("backfill_retailer_policy_accruals", {});
}

export function recordCashbackGiven(input: {
  saleId: string;
  method: string;
  amount?: number | null;
  policyId?: string | null;
}): Promise<RecordAccrualsResult> {
  return rpc<RecordAccrualsResult>("record_cashback_given", {
    _sale: input.saleId,
    _method: input.method,
    _amount: input.amount ?? null,
    _policy: input.policyId || null,
  });
}

export function recordManualPolicyAccrual(input: {
  policyId: string;
  branchId: string;
  amount: number;
  imei?: string;
  srId?: string | null;
  retailerId?: string | null;
  customerId?: string | null;
  note?: string;
}): Promise<string> {
  return rpc<string>("record_manual_policy_accrual", {
    _policy: input.policyId,
    _branch: input.branchId,
    _amount: input.amount,
    _imei: orNull(input.imei),
    _sr: input.srId || null,
    _retailer: input.retailerId || null,
    _customer: input.customerId || null,
    _note: orNull(input.note),
  });
}

export function createPolicyClaim(input: {
  brand: string;
  periodStart: string;
  periodEnd: string;
  branchId?: string | null;
  expectedDays?: number;
  proofNote?: string;
  attachmentUrls?: string[];
}): Promise<{ id: string; claim_no: string; total: number; accruals: number }> {
  return rpc("create_policy_claim", {
    _brand: input.brand,
    _period_start: input.periodStart,
    _period_end: input.periodEnd,
    _branch: input.branchId || null,
    _expected_days: input.expectedDays ?? 30,
    _proof_note: orNull(input.proofNote),
    _attachment_urls: input.attachmentUrls ?? null,
  });
}

export function setPolicyClaimStatus(
  claimId: string,
  status: string,
  approvedAmount?: number | null,
  note?: string,
): Promise<void> {
  return rpc<void>("set_policy_claim_status", {
    _claim: claimId,
    _status: status,
    _approved_amount: approvedAmount ?? null,
    _note: orNull(note),
  });
}

export function recordPolicyBankReceipt(input: {
  claimId: string;
  amount: number;
  method?: string;
  reference?: string;
  bankAccount?: string;
  receivedOn?: string;
  bankAccountId?: string | null;
  overrideReason?: string | undefined;
}): Promise<{
  claim_no: string;
  received: number;
  status: string;
  outstanding: number;
}> {
  return rpc("record_policy_bank_receipt", {
    _claim: input.claimId,
    _amount: input.amount,
    _method: input.method || "bank",
    _reference: orNull(input.reference),
    _bank_account: orNull(input.bankAccount),
    _received_on: orNull(input.receivedOn),
    _bank_account_id: input.bankAccountId || null,
    _override_reason: orNull(input.overrideReason),
  });
}

export function releasePolicyClaimRemainder(
  claimId: string,
  mode: "release" | "reject" | "writeoff",
  reason: string,
): Promise<Record<string, unknown>> {
  return rpc("release_policy_claim_remainder", {
    _claim: claimId,
    _mode: mode,
    _reason: reason,
  });
}

export function reclaimRejectedAccrual(accrualId: string): Promise<Record<string, unknown>> {
  return rpc("reclaim_rejected_accrual", { _accrual: accrualId });
}

export function settlePolicyAccrual(input: {
  accrualId: string;
  amount: number;
  method: string;
  reference?: string;
  kind: "brand_receipt" | "sr_payout" | "retailer_adjustment";
}): Promise<{ status: string; outstanding: number }> {
  return rpc("settle_policy_accrual", {
    _accrual: input.accrualId,
    _amount: input.amount,
    _method: input.method,
    _reference: orNull(input.reference),
    _kind: input.kind,
  });
}

export function rejectOrWriteoffAccrual(
  accrualId: string,
  kind: "rejected" | "writeoff",
  reason: string,
): Promise<void> {
  return rpc<void>("reject_or_writeoff_accrual", {
    _accrual: accrualId,
    _kind: kind,
    _reason: reason,
  });
}

export function reversePolicyAccrualsForSale(saleId: string, reason: string): Promise<number> {
  return rpc<number>("reverse_policy_accruals_for_sale", {
    _sale: saleId,
    _reason: reason,
  });
}
