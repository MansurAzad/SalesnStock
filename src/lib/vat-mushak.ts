/**
 * VAT / Mushak module (0121) — DEFAULT OFF.
 *
 * The module is a separate ledger that reads existing sales,
 * accessory sales and purchases after the fact. While VAT is
 * OFF (the shipped state, until the owner confirms VAT
 * registration/BIN and rates) nothing here can create an
 * entry, a note or a journal, and no existing invoice total
 * or flow changes. Even when ON, generation never writes
 * back into sales/purchases — it only records the VAT side.
 *
 * Registers are Mushak 6.1 (purchase) / 6.2 (sales) style,
 * the tax invoice is Mushak 6.3 style, credit/debit notes
 * are 6.7/6.8 style and the monthly summary is a Mushak
 * 9.1-style helper. This is a helper for the owner's
 * accountant, not a legal filing: no NBR / vat.gov.bd
 * integration, no credentials, no submission.
 *
 * Permissions: super_admin / dealer_admin / accountant
 * manage; enabling + BIN settings are Super Admin only;
 * dealer_manager read-only; everyone else gets nothing.
 * The 0121 RPCs enforce the same bounds server-side.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";

const db = supabase as unknown as SupabaseClient;

export const VAT_MANAGE_ROLES = ["super_admin", "dealer_admin", "accountant"] as const;
export const VAT_VIEW_ROLES = [...VAT_MANAGE_ROLES, "dealer_manager"] as const;

export function canManageVat(roles: readonly string[]): boolean {
  return roles.some((r) => (VAT_MANAGE_ROLES as readonly string[]).includes(r));
}
export function canViewVat(roles: readonly string[]): boolean {
  return roles.some((r) => (VAT_VIEW_ROLES as readonly string[]).includes(r));
}
export function isVatReadOnly(roles: readonly string[]): boolean {
  return canViewVat(roles) && !canManageVat(roles);
}

export type VatPriceMode = "inclusive" | "exclusive";
export type VatTreatment = "standard" | "reduced" | "zero" | "exempt";

export type VatSettings = {
  enabled: boolean;
  bin: string | null;
  registered_name: string | null;
  registered_address: string | null;
  price_mode: VatPriceMode;
  company_name: string | null;
  company_address: string | null;
  enabled_at: string | null;
};

export type VatRate = {
  id: string;
  category: string;
  brand: string | null;
  rate_pct: number;
  treatment: VatTreatment;
  effective_from: string;
  active: boolean;
  note: string | null;
};

export type VatEntry = {
  id: string;
  entry_date: string;
  direction: "output" | "input";
  source_type: "sale" | "accessory_sale" | "purchase" | "credit_note" | "debit_note";
  source_kind: string | null;
  source_id: string | null;
  branch_id: string | null;
  branch_name: string | null;
  mushak_no: string | null;
  invoice_no: string | null;
  party_name: string | null;
  party_bin: string | null;
  party_address: string | null;
  description: string | null;
  brand: string | null;
  category: string | null;
  qty: number;
  taxable_value: number;
  rate_pct: number;
  treatment: VatTreatment;
  vat_amount: number;
  total_value: number;
  price_mode: VatPriceMode;
  note: string | null;
  created_at: string;
};

export type VatNote = {
  id: string;
  note_type: "credit" | "debit";
  note_no: string;
  note_date: string;
  original_entry_id: string | null;
  reason: string;
  taxable_value: number;
  rate_pct: number;
  vat_amount: number;
};

export type VatSummary = {
  output_taxable: number;
  output_vat: number;
  output_vat_base: number;
  input_taxable: number;
  input_vat: number;
  input_vat_base: number;
  credit_note_vat: number;
  debit_note_vat: number;
  exempt_value: number;
  zero_value: number;
  net_vat: number;
  payable: number;
  refund_carried: number;
  entry_count: number;
  posted_to_accounting: boolean;
};

export type VatCentre = {
  from: string;
  to: string;
  can_manage: boolean;
  is_super_admin: boolean;
  settings: VatSettings;
  rates: VatRate[];
  entries: VatEntry[];
  entries_total: number;
  entries_truncated: boolean;
  notes: VatNote[];
  summary: VatSummary;
};

const num = (v: unknown) => Number(v ?? 0) || 0;

export function shapeVatCentre(raw: unknown): VatCentre {
  const d = (raw ?? {}) as Record<string, unknown>;
  const s = (d["settings"] ?? {}) as Record<string, unknown>;
  const sum = (d["summary"] ?? {}) as Record<string, unknown>;
  const entries = Array.isArray(d["entries"]) ? d["entries"] : [];
  const rates = Array.isArray(d["rates"]) ? d["rates"] : [];
  const notes = Array.isArray(d["notes"]) ? d["notes"] : [];
  return {
    from: String(d["from"] ?? ""),
    to: String(d["to"] ?? ""),
    can_manage: d["can_manage"] === true,
    is_super_admin: d["is_super_admin"] === true,
    settings: {
      enabled: s["enabled"] === true,
      bin: (s["bin"] as string | null) ?? null,
      registered_name: (s["registered_name"] as string | null) ?? null,
      registered_address: (s["registered_address"] as string | null) ?? null,
      price_mode: s["price_mode"] === "exclusive" ? "exclusive" : "inclusive",
      company_name: (s["company_name"] as string | null) ?? null,
      company_address: (s["company_address"] as string | null) ?? null,
      enabled_at: (s["enabled_at"] as string | null) ?? null,
    },
    rates: rates.map((r) => {
      const x = r as Record<string, unknown>;
      return {
        id: String(x["id"]),
        category: String(x["category"] ?? "all"),
        brand: (x["brand"] as string | null) ?? null,
        rate_pct: num(x["rate_pct"]),
        treatment: (x["treatment"] as VatTreatment) ?? "standard",
        effective_from: String(x["effective_from"] ?? ""),
        active: x["active"] !== false,
        note: (x["note"] as string | null) ?? null,
      };
    }),
    entries: entries.map((r) => {
      const x = r as Record<string, unknown>;
      return {
        id: String(x["id"]),
        entry_date: String(x["entry_date"] ?? ""),
        direction: x["direction"] === "input" ? "input" : "output",
        source_type: (x["source_type"] as VatEntry["source_type"]) ?? "sale",
        source_kind: (x["source_kind"] as string | null) ?? null,
        source_id: (x["source_id"] as string | null) ?? null,
        branch_id: (x["branch_id"] as string | null) ?? null,
        branch_name: (x["branch_name"] as string | null) ?? null,
        mushak_no: (x["mushak_no"] as string | null) ?? null,
        invoice_no: (x["invoice_no"] as string | null) ?? null,
        party_name: (x["party_name"] as string | null) ?? null,
        party_bin: (x["party_bin"] as string | null) ?? null,
        party_address: (x["party_address"] as string | null) ?? null,
        description: (x["description"] as string | null) ?? null,
        brand: (x["brand"] as string | null) ?? null,
        category: (x["category"] as string | null) ?? null,
        qty: num(x["qty"]),
        taxable_value: num(x["taxable_value"]),
        rate_pct: num(x["rate_pct"]),
        treatment: (x["treatment"] as VatTreatment) ?? "standard",
        vat_amount: num(x["vat_amount"]),
        total_value: num(x["total_value"]),
        price_mode: x["price_mode"] === "exclusive" ? "exclusive" : "inclusive",
        note: (x["note"] as string | null) ?? null,
        created_at: String(x["created_at"] ?? ""),
      };
    }),
    entries_total: num(d["entries_total"]),
    entries_truncated: d["entries_truncated"] === true,
    notes: notes.map((r) => {
      const x = r as Record<string, unknown>;
      return {
        id: String(x["id"]),
        note_type: x["note_type"] === "debit" ? "debit" : "credit",
        note_no: String(x["note_no"] ?? ""),
        note_date: String(x["note_date"] ?? ""),
        original_entry_id: (x["original_entry_id"] as string | null) ?? null,
        reason: String(x["reason"] ?? ""),
        taxable_value: num(x["taxable_value"]),
        rate_pct: num(x["rate_pct"]),
        vat_amount: num(x["vat_amount"]),
      };
    }),
    summary: {
      output_taxable: num(sum["output_taxable"]),
      output_vat: num(sum["output_vat"]),
      output_vat_base: num(sum["output_vat_base"]),
      input_taxable: num(sum["input_taxable"]),
      input_vat: num(sum["input_vat"]),
      input_vat_base: num(sum["input_vat_base"]),
      credit_note_vat: num(sum["credit_note_vat"]),
      debit_note_vat: num(sum["debit_note_vat"]),
      exempt_value: num(sum["exempt_value"]),
      zero_value: num(sum["zero_value"]),
      net_vat: num(sum["net_vat"]),
      payable: num(sum["payable"]),
      refund_carried: num(sum["refund_carried"]),
      entry_count: num(sum["entry_count"]),
      posted_to_accounting: sum["posted_to_accounting"] === true,
    },
  };
}

export async function fetchVatCentre(
  from: string,
  to: string,
  branch: string | null,
): Promise<VatCentre> {
  const { data, error } = await db.rpc("vat_centre", {
    _from: from || null,
    _to: to || null,
    _branch: branch,
  });
  if (error) throw error;
  return shapeVatCentre(data);
}

export async function setVatSettings(input: {
  enabled: boolean;
  confirm?: boolean;
  bin?: string;
  registered_name?: string;
  registered_address?: string;
  price_mode: VatPriceMode;
}) {
  const { data, error } = await db.rpc("vat_set_settings", { p: input });
  if (error) throw error;
  return data as { enabled: boolean; price_mode: VatPriceMode; bin: string | null };
}

export async function upsertVatRate(input: {
  id?: string;
  category: string;
  brand?: string;
  rate_pct: number;
  treatment: VatTreatment;
  effective_from: string;
  active: boolean;
  note?: string;
}) {
  const { data, error } = await db.rpc("vat_upsert_rate", { p: input });
  if (error) throw error;
  return data as string;
}

export async function deleteVatRate(id: string) {
  const { error } = await db.rpc("vat_delete_rate", { _id: id });
  if (error) throw error;
}

export async function generateVatEntries(from: string, to: string) {
  const { data, error } = await db.rpc("vat_generate", { _from: from, _to: to });
  if (error) throw error;
  return data as { created: number; skipped: number; unrated: number; price_mode: string };
}

export async function createVatNote(input: {
  original_entry_id: string;
  note_type: "credit" | "debit";
  note_date: string;
  taxable_value: number;
  reason: string;
}) {
  const { data, error } = await db.rpc("vat_create_note", { p: input });
  if (error) throw error;
  return data as { id: string; note_no: string; vat_amount: number };
}

export async function updateVatEntryParty(input: {
  id: string;
  party_name?: string;
  party_bin?: string;
  party_address?: string;
}) {
  const { error } = await db.rpc("vat_update_entry_party", { p: input });
  if (error) throw error;
}

export async function postVatAccounting(from: string, to: string) {
  const { data, error } = await db.rpc("vat_post_accounting", { _from: from, _to: to });
  if (error) throw error;
  return data as { journal_entry: string; output_vat: number; input_vat: number; lines: number };
}

// ---------------------------------------------------------- pure math
/**
 * The one VAT calculation, mirrored in SQL (vat_generate).
 * Inclusive: the existing price already contains VAT, so the
 * customer total never changes. Exclusive: VAT is added on
 * top in the VAT ledger only. Zero/exempt: no VAT.
 */
