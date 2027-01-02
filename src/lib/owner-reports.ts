import { supabase } from "@/integrations/supabase/client";
import { dhakaDayEndIso, dhakaDayStartIso } from "@/lib/date";
import { fetchAllPages, untypedFrom } from "@/lib/paginated-query";
import type { BossBranch } from "@/lib/boss-daily";
import type { XlsxSheet } from "@/lib/xlsx";
import { lineQty, partnerDueBySale, saleTypeLabel } from "@/lib/report-math";

/**
 * Owner register reports — data layer for the /boss page (2026-12-11).
 *
 * The owner page is now sequential list/register reports like the old
 * inventory software: Customer Due (customer dues + partner-company
 * receivables as separate groups), Stock Details (every detail EXCEPT
 * IMEI numbers — no query here selects imei), Sales Register (every
 * sale type) and Purchase Register.
 *
 * Same rules as the rest of the boss surface: direct Supabase reads held
 * in plain state (never the persisted TanStack cache, audit H-1),
 * branch list always from the branches table, Dhaka day boundaries,
 * strictly read-only. Access is the page's existing canAccessBoss gate;
 * reads additionally pass through RLS and the RPCs' own
 * can_access_branch guards, so nothing here widens who sees what.
 *
 * Sales/purchase registers follow the selected date range. Customer
 * due, partner receivable and stock are CURRENT-state reports (the
 * RPCs have no as-of date) — the UI labels them "as of today".
 */

export type OwnerReportSelection = {
  /** A branch id, or "all". */
  branchId: string;
  /** Dhaka dates, YYYY-MM-DD, inclusive. */
  from: string;
  to: string;
};

const num = (v: number | string | null | undefined) => Number(v ?? 0);

// ---------------------------------------------------------------------------
// Raw row shapes (only the columns the selects below ask for)
// ---------------------------------------------------------------------------

type ProductRef = { brand?: string | null; model?: string | null; variant?: string | null };

export type RawSaleRow = {
  id: string;
  invoice_no: string;
  created_at: string;
  branch_id: string;
  sale_type: string;
  payment_method: string;
  status: string;
  subtotal: number | string;
  discount: number | string;
  total: number | string;
  paid: number | string;
  customers?: { name?: string | null; phone?: string | null } | null;
  retailers?: {
    shop_name?: string | null;
    owner_name?: string | null;
    phone?: string | null;
  } | null;
  sale_items?:
    | readonly {
        price: number | string;
        qty?: number | string | null | undefined;
        product_id?: string | null;
        products?: ProductRef | null;
        inventory_items?: { products?: ProductRef | null } | null;
      }[]
    | null;
};

export type RawPurchaseRow = {
  id: string;
  created_at: string;
  branch_id: string;
  supplier_invoice: string | null;
  total: number | string;
  paid: number | string;
  returned: number | string;
  suppliers?: { name?: string | null; phone?: string | null } | null;
  purchase_items?:
    | readonly {
        cost: number | string;
        returned: boolean;
        qty?: number | string | null | undefined;
        product_id?: string | null;
        products?: ProductRef | null;
        inventory_items?: { products?: ProductRef | null } | null;
      }[]
    | null;
};

export type RawStockRow = {
  product_id: string;
  brand: string;
  model: string;
  variant: string | null;
  qty: number | string;
  cost_value: number | string;
  retail_value: number | string;
  damaged_qty?: number | string;
  damaged_cost_value?: number | string;
  in_transit_qty?: number | string;
  in_transit_cost_value?: number | string;
};

export type RawCustomerDueRow = {
  customer_id: string;
  name: string;
  phone: string | null;
  branch_id: string;
  due_count: number | string;
  due_amount: number | string;
  overdue_count: number | string;
  overdue_amount: number | string;
  oldest_due_date: string | null;
  /** বাকি (customer_credit) portion of due_amount, when labelled. */
  credit_amount?: number | string | null;
  truncated?: boolean | null;
};

export type RawFinanceCaseRow = {
  id: string;
  created_at: string;
  branch_id: string;
  partner_id: string;
  /** C-M5: the sale this case finances — the per-sale cap key. */
  sale_id?: string | null;
  customer_name: string;
  customer_phone: string | null;
  amount: number | string;
  status: string;
  sales?: {
    invoice_no?: string | null;
    total?: number | string | null;
    paid?: number | string | null;
    status?: string | null;
  } | null;
};

