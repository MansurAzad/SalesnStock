/**
 * Internal transfer financial ledger (0112) — house <-> shop
 * receivable/payable on stock transfers, valued at cost.
 *
 * Money writes go through the SECURITY DEFINER RPCs in migration
 * 0112; this module holds types, role scope, ageing / FIFO / statement
 * math (mirroring the SQL) and fetchers. Valuation choice: there is
 * no dealer_price in this schema — phones use the IMEI
 * purchase_price (catalogue purchase_price as fallback), accessories
 * use avg_cost at transfer time. The snapshot lives on
 * internal_transfer_lines; later price edits never rewrite it.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { fetchAllPages } from "@/lib/paginated-query";

const db = supabase as unknown as SupabaseClient;

export const INTERNAL_MANAGE_ROLES = [
  "super_admin",
  "dealer_admin",
  "dealer_manager",
  "accountant",
] as const;
export const INTERNAL_ADMIN_ROLES = ["super_admin", "dealer_admin"] as const;

export function canManageInternalTransfers(roles: readonly string[]): boolean {
  return roles.some((r) => (INTERNAL_MANAGE_ROLES as readonly string[]).includes(r));
}
export function canAdminInternalTransfers(roles: readonly string[]): boolean {
  return roles.some((r) => (INTERNAL_ADMIN_ROLES as readonly string[]).includes(r));
}
export function canViewInternalLedger(
  me: { roles: readonly string[]; branch_id: string | null } | null | undefined,
): boolean {
  if (!me) return false;
  return (
    canManageInternalTransfers(me.roles) ||
    me.roles.some((r) => ["owner", "auditor"].includes(r)) ||
    (me.roles.includes("branch_manager") && !!me.branch_id)
  );
}
/** A branch manager may pay only their own shop's payable. */
export function canSettleInternalPair(
  me: { roles: readonly string[]; branch_id: string | null } | null | undefined,
  debtorBranchId: string,
): boolean {
  if (!me) return false;
  if (canManageInternalTransfers(me.roles)) return true;
  return me.roles.includes("branch_manager") && me.branch_id === debtorBranchId;
}
/** The receiving branch (or a manager) confirms a cheque. */
export function canConfirmInternalCheque(
  me: { roles: readonly string[]; branch_id: string | null } | null | undefined,
  creditorBranchId: string,
): boolean {
  if (!me) return false;
  if (canManageInternalTransfers(me.roles)) return true;
  return me.roles.includes("branch_manager") && me.branch_id === creditorBranchId;
}

export type InternalObligation = {
  id: string;
  voucher_no: string;
  kind: "transfer" | "accessory" | "opening" | "adjustment";
  status: "in_transit" | "open" | "cancelled" | "reversed" | "void";
  creditor_branch_id: string;
  debtor_branch_id: string;
  stock_transfer_id: string | null;
  accessory_transfer_group: string | null;
  amount: number;
  dispatch_date: string;
  entry_date: string | null;
  due_date: string | null;
  note: string | null;
  reversed_on: string | null;
  reverse_reason: string | null;
  created_at: string;
};

export type InternalSettlement = {
  id: string;
  voucher_no: string;
  creditor_branch_id: string;
  debtor_branch_id: string;
  amount: number;
  method: string;
  status: "cleared" | "pending" | "bounced" | "void";
  settled_on: string;
  cleared_on: string | null;
  cheque_no: string | null;
  cheque_date: string | null;
  reference: string | null;
  note: string | null;
  voided_on: string | null;
  void_reason: string | null;
  created_at: string;
};

export type InternalAllocation = {
  id: string;
  settlement_id: string;
  obligation_id: string;
  amount: number;
};

export type InternalLedgerData = {
  obligations: InternalObligation[];
  settlements: InternalSettlement[];
  allocations: InternalAllocation[];
};

const num = (v: number | string | null | undefined) => Number(v ?? 0) || 0;
export const round2 = (v: number) => Math.round(v * 100) / 100;

