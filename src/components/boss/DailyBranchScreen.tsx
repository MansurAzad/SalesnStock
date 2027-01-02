import { useCallback, useEffect, useState } from "react";
import { Download, RefreshCw } from "lucide-react";
import { taka } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { dailyBranchDataToSummary, downloadBranchDailySummaryPng } from "@/lib/boss-nightly";
import {
  BOSS_CARD_BORDER,
  ComparisonRow,
  SummaryCard,
  countLabel,
} from "@/components/boss/deck-shared";
import {
  fetchDailyBranch,
  fetchDailyTotals,
  formatDhakaDate,
  type BossBranchRef,
  type CashPosition,
  type DailyBranchData,
  type DailyTotals,
  type DuesSummary,
  type PartnerPendingSummary,
} from "@/lib/boss-daily";
import {
  buildDailySummary,
  compareText,
  compareToPrevious,
  previousDay,
} from "@/lib/manager-report";

/**
 * Boss dashboard — brand-shop daily screen (Phase 1).
 *
 * One branch, one Dhaka day, big uncluttered numbers. Data comes from
 * fetchDailyBranch (direct Supabase calls, no TanStack cache — see
 * src/lib/boss-daily.ts), held in plain useState; Refresh re-fetches.
 * The small blocks below are exported for the dealer-house screens to
 * reuse, so the same figure looks the same on both kinds of screen.
 */

// ---------------------------------------------------------------------------
// Shared presentational blocks
// ---------------------------------------------------------------------------

/** One big figure: label, bold number, optional sub-line. Flat business
 * card with the shared boss border — every stat card looks identical;
 * no card gets a special top rule, so the frame never looks partial. */
export function BossStat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className={`min-w-0 rounded-xl border bg-card p-4 shadow-sm sm:p-5 ${BOSS_CARD_BORDER}`}>
      <div className="text-sm font-semibold break-words text-muted-foreground">{label}</div>
      {/* C-M7: clamp so crore-scale figures shrink inside a half-width
          phone card instead of overflowing it. */}
      <div className="font-display mt-1 text-[clamp(1rem,5.2vw,1.875rem)] leading-tight font-bold tracking-tight break-words tabular">
        {value}
      </div>
      {sub ? <div className="mt-1 text-xs break-words text-muted-foreground">{sub}</div> : null}
    </div>
  );
}

/**
 * The two profit numbers. The labels say which is which: provisional
 * counts partner receivables as earned today, confirmed counts only
 * money that actually arrived. Flat neutral cards; the profit figures
 * stay in muted green text (business-standard semantic colour) and
 * nothing else is tinted.
 */
export function BossProfitCards({
  provisional,
  confirmed,
}: {
  provisional: number;
  confirmed: number;
}) {
  const { t } = useT();
  return (
    <div className="grid grid-cols-2 gap-4">
      <div className={`rounded-xl border bg-card p-5 shadow-sm ${BOSS_CARD_BORDER}`}>
        <div className="text-sm font-semibold text-muted-foreground">{t("Profit (on paper)")}</div>
        <div className="font-display mt-1 text-[clamp(1rem,5.2vw,1.875rem)] leading-tight font-bold tracking-tight break-words text-emerald-700 tabular dark:text-emerald-400">
          {taka(provisional)}
        </div>
        <div className="mt-1 text-xs text-muted-foreground">
          {t("Includes partner receivables — money not yet received")}
        </div>
      </div>
      <div className={`rounded-xl border bg-card p-5 shadow-sm ${BOSS_CARD_BORDER}`}>
        <div className="text-sm font-semibold text-muted-foreground">
          {t("Profit (cash in hand)")}
        </div>
        <div className="font-display mt-1 text-[clamp(1rem,5.2vw,1.875rem)] leading-tight font-bold tracking-tight break-words text-emerald-700 tabular dark:text-emerald-400">
          {taka(confirmed)}
        </div>
        <div className="mt-1 text-xs text-muted-foreground">
          {t("Only money actually received today")}
        </div>
      </div>
    </div>
  );
}

