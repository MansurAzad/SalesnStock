import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Crown,
  FileSpreadsheet,
  LogOut,
  MessageSquare,
  Printer,
  RefreshCw,
  Settings,
} from "lucide-react";
import { del as idbDel } from "idb-keyval";
import { supabase } from "@/integrations/supabase/client";
import { SUPABASE_PROJECT_ID } from "@/integrations/supabase/config";
import { canAccessBoss, taka, useMe } from "@/lib/erp";
import { adaptGlobalBranch, setGlobalBranch, useGlobalBranch } from "@/lib/global-branch";
import { useT } from "@/lib/i18n";
import { openMessenger } from "@/lib/messenger";
import { Button } from "@/components/ui/button";
import { bossToday, fetchBossBranches, formatDhakaDate, type BossBranch } from "@/lib/boss-daily";
import { useBossRealtime } from "@/lib/boss-realtime";
import { BOSS_CARD_BORDER } from "@/components/boss/deck-shared";
import { buildExportSheets, fetchOwnerReports, type OwnerReports } from "@/lib/owner-reports";
import { downloadXlsx } from "@/lib/xlsx";
import { NightlyReportsAdminSection } from "@/components/NightlyReportsSection";
import { reportRangeError } from "@/lib/nightly-reports";
import { cleanupPushOnSignOut } from "@/lib/push";

export const Route = createFileRoute("/_authenticated/boss")({
  head: () => ({ meta: [{ title: "Owner reports — Dealer ERP" }] }),
  component: BossDashboard,
});

/**
 * Owner page — sequential register reports (2026-12-11 owner decision).
 *
 * The old slide/deck presentation is replaced by list/register reports
 * like the previous inventory software, in this order:
 *   1. Customer Due — customer dues and partner-company receivables in
 *      one report, as separate groups with subtotals.
 *   2. Stock Details — every detail EXCEPT IMEI numbers.
 *   3. Sales Register — every sale type in the selected period.
 *   4. Purchase Register — every purchase in the selected period.
 *
 * Branch is selectable one at a time (dealer house + each brand shop,
 * plus All branches). Date defaults to today (Dhaka) with a date-range
 * picker; sales/purchase registers follow the range, while due/stock
 * are current-state and labelled "as of today". PDF/print via the
 * browser print dialog (A4 stylesheet), Excel as a real .xlsx with one
 * sheet per report.
 *
 * Access is unchanged: exactly Super Admin, DealerHouse Admin,
 * Auditor, Accountant and Owner (canAccessBoss). The owner runs
 * fullscreen (layout renders no chrome on /boss for owner), so this
 * page carries messages, language, nightly settings and sign out.
 * Strictly read-only; direct Supabase reads in plain state, refreshed
 * live via useBossRealtime — never the persisted query cache.
 */

