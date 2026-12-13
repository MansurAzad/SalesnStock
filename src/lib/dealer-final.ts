/**
 * Dealer House 360 final phases — pure stock/SR report core.
 *
 * Client-safe, no imports beyond the xlsx sheet type: ageing,
 * branch×brand matrix, supplier-wise stock, damage register, low
 * stock, opening-import parsing, SR target progress, commission
 * payout FIFO preview and the Excel sheet builders. The database
 * half is migration 0095; cost fields are optional everywhere so
 * callers without can_see_cost simply never pass them and the
 * sheets omit cost columns entirely.
 */
import type { XlsxSheet } from "@/lib/xlsx";

export type StockCondition = "new" | "used" | "demo" | "good" | "damaged" | "dead";

export type StockItemRow = {
  id: string;
  product_id: string;
  branch_id: string;
  branch_name?: string | null;
  brand: string;
  model: string;
  variant?: string | null;
  sku?: string | null;
  color?: string | null;
  ram?: string | null;
  storage?: string | null;
  imei: string;
  imei2?: string | null;
  status: string;
  supplier_id?: string | null;
  supplier_name?: string | null;
  received_on?: string | null;
  created_at?: string | null;
  condition?: string | null;
  shelf_location?: string | null;
  damage_note?: string | null;
  /** Cost — only present when the caller may see cost (0091/0095). */
  purchase_price?: number | null;
  sale_price?: number | null;
};

export type AccessoryStockRow = {
  id: string;
  product_id: string;
  branch_id: string;
  branch_name?: string | null;
  brand: string;
  model: string;
  variant?: string | null;
  sku?: string | null;
  qty_on_hand: number;
  qty_damaged: number;
  /** Cost — only via accessory_costs() for can_see_cost roles. */
  avg_cost?: number | null;
  sale_price?: number | null;
  min_stock?: number | null;
};

export type ProductRow = {
  id: string;
  brand: string;
  model: string;
  variant?: string | null;
  kind: string;
  branch_id?: string | null;
  min_stock?: number | null;
  sale_price?: number | null;
};

const round2 = (x: number) => Math.round(x * 100) / 100;
const num = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Whole days between a received date and as-of (never negative). */
export function ageDays(receivedOn: string | null | undefined, asOf: string): number | null {
  if (!receivedOn) return null;
  const a = Date.parse(receivedOn.slice(0, 10) + "T00:00:00Z");
  const b = Date.parse(asOf.slice(0, 10) + "T00:00:00Z");
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.round((b - a) / 86_400_000));
}

export const AGEING_BUCKETS = ["0-30", "31-60", "61-90", "91-180", "180+"] as const;
export type AgeingBucket = (typeof AGEING_BUCKETS)[number];

export function ageingBucket(days: number | null): AgeingBucket | null {
  if (days === null) return null;
  if (days <= 30) return "0-30";
  if (days <= 60) return "31-60";
  if (days <= 90) return "61-90";
  if (days <= 180) return "91-180";
  return "180+";
}

export type AgeingRow = {
  bucket: AgeingBucket;
  qty: number;
  retailValue: number;
  /** null when no item carried a cost (cost-masked caller). */
  costValue: number | null;
};

export function ageingRows(
  items: readonly StockItemRow[],
  asOf: string,
  statuses: readonly string[] = ["in_stock"],
): AgeingRow[] {
  const rows = new Map<AgeingBucket, AgeingRow & { hasCost: boolean }>(
    AGEING_BUCKETS.map((bucket) => [
      bucket,
      { bucket, qty: 0, retailValue: 0, costValue: 0, hasCost: false },
    ]),
  );
  for (const i of items) {
    if (!statuses.includes(i.status)) continue;
    const bucket = ageingBucket(ageDays(i.received_on ?? i.created_at, asOf));
    if (!bucket) continue;
    const r = rows.get(bucket)!;
    r.qty += 1;
    r.retailValue = round2(r.retailValue + num(i.sale_price));
    if (i.purchase_price != null) {
      r.hasCost = true;
      r.costValue = round2((r.costValue ?? 0) + i.purchase_price);
    }
  }
  return [...rows.values()].map(({ hasCost, ...r }) => ({
    ...r,
    costValue: hasCost ? r.costValue : null,
  }));
}

export type BranchBrandMatrix = {
  brands: string[];
  branches: {
    branch_id: string;
    branch_name: string;
    total: number;
    byBrand: Record<string, number>;
  }[];
  grandTotal: number;
};