/** Cash position: opening → in → out → closing, from the daily cash book. */
export function BossCashCard({ cash }: { cash: CashPosition }) {
  const { t } = useT();
  const row = (label: string, value: number, bold = false) => (
    <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className={`tabular ${bold ? "font-display text-lg font-bold" : "font-semibold"}`}>
        {taka(value)}
      </span>
    </div>
  );
  return (
    <Card className={`p-5 ${BOSS_CARD_BORDER}`}>
      <div className="mb-1 text-sm font-bold">{t("Cash position")}</div>
      {row(t("Opening cash"), cash.openingCash)}
      {row(t("Money in today"), cash.cashIn)}
      {row(t("Money out today"), cash.cashOut)}
      <div className="mt-1 border-t pt-1">{row(t("Closing cash"), cash.closingCash, true)}</div>
      <div className="mt-1 text-xs text-muted-foreground">
        {t("Cash sales")} {taka(cash.cashSales)} · {t("Kisti collected today")}{" "}
        {taka(cash.collections)} · {t("Expenses today")} {taka(cash.expenses)}
      </div>
    </Card>
  );
}

/** Who owes us: legacy customer (kisti) dues + pending partner receivable. */
export function BossDuesCard({
  dues,
  partnerPending,
}: {
  dues: DuesSummary;
  partnerPending: PartnerPendingSummary;
}) {
  const { t } = useT();
  return (
    <Card className={`p-5 ${BOSS_CARD_BORDER}`}>
      <div className="mb-1 text-sm font-bold">{t("Who owes us")}</div>
      <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
        <span className="text-muted-foreground">
          {t("Customers owe")} ({dues.customers})
        </span>
        <span className="font-semibold tabular">{taka(dues.total)}</span>
      </div>
      <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
        <span className="text-muted-foreground">{t("Overdue")}</span>
        <span className="font-semibold tabular">{taka(dues.overdue)}</span>
      </div>
      {dues.truncated && (
        <p className="py-1 text-xs text-amber-600">
          {t("Showing first 500 customers only — due total may be higher")}
        </p>
      )}
      <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
        <span className="text-muted-foreground">
          {t("Partner owes us")} ({partnerPending.count})
        </span>
        <span className="font-semibold tabular">{taka(partnerPending.total)}</span>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// The screen
// ---------------------------------------------------------------------------

export function DailyBranchScreen({
  branch,
  date,
  refreshToken = 0,
}: {
  branch: BossBranchRef;
  date: string;
  /**
   * Full-CRUD Phase 7 (plan §5.2.4): bumped by useBossRealtime whenever
   * a money row changes anywhere. The screen re-fetches silently on it
   * (no loading spinner) — the initial load (token 0) is not silent.
   */
  refreshToken?: number;
}) {
  const { t, lang } = useT();
  const [data, setData] = useState<DailyBranchData | null>(null);
  const [prev, setPrev] = useState<DailyTotals | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [downloading, setDownloading] = useState(false);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      // Yesterday's totals ride alongside today's fetch but must never
      // fail the screen: a failed comparison just hides the comparison
      // card, today's figures still render.
      try {
        const [today, yesterday] = await Promise.all([
          fetchDailyBranch(branch.id, date),
          fetchDailyTotals(branch.id, previousDay(date)).catch(() => null),
        ]);
        setData(today);
        setPrev(yesterday);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        setData(null);
        setPrev(null);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [branch.id, date],
  );

  useEffect(() => {
    void load(refreshToken > 0);
  }, [load, refreshToken]);

  const salesCmp = data && prev ? compareToPrevious(data.sales.total, prev.salesTotal) : null;
  const cashCmp = data && prev ? compareToPrevious(data.cashCollected, prev.cashCollected) : null;

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4 py-4 xl:max-w-4xl">
      <div className="flex items-start gap-3">
        <div className="mt-1.5 h-3 w-3 shrink-0 rounded-sm bg-primary" />
        <div className="min-w-0 flex-1">
          <h1 className="font-display text-2xl font-bold tracking-tight">{branch.name}</h1>
          <div className="text-sm text-muted-foreground">{formatDhakaDate(date)}</div>
        </div>
        <span
          className={`flex shrink-0 items-center gap-1.5 rounded-full border bg-card px-2.5 py-1 text-xs font-semibold text-muted-foreground ${BOSS_CARD_BORDER}`}
        >
          <span className="h-2 w-2 rounded-full bg-emerald-600" />
          {t("Live")}
        </span>
        <Button
          variant="outline"
          size="icon"
          onClick={() => void load()}
          disabled={loading}
          aria-label={t("Refresh")}
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </Button>
        <Button
          variant="outline"
          size="icon"
          onClick={() => {
            if (!data || downloading) return;
            setDownloading(true);
            void downloadBranchDailySummaryPng(
              dailyBranchDataToSummary(data, branch, false),
            ).finally(() => setDownloading(false));
          }}
          disabled={loading || downloading || !data}
          aria-label={t("Download summary image")}
        >
          <Download className="h-4 w-4" />
        </Button>
      </div>

      {error && (
        <Card className="border-destructive/50 bg-card p-5">
          <p className="text-sm font-semibold text-destructive">
            {t("Could not load today's figures")}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">{error}</p>
          <Button variant="outline" size="sm" className="mt-3" onClick={() => void load()}>
            {t("Try again")}
          </Button>
        </Card>
      )}

      {loading && !data && (
        <p className="py-8 text-center text-sm text-muted-foreground">{t("Loading…")}</p>
      )}

      {data && (
        <>
          <SummaryCard
            {...buildDailySummary(
              {
                phones: data.sales.phones,
                invoices: data.sales.count,
                salesTotal: data.sales.total,
                cashCollected: data.cashCollected,
                duesTotal: data.dues.total + data.partnerPending.total,
                customersOwing: data.dues.customers,
                partnerDueTotal: data.partnerPending.total,
              },
              lang,
            )}
          />

          {prev && salesCmp && cashCmp && (
            <Card className={`p-5 ${BOSS_CARD_BORDER}`}>
              <div className="mb-1 text-sm font-bold">{t("Compared with yesterday")}</div>
              <ComparisonRow
                label={t("Today's sales")}
                text={compareText(salesCmp, salesCmp.diff, "day", lang)}
                direction={salesCmp.direction}
              />
              <ComparisonRow
                label={t("Cash collected")}
                text={compareText(cashCmp, cashCmp.diff, "day", lang)}
                direction={cashCmp.direction}
              />
            </Card>
          )}

          <div className="grid grid-cols-2 gap-4">
            <BossStat
              label={t("Today's sales")}
              value={taka(data.sales.total)}
              sub={`${countLabel(data.sales.count, t("invoice"), t("invoices"))} · ${countLabel(data.sales.phones, t("phone"), t("phones"))}`}
            />
            <BossStat
              label={t("Cash collected")}
              value={taka(data.cashCollected)}
              sub={`${t("Cash sales")} ${taka(data.cash.cashSales)}`}
            />
            <BossStat
              label={t("Partner receivable today")}
              value={taka(data.partnerReceivableToday)}
              sub={`${t("Partner owes us")} ${taka(data.partnerPending.total)}`}
            />
            <BossStat
              label={t("Purchases today")}
              value={taka(data.purchases.total)}
              sub={`${countLabel(data.purchases.count, t("purchase"), t("purchases"))} · ${countLabel(data.stockMovement.received, t("phone"), t("phones"))}`}
            />
          </div>

          <BossProfitCards
            provisional={data.profit.provisional}
            confirmed={data.profit.confirmed}
          />
          {data.sales.zeroCostUnits > 0 && (
            <p className="rounded-lg border border-amber-500/50 px-3 py-2 text-sm font-semibold">
              {t("Warning: zero-cost units sold (profit overstated)")}: {data.sales.zeroCostUnits}
            </p>
          )}

          <Card className={`p-5 ${BOSS_CARD_BORDER}`}>
            <div className="mb-1 text-sm font-bold">{t("Stock today")}</div>
            <div className="grid grid-cols-4 gap-3 text-center">
              {[
                [t("Opening stock"), data.stockMovement.opening],
                [t("Phones received"), data.stockMovement.received],
                [t("Sold today"), data.stockMovement.sold],
                [t("Closing stock"), data.stockMovement.closing],
              ].map(([label, value]) => (
                <div key={label as string}>
                  <div className="font-display text-xl font-bold tabular">{value}</div>
                  <div className="text-xs text-muted-foreground">{label}</div>
                </div>
              ))}
            </div>
            <div className="mt-2 flex items-baseline justify-between gap-3 border-t pt-2 text-sm">
              <span className="text-muted-foreground">{t("Stock value (cost)")}</span>
              <span className="font-semibold tabular">{taka(data.stockOnHand.costValue)}</span>
            </div>
          </Card>

          <BossCashCard cash={data.cash} />
          <BossDuesCard dues={data.dues} partnerPending={data.partnerPending} />
        </>
      )}
    </div>
  );
}
