import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { taka } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { BOSS_CARD_BORDER, countLabel } from "@/components/boss/deck-shared";
import { BossDuesCard, BossStat } from "@/components/boss/DailyBranchScreen";
import {
  fetchManagerDailyBranch,
  formatDhakaDate,
  type BossBranchRef,
  type CashPosition,
  type ManagerDailyData,
} from "@/lib/boss-daily";
import {
  fetchManagerMonthlyBranchData,
  monthLabel,
  type ManagerMonthlyData,
  type MonthString,
} from "@/lib/boss-monthly";
import {
  buildDailySummary,
  buildMonthlySummary,
  compareText,
  compareToPrevious,
  previousDay,
  previousMonth,
  type ReportLang,
} from "@/lib/manager-report";

/**
 * Manager shop report — the brand-shop manager's own-shop view.
 *
 * Sales / cash / dues ONLY, for exactly one branch (the manager's own
 * — managerReportBranch in src/lib/erp.ts). The data comes from the
 * manager fetches (fetchManagerDailyBranch / fetchManagerMonthlyBranchData),
 * which never select purchase_price and never compute COGS or profit,
 * so no profit figure can appear here — there is nothing to hide.
 * No stock section, no purchases, no expenses, no yearly tab, no
 * dealer-house screens. Plain Bangla labels, big figures, a 2-line
 * summary computed from the real numbers, and a today-vs-yesterday /
 * this-month-vs-last-month comparison. Muted semantic colours only:
 * green = good (more sales / more cash than the comparison period),
 * red = needs attention (less than the comparison period).
 */

// ---------------------------------------------------------------------------
// Shared blocks
// ---------------------------------------------------------------------------

/** The 2-line plain-language summary, big enough to read at a glance. */
function SummaryCard({ line1, line2 }: { line1: string; line2: string }) {
  return (
    <Card className={`p-5 ${BOSS_CARD_BORDER}`}>
      <p className="font-display text-lg leading-snug font-bold">{line1}</p>
      <p className="mt-1 text-sm text-muted-foreground">{line2}</p>
    </Card>
  );
}

/** One comparison row: label + "৳X more/less than yesterday" in a muted semantic colour. */
function ComparisonRow({
  label,
  current,
  previous,
  period,
  lang,
}: {
  label: string;
  current: number;
  previous: number;
  period: "day" | "month";
  lang: ReportLang;
}) {
  const c = compareToPrevious(current, previous);
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span
        className={`font-semibold tabular ${
          c.direction === "up"
            ? "text-emerald-700 dark:text-emerald-400"
            : c.direction === "down"
              ? "text-red-700 dark:text-red-400"
              : "text-muted-foreground"
        }`}
      >
        {compareText(c, c.diff, period, lang)}
      </span>
    </div>
  );
}

/**
 * Cash in the drawer: opening → in → out → closing. The drawer identity
 * only — no expense line, no expense figure anywhere in this view.
 */
export function ManagerCashCard({ cash }: { cash: CashPosition }) {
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
      <div className="mb-1 text-sm font-bold">{t("Cash in the drawer")}</div>
      {row(t("Opening cash"), cash.openingCash)}
      {row(t("Money in today"), cash.cashIn)}
      {row(t("Money out today"), cash.cashOut)}
      <div className="mt-1 border-t pt-1">{row(t("Closing cash"), cash.closingCash, true)}</div>
    </Card>
  );
}