/** In-stock phone counts per branch × brand. */
export function branchBrandMatrix(
  items: readonly StockItemRow[],
  statuses: readonly string[] = ["in_stock"],
): BranchBrandMatrix {
  const brands = new Set<string>();
  const byBranch = new Map<string, BranchBrandMatrix["branches"][number]>();
  let grandTotal = 0;
  for (const i of items) {
    if (!statuses.includes(i.status)) continue;
    brands.add(i.brand);
    let row = byBranch.get(i.branch_id);
    if (!row) {
      row = {
        branch_id: i.branch_id,
        branch_name: i.branch_name ?? i.branch_id,
        total: 0,
        byBrand: {},
      };
      byBranch.set(i.branch_id, row);
    }
    row.byBrand[i.brand] = (row.byBrand[i.brand] ?? 0) + 1;
    row.total += 1;
    grandTotal += 1;
  }
  return {
    brands: [...brands].sort((a, b) => a.localeCompare(b)),
    branches: [...byBranch.values()].sort((a, b) => a.branch_name.localeCompare(b.branch_name)),
    grandTotal,
  };
}

export type SupplierStockRow = {
  supplier_id: string | null;
  supplier_name: string;
  qty: number;
  damagedQty: number;
  retailValue: number;
  costValue: number | null;
  oldestReceivedOn: string | null;
};

export function supplierWiseStock(items: readonly StockItemRow[]): SupplierStockRow[] {
  const map = new Map<string, SupplierStockRow & { hasCost: boolean }>();
  for (const i of items) {
    if (i.status !== "in_stock" && i.status !== "damaged") continue;
    const key = i.supplier_id ?? `name:${i.supplier_name ?? ""}`;
    let r = map.get(key);
    if (!r) {
      r = {
        supplier_id: i.supplier_id ?? null,
        supplier_name: i.supplier_name ?? "—",
        qty: 0,
        damagedQty: 0,
        retailValue: 0,
        costValue: 0,
        hasCost: false,
        oldestReceivedOn: null,
      };
      map.set(key, r);
    }
    if (i.status === "damaged") r.damagedQty += 1;
    else r.qty += 1;
    r.retailValue = round2(r.retailValue + num(i.sale_price));
    if (i.purchase_price != null) {
      r.hasCost = true;
      r.costValue = round2((r.costValue ?? 0) + i.purchase_price);
    }
    const received = i.received_on?.slice(0, 10) ?? null;
    if (received && (!r.oldestReceivedOn || received < r.oldestReceivedOn)) {
      r.oldestReceivedOn = received;
    }
  }
  return [...map.values()]
    .map(({ hasCost, ...r }) => ({ ...r, costValue: hasCost ? r.costValue : null }))
    .sort((a, b) => b.qty + b.damagedQty - (a.qty + a.damagedQty));
}

export type DamageRow = {
  id: string;
  imei: string;
  label: string;
  branch_id: string;
  branch_name: string;
  status: string;
  condition: string | null;
  damage_note: string | null;
  shelf_location: string | null;
  received_on: string | null;
  age_days: number | null;
  costValue: number | null;
};

/** Damaged phones: status/condition damaged or a damage note. */
export function damageRegister(items: readonly StockItemRow[], asOf: string): DamageRow[] {
  return items
    .filter(
      (i) =>
        i.status === "damaged" ||
        i.condition === "damaged" ||
        i.condition === "dead" ||
        Boolean(i.damage_note?.trim()),
    )
    .map((i) => ({
      id: i.id,
      imei: i.imei,
      label: [i.brand, i.model, i.variant].filter(Boolean).join(" "),
      branch_id: i.branch_id,
      branch_name: i.branch_name ?? i.branch_id,
      status: i.status,
      condition: i.condition ?? null,
      damage_note: i.damage_note ?? null,
      shelf_location: i.shelf_location ?? null,
      received_on: i.received_on?.slice(0, 10) ?? null,
      age_days: ageDays(i.received_on ?? i.created_at, asOf),
      costValue: i.purchase_price ?? null,
    }))
    .sort((a, b) => (b.age_days ?? -1) - (a.age_days ?? -1));
}

export type LowStockRow = {
  product_id: string;
  label: string;
  kind: string;
  branch_id: string | null;
  branch_name: string;
  qty: number;
  min_stock: number;
  shortage: number;
};

/**
 * Products at/below min_stock. Phones count in_stock IMEIs per
 * product+branch, accessories qty_on_hand; a min_stock product with
 * no stock anywhere still appears once (branch null, qty 0).
 */
