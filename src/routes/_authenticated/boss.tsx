import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, CalendarDays, Crown, RefreshCw } from "lucide-react";
import { canAccessBoss, taka, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import {
  Carousel,
  CarouselContent,
  CarouselItem,
  type CarouselApi,
} from "@/components/ui/carousel";
import { bossToday, fetchBossBranches, formatDhakaDate, type BossBranch } from "@/lib/boss-daily";
import {
  combinedTodayTotals,
  fetchTodaySales,
  todayTotalsByBranch,
  type BranchToday,
} from "@/lib/boss-home";
import { currentMonth } from "@/lib/boss-monthly";
import { DailyBranchScreens } from "@/components/boss/daily-screens";
import { MonthlyDeck } from "@/components/boss/MonthlyDeck";

export const Route = createFileRoute("/_authenticated/boss")({
  head: () => ({ meta: [{ title: "Boss dashboard — Dealer ERP" }] }),
  component: BossDashboard,
});

/**
 * Boss dashboard — shell, home grid and daily carousel (Worker 2).
 *
 * Role-gated to EXACTLY Super Admin, DealerHouse Admin, Auditor and
 * Accountant (BOSS_ROLES in src/lib/erp.ts — the DB strings are
 * 'super_admin', 'dealer_admin', 'auditor', 'accountant'; there is no
 * 'dealer_house_admin' role). Other roles never see a nav entry
 * (canAccessMenu in the layout) and this route itself shows a
 * not-authorized view if they reach it directly.
 *
 * Strictly READ-ONLY: no entry forms, no edits, no deletes, no
 * settings on this page. All figures are direct live Supabase reads
 * held in plain state — never the persisted TanStack cache (audit H-1).
 *
 * Views:
 * - home: one line with all branches' combined today sales, then a
 *   grid of 3D branch buttons (one per branch from the branches table —
 *   never hardcoded) with brand colour, today's sales and a live dot.
 *   Tapping a button opens that branch's daily view; the small calendar
 *   button on a card opens that branch's monthly deck directly.
 * - daily: a swipeable carousel, one screen per branch (dealer house
 *   gets its 3 screens via DealerHouseScreens). A screen stays until
 *   swiped — no auto-advance, no timeout.
 * - monthly: the 6-slide monthly deck for one branch, with a month
 *   picker (current month default, any past month viewable).
 */

type View =
  | { kind: "home" }
  | { kind: "daily"; index: number }
  | { kind: "monthly"; branchId: string; from: "home" | "daily"; dailyIndex: number };

function BossDashboard() {
  const { t } = useT();
  const { data: me, isLoading: meLoading } = useMe();
  const today = bossToday();
  const [branches, setBranches] = useState<BossBranch[]>([]);
  const [totals, setTotals] = useState<BranchToday[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<View>({ kind: "home" });
  const [month, setMonth] = useState(currentMonth());
  const [dailyApi, setDailyApi] = useState<CarouselApi | undefined>(undefined);
  const [dailyIndex, setDailyIndex] = useState(0);
  const [dailySession, setDailySession] = useState(0);

  const allowed = !!me && canAccessBoss(me.roles);

  const loadHome = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [bs, rows] = await Promise.all([fetchBossBranches(), fetchTodaySales(today)]);
      setBranches(bs);
      setTotals(todayTotalsByBranch(bs, rows));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the boss dashboard.");
    } finally {
      setLoading(false);
    }
  }, [today]);

  useEffect(() => {
    if (!allowed) return;
    void loadHome();
    const id = setInterval(() => void loadHome(), 60_000);
    return () => clearInterval(id);
  }, [allowed, loadHome]);

  useEffect(() => {
    if (!dailyApi) return;
    const onSelect = () => setDailyIndex(dailyApi.selectedScrollSnap());
    onSelect();
    dailyApi.on("select", onSelect);
    return () => {
      dailyApi.off("select", onSelect);
    };
  }, [dailyApi]);

  const openDaily = (index: number) => {
    setDailyIndex(index);
    setDailySession((s) => s + 1);
    setView({ kind: "daily", index });
  };

  const openMonthly = (branchId: string) => {
    setView({
      kind: "monthly",
      branchId,
      from: view.kind === "daily" ? "daily" : "home",
      dailyIndex,
    });
  };

  const backFromMonthly = () => {
    if (view.kind !== "monthly") return;
    if (view.from === "daily") setView({ kind: "daily", index: view.dailyIndex });
    else setView({ kind: "home" });
  };

  if (meLoading) {
    return (
      <div className="mx-auto w-full max-w-5xl">
        <p className="py-16 text-center text-sm font-semibold text-muted-foreground">
          {t("Loading…")}
        </p>
      </div>
    );
  }

  if (!allowed) {
    return (
      <div className="mx-auto mt-24 max-w-md rounded-2xl border bg-card p-8 text-center">
        <Crown className="mx-auto h-8 w-8 text-primary" />
        <h2 className="font-display mt-4 text-xl font-bold tracking-tight">
          {t("Not authorized")}
        </h2>
        <p className="mt-2 text-sm text-muted-foreground">
          {t("Boss dashboard is only for Super Admin, Dealer House Admin, Auditor and Accountant.")}
        </p>
        <Button variant="outline" className="mt-6" asChild>
          <Link to="/dashboard">{t("Go to dashboard")}</Link>
        </Button>
      </div>
    );
  }

  const combined = combinedTodayTotals(totals);
  const monthlyBranch =
    view.kind === "monthly" ? branches.find((b) => b.id === view.branchId) : undefined;
  const dailyBranch = view.kind === "daily" ? branches[dailyIndex] : undefined;

  return (
    <div className="mx-auto w-full max-w-5xl">
      {view.kind === "home" ? (
        <div>
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <div className="min-w-0 flex-1">
              <h2 className="font-display flex items-center gap-2 text-2xl font-bold tracking-tight">
                <Crown className="h-6 w-6 text-primary" /> {t("Boss dashboard")}
              </h2>
              <p className="text-sm text-muted-foreground">{formatDhakaDate(today)}</p>
            </div>
            <Button
              variant="outline"
              size="icon"
              onClick={() => void loadHome()}
              aria-label={t("Refresh")}
            >
              <RefreshCw className="h-4 w-4" />
            </Button>
          </div>

          {loading ? (
            <p className="py-16 text-center text-sm font-semibold text-muted-foreground">
              {t("Loading…")}
            </p>
          ) : error ? (
            <div className="rounded-2xl border border-destructive/50 bg-destructive/10 p-8 text-center">
              <p className="text-sm font-semibold">{error}</p>
              <Button variant="outline" size="sm" className="mt-4" onClick={() => void loadHome()}>
                {t("Refresh")}
              </Button>
            </div>
          ) : (
            <div>
              <div className="mb-4 rounded-2xl border border-primary/40 bg-primary/5 p-4 shadow-[0_0_24px_-6px_var(--primary)] backdrop-blur">
                <div className="text-sm font-semibold text-muted-foreground">
                  {t("All branches today")}
                </div>
                <div className="font-display mt-1 text-4xl font-bold tracking-tight tabular">
                  {taka(combined.total)}
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                  {t("Cash collected")} {taka(combined.paid)} · {t("Partner receivables")}{" "}
                  {taka(combined.receivable)} · {combined.count} {t("invoices")}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {totals.map((bt, i) => (
                  <BranchButton
                    key={bt.branch.id}
                    branch={bt.branch}
                    todaySales={bt.sales.total}
                    invoiceCount={bt.sales.count}
                    onOpen={() => openDaily(i)}
                    onMonthly={() => openMonthly(bt.branch.id)}
                  />
                ))}
              </div>
              {totals.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  {t("No branches yet")}
                </p>
              ) : null}
            </div>
          )}
        </div>
      ) : view.kind === "daily" ? (
        <div>
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => setView({ kind: "home" })}>
              <ArrowLeft className="mr-1 h-4 w-4" /> {t("Back to all branches")}
            </Button>
            <div className="min-w-0 flex-1">
              <h2 className="font-display truncate text-xl font-bold tracking-tight">
                {dailyBranch?.name ?? t("Boss dashboard")}
              </h2>
              <p className="text-xs text-muted-foreground">
                {formatDhakaDate(today)} · {t("Daily screens")}
              </p>
            </div>
            {dailyBranch ? (
              <Button variant="outline" size="sm" onClick={() => openMonthly(dailyBranch.id)}>
                <CalendarDays className="mr-1 h-4 w-4" /> {t("Monthly report")}
              </Button>
            ) : null}
          </div>

          <Carousel
            key={`daily-${dailySession}`}
            opts={{ align: "start", startIndex: view.index }}
            setApi={setDailyApi}
          >
            <CarouselContent>
              {branches.map((b) => (
                <CarouselItem key={b.id}>
                  <DailyBranchScreens
                    branch={{ id: b.id, name: b.name, color: b.color }}
                    date={today}
                    isDealerHouse={b.is_dealer_house}
                  />
                </CarouselItem>
              ))}
            </CarouselContent>
          </Carousel>

          <div className="mt-4 flex items-center justify-center gap-2">
            {branches.map((b, i) => (
              <button
                key={b.id}
                onClick={() => dailyApi?.scrollTo(i)}
                aria-label={`${b.name} (${i + 1} / ${branches.length})`}
                className={`h-2.5 rounded-full transition-all ${
                  i === dailyIndex ? "w-7 bg-primary" : "w-2.5 bg-muted-foreground/40"
                }`}
              />
            ))}
            <span className="ml-2 text-xs font-semibold text-muted-foreground">
              {branches.length > 0 ? `${dailyIndex + 1} / ${branches.length}` : ""}
            </span>
          </div>
        </div>
      ) : monthlyBranch ? (
        <MonthlyDeck
          branch={monthlyBranch}
          month={month}
          onMonthChange={setMonth}
          onBack={backFromMonthly}
        />
      ) : (
        <div className="py-16 text-center">
          <Button variant="outline" onClick={() => setView({ kind: "home" })}>
            {t("Back to all branches")}
          </Button>
        </div>
      )}
    </div>
  );
}

