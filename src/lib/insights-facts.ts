import { dhakaDate } from "@/lib/date";

/**
 * Pure fact builders for /api/insights (audit M-9, M-10, M-15).
 *
 * Kept out of the route handler so the bucketing and aggregation rules
 * are unit-testable without an AI key or a database.
 */

/** Dhaka calendar day (YYYY-MM-DD) of a UTC-serialised timestamp (M-9). */
export function dhakaDayOf(createdAt: string): string {
  return dhakaDate(new Date(createdAt));
}

export type PartnerCaseRow = {
  status: string;
  amount: number | string;
  partner_id: string;
  branch_id: string;
  sale_id?: string | null;
  sales?: {
    total?: number | string | null;
    paid?: number | string | null;
    status?: string | null;
  } | null;
};

export type PartnerLedgerRow = {
  kind: string;
  amount: number | string;
  partner_id: string;
  branch_id: string;
};

export type PartnerReceivables = {
  /** Cases still owed to the showroom by the partner. */
  pending_cases: number;
  pending_amount: number;
  by_partner: { partner: string; cases: number; amount: number }[];
  by_branch: Record<string, { cases: number; amount: number }>;
  /** Cash actually received on settlements inside the period window. */
  settled_cash_in_window: {
    amount: number;
    events: number;
    by_partner: { partner: string; events: number; amount: number }[];
  };
};

/**
 * Partner receivables fact (M-10). Only `pending` cases are owed;
 * cancelled / reversed / settled cases are not receivables. Settlement
 * cash comes from the ledger (`received` rows already window-filtered
 * by the caller), never from case amounts — a settled case's amount is
 * what was owed, the ledger is what actually arrived.
 */
export function summarisePartnerReceivables(args: {
  cases: PartnerCaseRow[];
  /** Ledger rows, already filtered to kind='received' inside the window. */
  ledger: PartnerLedgerRow[];
  partnerNames: Map<string, string>;
  branchNames: Map<string, string>;
}): PartnerReceivables {
  const byPartner = new Map<string, { cases: number; amount: number }>();
  const byBranch = new Map<string, { cases: number; amount: number }>();
  const settledByPartner = new Map<string, { events: number; amount: number }>();
  let pendingCases = 0;
  let pendingAmount = 0;
  // Cap per sale at total - paid, shared across its pending cases;
  // a returned sale owes 0. Rows without the linked sale keep the
  // legacy uncapped amount.
  const capLeft = new Map<string, number>();
  for (const c of args.cases) {
    if (c.status !== "pending") continue;
    let amt = Number(c.amount);
    if (c.sale_id && c.sales) {
      if (!capLeft.has(c.sale_id)) {
        capLeft.set(
          c.sale_id,
          c.sales.status === "returned"
            ? 0
            : Math.max(Number(c.sales.total ?? 0) - Number(c.sales.paid ?? 0), 0),
        );
      }
      const left = capLeft.get(c.sale_id) ?? 0;
      amt = Math.min(Math.max(amt, 0), left);
      capLeft.set(c.sale_id, left - amt);
    }
    pendingCases++;
    pendingAmount += amt;
    const pn = args.partnerNames.get(c.partner_id) ?? "?";
    const p = byPartner.get(pn) ?? { cases: 0, amount: 0 };
    p.cases++;
    p.amount += amt;
    byPartner.set(pn, p);
    const bn = args.branchNames.get(c.branch_id) ?? "?";
    const b = byBranch.get(bn) ?? { cases: 0, amount: 0 };
    b.cases++;
    b.amount += amt;
    byBranch.set(bn, b);
  }
  let settledAmount = 0;
  let settledEvents = 0;
  for (const l of args.ledger) {
    if (l.kind !== "received") continue;
    const amt = Number(l.amount);
    settledAmount += amt;
    settledEvents++;
    const pn = args.partnerNames.get(l.partner_id) ?? "?";
    const p = settledByPartner.get(pn) ?? { events: 0, amount: 0 };
    p.events++;
    p.amount += amt;
    settledByPartner.set(pn, p);
  }
  const desc = <T extends { amount: number }>(a: T, b: T) => b.amount - a.amount;
  return {
    pending_cases: pendingCases,
    pending_amount: pendingAmount,
    by_partner: [...byPartner.entries()].map(([partner, v]) => ({ partner, ...v })).sort(desc),
    by_branch: Object.fromEntries(byBranch),
    settled_cash_in_window: {
      amount: settledAmount,
      events: settledEvents,
      by_partner: [...settledByPartner.entries()]
        .map(([partner, v]) => ({ partner, ...v }))
        .sort(desc),
    },
  };
}

