import { PurchaseDetailButton, SaleDetailButton } from "@/components/SalePurchaseDetail";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeftRight, Printer, RefreshCw, Wrench } from "lucide-react";
import { PageHeader } from "@/components/BranchPicker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  assembleImeiDetail,
  canOperateImeiBranch,
  canViewImeiBranch,
  fetchImeiDetail,
  fetchStaffNames,
  IMEI_STATUS_LABELS,
  warrantyDaysLeft,
  type ImeiDetail,
} from "@/lib/imei-detail";
import { dhakaDate } from "@/lib/date";
import { productLabel, taka, useBranches, useMe } from "@/lib/erp";
import { canSeeCost } from "@/lib/cost";
import { useT } from "@/lib/i18n";

export const Route = createFileRoute("/_authenticated/imei/$imei")({
  head: () => ({ meta: [{ title: "IMEI detail — Dealer ERP" }] }),
  component: ImeiDetailPage,
});

type LoadState =
  | { status: "loading" }
  | { status: "ready"; detail: ImeiDetail; checkedAt: Date }
  | { status: "not-found"; checkedAt: Date }
  | { status: "error"; message: string };

const dt = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString("en-BD", { timeZone: "Asia/Dhaka" }) : "—";

const d = (day: string | null | undefined) =>
  day ? new Date(`${day}T00:00:00Z`).toLocaleDateString("en-BD", { timeZone: "Asia/Dhaka" }) : "—";

/** Same CODE128 barcode rendering as the Labels page. */
function Bar({ value, height }: { value: string; height: number }) {
  const ref = useRef<SVGSVGElement>(null);
  useEffect(() => {
    if (!value) return;
    import("jsbarcode").then(({ default: JsBarcode }) => {
      if (ref.current)
        JsBarcode(ref.current, value, {
          format: "CODE128",
          width: 1.4,
          height,
          fontSize: 11,
          margin: 0,
          displayValue: true,
        });
    });
  }, [value, height]);
  return <svg ref={ref} className="h-auto max-w-full" />;
}

function ImeiDetailPage() {
  const { imei } = Route.useParams();
  const { t } = useT();
  const { data: me, isLoading: meLoading } = useMe();
  const { data: branches = [], isLoading: branchesLoading } = useBranches();
  const [state, setState] = useState<LoadState>({ status: "loading" });

  // H-1 mitigation: this page never uses the persisted react-query cache.
  // The IMEI is fetched with a direct Supabase call into plain useState, so
  // a deleted IMEI can never render as a stale cached row — it shows
  // "not found". Refresh re-runs the same live fetch.
  const load = useCallback(async () => {
    setState({ status: "loading" });
    try {
      const raw = await fetchImeiDetail(imei, { seeCost: canSeeCost(me?.roles) });
      const checkedAt = new Date();
      if (!raw || !canViewImeiBranch(me, raw.item.branch_id, branches)) {
        // Same state for "does not exist", "was deleted" and "another
        // branch's item": a branch manager must never learn the difference.
        setState({ status: "not-found", checkedAt });
        return;
      }
      const actorIds = [
        ...raw.sales.map((s) => s.sales?.created_by),
        ...raw.transfers.flatMap((x) => [
          x.stock_transfers?.created_by,
          x.stock_transfers?.received_by,
        ]),
        ...raw.serviceCases.map((c) => c.created_by),
        ...raw.serviceEvents.map((e) => e.created_by),
      ];
      const staff = await fetchStaffNames(actorIds.filter((id): id is string => !!id));
      const detail = assembleImeiDetail(raw, {
        staffName: (id) => (id ? (staff[id] ?? "") : ""),
        branchName: (id) => branches.find((b) => b.id === id)?.name ?? "",
        today: dhakaDate(),
      });
      setState({ status: "ready", detail, checkedAt });
    } catch (e) {
      setState({
        status: "error",
        message: e instanceof Error ? e.message : "Could not load this IMEI",
      });
    }
  }, [imei, me, branches]);

  useEffect(() => {
    if (meLoading || branchesLoading) return;
    let cancelled = false;
    void load().catch(() => {
      if (!cancelled) setState({ status: "error", message: "Could not load this IMEI" });
    });
    return () => {
      cancelled = true;
    };
  }, [load, meLoading, branchesLoading]);

  const bname = (id: string) => branches.find((b) => b.id === id)?.name ?? "";

  return (
    <div>
      <style>{`@media print { @page { size: 70mm 40mm; margin: 2mm; } }`}</style>

      <div className="print:hidden">
        <PageHeader title={t("IMEI detail")}>
          <Link
            to="/inventory"
            search={{
              q: undefined,
              branch: undefined,
              status: undefined,
              tab: undefined,
              brand: undefined,
              minPrice: undefined,
              maxPrice: undefined,
              minCost: undefined,
              maxCost: undefined,
              low: undefined,
            }}
            className="text-sm text-primary hover:underline"
          >
            ← {t("Inventory")}
          </Link>
        </PageHeader>

        {state.status === "loading" && (
          <p className="p-6 text-sm text-muted-foreground">
            {t("Loading live data from the server…")}
          </p>
        )}

        {state.status === "error" && (
          <div>
            <p className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
              {t("Could not load this IMEI")}: {state.message}
            </p>
            <Button variant="outline" onClick={() => void load()}>
              {t("Retry")}
            </Button>
          </div>
        )}

        {state.status === "not-found" && (
          <Card className="p-8 text-center">
            <div className="font-mono text-lg font-semibold break-all">{imei}</div>
            <h2 className="mt-2 text-xl font-semibold">{t("IMEI not found")}</h2>
            <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">
              {t(
                "No device with this IMEI exists in a branch you can access, or it was deleted. This check was made live from the server just now — it is not a cached result.",
              )}
            </p>
            <p className="mt-2 text-xs text-muted-foreground">
              {t("Checked at")} {dt(state.checkedAt.toISOString())}
            </p>
            <div className="mt-4 flex justify-center gap-2">
              <Button variant="outline" onClick={() => void load()}>
                {t("Check again")}
              </Button>
              <Button asChild>
                <Link
                  to="/inventory"
                  search={{
                    q: undefined,
                    branch: undefined,
                    status: undefined,
                    tab: undefined,
                    brand: undefined,
                    minPrice: undefined,
                    maxPrice: undefined,
                    minCost: undefined,
                    maxCost: undefined,
                    low: undefined,
                  }}
                >
                  {t("Back to inventory")}
                </Link>
              </Button>
            </div>
          </Card>
        )}

        {state.status === "ready" && (
          <ImeiDetailBody
            detail={state.detail}
            checkedAt={state.checkedAt}
            bname={bname}
            seeCost={canSeeCost(me?.roles)}
            canOperate={canOperateImeiBranch(me, state.detail.item.branch_id)}
            onRefresh={() => void load()}
          />
        )}
      </div>

      {state.status === "ready" && <LabelCard detail={state.detail} />}
    </div>
  );
}

