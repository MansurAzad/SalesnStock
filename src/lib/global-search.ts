import { supabase } from "@/integrations/supabase/client";
import { productLabel } from "@/lib/erp";

/**
 * Global search (Ctrl+K palette) — data layer.
 *
 * H-1 MITIGATION: these are plain `await supabase.from(...)` calls made
 * directly from the palette. They deliberately do NOT go through
 * TanStack Query (no useQuery, no query keys), so they never read from or
 * write to the IndexedDB-persisted query cache (maxAge/gcTime 7 days in
 * __root.tsx / router.tsx). Every keystroke fetches live server rows, so a
 * sale, customer or IMEI deleted on the server (or another device) can
 * never reappear as a search result. The global persisted-cache config is
 * left untouched — that is a separate fix round.
 *
 * Branch scoping: HQ users (canWriteHq / isHq) search every branch.
 * Everyone else is restricted to their own branch_id in the query itself,
 * on top of the RLS `can_access_branch` policies. A non-HQ user with no
 * branch assigned sees nothing.
 */

const LIMIT = 5;

export type SaleHit = {
  id: string;
  invoice_no: string;
  total: number;
  created_at: string;
  customerName: string | null;
  customerPhone: string | null;
  branch_id: string;
};

export type CustomerHit = {
  id: string;
  name: string;
  phone: string;
  nid: string | null;
  branch_id: string;
};

export type ImeiHit = {
  id: string;
  imei: string;
  imei2: string | null;
  status: string;
  branch_id: string;
  product: string;
};

export type ProductHit = {
  id: string;
  brand: string;
  model: string;
  variant: string | null;
  branch_id: string | null;
};

export type PurchaseHit = {
  id: string;
  supplier_invoice: string | null;
  supplierName: string | null;
  total: number;
  created_at: string;
  branch_id: string;
};

export type SupplierHit = { id: string; name: string; phone: string | null };

export type TransferHit = {
  id: string;
  transfer_no: string;
  status: string;
  from_branch_id: string;
  to_branch_id: string;
  created_at: string;
};

export type GlobalSearchResults = {
  sales: SaleHit[];
  customers: CustomerHit[];
  imeiItems: ImeiHit[];
  products: ProductHit[];
  purchases: PurchaseHit[];
  suppliers: SupplierHit[];
  transfers: TransferHit[];
};

export type SearchScope = { isHq: boolean; branch_id: string | null };

export const emptyResults: GlobalSearchResults = {
  sales: [],
  customers: [],
  imeiItems: [],
  products: [],
  purchases: [],
  suppliers: [],
  transfers: [],
};

/** Escape PostgREST ilike wildcards so user input is matched literally.
 * 0106: comma/parens/quote break the or() filter grammar — the
 * pattern is double-quoted (PostgREST quoted value) with embedded
 * quotes/backslashes escaped, so "Rahim, Md (Jr)" searches literally. */
export function escSearchPattern(q: string): string {
  const inner = q
    .replace(/\\/g, "\\\\")
    .replace(/%/g, "\\%")
    .replace(/_/g, "\\_")
    .replace(/"/g, '\\"');
  return `"%${inner}%"`;
}

function branchFilter<T>(
  scope: SearchScope,
  q: { eq: (col: string, v: string) => T },
  col = "branch_id",
): boolean {
  // Returns false when this user must see nothing at all.
  if (scope.isHq) return true;
  if (!scope.branch_id) return false;
  q.eq(col, scope.branch_id);
  return true;
}

async function searchSales(q: string, scope: SearchScope): Promise<SaleHit[]> {
  const query = supabase
    .from("sales")
    .select("id,invoice_no,total,created_at,branch_id,customers(name,phone)")
    .ilike("invoice_no", escSearchPattern(q))
    .order("created_at", { ascending: false })
    .limit(LIMIT);
  if (!branchFilter(scope, query)) return [];
  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []).map((s) => ({
    id: s.id,
    invoice_no: s.invoice_no,
    total: s.total,
    created_at: s.created_at,
    customerName: s.customers?.name ?? null,
    customerPhone: s.customers?.phone ?? null,
    branch_id: s.branch_id,
  }));
}

async function searchCustomers(q: string, scope: SearchScope): Promise<CustomerHit[]> {
  const like = escSearchPattern(q);
  const query = supabase
    .from("customers")
    .select("id,name,phone,nid,branch_id")
    .or(`name.ilike.${like},phone.ilike.${like},nid.ilike.${like}`)
    .order("created_at", { ascending: false })
    .limit(LIMIT);
  if (!branchFilter(scope, query)) return [];
  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []).map((c) => ({
    id: c.id,
    name: c.name,
    phone: c.phone,
    nid: c.nid,
    branch_id: c.branch_id,
  }));
}

async function searchImeiItems(q: string, scope: SearchScope): Promise<ImeiHit[]> {
  const like = escSearchPattern(q);
  const query = supabase
    .from("inventory_items")
    .select("id,imei,imei2,status,branch_id,products(brand,model,variant)")
    .or(`imei.ilike.${like},imei2.ilike.${like}`)
    .order("created_at", { ascending: false })
    .limit(LIMIT);
  if (!branchFilter(scope, query)) return [];
  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []).map((i) => ({
    id: i.id,
    imei: i.imei,
    imei2: i.imei2,
    status: i.status,
    branch_id: i.branch_id,
    product: productLabel(i.products),
  }));
}

