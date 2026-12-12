import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, RefreshCw } from "lucide-react";
import { productLabel, taka } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { dailyBranchDataToSummary, downloadBranchDailySummaryPng } from "@/lib/boss-nightly";
import {
  fetchDailyTotals,
  fetchDealerHouse,
  formatDhakaDate,
  type BossBranchRef,
  type DailyTotals,
  type DealerHouseData,
} from "@/lib/boss-daily";
import {
  buildDailySummary,
  compareText,
  compareToPrevious,
  previousDay,
} from "@/lib/manager-report";
import { BossCashCard, BossDuesCard, BossProfitCards, BossStat } from "./DailyBranchScreen";
import {
  BOSS_CARD_BORDER,
  ComparisonRow,
  SummaryCard,
  countLabel,
} from "@/components/boss/deck-shared";

/**
 * Boss dashboard — dealer-house daily view (Phase 1).
 *
 * Exactly 3 screens inside one component, paged with dots / chevrons /
 * swipe — the shell pages through them the same way it pages branches:
 *   (a) product stock in-out — the day's movement ledger, per product
 *   (b) cash & dues — the day book plus who owes the house
 *   (c) current stock list of ALL products + ALL bank transactions
 *
 * Which branch gets this component is decided by `is_dealer_house` on the
 * branches row (src/lib/boss-daily.ts), never by name. Data is a direct
 * Supabase fetch (fetchDealerHouse), no TanStack cache.
 */

const SCREENS = ["Stock in-out", "Cash & dues", "Stock list & bank"] as const;

const dhakaTime = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Asia/Dhaka",
});

