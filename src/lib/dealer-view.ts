/**
 * Dealer Manager safe READ-ONLY Accounting/Policy view (0120).
 *
 * The Dealer Manager (dealer_manager) could not open Accounting
 * (0097) or the Policy centre (0102). This module is the client
 * half of the read-only window:
 *
 * - Accounting numbers come from the SAME read paths the
 *   Accounting page uses (fetchAccountingData + buildReports in
 *   full-accounting.ts); migration 0120 widens acct_can_view()
 *   to a dealer_manager while the Super Admin toggle is on.
 *   Every accounting write RPC still guards on
 *   acct_can_manage_capital / acct_can_manage_books / super_admin.
 * - Policy numbers come from the new read-only RPC
 *   dealer_manager_policy_view(), which returns the policy_centre
 *   payload shape (is_admin always false). Every policy write RPC
 *   still guards on policy_is_admin (super/dealer admin), so
 *   settle / recognize / approve / claim / cancel / upsert stay
 *   denied for the Dealer Manager in the UI and by direct API.
 *
 * Profit/cost decision: dealer_manager is already a cost-visible
 * role (canSeeCost in cost.ts, dealer price in the 0114 price
 * list, boss dashboard), so profit and COGS are shown. Nothing
 * here is reachable by branch_manager, SR or sales: no menu, no
 * RPC, no RLS read was added for them.
 *
 * There is deliberately NO write helper in this file except the
 * Super Admin toggle.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { shapePolicyCentre, type PolicyCentre } from "@/lib/policy-incentive";

const db = supabase as unknown as SupabaseClient;

/** Who may open the page: Dealer Manager + Super Admin preview. */
export function canOpenDealerView(roles: readonly string[]): boolean {
  return roles.some((r) => ["dealer_manager", "super_admin"].includes(r));
}

export function isDealerViewSuperAdmin(roles: readonly string[]): boolean {
  return roles.includes("super_admin");
}

/** The Dealer Manager never manages anything from this view. */
export function isDealerViewReadOnly(roles: readonly string[]): boolean {
  return !roles.includes("super_admin");
}

export type DealerPolicyView = PolicyCentre & { read_only: boolean };

export async function fetchDealerPolicyView(
  branch: string | null,
  from?: string | null,
  to?: string | null,
): Promise<DealerPolicyView> {
  const { data, error } = await db.rpc("dealer_manager_policy_view", {
    _branch: branch,
    _from: from || null,
    _to: to || null,
  });
  if (error) throw error;
  const shaped = shapePolicyCentre(data);
  // The server reports is_admin=false; force it client-side too so
  // no admin-only control can ever key off this payload.
  return { ...shaped, is_admin: false, read_only: true };
}

export async function fetchDealerViewEnabled(): Promise<boolean> {
  const { data, error } = await db.rpc("dm_view_enabled");
  if (error) throw error;
  return data !== false;
}

/** Super Admin only (server-enforced, audit-logged). */
export async function setDealerViewEnabled(enabled: boolean): Promise<boolean> {
  const { data, error } = await db.rpc("set_dealer_manager_view_enabled", {
    _enabled: enabled,
  });
  if (error) throw error;
  return data === true;
}

/** Plain ageing buckets for the receivables card. */
export function ageingRows(summary: PolicyCentre["summary"]) {
  return [
    { label: "0–30 days", amount: summary.ageing.d0_30 },
    { label: "31–60 days", amount: summary.ageing.d31_60 },
    { label: "61–90 days", amount: summary.ageing.d61_90 },
    { label: "Over 90 days", amount: summary.ageing.d90_plus },
  ];
}

export function ageingTotal(summary: PolicyCentre["summary"]): number {
  return ageingRows(summary).reduce((s, r) => s + r.amount, 0);
}

/** Excel rows for the policy half (read-only export). */
export function dealerPolicyExcelRows(view: DealerPolicyView) {
  const s = view.summary;
  return [
    {
      name: "Policy summary",
      rows: [
        ["Dealer Manager read-only view — Policy", `${view.from} to ${view.to}`],
        ["Brand will pay (receivable)", s.brand_receivable],
        ["Cashback given, brand not yet paid", s.cashback_outstanding],
        ["SR will get (payable)", s.sr_payable],
        ["Retailer will get (payable)", s.retailer_payable],
        ["Open accruals", s.pending_count],
        ["Received from brands this month", s.received_this_month],
        ["Written off", s.written_off_total],
        ["Rejected", s.rejected_total],
        [],
        ["Receivable ageing", "Amount"],
        ...ageingRows(s).map((r) => [r.label, r.amount]),
        [],
        ["Brand", "Receivable", "Accruals"],
        ...s.by_brand.map((b) => [b.brand, b.receivable, b.accruals]),
      ] as (string | number | null)[][],
    },
    {
      name: "Policies",
      rows: [
        ["Policy", "Brand", "Type", "Who gets it", "Who pays", "Fixed", "Percent", "Active"],
        ...view.policies.map((p) => [
          p.name,
          p.brand,
          p.policy_type,
          p.beneficiary,
          p.funder,
          p.fixed_amount,
          p.percent,
          p.active ? "Yes" : "No",
        ]),
      ] as (string | number | null)[][],
    },
    {
      name: "Accruals",
      rows: [
        ["Date", "Policy", "Brand", "Branch", "IMEI", "Amount", "Settled", "Outstanding", "Status"],
        ...view.accruals.map((a) => [
          a.sale_date,
          a.policy_name ?? "",
          a.brand,
          a.branch_name ?? "",
          a.imei ?? "",
          a.amount,
          a.settled_amount,
          a.outstanding,
          a.status,
        ]),
      ] as (string | number | null)[][],
    },
    {
      name: "Claims",
      rows: [
        ["Claim", "Brand", "Branch", "Total", "Approved", "Received", "Outstanding", "Status"],
        ...view.claims.map((c) => [
          c.claim_no,
          c.brand,
          c.branch_name ?? "",
          c.total_amount,
          c.approved_amount,
          c.received_amount,
          c.outstanding,
          c.status,
        ]),
      ] as (string | number | null)[][],
    },
  ];
}
