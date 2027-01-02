import { SaleDetailButton } from "@/components/SalePurchaseDetail";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { ChevronDown, Download, Filter, X } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
import {
  EditPartnerSaleDialog,
  type EditablePartnerSale,
} from "@/components/EditPartnerSaleDialog";
import {
  SwapPartnerSaleItemDialog,
  type CashSaleLine,
  type PartnerSaleEntry,
} from "@/components/FullCrudDialogs";
import { productLabel, taka, useBranches, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { FilterDrawer } from "@/components/FilterDrawer";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { fetchAllPages } from "@/lib/paginated-query";
import { cappedPartnerPending, lineProductLabel, lineQty } from "@/lib/report-math";
import { applyEntryDate, parseFlexibleDate } from "@/lib/entry-date";
import { localToday } from "@/lib/date";
import { PAYMENT_METHODS } from "@/lib/payment-methods";
import { downloadCsv } from "@/lib/csv";
import { RecordExportButtons } from "@/components/ListTools";
import { localDayEndIso, localDayStartIso } from "@/lib/date";

export const Route = createFileRoute("/_authenticated/finance")({
  head: () => ({
    meta: [
      { title: "Finance partners — Dealer ERP" },
      { name: "description", content: "Third-party finance sales and settlements." },
    ],
  }),
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    q?: string | undefined;
    partner?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
  } => ({
    q: typeof search["q"] === "string" ? search["q"] : undefined,
    partner: typeof search["partner"] === "string" ? search["partner"] : undefined,
    from: typeof search["from"] === "string" ? search["from"] : undefined,
    to: typeof search["to"] === "string" ? search["to"] : undefined,
  }),
  component: Finance,
});

function usePartners() {
  return useQuery({
    queryKey: ["partners"],
    queryFn: async () =>
      fetchAllPages(supabase.from("finance_partners").select("*").order("name"), 1000, {
        tiebreaker: "id",
      }),
  });
}

type FinanceCaseRecord = {
  id: string;
  branch_id: string;
  partner_id: string;
  customer_name: string;
  customer_phone: string | null;
  ref_no: string | null;
  amount: number;
  commission: number;
  note: string | null;
  status: string;
  sale_id: string | null;
  created_by: string | null;
  payer_name: string | null;
};

export function financeCaseReceived(c: {
  status: string;
  amount: number;
  commission: number;
}): number | null {
  // M-16: a reversed case was settled first, so the Received column (and
  // the CSV export) still shows the amount that arrived — amount minus
  // the commission the settlement booked (0 for current 0030
  // settlements). Pending/cancelled cases received nothing.
  if (c.status !== "settled" && c.status !== "reversed") return null;
  return Number(c.amount) - Number(c.commission);
}

// M-18: reversing a settlement is an HQ / branch-manager correction on
// the case's own branch — the same gate as reverse_finance_settlement's
// can_approve_branch (0017; can_write_hq is included in it). The server
// enforces it; this only hides the button.
export function canReverseSettlement(
  me: { canWriteHq: boolean; roles: string[]; branch_id: string | null } | null | undefined,
  c: { branch_id: string },
): boolean {
  if (!me) return false;
  if (me.canWriteHq) return true;
  return (
    me.roles.includes("branch_manager") && me.branch_id !== null && me.branch_id === c.branch_id
  );
}

