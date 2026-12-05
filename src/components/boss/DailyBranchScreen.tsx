import { useCallback, useEffect, useState } from "react";
import { Download, RefreshCw } from "lucide-react";
import { taka } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { dailyBranchDataToSummary, downloadBranchDailySummaryPng } from "@/lib/boss-nightly";
import {
  fetchDailyBranch,
  formatDhakaDate,
  type BossBranchRef,
  type CashPosition,
  type DailyBranchData,
  type DuesSummary,
  type PartnerPendingSummary,
} from "@/lib/boss-daily";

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

/** One big figure: Bangla-first label, bold iPhone-like number, optional sub-line. */
export function BossStat({
  label,
  value,
  sub,
  accent,
}: {
  label: string;
  value: string;
  sub?: string;
  accent?: boolean;
}) {
  return (
    <div
      className={`rounded-2xl border p-4 ${
        accent
          ? "border-primary/40 bg-primary/5 shadow-[0_0_24px_-6px_var(--primary)]"
          : "border-border bg-card/60 backdrop-blur"
      }`}
    >
      <div className="text-sm font-semibold text-muted-foreground">{label}</div>
      <div className="font-display mt-1 text-3xl font-bold tracking-tight tabular">{value}</div>
      {sub ? <div className="mt-1 text-xs text-muted-foreground">{sub}</div> : null}
    </div>
  );
}

/**
 * The two profit numbers. The labels say which is which: provisional
 * counts partner receivables as earned today, confirmed counts only
 * money that actually arrived.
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
    <div className="grid grid-cols-2 gap-3">
      <div className="rounded-2xl border border-emerald-500/40 bg-emerald-500/10 p-4 shadow-[0_0_24px_-8px_oklch(0.7_0.14_150)] backdrop-blur">
        <div className="text-sm font-semibold text-emerald-700 dark:text-emerald-300">
          {t("Provisional profit")}
        </div>
        <div className="font-display mt-1 text-3xl font-bold tracking-tight text-emerald-700 tabular dark:text-emerald-300">
          {taka(provisional)}
        </div>
        <div className="mt-1 text-xs text-muted-foreground">
          {t("Includes partner receivables — money not yet received")}
        </div>
      </div>
      <div className="rounded-2xl border border-sky-500/40 bg-sky-500/10 p-4 shadow-[0_0_24px_-8px_oklch(0.6_0.15_230)] backdrop-blur">
        <div className="text-sm font-semibold text-sky-700 dark:text-sky-300">
          {t("Confirmed profit")}
        </div>
        <div className="font-display mt-1 text-3xl font-bold tracking-tight text-sky-700 tabular dark:text-sky-300">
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
    <Card className="p-4">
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
    <Card className="p-4">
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

export function DailyBranchScreen({ branch, date }: { branch: BossBranchRef; date: string }) {
  const { t } = useT();
  const [data, setData] = useState<DailyBranchData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [downloading, setDownloading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await fetchDailyBranch(branch.id, date));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [branch.id, date]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="mx-auto w-full max-w-2xl space-y-3 p-4">
      <div className="flex items-start gap-3">
        <div
          className="mt-1 h-3 w-3 shrink-0 rounded-full"
          style={{ backgroundColor: branch.color ?? "#2563eb" }}
        />
        <div className="min-w-0 flex-1">
          <h1 className="font-display text-2xl font-bold tracking-tight">{branch.name}</h1>
          <div className="text-sm text-muted-foreground">{formatDhakaDate(date)}</div>
        </div>
        <span className="flex shrink-0 items-center gap-1.5 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-75" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
          </span>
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
        <Card className="border-destructive/40 bg-destructive/10 p-4">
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
          <div className="grid grid-cols-2 gap-3">
            <BossStat
              label={t("Today's sales")}
              value={taka(data.sales.total)}
              sub={`${data.sales.count} ${t("Invoices")} · ${data.sales.phones} ${t("phones")}`}
              accent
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
              sub={`${data.purchases.count} ${t("Purchases")} · ${data.stockMovement.received} ${t("phones")}`}
            />
          </div>

          <BossProfitCards
            provisional={data.profit.provisional}
            confirmed={data.profit.confirmed}
          />

          <Card className="p-4">
            <div className="mb-1 text-sm font-bold">{t("Stock today")}</div>
            <div className="grid grid-cols-4 gap-2 text-center">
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
