import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type TouchEvent,
} from "react";
import {
  ArrowLeft,
  CalendarDays,
  ChevronDown,
  ChevronUp,
  Crown,
  LogOut,
  RefreshCw,
  Settings,
} from "lucide-react";
import { del as idbDel } from "idb-keyval";
import { supabase } from "@/integrations/supabase/client";
import { SUPABASE_PROJECT_ID } from "@/integrations/supabase/config";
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
import { currentMonth, monthLabel } from "@/lib/boss-monthly";
import { currentYear, yearLabel } from "@/lib/boss-yearly";
import {
  BOSS_PERIODS,
  classifySwipe,
  nextPeriod,
  prevPeriod,
  shouldSwitchPeriodOnSwipe,
  type BossPeriod,
} from "@/lib/boss-swipe";
import { DailyBranchScreens } from "@/components/boss/daily-screens";
import { MonthlyDeck } from "@/components/boss/MonthlyDeck";
import { YearlyDeck } from "@/components/boss/YearlyDeck";

export const Route = createFileRoute("/_authenticated/boss")({
  head: () => ({ meta: [{ title: "Boss dashboard — Dealer ERP" }] }),
  component: BossDashboard,
});

/**
 * Boss dashboard — shell, home grid and daily carousel (Worker 2).
 *
 * Role-gated to EXACTLY Super Admin, DealerHouse Admin, Auditor,
 * Accountant and Owner (BOSS_ROLES in src/lib/erp.ts — the DB strings
 * are 'super_admin', 'dealer_admin', 'auditor', 'accountant', 'owner';
 * there is no 'dealer_house_admin' role). Other roles never see a nav
 * entry (canAccessMenu in the layout) and this route itself shows a
 * not-authorized view if they reach it directly.
 *
 * The OWNER runs FULLSCREEN: the layout (_authenticated/route.tsx)
 * renders no sidebar, top bar or bottom nav for an owner on /boss —
 * the boss page itself carries the only way out (nightly settings +
 * sign out, top right). Other roles keep the normal app chrome.
 *
 * FOUR-DIRECTION navigation (one showroom at a time, three screens):
 * swipe LEFT / RIGHT switches the showroom (the branch carousel);
 * swipe UP / DOWN switches the accounts screen within the showroom:
 * daily → monthly → yearly. The same moves work from the period tabs,
 * the branch dots, the chevron buttons and the arrow keys — swipe is
 * never the only way. Vertical swipe is active in the owner fullscreen
 * only (in the normal layout a vertical swipe scrolls the page).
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

/**
 * Screens view: one showroom + one period. Horizontal swipe (the
 * carousel below) switches the showroom; vertical swipe / the period
 * tabs switch daily → monthly → yearly within that showroom.
 */
type View = { kind: "home" } | { kind: "screens"; branchIndex: number; period: BossPeriod };

