/**
 * Nightly report file rendering — server only.
 *
 * PDF: pdf-lib + @foliojs-fork/fontkit (the @pdf-lib/fontkit UMD
 * build crashes on Indic shaping — regeneratorRuntime — verified
 * 2026-12-12; the foliojs fork shapes Bengali conjuncts correctly
 * and subsets, so PDFs stay ~20-60 KB). Loaded via
 * `loadFontkit()` in nightly-text.server.ts: the bundled fontkit
 * reads its .trie shaping tables via __dirname and throws on
 * Vercel without that shim (nightly PDF missing, 2026-12-12).
 *
 * PNG: shape-only SVG background + sharp Pango text layers in the
 * embedded font (nightly-text.server.ts). SVG <text> with a base64
 * @font-face rendered as tofu boxes on the fontless Vercel runtime
 * (2026-12-12) — never rasterise SVG text on the server.
 * @resvg/resvg-js was also tried and mangles Bengali (collapsed
 * spaces, broken ো matra — verified visually 2026-12-12).
 *
 * Font: Hind Siliguri Regular + Bold (SIL OFL 1.1, licence in
 * src/assets/fonts/OFL.txt) — one family covering Bengali + Latin +
 * digits + ৳, embedded as base64 in nightly-fonts.server.ts
 * (binary .ttf files cannot go through the repo's snapshot-push
 * path, which rejects non-UTF-8 files).
 *
 * Cost masking: branch files are rendered with includeCost=false —
 * no purchase cost / profit anywhere. Only the combined Super
 * Admin files pass includeCost=true.
 */
