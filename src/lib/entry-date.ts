import { supabase } from "@/integrations/supabase/client";
import { localToday } from "@/lib/date";

/**
 * Flexible entry dates (Troyee-style, 2027-01-02): every entry form
 * shows an entry-date field defaulting to today. The record is
 * created through the existing RPC, then apply_entry_date shifts it
 * (and linked cash-book/ledger rows) to the chosen date so it lands
 * in that date's accounts. Future dates are blocked here and in SQL;
 * counted-cash days need Super Admin + reason (enforced in SQL).
 */
export type EntryEntity =
  | "sale"
  | "purchase"
  | "customer_collection"
  | "retailer_collection"
  | "supplier_entry"
  | "purchase_payment"
  | "expense"
  | "finance_settlement"
  | "commission_payout"
  | "transfer"
  | "transaction"
  | "stock_adjustment";

/**
 * Parse flexible date input to YYYY-MM-DD:
 * - "5"            -> 5th of current month/year
 * - "5/1", "5-1"   -> 5 Jan current year
 * - "050126"       -> 05/01/2026 (6 digits, last 2 = year)
 * - "05012026"     -> 05/01/2026
 * - "5/1/26", "05/01/2026", "2026-01-05" also accepted.
 * Returns null when invalid.
 */
export function parseFlexibleDate(input: string, today: string = localToday()): string | null {
  const raw = (input ?? "").trim();
  if (!raw) return null;
  const [ty, tm] = today.split("-").map(Number);
  let y: number;
  let m: number;
  let d: number;
  const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  const digits = raw.replace(/\D/g, "");
  if (iso) {
    y = Number(iso[1]);
    m = Number(iso[2]);
    d = Number(iso[3]);
  } else if (/^\d+$/.test(raw) && digits.length <= 2) {
    d = Number(digits);
    m = tm!;
    y = ty!;
  } else if (/^\d+$/.test(raw) && digits.length === 6) {
    d = Number(digits.slice(0, 2));
    m = Number(digits.slice(2, 4));
    y = 2000 + Number(digits.slice(4, 6));
  } else if (/^\d+$/.test(raw) && digits.length === 8) {
    d = Number(digits.slice(0, 2));
    m = Number(digits.slice(2, 4));
    y = Number(digits.slice(4, 8));
  } else {
    const parts = raw
      .split(/[/.\- ]+/)
      .filter(Boolean)
      .map(Number);
    if (parts.length === 2) {
      d = parts[0]!;
      m = parts[1]!;
      y = ty!;
    } else if (parts.length === 3) {
      d = parts[0]!;
      m = parts[1]!;
      y = parts[2]! < 100 ? 2000 + parts[2]! : parts[2]!;
    } else {
      return null;
    }
  }
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** DD/MM/YYYY display for a YYYY-MM-DD value. */
export function formatEntryDate(iso: string): string {
  const [y, m, d] = iso.split("-");
  return y && m && d ? `${d}/${m}/${y}` : iso;
}

export function isFutureEntryDate(iso: string, today: string = localToday()): boolean {
  return iso > today;
}

/**
 * Shift a just-created entry to the chosen date. No-op for today.
 * Throws with the SQL message (counted day, permission, future).
 */
export async function applyEntryDate(
  entity: EntryEntity,
  id: string | null | undefined,
  isoDate: string,
  reason?: string,
): Promise<void> {
  if (!id || !isoDate || isoDate === localToday()) return;
  if (isFutureEntryDate(isoDate)) {
    throw new Error("Entry date cannot be in the future");
  }
  const { error } = await (
    supabase as unknown as {
      rpc: (n: string, a: Record<string, unknown>) => Promise<{ error: Error | null }>;
    }
  ).rpc("apply_entry_date", {
    _entity: entity,
    _id: id,
    _date: isoDate,
    _reason: reason?.trim() || null,
  });
  if (error) throw error;
}
