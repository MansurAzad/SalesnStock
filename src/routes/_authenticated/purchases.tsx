import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Download, Filter, RefreshCw, X } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
import { ButtonPhonePurchaseCard } from "@/components/ButtonPhoneSaleCards";
import { canSeeButtonPhoneSection } from "@/lib/button-phone";
import { EntryDateField } from "@/components/EntryDateField";
import { applyEntryDate } from "@/lib/entry-date";
import { localToday } from "@/lib/date";
import { ScanButton } from "@/components/BarcodeScanner";
import { PurchaseOrders } from "@/components/PurchaseOrders";
import { PurchaseDetailButton } from "@/components/SalePurchaseDetail";
import { productLabel, taka, useBranches, useMe, useProducts, useSettings } from "@/lib/erp";
import { findBlockingImeiRow, matchesImei } from "@/lib/imei";
import { canSeeCost, useProductCosts } from "@/lib/cost";
import { parsePurchaseImeiRows, validatePurchaseImeiRows } from "@/lib/purchase-imei";
import { isPaidDeleteRefusal, paidAmountFromRefusal } from "@/lib/force-delete";
import { useT } from "@/lib/i18n";
import { EXPENSE_METHODS, methodLabel } from "@/lib/payment-methods";
import { askDeleteReason, invalidateAfterCrud, isSuperAdmin } from "@/lib/full-crud-phase1";
import {
  deletePurchasePayment,
  isDeletablePurchasePayment,
  isEditablePurchasePayment,
} from "@/lib/full-crud-phase2";
import {
  EditPurchaseDialog,
  EditPurchasePaymentDialog,
  type PurchaseEntry,
  type PurchasePaymentEntry,
} from "@/components/FullCrudDialogs";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { FilterDrawer } from "@/components/FilterDrawer";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { fetchAllPages } from "@/lib/paginated-query";
import { useDebouncedValue } from "@/lib/use-debounced-value";
import { FilterChips, type FilterChip } from "@/components/FilterChips";
import { Highlight } from "@/components/Highlight";
import {
  deleteSavedFilter,
  listSavedFilters,
  saveFilter,
  type SavedFilter,
} from "@/lib/saved-filters";
import { useSearchShortcuts } from "@/lib/search-shortcuts";
import { downloadCsv } from "@/lib/csv";
import { RecordExportButtons } from "@/components/ListTools";
import { SupplierAccountsSection } from "@/components/SupplierAccountsSection";
import { deleteSupplierRpc, upsertSupplier, type Supplier } from "@/lib/supplier-accounts";
import { localDayEndIso, localDayStartIso } from "@/lib/date";
import {
  MONEY_CACHE_TTL_MS,
  invalidateMoneyQueries,
  invalidateQueryRoots,
} from "@/lib/query-invalidation";

const HISTORY_STATUSES = ["any", "paid", "partial", "unpaid"] as const;
type HistoryStatus = (typeof HISTORY_STATUSES)[number];

/** The purchase-history filter state, as stored by a saved filter set. */
type PurchasesFilters = {
  search: string;
  supplier: string;
  status: HistoryStatus;
  from: string;
  to: string;
  po: string;
};

function isHistoryStatus(value: unknown): value is HistoryStatus {
  return typeof value === "string" && (HISTORY_STATUSES as readonly string[]).includes(value);
}

export const Route = createFileRoute("/_authenticated/purchases")({
  head: () => ({
    meta: [
      { title: "Purchases & suppliers — Dealer ERP" },
      {
        name: "description",
        content: "Receive IMEI stock from suppliers, track supplier dues, payments and returns.",
      },
    ],
  }),
  // History-tab filters live in the URL so a shared link reopens the same view.
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    hq?: string | undefined;
    hsupplier?: string | undefined;
    hstatus?: HistoryStatus | undefined;
    hfrom?: string | undefined;
    hto?: string | undefined;
    hpo?: string | undefined;
  } => ({
    hq: typeof search["hq"] === "string" ? search["hq"] : undefined,
    hsupplier: typeof search["hsupplier"] === "string" ? search["hsupplier"] : undefined,
    hstatus: isHistoryStatus(search["hstatus"]) ? search["hstatus"] : undefined,
    hfrom: typeof search["hfrom"] === "string" ? search["hfrom"] : undefined,
    hto: typeof search["hto"] === "string" ? search["hto"] : undefined,
    hpo: typeof search["hpo"] === "string" ? search["hpo"] : undefined,
  }),
  component: Purchases,
});