async function searchProducts(q: string, scope: SearchScope): Promise<ProductHit[]> {
  const like = escSearchPattern(q);
  let query = supabase
    .from("products")
    .select("id,brand,model,variant,branch_id")
    .or(`brand.ilike.${like},model.ilike.${like}`)
    .order("brand")
    .order("model")
    .limit(LIMIT);
  if (!scope.isHq) {
    // Products may be branch-owned or unassigned (branch_id null, e.g.
    // legacy rows); a branch user sees their own branch's plus unassigned.
    if (!scope.branch_id) return [];
    query = query.or(`branch_id.eq.${scope.branch_id},branch_id.is.null`);
  }
  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []).map((p) => ({
    id: p.id,
    brand: p.brand,
    model: p.model,
    variant: p.variant,
    branch_id: p.branch_id,
  }));
}

async function searchPurchases(q: string, scope: SearchScope): Promise<PurchaseHit[]> {
  const like = escSearchPattern(q);
  const base = () =>
    supabase
      .from("purchases")
      .select("id,supplier_invoice,total,created_at,branch_id,suppliers(name)")
      .order("created_at", { ascending: false })
      .limit(LIMIT);
  const applyScope = (query: ReturnType<typeof base>) => {
    if (!branchFilter(scope, query)) return null;
    return query;
  };
  // Match by supplier invoice no, and by supplier name (via supplier ids).
  const byInvoice = applyScope(base().ilike("supplier_invoice", like));
  const bySupplier = (async () => {
    const { data: suppliers, error } = await supabase
      .from("suppliers")
      .select("id")
      .ilike("name", like)
      .limit(LIMIT);
    if (error) throw error;
    const ids = (suppliers ?? []).map((s) => s.id);
    if (ids.length === 0) return [];
    const query = applyScope(base().in("supplier_id", ids));
    if (!query) return [];
    const { data, error: err } = await query;
    if (err) throw err;
    return data ?? [];
  })();
  const [invoiceRes, supplierRows] = await Promise.all([
    byInvoice ?? Promise.resolve({ data: null as null, error: null }),
    bySupplier,
  ]);
  if (invoiceRes.error) throw invoiceRes.error;
  const invoiceRows = invoiceRes.data ?? [];
  const seen = new Set<string>();
  const merged: PurchaseHit[] = [];
  for (const p of [...(invoiceRows ?? []), ...(supplierRows ?? [])]) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    merged.push({
      id: p.id,
      supplier_invoice: p.supplier_invoice,
      supplierName: p.suppliers?.name ?? null,
      total: p.total,
      created_at: p.created_at,
      branch_id: p.branch_id,
    });
    if (merged.length >= LIMIT) break;
  }
  return merged;
}

async function searchSuppliers(q: string): Promise<SupplierHit[]> {
  const like = escSearchPattern(q);
  const { data, error } = await supabase
    .from("suppliers")
    .select("id,name,phone")
    .or(`name.ilike.${like},phone.ilike.${like}`)
    .order("name")
    .limit(LIMIT);
  if (error) throw error;
  return (data ?? []).map((s) => ({ id: s.id, name: s.name, phone: s.phone }));
}

async function searchTransfers(q: string, scope: SearchScope): Promise<TransferHit[]> {
  let query = supabase
    .from("stock_transfers")
    .select("id,transfer_no,status,from_branch_id,to_branch_id,created_at")
    .ilike("transfer_no", escSearchPattern(q))
    .order("created_at", { ascending: false })
    .limit(LIMIT);
  if (!scope.isHq) {
    if (!scope.branch_id) return [];
    query = query.or(`from_branch_id.eq.${scope.branch_id},to_branch_id.eq.${scope.branch_id}`);
  }
  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []).map((tr) => ({
    id: tr.id,
    transfer_no: tr.transfer_no,
    status: tr.status,
    from_branch_id: tr.from_branch_id,
    to_branch_id: tr.to_branch_id,
    created_at: tr.created_at,
  }));
}

/**
 * One live network round-trip per group, in parallel, bypassing the
 * persisted query cache entirely (see header note). A failing group
 * resolves to an empty list so one bad query does not hide the rest;
 * `hadError` tells the palette to show a warning.
 */
export async function searchGlobal(
  query: string,
  scope: SearchScope,
): Promise<{ results: GlobalSearchResults; hadError: boolean }> {
  const q = query.trim();
  if (q.length < 2) return { results: emptyResults, hadError: false };
  const settled = await Promise.allSettled([
    searchSales(q, scope),
    searchCustomers(q, scope),
    searchImeiItems(q, scope),
    searchProducts(q, scope),
    searchPurchases(q, scope),
    searchSuppliers(q),
    searchTransfers(q, scope),
  ]);
  const get = <T>(s: PromiseSettledResult<T[]>, fallback: T[] = []): T[] =>
    s.status === "fulfilled" ? s.value : fallback;
  return {
    results: {
      sales: get(settled[0]),
      customers: get(settled[1]),
      imeiItems: get(settled[2]),
      products: get(settled[3]),
      purchases: get(settled[4]),
      suppliers: get(settled[5]),
      transfers: get(settled[6]),
    },
    hadError: settled.some((s) => s.status === "rejected"),
  };
}

export function countResults(r: GlobalSearchResults): number {
  return (
    r.sales.length +
    r.customers.length +
    r.imeiItems.length +
    r.products.length +
    r.purchases.length +
    r.suppliers.length +
    r.transfers.length
  );
}
