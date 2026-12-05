import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
import { ScanButton } from "@/components/BarcodeScanner";
import {
  canAddProduct,
  canDeleteBranchRecord,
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
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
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
  toEnglishDigits,
  variantOptions,
} from "@/lib/productForm";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { fetchAllPages } from "@/lib/paginated-query";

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
  validateSearch: (search: Record<string, unknown>) => ({
    q: typeof search["q"] === "string" ? search["q"] : undefined,
    branch: typeof search["branch"] === "string" ? search["branch"] : undefined,
    status: isInventoryStatusFilter(search["status"]) ? search["status"] : undefined,
    tab: search["tab"] === "products" ? "products" : undefined,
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
  const { t } = useT();
  const { data: me } = useMe();
  const { data: settings } = useSettings();
  const qc = useQueryClient();
  const [branch, setBranch] = useState(search.branch ?? "");
  const [status, setStatus] = useState<InventoryStatusFilter>(search.status ?? "in_stock");
  const [q, setQ] = useState(search.q ?? "");
  const { data: branches = [] } = useBranches();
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
    if (search.branch !== undefined) setBranch(search.branch);
    setStatus(search.status ?? "in_stock");
    setQ(search.q ?? "");
  }, [search.branch, search.q, search.status]);
  const { data: items = [] } = useQuery({
    queryKey: ["inventory", branch, status],
    enabled: !!branch,
    queryFn: async () => {
      let qq = supabase
        .from("inventory_items")
        .select("*, products(brand,model,variant,sale_price)")
        .order("created_at", { ascending: false });
      if (branch !== "all") qq = qq.eq("branch_id", branch);
      if (status !== "any") qq = qq.eq("status", status);
      return fetchAllPages(qq);
    },
  });
  const filtered = items.filter(
    (i) =>
      !q || i.imei.includes(q) || productLabel(i.products).toLowerCase().includes(q.toLowerCase()),
  );
  const bname = (id: string) => branches.find((b) => b.id === id)?.name ?? "";
  const canManageStock = (itemBranch: string) =>
    !!me && (me.canWriteHq || (me.roles.includes("branch_manager") && me.branch_id === itemBranch));
  const canManageAny = !!me && (me.canWriteHq || me.roles.includes("branch_manager"));

  async function setDamageStatus(id: string, damaged: boolean) {
    const reason = window.prompt(
      damaged
        ? "Why is this item being marked damaged?"
        : "Why is this item being restored to stock?",
    );
    if (!reason?.trim()) return;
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
  }

  async function deleteInventoryItem(id: string, imei: string) {
    const reason = window.prompt(
      `Delete IMEI ${imei}? This permanently deletes the item and its history.`,
    );
    if (!reason?.trim()) return;
    const { error } = await supabase.rpc("delete_inventory_item", {
      _item: id,
      _reason: reason.trim(),
    });
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Item deleted");
    qc.invalidateQueries({ queryKey: ["inventory"] });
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
    qc.invalidateQueries({ queryKey: ["inventory"] });
  }

  async function adjustStock(id: string, direction: "add" | "remove") {
    const reason = window.prompt(
      direction === "remove"
        ? "Why is this phone written off the shelf?"
        : "Why is this phone being added back to stock?",
    );
    if (!reason?.trim()) return;
    const { data: voucher, error } = await supabase.rpc("adjust_inventory", {
      _item: id,
      _direction: direction,
      _reason: reason.trim(),
    });
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success(`Adjustment voucher ${voucher} recorded`);
    qc.invalidateQueries({ queryKey: ["inventory"] });
  }

  return (
    <div>
      <PageHeader title={t("Inventory")}>
        <BranchPicker value={branch} onChange={setBranch} allowAll defaultOwnBranch />
        {me && (me.canWriteHq || (!!me.branch_id && me.roles.includes("branch_manager"))) && (
          <AddStock />
        )}
      </PageHeader>
      <Tabs key={search.tab ?? "items"} defaultValue={search.tab ?? "items"}>
        <TabsList>
          <TabsTrigger value="items">IMEI</TabsTrigger>
          <TabsTrigger value="products">{t("Products")}</TabsTrigger>
        </TabsList>
        <TabsContent value="items">
          <div className="mb-3 flex gap-2">
            <Input
              placeholder={t("Search") + " IMEI / model"}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              className="max-w-xs bg-card"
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
            {status === "damaged" && filtered.length > 0 && canManageAny && (
              <Button
                size="sm"
                variant="outline"
                className="text-destructive"
                onClick={deleteAllDamaged}
              >
                Delete all damaged
              </Button>
            )}
            <div className="ml-auto self-center text-sm text-muted-foreground">
              {filtered.length} pcs
            </div>
          </div>
          <Card>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>IMEI</TableHead>
                  <TableHead>{t("Product")}</TableHead>
                  <TableHead>{t("Branch")}</TableHead>
                  <TableHead>{t("Status")}</TableHead>
                  {me?.isHq && <TableHead className="text-right">Cost</TableHead>}
                  <TableHead className="text-right">{t("Price")}</TableHead>
                  {canManageAny && <TableHead />}
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((i) => (
                  <TableRow key={i.id}>
                    <TableCell className="font-mono text-xs">
                      {i.status === "sold" ? (
                        <Link
                          to="/service"
                          search={{ imei: i.imei }}
                          className="text-primary hover:underline"
                        >
                          {i.imei}
                        </Link>
                      ) : (
                        i.imei
                      )}
                    </TableCell>
                    <TableCell>{productLabel(i.products)}</TableCell>
                    <TableCell>{bname(i.branch_id)}</TableCell>
                    <TableCell>
                      <Badge className={statusVariant[i.status]} variant="outline">
                        {i.status.replace("_", " ")}
                      </Badge>
                    </TableCell>
                    {me?.isHq && (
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
                                onClick={() => setDamageStatus(i.id, true)}
                              >
                                Mark damaged
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => adjustStock(i.id, "remove")}
                              >
                                Write off
                              </Button>
                            </>
                          )}
                          {i.status === "damaged" && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => setDamageStatus(i.id, false)}
                            >
                              Restore
                            </Button>
                          )}
                          {i.status === "returned" && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => adjustStock(i.id, "add")}
                            >
                              Add back to stock
                            </Button>
                          )}
                          {(i.status === "in_stock" || i.status === "damaged") && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="text-destructive"
                              onClick={() => deleteInventoryItem(i.id, i.imei)}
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
        <TabsContent value="products">
          <ProductsTab
            branchId={branch}
            branches={branches}
            onSelectBranch={setBranch}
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
}) {
  const { t } = useT();
  const { data: products = [] } = useProducts();
  const qc = useQueryClient();
  const canCreateForBranch = !!branchId && branchId !== "all";
  // Non-HQ users are locked to their own branch (BranchPicker) and may only add
  // products of that branch's brand. HQ keeps free choice of brand.
  // Dealer-house managers handle every brand, so the brand is never locked
  // or missing for them — their home branch legitimately has no brand.
  // Dealer-house staff of any role handle every brand, so their brand is
  // never locked and never "missing" (migration 0044). Showroom staff are
  // locked to their branch's brand; a showroom branch with no brand blocks
  // adding until an admin sets it.
  const brandLocked = !isHq && !dealerHouseUser && canCreateForBranch && !!branchBrand;
  const brandMissing = !isHq && !dealerHouseUser && canCreateForBranch && !branchBrand;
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
  const effectiveBrand = brandLocked ? (branchBrand ?? "") : f.brand.trim();
  // Typing a brand selects the branch that carries it. HQ only — the brand
  // field is locked for showroom users, and dealer-house managers pick their
  // branch explicitly (their home branch carries every brand).
  function handleBrandChange(v: string) {
    setF({ ...f, brand: v });
    if (!isHq) return;
    const match = findBranchForBrand(branches, v);
    if (match && match.id !== branchId) onSelectBranch(match.id);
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
    if (!Number.isFinite(purchase_price) || purchase_price < 0) {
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
        branch_id: branchId,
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
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setAdding(false);
    }
  }
  async function saveProduct() {
    if (!editing) return;
    const { id, ...fields } = editing;
    const purchase_price =
      fields.purchase_price.trim() === "" ? NaN : Number(toEnglishDigits(fields.purchase_price));
    const sale_price =
      fields.sale_price.trim() === "" ? NaN : Number(toEnglishDigits(fields.sale_price));
    const min_stock = Number(toEnglishDigits(fields.min_stock)) || 0;
    const warranty_months = parseWarrantyMonths(fields.warranty_months);
    if (!fields.brand.trim() || !fields.model.trim()) {
      toast.error("Brand and model are required");
      return;
    }
    if (!Number.isFinite(purchase_price) || purchase_price < 0) {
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
        ...fields,
        brand: fields.brand.trim(),
        model: fields.model.trim(),
        variant: fields.variant.trim() || null,
        purchase_price,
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
    qc.invalidateQueries({ queryKey: ["products"] });
    qc.invalidateQueries({ queryKey: ["inventory"] });
  }
  // The actions column shows whenever any listed product can be deleted
  // by this user (HQ can delete any product; a branch manager only their
  // own branch's; auditors never).
  const canDeleteAny = products.some((p) => canDeleteBranchRecord(me, p.branch_id));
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
          {!canCreateForBranch && (
            <p className="w-full text-sm text-muted-foreground">
              {t("Choose a branch above to add a product for that branch.")}
            </p>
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
                value={k === "brand" && brandLocked ? (branchBrand ?? "") : f[k]}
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
      <Card>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Brand</TableHead>
              <TableHead>Model</TableHead>
              <TableHead>Type</TableHead>
              {canManage && <TableHead>Branch</TableHead>}
              <TableHead className="text-right">Cost</TableHead>
              <TableHead className="text-right">MRP</TableHead>
              <TableHead className="text-right">{t("Warranty")}</TableHead>
              <TableHead className="text-right">Reorder at</TableHead>
              {canDeleteAny && <TableHead />}
            </TableRow>
          </TableHeader>
          <TableBody>
            {products.map((p) => (
              <TableRow key={p.id}>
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
                <TableCell className="text-right tabular">{taka(p.purchase_price)}</TableCell>
                <TableCell className="text-right tabular">{taka(p.sale_price)}</TableCell>
                <TableCell className="text-right tabular">
                  {p.warranty_months > 0 ? `${p.warranty_months} ${t("months")}` : t("Not set")}
                </TableCell>
                <TableCell className="text-right tabular">{p.min_stock || "—"}</TableCell>
                {(canManage || canDeleteBranchRecord(me, p.branch_id)) && (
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
                              purchase_price: String(p.purchase_price),
                              sale_price: String(p.sale_price),
                              min_stock: String(p.min_stock ?? 0),
                              warranty_months: String(p.warranty_months ?? 0),
                            })
                          }
                        >
                          Edit
                        </Button>
                      )}
                      {canDeleteBranchRecord(me, p.branch_id) && (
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
            ))}
            {products.length === 0 && (
              <TableRow>
                <TableCell
                  colSpan={7 + (canManage ? 1 : 0) + (canDeleteAny ? 1 : 0)}
                  className="py-8 text-center text-muted-foreground"
                >
                  {t("No products are available for this selection yet.")}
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

function AddStock() {
  const { t } = useT();
  return (
    <Button asChild>
      <Link to="/purchases">{t("Create purchase order")}</Link>
    </Button>
  );
}
