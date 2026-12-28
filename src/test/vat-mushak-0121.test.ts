import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  calcVat,
  canManageVat,
  canViewVat,
  isVatReadOnly,
  mushakInvoices,
  shapeVatCentre,
  vatExcelSheets,
  vatLedgerRows,
  vatReturnSummary,
  type VatEntry,
} from "@/lib/vat-mushak";
import { canAccessMenu, menuKeyForPath } from "@/lib/erp";
import {
  BACKUP_SCHEMA_VERSION,
  BACKUP_TABLES,
  BACKUP_TABLE_SINCE,
  RESET_SCOPE_TABLES,
} from "@/lib/admin-backup";
import mig121Raw from "../../drizzle/migrations/0121_vat_mushak_360.sql?raw";
import journalRaw from "../../drizzle/migrations/meta/_journal.json?raw";
import pageRaw from "../routes/_authenticated/vat-mushak.tsx?raw";
import i18nRaw from "../lib/i18n.tsx?raw";

const mig = mig121Raw.toLowerCase();

const entry = (over: Partial<VatEntry>): VatEntry => ({
  id: "e1",
  entry_date: "2026-12-01",
  direction: "output",
  source_type: "sale",
  source_kind: "cash",
  source_id: "s1",
  branch_id: "b1",
  branch_name: "TECNO Konabari",
  mushak_no: "M63-202612-000001",
  invoice_no: "INV-1",
  party_name: "Buyer",
  party_bin: null,
  party_address: null,
  description: "TECNO Spark",
  brand: "TECNO",
  category: "phone",
  qty: 1,
  taxable_value: 10000,
  rate_pct: 15,
  treatment: "standard",
  vat_amount: 1500,
  total_value: 11500,
  price_mode: "exclusive",
  note: null,
  created_at: "2026-12-01T00:00:00Z",
  ...over,
});

