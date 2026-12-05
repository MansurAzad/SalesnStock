import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { taka } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import {
  Carousel,
  CarouselContent,
  CarouselItem,
  type CarouselApi,
} from "@/components/ui/carousel";
import { BossStat } from "@/components/boss/DailyBranchScreen";
import {
  fetchMonthlyBranchData,
  monthLabel,
  monthOptions,
  type MonthlyBranchData,
} from "@/lib/boss-monthly";
import type { BossBranch } from "@/lib/boss-daily";

/**
 * Boss dashboard — monthly deck (Worker 2).
 *
 * Six slides, swipe through, one branch + one month. The month picker
 * defaults to the current month; any past month is viewable (the list
 * goes back 24 months) as long as the data exists — a month with no
 * activity shows honest zeros, never a blank.
 *
 * (1) Month summary — sales, purchases, cash collected, expenses, net
 *     profit provisional vs confirmed (the same labelled split as the
 *     daily profit: provisional counts partner receivables as earned,
 *     confirmed counts only money actually received).
 * (2) Sales detail — sales by day (bar chart), cash / partner / kisti
 *     split, top-selling models.
 * (3) Purchase & stock — phones received, sold, month-end stock
 *     (pcs + value at current cost), slow stock.
 * (4) Cash flow — opening → cash in → cash out → closing cash
 *     (the 0024 daily-cash identity, summed over the month).
 * (5) Dues — customer dues, partner receivables (collected vs pending),
 *     supplier dues.
 * (6) Expenses & P&L — expenses by category, full P&L calculation.
 *
 * Read-only: no entry forms, no edits, no deletes. Data comes from
 * fetchMonthlyBranchData (direct Supabase reads, no TanStack cache).
 */

const SLIDE_TITLES = [
  "Month summary",
  "Sales detail",
  "Purchase & stock",
  "Cash flow",
  "Dues",
  "Expenses & P&L",
] as const;

function Slide({ title, children }: { title: string; children: ReactNode }) {
  const { t } = useT();
  return (
    <div className="min-h-[26rem]">
      <h3 className="font-display text-lg font-bold tracking-tight">{t(title)}</h3>
      <div className="mt-3 space-y-3">{children}</div>
    </div>
  );
}

function Row({ label, value, sub }: { label: string; value: string; sub?: string }) {
  const { t } = useT();
  return (
    <div className="flex items-baseline justify-between gap-3 rounded-xl border bg-card/60 px-4 py-3 backdrop-blur">
      <div>
        <div className="text-sm font-semibold">{t(label)}</div>
        {sub ? <div className="text-xs text-muted-foreground">{sub}</div> : null}
      </div>
      <div className="font-display text-lg font-bold tracking-tight tabular">{value}</div>
    </div>
  );
}

