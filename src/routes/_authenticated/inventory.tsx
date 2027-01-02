import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Download, Filter, RefreshCw, X } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
import { getGlobalBranch, setGlobalBranch } from "@/lib/global-branch";
import { ScanButton } from "@/components/BarcodeScanner";
import {
  canAddProduct,
  isDealerHouseManager,
  isDealerHouseUser,
  productLabel,
  taka,
  useBranches,
  useMe,
  useProducts,
  useSettings,
  type Me,
} from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { canSeeCost, fetchItemCosts, mergeCosts, useProductCosts } from "@/lib/cost";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { FilterDrawer } from "@/components/FilterDrawer";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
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
import { parseWarrantyMonths } from "@/lib/service-workflow";
import {
  brandAfterBranchChange,
  findBranchForBrand,
  resolveProductTargetBranch,
  toEnglishDigits,
  variantOptions,
} from "@/lib/productForm";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { fetchAllPages } from "@/lib/paginated-query";
import { useDebouncedValue } from "@/lib/use-debounced-value";
import { FilterChips, type FilterChip } from "@/components/FilterChips";
import { Highlight } from "@/components/Highlight";
import { applyEntryDate, parseFlexibleDate } from "@/lib/entry-date";
import { localToday } from "@/lib/date";
import { useSearchShortcuts } from "@/lib/search-shortcuts";
import { downloadCsv } from "@/lib/csv";
import { RecordExportButtons } from "@/components/ListTools";
import { Stock360Section } from "@/components/Stock360Section";
import { ButtonPhoneSection } from "@/components/ButtonPhoneSection";
import { canSeeButtonPhoneSection } from "@/lib/button-phone";
import {
  MONEY_CACHE_TTL_MS,
  invalidateMoneyQueries,
  invalidateQueryRoots,
} from "@/lib/query-invalidation";

const INVENTORY_STATUS_FILTERS = [
  "any",
  "in_stock",
  "in_transit",
  "sold",
  "returned",
  "damaged",
] as const;
type InventoryStatusFilter = (typeof INVENTORY_STATUS_FILTERS)[number];

function isInventoryStatusFilter(value: unknown): value is InventoryStatusFilter {
  return typeof value === "string" && INVENTORY_STATUS_FILTERS.some((status) => status === value);
}

export const Route = createFileRoute("/_authenticated/inventory")({
  head: () => ({ meta: [{ title: "Inventory — Dealer ERP" }] }),
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    q?: string | undefined;
    branch?: string | undefined;
    status?: InventoryStatusFilter | undefined;
    tab?: "products" | "stock360" | undefined;
    brand?: string | undefined;
    minPrice?: string | undefined;
    maxPrice?: string | undefined;
    minCost?: string | undefined;
    maxCost?: string | undefined;
    low?: "1" | undefined;
  } => ({
    q: typeof search["q"] === "string" ? search["q"] : undefined,
    branch: typeof search["branch"] === "string" ? search["branch"] : undefined,
    status: isInventoryStatusFilter(search["status"]) ? search["status"] : undefined,
    tab: search["tab"] === "products" || search["tab"] === "stock360" ? search["tab"] : undefined,
    brand: typeof search["brand"] === "string" ? search["brand"] : undefined,
    minPrice: typeof search["minPrice"] === "string" ? search["minPrice"] : undefined,
    maxPrice: typeof search["maxPrice"] === "string" ? search["maxPrice"] : undefined,
    minCost: typeof search["minCost"] === "string" ? search["minCost"] : undefined,
    maxCost: typeof search["maxCost"] === "string" ? search["maxCost"] : undefined,
    low: search["low"] === "1" ? "1" : undefined,
  }),
  component: Inventory,
});

const statusVariant: Record<string, string> = {
  in_stock: "bg-success/15 text-success",
  in_transit: "bg-warning/20 text-accent-foreground",
  sold: "bg-muted text-muted-foreground",
  returned: "bg-secondary text-secondary-foreground",
  damaged: "bg-destructive/15 text-destructive",
};