function Finance() {
  const urlSearch = Route.useSearch();
  const navigate = useNavigate();
  const { t } = useT();
  const { data: me } = useMe();
  const [branch, setBranch] = useState("");
  const [status, setStatus] = useState("pending");
  const [q, setQ] = useState(urlSearch.q ?? "");
  const [partnerFilter, setPartnerFilter] = useState(urlSearch.partner ?? "any");
  const [from, setFrom] = useState(urlSearch.from ?? "");
  const [to, setTo] = useState(urlSearch.to ?? "");
  const [filtersOpen, setFiltersOpen] = useState(
    () => typeof window === "undefined" || window.innerWidth >= 768,
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const { data: branches = [] } = useBranches();
  const { data: partners = [], error: partnersError } = usePartners();
  const [editingCase, setEditingCase] = useState<FinanceCaseRecord | null>(null);
  // 0077: partner-sale edits from the finance page (Super Admin only).
  // Settled cases are editable now — the sale edit moves the
  // settlement rows to the new receivable, and the item swap
  // recomputes the case amount. The RPCs enforce the Super Admin
  // gate server-side; these buttons are display only.
  const isSuperAdmin = !!me && me.roles.includes("super_admin");
  const [editingPartnerSale, setEditingPartnerSale] = useState<EditablePartnerSale | null>(null);
  const [swappingPartnerSale, setSwappingPartnerSale] = useState<{
    sale: PartnerSaleEntry;
    line: CashSaleLine;
  } | null>(null);
  const [swapLineChoices, setSwapLineChoices] = useState<{
    sale: PartnerSaleEntry;
    lines: CashSaleLine[];
  } | null>(null);
  const qc = useQueryClient();

  async function openPartnerSaleEdit(c: FinanceCaseRecord) {
    if (!c.sale_id) return;
    const { data, error } = await supabase
      .from("sales")
      .select("id,invoice_no,subtotal,total,paid,down_payment_discount,discount_reason")
      .eq("id", c.sale_id)
      .maybeSingle();
    if (error || !data) {
      toast.error(error?.message ?? "Sale not found");
      return;
    }
    setEditingPartnerSale(data);
  }

  async function openPartnerSwap(c: FinanceCaseRecord) {
    if (!c.sale_id) return;
    const { data: sale, error: saleError } = await supabase
      .from("sales")
      .select("id,invoice_no,subtotal,total,paid,down_payment_discount,branch_id")
      .eq("id", c.sale_id)
      .maybeSingle();
    if (saleError || !sale) {
      toast.error(saleError?.message ?? "Sale not found");
      return;
    }
    const { data: lines, error: linesError } = await supabase
      .from("sale_items")
      .select(
        "item_id,product_id,qty,price,products(brand,model,variant),inventory_items(imei,products(brand,model,variant))",
      )
      .eq("sale_id", c.sale_id);
    if (linesError || !lines?.length) {
      toast.error(linesError?.message ?? "No sale items found");
      return;
    }
    const entry: PartnerSaleEntry = {
      id: sale.id,
      invoice_no: sale.invoice_no,
      subtotal: Number(sale.subtotal),
      total: Number(sale.total),
      paid: Number(sale.paid),
      down_payment_discount: Number(sale.down_payment_discount),
      branch_id: sale.branch_id,
      caseStatus: c.status,
    };
    // Quantity/button/accessory lines have no IMEI to swap — say
    // so clearly instead of silently dropping them from the list.
    const quantityLines = lines.filter((l) => !l.item_id);
    if (quantityLines.length > 0) {
      toast.info(
        `${quantityLines
          .map((l) => `${lineProductLabel(l)} x${lineQty(l)}`)
          .join(
            ", ",
          )} — quantity/button/accessory lines cannot be IMEI-swapped and are not in the swap list.`,
      );
    }
    const mapped: CashSaleLine[] = lines
      .filter((l) => l.item_id)
      .map((l) => ({
        item_id: l.item_id as string,
        imei: l.inventory_items?.imei ?? null,
        price: Number(l.price),
        label: productLabel(l.inventory_items?.products ?? null),
      }));
    if (!mapped.length) {
      toast.error(
        quantityLines.length > 0
          ? "This sale has only quantity/button/accessory lines — nothing IMEI-swappable."
          : "No sale items found",
      );
      return;
    }
    const firstLine = mapped[0];
    if (mapped.length === 1 && firstLine) {
      setSwappingPartnerSale({ sale: entry, line: firstLine });
    } else {
      setSwapLineChoices({ sale: entry, lines: mapped });
    }
  }

  // Shared link reopens the same filters: URL -> local state.
  useEffect(() => {
    setQ(urlSearch.q ?? "");
    setPartnerFilter(urlSearch.partner ?? "any");
    setFrom(urlSearch.from ?? "");
    setTo(urlSearch.to ?? "");
  }, [urlSearch.q, urlSearch.partner, urlSearch.from, urlSearch.to]);

  // Local state -> URL, so a copied link reopens the same filters.
  const searchOut = useMemo(
    () => ({
      q: q || undefined,
      partner: partnerFilter === "any" ? undefined : partnerFilter,
      from: from || undefined,
      to: to || undefined,
    }),
    [q, partnerFilter, from, to],
  );
  const searchOutJson = JSON.stringify(searchOut);
  const urlJson = JSON.stringify({
    q: urlSearch.q,
    partner: urlSearch.partner,
    from: urlSearch.from,
    to: urlSearch.to,
  });
  useEffect(() => {
    if (searchOutJson !== urlJson) {
      navigate({ to: "/finance", search: searchOut, replace: true });
    }
  }, [searchOutJson, urlJson, navigate, searchOut]);

  const { data: cases = [], error: casesError } = useQuery({
    // Partner + dates live in the key, so changing a filter refetches the
    // filtered set instead of filtering stale cached rows.
    queryKey: ["finance-cases", branch, status, partnerFilter, from, to],
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase
        .from("finance_cases")
        .select("*, sales(invoice_no)")
        .order("created_at", { ascending: false });
      if (branch !== "all") q = q.eq("branch_id", branch);
      if (status !== "any") q = q.eq("status", status);
      if (partnerFilter !== "any") q = q.eq("partner_id", partnerFilter);
      if (from) q = q.gte("created_at", localDayStartIso(from));
      if (to) q = q.lte("created_at", localDayEndIso(to));
      return fetchAllPages(q, 1000, { tiebreaker: "id" });
    },
  });
  const shown = cases.filter(
    (c) =>
      !q ||
      [c.customer_name, c.customer_phone, c.ref_no, c.payer_name, c.sales?.invoice_no]
        .join(" ")
        .toLowerCase()
        .includes(q.toLowerCase()),
  );
  const filtersActive = [q, partnerFilter !== "any", from, to].filter(Boolean).length;
  function clearAll() {
    setQ("");
    setPartnerFilter("any");
    setFrom("");
    setTo("");
  }
  function exportRows() {
    return shown.map((c) => ({
      Date: new Date(c.created_at).toLocaleDateString(),
      Branch: bname(c.branch_id),
      Partner: pname(c.partner_id),
      "Payment sender": c.payer_name ?? "",
      Ref: c.ref_no ?? "",
      Customer: c.customer_name,
      Phone: c.customer_phone ?? "",
      Invoice: c.sales?.invoice_no ?? "",
      Amount: Number(c.amount),
      // Reversed receipts are NOT in Received (summing that
      // column must give money actually kept); they get their
      // own column.
      Received: c.status === "settled" ? (financeCaseReceived(c) ?? 0) : 0,
      "Received (reversed)": c.status === "reversed" ? (financeCaseReceived(c) ?? 0) : 0,
      "Partner fee": Number(c.commission),
      Status: c.status,
    }));
  }
  function exportCsv() {
    downloadCsv(exportRows(), `finance-cases-${from || "all"}-to-${to || "all"}.csv`);
  }
  const pname = (id: string) => partners.find((p) => p.id === id)?.name ?? "";
  const bname = (id: string) => branches.find((b) => b.id === id)?.name ?? "";
  // The receivable must not change when the list filter changes, so it is
  // counted from every pending case, not from the filtered list.
  const { data: receivable = [], error: receivableError } = useQuery({
    queryKey: ["finance-cases", branch, "receivable"],
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase
        .from("finance_cases")
        .select("amount,status,sale_id,sales(total,paid,status)")
        .eq("status", "pending")
        .order("created_at", { ascending: false });
      if (branch !== "all") q = q.eq("branch_id", branch);
      return fetchAllPages(q, 1000, { tiebreaker: "id" });
    },
  });
  const pendingTotal = cappedPartnerPending(
    receivable.map((c) => ({
      sale_id: c.sale_id,
      amount: Number(c.amount),
      status: c.status,
      sales: c.sales
        ? {
            total: Number(c.sales.total),
            paid: Number(c.sales.paid),
            status: c.sales.status,
          }
        : null,
    })),
  ).amount;

  async function settle(id: string, amount: number) {
    if (
      !window.confirm(
        `Confirm that the full partner receivable of ${taka(amount)} has arrived in the business account?`,
      )
    )
      return;
    const received = amount;
    const m = prompt(`Method the partner paid in (${PAYMENT_METHODS.join(", ")})`, "bank");
    if (m === null) return;
    const method = m.trim().toLowerCase();
    if (!(PAYMENT_METHODS as readonly string[]).includes(method)) {
      toast.error("Unknown payment method");
      return;
    }
    const dateText = prompt(
      "Entry date (DD/MM/YYYY) — leave as today, or give the date the money was received",
      localToday().split("-").reverse().join("/"),
    );
    if (dateText === null) return;
    const entryDate = parseFlexibleDate(dateText);
    if (!entryDate) {
      toast.error("Invalid date");
      return;
    }
    if (entryDate > localToday()) {
      toast.error("Entry date cannot be in the future");
      return;
    }
    let entryReason = "";
    if (entryDate < localToday()) {
      entryReason =
        prompt("Reason for backdated entry (required if cash already counted)", "") ?? "";
    }
    const { error } = await supabase.rpc("settle_finance", {
      _case: id,
      _received: received,
      _method: method,
    });
    if (error) {
      toast.error(error.message);
      return;
    }
    try {
      await applyEntryDate("finance_settlement", id, entryDate, entryReason);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
    toast.success("Settled and added to accounts");
    qc.invalidateQueries();
  }
  async function reverseCase(id: string, amount: number) {
    // M-18: unsettle a wrong settlement without returning the sale. The
    // RPC (0051) flips the case back to pending and posts the offsetting
    // partner-ledger + cash-book rows; the reason is required server-side.
    if (
      !window.confirm(
        `Reverse this settlement of ${taka(amount)}? The case will go back to pending and the received amount will be posted back as a partner refund in Accounts.`,
      )
    )
      return;
    const reason = window.prompt("Why is this settlement being reversed?");
    if (!reason?.trim()) return;
    const { error } = await supabase.rpc("reverse_finance_settlement", {
      _case: id,
      _reason: reason.trim(),
    });
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Settlement reversed — case is pending again");
    qc.invalidateQueries();
  }
  const canOperateCase = (c: FinanceCaseRecord) =>
    !!me &&
    (me.canWriteHq ||
      (me.branch_id === c.branch_id &&
        me.roles.some((r) => ["branch_manager", "sales", "accountant"].includes(r))));
  const canCorrectCase = (c: FinanceCaseRecord) =>
    !!me &&
    (me.canWriteHq ||
      (me.branch_id === c.branch_id &&
        (me.roles.includes("branch_manager") || c.created_by === me.id)));
  async function cancelCase(id: string) {
    const reason = window.prompt("Why is this pending finance case being cancelled?");
    if (!reason?.trim()) return;
    const { error } = await supabase.rpc("cancel_pending_finance_case", {
      _case: id,
      _reason: reason.trim(),
    });
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Pending finance case cancelled");
    qc.invalidateQueries({ queryKey: ["finance-cases"] });
  }

  // The same filter controls render inline on desktop (inside the
  // collapsible panel) and inside the mobile FilterDrawer — one source
  // of truth, no duplicated filter logic.
  const renderFilterControls = () => (
    <div className="mb-3 flex flex-wrap items-end gap-2 rounded-md border bg-card/50 p-3">
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Search</Label>
        <Input
          className="w-64 bg-card"
          placeholder="Search case, customer, invoice…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Status</Label>
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger className="w-40 bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {["pending", "settled", "cancelled", "reversed", "any"].map((s) => (
              <SelectItem key={s} value={s} className="capitalize">
                {s}
              </SelectItem>
            ))}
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
            {partners.map((p) => (
              <SelectItem key={p.id} value={p.id}>
                {p.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">From</Label>
        <Input
          type="date"
          className="w-40 bg-card"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">To</Label>
        <Input
          type="date"
          className="w-40 bg-card"
          value={to}
          onChange={(e) => setTo(e.target.value)}
        />
      </div>
    </div>
  );

  return (
    <div>
      <PageHeader title={t("Finance")}>
        <BranchPicker value={branch} onChange={setBranch} allowAll />
      </PageHeader>
      {(partnersError || casesError || receivableError) && (
        <p className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          Could not load the finance data:{" "}
          {(partnersError ?? casesError ?? receivableError)?.message}
        </p>
      )}
      <Tabs defaultValue="cases">
        <TabsList>
          <TabsTrigger value="cases">Finance sales</TabsTrigger>
          <TabsTrigger value="partners">Partners</TabsTrigger>
        </TabsList>
        <TabsContent value="cases">
          <Collapsible open={filtersOpen} onOpenChange={setFiltersOpen}>
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <CollapsibleTrigger asChild>
                <Button variant="outline" size="sm" className="hidden md:inline-flex">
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
              <FilterDrawer
                open={drawerOpen}
                onOpenChange={setDrawerOpen}
                title={t("Filters")}
                activeFilterCount={filtersActive}
                onClearAll={clearAll}
              >
                {renderFilterControls()}
              </FilterDrawer>
              <span className="text-sm text-muted-foreground">
                {shown.length} of {cases.length} cases
              </span>
              <div className="ml-auto flex flex-wrap items-center gap-2">
                <Button variant="outline" size="sm" onClick={exportCsv} disabled={!shown.length}>
                  <Download className="mr-1 h-4 w-4" /> CSV
                </Button>
                <RecordExportButtons title="Finance cases" rows={exportRows()} />
                {filtersActive > 0 && (
                  <Button variant="ghost" size="sm" onClick={clearAll}>
                    <X className="mr-1 h-4 w-4" /> Clear all
                  </Button>
                )}
                <div className="text-sm">
                  Receivable from partners: <b className="tabular">{taka(pendingTotal)}</b>
                </div>
              </div>
            </div>
            <CollapsibleContent>{renderFilterControls()}</CollapsibleContent>
          </Collapsible>
          <Card>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Date")}</TableHead>
                  <TableHead>{t("Branch")}</TableHead>
                  <TableHead>Partner</TableHead>
                  <TableHead>Payment sender</TableHead>
                  <TableHead>Ref</TableHead>
                  <TableHead>{t("Customer")}</TableHead>
                  <TableHead>Invoice</TableHead>
                  <TableHead className="text-right">{t("Amount")}</TableHead>
                  <TableHead className="text-right">Received</TableHead>
                  <TableHead>Partner fee</TableHead>
                  <TableHead>{t("Status")}</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell className="text-xs">
                      {new Date(c.created_at).toLocaleDateString()}
                    </TableCell>
                    <TableCell>{bname(c.branch_id)}</TableCell>
                    <TableCell>{pname(c.partner_id)}</TableCell>
                    <TableCell>{c.payer_name || pname(c.partner_id)}</TableCell>
                    <TableCell className="font-mono text-xs">{c.ref_no}</TableCell>
                    <TableCell>
                      {c.customer_name}{" "}
                      <span className="text-xs text-muted-foreground">{c.customer_phone}</span>
                    </TableCell>
                    <TableCell>
                      {c.sale_id ? (
                        <>
                          <Link
                            to="/receipt/$saleId"
                            params={{ saleId: c.sale_id }}
                            className="text-sm text-primary hover:underline"
                          >
                            View invoice
                          </Link>
                          <SaleDetailButton saleId={c.sale_id} />
                        </>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell className="text-right tabular">{taka(c.amount)}</TableCell>
                    <TableCell className="text-right tabular">
                      {(() => {
                        const received = financeCaseReceived(c);
                        return received === null ? "—" : taka(received);
                      })()}
                    </TableCell>
                    <TableCell className="tabular">
                      {partners.find((p) => p.id === c.partner_id)?.commission_pct != null
                        ? `${partners.find((p) => p.id === c.partner_id)?.commission_pct}%`
                        : "—"}
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline" className="capitalize">
                        {c.status}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap justify-end gap-1">
                        {isSuperAdmin &&
                          c.sale_id &&
                          (c.status === "pending" || c.status === "settled") && (
                            <>
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => void openPartnerSaleEdit(c)}
                              >
                                {t("Edit sale")}
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => void openPartnerSwap(c)}
                              >
                                {t("Swap item")}
                              </Button>
                            </>
                          )}
                        {c.status === "pending" && canCorrectCase(c) && (
                          <>
                            <Button size="sm" variant="outline" onClick={() => setEditingCase(c)}>
                              Edit
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="text-destructive"
                              onClick={() => cancelCase(c.id)}
                            >
                              Cancel
                            </Button>
                          </>
                        )}
                        {c.status === "pending" && canOperateCase(c) && (
                          <Button size="sm" onClick={() => settle(c.id, Number(c.amount))}>
                            Settle
                          </Button>
                        )}
                        {c.status === "settled" && canReverseSettlement(me, c) && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => reverseCase(c.id, Number(c.amount))}
                          >
                            Reverse settlement
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
                {!shown.length && (
                  <TableRow>
                    <TableCell colSpan={12} className="py-8 text-center text-muted-foreground">
                      {cases.length ? "No finance cases match these filters." : "No finance sales."}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </Card>
        </TabsContent>
        <TabsContent value="partners">
          <Partners canEdit={!!me?.canWriteHq} />
        </TabsContent>
      </Tabs>
      <EditFinanceCaseDialog
        financeCase={editingCase}
        partners={partners}
        onClose={() => setEditingCase(null)}
      />
      <EditPartnerSaleDialog
        sale={editingPartnerSale}
        partners={partners}
        onClose={() => setEditingPartnerSale(null)}
      />
      <SwapPartnerSaleItemDialog
        sale={swappingPartnerSale?.sale ?? null}
        line={swappingPartnerSale?.line ?? null}
        onClose={() => setSwappingPartnerSale(null)}
      />
      <Dialog
        open={!!swapLineChoices}
        onOpenChange={(open) => {
          if (!open) setSwapLineChoices(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("Choose the item to swap")}</DialogTitle>
            <DialogDescription>
              {t("Only Super Admin can edit or delete entries")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            {swapLineChoices?.lines.map((line) => (
              <Button
                key={line.item_id}
                variant="outline"
                className="h-auto w-full justify-start gap-2 py-2 text-left"
                onClick={() => {
                  if (!swapLineChoices) return;
                  setSwappingPartnerSale({ sale: swapLineChoices.sale, line });
                  setSwapLineChoices(null);
                }}
              >
                <span className="min-w-0 flex-1">
                  {line.label}{" "}
                  <span className="font-mono text-muted-foreground">{line.imei ?? "—"}</span>
                </span>
                <span className="tabular">{taka(line.price)}</span>
              </Button>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function EditFinanceCaseDialog({
  financeCase,
  partners,
  onClose,
}: {
  financeCase: FinanceCaseRecord | null;
  partners: { id: string; name: string; active: boolean }[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [f, setF] = useState({
    partner_id: "",
    customer_name: "",
    customer_phone: "",
    ref_no: "",
    amount: "",
    note: "",
  });
  useEffect(() => {
    if (financeCase)
      setF({
        partner_id: financeCase.partner_id,
        customer_name: financeCase.customer_name,
        customer_phone: financeCase.customer_phone ?? "",
        ref_no: financeCase.ref_no ?? "",
        amount: String(financeCase.amount),
        note: financeCase.note ?? "",
      });
  }, [financeCase]);
  async function save() {
    if (!financeCase) return;
    const amount = Number(f.amount);
    if (!f.partner_id || !f.customer_name.trim() || !Number.isFinite(amount) || amount <= 0) {
      toast.error("Partner, customer, and positive amount are required");
      return;
    }
    const { error } = await supabase.rpc("update_pending_finance_case", {
      _case: financeCase.id,
      _partner: f.partner_id,
      _customer_name: f.customer_name.trim(),
      _customer_phone: f.customer_phone || null,
      _ref_no: f.ref_no || null,
      _amount: amount,
      _note: f.note || null,
    });
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Pending finance case updated");
    onClose();
    qc.invalidateQueries({ queryKey: ["finance-cases"] });
  }
  return (
    <Dialog
      open={!!financeCase}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit pending finance case</DialogTitle>
          <DialogDescription>
            Only pending cases can be edited. Settled cases are locked.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <Select value={f.partner_id} onValueChange={(partner_id) => setF({ ...f, partner_id })}>
            <SelectTrigger>
              <SelectValue placeholder="Finance partner" />
            </SelectTrigger>
            <SelectContent>
              {partners
                .filter((p) => p.active)
                .map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
          {(["customer_name", "customer_phone", "ref_no", "amount", "note"] as const).map(
            (field) => (
              <div key={field} className="space-y-1">
                <Label className="capitalize">{field.replace("_", " ")}</Label>
                <Input
                  type={field === "amount" ? "number" : "text"}
                  min={field === "amount" ? "0.01" : undefined}
                  value={f[field]}
                  onChange={(e) => setF({ ...f, [field]: e.target.value })}
                />
              </div>
            ),
          )}
          <Button
            className="w-full"
            disabled={!f.partner_id || !f.customer_name.trim() || !(Number(f.amount) > 0)}
            onClick={save}
          >
            Save changes
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Partners({ canEdit }: { canEdit: boolean }) {
  const { data: partners = [], error } = usePartners();
  const qc = useQueryClient();
  const [f, setF] = useState({ name: "", contact: "", commission_pct: "" });
  const [editing, setEditing] = useState<{
    id: string;
    name: string;
    contact: string;
    commission_pct: string;
  } | null>(null);
  async function add() {
    if (Number(f.commission_pct || 0) < 0 || Number(f.commission_pct || 0) > 100) {
      toast.error("Commission must be between 0 and 100%");
      return;
    }
    const { error } = await supabase
      .from("finance_partners")
      .insert({ ...f, commission_pct: Number(f.commission_pct || 0) });
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Partner added");
    setF({ name: "", contact: "", commission_pct: "" });
    qc.invalidateQueries({ queryKey: ["partners"] });
  }
  async function toggle(id: string, active: boolean) {
    const { error } = await supabase.from("finance_partners").update({ active }).eq("id", id);
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success(active ? "Partner activated" : "Partner deactivated");
    qc.invalidateQueries({ queryKey: ["partners"] });
  }
  async function savePartner() {
    if (!editing) return;
    const commission = Number(editing.commission_pct);
    if (
      !editing.name.trim() ||
      !Number.isFinite(commission) ||
      commission < 0 ||
      commission > 100
    ) {
      toast.error("Enter a name and a commission from 0 to 100%");
      return;
    }
    const { error } = await supabase
      .from("finance_partners")
      .update({
        name: editing.name.trim(),
        contact: editing.contact || null,
        commission_pct: commission,
      })
      .eq("id", editing.id);
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Partner updated");
    setEditing(null);
    qc.invalidateQueries({ queryKey: ["partners"] });
  }
  async function deletePartner(partner: (typeof partners)[number]) {
    if (!window.confirm(`Delete ${partner.name}? Partners with finance cases cannot be deleted.`))
      return;
    const { error } = await supabase.from("finance_partners").delete().eq("id", partner.id);
    if (error) {
      toast.error(
        error.code === "23503"
          ? "This partner has finance history and cannot be deleted."
          : error.message,
      );
      return;
    }
    toast.success("Partner deleted");
    qc.invalidateQueries({ queryKey: ["partners"] });
  }
  return (
    <div className="space-y-3">
      {canEdit && (
        <Card className="flex flex-wrap items-end gap-2 p-4">
          <div>
            <Label className="text-xs">Name</Label>
            <Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          </div>
          <div>
            <Label className="text-xs">Contact</Label>
            <Input value={f.contact} onChange={(e) => setF({ ...f, contact: e.target.value })} />
          </div>
          <div>
            <Label className="text-xs">Commission %</Label>
            <Input
              type="number"
              className="w-28"
              value={f.commission_pct}
              onChange={(e) => setF({ ...f, commission_pct: e.target.value })}
            />
          </div>
          <Button disabled={!f.name} onClick={add}>
            Add partner
          </Button>
        </Card>
      )}
      {error && (
        <p className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          Could not load the finance partners: {error.message}
        </p>
      )}
      <Card>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Contact</TableHead>
              <TableHead className="text-right">Commission</TableHead>
              <TableHead>Status</TableHead>
              {canEdit && <TableHead />}
            </TableRow>
          </TableHeader>
          <TableBody>
            {partners.map((p) => (
              <TableRow key={p.id}>
                <TableCell>{p.name}</TableCell>
                <TableCell>{p.contact}</TableCell>
                <TableCell className="text-right">{Number(p.commission_pct)}%</TableCell>
                <TableCell>
                  {canEdit ? (
                    <Button size="sm" variant="ghost" onClick={() => toggle(p.id, !p.active)}>
                      {p.active ? "Active" : "Inactive"}
                    </Button>
                  ) : p.active ? (
                    "Active"
                  ) : (
                    "Inactive"
                  )}
                </TableCell>
                {canEdit && (
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          setEditing({
                            id: p.id,
                            name: p.name,
                            contact: p.contact ?? "",
                            commission_pct: String(p.commission_pct),
                          })
                        }
                      >
                        Edit
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive"
                        onClick={() => deletePartner(p)}
                      >
                        Delete
                      </Button>
                    </div>
                  </TableCell>
                )}
              </TableRow>
            ))}
            {!partners.length && (
              <TableRow>
                <TableCell
                  colSpan={canEdit ? 5 : 4}
                  className="py-8 text-center text-muted-foreground"
                >
                  No partners yet.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
      <Dialog
        open={!!editing}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit finance partner</DialogTitle>
            <DialogDescription>Update this partner's name and commission.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>Name</Label>
              <Input
                value={editing?.name ?? ""}
                onChange={(e) =>
                  setEditing((current) =>
                    current ? { ...current, name: e.target.value } : current,
                  )
                }
              />
            </div>
            <div className="space-y-1">
              <Label>Contact</Label>
              <Input
                value={editing?.contact ?? ""}
                onChange={(e) =>
                  setEditing((current) =>
                    current ? { ...current, contact: e.target.value } : current,
                  )
                }
              />
            </div>
            <div className="space-y-1">
              <Label>Commission %</Label>
              <Input
                type="number"
                min="0"
                max="100"
                step="0.01"
                value={editing?.commission_pct ?? ""}
                onChange={(e) =>
                  setEditing((current) =>
                    current ? { ...current, commission_pct: e.target.value } : current,
                  )
                }
              />
            </div>
            <Button className="w-full" disabled={!editing?.name.trim()} onClick={savePartner}>
              Save changes
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
