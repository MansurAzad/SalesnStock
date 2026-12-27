/**
 * Price List 360 (0114) — pure helpers + RPC wrappers.
 *
 * Dealer price is masked SERVER-side (get_price_list returns null
 * dealer_price/margin for SR, sales and branch_manager); this
 * module never invents it. Exports/print/WhatsApp are built only
 * from the rows the server returned, so a masked user cannot
 * export what they cannot see.
 */
import { supabase } from "@/integrations/supabase/client";

export const PRICE_DEALER_ROLES = [
  "super_admin",
  "dealer_admin",
  "dealer_manager",
  "accountant",
  "auditor",
  "owner",
] as const;
export const PRICE_MANAGE_ROLES = ["super_admin", "dealer_admin"] as const;

export function canSeeDealerPrice(roles: readonly string[]): boolean {
  return roles.some((r) => (PRICE_DEALER_ROLES as readonly string[]).includes(r));
}
export function canManagePrices(roles: readonly string[]): boolean {
  return roles.some((r) => (PRICE_MANAGE_ROLES as readonly string[]).includes(r));
}
/** Price List page: every staff role may view retailer/retail prices. */
export function canViewPriceList(roles: readonly string[]): boolean {
  return roles.length > 0;
}

export type PriceRow = {
  product_id: string;
  brand: string;
  model: string;
  variant: string | null;
  kind: string;
  sku: string | null;
  price_id: string | null;
  dealer_price: number | null;
  retailer_price: number | null;
  retail_price: number | null;
  min_price: number | null;
  effective_from: string | null;
  source: string | null;
  margin_dealer_retailer: number | null;
  margin_retailer_retail: number | null;
  has_price: boolean;
};

export type PriceListResult = {
  on: string;
  can_see_dealer: boolean;
  can_manage: boolean;
  rows: PriceRow[];
};

export type PriceHistoryRow = {
  id: string;
  product_id: string;
  dealer_price: number | null;
  retailer_price: number;
  retail_price: number;
  min_price: number | null;
  effective_from: string;
  reason: string | null;
  source: string;
  created_by_name: string | null;
  created_at: string;
};

export type ProtectionFigures = {
  price_change_id: string;
  product_id: string;
  brand: string;
  model: string;
  variant: string | null;
  kind: string;
  effective_from: string;
  old_dealer_price: number | null;
  new_dealer_price: number;
  dealer_drop: number;
  old_retailer_price: number | null;
  new_retailer_price: number;
  retailer_drop: number;
  imei_qty: number;
  accessory_qty: number;
  total_qty: number;
  claim_amount: number;
  retailer_exposure: number;
  claim_exists: boolean;
};

export type ProtectionClaim = {
  id: string;
  claim_no: string;
  brand: string;
  model: string;
  variant: string | null;
  supplier_name: string | null;
  old_dealer_price: number;
  new_dealer_price: number;
  dealer_drop: number;
  retailer_drop: number;
  retailer_exposure: number;
  imei_qty: number;
  accessory_qty: number;
  total_qty: number;
  claim_amount: number;
  status: "draft" | "approved" | "rejected";
  note: string | null;
  reject_reason: string | null;
  policy_accrual_id: string | null;
  accrual_status: string | null;
  accrual_settled: number | null;
  policy_claim_no: string | null;
  policy_claim_status: string | null;
  income_recognized_at: string | null;
  created_at: string;
  lines: {
    branch_id: string | null;
    branch_name: string | null;
    imei_qty: number;
    accessory_qty: number;
    qty: number;
    amount: number;
  }[];
};

const num = (v: unknown): number | null =>
  v === null || v === undefined || v === "" ? null : Number(v);

