/**
 * H-3 — Return-dialog logic (audit §8 H-3, migration 0047).
 *
 * 0047's new 5-arg return_sale writes the partner `paid` leg (ledger +
 * cash book) ONLY when the money was actually received AND the caller
 * confirms the refund was sent back. The return dialog therefore has to
 * (a) detect a SETTLED finance case on the sale, (b) ask the user to
 * confirm the partner money was actually sent, with a method picker
 * that is independent of the customer-refund method, and (c) pass all
 * five parameters explicitly. These pure helpers are the testable core
 * of that dialog; sales.tsx wires them to the UI.
 */

export type SettledCaseInfo = {
  id: string;
  partner_id: string;
  amount: number;
  ref_no: string | null;
};

export type PartnerLedgerReceivedRow = {
  case_id: string | null;
  amount: number;
  method: string;
  created_at: string;
};

/** Only `settled` cases can owe a partner refund on return. */
export function settledCases<T extends { status: string }>(cases: readonly T[]): T[] {
  return cases.filter((c) => c.status === "settled");
}

/**
 * How much partner money is actually owed back for the settled cases:
 * the sum of the ledger `received` rows (what the partner really paid),
 * NOT the case amount — a legacy zero/partial settlement received less
 * than the case amount, and 0047 reverses only what was received.
 */
export function partnerRefundOwed(
  settledCaseIds: readonly string[],
  receivedRows: readonly PartnerLedgerReceivedRow[],
): number {
  const ids = new Set(settledCaseIds);
  return receivedRows
    .filter((r) => r.case_id !== null && ids.has(r.case_id))
    .reduce((a, r) => a + Number(r.amount), 0);
}

/**
 * The settlement method: the method on the latest `received` ledger row.
 * Null when no settlement money was ever received (legacy zero
 * settlement) — the server then falls back to 'bank'.
 */
export function settlementMethod(receivedRows: readonly PartnerLedgerReceivedRow[]): string | null {
  if (receivedRows.length === 0) return null;
  const latest = receivedRows.reduce((a, r) =>
    new Date(r.created_at) >= new Date(a.created_at) ? r : a,
  );
  return latest.method?.trim() ? latest.method.trim() : null;
}

/**
 * The method the server will actually record for a confirmed partner
 * refund: the picked method first, then the settlement method, then
 * 'bank' (0047's fallback chain). Used only for the post-return message;
 * the RPC itself receives the picked method or NULL.
 */
export function effectivePartnerRefundMethod(
  picked: string | null,
  settlement: string | null,
): string {
  if (picked?.trim()) return picked.trim();
  if (settlement?.trim()) return settlement.trim();
  return "bank";
}

export type ReturnSaleArgs = {
  _sale: string;
  _reason: string;
  _method: string;
  _partner_refund_confirmed: boolean;
  _partner_refund_method: string | null;
};

/**
 * Build the 5-arg return_sale call. `_method` stays the CUSTOMER-refund
 * method only and is never copied into `_partner_refund_method`.
 * Without a settled case there is no partner section in the dialog, so
 * confirmation is always false and the method is always NULL — the
 * dialog behaves exactly as before for cash sales, pending cases and
 * already-cancelled cases.
 */
export function buildReturnSaleArgs(input: {
  saleId: string;
  reason: string;
  /** Customer-refund method. */
  method: string;
  hasSettledCase: boolean;
  /** The partner-refund checkbox state (default off). */
  partnerConfirmed: boolean;
  /** The picked partner-refund method, or null when none was picked. */
  partnerMethod: string | null;
}): ReturnSaleArgs {
  return {
    _sale: input.saleId,
    _reason: input.reason,
    _method: input.method,
    _partner_refund_confirmed: input.hasSettledCase && input.partnerConfirmed,
    // The picked method is passed even when unconfirmed: 0047 validates
    // it up front either way, so a bad method fails fast instead of
    // being recorded and silently ignored.
    _partner_refund_method:
      input.hasSettledCase && input.partnerMethod?.trim() ? input.partnerMethod.trim() : null,
  };
}
