/**
 * Bank / MFS reconciliation auto-match (0119) — pure helpers
 * + RPC wrappers.
 *
 * Statements arrive only as files/paste the staff member
 * supplies (CSV, Excel .xlsx, pasted rows). No bank
 * credentials, no bank API. Column mapping is guessed from
 * the header row and confirmed in a preview before import;
 * the server guards duplicates by file hash and by per-line
 * fingerprint, scores auto-match candidates, and keeps
 * split matches exact on both sides.
 */
import { supabase } from "@/integrations/supabase/client";

export const BR_MANAGE_ROLES = ["super_admin", "dealer_admin", "accountant"] as const;
export const BR_VIEW_ALL_ROLES = [
  "super_admin",
  "dealer_admin",
  "accountant",
  "dealer_manager",
  "auditor",
  "owner",
] as const;
/** Branch manager: own-branch accounts, read-only. SR/sales: nothing. */
export const BR_PAGE_ROLES = [...BR_VIEW_ALL_ROLES, "branch_manager"] as const;

export function canManageBankRecon(roles: readonly string[]): boolean {
  return roles.some((r) => (BR_MANAGE_ROLES as readonly string[]).includes(r));
}
export function canViewBankReconPage(roles: readonly string[]): boolean {
  return roles.some((r) => (BR_PAGE_ROLES as readonly string[]).includes(r));
}
export function isBankReconReadOnly(roles: readonly string[]): boolean {
  return !canManageBankRecon(roles);
}

export const SOURCE_LABELS: Record<string, string> = {
  retailer_collection: "Retailer collection",
  customer_collection: "Customer collection",
  supplier_payment: "Supplier payment",
  policy_receipt: "Policy brand receipt",
  policy_payout: "Policy SR payout",
  transfer_in: "Transfer settlement in",
  transfer_out: "Transfer settlement out",
  expense: "Expense",
  transaction: "Cash-book entry",
  journal_entry: "Bank charge / interest journal",
};

export const ENTRY_KINDS = [
  { key: "bank_charge", label: "Bank charge", side: "debit" },
  { key: "other_expense", label: "Other expense", side: "debit" },
  { key: "interest", label: "Interest received", side: "credit" },
  { key: "other_income", label: "Other income", side: "credit" },
] as const;

export function confidenceLabel(score: number): string {
  if (score >= 90) return "Very high";
  if (score >= 75) return "High";
  if (score >= 55) return "Medium";
  return "Low";
}

export function ageingBucket(ageDays: number): string {
  if (ageDays <= 7) return "0-7 days";
  if (ageDays <= 30) return "8-30 days";
  if (ageDays <= 60) return "31-60 days";
  return "60+ days";
}

// ---------------------------------------------------------- parsing
export type StatementRow = string[];
export type ColumnMapping = {
  date: number;
  description: number;
  reference: number;
  debit: number;
  credit: number;
  /** Single signed amount column (alternative to debit/credit). */
  amount: number;
  balance: number;
  /** First data row index (rows above are header/preamble). */
  headerRow: number;
};

export type ParsedLine = {
  date: string;
  description: string;
  reference: string | null;
  debit: number;
  credit: number;
  balance: number | null;
  occurrence: number;
};

/** Split CSV/TSV/pasted text into rows (quoted cells honoured). */
export function parseDelimited(text: string): StatementRow[] {
  const clean = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const firstLine = clean.split("\n").find((l) => l.trim() !== "") ?? "";
  const delim = firstLine.includes("\t")
    ? "\t"
    : firstLine.split(";").length > firstLine.split(",").length
      ? ";"
      : ",";
  const rows: StatementRow[] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (quoted) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delim) {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\n") {
      row.push(cell.trim());
      cell = "";
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell.trim());
  if (row.some((c) => c !== "")) rows.push(row);
  return rows;
}

