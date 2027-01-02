/**
 * Nightly Dealer House section — pure model + shaping (0110).
 *
 * The 23:00 branch/combined reports and the 22:00 boss summary used to
 * omit the whole Dealer House book: retailer due, supplier payable, SR
 * commission/targets and brand policy receivable never reached the
 * nightly files, so the owner only saw them by opening each centre.
 * This module shapes that section from raw rows (fetched service-role
 * in nightly-dealer.server.ts) with the SAME definitions the ledgers
 * and full accounting use, as of the report date:
 *
 *  - Retailer due: retailer_ledger debit−credit with entry_date <=
 *    report date, per assignment (positive = due, negative = advance;
 *    the net is accounting's retailer_receivable). Overdue/ageing use
 *    unpaid invoices (total − applied collection allocations −
 *    write-offs − pending-cheque reservations, all dated <= report
 *    date) plus unpaid opening due in "current" — the ageingReport
 *    definition in retailer-credit.ts, made as-of by dating every
 *    allocation instead of trusting the current sales.paid.
 *  - Supplier: accounting's supplier_bal per supplier —
 *    opening_payable + Σ(total − returned − paid-as-of) − unallocated
 *    cleared entries. Paid-as-of = legacy purchase_payments plus
 *    allocated cleared supplier entries dated <= report date.
 *    Payable = Σ positive balances, advance = Σ negative balances
 *    (accounting supplier_payable / supplier_advance). Ageing follows
 *    payableAgeing (due_date buckets, unpaid opening in current).
 *  - SR commission: non-void sr_commission_accruals created <= report
 *    date; paid = active sr_commission_payouts with paid_on <= report
 *    date; payable = accrued − paid. Target/collection are the report
 *    month's sr_collection_targets vs applied retailer collections.
 *  - Policy (FULL variant only): brand-funded, non-direct accruals
 *    with sale_date <= report date, receivable = amount − brand
 *    receipts (policy_settlements kind=brand_receipt) settled <=
 *    report date — accounting's policy_brand_receivable, as-of.
 *    Ageing buckets match the policy centre (0–30/31–60/61–90/90+ by
 *    sale_date) but on the same receivable figure, so ageing always
 *    sums to the receivable (the centre's ageing uses settled_amount
 *    and can drift from its own receivable). Claims: outstanding =
 *    coalesce(approved,total) − receipts as-of; overdue when
 *    due_date < report date (policy centre rule).
 *
 * Variants / role scoping (existing permissions, enforced by file
 * placement + RLS in migration 0110, not by this module):
 *  - "full" (with policy): combined files (super_admin / owner /
 *    dealer_admin) and the boss Telegram/email summary (owner's own
 *    configured channel). Policy centre is super_admin/dealer_admin
 *    full, branch_manager own-branch, SR own — dealer_manager has NO
 *    policy access, so dealer_manager never receives "full".
 *  - "safe" (retailer + supplier + SR, policy stripped): the dealer
 *    house branch files, readable by dealer_admin, dealer_manager and
 *    a branch_manager pinned to the dealer house. Brand-shop branch
 *    files carry no dealer section at all, so a brand-shop manager
 *    never sees dealer totals.
 *
 * Pure: no Supabase, no browser APIs. Bangla labels throughout —
 * these rows are rendered into PDF/PNG/Telegram/email verbatim.
 */

const num = (v: number | string | null | undefined): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const round2 = (n: number) => Math.round(n * 100) / 100;
const day = (v: string | null | undefined): string => (v ?? "").slice(0, 10);

/** Dhaka calendar date of a timestamptz string (UTC+6, no DST).
 *  Slicing the UTC date would pull early-morning Dhaka rows into
 *  the previous report day. Plain dates pass through. */
const dhakaDay = (v: string | null | undefined): string => {
  if (!v) return "";
  if (!v.includes("T")) return day(v);
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return day(v);
  return new Date(t + 6 * 3_600_000).toISOString().slice(0, 10);
};

