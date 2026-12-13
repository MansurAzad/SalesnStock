import { supabase } from "@/integrations/supabase/client";
import { isDealerHouseManager } from "@/lib/erp";
import { fetchItemCosts } from "@/lib/cost";

/**
 * IMEI detail tracking — data assembly for src/routes/_authenticated/imei.$imei.tsx.
 *
 * The page NEVER reads through the persisted TanStack Query cache (see
 * audit H-1: the IndexedDB-persisted cache in __root.tsx keeps rows for
 * 7 days, so a deleted sale/customer can reappear on screen). All IMEI data
 * below is fetched with a direct Supabase call in fetchImeiDetail(), and the
 * page holds it in plain useState — no useQuery, no cache key, so a deleted
 * IMEI always renders "not found" instead of a stale row.
 */

export type ImeiStatus = "in_stock" | "in_transit" | "sold" | "returned" | "damaged";

export const IMEI_STATUS_LABELS: Record<string, string> = {
  in_stock: "In stock",
  in_transit: "In transit",
  sold: "Sold",
  returned: "Returned",
  damaged: "Damaged",
};

export interface ImeiProduct {
  brand: string;
  model: string;
  variant: string | null;
  sale_price: number;
  warranty_months: number;
}

export interface ImeiItem {
  id: string;
  imei: string;
  imei2: string | null;
  status: string;
  branch_id: string;
  /** Merged from the inventory_item_costs RPC (0091) for can_see_cost
   * roles only; undefined for branch staff — never selected directly. */
  purchase_price?: number | undefined;
  supplier: string | null;
  created_at: string;
  /**
   * PostgREST nests an embedded relation under the TABLE name, so the
   * products embed arrives as `products` (plural) — same as every other
   * page (Inventory reads `i.products`, Finance reads `c.sales`). The old
   * singular `product` key read undefined off every real row, which is how
   * the live page showed product "—" / sale price ৳0 while Inventory showed
   * "Xiaomi Mi N15 (8+256)" / ৳30,000 for the same IMEI. These interfaces
   * use the exact wire keys so a mismatch can no longer hide behind a cast.
   */
  products: ImeiProduct | null;
}

export interface ImeiPurchase {
  id: string;
  /** Purchase-line cost; fetched only for can_see_cost roles (0091). */
  cost?: number | undefined;
  returned: boolean;
  purchases: {
    id: string;
    created_at: string;
    supplier_invoice: string | null;
    seq_no: number | null;
    suppliers: { name: string } | null;
  } | null;
}

export interface ImeiSale {
  id: string;
  price: number;
  sales: {
    id: string;
    invoice_no: string;
    created_at: string;
    branch_id: string;
    sale_type: string;
    payment_method: string;
    status: string;
    total: number;
    paid: number;
    returned_at: string | null;
    return_reason: string | null;
    created_by: string | null;
    customers: { name: string; phone: string } | null;
  } | null;
}

export interface ImeiTransfer {
  id: string;
  stock_transfers: {
    id: string;
    transfer_no: string;
    from_branch_id: string;
    to_branch_id: string;
    status: string;
    note: string | null;
    created_at: string;
    received_at: string | null;
    created_by: string | null;
    received_by: string | null;
  } | null;
}

export interface ImeiWarranty {
  id: string;
  sale_id: string;
  warranty_months: number;
  warranty_start: string;
  warranty_end: string | null;
  created_at: string;
}

export interface ImeiServiceCase {
  id: string;
  case_type: string;
  status: string;
  claim_decision: string;
  issue: string;
  invoice_no: string;
  created_at: string;
  created_by: string;
  handed_over_at: string | null;
  handed_over_to: string | null;
}

export interface ImeiServiceEvent {
  id: string;
  case_id: string;
  event_type: string;
  status_from: string | null;
  status_to: string;
  claim_decision_from: string | null;
  claim_decision_to: string;
  note: string | null;
  diagnosis: string | null;
  resolution: string | null;
  created_at: string;
  created_by: string;
}

export interface ImeiDetailRaw {
  item: ImeiItem;
  purchases: ImeiPurchase[];
  sales: ImeiSale[];
  transfers: ImeiTransfer[];
  warranties: ImeiWarranty[];
  serviceCases: ImeiServiceCase[];
  serviceEvents: ImeiServiceEvent[];
}

export type TimelineKind =
  | "received"
  | "transfer_sent"
  | "transfer_received"
  | "transfer_cancelled"
  | "sold"
  | "returned"
  | "warranty_started"
  | "service_opened"
  | "service_progress"
  | "service_handed_over"
  | "service_cancelled";