const HEADER_HINTS: Record<keyof Omit<ColumnMapping, "headerRow">, RegExp> = {
  date: /date|তারিখ/i,
  description: /desc|particular|narration|details|remarks|বিবরণ/i,
  reference: /ref|cheque|check|trx|transaction id|instrument/i,
  debit: /debit|withdraw|dr\b|paid out|money out/i,
  credit: /credit|deposit|cr\b|paid in|money in/i,
  amount: /^amount$|transaction amount/i,
  balance: /balance|closing/i,
};

/** Guess the header row + column mapping from statement rows. */
export function guessMapping(rows: StatementRow[]): ColumnMapping {
  let best: ColumnMapping = {
    date: 0,
    description: 1,
    reference: -1,
    debit: -1,
    credit: -1,
    amount: -1,
    balance: -1,
    headerRow: 0,
  };
  let bestScore = -1;
  rows.slice(0, 15).forEach((row, ri) => {
    const m: ColumnMapping = {
      date: -1,
      description: -1,
      reference: -1,
      debit: -1,
      credit: -1,
      amount: -1,
      balance: -1,
      headerRow: ri,
    };
    let score = 0;
    row.forEach((cell, ci) => {
      (Object.keys(HEADER_HINTS) as (keyof typeof HEADER_HINTS)[]).forEach((k) => {
        if (m[k] === -1 && HEADER_HINTS[k].test(cell)) {
          m[k] = ci;
          score++;
        }
      });
    });
    if (
      m.date !== -1 &&
      (m.debit !== -1 || m.credit !== -1 || m.amount !== -1) &&
      score > bestScore
    ) {
      bestScore = score;
      best = m;
    }
  });
  if (best.description === -1) best.description = best.date === 0 ? 1 : 0;
  return best;
}

/** Parse a money cell: commas, parentheses, Dr/Cr suffixes, signs. */
export function parseAmount(raw: string | null | undefined): number | null {
  if (raw == null) return null;
  let s = String(raw).trim();
  if (s === "" || s === "-" || s === "—") return null;
  let sign = 1;
  if (/^\(.*\)$/.test(s)) {
    sign = -1;
    s = s.slice(1, -1);
  }
  if (/\bdr\.?$/i.test(s)) {
    sign = -1;
    s = s.replace(/\bdr\.?$/i, "");
  } else if (/\bcr\.?$/i.test(s)) {
    s = s.replace(/\bcr\.?$/i, "");
  }
  s = s.replace(/,/g, "").replace(/[^\d.\-+]/g, "");
  if (s === "" || s === "-" || s === "+") return null;
  const n = Number(s);
  return Number.isFinite(n) ? sign * n : null;
}

/**
 * Parse a statement date to YYYY-MM-DD. Accepts ISO,
 * DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY, DD MMM YYYY, and
 * Excel serial numbers. Ambiguous slash dates are read
 * day-first (Bangladesh bank statements).
 */
export function parseStatementDate(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (s === "") return null;
  // Excel serial (days since 1899-12-30).
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const serial = Number(s);
    if (serial > 30000 && serial < 80000) {
      const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86400000);
      return d.toISOString().slice(0, 10);
    }
  }
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) return iso(Number(m[1]), Number(m[2]), Number(m[3]));
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/);
  if (m) {
    let y = Number(m[3]);
    if (y < 100) y += 2000;
    return iso(y, Number(m[2]), Number(m[1]));
  }
  m = s.match(/^(\d{1,2})[ -]([A-Za-z]{3,9})[ -](\d{2,4})/);
  if (m) {
    const months = [
      "jan",
      "feb",
      "mar",
      "apr",
      "may",
      "jun",
      "jul",
      "aug",
      "sep",
      "oct",
      "nov",
      "dec",
    ];
    const mi = months.indexOf((m[2] ?? "").slice(0, 3).toLowerCase());
    if (mi >= 0) {
      let y = Number(m[3]);
      if (y < 100) y += 2000;
      return iso(y, mi + 1, Number(m[1]));
    }
  }
  return null;
}

function iso(y: number, mo: number, d: number): string | null {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d)
    return null;
  return dt.toISOString().slice(0, 10);
}

