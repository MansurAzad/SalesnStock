import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Download, Filter, X } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
import { taka, useBranches, useMe } from "@/lib/erp";
import { askDeleteReason, invalidateAfterCrud } from "@/lib/full-crud-phase1";
import {
  deleteKistiPayment,
  isDeletableKistiPayment,
  isEditableKistiPayment,
  previewKistiPaymentDelete,
  type KistiPaymentRow,
} from "@/lib/full-crud-phase5";
import { EditKistiPaymentDialog } from "@/components/FullCrudDialogs";
import { SaleDetailButton } from "@/components/SalePurchaseDetail";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { fetchAllPages } from "@/lib/paginated-query";
import { latestPartnerBySale } from "@/lib/report-math";
import { downloadCsv } from "@/lib/csv";
import { RecordExportButtons } from "@/components/ListTools";
import { localToday } from "@/lib/date";
import { useT } from "@/lib/i18n";

const PLAN_STATUSES = ["any", "active", "overdue", "paid"] as const;
type PlanStatus = (typeof PLAN_STATUSES)[number];

function isPlanStatus(value: unknown): value is PlanStatus {
  return typeof value === "string" && (PLAN_STATUSES as readonly string[]).includes(value);
}

export const Route = createFileRoute("/_authenticated/installments")({
  head: () => ({ meta: [{ title: "Partner financing — Dealer ERP" }] }),
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    q?: string | undefined;
    status?: PlanStatus | undefined;
    partner?: string | undefined;
  } => ({
    q: typeof search["q"] === "string" ? search["q"] : undefined,
    status: isPlanStatus(search["status"]) ? search["status"] : undefined,
    partner: typeof search["partner"] === "string" ? search["partner"] : undefined,
  }),
  component: Installments,
});

type PlanStatusDerived = "active" | "overdue" | "paid" | "cancelled";

