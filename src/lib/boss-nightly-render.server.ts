/**
 * Boss nightly summary file rendering — server only, lazy-loaded.
 *
 * Telegram on Android does not preview SVG documents (the boss saw a
 * blank .svg file, 2026-12-12), so the nightly summary is rasterised
 * to a real PNG and also rendered as a one-page PDF:
 *  - PNG: sharp (librsvg + Pango) over the pure SVG renderer, with
 *    Hind Siliguri embedded as a base64 @font-face (same approach as
 *    nightly-reports-render.server.ts) so Bangla branch names and the
 *    ৳ sign shape correctly on the fontless server.
 *  - PDF: pdf-lib + @foliojs-fork/fontkit (transpiled bundle only —
 *    see nightly-reports-render.server.ts for the jsnext:main crash)
 *    with the same embedded Hind Siliguri fonts.
 *
 * This module is imported dynamically from the send path only, so the
 * native/heavy deps never enter the normal SSR graph.
 */
import { Buffer } from "node:buffer";
import {
  renderBranchDailySummarySvg,
  summaryRows,
  type BranchDailySummary,
} from "@/lib/boss-nightly";
import {
  HIND_SILIGURI_BOLD_BASE64,
  HIND_SILIGURI_REGULAR_BASE64,
} from "@/lib/nightly-fonts.server";

function fontFaceCss(): string {
  const face = (base64: string, weight: number) =>
    `@font-face{font-family:'Hind Siliguri';font-weight:${weight};src:url(data:font/ttf;base64,${base64});}`;
  return (
    face(HIND_SILIGURI_REGULAR_BASE64, 400) +
    face(HIND_SILIGURI_BOLD_BASE64, 700) +
    // CSS font-family beats the SVG presentation attributes, so this
    // one rule switches every text node to the embedded font.
    `text{font-family:'Hind Siliguri',sans-serif;}`
  );
}

/** Rasterise the summary SVG to PNG bytes (1080 px wide). */
export async function renderBranchDailySummaryPng(
  summary: BranchDailySummary,
): Promise<Uint8Array> {
  const svg = renderBranchDailySummarySvg(summary).replace(
    /(<svg[^>]*>)/,
    `$1<style>${fontFaceCss()}</style>`,
  );
  const sharp = (await import("sharp")).default;
  return new Uint8Array(await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer());
}

/** One-page A4 PDF with the same figures as the summary image. */
export async function renderBranchDailySummaryPdf(
  summary: BranchDailySummary,
): Promise<Uint8Array> {
  const { PDFDocument, rgb } = await import("pdf-lib");
  const fontkit = (await import("@foliojs-fork/fontkit/index.js")).default;
  const doc = await PDFDocument.create();
  // pdf-lib hands fontkit a plain Uint8Array; fontkit's format probe
  // needs a real Buffer (same wrapper as nightly-reports-render).
  doc.registerFontkit({
    create: (data: Uint8Array) =>
      (fontkit as { create: (b: Buffer) => unknown }).create(
        Buffer.isBuffer(data) ? data : Buffer.from(data),
      ),
  } as never);
  const regular = await doc.embedFont(`data:font/ttf;base64,${HIND_SILIGURI_REGULAR_BASE64}`, {
    subset: true,
  });
  const bold = await doc.embedFont(`data:font/ttf;base64,${HIND_SILIGURI_BOLD_BASE64}`, {
    subset: true,
  });

  const page = doc.addPage([595, 842]); // A4 portrait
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

  page.drawText(
    "SalesnStock · Figures up to the send time; sales after that appear in the next nightly summary.",
    { x: margin, y: 48, size: 10, font: regular, color: rgb(0.58, 0.64, 0.72) },
  );
  return doc.save();
}
