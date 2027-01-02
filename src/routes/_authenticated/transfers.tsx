import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, ChevronRight, Download, Filter, X } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { PageHeader } from "@/components/BranchPicker";
import { productLabel, useBranches, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScanButton } from "@/components/BarcodeScanner";
import { Checkbox } from "@/components/ui/checkbox";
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
import { fetchAllPages } from "@/lib/paginated-query";
import { matchesImei } from "@/lib/imei";
import { downloadCsv } from "@/lib/csv";
import { RecordExportButtons } from "@/components/ListTools";
import { localDayEndIso, localDayStartIso, localToday } from "@/lib/date";
import { EntryDateField } from "@/components/EntryDateField";
import { applyEntryDate } from "@/lib/entry-date";
import { InternalTransferLedgerSection } from "@/components/InternalTransferLedgerSection";
import {
  receiveTransferWithExceptions,
  reverseReceivedTransfer,
} from "@/lib/internal-transfer-ledger";

export const Route = createFileRoute("/_authenticated/transfers")({
  head: () => ({ meta: [{ title: "Stock transfers — Dealer ERP" }] }),
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    q?: string | undefined;
    fromB?: string | undefined;
    toB?: string | undefined;
    status?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    // Prefill for the new-transfer form (linked from the IMEI detail page);
    // it does NOT filter the transfer list.
    imei?: string | undefined;
  } => ({
    q: typeof search["q"] === "string" ? search["q"] : undefined,
    fromB: typeof search["fromB"] === "string" ? search["fromB"] : undefined,
    toB: typeof search["toB"] === "string" ? search["toB"] : undefined,
    status: typeof search["status"] === "string" ? search["status"] : undefined,
    from: typeof search["from"] === "string" ? search["from"] : undefined,
    to: typeof search["to"] === "string" ? search["to"] : undefined,
    imei: typeof search["imei"] === "string" ? search["imei"] : undefined,
  }),
  component: Transfers,
});