function BarList({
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

export function MonthlyDeck({
  branch,
  month,
  onMonthChange,
  onBack,
}: {
  branch: BossBranch;
  month: string;
  onMonthChange: (month: string) => void;
  onBack: () => void;
}) {
  const { t } = useT();
  const [data, setData] = useState<MonthlyBranchData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [api, setApi] = useState<CarouselApi | undefined>(undefined);
  const [slide, setSlide] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await fetchMonthlyBranchData(branch.id, month));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load this month.");
    } finally {
      setLoading(false);
    }
  }, [branch.id, month]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!api) return;
    const onSelect = () => setSlide(api.selectedScrollSnap());
    onSelect();
    api.on("select", onSelect);
    return () => {
      api.off("select", onSelect);
    };
  }, [api]);

  const goTo = (i: number) => api?.scrollTo(i);

  return (
    <div className="mx-auto w-full max-w-3xl">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" onClick={onBack}>
          <ArrowLeft className="mr-1 h-4 w-4" /> {t("Back to all branches")}
        </Button>
        <div className="min-w-0 flex-1">
          <h2 className="font-display truncate text-xl font-bold tracking-tight">
            {branch.name} · {t("Monthly deck")}
          </h2>
          <p className="text-xs text-muted-foreground">
            {monthLabel(month)} · {t("All branches")}
          </p>
        </div>
        <select
          value={month}
          onChange={(e) => onMonthChange(e.target.value)}
          aria-label={t("Monthly deck")}
          className="rounded-md border bg-card px-2 py-1.5 text-sm font-semibold"
        >
          {monthOptions(24).map((m) => (
            <option key={m} value={m}>
              {monthLabel(m)}
            </option>
          ))}
        </select>
        <Button variant="outline" size="icon" onClick={() => void load()} aria-label={t("Refresh")}>
          <RefreshCw className="h-4 w-4" />
        </Button>
      </div>

      {loading ? (
        <div className="rounded-2xl border bg-card/60 p-8 text-center backdrop-blur">
          <p className="text-sm font-semibold text-muted-foreground">{t("Loading…")}</p>
        </div>
      ) : error ? (
        <div className="rounded-2xl border border-destructive/50 bg-destructive/10 p-8 text-center">
          <p className="text-sm font-semibold">{error}</p>
          <Button variant="outline" size="sm" className="mt-4" onClick={() => void load()}>
            {t("Refresh")}
          </Button>
        </div>
      ) : data ? (
        <div>
          <Carousel opts={{ align: "start" }} setApi={setApi}>
            <CarouselContent>
              {/* (1) Month summary */}
              <CarouselItem>
                <Slide title="Month summary">
                  <div className="grid grid-cols-2 gap-3">
                    <BossStat
                      label={t("Total sales")}
                      value={taka(data.sales.total)}
                      sub={t("incl. partner receivables")}
                      accent
                    />
                    <BossStat label={t("Total purchases")} value={taka(data.purchases.total)} />
                    <BossStat
                      label={t("Total cash collected")}
                      value={taka(data.cashFlow.moneyIn)}
                    />
                    <BossStat label={t("Total expenses")} value={taka(data.cashFlow.expenses)} />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <BossStat
                      label={t("Provisional profit")}
                      value={taka(data.profit.provisional)}
                      sub={t("Sales in full, incl. partner receivables")}
                      accent
                    />
                    <BossStat
                      label={t("Confirmed profit")}
                      value={taka(data.profit.confirmed)}
                      sub={t("Only money actually received")}
                    />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t("Net profit")}: {taka(data.profit.provisional)} · {data.sales.count}{" "}
                    {t("invoices")} · {data.sales.phones} {t("phones")}
                  </p>
                </Slide>
              </CarouselItem>

              {/* (2) Sales detail */}
              <CarouselItem>
                <Slide title="Sales detail">
                  <div>
                    <div className="mb-1 text-sm font-semibold">{t("Sales by day")}</div>
                    {data.sales.byDay.length === 0 ? (
                      <p className="text-sm text-muted-foreground">{t("No sales this month")}</p>
                    ) : (
                      <div>
                        <div className="flex h-28 items-end gap-[3px]">
                          {data.sales.byDay.map((d) => {
                            const max = Math.max(...data.sales.byDay.map((x) => x.total));
                            return (
                              <div
                                key={d.day}
                                className="flex min-w-0 flex-1 flex-col items-center gap-1"
                                title={`${d.day}: ${taka(d.total)}`}
                              >
                                <div
                                  className="w-full rounded-t bg-primary"
                                  style={{
                                    height: `${max > 0 ? Math.max(4, (d.total / max) * 100) : 0}%`,
                                  }}
                                />
                                <span className="text-[10px] text-muted-foreground">
                                  {Number(d.day.slice(-2))}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                        <div className="mt-1 text-right text-xs text-muted-foreground">
                          {t("Highest day")}:{" "}
                          {taka(Math.max(...data.sales.byDay.map((x) => x.total)))}
                        </div>
                      </div>
                    )}
                  </div>
                  <BarList
                    max={Math.max(data.sales.cash, data.sales.partner, data.sales.kisti, 1)}
                    rows={[
                      { label: t("Cash sales"), amount: data.sales.cash },
                      { label: t("Partner sales"), amount: data.sales.partner },
                      { label: t("Kisti sales"), amount: data.sales.kisti },
                    ]}
                  />
                  <div>
                    <div className="mb-2 text-sm font-semibold">{t("Top-selling models")}</div>
                    {data.top.length === 0 ? (
                      <p className="text-sm text-muted-foreground">{t("No sales this month")}</p>
                    ) : (
                      <div className="space-y-2">
                        {data.top.map((m, i) => (
                          <Row
                            key={m.label}
                            label={`${i + 1}. ${m.label}`}
                            value={taka(m.amount)}
                            sub={`${m.count} ${t("phones")}`}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                </Slide>
              </CarouselItem>

              {/* (3) Purchase & stock */}
              <CarouselItem>
                <Slide title="Purchase & stock">
                  <div className="grid grid-cols-2 gap-3">
                    <BossStat label={t("Phones received")} value={String(data.stock.received)} />
                    <BossStat label={t("Phones sold")} value={String(data.stock.sold)} />
                    <BossStat
                      label={t("Month-end stock")}
                      value={`${data.stock.stockPcs} ${t("phones")}`}
                      sub={taka(data.stock.stockValue)}
                      accent
                    />
                    <BossStat
                      label={t("Slow stock")}
                      value={String(data.slow.reduce((a, s) => a + s.count, 0))}
                      sub={t("on shelf 60+ days")}
                    />
                  </div>
                  {data.stock.byProduct.length > 0 ? (
                    <div>
                      <div className="mb-2 text-sm font-semibold">
                        {t("Month-end stock")} · {t("at current cost")}
                      </div>
                      <div className="space-y-2">
                        {data.stock.byProduct.slice(0, 8).map((p) => (
                          <Row
                            key={p.label}
                            label={p.label}
                            value={taka(p.value)}
                            sub={`${p.pcs} ${t("phones")}`}
                          />
                        ))}
                      </div>
                    </div>
                  ) : null}
                  {data.slow.length > 0 ? (
                    <div>
                      <div className="mb-2 text-sm font-semibold">{t("Slow stock")}</div>
                      <div className="space-y-2">
                        {data.slow.map((s) => (
                          <Row
                            key={s.label}
                            label={s.label}
                            value={`${s.count} ${t("phones")}`}
                            sub={t("Oldest") + ` ${s.oldestDays} ${t("days")}`}
                          />
                        ))}
                      </div>
                    </div>
                  ) : null}
                </Slide>
              </CarouselItem>

              {/* (4) Cash flow */}
              <CarouselItem>
                <Slide title="Cash flow">
                  <Row
                    label="Opening"
                    value={taka(data.cashFlow.opening)}
                    sub={
                      data.openingKnown && data.openingDay
                        ? `${t("from")} ${data.openingDay}`
                        : t("No opening record")
                    }
                  />
                  <Row
                    label="Cash in"
                    value={taka(data.cashFlow.cashIn)}
                    sub={t("Cash method only")}
                  />
                  <Row
                    label="Cash out"
                    value={taka(data.cashFlow.cashOut)}
                    sub={t("Cash method only")}
                  />
                  <Row
                    label="Closing"
                    value={taka(data.cashFlow.closingCash)}
                    sub={t("Opening + cash in − cash out")}
                  />
                  <div className="grid grid-cols-2 gap-3">
                    <BossStat
                      label={t("Money in, all methods")}
                      value={taka(data.cashFlow.moneyIn)}
                    />
                    <BossStat
                      label={t("Money out, all methods")}
                      value={taka(data.cashFlow.moneyOut)}
                    />
                  </div>
                  <Row label="HQ deposits" value={taka(data.cashFlow.hqDeposits)} />
                </Slide>
              </CarouselItem>

              {/* (5) Dues */}
              <CarouselItem>
                <Slide title="Dues">
                  <BossStat
                    label={t("Customer dues")}
                    value={taka(data.dues.customerDues)}
                    sub={`${data.dues.customersOwing} ${t("customers owe")}`}
                    accent
                  />
                  <BossStat
                    label={t("Partner receivables")}
                    value={taka(data.dues.partner.receivable)}
                    sub={`${t("Collected")} ${taka(data.dues.partner.collected)} · ${t("Pending")} ${taka(data.dues.partner.pending)}`}
                  />
                  <BossStat
                    label={t("Supplier dues")}
                    value={taka(data.dues.supplier.due)}
                    sub={`${t("Purchases")} ${taka(data.dues.supplier.total)} · ${t("Paid")} ${taka(data.dues.supplier.paid)} · ${t("Returned")} ${taka(data.dues.supplier.returned)}`}
                  />
                </Slide>
              </CarouselItem>

              {/* (6) Expenses & P&L */}
              <CarouselItem>
                <Slide title="Expenses & P&L">
                  <div>
                    <div className="mb-2 text-sm font-semibold">{t("Expenses by category")}</div>
                    {data.expenses.byCategory.length === 0 ? (
                      <p className="text-sm text-muted-foreground">{t("No expenses this month")}</p>
                    ) : (
                      <BarList
                        max={Math.max(...data.expenses.byCategory.map((c) => c.amount), 1)}
                        rows={data.expenses.byCategory.map((c) => ({
                          label: c.category,
                          amount: c.amount,
                        }))}
                      />
                    )}
                  </div>
                  <div className="space-y-2 rounded-2xl border bg-card/60 p-4 backdrop-blur">
                    <div className="font-display text-base font-bold tracking-tight">
                      {t("Profit & loss")}
                    </div>
                    <Row
                      label="Revenue"
                      value={taka(data.sales.total)}
                      sub={t("Sales in full, incl. partner receivables")}
                    />
                    <Row label="Cost of goods sold" value={`−${taka(data.sales.cogs)}`} />
                    <Row label="Gross profit" value={taka(data.sales.total - data.sales.cogs)} />
                    <Row label="Expenses" value={`−${taka(data.cashFlow.expenses)}`} />
                    <Row
                      label="Net profit"
                      value={taka(data.profit.provisional)}
                      sub={t("Provisional profit")}
                    />
                    <Row
                      label="Confirmed profit"
                      value={taka(data.profit.confirmed)}
                      sub={t("Only money actually received")}
                    />
                  </div>
                </Slide>
              </CarouselItem>
            </CarouselContent>
          </Carousel>

          <div className="mt-4 flex items-center justify-center gap-2">
            {SLIDE_TITLES.map((title, i) => (
              <button
                key={title}
                onClick={() => goTo(i)}
                aria-label={`${t(title)} (${i + 1} / ${SLIDE_TITLES.length})`}
                className={`h-2.5 rounded-full transition-all ${
                  i === slide ? "w-7 bg-primary" : "w-2.5 bg-muted-foreground/40"
                }`}
              />
            ))}
            <span className="ml-2 text-xs font-semibold text-muted-foreground">
              {slide + 1} / {SLIDE_TITLES.length}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
