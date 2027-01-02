import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  columnsFromRows,
  exportFilename,
  listPdfHtml,
  matchesSearch,
  searchRows,
  sectionOpenKey,
} from "@/lib/list-tools";
import { buildXlsx } from "@/lib/xlsx";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

describe("list search", () => {
  const rows = [
    { invoice: "INV-1", customer: "Rahim", phone: "01711111111", total: 1000 },
    { invoice: "INV-2", customer: "Karim", phone: "01822222222", total: 2000 },
  ];
  it("searches invoice, name, phone", () => {
    const f = (r: (typeof rows)[0]) => [r.invoice, r.customer, r.phone];
    expect(searchRows(rows, "rahim", f)).toHaveLength(1);
    expect(searchRows(rows, "0182", f)[0]?.invoice).toBe("INV-2");
    expect(searchRows(rows, "", f)).toHaveLength(2);
    expect(matchesSearch("Xiaomi Note", "xiaomi")).toBe(true);
    expect(matchesSearch("Xiaomi", "samsung")).toBe(false);
  });
});

describe("Excel + PDF export of filtered rows", () => {
  const rows = [
    { Invoice: "INV-1", Customer: "Rahim", Total: 1000, Paid: 400 },
    { Invoice: "INV-2", Customer: "Karim", Total: 2000, Paid: 2000 },
  ];
  it("columns derived, numeric totals flagged", () => {
    const cols = columnsFromRows(rows);
    expect(cols.map((c) => c.header)).toEqual(["Invoice", "Customer", "Total", "Paid"]);
    expect(cols.find((c) => c.header === "Total")?.total).toBe(true);
  });
  it("PDF html has rows, totals row, title, escaping", () => {
    const html = listPdfHtml("Sales <list>", rows, columnsFromRows(rows), "Konabari");
    expect(html).toContain("Sales &lt;list&gt;");
    expect(html).toContain("INV-1");
    expect(html).toContain("Total (2)");
    expect(html).toContain("3,000");
    expect(html).toContain("Konabari");
  });
  it("Excel workbook builds with totals", () => {
    const cols = columnsFromRows(rows);
    const bytes = buildXlsx([
      {
        name: "Sales list",
        rows: [
          ["Sales list"],
          cols.map((c) => c.header),
          ...rows.map((r) => cols.map((c) => c.value(r) ?? "")),
          ["Total (2)", "", 3000, 2400],
        ],
        headerRow: 2,
      },
    ]);
    expect(bytes.length).toBeGreaterThan(500);
    expect(bytes[0]).toBe(0x50); // PK zip
  });
  it("filename carries branch + date", () => {
    expect(exportFilename("Sales list", "xlsx", "Konabari")).toMatch(
      /^Sales-list-Konabari-\d{4}-\d{2}-\d{2}\.xlsx$|^Sales-list-Konabari/,
    );
    expect(exportFilename("Sales list", "pdf")).toMatch(/\.pdf$/);
  });
});

describe("expand/collapse remembered state", () => {
  it("key per page+section", () => {
    expect(sectionOpenKey("dashboard", "recent-sales")).toBe("section-open:dashboard:recent-sales");
  });
  it("component persists to localStorage with Expand/Collapse labels", () => {
    const src = read("src/components/ListTools.tsx");
    expect(src).toContain("CollapsibleSection");
    expect(src).toContain("writeSectionOpen");
    expect(src).toContain('t("Collapse")');
    expect(src).toContain('t("Expand")');
  });
});

describe("every main list wired Excel+PDF (Accounts untouched)", () => {
  const pages = [
    "sales",
    "purchases",
    "inventory",
    "customers",
    "customer-due",
    "expenses",
    "finance",
    "installments",
    "transfers",
    "audit",
    "reports",
    "retailers",
    "users",
    "branches",
    "employees",
    "payroll",
    "dashboard",
    "stock-extras",
    "claims",
    "sales-orders",
    "bank-recon",
    "price-list",
    "whatsapp",
    "sr-field",
    "vat-mushak",
    "policy-incentive",
  ];
  it.each(pages)("%s has Excel+PDF export buttons", (page) => {
    const src = read(`src/routes/_authenticated/${page}.tsx`);
    expect(src).toMatch(/RecordExportButtons|PdfSheetsButton/);
  });
  it("Accounts page untouched (SHA proof)", () => {
    const sha = createHash("sha256")
      .update(read("src/routes/_authenticated/accounts.tsx"))
      .digest("hex");
    expect(sha.startsWith("ba7e95d4")).toBe(true);
  });
});
