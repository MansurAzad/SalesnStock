/**
 * Nightly report file rendering — server only.
 *
 * PDF: pdf-lib + @foliojs-fork/fontkit (the @pdf-lib/fontkit UMD
 * build crashes on Indic shaping — regeneratorRuntime — verified
 * 2026-12-12; the foliojs fork shapes Bengali conjuncts correctly
 * and subsets, so PDFs stay ~20-60 KB).
 *
 * PNG: sharp (librsvg + Pango). @resvg/resvg-js was tried first and
 * mangles Bengali (collapsed spaces, broken ো matra — verified
 * visually 2026-12-12), so SVG→PNG goes through sharp with the
 * font embedded as a base64 @font-face. sharp is a native dep but
 * is the standard Vercel-supported rasteriser (prebuilt binaries);
 * it is imported only from this .server.ts module, dynamically, so
 * it never reaches the client bundle.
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
// Import the package's transpiled CJS bundle explicitly: the bare
// specifier resolves via "jsnext:main" to raw src/ with legacy
// decorators (@cache) that the bundler passed through untranspiled,
// producing an SSR chunk Node cannot parse — which took the whole
// app down with 500s (2026-12-12). index.js is the built bundle.
import fontkit from "@foliojs-fork/fontkit/index.js";
import {
  HIND_SILIGURI_BOLD_BASE64,
  HIND_SILIGURI_REGULAR_BASE64,
} from "@/lib/nightly-fonts.server";
import {
  CATEGORY_LABEL_BN,
  formatDateBn,
  formatMonthBn,
  formatTaka,
  type BranchMonthlyReport,
  type BranchNightlyReport,
  type CombinedMonthlyReport,
  type CombinedNightlyReport,
  type ReportCategory,
} from "@/lib/nightly-reports";

let cachedFonts: { regular: Buffer; bold: Buffer } | null = null;
function fonts() {
  if (!cachedFonts) {
    // fontkit sniffs the format from a real Buffer; a plain
    // Uint8Array view is rejected as "Unknown font format".
    cachedFonts = {
      regular: Buffer.from(HIND_SILIGURI_REGULAR_BASE64, "base64"),
      bold: Buffer.from(HIND_SILIGURI_BOLD_BASE64, "base64"),
    };
  }
  return cachedFonts;
}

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
      s.type === "installment" ? "কিস্তি" : s.type === "cash" ? "নগদ" : s.type,
      formatTaka(s.total),
      formatTaka(s.paid),
      formatTaka(s.due),
    ]),
    totalRow: [
      "মোট",
      `${b.salesTotals.qty}টি পণ্য`,
      "",
      formatTaka(b.salesTotals.total),
      formatTaka(b.salesTotals.paid),
      formatTaka(b.salesTotals.due),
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
    subtitle: `বর্তমান স্টক · ${b.stockTotals.products}টি মডেল, ${b.stockTotals.qty}টি ফোন (IMEI ছাড়া)`,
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
      `গ্রাহক: ${d.name}`,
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
    subtitle: "বর্তমান বকেয়া · গ্রাহক বকেয়া ও পার্টনার কোম্পানির পাওনা আলাদা",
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
    ["আজকের খরচ", formatTaka(b.expenseTotal)],
    ["স্টক (বিক্রয়মূল্য)", `${b.stockTotals.qty}টি · ${formatTaka(b.stockTotals.retailValue)}`],
  ];
  if (includeCost) lines.push(["স্টক ক্রয়মূল্য", formatTaka(b.stockTotals.costValue)]);
  lines.push(
    ["গ্রাহক বকেয়া", formatTaka(b.customerDueTotal)],
    ["পার্টনার পাওনা", formatTaka(b.partnerTotal)],
  );
  return lines;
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
  let out = text;
  while (out.length > 1 && font.widthOfTextAtSize(`${out}…`, size) > maxWidth) {
    out = out.slice(0, -1);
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
  // pdf-lib hands fontkit a plain Uint8Array; fontkit's format probe
  // needs a real Buffer. Wrap create() to convert (also keeps the
  // jsdom test realm, where Buffer is not instanceof Uint8Array,
  // from breaking embedFont's validators — hence data-URI strings
  // built from the embedded base64 fonts).
  doc.registerFontkit({
    create: (data: Uint8Array) =>
      (fontkit as { create: (b: Buffer) => unknown }).create(
        Buffer.isBuffer(data) ? data : Buffer.from(data),
      ),
  } as never);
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
      tables: (["sales", "stock", "expense", "due"] as ReportCategory[]).map((c) =>
        branchTable(b, c, false),
      ),
    },
  ]);
}

export async function renderCombinedPdf(c: CombinedNightlyReport): Promise<Uint8Array> {
  const t = c.totals;
  const summaryTable: Table = {
    title: "সব শাখার সারসংক্ষেপ",
    subtitle: formatDateBn(c.date),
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
  return buildPdf("সব শাখার রিপোর্ট", `দৈনিক রিপোর্ট · ${formatDateBn(c.date)}`, [
    {
      summary: [
        ["মোট বিক্রি", `${t.salesCount}টি · ${formatTaka(t.salesTotal)}`],
        ["জমা হয়েছে", formatTaka(t.salesPaid)],
        ["মোট খরচ", formatTaka(t.expenseTotal)],
        ["মোট স্টক", `${t.stockQty}টি · ক্রয়মূল্য ${formatTaka(t.stockCostValue)}`],
        ["গ্রাহক বকেয়া", formatTaka(t.customerDueTotal)],
        ["পার্টনার পাওনা", formatTaka(t.partnerTotal)],
      ],
      tables: [summaryTable],
    },
    ...c.branches.map((b) => ({
      title: b.branchName,
      pageBreakBefore: true,
      summary: branchSummaryLines(b, true),
      tables: (["sales", "stock", "expense", "due"] as ReportCategory[]).map((cat) =>
        branchTable(b, cat, true),
      ),
    })),
  ]);
}

// ---------------------------------------------------------------------------
// PNG (SVG -> sharp)
// ---------------------------------------------------------------------------

const PNG_W = 1080;
const MAX_IMAGE_ROWS = 60;

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function truncateChars(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

async function svgToPng(svg: string): Promise<Uint8Array> {
  const sharp = (await import("sharp")).default;
  return new Uint8Array(await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer());
}

function tableSvg(input: {
  heading: string;
  subheading: string;
  table: Table;
  summary?: [string, string][];
}): string {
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
  const cellText = (row: string[], y: number, bold: boolean, fill: string) =>
    row
      .map((cell, i) => {
        const c = input.table.columns[i]!;
        const w = c.w * tableW;
        const maxChars = Math.max(6, Math.floor(w / (bold ? 15.5 : 13.5)));
        const text = esc(truncateChars(cell, maxChars));
        const x = c.align === "right" ? colX[i]! + w - 14 : colX[i]! + 14;
        const anchor = c.align === "right" ? "end" : "start";
        return `<text x="${x}" y="${y}" font-size="25" ${bold ? 'font-weight="bold"' : ""} fill="${fill}" text-anchor="${anchor}">${text}</text>`;
      })
      .join("");
  let y = headerH;
  const parts: string[] = [];
  parts.push(
    `<rect width="${PNG_W}" height="${height}" fill="#ffffff"/>`,
    `<rect width="${PNG_W}" height="10" fill="#07734d"/>`,
    `<text x="${pad}" y="78" font-size="44" font-weight="bold" fill="#17211b">${esc(truncateChars(input.heading, 42))}</text>`,
    `<text x="${pad}" y="126" font-size="30" fill="#5b6b60">${esc(input.subheading)}</text>`,
  );
  if (input.summary) {
    input.summary.forEach(([label, value], i) => {
      const x = pad + (i % 2) * (tableW / 2);
      const top = 148 + Math.floor(i / 2) * 86;
      parts.push(
        `<rect x="${x + 4}" y="${top}" width="${tableW / 2 - 10}" height="76" rx="14" fill="#eef4f0"/>`,
        `<text x="${x + 22}" y="${top + 32}" font-size="24" fill="#5b6b60">${esc(label)}</text>`,
        `<text x="${x + 22}" y="${top + 66}" font-size="31" font-weight="bold" fill="#17211b">${esc(truncateChars(value, 34))}</text>`,
      );
    });
  }
  parts.push(
    `<text x="${pad}" y="${y + 6}" font-size="36" font-weight="bold" fill="#17211b">${esc(input.table.title)}</text>`,
  );
  if (input.table.subtitle) {
    parts.push(
      `<text x="${pad}" y="${y + 44}" font-size="25" fill="#5b6b60">${esc(truncateChars(input.table.subtitle, 72))}</text>`,
    );
    y += 54;
  } else {
    y += 18;
  }
  parts.push(`<rect x="${pad}" y="${y}" width="${tableW}" height="${rowH}" fill="#07734d"/>`);
  parts.push(
    cellText(
      input.table.columns.map((c) => c.label),
      y + 33,
      true,
      "#ffffff",
    ),
  );
  y += rowH;
  if (rows.length === 0) {
    parts.push(
      `<text x="${pad + 14}" y="${y + 34}" font-size="28" fill="#5b6b60">${esc(input.table.emptyText)}</text>`,
    );
    y += rowH;
  }
  rows.forEach((row, i) => {
    if (i % 2 === 1) {
      parts.push(`<rect x="${pad}" y="${y}" width="${tableW}" height="${rowH}" fill="#f2f6f3"/>`);
    }
    parts.push(cellText(row, y + 33, false, "#17211b"));
    y += rowH;
  });
  if (truncated > 0) {
    parts.push(
      `<text x="${pad + 14}" y="${y + 34}" font-size="26" fill="#5b6b60">আরও ${truncated}টি লাইন PDF রিপোর্টে আছে</text>`,
    );
    y += rowH;
  }
  if (input.table.totalRow) {
    parts.push(`<rect x="${pad}" y="${y}" width="${tableW}" height="${rowH}" fill="#e3efe7"/>`);
    parts.push(cellText(input.table.totalRow, y + 33, true, "#17211b"));
    y += rowH;
  }
  parts.push(
    `<text x="${pad}" y="${height - 34}" font-size="24" fill="#5b6b60">${esc(FOOTER)}</text>`,
  );
  const { regular, bold } = fonts();
  const fontFace = (bytes: Buffer, weight: number) =>
    `@font-face{font-family:'Hind Siliguri';font-weight:${weight};src:url(data:font/ttf;base64,${bytes.toString("base64")});}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${PNG_W}" height="${height}"><style>${fontFace(regular, 400)}${fontFace(bold, 700)} text{font-family:'Hind Siliguri',sans-serif;}</style>${parts.join("")}</svg>`;
}

export async function renderBranchImage(
  b: BranchNightlyReport,
  category: ReportCategory,
): Promise<Uint8Array> {
  return svgToPng(
    tableSvg({
      heading: b.branchName,
      subheading: `দৈনিক রিপোর্ট · ${formatDateBn(b.date)}`,
      table: branchTable(b, category, false),
      summary: branchSummaryLines(b, false).slice(0, 4),
    }),
  );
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
          formatTaka(b.salesTotals.due),
        ]),
        totalRow: [
          "সর্বমোট",
          String(t.salesCount),
          formatTaka(t.salesTotal),
          formatTaka(t.salesPaid),
          formatTaka(t.salesDue),
        ],
        emptyText: "কোনো শাখা নেই",
      };
    case "stock":
      return {
        title: "সব শাখা — স্টক",
        subtitle: "বর্তমান স্টক (IMEI ছাড়া)",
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
        subtitle: "বর্তমান বকেয়া",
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
  return svgToPng(
    tableSvg({
      heading: "সব শাখার রিপোর্ট",
      subheading: `দৈনিক রিপোর্ট · ${formatDateBn(c.date)}`,
      table,
      summary,
    }),
  );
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
    customerOverdueTotal: b.customerOverdueTotal,
    partnerGroups: b.partnerGroups,
    partnerTotal: b.partnerTotal,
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

function monthlySummaryLines(b: BranchMonthlyReport, includeCost: boolean): [string, string][] {
  const lines: [string, string][] = [
    ["মাসের বিক্রি", `${b.salesTotals.count}টি · ${formatTaka(b.salesTotals.total)}`],
    ["জমা হয়েছে", formatTaka(b.salesTotals.paid)],
    ["মাসের ক্রয়", formatTaka(b.purchaseTotals.total)],
    ["মাসের খরচ", formatTaka(b.expenseTotal)],
    ["ডিলার হাউসে জমা", formatTaka(b.cash.hqDeposits)],
    ["মাস শেষে ক্যাশ", formatTaka(b.cash.closingCash)],
    ["স্টক (মাস শেষে)", `${b.stockTotals.qty}টি · ${formatTaka(b.stockTotals.retailValue)}`],
  ];
  if (includeCost) lines.push(["স্টক ক্রয়মূল্য", formatTaka(b.stockTotals.costValue)]);
  lines.push(
    ["গ্রাহক বকেয়া (মাস শেষে)", formatTaka(b.customerDueTotal)],
    ["পার্টনার পাওনা (মাস শেষে)", formatTaka(b.partnerTotal)],
  );
  return lines;
}

function monthlyTables(b: BranchMonthlyReport, includeCost: boolean): Table[] {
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
  stock.subtitle = `মাস শেষের স্টক · ${b.stockTotals.products}টি মডেল, ${b.stockTotals.qty}টি ফোন (IMEI ছাড়া)`;
  const due = dueTable(daily);
  due.subtitle = "মাস শেষের বকেয়া · গ্রাহক বকেয়া ও পার্টনার কোম্পানির পাওনা আলাদা";
  return [sales, purchaseTable(b), expense, cashTable(b), due, stock];
}

export async function renderBranchMonthlyPdf(b: BranchMonthlyReport): Promise<Uint8Array> {
  return buildPdf(b.branchName, `মাসিক রিপোর্ট · ${formatMonthBn(b.month)}`, [
    { summary: monthlySummaryLines(b, false), tables: monthlyTables(b, false) },
  ]);
}

export async function renderCombinedMonthlyPdf(c: CombinedMonthlyReport): Promise<Uint8Array> {
  const t = c.totals;
  const summaryTable: Table = {
    title: "সব শাখার মাসিক সারসংক্ষেপ",
    subtitle: formatMonthBn(c.month),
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
  return buildPdf("সব শাখার মাসিক রিপোর্ট", `মাসিক রিপোর্ট · ${formatMonthBn(c.month)}`, [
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
      ],
      tables: [summaryTable],
    },
    ...c.branches.map((b) => ({
      title: b.branchName,
      pageBreakBefore: true,
      summary: monthlySummaryLines(b, true),
      tables: monthlyTables(b, true),
    })),
  ]);
}