export function lowStockRows(
  products: readonly ProductRow[],
  items: readonly StockItemRow[],
  accessory: readonly AccessoryStockRow[] = [],
): LowStockRow[] {
  const qty = new Map<string, { branch_id: string; branch_name: string; qty: number }>();
  const add = (productId: string, branchId: string, branchName: string, n: number) => {
    const key = `${productId}|${branchId}`;
    const cur = qty.get(key) ?? { branch_id: branchId, branch_name: branchName, qty: 0 };
    cur.qty += n;
    qty.set(key, cur);
  };
  for (const i of items) {
    if (i.status === "in_stock") {
      add(i.product_id, i.branch_id, i.branch_name ?? i.branch_id, 1);
    }
  }
  for (const a of accessory) {
    add(a.product_id, a.branch_id, a.branch_name ?? a.branch_id, a.qty_on_hand);
  }
  const rows: LowStockRow[] = [];
  for (const p of products) {
    const min = p.min_stock ?? 0;
    if (min <= 0) continue;
    const label = [p.brand, p.model, p.variant].filter(Boolean).join(" ");
    const entries = [...qty.entries()]
      .filter(([key]) => key.startsWith(`${p.id}|`))
      .map(([, v]) => v);
    if (entries.length === 0) {
      rows.push({
        product_id: p.id,
        label,
        kind: p.kind,
        branch_id: p.branch_id ?? null,
        branch_name: "—",
        qty: 0,
        min_stock: min,
        shortage: min,
      });
      continue;
    }
    for (const e of entries) {
      if (e.qty <= min) {
        rows.push({
          product_id: p.id,
          label,
          kind: p.kind,
          branch_id: e.branch_id,
          branch_name: e.branch_name,
          qty: e.qty,
          min_stock: min,
          shortage: min - e.qty,
        });
      }
    }
  }
  return rows.sort((a, b) => b.shortage - a.shortage || a.label.localeCompare(b.label));
}

/* ------------------------------------------------ opening import */

export type OpeningImportRow = {
  imei: string;
  imei2: string | null;
  product_id: string | null;
  brand: string | null;
  model: string | null;
  variant: string | null;
  sku: string | null;
  color: string | null;
  ram: string | null;
  storage: string | null;
  purchase_price: number | null;
  supplier_id: string | null;
  supplier: string | null;
  received_on: string | null;
  condition: string | null;
  shelf_location: string | null;
  damage_note: string | null;
  status: string | null;
};

const HEADER_ALIASES: Record<string, keyof OpeningImportRow> = {
  imei: "imei",
  imei1: "imei",
  imei2: "imei2",
  product_id: "product_id",
  productid: "product_id",
  brand: "brand",
  model: "model",
  variant: "variant",
  sku: "sku",
  barcode: "sku",
  color: "color",
  colour: "color",
  ram: "ram",
  storage: "storage",
  rom: "storage",
  purchase_price: "purchase_price",
  cost: "purchase_price",
  price: "purchase_price",
  supplier_id: "supplier_id",
  supplier: "supplier",
  received_on: "received_on",
  received: "received_on",
  date: "received_on",
  condition: "condition",
  shelf_location: "shelf_location",
  shelf: "shelf_location",
  location: "shelf_location",
  damage_note: "damage_note",
  damage: "damage_note",
  status: "status",
};

