import { createFileRoute, Link } from "@tanstack/react-router";
import { MoonStar } from "lucide-react";
import { useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import {
  ManagerNightlyReports,
  NightlyReportsAdminSection,
} from "@/components/NightlyReportsSection";
import { dhakaDate } from "@/lib/date";
import { isValidCalendarDate, isValidMonth } from "@/lib/nightly-reports";

export const Route = createFileRoute("/_authenticated/nightly-reports")({
  head: () => ({ meta: [{ title: "Nightly reports — Dealer ERP" }] }),
  validateSearch: (search: Record<string, unknown>) => {
    // C-M3: invalid / future deep-link dates fall back to today.
    const today = dhakaDate(new Date());
    const date = typeof search["date"] === "string" ? search["date"] : undefined;
    const month = typeof search["month"] === "string" ? search["month"] : undefined;
    return {
      date: date && isValidCalendarDate(date) && date <= today ? date : undefined,
      save: search["save"] === "1" ? true : undefined,
      tab: search["tab"] === "monthly" ? ("monthly" as const) : undefined,
      month: month && isValidMonth(month) && month <= today.slice(0, 7) ? month : undefined,
    };
  },
  component: NightlyReportsPage,
});

/**
 * Nightly 11pm reports. Super Admin sees the combined all-branches
 * files + every branch + manual run; branch managers and the
 * dealer-house admin see ONLY their own branch's PDF + 4 images
 * (RLS 0086 enforces the same). Push notifications deep-link here
 * with ?date=...&save=1.
 */
function NightlyReportsPage() {
  const { t } = useT();
  const { data: me, isLoading } = useMe();
  const { date, save, tab, month } = Route.useSearch();

  if (isLoading) {
    return (
      <p className="py-16 text-center text-sm font-semibold text-muted-foreground">
        {t("Loading…")}
      </p>
    );
  }

  const roles = me?.roles ?? [];
  // 0110: full audience (combined + FULL dealer section) vs safe
  // audience (dealer house / own branch files, no policy).
  const isAdminView = roles.some((r) => ["super_admin", "owner", "dealer_admin"].includes(r));
  const isManager = roles.includes("branch_manager") || roles.includes("dealer_manager");

  return (
    <div className="mx-auto w-full max-w-6xl space-y-4 px-1 py-2 sm:px-2">
      <div>
        <h2 className="font-display flex items-center gap-2 text-2xl font-bold tracking-tight">
          <MoonStar className="h-6 w-6 text-primary" /> {t("Nightly reports")}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t(
            "Every night at 11pm: sales, stock, expense and due reports as one PDF and four images.",
          )}
        </p>
      </div>
      {isAdminView ? (
        <NightlyReportsAdminSection initialDate={date} initialTab={tab} initialMonth={month} />
      ) : isManager ? (
        me?.branch_id || roles.includes("dealer_manager") ? (
          <ManagerNightlyReports
            initialDate={date}
            saveLanding={save}
            initialTab={tab}
            initialMonth={month}
          />
        ) : (
          <div className="mx-auto mt-16 max-w-md rounded-xl border bg-card p-8 text-center">
            <p className="text-sm text-muted-foreground">{t("No shop assigned")}</p>
          </div>
        )
      ) : (
        <div className="mx-auto mt-16 max-w-md rounded-xl border bg-card p-8 text-center">
          <h3 className="text-lg font-semibold">{t("Not authorized")}</h3>
          <p className="mt-2 text-sm text-muted-foreground">
            {t("Nightly reports are only for Super Admin and branch managers.")}
          </p>
          <Button variant="outline" className="mt-4" asChild>
            <Link to="/dashboard">{t("Go to dashboard")}</Link>
          </Button>
        </div>
      )}
    </div>
  );
}
