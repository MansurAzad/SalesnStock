/**
 * 0113 dealer-house accounting fixes — pure client helpers.
 *
 * Supplier payment method and accessory sale method share one method
 * list; Daily Cash counts only "cash" as drawer money, every other
 * method lands in its own day-book / accounting bucket. The SR
 * income statement shapes below mirror sr_income_statement() jsonb.
 */

export const PAYMENT_METHODS = [
  "cash",
  "bkash",
  "nagad",
  "bank",
  "card",
  "rocket",
  "online",
  "cheque",
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const PAYMENT_METHOD_LABELS: Record<string, string> = {
  cash: "Cash",
  bkash: "bKash",
  nagad: "Nagad",
  bank: "Bank",
  card: "Card",
  rocket: "Rocket",
  online: "Online",
  cheque: "Cheque",
};

export function isPaymentMethod(v: string): v is PaymentMethod {
  return (PAYMENT_METHODS as readonly string[]).includes(v);
}

/** Only physical cash touches the drawer / Daily Cash closing. */
export function countsAsDrawerCash(method: string): boolean {
  return method === "cash";
}

export type AccessorySaleOfflineInput = {
  productId: string;
  branchId: string;
  qty: number;
  movedOn: string | null;
  note: string | null;
  method: string;
  reference: string | null;
  chequeNo: string | null;
  chequeDate: string | null;
};

/**
 * Offline payload for an accessory sale. Method + reference ride the
 * queue so a bKash sale made without internet still books to bKash
 * (never cash) when it syncs — apply_offline_op 'accessory_sale'.
 */
export function buildAccessorySaleOfflinePayload(
  input: AccessorySaleOfflineInput,
): Record<string, unknown> {
  return {
    product: input.productId,
    branch: input.branchId,
    qty: input.qty,
    moved_on: input.movedOn,
    note: input.note,
    method: isPaymentMethod(input.method) ? input.method : "cash",
    reference: input.reference,
    cheque_no: input.method === "cheque" ? input.chequeNo : null,
    cheque_date: input.method === "cheque" ? input.chequeDate : null,
  };
}

// ------------------------------------------------------------------ SR

export type SrStatementLine = {
  date: string;
  kind: string;
  label: string;
  amount: number;
  paid: number;
  payable: number;
  brand_received?: number;
  status: string;
};

export type SrIncomeStatement = {
  sr: { id: string; name: string };
  from: string;
  to: string;
  commission: { accrued: number; paid: number; payable: number; count: number };
  policy_direct: {
    accrued: number;
    paid_by_brand: number;
    payable_by_brand: number;
    count: number;
  };
  policy_via: {
    accrued: number;
    claim_submitted: number;
    brand_received: number;
    paid: number;
    payable: number;
    count: number;
  };
  payouts: {
    commission_paid: number;
    policy_paid: number;
    policy_direct_paid: number;
  };
  payable_as_of: { commission: number; policy_via: number; total: number };
  ageing: { d0_30: number; d31_60: number; d61_90: number; d90_plus: number };
  totals: { earned: number; paid_in_period: number; payable_as_of: number };
  lines: SrStatementLine[];
};

/** Roles that may read any SR statement (branch manager: never). */
export const SR_STATEMENT_READER_ROLES = [
  "super_admin",
  "dealer_admin",
  "dealer_manager",
  "accountant",
] as const;

export function canReadSrStatement(
  roles: readonly string[],
  viewerId: string | null,
  srId: string,
): boolean {
  if (viewerId && viewerId === srId) return true;
  return roles.some((r) => (SR_STATEMENT_READER_ROLES as readonly string[]).includes(r));
}

const num = (v: unknown): number => {
  const x = Number(v ?? 0);
  return Number.isFinite(x) ? x : 0;
};

/** Normalize the RPC jsonb (numeric strings, missing keys) safely. */
export function normalizeSrStatement(raw: unknown): SrIncomeStatement {
  const r = (raw ?? {}) as Partial<SrIncomeStatement> & Record<string, unknown>;
  const lines = Array.isArray((raw as { lines?: unknown })?.lines)
    ? ((raw as { lines: Record<string, unknown>[] }).lines ?? [])
    : [];
  return {
    sr: {
      id: String(r.sr?.id ?? ""),
      name: String(r.sr?.name ?? "SR"),
    },
    from: String((raw as { from?: unknown })?.from ?? ""),
    to: String((raw as { to?: unknown })?.to ?? ""),
    commission: {
      accrued: num(r.commission?.accrued),
      paid: num(r.commission?.paid),
      payable: num(r.commission?.payable),
      count: num(r.commission?.count),
    },
    policy_direct: {
      accrued: num(r.policy_direct?.accrued),
      paid_by_brand: num(r.policy_direct?.paid_by_brand),
      payable_by_brand: num(r.policy_direct?.payable_by_brand),
      count: num(r.policy_direct?.count),
    },
    policy_via: {
      accrued: num(r.policy_via?.accrued),
      claim_submitted: num(r.policy_via?.claim_submitted),
      brand_received: num(r.policy_via?.brand_received),
      paid: num(r.policy_via?.paid),
      payable: num(r.policy_via?.payable),
      count: num(r.policy_via?.count),
    },
    payouts: {
      commission_paid: num(r.payouts?.commission_paid),
      policy_paid: num(r.payouts?.policy_paid),
      policy_direct_paid: num(r.payouts?.policy_direct_paid),
    },
    payable_as_of: {
      commission: num(r.payable_as_of?.commission),
      policy_via: num(r.payable_as_of?.policy_via),
      total: num(r.payable_as_of?.total),
    },
    ageing: {
      d0_30: num(r.ageing?.d0_30),
      d31_60: num(r.ageing?.d31_60),
      d61_90: num(r.ageing?.d61_90),
      d90_plus: num(r.ageing?.d90_plus),
    },
    totals: {
      earned: num(r.totals?.earned),
      paid_in_period: num(r.totals?.paid_in_period),
      payable_as_of: num(r.totals?.payable_as_of),
    },
    lines: lines.map((rawLine) => {
      const l = rawLine as Partial<SrStatementLine>;
      return {
        date: String(l.date ?? ""),
        kind: String(l.kind ?? ""),
        label: String(l.label ?? ""),
        amount: num(l.amount),
        paid: num(l.paid),
        payable: num(l.payable),
        brand_received: num(l.brand_received),
        status: String(l.status ?? ""),
      };
    }),
  };
}

/**
 * Reconciliation check: earned = commission + direct + via (each
 * taka once), payable as-of = commission payable + via payable
 * (direct-brand money is the brand's payable, never the dealer's),
 * ageing buckets sum to payable as-of.
 */
export function srStatementReconciles(s: SrIncomeStatement): boolean {
  const close = (a: number, b: number) => Math.abs(a - b) < 0.005;
  return (
    close(s.totals.earned, s.commission.accrued + s.policy_direct.accrued + s.policy_via.accrued) &&
    close(s.payable_as_of.total, s.payable_as_of.commission + s.payable_as_of.policy_via) &&
    close(
      s.ageing.d0_30 + s.ageing.d31_60 + s.ageing.d61_90 + s.ageing.d90_plus,
      s.payable_as_of.total,
    ) &&
    close(
      s.totals.paid_in_period,
      s.payouts.commission_paid + s.payouts.policy_paid + s.payouts.policy_direct_paid,
    )
  );
}

export function srStatementWhatsAppText(s: SrIncomeStatement, fmt: (n: number) => string): string {
  return [
    `SR income statement — ${s.sr.name}`,
    `${s.from} to ${s.to}`,
    `Collection commission earned: ${fmt(s.commission.accrued)}`,
    `Policy incentive (via dealer house) earned: ${fmt(s.policy_via.accrued)}`,
    `Policy incentive (direct from brand) earned: ${fmt(s.policy_direct.accrued)}`,
    `Total earned: ${fmt(s.totals.earned)}`,
    `Paid in this period: ${fmt(s.totals.paid_in_period)}`,
    `Payable now (dealer house): ${fmt(s.payable_as_of.total)}`,
    `Payable by brand direct: ${fmt(s.policy_direct.payable_by_brand)}`,
  ].join("\n");
}

export function srStatementExcelRows(s: SrIncomeStatement): (string | number)[][] {
  const rows: (string | number)[][] = [
    ["SR income statement", s.sr.name, `${s.from} to ${s.to}`],
    [],
    ["Section", "Earned", "Paid", "Payable"],
    [
      "Retailer collection commission",
      s.commission.accrued,
      s.commission.paid,
      s.commission.payable,
    ],
    [
      "Policy incentive via dealer house",
      s.policy_via.accrued,
      s.policy_via.paid,
      s.policy_via.payable,
    ],
    [
      "Policy incentive direct from brand",
      s.policy_direct.accrued,
      s.policy_direct.paid_by_brand,
      s.policy_direct.payable_by_brand,
    ],
    ["Total earned", s.totals.earned, s.totals.paid_in_period, ""],
    ["Payable as of (dealer house)", "", "", s.payable_as_of.total],
    [],
    ["Payable ageing", "0-30 days", "31-60 days", "61-90 days", "90+ days"],
    ["", s.ageing.d0_30, s.ageing.d31_60, s.ageing.d61_90, s.ageing.d90_plus],
    [],
    ["Date", "Kind", "Details", "Amount", "Paid", "Payable", "Status"],
  ];
  for (const l of s.lines) {
    rows.push([l.date, l.kind, l.label, l.amount, l.paid, l.payable, l.status]);
  }
  return rows;
}
