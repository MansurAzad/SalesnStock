/**
 * Boss nightly summary file rendering — server only, lazy-loaded.
 *
 * Telegram on Android does not preview SVG documents (the boss saw a
 * blank .svg file, 2026-12-12), so the nightly summary is rendered
 * as a real PNG and a one-page PDF:
 *  - PNG: shape-only SVG background + Pango text layers in the
 *    embedded Hind Siliguri font (nightly-text.server.ts). SVG
 *    <text> with a base64 @font-face rendered as tofu boxes on
 *    Vercel (librsvg ignores @font-face, no system fonts there) —
 *    never rasterise SVG text on the server.
 *  - PDF: pdf-lib + @foliojs-fork/fontkit loaded through
 *    `loadFontkit()` (the __dirname/.trie shim in
 *    nightly-text.server.ts; without it the bundled fontkit throws
 *    on Vercel and the PDF silently never arrived).
 *
 * This module is imported dynamically from the send path only, so the
 * native/heavy deps never enter the normal SSR graph.
 */
import { summaryRows, type BranchDailySummary } from "@/lib/boss-nightly";
import {
  HIND_SILIGURI_BOLD_BASE64,
  HIND_SILIGURI_REGULAR_BASE64,
} from "@/lib/nightly-fonts.server";
import { fontkitForPdfLib, renderPngWithText, type PngTextSpec } from "@/lib/nightly-text.server";

const PNG_WIDTH = 1080;
const HEADER_HEIGHT = 210;
const ROW_HEIGHT = 92;
const FOOTER_HEIGHT = 90;

/** Render the summary card to PNG bytes (1080 px wide). */
export async function renderBranchDailySummaryPng(
  summary: BranchDailySummary,
): Promise<Uint8Array> {
  const rows = summaryRows(summary);
  const height = HEADER_HEIGHT + rows.length * ROW_HEIGHT + FOOTER_HEIGHT;
  const title = summary.isDealerHouse ? "Dealer House" : (summary.brand ?? "Brand Shop");
  const shapes = [
    `<rect width="${PNG_WIDTH}" height="${height}" fill="#ffffff"/>`,
    `<rect width="${PNG_WIDTH}" height="170" fill="#0f172a"/>`,
    ...rows.map((_, i) => {
      const y = HEADER_HEIGHT + i * ROW_HEIGHT;
      return `<rect x="48" y="${y + 14}" width="984" height="78" rx="14" fill="${i % 2 === 0 ? "#f8fafc" : "#ffffff"}"/>`;
    }),
  ].join("");
  const texts: PngTextSpec[] = [
    {
      text: summary.branchName,
      x: 48,
      y: 34,
      size: 44,
      bold: true,
      color: "#ffffff",
      maxWidth: PNG_WIDTH - 96,
    },
    {
      text: `${title} · Daily summary · ${summary.date}`,
      x: 48,
      y: 98,
      size: 32,
      color: "#cbd5e1",
      maxWidth: PNG_WIDTH - 96,
    },
    ...rows.flatMap((row, i): PngTextSpec[] => {
      const y = HEADER_HEIGHT + i * ROW_HEIGHT;
      return [
        {
          text: row.label,
          x: 76,
          y: y + 36,
          size: 34,
          color: "#475569",
          maxWidth: 560,
        },
        {
          text: row.value,
          x: 1004,
          y: y + 34,
          size: 36,
          bold: true,
          color: row.highlight ? "#166534" : "#111827",
          anchor: "end",
          maxWidth: 380,
        },
      ];
    }),
    {
      text: "SalesnStock · Figures up to the send time.",
      x: 48,
      y: height - 62,
      size: 26,
      color: "#94a3b8",
      maxWidth: PNG_WIDTH - 96,
    },
  ];
  return renderPngWithText({
    width: PNG_WIDTH,
    height,
    backgroundSvg: `<svg xmlns="http://www.w3.org/2000/svg" width="${PNG_WIDTH}" height="${height}" viewBox="0 0 ${PNG_WIDTH} ${height}">${shapes}</svg>`,
    texts,
  });
}

/** A4 PDF with the same figures as the summary image (dealer-house
 *  summaries flow onto a second page). */
export async function renderBranchDailySummaryPdf(
  summary: BranchDailySummary,
): Promise<Uint8Array> {
  const { PDFDocument, rgb } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  doc.registerFontkit((await fontkitForPdfLib()) as never);
  // Data-URI strings (not Uint8Array) keep embedFont's validators
  // happy in every realm — same form as nightly-reports-render.
  const regular = await doc.embedFont(`data:font/ttf;base64,${HIND_SILIGURI_REGULAR_BASE64}`, {
    subset: true,
  });
  const bold = await doc.embedFont(`data:font/ttf;base64,${HIND_SILIGURI_BOLD_BASE64}`, {
    subset: true,
  });

  let page = doc.addPage([595, 842]); // A4 portrait
  const margin = 48;
  const width = 595 - margin * 2;
  const dark = rgb(0.06, 0.09, 0.16);
  const muted = rgb(0.29, 0.33, 0.39);
  const green = rgb(0.09, 0.4, 0.2);

  page.drawRectangle({ x: 0, y: 842 - 110, width: 595, height: 110, color: dark });
  page.drawText(summary.branchName, {
    x: margin,
    y: 842 - 58,
    size: 24,
    font: bold,
    color: rgb(1, 1, 1),
  });
  const title = summary.isDealerHouse ? "Dealer House" : (summary.brand ?? "Brand Shop");
  page.drawText(`${title} · Daily summary · ${summary.date}`, {
    x: margin,
    y: 842 - 86,
    size: 13,
    font: regular,
    color: rgb(0.8, 0.85, 0.9),
  });

  let y = 842 - 150;
  for (const [i, row] of summaryRows(summary).entries()) {
    // 0110: dealer-house rows overflow one page — continue on a
    // fresh page instead of drawing off the bottom.
    if (y < 84) {
      page = doc.addPage([595, 842]);
      y = 842 - 72;
    }
    if (i % 2 === 0) {
      page.drawRectangle({
        x: margin,
        y: y - 12,
        width,
        height: 40,
        color: rgb(0.97, 0.98, 0.99),
      });
    }
    page.drawText(row.label, { x: margin + 14, y, size: 14, font: regular, color: muted });
    const valueWidth = bold.widthOfTextAtSize(row.value, 15);
    page.drawText(row.value, {
      x: margin + width - 14 - valueWidth,
      y,
      size: 15,
      font: bold,
      color: row.highlight ? green : rgb(0.07, 0.09, 0.15),
    });
    y -= 46;
  }

  for (const p of doc.getPages()) {
    p.drawText(
      "SalesnStock · Figures up to the send time; sales after that appear in the next nightly summary.",
      { x: margin, y: 48, size: 10, font: regular, color: rgb(0.58, 0.64, 0.72) },
    );
  }
  doc.setTitle(`Daily summary — ${summary.branchName} (${summary.date})`);
  doc.setCreator("SalesnStock nightly summary");
  return doc.save();
}