// ---------------------------------------------------------------------------
// Shaped register rows
// ---------------------------------------------------------------------------

export type SalesRegisterRow = {
  id: string;
  date: string;
  time: string;
  invoice: string;
  branch: string;
  customer: string;
  phone: string;
  products: string;
  qty: number;
  type: string;
  typeLabel: string;
  method: string;
  subtotal: number;
  discount: number;
  total: number;
  paid: number;
  /** customerDue + partnerDue + retailerDue. */
  due: number;
  customerDue: number;
  partnerDue: number;
  retailerDue: number;
  status: string;
};

export type PurchaseRegisterRow = {
  id: string;
  date: string;
  branch: string;
  supplier: string;
  phone: string;
  invoice: string;
  products: string;
  qty: number;
  returnedQty: number;
  total: number;
  returned: number;
  paid: number;
  due: number;
};

export type StockDetailRow = {
  productId: string;
  brand: string;
  model: string;
  variant: string;
  qty: number;
  unitCost: number;
  costValue: number;
  unitPrice: number;
  retailValue: number;
  damagedQty: number;
  inTransitQty: number;
};

export type CustomerDueReportRow = {
  customerId: string;
  name: string;
  phone: string;
  branch: string;
  dueCount: number;
  due: number;
  overdue: number;
  oldestDueDate: string;
  /** বাকি portion of `due`. */
  creditDue: number;
};

export type PartnerReceivableRow = {
  id: string;
  date: string;
  branch: string;
  partner: string;
  customer: string;
  phone: string;
  invoice: string;
  amount: number;
  status: string;
};

export type PartnerGroup = {
  /** C-M5: grouped by partner id — two partners sharing a display
   * name stay separate groups. */
  partnerId: string;
  partner: string;
  rows: PartnerReceivableRow[];
  subtotal: number;
};

export type OwnerReports = {
  sales: SalesRegisterRow[];
  salesTotals: {
    count: number;
    qty: number;
    subtotal: number;
    discount: number;
    total: number;
    paid: number;
    due: number;
    customerDue: number;
    partnerDue: number;
    retailerDue: number;
    returned: number;
  };
  purchases: PurchaseRegisterRow[];
  purchaseTotals: { count: number; qty: number; total: number; paid: number; due: number };
  stock: StockDetailRow[];
  stockTotals: {
    products: number;
    qty: number;
    costValue: number;
    retailValue: number;
    damagedQty: number;
    inTransitQty: number;
  };
  customerDues: CustomerDueReportRow[];
  /** RPC hit its row cap — the due list/total may be incomplete. */
  customerDuesTruncated: boolean;
  customerDueTotal: number;
  customerCreditDueTotal: number;
  customerOverdueTotal: number;
  partnerGroups: PartnerGroup[];
  partnerTotal: number;
};

// ---------------------------------------------------------------------------
// Pure shaping (unit-tested)
// ---------------------------------------------------------------------------

/** "Samsung Galaxy A55 8/256 ×2; Vivo Y28 ×1" — product summary, never IMEI. */
export function productSummary(
  items: readonly {
    products?: ProductRef | null | undefined;
    qty?: number | string | null | undefined;
  }[],
): string {
  const counts = new Map<string, number>();
  for (const item of items) {
    const p = item.products;
    const label = [p?.brand, p?.model, p?.variant].filter(Boolean).join(" ").trim() || "—";
    counts.set(label, (counts.get(label) ?? 0) + lineQty(item));
  }
  return [...counts.entries()].map(([label, n]) => (n > 1 ? `${label} ×${n}` : label)).join("; ");
}

const dhakaParts = (iso: string) => {
  const d = new Date(iso);
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dhaka",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(d);
  return { date, time };
};