export function obligationPaid(
  obligationId: string,
  data: Pick<InternalLedgerData, "settlements" | "allocations">,
): number {
  const byId = new Map(data.settlements.map((s) => [s.id, s]));
  return round2(
    data.allocations
      .filter((a) => a.obligation_id === obligationId)
      .filter((a) => byId.get(a.settlement_id)?.status === "cleared")
      .reduce((sum, a) => sum + num(a.amount), 0),
  );
}

export function obligationPendingCheque(
  obligationId: string,
  data: Pick<InternalLedgerData, "settlements" | "allocations">,
): number {
  const byId = new Map(data.settlements.map((s) => [s.id, s]));
  return round2(
    data.allocations
      .filter((a) => a.obligation_id === obligationId)
      .filter((a) => byId.get(a.settlement_id)?.status === "pending")
      .reduce((sum, a) => sum + num(a.amount), 0),
  );
}

/** Still owed after cleared money (pending cheque shown separately). */
export function obligationOutstanding(
  obligation: InternalObligation,
  data: Pick<InternalLedgerData, "settlements" | "allocations">,
): number {
  if (obligation.status !== "open") return 0;
  return round2(num(obligation.amount) - obligationPaid(obligation.id, data));
}

/** Collectable now: outstanding minus pending-cheque reservations. */
export function obligationCollectable(
  obligation: InternalObligation,
  data: Pick<InternalLedgerData, "settlements" | "allocations">,
): number {
  return round2(
    Math.max(
      0,
      obligationOutstanding(obligation, data) - obligationPendingCheque(obligation.id, data),
    ),
  );
}

export type AgeingBuckets = {
  bucket_0_30: number;
  bucket_31_60: number;
  bucket_61_90: number;
  bucket_90_plus: number;
  total: number;
};

export function ageingBuckets(
  obligations: InternalObligation[],
  data: Pick<InternalLedgerData, "settlements" | "allocations">,
  today: string,
): AgeingBuckets {
  const buckets: AgeingBuckets = {
    bucket_0_30: 0,
    bucket_31_60: 0,
    bucket_61_90: 0,
    bucket_90_plus: 0,
    total: 0,
  };
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  for (const o of obligations) {
    if (o.status !== "open" || !o.entry_date) continue;
    const collectable = obligationCollectable(o, data);
    if (collectable <= 0) continue;
    const ageDays = Math.floor((todayMs - Date.parse(`${o.entry_date}T00:00:00Z`)) / 86_400_000);
    if (ageDays <= 30) buckets.bucket_0_30 += collectable;
    else if (ageDays <= 60) buckets.bucket_31_60 += collectable;
    else if (ageDays <= 90) buckets.bucket_61_90 += collectable;
    else buckets.bucket_90_plus += collectable;
    buckets.total += collectable;
  }
  for (const k of Object.keys(buckets) as (keyof AgeingBuckets)[]) {
    buckets[k] = round2(buckets[k]);
  }
  return buckets;
}

export type PairBalance = {
  creditor_branch_id: string;
  debtor_branch_id: string;
  outstanding: number;
  pending_cheque: number;
  in_transit_value: number;
  advance: number;
  open_count: number;
  oldest_entry: string | null;
  ageing: AgeingBuckets;
};