export type NormalizeResult = {
  lines: ParsedLine[];
  errors: { row: number; message: string }[];
};

/** Turn mapped rows into import lines; bad rows are reported, not hidden. */
export function normalizeRows(rows: StatementRow[], map: ColumnMapping): NormalizeResult {
  const lines: ParsedLine[] = [];
  const errors: { row: number; message: string }[] = [];
  const seen = new Map<string, number>();
  rows.slice(map.headerRow + 1).forEach((row, i) => {
    const rowNo = map.headerRow + i + 2;
    const cell = (idx: number) => (idx >= 0 ? (row[idx] ?? "") : "");
    const date = parseStatementDate(cell(map.date));
    if (!date) {
      if (row.some((c) => c.trim() !== ""))
        errors.push({ row: rowNo, message: "No readable date — row skipped" });
      return;
    }
    let debit = 0;
    let credit = 0;
    if (map.amount >= 0 && map.debit < 0 && map.credit < 0) {
      const amt = parseAmount(cell(map.amount));
      if (amt == null || amt === 0) {
        errors.push({ row: rowNo, message: "No amount — row skipped" });
        return;
      }
      if (amt < 0) debit = -amt;
      else credit = amt;
    } else {
      debit = Math.abs(parseAmount(cell(map.debit)) ?? 0);
      credit = Math.abs(parseAmount(cell(map.credit)) ?? 0);
      if (debit > 0 === credit > 0) {
        errors.push({
          row: rowNo,
          message: "Needs exactly one of debit / credit — row skipped",
        });
        return;
      }
    }
    const description = cell(map.description).trim();
    const reference = cell(map.reference).trim() || null;
    const balance = map.balance >= 0 ? parseAmount(cell(map.balance)) : null;
    const key = [
      date,
      description.toLowerCase(),
      reference ?? "",
      debit,
      credit,
      balance ?? "",
    ].join("|");
    const occurrence = (seen.get(key) ?? 0) + 1;
    seen.set(key, occurrence);
    lines.push({
      date,
      description,
      reference,
      debit: round2(debit),
      credit: round2(credit),
      balance: balance == null ? null : round2(balance),
      occurrence,
    });
  });
  return { lines, errors };
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// ---------------------------------------------------------- xlsx read
/**
 * Minimal .xlsx reader (first sheet): zip central directory
 * + stored/deflate entries + shared strings. No new
 * dependency; DecompressionStream is built into browsers
 * and Node 22.
 */
export async function parseXlsx(bytes: Uint8Array): Promise<StatementRow[]> {
  const files = await unzip(bytes);
  const shared: string[] = [];
  const ss = files.get("xl/sharedStrings.xml");
  if (ss) {
    for (const si of ss.match(/<si>[\s\S]*?<\/si>/g) ?? []) {
      shared.push(
        [...si.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => xmlUnescape(m[1] ?? "")).join(""),
      );
    }
  }
  const sheetName =
    [...files.keys()].find((k) => /^xl\/worksheets\/sheet1\.xml$/.test(k)) ??
    [...files.keys()].find((k) => /^xl\/worksheets\/.+\.xml$/.test(k));
  if (!sheetName) throw new Error("No worksheet found in this Excel file");
  const xml = files.get(sheetName) ?? "";
  const rows: StatementRow[] = [];
  for (const rowXml of xml.match(/<row[^>]*>[\s\S]*?<\/row>/g) ?? []) {
    const cells: StatementRow = [];
    for (const c of rowXml.matchAll(/<c\s+([^>]*)>([\s\S]*?)<\/c>|<c\s+([^>]*)\/>/g)) {
      const attrs = c[1] ?? c[3] ?? "";
      const inner = c[2] ?? "";
      const ref = attrs.match(/r="([A-Z]+)\d+"/)?.[1] ?? "";
      const idx = ref ? colIndex(ref) : cells.length;
      const type = attrs.match(/t="([^"]+)"/)?.[1];
      let value = "";
      if (type === "inlineStr") {
        value = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)]
          .map((m) => xmlUnescape(m[1] ?? ""))
          .join("");
      } else {
        const v = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? "";
        value = type === "s" ? (shared[Number(v)] ?? "") : xmlUnescape(v);
      }
      while (cells.length <= idx) cells.push("");
      cells[idx] = value.trim();
    }
    if (cells.some((c) => c !== "")) rows.push(cells);
  }
  return rows;
}