export function shapeSalesRegister(
  rows: readonly RawSaleRow[],
  branchName: (id: string) => string,
  writeoffsBySale: ReadonlyMap<string, number> = new Map(),
  partnerDue: ReadonlyMap<string, number> = new Map(),
): { rows: SalesRegisterRow[]; totals: OwnerReports["salesTotals"] } {
  const shaped = rows.map((r) => {
    const { date, time } = dhakaParts(r.created_at);
    const total = num(r.total);
    const paid = num(r.paid);
    const returned = r.status === "returned";
    // Due split: partner receivable is never customer due, and
    // retailer credit is the retailer's — three separate figures.
    // Write-off reduces customer due without moving paid (M6).
    const open = returned ? 0 : Math.max(total - paid - (writeoffsBySale.get(r.id) ?? 0), 0);
    const partner = returned ? 0 : Math.min(partnerDue.get(r.id) ?? 0, open);
    const retailer = r.sale_type === "retailer_credit" ? open - partner : 0;
    const customer = open - partner - retailer;
    return {
      id: r.id,
      date,
      time,
      invoice: r.invoice_no,
      branch: branchName(r.branch_id),
      customer: r.retailers?.shop_name ?? r.customers?.name ?? "—",
      phone: r.retailers?.phone ?? r.customers?.phone ?? "",
      products: productSummary(
        (r.sale_items ?? []).map((i) => ({
          products: i.products ?? i.inventory_items?.products,
          qty: i.qty,
        })),
      ),
      qty: (r.sale_items ?? []).reduce((a, i) => a + lineQty(i), 0),
      type: r.sale_type,
      typeLabel: saleTypeLabel(r.sale_type),
      method: r.payment_method,
      subtotal: num(r.subtotal),
      discount: num(r.discount),
      total,
      paid,
      due: customer + partner + retailer,
      customerDue: customer,
      partnerDue: partner,
      retailerDue: retailer,
      status: r.status,
    };
  });
  // Returned sales stay visible in the register (marked), but totals
  // count only live sales — same convention as the rest of the app.
  const live = shaped.filter((r) => r.status !== "returned");
  return {
    rows: shaped,
    totals: {
      count: live.length,
      qty: live.reduce((a, r) => a + r.qty, 0),
      subtotal: live.reduce((a, r) => a + r.subtotal, 0),
      discount: live.reduce((a, r) => a + r.discount, 0),
      total: live.reduce((a, r) => a + r.total, 0),
      paid: live.reduce((a, r) => a + r.paid, 0),
      due: live.reduce((a, r) => a + r.due, 0),
      customerDue: live.reduce((a, r) => a + r.customerDue, 0),
      partnerDue: live.reduce((a, r) => a + r.partnerDue, 0),
      retailerDue: live.reduce((a, r) => a + r.retailerDue, 0),
      returned: shaped.length - live.length,
    },
  };
}

export function shapePurchaseRegister(
  rows: readonly RawPurchaseRow[],
  branchName: (id: string) => string,
): { rows: PurchaseRegisterRow[]; totals: OwnerReports["purchaseTotals"] } {
  const shaped = rows.map((r) => {
    const items = r.purchase_items ?? [];
    const total = num(r.total);
    const paid = num(r.paid);
    const returned = num(r.returned);
    return {
      id: r.id,
      date: dhakaParts(r.created_at).date,
      branch: branchName(r.branch_id),
      supplier: r.suppliers?.name ?? "—",
      phone: r.suppliers?.phone ?? "",
      invoice: r.supplier_invoice ?? "",
      products: productSummary(
        items
          .filter((i) => !i.returned)
          .map((i) => ({ products: i.products ?? i.inventory_items?.products, qty: i.qty })),
      ),
      qty: items.filter((i) => !i.returned).reduce((a, i) => a + lineQty(i), 0),
      returnedQty: items.filter((i) => i.returned).reduce((a, i) => a + lineQty(i), 0),
      total,
      returned,
      paid,
      due: Math.max(total - returned - paid, 0),
    };
  });
  return {
    rows: shaped,
    totals: {
      count: shaped.length,
      qty: shaped.reduce((a, r) => a + r.qty, 0),
      total: shaped.reduce((a, r) => a + r.total - r.returned, 0),
      paid: shaped.reduce((a, r) => a + r.paid, 0),
      due: shaped.reduce((a, r) => a + r.due, 0),
    },
  };
}