/** Whole days from `from` to `to` (YYYY-MM-DD); invalid → 0. */
export function dealerDaysBetween(from: string, to: string): number {
  const a = Date.parse(`${day(from)}T00:00:00Z`);
  const b = Date.parse(`${day(to)}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

export type DealerNightlyVariant = "full" | "safe";

/**
 * Which variant a role may receive, per existing permissions.
 * Combined/boss channels are full-only audiences; the dealer-house
 * branch file is the safe audience. Brand-shop managers get nothing.
 */
export function dealerNightlyVariantForRoles(
  roles: readonly string[],
  channel: "combined" | "boss" | "dealer_house_branch" | "brand_shop_branch",
): DealerNightlyVariant | null {
  if (channel === "brand_shop_branch") return null;
  if (channel === "combined" || channel === "boss") {
    return roles.some((r) => ["super_admin", "owner", "dealer_admin"].includes(r)) ? "full" : null;
  }
  // dealer_house_branch file
  if (roles.some((r) => ["super_admin", "owner", "dealer_admin"].includes(r))) return "safe";
  if (roles.includes("dealer_manager") || roles.includes("branch_manager")) return "safe";
  return null;
}

// ---------------------------------------------------------------------------
// Raw row shapes (only the columns the server fetcher selects)
// ---------------------------------------------------------------------------

export type DealerRaw = {
  /** Report date YYYY-MM-DD (Dhaka). All figures are as of this date. */
  date: string;
  retailers: readonly { id: string; shop_name: string }[];
  assignments: readonly {
    id: string;
    retailer_id: string;
    sr_user_id: string;
    brand: string;
    opening_due: number | string;
  }[];
  ledger: readonly {
    assignment_id: string;
    debit: number | string;
    credit: number | string;
    entry_date: string;
  }[];
  creditSales: readonly {
    id: string;
    assignment_id: string;
    retailer_id: string;
    total: number | string;
    status: string;
    due_date: string | null;
    created_at: string;
    returned_at?: string | null;
  }[];
  collections: readonly {
    id: string;
    assignment_id: string;
    sr_user_id: string;
    amount: number | string;
    status: string;
    cheque_status: string | null;
    collected_on: string;
  }[];
  collectionAllocations: readonly {
    collection_id: string;
    sale_id: string | null;
    allocation_type: string;
    amount: number | string;
  }[];
  writeOffs: readonly {
    id: string;
    assignment_id: string;
    status: string;
    written_off_on: string;
    voided_on: string | null;
  }[];
  writeOffAllocations: readonly {
    write_off_id: string;
    sale_id: string | null;
    allocation_type: string;
    amount: number | string;
  }[];
  suppliers: readonly { id: string; name: string; opening_payable: number | string }[];
  purchases: readonly {
    id: string;
    supplier_id: string | null;
    total: number | string;
    returned: number | string;
    due_date: string | null;
    created_at: string;
  }[];
  supplierEntries: readonly {
    id: string;
    supplier_id: string;
    kind: string;
    amount: number | string;
    status: string;
    entry_date: string;
  }[];
  supplierAllocations: readonly {
    entry_id: string;
    purchase_id: string | null;
    allocation_type: string;
    amount: number | string;
  }[];
  legacyPayments: readonly {
    purchase_id: string;
    amount: number | string;
    supplier_entry_id: string | null;
    created_at: string;
  }[];
  commissionAccruals: readonly {
    sr_user_id: string;
    amount: number | string;
    status: string;
    created_at: string;
  }[];
  commissionPayouts: readonly {
    sr_user_id: string;
    amount: number | string;
    status: string;
    paid_on: string;
  }[];
  collectionTargets: readonly {
    sr_user_id: string;
    month: string;
    target_amount: number | string;
  }[];
  policyAccruals: readonly {
    id: string;
    brand: string;
    beneficiary: string;
    funder: string;
    sr_route: string;
    amount: number | string;
    status: string;
    sale_date: string;
    claim_id: string | null;
    cashback_given: boolean;
  }[];
  policySettlements: readonly {
    accrual_id: string | null;
    claim_id: string | null;
    amount: number | string;
    kind: string;
    settled_on: string;
  }[];
  policyClaims: readonly {
    id: string;
    brand: string;
    total_amount: number | string;
    approved_amount: number | string | null;
    status: string;
    due_date: string | null;
    submitted_on: string | null;
  }[];
  /** 0114 price list (optional for older fixtures). */
  priceChanges?: readonly { effective_from: string }[];
  protectionClaims?: readonly {
    status: string;
    claim_amount: number | string;
    policy_accrual_id: string | null;
  }[];
  /** 0116 DOA/warranty claims (optional for older fixtures).
   *  Counts only in the section — no cost, safe for both
   *  variants (dealer_manager manages claims). */
  deviceClaims?: readonly {
    status: string;
    received_on: string;
    expected_return_date: string | null;
    closed_on: string | null;
  }[];
  /** 0122 WhatsApp queue (optional for older fixtures).
   *  Counts only — no recipient/message content, safe for
   *  both variants (dealer_manager manages the queue). */
  whatsappQueue?: readonly { status: string; created_at: string }[];
  /** 0127 SR consignment (optional for older fixtures). Quantity
   *  AND taka for every category; no cost, safe for both
   *  variants (dealer_manager manages consignment). Brand-shop
   *  files carry no dealer section at all. */
  consignmentLines?: readonly {
    sr_user_id: string;
    qty_issued: number | string;
    qty_sold: number | string;
    qty_returned: number | string;
    qty_shortage: number | string;
    qty_damaged: number | string;
    unit_price: number | string;
    sold_value: number | string;
    status: string;
    issued_on: string;
  }[];
  consignmentSales?: readonly {
    total: number | string;
    discount: number | string;
    received_now: number | string;
    status: string;
    created_at?: string | null;
  }[];
  consignmentDeposits?: readonly {
    amount: number | string;
    method: string;
    status: string;
    deposited_on: string;
  }[];
  srLiabilities?: readonly {
    qty: number | string;
    amount: number | string;
    status: string;
  }[];
  /** SR user id → display name. */
  srName: (userId: string) => string;
};

// ---------------------------------------------------------------------------
// Section model
// ---------------------------------------------------------------------------

export type AgeingBuckets = {
  current: number;
  d1_7: number;
  d8_15: number;
  d16_30: number;
  d30plus: number;
  total: number;
};

export type DealerNightlySection = {
  date: string;
  retailer: {
    /** Σ positive assignment ledger balances. */
    dueTotal: number;
    /** Σ negative assignment balances, as a positive amount. */
    advanceTotal: number;
    /** dueTotal − advanceTotal = accounting retailer_receivable. */
    netReceivable: number;
    overdueTotal: number;
    ageing: AgeingBuckets;
    retailersWithDue: number;
    /** Applied collections collected on the report date. */
    collectedToday: number;
    topOverdueRetailers: { shopName: string; overdue: number }[];
    overdueBySr: { srName: string; overdue: number }[];
    overdueByBrand: { brand: string; overdue: number }[];
  };
  supplier: {
    payableTotal: number;
    advanceTotal: number;
    overdueTotal: number;
    ageing: AgeingBuckets;
    suppliersWithPayable: number;
    topPayable: { name: string; payable: number; overdue: number }[];
  };
  sr: {
    accruedTotal: number;
    paidTotal: number;
    payableTotal: number;
    targetTotal: number;
    collectedMonthTotal: number;
    rows: {
      srName: string;
      accrued: number;
      paid: number;
      payable: number;
      target: number;
      collectedMonth: number;
      targetPct: number | null;
    }[];
  };
  /** Null in the safe variant — policy never reaches dealer_manager
   *  or a dealer-house branch manager. */
  policy: {
    receivableTotal: number;
    ageing: { d0_30: number; d31_60: number; d61_90: number; d90plus: number };
    byBrand: { brand: string; receivable: number; accruals: number }[];
    cashbackOutstanding: number;
    unclaimedReceivable: number;
    srPayable: number;
    retailerPayable: number;
    overdueClaims: number;
    overdueClaimAmount: number;
    /** Open claims not yet overdue: amount expected + nearest due date. */
    expectedClaimAmount: number;
    nextExpectedDueDate: string | null;
  } | null;
  /** 0116: open DOA/warranty claim counts (both variants). */
  claims: {
    open: number;
    overdue: number;
    receivedToday: number;
    closedToday: number;
  };
  /** 0114: null in the safe variant (dealer-price figures). */
  /** 0122: WhatsApp queue counts (both variants). */
  whatsapp: {
    queued: number;
    approved: number;
    manualSentToday: number;
    apiSentToday: number;
    failed: number;
  };
  /** 0127: SR consignment complete account (both variants). */
  consignment: {
    issuedQty: number;
    issuedValue: number;
    soldQty: number;
    soldValue: number;
    discount: number;
    receivedFromRetailer: number;
    returnedQty: number;
    returnedValue: number;
    depositedTotal: number;
    depositedByMethod: Record<string, number>;
    retailerDueRemaining: number;
    cashWithSr: number;
    inHandQty: number;
    inHandValue: number;
    shortageQty: number;
    shortageValue: number;
    damagedQty: number;
    damagedValue: number;
    liabilityOpenQty: number;
    liabilityOpenAmount: number;
    ageing8PlusQty: number;
    ageing8PlusValue: number;
  };
  price: {
    changesToday: number;
    protectionPending: number;
    protectionPendingAmount: number;
    protectionReceivable: number;
  } | null;
};

const emptyAgeing = (): AgeingBuckets => ({
  current: 0,
  d1_7: 0,
  d8_15: 0,
  d16_30: 0,
  d30plus: 0,
  total: 0,
});

function addAgeing(b: AgeingBuckets, daysOverdue: number, amount: number) {
  if (amount <= 0) return;
  if (daysOverdue <= 0) b.current += amount;
  else if (daysOverdue <= 7) b.d1_7 += amount;
  else if (daysOverdue <= 15) b.d8_15 += amount;
  else if (daysOverdue <= 30) b.d16_30 += amount;
  else b.d30plus += amount;
  b.total += amount;
}

const finishAgeing = (b: AgeingBuckets): AgeingBuckets => ({
  current: round2(b.current),
  d1_7: round2(b.d1_7),
  d8_15: round2(b.d8_15),
  d16_30: round2(b.d16_30),
  d30plus: round2(b.d30plus),
  total: round2(b.total),
});

const overdueOf = (b: AgeingBuckets) => round2(b.d1_7 + b.d8_15 + b.d16_30 + b.d30plus);

// ---------------------------------------------------------------------------
// Shaping
// ---------------------------------------------------------------------------

export function shapeDealerNightlySection(raw: DealerRaw): DealerNightlySection {
  const date = raw.date;
  const month = date.slice(0, 7);

  // ---- Retailer -----------------------------------------------------------
  const balanceByAssignment = new Map<string, number>();
  for (const e of raw.ledger) {
    if (day(e.entry_date) > date) continue;
    balanceByAssignment.set(
      e.assignment_id,
      (balanceByAssignment.get(e.assignment_id) ?? 0) + num(e.debit) - num(e.credit),
    );
  }
  let dueTotal = 0;
  let advanceTotal = 0;
  const retailersWithDue = new Set<string>();
  const assignmentById = new Map(raw.assignments.map((a) => [a.id, a]));
  for (const [assignmentId, balance] of balanceByAssignment) {
    if (balance > 0.005) {
      dueTotal += balance;
      const retailerId = assignmentById.get(assignmentId)?.retailer_id;
      if (retailerId) retailersWithDue.add(retailerId);
    } else if (balance < -0.005) {
      advanceTotal += -balance;
    }
  }

  const appliedCollection = (c: DealerRaw["collections"][number]) =>
    c.status === "active" && c.cheque_status !== "pending" && c.cheque_status !== "bounced";
  const pendingCollection = (c: DealerRaw["collections"][number]) =>
    c.status === "active" && c.cheque_status === "pending";
  const collectionById = new Map(raw.collections.map((c) => [c.id, c]));

  // Invoice allocations dated <= report date, split applied / pending.
  const invoicePaid = new Map<string, number>();
  const invoicePending = new Map<string, number>();
  const openingAllocated = new Map<string, number>();
  for (const a of raw.collectionAllocations) {
    const c = collectionById.get(a.collection_id);
    if (!c || day(c.collected_on) > date) continue;
    if (a.allocation_type === "invoice" && a.sale_id) {
      if (appliedCollection(c))
        invoicePaid.set(a.sale_id, (invoicePaid.get(a.sale_id) ?? 0) + num(a.amount));
      else if (pendingCollection(c))
        invoicePending.set(a.sale_id, (invoicePending.get(a.sale_id) ?? 0) + num(a.amount));
    } else if (a.allocation_type === "opening") {
      // Existing openingUnpaidPerAssignment counts pending-cheque
      // opening allocations too (the money is reserved for opening).
      if (appliedCollection(c) || pendingCollection(c))
        openingAllocated.set(
          c.assignment_id,
          (openingAllocated.get(c.assignment_id) ?? 0) + num(a.amount),
        );
    }
  }

  const activeWriteOff = (w: DealerRaw["writeOffs"][number]) =>
    day(w.written_off_on) <= date && !(w.voided_on && day(w.voided_on) <= date);
  const writeOffById = new Map(raw.writeOffs.filter(activeWriteOff).map((w) => [w.id, w]));
  const invoiceWrittenOff = new Map<string, number>();
  const openingWrittenOff = new Map<string, number>();
  for (const a of raw.writeOffAllocations) {
    const w = writeOffById.get(a.write_off_id);
    if (!w) continue;
    if (a.allocation_type === "invoice" && a.sale_id)
      invoiceWrittenOff.set(a.sale_id, (invoiceWrittenOff.get(a.sale_id) ?? 0) + num(a.amount));
    else if (a.allocation_type === "opening")
      openingWrittenOff.set(
        w.assignment_id,
        (openingWrittenOff.get(w.assignment_id) ?? 0) + num(a.amount),
      );
  }

  const retailerAgeing = emptyAgeing();
  const overdueByRetailer = new Map<string, number>();
  const overdueBySrMap = new Map<string, number>();
  const overdueByBrandMap = new Map<string, number>();
  const shopName = new Map(raw.retailers.map((r) => [r.id, r.shop_name]));
  for (const sale of raw.creditSales) {
    if (dhakaDay(sale.created_at) > date) continue;
    const returnedAsOf =
      sale.returned_at && dhakaDay(sale.returned_at) <= date
        ? true
        : !sale.returned_at && sale.status === "returned";
    if (returnedAsOf) continue;
    const balance = round2(
      Math.max(
        0,
        num(sale.total) -
          (invoicePaid.get(sale.id) ?? 0) -
          (invoiceWrittenOff.get(sale.id) ?? 0) -
          (invoicePending.get(sale.id) ?? 0),
      ),
    );
    if (balance <= 0.005) continue;
    const daysOverdue = sale.due_date ? dealerDaysBetween(sale.due_date, date) : 0;
    addAgeing(retailerAgeing, daysOverdue, balance);
    if (daysOverdue > 0) {
      overdueByRetailer.set(
        sale.retailer_id,
        (overdueByRetailer.get(sale.retailer_id) ?? 0) + balance,
      );
      const assignment = assignmentById.get(sale.assignment_id);
      if (assignment) {
        overdueBySrMap.set(
          assignment.sr_user_id,
          (overdueBySrMap.get(assignment.sr_user_id) ?? 0) + balance,
        );
        overdueByBrandMap.set(
          assignment.brand,
          (overdueByBrandMap.get(assignment.brand) ?? 0) + balance,
        );
      }
    }
  }
  for (const assignment of raw.assignments) {
    const openingUnpaid = Math.max(
      0,
      num(assignment.opening_due) -
        (openingAllocated.get(assignment.id) ?? 0) -
        (openingWrittenOff.get(assignment.id) ?? 0),
    );
    addAgeing(retailerAgeing, 0, round2(openingUnpaid));
  }
  const retailerAgeingDone = finishAgeing(retailerAgeing);

  const collectedToday = round2(
    raw.collections
      .filter((c) => appliedCollection(c) && day(c.collected_on) === date)
      .reduce((s, c) => s + num(c.amount), 0),
  );

  // ---- Supplier -----------------------------------------------------------
  const entryById = new Map(raw.supplierEntries.map((e) => [e.id, e]));
  const allocatedByEntry = new Map<string, number>();
  const paidByPurchase = new Map<string, number>();
  const openingAllocatedBySupplier = new Map<string, number>();
  for (const a of raw.supplierAllocations) {
    allocatedByEntry.set(a.entry_id, (allocatedByEntry.get(a.entry_id) ?? 0) + num(a.amount));
    const entry = entryById.get(a.entry_id);
    if (!entry || entry.status !== "cleared" || day(entry.entry_date) > date) continue;
    if (a.allocation_type === "purchase" && a.purchase_id)
      paidByPurchase.set(a.purchase_id, (paidByPurchase.get(a.purchase_id) ?? 0) + num(a.amount));
    else if (a.allocation_type === "opening")
      openingAllocatedBySupplier.set(
        entry.supplier_id,
        (openingAllocatedBySupplier.get(entry.supplier_id) ?? 0) + num(a.amount),
      );
  }
  for (const p of raw.legacyPayments) {
    if (p.supplier_entry_id || dhakaDay(p.created_at) > date) continue;
    paidByPurchase.set(p.purchase_id, (paidByPurchase.get(p.purchase_id) ?? 0) + num(p.amount));
  }
  const unallocatedBySupplier = new Map<string, number>();
  for (const e of raw.supplierEntries) {
    if (e.kind === "opening" || e.status !== "cleared" || day(e.entry_date) > date) continue;
    const unallocated = Math.max(num(e.amount) - (allocatedByEntry.get(e.id) ?? 0), 0);
    unallocatedBySupplier.set(
      e.supplier_id,
      (unallocatedBySupplier.get(e.supplier_id) ?? 0) + unallocated,
    );
  }

  const supplierAgeing = emptyAgeing();
  const supplierRows: { name: string; balance: number; overdue: number }[] = [];
  for (const supplier of raw.suppliers) {
    // Opening is reduced by payments allocated to it AND by
    // unallocated cleared entries — subtracting only the latter
    // double-counted the opening once it was paid.
    let balance =
      num(supplier.opening_payable) -
      (openingAllocatedBySupplier.get(supplier.id) ?? 0) -
      (unallocatedBySupplier.get(supplier.id) ?? 0);
    const ageing = emptyAgeing();
    addAgeing(
      ageing,
      0,
      Math.max(
        num(supplier.opening_payable) - (openingAllocatedBySupplier.get(supplier.id) ?? 0),
        0,
      ),
    );
    for (const p of raw.purchases) {
      if (p.supplier_id !== supplier.id || dhakaDay(p.created_at) > date) continue;
      const due = num(p.total) - num(p.returned) - (paidByPurchase.get(p.id) ?? 0);
      balance += due;
      if (due > 0.005) {
        const dueDate = p.due_date ?? dhakaDay(p.created_at);
        addAgeing(ageing, dealerDaysBetween(dueDate, date), due);
      }
    }
    for (const key of ["current", "d1_7", "d8_15", "d16_30", "d30plus", "total"] as const)
      supplierAgeing[key] += ageing[key];
    supplierRows.push({
      name: supplier.name,
      balance: round2(balance),
      overdue: overdueOf(finishAgeing(ageing)),
    });
  }
  const supplierAgeingDone = finishAgeing(supplierAgeing);

  // ---- SR commission / target / collection --------------------------------
  const srIds = new Set<string>();
  const accruedBySr = new Map<string, number>();
  for (const a of raw.commissionAccruals) {
    if (["void", "reversed", "cancelled"].includes(a.status) || dhakaDay(a.created_at) > date)
      continue;
    srIds.add(a.sr_user_id);
    accruedBySr.set(a.sr_user_id, (accruedBySr.get(a.sr_user_id) ?? 0) + num(a.amount));
  }
  const paidBySr = new Map<string, number>();
  for (const p of raw.commissionPayouts) {
    if (p.status !== "active" || day(p.paid_on) > date) continue;
    srIds.add(p.sr_user_id);
    paidBySr.set(p.sr_user_id, (paidBySr.get(p.sr_user_id) ?? 0) + num(p.amount));
  }
  const targetBySr = new Map<string, number>();
  for (const t of raw.collectionTargets) {
    if (day(t.month).slice(0, 7) !== month) continue;
    srIds.add(t.sr_user_id);
    targetBySr.set(t.sr_user_id, (targetBySr.get(t.sr_user_id) ?? 0) + num(t.target_amount));
  }
  const collectedBySr = new Map<string, number>();
  for (const c of raw.collections) {
    if (!appliedCollection(c) || day(c.collected_on).slice(0, 7) !== month) continue;
    if (day(c.collected_on) > date) continue;
    srIds.add(c.sr_user_id);
    collectedBySr.set(c.sr_user_id, (collectedBySr.get(c.sr_user_id) ?? 0) + num(c.amount));
  }
  const srRows = [...srIds]
    .map((id) => {
      const accrued = round2(accruedBySr.get(id) ?? 0);
      const paid = round2(paidBySr.get(id) ?? 0);
      const target = round2(targetBySr.get(id) ?? 0);
      const collectedMonth = round2(collectedBySr.get(id) ?? 0);
      return {
        srName: raw.srName(id),
        accrued,
        paid,
        payable: round2(accrued - paid),
        target,
        collectedMonth,
        targetPct: target > 0 ? Math.round((collectedMonth * 1000) / target) / 10 : null,
      };
    })
    .filter((r) => r.accrued !== 0 || r.paid !== 0 || r.target !== 0 || r.collectedMonth !== 0)
    .sort((a, b) => b.payable - a.payable || b.collectedMonth - a.collectedMonth);

  // ---- Policy -------------------------------------------------------------
  const receivedByAccrual = new Map<string, number>();
  const paidOutByAccrual = new Map<string, number>();
  const receivedByClaim = new Map<string, number>();
  for (const s of raw.policySettlements) {
    if (day(s.settled_on) > date) continue;
    if (s.kind === "brand_receipt") {
      if (s.accrual_id)
        receivedByAccrual.set(
          s.accrual_id,
          (receivedByAccrual.get(s.accrual_id) ?? 0) + num(s.amount),
        );
      if (s.claim_id)
        receivedByClaim.set(s.claim_id, (receivedByClaim.get(s.claim_id) ?? 0) + num(s.amount));
    } else if (s.kind === "sr_payout" || s.kind === "retailer_adjustment") {
      if (s.accrual_id)
        paidOutByAccrual.set(
          s.accrual_id,
          (paidOutByAccrual.get(s.accrual_id) ?? 0) + num(s.amount),
        );
    }
  }
  let receivableTotal = 0;
  let cashbackOutstanding = 0;
  let unclaimedReceivable = 0;
  let srPayable = 0;
  let retailerPayable = 0;
  const policyAgeing = { d0_30: 0, d31_60: 0, d61_90: 0, d90plus: 0 };
  const byBrandMap = new Map<string, { receivable: number; accruals: number }>();
  for (const a of raw.policyAccruals) {
    if (day(a.sale_date) > date) continue;
    if (["reversed", "rejected"].includes(a.status)) continue;
    if (a.sr_route !== "direct_brand") {
      const payable = Math.max(num(a.amount) - (paidOutByAccrual.get(a.id) ?? 0), 0);
      if (a.beneficiary === "sr" || a.beneficiary === "salesman") srPayable += payable;
      else if (a.beneficiary === "retailer") retailerPayable += payable;
    }
    if (a.funder !== "brand" || a.sr_route === "direct_brand") continue;
    const receivable = round2(Math.max(num(a.amount) - (receivedByAccrual.get(a.id) ?? 0), 0));
    if (receivable <= 0.005) continue;
    receivableTotal += receivable;
    if (a.cashback_given) cashbackOutstanding += receivable;
    if (!a.claim_id) unclaimedReceivable += receivable;
    const age = dealerDaysBetween(a.sale_date, date);
    if (age <= 30) policyAgeing.d0_30 += receivable;
    else if (age <= 60) policyAgeing.d31_60 += receivable;
    else if (age <= 90) policyAgeing.d61_90 += receivable;
    else policyAgeing.d90plus += receivable;
    const brand = byBrandMap.get(a.brand) ?? { receivable: 0, accruals: 0 };
    brand.receivable += receivable;
    brand.accruals += 1;
    byBrandMap.set(a.brand, brand);
  }

  let overdueClaims = 0;
  let overdueClaimAmount = 0;
  let expectedClaimAmount = 0;
  let nextExpectedDueDate: string | null = null;
  for (const claim of raw.policyClaims) {
    if (["draft", "rejected"].includes(claim.status)) continue;
    if (claim.submitted_on && day(claim.submitted_on) > date) continue;
    const outstanding = round2(
      Math.max(
        num(claim.approved_amount ?? claim.total_amount) - (receivedByClaim.get(claim.id) ?? 0),
        0,
      ),
    );
    if (outstanding <= 0.005) continue;
    if (claim.due_date && day(claim.due_date) < date) {
      overdueClaims += 1;
      overdueClaimAmount += outstanding;
    } else {
      expectedClaimAmount += outstanding;
      if (claim.due_date && (!nextExpectedDueDate || day(claim.due_date) < nextExpectedDueDate))
        nextExpectedDueDate = day(claim.due_date);
    }
  }

  return {
    date,
    retailer: {
      dueTotal: round2(dueTotal),
      advanceTotal: round2(advanceTotal),
      netReceivable: round2(dueTotal - advanceTotal),
      overdueTotal: overdueOf(retailerAgeingDone),
      ageing: retailerAgeingDone,
      retailersWithDue: retailersWithDue.size,
      collectedToday,
      topOverdueRetailers: [...overdueByRetailer.entries()]
        .map(([id, overdue]) => ({ shopName: shopName.get(id) ?? "—", overdue: round2(overdue) }))
        .sort((a, b) => b.overdue - a.overdue)
        .slice(0, 5),
      overdueBySr: [...overdueBySrMap.entries()]
        .map(([id, overdue]) => ({ srName: raw.srName(id), overdue: round2(overdue) }))
        .sort((a, b) => b.overdue - a.overdue)
        .slice(0, 5),
      overdueByBrand: [...overdueByBrandMap.entries()]
        .map(([brand, overdue]) => ({ brand, overdue: round2(overdue) }))
        .sort((a, b) => b.overdue - a.overdue)
        .slice(0, 5),
    },
    supplier: {
      payableTotal: round2(supplierRows.reduce((s, r) => s + Math.max(r.balance, 0), 0)),
      advanceTotal: round2(supplierRows.reduce((s, r) => s + Math.max(-r.balance, 0), 0)),
      overdueTotal: overdueOf(supplierAgeingDone),
      ageing: supplierAgeingDone,
      suppliersWithPayable: supplierRows.filter((r) => r.balance > 0.005).length,
      topPayable: supplierRows
        .filter((r) => r.balance > 0.005)
        .sort((a, b) => b.balance - a.balance)
        .slice(0, 5)
        .map((r) => ({ name: r.name, payable: r.balance, overdue: r.overdue })),
    },
    sr: {
      accruedTotal: round2(srRows.reduce((s, r) => s + r.accrued, 0)),
      paidTotal: round2(srRows.reduce((s, r) => s + r.paid, 0)),
      payableTotal: round2(srRows.reduce((s, r) => s + r.payable, 0)),
      targetTotal: round2(srRows.reduce((s, r) => s + r.target, 0)),
      collectedMonthTotal: round2(srRows.reduce((s, r) => s + r.collectedMonth, 0)),
      rows: srRows,
    },
    policy: {
      receivableTotal: round2(receivableTotal),
      ageing: {
        d0_30: round2(policyAgeing.d0_30),
        d31_60: round2(policyAgeing.d31_60),
        d61_90: round2(policyAgeing.d61_90),
        d90plus: round2(policyAgeing.d90plus),
      },
      byBrand: [...byBrandMap.entries()]
        .map(([brand, v]) => ({ brand, receivable: round2(v.receivable), accruals: v.accruals }))
        .sort((a, b) => b.receivable - a.receivable),
      cashbackOutstanding: round2(cashbackOutstanding),
      unclaimedReceivable: round2(unclaimedReceivable),
      srPayable: round2(srPayable),
      retailerPayable: round2(retailerPayable),
      overdueClaims,
      overdueClaimAmount: round2(overdueClaimAmount),
      expectedClaimAmount: round2(expectedClaimAmount),
      nextExpectedDueDate,
    },
    claims: (() => {
      const openStatuses = ["received", "sent_to_brand", "decision_made"];
      const all = raw.deviceClaims ?? [];
      const open = all.filter((c) => openStatuses.includes(c.status) && day(c.received_on) <= date);
      return {
        open: open.length,
        overdue: open.filter(
          (c) =>
            (c.expected_return_date && day(c.expected_return_date) < date) ||
            (!c.expected_return_date && dealerDaysBetween(c.received_on, date) > 14),
        ).length,
        receivedToday: all.filter((c) => day(c.received_on) === date).length,
        closedToday: all.filter((c) => c.closed_on && day(c.closed_on) === date).length,
      };
    })(),
    whatsapp: (() => {
      const all = raw.whatsappQueue ?? [];
      const today = (st: string) =>
        all.filter((q) => q.status === st && dhakaDay(q.created_at) === date).length;
      return {
        queued: all.filter((q) => q.status === "queued").length,
        approved: all.filter((q) => q.status === "approved").length,
        manualSentToday: today("manual_sent"),
        apiSentToday: today("api_sent"),
        failed: all.filter((q) => q.status === "failed").length,
      };
    })(),
    consignment: (() => {
      // As-of the nightly date: later issues/sales/deposits do not
      // belong in an earlier day's section. (Line sold/returned
      // quantities are current state — no dated history exists.)
      const lines = (raw.consignmentLines ?? []).filter(
        (l) => l.status !== "cancelled" && day(l.issued_on) <= date,
      );
      const sales = (raw.consignmentSales ?? []).filter(
        (x) => x.status === "active" && (!x.created_at || dhakaDay(x.created_at) <= date),
      );
      const deposits = (raw.consignmentDeposits ?? []).filter(
        (x) => x.status === "active" && day(x.deposited_on) <= date,
      );
      const inHand = (l: (typeof lines)[number]) =>
        num(l.qty_issued) -
        num(l.qty_sold) -
        num(l.qty_returned) -
        num(l.qty_shortage) -
        num(l.qty_damaged);
      const sum = (f: (l: (typeof lines)[number]) => number) => lines.reduce((a, l) => a + f(l), 0);
      const depositedByMethod: Record<string, number> = {};
      for (const d of deposits) {
        depositedByMethod[d.method] = round2((depositedByMethod[d.method] ?? 0) + num(d.amount));
      }
      const soldValue = round2(sales.reduce((a, x) => a + num(x.total), 0));
      const depositedTotal = round2(deposits.reduce((a, x) => a + num(x.amount), 0));
      const received = round2(sales.reduce((a, x) => a + num(x.received_now), 0));
      const old = lines.filter((l) => inHand(l) > 0 && dealerDaysBetween(l.issued_on, date) > 7);
      return {
        issuedQty: sum((l) => num(l.qty_issued)),
        issuedValue: round2(sum((l) => num(l.qty_issued) * num(l.unit_price))),
        soldQty: sum((l) => num(l.qty_sold)),
        soldValue,
        discount: round2(sales.reduce((a, x) => a + num(x.discount), 0)),
        receivedFromRetailer: received,
        returnedQty: sum((l) => num(l.qty_returned)),
        returnedValue: round2(sum((l) => num(l.qty_returned) * num(l.unit_price))),
        depositedTotal,
        depositedByMethod,
        // Retailer due is what the retailer has not yet given the
        // SR (sold - received); deposit is SR -> house, separate.
        retailerDueRemaining: round2(Math.max(soldValue - received, 0)),
        cashWithSr: round2(Math.max(received - depositedTotal, 0)),
        inHandQty: sum(inHand),
        inHandValue: round2(sum((l) => inHand(l) * num(l.unit_price))),
        shortageQty: sum((l) => num(l.qty_shortage)),
        shortageValue: round2(sum((l) => num(l.qty_shortage) * num(l.unit_price))),
        damagedQty: sum((l) => num(l.qty_damaged)),
        damagedValue: round2(sum((l) => num(l.qty_damaged) * num(l.unit_price))),
        liabilityOpenQty: (raw.srLiabilities ?? [])
          .filter((l) => l.status === "open" || l.status === "accepted")
          .reduce((a, l) => a + num(l.qty), 0),
        liabilityOpenAmount: round2(
          (raw.srLiabilities ?? [])
            .filter((l) => l.status === "open" || l.status === "accepted")
            .reduce((a, l) => a + num(l.amount), 0),
        ),
        ageing8PlusQty: old.reduce((a, l) => a + inHand(l), 0),
        ageing8PlusValue: round2(old.reduce((a, l) => a + inHand(l) * num(l.unit_price), 0)),
      };
    })(),
    price: {
      changesToday: (raw.priceChanges ?? []).filter((p) => day(p.effective_from) === date).length,
      protectionPending: (raw.protectionClaims ?? []).filter((c) => c.status === "draft").length,
      protectionPendingAmount: round2(
        (raw.protectionClaims ?? [])
          .filter((c) => c.status === "draft")
          .reduce((s, c) => s + num(c.claim_amount), 0),
      ),
      protectionReceivable: round2(
        (raw.protectionClaims ?? [])
          .filter((c) => c.status === "approved")
          .reduce((s, c) => s + num(c.claim_amount), 0),
      ),
    },
  };
}

/** Strip policy for the safe audience. The branch report model must
 *  never carry policy figures into a render a dealer_manager or
 *  dealer-house branch manager can open. */
export function dealerSectionForVariant(
  section: DealerNightlySection,
  variant: DealerNightlyVariant,
): DealerNightlySection {
  return variant === "full" ? section : { ...section, policy: null, price: null };
}

export function isDealerSectionEmpty(section: DealerNightlySection): boolean {
  const r = section.retailer;
  const s = section.supplier;
  const sr = section.sr;
  const p = section.policy;
  return (
    r.dueTotal === 0 &&
    r.advanceTotal === 0 &&
    r.collectedToday === 0 &&
    s.payableTotal === 0 &&
    s.advanceTotal === 0 &&
    sr.accruedTotal === 0 &&
    sr.paidTotal === 0 &&
    sr.targetTotal === 0 &&
    sr.collectedMonthTotal === 0 &&
    (!p || (p.receivableTotal === 0 && p.overdueClaims === 0 && p.expectedClaimAmount === 0)) &&
    (!section.price ||
      (section.price.changesToday === 0 &&
        section.price.protectionPending === 0 &&
        section.price.protectionReceivable === 0)) &&
    section.claims.open === 0 &&
    section.claims.receivedToday === 0 &&
    section.whatsapp.queued === 0 &&
    section.whatsapp.approved === 0 &&
    section.whatsapp.failed === 0 &&
    section.consignment.issuedQty === 0 &&
    section.consignment.inHandQty === 0 &&
    section.consignment.depositedTotal === 0
  );
}

// ---------------------------------------------------------------------------
// Bangla presentation (shared by PDF / PNG / Telegram / email)
// ---------------------------------------------------------------------------

export function formatDealerTaka(n: number): string {
  const body = Math.abs(n).toLocaleString("en-IN", { maximumFractionDigits: 2 });
  return n < 0 ? `-৳${body}` : `৳${body}`;
}

export type DealerLine = { label: string; value: string; highlight?: boolean };

/** Compact summary lines (boss card, combined summary, image header). */
export function dealerSummaryLines(
  section: DealerNightlySection,
  variant: DealerNightlyVariant,
): DealerLine[] {
  if (isDealerSectionEmpty(section)) {
    return [{ label: "ডিলার হাউস", value: "কোনো বকেয়া / দেনা নেই" }];
  }
  const r = section.retailer;
  const s = section.supplier;
  const sr = section.sr;
  const lines: DealerLine[] = [
    {
      label: "রিটেইলার বকেয়া",
      value: `${formatDealerTaka(r.dueTotal)} (${r.retailersWithDue}টি দোকান)`,
      highlight: r.overdueTotal > 0,
    },
    {
      label: "রিটেইলার মেয়াদোত্তীর্ণ",
      value: formatDealerTaka(r.overdueTotal),
      highlight: r.overdueTotal > 0,
    },
    ...(r.advanceTotal > 0
      ? [{ label: "রিটেইলার অগ্রিম", value: formatDealerTaka(r.advanceTotal) }]
      : []),
    { label: "আজ রিটেইলার আদায়", value: formatDealerTaka(r.collectedToday) },
    {
      label: "সরবরাহকারী দেনা",
      value: `${formatDealerTaka(s.payableTotal)} (${s.suppliersWithPayable}জন)`,
      highlight: s.overdueTotal > 0,
    },
    {
      label: "সরবরাহকারী মেয়াদোত্তীর্ণ",
      value: formatDealerTaka(s.overdueTotal),
      highlight: s.overdueTotal > 0,
    },
    ...(s.advanceTotal > 0
      ? [{ label: "সরবরাহকারী অগ্রিম", value: formatDealerTaka(s.advanceTotal) }]
      : []),
    { label: "SR কমিশন বাকি (পাওনা)", value: formatDealerTaka(sr.payableTotal) },
    {
      label: "SR আদায় / টার্গেট (মাস)",
      value:
        sr.targetTotal > 0
          ? `${formatDealerTaka(sr.collectedMonthTotal)} / ${formatDealerTaka(sr.targetTotal)}`
          : formatDealerTaka(sr.collectedMonthTotal),
    },
  ];
  if (section.claims.open > 0 || section.claims.receivedToday > 0) {
    lines.push({
      label: "খোলা DOA/ওয়ারেন্টি ক্লেইম",
      value: `${section.claims.open}টি${section.claims.overdue > 0 ? ` (মেয়াদোত্তীর্ণ ${section.claims.overdue}টি)` : ""}`,
      highlight: section.claims.overdue > 0,
    });
  }
  const wa = section.whatsapp;
  if (wa.queued + wa.approved + wa.failed + wa.manualSentToday + wa.apiSentToday > 0) {
    lines.push({
      label: "WhatsApp কিউ",
      value:
        `অনুমোদনের অপেক্ষায় ${wa.queued}টি · অনুমোদিত (পাঠানো বাকি) ${wa.approved}টি` +
        (wa.manualSentToday + wa.apiSentToday > 0
          ? ` · আজ পাঠানো ${wa.manualSentToday + wa.apiSentToday}টি`
          : "") +
        (wa.failed > 0 ? ` · ব্যর্থ ${wa.failed}টি` : ""),
      highlight: wa.failed > 0,
    });
  }
  const cn = section.consignment;
  if (cn.issuedQty > 0 || cn.depositedTotal > 0) {
    lines.push(
      {
        label: "SR-কে দেওয়া মাল",
        value: `${cn.issuedQty}টি · ${formatDealerTaka(cn.issuedValue)}`,
      },
      {
        label: "SR বিক্রি / ফেরত",
        value: `বিক্রি ${cn.soldQty}টি ${formatDealerTaka(cn.soldValue)} · ফেরত ${cn.returnedQty}টি ${formatDealerTaka(cn.returnedValue)}`,
      },
      {
        label: "SR জমা / রিটেইলার বাকি",
        value: `জমা ${formatDealerTaka(cn.depositedTotal)} · বাকি ${formatDealerTaka(cn.retailerDueRemaining)}`,
      },
      {
        label: "SR-এর হাতে মাল / ঘাটতি",
        value: `হাতে ${cn.inHandQty}টি ${formatDealerTaka(cn.inHandValue)} · ঘাটতি ${cn.shortageQty}টি ${formatDealerTaka(cn.shortageValue)}`,
        highlight: cn.shortageQty > 0 || cn.ageing8PlusQty > 0,
      },
    );
  }
  if (variant === "full" && section.policy) {
    const p = section.policy;
    lines.push(
      { label: "ব্র্যান্ড পলিসি পাওনা", value: formatDealerTaka(p.receivableTotal) },
      {
        label: "পলিসি দাবি মেয়াদোত্তীর্ণ",
        value:
          p.overdueClaims > 0
            ? `${p.overdueClaims}টি · ${formatDealerTaka(p.overdueClaimAmount)}`
            : "নেই",
        highlight: p.overdueClaims > 0,
      },
      ...(section.price && section.price.changesToday > 0
        ? [{ label: "আজ দাম পরিবর্তন", value: `${section.price.changesToday}টি মডেল` }]
        : []),
      ...(section.price && section.price.protectionPending > 0
        ? [
            {
              label: "দাম-সুরক্ষা দাবি অনুমোদনের অপেক্ষায়",
              value: `${section.price.protectionPending}টি · ${formatDealerTaka(section.price.protectionPendingAmount)}`,
              highlight: true,
            },
          ]
        : []),
      ...(section.price && section.price.protectionReceivable > 0
        ? [
            {
              label: "দাম-সুরক্ষা দাবি (অনুমোদিত)",
              value: formatDealerTaka(section.price.protectionReceivable),
            },
          ]
        : []),
      ...(p.expectedClaimAmount > 0
        ? [
            {
              label: "আসন্ন পলিসি দাবি",
              value: `${formatDealerTaka(p.expectedClaimAmount)}${p.nextExpectedDueDate ? ` (${p.nextExpectedDueDate})` : ""}`,
            },
          ]
        : []),
    );
  }
  return lines;
}

export type DealerTable = {
  title: string;
  subtitle?: string;
  columns: { label: string; w: number; align?: "left" | "right" }[];
  rows: string[][];
  totalRow?: string[];
  emptyText: string;
};

const ageingRows = (b: AgeingBuckets): string[][] => [
  ["মেয়াদ বাকি (চলতি)", formatDealerTaka(b.current)],
  ["১–৭ দিন মেয়াদোত্তীর্ণ", formatDealerTaka(b.d1_7)],
  ["৮–১৫ দিন মেয়াদোত্তীর্ণ", formatDealerTaka(b.d8_15)],
  ["১৬–৩০ দিন মেয়াদোত্তীর্ণ", formatDealerTaka(b.d16_30)],
  ["৩০+ দিন মেয়াদোত্তীর্ণ", formatDealerTaka(b.d30plus)],
];

/** Full dealer tables for the nightly PDF + dealer image. */
export function dealerSectionTables(
  section: DealerNightlySection,
  variant: DealerNightlyVariant,
): DealerTable[] {
  const asOf = `${section.date} তারিখ পর্যন্ত হিসাব`;
  if (isDealerSectionEmpty(section)) {
    return [
      {
        title: "ডিলার হাউস",
        subtitle: asOf,
        columns: [
          { label: "খাত", w: 0.65 },
          { label: "পরিমাণ", w: 0.35, align: "right" },
        ],
        rows: [],
        emptyText: "ডিলার হাউসে কোনো বকেয়া, দেনা বা পাওনা নেই",
      },
    ];
  }
  const r = section.retailer;
  const s = section.supplier;
  const sr = section.sr;
  const moneyCols: DealerTable["columns"] = [
    { label: "খাত", w: 0.65 },
    { label: "পরিমাণ", w: 0.35, align: "right" },
  ];
  const tables: DealerTable[] = [
    {
      title: "ডিলার হাউস — রিটেইলার বকেয়া",
      subtitle: `${asOf} · ${r.retailersWithDue}টি দোকানের বকেয়া · আজ আদায় ${formatDealerTaka(r.collectedToday)}`,
      columns: moneyCols,
      rows: [
        ["মোট বকেয়া", formatDealerTaka(r.dueTotal)],
        ...(r.advanceTotal > 0 ? [["রিটেইলার অগ্রিম", formatDealerTaka(r.advanceTotal)]] : []),
        ["নিট পাওনা (হিসাবের খাতা অনুযায়ী)", formatDealerTaka(r.netReceivable)],
        ...ageingRows(r.ageing),
      ],
      totalRow: ["মেয়াদোত্তীর্ণ মোট", formatDealerTaka(r.overdueTotal)],
      emptyText: "কোনো রিটেইলার বকেয়া নেই",
    },
  ];
  if (r.topOverdueRetailers.length > 0) {
    tables.push({
      title: "সবচেয়ে বেশি মেয়াদোত্তীর্ণ রিটেইলার",
      columns: [
        { label: "দোকান", w: 0.65 },
        { label: "মেয়াদোত্তীর্ণ", w: 0.35, align: "right" },
      ],
      rows: r.topOverdueRetailers.map((x) => [x.shopName, formatDealerTaka(x.overdue)]),
      emptyText: "মেয়াদোত্তীর্ণ বকেয়া নেই",
    });
  }
  if (r.overdueBySr.length > 0 || r.overdueByBrand.length > 0) {
    tables.push({
      title: "মেয়াদোত্তীর্ণ বকেয়া — SR ও ব্র্যান্ড অনুযায়ী",
      columns: [
        { label: "SR / ব্র্যান্ড", w: 0.65 },
        { label: "মেয়াদোত্তীর্ণ", w: 0.35, align: "right" },
      ],
      rows: [
        ...r.overdueBySr.map((x) => [`SR: ${x.srName}`, formatDealerTaka(x.overdue)]),
        ...r.overdueByBrand.map((x) => [`ব্র্যান্ড: ${x.brand}`, formatDealerTaka(x.overdue)]),
      ],
      emptyText: "মেয়াদোত্তীর্ণ বকেয়া নেই",
    });
  }
  tables.push({
    title: "ডিলার হাউস — সরবরাহকারী দেনা",
    subtitle: `${asOf} · ${s.suppliersWithPayable}জন সরবরাহকারীর দেনা`,
    columns: moneyCols,
    rows: [
      ["মোট দেনা", formatDealerTaka(s.payableTotal)],
      ...(s.advanceTotal > 0 ? [["সরবরাহকারী অগ্রিম", formatDealerTaka(s.advanceTotal)]] : []),
      ...ageingRows(s.ageing),
      ...s.topPayable.map((x) => [
        `দেনা: ${x.name}${x.overdue > 0 ? ` (মেয়াদোত্তীর্ণ ${formatDealerTaka(x.overdue)})` : ""}`,
        formatDealerTaka(x.payable),
      ]),
    ],
    totalRow: ["মেয়াদোত্তীর্ণ মোট", formatDealerTaka(s.overdueTotal)],
    emptyText: "কোনো সরবরাহকারী দেনা নেই",
  });
  tables.push({
    title: "ডিলার হাউস — SR কমিশন ও টার্গেট",
    subtitle: `${asOf} · কমিশন জমা ${formatDealerTaka(sr.accruedTotal)} · পরিশোধ ${formatDealerTaka(sr.paidTotal)}`,
    columns: [
      { label: "SR", w: 0.28 },
      { label: "কমিশন বাকি", w: 0.18, align: "right" },
      { label: "আদায় (মাস)", w: 0.2, align: "right" },
      { label: "টার্গেট", w: 0.18, align: "right" },
      { label: "অর্জন", w: 0.16, align: "right" },
    ],
    rows: sr.rows.map((x) => [
      x.srName,
      formatDealerTaka(x.payable),
      formatDealerTaka(x.collectedMonth),
      x.target > 0 ? formatDealerTaka(x.target) : "—",
      x.targetPct === null ? "—" : `${x.targetPct}%`,
    ]),
    totalRow: [
      "মোট",
      formatDealerTaka(sr.payableTotal),
      formatDealerTaka(sr.collectedMonthTotal),
      sr.targetTotal > 0 ? formatDealerTaka(sr.targetTotal) : "—",
      sr.targetTotal > 0
        ? `${Math.round((sr.collectedMonthTotal * 1000) / sr.targetTotal) / 10}%`
        : "—",
    ],
    emptyText: "কোনো SR কমিশন বা টার্গেট নেই",
  });
  if (section.claims.open > 0 || section.claims.receivedToday > 0) {
    tables.push({
      title: "ডিলার হাউস — DOA/ওয়ারেন্টি ক্লেইম",
      subtitle: asOf,
      columns: moneyCols,
      rows: [
        ["খোলা ক্লেইম", `${section.claims.open}টি`],
        ["মেয়াদোত্তীর্ণ ক্লেইম", `${section.claims.overdue}টি`],
        ["আজ পাওয়া ক্লেইম", `${section.claims.receivedToday}টি`],
        ["আজ শেষ ক্লেইম", `${section.claims.closedToday}টি`],
      ],
      emptyText: "কোনো খোলা ক্লেইম নেই",
    });
  }
  const wa = section.whatsapp;
  if (wa.queued + wa.approved + wa.failed + wa.manualSentToday + wa.apiSentToday > 0) {
    tables.push({
      title: "ডিলার হাউস — WhatsApp কিউ",
      subtitle: asOf,
      columns: moneyCols,
      rows: [
        ["অনুমোদনের অপেক্ষায়", `${wa.queued}টি`],
        ["অনুমোদিত (পাঠানো বাকি)", `${wa.approved}টি`],
        ["আজ ম্যানুয়ালি পাঠানো", `${wa.manualSentToday}টি`],
        ["আজ API দিয়ে পাঠানো", `${wa.apiSentToday}টি`],
        ["ব্যর্থ", `${wa.failed}টি`],
      ],
      emptyText: "WhatsApp কিউ খালি",
    });
  }
  if (variant === "full" && section.policy) {
    const p = section.policy;
    tables.push({
      title: "ডিলার হাউস — ব্র্যান্ড পলিসি পাওনা",
      subtitle: asOf,
      columns: moneyCols,
      rows: [
        ["মোট পলিসি পাওনা", formatDealerTaka(p.receivableTotal)],
        ["০–৩০ দিনের পাওনা", formatDealerTaka(p.ageing.d0_30)],
        ["৩১–৬০ দিনের পাওনা", formatDealerTaka(p.ageing.d31_60)],
        ["৬১–৯০ দিনের পাওনা", formatDealerTaka(p.ageing.d61_90)],
        ["৯০+ দিনের পাওনা", formatDealerTaka(p.ageing.d90plus)],
        ...p.byBrand.map((x) => [
          `ব্র্যান্ড: ${x.brand} (${x.accruals}টি)`,
          formatDealerTaka(x.receivable),
        ]),
        ...(p.cashbackOutstanding > 0
          ? [["এর মধ্যে ক্যাশব্যাক পাওনা", formatDealerTaka(p.cashbackOutstanding)]]
          : []),
        ...(p.unclaimedReceivable > 0
          ? [["দাবি করা হয়নি এমন পাওনা", formatDealerTaka(p.unclaimedReceivable)]]
          : []),
        ...(p.srPayable > 0 ? [["SR-কে পলিসি বাবদ দেনা", formatDealerTaka(p.srPayable)]] : []),
        ...(p.retailerPayable > 0
          ? [["রিটেইলারকে পলিসি বাবদ দেনা", formatDealerTaka(p.retailerPayable)]]
          : []),
        [
          "মেয়াদোত্তীর্ণ দাবি",
          p.overdueClaims > 0
            ? `${p.overdueClaims}টি · ${formatDealerTaka(p.overdueClaimAmount)}`
            : "নেই",
        ],
        ...(p.expectedClaimAmount > 0
          ? [
              [
                `আসন্ন দাবি${p.nextExpectedDueDate ? ` (পরের তারিখ ${p.nextExpectedDueDate})` : ""}`,
                formatDealerTaka(p.expectedClaimAmount),
              ],
            ]
          : []),
      ],
      totalRow: ["মোট পাওনা", formatDealerTaka(p.receivableTotal)],
      emptyText: "কোনো পলিসি পাওনা নেই",
    });
  }
  return tables;
}

/** Plain-text dealer block (Telegram caption / email fallback). */
export function dealerSectionText(
  section: DealerNightlySection,
  variant: DealerNightlyVariant,
): string {
  const lines = [`ডিলার হাউস (${section.date} পর্যন্ত):`];
  for (const line of dealerSummaryLines(section, variant))
    lines.push(`${line.label}: ${line.value}`);
  return lines.join("\n");
}
