/**
 * Package 8a (0123): SIM / spare-parts, bin/shelf locations and
 * bulk import. All reads/writes go through SECURITY DEFINER RPCs —
 * the new tables grant no direct client SELECT, so cost masking
 * and branch scope are enforced server-side.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";

const db = supabase as unknown as SupabaseClient;

export const STOCK8_ROLES = [
  "super_admin",
  "dealer_admin",
  "dealer_manager",
  "accountant",
  "auditor",
  "owner",
  "branch_manager",
  "sales",
] as const;

export function canUseStockExtras(roles: string[]): boolean {
  return roles.some((r) => (STOCK8_ROLES as readonly string[]).includes(r));
}
export function canImportStockExtras(roles: string[]): boolean {
  return roles.some((r) =>
    ["super_admin", "dealer_admin", "dealer_manager", "accountant"].includes(r),
  );
}

export type SimSpareItem = {
  id: string;
  kind: "sim" | "spare";
  branch_id: string;
  branch_name: string;
  name: string;
  sku: string | null;
  operator: string | null;
  sim_number: string | null;
  serial_no: string | null;
  activation_status: string;
  status: string;
  qty_on_hand: number;
  qty_damaged: number;
  unit_cost: number | null;
  sale_price: number;
  commission_amount: number;
  low_stock_threshold: number;
  low_stock: boolean;
  supplier_name: string | null;
  bin_id: string | null;
  bin_code: string | null;
  note: string | null;
  created_at: string;
};

export type StockBin = {
  id: string;
  branch_id: string;
  branch_name: string;
  code: string;
  name: string;
  zone: string | null;
  note: string | null;
  active: boolean;
  assigned_count: number;
  assigned_qty: number;
};

export type SimSpareMovementRow = {
  id: string;
  item_id: string;
  item_name: string;
  kind: string;
  branch_id: string;
  branch_name: string;
  movement_type: string;
  qty_delta: number;
  unit_cost: number | null;
  sale_price: number | null;
  commission_amount: number;
  method: string | null;
  reference: string | null;
  customer_name: string | null;
  moved_on: string;
  created_at: string;
};
export type BinAssignmentRow = {
  id: string;
  entity_type: string;
  entity_id: string;
  branch_id: string;
  branch_name: string;
  bin_id: string;
  bin_code: string;
  bin_name: string;
  qty: number;
  label: string | null;
};
export type BinSearchRow = {
  entity_type: string;
  entity_id: string;
  label: string;
  branch_id: string;
  branch_name: string;
  status: string;
  qty: number;
  bin_code: string | null;
  bin_name: string | null;
};
export type ImportBatchSummary = {
  id: string;
  kind: string;
  status: string;
  mode: string | null;
  total_rows: number;
  valid_rows: number;
  error_rows: number;
  duplicate_rows: number;
  applied_rows: number;
  skipped_rows: number;
  created_at: string;
  applied_at: string | null;
  rolled_back_at: string | null;
};

export type Stock8Centre = {
  can_cost: boolean;
  can_import: boolean;
  can_manage_all: boolean;
  branches: { id: string; name: string; code: string; is_dealer_house: boolean }[];
  bins: StockBin[];
  items: SimSpareItem[];
  movements: SimSpareMovementRow[];
  assignments: BinAssignmentRow[];
  unassigned: { phones: number; accessory_products: number; sim_spare: number };
  stocktakes: Record<string, unknown>[];
  import_batches: ImportBatchSummary[];
  suppliers: { id: string; name: string }[];
};

async function rpc<T>(name: string, p: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(name, { p });
  if (error) throw new Error(error.message);
  return data as T;
}

export const fetchStock8Centre = (branchId?: string) =>
  rpc<Stock8Centre>("stock8_centre", branchId ? { branch_id: branchId } : {});
export const upsertStockBin = (p: Record<string, unknown>) => rpc("stock8_bin_upsert", p);
export const assignStockBin = (p: Record<string, unknown>) => rpc("stock8_bin_assign", p);
export const searchStockBin = (q: string) => rpc<BinSearchRow[]>("stock8_bin_search", { q });
export const runStocktake = (p: Record<string, unknown>) => rpc("stock8_stocktake", p);
export const simSparePurchase = (p: Record<string, unknown>) => rpc("sim_spare_purchase", p);
export const simSpareSale = (p: Record<string, unknown>) => rpc("sim_spare_sale", p);
export const simSpareReturn = (p: Record<string, unknown>) => rpc("sim_spare_return", p);
export const simSpareTransfer = (p: Record<string, unknown>) => rpc("sim_spare_transfer", p);
export const simSpareAdjust = (p: Record<string, unknown>) => rpc("sim_spare_adjust", p);
export const importPreview = (kind: string, rows: Record<string, string>[]) =>
  rpc<ImportBatch>("import8_preview", { kind, rows });
export const importApply = (batchId: string, mode: "skip" | "update") =>
  rpc<ImportBatch>("import8_apply", { batch_id: batchId, mode });
export const importRollback = (batchId: string) =>
  rpc<{ rolled_back: number; blocked: number }>("import8_rollback", {
    batch_id: batchId,
  });
export const importBatchDetail = (batchId: string) =>
  rpc<ImportBatch>("import8_batch", { batch_id: batchId });

export type ImportBatch = {
  id: string;
  kind: string;
  status: string;
  mode: string | null;
  total_rows: number;
  valid_rows: number;
  error_rows: number;
  duplicate_rows: number;
  applied_rows: number;
  skipped_rows: number;
  rows: {
    row_no: number;
    raw: Record<string, string>;
    status: string;
    error: string | null;
  }[];
};

export const IMPORT_KINDS = [
  "retailers",
  "sr_assignments",
  "products_prices",
  "opening_stock",
  "suppliers",
] as const;
export type ImportKind = (typeof IMPORT_KINDS)[number];

export const IMPORT_TEMPLATES: Record<
  ImportKind,
  { label: string; headers: string[]; example: Record<string, string> }
> = {
  retailers: {
    label: "Retailers",
    headers: [
      "shop_name",
      "owner_name",
      "phone",
      "address",
      "area",
      "credit_limit",
      "discount_pct",
      "payment_days",
    ],
    example: {
      shop_name: "Afifa Telecom",
      owner_name: "Afifa",
      phone: "01811111111",
      address: "Konabari",
      area: "Konabari",
      credit_limit: "50000",
      discount_pct: "0",
      payment_days: "15",
    },
  },
  sr_assignments: {
    label: "SR assignments",
    headers: ["retailer_phone", "sr_email", "brand", "opening_due"],
    example: {
      retailer_phone: "01811111111",
      sr_email: "sr@example.com",
      brand: "TECNO",
      opening_due: "0",
    },
  },
  products_prices: {
    label: "Products & prices",
    headers: [
      "brand",
      "model",
      "variant",
      "kind",
      "purchase_price",
      "sale_price",
      "dealer_price",
      "retailer_price",
      "retail_price",
      "min_price",
      "min_stock",
      "effective_from",
    ],
    example: {
      brand: "TECNO",
      model: "Spark 20",
      variant: "8/128",
      kind: "phone",
      purchase_price: "11000",
      sale_price: "13500",
      dealer_price: "11200",
      retailer_price: "12500",
      retail_price: "13500",
      min_price: "12000",
      min_stock: "2",
      effective_from: "",
    },
  },
  opening_stock: {
    label: "Opening stock",
    headers: [
      "branch_code",
      "brand",
      "model",
      "variant",
      "kind",
      "imei",
      "qty",
      "unit_cost",
      "sale_price",
      "supplier",
    ],
    example: {
      branch_code: "DH",
      brand: "TECNO",
      model: "Spark 20",
      variant: "8/128",
      kind: "phone",
      imei: "356789012345678",
      qty: "",
      unit_cost: "11000",
      sale_price: "13500",
      supplier: "",
    },
  },
  suppliers: {
    label: "Suppliers",
    headers: ["name", "phone", "address", "opening_payable", "branch_code"],
    example: {
      name: "Supplier name",
      phone: "01911111111",
      address: "Dhaka",
      opening_payable: "0",
      branch_code: "DH",
    },
  },
};

/** Parse pasted/uploaded CSV or TSV (Excel paste) into row objects. */
export function parseImportText(
  text: string,
  kind: ImportKind,
): { rows: Record<string, string>[]; error: string | null } {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2)
    return { rows: [], error: "Paste the header row plus at least one data row" };
  const delim = lines[0]!.includes("\t") ? "\t" : ",";
  const split = (line: string) => {
    if (delim === "\t") return line.split("\t").map((c) => c.trim());
    const out: string[] = [];
    let cur = "";
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') quoted = false;
        else cur += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ",") {
        out.push(cur.trim());
        cur = "";
      } else cur += ch;
    }
    out.push(cur.trim());
    return out;
  };
  const headers = split(lines[0]!).map((h) => h.toLowerCase().replace(/\s+/g, "_"));
  const wanted = IMPORT_TEMPLATES[kind].headers;
  const required: Record<ImportKind, string[]> = {
    retailers: ["shop_name", "phone"],
    sr_assignments: ["retailer_phone", "sr_email", "brand"],
    products_prices: ["brand", "model"],
    opening_stock: ["branch_code", "brand", "model"],
    suppliers: ["name"],
  };
  const missing = required[kind].filter((h) => !headers.includes(h));
  if (missing.length)
    return { rows: [], error: `Missing template column(s): ${missing.join(", ")}` };
  const rows = lines.slice(1).map((line) => {
    const cells = split(line);
    const row: Record<string, string> = {};
    headers.forEach((h, i) => {
      if (wanted.includes(h)) row[h] = cells[i] ?? "";
    });
    return row;
  });
  return { rows, error: null };
}

export function lowStockItems(items: SimSpareItem[]): SimSpareItem[] {
  return items.filter((i) => i.low_stock && i.status === "in_stock");
}

export function stock8Summary(items: SimSpareItem[]) {
  const inStock = items.filter((i) => i.status === "in_stock");
  return {
    sims: inStock.filter((i) => i.kind === "sim").length,
    spareUnits: inStock.filter((i) => i.kind === "spare").reduce((s, i) => s + i.qty_on_hand, 0),
    lowStock: lowStockItems(items).length,
    damaged: items.reduce((s, i) => s + i.qty_damaged, 0),
  };
}
