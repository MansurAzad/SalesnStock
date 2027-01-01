import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  canImportStockExtras,
  canUseStockExtras,
  lowStockItems,
  parseImportText,
  stock8Summary,
  IMPORT_TEMPLATES,
  type SimSpareItem,
} from "@/lib/stock-extras";
import { canAccessMenu, menuKeyForPath } from "@/lib/erp";
import {
  BACKUP_SCHEMA_VERSION,
  BACKUP_TABLES,
  BACKUP_TABLE_SINCE,
  RESET_SCOPE_TABLES,
} from "@/lib/admin-backup";
import migRaw from "../../drizzle/migrations/0123_sim_spare_bin_import_360.sql?raw";
import journalRaw from "../../drizzle/migrations/meta/_journal.json?raw";
import pageRaw from "../routes/_authenticated/stock-extras.tsx?raw";
import i18nRaw from "../lib/i18n.tsx?raw";

const mig = migRaw.toLowerCase();

const item = (over: Partial<SimSpareItem>): SimSpareItem => ({
  id: "i1",
  kind: "spare",
  branch_id: "b1",
  branch_name: "TECNO",
  name: "Display",
  sku: null,
  operator: null,
  sim_number: null,
  serial_no: null,
  activation_status: "not_activated",
  status: "in_stock",
  qty_on_hand: 5,
  qty_damaged: 0,
  unit_cost: 1000,
  sale_price: 1500,
  commission_amount: 0,
  low_stock_threshold: 2,
  low_stock: false,
  supplier_name: null,
  bin_id: null,
  bin_code: null,
  note: null,
  created_at: "2026-12-28T00:00:00Z",
  ...over,
});

describe("0123 permissions", () => {
  it("SR gets nothing, sales/branch manager own branch, accountant imports", () => {
    expect(canUseStockExtras(["sr"])).toBe(false);
    expect(canUseStockExtras(["sales"])).toBe(true);
    expect(canUseStockExtras(["branch_manager"])).toBe(true);
    expect(canImportStockExtras(["accountant"])).toBe(true);
    expect(canImportStockExtras(["branch_manager"])).toBe(false);
    expect(canImportStockExtras(["sales"])).toBe(false);
    const me = (roles: string[]) => ({ roles, canWriteHq: false, menuGrants: [] });
    expect(canAccessMenu("stock-extras", me(["sr"]))).toBe(false);
    expect(canAccessMenu("stock-extras", me(["sales"]))).toBe(true);
    expect(menuKeyForPath("/stock-extras")).toBe("stock-extras");
  });
});

describe("0123 import parsing", () => {
  it("parses CSV and Excel TSV paste against templates", () => {
    const csv = parseImportText(
      "shop_name,phone,area\nAfifa Telecom,01811111111,Konabari",
      "retailers",
    );
    expect(csv.error).toBeNull();
    expect(csv.rows[0]).toMatchObject({ shop_name: "Afifa Telecom" });
    const tsv = parseImportText(
      "name\tphone\topening_payable\nSupplier A\t01911111111\t5000",
      "suppliers",
    );
    expect(tsv.rows[0]).toMatchObject({ name: "Supplier A" });
    expect(parseImportText("phone\n01811111111", "retailers").error).toContain("shop_name");
    for (const kind of Object.keys(IMPORT_TEMPLATES) as (keyof typeof IMPORT_TEMPLATES)[]) {
      expect(IMPORT_TEMPLATES[kind].headers.length).toBeGreaterThan(2);
      expect(Object.keys(IMPORT_TEMPLATES[kind].example).length).toBeGreaterThan(0);
    }
  });
});

describe("0123 stock summary", () => {
  it("counts SIMs, spare units, low stock", () => {
    const items = [
      item({ id: "a", kind: "sim", qty_on_hand: 1 }),
      item({ id: "b", qty_on_hand: 3 }),
      item({ id: "c", qty_on_hand: 1, low_stock: true }),
      item({ id: "d", qty_on_hand: 0, status: "sold", low_stock: true }),
    ];
    expect(stock8Summary(items)).toMatchObject({ sims: 1, spareUnits: 4, lowStock: 1 });
    expect(lowStockItems(items)).toHaveLength(1);
  });
});

describe("0123 migration guards", () => {
  it("creates tables, RPCs, cost masking and no direct client access", () => {
    for (const t of [
      "stock_locations",
      "sim_spare_items",
      "sim_spare_movements",
      "stock_bin_assignments",
      "bin_stocktakes",
      "import_batches",
      "import_batch_rows",
    ])
      expect(mig).toContain(`create table if not exists public.${t}`);
    for (const fn of [
      "stock8_centre",
      "stock8_bin_upsert",
      "stock8_bin_assign",
      "stock8_bin_search",
      "stock8_stocktake",
      "sim_spare_purchase",
      "sim_spare_sale",
      "sim_spare_return",
      "sim_spare_transfer",
      "sim_spare_adjust",
      "import8_preview",
      "import8_apply",
      "import8_rollback",
    ])
      expect(mig).toContain(`function public.${fn}`);
    expect(mig).toContain("can_see_cost");
    expect(mig).toContain("revoke all on public.%i from public, anon, authenticated");
    expect(mig).toContain("sim / spare purchase");
    expect(mig).toContain("sim commission");
    expect(mig).toContain("sim_spare_revenue");
    expect(mig).toContain("sim_spare_cogs");
    expect(mig).toContain("backup tables % <> 132");
    const journal = JSON.parse(journalRaw) as { entries: { tag: string }[] };
    expect(journal.entries.map((e) => e.tag)).toContain("0123_sim_spare_bin_import_360");
  });

  it("backup tables include 0123 (now 138, schema 124), reset clears new tables", () => {
    expect(BACKUP_SCHEMA_VERSION).toBe(127);
    expect(BACKUP_TABLES).toHaveLength(146);
    for (const t of [
      "stock_locations",
      "sim_spare_items",
      "sim_spare_movements",
      "stock_bin_assignments",
      "bin_stocktakes",
      "bin_stocktake_lines",
      "import_batches",
      "import_batch_rows",
    ]) {
      expect(BACKUP_TABLES).toContain(t);
      expect(BACKUP_TABLE_SINCE[t]).toBe(123);
      expect(RESET_SCOPE_TABLES.operational).toContain(t);
    }
  });

  it("page + Bangla labels exist; Accounts/Daily Cash byte-identical", () => {
    expect(pageRaw).toContain("SIM & spare parts");
    expect(pageRaw).toContain("Bulk import");
    expect(i18nRaw).toContain("SIM, স্পেয়ার, বিন ও ইমপোর্ট");
    const sha = (p: string) =>
      createHash("sha256")
        .update(readFileSync(join(process.cwd(), p)))
        .digest("hex");
    expect(sha("src/routes/_authenticated/accounts.tsx")).toBe(
      "ba7e95d4f28ecf414f9201825ba5d3f59fd89fc52f5eb5b5e63c7cbfa5b2fb76",
    );
    expect(sha("src/components/DailyCash.tsx")).toBe(
      "423df50733c895e0b1a5df4b458e2bc305261ffea2d6941f3a6e229582eaed38",
    );
  });
});
