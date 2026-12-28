// Dealer House 360 final phases: pure stock/SR helpers (dealer-final)
// + migration 0095 contract (tables, RLS/cost masking, RPC signatures
// incl. the UI-shaped wrappers, backup allowlist 67 / schema 95).
import { describe, expect, it } from "vitest";
import {
  ageDays,
  ageingBucket,
  ageingRows,
  branchBrandMatrix,
  damageRegister,
  lowStockRows,
  parseOpeningImport,
  payoutPreview,
  stockSheets,
  supplierWiseStock,
  targetProgress,
  type AccessoryStockRow,
  type StockItemRow,
} from "@/lib/dealer-final";
import { BACKUP_SCHEMA_VERSION, BACKUP_TABLES, RESET_SCOPE_TABLES } from "@/lib/admin-backup";
import mig from "../../drizzle/migrations/0095_stock_sr_final.sql?raw";
import journal from "../../drizzle/migrations/meta/_journal.json";

const item = (p: Partial<StockItemRow>): StockItemRow => ({
  id: "i1",
  product_id: "p1",
  branch_id: "b1",
  branch_name: "Dealer House",
  brand: "Samsung",
  model: "A15",
  imei: "111",
  status: "in_stock",
  supplier_id: "s1",
  supplier_name: "Supplier One",
  received_on: "2026-11-13",
  purchase_price: 15000,
  sale_price: 20000,
  ...p,
});

const accessory: AccessoryStockRow[] = [
  {
    id: "a1",
    product_id: "acc1",
    branch_id: "b1",
    branch_name: "Dealer House",
    brand: "Generic",
    model: "Cover",
    qty_on_hand: 12,
    qty_damaged: 2,
    avg_cost: 250,
    sale_price: 500,
    min_stock: 20,
  },
];

describe("ageing", () => {
  it("ageDays + buckets", () => {
    expect(ageDays("2026-11-13", "2026-12-13")).toBe(30);
    expect(ageDays("2026-12-20", "2026-12-13")).toBe(0);
    expect(ageDays(null, "2026-12-13")).toBeNull();
    expect(ageingBucket(30)).toBe("0-30");
    expect(ageingBucket(31)).toBe("31-60");
    expect(ageingBucket(181)).toBe("180+");
    expect(ageingBucket(null)).toBeNull();
  });

  it("ageingRows sums qty/retail and hides cost when absent", () => {
    const rows = ageingRows(
      [
        item({}),
        item({ id: "i2", imei: "222", received_on: "2026-08-01" }),
        item({ id: "i3", imei: "333", status: "sold" }),
      ],
      "2026-12-13",
    );
    expect(rows.find((r) => r.bucket === "0-30")).toMatchObject({
      qty: 1,
      retailValue: 20000,
      costValue: 15000,
    });
    expect(rows.find((r) => r.bucket === "91-180")?.qty).toBe(1);
    const masked = ageingRows([item({ purchase_price: null })], "2026-12-13");
    expect(masked[0]?.costValue).toBeNull();
  });
});

describe("stock reports", () => {
  const items = [
    item({}),
    item({ id: "i2", imei: "222", brand: "Vivo", model: "Y20" }),
    item({
      id: "i3",
      imei: "333",
      branch_id: "b2",
      branch_name: "Shop A",
      status: "damaged",
      damage_note: "cracked",
      received_on: "2026-10-01",
    }),
  ];

  it("branch x brand matrix counts in-stock only", () => {
    const m = branchBrandMatrix(items);
    expect(m.brands).toEqual(["Samsung", "Vivo"]);
    expect(m.grandTotal).toBe(2);
    expect(m.branches[0]).toMatchObject({ branch_name: "Dealer House", total: 2 });
  });

  it("supplier-wise splits damaged and tracks oldest", () => {
    const rows = supplierWiseStock(items);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      qty: 2,
      damagedQty: 1,
      oldestReceivedOn: "2026-10-01",
      costValue: 45000,
    });
  });

  it("damage register finds status/note damage, oldest first", () => {
    const rows = damageRegister(items, "2026-12-13");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ imei: "333", age_days: 73 });
  });

  it("low stock covers phones, accessories and zero-stock products", () => {
    const rows = lowStockRows(
      [
        { id: "p1", brand: "Samsung", model: "A15", kind: "phone", min_stock: 5 },
        { id: "acc1", brand: "Generic", model: "Cover", kind: "accessory", min_stock: 20 },
        { id: "p9", brand: "Honor", model: "X9", kind: "phone", min_stock: 3 },
        { id: "p10", brand: "itel", model: "A70", kind: "phone", min_stock: 0 },
      ],
      items,
      accessory,
    );
    expect(rows.map((r) => r.product_id)).toEqual(["acc1", "p9", "p1"]);
    expect(rows[0]).toMatchObject({ qty: 12, shortage: 8 });
    expect(rows[1]).toMatchObject({ qty: 0, branch_id: null });
  });

  it("stockSheets: six sheets, cost columns only when allowed", () => {
    const withCost = stockSheets({
      items,
      accessory,
      products: [{ id: "p1", brand: "Samsung", model: "A15", kind: "phone", min_stock: 5 }],
      asOf: "2026-12-13",
      includeCost: true,
    });
    expect(withCost.map((s) => s.name)).toEqual([
      "Branch x Brand",
      "Ageing",
      "Supplier wise",
      "Damage register",
      "Low stock",
      "Accessory stock",
    ]);
    expect(withCost[1]?.rows[0]).toContain("Cost value");
    const masked = stockSheets({ items, accessory, asOf: "2026-12-13", includeCost: false });
    for (const sheet of masked) {
      expect(JSON.stringify(sheet.rows[0])).not.toMatch(/cost/i);
    }
  });
});