describe("0121 VAT math", () => {
  it("inclusive keeps the existing customer total unchanged", () => {
    // A ৳11,500 shelf price at 15% inclusive: VAT is inside it.
    expect(calcVat(11500, 15, "standard", "inclusive")).toEqual({
      taxable: 10000,
      vat: 1500,
      total: 11500,
    });
    expect(calcVat(10000, 15, "standard", "inclusive").total).toBe(10000);
  });

  it("exclusive adds VAT on top in the ledger only", () => {
    expect(calcVat(10000, 15, "standard", "exclusive")).toEqual({
      taxable: 10000,
      vat: 1500,
      total: 11500,
    });
    expect(calcVat(10000, 5, "reduced", "exclusive").vat).toBe(500);
  });

  it("zero-rated and exempt charge no VAT", () => {
    expect(calcVat(10000, 0, "zero", "inclusive")).toEqual({
      taxable: 10000,
      vat: 0,
      total: 10000,
    });
    expect(calcVat(10000, 15, "exempt", "exclusive").vat).toBe(0);
  });

  it("monthly return: output - input = payable, excess input carried", () => {
    const rows = [
      entry({ id: "o1", vat_amount: 1500, taxable_value: 10000 }),
      entry({
        id: "i1",
        direction: "input",
        source_type: "purchase",
        vat_amount: 900,
        taxable_value: 6000,
        mushak_no: null,
      }),
      entry({
        id: "c1",
        source_type: "credit_note",
        vat_amount: -300,
        taxable_value: -2000,
        mushak_no: "CN-202612-000001",
      }),
      entry({ id: "x1", treatment: "exempt", vat_amount: 0, taxable_value: 4000 }),
    ];
    const s = vatReturnSummary(rows);
    expect(s.outputVat).toBe(1200);
    expect(s.inputVat).toBe(900);
    expect(s.creditNoteVat).toBe(-300);
    expect(s.netVat).toBe(300);
    expect(s.payable).toBe(300);
    expect(s.refundCarried).toBe(0);
    expect(s.exemptValue).toBe(4000);
    const refund = vatReturnSummary([
      entry({ id: "i2", direction: "input", source_type: "purchase", vat_amount: 2000 }),
    ]);
    expect(refund.payable).toBe(0);
    expect(refund.refundCarried).toBe(2000);
  });

  it("ledger running balance is payable-positive", () => {
    const rows = vatLedgerRows([
      entry({ id: "o1", vat_amount: 1500 }),
      entry({
        id: "i1",
        direction: "input",
        source_type: "purchase",
        vat_amount: 900,
        entry_date: "2026-12-02",
      }),
    ]);
    expect(rows.map((r) => r.balance)).toEqual([1500, 600]);
    expect(rows[0]!.credit).toBe(1500);
    expect(rows[1]!.debit).toBe(900);
  });

  it("Mushak 6.3 groups one sale's lines, notes excluded", () => {
    const inv = mushakInvoices([
      entry({ id: "a" }),
      entry({ id: "b", taxable_value: 2000, vat_amount: 300, total_value: 2300 }),
      entry({ id: "c", source_type: "credit_note", mushak_no: "CN-1" }),
      entry({ id: "d", direction: "input", source_type: "purchase", mushak_no: null }),
    ]);
    expect(inv).toHaveLength(1);
    expect(inv[0]!.lines).toHaveLength(2);
    expect(inv[0]!.taxable).toBe(12000);
    expect(inv[0]!.vat).toBe(1800);
    expect(inv[0]!.total).toBe(13800);
  });

  it("shapeVatCentre defaults OFF and inclusive", () => {
    const c = shapeVatCentre(null);
    expect(c.settings.enabled).toBe(false);
    expect(c.settings.price_mode).toBe("inclusive");
    expect(c.summary.payable).toBe(0);
  });

  it("Excel carries 6.1, 6.2, return and ledger sheets", () => {
    const centre = shapeVatCentre({
      from: "2026-12-01",
      to: "2026-12-31",
      settings: { enabled: true, bin: "1234567890123", price_mode: "inclusive" },
      entries: [
        { ...entry({}), taxable_value: "10000", vat_amount: "1500" },
        {
          ...entry({ id: "i1", direction: "input", source_type: "purchase", mushak_no: null }),
        },
      ],
      summary: { output_vat: 1500, input_vat: 1500 },
    });
    const sheets = vatExcelSheets(centre);
    expect(sheets.map((s) => s.name)).toEqual([
      "Mushak 6.1 purchases",
      "Mushak 6.2 sales",
      "Return summary",
      "VAT ledger",
    ]);
    expect(JSON.stringify(sheets)).toContain("Helper only");
  });
});

describe("0121 permissions", () => {
  it("super/dealer admin/accountant manage, dealer manager read-only", () => {
    for (const r of ["super_admin", "dealer_admin", "accountant"]) {
      expect(canManageVat([r])).toBe(true);
      expect(canViewVat([r])).toBe(true);
      expect(isVatReadOnly([r])).toBe(false);
    }
    expect(canManageVat(["dealer_manager"])).toBe(false);
    expect(canViewVat(["dealer_manager"])).toBe(true);
    expect(isVatReadOnly(["dealer_manager"])).toBe(true);
  });

  it("branch manager, SR, sales, auditor and owner get nothing", () => {
    for (const r of ["branch_manager", "sr", "sales", "auditor", "owner"]) {
      expect(canViewVat([r])).toBe(false);
      expect(
        canAccessMenu("vat-mushak", { roles: [r], canWriteHq: false, menuGrants: ["vat-mushak"] }),
      ).toBe(false);
    }
    expect(menuKeyForPath("/vat-mushak")).toBe("vat-mushak");
    expect(
      canAccessMenu("vat-mushak", { roles: ["dealer_manager"], canWriteHq: false, menuGrants: [] }),
    ).toBe(true);
  });
});