export function pairBalances(data: InternalLedgerData, today: string): PairBalance[] {
  const keys = new Map<string, { creditor: string; debtor: string }>();
  for (const o of data.obligations) {
    keys.set(`${o.creditor_branch_id}|${o.debtor_branch_id}`, {
      creditor: o.creditor_branch_id,
      debtor: o.debtor_branch_id,
    });
  }
  for (const s of data.settlements) {
    keys.set(`${s.creditor_branch_id}|${s.debtor_branch_id}`, {
      creditor: s.creditor_branch_id,
      debtor: s.debtor_branch_id,
    });
  }
  const allocatedBySettlement = new Map<string, number>();
  for (const a of data.allocations) {
    allocatedBySettlement.set(
      a.settlement_id,
      (allocatedBySettlement.get(a.settlement_id) ?? 0) + num(a.amount),
    );
  }
  const pairs: PairBalance[] = [];
  for (const { creditor, debtor } of keys.values()) {
    const obligations = data.obligations.filter(
      (o) => o.creditor_branch_id === creditor && o.debtor_branch_id === debtor,
    );
    const open = obligations.filter((o) => o.status === "open");
    const advance = data.settlements
      .filter(
        (s) =>
          s.creditor_branch_id === creditor &&
          s.debtor_branch_id === debtor &&
          s.status === "cleared",
      )
      .reduce(
        (sum, s) => sum + Math.max(0, num(s.amount) - (allocatedBySettlement.get(s.id) ?? 0)),
        0,
      );
    const collectable = open.filter((o) => obligationCollectable(o, data) > 0);
    pairs.push({
      creditor_branch_id: creditor,
      debtor_branch_id: debtor,
      outstanding: round2(open.reduce((sum, o) => sum + obligationOutstanding(o, data), 0)),
      pending_cheque: round2(open.reduce((sum, o) => sum + obligationPendingCheque(o.id, data), 0)),
      in_transit_value: round2(
        obligations
          .filter((o) => o.status === "in_transit")
          .reduce((sum, o) => sum + num(o.amount), 0),
      ),
      advance: round2(advance),
      open_count: collectable.length,
      oldest_entry:
        collectable
          .map((o) => o.entry_date)
          .filter((d): d is string => !!d)
          .sort()[0] ?? null,
      ageing: ageingBuckets(open, data, today),
    });
  }
  return pairs.sort((a, b) => b.outstanding - a.outstanding);
}

/**
 * FIFO preview mirroring internal_transfer_allocate: oldest open
 * obligation first, pending-cheque reservations are not collectable,
 * any remainder is an advance.
 */
export function fifoPreview(
  obligations: InternalObligation[],
  data: Pick<InternalLedgerData, "settlements" | "allocations">,
  amount: number,
): {
  allocations: { obligation_id: string; voucher_no: string; amount: number }[];
  advance: number;
} {
  let free = round2(amount);
  const allocations: { obligation_id: string; voucher_no: string; amount: number }[] = [];
  const open = obligations
    .filter((o) => o.status === "open")
    .sort(
      (a, b) =>
        (a.entry_date ?? "").localeCompare(b.entry_date ?? "") ||
        a.created_at.localeCompare(b.created_at) ||
        a.id.localeCompare(b.id),
    );
  for (const o of open) {
    if (free <= 0) break;
    const take = round2(Math.min(free, obligationCollectable(o, data)));
    if (take > 0) {
      allocations.push({ obligation_id: o.id, voucher_no: o.voucher_no, amount: take });
      free = round2(free - take);
    }
  }
  return { allocations, advance: free };
}

export type StatementRow = {
  date: string;
  voucher_no: string;
  description: string;
  /** Money this shop must pay / paid out side. */
  debit: number;
  /** Money this shop is owed / received side. */
  credit: number;
  /** Running net payable (credit-positive) for this shop. */
  balance: number;
  status: string;
};

/**
 * Per-shop statement. From the shop's point of view: an obligation
 * where the shop is debtor is a credit (payable up), where it is
 * creditor a debit (receivable up); a settlement it pays is a debit
 * (payable down), one it receives is a credit. In-transit and
 * cancelled/reversed/void obligations and bounced/void/pending
 * settlements are listed for audit but do not move the balance
 * (pending cheques move it only when cleared).
 */