function Inventory() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const { t } = useT();
  const { data: me } = useMe();
  const { data: settings } = useSettings();
  const qc = useQueryClient();
  const [branch, setBranch] = useState(search.branch ?? "");
  const [status, setStatus] = useState<InventoryStatusFilter>(search.status ?? "in_stock");
  const [q, setQ] = useState(search.q ?? "");
  // "/" focuses the search box (shared shortcut helper); the list filters
  // 300ms after the last keystroke.
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  useSearchShortcuts({ inputRef: searchInputRef });
  const debouncedQ = useDebouncedValue(q, 300);
  const [brandFilter, setBrandFilter] = useState(search.brand ?? "any");
  const [minPrice, setMinPrice] = useState(search.minPrice ?? "");
  const [maxPrice, setMaxPrice] = useState(search.maxPrice ?? "");
  const [minCost, setMinCost] = useState(search.minCost ?? "");
  const [maxCost, setMaxCost] = useState(search.maxCost ?? "");
  const [lowStockOnly, setLowStockOnly] = useState(search.low === "1");
  const [filtersOpen, setFiltersOpen] = useState(
    () => typeof window === "undefined" || window.innerWidth >= 768,
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const { data: branches = [] } = useBranches();
  const { data: products = [] } = useProducts();
  const brandOptions = useMemo(
    () => [...new Set(products.map((p) => p.brand))].sort((a, b) => a.localeCompare(b)),
    [products],
  );
  const dealerHouseManager = isDealerHouseManager(me?.roles ?? [], me?.branch_id ?? null, branches);
  const dealerHouseUser = isDealerHouseUser(me?.branch_id ?? null, branches);
  useEffect(() => {
    // Only a branch actually carried by the URL overrides the picker. When
    // the URL carries none, setBranch("") would wipe the picker's default
    // (own branch, or first branch) on mount — and the picker effect never
    // re-runs, because the value ends up identical to its initial "". The
    // picker then stays stuck on "Branch", the product form has no branch,
    // and Brand never prefills. (The dashboard has no such sync effect,
    // which is why the same user's branch shows there but not here.)
    if (search.branch !== undefined) {
      // A stale URL branch must never overwrite the branch chosen on
      // the Dashboard / another page. Only adopt the URL branch as
      // the global choice when nothing has been chosen yet (deep
      // link); otherwise the global choice wins and the local->URL
      // sync below rewrites the URL to match it.
      if (!getGlobalBranch()) {
        setGlobalBranch(search.branch);
        setBranch(search.branch);
      }
    }
    setStatus(search.status ?? "in_stock");
    setQ(search.q ?? "");
    setBrandFilter(search.brand ?? "any");
    setMinPrice(search.minPrice ?? "");
    setMaxPrice(search.maxPrice ?? "");
    setMinCost(search.minCost ?? "");
    setMaxCost(search.maxCost ?? "");
    setLowStockOnly(search.low === "1");
  }, [
    search.branch,
    search.q,
    search.status,
    search.brand,
    search.minPrice,
    search.maxPrice,
    search.minCost,
    search.maxCost,
    search.low,
  ]);

  // Local state -> URL, so a copied link reopens the same filters. The
  // JSON guard keeps this from navigating when nothing changed.
  const searchOut = useMemo(
    () => ({
      q: q || undefined,
      branch: branch || undefined,
      status: status === "in_stock" ? undefined : status,
      tab: search.tab,
      brand: brandFilter === "any" ? undefined : brandFilter,
      minPrice: minPrice || undefined,
      maxPrice: maxPrice || undefined,
      minCost: minCost || undefined,
      maxCost: maxCost || undefined,
      low: lowStockOnly ? ("1" as const) : undefined,
    }),
    [
      q,
      branch,
      status,
      search.tab,
      brandFilter,
      minPrice,
      maxPrice,
      minCost,
      maxCost,
      lowStockOnly,
    ],
  );
  const searchOutJson = JSON.stringify(searchOut);
  const urlJson = JSON.stringify({
    q: search.q,
    branch: search.branch,
    status: search.status,
    tab: search.tab,
    brand: search.brand,
    minPrice: search.minPrice,
    maxPrice: search.maxPrice,
    minCost: search.minCost,
    maxCost: search.maxCost,
    low: search.low,
  });
  useEffect(() => {
    if (searchOutJson !== urlJson) {
      navigate({ to: "/inventory", search: searchOut, replace: true });
    }
  }, [searchOutJson, urlJson, navigate, searchOut]);
  const isHq = !!me?.isHq;
  // Cost column/filter/CSV follow the server's can_see_cost roles
  // (migration 0091), not isHq: an accountant/auditor with a branch and a
  // dealer_manager may see cost, branch staff never do.
  const seeCost = canSeeCost(me?.roles);
  const { data: items = [] } = useQuery({
    queryKey: ["inventory", branch, status, seeCost ? "cost" : "nocost"],
    // H-1: money lists live at most a day in cache (see query-invalidation.ts).
    gcTime: MONEY_CACHE_TTL_MS,
    enabled: !!branch,
    queryFn: async () => {
      // purchase_price is never selected directly (0091 revokes the
      // column); cost is merged from the inventory_item_costs RPC, and
      // only requested at all for can_see_cost roles.
      let qq = supabase
        .from("inventory_items")
        .select(
          "id,imei,imei2,branch_id,product_id,status,products(brand,model,variant,sale_price)",
        )
        .order("created_at", { ascending: false });
      if (branch !== "all") qq = qq.eq("branch_id", branch);
      if (status !== "any") qq = qq.eq("status", status);
      const rows = await fetchAllPages(qq, 1000, { tiebreaker: "id" });
      const costs = seeCost
        ? await fetchItemCosts(rows.map((r) => r.id))
        : new Map<string, number>();
      return mergeCosts(rows, costs);
    },
  });
  // In-stock counts per product for the "low stock only" filter. A product
  // is low when its in-stock count is at or below its reorder level.
  const { data: inStockCounts = [] } = useQuery({
    queryKey: ["inventory-low-stock-counts", branch],
    // H-1: money lists live at most a day in cache (see query-invalidation.ts).
    gcTime: MONEY_CACHE_TTL_MS,
    enabled: !!branch,
    queryFn: async () => {
      let qq = supabase.from("inventory_items").select("product_id").eq("status", "in_stock");
      if (branch !== "all") qq = qq.eq("branch_id", branch);
      return fetchAllPages(qq, 1000, { tiebreaker: "id" });
    },
  });
  const inStockByProduct = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of inStockCounts) map.set(row.product_id, (map.get(row.product_id) ?? 0) + 1);
    return map;
  }, [inStockCounts]);
  const minStockByProduct = useMemo(
    () => new Map(products.map((p) => [p.id, p.min_stock ?? 0])),
    [products],
  );
  const isLowStock = (productId: string) =>
    (inStockByProduct.get(productId) ?? 0) <= (minStockByProduct.get(productId) ?? 0);
  const minP = minPrice === "" ? null : Number(minPrice);
  const maxP = maxPrice === "" ? null : Number(maxPrice);
  const minC = minCost === "" ? null : Number(minCost);
  const maxC = maxCost === "" ? null : Number(maxCost);
  const filtered = items.filter(
    (i) =>
      (!debouncedQ ||
        i.imei.includes(debouncedQ) ||
        productLabel(i.products).toLowerCase().includes(debouncedQ.toLowerCase())) &&
      (brandFilter === "any" || i.products?.brand === brandFilter) &&
      (minP === null || !Number.isFinite(minP) || Number(i.products?.sale_price ?? 0) >= minP) &&
      (maxP === null || !Number.isFinite(maxP) || Number(i.products?.sale_price ?? 0) <= maxP) &&
      (!seeCost ||
        minC === null ||
        !Number.isFinite(minC) ||
        Number(i.purchase_price ?? 0) >= minC) &&
      (!seeCost ||
        maxC === null ||
        !Number.isFinite(maxC) ||
        Number(i.purchase_price ?? 0) <= maxC) &&
      (!lowStockOnly || isLowStock(i.product_id)),
  );
  const filtersActive = [
    brandFilter !== "any",
    minPrice,
    maxPrice,
    minCost,
    maxCost,
    lowStockOnly,
  ].filter(Boolean).length;
  function clearItemFilters() {
    setBrandFilter("any");
    setMinPrice("");
    setMaxPrice("");
    setMinCost("");
    setMaxCost("");
    setLowStockOnly(false);
  }
  // Removable chips for every active filter (rendered under the toolbar).
  const itemChips: FilterChip[] = [
    ...(q ? [{ key: "q", label: `Search: ${q}`, onRemove: () => setQ("") }] : []),
    ...(status !== "in_stock"
      ? [
          {
            key: "status",
            label: `Status: ${status.replace("_", " ")}`,
            onRemove: () => setStatus("in_stock"),
          },
        ]
      : []),
    ...(brandFilter !== "any"
      ? [{ key: "brand", label: `Brand: ${brandFilter}`, onRemove: () => setBrandFilter("any") }]
      : []),
    ...(minPrice
      ? [{ key: "minPrice", label: `Min price: ${minPrice}`, onRemove: () => setMinPrice("") }]
      : []),
    ...(maxPrice
      ? [{ key: "maxPrice", label: `Max price: ${maxPrice}`, onRemove: () => setMaxPrice("") }]
      : []),
    ...(minCost
      ? [{ key: "minCost", label: `Min cost: ${minCost}`, onRemove: () => setMinCost("") }]
      : []),
    ...(maxCost
      ? [{ key: "maxCost", label: `Max cost: ${maxCost}`, onRemove: () => setMaxCost("") }]
      : []),
    ...(lowStockOnly
      ? [{ key: "low", label: "Low stock only", onRemove: () => setLowStockOnly(false) }]
      : []),
  ];
  function exportItemRows() {
    return filtered.map((i) => ({
      IMEI: i.imei,
      "IMEI 2": i.imei2 ?? "",
      Product: productLabel(i.products),
      Brand: i.products?.brand ?? "",
      Branch: bname(i.branch_id),
      Status: i.status,
      Cost: seeCost ? Number(i.purchase_price ?? 0) : "",
      Price: Number(i.products?.sale_price ?? 0),
    }));
  }
  function exportItemsCsv() {
    downloadCsv(exportItemRows(), `inventory-${branch || "all"}-${status}.csv`);
  }
  const bname = (id: string) => branches.find((b) => b.id === id)?.name ?? "";
  const canManageStock = (itemBranch: string) =>
    !!me && (me.canWriteHq || (me.roles.includes("branch_manager") && me.branch_id === itemBranch));
  const canManageAny = !!me && (me.canWriteHq || me.roles.includes("branch_manager"));
  // Write off / Add back / Delete item call adjust_inventory /
  // delete_inventory_item, which migration 0087 restricts to Super Admin
  // only — showing them to dealer_admin or branch managers only produced
  // a server refusal. Mark damaged / Restore keep canManageStock, which
  // mirrors the server's can_approve_branch gate for those two RPCs.
  const isSuperAdmin = !!me?.roles.includes("super_admin");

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

  async function setDamageStatus(id: string, damaged: boolean) {
    const reason = window.prompt(
      damaged
        ? "Why is this item being marked damaged?"
        : "Why is this item being restored to stock?",
    );
    if (!reason?.trim()) return;
    if (!acquireBusy(`damage:${id}`)) return;
    try {
      const { data: voucher, error } = await supabase.rpc(
        damaged ? "mark_inventory_damaged" : "restore_damaged_inventory",
        { _item: id, _reason: reason.trim() },
      );
      if (error) {
        toast.error(error.message);
        return;
      }
      // The damage functions hand back the voucher they issued, which is what
      // goes on the paper the shopkeeper keeps.
      toast.success(`${damaged ? "Damage" : "Restore"} voucher ${voucher} recorded`);
      qc.invalidateQueries({ queryKey: ["inventory"] });
    } finally {
      releaseBusy(`damage:${id}`);
    }
  }

  async function deleteInventoryItem(id: string, imei: string) {
    const reason = window.prompt(
      `Delete IMEI ${imei}? This permanently deletes the item and its history.`,
    );
    if (!reason?.trim()) return;
    if (!acquireBusy(`delete-item:${id}`)) return;
    try {
      const { error } = await supabase.rpc("delete_inventory_item", {
        _item: id,
        _reason: reason.trim(),
      });
      if (error) {
        toast.error(error.message);
        return;
      }
      toast.success("Item deleted");
      // H-1: a deleted IMEI also changes low-stock counts, product IMEIs and
      // report aggregates, so every money list goes stale — not just
      // ["inventory"].
      void invalidateMoneyQueries(qc);
    } finally {
      releaseBusy(`delete-item:${id}`);
    }
  }

  async function deleteAllDamaged() {
    const productIds = [...new Set(filtered.map((i) => i.product_id))];
    if (productIds.length > 1) {
      toast.error(
        "The damaged items span more than one product. Delete them one at a time instead.",
      );
      return;
    }
    const reason = window.prompt(
      `Delete ${filtered.length} damaged item${filtered.length === 1 ? "" : "s"}? This permanently deletes them and their history.`,
    );
    if (!reason?.trim()) return;
    if (!acquireBusy("delete-all-damaged")) return;
    try {
      let deleted = 0;
      let firstRefusal: string | null = null;
      for (const item of filtered) {
        const { error } = await supabase.rpc("delete_inventory_item", {
          _item: item.id,
          _reason: reason.trim(),
        });
        if (error) {
          if (!firstRefusal) firstRefusal = error.message;
        } else {
          deleted++;
        }
      }
      const refused = filtered.length - deleted;
      if (refused === 0) {
        toast.success(`Deleted ${deleted} damaged item${deleted === 1 ? "" : "s"}`);
      } else {
        toast.error(
          `Deleted ${deleted} of ${filtered.length} damaged items. ${refused} refused: ${firstRefusal}`,
        );
      }
      // H-1: see deleteInventoryItem — every money list goes stale.
      void invalidateMoneyQueries(qc);
    } finally {
      releaseBusy("delete-all-damaged");
    }
  }

  async function adjustStock(id: string, direction: "add" | "remove") {
    const reason = window.prompt(
      direction === "remove"
        ? "Why is this phone written off the shelf?"
        : "Why is this phone being added back to stock?",
    );
    if (!reason?.trim()) return;
    const dateText = window.prompt(
      "Entry date (DD/MM/YYYY) — leave as today, or give the adjustment date",
      localToday().split("-").reverse().join("/"),
    );
    if (dateText === null) return;
    const entryDate = parseFlexibleDate(dateText);
    if (!entryDate || entryDate > localToday()) {
      toast.error("Invalid date");
      return;
    }
    if (!acquireBusy(`adjust:${id}`)) return;
    try {
      const { data: voucher, error } = await supabase.rpc("adjust_inventory", {
        _item: id,
        _direction: direction,
        _reason: reason.trim(),
      });
      if (error) {
        toast.error(error.message);
        return;
      }
      if (entryDate !== localToday()) {
        const { data: latest } = await supabase
          .from("inventory_movements")
          .select("id")
          .eq("item_id", id)
          .order("moved_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (latest?.id) {
          try {
            await applyEntryDate("stock_adjustment", latest.id, entryDate, reason.trim());
          } catch (e) {
            toast.error(e instanceof Error ? e.message : String(e));
          }
        }
      }
      toast.success(`Adjustment voucher ${voucher} recorded`);
      qc.invalidateQueries({ queryKey: ["inventory"] });
    } finally {
      releaseBusy(`adjust:${id}`);
    }
  }

  // The same filter controls render inline on desktop (inside the
  // collapsible panel) and inside the mobile FilterDrawer — one source
  // of truth, no duplicated filter logic.
  const renderFilterControls = () => (
    <div className="mb-3 flex flex-wrap items-end gap-2 rounded-md border bg-card/50 p-3">
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Brand</Label>
        <Select value={brandFilter} onValueChange={setBrandFilter}>
          <SelectTrigger className="w-40 bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any">All brands</SelectItem>
            {brandOptions.map((b) => (
              <SelectItem key={b} value={b}>
                {b}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Min price ৳</Label>
        <Input
          type="number"
          min="0"
          className="w-32 bg-card"
          value={minPrice}
          onChange={(e) => setMinPrice(e.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Max price ৳</Label>
        <Input
          type="number"
          min="0"
          className="w-32 bg-card"
          value={maxPrice}
          onChange={(e) => setMaxPrice(e.target.value)}
        />
      </div>
      {seeCost && (
        <>
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground">Min cost ৳</Label>
            <Input
              type="number"
              min="0"
              className="w-32 bg-card"
              value={minCost}
              onChange={(e) => setMinCost(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground">Max cost ৳</Label>
            <Input
              type="number"
              min="0"
              className="w-32 bg-card"
              value={maxCost}
              onChange={(e) => setMaxCost(e.target.value)}
            />
          </div>
        </>
      )}
      <label className="flex cursor-pointer items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={lowStockOnly}
          onChange={(e) => setLowStockOnly(e.target.checked)}
          className="h-4 w-4 accent-primary"
        />
        Low stock only
      </label>
    </div>
  );

  return (
    <div>
      <PageHeader title={t("Inventory")}>
        <BranchPicker value={branch} onChange={setBranch} allowAll defaultOwnBranch />
        <Button
          variant="outline"
          size="sm"
          title={t("Refresh from server")}
          onClick={() =>
            void invalidateQueryRoots(qc, [
              "inventory",
              "inventory-low-stock-counts",
              "products",
              "product-imeis",
            ])
          }
        >
          <RefreshCw className="mr-1 h-4 w-4" />
          {t("Refresh")}
        </Button>
        {me && (me.canWriteHq || (!!me.branch_id && me.roles.includes("branch_manager"))) && (
          <AddStock />
        )}
      </PageHeader>
      <Tabs key={search.tab ?? "items"} defaultValue={search.tab ?? "items"}>
        <TabsList>
          <TabsTrigger value="items">IMEI</TabsTrigger>
          <TabsTrigger value="products">{t("Products")}</TabsTrigger>
          <TabsTrigger value="stock360">{t("Stock 360")}</TabsTrigger>
          {canSeeButtonPhoneSection(me?.roles, me?.branch_id, branches) && (
            <TabsTrigger value="button-phone">{t("Button phone (IMEI ছাড়া)")}</TabsTrigger>
          )}
        </TabsList>
        <TabsContent value="items">
          <div className="mb-3 flex flex-wrap gap-2">
            <Input
              placeholder={t("Search") + " IMEI / model"}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              className="max-w-xs bg-card"
              ref={searchInputRef}
            />
            <ScanButton
              onScan={(c) => {
                setQ(c);
                setStatus("any");
              }}
            />
            <Select
              value={status}
              onValueChange={(value) => {
                if (isInventoryStatusFilter(value)) setStatus(value);
              }}
            >
              <SelectTrigger className="w-40 bg-card">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {INVENTORY_STATUS_FILTERS.map((s) => (
                  <SelectItem key={s} value={s}>
                    {s.replace("_", " ")}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {status === "damaged" && filtered.length > 0 && isSuperAdmin && (
              <Button
                size="sm"
                variant="outline"
                className="text-destructive"
                disabled={busyKeys.has("delete-all-damaged")}
                onClick={() => void deleteAllDamaged()}
              >
                Delete all damaged
              </Button>
            )}
            <div className="ml-auto self-center text-sm text-muted-foreground">
              {filtered.length} of {items.length} pcs
            </div>
          </div>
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
                onClearAll={clearItemFilters}
              >
                {renderFilterControls()}
              </FilterDrawer>
              <div className="ml-auto flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={exportItemsCsv}
                  disabled={!filtered.length}
                >
                  <Download className="mr-1 h-4 w-4" /> CSV
                </Button>
                <RecordExportButtons title="Inventory list" rows={exportItemRows()} />
                {filtersActive > 0 && (
                  <Button variant="ghost" size="sm" onClick={clearItemFilters}>
                    <X className="mr-1 h-4 w-4" /> Clear all
                  </Button>
                )}
              </div>
            </div>
            <CollapsibleContent>{renderFilterControls()}</CollapsibleContent>
          </Collapsible>
          {itemChips.length > 0 && (
            <div className="mb-3">
              <FilterChips chips={itemChips} />
            </div>
          )}
          <Card>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>IMEI</TableHead>
                  <TableHead>{t("Product")}</TableHead>
                  <TableHead>{t("Branch")}</TableHead>
                  <TableHead>{t("Status")}</TableHead>
                  {seeCost && <TableHead className="text-right">Cost</TableHead>}
                  <TableHead className="text-right">{t("Price")}</TableHead>
                  {canManageAny && <TableHead />}
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((i) => (
                  <TableRow key={i.id}>
                    <TableCell className="font-mono text-xs">
                      <Link
                        to="/imei/$imei"
                        params={{ imei: i.imei }}
                        className="font-mono text-primary hover:underline"
                      >
                        <Highlight text={i.imei} query={debouncedQ} />
                      </Link>
                      {i.imei2 && (
                        <div className="text-muted-foreground">
                          IMEI 2:{" "}
                          <Link
                            to="/imei/$imei"
                            params={{ imei: i.imei2! }}
                            className="font-mono text-primary hover:underline"
                          >
                            {i.imei2}
                          </Link>
                        </div>
                      )}
                    </TableCell>
                    <TableCell>
                      <Highlight text={productLabel(i.products)} query={debouncedQ} />
                    </TableCell>
                    <TableCell>{bname(i.branch_id)}</TableCell>
                    <TableCell>
                      <Badge className={statusVariant[i.status]} variant="outline">
                        {i.status.replace("_", " ")}
                      </Badge>
                    </TableCell>
                    {seeCost && (
                      <TableCell className="text-right tabular">{taka(i.purchase_price)}</TableCell>
                    )}
                    <TableCell className="text-right tabular">
                      {taka(i.products?.sale_price)}
                    </TableCell>
                    {canManageStock(i.branch_id) && (
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-1">
                          {i.status === "in_stock" && (
                            <>
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={busyKeys.has(`damage:${i.id}`)}
                                onClick={() => void setDamageStatus(i.id, true)}
                              >
                                Mark damaged
                              </Button>
                              {isSuperAdmin && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={busyKeys.has(`adjust:${i.id}`)}
                                  onClick={() => void adjustStock(i.id, "remove")}
                                >
                                  Write off
                                </Button>
                              )}
                            </>
                          )}
                          {i.status === "damaged" && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busyKeys.has(`damage:${i.id}`)}
                              onClick={() => void setDamageStatus(i.id, false)}
                            >
                              Restore
                            </Button>
                          )}
                          {i.status === "returned" && isSuperAdmin && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busyKeys.has(`adjust:${i.id}`)}
                              onClick={() => void adjustStock(i.id, "add")}
                            >
                              Add back to stock
                            </Button>
                          )}
                          {(i.status === "in_stock" || i.status === "damaged") && isSuperAdmin && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="text-destructive"
                              disabled={busyKeys.has(`delete-item:${i.id}`)}
                              onClick={() => void deleteInventoryItem(i.id, i.imei)}
                            >
                              Delete
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        </TabsContent>
        <TabsContent value="stock360">
          <Stock360Section
            branch={branch || "all"}
            branches={branches}
            me={me ? { id: me.id, roles: me.roles, branch_id: me.branch_id } : null}
          />
        </TabsContent>
        {canSeeButtonPhoneSection(me?.roles, me?.branch_id, branches) && (
          <TabsContent value="button-phone">
            <ButtonPhoneSection />
          </TabsContent>
        )}
        <TabsContent value="products">
          <ProductsTab
            branchId={branch}
            branches={branches}
            onSelectBranch={(id) => {
              setGlobalBranch(id);
              setBranch(id);
            }}
            canAdd={
              !!me &&
              canAddProduct({
                canWriteHq: me.canWriteHq,
                staffProductCreationEnabled: settings?.allow_staff_product_creation,
                branchId: me.branch_id,
              })
            }
            canManage={!!me?.canWriteHq}
            me={me}
            canRequestStaffProductCreation={!!me && !me.canWriteHq && !!me.branch_id}
            staffProductCreationEnabled={settings?.allow_staff_product_creation}
            isHq={!!me?.isHq}
            dealerHouseManager={dealerHouseManager}
            dealerHouseUser={dealerHouseUser}
            branchBrand={branches.find((b) => b.id === branch)?.brand ?? null}
            brandFilter={brandFilter}
            onBrandFilterChange={setBrandFilter}
            brandOptions={brandOptions}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function ProductsTab({
  branchId,
  branches,
  onSelectBranch,
  canAdd,
  canManage,
  me,
  canRequestStaffProductCreation,
  staffProductCreationEnabled,
  isHq,
  dealerHouseManager,
  dealerHouseUser,
  branchBrand,
  brandFilter,
  onBrandFilterChange,
  brandOptions,
}: {
  branchId: string;
  branches: { id: string; name: string; brand: string | null }[];
  onSelectBranch: (id: string) => void;
  canAdd: boolean;
  canManage: boolean;
  me: Me | null | undefined;
  canRequestStaffProductCreation: boolean;
  staffProductCreationEnabled: boolean | undefined;
  isHq: boolean;
  dealerHouseManager: boolean;
  dealerHouseUser: boolean;
  branchBrand: string | null;
  brandFilter: string;
  onBrandFilterChange: (v: string) => void;
  brandOptions: string[];
}) {
  const { t } = useT();
  const { data: products = [] } = useProducts();
  const qc = useQueryClient();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const shownProducts = products.filter((p) => brandFilter === "any" || p.brand === brandFilter);
  // Dealer price comes from the product_costs RPC (0091), only for
  // can_see_cost roles; useProducts no longer carries purchase_price.
  const seeCost = canSeeCost(me?.roles);
  const { data: productCosts } = useProductCosts(
    shownProducts.map((p) => p.id),
    seeCost,
  );
  const costOf = (id: string) => productCosts?.get(id);
  function exportProductRows() {
    return shownProducts.map((p) => ({
      Brand: p.brand,
      Model: p.model,
      Variant: p.variant ?? "",
      Type: p.kind,
      Branch: branches.find((b) => b.id === p.branch_id)?.name ?? "",
      Cost: seeCost ? Number(costOf(p.id) ?? 0) : "",
      MRP: Number(p.sale_price),
      Warranty: p.warranty_months,
      "Reorder at": p.min_stock ?? 0,
    }));
  }
  function exportProductsCsv() {
    downloadCsv(exportProductRows(), `products-${branchId || "all"}.csv`);
  }
  // All-branches view (global branch selection) must not block adding:
  // the form carries its own branch pick, used only when the page branch
  // is "all"/empty. Picking it does not change the global selection.
  const [pickedBranch, setPickedBranch] = useState("");
  const targetBranchId = resolveProductTargetBranch(branchId, pickedBranch, branches);
  const canCreateForBranch = !!targetBranchId;
  const targetBranches =
    isHq || dealerHouseManager ? branches : branches.filter((b) => b.id === me?.branch_id);
  // Non-HQ users are locked to their own branch (BranchPicker) and may only add
  // products of that branch's brand. HQ keeps free choice of brand.
  // Dealer-house managers handle every brand, so the brand is never locked
  // or missing for them — their home branch legitimately has no brand.
  // Dealer-house staff of any role handle every brand, so their brand is
  // never locked and never "missing" (migration 0044). Showroom staff are
  // locked to their branch's brand; a showroom branch with no brand blocks
  // adding until an admin sets it.
  const targetBranchBrand = branches.find((b) => b.id === targetBranchId)?.brand ?? branchBrand;
  const brandLocked = !isHq && !dealerHouseUser && canCreateForBranch && !!targetBranchBrand;
  const brandMissing = !isHq && !dealerHouseUser && canCreateForBranch && !targetBranchBrand;
  const [adding, setAdding] = useState(false);
  const [variantOther, setVariantOther] = useState(false);
  const [f, setF] = useState({
    brand: "",
    model: "",
    variant: "",
    kind: "phone",
    purchase_price: "",
    sale_price: "",
    min_stock: "3",
    warranty_months: "12",
  });
  // Brand actually submitted: the branch's own brand when locked, else the typed value.
  const effectiveBrand = brandLocked ? (targetBranchBrand ?? "") : f.brand.trim();
  // Typing a brand selects the branch that carries it. HQ only — the brand
  // field is locked for showroom users, and dealer-house managers pick their
  // branch explicitly (their home branch carries every brand).
  function handleBrandChange(v: string) {
    setF({ ...f, brand: v });
    if (!isHq) return;
    const match = findBranchForBrand(branches, v);
    if (match && match.id !== branchId) {
      // Under All branches, fill the form pick instead of switching the
      // whole page (and global selection) away from All branches.
      if (branchId === "all" || !branchId) setPickedBranch(match.id);
      else onSelectBranch(match.id);
    }
  }
  // Picking a branch fills Brand with that branch's brand, so nobody has
  // to type the brand name for every product. The dealer house has no
  // brand, so Brand stays as typed there; "all" leaves it alone too.
  useEffect(() => {
    if (branchId === "all") return;
    setF((prev) => ({ ...prev, brand: brandAfterBranchChange(prev.brand, branchBrand) }));
  }, [branchId, branchBrand]);
  const [editing, setEditing] = useState<{
    id: string;
    brand: string;
    model: string;
    variant: string;
    kind: string;
    purchase_price: string;
    sale_price: string;
    min_stock: string;
    warranty_months: string;
  } | null>(null);
  async function add() {
    if (!canCreateForBranch) {
      toast.error(t("Choose a branch before adding a product"));
      return;
    }
    if (brandMissing) {
      toast.error(t("Your branch has no brand assigned. Ask an admin to set it."));
      return;
    }
    const brand = effectiveBrand;
    const model = f.model.trim();
    if (!brand || !model) {
      toast.error("Brand and model are required");
      return;
    }
    const purchase_price =
      f.purchase_price.trim() === "" ? NaN : Number(toEnglishDigits(f.purchase_price));
    const sale_price = f.sale_price.trim() === "" ? NaN : Number(toEnglishDigits(f.sale_price));
    const warranty_months = parseWarrantyMonths(f.warranty_months);
    if (purchase_price !== null && (!Number.isFinite(purchase_price) || purchase_price < 0)) {
      toast.error("Enter a valid purchase price");
      return;
    }
    if (!Number.isFinite(sale_price) || sale_price <= 0) {
      toast.error("Enter a valid sale price");
      return;
    }
    if (warranty_months === null) {
      toast.error(t("Warranty months must be a whole number from 0 to 120"));
      return;
    }
    const min_stock = f.min_stock.trim() === "" ? 0 : Number(toEnglishDigits(f.min_stock));
    if (!Number.isFinite(min_stock) || min_stock < 0) {
      toast.error("Reorder level must be zero or more");
      return;
    }
    setAdding(true);
    try {
      const { error } = await supabase.from("products").insert({
        ...f,
        branch_id: targetBranchId,
        brand,
        model,
        variant: f.variant.trim() || null,
        purchase_price,
        sale_price,
        min_stock,
        warranty_months,
      });
      if (error) {
        toast.error(error.message);
        return;
      }
      toast.success("Product added");
      setF({
        brand: "",
        model: "",
        variant: "",
        kind: "phone",
        purchase_price: "",
        sale_price: "",
        min_stock: "3",
        warranty_months: "12",
      });
      setVariantOther(false);
      qc.invalidateQueries({ queryKey: ["products"] });
      qc.invalidateQueries({ queryKey: ["product-costs"] });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setAdding(false);
    }
  }
  async function saveProduct() {
    if (!editing) return;
    const { id, ...fields } = editing;
    // Cost comes from the gated product_costs RPC; when it has not
    // loaded (or the role may not see cost) the field is empty. An
    // empty cost must preserve the stored purchase_price, not block
    // the whole edit with "Enter a valid purchase price".
    const purchase_price =
      fields.purchase_price.trim() === "" ? null : Number(toEnglishDigits(fields.purchase_price));
    const sale_price =
      fields.sale_price.trim() === "" ? NaN : Number(toEnglishDigits(fields.sale_price));
    const min_stock = Number(toEnglishDigits(fields.min_stock)) || 0;
    const warranty_months = parseWarrantyMonths(fields.warranty_months);
    if (!fields.brand.trim() || !fields.model.trim()) {
      toast.error("Brand and model are required");
      return;
    }
    if (purchase_price !== null && (!Number.isFinite(purchase_price) || purchase_price < 0)) {
      toast.error("Enter a valid purchase price");
      return;
    }
    if (!Number.isFinite(sale_price) || sale_price <= 0) {
      toast.error("Enter a valid sale price");
      return;
    }
    if (warranty_months === null) {
      toast.error(t("Warranty months must be a whole number from 0 to 120"));
      return;
    }
    if (min_stock < 0) {
      toast.error("Reorder level cannot be negative");
      return;
    }
    const { error } = await supabase
      .from("products")
      .update({
        brand: fields.brand.trim(),
        model: fields.model.trim(),
        variant: fields.variant.trim() || null,
        kind: fields.kind,
        ...(purchase_price !== null ? { purchase_price } : {}),
        sale_price,
        min_stock,
        warranty_months,
      })
      .eq("id", id);
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Product updated");
    setEditing(null);
    qc.invalidateQueries({ queryKey: ["products"] });
    qc.invalidateQueries({ queryKey: ["product-costs"] });
    qc.invalidateQueries({ queryKey: ["inventory"] });
  }
  async function deleteProduct(product: (typeof products)[number]) {
    if (
      !window.confirm(
        `Delete ${productLabel(product)}? This permanently deletes the product, its stock and its purchase history.`,
      )
    )
      return;
    const reason = window.prompt(`Reason for deleting ${productLabel(product)}?`);
    if (!reason?.trim()) return;
    const { error } = await supabase.rpc("delete_product", {
      _product: product.id,
      _reason: reason.trim(),
    });
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Product deleted");
    // H-1: deleting a product also deletes its stock and purchase history,
    // so every money list goes stale — not just products/inventory.
    void invalidateMoneyQueries(qc);
  }
  // delete_product is Super Admin only (migration 0087), so the Delete
  // button and its column follow that gate, not canDeleteBranchRecord.
  const isSuperAdmin = !!me?.roles.includes("super_admin");
  const canDeleteAny = isSuperAdmin && products.length > 0;
  return (
    <div className="space-y-3">
      {canRequestStaffProductCreation && staffProductCreationEnabled === false && (
        <Card className="border-warning/40 bg-warning/10 p-4 text-sm">
          {t(
            "Product creation is disabled for branch staff. Ask an admin to enable Allow staff to add products in Settings → Staff access.",
          )}
        </Card>
      )}
      {canAdd && (
        <Card className="flex flex-wrap items-end gap-2 p-4">
          <div className="w-full">
            <h2 className="font-semibold">{t("Add product")}</h2>
            <p className="text-sm text-muted-foreground">
              {t(
                "The product will be created for the selected branch and can then be used in purchases and inventory.",
              )}
            </p>
          </div>
          {(!branchId || branchId === "all") && (
            <div className="w-full space-y-1">
              <Label className="text-xs">{t("Branch for this product")} *</Label>
              <Select
                value={pickedBranch}
                onValueChange={(v) => {
                  setPickedBranch(v);
                  const b = branches.find((x) => x.id === v);
                  setF((prev) => ({
                    ...prev,
                    brand: brandAfterBranchChange(prev.brand, b?.brand ?? null),
                  }));
                }}
              >
                <SelectTrigger className="w-64">
                  <SelectValue placeholder={t("Choose a branch before adding a product")} />
                </SelectTrigger>
                <SelectContent>
                  {targetBranches.map((b) => (
                    <SelectItem key={b.id} value={b.id}>
                      {b.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-sm text-muted-foreground">
                {t("All branches is selected above. Choose which branch this product belongs to.")}
              </p>
            </div>
          )}
          {brandLocked && (
            <p className="w-full text-sm text-muted-foreground">
              {t("Brand is fixed to your branch's brand.")}
            </p>
          )}
          {dealerHouseManager && (
            <p className="w-full text-sm text-muted-foreground">
              {t("You manage the dealer house — you can add products for any brand.")}
            </p>
          )}
          {brandMissing && (
            <p className="w-full text-sm text-muted-foreground">
              {t("Your branch has no brand assigned. Ask an admin to set it.")}
            </p>
          )}
          {(["brand", "model", "purchase_price", "sale_price", "min_stock"] as const).map((k) => (
            <div key={k} className="space-y-1">
              <Label className="text-xs capitalize">
                {k === "min_stock" ? "Reorder at" : k.replace("_", " ")}
                {["brand", "model", "purchase_price", "sale_price"].includes(k) ? " *" : ""}
              </Label>
              <Input
                className="w-36"
                type="text"
                inputMode={
                  k.includes("price") ? "decimal" : k === "min_stock" ? "numeric" : undefined
                }
                value={k === "brand" && brandLocked ? (targetBranchBrand ?? "") : f[k]}
                disabled={k === "brand" && brandLocked}
                onChange={(e) =>
                  k === "brand"
                    ? handleBrandChange(e.target.value)
                    : setF({ ...f, [k]: e.target.value })
                }
              />
            </div>
          ))}
          <div className="space-y-1">
            <Label className="text-xs">{t("Variant")}</Label>
            <Select
              value={variantOther ? "__other__" : f.variant}
              onValueChange={(v) => {
                if (v === "__other__") {
                  setVariantOther(true);
                  setF({ ...f, variant: "" });
                } else {
                  setVariantOther(false);
                  setF({ ...f, variant: v });
                }
              }}
            >
              <SelectTrigger className="w-36">
                <SelectValue placeholder={t("Select variant")} />
              </SelectTrigger>
              <SelectContent>
                {variantOptions(products.map((p) => p.variant)).map((v) => (
                  <SelectItem key={v} value={v}>
                    {v}
                  </SelectItem>
                ))}
                <SelectItem value="__other__">{t("Other…")}</SelectItem>
              </SelectContent>
            </Select>
            {variantOther && (
              <Input
                className="w-36"
                placeholder={t("Type variant")}
                value={f.variant}
                onChange={(e) => setF({ ...f, variant: e.target.value })}
              />
            )}
          </div>
          <div className="space-y-1">
            <Label className="text-xs">{t("Warranty months")}</Label>
            <Input
              className="w-36"
              type="text"
              inputMode="numeric"
              value={f.warranty_months}
              onChange={(e) => setF({ ...f, warranty_months: e.target.value })}
            />
            <p className="max-w-40 text-xs text-muted-foreground">
              {t("Starts on sale date. 0 means no warranty policy is configured.")}
            </p>
          </div>
          <div className="space-y-1">
            <Label className="text-xs">{t("Product type")}</Label>
            <Select value={f.kind} onValueChange={(v) => setF({ ...f, kind: v })}>
              <SelectTrigger className="w-32">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="phone">Phone</SelectItem>
                <SelectItem value="accessory">Accessory</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <Button
            onClick={add}
            disabled={
              adding ||
              !effectiveBrand ||
              !f.model.trim() ||
              !canCreateForBranch ||
              brandMissing ||
              !f.purchase_price.trim() ||
              !f.sale_price.trim() ||
              !Number.isFinite(Number(toEnglishDigits(f.purchase_price))) ||
              !Number.isFinite(Number(toEnglishDigits(f.sale_price))) ||
              Number(toEnglishDigits(f.purchase_price)) < 0 ||
              Number(toEnglishDigits(f.sale_price)) <= 0 ||
              (f.min_stock.trim() !== "" &&
                (!Number.isFinite(Number(toEnglishDigits(f.min_stock))) ||
                  Number(toEnglishDigits(f.min_stock)) < 0)) ||
              parseWarrantyMonths(f.warranty_months) === null
            }
          >
            {adding ? t("Adding product…") : t("Add product")}
          </Button>
        </Card>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Brand</Label>
          <Select value={brandFilter} onValueChange={onBrandFilterChange}>
            <SelectTrigger className="w-40 bg-card">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="any">All brands</SelectItem>
              {brandOptions.map((b) => (
                <SelectItem key={b} value={b}>
                  {b}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <span className="self-end pb-2 text-sm text-muted-foreground">
          {shownProducts.length} of {products.length} products
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-2 self-end">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setExpanded(new Set(shownProducts.map((p) => p.id)))}
            disabled={!shownProducts.length}
          >
            Expand all
          </Button>
          <Button variant="outline" size="sm" onClick={() => setExpanded(new Set())}>
            Collapse all
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={exportProductsCsv}
            disabled={!shownProducts.length}
          >
            <Download className="mr-1 h-4 w-4" /> CSV
          </Button>
          <RecordExportButtons title="Product list" rows={exportProductRows()} />
        </div>
      </div>
      <Card>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-8" />
              <TableHead>Brand</TableHead>
              <TableHead>Model</TableHead>
              <TableHead>Type</TableHead>
              {canManage && <TableHead>Branch</TableHead>}
              {seeCost && <TableHead className="text-right">Cost</TableHead>}
              <TableHead className="text-right">MRP</TableHead>
              <TableHead className="text-right">{t("Warranty")}</TableHead>
              <TableHead className="text-right">Reorder at</TableHead>
              {canDeleteAny && <TableHead />}
            </TableRow>
          </TableHeader>
          <TableBody>
            {shownProducts.map((p) => (
              <Fragment key={p.id}>
                <TableRow>
                  <TableCell>
                    <button
                      type="button"
                      aria-label={expanded.has(p.id) ? "Collapse product" : "Expand product"}
                      onClick={() =>
                        setExpanded((prev) => {
                          const next = new Set(prev);
                          if (next.has(p.id)) next.delete(p.id);
                          else next.add(p.id);
                          return next;
                        })
                      }
                      className="rounded p-1 text-muted-foreground hover:bg-muted"
                    >
                      <ChevronRight
                        className={`h-4 w-4 transition-transform ${expanded.has(p.id) ? "rotate-90" : ""}`}
                      />
                    </button>
                  </TableCell>
                  <TableCell>{p.brand}</TableCell>
                  <TableCell>
                    {p.model} {p.variant}
                  </TableCell>
                  <TableCell className="capitalize">{p.kind}</TableCell>
                  {canManage && (
                    <TableCell>
                      {branches.find((branch) => branch.id === p.branch_id)?.name ??
                        (p.branch_id ? "Unknown branch" : "Unassigned")}
                    </TableCell>
                  )}
                  {seeCost && (
                    <TableCell className="text-right tabular">{taka(costOf(p.id))}</TableCell>
                  )}
                  <TableCell className="text-right tabular">{taka(p.sale_price)}</TableCell>
                  <TableCell className="text-right tabular">
                    {p.warranty_months > 0 ? `${p.warranty_months} ${t("months")}` : t("Not set")}
                  </TableCell>
                  <TableCell className="text-right tabular">{p.min_stock || "—"}</TableCell>
                  {(canManage || isSuperAdmin) && (
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-2">
                        {canManage && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              setEditing({
                                id: p.id,
                                brand: p.brand,
                                model: p.model,
                                variant: p.variant ?? "",
                                kind: p.kind,
                                purchase_price: String(costOf(p.id) ?? ""),
                                sale_price: String(p.sale_price),
                                min_stock: String(p.min_stock ?? 0),
                                warranty_months: String(p.warranty_months ?? 0),
                              })
                            }
                          >
                            Edit
                          </Button>
                        )}
                        {isSuperAdmin && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-destructive"
                            onClick={() => deleteProduct(p)}
                          >
                            Delete
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  )}
                </TableRow>
                {expanded.has(p.id) && (
                  <TableRow className="bg-muted/40">
                    <TableCell />
                    <TableCell
                      colSpan={6 + (seeCost ? 1 : 0) + (canManage ? 1 : 0) + (canDeleteAny ? 1 : 0)}
                      className="py-3"
                    >
                      <ProductImeis productId={p.id} branchId={branchId} />
                    </TableCell>
                  </TableRow>
                )}
              </Fragment>
            ))}
            {shownProducts.length === 0 && (
              <TableRow>
                <TableCell
                  colSpan={7 + (seeCost ? 1 : 0) + (canManage ? 1 : 0) + (canDeleteAny ? 1 : 0)}
                  className="py-8 text-center text-muted-foreground"
                >
                  {products.length
                    ? "No products match this brand filter."
                    : t("No products are available for this selection yet.")}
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
            <DialogTitle>Edit product</DialogTitle>
            <DialogDescription>
              {t(
                "Update product details and prices. Warranty changes apply only to devices sold after the change.",
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-3">
            {(
              ["brand", "model", "variant", "purchase_price", "sale_price", "min_stock"] as const
            ).map((field) => (
              <div key={field} className="space-y-1">
                <Label className="text-xs capitalize">
                  {field === "min_stock" ? "Reorder at" : field.replace("_", " ")}
                </Label>
                <Input
                  type="text"
                  inputMode={
                    field.includes("price")
                      ? "decimal"
                      : field === "min_stock"
                        ? "numeric"
                        : undefined
                  }
                  value={editing?.[field] ?? ""}
                  onChange={(e) =>
                    setEditing((current) =>
                      current ? { ...current, [field]: e.target.value } : current,
                    )
                  }
                />
              </div>
            ))}
            <div className="space-y-1">
              <Label className="text-xs">{t("Warranty months")}</Label>
              <Input
                type="text"
                inputMode="numeric"
                value={editing?.warranty_months ?? ""}
                onChange={(e) =>
                  setEditing((current) =>
                    current ? { ...current, warranty_months: e.target.value } : current,
                  )
                }
              />
              <p className="text-xs text-muted-foreground">
                {t("0 means no warranty policy is configured.")}
              </p>
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Type</Label>
              <Select
                value={editing?.kind ?? "phone"}
                onValueChange={(kind) =>
                  setEditing((current) => (current ? { ...current, kind } : current))
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="phone">Phone</SelectItem>
                  <SelectItem value="accessory">Accessory</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <Button
              className="col-span-2"
              disabled={
                !editing?.brand.trim() ||
                !editing.model.trim() ||
                Number(toEnglishDigits(editing.purchase_price)) < 0 ||
                Number(toEnglishDigits(editing.sale_price)) <= 0 ||
                parseWarrantyMonths(editing.warranty_months) === null
              }
              onClick={saveProduct}
            >
              Save changes
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** IMEIs of one product, loaded only when its row expands. */
function ProductImeis({ productId, branchId }: { productId: string; branchId: string }) {
  const { data: branches = [] } = useBranches();
  const { data: items = [] } = useQuery({
    queryKey: ["product-imeis", productId, branchId],
    // H-1: money lists live at most a day in cache (see query-invalidation.ts).
    gcTime: MONEY_CACHE_TTL_MS,
    queryFn: async () => {
      let q = supabase
        .from("inventory_items")
        .select("id,imei,imei2,status,branch_id")
        .eq("product_id", productId)
        .order("created_at", { ascending: false });
      if (branchId && branchId !== "all") q = q.eq("branch_id", branchId);
      return fetchAllPages(q, 1000, { tiebreaker: "id" });
    },
  });
  if (items.length === 0)
    return <p className="text-xs text-muted-foreground">No IMEIs for this product.</p>;
  return (
    <div>
      <div className="mb-1 text-xs font-semibold text-muted-foreground">IMEIs ({items.length})</div>
      <ul className="space-y-1">
        {items.slice(0, 50).map((i) => (
          <li key={i.id} className="flex flex-wrap items-center gap-x-2 text-xs">
            <Link
              to="/imei/$imei"
              params={{ imei: i.imei }}
              className="font-mono text-primary hover:underline"
            >
              {i.imei}
            </Link>
            {i.imei2 && (
              <Link
                to="/imei/$imei"
                params={{ imei: i.imei2! }}
                className="font-mono text-primary hover:underline"
              >
                IMEI 2: {i.imei2}
              </Link>
            )}
            <Badge className={statusVariant[i.status]} variant="outline">
              {i.status.replace("_", " ")}
            </Badge>
            <span className="text-muted-foreground">
              {branches.find((b) => b.id === i.branch_id)?.name ?? ""}
            </span>
          </li>
        ))}
        {items.length > 50 && (
          <li className="text-xs text-muted-foreground">
            + {items.length - 50} more — use the IMEI tab search to narrow down.
          </li>
        )}
      </ul>
    </div>
  );
}

function AddStock() {
  const { t } = useT();
  return (
    <Button asChild>
      <Link to="/purchases">{t("Create purchase order")}</Link>
    </Button>
  );
}