export function calcVat(
  gross: number,
  ratePct: number,
  treatment: VatTreatment,
  mode: VatPriceMode,
): { taxable: number; vat: number; total: number } {
  const round2 = (n: number) => Math.round(n * 100) / 100;
  if (treatment === "zero" || treatment === "exempt" || ratePct === 0) {
    return { taxable: round2(gross), vat: 0, total: round2(gross) };
  }
  if (mode === "inclusive") {
    const taxable = round2((gross * 100) / (100 + ratePct));
    const vat = round2(gross - taxable);
    return { taxable, vat, total: round2(taxable + vat) };
  }
  const taxable = round2(gross);
  const vat = round2((gross * ratePct) / 100);
  return { taxable, vat, total: round2(taxable + vat) };
}

/** Monthly return summary (Mushak 9.1-style helper). */
export function vatReturnSummary(entries: readonly VatEntry[]) {
  const sum = (f: (e: VatEntry) => boolean, pick: (e: VatEntry) => number) =>
    Math.round(entries.filter(f).reduce((s, e) => s + pick(e), 0) * 100) / 100;
  const outputVat = sum(
    (e) => e.direction === "output",
    (e) => e.vat_amount,
  );
  const inputVat = sum(
    (e) => e.direction === "input",
    (e) => e.vat_amount,
  );
  const net = Math.round((outputVat - inputVat) * 100) / 100;
  return {
    outputTaxable: sum(
      (e) => e.direction === "output",
      (e) => e.taxable_value,
    ),
    outputVat,
    inputTaxable: sum(
      (e) => e.direction === "input",
      (e) => e.taxable_value,
    ),
    inputVat,
    creditNoteVat: sum(
      (e) => e.source_type === "credit_note",
      (e) => e.vat_amount,
    ),
    debitNoteVat: sum(
      (e) => e.source_type === "debit_note",
      (e) => e.vat_amount,
    ),
    exemptValue: sum(
      (e) => e.direction === "output" && e.treatment === "exempt",
      (e) => e.taxable_value,
    ),
    zeroValue: sum(
      (e) => e.direction === "output" && e.treatment === "zero",
      (e) => e.taxable_value,
    ),
    netVat: net,
    payable: Math.max(net, 0),
    refundCarried: Math.max(-net, 0),
  };
}

