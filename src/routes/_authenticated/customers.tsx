import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Download, Filter, X } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
import { ServerRefreshButton } from "@/components/ServerRefreshButton";
import { MONEY_CACHE_TTL_MS } from "@/lib/query-invalidation";
import { taka, useBranches, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { FilterDrawer } from "@/components/FilterDrawer";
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
import { downloadCsv } from "@/lib/csv";
import { RecordExportButtons } from "@/components/ListTools";
import { localToday } from "@/lib/date";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

const DUES_FILTERS = ["any", "due", "nodue"] as const;
type DuesFilter = (typeof DUES_FILTERS)[number];
const KISTI_FILTERS = ["any", "yes", "no"] as const;
type KistiFilter = (typeof KISTI_FILTERS)[number];

function isDuesFilter(value: unknown): value is DuesFilter {
  return typeof value === "string" && (DUES_FILTERS as readonly string[]).includes(value);
}
function isKistiFilter(value: unknown): value is KistiFilter {
  return typeof value === "string" && (KISTI_FILTERS as readonly string[]).includes(value);
}

export const Route = createFileRoute("/_authenticated/customers")({
  head: () => ({ meta: [{ title: "Customers — Dealer ERP" }] }),
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    q?: string | undefined;
    dues?: DuesFilter | undefined;
    kisti?: KistiFilter | undefined;
  } => ({
    q: typeof search["q"] === "string" ? search["q"] : undefined,
    dues: isDuesFilter(search["dues"]) ? search["dues"] : undefined,
    kisti: isKistiFilter(search["kisti"]) ? search["kisti"] : undefined,
  }),
  component: Customers,
});