describe("opening import parser", () => {
  it("parses CSV with aliases, dates and quoted cells", () => {
    const { rows, errors } = parseOpeningImport(
      [
        "imei,imei2,product_id,cost,received_on,condition,shelf",
        '111,112,prod-1,"15,000",01/11/2026,new,A1',
        "222,,prod-1,14000,2026-11-02,used,B2",
      ].join("\n"),
    );
    expect(errors).toEqual([]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      imei: "111",
      purchase_price: 15000,
      received_on: "2026-11-01",
      shelf_location: "A1",
    });
  });

  it("parses TSV and brand+model rows", () => {
    const { rows, errors } = parseOpeningImport(
      "imei\tbrand\tmodel\tcolor\tram\tstorage\n111\tSamsung\tA15\tBlack\t8GB\t256GB",
    );
    expect(errors).toEqual([]);
    expect(rows[0]).toMatchObject({ brand: "Samsung", product_id: null, ram: "8GB" });
  });

  it("rejects duplicates, missing product and bad values per line", () => {
    const { rows, errors } = parseOpeningImport(
      [
        "imei,product_id,condition",
        "111,prod-1,new",
        "111,prod-1,new",
        "222,,new",
        "333,prod-1,shiny",
      ].join("\n"),
    );
    expect(rows).toHaveLength(1);
    expect(errors.map((e) => e.line)).toEqual([3, 4, 5]);
  });

  it("requires an imei header", () => {
    expect(parseOpeningImport("foo,bar\n1,2").errors[0]?.message).toMatch(/imei/);
  });
});

describe("SR helpers", () => {
  it("targetProgress", () => {
    expect(targetProgress(30000, 100000)).toEqual({
      pct: 30,
      remaining: 70000,
      achieved: false,
    });
    expect(targetProgress(120000, 100000).achieved).toBe(true);
    expect(targetProgress(10, 0).pct).toBeNull();
  });

  it("payoutPreview is FIFO with part-paid accruals", () => {
    const preview = payoutPreview(
      [
        { id: "a2", amount: 2000, paid_amount: 0, status: "accrued", created_at: "2026-12-02" },
        { id: "a1", amount: 1000, paid_amount: 400, status: "accrued", created_at: "2026-12-01" },
        { id: "a3", amount: 500, paid_amount: 500, status: "paid", created_at: "2026-11-01" },
        { id: "a4", amount: 700, paid_amount: 0, status: "void", created_at: "2026-11-02" },
      ],
      1500,
    );
    expect(preview.totalAccrued).toBe(2600);
    expect(preview.allocations).toEqual([
      { accrual_id: "a1", amount: 600, fullyPaid: true },
      { accrual_id: "a2", amount: 900, fullyPaid: false },
    ]);
    expect(preview.remainingAfter).toBe(1100);
    expect(preview.exceeds).toBe(false);
    expect(payoutPreview([], 1).exceeds).toBe(true);
  });
});