function splitDelimited(line: string, delim: string): string[] {
  const cells: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delim) {
      cells.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function normalizeDate(v: string): string | null {
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(v);
  if (iso) {
    return `${iso[1]}-${iso[2]!.padStart(2, "0")}-${iso[3]!.padStart(2, "0")}`;
  }
  const dmy = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(v);
  if (dmy) {
    return `${dmy[3]}-${dmy[2]!.padStart(2, "0")}-${dmy[1]!.padStart(2, "0")}`;
  }
  return null;
}

/**
 * Parse pasted opening stock (CSV or TSV, header row required).
 * product_id is required by the RPC; rows may instead carry
 * brand+model for the caller to resolve to a product first — a row
 * with neither is an error. Duplicate IMEIs (incl. imei2 collisions)
 * are errors here and reject the whole batch server-side too.
 */
export function parseOpeningImport(text: string): {
  rows: OpeningImportRow[];
  errors: { line: number; message: string }[];
} {
  const rows: OpeningImportRow[] = [];
  const errors: { line: number; message: string }[] = [];
  const lines = text.split(/\r?\n/);
  const firstData = lines.findIndex((l) => l.trim() !== "");
  if (firstData === -1) return { rows, errors: [{ line: 1, message: "Nothing to import" }] };
  const delim = lines[firstData]!.includes("\t") ? "\t" : ",";
  const header = splitDelimited(lines[firstData]!, delim).map(
    (h) => HEADER_ALIASES[h.toLowerCase().replace(/[\s-]+/g, "_")] ?? null,
  );
  if (!header.includes("imei")) {
    return {
      rows,
      errors: [{ line: firstData + 1, message: "Header row must include an imei column" }],
    };
  }
  const seen = new Set<string>();
  for (let li = firstData + 1; li < lines.length; li += 1) {
    const raw = lines[li]!;
    if (!raw.trim()) continue;
    const cells = splitDelimited(raw, delim);
    const row: OpeningImportRow = {
      imei: "",
      imei2: null,
      product_id: null,
      brand: null,
      model: null,
      variant: null,
      sku: null,
      color: null,
      ram: null,
      storage: null,
      purchase_price: null,
      supplier_id: null,
      supplier: null,
      received_on: null,
      condition: null,
      shelf_location: null,
      damage_note: null,
      status: null,
    };
    let bad = false;
    header.forEach((field, ci) => {
      if (!field) return;
      const v = (cells[ci] ?? "").trim();
      if (!v) return;
      if (field === "purchase_price") {
        const price = Number(v.replace(/,/g, ""));
        if (!Number.isFinite(price) || price < 0) {
          errors.push({ line: li + 1, message: `Invalid purchase price "${v}"` });
          bad = true;
        } else row.purchase_price = price;
      } else if (field === "received_on") {
        const d = normalizeDate(v);
        if (!d) {
          errors.push({ line: li + 1, message: `Invalid received date "${v}"` });
          bad = true;
        } else row.received_on = d;
      } else if (field === "condition") {
        const c = v.toLowerCase();
        if (!["new", "used", "demo", "good", "damaged", "dead"].includes(c)) {
          errors.push({ line: li + 1, message: `Invalid condition "${v}"` });
          bad = true;
        } else row.condition = c;
      } else if (field === "status") {
        const st = v.toLowerCase();
        if (!["in_stock", "damaged"].includes(st)) {
          errors.push({ line: li + 1, message: `Opening status must be in_stock or damaged` });
          bad = true;
        } else row.status = st;
      } else {
        (row[field] as string | null) = v;
      }
    });
    if (!row.imei) {
      errors.push({ line: li + 1, message: "IMEI missing" });
      continue;
    }
    if (!row.product_id && !(row.brand && row.model)) {
      errors.push({
        line: li + 1,
        message: `IMEI ${row.imei}: product_id (or brand + model) required`,
      });
      bad = true;
    }
    for (const imei of [row.imei, row.imei2]) {
      if (!imei) continue;
      if (seen.has(imei)) {
        errors.push({ line: li + 1, message: `Duplicate IMEI ${imei}` });
        bad = true;
      }
      seen.add(imei);
    }
    if (row.imei2 && row.imei2 === row.imei) {
      errors.push({ line: li + 1, message: "IMEI and IMEI2 cannot be the same" });
      bad = true;
    }
    if (!bad) rows.push(row);
  }
  return { rows, errors };
}

/* ------------------------------------------------------------- SR */

export function targetProgress(
  collected: number,
  target: number,
): { pct: number | null; remaining: number; achieved: boolean } {
  return {
    pct: target > 0 ? Math.round((collected * 1000) / target) / 10 : null,
    remaining: round2(Math.max(target - collected, 0)),
    achieved: target > 0 && collected >= target,
  };
}

export type AccrualRow = {
  id: string;
  amount: number;
  paid_amount?: number | null;
  status: string;
  created_at?: string | null;
};

/** FIFO preview of a commission payout (mirrors 0095 apply). */
export function payoutPreview(
  accruals: readonly AccrualRow[],
  amount: number,
): {
  allocations: { accrual_id: string; amount: number; fullyPaid: boolean }[];
  totalAccrued: number;
  remainingAfter: number;
  exceeds: boolean;
} {
  const open = accruals
    .filter((a) => a.status === "accrued" && a.amount > num(a.paid_amount))
    .slice()
    .sort(
      (a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? "") || a.id.localeCompare(b.id),
    );
  const totalAccrued = round2(open.reduce((sum, a) => sum + (a.amount - num(a.paid_amount)), 0));
  const allocations: { accrual_id: string; amount: number; fullyPaid: boolean }[] = [];
  let remaining = amount;
  for (const a of open) {
    if (remaining <= 0) break;
    const due = round2(a.amount - num(a.paid_amount));
    const take = round2(Math.min(due, remaining));
    allocations.push({
      accrual_id: a.id,
      amount: take,
      fullyPaid: take >= due,
    });
    remaining = round2(remaining - take);
  }
  return {
    allocations,
    totalAccrued,
    remainingAfter: round2(totalAccrued - Math.min(amount, totalAccrued)),
    exceeds: amount > totalAccrued,
  };
}

/* ---------------------------------------------------------- sheets */

export function stockSheets(input: {
  items: readonly StockItemRow[];
  accessory?: readonly AccessoryStockRow[];
  products?: readonly ProductRow[];
  asOf: string;
  includeCost: boolean;
}): XlsxSheet[] {
  const { items, asOf, includeCost } = input;
  const accessory = input.accessory ?? [];
  const matrix = branchBrandMatrix(items);
  const ageing = ageingRows(items, asOf);
  const supplier = supplierWiseStock(items);
  const damage = damageRegister(items, asOf);
  const low = lowStockRows(input.products ?? [], items, accessory);

  const branchBrand: XlsxSheet = {
    name: "Branch x Brand",
    headerRow: 1,
    rows: [
      ["Branch", ...matrix.brands, "Total"],
      ...matrix.branches.map((b) => [
        b.branch_name,
        ...matrix.brands.map((br) => b.byBrand[br] ?? 0),
        b.total,
      ]),
      [
        "Total",
        ...matrix.brands.map((br) =>
          matrix.branches.reduce((sum, b) => sum + (b.byBrand[br] ?? 0), 0),
        ),
        matrix.grandTotal,
      ],
    ],
  };
  const ageingSheet: XlsxSheet = {
    name: "Ageing",
    headerRow: 1,
    rows: [
      ["Age (days)", "Qty", "Retail value", ...(includeCost ? ["Cost value"] : [])],
      ...ageing.map((r) => [
        r.bucket,
        r.qty,
        r.retailValue,
        ...(includeCost ? [r.costValue ?? 0] : []),
      ]),
    ],
  };
  const supplierSheet: XlsxSheet = {
    name: "Supplier wise",
    headerRow: 1,
    rows: [
      [
        "Supplier",
        "Qty",
        "Damaged",
        "Retail value",
        ...(includeCost ? ["Cost value"] : []),
        "Oldest received",
      ],
      ...supplier.map((r) => [
        r.supplier_name,
        r.qty,
        r.damagedQty,
        r.retailValue,
        ...(includeCost ? [r.costValue ?? 0] : []),
        r.oldestReceivedOn ?? "",
      ]),
    ],
  };
  const damageSheet: XlsxSheet = {
    name: "Damage register",
    headerRow: 1,
    rows: [
      [
        "IMEI",
        "Product",
        "Branch",
        "Status",
        "Condition",
        "Damage note",
        "Shelf",
        "Received",
        "Age (days)",
        ...(includeCost ? ["Cost"] : []),
      ],
      ...damage.map((r) => [
        r.imei,
        r.label,
        r.branch_name,
        r.status,
        r.condition ?? "",
        r.damage_note ?? "",
        r.shelf_location ?? "",
        r.received_on ?? "",
        r.age_days ?? "",
        ...(includeCost ? [r.costValue ?? ""] : []),
      ]),
    ],
  };
  const lowSheet: XlsxSheet = {
    name: "Low stock",
    headerRow: 1,
    rows: [
      ["Product", "Kind", "Branch", "Qty", "Min stock", "Shortage"],
      ...low.map((r) => [r.label, r.kind, r.branch_name, r.qty, r.min_stock, r.shortage]),
    ],
  };
  const accessorySheet: XlsxSheet = {
    name: "Accessory stock",
    headerRow: 1,
    rows: [
      [
        "Product",
        "SKU",
        "Branch",
        "Qty on hand",
        "Qty damaged",
        "Sale price",
        ...(includeCost ? ["Avg cost", "Cost value"] : []),
      ],
      ...accessory.map((a) => [
        [a.brand, a.model, a.variant].filter(Boolean).join(" "),
        a.sku ?? "",
        a.branch_name ?? a.branch_id,
        a.qty_on_hand,
        a.qty_damaged,
        a.sale_price ?? "",
        ...(includeCost ? [a.avg_cost ?? "", round2(num(a.avg_cost) * a.qty_on_hand)] : []),
      ]),
    ],
  };
  return [branchBrand, ageingSheet, supplierSheet, damageSheet, lowSheet, accessorySheet];
}