/** Merge stock_on_hand rows (one call per branch) by product. */
export function shapeStockDetails(rows: readonly RawStockRow[]): {
  rows: StockDetailRow[];
  totals: OwnerReports["stockTotals"];
} {
  const byProduct = new Map<string, StockDetailRow>();
  for (const r of rows) {
    const existing = byProduct.get(r.product_id);
    const add = {
      qty: num(r.qty),
      costValue: num(r.cost_value),
      retailValue: num(r.retail_value),
      damagedQty: num(r.damaged_qty),
      inTransitQty: num(r.in_transit_qty),
    };
    if (existing) {
      existing.qty += add.qty;
      existing.costValue += add.costValue;
      existing.retailValue += add.retailValue;
      existing.damagedQty += add.damagedQty;
      existing.inTransitQty += add.inTransitQty;
    } else {
      byProduct.set(r.product_id, {
        productId: r.product_id,
        brand: r.brand,
        model: r.model,
        variant: r.variant ?? "",
        unitCost: 0,
        unitPrice: 0,
        ...add,
      });
    }
  }
  const shaped = [...byProduct.values()]
    .map((r) => ({
      ...r,
      unitCost: r.qty > 0 ? r.costValue / r.qty : 0,
      unitPrice: r.qty > 0 ? r.retailValue / r.qty : 0,
    }))
    .sort(
      (a, b) =>
        a.brand.localeCompare(b.brand) ||
        a.model.localeCompare(b.model) ||
        a.variant.localeCompare(b.variant),
    );
  return {
    rows: shaped,
    totals: {
      products: shaped.length,
      qty: shaped.reduce((a, r) => a + r.qty, 0),
      costValue: shaped.reduce((a, r) => a + r.costValue, 0),
      retailValue: shaped.reduce((a, r) => a + r.retailValue, 0),
      damagedQty: shaped.reduce((a, r) => a + r.damagedQty, 0),
      inTransitQty: shaped.reduce((a, r) => a + r.inTransitQty, 0),
    },
  };
}

export function shapeCustomerDues(
  rows: readonly RawCustomerDueRow[],
  branchName: (id: string) => string,
): {
  rows: CustomerDueReportRow[];
  total: number;
  overdueTotal: number;
  creditTotal: number;
  truncated: boolean;
} {
  // One row per customer even when the RPC returns one per branch
  // (all-branches view calls it per branch and merges here).
  const byCustomer = new Map<string, CustomerDueReportRow>();
  const branchesByCustomer = new Map<string, Set<string>>();
  for (const r of rows) {
    if (num(r.due_amount) <= 0) continue;
    const branchSet = branchesByCustomer.get(r.customer_id) ?? new Set<string>();
    branchSet.add(branchName(r.branch_id));
    branchesByCustomer.set(r.customer_id, branchSet);
    const existing = byCustomer.get(r.customer_id);
    if (existing) {
      existing.dueCount += num(r.due_count);
      existing.due += num(r.due_amount);
      existing.creditDue += num(r.credit_amount);
      existing.overdue += num(r.overdue_amount);
      if (
        r.oldest_due_date &&
        (!existing.oldestDueDate || r.oldest_due_date < existing.oldestDueDate)
      ) {
        existing.oldestDueDate = r.oldest_due_date;
      }
    } else {
      byCustomer.set(r.customer_id, {
        customerId: r.customer_id,
        name: r.name,
        phone: r.phone ?? "",
        branch: branchName(r.branch_id),
        dueCount: num(r.due_count),
        due: num(r.due_amount),
        creditDue: num(r.credit_amount),
        overdue: num(r.overdue_amount),
        oldestDueDate: r.oldest_due_date ?? "",
      });
    }
  }
  // C-M5: a customer owing at several branches is labelled with all
  // of them, not just whichever branch row came first.
  for (const row of byCustomer.values()) {
    const names = [...(branchesByCustomer.get(row.customerId) ?? [])];
    if (names.length > 1) row.branch = `Multiple branches: ${names.join(", ")}`;
  }
  const shaped = [...byCustomer.values()].sort((a, b) => b.due - a.due);
  return {
    rows: shaped,
    total: shaped.reduce((a, r) => a + r.due, 0),
    overdueTotal: shaped.reduce((a, r) => a + r.overdue, 0),
    creditTotal: shaped.reduce((a, r) => a + r.creditDue, 0),
    truncated: rows.some((r) => r.truncated === true),
  };
}

