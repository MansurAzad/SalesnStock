import type { ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { taka } from "@/lib/erp";

/**
 * Shared presentational blocks for the boss period decks (monthly +
 * yearly). Extracted from MonthlyDeck so both decks render figures the
 * same way — the same figure looks the same on every deck.
 */

/**
 * The boss card border. The app default `--border` is a very light
 * warm grey that all but disappears on a white card against the warm
 * off-white page — the live check (2026-12-06) found boss cards
 * defined only by their soft shadow, which reads as a broken frame.
 * Every boss card surface uses this visibly darker neutral border
 * instead, light and dark mode alike. Business standard: one border
 * treatment on every card, no exceptions.
 */
export const BOSS_CARD_BORDER = "border-slate-300 dark:border-slate-600";

/**
 * "1 phone" / "2 phones" — the same for invoices and purchases.
 * Bangla needs no plural form (the dictionary maps the singular and
 * plural keys to the same word), English does.
 */
export function countLabel(n: number, singular: string, plural: string): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

export function Slide({ title, children }: { title: string; children: ReactNode }) {
  const { t } = useT();
  return (
    <div className="min-h-[26rem]">
      <h3 className="font-display text-lg font-bold tracking-tight">{t(title)}</h3>
      <div className="mt-4 space-y-4">{children}</div>
    </div>
  );
}

export function Row({ label, value, sub }: { label: string; value: string; sub?: string }) {
  const { t } = useT();
  return (
    <div
      className={`flex items-baseline justify-between gap-3 rounded-lg border bg-card px-5 py-4 shadow-sm ${BOSS_CARD_BORDER}`}
    >
      <div>
        <div className="text-sm font-semibold">{t(label)}</div>
        {sub ? <div className="text-xs text-muted-foreground">{sub}</div> : null}
      </div>
      <div className="font-display text-lg font-bold tracking-tight tabular">{value}</div>
    </div>
  );
}

export function BarList({
  rows,
  max,
}: {
  rows: { label: string; amount: number; sub?: string }[];
  max: number;
}) {
  return (
    <div className="space-y-2">
      {rows.map((r) => (
        <div key={r.label} className="space-y-1">
          <div className="flex items-baseline justify-between gap-2 text-sm">
            <span className="min-w-0 truncate font-semibold">{r.label}</span>
            <span className="font-display shrink-0 font-bold tabular">{taka(r.amount)}</span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary"
              style={{ width: `${max > 0 ? Math.max(2, (r.amount / max) * 100) : 0}%` }}
            />
          </div>
          {r.sub ? <div className="text-xs text-muted-foreground">{r.sub}</div> : null}
        </div>
      ))}
    </div>
  );
}