function BossDashboard() {
  const { t } = useT();
  const { data: me, isLoading: meLoading } = useMe();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const today = bossToday();
  const [branches, setBranches] = useState<BossBranch[]>([]);
  const [totals, setTotals] = useState<BranchToday[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<View>({ kind: "home" });
  const [month, setMonth] = useState(currentMonth());
  const [year, setYear] = useState(currentYear());
  const [branchApi, setBranchApi] = useState<CarouselApi | undefined>(undefined);
  const [branchIndex, setBranchIndex] = useState(0);
  const [branchSession, setBranchSession] = useState(0);
  const touchStart = useRef<{ x: number; y: number; target: Element | null } | null>(null);

  const allowed = !!me && canAccessBoss(me.roles);
  const isOwner = (me?.roles ?? []).includes("owner");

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
    if (!branchApi) return;
    const onSelect = () => setBranchIndex(branchApi.selectedScrollSnap());
    onSelect();
    branchApi.on("select", onSelect);
    return () => {
      branchApi.off("select", onSelect);
    };
  }, [branchApi]);

  const openScreens = (index: number, period: BossPeriod) => {
    setBranchIndex(index);
    setBranchSession((s) => s + 1);
    setView({ kind: "screens", branchIndex: index, period });
  };
  const goHome = () => setView({ kind: "home" });
  const setPeriod = (period: BossPeriod) =>
    setView((v) => (v.kind === "screens" ? { ...v, period } : v));
  const stepPeriod = (dir: 1 | -1) =>
    setView((v) =>
      v.kind === "screens"
        ? { ...v, period: dir === 1 ? nextPeriod(v.period) : prevPeriod(v.period) }
        : v,
    );

  // The owner runs fullscreen with no app chrome — the boss page itself
  // carries the only way out: nightly settings + sign out. (Same
  // sign-out as the layout: drop the persisted query cache too, so the
  // next user on this device never sees the owner's data.)
  const signOut = async () => {
    await qc.cancelQueries();
    qc.clear();
    try {
      await idbDel(`erp-query-cache:${SUPABASE_PROJECT_ID}`);
    } catch {
      // Nothing persisted — the on-screen session still ends below.
    }
    await supabase.auth.signOut();
    navigate({ to: "/auth", replace: true });
  };

  // Four-direction swipe (owner fullscreen only — in the normal layout
  // a vertical swipe scrolls the page, so the tabs below are the way to
  // change period there). Horizontal swipes belong to the branch
  // carousel; this handler only reads vertical ones. A swipe that
  // starts on content which can still scroll in that direction scrolls
  // instead of switching the period.
  const onTouchStart = (e: TouchEvent) => {
    if (!isOwner) return;
    const touch = e.touches[0];
    if (!touch) return;
    touchStart.current = { x: touch.clientX, y: touch.clientY, target: e.target as Element | null };
  };
  const onTouchEnd = (e: TouchEvent) => {
    if (!isOwner) return;
    const start = touchStart.current;
    touchStart.current = null;
    if (!start) return;
    const touch = e.changedTouches[0];
    if (!touch) return;
    const dir = classifySwipe(touch.clientX - start.x, touch.clientY - start.y);
    if (dir !== "up" && dir !== "down") return;
    if (start.target?.closest?.("button, a, input, select, textarea, [role='button']")) return;
    if (!shouldSwitchPeriodOnSwipe(start.target, dir)) return;
    stepPeriod(dir === "up" ? 1 : -1);
  };

  // Keyboard fallback: up/down switch the screen within the showroom.
  // Left/right are left to the branch carousel's own handler.
  const onScreensKeyDown = (e: KeyboardEvent) => {
    if (e.key === "ArrowUp") {
      e.preventDefault();
      stepPeriod(-1);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      stepPeriod(1);
    }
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
          {t(
            "Boss dashboard is only for Super Admin, Dealer House Admin, Auditor, Accountant and Owner.",
          )}
        </p>
        <Button variant="outline" className="mt-6" asChild>
          <Link to="/dashboard">{t("Go to dashboard")}</Link>
        </Button>
      </div>
    );
  }

  const combined = combinedTodayTotals(totals);
  const screensBranch = view.kind === "screens" ? branches[view.branchIndex] : undefined;
  const period: BossPeriod = view.kind === "screens" ? view.period : "daily";
  const isScreensFullscreen = isOwner && view.kind === "screens";

  return (
    <div
      className={
        isScreensFullscreen
          ? "mx-auto flex h-[100dvh] w-full max-w-5xl flex-col"
          : "mx-auto w-full max-w-5xl"
      }
    >
      {view.kind === "home" ? (
        <div>
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <div className="min-w-0 flex-1">
              <h2 className="font-display flex items-center gap-2 text-2xl font-bold tracking-tight">
                <Crown className="h-6 w-6 text-primary" /> {t("Boss dashboard")}
              </h2>
              <p className="text-sm text-muted-foreground">{formatDhakaDate(today)}</p>
            </div>
            {isOwner && (
              <>
                <Button variant="outline" size="icon" asChild aria-label={t("Nightly settings")}>
                  <Link to="/settings">
                    <Settings className="h-4 w-4" />
                  </Link>
                </Button>
                <Button
                  variant="outline"
                  size="icon"
                  onClick={() => void signOut()}
                  aria-label={t("Sign out")}
                >
                  <LogOut className="h-4 w-4" />
                </Button>
              </>
            )}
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
                    onOpen={() => openScreens(i, "daily")}
                    onMonthly={() => openScreens(i, "monthly")}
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
      ) : view.kind === "screens" ? (
        <div
          className="flex min-h-0 flex-1 flex-col"
          onTouchStart={onTouchStart}
          onTouchEnd={onTouchEnd}
          onKeyDown={onScreensKeyDown}
          tabIndex={0}
        >
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={goHome}>
              <ArrowLeft className="mr-1 h-4 w-4" /> {t("Back to all branches")}
            </Button>
            <div className="min-w-0 flex-1">
              <h2 className="font-display truncate text-xl font-bold tracking-tight">
                {screensBranch?.name ?? t("Boss dashboard")}
              </h2>
              <p className="text-xs text-muted-foreground">
                {period === "daily"
                  ? `${formatDhakaDate(today)} · ${t("Daily screens")}`
                  : period === "monthly"
                    ? `${monthLabel(month)} · ${t("Monthly deck")}`
                    : `${yearLabel(year)} · ${t("Yearly deck")}`}
              </p>
            </div>
            {isOwner && (
              <Button variant="outline" size="icon" asChild aria-label={t("Nightly settings")}>
                <Link to="/settings">
                  <Settings className="h-4 w-4" />
                </Link>
              </Button>
            )}
          </div>

          {/* Period tabs — the non-swipe way to change screen, for every
              role (the owner also swipes up/down; keyboard: ArrowUp/Down). */}
          <div className="mb-3 flex items-center justify-between gap-2">
            <div
              className="flex rounded-md border bg-card p-0.5"
              role="tablist"
              aria-label={t("Period")}
            >
              {BOSS_PERIODS.map((p) => (
                <button
                  key={p}
                  type="button"
                  role="tab"
                  aria-selected={period === p}
                  onClick={() => setPeriod(p)}
                  className={`rounded px-3 py-1.5 text-sm font-semibold ${
                    period === p ? "bg-primary text-primary-foreground" : "text-muted-foreground"
                  }`}
                >
                  {t(p === "daily" ? "Daily" : p === "monthly" ? "Monthly" : "Yearly")}
                </button>
              ))}
            </div>
            <div className="flex gap-1">
              <Button
                variant="outline"
                size="icon"
                onClick={() => stepPeriod(-1)}
                disabled={period === "daily"}
                aria-label={t("Previous screen")}
              >
                <ChevronUp className="h-4 w-4" />
              </Button>
              <Button
                variant="outline"
                size="icon"
                onClick={() => stepPeriod(1)}
                disabled={period === "yearly"}
                aria-label={t("Next screen")}
              >
                <ChevronDown className="h-4 w-4" />
              </Button>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            <Carousel
              key={`screens-${branchSession}`}
              opts={{ align: "start", startIndex: view.branchIndex }}
              setApi={setBranchApi}
            >
              <CarouselContent>
                {branches.map((b) => (
                  <CarouselItem key={b.id}>
                    {period === "daily" ? (
                      <DailyBranchScreens
                        branch={{ id: b.id, name: b.name, color: b.color }}
                        date={today}
                        isDealerHouse={b.is_dealer_house}
                      />
                    ) : period === "monthly" ? (
                      <MonthlyDeck
                        branch={b}
                        month={month}
                        onMonthChange={setMonth}
                        onBack={goHome}
                        embedded
                        slideSwipeEnabled={false}
                      />
                    ) : (
                      <YearlyDeck
                        branch={b}
                        year={year}
                        onYearChange={setYear}
                        onBack={goHome}
                        embedded
                        slideSwipeEnabled={false}
                      />
                    )}
                  </CarouselItem>
                ))}
              </CarouselContent>
            </Carousel>

            <div className="mt-4 flex items-center justify-center gap-2 pb-2">
              {branches.map((b, i) => (
                <button
                  key={b.id}
                  onClick={() => branchApi?.scrollTo(i)}
                  aria-label={`${b.name} (${i + 1} / ${branches.length})`}
                  className={`h-2.5 rounded-full transition-all ${
                    i === branchIndex ? "w-7 bg-primary" : "w-2.5 bg-muted-foreground/40"
                  }`}
                />
              ))}
              <span className="ml-2 text-xs font-semibold text-muted-foreground">
                {branches.length > 0 ? `${branchIndex + 1} / ${branches.length}` : ""} ·{" "}
                {t(period === "daily" ? "Daily" : period === "monthly" ? "Monthly" : "Yearly")}
              </span>
            </div>
          </div>
        </div>
      ) : (
        <div className="py-16 text-center">
          <Button variant="outline" onClick={goHome}>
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