function Installments() {
  const urlSearch = Route.useSearch();
  const navigate = useNavigate();
  const { t } = useT();
  const [branch, setBranch] = useState("");
  const [q, setQ] = useState(urlSearch.q ?? "");
  const [statusFilter, setStatusFilter] = useState<PlanStatus>(urlSearch.status ?? "any");
  const [partnerFilter, setPartnerFilter] = useState(urlSearch.partner ?? "any");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [filtersOpen, setFiltersOpen] = useState(
    () => typeof window === "undefined" || window.innerWidth >= 768,
  );
  const { data: branches = [] } = useBranches();
  const bname = (id: string) => branches.find((b) => b.id === id)?.name ?? "";
  // Full-CRUD Phase 5 (0078): kisti collection corrections are Super
  // Admin only — dealer_admin and owner are NOT admitted. The server
  // RPCs enforce the same gate.
  const { data: me } = useMe();
  const isSuperAdmin = !!me && me.roles.includes("super_admin");
  const qc = useQueryClient();
  const [editingKisti, setEditingKisti] = useState<{
    kisti: KistiPaymentRow & { planStatus: string | null };
    planInstallments: KistiPaymentRow[];
  } | null>(null);

  // Full-CRUD Phase 5 (0078): Super Admin-only kisti delete — confirm,
  // then a reason (the delete_sale pattern). The plan goes back to
  // Active: the deleted kisti is unpaid again, so the recompute
  // reopens it. Only collected kistis are offered (paid_amount > 0,
  // not cancelled — the buttons below enforce it, the RPC re-checks).
  async function deleteKisti(kisti: KistiPaymentRow, planInstallments: KistiPaymentRow[]) {
    const preview = previewKistiPaymentDelete({
      installments: planInstallments,
      deletingId: kisti.id,
    });
    if (preview.newPlanStatus === "cancelled") return;
    const reason = askDeleteReason(
      t("Delete this kisti payment permanently? The plan goes back to Active."),
      t("Reason for deleting this payment?"),
    );
    if (reason === null) return;
    try {
      await deleteKistiPayment(kisti.id, reason);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not delete the kisti payment");
      return;
    }
    toast.success(t("Kisti payment deleted"));
    void invalidateAfterCrud(qc);
  }

  // Shared link reopens the same filters: URL -> local state.
  useEffect(() => {
    setQ(urlSearch.q ?? "");
    setStatusFilter(urlSearch.status ?? "any");
    setPartnerFilter(urlSearch.partner ?? "any");
  }, [urlSearch.q, urlSearch.status, urlSearch.partner]);

  // Local state -> URL, so a copied link reopens the same filters.
  const searchOut = useMemo(
    () => ({
      q: q || undefined,
      status: statusFilter === "any" ? undefined : statusFilter,
      partner: partnerFilter === "any" ? undefined : partnerFilter,
    }),
    [q, statusFilter, partnerFilter],
  );
  const searchOutJson = JSON.stringify(searchOut);
  const urlJson = JSON.stringify({
    q: urlSearch.q,
    status: urlSearch.status,
    partner: urlSearch.partner,
  });
  useEffect(() => {
    if (searchOutJson !== urlJson) {
      navigate({ to: "/installments", search: searchOut, replace: true });
    }
  }, [searchOutJson, urlJson, navigate, searchOut]);

  // Legacy in-house schedules (new sales are partner-collected; see the
  // notice above). Branch-scoped by the query; RLS enforces it too.
  const { data: plans = [], error } = useQuery({
    queryKey: ["installment-plans", branch],
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase
        .from("installment_plans")
        .select("*, customers(name,phone), sales(invoice_no)")
        .order("created_at", { ascending: false });
      if (branch !== "all") q = q.eq("branch_id", branch);
      return fetchAllPages(q, 1000, { tiebreaker: "id" });
    },
  });
  const planIds = useMemo(() => plans.map((p) => p.id), [plans]);
  const { data: rows = [] } = useQuery({
    queryKey: ["installment-plan-rows", branch, planIds.join(",")],
    enabled: !!branch && planIds.length > 0,
    queryFn: async () =>
      fetchAllPages(
        supabase
          .from("installments")
          .select("id,plan_id,seq,due_date,amount,paid_amount,paid_at,cancelled")
          .in("plan_id", planIds)
          .order("due_date"),
        1000,
        { tiebreaker: "id" },
      ),
  });
  // Partner is recorded on finance_cases (sale_id -> partner_id).
  const { data: salePartners = [] } = useQuery({
    queryKey: ["installment-partner-map", branch],
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase.from("finance_cases").select("sale_id,partner_id,status,created_at");
      if (branch !== "all") q = q.eq("branch_id", branch);
      return fetchAllPages(q, 1000, { tiebreaker: "id" });
    },
  });
  const { data: partners = [] } = useQuery({
    queryKey: ["partners"],
    queryFn: async () =>
      fetchAllPages(supabase.from("finance_partners").select("id,name").order("name"), 1000, {
        tiebreaker: "id",
      }),
  });
  const partnerOfSale = useMemo(
    () =>
      new Map(
        [...latestPartnerBySale(salePartners).entries()].map(([saleId, c]) => [
          saleId,
          c.partner_id,
        ]),
      ),
    [salePartners],
  );
  const pname = (id: string | null | undefined) => partners.find((p) => p.id === id)?.name ?? "";

  const rowsByPlan = useMemo(() => {
    const map = new Map<string, typeof rows>();
    for (const r of rows) {
      const list = map.get(r.plan_id) ?? [];
      list.push(r);
      map.set(r.plan_id, list);
    }
    return map;
  }, [rows]);

  const today = localToday();
  const derivedStatus = (plan: (typeof plans)[number]): PlanStatusDerived => {
    if (plan.status === "cancelled") return "cancelled";
    const insts = (rowsByPlan.get(plan.id) ?? []).filter((i) => !i.cancelled);
    if (insts.length > 0 && insts.every((i) => Number(i.paid_amount) >= Number(i.amount)))
      return "paid";
    if (plan.status === "completed") return "paid";
    if (insts.some((i) => i.due_date < today && Number(i.paid_amount) < Number(i.amount)))
      return "overdue";
    return "active";
  };
  const planDue = (planId: string) => {
    // A cancelled plan owes nothing, even if rows were not cancelled.
    if (plans.find((p) => p.id === planId)?.status === "cancelled") return 0;
    return (rowsByPlan.get(planId) ?? [])
      .filter((i) => !i.cancelled)
      .reduce((a, i) => a + Math.max(0, Number(i.amount) - Number(i.paid_amount)), 0);
  };

  const shown = plans.filter((plan) => {
    const status = derivedStatus(plan);
    return (
      (!q ||
        [plan.customers?.name, plan.customers?.phone, plan.sales?.invoice_no]
          .join(" ")
          .toLowerCase()
          .includes(q.toLowerCase())) &&
      (statusFilter === "any" || status === statusFilter) &&
      (partnerFilter === "any" ||
        (partnerFilter === "direct"
          ? !partnerOfSale.has(plan.sale_id)
          : partnerOfSale.get(plan.sale_id) === partnerFilter))
    );
  });
  const filtersActive = [q, statusFilter !== "any", partnerFilter !== "any"].filter(Boolean).length;
  function clearAll() {
    setQ("");
    setStatusFilter("any");
    setPartnerFilter("any");
  }
  function exportRows() {
    return shown.map((plan) => ({
      Invoice: plan.sales?.invoice_no ?? "",
      Customer: plan.customers?.name ?? "",
      Phone: plan.customers?.phone ?? "",
      Branch: bname(plan.branch_id),
      Partner: pname(partnerOfSale.get(plan.sale_id)) || "Direct",
      Months: plan.months,
      "Monthly amount": Number(plan.monthly_amount),
      "Financed amount": Number(plan.financed_amount),
      "Down payment": Number(plan.down_payment),
      Due: planDue(plan.id),
      Status: derivedStatus(plan),
    }));
  }
  function exportCsv() {
    downloadCsv(exportRows(), `installments-${branch || "all"}.csv`);
  }
  const toggleExpand = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const statusBadge = (status: PlanStatusDerived) =>
    status === "overdue" ? (
      <Badge variant="destructive">Overdue</Badge>
    ) : status === "paid" ? (
      <Badge variant="outline">Paid</Badge>
    ) : status === "cancelled" ? (
      <Badge variant="secondary">Cancelled</Badge>
    ) : (
      <Badge variant="outline">Active</Badge>
    );

  return (
    <div>
      <PageHeader title={t("Partner financing")}>
        <BranchPicker value={branch} onChange={setBranch} allowAll />
      </PageHeader>
      <Card className="mb-4 max-w-2xl space-y-3 p-6">
        <h2 className="text-lg font-semibold">
          {t("Customer installments are partner-collected")}
        </h2>
        <p className="text-sm text-muted-foreground">
          {t(
            "For new partner-financed sales, customers pay the down payment at the showroom. The partner pays the remaining balance to the dealer and collects monthly installments directly. Do not create showroom schedules or collect partner installments.",
          )}
        </p>
        <p className="text-sm text-muted-foreground">
          {t(
            "Older in-house installment schedules remain visible on customer profiles for reference only. Showroom collection is disabled — installments are collected directly by the finance partner. Use Finance to review and settle partner receivables.",
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button asChild>
            <Link to="/finance">{t("Open Finance Partner Settlements")}</Link>
          </Button>
          <Button variant="outline" asChild>
            <Link to="/customers">{t("Review legacy customer schedules")}</Link>
          </Button>
        </div>
      </Card>

      <h2 className="mb-3 text-lg font-semibold">Legacy installment schedules</h2>
      <Collapsible open={filtersOpen} onOpenChange={setFiltersOpen}>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <CollapsibleTrigger asChild>
            <Button variant="outline" size="sm">
              <Filter className="mr-1 h-4 w-4" />
              Filters
              {filtersActive > 0 && (
                <Badge variant="secondary" className="ml-1">
                  {filtersActive}
                </Badge>
              )}
              <ChevronDown
                className={`ml-1 h-4 w-4 transition-transform ${filtersOpen ? "rotate-180" : ""}`}
              />
            </Button>
          </CollapsibleTrigger>
          <span className="text-sm text-muted-foreground">
            {shown.length} of {plans.length} schedules
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setExpanded(new Set(shown.map((p) => p.id)))}
              disabled={!shown.length}
            >
              Expand all
            </Button>
            <Button variant="outline" size="sm" onClick={() => setExpanded(new Set())}>
              Collapse all
            </Button>
            <Button variant="outline" size="sm" onClick={exportCsv} disabled={!shown.length}>
              <Download className="mr-1 h-4 w-4" /> CSV
            </Button>
            <RecordExportButtons title="Installments" rows={exportRows()} />
            {filtersActive > 0 && (
              <Button variant="ghost" size="sm" onClick={clearAll}>
                <X className="mr-1 h-4 w-4" /> Clear all
              </Button>
            )}
          </div>
        </div>
        <CollapsibleContent>
          <div className="mb-3 flex flex-wrap items-end gap-2 rounded-md border bg-card/50 p-3">
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Search</Label>
              <Input
                className="w-64 bg-card"
                placeholder="Search customer, phone or invoice…"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Status</Label>
              <Select
                value={statusFilter}
                onValueChange={(v) => {
                  if (isPlanStatus(v)) setStatusFilter(v);
                }}
              >
                <SelectTrigger className="w-40 bg-card">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="any">All statuses</SelectItem>
                  <SelectItem value="active">Active</SelectItem>
                  <SelectItem value="overdue">Overdue</SelectItem>
                  <SelectItem value="paid">Paid</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Partner</Label>
              <Select value={partnerFilter} onValueChange={setPartnerFilter}>
                <SelectTrigger className="w-44 bg-card">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="any">All partners</SelectItem>
                  <SelectItem value="direct">Direct (no partner)</SelectItem>
                  {partners.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
      {error && (
        <p className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          Could not load installment schedules: {error.message}
        </p>
      )}
      <Card>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-8" />
              <TableHead>Invoice</TableHead>
              <TableHead>Customer</TableHead>
              <TableHead>Branch</TableHead>
              <TableHead>Partner</TableHead>
              <TableHead className="text-right">Months</TableHead>
              <TableHead className="text-right">Monthly</TableHead>
              <TableHead className="text-right">Financed</TableHead>
              <TableHead className="text-right">Due</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((plan) => {
              const insts = rowsByPlan.get(plan.id) ?? [];
              const status = derivedStatus(plan);
              // Full-CRUD Phase 5 (0078): the plan's rows with the plan
              // status attached, for the edit dialog's status preview
              // and the delete confirm.
              const planRows: KistiPaymentRow[] = insts.map((r) => ({
                ...r,
                planStatus: plan.status,
              }));
              return (
                <Fragment key={plan.id}>
                  <TableRow>
                    <TableCell>
                      <button
                        type="button"
                        aria-label={expanded.has(plan.id) ? "Collapse plan" : "Expand plan"}
                        onClick={() => toggleExpand(plan.id)}
                        className="rounded p-1 text-muted-foreground hover:bg-muted"
                      >
                        <ChevronRight
                          className={`h-4 w-4 transition-transform ${expanded.has(plan.id) ? "rotate-90" : ""}`}
                        />
                      </button>
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {plan.sale_id ? (
                        <>
                          <Link
                            to="/receipt/$saleId"
                            params={{ saleId: plan.sale_id }}
                            className="text-primary hover:underline"
                          >
                            {plan.sales?.invoice_no ?? "—"}
                          </Link>
                          <SaleDetailButton saleId={plan.sale_id} />
                        </>
                      ) : (
                        (plan.sales?.invoice_no ?? "—")
                      )}
                    </TableCell>
                    <TableCell>
                      {plan.customers?.name}{" "}
                      <span className="text-xs text-muted-foreground">{plan.customers?.phone}</span>
                    </TableCell>
                    <TableCell>{bname(plan.branch_id)}</TableCell>
                    <TableCell>{pname(partnerOfSale.get(plan.sale_id)) || "Direct"}</TableCell>
                    <TableCell className="text-right tabular">{plan.months}</TableCell>
                    <TableCell className="text-right tabular">
                      {taka(plan.monthly_amount)}
                    </TableCell>
                    <TableCell className="text-right tabular">
                      {taka(plan.financed_amount)}
                    </TableCell>
                    <TableCell className="text-right tabular">{taka(planDue(plan.id))}</TableCell>
                    <TableCell>{statusBadge(status)}</TableCell>
                  </TableRow>
                  {expanded.has(plan.id) && (
                    <TableRow className="bg-muted/40">
                      <TableCell />
                      <TableCell colSpan={9} className="py-3">
                        <div className="mb-1 text-xs font-semibold text-muted-foreground">
                          Kistis
                        </div>
                        {insts.length === 0 ? (
                          <p className="text-xs text-muted-foreground">
                            No kisti rows for this schedule.
                          </p>
                        ) : (
                          <ul className="space-y-1">
                            {insts.map((i) => {
                              const remaining = Math.max(
                                0,
                                Number(i.amount) - Number(i.paid_amount),
                              );
                              const overdueRow =
                                !i.cancelled && i.due_date < today && remaining > 0;
                              return (
                                <li
                                  key={i.id}
                                  className="flex flex-wrap items-center gap-x-3 text-xs"
                                >
                                  <span>
                                    Kisti {i.seq}/{plan.months}
                                  </span>
                                  <span className="text-muted-foreground">{i.due_date}</span>
                                  <span className="tabular">{taka(i.amount)}</span>
                                  <span className="text-muted-foreground">
                                    paid {taka(i.paid_amount)}
                                  </span>
                                  <span className="tabular font-medium">{taka(remaining)} due</span>
                                  {i.cancelled ? (
                                    <Badge variant="secondary">Cancelled</Badge>
                                  ) : remaining <= 0 ? (
                                    <Badge variant="outline">Paid</Badge>
                                  ) : overdueRow ? (
                                    <Badge variant="destructive">Overdue</Badge>
                                  ) : (
                                    <Badge variant="outline">Upcoming</Badge>
                                  )}
                                  {i.paid_at && (
                                    <span className="text-muted-foreground">
                                      paid {new Date(i.paid_at).toLocaleDateString()}
                                    </span>
                                  )}
                                  {/* Full-CRUD Phase 5 (0078): correct a
                                  mistyped old collection, or remove it
                                  entirely. Super Admin only; only
                                  collected kistis (paid > 0, not from a
                                  returned sale) — the RPC re-checks. */}
                                  {isSuperAdmin &&
                                    isEditableKistiPayment({ ...i, planStatus: plan.status }) && (
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        onClick={() =>
                                          setEditingKisti({
                                            kisti: { ...i, planStatus: plan.status },
                                            planInstallments: planRows,
                                          })
                                        }
                                      >
                                        Edit
                                      </Button>
                                    )}
                                  {isSuperAdmin &&
                                    isDeletableKistiPayment({ ...i, planStatus: plan.status }) && (
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        onClick={() =>
                                          void deleteKisti(
                                            { ...i, planStatus: plan.status },
                                            planRows,
                                          )
                                        }
                                      >
                                        Delete
                                      </Button>
                                    )}
                                </li>
                              );
                            })}
                          </ul>
                        )}
                        <p className="mt-2 text-xs text-muted-foreground">
                          Reference only — showroom collection is disabled; installments are
                          collected directly by the finance partner.
                        </p>
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
              );
            })}
            {shown.length === 0 && (
              <TableRow>
                <TableCell colSpan={10} className="py-8 text-center text-muted-foreground">
                  {error
                    ? "Could not load installment schedules."
                    : plans.length
                      ? "No schedules match these filters."
                      : "No legacy installment schedules."}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
      <EditKistiPaymentDialog
        kisti={editingKisti?.kisti ?? null}
        planInstallments={editingKisti?.planInstallments ?? []}
        onClose={() => setEditingKisti(null)}
      />
    </div>
  );
}