describe("0121 migration: OFF by default, existing flows untouched", () => {
  it("is journal idx 121 after 0120", () => {
    const journal = JSON.parse(journalRaw) as { entries: { idx: number; tag: string }[] };
    const at = journal.entries.findIndex((e) => e.idx === 121);
    expect(journal.entries[at]).toMatchObject({ idx: 121, tag: "0121_vat_mushak_360" });
    expect(journal.entries[at - 1]).toMatchObject({ idx: 120 });
  });

  it("vat_enabled defaults false and nothing enables it", () => {
    expect(mig).toContain("vat_enabled");
    expect(mig).toContain("boolean not null default false");
    expect(mig).not.toContain("set vat_enabled = true");
    expect(mig).not.toContain("vat_enabled = true,");
    // No rate is seeded — owner must confirm real rates.
    expect(mig).not.toMatch(/insert into public\.vat_rates[\s\S]{0,200}values\s*\(\s*'/);
  });

  it("does not touch sale/purchase/accounting write flows", () => {
    for (const fn of [
      "create_sale",
      "create_purchase",
      "record_accessory_movement",
      "apply_offline_op",
      "acct_save_journal",
    ]) {
      expect(mig).not.toContain(`create or replace function public.${fn}`);
    }
    expect(mig).not.toContain("update public.sales");
    expect(mig).not.toContain("update public.purchases");
    expect(mig).not.toContain("insert into public.transactions");
  });

  it("generate/notes/posting all refuse while OFF", () => {
    expect(mig.match(/vat is off/g)?.length).toBeGreaterThanOrEqual(3);
    expect(mig).toContain("only super admin can change vat settings");
    expect(mig).toContain("a valid bin (9-13 digits) is required before enabling vat");
    expect(mig).toContain("add at least one active vat rate before enabling vat");
    expect(mig).toContain("vat enabling needs explicit confirmation");
  });

  it("covers retailer/POS/installment/accessory output and purchase input", () => {
    expect(mig).toContain("from public.sales sa");
    expect(mig).toContain("accessory_movements");
    expect(mig).toContain("from public.purchase_items pi");
    expect(mig).toContain("'credit_note'");
    expect(mig).toContain("'debit_note'");
    expect(mig).toContain("uq_vat_entries_source_line");
  });

  it("backup grows to 121 tables, schema 121, reset scopes wired", () => {
    expect(BACKUP_SCHEMA_VERSION).toBe(123);
    expect(BACKUP_TABLES).toHaveLength(132);
    for (const t of ["vat_rates", "vat_entries", "vat_notes"]) {
      expect(BACKUP_TABLES).toContain(t);
      expect(BACKUP_TABLE_SINCE[t]).toBe(121);
      expect(mig).toContain(`'${t}'`);
    }
    expect(RESET_SCOPE_TABLES.operational).toContain("vat_entries");
    expect(RESET_SCOPE_TABLES.operational).toContain("vat_notes");
    expect(RESET_SCOPE_TABLES.operational).not.toContain("vat_rates");
    expect(RESET_SCOPE_TABLES.master).toContain("vat_rates");
    expect(RESET_SCOPE_TABLES.factory).toContain("vat_rates");
    expect(mig).toContain("vat_enabled = false");
  });

  it("Accounts and Daily Cash files are byte-identical", () => {
    const sha = (rel: string) =>
      createHash("sha256")
        .update(readFileSync(join(process.cwd(), rel)))
        .digest("hex");
    expect(sha("src/routes/_authenticated/accounts.tsx")).toBe(
      "ba7e95d4f28ecf414f9201825ba5d3f59fd89fc52f5eb5b5e63c7cbfa5b2fb76",
    );
    expect(sha("src/components/DailyCash.tsx")).toBe(
      "423df50733c895e0b1a5df4b458e2bc305261ffea2d6941f3a6e229582eaed38",
    );
  });

  it("page carries the plain Bangla warning and helper label", () => {
    expect(pageRaw).toContain("সতর্কতা: VAT চালু করার আগে নিশ্চিত হোন");
    expect(pageRaw).toContain("Mushak 6.3 style");
    expect(i18nRaw).toContain('"VAT / Mushak": "VAT / মূসক"');
  });
});
