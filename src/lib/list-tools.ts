import { downloadXlsx, type XlsxCell, type XlsxSheet } from "@/lib/xlsx";
import { localToday } from "@/lib/date";

/**
 * Shared list tools (2027-01-02): every list page gets instant search,
 * Excel AND PDF export of the currently filtered rows (with totals),
 * and expand/collapse sections with remembered state.
 * PDF = print-ready HTML table opened for print / save-as-PDF
 * (no new dependency; Bangla text prints correctly).
 */

export type ListColumn<T> = {
  header: string;
  value: (row: T) => string | number | null | undefined;
  /** Include in the totals row (numeric columns). */
  total?: boolean;
};

export function matchesSearch(haystack: unknown, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return String(haystack ?? "")
    .toLowerCase()
    .includes(q);
}

/** Search across every given field of a row. */
export function searchRows<T>(rows: T[], query: string, fields: (row: T) => unknown[]): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((r) =>
    fields(r).some((f) =>
      String(f ?? "")
        .toLowerCase()
        .includes(q),
    ),
  );
}

export function exportFilename(base: string, ext: string, branch?: string): string {
  const clean = (s: string) => s.replace(/[^\w\u0980-\u09FF-]+/g, "-").replace(/^-+|-+$/g, "");
  return `${clean(base)}${branch ? `-${clean(branch)}` : ""}-${localToday()}.${ext}`;
}

function totalsRow<T>(rows: T[], columns: ListColumn<T>[]): XlsxCell[] {
  return columns.map((c, i) => {
    if (i === 0) return `Total (${rows.length})`;
    if (!c.total) return "";
    return rows.reduce((sum, r) => sum + (Number(c.value(r)) || 0), 0);
  });
}

export function exportListExcel<T>(
  title: string,
  rows: T[],
  columns: ListColumn<T>[],
  branch?: string,
): void {
  downloadXlsx(
    [
      {
        name: title.slice(0, 31),
        rows: [
          [title],
          columns.map((c) => c.header),
          ...rows.map((r) => columns.map((c) => c.value(r) ?? "")),
          totalsRow(rows, columns),
        ],
        headerRow: 2,
        widths: columns.map((c) => Math.max(14, c.header.length + 4)),
      },
    ],
    exportFilename(title, "xlsx", branch),
  );
}

const esc = (v: unknown) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

export function listPdfHtml<T>(
  title: string,
  rows: T[],
  columns: ListColumn<T>[],
  branch?: string,
): string {
  const head = columns.map((c) => `<th>${esc(c.header)}</th>`).join("");
  const body = rows
    .map(
      (r) =>
        `<tr>${columns
          .map((c) => {
            const v = c.value(r);
            const num = typeof v === "number";
            return `<td${num ? ' class="n"' : ""}>${esc(
              num ? (v as number).toLocaleString("en-IN") : v,
            )}</td>`;
          })
          .join("")}</tr>`,
    )
    .join("");
  const totals = totalsRow(rows, columns)
    .map(
      (v) =>
        `<td class="n"><b>${esc(typeof v === "number" ? v.toLocaleString("en-IN") : v)}</b></td>`,
    )
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;padding:20px;color:#111}h2{margin:0 0 4px}p{color:#555;font-size:12px;margin:0 0 12px}table{width:100%;border-collapse:collapse;font-size:12px}td,th{border-bottom:1px solid #ddd;padding:5px 7px;text-align:left}th{background:#f3f4f6}.n{text-align:right}@media print{body{padding:0}}</style>
</head><body><h2>${esc(title)}</h2><p>${branch ? `${esc(branch)} · ` : ""}${localToday()} · ${rows.length} rows</p>
<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody><tfoot><tr>${totals}</tr></tfoot></table>
</body></html>`;
}

export function exportListPdf<T>(
  title: string,
  rows: T[],
  columns: ListColumn<T>[],
  branch?: string,
): void {
  const w = window.open("", "_blank");
  if (!w) return;
  w.document.write(listPdfHtml(title, rows, columns, branch));
  w.document.close();
  w.focus();
  w.print();
}

/** Remembered expand/collapse state per page section. */
export function sectionOpenKey(page: string, section: string): string {
  return `section-open:${page}:${section}`;
}
export function readSectionOpen(page: string, section: string, fallback = true): boolean {
  try {
    const v = localStorage.getItem(sectionOpenKey(page, section));
    return v === null ? fallback : v === "1";
  } catch {
    return fallback;
  }
}
export function writeSectionOpen(page: string, section: string, open: boolean): void {
  try {
    localStorage.setItem(sectionOpenKey(page, section), open ? "1" : "0");
  } catch {
    /* private mode */
  }
}

/** Columns derived from plain record rows (existing CSV export rows). */
export function columnsFromRows(
  rows: Record<string, unknown>[],
): ListColumn<Record<string, unknown>>[] {
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return keys.map((k) => ({
    header: k,
    value: (r) => {
      const v = r[k];
      return typeof v === "number" || typeof v === "string" ? v : v == null ? "" : String(v);
    },
    total: rows.some((r) => typeof r[k] === "number"),
  }));
}

/** PDF (print / save-as-PDF) for existing Excel sheet exports. */
export function exportSheetsPdf(title: string, sheets: XlsxSheet[]): void {
  const sections = sheets
    .map((sheet) => {
      const rows = sheet.rows
        .map(
          (r, i) =>
            `<tr>${r
              .map((c) => {
                const num = typeof c === "number";
                const tag = i === (sheet.headerRow ?? 1) - 1 ? "th" : "td";
                return `<${tag}${num ? ' class="n"' : ""}>${esc(num ? (c as number).toLocaleString("en-IN") : c)}</${tag}>`;
              })
              .join("")}</tr>`,
        )
        .join("");
      return `<h3>${esc(sheet.name)}</h3><table><tbody>${rows}</tbody></table>`;
    })
    .join("");
  const w = window.open("", "_blank");
  if (!w) return;
  w.document.write(
    `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>body{font-family:system-ui,sans-serif;padding:20px;color:#111}table{width:100%;border-collapse:collapse;font-size:12px;margin-bottom:20px}td,th{border-bottom:1px solid #ddd;padding:5px 7px;text-align:left}th{background:#f3f4f6}.n{text-align:right}</style></head><body><h2>${esc(title)}</h2><p>${localToday()}</p>${sections}</body></html>`,
  );
  w.document.close();
  w.focus();
  w.print();
}