export function shapePartnerReceivables(
  rows: readonly RawFinanceCaseRow[],
  partnerName: (id: string) => string,
  branchName: (id: string) => string,
): { groups: PartnerGroup[]; total: number } {
  // C-M5: cap the receivable per sale at total − paid. A case amount
  // can exceed what the sale still owes (edited down payment, partial
  // settlement recorded elsewhere); several cases on one sale share
  // the same cap, consumed in row order. A returned sale owes
  // nothing. Rows without sale figures keep their amount (legacy
  // fixtures / selects that do not join sales).
  const capLeftBySale = new Map<string, number>();
  const cappedAmount = (r: RawFinanceCaseRow): number => {
    const amount = Math.max(num(r.amount), 0);
    if (!r.sale_id || r.sales?.total === undefined || r.sales?.total === null) return amount;
    if (!capLeftBySale.has(r.sale_id)) {
      const cap =
        r.sales.status === "returned" ? 0 : Math.max(num(r.sales.total) - num(r.sales.paid), 0);
      capLeftBySale.set(r.sale_id, cap);
    }
    const left = capLeftBySale.get(r.sale_id) ?? 0;
    const capped = Math.min(amount, left);
    capLeftBySale.set(r.sale_id, left - capped);
    return capped;
  };
  const byPartner = new Map<string, PartnerReceivableRow[]>();
  for (const r of rows) {
    const row: PartnerReceivableRow = {
      id: r.id,
      date: dhakaParts(r.created_at).date,
      branch: branchName(r.branch_id),
      partner: partnerName(r.partner_id),
      customer: r.customer_name,
      phone: r.customer_phone ?? "",
      invoice: r.sales?.invoice_no ?? "",
      amount: cappedAmount(r),
      status: r.status,
    };
    byPartner.set(r.partner_id, [...(byPartner.get(r.partner_id) ?? []), row]);
  }
  const groups = [...byPartner.entries()]
    .map(([partnerId, groupRows]) => ({
      partnerId,
      partner: partnerName(partnerId),
      rows: groupRows.sort((a, b) => a.date.localeCompare(b.date)),
      subtotal: groupRows.reduce((a, r) => a + r.amount, 0),
    }))
    .sort((a, b) => b.subtotal - a.subtotal);
  return { groups, total: groups.reduce((a, g) => a + g.subtotal, 0) };
}

/**
 * C-M2: partner receivable from pending finance_cases linked to the
 * given (active, period) sales — capped per sale at total − paid.
 * Σ(total−paid) over all sales is NOT this figure: it mixes in
 * customer kisti balances and cases the partner already settled.
 */
export function partnerReceivableFromCases(
  sales: readonly { id: string; total: number | string; paid: number | string }[],
  cases: readonly {
    sale_id: string | null;
    amount: number | string;
    status: string;
  }[],
): number {
  const capLeft = new Map<string, number>();
  for (const sale of sales) {
    capLeft.set(sale.id, Math.max(Number(sale.total) - Number(sale.paid), 0));
  }
  let total = 0;
  for (const c of cases) {
    if (c.status !== "pending" || !c.sale_id) continue;
    const left = capLeft.get(c.sale_id);
    if (left === undefined) continue;
    const take = Math.min(Math.max(Number(c.amount), 0), left);
    capLeft.set(c.sale_id, left - take);
    total += take;
  }
  return total;
}

/**
 * C-M2: allocate an invoice-level discount across its items in
 * proportion to item price, so per-item profit sums to the invoice
 * profit (revenue − cost) instead of overstating it by the discount.
 */
export function allocateDiscount(itemPrices: readonly number[], discount: number): number[] {
  const total = itemPrices.reduce((a, p) => a + Math.max(p, 0), 0);
  if (total <= 0 || discount <= 0) return itemPrices.map(() => 0);
  let allocated = 0;
  return itemPrices.map((price, i) => {
    if (i === itemPrices.length - 1) return discount - allocated;
    const share = (discount * Math.max(price, 0)) / total;
    allocated += share;
    return share;
  });
}

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