type RawPriceRow = {
  product_id: string;
  brand: string;
  model: string;
  variant: string | null;
  kind: string;
  sku: string | null;
  price_id: string | null;
  dealer_price: unknown;
  retailer_price: unknown;
  retail_price: unknown;
  min_price: unknown;
  effective_from: string | null;
  source: string | null;
  margin_dealer_retailer: unknown;
  margin_retailer_retail: unknown;
  has_price: boolean;
};
export function normalizePriceRow(r: RawPriceRow): PriceRow {
  return {
    product_id: String(r.product_id),
    brand: String(r.brand ?? ""),
    model: String(r.model ?? ""),
    variant: (r.variant as string | null) ?? null,
    kind: String(r.kind ?? "phone"),
    sku: (r.sku as string | null) ?? null,
    price_id: (r.price_id as string | null) ?? null,
    dealer_price: num(r.dealer_price),
    retailer_price: num(r.retailer_price),
    retail_price: num(r.retail_price),
    min_price: num(r.min_price),
    effective_from: (r.effective_from as string | null) ?? null,
    source: (r.source as string | null) ?? null,
    margin_dealer_retailer: num(r.margin_dealer_retailer),
    margin_retailer_retail: num(r.margin_retailer_retail),
    has_price: Boolean(r.has_price),
  };
}

export function priceLabel(row: Pick<PriceRow, "brand" | "model" | "variant">): string {
  return [row.brand, row.model, row.variant].filter(Boolean).join(" ");
}

/** Margin preview dealer -> retailer -> retail (authorized rows only). */
export function marginPreview(row: PriceRow): {
  dealerToRetailer: number | null;
  retailerToRetail: number | null;
  dealerToRetailerPct: number | null;
} {
  const d = row.dealer_price;
  const rt = row.retailer_price;
  const rl = row.retail_price;
  return {
    dealerToRetailer: d !== null && rt !== null ? rt - d : null,
    retailerToRetail: rt !== null && rl !== null ? rl - rt : null,
    dealerToRetailerPct: d !== null && rt !== null && d > 0 ? ((rt - d) / d) * 100 : null,
  };
}

export function isBelowMinimum(price: number, minPrice: number | null): boolean {
  return minPrice !== null && minPrice > 0 && price < minPrice;
}

/** Effective row pick, mirroring the SQL rule (for tests/preview). */
export function effectivePrice<T extends { effective_from: string; created_at: string }>(
  rows: readonly T[],
  on: string,
): T | null {
  const eligible = rows
    .filter((r) => r.effective_from <= on)
    .sort((a, b) =>
      a.effective_from === b.effective_from
        ? b.created_at.localeCompare(a.created_at)
        : b.effective_from.localeCompare(a.effective_from),
    );
  return eligible[0] ?? null;
}

// ------------------------------------------------------------------ import
export type PriceImportRow = {
  brand: string;
  model: string;
  variant: string;
  dealer_price: number | null;
  retailer_price: number | null;
  retail_price: number | null;
  min_price: number | null;
};

const HEADER_ALIASES: Record<string, keyof PriceImportRow> = {
  brand: "brand",
  model: "model",
  variant: "variant",
  dealer: "dealer_price",
  dealer_price: "dealer_price",
  "dealer price": "dealer_price",
  purchase_price: "dealer_price",
  retailer: "retailer_price",
  retailer_price: "retailer_price",
  "retailer price": "retailer_price",
  retail: "retail_price",
  retail_price: "retail_price",
  "retail price": "retail_price",
  mrp: "retail_price",
  sale_price: "retail_price",
  min: "min_price",
  min_price: "min_price",
  "minimum price": "min_price",
  "minimum selling price": "min_price",
};

function splitLine(line: string): string[] {
  const delim = line.includes("\t") ? "\t" : ",";
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delim) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

const parseAmount = (s: string | undefined): number | null => {
  if (s === undefined) return null;
  const cleaned = s.replace(/[৳,\s]/g, "");
  if (cleaned === "") return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
};

/**
 * Parse pasted Excel/CSV text. With a header row, columns are
 * matched by name (brand, model, variant, dealer_price,
 * retailer_price, retail_price/mrp, min_price). Without a
 * header, the fixed order brand, model, variant, dealer,
 * retailer, retail, min is assumed.
 */
