import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import { Store } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { canAccessManagerReport, managerReportBranch, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { BOSS_CARD_BORDER } from "@/components/boss/deck-shared";
import { bossToday, type BossBranchRef } from "@/lib/boss-daily";
import { useBossRealtime } from "@/lib/boss-realtime";
import { currentMonth, monthLabel, monthOptions } from "@/lib/boss-monthly";
import { ManagerDailyView, ManagerMonthlyView } from "@/components/boss/ManagerReport";

export const Route = createFileRoute("/_authenticated/my-shop-report")({
  head: () => ({ meta: [{ title: "My shop report — Dealer ERP" }] }),
  component: MyShopReport,
});

/**
 * Manager shop report — one brand-shop manager, one shop.
 *
 * Role-gated to EXACTLY branch_manager (MANAGER_REPORT_ROLES in
 * src/lib/erp.ts). The branch is the manager's own profiles.branch_id
 * (managerReportBranch) — there is no branch picker and no way to
 * switch to another branch. A manager with no branch assigned sees a
 * clear message, never another branch's data (fail closed).
 *
 * Daily + monthly only — no yearly tab, no dealer-house screens, and
 * the data layer never fetches purchase_price, COGS or profit for this
 * role (see fetchManagerDailyBranch / fetchManagerMonthlyBranchData),
 * so no profit figure can appear here. The owner dashboard is
 * untouched: owners and the other boss roles keep /boss exactly as is.
 *
 * Data is fetched with direct Supabase calls held in plain state —
 * never the persisted TanStack cache (audit H-1).
 */
function MyShopReport() {
  const { t } = useT();
  const { data: me, isLoading: meLoading } = useMe();
  const today = bossToday();
  const [branch, setBranch] = useState<BossBranchRef | null>(null);
  const [branchError, setBranchError] = useState<string | null>(null);
  const [branchLoading, setBranchLoading] = useState(true);
  const [period, setPeriod] = useState<"daily" | "monthly">("daily");
  const [month, setMonth] = useState(currentMonth());

  const allowed = !!me && canAccessManagerReport(me.roles);
  // managerReportBranch is the ONLY branch this page ever shows: the
  // manager's own, or null (fail closed — no data, no other branch).
  const branchId = me ? managerReportBranch(me) : null;

  // Full-CRUD Phase 7 (plan §5.2.4): this page reads Supabase directly
  // into state (no useQuery), so invalidateMoneyQueries() cannot reach
  // it. The token bumps on any money change anywhere; the daily and
  // monthly views re-fetch silently on it.
  const refreshToken = useBossRealtime(allowed);

  const loadBranch = useCallback(async () => {
    if (!branchId) return;
    setBranchLoading(true);
    setBranchError(null);
    try {
      const { data, error } = await supabase
        .from("branches")
        .select("id,name,brand,is_dealer_house")
        .eq("id", branchId)
        .maybeSingle();
      if (error) throw error;
      if (!data) throw new Error(t("No shop assigned"));
      setBranch({
        id: data.id as string,
        name: data.name as string,
        brand: (data.brand as string | null) ?? null,
      });
    } catch (e) {
      setBranchError(e instanceof Error ? e.message : String(e));
      setBranch(null);
    } finally {
      setBranchLoading(false);
    }
  }, [branchId, t]);

  useEffect(() => {
    if (!allowed || !branchId) return;
    void loadBranch();
  }, [allowed, branchId, loadBranch]);

  if (meLoading) {
    return (
      <div className="mx-auto w-full max-w-6xl px-4">
        <p className="py-16 text-center text-sm font-semibold text-muted-foreground">
          {t("Loading…")}
        </p>
      </div>
    );
  }

  if (!allowed) {
    return (
      <div
        className={`mx-auto mt-24 max-w-md rounded-xl border bg-card p-8 text-center shadow-sm ${BOSS_CARD_BORDER}`}
      >
        <Store className="mx-auto h-8 w-8 text-primary" />
        <h2 className="font-display mt-4 text-xl font-bold tracking-tight">
          {t("Not authorized")}
        </h2>
        <p className="mt-2 text-sm text-muted-foreground">
          {t("My shop report is only for shop managers.")}
        </p>
        <Button variant="outline" className="mt-6" asChild>
          <Link to="/dashboard">{t("Go to dashboard")}</Link>
        </Button>
      </div>
    );
  }

  // Fail closed: a manager with no branch assigned sees this message —
  // never an error dump, never another branch's figures.
  if (!branchId) {
    return (
      <div
        className={`mx-auto mt-24 max-w-md rounded-xl border bg-card p-8 text-center shadow-sm ${BOSS_CARD_BORDER}`}
      >
        <Store className="mx-auto h-8 w-8 text-primary" />
        <h2 className="font-display mt-4 text-xl font-bold tracking-tight">
          {t("My shop report")}
        </h2>
        <p className="mt-2 text-sm text-muted-foreground">{t("No shop assigned")}</p>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-4 sm:px-6">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="font-display flex items-center gap-2 text-2xl font-bold tracking-tight">
            <Store className="h-6 w-6 text-primary" /> {t("My shop report")}
          </h2>
        </div>
        {/* Period tabs — daily and monthly only. Managers never see a
            yearly tab (the owner keeps yearly on /boss). */}
        <div
          className={`flex rounded-md border bg-card p-0.5 ${BOSS_CARD_BORDER}`}
          role="tablist"
          aria-label={t("Period")}
        >
          {(["daily", "monthly"] as const).map((p) => (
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
              {t(p === "daily" ? "Daily" : "Monthly")}
            </button>
          ))}
        </div>
        {period === "monthly" && (
          <select
            value={month}
            onChange={(e) => setMonth(e.target.value)}
            aria-label={t("Monthly report")}
            className={`rounded-md border bg-card px-2 py-1.5 text-sm font-semibold ${BOSS_CARD_BORDER}`}
          >
            {monthOptions(24).map((m) => (
              <option key={m} value={m}>
                {monthLabel(m)}
              </option>
            ))}
          </select>
        )}
      </div>

      {branchLoading ? (
        <p className="py-16 text-center text-sm font-semibold text-muted-foreground">
          {t("Loading…")}
        </p>
      ) : branchError || !branch ? (
        <div className="rounded-xl border border-destructive/50 bg-card p-8 text-center shadow-sm">
          <p className="text-sm font-semibold">{branchError ?? t("No shop assigned")}</p>
          <Button variant="outline" size="sm" className="mt-4" onClick={() => void loadBranch()}>
            {t("Try again")}
          </Button>
        </div>
      ) : period === "daily" ? (
        <ManagerDailyView branch={branch} date={today} refreshToken={refreshToken} />
      ) : (
        <ManagerMonthlyView branch={branch} month={month} refreshToken={refreshToken} />
      )}
    </div>
  );
}