export type ExpenseRow = {
  amount: number | string;
  category: string | null;
  method: string | null;
  status: string;
};

export type ExpenseSummary = {
  /** Approved expenses only — the only ones that ever reach the cash book. */
  total: number;
  by_category: Record<string, number>;
  by_method: Record<string, number>;
  pending_count: number;
  pending_amount: number;
  /** L-16: rejected expenses used to vanish entirely (pending was counted,
   *  approved was totalled, anything else was silently skipped). */
  rejected_count: number;
  rejected_amount: number;
};

/**
 * Expense facts (L-16). Same window/scope as the other expense facts: the
 * caller passes the already window- and branch-filtered rows, so rejected
 * is counted over exactly the same rows as pending and approved.
 */
export function summariseExpenses(expenses: ExpenseRow[]): ExpenseSummary {
  const byCategory: Record<string, number> = {};
  const byMethod: Record<string, number> = {};
  let total = 0;
  let pendingCount = 0;
  let pendingAmount = 0;
  let rejectedCount = 0;
  let rejectedAmount = 0;
  for (const e of expenses) {
    const amt = Number(e.amount);
    if (e.status === "pending") {
      pendingCount++;
      pendingAmount += amt;
      continue;
    }
    if (e.status === "rejected") {
      rejectedCount++;
      rejectedAmount += amt;
      continue;
    }
    // Only an approved expense ever reaches the cash book.
    if (e.status !== "approved") continue;
    total += amt;
    const cat = e.category || "Other";
    const m = e.method || "cash";
    byCategory[cat] = (byCategory[cat] ?? 0) + amt;
    byMethod[m] = (byMethod[m] ?? 0) + amt;
  }
  return {
    total,
    by_category: byCategory,
    by_method: byMethod,
    pending_count: pendingCount,
    pending_amount: pendingAmount,
    rejected_count: rejectedCount,
    rejected_amount: rejectedAmount,
  };
}

/**
 * L-21 — who may call /api/insights. This mirrors the UI gate for the
 * Insights page exactly: _authenticated/route.tsx:116-117 gates the page
 * with canAccessMenu("insights", me), and src/lib/erp.ts:86-96
 * (canAccessMenu) + ROLE_MENU_DEFAULTS (erp.ts:32-84) give "insights" only
 * to accountant and auditor by default; branch_manager and sales do NOT
 * get it. canWriteHq (super_admin / dealer_admin) always passes, and an
 * individually granted extra menu ("insights" in user_roles.extra_menus,
 * 0034) passes too. The API previously had no role check at all, so any
 * authenticated user — sales included — could ask for the branch's
 * cost/profit aggregates; the UI gate alone never protected the endpoint.
 */
export function canAccessInsights(args: {
  roles: string[];
  canWriteHq: boolean;
  menuGrants: string[];
}): boolean {
  if (args.canWriteHq) return true;
  if (args.roles.includes("accountant") || args.roles.includes("auditor")) return true;
  return (args.menuGrants ?? []).includes("insights");
}

export type OtherStockRow = {
  status: string;
  purchase_price: number | string;
};

export type OtherStockValues = {
  damaged: { units: number; value_cost: number };
  in_transit: { units: number; value_cost: number };
};

/**
 * Damaged / in-transit stock value at cost (M-15). These phones are
 * owned stock but never appear in the in-stock-only stock value, so
 * they get their own lines instead of being folded into it.
 */
export function summariseOtherStock(items: OtherStockRow[]): OtherStockValues {
  const out: OtherStockValues = {
    damaged: { units: 0, value_cost: 0 },
    in_transit: { units: 0, value_cost: 0 },
  };
  for (const i of items) {
    if (i.status === "damaged") {
      out.damaged.units++;
      out.damaged.value_cost += Number(i.purchase_price);
    } else if (i.status === "in_transit") {
      out.in_transit.units++;
      out.in_transit.value_cost += Number(i.purchase_price);
    }
  }
  return out;
}