import { PDFDocument, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import {
  HIND_SILIGURI_BOLD_BASE64,
  HIND_SILIGURI_REGULAR_BASE64,
} from "@/lib/nightly-fonts.server";
import { fontkitForPdfLib, renderPngWithText, type PngTextSpec } from "@/lib/nightly-text.server";
import {
  CATEGORY_LABEL_BN,
  formatDateBn,
  missingBranchesWarning,
  truncateGraphemes,
  formatMonthBn,
  formatTaka,
  type BranchMonthlyReport,
  type BranchNightlyReport,
  type CombinedMonthlyReport,
  type CombinedNightlyReport,
  type ReportCategory,
} from "@/lib/nightly-reports";
import {
  dealerSectionTables,
  dealerSummaryLines,
  type DealerNightlySection,
  type DealerNightlyVariant,
} from "@/lib/nightly-dealer";

// ---------------------------------------------------------------------------
// Generic table model shared by PDF + PNG
// ---------------------------------------------------------------------------

type Column = { label: string; /** fraction of table width */ w: number; align?: "left" | "right" };
type Table = {
  title: string;
  subtitle?: string;
  columns: Column[];
  rows: string[][];
  totalRow?: string[];
  emptyText: string;
};

const FOOTER = "Firoza Enterprise · রাত ১১টার অটো রিপোর্ট";

function salesTable(b: BranchNightlyReport): Table {
  return {
    title: CATEGORY_LABEL_BN.sales,
    subtitle: `${formatDateBn(b.date)} · মোট ${b.salesTotals.count}টি বিক্রি`,
    columns: [
      { label: "ইনভয়েস", w: 0.14 },
      { label: "গ্রাহক / পণ্য", w: 0.34 },
      { label: "ধরন", w: 0.1 },
      { label: "মোট", w: 0.14, align: "right" },
      { label: "জমা", w: 0.14, align: "right" },
      { label: "বাকি", w: 0.14, align: "right" },
    ],
    rows: b.sales.map((s) => [
      s.invoice + (s.status === "returned" ? " (ফেরত)" : ""),
      `${s.customer}${s.products !== "—" ? ` · ${s.products}` : ""}`,
      s.type === "installment"
        ? "কিস্তি"
        : s.type === "cash"
          ? "নগদ"
          : s.type === "customer_credit"
            ? "বাকি"
            : s.type === "retailer_credit"
              ? "রিটেইলার"
              : s.type,
      formatTaka(s.total),
      formatTaka(s.paid),
      // বাকি column = customer due only; partner/retailer annotated.
      `${formatTaka(s.customerDue)}${s.partnerDue > 0 ? ` (পার্টনার ${formatTaka(s.partnerDue)})` : ""}${s.retailerDue > 0 ? ` (রিটেইলার ${formatTaka(s.retailerDue)})` : ""}`,
    ]),
    totalRow: [
      "মোট",
      `${b.salesTotals.qty}টি পণ্য`,
      "",
      formatTaka(b.salesTotals.total),
      formatTaka(b.salesTotals.paid),
      `${formatTaka(b.salesTotals.customerDue)}${b.salesTotals.partnerDue > 0 ? ` (পার্টনার ${formatTaka(b.salesTotals.partnerDue)})` : ""}${b.salesTotals.retailerDue > 0 ? ` (রিটেইলার ${formatTaka(b.salesTotals.retailerDue)})` : ""}`,
    ],
    emptyText: "আজ কোনো বিক্রি নেই",
  };
}

function stockTable(b: BranchNightlyReport, includeCost: boolean): Table {
  const columns: Column[] = [
    { label: "ব্র্যান্ড / মডেল", w: includeCost ? 0.34 : 0.44 },
    { label: "ভ্যারিয়েন্ট", w: 0.16 },
    { label: "পরিমাণ", w: 0.1, align: "right" },
  ];
  if (includeCost) columns.push({ label: "ক্রয়মূল্য (মোট)", w: 0.18, align: "right" });
  columns.push({ label: "বিক্রয়মূল্য (মোট)", w: includeCost ? 0.22 : 0.3, align: "right" });
  return {
    title: CATEGORY_LABEL_BN.stock,
    subtitle: `রিপোর্ট তৈরির সময়ের স্টক · ${b.stockTotals.products}টি মডেল, ${b.stockTotals.qty}টি ফোন (IMEI ছাড়া)`,
    columns,
    rows: b.stock.map((s) => {
      const row = [`${s.brand} ${s.model}`.trim(), s.variant || "—", String(s.qty)];
      if (includeCost) row.push(formatTaka(s.costValue));
      row.push(formatTaka(s.retailValue));
      return row;
    }),
    totalRow: includeCost
      ? [
          "মোট",
          "",
          String(b.stockTotals.qty),
          formatTaka(b.stockTotals.costValue),
          formatTaka(b.stockTotals.retailValue),
        ]
      : ["মোট", "", String(b.stockTotals.qty), formatTaka(b.stockTotals.retailValue)],
    emptyText: "স্টকে কোনো ফোন নেই",
  };
}

function expenseTable(b: BranchNightlyReport): Table {
  return {
    title: CATEGORY_LABEL_BN.expense,
    subtitle:
      formatDateBn(b.date) +
      (b.pendingExpenseTotal > 0
        ? ` · অনুমোদনের অপেক্ষায় ${formatTaka(b.pendingExpenseTotal)} (মোটে ধরা হয়নি)`
        : ""),
    columns: [
      { label: "খাত", w: 0.3 },
      { label: "নোট / ভাউচার", w: 0.4 },
      { label: "পদ্ধতি", w: 0.12 },
      { label: "পরিমাণ", w: 0.18, align: "right" },
    ],
    rows: b.expenses.map((e) => [
      e.category,
      [e.note, e.voucher].filter(Boolean).join(" · ") || "—",
      e.method,
      formatTaka(e.amount),
    ]),
    totalRow: ["মোট খরচ", "", "", formatTaka(b.expenseTotal)],
    emptyText: "আজ কোনো খরচ নেই",
  };
}

function dueTable(b: BranchNightlyReport): Table {
  const rows: string[][] = [];
  for (const d of b.customerDues) {
    rows.push([
      `গ্রাহক: ${d.name}${d.creditDue > 0 ? ` (বাকি ${formatTaka(d.creditDue)})` : ""}`,
      [d.phone, d.oldestDueDate ? `সবচেয়ে পুরনো ${d.oldestDueDate}` : ""]
        .filter(Boolean)
        .join(" · ") || "—",
      String(d.dueCount),
      formatTaka(d.due),
    ]);
  }
  rows.push(["গ্রাহক বকেয়া মোট", "", "", formatTaka(b.customerDueTotal)]);
  for (const g of b.partnerGroups) {
    for (const r of g.rows) {
      rows.push([
        `${g.partner}: ${r.customer}`,
        [r.invoice, r.phone].filter(Boolean).join(" · ") || "—",
        "",
        formatTaka(r.amount),
      ]);
    }
    rows.push([`${g.partner} মোট পাওনা`, "", "", formatTaka(g.subtotal)]);
  }
  return {
    title: CATEGORY_LABEL_BN.due,
    subtitle: "রিপোর্ট তৈরির সময়ের বকেয়া · গ্রাহক বকেয়া ও পার্টনার কোম্পানির পাওনা আলাদা",
    columns: [
      { label: "নাম", w: 0.38 },
      { label: "ফোন / ইনভয়েস", w: 0.32 },
      { label: "কিস্তি", w: 0.1, align: "right" },
      { label: "বকেয়া", w: 0.2, align: "right" },
    ],
    rows,
    totalRow: ["সর্বমোট বকেয়া + পাওনা", "", "", formatTaka(b.customerDueTotal + b.partnerTotal)],
    emptyText: "কোনো বকেয়া নেই",
  };
}

function branchTable(b: BranchNightlyReport, category: ReportCategory, includeCost: boolean) {
  switch (category) {
    case "sales":
      return salesTable(b);
    case "stock":
      return stockTable(b, includeCost);
    case "expense":
      return expenseTable(b);
    case "due":
      return dueTable(b);
  }
}

function branchSummaryLines(b: BranchNightlyReport, includeCost: boolean): [string, string][] {
  const lines: [string, string][] = [
    ["আজকের বিক্রি", `${b.salesTotals.count}টি · ${formatTaka(b.salesTotals.total)}`],
    ["জমা হয়েছে", formatTaka(b.salesTotals.paid)],
    ["আজকের বিক্রির গ্রাহক বাকি", formatTaka(b.salesTotals.customerDue)],
    ...(b.salesTotals.partnerDue > 0
      ? [["আজকের বিক্রির পার্টনার পাওনা", formatTaka(b.salesTotals.partnerDue)] as [string, string]]
      : []),
    ...(b.salesTotals.retailerDue > 0
      ? [["আজকের বিক্রির রিটেইলার বাকি", formatTaka(b.salesTotals.retailerDue)] as [string, string]]
      : []),
    ["আজকের খরচ", formatTaka(b.expenseTotal)],
    [
      "স্টক, তৈরির সময় (বিক্রয়মূল্য)",
      `${b.stockTotals.qty}টি · ${formatTaka(b.stockTotals.retailValue)}`,
    ],
  ];
  if (includeCost) lines.push(["স্টক ক্রয়মূল্য", formatTaka(b.stockTotals.costValue)]);
  lines.push(
    ["গ্রাহক বকেয়া", formatTaka(b.customerDueTotal)],
    ...(includeCost && b.customerCreditDueTotal > 0
      ? [["এর মধ্যে বাকি", formatTaka(b.customerCreditDueTotal)] as [string, string]]
      : []),
    ["পার্টনার পাওনা", formatTaka(b.partnerTotal)],
  );
  lines.push(...dealerSummary(b.dealer, b.dealerError, "safe"));
  return lines;
}

/** 0110 dealer tables, or a stamped warning when the fetch failed —
 *  a missing dealer section must never read as "no dealer dues". */
function dealerTables(
  section: DealerNightlySection | null | undefined,
  error: string | null | undefined,
  variant: DealerNightlyVariant,
): Table[] {
  if (section) return dealerSectionTables(section, variant);
  if (error) {
    return [
      {
        title: "ডিলার হাউস",
        subtitle: "এই রিপোর্টে ডিলার হাউস অংশ তৈরি হয়নি",
        columns: [
          { label: "খাত", w: 0.65 },
          { label: "পরিমাণ", w: 0.35, align: "right" },
        ],
        rows: [["ডিলার হাউস হিসাব আনা যায়নি — আবার তৈরি করুন", "—"]],
        emptyText: "ডিলার হাউস হিসাব আনা যায়নি",
      },
    ];
  }
  return [];
}

function dealerSummary(
  section: DealerNightlySection | null | undefined,
  error: string | null | undefined,
  variant: DealerNightlyVariant,
): [string, string][] {
  if (section) return dealerSummaryLines(section, variant).map((l) => [l.label, l.value]);
  if (error) return [["ডিলার হাউস", "হিসাব আনা যায়নি — আবার তৈরি করুন"]];
  return [];
}

/** One flattened table for the dealer PNG (tablePng renders one). */
function dealerImageTable(
  section: DealerNightlySection | null | undefined,
  error: string | null | undefined,
  variant: DealerNightlyVariant,
): Table {
  const tables = dealerTables(section, error, variant);
  const rows: string[][] = [];
  for (const t of tables) {
    rows.push([t.title, ""]);
    for (const row of t.rows) rows.push([row[0] ?? "", row[row.length - 1] ?? ""]);
    if (t.totalRow) rows.push([t.totalRow[0] ?? "মোট", t.totalRow[t.totalRow.length - 1] ?? ""]);
    if (t.rows.length === 0) rows.push([t.emptyText, ""]);
  }
  return {
    title: variant === "full" ? "ডিলার হাউস — পুরো হিসাব" : "ডিলার হাউস হিসাব",
    ...(section ? { subtitle: `${section.date} তারিখ পর্যন্ত হিসাব` } : {}),
    columns: [
      { label: "খাত", w: 0.65 },
      { label: "পরিমাণ", w: 0.35, align: "right" },
    ],
    rows,
    emptyText: "ডিলার হাউসে কোনো বকেয়া, দেনা বা পাওনা নেই",
  };
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

const PAGE_W = 595.28; // A4
const PAGE_H = 841.89;
const MARGIN = 42;
const INK = rgb(0.09, 0.13, 0.11);
const MUTED = rgb(0.42, 0.47, 0.44);
const ACCENT = rgb(0.02, 0.45, 0.3);
const BAND = rgb(0.93, 0.96, 0.94);
const LINE = rgb(0.82, 0.86, 0.83);

type PdfCtx = {
  doc: PDFDocument;
  regular: PDFFont;
  bold: PDFFont;
  page: PDFPage;
  y: number;
  heading: string;
  subheading: string;
};

function truncateToWidth(font: PDFFont, text: string, size: number, maxWidth: number): string {
  if (font.widthOfTextAtSize(text, size) <= maxWidth) return text;
  // Drop whole grapheme clusters — slice(0,-1) can split a Bengali
  // conjunct or combining mark and render tofu.
  let out = text;
  while (out.length > 1 && font.widthOfTextAtSize(`${out}…`, size) > maxWidth) {
    const seg =
      typeof Intl !== "undefined" && "Segmenter" in Intl
        ? [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(out)].map(
            (x) => x.segment,
          )
        : [...out];
    out = seg.slice(0, -1).join("");
    if (!out) break;
  }
  return `${out}…`;
}

function pdfNewPage(ctx: PdfCtx, withHeading: boolean) {
  ctx.page = ctx.doc.addPage([PAGE_W, PAGE_H]);
  ctx.y = PAGE_H - MARGIN;
  if (withHeading) {
    ctx.page.drawText(ctx.heading, {
      x: MARGIN,
      y: ctx.y - 20,
      size: 19,
      font: ctx.bold,
      color: INK,
    });
    ctx.page.drawText(ctx.subheading, {
      x: MARGIN,
      y: ctx.y - 40,
      size: 11,
      font: ctx.regular,
      color: MUTED,
    });
    ctx.page.drawRectangle({
      x: MARGIN,
      y: ctx.y - 50,
      width: PAGE_W - MARGIN * 2,
      height: 2,
      color: ACCENT,
    });
    ctx.y -= 66;
  }
}

function pdfEnsure(ctx: PdfCtx, needed: number) {
  if (ctx.y - needed < MARGIN + 18) pdfNewPage(ctx, false);
}

function pdfSummary(ctx: PdfCtx, lines: [string, string][]) {
  const colW = (PAGE_W - MARGIN * 2) / 2;
  const rows = Math.ceil(lines.length / 2);
  pdfEnsure(ctx, rows * 34 + 8);
  lines.forEach(([label, value], i) => {
    const x = MARGIN + (i % 2) * colW;
    const top = ctx.y - Math.floor(i / 2) * 34;
    ctx.page.drawRectangle({ x: x + 2, y: top - 30, width: colW - 6, height: 30, color: BAND });
    ctx.page.drawText(label, { x: x + 10, y: top - 13, size: 9, font: ctx.regular, color: MUTED });
    ctx.page.drawText(truncateToWidth(ctx.bold, value, 12, colW - 22), {
      x: x + 10,
      y: top - 27,
      size: 12,
      font: ctx.bold,
      color: INK,
    });
  });
  ctx.y -= rows * 34 + 12;
}

function pdfTable(ctx: PdfCtx, table: Table) {
  const tableW = PAGE_W - MARGIN * 2;
  const colX: number[] = [];
  let acc = MARGIN;
  for (const c of table.columns) {
    colX.push(acc);
    acc += c.w * tableW;
  }
  const drawHeader = () => {
    ctx.page.drawRectangle({ x: MARGIN, y: ctx.y - 18, width: tableW, height: 18, color: ACCENT });
    table.columns.forEach((c, i) => {
      const w = c.w * tableW;
      const text = truncateToWidth(ctx.bold, c.label, 9.5, w - 10);
      const tw = ctx.bold.widthOfTextAtSize(text, 9.5);
      ctx.page.drawText(text, {
        x: c.align === "right" ? colX[i]! + w - 6 - tw : colX[i]! + 6,
        y: ctx.y - 13,
        size: 9.5,
        font: ctx.bold,
        color: rgb(1, 1, 1),
      });
    });
    ctx.y -= 18;
  };
  const drawRow = (row: string[], bold: boolean, banded: boolean) => {
    pdfEnsure(ctx, 17);
    if (ctx.y > PAGE_H - MARGIN - 20) drawHeader(); // fresh page: repeat header
    if (banded) {
      ctx.page.drawRectangle({ x: MARGIN, y: ctx.y - 16, width: tableW, height: 16, color: BAND });
    }
    const font = bold ? ctx.bold : ctx.regular;
    row.forEach((cell, i) => {
      const c = table.columns[i]!;
      const w = c.w * tableW;
      const text = truncateToWidth(font, cell, 9.5, w - 10);
      const tw = font.widthOfTextAtSize(text, 9.5);
      ctx.page.drawText(text, {
        x: c.align === "right" ? colX[i]! + w - 6 - tw : colX[i]! + 6,
        y: ctx.y - 12,
        size: 9.5,
        font,
        color: INK,
      });
    });
    ctx.page.drawLine({
      start: { x: MARGIN, y: ctx.y - 16 },
      end: { x: MARGIN + tableW, y: ctx.y - 16 },
      thickness: 0.5,
      color: LINE,
    });
    ctx.y -= 16;
  };

  pdfEnsure(ctx, 64);
  ctx.page.drawText(table.title, {
    x: MARGIN,
    y: ctx.y - 14,
    size: 14,
    font: ctx.bold,
    color: INK,
  });
  ctx.y -= 18;
  if (table.subtitle) {
    ctx.page.drawText(table.subtitle, {
      x: MARGIN,
      y: ctx.y - 10,
      size: 9.5,
      font: ctx.regular,
      color: MUTED,
    });
    ctx.y -= 14;
  }
  drawHeader();
  if (table.rows.length === 0) {
    ctx.page.drawText(table.emptyText, {
      x: MARGIN + 6,
      y: ctx.y - 14,
      size: 10,
      font: ctx.regular,
      color: MUTED,
    });
    ctx.y -= 20;
  } else {
    table.rows.forEach((row, i) => drawRow(row, false, i % 2 === 1));
  }
  if (table.totalRow) drawRow(table.totalRow, true, true);
  ctx.y -= 16;
}

async function buildPdf(
  heading: string,
  subheading: string,
  sections: {
    summary?: [string, string][];
    tables: Table[];
    pageBreakBefore?: boolean;
    title?: string;
  }[],
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  // loadFontkit() shim + Buffer wrapper live in nightly-text.server.ts.
  // Data-URI strings (not Uint8Array) keep embedFont's validators
  // happy in the jsdom test realm too.
  doc.registerFontkit((await fontkitForPdfLib()) as never);
  const ctx: PdfCtx = {
    doc,
    regular: await doc.embedFont(`data:font/ttf;base64,${HIND_SILIGURI_REGULAR_BASE64}`, {
      subset: true,
    }),
    bold: await doc.embedFont(`data:font/ttf;base64,${HIND_SILIGURI_BOLD_BASE64}`, {
      subset: true,
    }),
    page: undefined as never,
    y: 0,
    heading,
    subheading,
  };
  pdfNewPage(ctx, true);
  sections.forEach((section, idx) => {
    if (idx > 0 && section.pageBreakBefore) pdfNewPage(ctx, false);
    if (section.title) {
      pdfEnsure(ctx, 30);
      ctx.page.drawText(section.title, {
        x: MARGIN,
        y: ctx.y - 16,
        size: 16,
        font: ctx.bold,
        color: ACCENT,
      });
      ctx.y -= 26;
    }
    if (section.summary) pdfSummary(ctx, section.summary);
    for (const table of section.tables) pdfTable(ctx, table);
  });
  const pages = doc.getPages();
  pages.forEach((page, i) => {
    page.drawText(`${FOOTER} · পৃষ্ঠা ${i + 1}/${pages.length}`, {
      x: MARGIN,
      y: 26,
      size: 8.5,
      font: ctx.regular,
      color: MUTED,
    });
  });
  doc.setTitle(heading);
  doc.setCreator("SalesnStock nightly reports");
  return doc.save();
}

export async function renderBranchPdf(b: BranchNightlyReport): Promise<Uint8Array> {
  return buildPdf(b.branchName, `দৈনিক রিপোর্ট · ${formatDateBn(b.date)}`, [
    {
      summary: branchSummaryLines(b, false),
      tables: [
        ...(["sales", "stock", "expense", "due"] as ReportCategory[]).map((c) =>
          branchTable(b, c, false),
        ),
        ...dealerTables(b.dealer, b.dealerError, "safe"),
      ],
    },
  ]);
}

export async function renderCombinedPdf(c: CombinedNightlyReport): Promise<Uint8Array> {
  const t = c.totals;
  const warning = missingBranchesWarning(c.missingBranches);
  const summaryTable: Table = {
    title: "সব শাখার সারসংক্ষেপ",
    subtitle: warning ? `${formatDateBn(c.date)} · ${warning}` : formatDateBn(c.date),
    columns: [
      { label: "শাখা", w: 0.28 },
      { label: "বিক্রি", w: 0.18, align: "right" },
      { label: "খরচ", w: 0.14, align: "right" },
      { label: "স্টক (টি)", w: 0.12, align: "right" },
      { label: "গ্রাহক বকেয়া", w: 0.14, align: "right" },
      { label: "পার্টনার পাওনা", w: 0.14, align: "right" },
    ],
    rows: c.branches.map((b) => [
      b.branchName,
      formatTaka(b.salesTotals.total),
      formatTaka(b.expenseTotal),
      String(b.stockTotals.qty),
      formatTaka(b.customerDueTotal),
      formatTaka(b.partnerTotal),
    ]),
    totalRow: [
      "সর্বমোট",
      formatTaka(t.salesTotal),
      formatTaka(t.expenseTotal),
      String(t.stockQty),
      formatTaka(t.customerDueTotal),
      formatTaka(t.partnerTotal),
    ],
    emptyText: "কোনো শাখা নেই",
  };
  return buildPdf(
    "সব শাখার রিপোর্ট",
    `দৈনিক রিপোর্ট · ${formatDateBn(c.date)}${warning ? ` · ${warning}` : ""}`,
    [
      {
        summary: [
          ["মোট বিক্রি", `${t.salesCount}টি · ${formatTaka(t.salesTotal)}`],
          ["জমা হয়েছে", formatTaka(t.salesPaid)],
          ["মোট খরচ", formatTaka(t.expenseTotal)],
          ["মোট স্টক", `${t.stockQty}টি · ক্রয়মূল্য ${formatTaka(t.stockCostValue)}`],
          ["গ্রাহক বকেয়া", formatTaka(t.customerDueTotal)],
          ...(t.customerCreditDueTotal > 0
            ? [["এর মধ্যে বাকি", formatTaka(t.customerCreditDueTotal)] as [string, string]]
            : []),
          ["পার্টনার পাওনা", formatTaka(t.partnerTotal)],
          ...dealerSummary(c.dealer, c.dealerError, "full"),
        ],
        tables: [summaryTable, ...dealerTables(c.dealer, c.dealerError, "full")],
      },
      // Per-branch sections carry no dealer block: the full section
      // above is the one copy (branch copies are the safe variant).
      ...c.branches.map((b) => ({
        title: b.branchName,
        pageBreakBefore: true,
        summary: branchSummaryLines({ ...b, dealer: null, dealerError: null }, true),
        tables: (["sales", "stock", "expense", "due"] as ReportCategory[]).map((cat) =>
          branchTable(b, cat, true),
        ),
      })),
    ],
  );
}

// ---------------------------------------------------------------------------
// PNG (shape-only SVG background + Pango text layers, nightly-text.server.ts)
// ---------------------------------------------------------------------------

const PNG_W = 1080;
const MAX_IMAGE_ROWS = 60;

function truncateChars(text: string, max: number): string {
  return truncateGraphemes(text, max);
}

async function tablePng(input: {
  heading: string;
  subheading: string;
  table: Table;
  summary?: [string, string][];
}): Promise<Uint8Array> {
  const pad = 44;
  const tableW = PNG_W - pad * 2;
  const summaryRows = input.summary ? Math.ceil(input.summary.length / 2) : 0;
  const allRows = input.table.rows;
  const rows = allRows.slice(0, MAX_IMAGE_ROWS);
  const truncated = allRows.length - rows.length;
  const rowH = 46;
  const headerH = 196 + summaryRows * 86;
  const bodyRows =
    Math.max(rows.length, 1) + (input.table.totalRow ? 1 : 0) + (truncated > 0 ? 1 : 0);
  const height = headerH + 54 + rowH + bodyRows * rowH + 84;
  const colX: number[] = [];
  let acc = pad;
  for (const c of input.table.columns) {
    colX.push(acc);
    acc += c.w * tableW;
  }
  const shapes: string[] = [
    `<rect width="${PNG_W}" height="${height}" fill="#ffffff"/>`,
    `<rect width="${PNG_W}" height="10" fill="#07734d"/>`,
  ];
  const texts: PngTextSpec[] = [
    {
      text: truncateChars(input.heading, 42),
      x: pad,
      y: 40,
      size: 44,
      bold: true,
      color: "#17211b",
      maxWidth: tableW,
    },
    { text: input.subheading, x: pad, y: 100, size: 30, color: "#5b6b60", maxWidth: tableW },
  ];
  const cellTexts = (row: string[], top: number, bold: boolean, color: string) => {
    row.forEach((cell, i) => {
      const c = input.table.columns[i]!;
      const w = c.w * tableW;
      texts.push({
        text: cell,
        x: c.align === "right" ? colX[i]! + w - 14 : colX[i]! + 14,
        y: top,
        size: 25,
        bold,
        color,
        anchor: c.align === "right" ? "end" : "start",
        maxWidth: w - 24,
      });
    });
  };
  if (input.summary) {
    input.summary.forEach(([label, value], i) => {
      const x = pad + (i % 2) * (tableW / 2);
      const top = 148 + Math.floor(i / 2) * 86;
      shapes.push(
        `<rect x="${x + 4}" y="${top}" width="${tableW / 2 - 10}" height="76" rx="14" fill="#eef4f0"/>`,
      );
      texts.push(
        {
          text: label,
          x: x + 22,
          y: top + 10,
          size: 24,
          color: "#5b6b60",
          maxWidth: tableW / 2 - 40,
        },
        {
          text: truncateChars(value, 34),
          x: x + 22,
          y: top + 38,
          size: 31,
          bold: true,
          color: "#17211b",
          maxWidth: tableW / 2 - 40,
        },
      );
    });
  }
  let y = headerH;
  texts.push({
    text: input.table.title,
    x: pad,
    y: y - 26,
    size: 36,
    bold: true,
    color: "#17211b",
    maxWidth: tableW,
  });
  if (input.table.subtitle) {
    texts.push({
      text: truncateChars(input.table.subtitle, 72),
      x: pad,
      y: y + 22,
      size: 25,
      color: "#5b6b60",
      maxWidth: tableW,
    });
    y += 54;
  } else {
    y += 18;
  }
  shapes.push(`<rect x="${pad}" y="${y}" width="${tableW}" height="${rowH}" fill="#07734d"/>`);
  cellTexts(
    input.table.columns.map((c) => c.label),
    y + 11,
    true,
    "#ffffff",
  );
  y += rowH;
  if (rows.length === 0) {
    texts.push({
      text: input.table.emptyText,
      x: pad + 14,
      y: y + 10,
      size: 28,
      color: "#5b6b60",
      maxWidth: tableW - 28,
    });
    y += rowH;
  }
  rows.forEach((row, i) => {
    if (i % 2 === 1) {
      shapes.push(`<rect x="${pad}" y="${y}" width="${tableW}" height="${rowH}" fill="#f2f6f3"/>`);
    }
    cellTexts(row, y + 11, false, "#17211b");
    y += rowH;
  });
  if (truncated > 0) {
    texts.push({
      text: `আরও ${truncated}টি লাইন PDF রিপোর্টে আছে`,
      x: pad + 14,
      y: y + 12,
      size: 26,
      color: "#5b6b60",
      maxWidth: tableW - 28,
    });
    y += rowH;
  }
  if (input.table.totalRow) {
    shapes.push(`<rect x="${pad}" y="${y}" width="${tableW}" height="${rowH}" fill="#e3efe7"/>`);
    cellTexts(input.table.totalRow, y + 11, true, "#17211b");
    y += rowH;
  }
  texts.push({
    text: FOOTER,
    x: pad,
    y: height - 56,
    size: 24,
    color: "#5b6b60",
    maxWidth: tableW,
  });
  return renderPngWithText({
    width: PNG_W,
    height,
    backgroundSvg: `<svg xmlns="http://www.w3.org/2000/svg" width="${PNG_W}" height="${height}">${shapes.join("")}</svg>`,
    texts,
  });
}

export async function renderBranchImage(
  b: BranchNightlyReport,
  category: ReportCategory,
): Promise<Uint8Array> {
  return tablePng({
    heading: b.branchName,
    subheading: `দৈনিক রিপোর্ট · ${formatDateBn(b.date)}`,
    table: branchTable(b, category, false),
    summary: branchSummaryLines(b, false).slice(0, 4),
  });
}

/** 0110 dealer-house branch image (safe variant, no policy). */
export async function renderBranchDealerImage(b: BranchNightlyReport): Promise<Uint8Array> {
  return tablePng({
    heading: b.branchName,
    subheading: `ডিলার হাউস রিপোর্ট · ${formatDateBn(b.date)}`,
    table: dealerImageTable(b.dealer, b.dealerError, "safe"),
    summary: dealerSummary(b.dealer, b.dealerError, "safe").slice(0, 4),
  });
}

/** 0110 combined dealer image (full variant incl. policy). */
export async function renderCombinedDealerImage(c: CombinedNightlyReport): Promise<Uint8Array> {
  const warning = missingBranchesWarning(c.missingBranches);
  return tablePng({
    heading: "সব শাখার রিপোর্ট",
    subheading: `ডিলার হাউস রিপোর্ট · ${formatDateBn(c.date)}${warning ? ` · ${warning}` : ""}`,
    table: dealerImageTable(c.dealer, c.dealerError, "full"),
    summary: dealerSummary(c.dealer, c.dealerError, "full").slice(0, 4),
  });
}

function combinedCategoryTable(c: CombinedNightlyReport, category: ReportCategory): Table {
  const t = c.totals;
  switch (category) {
    case "sales":
      return {
        title: "সব শাখা — বিক্রি",
        subtitle: formatDateBn(c.date),
        columns: [
          { label: "শাখা", w: 0.34 },
          { label: "বিক্রি (টি)", w: 0.16, align: "right" },
          { label: "মোট", w: 0.18, align: "right" },
          { label: "জমা", w: 0.16, align: "right" },
          { label: "বাকি", w: 0.16, align: "right" },
        ],
        rows: c.branches.map((b) => [
          b.branchName,
          String(b.salesTotals.count),
          formatTaka(b.salesTotals.total),
          formatTaka(b.salesTotals.paid),
          `${formatTaka(b.salesTotals.customerDue)}${b.salesTotals.partnerDue > 0 ? ` (পার্টনার ${formatTaka(b.salesTotals.partnerDue)})` : ""}`,
        ]),
        totalRow: [
          "সর্বমোট",
          String(t.salesCount),
          formatTaka(t.salesTotal),
          formatTaka(t.salesPaid),
          `${formatTaka(t.salesCustomerDue)}${t.salesPartnerDue > 0 ? ` (পার্টনার ${formatTaka(t.salesPartnerDue)})` : ""}`,
        ],
        emptyText: "কোনো শাখা নেই",
      };
    case "stock":
      return {
        title: "সব শাখা — স্টক",
        subtitle: "রিপোর্ট তৈরির সময়ের স্টক (IMEI ছাড়া)",
        columns: [
          { label: "শাখা", w: 0.34 },
          { label: "ফোন (টি)", w: 0.16, align: "right" },
          { label: "ক্রয়মূল্য", w: 0.25, align: "right" },
          { label: "বিক্রয়মূল্য", w: 0.25, align: "right" },
        ],
        rows: c.branches.map((b) => [
          b.branchName,
          String(b.stockTotals.qty),
          formatTaka(b.stockTotals.costValue),
          formatTaka(b.stockTotals.retailValue),
        ]),
        totalRow: [
          "সর্বমোট",
          String(t.stockQty),
          formatTaka(t.stockCostValue),
          formatTaka(t.stockRetailValue),
        ],
        emptyText: "কোনো শাখা নেই",
      };
    case "expense":
      return {
        title: "সব শাখা — খরচ",
        subtitle: formatDateBn(c.date),
        columns: [
          { label: "শাখা", w: 0.5 },
          { label: "খরচের লাইন", w: 0.2, align: "right" },
          { label: "মোট খরচ", w: 0.3, align: "right" },
        ],
        rows: c.branches.map((b) => [
          b.branchName,
          String(b.expenses.length),
          formatTaka(b.expenseTotal),
        ]),
        totalRow: ["সর্বমোট", "", formatTaka(t.expenseTotal)],
        emptyText: "কোনো শাখা নেই",
      };
    case "due":
      return {
        title: "সব শাখা — বকেয়া",
        subtitle: "রিপোর্ট তৈরির সময়ের বকেয়া",
        columns: [
          { label: "শাখা", w: 0.4 },
          { label: "গ্রাহক বকেয়া", w: 0.3, align: "right" },
          { label: "পার্টনার পাওনা", w: 0.3, align: "right" },
        ],
        rows: c.branches.map((b) => [
          b.branchName,
          formatTaka(b.customerDueTotal),
          formatTaka(b.partnerTotal),
        ]),
        totalRow: ["সর্বমোট", formatTaka(t.customerDueTotal), formatTaka(t.partnerTotal)],
        emptyText: "কোনো শাখা নেই",
      };
  }
}

export async function renderCombinedImage(
  c: CombinedNightlyReport,
  category: ReportCategory | "summary",
): Promise<Uint8Array> {
  const t = c.totals;
  const summary: [string, string][] = [
    ["মোট বিক্রি", `${t.salesCount}টি · ${formatTaka(t.salesTotal)}`],
    ["মোট খরচ", formatTaka(t.expenseTotal)],
    ["মোট স্টক", `${t.stockQty}টি ফোন`],
    ["বকেয়া + পাওনা", formatTaka(t.customerDueTotal + t.partnerTotal)],
  ];
  const table: Table =
    category === "summary"
      ? {
          title: "সব শাখার সারসংক্ষেপ",
          subtitle: formatDateBn(c.date),
          columns: [
            { label: "শাখা", w: 0.3 },
            { label: "বিক্রি", w: 0.18, align: "right" },
            { label: "খরচ", w: 0.15, align: "right" },
            { label: "স্টক", w: 0.11, align: "right" },
            { label: "বকেয়া", w: 0.26, align: "right" },
          ],
          rows: c.branches.map((b) => [
            b.branchName,
            formatTaka(b.salesTotals.total),
            formatTaka(b.expenseTotal),
            String(b.stockTotals.qty),
            formatTaka(b.customerDueTotal + b.partnerTotal),
          ]),
          totalRow: [
            "সর্বমোট",
            formatTaka(t.salesTotal),
            formatTaka(t.expenseTotal),
            String(t.stockQty),
            formatTaka(t.customerDueTotal + t.partnerTotal),
          ],
          emptyText: "কোনো শাখা নেই",
        }
      : combinedCategoryTable(c, category);
  const warning = missingBranchesWarning(c.missingBranches);
  return tablePng({
    heading: "সব শাখার রিপোর্ট",
    subheading: `দৈনিক রিপোর্ট · ${formatDateBn(c.date)}${warning ? ` · ${warning}` : ""}`,
    table,
    summary,
  });
}

// ---------------------------------------------------------------------------
// Monthly PDFs
// ---------------------------------------------------------------------------

function monthlyAsDaily(b: BranchMonthlyReport): BranchNightlyReport {
  return {
    branchId: b.branchId,
    branchName: b.branchName,
    brand: b.brand,
    isDealerHouse: b.isDealerHouse,
    date: b.to,
    sales: b.sales,
    salesTotals: b.salesTotals,
    stock: b.stock,
    stockTotals: b.stockTotals,
    expenses: b.expenses,
    expenseTotal: b.expenseTotal,
    pendingExpenseTotal: b.pendingExpenseTotal,
    customerDues: b.customerDues,
    customerDueTotal: b.customerDueTotal,
    customerCreditDueTotal: b.customerCreditDueTotal,
    customerOverdueTotal: b.customerOverdueTotal,
    partnerGroups: b.partnerGroups,
    partnerTotal: b.partnerTotal,
    dealer: b.dealer ?? null,
    dealerError: b.dealerError ?? null,
  };
}

function purchaseTable(b: BranchMonthlyReport): Table {
  return {
    title: "ক্রয় রিপোর্ট",
    subtitle: `${formatMonthBn(b.month)} · মোট ${b.purchaseTotals.count}টি ক্রয়`,
    columns: [
      { label: "তারিখ", w: 0.13 },
      { label: "সরবরাহকারী / পণ্য", w: 0.37 },
      { label: "পরিমাণ", w: 0.1, align: "right" },
      { label: "মোট", w: 0.14, align: "right" },
      { label: "জমা", w: 0.13, align: "right" },
      { label: "বাকি", w: 0.13, align: "right" },
    ],
    rows: b.purchases.map((p) => [
      p.date,
      `${p.supplier}${p.products !== "—" ? ` · ${p.products}` : ""}`,
      String(p.qty),
      formatTaka(p.total - p.returned),
      formatTaka(p.paid),
      formatTaka(p.due),
    ]),
    totalRow: [
      "মোট",
      "",
      String(b.purchaseTotals.qty),
      formatTaka(b.purchaseTotals.total),
      formatTaka(b.purchaseTotals.paid),
      formatTaka(b.purchaseTotals.due),
    ],
    emptyText: "এই মাসে কোনো ক্রয় নেই",
  };
}

function cashTable(b: BranchMonthlyReport): Table {
  const c = b.cash;
  const line = (label: string, value: number): string[] => [label, formatTaka(value)];
  return {
    title: "জমা ও ক্যাশ সারসংক্ষেপ",
    subtitle: formatMonthBn(b.month),
    columns: [
      { label: "খাত", w: 0.65 },
      { label: "পরিমাণ", w: 0.35, align: "right" },
    ],
    rows: [
      line("মাসের শুরুতে ক্যাশ (ওপেনিং)", c.opening),
      line("মোট টাকা ঢুকেছে (সব পদ্ধতি)", c.moneyIn),
      line("মোট টাকা বেরিয়েছে (সব পদ্ধতি)", c.moneyOut),
      line("ডিলার হাউসে জমা (HQ deposit)", c.hqDeposits),
      line("খরচ (জমা ছাড়া)", c.expenses),
      line("নগদ ঢুকেছে (ড্রয়ার)", c.cashIn),
      line("নগদ বেরিয়েছে (ড্রয়ার)", c.cashOut),
    ],
    totalRow: ["মাস শেষে ক্যাশ (ক্লোজিং)", formatTaka(c.closingCash)],
    emptyText: "কোনো লেনদেন নেই",
  };
}

export function monthlySummaryLines(
  b: BranchMonthlyReport,
  includeCost: boolean,
): [string, string][] {
  const lines: [string, string][] = [
    ["মাসের বিক্রি", `${b.salesTotals.count}টি · ${formatTaka(b.salesTotals.total)}`],
    ["জমা হয়েছে", formatTaka(b.salesTotals.paid)],
  ];
  // C-H1: purchase totals are cost data — manager files
  // (includeCost=false) must not carry them.
  if (includeCost) lines.push(["মাসের ক্রয়", formatTaka(b.purchaseTotals.total)]);
  lines.push(
    ["মাসের খরচ", formatTaka(b.expenseTotal)],
    ["ডিলার হাউসে জমা", formatTaka(b.cash.hqDeposits)],
    ["মাস শেষে ক্যাশ", formatTaka(b.cash.closingCash)],
    // C-M3: stock/due are current at generation, not month-end.
    ["স্টক (তৈরির সময়)", `${b.stockTotals.qty}টি · ${formatTaka(b.stockTotals.retailValue)}`],
  );
  if (includeCost) lines.push(["স্টক ক্রয়মূল্য", formatTaka(b.stockTotals.costValue)]);
  lines.push(
    ["গ্রাহক বকেয়া (তৈরির সময়)", formatTaka(b.customerDueTotal)],
    ["পার্টনার পাওনা (তৈরির সময়)", formatTaka(b.partnerTotal)],
  );
  // Dealer section is as of month end; variant follows the copy the
  // server attached (safe on branch, full only in combined header).
  lines.push(...dealerSummary(b.dealer, b.dealerError, b.dealer?.policy ? "full" : "safe"));
  return lines;
}

export function monthlyTables(b: BranchMonthlyReport, includeCost: boolean): Table[] {
  const daily = monthlyAsDaily(b);
  const sales = salesTable(daily);
  sales.subtitle = `${formatMonthBn(b.month)} · মোট ${b.salesTotals.count}টি বিক্রি`;
  const expense = expenseTable(daily);
  expense.subtitle =
    formatMonthBn(b.month) +
    (b.pendingExpenseTotal > 0
      ? ` · অনুমোদনের অপেক্ষায় ${formatTaka(b.pendingExpenseTotal)} (মোটে ধরা হয়নি)`
      : "");
  const stock = stockTable(daily, includeCost);
  stock.subtitle = `রিপোর্ট তৈরির সময়ের স্টক · ${b.stockTotals.products}টি মডেল, ${b.stockTotals.qty}টি ফোন (IMEI ছাড়া)`;
  const due = dueTable(daily);
  due.subtitle = "রিপোর্ট তৈরির সময়ের বকেয়া · গ্রাহক বকেয়া ও পার্টনার কোম্পানির পাওনা আলাদা";
  // C-H1: no purchase table in manager files.
  const base = includeCost
    ? [sales, purchaseTable(b), expense, cashTable(b), due, stock]
    : [sales, expense, cashTable(b), due, stock];
  return [...base, ...dealerTables(b.dealer, b.dealerError, b.dealer?.policy ? "full" : "safe")];
}

export async function renderBranchMonthlyPdf(b: BranchMonthlyReport): Promise<Uint8Array> {
  return buildPdf(b.branchName, `মাসিক রিপোর্ট · ${formatMonthBn(b.month)}`, [
    { summary: monthlySummaryLines(b, false), tables: monthlyTables(b, false) },
  ]);
}

export async function renderCombinedMonthlyPdf(c: CombinedMonthlyReport): Promise<Uint8Array> {
  const t = c.totals;
  const warning = missingBranchesWarning(c.missingBranches);
  const summaryTable: Table = {
    title: "সব শাখার মাসিক সারসংক্ষেপ",
    subtitle: warning ? `${formatMonthBn(c.month)} · ${warning}` : formatMonthBn(c.month),
    columns: [
      { label: "শাখা", w: 0.26 },
      { label: "বিক্রি", w: 0.16, align: "right" },
      { label: "ক্রয়", w: 0.14, align: "right" },
      { label: "খরচ", w: 0.12, align: "right" },
      { label: "জমা (HQ)", w: 0.12, align: "right" },
      { label: "বকেয়া", w: 0.2, align: "right" },
    ],
    rows: c.branches.map((b) => [
      b.branchName,
      formatTaka(b.salesTotals.total),
      formatTaka(b.purchaseTotals.total),
      formatTaka(b.expenseTotal),
      formatTaka(b.cash.hqDeposits),
      formatTaka(b.customerDueTotal + b.partnerTotal),
    ]),
    totalRow: [
      "সর্বমোট",
      formatTaka(t.salesTotal),
      formatTaka(t.purchaseTotal),
      formatTaka(t.expenseTotal),
      formatTaka(t.hqDeposits),
      formatTaka(t.customerDueTotal + t.partnerTotal),
    ],
    emptyText: "কোনো শাখা নেই",
  };
  return buildPdf(
    "সব শাখার মাসিক রিপোর্ট",
    `মাসিক রিপোর্ট · ${formatMonthBn(c.month)}${warning ? ` · ${warning}` : ""}`,
    [
      {
        summary: [
          ["মোট বিক্রি", `${t.salesCount}টি · ${formatTaka(t.salesTotal)}`],
          ["জমা হয়েছে", formatTaka(t.salesPaid)],
          ["মোট ক্রয়", formatTaka(t.purchaseTotal)],
          ["মোট খরচ", formatTaka(t.expenseTotal)],
          ["ডিলার হাউসে মোট জমা", formatTaka(t.hqDeposits)],
          ["মাস শেষে মোট ক্যাশ", formatTaka(t.closingCash)],
          ["মোট স্টক", `${t.stockQty}টি · ক্রয়মূল্য ${formatTaka(t.stockCostValue)}`],
          ["বকেয়া + পাওনা", formatTaka(t.customerDueTotal + t.partnerTotal)],
          ...dealerSummary(c.dealer, c.dealerError, "full"),
        ],
        tables: [summaryTable, ...dealerTables(c.dealer, c.dealerError, "full")],
      },
      ...c.branches.map((b) => ({
        title: b.branchName,
        pageBreakBefore: true,
        summary: monthlySummaryLines({ ...b, dealer: null, dealerError: null }, true),
        tables: monthlyTables({ ...b, dealer: null, dealerError: null }, true),
      })),
    ],
  );
}