export function parsePriceImportText(text: string): {
  rows: PriceImportRow[];
  errors: string[];
} {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return { rows: [], errors: ["No rows found"] };
  const first = splitLine(lines[0]!).map((c) => c.toLowerCase());
  const headerKeys = first.map((c) => HEADER_ALIASES[c]);
  const hasHeader = headerKeys.some((k) => k === "brand" || k === "model");
  const order: (keyof PriceImportRow)[] = hasHeader
    ? (headerKeys as (keyof PriceImportRow)[])
    : ["brand", "model", "variant", "dealer_price", "retailer_price", "retail_price", "min_price"];
  const dataLines = hasHeader ? lines.slice(1) : lines;
  const rows: PriceImportRow[] = [];
  const errors: string[] = [];
  dataLines.forEach((line, idx) => {
    const cells = splitLine(line);
    const row: PriceImportRow = {
      brand: "",
      model: "",
      variant: "",
      dealer_price: null,
      retailer_price: null,
      retail_price: null,
      min_price: null,
    };
    order.forEach((key, i) => {
      if (!key) return;
      const cell = cells[i] ?? "";
      if (key === "brand" || key === "model" || key === "variant") row[key] = cell;
      else row[key] = parseAmount(cell);
    });
    if (!row.brand && !row.model) {
      errors.push(`Row ${idx + 1}: brand and model are required`);
      return;
    }
    rows.push(row);
  });
  return { rows, errors };
}

export function findImportDuplicates(rows: readonly PriceImportRow[]): string[] {
  const seen = new Set<string>();
  const dupes: string[] = [];
  for (const r of rows) {
    const key = [r.brand, r.model, r.variant].map((s) => s.trim().toLowerCase()).join("|");
    if (seen.has(key)) dupes.push(`${r.brand} ${r.model} ${r.variant}`.trim());
    seen.add(key);
  }
  return dupes;
}

// ------------------------------------------------------------------ exports
export function priceListExcelRows(
  rows: readonly PriceRow[],
  canSeeDealer: boolean,
): (string | number | null)[][] {
  const header = canSeeDealer
    ? [
        "Brand",
        "Model",
        "Variant",
        "Kind",
        "Dealer price",
        "Retailer price",
        "Retail / MRP",
        "Minimum price",
        "Margin dealer→retailer",
        "Margin retailer→retail",
        "Effective from",
      ]
    : [
        "Brand",
        "Model",
        "Variant",
        "Kind",
        "Retailer price",
        "Retail / MRP",
        "Minimum price",
        "Effective from",
      ];
  const body = rows.map((r) =>
    canSeeDealer
      ? [
          r.brand,
          r.model,
          r.variant ?? "",
          r.kind,
          r.dealer_price,
          r.retailer_price,
          r.retail_price,
          r.min_price,
          r.margin_dealer_retailer,
          r.margin_retailer_retail,
          r.effective_from ?? "",
        ]
      : [
          r.brand,
          r.model,
          r.variant ?? "",
          r.kind,
          r.retailer_price,
          r.retail_price,
          r.min_price,
          r.effective_from ?? "",
        ],
  );
  return [header, ...body];
}

export function priceListWhatsAppText(
  rows: readonly PriceRow[],
  opts: { brand?: string; on: string; canSeeDealer: boolean },
): string {
  const lines: string[] = [
    `Firoza Enterprise price list${opts.brand ? ` — ${opts.brand}` : ""} (${opts.on})`,
  ];
  let lastBrand = "";
  for (const r of rows) {
    if (r.brand !== lastBrand) {
      lines.push("", r.brand);
      lastBrand = r.brand;
    }
    const parts = [priceLabel(r)];
    if (opts.canSeeDealer && r.dealer_price !== null)
      parts.push(`Dealer ৳${r.dealer_price.toLocaleString("en-IN")}`);
    if (r.retailer_price !== null)
      parts.push(`Retailer ৳${r.retailer_price.toLocaleString("en-IN")}`);
    if (r.retail_price !== null) parts.push(`Retail ৳${r.retail_price.toLocaleString("en-IN")}`);
    lines.push(parts.join(" · "));
  }
  return lines.join("\n");
}

