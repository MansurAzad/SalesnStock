import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { NeedsAttentionCard } from "@/components/NeedsAttentionCard";
import { supabase } from "@/integrations/supabase/client";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
import { canAccessMenu, menuKeyForPath, taka, useBranches, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Card } from "@/components/ui/card";
import { CollapsibleSection, RecordExportButtons } from "@/components/ListTools";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { fetchAllPages } from "@/lib/paginated-query";
import { netSalesBreakdown } from "@/lib/sales-breakdown";
import { cappedPartnerPending } from "@/lib/report-math";
import { dhakaDate, dhakaDayStartIso } from "@/lib/date";
import { buildWidgetTotals, postWidgetTotals } from "@/lib/widget-data";

export const Route = createFileRoute("/_authenticated/dashboard")({
  head: () => ({ meta: [{ title: "Dashboard — Dealer ERP" }] }),
  component: Dashboard,
});

// L-15: this used to sum every transaction ever (no date filter) under
// "All-time net movement" — but with no opening balance and every method
// mixed in, that number is not cash in hand. It is now this month's
// income-minus-expense, labelled as a movement, never as a balance.
export const NET_MOVEMENT_LABEL = "Net cash-book movement, this month (not a balance)";

function Dashboard() {
  const { t } = useT();
  const [branch, setBranch] = useState("");
  const { data: branches = [] } = useBranches();
  const { data: me } = useMe();
  const { data, error } = useQuery({
    queryKey: ["dashboard", branch],
    enabled: !!branch,
    queryFn: async () => {
      // "Today" and "this month" are Dhaka calendar days, not the device's
      // local days: a device in another timezone must bucket the same sales
      // as a Dhaka device (M-8). dhakaDayStartIso is timezone-independent.
      const todayStr = dhakaDate();
      const todayStart = new Date(dhakaDayStartIso(todayStr));
      const monthStart = new Date(dhakaDayStartIso(`${todayStr.slice(0, 7)}-01`));
      const scoped = branch !== "all";

      const salesBase = supabase
        .from("sales")
        .select("id,invoice_no,total,paid,sale_type,status,created_at,branch_id,customer_id")
        .neq("status", "returned")
        .gte("created_at", monthStart.toISOString())
        .order("created_at", { ascending: false });
      const stockBase = supabase
        .from("inventory_items")
        .select("id", { count: "exact", head: true })
        .eq("status", "in_stock");
      const instBase = supabase
        .from("installments")
        .select("amount,paid_amount,due_date")
        .eq("cancelled", false);
      const txBase = supabase
        .from("transactions")
        .select("kind,amount")
        // L-15: month-scoped, like the sales cards — fetching the whole
        // transaction history on every dashboard load for a number that
        // is not a balance was the other half of the problem.
        .gte("created_at", monthStart.toISOString());
      const finBase = supabase
        .from("finance_cases")
        .select("id,amount,status,sale_id,sales(total,paid,status)");
      const expBase = supabase.from("expenses").select("id,amount,status").eq("status", "pending");

      const salesQ = scoped ? salesBase.eq("branch_id", branch) : salesBase;
      const stockQ = scoped ? stockBase.eq("branch_id", branch) : stockBase;
      const instQ = scoped ? instBase.eq("branch_id", branch) : instBase;
      const txQ = scoped ? txBase.eq("branch_id", branch) : txBase;
      const finQ = scoped ? finBase.eq("branch_id", branch) : finBase;
      const expQ = scoped ? expBase.eq("branch_id", branch) : expBase;

      const [sales, stock, inst, tx, fin, exp, ageing, low] = await Promise.all([
        fetchAllPages(salesQ, 1000, { tiebreaker: "id" }),
        stockQ,
        fetchAllPages(instQ, 1000, { tiebreaker: "id" }),
        fetchAllPages(txQ, 1000, { tiebreaker: "id" }),
        fetchAllPages(finQ, 1000, { tiebreaker: "id" }),
        fetchAllPages(expQ, 1000, { tiebreaker: "id" }),
        supabase.rpc("kisti_ageing", { _branch: scoped ? branch : null }),
        supabase.rpc("low_stock_products", { _branch: scoped ? branch : null }),
      ]);

      // H-6: the headline total INCLUDES partner receivables (Σ total),
      // but the cash book only ever saw Σ paid — so both figures are
      // returned, and the cards label the total as such. The query
      // already excludes returned sales.
      const todayBreakdown = netSalesBreakdown(
        sales.filter((x) => new Date(x.created_at) >= todayStart),
        fin,
      );
      const monthBreakdown = netSalesBreakdown(sales, fin);

      // Overdue and not-yet-due are different problems, so they get different
      // numbers: one is money already late, the other is money still coming.
      const open = inst.filter((x) => Number(x.paid_amount) < Number(x.amount));
      const overdue = open.filter((x) => x.due_date < todayStr);
      const upcoming = open.filter((x) => x.due_date >= todayStr);
      const overdueTotal = overdue.reduce(
        (a, x) => a + (Number(x.amount) - Number(x.paid_amount)),
        0,
      );
      const upcomingTotal = upcoming.reduce(
        (a, x) => a + (Number(x.amount) - Number(x.paid_amount)),
        0,
      );

      const ledgerNet = tx.reduce(
        (a, x) => a + (x.kind === "income" ? 1 : -1) * Number(x.amount),
        0,
      );

      return {
        todaySales: todayBreakdown.total,
        todayPaid: todayBreakdown.paidAtSale,
        todaySettled: todayBreakdown.settled,
        todayReceivable: todayBreakdown.receivable,
        todayOtherDue: todayBreakdown.otherDue,
        monthSales: monthBreakdown.total,
        monthPaid: monthBreakdown.paidAtSale,
        monthSettled: monthBreakdown.settled,
        monthReceivable: monthBreakdown.receivable,
        monthOtherDue: monthBreakdown.otherDue,
        stock: stock.count ?? 0,
        overdue: overdueTotal,
        overdueCount: overdue.length,
        upcoming: upcomingTotal,
        ledgerNet,
        pendingFinance: fin.filter((x) => x.status === "pending").length,
        // Capped per sale at total - paid; returned sales owe 0.
        pendingFinanceAmount: cappedPartnerPending(
          fin.map((x) => ({
            sale_id: x.sale_id,
            amount: Number(x.amount),
            status: x.status,
            sales: x.sales
              ? {
                  total: Number(x.sales.total),
                  paid: Number(x.sales.paid),
                  status: x.sales.status,
                }
              : null,
          })),
        ).amount,
        pendingExpenses: exp.length,
        pendingExpenseAmount: exp.reduce((a, x) => a + Number(x.amount), 0),
        ageing: ageing.data ?? [],
        lowStock: low.data ?? [],
        recent: sales.slice(0, 8),
      };
    },
  });
  const bname = (id: string) => branches.find((b) => b.id === id)?.name ?? "";

  // Windows 11 widget: hand the totals already on screen to the
  // service worker (no-op where widgets are unsupported).
  useEffect(() => {
    if (!data || !branch) return;
    postWidgetTotals(
      buildWidgetTotals({
        scope: branch === "all" ? "সব শাখা" : bname(branch) || "আমার শাখা",
        todaySales: data.todaySales,
        partnerDue: data.pendingFinanceAmount,
        kistiOverdue: data.overdue,
      }),
    );
    // bname reads the branches list; branch+data are the real inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, branch]);

  const stats: {
    label: string;
    value: string;
    to: string;
    danger?: boolean;
    sub?: { label: string; value: string }[];
  }[] = [
    {
      label: "Today's sales (incl. partner receivables)",
      value: taka(data?.todaySales),
      to: "/sales",
      sub: [
        { label: "Collected at sale (down payments)", value: taka(data?.todayPaid) },
        ...((data?.todaySettled ?? 0) > 0
          ? [{ label: "Partner settled (whenever settled)", value: taka(data?.todaySettled) }]
          : []),
        { label: "Partner receivables", value: taka(data?.todayReceivable) },
        ...((data?.todayOtherDue ?? 0) > 0
          ? [{ label: "Customer due", value: taka(data?.todayOtherDue) }]
          : []),
      ],
    },
    {
      label: "Month sales (incl. partner receivables)",
      value: taka(data?.monthSales),
      to: "/sales",
      sub: [
        { label: "Collected at sale (down payments)", value: taka(data?.monthPaid) },
        ...((data?.monthSettled ?? 0) > 0
          ? [{ label: "Partner settled (whenever settled)", value: taka(data?.monthSettled) }]
          : []),
        { label: "Partner receivables", value: taka(data?.monthReceivable) },
        ...((data?.monthOtherDue ?? 0) > 0
          ? [{ label: "Customer due", value: taka(data?.monthOtherDue) }]
          : []),
      ],
    },
    { label: "In stock", value: String(data?.stock ?? 0) + " pcs", to: "/inventory" },
    {
      label: "Legacy overdue kisti",
      value: taka(data?.overdue),
      to: "/customers",
      danger: (data?.overdue ?? 0) > 0,
    },
    {
      label: NET_MOVEMENT_LABEL,
      value: taka(data?.ledgerNet),
      to: "/accounts",
    },
  ];

  const alerts: {
    key: string;
    label: string;
    detail: string;
    to: string;
    danger: boolean;
  }[] = [];
  if ((data?.overdueCount ?? 0) > 0) {
    alerts.push({
      key: "overdue",
      label: `${data?.overdueCount} ${t("legacy kisti overdue")}`,
      detail: taka(data?.overdue),
      to: "/customers",
      danger: true,
    });
  }
  if ((data?.lowStock?.length ?? 0) > 0) {
    alerts.push({
      key: "low",
      label: `${data?.lowStock?.length} ${t("models below reorder level")}`,
      detail: (data?.lowStock ?? [])
        .slice(0, 3)
        .map((p) => `${p.brand} ${p.model} (${p.in_stock}/${p.min_stock})`)
        .join(", "),
      to: "/inventory",
      danger: true,
    });
  }
  if ((data?.pendingFinance ?? 0) > 0) {
    alerts.push({
      key: "finance",
      label: `${data?.pendingFinance} ${t("finance cases pending")}`,
      detail: taka(data?.pendingFinanceAmount),
      to: "/finance",
      danger: false,
    });
  }
  if ((data?.pendingExpenses ?? 0) > 0) {
    alerts.push({
      key: "expense",
      label: `${data?.pendingExpenses} ${t("expenses awaiting approval")}`,
      detail: taka(data?.pendingExpenseAmount),
      to: "/expenses",
      danger: false,
    });
  }
  const canAccessPath = (path: string) => {
    const menu = menuKeyForPath(path);
    return menu === null || (!!me && canAccessMenu(menu, me));
  };
  const visibleStats = stats.filter((item) => canAccessPath(item.to));
  const visibleAlerts = alerts.filter((item) => canAccessPath(item.to));
  const canViewCustomers = !!me && canAccessMenu("customers", me);
  const canViewSales = !!me && canAccessMenu("sales", me);
  const canViewInventory = !!me && canAccessMenu("inventory", me);

  return (
    <div>
      <PageHeader title={t("Dashboard")}>
        <BranchPicker value={branch} onChange={setBranch} allowAll />
        <Button asChild>
          <Link
            to="/inventory"
            search={{
              q: undefined,
              // "all" (or nothing yet) means: let Inventory pick the user's
              // own branch, the way the product form does.
              branch: branch === "all" || branch === "" ? undefined : branch,
              status: undefined,
              tab: "products",
            }}
          >
            {t("Add product")}
          </Link>
        </Button>
      </PageHeader>
      {error && (
        <p className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          Could not load the dashboard: {error.message}
        </p>
      )}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        {visibleStats.map((s, i) => (
          <Link key={s.label} to={s.to} className="block">
            <Card
              className={`p-5 transition-colors hover:border-primary/60 ${i === 0 ? "border-accent bg-accent/15" : ""}`}
            >
              <div className="text-xs uppercase tracking-wide text-muted-foreground">
                {t(s.label)}
              </div>
              <div
                className={`mt-2 font-display text-2xl font-semibold tabular ${s.danger ? "text-destructive" : ""}`}
              >
                {s.value}
              </div>
              {s.sub && (
                <div className="mt-2 space-y-0.5">
                  {s.sub.map((line) => (
                    <div
                      key={line.label}
                      className="flex justify-between gap-2 text-xs text-muted-foreground"
                    >
                      <span>{t(line.label)}</span>
                      <span className="tabular">{line.value}</span>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </Link>
        ))}
      </div>

      {visibleAlerts.length > 0 && (
        <>
          <h2 className="mb-3 mt-8 text-lg font-semibold">{t("Needs attention")}</h2>
          <div className="mb-8 grid gap-3 md:grid-cols-2">
            {visibleAlerts.map((a) => (
              <NeedsAttentionCard key={a.key} alert={a} />
            ))}
          </div>
        </>
      )}

      {canViewCustomers && data && data.ageing.length > 0 && (
        <>
          <h2 className="mb-3 mt-8 text-lg font-semibold">{t("Legacy kisti ageing")}</h2>
          <Card className="mb-8 p-4">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {data.ageing.map((a) => (
                <Link key={a.bucket} to="/customers" className="block">
                  <div className="rounded-md border p-3 transition-colors hover:border-primary/60">
                    <div className="text-xs uppercase text-muted-foreground">
                      {a.bucket === "overdue"
                        ? t("Overdue")
                        : a.bucket === "next_30"
                          ? t("Next 30 days")
                          : a.bucket === "next_60"
                            ? t("31–60 days")
                            : t("Later")}
                    </div>
                    <div className="font-display text-lg font-semibold tabular">
                      {taka(a.total)}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {a.cnt} {t("kistis")}
                    </div>
                  </div>
                </Link>
              ))}
            </div>
          </Card>
        </>
      )}

      {canViewSales && (
        <div className="mt-8">
          <CollapsibleSection
            page="dashboard"
            section="recent-sales"
            title={t("Recent sales")}
            actions={
              <RecordExportButtons
                title="Recent sales"
                rows={(data?.recent ?? []).map((x) => ({
                  Invoice: x.invoice_no,
                  Branch: bname(x.branch_id),
                  Type: x.sale_type,
                  Total: Number(x.total),
                  Paid: Number(x.paid),
                }))}
              />
            }
          >
            <Card>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("Invoice")}</TableHead>
                    <TableHead>{t("Branch")}</TableHead>
                    <TableHead>{t("Type")}</TableHead>
                    <TableHead className="text-right">{t("Total")}</TableHead>
                    <TableHead className="text-right">{t("Paid")}</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data?.recent.map((s) => (
                    <TableRow key={s.id}>
                      <TableCell className="font-mono text-xs">{s.invoice_no}</TableCell>
                      <TableCell>{bname(s.branch_id)}</TableCell>
                      <TableCell className="capitalize">{s.sale_type}</TableCell>
                      <TableCell className="text-right tabular">{taka(s.total)}</TableCell>
                      <TableCell className="text-right tabular">{taka(s.paid)}</TableCell>
                      <TableCell className="text-right">
                        <Link
                          to="/receipt/$saleId"
                          params={{ saleId: s.id }}
                          className="text-sm text-primary hover:underline"
                        >
                          {t("Receipt")}
                        </Link>
                      </TableCell>
                    </TableRow>
                  ))}
                  {data && data.recent.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">
                        {t("No sales this month yet.")}
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </Card>
          </CollapsibleSection>
        </div>
      )}

      {canViewInventory && data && data.lowStock.length > 0 && (
        <div className="mt-8">
          <CollapsibleSection
            page="dashboard"
            section="low-stock"
            title={t("Low stock")}
            actions={
              <RecordExportButtons
                title="Low stock"
                rows={data.lowStock.map((x) => ({
                  Product: `${x.brand} ${x.model}${x.variant ? " " + x.variant : ""}`,
                  "In stock": x.in_stock,
                  "Reorder at": x.min_stock,
                  "Short by": x.shortage,
                }))}
              />
            }
          >
            <Card>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("Product")}</TableHead>
                    <TableHead className="text-right">{t("In stock")}</TableHead>
                    <TableHead className="text-right">{t("Reorder at")}</TableHead>
                    <TableHead className="text-right">{t("Short by")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.lowStock.map((p) => (
                    <TableRow key={p.product_id}>
                      <TableCell className="font-medium">
                        <Link
                          to="/inventory"
                          search={{
                            q: `${p.brand} ${p.model}${p.variant ? ` ${p.variant}` : ""}`,
                            branch,
                            status: "any",
                            tab: undefined,
                          }}
                          className="text-primary hover:underline"
                        >
                          {p.brand} {p.model}
                          {p.variant ? " " + p.variant : ""}
                        </Link>
                      </TableCell>
                      <TableCell className="text-right tabular">{p.in_stock}</TableCell>
                      <TableCell className="text-right tabular">{p.min_stock}</TableCell>
                      <TableCell className="text-right tabular">
                        <Badge variant="destructive">{p.shortage}</Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Card>
          </CollapsibleSection>
        </div>
      )}
    </div>
  );
}