function colIndex(letters: string): number {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&");
}

async function unzip(bytes: Uint8Array): Promise<Map<string, string>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // End of central directory record.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 66000); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("This is not a valid .xlsx file");
  const count = view.getUint16(eocd + 10, true);
  let off = view.getUint32(eocd + 16, true);
  const out = new Map<string, string>();
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(off, true) !== 0x02014b50) break;
    const method = view.getUint16(off + 10, true);
    const compSize = view.getUint32(off + 20, true);
    const nameLen = view.getUint16(off + 28, true);
    const extraLen = view.getUint16(off + 30, true);
    const commentLen = view.getUint16(off + 32, true);
    const localOff = view.getUint32(off + 42, true);
    const name = decoder.decode(bytes.subarray(off + 46, off + 46 + nameLen));
    if (name.endsWith(".xml") || name.endsWith(".rels")) {
      const lNameLen = view.getUint16(localOff + 26, true);
      const lExtraLen = view.getUint16(localOff + 28, true);
      const start = localOff + 30 + lNameLen + lExtraLen;
      const comp = bytes.subarray(start, start + compSize);
      if (method === 0) {
        out.set(name, decoder.decode(comp));
      } else if (method === 8) {
        const stream = new Blob([comp as BlobPart])
          .stream()
          .pipeThrough(new DecompressionStream("deflate-raw"));
        out.set(name, await new Response(stream).text());
      }
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** SHA-256 hex of file bytes/text — the duplicate-file guard key. */
export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------- scoring
/** Client mirror of the server br_score (for preview/tests). */
export function scoreCandidate(input: {
  accountKind: "bank" | "mfs";
  provider?: string | null;
  matchWindowDays: number;
  accountBranchId?: string | null;
  line: { date: string; description: string; reference?: string | null; remaining: number };
  candidate: {
    remaining: number;
    date: string;
    method?: string | null;
    reference?: string | null;
    label: string;
    branchId?: string | null;
  };
}): number {
  const { line, candidate: c } = input;
  let score = 0;
  if (Math.abs(c.remaining - line.remaining) < 0.005) score += 50;
  else if (c.remaining < line.remaining) score += 25;
  else score += 15;
  const days = Math.abs(Math.round((Date.parse(c.date) - Date.parse(line.date)) / 86400000));
  score += days === 0 ? 20 : days <= 2 ? 15 : days <= input.matchWindowDays ? 8 : 0;
  const desc = line.description.toLowerCase();
  const cref = (c.reference ?? "").trim().toLowerCase();
  const ref = (line.reference ?? "").trim().toLowerCase();
  if (cref && (desc.includes(cref) || (ref && (ref === cref || cref.includes(ref))))) score += 25;
  if (input.accountKind === "mfs") {
    if (c.method === input.provider) score += 10;
    else if (["bkash", "nagad", "rocket"].includes(c.method ?? "")) score -= 10;
  } else {
    if (["bank", "cheque", "card", "online"].includes(c.method ?? "")) score += 10;
    else if (["bkash", "nagad", "rocket"].includes(c.method ?? "")) score -= 10;
  }
  if (input.accountBranchId && c.branchId === input.accountBranchId) score += 5;
  const toks = new Set(
    c.label
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 4),
  );
  let hits = 0;
  toks.forEach((t) => {
    if (desc.includes(t)) hits++;
  });
  score += Math.min(10, hits * 5);
  return Math.max(0, Math.min(100, score));
}