export function buildShopStatement(
  branchId: string,
  data: InternalLedgerData,
  branchName: (id: string) => string,
): StatementRow[] {
  type Draft = Omit<StatementRow, "balance"> & { sortKey: string };
  const drafts: Draft[] = [];
  for (const o of data.obligations) {
    if (o.creditor_branch_id !== branchId && o.debtor_branch_id !== branchId) continue;
    const isDebtor = o.debtor_branch_id === branchId;
    const other = branchName(isDebtor ? o.creditor_branch_id : o.debtor_branch_id);
    const moves = o.status === "open";
    drafts.push({
      date: o.entry_date ?? o.dispatch_date,
      voucher_no: o.voucher_no,
      description:
        o.kind === "opening"
          ? `Opening internal balance ${isDebtor ? "payable to" : "receivable from"} ${other}`
          : o.kind === "accessory"
            ? `Accessory transfer ${isDebtor ? "from" : "to"} ${other}`
            : o.kind === "adjustment"
              ? `Adjustment ${isDebtor ? "payable to" : "receivable from"} ${other}`
              : `Stock transfer ${isDebtor ? "from" : "to"} ${other}`,
      debit: moves && !isDebtor ? num(o.amount) : 0,
      credit: moves && isDebtor ? num(o.amount) : 0,
      status: o.status,
      sortKey: `${o.entry_date ?? o.dispatch_date}|${o.created_at}|${o.id}`,
    });
    if ((o.status === "reversed" || o.status === "void") && o.reversed_on) {
      // The obligation did move the balance while it was open; show
      // the reversal on its own date so the running balance unwinds.
      drafts[drafts.length - 1]!.debit = !isDebtor ? num(o.amount) : 0;
      drafts[drafts.length - 1]!.credit = isDebtor ? num(o.amount) : 0;
      drafts.push({
        date: o.reversed_on,
        voucher_no: o.voucher_no,
        description: `Reversal (${o.reverse_reason ?? "reversed"})`,
        debit: isDebtor ? num(o.amount) : 0,
        credit: !isDebtor ? num(o.amount) : 0,
        status: o.status,
        sortKey: `${o.reversed_on}|${o.created_at}|${o.id}|r`,
      });
    }
  }
  for (const s of data.settlements) {
    if (s.creditor_branch_id !== branchId && s.debtor_branch_id !== branchId) continue;
    const isPayer = s.debtor_branch_id === branchId;
    const other = branchName(isPayer ? s.creditor_branch_id : s.debtor_branch_id);
    const moves = s.status === "cleared" || s.status === "void";
    const date = s.cleared_on ?? s.settled_on;
    drafts.push({
      date,
      voucher_no: s.voucher_no,
      description: `Settlement ${isPayer ? "paid to" : "received from"} ${other} (${s.method}${
        s.cheque_no ? ` ${s.cheque_no}` : ""
      })`,
      debit: moves && isPayer ? num(s.amount) : 0,
      credit: moves && !isPayer ? num(s.amount) : 0,
      status: s.status,
      sortKey: `${date}|${s.created_at}|${s.id}`,
    });
    if (s.status === "void" && s.voided_on) {
      drafts.push({
        date: s.voided_on,
        voucher_no: s.voucher_no,
        description: `Settlement void (${s.void_reason ?? "void"})`,
        debit: !isPayer ? num(s.amount) : 0,
        credit: isPayer ? num(s.amount) : 0,
        status: "void",
        sortKey: `${s.voided_on}|${s.created_at}|${s.id}|v`,
      });
    }
  }
  drafts.sort((a, b) => a.sortKey.localeCompare(b.sortKey));
  let balance = 0;
  return drafts.map(({ sortKey: _sortKey, ...row }) => {
    balance = round2(balance + row.credit - row.debit);
    return { ...row, balance };
  });
}

export type InternalVoucher = {
  obligation: InternalObligation;
  creditor_name: string | null;
  debtor_name: string | null;
  transfer_no: string | null;
  paid: number;
  pending_cheque: number;
  outstanding: number;
  lines: {
    id: string;
    imei: string | null;
    imei2: string | null;
    product_label: string | null;
    qty: number;
    unit_cost: number | null;
    line_amount: number | null;
    exception_status: string;
    included_in_amount: boolean;
    resolution: string | null;
  }[];
  settlements: {
    settlement_id: string;
    voucher_no: string;
    amount: number;
    method: string;
    status: string;
    settled_on: string;
    cleared_on: string | null;
    cheque_no: string | null;
  }[];
};