function Purchases() {
  const [branch, setBranch] = useState("");
  const { data: me } = useMe();
  const { data: branches = [] } = useBranches();
  const { t } = useT();
  const qc = useQueryClient();

  return (
    <div>
      <PageHeader title="Purchases">
        <BranchPicker value={branch} onChange={setBranch} allowAll />
        <Button
          variant="outline"
          size="sm"
          title={t("Refresh from server")}
          onClick={() =>
            // Every query this page renders: history + order tabs + receive
            // (products/suppliers) + supplier dues. The purchase-order-*
            // queries live in components/PurchaseOrders.tsx; they are
            // invalidated here by key, not by owning their definition.
            void invalidateQueryRoots(qc, [
              "purchases",
              "purchase-orders",
              "purchase-order-receipts",
              "purchase-order-items",
              "purchase-order-products",
              "purchase-payments",
              "suppliers",
              "supplier-dues",
              "products",
            ])
          }
        >
          <RefreshCw className="mr-1 h-4 w-4" />
          {t("Refresh")}
        </Button>
      </PageHeader>
      <Tabs defaultValue="orders">
        <TabsList>
          <TabsTrigger value="orders">{t("Purchase orders")}</TabsTrigger>
          {me?.canWriteHq && <TabsTrigger value="receive">{t("Direct goods receive")}</TabsTrigger>}
          {canSeeButtonPhoneSection(me?.roles, me?.branch_id, branches) && (
            <TabsTrigger value="button-phone">{t("Button phone (IMEI ছাড়া)")}</TabsTrigger>
          )}
          <TabsTrigger value="history">History & dues</TabsTrigger>
          <TabsTrigger value="suppliers">Suppliers</TabsTrigger>
        </TabsList>
        <TabsContent value="orders">
          <PurchaseOrders branch={branch} />
        </TabsContent>
        <TabsContent value="receive">
          <Receive branch={branch} />
        </TabsContent>
        {canSeeButtonPhoneSection(me?.roles, me?.branch_id, branches) && (
          <TabsContent value="button-phone">
            <ButtonPhonePurchaseCard />
          </TabsContent>
        )}
        <TabsContent value="history">
          <History branch={branch} />
        </TabsContent>
        <TabsContent value="suppliers">
          <Suppliers branch={branch} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function useSuppliers() {
  return useQuery({
    queryKey: ["suppliers"],
    queryFn: async () =>
      fetchAllPages(supabase.from("suppliers").select("*").order("name"), 1000, {
        tiebreaker: "id",
      }),
  });
}

function Receive({ branch }: { branch: string }) {
  const qc = useQueryClient();
  const { data: me } = useMe();
  const { data: suppliers = [] } = useSuppliers();
  const { data: products = [] } = useProducts();
  const [supplier, setSupplier] = useState("");
  const [product, setProduct] = useState("");
  const [cost, setCost] = useState("");
  const [imeis, setImeis] = useState("");
  const [invoice, setInvoice] = useState("");
  const [paid, setPaid] = useState("0");
  const [method, setMethod] = useState("cash");
  const [note, setNote] = useState("");
  const [entryDate, setEntryDate] = useState(() => localToday());
  const [entryReason, setEntryReason] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const canReceive = !!me?.canWriteHq && !!branch && branch !== "all";
  // Each line: IMEI[,IMEI2][,cost] — lets staff paste from Excel/CSV.
  // Shared parser + validator: IMEI2 is Luhn-checked too, and any code
  // repeated anywhere in the paste (IMEI or IMEI2) is rejected up front.
  const lines = parsePurchaseImeiRows(imeis, Number(cost || 0));
  const problems = validatePurchaseImeiRows(lines);
  const total = lines.reduce((s, l) => s + l.cost, 0);
  const sel = products.find((p) => p.id === product);
  // Dealer price from the product_costs RPC (0091), can_see_cost only.
  // Direct receipt is HQ-only (canReceive), so this normally resolves;
  // for anyone else the prefill and the price line simply do not appear.
  const seeCost = canSeeCost(me?.roles);
  const { data: productCosts } = useProductCosts(
    products.map((p) => p.id),
    seeCost,
  );

  async function save() {
    if (!canReceive) {
      toast.error("Choose a branch you are allowed to purchase for");
      return;
    }
    if (!supplier || !product) {
      toast.error("Choose a supplier and a product");
      return;
    }
    if (!lines.length) {
      toast.error("Add at least one IMEI");
      return;
    }
    if (problems.length) {
      toast.error(problems[0]);
      return;
    }
    const paidNow = Number(paid || 0);
    if (!Number.isFinite(paidNow) || paidNow < 0) {
      toast.error("Paid amount must be zero or more");
      return;
    }
    if (lines.some((l) => !Number.isFinite(l.cost))) {
      toast.error("A cost in the pasted rows is not a number");
      return;
    }
    if (lines.some((l) => l.cost < 0)) {
      toast.error("Unit cost must be zero or more");
      return;
    }
    if (paidNow > total) {
      toast.error("Paid amount cannot be more than the total cost");
      return;
    }
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const codes = [...new Set(lines.flatMap((line) => [line.imei, line.imei2].filter(Boolean)))];
      // Targeted existence check for just the pasted codes (both IMEI
      // columns), chunked — not the whole branch inventory. Codes are
      // validated digits-only above, so interpolating them is safe.
      const existingItems: { imei: string; imei2: string | null; status: string | null }[] = [];
      for (let i = 0; i < codes.length; i += 40) {
        const chunk = codes.slice(i, i + 40).join(",");
        const rows = await fetchAllPages(
          supabase
            .from("inventory_items")
            .select("id,imei,imei2,status")
            .eq("branch_id", branch)
            .or(`imei.in.(${chunk}),imei2.in.(${chunk})`),
          1000,
          { tiebreaker: "id" },
        );
        existingItems.push(...rows);
      }
      // A 'returned' or 'damaged' row frees its IMEI for re-purchase
      // (0048 / 0055 reuse the row); any other live row blocks. The
      // server is the final guard.
      const existingCodes = existingItems.flatMap((row) => [
        { imei: row.imei, status: row.status },
        ...(row.imei2 ? [{ imei: row.imei2, status: row.status }] : []),
      ]);
      const matchedExisting = codes
        .map((imei) => findBlockingImeiRow(existingCodes, imei))
        .find((row) => row !== null);
      if (matchedExisting) {
        toast.error(`IMEI ${matchedExisting.imei} is already in branch inventory`);
        return;
      }
      const { data: purchaseId, error } = await supabase.rpc("create_purchase", {
        _supplier: supplier,
        _branch: branch,
        _invoice: invoice,
        _paid: paidNow,
        _method: method,
        _note: note.trim(),
        _items: lines.map((l) => ({
          product_id: product,
          imei: l.imei,
          imei2: l.imei2,
          cost: l.cost,
        })),
      });
      if (error) {
        toast.error(error.message);
        return;
      }
      await applyEntryDate("purchase", purchaseId as unknown as string, entryDate, entryReason);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not save the purchase");
      return;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
    toast.success(`${lines.length} items received`);
    setImeis("");
    setInvoice("");
    setPaid("0");
    setNote("");
    qc.invalidateQueries();
  }

  if (!canReceive)
    return (
      <Card className="p-6 text-sm text-muted-foreground">
        Direct goods receipt is restricted to HQ. Branch purchases must be received against an
        approved purchase order.
      </Card>
    );

  return (
    <Card className="grid gap-3 p-4 md:grid-cols-2">
      <div className="space-y-2">
        <Label>Supplier</Label>
        <select
          className="w-full rounded-md border bg-background px-2 py-2"
          value={supplier}
          onChange={(e) => setSupplier(e.target.value)}
        >
          <option value="">Choose…</option>
          {suppliers.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <Label>Product</Label>
        <select
          className="w-full rounded-md border bg-background px-2 py-2"
          value={product}
          onChange={(e) => {
            setProduct(e.target.value);
            const dealerPrice = productCosts?.get(e.target.value);
            if (dealerPrice !== undefined) setCost(String(dealerPrice));
          }}
        >
          <option value="">Choose…</option>
          {products.map((p) => (
            <option key={p.id} value={p.id}>
              {productLabel(p)}
            </option>
          ))}
        </select>
        {sel && (
          <p className="text-xs text-muted-foreground">
            {seeCost && productCosts?.get(sel.id) !== undefined
              ? `Dealer price (price list) ${taka(productCosts.get(sel.id))} · `
              : ""}
            Retail price {taka(sel.sale_price)}
          </p>
        )}
        <div className="grid grid-cols-2 gap-2">
          <div>
            <Label>Unit cost ৳</Label>
            <Input type="number" value={cost} onChange={(e) => setCost(e.target.value)} />
          </div>
          <div>
            <Label>Supplier invoice no.</Label>
            <Input value={invoice} onChange={(e) => setInvoice(e.target.value)} />
          </div>
          <div>
            <Label>Paid now ৳</Label>
            <Input type="number" value={paid} onChange={(e) => setPaid(e.target.value)} />
          </div>
          <div>
            <Label>Method</Label>
            <select
              className="w-full rounded-md border bg-background px-2 py-2"
              value={method}
              onChange={(e) => setMethod(e.target.value)}
            >
              {EXPENSE_METHODS.map((m) => (
                <option key={m} value={m}>
                  {methodLabel(m)}
                </option>
              ))}
            </select>
          </div>
          <div className="col-span-2">
            <EntryDateField
              value={entryDate}
              onChange={setEntryDate}
              reason={entryReason}
              onReasonChange={setEntryReason}
              id="purchase-entry-date"
            />
          </div>
          <div className="col-span-2">
            <Label htmlFor="purchase-note">Note</Label>
            <Input
              id="purchase-note"
              placeholder="Optional note about this purchase"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
        </div>
      </div>
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label>IMEIs (one per line; or paste from Excel: IMEI, IMEI2, cost)</Label>
          <ScanButton
            continuous
            onScan={(c) =>
              setImeis((v) => {
                const alreadyScanned = v
                  .split(/\n/)
                  .some((line) => matchesImei(line.trim().split(/[,\t;]/)[0] ?? "", c));
                if (alreadyScanned) {
                  toast.error("This IMEI has already been scanned");
                  return v;
                }
                return v ? v + "\n" + c : c;
              })
            }
          />
        </div>
        <Textarea
          rows={9}
          className="font-mono text-xs"
          value={imeis}
          onChange={(e) => setImeis(e.target.value)}
        />
        <p className="text-sm">
          {lines.length} items · Total {taka(total)} · Due{" "}
          {taka(Math.max(0, total - Number(paid || 0)))}
        </p>
        {problems.length > 0 && <p className="text-xs text-destructive">{problems.join("; ")}</p>}
        <Button
          className="w-full"
          disabled={
            busy || !canReceive || !supplier || !product || !lines.length || problems.length > 0
          }
          onClick={save}
        >
          Receive stock
        </Button>
      </div>
    </Card>
  );
}

function History({ branch }: { branch: string }) {
  const { t } = useT();
  const urlSearch = Route.useSearch();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const { data: settings } = useSettings();
  const { data: branches = [] } = useBranches();
  const { data: suppliers = [] } = useSuppliers();
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState(urlSearch.hq ?? "");
  const [supplierFilter, setSupplierFilter] = useState(urlSearch.hsupplier ?? "any");
  const [statusFilter, setStatusFilter] = useState<HistoryStatus>(urlSearch.hstatus ?? "any");
  const [from, setFrom] = useState(urlSearch.hfrom ?? "");
  const [to, setTo] = useState(urlSearch.hto ?? "");
  const [poNo, setPoNo] = useState(urlSearch.hpo ?? "");
  // "/" focuses the search box (shared shortcut helper); typing is debounced
  // so the list filters 300ms after the last keystroke.
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  useSearchShortcuts({ inputRef: searchInputRef });
  const debouncedSearch = useDebouncedValue(search, 300);
  // Saved filter sets (localStorage, loaded after mount to avoid SSR mismatch).
  const [savedName, setSavedName] = useState("");
  const [savedTick, setSavedTick] = useState(0);
  const [savedFilters, setSavedFilters] = useState<SavedFilter<PurchasesFilters>[]>([]);
  useEffect(() => {
    setSavedFilters(listSavedFilters<PurchasesFilters>("purchases"));
  }, [savedTick]);
  const [filtersOpen, setFiltersOpen] = useState(
    () => typeof window === "undefined" || window.innerWidth >= 768,
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [paying, setPaying] = useState<{ id: string; amount: string; due: number } | null>(null);
  const [payingBusy, setPayingBusy] = useState(false);
  const payingBusyRef = useRef(false);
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
  const [payMethod, setPayMethod] = useState("cash");
  const [payEntryDate, setPayEntryDate] = useState(() => localToday());
  const [payEntryReason, setPayEntryReason] = useState("");
  // Full-CRUD Phase 2 (0074): Super Admin-only purchase + payment edit.
  const isSuperAdminUser = isSuperAdmin(me);
  const [editingPurchase, setEditingPurchase] = useState<PurchaseEntry | null>(null);
  // M-4 force-delete dialog (migration 0053): delete_purchase refuses a
  // paid purchase unless _force_paid is passed. The refusal opens this
  // in-app dialog (never window.confirm) showing the paid amount;
  // confirming retries the same delete with _force_paid: true.
  const [forceDeletePurchase, setForceDeletePurchase] = useState<{
    id: string;
    supplier_invoice: string | null;
    paid: number;
    reason: string;
  } | null>(null);
  const [forceDeleting, setForceDeleting] = useState(false);

  // Shared link reopens the same filters: URL -> local state.
  useEffect(() => {
    setSearch(urlSearch.hq ?? "");
    setSupplierFilter(urlSearch.hsupplier ?? "any");
    setStatusFilter(urlSearch.hstatus ?? "any");
    setFrom(urlSearch.hfrom ?? "");
    setTo(urlSearch.hto ?? "");
    setPoNo(urlSearch.hpo ?? "");
  }, [
    urlSearch.hq,
    urlSearch.hsupplier,
    urlSearch.hstatus,
    urlSearch.hfrom,
    urlSearch.hto,
    urlSearch.hpo,
  ]);

  // Local state -> URL, so a copied link reopens the same filters.
  const searchOut = useMemo(
    () => ({
      hq: search || undefined,
      hsupplier: supplierFilter === "any" ? undefined : supplierFilter,
      hstatus: statusFilter === "any" ? undefined : statusFilter,
      hfrom: from || undefined,
      hto: to || undefined,
      hpo: poNo || undefined,
    }),
    [search, supplierFilter, statusFilter, from, to, poNo],
  );
  const searchOutJson = JSON.stringify(searchOut);
  const urlJson = JSON.stringify({
    hq: urlSearch.hq,
    hsupplier: urlSearch.hsupplier,
    hstatus: urlSearch.hstatus,
    hfrom: urlSearch.hfrom,
    hto: urlSearch.hto,
    hpo: urlSearch.hpo,
  });
  useEffect(() => {
    if (searchOutJson !== urlJson) {
      navigate({ to: "/purchases", search: searchOut, replace: true });
    }
  }, [searchOutJson, urlJson, navigate, searchOut]);

  const { data = [], error } = useQuery({
    // Supplier, dates and PO number live in the key, so changing a filter
    // refetches the filtered set instead of filtering stale cached rows.
    queryKey: ["purchases", branch, supplierFilter, from, to, poNo],
    // H-1: money lists live at most a day in cache (see query-invalidation.ts).
    gcTime: MONEY_CACHE_TTL_MS,
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase
        .from("purchases")
        .select(
          "*, suppliers(name), purchase_items(id, cost, returned, product_id, qty, products(brand,model,variant), inventory_items(imei, status, products(brand,model,variant)))",
        )
        .order("created_at", { ascending: false });
      if (branch !== "all") q = q.eq("branch_id", branch);
      if (supplierFilter !== "any") q = q.eq("supplier_id", supplierFilter);
      if (from) q = q.gte("created_at", localDayStartIso(from));
      if (to) q = q.lte("created_at", localDayEndIso(to));
      if (poNo) q = q.ilike("supplier_invoice", `%${poNo}%`);
      return fetchAllPages(q, 1000, { tiebreaker: "id" });
    },
  });
  const canActOn = (p: { branch_id: string }) =>
    !!me &&
    (me.canWriteHq ||
      (me.branch_id === p.branch_id && me.roles.includes("branch_manager")) ||
      (!!settings?.allow_staff_purchasing &&
        me.branch_id === p.branch_id &&
        me.roles.some((role) => ["branch_manager", "sales", "accountant"].includes(role))));
  const due = (p: { total: number; returned: number; paid: number }) =>
    Number(p.total) - Number(p.returned) - Number(p.paid);
  const totalDue = data.reduce((s, p) => s + due(p), 0);
  const paymentStatus = (p: { total: number; returned: number; paid: number }) => {
    const d = due(p);
    if (d <= 0) return "paid";
    if (Number(p.paid) > 0) return "partial";
    return "unpaid";
  };
  const shown = data.filter(
    (p) =>
      (!debouncedSearch ||
        [
          p.supplier_invoice,
          p.suppliers?.name,
          ...p.purchase_items.map((i) => i.inventory_items?.imei),
        ]
          .join(" ")
          .toLowerCase()
          .includes(debouncedSearch.toLowerCase())) &&
      (statusFilter === "any" || paymentStatus(p) === statusFilter),
  );
  const filtersActive = [
    search,
    supplierFilter !== "any",
    statusFilter !== "any",
    from,
    to,
    poNo,
  ].filter(Boolean).length;
  function clearAll() {
    setSearch("");
    setSupplierFilter("any");
    setStatusFilter("any");
    setFrom("");
    setTo("");
    setPoNo("");
  }
  // Removable chips for every active filter (rendered under the toolbar).
  const chips: FilterChip[] = [
    ...(search ? [{ key: "q", label: `Search: ${search}`, onRemove: () => setSearch("") }] : []),
    ...(supplierFilter !== "any"
      ? [
          {
            key: "supplier",
            label: `Supplier: ${suppliers.find((s) => s.id === supplierFilter)?.name ?? supplierFilter}`,
            onRemove: () => setSupplierFilter("any"),
          },
        ]
      : []),
    ...(statusFilter !== "any"
      ? [
          {
            key: "status",
            label: `Status: ${statusFilter}`,
            onRemove: () => setStatusFilter("any"),
          },
        ]
      : []),
    ...(from ? [{ key: "from", label: `From: ${from}`, onRemove: () => setFrom("") }] : []),
    ...(to ? [{ key: "to", label: `To: ${to}`, onRemove: () => setTo("") }] : []),
    ...(poNo ? [{ key: "po", label: `PO: ${poNo}`, onRemove: () => setPoNo("") }] : []),
  ];
  function currentFilters(): PurchasesFilters {
    return {
      search,
      supplier: supplierFilter,
      status: statusFilter,
      from,
      to,
      po: poNo,
    };
  }
  function applyFilters(f: PurchasesFilters) {
    setSearch(f.search ?? "");
    setSupplierFilter(f.supplier ?? "any");
    setStatusFilter(isHistoryStatus(f.status) ? f.status : "any");
    setFrom(f.from ?? "");
    setTo(f.to ?? "");
    setPoNo(f.po ?? "");
  }
  function saveCurrentFilter() {
    const name = savedName.trim();
    if (!name) return;
    saveFilter("purchases", name, currentFilters());
    setSavedName("");
    setSavedTick((n) => n + 1);
  }
  function exportRows() {
    return shown.map((p) => ({
      Date: new Date(p.created_at).toLocaleDateString(),
      Supplier: p.suppliers?.name ?? "",
      Invoice: p.supplier_invoice ?? "",
      Branch: branches.find((b) => b.id === p.branch_id)?.name ?? "",
      Items: p.purchase_items.length,
      Total: Number(p.total),
      Returned: Number(p.returned),
      Paid: Number(p.paid),
      Due: due(p),
      Status: paymentStatus(p),
    }));
  }
  function exportCsv() {
    downloadCsv(exportRows(), `purchase-history-${from || "all"}-to-${to || "all"}.csv`);
  }
  const toggleOpen = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  async function pay() {
    if (!paying || payingBusyRef.current) return;
    const amount = Number(paying.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      toast.error("Enter an amount greater than zero");
      return;
    }
    // Cap at the current due (recomputed from the latest list, so a payment
    // recorded elsewhere while the dialog was open still bounds this one).
    const current = data.find((row) => row.id === paying.id);
    const dueNow = current ? due(current) : paying.due;
    if (amount > dueNow) {
      toast.error(`Amount cannot be more than the due ${taka(dueNow)}`);
      return;
    }
    payingBusyRef.current = true;
    setPayingBusy(true);
    try {
      const { error } = await supabase.rpc("pay_supplier", {
        _purchase: paying.id,
        _amount: amount,
        _method: payMethod,
      });
      if (error) {
        toast.error(error.message);
        return;
      }
      if (payEntryDate !== localToday()) {
        const { data: latest } = await supabase
          .from("purchase_payments")
          .select("id")
          .eq("purchase_id", paying.id)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (latest?.id) {
          try {
            await applyEntryDate("purchase_payment", latest.id, payEntryDate, payEntryReason);
          } catch (e) {
            toast.error(e instanceof Error ? e.message : String(e));
          }
        }
      }
      toast.success("Payment saved");
      setPaying(null);
      qc.invalidateQueries();
    } finally {
      payingBusyRef.current = false;
      setPayingBusy(false);
    }
  }
  async function ret(id: string, imei: string) {
    if (!window.confirm(`Return IMEI ${imei} to supplier?`)) return;
    if (!acquireBusy(`return:${id}`)) return;
    try {
      const { error } = await supabase.rpc("return_purchase_item", { _purchase_item: id });
      if (error) {
        toast.error(error.message);
        return;
      }
      toast.success("Returned to supplier");
      qc.invalidateQueries();
    } finally {
      releaseBusy(`return:${id}`);
    }
  }
  async function deletePurchase(p: { id: string; supplier_invoice: string | null; paid: number }) {
    if (
      !window.confirm(
        `Delete purchase ${p.supplier_invoice ?? ""}? The purchase, its items and its payment records will be permanently deleted.`,
      )
    )
      return;
    const reason = window.prompt(`Reason for deleting this purchase?`);
    if (!reason?.trim()) return;
    if (!acquireBusy(`delete-purchase:${p.id}`)) return;
    try {
      const { error } = await supabase.rpc("delete_purchase", {
        _purchase: p.id,
        _reason: reason.trim(),
      });
      if (error) {
        // M-4 (0053): a paid purchase is refused unless the delete is
        // forced. Open the in-app force dialog with the paid amount
        // instead of a bare error toast; the amount comes from the RPC
        // message when it names one, else from the row.
        if (isPaidDeleteRefusal(error.message)) {
          setForceDeletePurchase({
            id: p.id,
            supplier_invoice: p.supplier_invoice,
            paid: paidAmountFromRefusal(error.message) ?? Number(p.paid),
            reason: reason.trim(),
          });
          return;
        }
        toast.error(error.message);
        return;
      }
      toast.success("Purchase deleted");
      // H-1: a deleted purchase also changes stock, supplier dues and report
      // aggregates, so every money list goes stale — not just ["purchases"].
      void invalidateMoneyQueries(qc);
    } finally {
      releaseBusy(`delete-purchase:${p.id}`);
    }
  }
  async function submitForceDeletePurchase() {
    if (!forceDeletePurchase || forceDeleting) return;
    setForceDeleting(true);
    const { error } = await supabase.rpc("delete_purchase", {
      _purchase: forceDeletePurchase.id,
      _reason: forceDeletePurchase.reason,
      _force_paid: true,
    });
    setForceDeleting(false);
    if (error) {
      toast.error(error.message);
      setForceDeletePurchase(null);
      return;
    }
    toast.success("Purchase deleted");
    setForceDeletePurchase(null);
    void invalidateMoneyQueries(qc);
  }

  // The same filter controls render inline on desktop (inside the
  // collapsible panel) and inside the mobile FilterDrawer — one source
  // of truth, no duplicated filter logic.
  const renderFilterControls = () => (
    <div className="mx-4 mb-4 flex flex-wrap items-end gap-2 rounded-md border bg-card/50 p-3">
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Search</Label>
        <Input
          className="w-64 bg-card"
          placeholder="Search supplier, invoice or IMEI"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          ref={searchInputRef}
        />
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Supplier</Label>
        <Select value={supplierFilter} onValueChange={setSupplierFilter}>
          <SelectTrigger className="w-44 bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any">All suppliers</SelectItem>
            {suppliers.map((s) => (
              <SelectItem key={s.id} value={s.id}>
                {s.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Payment status</Label>
        <Select
          value={statusFilter}
          onValueChange={(v) => {
            if (isHistoryStatus(v)) setStatusFilter(v);
          }}
        >
          <SelectTrigger className="w-36 bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any">All statuses</SelectItem>
            <SelectItem value="paid">Paid</SelectItem>
            <SelectItem value="partial">Partial</SelectItem>
            <SelectItem value="unpaid">Unpaid</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">PO / invoice no.</Label>
        <Input
          className="w-40 bg-card font-mono"
          placeholder="PO no."
          value={poNo}
          onChange={(e) => setPoNo(e.target.value)}
        />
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
      <div className="w-full space-y-1 border-t pt-3">
        <Label className="text-xs text-muted-foreground">Saved filters</Label>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            className="w-48 bg-card"
            placeholder="Name this filter set"
            value={savedName}
            onChange={(e) => setSavedName(e.target.value)}
          />
          <Button
            variant="outline"
            size="sm"
            onClick={saveCurrentFilter}
            disabled={!savedName.trim()}
          >
            Save
          </Button>
          {savedFilters.map((sf) => (
            <span
              key={sf.id}
              className="inline-flex items-center gap-1 rounded-full border px-2 py-1 text-xs"
            >
              <button
                type="button"
                className="hover:underline"
                onClick={() => applyFilters(sf.filters)}
              >
                {sf.name}
              </button>
              <button
                type="button"
                aria-label={`Delete saved filter ${sf.name}`}
                className="text-muted-foreground hover:text-destructive"
                onClick={() => {
                  deleteSavedFilter("purchases", sf.id);
                  setSavedTick((n) => n + 1);
                }}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      </div>
    </div>
  );

  return (
    <Card>
      {error && (
        <p className="m-4 mb-0 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          Could not load the purchase history: {error.message}
        </p>
      )}
      <Collapsible open={filtersOpen} onOpenChange={setFiltersOpen}>
        <div className="flex flex-wrap items-center gap-2 p-4">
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
            title={"Filters"}
            activeFilterCount={filtersActive}
            onClearAll={clearAll}
          >
            {renderFilterControls()}
          </FilterDrawer>
          <div className="text-sm">
            Total supplier due: <b>{taka(totalDue)}</b>
            <span className="ml-3 text-muted-foreground">
              {shown.length} of {data.length} purchases
            </span>
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setOpen(new Set(shown.map((p) => p.id)))}
              disabled={!shown.length}
            >
              Expand all
            </Button>
            <Button variant="outline" size="sm" onClick={() => setOpen(new Set())}>
              Collapse all
            </Button>
            <Button variant="outline" size="sm" onClick={exportCsv} disabled={!shown.length}>
              <Download className="mr-1 h-4 w-4" /> CSV
            </Button>
            <RecordExportButtons title="Purchase list" rows={exportRows()} />
            {filtersActive > 0 && (
              <Button variant="ghost" size="sm" onClick={clearAll}>
                <X className="mr-1 h-4 w-4" /> Clear all
              </Button>
            )}
          </div>
        </div>
        <CollapsibleContent>{renderFilterControls()}</CollapsibleContent>
      </Collapsible>
      {chips.length > 0 && (
        <div className="px-4 pt-3">
          <FilterChips chips={chips} />
        </div>
      )}
      {me && (
        <p className="m-3 rounded-md border border-primary/30 bg-primary/5 p-3 text-sm font-medium">
          {isSuperAdminUser
            ? t("Super Admin: Edit and Delete buttons are on every row below.")
            : t("Edit and delete buttons show only in the Super Admin account.")}
        </p>
      )}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-8" />
            <TableHead>Date</TableHead>
            <TableHead>Supplier</TableHead>
            <TableHead>Invoice</TableHead>
            <TableHead>Branch</TableHead>
            <TableHead>Items</TableHead>
            <TableHead className="text-right">Total</TableHead>
            <TableHead className="text-right">Paid</TableHead>
            <TableHead className="text-right">Due</TableHead>
            <TableHead className="sticky right-0 bg-card">{t("Actions")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {shown.map((p) => (
            <Fragment key={p.id}>
              <TableRow>
                <TableCell>
                  <button
                    type="button"
                    aria-label={open.has(p.id) ? "Collapse purchase" : "Expand purchase"}
                    onClick={() => toggleOpen(p.id)}
                    className="rounded p-1 text-muted-foreground hover:bg-muted"
                  >
                    <ChevronRight
                      className={`h-4 w-4 transition-transform ${open.has(p.id) ? "rotate-90" : ""}`}
                    />
                  </button>
                </TableCell>
                <TableCell>{new Date(p.created_at).toLocaleDateString()}</TableCell>
                <TableCell>
                  <Highlight text={p.suppliers?.name ?? ""} query={debouncedSearch} />
                </TableCell>
                <TableCell className="font-mono text-xs">
                  <Highlight text={p.supplier_invoice ?? ""} query={debouncedSearch} />
                </TableCell>
                <TableCell>{branches.find((b) => b.id === p.branch_id)?.name}</TableCell>
                <TableCell>
                  <button className="text-primary" onClick={() => toggleOpen(p.id)}>
                    {p.purchase_items.length} items
                  </button>
                </TableCell>
                <TableCell className="text-right">
                  {taka(p.total)}
                  {Number(p.returned) > 0 && (
                    <div className="text-xs text-muted-foreground">
                      −{taka(p.returned)} returned
                    </div>
                  )}
                </TableCell>
                <TableCell className="text-right">{taka(p.paid)}</TableCell>
                <TableCell className="text-right">
                  {due(p) > 0 ? (
                    <Badge variant="destructive">{taka(due(p))}</Badge>
                  ) : (
                    <Badge variant="outline">Paid</Badge>
                  )}
                </TableCell>
                <TableCell className="sticky right-0 bg-card shadow-[-8px_0_12px_-12px_rgba(0,0,0,0.45)]">
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {canActOn(p) && due(p) > 0 && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setPaying({ id: p.id, amount: String(due(p)), due: due(p) });
                          setPayMethod("cash");
                        }}
                      >
                        Pay
                      </Button>
                    )}
                    <PurchaseDetailButton purchaseId={p.id} />
                    <Button size="sm" variant="ghost" asChild>
                      <Link to="/purchase-print/$purchaseId" params={{ purchaseId: p.id }}>
                        Print
                      </Link>
                    </Button>
                    {isSuperAdminUser && <PurchaseDetailButton purchaseId={p.id} mode="edit" />}
                    {isSuperAdminUser && <PurchaseDetailButton purchaseId={p.id} mode="delete" />}
                  </div>
                </TableCell>
              </TableRow>
              {open.has(p.id) && (
                <TableRow className="bg-muted/40">
                  <TableCell />
                  <TableCell colSpan={9} className="py-3">
                    <div className="grid gap-4 text-sm sm:grid-cols-2">
                      <div>
                        <div className="mb-1 text-xs font-semibold text-muted-foreground">
                          Items
                        </div>
                        <ul className="space-y-1">
                          {p.purchase_items.map((it) => (
                            <li key={it.id} className="flex flex-wrap items-center gap-x-2 text-xs">
                              {it.inventory_items?.imei ? (
                                <Link
                                  to="/imei/$imei"
                                  params={{ imei: it.inventory_items!.imei }}
                                  className="font-mono text-primary hover:underline"
                                >
                                  {it.inventory_items.imei}
                                </Link>
                              ) : (
                                <span className="font-mono text-muted-foreground">—</span>
                              )}
                              <span>{productLabel(it.inventory_items?.products)}</span>
                              <span className="text-muted-foreground">
                                {it.returned ? "returned" : it.inventory_items?.status}
                              </span>
                              <span className="tabular">{taka(it.cost)}</span>
                              {canActOn(p) &&
                                !it.returned &&
                                it.inventory_items?.status === "in_stock" && (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={busyKeys.has(`return:${it.id}`)}
                                    onClick={() => void ret(it.id, it.inventory_items?.imei ?? "")}
                                  >
                                    Return to supplier
                                  </Button>
                                )}
                            </li>
                          ))}
                        </ul>
                      </div>
                      <PurchasePayments
                        purchaseId={p.id}
                        purchase={{
                          total: Number(p.total),
                          returned: Number(p.returned),
                          paid: Number(p.paid),
                        }}
                      />
                    </div>
                  </TableCell>
                </TableRow>
              )}
            </Fragment>
          ))}
          {shown.length === 0 && (
            <TableRow>
              <TableCell colSpan={10} className="py-8 text-center text-muted-foreground">
                {data.length ? "No purchases match this search." : "No purchases yet."}
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
      <Dialog
        open={!!paying}
        onOpenChange={(value) => {
          if (!value && !payingBusy) setPaying(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Pay supplier</DialogTitle>
            <DialogDescription>Record a payment against this purchase.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>Amount ৳ (due {taka(paying?.due ?? 0)})</Label>
              <Input
                type="number"
                min="0.01"
                max={paying?.due}
                disabled={payingBusy}
                value={paying?.amount ?? ""}
                onChange={(e) => setPaying((p) => (p ? { ...p, amount: e.target.value } : p))}
              />
              {paying && Number(paying.amount) > paying.due && (
                <p className="text-xs text-destructive">
                  Amount cannot be more than the due {taka(paying.due)}.
                </p>
              )}
            </div>
            <div className="space-y-1">
              <Label>Payment method</Label>
              <select
                className="w-full rounded-md border bg-background px-2 py-2"
                value={payMethod}
                disabled={payingBusy}
                onChange={(e) => setPayMethod(e.target.value)}
              >
                {EXPENSE_METHODS.map((m) => (
                  <option key={m} value={m}>
                    {methodLabel(m)}
                  </option>
                ))}
              </select>
            </div>
            <EntryDateField
              value={payEntryDate}
              onChange={setPayEntryDate}
              reason={payEntryReason}
              onReasonChange={setPayEntryReason}
              id="supplier-payment-entry-date"
            />
            <Button
              className="w-full"
              disabled={
                !paying ||
                payingBusy ||
                !(Number(paying.amount) > 0) ||
                Number(paying.amount) > paying.due
              }
              onClick={() => void pay()}
            >
              {payingBusy ? "Saving…" : "Save payment"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!forceDeletePurchase}
        onOpenChange={(value) => {
          if (!value) setForceDeletePurchase(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Delete paid purchase {forceDeletePurchase?.supplier_invoice ?? ""}?
            </DialogTitle>
            <DialogDescription>
              This purchase already has {taka(forceDeletePurchase?.paid ?? 0)} paid to the supplier.
              Deleting it permanently removes the purchase and its payment records for that money.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              The paid amount is recorded in the audit log with the delete, but the money records
              themselves are gone. Only delete a paid purchase when the payment was a mistake or
              test entry.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setForceDeletePurchase(null)}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                disabled={forceDeleting}
                onClick={() => void submitForceDeletePurchase()}
              >
                {forceDeleting ? "Deleting…" : "Delete anyway"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
      <EditPurchaseDialog
        purchase={editingPurchase}
        suppliers={suppliers}
        onClose={() => setEditingPurchase(null)}
      />
    </Card>
  );
}

/** Supplier payments for one purchase, loaded only when its row expands. */
function PurchasePayments({
  purchaseId,
  purchase,
}: {
  purchaseId: string;
  purchase: { total: number; returned: number; paid: number };
}) {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const isSuperAdminUser = isSuperAdmin(me);
  const [editingPayment, setEditingPayment] = useState<PurchasePaymentEntry | null>(null);
  const deletingRef = useRef(new Set<string>());
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(new Set());
  const { data: payments = [] } = useQuery({
    queryKey: ["purchase-payments", purchaseId],
    // H-1: money lists live at most a day in cache (see query-invalidation.ts).
    gcTime: MONEY_CACHE_TTL_MS,
    queryFn: async () =>
      fetchAllPages(
        supabase
          .from("purchase_payments")
          .select("*")
          .eq("purchase_id", purchaseId)
          .order("created_at", { ascending: false }),
        1000,
        { tiebreaker: "id" },
      ),
  });

  // Full-CRUD Phase 2 (0074): Super Admin-only payment delete — confirm,
  // then a reason (the delete_sale pattern in this file). Reversal rows
  // (negative amounts, 0075 L-7) are never offered for edit or delete.
  async function deletePayment(pay: { id: string; amount: number }) {
    const reason = askDeleteReason(
      t("Delete this supplier payment permanently?"),
      t("Reason for deleting this payment?"),
    );
    if (reason === null) return;
    if (deletingRef.current.has(pay.id)) return;
    deletingRef.current.add(pay.id);
    setDeletingIds(new Set(deletingRef.current));
    try {
      await deletePurchasePayment(pay.id, reason);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not delete the payment");
      return;
    } finally {
      deletingRef.current.delete(pay.id);
      setDeletingIds(new Set(deletingRef.current));
    }
    toast.success(t("Supplier payment deleted"));
    void invalidateAfterCrud(qc);
  }

  return (
    <div>
      <div className="mb-1 text-xs font-semibold text-muted-foreground">Payment history</div>
      {payments.length === 0 ? (
        <p className="text-xs text-muted-foreground">No supplier payments recorded.</p>
      ) : (
        <ul className="space-y-1">
          {payments.map((pay) => (
            <li key={pay.id} className="flex flex-wrap items-center gap-x-2 text-xs">
              <span>{new Date(pay.created_at).toLocaleDateString()}</span>
              <span className="tabular font-medium">{taka(pay.amount)}</span>
              {Number(pay.amount) < 0 ? (
                <span className="text-muted-foreground">{t("Supplier refund")}</span>
              ) : (
                <span className="text-muted-foreground">{methodLabel(pay.method)}</span>
              )}
              {isSuperAdminUser && isEditablePurchasePayment(pay) && (
                <Button size="sm" variant="ghost" onClick={() => setEditingPayment(pay)}>
                  Edit
                </Button>
              )}
              {isSuperAdminUser && isDeletablePurchasePayment(pay) && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-destructive"
                  disabled={deletingIds.has(pay.id)}
                  onClick={() => void deletePayment(pay)}
                >
                  Delete
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <EditPurchasePaymentDialog
        payment={editingPayment}
        purchase={purchase}
        onClose={() => setEditingPayment(null)}
      />
    </div>
  );
}

function Suppliers({ branch }: { branch: string }) {
  const qc = useQueryClient();
  const { data: me } = useMe();
  const { data = [], error: suppliersError } = useSuppliers();
  const { data: dues = [], error: duesError } = useQuery({
    queryKey: ["supplier-dues", branch],
    // H-1: money lists live at most a day in cache (see query-invalidation.ts).
    gcTime: MONEY_CACHE_TTL_MS,
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase.from("purchases").select("supplier_id,total,returned,paid");
      if (branch !== "all") q = q.eq("branch_id", branch);
      return fetchAllPages(q, 1000, { tiebreaker: "id" });
    },
  });
  const [f, setF] = useState({ name: "", phone: "", address: "" });
  const [editing, setEditing] = useState<{
    id: string;
    name: string;
    phone: string;
    address: string;
  } | null>(null);
  const supplierBusyRef = useRef(new Set<string>());
  const [supplierBusy, setSupplierBusy] = useState<ReadonlySet<string>>(new Set());
  const acquireSupplier = (key: string) => {
    if (supplierBusyRef.current.has(key)) return false;
    supplierBusyRef.current.add(key);
    setSupplierBusy(new Set(supplierBusyRef.current));
    return true;
  };
  const releaseSupplier = (key: string) => {
    supplierBusyRef.current.delete(key);
    setSupplierBusy(new Set(supplierBusyRef.current));
  };
  async function add() {
    if (!f.name.trim()) {
      toast.error("Enter a supplier name");
      return;
    }
    if (!acquireSupplier("add")) return;
    try {
      try {
        await upsertSupplier({
          name: f.name.trim(),
          phone: f.phone || null,
          address: f.address || null,
        });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        return;
      }
      setF({ name: "", phone: "", address: "" });
      qc.invalidateQueries({ queryKey: ["suppliers"] });
    } finally {
      releaseSupplier("add");
    }
  }
  async function saveSupplier() {
    if (!editing) return;
    if (!acquireSupplier(`save:${editing.id}`)) return;
    try {
      const current = data.find((x) => x.id === editing.id) as unknown as Supplier | undefined;
      try {
        await upsertSupplier({
          ...(current ?? {}),
          id: editing.id,
          name: editing.name.trim(),
          phone: editing.phone || null,
          address: editing.address || null,
        });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        return;
      }
      toast.success("Supplier updated");
      setEditing(null);
      qc.invalidateQueries({ queryKey: ["suppliers"] });
    } finally {
      releaseSupplier(`save:${editing.id}`);
    }
  }
  async function deleteSupplier(supplier: (typeof data)[number]) {
    if (
      !window.confirm(`Delete ${supplier.name}? Suppliers with purchase history cannot be deleted.`)
    )
      return;
    if (!acquireSupplier(`delete:${supplier.id}`)) return;
    try {
      const reason = window.prompt("Reason");
      if (!reason) return;
      try {
        await deleteSupplierRpc(supplier.id, reason);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        return;
      }
      toast.success("Supplier deleted");
      // H-1: keep the supplier list and its dues in step after a delete.
      void invalidateMoneyQueries(qc);
    } finally {
      releaseSupplier(`delete:${supplier.id}`);
    }
  }
  const dueOf = (id: string) =>
    dues
      .filter((d) => d.supplier_id === id)
      .reduce((s, d) => s + Number(d.total) - Number(d.returned) - Number(d.paid), 0);
  return (
    <>
      <Card>
        {(suppliersError || duesError) && (
          <p className="m-4 mb-0 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
            Could not load the suppliers: {(suppliersError ?? duesError)?.message}
          </p>
        )}
        {me?.canWriteHq && (
          <div className="flex flex-wrap gap-2 p-4">
            <Input
              className="w-48"
              placeholder="Name"
              value={f.name}
              onChange={(e) => setF({ ...f, name: e.target.value })}
            />
            <Input
              className="w-40"
              placeholder="Phone"
              value={f.phone}
              onChange={(e) => setF({ ...f, phone: e.target.value })}
            />
            <Input
              className="w-64"
              placeholder="Address"
              value={f.address}
              onChange={(e) => setF({ ...f, address: e.target.value })}
            />
            <Button onClick={() => void add()} disabled={!f.name.trim() || supplierBusy.has("add")}>
              Add supplier
            </Button>
          </div>
        )}
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Phone</TableHead>
              <TableHead>Address</TableHead>
              <TableHead className="text-right">Due</TableHead>
              {me?.canWriteHq && <TableHead />}
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.map((s) => (
              <TableRow key={s.id}>
                <TableCell>{s.name}</TableCell>
                <TableCell>{s.phone}</TableCell>
                <TableCell>{s.address}</TableCell>
                <TableCell className="text-right">{taka(dueOf(s.id))}</TableCell>
                {me?.canWriteHq && (
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          setEditing({
                            id: s.id,
                            name: s.name,
                            phone: s.phone ?? "",
                            address: s.address ?? "",
                          })
                        }
                      >
                        Edit
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive"
                        disabled={supplierBusy.has(`delete:${s.id}`)}
                        onClick={() => void deleteSupplier(s)}
                      >
                        Delete
                      </Button>
                    </div>
                  </TableCell>
                )}
              </TableRow>
            ))}
            {data.length === 0 && (
              <TableRow>
                <TableCell
                  colSpan={me?.canWriteHq ? 5 : 4}
                  className="py-8 text-center text-muted-foreground"
                >
                  No suppliers yet.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
        <Dialog
          open={!!editing}
          onOpenChange={(open) => {
            if (!open) setEditing(null);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Edit supplier</DialogTitle>
              <DialogDescription>Update this supplier's contact details.</DialogDescription>
            </DialogHeader>
            <div className="space-y-3">
              {(["name", "phone", "address"] as const).map((field) => (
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
                disabled={!editing?.name.trim() || supplierBusy.has(`save:${editing?.id}`)}
                onClick={() => void saveSupplier()}
              >
                Save changes
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      </Card>
      <SupplierAccountsSection
        suppliers={data as unknown as Supplier[]}
        branch={branch}
        roles={me?.roles ?? []}
      />
    </>
  );
}
