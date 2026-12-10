// Full-CRUD Phase 7: old → new diff view for the audit log.
//
// Every Phase 1–6 RPC writes exactly one audit_logs row through the 0071
// helper audit_crud_edit, with details = { id, old, new, reason } where
// old/new hold only the changed fields (plan §2 / §8 risk 6 — never a
// whole row). Deletes come in two shapes:
//   - hard deletes (0072/0073: delete_hq_deposit, delete_manual_income,
//     delete_expense, delete_daily_cash_record, delete_purchase_payment):
//     new is NULL — the whole old record is gone.
//   - tombstones (0079: delete_service_case, delete_purchase_order):
//     new = { deleted: true, ...identifiers } — the row is gone, the
//     tombstone keeps just enough to say what it was.
//   - undo-style deletes (0078 delete_kisti_payment, 0079
//     delete_sale_return): old/new are both objects with the changed
//     fields, like an edit.
// Older audit rows (pre-CRUD: add_manual_income, create_sale, ...) have
// no old/new pair; those fall back to the raw JSON rendering in audit.tsx.
//
// Pure functions only — no Supabase, no DOM — so the view logic is
// unit-testable without a database.

export type AuditDiffStatus = "changed" | "added" | "removed";

export interface AuditDiffRow {
  key: string;
  oldValue: unknown;
  newValue: unknown;
  status: AuditDiffStatus;
}

export interface AuditDiff {
  /** True when details carries an old/new pair (a Phase 1–6 CRUD row). */
  isCrud: boolean;
  /** True when the row records a deletion (new null or {deleted: true}). */
  deleted: boolean;
  /** Changed fields only — unchanged fields are omitted. */
  rows: AuditDiffRow[];
  /** The operator's reason, when the row carries one. */
  reason: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deep equality for JSON-shaped values (numbers, strings, arrays, objects). */
function jsonEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return a === b;
  if (typeof a !== typeof b) return false;
  if (typeof a === "object") return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

/**
 * Diff one audit_logs.details value. Non-CRUD shapes (no old/new pair)
 * return { isCrud: false } and the caller renders the raw JSON.
 */
export function diffAuditDetails(details: unknown): AuditDiff {
  const empty: AuditDiff = { isCrud: false, deleted: false, rows: [], reason: null };
  if (!isRecord(details)) return empty;
  const hasOld = "old" in details;
  const hasNew = "new" in details;
  if (!hasOld && !hasNew) return empty;
  const oldRaw = details["old"];
  const newRaw = details["new"];
  const oldObj = isRecord(oldRaw) ? oldRaw : null;
  const newObj = isRecord(newRaw) ? newRaw : null;
  // A CRUD row always has an old object (what was there); without one
  // there is nothing to diff against.
  if (oldObj === null && newObj === null) return empty;
  const reason =
    typeof details["reason"] === "string" && details["reason"].trim() !== ""
      ? (details["reason"] as string)
      : null;
  const deleted = newRaw === null || (newObj !== null && newObj["deleted"] === true);
  const rows: AuditDiffRow[] = [];
  if (deleted && newRaw === null) {
    // Hard delete: every old field is gone.
    for (const key of Object.keys(oldObj ?? {})) {
      rows.push({ key, oldValue: oldObj?.[key], newValue: undefined, status: "removed" });
    }
    return { isCrud: true, deleted: true, rows, reason };
  }
  const keys = new Set([...Object.keys(oldObj ?? {}), ...Object.keys(newObj ?? {})]);
  for (const key of keys) {
    // The tombstone marker is shown as the "Deleted" badge, not as a
    // changed field of its own.
    if (key === "deleted") continue;
    const inOld = oldObj !== null && key in oldObj;
    const inNew = newObj !== null && key in newObj;
    const oldValue = inOld ? oldObj?.[key] : undefined;
    const newValue = inNew ? newObj?.[key] : undefined;
    if (inOld && inNew) {
      if (!jsonEquals(oldValue, newValue)) {
        rows.push({ key, oldValue, newValue, status: "changed" });
      }
    } else if (inOld && !inNew) {
      rows.push({ key, oldValue, newValue: undefined, status: "removed" });
    } else if (!inOld && inNew) {
      rows.push({ key, oldValue: undefined, newValue, status: "added" });
    }
  }
  return { isCrud: true, deleted, rows, reason };
}

/** One audit value as readable text: null → "—", objects/arrays → compact JSON. */
export function formatAuditValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

/** "expense_date" → "Expense date", "paid_after" → "Paid after". */
export function humanizeAuditField(key: string): string {
  const spaced = key.replace(/_/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}