export async function fetchInternalLedger(): Promise<InternalLedgerData> {
  const [obligations, settlements, allocations] = await Promise.all([
    fetchAllPages(
      db.from("internal_transfer_obligations").select("*").order("created_at", { ascending: true }),
      1000,
      { tiebreaker: "id" },
    ),
    fetchAllPages(
      db.from("internal_transfer_settlements").select("*").order("created_at", { ascending: true }),
      1000,
      { tiebreaker: "id" },
    ),
    fetchAllPages(
      db.from("internal_transfer_allocations").select("*").order("created_at", { ascending: true }),
      1000,
      { tiebreaker: "id" },
    ),
  ]);
  return {
    obligations: (obligations ?? []) as InternalObligation[],
    settlements: (settlements ?? []) as InternalSettlement[],
    allocations: (allocations ?? []) as InternalAllocation[],
  };
}

async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw error;
  return data as T;
}

export const recordInternalSettlement = (args: {
  creditor: string;
  debtor: string;
  amount: number;
  method: string;
  date: string;
  reference?: string;
  chequeNo?: string;
  chequeDate?: string;
  note?: string;
}) =>
  rpc<{ settlement_id: string; status: string; allocated: number; advance: number }>(
    "record_internal_settlement",
    {
      _creditor: args.creditor,
      _debtor: args.debtor,
      _amount: args.amount,
      _method: args.method,
      _date: args.date || null,
      _reference: args.reference?.trim() || null,
      _cheque_no: args.chequeNo?.trim() || null,
      _cheque_date: args.chequeDate || null,
      _note: args.note?.trim() || null,
    },
  );

export const setInternalChequeStatus = (
  settlement: string,
  status: "cleared" | "bounced",
  reason?: string,
) =>
  rpc<void>("set_internal_cheque_status", {
    _settlement: settlement,
    _status: status,
    _date: null,
    _reason: reason?.trim() || null,
  });

export const voidInternalSettlement = (settlement: string, reason: string) =>
  rpc<void>("void_internal_settlement", { _settlement: settlement, _reason: reason });

export const recordInternalOpeningBalance = (args: {
  creditor: string;
  debtor: string;
  amount: number;
  date: string;
  note: string;
}) =>
  rpc<string>("record_internal_opening_balance", {
    _creditor: args.creditor,
    _debtor: args.debtor,
    _amount: args.amount,
    _date: args.date || null,
    _note: args.note,
  });

export const voidInternalObligation = (obligation: string, reason: string) =>
  rpc<{ obligation_id: string; refund_obligation_id: string | null }>("void_internal_obligation", {
    _obligation: obligation,
    _reason: reason,
  });

export type BackfillPreviewRow = {
  source_id: string;
  source_type: "stock_transfer" | "accessory_group";
  reference: string;
  creditor_branch_id: string;
  debtor_branch_id: string;
  on_date: string;
  qty: number;
  amount: number;
};

export const internalBackfillPreview = () =>
  rpc<{ rows: BackfillPreviewRow[]; total_amount: number; count: number }>(
    "internal_transfer_backfill_preview",
    { _from: null, _to: null },
  );

export const internalBackfillApply = (sourceIds: string[], reason: string) =>
  rpc<{ created: number; total: number }>("internal_transfer_backfill_apply", {
    _source_ids: sourceIds,
    _reason: reason,
  });

export const fetchInternalVoucher = (obligation: string) =>
  rpc<InternalVoucher>("internal_transfer_voucher", { _obligation: obligation });

export const resolveTransferException = (
  line: string,
  resolution: "charged" | "returned_to_source" | "written_off" | "found",
  reason: string,
) =>
  rpc<{ line_id: string; resolution: string; adjustment_obligation_id: string | null }>(
    "resolve_transfer_exception",
    { _line: line, _resolution: resolution, _reason: reason },
  );

export const reverseReceivedTransfer = (transfer: string, reason: string) =>
  rpc<{ transfer_id: string; obligation_id: string | null; refund_obligation_id: string | null }>(
    "reverse_received_transfer",
    { _transfer: transfer, _reason: reason },
  );

export const receiveTransferWithExceptions = (
  transfer: string,
  damagedItemIds: string[],
  lostItemIds: string[],
  note: string,
) =>
  rpc<void>("receive_transfer_with_exceptions", {
    _transfer: transfer,
    _damaged_item_ids: damagedItemIds,
    _lost_item_ids: lostItemIds,
    _note: note.trim() || null,
  });