export interface TimelineEvent {
  id: string;
  /** ISO timestamp the event happened at. */
  at: string;
  kind: TimelineKind;
  title: string;
  detail: string | null;
  actor: string | null;
}

export interface ImeiDetail {
  item: ImeiItem;
  /** Earliest purchase row for this item, if it was ever received through a purchase. */
  purchase: ImeiPurchase | null;
  /** All sales of this item, newest first (an item can be sold, returned, sold again). */
  sales: ImeiSale[];
  transfers: ImeiTransfer[];
  /** Latest warranty row, if any (one row is written per sale_item by the 0036 trigger). */
  warranty: ImeiWarranty | null;
  serviceCases: ImeiServiceCase[];
  /** Whole lifecycle, oldest first. */
  timeline: TimelineEvent[];
}

export interface ImeiDetailContext {
  staffName: (userId: string | null | undefined) => string;
  branchName: (branchId: string) => string;
  /** Dhaka calendar date (YYYY-MM-DD) used for warranty math. */
  today: string;
}

/** Whole days from today until the warranty ends; null when there is no end date. */
export function warrantyDaysLeft(warrantyEnd: string | null, today: string): number | null {
  if (!warrantyEnd) return null;
  const end = Date.parse(`${warrantyEnd}T00:00:00Z`);
  const now = Date.parse(`${today}T00:00:00Z`);
  if (Number.isNaN(end) || Number.isNaN(now)) return null;
  return Math.round((end - now) / 86_400_000);
}

type MeLike =
  | {
      canWriteHq: boolean;
      isHq: boolean;
      roles: string[];
      branch_id: string | null;
    }
  | null
  | undefined;

/**
 * Client-side mirror of public.can_access_branch (migration 0043): HQ, the
 * user's own branch, or a dealer-house branch_manager (who may see every
 * branch). RLS is the real enforcement — a row the server will not return
 * never reaches this check — this only keeps the UI from showing data RLS
 * was supposed to hide if the two ever disagree, and it always fails closed.
 */
export function canViewImeiBranch(
  me: MeLike,
  itemBranchId: string,
  branches: { id: string; is_dealer_house?: boolean | null }[],
): boolean {
  if (!me) return false;
  if (me.canWriteHq || me.isHq) return true;
  if (me.branch_id !== null && me.branch_id === itemBranchId) return true;
  return isDealerHouseManager(me.roles, me.branch_id, branches);
}

/**
 * Client-side mirror of public.can_operate_branch (migration 0000): HQ
 * writers, or branch_manager/sales/accountant staff of the item's own
 * branch. Used to decide whether the page shows the service-case and
 * transfer actions.
 */
export function canOperateImeiBranch(me: MeLike, itemBranchId: string): boolean {
  if (!me) return false;
  if (me.canWriteHq) return true;
  return (
    me.branch_id !== null &&
    me.branch_id === itemBranchId &&
    me.roles.some((r) => ["branch_manager", "sales", "accountant"].includes(r))
  );
}

const CASE_TYPE_LABELS: Record<string, string> = {
  repair: "Device repair",
  warranty_claim: "Warranty claim",
};

const SERVICE_STATUS_LABELS: Record<string, string> = {
  received: "Received",
  diagnosing: "Diagnosing",
  waiting_parts: "Waiting for parts",
  repairing: "Repairing",
  ready: "Ready for customer",
  handed_over: "Handed over",
  cancelled: "Cancelled",
};

function push(
  events: TimelineEvent[],
  event: Omit<TimelineEvent, "detail" | "actor"> & {
    detail?: string | null;
    actor?: string | null;
  },
) {
  events.push({ ...event, detail: event.detail ?? null, actor: event.actor ?? null });
}

/**
 * Turns the fetched rows into the page model: latest warranty, sales newest
 * first, and one chronological timeline of everything that ever happened to
 * this IMEI (when, what, who did it).
 */