function BossDashboard() {
  const { t, lang, setLang } = useT();
  const { data: me, isLoading: meLoading } = useMe();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const today = bossToday();

  const [branches, setBranches] = useState<BossBranch[]>([]);
  const [branchId, setBranchId] = useState<string>("");
  const globalBranch = useGlobalBranch();
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [data, setData] = useState<OwnerReports | null>(null);
  // C-H5: the selection the loaded data actually belongs to. Export
  // is disabled while a load is in flight or the controls no longer
  // match it, so a print/Excel can never carry stale figures under a
  // new branch/date heading.
  const [loadedSelection, setLoadedSelection] = useState<{
    branchId: string;
    from: string;
    to: string;
  } | null>(null);
  const [fetching, setFetching] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const loadSeq = useRef(0);

  const allowed = !!me && canAccessBoss(me.roles);
  const isOwner = (me?.roles ?? []).includes("owner");
  // Nightly 11pm reports section: Super Admin only (combined files
  // are super_admin-only in migration 0086 — owner does not get it).
  const isSuperAdmin = (me?.roles ?? []).includes("super_admin");
  const refreshToken = useBossRealtime(allowed);

  useEffect(() => {
    if (!allowed) return;
    let cancelled = false;
    fetchBossBranches()
      .then((bs) => {
        if (cancelled) return;
        setBranches(bs);
        setBranchId((current) => current || bs[0]?.id || "all");
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "Could not load branches.");
      });
    return () => {
      cancelled = true;
    };
  }, [allowed]);

  // Global branch selection: follow the branch / All branches chosen
  // on the Dashboard or any other page.
  useEffect(() => {
    const adapted = adaptGlobalBranch(
      globalBranch,
      true,
      branches.map((b) => b.id),
    );
    if (adapted) setBranchId(adapted);
  }, [globalBranch, branches]);

  const rangeError = reportRangeError(from, to, today);
  const rangeValid = rangeError === null;

  const load = useCallback(
    async (silent = false) => {
      if (!branchId || branches.length === 0 || !rangeValid) return;
      const seq = ++loadSeq.current;
      if (!silent) setLoading(true);
      setFetching(true);
      setError(null);
      try {
        const reports = await fetchOwnerReports({ branchId, from, to }, branches);
        if (loadSeq.current === seq) {
          setData(reports);
          setLoadedSelection({ branchId, from, to });
        }
      } catch (e) {
        if (loadSeq.current === seq) {
          setError(e instanceof Error ? e.message : "Could not load the owner reports.");
        }
      } finally {
        if (loadSeq.current === seq) setFetching(false);
        if (!silent && loadSeq.current === seq) setLoading(false);
      }
    },
    [branchId, branches, from, to, rangeValid],
  );

  useEffect(() => {
    void load(refreshToken > 0);
  }, [load, refreshToken]);

  const branchLabel = useMemo(
    () =>
      branchId === "all"
        ? t("All branches")
        : (branches.find((b) => b.id === branchId)?.name ?? "—"),
    [branchId, branches, t],
  );

  const signOut = async () => {
    await cleanupPushOnSignOut();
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

  const selectionMatches =
    loadedSelection !== null &&
    loadedSelection.branchId === branchId &&
    loadedSelection.from === from &&
    loadedSelection.to === to;
  const exportDisabled = !data || loading || fetching || !selectionMatches || !rangeValid;

  const exportExcel = () => {
    if (!data || exportDisabled) return;
    const sheets = buildExportSheets(data, { branchLabel, from, to, today });
    const safeBranch = branchLabel.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
    downloadXlsx(sheets, `owner-reports_${safeBranch}_${from}_to_${to}.xlsx`);
  };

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
        <Crown className="mx-auto h-8 w-8 text-primary" />
        <h2 className="font-display mt-4 text-xl font-bold tracking-tight">
          {t("Not authorized")}
        </h2>
        <p className="mt-2 text-sm text-muted-foreground">
          {t(
            "Owner dashboard is only for Super Admin, Dealer House Admin, Auditor, Accountant and Owner.",
          )}
        </p>
        <Button variant="outline" className="mt-6" asChild>
          <Link to="/dashboard">{t("Go to dashboard")}</Link>
        </Button>
      </div>
    );
  }

  return (
    <div className="owner-reports mx-auto w-full max-w-6xl px-2 py-3 sm:px-6 sm:py-4">
      {isOwner && (
        <div className="mb-3 flex justify-end gap-2 print:hidden">
          <Button
            variant="outline"
            size="icon"
            onClick={() => openMessenger()}
            aria-label={t("Messages")}
            className="bg-card"
          >
            <MessageSquare className="h-4 w-4" />
          </Button>
          <div
            className={`flex rounded-md border bg-card p-0.5 ${BOSS_CARD_BORDER}`}
            role="group"
            aria-label={t("Language")}
          >
            {(["en", "bn"] as const).map((l) => (
              <button
                key={l}
                type="button"
                onClick={() => setLang(l)}
                aria-pressed={lang === l}
                aria-label={l === "en" ? "Switch to English" : "Switch to Bangla"}
                className={`rounded px-2.5 py-1 text-xs font-semibold ${
                  lang === l ? "bg-primary text-primary-foreground" : "text-muted-foreground"
                }`}
              >
                {l === "en" ? "English" : "বাংলা"}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="font-display flex items-center gap-2 text-2xl font-bold tracking-tight">
            <Crown className="h-6 w-6 text-primary print:hidden" /> {t("Owner reports")}
          </h2>
          <p className="text-sm break-words text-muted-foreground">
            {branchLabel} · {formatDhakaDate(from)}
            {to !== from ? ` — ${formatDhakaDate(to)}` : ""}
          </p>
        </div>
        {isOwner && (
          <>
            <Button
              variant="outline"
              size="icon"
              asChild
              aria-label={t("Nightly settings")}
              className="print:hidden"
            >
              <Link to="/settings">
                <Settings className="h-4 w-4" />
              </Link>
            </Button>
            <Button
              variant="outline"
              size="icon"
              onClick={() => void signOut()}
              aria-label={t("Sign out")}
              className="print:hidden"
            >
              <LogOut className="h-4 w-4" />
            </Button>
          </>
        )}
      </div>

      {/* Controls — branch, date range, export. Never printed. */}
      <div
        className={`mb-4 min-w-0 rounded-xl border bg-card p-3 shadow-sm print:hidden sm:mb-5 sm:p-4 ${BOSS_CARD_BORDER}`}
      >
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex w-full min-w-0 flex-col gap-1 text-xs font-semibold text-muted-foreground sm:w-auto sm:min-w-52 sm:flex-1">
            {t("Branch")}
            <select
              value={branchId}
              onChange={(e) => {
                setGlobalBranch(e.target.value);
                setBranchId(e.target.value);
              }}
              className="h-11 w-full min-w-0 rounded-md border bg-background px-3 text-base font-semibold text-foreground"
              aria-label={t("Branch")}
            >
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                  {b.is_dealer_house ? ` (${t("Dealer house")})` : ""}
                </option>
              ))}
              <option value="all">{t("All branches")}</option>
            </select>
          </label>
          <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs font-semibold text-muted-foreground sm:flex-none">
            {t("From date")}
            <input
              type="date"
              value={from}
              max={today}
              onChange={(e) => setFrom(e.target.value)}
              className="h-11 w-full min-w-0 rounded-md border bg-background px-2 text-base font-semibold text-foreground sm:px-3"
              aria-label={t("From date")}
            />
          </label>
          <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs font-semibold text-muted-foreground sm:flex-none">
            {t("To date")}
            <input
              type="date"
              value={to}
              min={from || undefined}
              max={today}
              onChange={(e) => setTo(e.target.value)}
              className="h-11 w-full min-w-0 rounded-md border bg-background px-2 text-base font-semibold text-foreground sm:px-3"
              aria-label={t("To date")}
            />
          </label>
          <Button
            variant="outline"
            className="h-11"
            onClick={() => {
              setFrom(today);
              setTo(today);
            }}
          >
            {t("Today")}
          </Button>
          <Button
            variant="outline"
            className="h-11"
            onClick={() => {
              setFrom(`${today.slice(0, 8)}01`);
              setTo(today);
            }}
          >
            {t("This month")}
          </Button>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            className="h-11 flex-1 sm:flex-none"
            onClick={() => window.print()}
            disabled={exportDisabled}
          >
            <Printer className="mr-2 h-4 w-4" /> {t("Print / PDF")}
          </Button>
          <Button
            variant="outline"
            className="h-11 flex-1 sm:flex-none"
            onClick={exportExcel}
            disabled={exportDisabled}
          >
            <FileSpreadsheet className="mr-2 h-4 w-4" /> {t("Excel download")}
          </Button>
          <Button
            variant="outline"
            className="h-11"
            onClick={() => void load()}
            aria-label={t("Refresh")}
          >
            <RefreshCw className="mr-2 h-4 w-4" /> {t("Refresh")}
          </Button>
        </div>
        {rangeError && (
          <p className="mt-2 text-sm font-semibold text-destructive">{t(rangeError)}</p>
        )}
      </div>

      {loading && !data ? (
        <p className="py-16 text-center text-sm font-semibold text-muted-foreground">
          {t("Loading…")}
        </p>
      ) : error && !data ? (
        <div className="rounded-xl border border-destructive/50 bg-card p-8 text-center shadow-sm">
          <p className="text-sm font-semibold">{error}</p>
          <Button variant="outline" size="sm" className="mt-4" onClick={() => void load()}>
            {t("Refresh")}
          </Button>
        </div>
      ) : data ? (
        <div className="min-w-0 space-y-4 sm:space-y-6">
          {error && (
            <p className="rounded-lg border border-destructive/50 bg-card px-4 py-2 text-sm font-semibold print:hidden">
              {error}
            </p>
          )}

          {/* Summary strip — the day's headline numbers, big and plain. */}
          <div className="owner-summary grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-4">
            <SummaryCard
              label={t("Sales total")}
              value={taka(data.salesTotals.total)}
              sub={`${data.salesTotals.count} ${t("invoices")} · ${data.salesTotals.qty} ${t("phones")}`}
            />
            <SummaryCard
              label={t("Purchases total")}
              value={taka(data.purchaseTotals.total)}
              sub={`${data.purchaseTotals.count} ${t("purchases")} · ${data.purchaseTotals.qty} ${t("phones")}`}
            />
            <SummaryCard
              label={t("Customer due")}
              value={taka(data.customerDueTotal)}
              sub={`${t("Partner receivable")} ${taka(data.partnerTotal)}${data.customerCreditDueTotal > 0 ? ` · বাকি ${taka(data.customerCreditDueTotal)}` : ""}`}
            />
            <SummaryCard
              label={t("Stock value (cost)")}
              value={taka(data.stockTotals.costValue)}
              sub={`${data.stockTotals.qty} ${t("phones in stock")}`}
            />
          </div>

          {/* 1. Customer due + partner receivable groups */}
          <ReportSection
            title={t("Customer due")}
            note={`${t("Current position as of")} ${formatDhakaDate(today)}`}
            totals={`${t("Customer due")} ${taka(data.customerDueTotal)} · ${t("Partner receivable")} ${taka(data.partnerTotal)}`}
          >
            <h3 className="mb-2 text-[15px] font-bold break-words sm:text-base">
              {t("Customer dues")} — {taka(data.customerDueTotal)}
              {data.customerOverdueTotal > 0
                ? ` (${t("Overdue")} ${taka(data.customerOverdueTotal)})`
                : ""}
            </h3>
            {data.customerDuesTruncated && (
              <p className="mb-2 rounded-lg border border-amber-500/50 px-3 py-2 text-sm font-semibold">
                {t("Warning: customer due list was truncated — the total may be incomplete.")}
              </p>
            )}
            <RegisterTable
              columns={[
                t("Customer"),
                t("Phone"),
                ...(branchId === "all" ? [t("Branch")] : []),
                t("Oldest due date"),
                t("Due installments"),
                t("Overdue"),
                t("Due amount"),
              ]}
              emptyText={t("No customer dues")}
              rows={data.customerDues.map((r) => [
                r.name,
                r.phone || "—",
                ...(branchId === "all" ? [r.branch] : []),
                r.oldestDueDate || "—",
                String(r.dueCount),
                r.overdue > 0 ? taka(r.overdue) : "—",
                r.creditDue > 0 ? `${taka(r.due)} (বাকি ${taka(r.creditDue)})` : taka(r.due),
              ])}
            />
            {data.partnerGroups.map((g) => (
              <div key={g.partnerId} className="mt-5">
                <h3 className="mb-2 text-[15px] font-bold break-words sm:text-base">
                  {t("Partner receivable")}: {g.partner} — {taka(g.subtotal)}
                </h3>
                <RegisterTable
                  columns={[
                    t("Date"),
                    t("Customer"),
                    t("Phone"),
                    ...(branchId === "all" ? [t("Branch")] : []),
                    t("Invoice"),
                    t("Status"),
                    t("Receivable amount"),
                  ]}
                  emptyText={t("No partner receivables")}
                  rows={g.rows.map((r) => [
                    r.date,
                    r.customer,
                    r.phone || "—",
                    ...(branchId === "all" ? [r.branch] : []),
                    r.invoice || "—",
                    t(r.status === "pending" ? "Pending" : r.status),
                    taka(r.amount),
                  ])}
                />
              </div>
            ))}
            {data.partnerGroups.length === 0 && (
              <p className="mt-4 text-sm text-muted-foreground">{t("No partner receivables")}</p>
            )}
          </ReportSection>

          {/* 2. Stock details — no IMEI anywhere */}
          <ReportSection
            title={t("Stock details")}
            note={`${t("Current position as of")} ${formatDhakaDate(today)} · ${t("IMEI numbers are not shown")}`}
            totals={`${data.stockTotals.qty} ${t("phones")} · ${t("Cost value")} ${taka(data.stockTotals.costValue)} · ${t("Selling value")} ${taka(data.stockTotals.retailValue)}`}
          >
            <RegisterTable
              columns={[
                t("Brand"),
                t("Model"),
                t("Variant"),
                t("Qty"),
                t("Unit cost"),
                t("Cost value"),
                t("Unit price"),
                t("Selling value"),
                t("Damaged"),
                t("In transit"),
              ]}
              emptyText={t("No stock")}
              rows={data.stock.map((r) => [
                r.brand,
                r.model,
                r.variant || "—",
                String(r.qty),
                taka(r.unitCost),
                taka(r.costValue),
                taka(r.unitPrice),
                taka(r.retailValue),
                r.damagedQty > 0 ? String(r.damagedQty) : "—",
                r.inTransitQty > 0 ? String(r.inTransitQty) : "—",
              ])}
            />
          </ReportSection>

          {/* 3. Sales register — all sale types */}
          <ReportSection
            title={t("Sales register")}
            note={`${formatDhakaDate(from)}${to !== from ? ` — ${formatDhakaDate(to)}` : ""} · ${t("All sale types")}`}
            totals={`${data.salesTotals.count} ${t("invoices")} · ${t("Subtotal")} ${taka(data.salesTotals.subtotal)} · ${t("Discount")} ${taka(data.salesTotals.discount)} · ${t("Total")} ${taka(data.salesTotals.total)} · ${t("Paid")} ${taka(data.salesTotals.paid)} · ${t("Customer due")} ${taka(data.salesTotals.customerDue)} · ${t("Partner receivable")} ${taka(data.salesTotals.partnerDue)}${data.salesTotals.retailerDue > 0 ? ` · ${t("Retailer due")} ${taka(data.salesTotals.retailerDue)}` : ""}${data.salesTotals.returned > 0 ? ` · ${data.salesTotals.returned} ${t("returned")}` : ""}`}
          >
            <RegisterTable
              columns={[
                t("Date"),
                t("Invoice"),
                ...(branchId === "all" ? [t("Branch")] : []),
                t("Customer"),
                t("Products"),
                t("Qty"),
                t("Type"),
                t("Method"),
                t("Total"),
                t("Paid"),
                t("Due"),
              ]}
              emptyText={t("No sales in this period")}
              rows={data.sales.map((r) => [
                `${r.date} ${r.time}`,
                r.status === "returned" ? `${r.invoice} (${t("Returned")})` : r.invoice,
                ...(branchId === "all" ? [r.branch] : []),
                r.phone ? `${r.customer} · ${r.phone}` : r.customer,
                r.products,
                String(r.qty),
                t(r.typeLabel),
                r.method,
                taka(r.total),
                taka(r.paid),
                r.due > 0 ? taka(r.due) : "—",
              ])}
            />
          </ReportSection>

          {/* 4. Purchase register */}
          <ReportSection
            title={t("Purchase register")}
            note={`${formatDhakaDate(from)}${to !== from ? ` — ${formatDhakaDate(to)}` : ""}`}
            totals={`${data.purchaseTotals.count} ${t("purchases")} · ${t("Total")} ${taka(data.purchaseTotals.total)} · ${t("Paid")} ${taka(data.purchaseTotals.paid)} · ${t("Due")} ${taka(data.purchaseTotals.due)}`}
          >
            <RegisterTable
              columns={[
                t("Date"),
                ...(branchId === "all" ? [t("Branch")] : []),
                t("Supplier"),
                t("Supplier invoice"),
                t("Products"),
                t("Qty"),
                t("Total"),
                t("Paid"),
                t("Due"),
              ]}
              emptyText={t("No purchases in this period")}
              rows={data.purchases.map((r) => [
                r.date,
                ...(branchId === "all" ? [r.branch] : []),
                r.phone ? `${r.supplier} · ${r.phone}` : r.supplier,
                r.invoice || "—",
                r.products,
                r.returnedQty > 0 ? `${r.qty} (−${r.returnedQty} ${t("returned")})` : String(r.qty),
                taka(r.total - r.returned),
                taka(r.paid),
                r.due > 0 ? taka(r.due) : "—",
              ])}
            />
          </ReportSection>
        </div>
      ) : null}

      {isSuperAdmin && (
        <section className="mt-8 space-y-3 print:hidden">
          <h3 className="font-display text-xl font-bold tracking-tight">{t("Nightly reports")}</h3>
          <NightlyReportsAdminSection />
        </section>
      )}
    </div>
  );
}

function SummaryCard({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className={`min-w-0 rounded-xl border bg-card p-3 shadow-sm sm:p-4 ${BOSS_CARD_BORDER}`}>
      <div className="text-[11px] font-bold tracking-wide break-words text-muted-foreground uppercase sm:text-xs">
        {label}
      </div>
      {/* Fluid size: a crore-scale amount (৳20,92,676.02 and beyond)
          must shrink to fit its half-width phone card instead of
          pushing the card — and the whole page — sideways. */}
      <div className="owner-summary-value font-display mt-1 text-[clamp(0.95rem,4.6vw,1.5rem)] leading-tight font-bold tracking-tight break-words tabular sm:text-3xl">
        {value}
      </div>
      <div className="mt-1 text-[11px] font-semibold break-words text-muted-foreground sm:text-xs">
        {sub}
      </div>
    </div>
  );
}

function ReportSection({
  title,
  note,
  totals,
  children,
}: {
  title: string;
  note: string;
  totals: string;
  children: ReactNode;
}) {
  return (
    <section
      className={`min-w-0 rounded-xl border bg-card p-2.5 shadow-sm sm:p-5 ${BOSS_CARD_BORDER}`}
    >
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2 border-b pb-3">
        <div className="min-w-0">
          <h2 className="font-display text-lg font-bold tracking-tight break-words sm:text-xl">
            {title}
          </h2>
          <p className="text-xs font-semibold break-words text-muted-foreground">{note}</p>
        </div>
        <p className="min-w-0 text-[13px] font-bold break-words tabular sm:text-sm">{totals}</p>
      </div>
      {children}
    </section>
  );
}

/**
 * Register table: a real table on desktop/print, labelled cards on
 * phones (the app-wide .card-table pattern in styles.css), so the
 * owner can read every figure at ~360px without sideways scrolling.
 */
function RegisterTable({
  columns,
  rows,
  emptyText,
}: {
  columns: string[];
  rows: string[][];
  emptyText: string;
}) {
  if (rows.length === 0) {
    return <p className="py-4 text-sm text-muted-foreground">{emptyText}</p>;
  }
  return (
    <div className="max-w-full overflow-x-auto">
      <table className="card-table w-full border-collapse text-sm">
        <thead>
          <tr>
            {columns.map((c) => (
              <th
                key={c}
                className="border-b-2 px-2 py-2 text-left text-xs font-bold tracking-wide whitespace-nowrap text-muted-foreground uppercase"
              >
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="border-b last:border-b-0">
              {row.map((cell, j) => (
                <td
                  key={j}
                  data-label={columns[j]}
                  className={`px-2 py-2 align-top tabular ${j === row.length - 1 ? "font-bold" : ""}`}
                >
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