function Customers() {
  const urlSearch = Route.useSearch();
  const navigate = useNavigate();
  const { t } = useT();
  const { data: me } = useMe();
  const qc = useQueryClient();
  const [branch, setBranch] = useState("");
  const [q, setQ] = useState(urlSearch.q ?? "");
  const [duesFilter, setDuesFilter] = useState<DuesFilter>(urlSearch.dues ?? "any");
  const [kistiFilter, setKistiFilter] = useState<KistiFilter>(urlSearch.kisti ?? "any");
  const [f, setF] = useState({ name: "", phone: "", nid: "", address: "" });
  const [addBranchId, setAddBranchId] = useState("");
  const [editing, setEditing] = useState<{
    id: string;
    name: string;
    phone: string;
    nid: string;
    address: string;
  } | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [filtersOpen, setFiltersOpen] = useState(
    () => typeof window === "undefined" || window.innerWidth >= 768,
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const { data: branches = [] } = useBranches();
  const { data = [], error } = useQuery({
    queryKey: ["customers", branch],
    // H-1: money lists live at most a day in cache (see query-invalidation.ts).
    gcTime: MONEY_CACHE_TTL_MS,
    enabled: !!branch,
    queryFn: async () => {
      let qq = supabase
        .from("customers")
        .select("id,name,phone,nid,address,branch_id,created_at")
        .order("created_at", { ascending: false });
      if (branch !== "all") qq = qq.eq("branch_id", branch);
      return fetchAllPages(qq);
    },
  });
  // Who owes what: the customer_dues RPC is branch-scoped server-side
  // (a non-HQ caller passing null gets only their own branch).
  const { data: duesRows = [] } = useQuery({
    queryKey: ["customer-dues", branch],
    gcTime: MONEY_CACHE_TTL_MS,
    enabled: !!branch,
    queryFn: async () => {
      const { data: rows, error: err } = await supabase.rpc("customer_dues", {
        _branch: branch === "all" ? null : branch,
      });
      if (err) throw err;
      return rows ?? [];
    },
  });
  const dueByCustomer = useMemo(
    () => new Map(duesRows.map((d) => [d.customer_id, Number(d.due_amount)])),
    [duesRows],
  );
  // Who has an open kisti: plans for this branch, then their installments.
  const { data: kistiPlans = [] } = useQuery({
    queryKey: ["customer-kisti-plans", branch],
    gcTime: MONEY_CACHE_TTL_MS,
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase.from("installment_plans").select("id,customer_id");
      if (branch !== "all") q = q.eq("branch_id", branch);
      return fetchAllPages(q);
    },
  });
  const planIds = useMemo(() => kistiPlans.map((p) => p.id), [kistiPlans]);
  const { data: kistiRows = [] } = useQuery({
    queryKey: ["customer-kisti-rows", branch, planIds.join(",")],
    gcTime: MONEY_CACHE_TTL_MS,
    enabled: !!branch && planIds.length > 0,
    queryFn: async () =>
      fetchAllPages(
        supabase
          .from("installments")
          .select("plan_id,amount,paid_amount,cancelled")
          .in("plan_id", planIds),
      ),
  });
  const hasKisti = useMemo(() => {
    const planOwner = new Map(kistiPlans.map((p) => [p.id, p.customer_id]));
    const set = new Set<string>();
    for (const row of kistiRows) {
      if (!row.cancelled && Number(row.paid_amount) < Number(row.amount)) {
        const owner = planOwner.get(row.plan_id);
        if (owner) set.add(owner);
      }
    }
    return set;
  }, [kistiPlans, kistiRows]);

  // Shared link reopens the same filters: URL -> local state.
  useEffect(() => {
    setQ(urlSearch.q ?? "");
    setDuesFilter(urlSearch.dues ?? "any");
    setKistiFilter(urlSearch.kisti ?? "any");
  }, [urlSearch.q, urlSearch.dues, urlSearch.kisti]);

  // Local state -> URL, so a copied link reopens the same filters.
  const searchOut = useMemo(
    () => ({
      q: q || undefined,
      dues: duesFilter === "any" ? undefined : duesFilter,
      kisti: kistiFilter === "any" ? undefined : kistiFilter,
    }),
    [q, duesFilter, kistiFilter],
  );
  const searchOutJson = JSON.stringify(searchOut);
  const urlJson = JSON.stringify({
    q: urlSearch.q,
    dues: urlSearch.dues,
    kisti: urlSearch.kisti,
  });
  useEffect(() => {
    if (searchOutJson !== urlJson) {
      navigate({ to: "/customers", search: searchOut, replace: true });
    }
  }, [searchOutJson, urlJson, navigate, searchOut]);

  const shown = data.filter(
    (c) =>
      (!q || c.name.toLowerCase().includes(q.toLowerCase()) || c.phone.includes(q)) &&
      (duesFilter === "any" ||
        (duesFilter === "due"
          ? (dueByCustomer.get(c.id) ?? 0) > 0
          : (dueByCustomer.get(c.id) ?? 0) <= 0)) &&
      (kistiFilter === "any" || (kistiFilter === "yes" ? hasKisti.has(c.id) : !hasKisti.has(c.id))),
  );
  const filtersActive = [q, duesFilter !== "any", kistiFilter !== "any"].filter(Boolean).length;
  function clearAll() {
    setQ("");
    setDuesFilter("any");
    setKistiFilter("any");
  }
  function exportRows() {
    return shown.map((c) => ({
      Name: c.name,
      Phone: c.phone,
      NID: c.nid ?? "",
      Address: c.address ?? "",
      Branch: bname(c.branch_id),
      "Kisti due": dueByCustomer.get(c.id) ?? 0,
      "Has open kisti": hasKisti.has(c.id) ? "yes" : "no",
    }));
  }
  function exportCsv() {
    downloadCsv(exportRows(), `customers-${branch || "all"}.csv`);
  }
  const toggleExpand = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const bname = (id: string) => branches.find((b) => b.id === id)?.name ?? "";
  const hasCustomerRole =
    !!me && me.roles.some((r) => ["branch_manager", "sales", "accountant"].includes(r));
  const canManage = (c: { branch_id: string }) =>
    !!me && (me.canWriteHq || (me.branch_id === c.branch_id && hasCustomerRole));
  const showActions = !!me && (me.canWriteHq || hasCustomerRole);
  const canAdd =
    !!me &&
    (me.canWriteHq
      ? branch !== "all" || branches.length > 0
      : !!branch && branch !== "all" && me.branch_id === branch && hasCustomerRole);
  const addBranch = branch !== "all" ? branch : addBranchId;

  async function add() {
    if (!f.name.trim()) {
      toast.error("Enter a customer name");
      return;
    }
    if (!/^01\d{9}$/.test(f.phone)) {
      toast.error("Phone must be 11 digits starting with 01");
      return;
    }
    if (!addBranch) {
      toast.error("Choose a branch");
      return;
    }
    const { error } = await supabase.from("customers").insert({
      name: f.name.trim(),
      phone: f.phone,
      nid: f.nid.trim() || null,
      address: f.address.trim() || null,
      branch_id: addBranch,
    });
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Customer added");
    setF({ name: "", phone: "", nid: "", address: "" });
    qc.invalidateQueries({ queryKey: ["customers"] });
  }

  async function saveCustomer() {
    if (!editing) return;
    if (!editing.name.trim()) {
      toast.error("Enter a customer name");
      return;
    }
    if (!/^01\d{9}$/.test(editing.phone)) {
      toast.error("Phone must be 11 digits starting with 01");
      return;
    }
    const { error } = await supabase
      .from("customers")
      .update({
        name: editing.name.trim(),
        phone: editing.phone,
        nid: editing.nid.trim() || null,
        address: editing.address.trim() || null,
      })
      .eq("id", editing.id);
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Customer updated");
    setEditing(null);
    qc.invalidateQueries({ queryKey: ["customers"] });
  }

  async function deleteCustomer(customer: (typeof data)[number]) {
    if (
      !window.confirm(
        `Delete ${customer.name}? Customers with sales or installment history cannot be deleted.`,
      )
    )
      return;
    const { error } = await supabase.from("customers").delete().eq("id", customer.id);
    if (error) {
      toast.error(
        error.code === "23503"
          ? "This customer has transaction history. Edit the record instead."
          : error.message,
      );
      return;
    }
    toast.success("Customer deleted");
    qc.invalidateQueries({ queryKey: ["customers"] });
  }

  // The same filter controls render inline on desktop (inside the
  // collapsible panel) and inside the mobile FilterDrawer — one source
  // of truth, no duplicated filter logic.
  const renderFilterControls = () => (
    <div className="mb-3 flex flex-wrap items-end gap-2 rounded-md border bg-card/50 p-3">
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Search</Label>
        <Input
          placeholder={t("Search")}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          className="w-64 bg-card"
        />
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Dues</Label>
        <Select
          value={duesFilter}
          onValueChange={(v) => {
            if (isDuesFilter(v)) setDuesFilter(v);
          }}
        >
          <SelectTrigger className="w-40 bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any">All customers</SelectItem>
            <SelectItem value="due">Has dues</SelectItem>
            <SelectItem value="nodue">No dues</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Kisti</Label>
        <Select
          value={kistiFilter}
          onValueChange={(v) => {
            if (isKistiFilter(v)) setKistiFilter(v);
          }}
        >
          <SelectTrigger className="w-40 bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any">All customers</SelectItem>
            <SelectItem value="yes">Has open kisti</SelectItem>
            <SelectItem value="no">No open kisti</SelectItem>
          </SelectContent>
        </Select>
      </div>
    </div>
  );

  return (
    <div>
      <PageHeader title={t("Customers")}>
        <BranchPicker value={branch} onChange={setBranch} allowAll />
        <ServerRefreshButton
          queryKeys={[
            ["customers"],
            ["customer-dues"],
            ["customer-kisti-plans"],
            ["customer-kisti-rows"],
          ]}
        />
      </PageHeader>
      {canAdd && (
        <Card className="mb-4 flex flex-wrap items-end gap-2 p-4">
          {branch === "all" && (
            <div className="space-y-1">
              <Label className="text-xs">Branch</Label>
              <select
                className="w-48 rounded-md border bg-background px-2 py-2"
                value={addBranchId}
                onChange={(e) => setAddBranchId(e.target.value)}
              >
                <option value="">Choose…</option>
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          {(["name", "phone", "nid", "address"] as const).map((k) => (
            <div key={k} className="space-y-1">
              <Label className="text-xs">
                {k === "nid" ? "NID" : t(k.charAt(0).toUpperCase() + k.slice(1))}
              </Label>
              <Input
                className="w-48"
                placeholder={k === "nid" ? "NID" : t(k.charAt(0).toUpperCase() + k.slice(1))}
                value={f[k]}
                onChange={(e) => setF({ ...f, [k]: e.target.value })}
              />
            </div>
          ))}
          <Button onClick={add} disabled={!f.name.trim() || !f.phone || !addBranch}>
            {t("Add")}
          </Button>
        </Card>
      )}
      <Collapsible open={filtersOpen} onOpenChange={setFiltersOpen}>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <CollapsibleTrigger asChild>
            <Button variant="outline" size="sm" className="hidden md:inline-flex">
              <Filter className="mr-1 h-4 w-4" />
              {t("Filters")}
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
            {shown.length} of {data.length} {t("customers")}
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setExpanded(new Set(shown.map((c) => c.id)))}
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
            <RecordExportButtons title="Customer list" rows={exportRows()} />
            {filtersActive > 0 && (
              <Button variant="ghost" size="sm" onClick={clearAll}>
                <X className="mr-1 h-4 w-4" /> Clear all
              </Button>
            )}
          </div>
        </div>
        <CollapsibleContent>{renderFilterControls()}</CollapsibleContent>
      </Collapsible>
      {error && (
        <p
          role="alert"
          className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive"
        >
          Could not load customers: {error.message}
        </p>
      )}
      <Card>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-8" />
              <TableHead>{t("Name")}</TableHead>
              <TableHead>{t("Phone")}</TableHead>
              <TableHead>{t("Address")}</TableHead>
              <TableHead>{t("Branch")}</TableHead>
              <TableHead className="text-right">Kisti due</TableHead>
              {showActions && <TableHead />}
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((c) => (
              <Fragment key={c.id}>
                <TableRow>
                  <TableCell>
                    <button
                      type="button"
                      aria-label={expanded.has(c.id) ? "Collapse customer" : "Expand customer"}
                      onClick={() => toggleExpand(c.id)}
                      className="rounded p-1 text-muted-foreground hover:bg-muted"
                    >
                      <ChevronRight
                        className={`h-4 w-4 transition-transform ${expanded.has(c.id) ? "rotate-90" : ""}`}
                      />
                    </button>
                  </TableCell>
                  <TableCell className="font-medium">
                    <Link
                      to="/customers/$customerId"
                      params={{ customerId: c.id }}
                      className="text-primary hover:underline"
                    >
                      {c.name}
                    </Link>
                  </TableCell>
                  <TableCell>{c.phone}</TableCell>
                  <TableCell>{c.address}</TableCell>
                  <TableCell>{bname(c.branch_id)}</TableCell>
                  <TableCell className="text-right tabular">
                    {(dueByCustomer.get(c.id) ?? 0) > 0 ? (
                      <Badge variant="destructive">{taka(dueByCustomer.get(c.id) ?? 0)}</Badge>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  {showActions && (
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-2">
                        <Button size="sm" variant="outline" asChild>
                          <Link to="/customers/$customerId" params={{ customerId: c.id }}>
                            View
                          </Link>
                        </Button>
                        {canManage(c) && (
                          <>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                setEditing({
                                  id: c.id,
                                  name: c.name,
                                  phone: c.phone,
                                  nid: c.nid ?? "",
                                  address: c.address ?? "",
                                })
                              }
                            >
                              Edit
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="text-destructive"
                              onClick={() => deleteCustomer(c)}
                            >
                              Delete
                            </Button>
                          </>
                        )}
                      </div>
                    </TableCell>
                  )}
                </TableRow>
                {expanded.has(c.id) && (
                  <TableRow className="bg-muted/40">
                    <TableCell />
                    <TableCell colSpan={showActions ? 6 : 5} className="py-3">
                      <CustomerDetail customerId={c.id} />
                    </TableCell>
                  </TableRow>
                )}
              </Fragment>
            ))}
            {shown.length === 0 && (
              <TableRow>
                <TableCell
                  colSpan={showActions ? 7 : 6}
                  className="py-8 text-center text-muted-foreground"
                >
                  {error
                    ? "Could not load customers."
                    : data.length
                      ? "No customers match this search."
                      : "No customers yet."}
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
            <DialogTitle>Edit customer</DialogTitle>
            <DialogDescription>Update this customer's contact details.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {(["name", "phone", "nid", "address"] as const).map((field) => (
              <div key={field} className="space-y-1">
                <Label className="capitalize">{field}</Label>
                <Input
                  value={editing?.[field] ?? ""}
                  onChange={(e) =>
                    setEditing((current) =>
                      current ? { ...current, [field]: e.target.value } : current,
                    )
                  }
                />
              </div>
            ))}
            <Button
              className="w-full"
              disabled={!editing?.name.trim() || !editing.phone}
              onClick={saveCustomer}
            >
              Save changes
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Sales + kisti dues for one customer, loaded only when its row expands. */
function CustomerDetail({ customerId }: { customerId: string }) {
  const { data } = useQuery({
    queryKey: ["customer-expand", customerId],
    queryFn: async () => {
      const [sales, plans] = await Promise.all([
        fetchAllPages(
          supabase
            .from("sales")
            .select("id,invoice_no,created_at,total,paid,status")
            .eq("customer_id", customerId)
            .order("created_at", { ascending: false }),
        ),
        fetchAllPages(
          supabase.from("installment_plans").select("id").eq("customer_id", customerId),
        ),
      ]);
      const insts = plans.length
        ? await fetchAllPages(
            supabase
              .from("installments")
              .select("amount,paid_amount,due_date,cancelled")
              .in(
                "plan_id",
                plans.map((p) => p.id),
              ),
          )
        : [];
      return { sales, installments: insts };
    },
  });
  const sales = data?.sales ?? [];
  const installments = data?.installments ?? [];
  const today = localToday();
  const openKistis = installments.filter((i) => !i.cancelled);
  const kistiDue = openKistis.reduce(
    (a, i) => a + Math.max(0, Number(i.amount) - Number(i.paid_amount)),
    0,
  );
  const overdue = openKistis
    .filter((i) => i.due_date < today && Number(i.paid_amount) < Number(i.amount))
    .reduce((a, i) => a + (Number(i.amount) - Number(i.paid_amount)), 0);
  if (!data) return <p className="text-xs text-muted-foreground">Loading…</p>;
  return (
    <div className="grid gap-4 text-sm sm:grid-cols-2">
      <div>
        <div className="mb-1 text-xs font-semibold text-muted-foreground">Sales</div>
        {sales.length === 0 ? (
          <p className="text-xs text-muted-foreground">No sales yet.</p>
        ) : (
          <ul className="space-y-1">
            {sales.slice(0, 5).map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-x-2 text-xs">
                <Link
                  to="/receipt/$saleId"
                  params={{ saleId: s.id }}
                  className="font-mono text-primary hover:underline"
                >
                  {s.invoice_no}
                </Link>
                <span className="text-muted-foreground">
                  {new Date(s.created_at).toLocaleDateString()}
                </span>
                <span className="tabular">{taka(s.total)}</span>
                <span className="text-muted-foreground">paid {taka(s.paid)}</span>
                {s.status === "returned" && <Badge variant="destructive">Returned</Badge>}
              </li>
            ))}
            {sales.length > 5 && (
              <li className="text-xs text-muted-foreground">
                + {sales.length - 5} more — see the customer profile.
              </li>
            )}
          </ul>
        )}
      </div>
      <div>
        <div className="mb-1 text-xs font-semibold text-muted-foreground">Kisti dues</div>
        {openKistis.length === 0 ? (
          <p className="text-xs text-muted-foreground">No open kisti.</p>
        ) : (
          <dl className="space-y-1 text-xs">
            <div className="flex justify-between gap-4">
              <dt className="text-muted-foreground">Open kistis</dt>
              <dd className="tabular">{openKistis.length}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-muted-foreground">Due</dt>
              <dd className="tabular font-medium">{taka(kistiDue)}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-muted-foreground">Overdue</dt>
              <dd className="tabular">{taka(overdue)}</dd>
            </div>
          </dl>
        )}
      </div>
    </div>
  );
}
