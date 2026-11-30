import { PAYMENT_METHODS } from "@/lib/payment-methods";

export type LedgerRow = {
  kind: string;
  method: string | null;
  amount: number | string;
};

export function filterLedgerRows<T extends LedgerRow>(
  rows: readonly T[],
  kindFilter: string,
  methodFilter: string,
): T[] {
  return rows.filter(
    (row) =>
      (kindFilter === "all" || row.kind === kindFilter) &&
      (methodFilter === "all" || (row.method ?? "cash") === methodFilter),
  );
}

export function summarizeLedger(rows: readonly LedgerRow[]) {
  const income = rows
    .filter((row) => row.kind === "income")
    .reduce((sum, row) => sum + Number(row.amount), 0);
  const expense = rows
    .filter((row) => row.kind === "expense")
    .reduce((sum, row) => sum + Number(row.amount), 0);
  const byMethod = PAYMENT_METHODS.map((method) => {
    const entries = rows.filter((row) => (row.method ?? "cash") === method);
    const incoming = entries
      .filter((row) => row.kind === "income")
      .reduce((sum, row) => sum + Number(row.amount), 0);
    const outgoing = entries
      .filter((row) => row.kind === "expense")
      .reduce((sum, row) => sum + Number(row.amount), 0);
    return { method, in: incoming, out: outgoing, net: incoming - outgoing };
  });
  return { income, expense, netMovement: income - expense, byMethod };
}

export type LedgerCategoryRow = {
  category: string;
  in: number;
  out: number;
  net: number;
};

export function summarizeLedgerCategories<T extends LedgerRow & { category: string }>(
  rows: readonly T[],
): LedgerCategoryRow[] {
  const totals = new Map<string, { in: number; out: number }>();
  rows.forEach((row) => {
    const category = row.category.trim() || "Uncategorized";
    const current = totals.get(category) ?? { in: 0, out: 0 };
    if (row.kind === "income") current.in += Number(row.amount);
    if (row.kind === "expense") current.out += Number(row.amount);
    totals.set(category, current);
  });
  return Array.from(totals.entries())
    .map(([category, value]) => ({
      category,
      in: value.in,
      out: value.out,
      net: value.in - value.out,
    }))
    .sort((a, b) => b.in + b.out - (a.in + a.out));
}