export async function fetchOwnerReports(
  selection: OwnerReportSelection,
  branches: readonly BossBranch[],
): Promise<OwnerReports> {
  const branchName = (id: string) => branches.find((b) => b.id === id)?.name ?? "—";
  const branchIds = selection.branchId === "all" ? branches.map((b) => b.id) : [selection.branchId];
  const fromIso = dhakaDayStartIso(selection.from);
  const toIso = dhakaDayEndIso(selection.to);

  const salesQuery = supabase
    .from("sales")
    .select(
      "id,invoice_no,created_at,branch_id,sale_type,payment_method,status,subtotal,discount,total,paid,customers(name,phone),retailers(shop_name,owner_name,phone),sale_items(price,qty,product_id,products(brand,model,variant),inventory_items(products(brand,model,variant)))",
    )
    .gte("created_at", fromIso)
    .lte("created_at", toIso)
    .order("created_at", { ascending: true });
  const purchasesQuery = supabase
    .from("purchases")
    .select(
      "id,created_at,branch_id,supplier_invoice,total,paid,returned,suppliers(name,phone),purchase_items(cost,returned,qty,product_id,products(brand,model,variant),inventory_items(products(brand,model,variant)))",
    )
    .gte("created_at", fromIso)
    .lte("created_at", toIso)
    .order("created_at", { ascending: true });
  const casesQuery = supabase
    .from("finance_cases")
    .select(
      "id,created_at,branch_id,partner_id,sale_id,customer_name,customer_phone,amount,status,sales(invoice_no,total,paid,status)",
    )
    .eq("status", "pending")
    .order("created_at", { ascending: true });

  const [
    saleRows,
    purchaseRows,
    caseRows,
    partnerRows,
    stockResults,
    dueResults,
    qtyStockRows,
    writeoffResults,
  ] = await Promise.all([
    fetchAllPages(
      selection.branchId === "all" ? salesQuery : salesQuery.eq("branch_id", selection.branchId),
      1000,
      { tiebreaker: "id" },
    ),
    fetchAllPages(
      selection.branchId === "all"
        ? purchasesQuery
        : purchasesQuery.eq("branch_id", selection.branchId),
      1000,
      { tiebreaker: "id" },
    ),
    fetchAllPages(
      selection.branchId === "all" ? casesQuery : casesQuery.eq("branch_id", selection.branchId),
      1000,
      { tiebreaker: "id" },
    ),
    fetchAllPages(supabase.from("finance_partners").select("id,name"), 1000, { tiebreaker: "id" }),
    Promise.all(branchIds.map((id) => supabase.rpc("stock_on_hand", { _branch: id }))),
    Promise.all(branchIds.map((id) => supabase.rpc("customer_dues", { _branch: id }))),
    fetchAllPages<unknown>(
      untypedFrom(supabase, "accessory_stock")
        .select(
          "id,product_id,branch_id,qty_on_hand,qty_damaged,products(brand,model,variant,sale_price)",
        )
        .in("branch_id", branchIds),
      1000,
      { tiebreaker: "id" },
    ),
    Promise.all(
      branchIds.map((id) =>
        (
          supabase as unknown as {
            rpc: (
              n: string,
              a: Record<string, unknown>,
            ) => Promise<{
              data: { sale_id: string; written_off: number | string }[] | null;
              error: Error | null;
            }>;
          }
        ).rpc("customer_credit_writeoffs", { _branch: id }),
      ),
    ),
  ]);
  for (const r of [...stockResults, ...dueResults, ...writeoffResults]) {
    if (r.error) throw r.error;
  }

  const partnerName = (id: string) =>
    (partnerRows as { id: string; name: string }[]).find((p) => p.id === id)?.name ?? "—";

  const writeoffsBySale = new Map<string, number>();
  for (const r of writeoffResults) {
    for (const row of r.data ?? []) writeoffsBySale.set(row.sale_id, Number(row.written_off ?? 0));
  }
  const sales = shapeSalesRegister(
    saleRows as unknown as RawSaleRow[],
    branchName,
    writeoffsBySale,
    partnerDueBySale(
      (caseRows as unknown as RawFinanceCaseRow[]).map((c) => ({
        sale_id: c.sale_id ?? null,
        amount: num(c.amount),
        status: c.status,
        sales: c.sales
          ? { total: num(c.sales.total), paid: num(c.sales.paid), status: c.sales.status ?? null }
          : null,
      })),
    ),
  );
  const purchases = shapePurchaseRegister(purchaseRows as unknown as RawPurchaseRow[], branchName);
  // Quantity/button/accessory stock lives in accessory_stock, not
  // in stock_on_hand (IMEI only) — merge it in, cost via the gated
  // accessory_costs RPC (empty for non-cost roles).
  const qtyRows = qtyStockRows as unknown as {
    id: string;
    product_id: string;
    qty_on_hand: number | string;
    qty_damaged: number | string;
    products?: {
      brand?: string | null;
      model?: string | null;
      variant?: string | null;
      sale_price?: number | string | null;
    } | null;
  }[];
  const qtyCosts = new Map<string, number>();
  if (qtyRows.length > 0) {
    const { data: costData } = await (
      supabase as unknown as {
        rpc: (
          n: string,
          a: Record<string, unknown>,
        ) => Promise<{ data: { id: string; avg_cost: number | string }[] | null }>;
      }
    ).rpc("accessory_costs", { _ids: qtyRows.map((r) => r.id) });
    for (const c of costData ?? []) qtyCosts.set(c.id, Number(c.avg_cost ?? 0));
  }
  const stock = shapeStockDetails([
    ...stockResults.flatMap((r) => (r.data ?? []) as unknown as RawStockRow[]),
    ...qtyRows
      .filter((r) => num(r.qty_on_hand) > 0 || num(r.qty_damaged) > 0)
      .map((r) => ({
        product_id: r.product_id,
        brand: r.products?.brand ?? "—",
        model: r.products?.model ?? "—",
        variant: r.products?.variant ?? null,
        qty: num(r.qty_on_hand),
        cost_value: num(r.qty_on_hand) * (qtyCosts.get(r.id) ?? 0),
        retail_value: num(r.qty_on_hand) * num(r.products?.sale_price),
        damaged_qty: num(r.qty_damaged),
        damaged_cost_value: num(r.qty_damaged) * (qtyCosts.get(r.id) ?? 0),
      })),
  ]);
  const dues = shapeCustomerDues(
    dueResults.flatMap((r) => (r.data ?? []) as unknown as RawCustomerDueRow[]),
    branchName,
  );
  const partners = shapePartnerReceivables(
    caseRows as unknown as RawFinanceCaseRow[],
    partnerName,
    branchName,
  );

  return {
    sales: sales.rows,
    salesTotals: sales.totals,
    purchases: purchases.rows,
    purchaseTotals: purchases.totals,
    stock: stock.rows,
    stockTotals: stock.totals,
    customerDues: dues.rows,
    customerDuesTruncated: dues.truncated,
    customerDueTotal: dues.total,
    customerCreditDueTotal: dues.creditTotal,
    customerOverdueTotal: dues.overdueTotal,
    partnerGroups: partners.groups,
    partnerTotal: partners.total,
  };
}