describe("0095 migration contract", () => {
  const sql = mig.toLowerCase();

  it("journal idx 95 after 94, backup 67 tables / schema 95", () => {
    const entries = (journal as { entries: { idx: number; tag: string }[] }).entries;
    const at = entries.findIndex((e) => e.idx === 95);
    expect(entries[at]).toMatchObject({ idx: 95, tag: "0095_stock_sr_final" });
    expect(entries[at - 1]).toMatchObject({ idx: 94 });
    expect(BACKUP_SCHEMA_VERSION).toBe(120);
    expect(BACKUP_TABLES).toHaveLength(118);
    for (const t of [
      "accessory_stock",
      "accessory_movements",
      "stock_counts",
      "stock_count_lines",
      "sr_collection_targets",
      "sr_commission_payouts",
    ]) {
      expect(BACKUP_TABLES).toContain(t);
      expect(sql).toContain(`create table if not exists public.${t}`);
      // every reset scope clears the new tables
      expect(RESET_SCOPE_TABLES.operational).toContain(t);
      expect(RESET_SCOPE_TABLES.master).toContain(t);
      expect(RESET_SCOPE_TABLES.factory).toContain(t);
    }
    // payouts inserted before accruals (payout_id FK)
    expect(BACKUP_TABLES.indexOf("sr_commission_payouts")).toBeLessThan(
      BACKUP_TABLES.indexOf("sr_commission_accruals"),
    );
    expect(sql).toContain("backup allowlist is not 67 tables");
  });

  it("stock fields + cost masking + RLS", () => {
    for (const col of ["sku", "color", "ram", "storage"]) {
      expect(sql).toContain(`add column if not exists ${col} text`);
    }
    for (const col of [
      "supplier_id",
      "received_on",
      "condition",
      "shelf_location",
      "damage_note",
    ]) {
      expect(sql).toContain(col);
    }
    expect(sql).toContain("grant select (sku, color, ram, storage)");
    // avg_cost / unit_cost never in a client SELECT grant
    expect(sql).not.toMatch(/grant select \([^)]*avg_cost/);
    expect(sql).not.toMatch(/grant select \([^)]*unit_cost/);
    expect(sql).toContain("public.accessory_costs(_ids uuid[])");
    expect(sql).toContain("can_see_cost(auth.uid())");
    expect(sql).toContain('create policy "read accessory stock"');
    expect(sql).toContain('create policy "read sr payouts"');
    expect(sql).toContain("sr_user_id = auth.uid()");
  });

  it("RPC signatures incl. UI-shaped wrappers", () => {
    for (const sig of [
      "update_inventory_item_360(\n  _item uuid, _patch jsonb, _reason text)",
      "update_inventory_item_360(\n  _item_id uuid, _imei text",
      "import_opening_stock(\n  _branch uuid, _rows jsonb, _reason text)",
      "import_opening_stock(\n  _branch_id uuid, _supplier_id uuid, _received_on date",
      "merge_products_360(\n  _source_id uuid, _target_id uuid, _reason text)",
      "record_accessory_movement(\n  _product_id uuid, _branch_id uuid, _kind text, _qty integer,\n  _unit_cost numeric, _sale_price numeric, _to_branch_id uuid",
      "record_accessory_movement(\n  _product_id uuid, _branch_id uuid, _kind text, _qty integer,\n  _to_branch_id uuid, _moved_on date, _note text)",
      "reverse_accessory_movement(\n  _movement_id uuid, _reason text)",
      "reverse_stock_movement(\n  _movement_id uuid, _source text, _reason text)",
      "create_stock_count(\n  _branch_id uuid, _note text)",
      "set_stock_count_line(\n  _count_id uuid, _product_id uuid, _counted_qty integer, _note text)",
      "record_stock_count_line(\n  _count_id uuid, _item_id uuid, _product_id uuid, _imei text",
      "approve_stock_count(\n  _count_id uuid, _reason text default null)",
      "set_sr_collection_target(\n  _sr_user_id uuid, _month date, _target_amount numeric)",
      "set_sr_target(\n  _sr_user_id uuid, _month text, _target_amount numeric, _note text)",
      "record_sr_commission_payout(\n  _sr_user_id uuid, _amount numeric, _method text, _paid_on date,\n  _period text, _note text)",
      "update_sr_commission_payout(\n  _id uuid, _amount numeric, _method text, _paid_on date,\n  _period text, _note text)",
      "update_sr_commission_payout(\n  _id uuid, _sr_user_id uuid, _amount numeric, _method text",
      "delete_sr_commission_payout(\n  _id uuid, _reason text)",
      "sr_worklist(_today date)",
    ]) {
      expect(sql, sig).toContain(sig.toLowerCase());
    }
  });

  it("accounting rules are in the SQL", () => {
    expect(sql).toContain("'accessory sale'");
    expect(sql).toContain("'sr commission'");
    expect(sql).toContain("duplicate imei % inside the import file");
    expect(sql).toContain("whole import rejected");
    expect(sql).toContain("exceeds accrued unpaid commission");
    expect(sql).toContain("accessory stock cannot go below zero");
    expect(sql).toContain("_kind = 'adjust'");
    expect(sql).toContain("status in ('accrued', 'paid', 'void')");
  });
});