export function assembleImeiDetail(raw: ImeiDetailRaw, ctx: ImeiDetailContext): ImeiDetail {
  const { item, purchases, sales, transfers, warranties, serviceCases, serviceEvents } = raw;
  const purchase = purchases.length ? purchases[0]! : null;
  const sortedSales = sales
    .slice()
    .sort((a, b) => (b.sales?.created_at ?? "").localeCompare(a.sales?.created_at ?? ""));
  const warranty = warranties.length ? warranties[0]! : null;

  const events: TimelineEvent[] = [];

  // Stock-in: prefer the purchase record (supplier + PO + cost); fall back to
  // the inventory row itself for items seeded without a purchase.
  if (purchase?.purchases) {
    const p = purchase.purchases;
    push(events, {
      id: `purchase-${purchase.id}`,
      at: p.created_at,
      kind: "received",
      title: "Received into stock",
      detail: [
        p.suppliers?.name ? `Supplier: ${p.suppliers.name}` : null,
        p.supplier_invoice ? `Supplier invoice: ${p.supplier_invoice}` : null,
        purchase.cost !== undefined
          ? `Cost: ৳${Number(purchase.cost).toLocaleString("en-IN")}`
          : null,
      ]
        .filter(Boolean)
        .join(" · "),
    });
  } else {
    push(events, {
      id: `stock-${item.id}`,
      at: item.created_at,
      kind: "received",
      title: "Received into stock",
      detail: item.supplier ? `Supplier: ${item.supplier}` : null,
    });
  }

  for (const t of transfers) {
    const tr = t.stock_transfers;
    if (!tr) continue;
    const route = `${ctx.branchName(tr.from_branch_id)} → ${ctx.branchName(tr.to_branch_id)}`;
    if (tr.status === "cancelled") {
      push(events, {
        id: `transfer-cancelled-${t.id}`,
        at: tr.created_at,
        kind: "transfer_cancelled",
        title: `Transfer cancelled (${tr.transfer_no})`,
        detail: route,
        actor: ctx.staffName(tr.created_by),
      });
      continue;
    }
    push(events, {
      id: `transfer-sent-${t.id}`,
      at: tr.created_at,
      kind: "transfer_sent",
      title: `Transfer sent (${tr.transfer_no})`,
      detail: route + (tr.note ? ` — ${tr.note}` : ""),
      actor: ctx.staffName(tr.created_by),
    });
    if (tr.received_at) {
      push(events, {
        id: `transfer-received-${t.id}`,
        at: tr.received_at,
        kind: "transfer_received",
        title: `Transfer received (${tr.transfer_no})`,
        detail: `Received at ${ctx.branchName(tr.to_branch_id)}`,
        actor: ctx.staffName(tr.received_by),
      });
    }
  }

  for (const s of sortedSales) {
    const sale = s.sales;
    if (!sale) continue;
    push(events, {
      id: `sale-${s.id}`,
      at: sale.created_at,
      kind: "sold",
      title: `Sold — invoice ${sale.invoice_no}`,
      detail: [
        sale.customers ? `Customer: ${sale.customers.name}` : null,
        `Price: ৳${Number(s.price).toLocaleString("en-IN")}`,
        sale.sale_type === "installment" ? "Installment" : `Payment: ${sale.payment_method}`,
      ]
        .filter(Boolean)
        .join(" · "),
      actor: ctx.staffName(sale.created_by),
    });
    if (sale.status === "returned" && sale.returned_at) {
      push(events, {
        id: `return-${s.id}`,
        at: sale.returned_at,
        kind: "returned",
        title: `Returned — invoice ${sale.invoice_no}`,
        detail: sale.return_reason ? `Reason: ${sale.return_reason}` : null,
      });
    }
  }

  // One warranty row is written per sale_item by the 0036 trigger; the latest
  // row is the current warranty. It starts when the device is sold, so the
  // event is timestamped with its sale (not midnight of the start date, which
  // would sort before the sale itself).
  if (warranty && warranty.warranty_months > 0) {
    const warrantySale = sortedSales.find((s) => s.sales?.id === warranty.sale_id)?.sales;
    push(events, {
      id: `warranty-${warranty.id}`,
      at: warrantySale?.created_at ?? `${warranty.warranty_start}T00:00:00Z`,
      kind: "warranty_started",
      title: `Warranty started (${warranty.warranty_months} months)`,
      detail: warranty.warranty_end ? `Until ${warranty.warranty_end}` : null,
    });
  }

  for (const c of serviceCases) {
    push(events, {
      id: `service-opened-${c.id}`,
      at: c.created_at,
      kind: "service_opened",
      title: `Service case opened — ${CASE_TYPE_LABELS[c.case_type] ?? c.case_type}`,
      detail: c.issue,
      actor: ctx.staffName(c.created_by),
    });
    // The 'opened' event row duplicates the case itself, so only progress and
    // handover rows become timeline entries.
    for (const e of serviceEvents.filter(
      (ev) => ev.case_id === c.id && ev.event_type !== "opened",
    )) {
      const to = SERVICE_STATUS_LABELS[e.status_to] ?? e.status_to;
      const kind: TimelineKind =
        e.event_type === "handover"
          ? "service_handed_over"
          : e.status_to === "cancelled"
            ? "service_cancelled"
            : "service_progress";
      push(events, {
        id: `service-event-${e.id}`,
        at: e.created_at,
        kind,
        title:
          kind === "service_handed_over"
            ? `Service case handed over (${to})`
            : `Service update — ${to}`,
        detail: [
          e.note,
          e.diagnosis ? `Diagnosis: ${e.diagnosis}` : null,
          e.resolution ? `Resolution: ${e.resolution}` : null,
        ]
          .filter(Boolean)
          .join(" · "),
        actor: ctx.staffName(e.created_by),
      });
    }
  }

  // Oldest first; same-timestamp events keep their insertion order.
  events.sort((a, b) => a.at.localeCompare(b.at));

  return {
    item,
    purchase,
    sales: sortedSales,
    transfers,
    warranty,
    serviceCases,
    timeline: events,
  };
}