/** VAT ledger rows with running payable balance. */
export function vatLedgerRows(entries: readonly VatEntry[]) {
  let balance = 0;
  return [...entries]
    .sort(
      (a, b) =>
        a.entry_date.localeCompare(b.entry_date) || a.created_at.localeCompare(b.created_at),
    )
    .map((e) => {
      const debit = e.direction === "input" ? e.vat_amount : 0;
      const credit = e.direction === "output" ? e.vat_amount : 0;
      balance = Math.round((balance + credit - debit) * 100) / 100;
      return { entry: e, debit, credit, balance };
    });
}

/** Group output entries of one sale into a Mushak 6.3 invoice. */
export function mushakInvoices(entries: readonly VatEntry[]) {
  const byNo = new Map<string, VatEntry[]>();
  for (const e of entries) {
    if (e.direction !== "output" || !e.mushak_no) continue;
    if (e.source_type === "credit_note" || e.source_type === "debit_note") continue;
    const list = byNo.get(e.mushak_no) ?? [];
    list.push(e);
    byNo.set(e.mushak_no, list);
  }
  return [...byNo.entries()]
    .map(([mushakNo, lines]) => ({
      mushakNo,
      date: lines[0]!.entry_date,
      invoiceNo: lines[0]!.invoice_no,
      partyName: lines[0]!.party_name,
      partyBin: lines[0]!.party_bin,
      partyAddress: lines[0]!.party_address,
      branchName: lines[0]!.branch_name,
      lines,
      taxable: lines.reduce((s, l) => s + l.taxable_value, 0),
      vat: lines.reduce((s, l) => s + l.vat_amount, 0),
      total: lines.reduce((s, l) => s + l.total_value, 0),
    }))
    .sort((a, b) => b.date.localeCompare(a.date) || b.mushakNo.localeCompare(a.mushakNo));
}