export function DealerHouseScreens({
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
  const [data, setData] = useState<DealerHouseData | null>(null);
  const [prev, setPrev] = useState<DailyTotals | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [downloading, setDownloading] = useState(false);
  const [page, setPage] = useState(0);
  const touchX = useRef<number | null>(null);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      // Yesterday's totals ride alongside today's fetch but must never
      // fail the screen: a failed comparison just hides the comparison
      // card, today's figures still render.
      try {
        const [today, yesterday] = await Promise.all([
          fetchDealerHouse(branch.id, date),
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

  const go = (next: number) => setPage(((next % SCREENS.length) + SCREENS.length) % SCREENS.length);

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
              dailyBranchDataToSummary(data, branch, true),
            ).finally(() => setDownloading(false));
          }}
          disabled={loading || downloading || !data}
          aria-label={t("Download summary image")}
        >
          <Download className="h-4 w-4" />
        </Button>
      </div>

      {/* Pager: dots + chevrons; swipe left/right on the screens below. */}
      <div className="flex items-center justify-between gap-2">
        <Button variant="outline" size="icon" onClick={() => go(page - 1)} aria-label="Previous">
          <ChevronLeft className="h-4 w-4" />
        </Button>
        <div className="flex items-center gap-2">
          {SCREENS.map((key, i) => (
            <button
              key={key}
              type="button"
              onClick={() => go(i)}
              aria-label={t(key)}
              className={`h-2.5 rounded-full transition-all ${
                i === page ? "w-8 bg-primary" : "w-2.5 bg-muted-foreground/30"
              }`}
            />
          ))}
        </div>
        <Button variant="outline" size="icon" onClick={() => go(page + 1)} aria-label="Next">
          <ChevronRight className="h-4 w-4" />
        </Button>
      </div>
      <div className="text-center text-sm font-bold">{t(SCREENS[page] ?? "Stock in-out")}</div>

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
          {/* Summary + yesterday comparison, once — above all 3 pages, so
              it shows on every dealer-house screen, not per page. */}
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

          <div
            onTouchStart={(e) => {
              touchX.current = e.touches[0]?.clientX ?? null;
            }}
            onTouchEnd={(e) => {
              if (touchX.current === null) return;
              const endX = e.changedTouches[0]?.clientX;
              if (endX === undefined) return;
              const dx = endX - touchX.current;
              touchX.current = null;
              if (dx < -50) go(page + 1);
              else if (dx > 50) go(page - 1);
            }}
          >
            {page === 0 && <StockInOutScreen data={data} />}
            {page === 1 && <CashDuesScreen data={data} />}
            {page === 2 && <StockListBankScreen data={data} />}
          </div>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Screen (a): product stock in-out
// ---------------------------------------------------------------------------

function StockInOutScreen({ data }: { data: DealerHouseData }) {
  const { t } = useT();
  const rows = data.stockRows
    .filter(
      (r) =>
        Number(r.opening) > 0 ||
        Number(r.receive) > 0 ||
        Number(r.transfer_in) > 0 ||
        Number(r.transfer_out) > 0 ||
        Number(r.sales) > 0 ||
        Number(r.closing) > 0,
    )
    .sort((a, b) => `${a.brand} ${a.model}`.localeCompare(`${b.brand} ${b.model}`));
  const m = data.stockMovement;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-4 gap-3 text-center">
        {[
          [t("Opening stock"), m.opening],
          [t("Phones received"), m.received + m.transferredIn],
          [t("Sold today"), m.sold],
          [t("Closing stock"), m.closing],
        ].map(([label, value]) => (
          <Card key={label as string} className={`p-3 ${BOSS_CARD_BORDER}`}>
            <div className="font-display text-2xl font-bold tabular">{value}</div>
            <div className="text-xs text-muted-foreground">{label}</div>
          </Card>
        ))}
      </div>
      <BossProfitCards provisional={data.profit.provisional} confirmed={data.profit.confirmed} />
      {rows.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">
          {t("No stock movement today")}
        </p>
      ) : (
        <Card className={`divide-y ${BOSS_CARD_BORDER}`}>
          {rows.map((r) => {
            const inCount = Number(r.receive) + Number(r.transfer_in);
            const outCount = Number(r.sales) + Number(r.transfer_out);
            return (
              <div key={r.product_id} className="flex items-center gap-2 px-5 py-3 text-sm">
                <span className="min-w-0 flex-1 truncate font-medium">
                  {productLabel({ brand: r.brand, model: r.model, variant: r.variant })}
                </span>
                <span className="w-10 text-right tabular text-muted-foreground">
                  {Number(r.opening)}
                </span>
                <span className="w-10 text-right font-semibold text-emerald-600 tabular dark:text-emerald-400">
                  +{inCount}
                </span>
                <span className="w-10 text-right font-semibold text-destructive tabular">
                  −{outCount}
                </span>
                <span className="w-10 text-right font-bold tabular">{Number(r.closing)}</span>
              </div>
            );
          })}
          <div className="flex items-center justify-between px-5 py-2 text-xs text-muted-foreground">
            <span>
              {t("Opening stock")} · +{t("Phones received")} · −{t("Sold today")} ·{" "}
              {t("Closing stock")}
            </span>
          </div>
        </Card>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Screen (b): cash & dues
// ---------------------------------------------------------------------------

function CashDuesScreen({ data }: { data: DealerHouseData }) {
  const { t } = useT();
  return (
    <div className="space-y-4">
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
          sub={`${countLabel(data.purchases.count, t("purchase"), t("purchases"))}`}
        />
      </div>
      <BossProfitCards provisional={data.profit.provisional} confirmed={data.profit.confirmed} />
      <BossCashCard cash={data.cash} />
      <BossDuesCard dues={data.dues} partnerPending={data.partnerPending} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Screen (c): current stock list of ALL products + ALL bank transactions
// ---------------------------------------------------------------------------

function StockListBankScreen({ data }: { data: DealerHouseData }) {
  const { t } = useT();
  const stock = [...data.stockList].sort((a, b) =>
    `${a.brand} ${a.model}`.localeCompare(`${b.brand} ${b.model}`),
  );
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-3 gap-3 text-center">
        <Card className={`p-3 ${BOSS_CARD_BORDER}`}>
          <div className="font-display text-2xl font-bold tabular">{data.stockOnHand.qty}</div>
          <div className="text-xs text-muted-foreground">{t("In stock")}</div>
        </Card>
        <Card className={`p-3 ${BOSS_CARD_BORDER}`}>
          <div className="font-display text-2xl font-bold tabular">
            {taka(data.stockOnHand.costValue)}
          </div>
          <div className="text-xs text-muted-foreground">{t("Cost value")}</div>
        </Card>
        <Card className={`p-3 ${BOSS_CARD_BORDER}`}>
          <div className="font-display text-2xl font-bold tabular">
            {taka(data.stockOnHand.retailValue)}
          </div>
          <div className="text-xs text-muted-foreground">{t("Retail value")}</div>
        </Card>
      </div>

      {stock.length === 0 ? (
        <p className="py-4 text-center text-sm text-muted-foreground">{t("No stock right now")}</p>
      ) : (
        <Card className={`divide-y ${BOSS_CARD_BORDER}`}>
          {stock.map((r) => (
            <div key={r.product_id} className="flex items-center gap-2 px-5 py-3 text-sm">
              <span className="min-w-0 flex-1 truncate font-medium">
                {productLabel({ brand: r.brand, model: r.model, variant: r.variant })}
              </span>
              <span className="w-12 text-right font-bold tabular">{Number(r.qty)}</span>
              <span className="w-24 text-right tabular text-muted-foreground">
                {taka(Number(r.cost_value))}
              </span>
            </div>
          ))}
        </Card>
      )}

      <div className="flex items-baseline justify-between gap-3 px-1 text-sm">
        <span className="font-bold">{t("Bank transactions")}</span>
        <span className="text-muted-foreground">
          {t("Bank in")} {taka(data.bank.in)} · {t("Bank out")} {taka(data.bank.out)}
        </span>
      </div>
      {data.bankTransactions.length === 0 ? (
        <p className="py-4 text-center text-sm text-muted-foreground">
          {t("No bank transactions today")}
        </p>
      ) : (
        <Card className={`divide-y ${BOSS_CARD_BORDER}`}>
          {data.bankTransactions.map((tx) => (
            <div key={tx.id} className="flex items-center gap-2 px-5 py-3 text-sm">
              <span className="w-12 shrink-0 tabular text-muted-foreground">
                {dhakaTime.format(new Date(tx.created_at))}
              </span>
              <span className="min-w-0 flex-1 truncate">
                {tx.category}
                {tx.note ? <span className="text-muted-foreground"> — {tx.note}</span> : null}
              </span>
              <span
                className={`shrink-0 font-semibold tabular ${
                  tx.kind === "income"
                    ? "text-emerald-600 dark:text-emerald-400"
                    : "text-destructive"
                }`}
              >
                {tx.kind === "income" ? "+" : "−"} {taka(Number(tx.amount))}
              </span>
            </div>
          ))}
        </Card>
      )}
    </div>
  );
}