function Transfers() {
  const urlSearch = Route.useSearch();
  const navigate = useNavigate();
  const { t } = useT();
  const { data: me } = useMe();
  const qc = useQueryClient();
  const { data: branches = [] } = useBranches();
  const [search, setSearch] = useState(urlSearch.q ?? "");
  const [statusFilter, setStatusFilter] = useState(urlSearch.status ?? "any");
  const [fromBranch, setFromBranch] = useState(urlSearch.fromB ?? "any");
  const [toBranch, setToBranch] = useState(urlSearch.toB ?? "any");
  const [from, setFrom] = useState(urlSearch.from ?? "");
  const [to, setTo] = useState(urlSearch.to ?? "");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [filtersOpen, setFiltersOpen] = useState(
    () => typeof window === "undefined" || window.innerWidth >= 768,
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [exceptionTransfer, setExceptionTransfer] = useState<string | null>(null);
  const [damagedSel, setDamagedSel] = useState<Set<string>>(new Set());
  const [lostSel, setLostSel] = useState<Set<string>>(new Set());
  const [exceptionNote, setExceptionNote] = useState("");
  const bname = (id: string) => branches.find((b) => b.id === id)?.name ?? "";

  // Shared link reopens the same filters: URL -> local state.
  useEffect(() => {
    setSearch(urlSearch.q ?? "");
    setStatusFilter(urlSearch.status ?? "any");
    setFromBranch(urlSearch.fromB ?? "any");
    setToBranch(urlSearch.toB ?? "any");
    setFrom(urlSearch.from ?? "");
    setTo(urlSearch.to ?? "");
  }, [urlSearch.q, urlSearch.status, urlSearch.fromB, urlSearch.toB, urlSearch.from, urlSearch.to]);

  // Local state -> URL, so a copied link reopens the same filters.
  const searchOut = useMemo(
    () => ({
      q: search || undefined,
      fromB: fromBranch === "any" ? undefined : fromBranch,
      toB: toBranch === "any" ? undefined : toBranch,
      status: statusFilter === "any" ? undefined : statusFilter,
      from: from || undefined,
      to: to || undefined,
      // Pass through: the new-transfer prefill param must survive filter edits.
      imei: urlSearch.imei,
    }),
    [search, fromBranch, toBranch, statusFilter, from, to, urlSearch.imei],
  );
  const searchOutJson = JSON.stringify(searchOut);
  const urlJson = JSON.stringify({
    q: urlSearch.q,
    fromB: urlSearch.fromB,
    toB: urlSearch.toB,
    status: urlSearch.status,
    from: urlSearch.from,
    to: urlSearch.to,
    imei: urlSearch.imei,
  });
  useEffect(() => {
    if (searchOutJson !== urlJson) {
      navigate({ to: "/transfers", search: searchOut, replace: true });
    }
  }, [searchOutJson, urlJson, navigate, searchOut]);

  const { data: list = [] } = useQuery({
    // Branch ends, status and dates live in the key, so changing a filter
    // refetches the filtered set instead of filtering stale cached rows.
    queryKey: ["transfers", fromBranch, toBranch, statusFilter, from, to],
    queryFn: async () => {
      let q = supabase
        .from("stock_transfers")
        .select(
          "*, transfer_items(id, item_id, inventory_items(imei, imei2, products(brand, model)))",
        )
        .order("created_at", { ascending: false });
      if (fromBranch !== "any") q = q.eq("from_branch_id", fromBranch);
      if (toBranch !== "any") q = q.eq("to_branch_id", toBranch);
      if (statusFilter !== "any") q = q.eq("status", statusFilter);
      if (from) q = q.gte("created_at", localDayStartIso(from));
      if (to) q = q.lte("created_at", localDayEndIso(to));
      return fetchAllPages(q, 1000, { tiebreaker: "id" });
    },
  });

  const busyRef = useRef(new Set<string>());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const acquireBusy = (key: string) => {
    if (busyRef.current.has(key)) return false;
    busyRef.current.add(key);
    setBusyKeys(new Set(busyRef.current));
    return true;
  };
  const releaseBusy = (key: string) => {
    busyRef.current.delete(key);
    setBusyKeys(new Set(busyRef.current));
  };

  async function receive(id: string) {
    if (!acquireBusy(`receive:${id}`)) return;
    try {
      const { error } = await supabase.rpc("receive_transfer", { _transfer: id });
      if (error) {
        toast.error(error.message);
        return;
      }
      toast.success("Stock received");
      qc.invalidateQueries({ queryKey: ["transfers"] });
      qc.invalidateQueries({ queryKey: ["inventory"] });
      qc.invalidateQueries({ queryKey: ["internal-transfer-ledger"] });
    } finally {
      releaseBusy(`receive:${id}`);
    }
  }

  async function cancel(id: string) {
    const reason = window.prompt("Why is this transfer being cancelled?");
    if (!reason?.trim()) return;
    if (!acquireBusy(`cancel:${id}`)) return;
    try {
      const { error } = await supabase.rpc("cancel_transfer", {
        _transfer: id,
        _reason: reason.trim(),
      });
      if (error) {
        toast.error(error.message);
        return;
      }
      toast.success("Transfer cancelled and stock returned to the source branch");
      qc.invalidateQueries({ queryKey: ["transfers"] });
      qc.invalidateQueries({ queryKey: ["inventory"] });
      qc.invalidateQueries({ queryKey: ["internal-transfer-ledger"] });
    } finally {
      releaseBusy(`cancel:${id}`);
    }
  }

  async function receiveWithExceptions(id: string) {
    if (!acquireBusy(`receive-ex:${id}`)) return;
    try {
      await receiveTransferWithExceptions(id, [...damagedSel], [...lostSel], exceptionNote);
      toast.success(t("Stock received with damaged / lost flagged"));
      setExceptionTransfer(null);
      setDamagedSel(new Set());
      setLostSel(new Set());
      setExceptionNote("");
      qc.invalidateQueries({ queryKey: ["transfers"] });
      qc.invalidateQueries({ queryKey: ["inventory"] });
      qc.invalidateQueries({ queryKey: ["internal-transfer-ledger"] });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      releaseBusy(`receive-ex:${id}`);
    }
  }

  async function reverseReceived(id: string) {
    const reason = window.prompt(t("Reason for reversing this received transfer"));
    if (!reason?.trim()) return;
    if (!acquireBusy(`reverse:${id}`)) return;
    try {
      await reverseReceivedTransfer(id, reason.trim());
      toast.success(t("Transfer reversed and stock returned to the source branch"));
      qc.invalidateQueries({ queryKey: ["transfers"] });
      qc.invalidateQueries({ queryKey: ["inventory"] });
      qc.invalidateQueries({ queryKey: ["internal-transfer-ledger"] });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      releaseBusy(`reverse:${id}`);
    }
  }

  const canReverse =
    !!me && me.roles.some((r) => ["super_admin", "dealer_admin", "dealer_manager"].includes(r));
  const exceptionRow = list.find((tr) => tr.id === exceptionTransfer);

  // The database lets an HQ admin, or a branch manager / sales / accountant of
  // that branch, receive the stock.
  const canReceive = (to: string) =>
    !!me &&
    (me.canWriteHq ||
      (me.branch_id === to &&
        me.roles.some((r) => ["branch_manager", "sales", "accountant"].includes(r))));
  const canCancel = (from: string) =>
    !!me && (me.canWriteHq || (me.branch_id === from && me.roles.includes("branch_manager")));
  const shown = list.filter(
    (tr) =>
      !search ||
      `${tr.transfer_no} ${bname(tr.from_branch_id)} ${bname(tr.to_branch_id)}`
        .toLowerCase()
        .includes(search.toLowerCase()),
  );
  const filtersActive = [
    search,
    fromBranch !== "any",
    toBranch !== "any",
    statusFilter !== "any",
    from,
    to,
  ].filter(Boolean).length;
  function clearAll() {
    setSearch("");
    setFromBranch("any");
    setToBranch("any");
    setStatusFilter("any");
    setFrom("");
    setTo("");
  }
  function exportRows() {
    return shown.flatMap((tr) =>
      tr.transfer_items.map((ti) => ({
        Transfer: tr.transfer_no,
        Date: new Date(tr.created_at).toLocaleDateString(),
        From: bname(tr.from_branch_id),
        To: bname(tr.to_branch_id),
        IMEI: ti.inventory_items?.imei ?? "",
        "IMEI 2": ti.inventory_items?.imei2 ?? "",
        Product: ti.inventory_items?.products
          ? `${ti.inventory_items.products.brand} ${ti.inventory_items.products.model}`
          : "",
        Status: tr.status,
        Received: tr.received_at ? new Date(tr.received_at).toLocaleDateString() : "",
        Note: tr.note ?? "",
      })),
    );
  }
  function exportCsv() {
    downloadCsv(exportRows(), `transfers-${from || "all"}-to-${to || "all"}.csv`);
  }
  const toggleExpand = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // The same filter controls render inline on desktop (inside the
  // collapsible panel) and inside the mobile FilterDrawer — one source
  // of truth, no duplicated filter logic.
  const renderFilterControls = () => (
    <div className="mb-3 flex flex-wrap items-end gap-2 rounded-md border bg-card/50 p-3">
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Search</Label>
        <Input
          className="w-64 bg-card"
          placeholder="Search transfer number or branch"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">From branch</Label>
        <Select value={fromBranch} onValueChange={setFromBranch}>
          <SelectTrigger className="w-44 bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any">All branches</SelectItem>
            {branches.map((b) => (
              <SelectItem key={b.id} value={b.id}>
                {b.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">To branch</Label>
        <Select value={toBranch} onValueChange={setToBranch}>
          <SelectTrigger className="w-44 bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any">All branches</SelectItem>
            {branches.map((b) => (
              <SelectItem key={b.id} value={b.id}>
                {b.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Status</Label>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-40 bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any">All statuses</SelectItem>
            <SelectItem value="in_transit">In transit</SelectItem>
            <SelectItem value="received">Received</SelectItem>
            <SelectItem value="cancelled">Cancelled</SelectItem>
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
      <PageHeader title={t("Transfers")}>
        <NewTransfer />
      </PageHeader>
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
            {shown.length} of {list.length} transfers
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setExpanded(new Set(shown.map((tr) => tr.id)))}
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
            <RecordExportButtons title="Transfers" rows={exportRows()} />
            {filtersActive > 0 && (
              <Button variant="ghost" size="sm" onClick={clearAll}>
                <X className="mr-1 h-4 w-4" /> Clear all
              </Button>
            )}
          </div>
        </div>
        <CollapsibleContent>{renderFilterControls()}</CollapsibleContent>
      </Collapsible>
      <Card>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-8" />
              <TableHead>No.</TableHead>
              <TableHead>From</TableHead>
              <TableHead>To</TableHead>
              <TableHead>Qty</TableHead>
              <TableHead>{t("Date")}</TableHead>
              <TableHead>{t("Status")}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((tr) => {
              const items = tr.transfer_items.map((ti) => ti.inventory_items).filter((i) => !!i);
              return (
                <Fragment key={tr.id}>
                  <TableRow>
                    <TableCell>
                      <button
                        type="button"
                        aria-label={expanded.has(tr.id) ? "Collapse transfer" : "Expand transfer"}
                        onClick={() => toggleExpand(tr.id)}
                        className="rounded p-1 text-muted-foreground hover:bg-muted"
                      >
                        <ChevronRight
                          className={`h-4 w-4 transition-transform ${expanded.has(tr.id) ? "rotate-90" : ""}`}
                        />
                      </button>
                    </TableCell>
                    <TableCell className="font-mono text-xs">{tr.transfer_no}</TableCell>
                    <TableCell>{bname(tr.from_branch_id)}</TableCell>
                    <TableCell>{bname(tr.to_branch_id)}</TableCell>
                    <TableCell>{tr.transfer_items.length}</TableCell>
                    <TableCell>{new Date(tr.created_at).toLocaleDateString()}</TableCell>
                    <TableCell>
                      <Badge
                        variant="outline"
                        className={
                          tr.status === "received" ? "bg-success/15 text-success" : "bg-warning/20"
                        }
                      >
                        {tr.status.replace("_", " ")}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      {tr.status === "in_transit" && canReceive(tr.to_branch_id) && (
                        <Button
                          size="sm"
                          disabled={busyKeys.has(`receive:${tr.id}`)}
                          onClick={() => void receive(tr.id)}
                        >
                          {t("Receive")}
                        </Button>
                      )}
                      {tr.status === "in_transit" && canReceive(tr.to_branch_id) && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setDamagedSel(new Set());
                            setLostSel(new Set());
                            setExceptionNote("");
                            setExceptionTransfer(tr.id);
                          }}
                        >
                          {t("Damaged / lost")}
                        </Button>
                      )}
                      {tr.status === "received" && canReverse && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busyKeys.has(`reverse:${tr.id}`)}
                          onClick={() => void reverseReceived(tr.id)}
                        >
                          {t("Reverse")}
                        </Button>
                      )}
                      {tr.status === "in_transit" && canCancel(tr.from_branch_id) && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busyKeys.has(`cancel:${tr.id}`)}
                          onClick={() => void cancel(tr.id)}
                        >
                          Cancel
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                  {expanded.has(tr.id) && (items.length > 0 || tr.note) && (
                    <TableRow className="bg-muted/40">
                      <TableCell />
                      <TableCell colSpan={7} className="py-2 text-xs">
                        {items.length > 0 && (
                          <div>
                            <span className="text-muted-foreground">Items: </span>
                            {items.map((i, idx) => (
                              <span key={i.imei}>
                                {idx > 0 && ", "}
                                <Link
                                  to="/imei/$imei"
                                  params={{ imei: i.imei }}
                                  className="font-mono text-primary hover:underline"
                                >
                                  {i.imei}
                                </Link>
                                {i.imei2 ? (
                                  <>
                                    {" / "}
                                    <Link
                                      to="/imei/$imei"
                                      params={{ imei: i.imei2! }}
                                      className="font-mono text-primary hover:underline"
                                    >
                                      {i.imei2}
                                    </Link>
                                  </>
                                ) : (
                                  ""
                                )}
                                {i.products ? ` (${i.products.brand} ${i.products.model})` : ""}
                              </span>
                            ))}
                          </div>
                        )}
                        {tr.note && <div className="text-muted-foreground">Note: {tr.note}</div>}
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
              );
            })}
            {shown.length === 0 && (
              <TableRow>
                <TableCell colSpan={8} className="py-8 text-center text-muted-foreground">
                  {list.length ? "No transfers match these filters." : "No transfers yet."}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
      <InternalTransferLedgerSection />
      {exceptionRow && (
        <Dialog open onOpenChange={() => setExceptionTransfer(null)}>
          <DialogContent className="max-w-2xl">
            <DialogHeader>
              <DialogTitle>
                {t("Receive with damaged / lost")} — {exceptionRow.transfer_no}
              </DialogTitle>
              <DialogDescription>
                {t(
                  "Tick damaged or lost phones. They are flagged and excluded from what this shop owes until an admin resolves them.",
                )}
              </DialogDescription>
            </DialogHeader>
            <div className="max-h-72 overflow-y-auto rounded-md border">
              {exceptionRow.transfer_items.map((ti) => (
                <div
                  key={ti.id}
                  className="flex items-center gap-3 border-b px-3 py-2 text-sm last:border-0"
                >
                  <span className="font-mono text-xs">
                    {ti.inventory_items?.imei ?? ti.item_id}
                  </span>
                  <span className="text-muted-foreground">
                    {ti.inventory_items?.products
                      ? `${ti.inventory_items.products.brand} ${ti.inventory_items.products.model}`
                      : ""}
                  </span>
                  <label className="ml-auto flex items-center gap-1 text-xs">
                    <Checkbox
                      checked={damagedSel.has(ti.item_id)}
                      onCheckedChange={(c) =>
                        setDamagedSel((prev) => {
                          const next = new Set(prev);
                          if (c) {
                            next.add(ti.item_id);
                            setLostSel((l) => {
                              const nl = new Set(l);
                              nl.delete(ti.item_id);
                              return nl;
                            });
                          } else next.delete(ti.item_id);
                          return next;
                        })
                      }
                    />
                    {t("Damaged")}
                  </label>
                  <label className="flex items-center gap-1 text-xs">
                    <Checkbox
                      checked={lostSel.has(ti.item_id)}
                      onCheckedChange={(c) =>
                        setLostSel((prev) => {
                          const next = new Set(prev);
                          if (c) {
                            next.add(ti.item_id);
                            setDamagedSel((d) => {
                              const nd = new Set(d);
                              nd.delete(ti.item_id);
                              return nd;
                            });
                          } else next.delete(ti.item_id);
                          return next;
                        })
                      }
                    />
                    {t("Lost")}
                  </label>
                </div>
              ))}
            </div>
            <Input
              placeholder={t("Note (required when damaged / lost is ticked)")}
              value={exceptionNote}
              onChange={(e) => setExceptionNote(e.target.value)}
            />
            <Button
              disabled={
                busyKeys.has(`receive-ex:${exceptionRow.id}`) ||
                ((damagedSel.size > 0 || lostSel.size > 0) && !exceptionNote.trim())
              }
              onClick={() => void receiveWithExceptions(exceptionRow.id)}
            >
              {t("Receive")}
            </Button>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

function NewTransfer() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const { data: branches = [] } = useBranches();
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [note, setNote] = useState("");
  const [q, setQ] = useState("");
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [entryDate, setEntryDate] = useState(() => localToday());
  const [entryReason, setEntryReason] = useState("");
  const fromOptions = me?.canWriteHq ? branches : branches.filter((b) => b.id === me?.branch_id);
  // Prefill from ?imei=… (linked from the IMEI detail page): look the item up
  // once, open this dialog with its branch as the source, and pre-pick it.
  const urlSearch = Route.useSearch();
  const [seededImei, setSeededImei] = useState<string | null>(null);
  const [pendingPickId, setPendingPickId] = useState<string | null>(null);
  useEffect(() => {
    const code = urlSearch.imei;
    if (!code || seededImei === code || !me) return;
    setSeededImei(code);
    void (async () => {
      let row: { id: string; branch_id: string; status: string } | null;
      try {
        const byImei = await supabase
          .from("inventory_items")
          .select("id, branch_id, status")
          .eq("imei", code)
          .limit(1)
          .maybeSingle();
        if (byImei.error) throw byImei.error;
        row = byImei.data;
        if (!row) {
          const byImei2 = await supabase
            .from("inventory_items")
            .select("id, branch_id, status")
            .eq("imei2", code)
            .limit(1)
            .maybeSingle();
          if (byImei2.error) throw byImei2.error;
          row = byImei2.data;
        }
      } catch (e) {
        // Surface it and un-seed so navigating here again retries, instead
        // of an unhandled rejection and a silently unopened dialog.
        toast.error(e instanceof Error ? e.message : "Could not look up this IMEI");
        setSeededImei(null);
        return;
      }
      if (!row) {
        toast.error("IMEI not found");
        return;
      }
      if (row.status !== "in_stock") {
        toast.error("IMEI not in stock");
        return;
      }
      if (!me.canWriteHq && row.branch_id !== me.branch_id) {
        toast.error("IMEI is not in your branch");
        return;
      }
      setSel(new Set());
      setFrom(row.branch_id);
      setPendingPickId(row.id);
      setQ(code);
      setOpen(true);
    })();
  }, [urlSearch.imei, seededImei, me]);

  const { data: items = [] } = useQuery({
    queryKey: ["inventory", from, "in_stock", "transfer"],
    enabled: !!from,
    queryFn: async () => {
      return fetchAllPages(
        supabase
          .from("inventory_items")
          .select("id,imei,imei2,products(brand,model,variant)")
          .eq("branch_id", from)
          .eq("status", "in_stock")
          .order("created_at", { ascending: true }),
        1000,
        { tiebreaker: "id" },
      );
    },
  });
  const shown = items.filter(
    (i) =>
      !q ||
      i.imei.includes(q) ||
      (i.imei2 ?? "").includes(q) ||
      productLabel(i.products).toLowerCase().includes(q.toLowerCase()),
  );

  // The stock list loads after `from` is set — pick the seeded item then.
  useEffect(() => {
    if (!pendingPickId) return;
    const hit = items.find((i) => i.id === pendingPickId);
    if (hit) {
      setSel((s) => new Set(s).add(hit.id));
      setPendingPickId(null);
      toast.success(hit.imei);
    }
  }, [items, pendingPickId]);

  const findByCode = (code: string) => {
    const c = code.trim();
    return items.find((i) => matchesImei(i.imei, c) || matchesImei(i.imei2, c));
  };
  function pick(code: string) {
    const hit = findByCode(code);
    if (hit) {
      setSel((s) => new Set(s).add(hit.id));
      setQ("");
      toast.success(hit.imei);
    } else toast.error("IMEI not in stock at this branch");
  }
  function onScan(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== "Enter") return;
    const hit = findByCode(q);
    if (hit) {
      setSel((s) => new Set(s).add(hit.id));
      setQ("");
    } else toast.error("IMEI not in stock at this branch");
  }

  async function submit() {
    if (busy) return;
    setBusy(true);
    try {
      const { data: transferId, error } = await supabase.rpc("create_transfer", {
        _from: from,
        _to: to,
        _item_ids: [...sel],
        _note: note.trim(),
      });
      if (error) {
        toast.error(error.message);
        return;
      }
      try {
        await applyEntryDate("transfer", transferId, entryDate, entryReason);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e));
      }
      toast.success(`${sel.size} items sent`);
      setSel(new Set());
      setQ("");
      setNote("");
      setFrom("");
      setTo("");
      setOpen(false);
      qc.invalidateQueries({ queryKey: ["transfers"] });
      qc.invalidateQueries({ queryKey: ["inventory"] });
    } finally {
      setBusy(false);
    }
  }

  // An auditor only reads; everyone else the database lets move stock may send it.
  if (!me || me.roles.every((r) => r === "auditor")) return null;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button>{t("New transfer")}</Button>
      </DialogTrigger>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("New transfer")}</DialogTitle>
          <DialogDescription>
            Pick the source and destination showroom, then scan the IMEIs to send.
          </DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-2">
          <Select
            value={from}
            onValueChange={(v) => {
              setFrom(v);
              // The destination must differ from the source — clear it so the
              // database never rejects the transfer with "must differ".
              setTo("");
              setSel(new Set());
            }}
          >
            <SelectTrigger aria-label="Source branch">
              <SelectValue placeholder="From" />
            </SelectTrigger>
            <SelectContent>
              {fromOptions.map((b) => (
                <SelectItem key={b.id} value={b.id}>
                  {b.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={to} onValueChange={setTo}>
            <SelectTrigger aria-label="Destination branch">
              <SelectValue placeholder="To" />
            </SelectTrigger>
            <SelectContent>
              {branches
                .filter((b) => b.id !== from)
                .map((b) => (
                  <SelectItem key={b.id} value={b.id}>
                    {b.name}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="transfer-note" className="text-xs">
            Note
          </Label>
          <Input
            id="transfer-note"
            placeholder="Reason or instructions for the receiving showroom (optional)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
        <div className="flex gap-2">
          <Input
            aria-label={t("Scan or type IMEI")}
            placeholder={t("Scan or type IMEI")}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onScan}
          />
          <ScanButton continuous onScan={pick} />
        </div>
        <div className="max-h-72 overflow-y-auto rounded-md border">
          {shown.map((i) => (
            <label
              key={i.id}
              className="flex cursor-pointer items-center gap-3 border-b px-3 py-2 text-sm last:border-0 hover:bg-muted"
            >
              <Checkbox
                checked={sel.has(i.id)}
                onCheckedChange={(c) => {
                  setSel((prev) => {
                    const n = new Set(prev);
                    if (c) n.add(i.id);
                    else n.delete(i.id);
                    return n;
                  });
                }}
              />
              <span className="font-mono text-xs">{i.imei}</span>
              <span className="text-muted-foreground">{productLabel(i.products)}</span>
            </label>
          ))}
          {from && shown.length === 0 && (
            <div className="p-4 text-center text-sm text-muted-foreground">No stock</div>
          )}
        </div>
        <EntryDateField
          value={entryDate}
          onChange={setEntryDate}
          reason={entryReason}
          onReasonChange={setEntryReason}
          id="transfer-entry-date"
        />
        <Button disabled={busy || !from || !to || sel.size === 0} onClick={submit}>
          Send {sel.size} items
        </Button>
      </DialogContent>
    </Dialog>
  );
}