function ImeiDetailBody({
  detail,
  checkedAt,
  bname,
  seeCost,
  canOperate,
  onRefresh,
}: {
  detail: ImeiDetail;
  checkedAt: Date;
  bname: (id: string) => string;
  /** can_see_cost (0091): cost rows render only when true. */
  seeCost: boolean;
  canOperate: boolean;
  onRefresh: () => void;
}) {
  const { t } = useT();
  const { item, purchase, sales, transfers, warranty, serviceCases, timeline } = detail;
  const today = dhakaDate();
  const daysLeft = warranty ? warrantyDaysLeft(warranty.warranty_end, today) : null;
  const warrantyLabel =
    !warranty || warranty.warranty_months === 0
      ? t("No warranty configured")
      : daysLeft === null
        ? t("No end date")
        : daysLeft < 0
          ? t("Expired")
          : daysLeft === 0
            ? t("Expires today")
            : t("Active");

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <span>
          {t("Checked live from the server at")} {dt(checkedAt.toISOString())}
        </span>
        <Button variant="outline" size="sm" onClick={onRefresh}>
          <RefreshCw className="mr-1 h-3.5 w-3.5" /> {t("Refresh")}
        </Button>
      </div>

      <Card className="mb-4 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="text-xs uppercase text-muted-foreground">{t("Product")}</div>
            <div className="text-xl font-semibold">{productLabel(item.products)}</div>
            <div className="mt-1 font-mono text-sm break-all">{item.imei}</div>
            {item.imei2 && (
              <div className="font-mono text-sm text-muted-foreground break-all">
                IMEI 2: {item.imei2}
              </div>
            )}
          </div>
          <Badge variant={item.status === "sold" ? "default" : "outline"}>
            {t(IMEI_STATUS_LABELS[item.status] ?? item.status)}
          </Badge>
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <div className="text-xs uppercase text-muted-foreground">{t("Branch")}</div>
            <div className="font-medium">{bname(item.branch_id)}</div>
          </div>
          {seeCost && (
            <div>
              <div className="text-xs uppercase text-muted-foreground">{t("Cost")}</div>
              <div className="font-medium tabular">{taka(item.purchase_price)}</div>
            </div>
          )}
          <div>
            <div className="text-xs uppercase text-muted-foreground">{t("Sale price")}</div>
            <div className="font-medium tabular">{taka(item.products?.sale_price ?? 0)}</div>
          </div>
          <div>
            <div className="text-xs uppercase text-muted-foreground">{t("Supplier")}</div>
            <div className="font-medium">
              {purchase?.purchases?.suppliers?.name ?? item.supplier ?? "—"}
            </div>
          </div>
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => window.print()}>
            <Printer className="mr-1 h-4 w-4" /> {t("Print barcode label")}
          </Button>
          {canOperate && item.status === "sold" && (
            <Button asChild variant="outline">
              <Link to="/service" search={{ imei: item.imei }}>
                <Wrench className="mr-1 h-4 w-4" /> {t("Open service case")}
              </Link>
            </Button>
          )}
          {canOperate && item.status === "in_stock" && (
            <Button asChild variant="outline">
              <Link to="/transfers" search={{ imei: item.imei }}>
                <ArrowLeftRight className="mr-1 h-4 w-4" /> {t("Start transfer")}
              </Link>
            </Button>
          )}
        </div>
        {!canOperate && (
          <p className="mt-3 text-xs text-muted-foreground">
            {t("Service and transfer actions are available to staff of this branch.")}
          </p>
        )}
      </Card>

      <Card className="mb-4 p-5">
        <div className="mb-3 font-semibold">{t("Purchase")}</div>
        {purchase?.purchases ? (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <div className="text-xs uppercase text-muted-foreground">{t("Supplier")}</div>
              <div className="font-medium">{purchase.purchases.suppliers?.name ?? "—"}</div>
            </div>
            <div>
              <div className="text-xs uppercase text-muted-foreground">{t("Supplier invoice")}</div>
              <div className="font-medium">{purchase.purchases.supplier_invoice ?? "—"}</div>
            </div>
            <div>
              <div className="text-xs uppercase text-muted-foreground">{t("Date")}</div>
              <div className="font-medium">{dt(purchase.purchases.created_at)}</div>
            </div>
            {seeCost && (
              <div>
                <div className="text-xs uppercase text-muted-foreground">{t("Cost")}</div>
                <div className="font-medium tabular">{taka(purchase.cost)}</div>
              </div>
            )}
            {purchase.purchases.id && <PurchaseDetailButton purchaseId={purchase.purchases.id} />}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {t("No purchase record — this item was added without a purchase.")}
          </p>
        )}
      </Card>

      <Card className="mb-4">
        <div className="border-b p-4 font-semibold">{t("Sales")}</div>
        {sales.length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("Date")}</TableHead>
                <TableHead>{t("Invoice")}</TableHead>
                <TableHead>{t("Customer")}</TableHead>
                <TableHead className="text-right">{t("Price")}</TableHead>
                <TableHead>{t("Payment")}</TableHead>
                <TableHead>{t("Status")}</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {sales.map((s) => {
                const sale = s.sales;
                if (!sale) return null;
                return (
                  <TableRow key={s.id}>
                    <TableCell>{dt(sale.created_at)}</TableCell>
                    <TableCell className="font-mono text-xs">{sale.invoice_no}</TableCell>
                    <TableCell>{sale.customers?.name ?? t("Walk-in")}</TableCell>
                    <TableCell className="text-right tabular">{taka(s.price)}</TableCell>
                    <TableCell className="capitalize">
                      {sale.sale_type === "installment"
                        ? t("Installment")
                        : sale.payment_method.replaceAll("_", " ")}
                    </TableCell>
                    <TableCell>
                      <Badge variant={sale.status === "returned" ? "destructive" : "outline"}>
                        {sale.status === "returned" ? t("Returned") : t("Completed")}
                      </Badge>
                      {sale.status === "returned" && sale.return_reason && (
                        <div className="mt-1 text-xs text-muted-foreground">
                          {sale.return_reason}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <Link
                        to="/receipt/$saleId"
                        params={{ saleId: sale.id }}
                        className="text-sm text-primary hover:underline"
                      >
                        {t("Receipt")}
                      </Link>
                      <SaleDetailButton saleId={sale.id} />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        ) : (
          <p className="p-4 text-sm text-muted-foreground">{t("Not sold yet.")}</p>
        )}
      </Card>

      <Card className="mb-4">
        <div className="border-b p-4 font-semibold">{t("Transfers")}</div>
        {transfers.filter((x) => x.stock_transfers).length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("Transfer")}</TableHead>
                <TableHead>{t("From")}</TableHead>
                <TableHead>{t("To")}</TableHead>
                <TableHead>{t("Status")}</TableHead>
                <TableHead>{t("Sent")}</TableHead>
                <TableHead>{t("Received")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {transfers.map((x) => {
                const tr = x.stock_transfers;
                if (!tr) return null;
                return (
                  <TableRow key={x.id}>
                    <TableCell className="font-mono text-xs">{tr.transfer_no}</TableCell>
                    <TableCell>{bname(tr.from_branch_id)}</TableCell>
                    <TableCell>{bname(tr.to_branch_id)}</TableCell>
                    <TableCell className="capitalize">{tr.status.replaceAll("_", " ")}</TableCell>
                    <TableCell>{dt(tr.created_at)}</TableCell>
                    <TableCell>{dt(tr.received_at)}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        ) : (
          <p className="p-4 text-sm text-muted-foreground">{t("Never transferred.")}</p>
        )}
      </Card>

      <Card className="mb-4 p-5">
        <div className="mb-3 font-semibold">{t("Warranty")}</div>
        {warranty ? (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <div className="text-xs uppercase text-muted-foreground">{t("Duration")}</div>
              <div className="font-medium">
                {warranty.warranty_months} {t("months")}
              </div>
            </div>
            <div>
              <div className="text-xs uppercase text-muted-foreground">{t("Start")}</div>
              <div className="font-medium">{d(warranty.warranty_start)}</div>
            </div>
            <div>
              <div className="text-xs uppercase text-muted-foreground">{t("End")}</div>
              <div className="font-medium">{d(warranty.warranty_end)}</div>
            </div>
            <div>
              <div className="text-xs uppercase text-muted-foreground">{t("Status")}</div>
              <div className="font-medium">
                {warrantyLabel}
                {daysLeft !== null && daysLeft >= 0 && (
                  <span className="text-muted-foreground">
                    {" "}
                    · {daysLeft} {t("days left")}
                  </span>
                )}
              </div>
            </div>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {item.status === "sold"
              ? t("No warranty was recorded for this sale.")
              : t("Warranty is recorded when the device is sold.")}
          </p>
        )}
      </Card>

      <Card className="mb-4">
        <div className="border-b p-4 font-semibold">{t("Service cases")}</div>
        {serviceCases.length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("Opened")}</TableHead>
                <TableHead>{t("Type")}</TableHead>
                <TableHead>{t("Issue")}</TableHead>
                <TableHead>{t("Status")}</TableHead>
                <TableHead>{t("Claim")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {serviceCases.map((c) => (
                <TableRow key={c.id}>
                  <TableCell>{dt(c.created_at)}</TableCell>
                  <TableCell className="capitalize">
                    {c.case_type === "warranty_claim" ? t("Warranty claim") : t("Device repair")}
                  </TableCell>
                  <TableCell className="max-w-64 truncate" title={c.issue}>
                    {c.issue}
                  </TableCell>
                  <TableCell className="capitalize">{c.status.replaceAll("_", " ")}</TableCell>
                  <TableCell className="capitalize">
                    {c.claim_decision.replaceAll("_", " ")}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <p className="p-4 text-sm text-muted-foreground">{t("No service cases.")}</p>
        )}
      </Card>

      <Card className="mb-4">
        <div className="border-b p-4 font-semibold">{t("Timeline")}</div>
        {timeline.length ? (
          <ol className="space-y-3 p-4">
            {timeline.map((e) => (
              <li key={e.id} className="flex flex-col gap-1 text-sm sm:flex-row sm:gap-3">
                <span className="text-xs text-muted-foreground tabular sm:w-36 sm:shrink-0 sm:text-sm">
                  {dt(e.at)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="font-medium">{e.title}</span>
                  {e.detail && <span className="block text-muted-foreground">{e.detail}</span>}
                  {e.actor && (
                    <span className="block text-xs text-muted-foreground">
                      {t("by")} {e.actor}
                    </span>
                  )}
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="p-4 text-sm text-muted-foreground">{t("No history yet.")}</p>
        )}
      </Card>
    </div>
  );
}

/**
 * Barcode label for this device (same CODE128 approach as the Labels page).
 * Rendered outside the print:hidden content above, so window.print() prints
 * only this label.
 */
function LabelCard({ detail }: { detail: ImeiDetail }) {
  const { t } = useT();
  const { item } = detail;
  return (
    <Card className="mx-auto mt-6 w-fit p-4 print:m-0 print:border-0 print:shadow-none">
      <div className="text-center text-sm font-semibold">{productLabel(item.products)}</div>
      <div className="mt-2 flex justify-center">
        <Bar value={item.imei} height={40} />
      </div>
      <div className="mt-1 text-center font-mono text-xs">{item.imei}</div>
      <div className="mt-1 text-center text-sm tabular">{taka(item.products?.sale_price ?? 0)}</div>
      <p className="mt-2 text-center text-xs text-muted-foreground print:hidden">
        {t("Use the Print barcode label button above to print this label.")}
      </p>
    </Card>
  );
}