// ------------------------------------------------------------------ RPCs
const db = supabase as unknown as {
  rpc: (
    name: string,
    args?: Record<string, unknown>,
  ) => Promise<{ data: unknown; error: Error | null }>;
};

async function rpc<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw error;
  return data as T;
}

export async function fetchPriceList(on?: string, brand?: string): Promise<PriceListResult> {
  const raw = await rpc<{
    on: string;
    can_see_dealer: boolean;
    can_manage: boolean;
    rows: RawPriceRow[];
  }>("get_price_list", {
    _on: on ?? null,
    _brand: brand ?? null,
  });
  return {
    on: String(raw.on),
    can_see_dealer: Boolean(raw.can_see_dealer),
    can_manage: Boolean(raw.can_manage),
    rows: (raw.rows ?? []).map(normalizePriceRow),
  };
}

export function fetchPriceHistory(productId: string): Promise<PriceHistoryRow[]> {
  return rpc("price_history", { _product: productId });
}

export function fetchPriceAlerts(): Promise<Record<string, unknown>> {
  return rpc("price_alerts");
}

export type PriceRegisterRow = {
  effective_from: string;
  brand: string;
  model: string;
  variant: string | null;
  old_dealer_price: number | null;
  dealer_price: number | null;
  old_retailer_price: number | null;
  retailer_price: number;
  old_retail_price: number | null;
  retail_price: number;
  reason: string | null;
  created_by_name: string | null;
  source: string;
};
export function fetchPriceRegister(from: string, to: string): Promise<PriceRegisterRow[]> {
  return rpc("price_change_register", { _from: from, _to: to });
}

export type StockValuationRow = {
  brand: string;
  imei_qty: number;
  imei_value: number;
  accessory_qty: number;
  accessory_value: number;
  total_value: number;
};
export function fetchStockValuation(): Promise<StockValuationRow[]> {
  return rpc("stock_valuation_at_dealer_price");
}

export function setProductPrice(input: {
  productId: string;
  dealer: number;
  retailer: number;
  retail: number;
  min: number | null;
  effectiveFrom: string;
  reason: string;
}): Promise<{ price_id: string; protection: ProtectionFigures }> {
  return rpc("set_product_price", {
    _product: input.productId,
    _dealer: input.dealer,
    _retailer: input.retailer,
    _retail: input.retail,
    _min: input.min,
    _effective_from: input.effectiveFrom,
    _reason: input.reason || null,
  });
}

export function bulkImportPrices(input: {
  rows: PriceImportRow[];
  effectiveFrom: string;
  reason: string;
  dryRun: boolean;
}): Promise<{
  dry_run: boolean;
  ok: number;
  errors: number;
  applied: number;
  results: {
    row: number;
    brand: string;
    model: string;
    variant: string | null;
    ok: boolean;
    error?: string;
    old_dealer_price?: number | null;
    dealer_price?: number | null;
    old_retailer_price?: number | null;
    retailer_price?: number | null;
    old_retail_price?: number | null;
    retail_price?: number | null;
  }[];
}> {
  return rpc("bulk_import_prices", {
    _rows: input.rows,
    _effective_from: input.effectiveFrom,
    _reason: input.reason || null,
    _dry_run: input.dryRun,
  });
}

export function fetchProtectionClaims(): Promise<ProtectionClaim[]> {
  return rpc("list_price_protection_claims");
}

export function createProtectionClaim(priceChangeId: string, note?: string) {
  return rpc<{ id: string; claim_no: string; claim_amount: number }>(
    "create_price_protection_claim",
    { _price_change: priceChangeId, _supplier: null, _note: note ?? null },
  );
}

export function approveProtectionClaim(claimId: string) {
  return rpc("approve_price_protection_claim", { _claim: claimId });
}

export function rejectProtectionClaim(claimId: string, reason: string) {
  return rpc("reject_price_protection_claim", { _claim: claimId, _reason: reason });
}