// ---------------------------------------------------------- types
export type BankReconAccount = {
  id: string;
  name: string;
  kind: "bank" | "mfs";
  provider: string | null;
  bank_name: string | null;
  account_name: string | null;
  account_no: string | null;
  branch_id: string | null;
  branch_name?: string | null;
  brand: string | null;
  bank_account_id: string | null;
  brand_bank_account_id: string | null;
  opening_balance: number;
  opening_date: string | null;
  match_window_days: number;
  auto_threshold: number;
  active: boolean;
  note?: string | null;
  unmatched_count?: number;
  unmatched_amount?: number;
  line_count?: number;
  last_import_at?: string | null;
};

export type BankReconLine = {
  id: string;
  import_id: string;
  line_no: number;
  txn_date: string;
  description: string;
  reference: string | null;
  debit: number;
  credit: number;
  balance: number | null;
  status: "unmatched" | "partial" | "matched" | "ignored";
  matched_amount: number;
  remaining: number;
  entry_kind: string | null;
  ignore_reason: string | null;
  age_days: number;
  matches: {
    id: string;
    source_kind: string;
    source_id: string;
    amount: number;
    match_type: string;
    confidence: number | null;
    note: string | null;
  }[];
};

export type BankReconCandidate = {
  source_kind: string;
  source_id: string;
  direction: "in" | "out";
  amount: number;
  remaining: number;
  txn_date: string;
  method: string | null;
  reference: string | null;
  label: string;
  score?: number;
};

export type BankReconWorkspace = {
  can_manage: boolean;
  from: string;
  to: string;
  account: BankReconAccount;
  summary: {
    opening_balance: number;
    statement_credits: number;
    statement_debits: number;
    statement_balance: number;
    book_in: number;
    book_out: number;
    bank_entries_net: number;
    book_balance: number;
    difference: number;
    matched_amount: number;
    unmatched_statement_net: number;
    outstanding_book_net: number;
    line_counts: Record<string, number>;
  };
  ageing: { bucket: string; count: number; amount: number }[];
  imports: {
    id: string;
    source: string;
    file_name: string | null;
    period_from: string | null;
    period_to: string | null;
    row_count: number;
    inserted_count: number;
    skipped_count: number;
    status: string;
    created_at: string;
  }[];
  lines: BankReconLine[];
  outstanding_book: BankReconCandidate[];
};

export type BankReconAccountsPayload = {
  can_manage: boolean;
  can_view_all: boolean;
  accounts: BankReconAccount[];
  existing_bank_accounts: {
    id: string;
    name: string;
    bank_name: string | null;
    account_no: string | null;
    branch_id: string | null;
    opening_balance: number;
  }[];
  existing_brand_bank_accounts: {
    id: string;
    brand: string;
    bank_name: string;
    account_name: string | null;
    account_number: string;
  }[];
  branches: { id: string; name: string; is_dealer_house: boolean }[];
};

/** Excel rows for the reconciliation report. */
export function bankReconExcelRows(ws: BankReconWorkspace): (string | number)[][] {
  const s = ws.summary;
  const head: (string | number)[][] = [
    [`Bank/MFS reconciliation — ${ws.account.name}`],
    [`Period ${ws.from} to ${ws.to}`],
    ["Opening balance", s.opening_balance],
    ["Statement credits", s.statement_credits],
    ["Statement debits", s.statement_debits],
    ["Statement balance", s.statement_balance],
    ["Book in", s.book_in],
    ["Book out", s.book_out],
    ["Bank charge/interest entries (net)", s.bank_entries_net],
    ["Book balance", s.book_balance],
    ["Difference (statement - book)", s.difference],
    ["Matched amount", s.matched_amount],
    ["Unmatched statement (net)", s.unmatched_statement_net],
    ["Outstanding book (net)", s.outstanding_book_net],
    [],
    [
      "Date",
      "Description",
      "Reference",
      "Debit",
      "Credit",
      "Balance",
      "Status",
      "Matched",
      "Remaining",
    ],
  ];
  const body = ws.lines.map((l) => [
    l.txn_date,
    l.description,
    l.reference ?? "",
    l.debit || "",
    l.credit || "",
    l.balance ?? "",
    l.status,
    l.matched_amount,
    l.remaining,
  ]);
  const outstanding: (string | number)[][] = [
    [],
    ["Outstanding book items"],
    ["Date", "Type", "Label", "Direction", "Amount", "Remaining", "Method", "Reference"],
    ...ws.outstanding_book.map((c) => [
      c.txn_date,
      SOURCE_LABELS[c.source_kind] ?? c.source_kind,
      c.label,
      c.direction,
      c.amount,
      c.remaining,
      c.method ?? "",
      c.reference ?? "",
    ]),
  ];
  return [...head, ...body, ...outstanding];
}

