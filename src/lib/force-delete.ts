/**
 * M-4 — paid-delete refusal helpers (migration 0053).
 *
 * delete_sale / delete_purchase refuse a record with paid > 0 unless
 * the caller passes _force_paid: true. The RPC error names the paid
 * amount ("Cannot delete sale INV-… with ৳12,345 already paid — confirm
 * force delete …"). The sales / purchases delete flows use these two
 * helpers to recognise that refusal and to show the exact amount in
 * the in-app force dialog, instead of treating it as a generic error.
 * The amount is parsed from the RPC message when present; the caller
 * falls back to the row's paid value when it is not.
 */
export function isPaidDeleteRefusal(message: string): boolean {
  return /already paid/i.test(message);
}

export function paidAmountFromRefusal(message: string): number | null {
  const match = message.match(/৳([\d,]+(?:\.\d+)?)/);
  const raw = match?.[1];
  if (raw === undefined) return null;
  const amount = Number(raw.replace(/,/g, ""));
  return Number.isFinite(amount) ? amount : null;
}