/**
 * Direct Supabase fetch for one IMEI — deliberately NOT a react-query query,
 * so the persisted query cache (H-1) can never serve a deleted row here.
 * Returns null when no accessible inventory item matches the IMEI (or IMEI 2).
 * The IMEI is digit-sanitised first so the PostgREST .or() filter cannot be
 * broken by user input from the URL.
 */
export async function fetchImeiDetail(
  imei: string,
  opts?: { seeCost?: boolean },
): Promise<ImeiDetailRaw | null> {
  const q = imei.trim().replace(/[^0-9]/g, "");
  if (!q) return null;
  const seeCost = opts?.seeCost === true;

  // Explicit columns: `select *` would include purchase_price, whose
  // column SELECT is revoked (0091) and would error for everyone. Cost
  // is merged below from the inventory_item_costs RPC, and only
  // requested for can_see_cost roles.
  const { data: items, error: itemError } = await supabase
    .from("inventory_items")
    .select(
      "id,imei,imei2,status,branch_id,supplier,created_at,products(brand,model,variant,sale_price,warranty_months)",
    )
    .or(`imei.eq.${q},imei2.eq.${q}`)
    .limit(1);
  if (itemError) throw itemError;
  const itemRow = items?.[0];
  if (!itemRow) return null;
  const item = itemRow as unknown as ImeiItem;
  if (seeCost) {
    const costs = await fetchItemCosts([item.id]);
    item.purchase_price = costs.get(item.id);
  }

  const [purchaseRes, saleRes, transferRes, warrantyRes, caseRes] = await Promise.all([
    supabase
      .from("purchase_items")
      .select(
        (seeCost
          ? "id,cost,returned,purchases(id,created_at,supplier_invoice,seq_no,suppliers(name))"
          : "id,returned,purchases(id,created_at,supplier_invoice,seq_no,suppliers(name))") as "id,cost,returned,purchases(id,created_at,supplier_invoice,seq_no,suppliers(name))",
      )
      .eq("item_id", item.id),
    supabase.from("sale_items").select("*, sales(*, customers(name,phone))").eq("item_id", item.id),
    supabase.from("transfer_items").select("*, stock_transfers(*)").eq("item_id", item.id),
    supabase
      .from("device_warranties")
      .select("*")
      .eq("item_id", item.id)
      .order("warranty_start", { ascending: false }),
    supabase
      .from("service_cases")
      .select("*")
      .eq("item_id", item.id)
      .order("created_at", { ascending: false }),
  ]);
  for (const r of [purchaseRes, saleRes, transferRes, warrantyRes, caseRes]) {
    if (r.error) throw r.error;
  }

  const purchases = (purchaseRes.data ?? []) as unknown as ImeiPurchase[];
  const sales = (saleRes.data ?? []) as unknown as ImeiSale[];
  const transfers = (transferRes.data ?? []) as unknown as ImeiTransfer[];
  const warranties = (warrantyRes.data ?? []) as unknown as ImeiWarranty[];
  const serviceCases = (caseRes.data ?? []) as unknown as ImeiServiceCase[];

  let serviceEvents: ImeiServiceEvent[] = [];
  if (serviceCases.length) {
    const { data, error } = await supabase
      .from("service_case_events")
      .select("*")
      .in(
        "case_id",
        serviceCases.map((c) => c.id),
      )
      .order("created_at", { ascending: true });
    if (error) throw error;
    serviceEvents = (data ?? []) as unknown as ImeiServiceEvent[];
  }

  return { item, purchases, sales, transfers, warranties, serviceCases, serviceEvents };
}

/** Staff display names for the actor ids found in a detail (profiles lookup). */
export async function fetchStaffNames(userIds: string[]): Promise<Record<string, string>> {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return {};
  const { data, error } = await supabase.from("profiles").select("id,full_name").in("id", ids);
  if (error) throw error;
  const map: Record<string, string> = {};
  for (const p of data ?? []) map[p.id] = p.full_name ?? "";
  return map;
}