// ------------------------------------------------------------ RPCs
const db = supabase as unknown as {
  rpc: (
    fn: string,
    args?: Record<string, unknown>,
  ) => Promise<{ data: unknown; error: { message: string } | null }>;
};

async function rpc<T>(fn: string, args?: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(error.message);
  return data as T;
}

export const listBankReconAccounts = () =>
  rpc<BankReconAccountsPayload>("list_bank_recon_accounts");

export const upsertBankStatementAccount = (p: Record<string, unknown>) =>
  rpc<string>("upsert_bank_statement_account", { p });

export const deleteBankStatementAccount = (id: string, reason: string) =>
  rpc<{ deleted: boolean }>("delete_bank_statement_account", {
    _id: id,
    _reason: reason,
  });

export const importBankStatement = (input: {
  account: string;
  source: "csv" | "excel" | "paste" | "manual";
  fileName?: string | null;
  fileHash?: string | null;
  mapping: ColumnMapping;
  lines: ParsedLine[];
}) =>
  rpc<{
    duplicate_file: boolean;
    import_id: string;
    inserted: number;
    skipped: number;
    message?: string;
  }>("import_bank_statement", {
    _account: input.account,
    _source: input.source,
    _file_name: input.fileName ?? null,
    _file_hash: input.fileHash ?? null,
    _mapping: input.mapping,
    _lines: input.lines,
  });

export const voidBankImport = (importId: string, reason: string) =>
  rpc<{ voided: boolean }>("void_bank_import", {
    _import: importId,
    _reason: reason,
  });

export const getBankRecon = (account: string, from: string, to: string, status?: string | null) =>
  rpc<BankReconWorkspace>("get_bank_recon", {
    _account: account,
    _from: from,
    _to: to,
    _status: status ?? null,
  });

export const bankReconSuggestions = (line: string) =>
  rpc<{ line_id: string; remaining: number; suggestions: BankReconCandidate[] }>(
    "bank_recon_suggestions",
    { _line: line, _limit: 10 },
  );

export const autoMatchBankRecon = (account: string, from: string, to: string) =>
  rpc<{ lines_seen: number; applied: number; details: unknown[] }>("auto_match_bank_recon", {
    _account: account,
    _from: from,
    _to: to,
  });

export const matchBankLine = (input: {
  line: string;
  sourceKind: string;
  sourceId: string;
  amount?: number | null;
  note?: string | null;
}) =>
  rpc<{ match_id: string; amount: number }>("match_bank_line", {
    _line: input.line,
    _source_kind: input.sourceKind,
    _source_id: input.sourceId,
    _amount: input.amount ?? null,
    _note: input.note ?? null,
  });

export const unmatchBankLine = (match: string, reason?: string) =>
  rpc<{ unmatched: boolean }>("unmatch_bank_line", {
    _match: match,
    _reason: reason ?? null,
  });

export const ignoreBankLine = (line: string, ignored: boolean, reason?: string) =>
  rpc<{ ignored: boolean }>("ignore_bank_line", {
    _line: line,
    _ignored: ignored,
    _reason: reason ?? null,
  });

export const createBankEntry = (input: {
  line: string;
  kind: string;
  note?: string | null;
  chartCode?: string | null;
}) =>
  rpc<{ journal_entry_id: string; voucher_no: string; amount: number }>("create_bank_entry", {
    _line: input.line,
    _kind: input.kind,
    _note: input.note ?? null,
    _chart_code: input.chartCode ?? null,
  });