// ---------------------------------------------------------------------------
// Excel export sheets (one sheet per report + summary)
// ---------------------------------------------------------------------------

export function buildExportSheets(
  data: OwnerReports,
  meta: { branchLabel: string; from: string; to: string; today: string },
): XlsxSheet[] {
  const title = (report: string) => [
    [`${report} — ${meta.branchLabel}`],
    [`Sales / purchase period: ${meta.from} to ${meta.to} · Due & stock as of ${meta.today}`],
    [],
  ];
  const headerRow = 4;

  const summary: XlsxSheet = {
    name: "Summary",
    headerRow,
    widths: [34, 20],
    rows: [
      ...title("Owner reports summary"),
      ["Report", "Amount (BDT)"],
      ["Sales subtotal (period, gross)", data.salesTotals.subtotal],
      ["Sales discount (period)", data.salesTotals.discount],
      ["Sales total (period)", data.salesTotals.total],
      ["Sales collected (paid at sale)", data.salesTotals.paid],
      ["Customer due from period sales", data.salesTotals.customerDue],
      ["Partner receivable from period sales", data.salesTotals.partnerDue],
      ["Retailer due from period sales", data.salesTotals.retailerDue],
      ["Purchases total (period, net of returns)", data.purchaseTotals.total],
      ["Purchases paid", data.purchaseTotals.paid],
      ["Purchases due", data.purchaseTotals.due],
      [
        data.customerDuesTruncated
          ? "Customer due (current) — WARNING: list truncated, total may be incomplete"
          : "Customer due (current)",
        data.customerDueTotal,
      ],
      ["of which বাকি (customer credit)", data.customerCreditDueTotal],
      ["Partner company receivable (current)", data.partnerTotal],
      ["Stock qty (current)", data.stockTotals.qty],
      ["Stock value at cost (current)", data.stockTotals.costValue],
      ["Stock value at selling price (current)", data.stockTotals.retailValue],
    ],
  };

  const dueRows: (string | number)[][] = [
    ...title("Customer due"),
    [
      "Group",
      "Name",
      "Phone",
      "Branch",
      "Invoice / oldest due",
      "Due count",
      "Overdue",
      "Amount (BDT)",
    ],
  ];
  for (const r of data.customerDues) {
    dueRows.push([
      r.creditDue > 0 ? "Customer due (incl. বাকি)" : "Customer due",
      r.name,
      r.phone,
      r.branch,
      r.oldestDueDate,
      r.dueCount,
      r.overdue,
      r.due,
    ]);
  }
  dueRows.push([
    "Customer due subtotal",
    "",
    "",
    "",
    "",
    "",
    data.customerOverdueTotal,
    data.customerDueTotal,
  ]);
  for (const g of data.partnerGroups) {
    for (const r of g.rows) {
      dueRows.push([
        `Partner: ${g.partner}`,
        r.customer,
        r.phone,
        r.branch,
        r.invoice || r.date,
        "",
        r.status,
        r.amount,
      ]);
    }
    dueRows.push([`Partner subtotal: ${g.partner}`, "", "", "", "", "", "", g.subtotal]);
  }
  dueRows.push(["Partner receivable total", "", "", "", "", "", "", data.partnerTotal]);
  const duesSheet: XlsxSheet = {
    name: "Customer Due",
    headerRow,
    widths: [26, 24, 16, 24, 18, 11, 13, 16],
    rows: dueRows,
  };

  const stockSheet: XlsxSheet = {
    name: "Stock Details",
    headerRow,
    widths: [16, 24, 18, 10, 14, 16, 14, 16, 12, 12],
    rows: [
      ...title("Stock details (no IMEI)"),
      [
        "Brand",
        "Model",
        "Variant",
        "Qty",
        "Unit cost",
        "Cost value",
        "Unit price",
        "Retail value",
        "Damaged",
        "In transit",
      ],
      ...data.stock.map((r) => [
        r.brand,
        r.model,
        r.variant,
        r.qty,
        r.unitCost,
        r.costValue,
        r.unitPrice,
        r.retailValue,
        r.damagedQty,
        r.inTransitQty,
      ]),
      [
        "Total",
        "",
        "",
        data.stockTotals.qty,
        "",
        data.stockTotals.costValue,
        "",
        data.stockTotals.retailValue,
        data.stockTotals.damagedQty,
        data.stockTotals.inTransitQty,
      ],
    ],
  };

  const salesSheet: XlsxSheet = {
    name: "Sales Register",
    headerRow,
    widths: [12, 18, 24, 24, 16, 34, 8, 18, 12, 14, 12, 14, 14, 14, 14, 14, 12],
    rows: [
      ...title("Sales register"),
      [
        "Date",
        "Invoice",
        "Branch",
        "Customer",
        "Phone",
        "Products",
        "Qty",
        "Type",
        "Method",
        "Subtotal",
        "Discount",
        "Total",
        "Paid",
        "Customer due",
        "Partner due",
        "Retailer due",
        "Status",
      ],
      ...data.sales.map((r) => [
        r.date,
        r.invoice,
        r.branch,
        r.customer,
        r.phone,
        r.products,
        r.qty,
        r.typeLabel,
        r.method,
        r.subtotal,
        r.discount,
        r.total,
        r.paid,
        r.customerDue,
        r.partnerDue,
        r.retailerDue,
        r.status,
      ]),
      [
        "Total (live sales)",
        "",
        "",
        "",
        "",
        "",
        data.salesTotals.qty,
        "",
        "",
        data.salesTotals.subtotal,
        data.salesTotals.discount,
        data.salesTotals.total,
        data.salesTotals.paid,
        data.salesTotals.customerDue,
        data.salesTotals.partnerDue,
        data.salesTotals.retailerDue,
        "",
      ],
    ],
  };

  const purchaseSheet: XlsxSheet = {
    name: "Purchase Register",
    headerRow,
    widths: [12, 24, 24, 16, 18, 34, 8, 10, 14, 12, 14, 14],
    rows: [
      ...title("Purchase register"),
      [
        "Date",
        "Branch",
        "Supplier",
        "Phone",
        "Supplier invoice",
        "Products",
        "Qty",
        "Returned qty",
        "Total",
        "Returned",
        "Paid",
        "Due",
      ],
      ...data.purchases.map((r) => [
        r.date,
        r.branch,
        r.supplier,
        r.phone,
        r.invoice,
        r.products,
        r.qty,
        r.returnedQty,
        r.total,
        r.returned,
        r.paid,
        r.due,
      ]),
      [
        "Total (net)",
        "",
        "",
        "",
        "",
        "",
        data.purchaseTotals.qty,
        "",
        data.purchaseTotals.total,
        "",
        data.purchaseTotals.paid,
        data.purchaseTotals.due,
      ],
    ],
  };

  return [summary, duesSheet, stockSheet, salesSheet, purchaseSheet];
}