/** One 3D branch button: brand colour, name, today's sales, live dot. */
function BranchButton({
  branch,
  todaySales,
  invoiceCount,
  onOpen,
  onMonthly,
}: {
  branch: BossBranch;
  todaySales: number;
  invoiceCount: number;
  onOpen: () => void;
  onMonthly: () => void;
}) {
  const { t } = useT();
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
      className="relative min-h-32 cursor-pointer overflow-hidden rounded-3xl p-4 text-left text-white transition-transform duration-150 active:translate-y-0.5"
      style={{
        background: `linear-gradient(150deg, ${branch.color} 0%, ${branch.color} 55%, #0f172a 135%)`,
        boxShadow: `0 14px 28px -12px ${branch.color}cc, inset 0 1px 0 rgba(255,255,255,0.35), inset 0 -10px 18px rgba(0,0,0,0.28)`,
      }}
    >
      <span className="pointer-events-none absolute inset-x-0 top-0 h-10 bg-gradient-to-b from-white/25 to-transparent" />
      <span className="relative flex items-start justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wide text-white/85">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-300 opacity-75" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-300" />
          </span>
          {t("Live")}
        </span>
        <button
          type="button"
          aria-label={`${t("Monthly report")} — ${branch.name}`}
          onClick={(e) => {
            e.stopPropagation();
            onMonthly();
          }}
          className="rounded-full bg-white/20 p-1.5 backdrop-blur transition-colors hover:bg-white/35"
        >
          <CalendarDays className="h-4 w-4" />
        </button>
      </span>
      <span className="font-display relative mt-3 block text-lg leading-tight font-bold">
        {branch.name}
      </span>
      <span className="relative block text-xs font-semibold text-white/80">
        {branch.is_dealer_house ? t("Dealer house") : (branch.brand ?? t("Branch"))}
      </span>
      <span className="font-display relative mt-2 block text-2xl font-bold tracking-tight tabular">
        {taka(todaySales)}
      </span>
      <span className="relative block text-[11px] font-semibold text-white/75">
        {t("Today's sales")} · {invoiceCount} {t("invoices")}
      </span>
    </div>
  );
}