/** Who owes us: customers (kisti dues) + what partners still owe. */
function ManagerDuesCard({
  customersOwe,
  customersCount,
  overdue,
  partnerOwe,
  partnerCount,
  partnerCollected,
}: {
  customersOwe: number;
  customersCount: number;
  overdue?: number;
  partnerOwe: number;
  partnerCount?: number;
  partnerCollected?: number;
}) {
  const { t } = useT();
  return (
    <Card className={`p-5 ${BOSS_CARD_BORDER}`}>
      <div className="mb-1 text-sm font-bold">{t("Who owes us")}</div>
      <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
        <span className="text-muted-foreground">
          {t("Customers owe")} ({customersCount})
        </span>
        <span className="font-semibold tabular">{taka(customersOwe)}</span>
      </div>
      {overdue !== undefined ? (
        <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
          <span className="text-muted-foreground">{t("Overdue")}</span>
          <span className="font-semibold tabular">{taka(overdue)}</span>
        </div>
      ) : null}
      <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
        <span className="text-muted-foreground">
          {t("Partner owes us")}
          {partnerCount !== undefined ? ` (${partnerCount})` : ""}
        </span>
        <span className="font-semibold tabular">{taka(partnerOwe)}</span>
      </div>
      {partnerCollected !== undefined ? (
        <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
          <span className="text-muted-foreground">{t("Partner paid this month")}</span>
          <span className="font-semibold tabular">{taka(partnerCollected)}</span>
        </div>
      ) : null}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Daily view
// ---------------------------------------------------------------------------

export function ManagerDailyView({
  branch,
  date,
  refreshToken = 0,
}: {
  branch: BossBranchRef;
  date: string;
  /**
   * Full-CRUD Phase 7 (plan §5.2.4): bumped by useBossRealtime whenever
   * a money row changes anywhere. The view re-fetches silently on it
   * (no loading spinner) — the initial load (token 0) is not silent.
   */
  refreshToken?: number;
}) {
  const { t, lang } = useT();
  const [data, setData] = useState<ManagerDailyData | null>(null);
  const [yesterday, setYesterday] = useState<ManagerDailyData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        const [today, prev] = await Promise.all([
          fetchManagerDailyBranch(branch.id, date),
          fetchManagerDailyBranch(branch.id, previousDay(date)),
        ]);
        setData(today);
        setYesterday(prev);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        setData(null);
        setYesterday(null);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [branch.id, date],
  );

  useEffect(() => {
    void load(refreshToken > 0);
  }, [load, refreshToken]);

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4 py-4 xl:max-w-4xl">
      <div className="flex items-start gap-3">
        <div className="mt-1.5 h-3 w-3 shrink-0 rounded-sm bg-primary" />
        <div className="min-w-0 flex-1">
          <h1 className="font-display text-2xl font-bold tracking-tight">{branch.name}</h1>
          <div className="text-sm text-muted-foreground">{formatDhakaDate(date)}</div>
        </div>
        <Button
          variant="outline"
          size="icon"
          onClick={() => void load()}
          disabled={loading}
          aria-label={t("Refresh")}
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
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

          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
            <BossStat
              label={t("Sales today")}
              value={taka(data.sales.total)}
              sub={`${countLabel(data.sales.count, t("invoice"), t("invoices"))} · ${countLabel(data.sales.phones, t("phone"), t("phones"))}`}
            />
            <BossStat
              label={t("Cash received")}
              value={taka(data.cashCollected)}
              sub={`${t("Cash sales")} ${taka(data.cash.cashSales)}`}
            />
            <BossStat
              label={t("Still due")}
              value={taka(data.dues.total + data.partnerPending.total)}
              sub={`${t("Customers owe")} ${taka(data.dues.total)} · ${t("Partner owes us")} ${taka(data.partnerPending.total)}`}
            />
          </div>

          {yesterday && (
            <Card className={`p-5 ${BOSS_CARD_BORDER}`}>
              <div className="mb-1 text-sm font-bold">{t("Compared with yesterday")}</div>
              <ComparisonRow
                label={t("Sales today")}
                current={data.sales.total}
                previous={yesterday.sales.total}
                period="day"
                lang={lang}
              />
              <ComparisonRow
                label={t("Cash received")}
                current={data.cashCollected}
                previous={yesterday.cashCollected}
                period="day"
                lang={lang}
              />
            </Card>
          )}

          <ManagerCashCard cash={data.cash} />
          <BossDuesCard dues={data.dues} partnerPending={data.partnerPending} />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Monthly view
// ---------------------------------------------------------------------------

export function ManagerMonthlyView({
  branch,
  month,
  refreshToken = 0,
}: {
  branch: BossBranchRef;
  month: MonthString;
  /**
   * Full-CRUD Phase 7 (plan §5.2.4): bumped by useBossRealtime whenever
   * a money row changes anywhere. The view re-fetches silently on it
   * (no loading spinner) — the initial load (token 0) is not silent.
   */
  refreshToken?: number;
}) {
  const { t, lang } = useT();
  const [data, setData] = useState<ManagerMonthlyData | null>(null);
  const [lastMonth, setLastMonth] = useState<ManagerMonthlyData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        const [current, prev] = await Promise.all([
          fetchManagerMonthlyBranchData(branch.id, month),
          fetchManagerMonthlyBranchData(branch.id, previousMonth(month)),
        ]);
        setData(current);
        setLastMonth(prev);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        setData(null);
        setLastMonth(null);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [branch.id, month],
  );

  useEffect(() => {
    void load(refreshToken > 0);
  }, [load, refreshToken]);

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4 py-4 xl:max-w-4xl">
      <div className="flex items-start gap-3">
        <div className="mt-1.5 h-3 w-3 shrink-0 rounded-sm bg-primary" />
        <div className="min-w-0 flex-1">
          <h1 className="font-display text-2xl font-bold tracking-tight">{branch.name}</h1>
          <div className="text-sm text-muted-foreground">
            {t("Monthly report")} · {monthLabel(month)}
          </div>
        </div>
        <Button
          variant="outline"
          size="icon"
          onClick={() => void load()}
          disabled={loading}
          aria-label={t("Refresh")}
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </div>

      {error && (
        <Card className="border-destructive/50 bg-card p-5">
          <p className="text-sm font-semibold text-destructive">
            {t("Could not load this month's figures")}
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
            {...buildMonthlySummary(
              {
                phones: data.sales.phones,
                salesTotal: data.sales.total,
                cashCollected: data.cashCollected,
                duesTotal: data.dues.customerDues + data.dues.partner.receivable,
                customersOwing: data.dues.customersOwing,
                partnerDueTotal: data.dues.partner.receivable,
                monthLabel: monthLabel(month),
              },
              lang,
            )}
          />

          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
            <BossStat
              label={t("Sales this month")}
              value={taka(data.sales.total)}
              sub={`${countLabel(data.sales.count, t("invoice"), t("invoices"))} · ${countLabel(data.sales.phones, t("phone"), t("phones"))}`}
            />
            <BossStat
              label={t("Cash received this month")}
              value={taka(data.cashCollected)}
              sub={`${t("Sales")} ${taka(data.sales.paid)}`}
            />
            <BossStat
              label={t("Still due")}
              value={taka(data.dues.customerDues + data.dues.partner.receivable)}
              sub={`${t("Customers owe")} ${taka(data.dues.customerDues)} · ${t("Partner owes us")} ${taka(data.dues.partner.receivable)}`}
            />
          </div>

          {lastMonth && (
            <Card className={`p-5 ${BOSS_CARD_BORDER}`}>
              <div className="mb-1 text-sm font-bold">{t("Compared with last month")}</div>
              <ComparisonRow
                label={t("Sales this month")}
                current={data.sales.total}
                previous={lastMonth.sales.total}
                period="month"
                lang={lang}
              />
              <ComparisonRow
                label={t("Cash received this month")}
                current={data.cashCollected}
                previous={lastMonth.cashCollected}
                period="month"
                lang={lang}
              />
            </Card>
          )}

          <Card className={`p-5 ${BOSS_CARD_BORDER}`}>
            <div className="mb-1 text-sm font-bold">{t("Sales detail")}</div>
            <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
              <span className="text-muted-foreground">{t("Cash sales")}</span>
              <span className="font-semibold tabular">{taka(data.sales.cash)}</span>
            </div>
            <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
              <span className="text-muted-foreground">{t("Partner sales")}</span>
              <span className="font-semibold tabular">{taka(data.sales.partner)}</span>
            </div>
            <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
              <span className="text-muted-foreground">{t("Kisti sales")}</span>
              <span className="font-semibold tabular">{taka(data.sales.kisti)}</span>
            </div>
            <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
              <span className="text-muted-foreground">{t("Customer due sales (বাকি)")}</span>
              <span className="font-semibold tabular">{taka(data.sales.due)}</span>
            </div>
            <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
              <span className="text-muted-foreground">{t("Retailer credit sales")}</span>
              <span className="font-semibold tabular">{taka(data.sales.retailer)}</span>
            </div>
          </Card>

          <ManagerDuesCard
            customersOwe={data.dues.customerDues}
            customersCount={data.dues.customersOwing}
            partnerOwe={data.dues.partner.receivable}
            partnerCollected={data.dues.partner.collected}
          />
        </>
      )}
    </div>
  );
}