export const VAT_SOURCE_LABELS: Record<string, string> = {
  cash: "POS / cash sale",
  installment: "Installment sale",
  retailer_credit: "Retailer sale",
  accessory: "Accessory sale",
  purchase: "Purchase",
};

export const VAT_TREATMENT_LABELS: Record<string, string> = {
  standard: "Standard rate",
  reduced: "Reduced rate",
  zero: "Zero-rated",
  exempt: "Exempt",
};

/** Excel sheets: 6.1 purchase register, 6.2 sales register, return, ledger. */
export function vatExcelSheets(centre: VatCentre) {
  const head = [
    "Date",
    "Mushak / invoice no",
    "Party",
    "Party BIN",
    "Description",
    "Brand",
    "Category",
    "Qty",
    "Taxable value",
    "Rate %",
    "Treatment",
    "VAT amount",
    "Total value",
    "Branch",
    "Source",
  ];
  const row = (e: VatEntry) => [
    e.entry_date,
    e.mushak_no ?? e.invoice_no ?? "",
    e.party_name ?? "",
    e.party_bin ?? "",
    e.description ?? "",
    e.brand ?? "",
    e.category ?? "",
    e.qty,
    e.taxable_value,
    e.rate_pct,
    e.treatment,
    e.vat_amount,
    e.total_value,
    e.branch_name ?? "",
    VAT_SOURCE_LABELS[e.source_kind ?? ""] ?? e.source_type,
  ];
  const s = centre.summary;
  const ledger = vatLedgerRows(centre.entries);
  return [
    {
      name: "Mushak 6.1 purchases",
      rows: [
        [`Purchase register (Mushak 6.1 style) ${centre.from} to ${centre.to}`],
        head,
        ...centre.entries.filter((e) => e.direction === "input").map(row),
      ] as (string | number | null)[][],
      headerRow: 2,
    },
    {
      name: "Mushak 6.2 sales",
      rows: [
        [`Sales register (Mushak 6.2 style) ${centre.from} to ${centre.to}`],
        head,
        ...centre.entries.filter((e) => e.direction === "output").map(row),
      ] as (string | number | null)[][],
      headerRow: 2,
    },
    {
      name: "Return summary",
      rows: [
        [`Monthly VAT return summary (Mushak 9.1 style helper) ${centre.from} to ${centre.to}`],
        ["BIN", centre.settings.bin ?? ""],
        ["Price mode", centre.settings.price_mode],
        [],
        ["Output taxable value", s.output_taxable],
        ["Output VAT", s.output_vat],
        ["Input taxable value", s.input_taxable],
        ["Input VAT", s.input_vat],
        ["Credit note VAT adjustment", s.credit_note_vat],
        ["Debit note VAT adjustment", s.debit_note_vat],
        ["Exempt sales value", s.exempt_value],
        ["Zero-rated sales value", s.zero_value],
        ["Net VAT (output - input)", s.net_vat],
        ["Payable", s.payable],
        ["Refund / carried forward", s.refund_carried],
        [],
        ["Helper only — file the real return with NBR / vat.gov.bd through your accountant."],
      ] as (string | number | null)[][],
    },
    {
      name: "VAT ledger",
      rows: [
        [`VAT ledger ${centre.from} to ${centre.to}`],
        ["Date", "Reference", "Party", "Debit (input)", "Credit (output)", "Balance payable"],
        ...ledger.map(({ entry: e, debit, credit, balance }) => [
          e.entry_date,
          e.mushak_no ?? e.invoice_no ?? "",
          e.party_name ?? "",
          debit,
          credit,
          balance,
        ]),
      ] as (string | number | null)[][],
      headerRow: 2,
    },
  ];
}
