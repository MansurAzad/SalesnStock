import { Fragment, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ScanButton } from "@/components/BarcodeScanner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { supabase } from "@/integrations/supabase/client";
import { findBlockingImeiRow, isValidImei, matchesImei } from "@/lib/imei";
import { parsePurchaseImeiRows } from "@/lib/purchase-imei";
import { EXPENSE_METHODS, methodLabel } from "@/lib/payment-methods";
import { productLabel, taka, useBranches, useMe, useProducts, useSettings } from "@/lib/erp";
import { canSeeCost, useProductCosts } from "@/lib/cost";
import { askDeleteReason, invalidateAfterCrud, isSuperAdmin } from "@/lib/full-crud-phase1";
import { deletePurchaseOrder, isDeletablePurchaseOrder } from "@/lib/full-crud-phase6";
import { useT } from "@/lib/i18n";
import { fetchAllPages } from "@/lib/paginated-query";
import { EntryDateField } from "@/components/EntryDateField";
import { applyEntryDate } from "@/lib/entry-date";
import { localToday } from "@/lib/date";
import type { Tables } from "@/integrations/supabase/types";

type PurchaseOrder = Tables<"purchase_orders">;
type DraftItem = {
  key: string;
  product_id: string;
  ordered_qty: string;
  unit_cost: string;
};
type ReceiptRow = {
  imei: string;
  imei2: string;
  cost: number;
};

const emptyDraftItem = (): DraftItem => ({
  key: crypto.randomUUID(),
  product_id: "",
  ordered_qty: "1",
  unit_cost: "",
});

function statusVariant(status: string): "default" | "outline" | "destructive" | "secondary" {
  if (status === "approved" || status === "partially_received") return "default";
  if (status === "received") return "outline";
  if (status === "cancelled") return "destructive";
  return "secondary";
}

function statusLabel(status: string, t: (key: string) => string) {
  return t(status.replaceAll("_", " "));
}

export function PurchaseOrders({ branch }: { branch: string }) {
  const qc = useQueryClient();
  const { t } = useT();
  const { data: me } = useMe();
  const { data: settings } = useSettings();
  const { data: branches = [] } = useBranches();
  const { data: suppliers = [] } = useQuery({
    queryKey: ["suppliers"],
    queryFn: async () => fetchAllPages(supabase.from("suppliers").select("*").order("name")),
  });
  const { data: products = [] } = useProducts();
  // Dealer price prefill from the product_costs RPC (0091), only for
  // can_see_cost roles. Branch managers/staff who draft orders type the
  // quoted unit cost themselves — the dealer price is never fetched
  // for them.
  const seeCost = canSeeCost(me?.roles);
  const { data: productCosts } = useProductCosts(
    products.map((p) => p.id),
    seeCost,
  );
  const { data: branchInventory = [] } = useQuery({
    queryKey: ["purchase-order-products", branch],
    enabled: !!branch && branch !== "all",
    queryFn: async () => {
      const rows = await fetchAllPages(
        supabase.from("inventory_items").select("product_id").eq("branch_id", branch),
      );
      return [...new Set(rows.map((row) => row.product_id))];
    },
  });
  const { data: orders = [], error: ordersError } = useQuery({
    queryKey: ["purchase-orders", branch],
    enabled: !!branch,
    queryFn: async () => {
      let query = supabase.from("purchase_orders").select("*").order("created_at", {
        ascending: false,
      });
      if (branch !== "all") query = query.eq("branch_id", branch);
      return fetchAllPages(query);
    },
  });
  const orderIds = useMemo(() => orders.map((order) => order.id), [orders]);
  const { data: orderItems = [], error: itemsError } = useQuery({
    queryKey: ["purchase-order-items", orderIds],
    enabled: orderIds.length > 0,
    queryFn: async () =>
      fetchAllPages(
        supabase
          .from("purchase_order_items")
          .select("*")
          .in("purchase_order_id", orderIds)
          .order("created_at"),
      ),
  });
  const { data: receipts = [], error: receiptsError } = useQuery({
    queryKey: ["purchase-order-receipts", orderIds],
    enabled: orderIds.length > 0,
    queryFn: async () =>
      fetchAllPages(
        supabase
          .from("purchase_order_receipts")
          .select("*")
          .in("purchase_order_id", orderIds)
          .order("received_at"),
      ),
  });

  const [draftSupplier, setDraftSupplier] = useState("");
  const [draftNote, setDraftNote] = useState("");
  const [draftItems, setDraftItems] = useState([emptyDraftItem()]);
  const [editingOrderId, setEditingOrderId] = useState<string | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [expandedOrderId, setExpandedOrderId] = useState<string | null>(null);
  const [receivingOrderId, setReceivingOrderId] = useState<string | null>(null);
  const [receiptTexts, setReceiptTexts] = useState<Record<string, string>>({});
  const [receiptInvoice, setReceiptInvoice] = useState("");
  const [receiptPaid, setReceiptPaid] = useState("0");
  const [receiptMethod, setReceiptMethod] = useState("cash");
  const [receiptNote, setReceiptNote] = useState("");
  const [entryDate, setEntryDate] = useState(() => localToday());
  const [entryReason, setEntryReason] = useState("");
  const [varianceReason, setVarianceReason] = useState("");
  const [savingReceipt, setSavingReceipt] = useState(false);

  const canCreateForBranch =
    !!me &&
    !!branch &&
    branch !== "all" &&
    (me.canWriteHq ||
      (me.branch_id === branch && me.roles.includes("branch_manager")) ||
      (!!settings?.allow_staff_purchasing &&
        me.branch_id === branch &&
        me.roles.some((role) => ["branch_manager", "sales", "accountant"].includes(role))));
  const availableProducts = useMemo(
    () =>
      me?.canWriteHq
        ? products
        : products.filter(
            (product) => product.branch_id === branch || branchInventory.includes(product.id),
          ),
    [branch, branchInventory, me?.canWriteHq, products],
  );
  const supplierById = useMemo(
    () => new Map(suppliers.map((supplier) => [supplier.id, supplier.name])),
    [suppliers],
  );
  const productById = useMemo(
    () => new Map(products.map((product) => [product.id, product])),
    [products],
  );

  const canManage = (order: PurchaseOrder) =>
    !!me &&
    (me.canWriteHq ||
      (me.branch_id === order.branch_id && me.roles.includes("branch_manager")) ||
      (!!settings?.allow_staff_purchasing &&
        me.branch_id === order.branch_id &&
        me.roles.some((role) => ["branch_manager", "sales", "accountant"].includes(role))));
  const canApprove = (order: PurchaseOrder) =>
    !!me &&
    (me.canWriteHq || (me.branch_id === order.branch_id && me.roles.includes("branch_manager")));

  function resetDraft() {
    setEditingOrderId(null);
    setDraftSupplier("");
    setDraftNote("");
    setDraftItems([emptyDraftItem()]);
  }

  function editDraft(order: PurchaseOrder) {
    const lines = orderItems
      .filter((item) => item.purchase_order_id === order.id)
      .map((item) => ({
        key: item.id,
        product_id: item.product_id,
        ordered_qty: String(item.ordered_qty),
        unit_cost: String(item.unit_cost),
      }));
    if (!lines.length) {
      toast.error("Could not load the purchase order items");
      return;
    }
    setEditingOrderId(order.id);
    setDraftSupplier(order.supplier_id);
    setDraftNote(order.note ?? "");
    setDraftItems(lines);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function saveDraft() {
    if (!canCreateForBranch) {
      toast.error("Choose a branch you are allowed to purchase for");
      return;
    }
    if (!draftSupplier) {
      toast.error("Choose a supplier");
      return;
    }
    const invalid = draftItems.find(
      (item) =>
        !item.product_id ||
        !Number.isInteger(Number(item.ordered_qty)) ||
        Number(item.ordered_qty) <= 0 ||
        !Number.isFinite(Number(item.unit_cost)) ||
        Number(item.unit_cost) < 0,
    );
    if (invalid) {
      toast.error(
        "Each line needs a product, positive whole-number quantity and non-negative cost",
      );
      return;
    }
    const uniqueProducts = new Set(draftItems.map((item) => item.product_id));
    if (uniqueProducts.size !== draftItems.length) {
      toast.error("A product can appear only once; increase its quantity instead");
      return;
    }
    setSavingDraft(true);
    const args = {
      _branch: branch,
      _supplier: draftSupplier,
      _note: draftNote.trim(),
      _items: draftItems.map((item) => ({
        product_id: item.product_id,
        ordered_qty: Number(item.ordered_qty),
        unit_cost: Number(item.unit_cost),
      })),
    };
    const result = editingOrderId
      ? await supabase.rpc("update_purchase_order", { ...args, _order: editingOrderId })
      : await supabase.rpc("create_purchase_order", args);
    setSavingDraft(false);
    if (result.error) {
      toast.error(result.error.message);
      return;
    }
    toast.success(
      editingOrderId ? "Draft purchase order updated" : "Purchase order saved as draft",
    );
    resetDraft();
    await qc.invalidateQueries();
  }

  async function submitOrder(order: PurchaseOrder) {
    const { error } = await supabase.rpc("submit_purchase_order", { _order: order.id });
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Purchase order submitted for approval");
    await qc.invalidateQueries();
  }

  async function approveOrder(order: PurchaseOrder) {
    const { error } = await supabase.rpc("approve_purchase_order", {
      _order: order.id,
      _note: "",
    });
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Purchase order approved");
    await qc.invalidateQueries();
  }

  async function cancelOrder(order: PurchaseOrder) {
    const reason = window.prompt("Enter the reason for cancelling this purchase order");
    if (reason === null) return;
    if (!reason.trim()) {
      toast.error("A cancellation reason is required");
      return;
    }
    const { error } = await supabase.rpc("cancel_purchase_order", {
      _order: order.id,
      _reason: reason.trim(),
    });
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Purchase order cancelled");
    await qc.invalidateQueries();
  }

  /**
   * 0079: delete a draft purchase order (Super Admin only — the RPC
   * enforces the same gate server-side). Its lines cascade; a received
   * order is never deleted (the RPC refuses anything but a draft).
   */
  async function deleteOrder(order: PurchaseOrder) {
    const reason = askDeleteReason(
      `Delete this draft purchase order (PO-${order.id.slice(0, 8).toUpperCase()})? It is permanently deleted.`,
      `Reason for deleting this purchase order?`,
    );
    if (reason === null) return;
    try {
      await deletePurchaseOrder(order.id, reason);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not delete the purchase order");
      return;
    }
    toast.success(t("Purchase order deleted"));
    // H-1: the order list — and the audit log — go stale.
    void invalidateAfterCrud(qc);
  }

  function startReceiving(order: PurchaseOrder) {
    setReceivingOrderId(order.id);
    setReceiptTexts({});
    setReceiptInvoice("");
    setReceiptPaid("0");
    setReceiptMethod("cash");
    setReceiptNote("");
    setVarianceReason("");
  }

  const receivingItems = orderItems.filter((item) => item.purchase_order_id === receivingOrderId);
  const parsedReceipt = receivingItems.flatMap((item) =>
    parsePurchaseImeiRows(receiptTexts[item.id] ?? "", Number(item.unit_cost)).map((row) => ({
      ...row,
      purchase_order_item_id: item.id,
      quotedCost: Number(item.unit_cost),
    })),
  );
  const invalidReceipt = parsedReceipt.some(
    (row) =>
      !isValidImei(row.imei) ||
      (row.imei2 !== "" && !isValidImei(row.imei2)) ||
      !Number.isFinite(row.cost) ||
      row.cost < 0,
  );
  const duplicateImeis =
    new Set(parsedReceipt.map((row) => row.imei)).size !== parsedReceipt.length;
  const receiptByLine = new Map<string, number>();
  for (const row of parsedReceipt) {
    receiptByLine.set(
      row.purchase_order_item_id,
      (receiptByLine.get(row.purchase_order_item_id) ?? 0) + 1,
    );
  }
  const quantityVariance = receivingItems.some(
    (item) => item.received_qty + (receiptByLine.get(item.id) ?? 0) > item.ordered_qty,
  );
  const costVariance = parsedReceipt.some(
    (row) => Math.round(row.cost * 100) !== Math.round(row.quotedCost * 100),
  );
  const requiresVarianceReason = quantityVariance || costVariance;
  const receiptTotal = parsedReceipt.reduce((sum, item) => sum + item.cost, 0);
  const paidNow = Number(receiptPaid || 0);

  async function receiveOrder() {
    const order = orders.find((row) => row.id === receivingOrderId);
    if (!order || !canManage(order)) {
      toast.error("You are not allowed to receive this purchase order");
      return;
    }
    if (!parsedReceipt.length || invalidReceipt || duplicateImeis) {
      toast.error("Enter unique, valid IMEIs and non-negative unit costs");
      return;
    }
    if (!Number.isFinite(paidNow) || paidNow < 0 || paidNow > receiptTotal) {
      toast.error("Paid amount must be between zero and the received total");
      return;
    }
    if (requiresVarianceReason && !varianceReason.trim()) {
      toast.error("Enter a reason for the quantity or cost variance");
      return;
    }
    setSavingReceipt(true);
    const uniqueImeis = [...new Set(parsedReceipt.map((row) => row.imei))];
    let existingItems: { imei: string; status: string | null }[] = [];
    let existingError: Error | null = null;
    try {
      existingItems = await fetchAllPages(
        supabase.from("inventory_items").select("imei,status").eq("branch_id", order.branch_id),
      );
    } catch (error) {
      existingError = error instanceof Error ? error : new Error(String(error));
    }
    if (existingError) {
      setSavingReceipt(false);
      toast.error(existingError.message);
      return;
    }
    // A 'returned' or 'damaged' row frees its IMEI for re-purchase
    // (0048 / 0055 reuse the row); any other live row blocks. The
    // server is the final guard.
    const matchedExisting = uniqueImeis
      .map((imei) => findBlockingImeiRow(existingItems ?? [], imei))
      .find((row) => row !== null);
    if (matchedExisting) {
      setSavingReceipt(false);
      toast.error(`IMEI ${matchedExisting.imei} is already in branch inventory`);
      return;
    }
    const { data: purchaseId, error } = await supabase.rpc("receive_purchase_order", {
      _order: order.id,
      _invoice: receiptInvoice,
      _items: parsedReceipt.map((row) => ({
        purchase_order_item_id: row.purchase_order_item_id,
        imei: row.imei,
        imei2: row.imei2,
        cost: row.cost,
      })),
      _paid: paidNow,
      _method: receiptMethod,
      _note: receiptNote.trim(),
      _variance_reason: varianceReason.trim(),
    });
    if (error) {
      setSavingReceipt(false);
      toast.error(error.message);
      return;
    }
    try {
      await applyEntryDate("purchase", purchaseId, entryDate, entryReason);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
    setSavingReceipt(false);
    toast.success(
      `${parsedReceipt.length} received IMEI${parsedReceipt.length === 1 ? "" : "s"} added to stock`,
    );
    setReceivingOrderId(null);
    await qc.invalidateQueries();
  }

  const queryError = ordersError ?? itemsError ?? receiptsError;

  return (
    <div className="space-y-4">
      {queryError && (
        <p className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          Could not load purchase orders: {queryError.message}
        </p>
      )}
      <Card className="space-y-4 p-4">
        <div>
          <h2 className="font-semibold">
            {editingOrderId ? t("Edit draft purchase order") : t("New purchase order")}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t(
              "Drafts and approvals do not change stock or the purchase ledger. Only received IMEIs do.",
            )}
          </p>
        </div>
        {!canCreateForBranch ? (
          <p className="text-sm text-muted-foreground">
            {t(
              "Choose a branch you manage. Branch staff can prepare orders when staff purchasing is enabled.",
            )}
          </p>
        ) : (
          <>
            <div className="grid gap-3 md:grid-cols-2">
              <div className="space-y-1">
                <Label>{t("Supplier")}</Label>
                <select
                  className="w-full rounded-md border bg-background px-2 py-2"
                  value={draftSupplier}
                  onChange={(event) => setDraftSupplier(event.target.value)}
                >
                  <option value="">{t("Choose supplier…")}</option>
                  {suppliers.map((supplier) => (
                    <option key={supplier.id} value={supplier.id}>
                      {supplier.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <Label>{t("Order note")}</Label>
                <Input
                  value={draftNote}
                  onChange={(event) => setDraftNote(event.target.value)}
                  placeholder="Optional"
                />
              </div>
            </div>
            <div className="space-y-2">
              {draftItems.map((item, index) => (
                <div
                  key={item.key}
                  className="grid gap-2 rounded-md border p-3 md:grid-cols-[1fr_120px_160px_auto]"
                >
                  <div className="space-y-1">
                    <Label>{t("Product")}</Label>
                    <select
                      className="w-full rounded-md border bg-background px-2 py-2"
                      value={item.product_id}
                      onChange={(event) => {
                        const dealerPrice = productCosts?.get(event.target.value);
                        setDraftItems((current) =>
                          current.map((line) =>
                            line.key === item.key
                              ? {
                                  ...line,
                                  product_id: event.target.value,
                                  unit_cost:
                                    dealerPrice !== undefined && !line.unit_cost
                                      ? String(dealerPrice)
                                      : line.unit_cost,
                                }
                              : line,
                          ),
                        );
                      }}
                    >
                      <option value="">{t("Choose product…")}</option>
                      {availableProducts.map((product) => (
                        <option key={product.id} value={product.id}>
                          {productLabel(product)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <Label>{t("Quantity")}</Label>
                    <Input
                      type="number"
                      min="1"
                      step="1"
                      value={item.ordered_qty}
                      onChange={(event) =>
                        setDraftItems((current) =>
                          current.map((line) =>
                            line.key === item.key
                              ? { ...line, ordered_qty: event.target.value }
                              : line,
                          ),
                        )
                      }
                    />
                  </div>
                  <div className="space-y-1">
                    <Label>{t("Quoted unit cost ৳")}</Label>
                    <Input
                      type="number"
                      min="0"
                      step="0.01"
                      value={item.unit_cost}
                      onChange={(event) =>
                        setDraftItems((current) =>
                          current.map((line) =>
                            line.key === item.key
                              ? { ...line, unit_cost: event.target.value }
                              : line,
                          ),
                        )
                      }
                    />
                  </div>
                  <div className="flex items-end gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setDraftItems((current) => [...current, emptyDraftItem()])}
                    >
                      {t("Add line")}
                    </Button>
                    {draftItems.length > 1 && (
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() =>
                          setDraftItems((current) =>
                            current.filter((line) => line.key !== item.key),
                          )
                        }
                      >
                        {t("Remove")}
                      </Button>
                    )}
                  </div>
                  <span className="text-xs text-muted-foreground md:col-span-4">
                    {t("Line")} {index + 1} · {t("Expected")}{" "}
                    {taka(Number(item.ordered_qty || 0) * Number(item.unit_cost || 0))}
                  </span>
                </div>
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button onClick={saveDraft} disabled={savingDraft || !draftSupplier}>
                {savingDraft
                  ? t("Saving…")
                  : editingOrderId
                    ? t("Save draft changes")
                    : t("Save as draft")}
              </Button>
              {editingOrderId && (
                <Button type="button" variant="outline" onClick={resetDraft}>
                  {t("Stop editing")}
                </Button>
              )}
            </div>
          </>
        )}
      </Card>

      {receivingOrderId && (
        <Card className="space-y-4 p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="font-semibold">{t("Receive purchase order")}</h2>
              <p className="text-sm text-muted-foreground">
                {t(
                  "Each submitted IMEI is received atomically into inventory and the purchase ledger.",
                )}
              </p>
            </div>
            <Button variant="outline" onClick={() => setReceivingOrderId(null)}>
              {t("Close")}
            </Button>
          </div>
          <div className="grid gap-3 md:grid-cols-3">
            <div className="space-y-1">
              <Label>{t("Supplier invoice no.")}</Label>
              <Input
                value={receiptInvoice}
                onChange={(event) => setReceiptInvoice(event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label>{t("Paid now ৳")}</Label>
              <Input
                type="number"
                min="0"
                step="0.01"
                value={receiptPaid}
                onChange={(event) => setReceiptPaid(event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label>{t("Payment method")}</Label>
              <select
                className="w-full rounded-md border bg-background px-2 py-2"
                value={receiptMethod}
                onChange={(event) => setReceiptMethod(event.target.value)}
              >
                {EXPENSE_METHODS.map((method) => (
                  <option key={method} value={method}>
                    {methodLabel(method)}
                  </option>
                ))}
              </select>
            </div>
            <EntryDateField
              value={entryDate}
              onChange={setEntryDate}
              reason={entryReason}
              onReasonChange={setEntryReason}
              id="po-entry-date"
            />
          </div>
          {receivingItems.map((item) => {
            const product = productById.get(item.product_id);
            return (
              <div key={item.id} className="space-y-2 rounded-md border p-3">
                <div className="flex flex-wrap justify-between gap-2 text-sm">
                  <strong>{productLabel(product)}</strong>
                  <span>
                    {t("Ordered")} {item.ordered_qty} · {t("Received")} {item.received_qty} ·{" "}
                    {t("Remaining")} {Math.max(0, item.ordered_qty - item.received_qty)} ·{" "}
                    {t("Quoted")} {taka(item.unit_cost)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <Label>
                    {t("IMEIs (one per line; optional columns: IMEI2, actual unit cost)")}
                  </Label>
                  <ScanButton
                    continuous
                    onScan={(code) => {
                      const existingRows = parsePurchaseImeiRows(
                        receiptTexts[item.id] ?? "",
                        Number(item.unit_cost),
                      );
                      if (existingRows.some((row) => matchesImei(row.imei, code))) {
                        toast.error("This IMEI has already been scanned for this order item");
                        return;
                      }
                      setReceiptTexts((current) => ({
                        ...current,
                        [item.id]: current[item.id] ? `${current[item.id]}\n${code}` : code,
                      }));
                    }}
                  />
                </div>
                <Textarea
                  rows={3}
                  className="font-mono text-xs"
                  value={receiptTexts[item.id] ?? ""}
                  onChange={(event) =>
                    setReceiptTexts((current) => ({ ...current, [item.id]: event.target.value }))
                  }
                  placeholder={t("IMEI or IMEI, IMEI2, actual unit cost")}
                />
              </div>
            );
          })}
          <div className="space-y-2">
            <Label>{t("Receipt note")}</Label>
            <Input value={receiptNote} onChange={(event) => setReceiptNote(event.target.value)} />
            {requiresVarianceReason && (
              <div className="space-y-1">
                <Label>{t("Quantity / cost variance reason (required)")}</Label>
                <Textarea
                  rows={2}
                  value={varianceReason}
                  onChange={(event) => setVarianceReason(event.target.value)}
                  placeholder={t("Explain the over/under-receipt or changed supplier cost")}
                />
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span>
                {parsedReceipt.length} {t("IMEIs")} · {t("Receipt cost")} {taka(receiptTotal)} ·{" "}
                {t("Due")}{" "}
                {taka(Math.max(0, receiptTotal - (Number.isFinite(paidNow) ? paidNow : 0)))}
              </span>
              {invalidReceipt && (
                <span className="text-destructive">Check IMEI and unit cost values.</span>
              )}
              {duplicateImeis && (
                <span className="text-destructive">Duplicate IMEI in this receipt.</span>
              )}
            </div>
            <Button
              onClick={receiveOrder}
              disabled={
                savingReceipt ||
                !parsedReceipt.length ||
                invalidReceipt ||
                duplicateImeis ||
                (requiresVarianceReason && !varianceReason.trim())
              }
            >
              {savingReceipt ? t("Receiving…") : t("Post received IMEIs")}
            </Button>
          </div>
        </Card>
      )}

      <Card>
        <div className="p-4">
          <h2 className="font-semibold">{t("Purchase orders")}</h2>
          <p className="text-sm text-muted-foreground">
            {t(
              "Branch managers or HQ admins approve orders. The creator or submitter cannot approve the order.",
            )}
          </p>
        </div>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("Date / reference")}</TableHead>
                <TableHead>{t("Supplier")}</TableHead>
                <TableHead>{t("Branch")}</TableHead>
                <TableHead>{t("Status")}</TableHead>
                <TableHead>{t("Quantity")}</TableHead>
                <TableHead className="text-right">{t("Expected")}</TableHead>
                <TableHead className="text-right">{t("Received cost")}</TableHead>
                <TableHead>{t("Actions")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {orders.map((order) => {
                const lines = orderItems.filter((item) => item.purchase_order_id === order.id);
                const received = receipts.filter(
                  (receipt) => receipt.purchase_order_id === order.id,
                );
                const orderedQty = lines.reduce((sum, line) => sum + line.ordered_qty, 0);
                const receivedQty = lines.reduce((sum, line) => sum + line.received_qty, 0);
                const expected = lines.reduce(
                  (sum, line) => sum + line.ordered_qty * line.unit_cost,
                  0,
                );
                const receivedCost = lines.reduce((sum, line) => sum + line.received_cost_total, 0);
                const isExpanded = expandedOrderId === order.id;
                const isReceiving = receivingOrderId === order.id;
                const canApproveThis =
                  canApprove(order) && order.created_by !== me?.id && order.submitted_by !== me?.id;
                const canManageDraft =
                  canManage(order) && (order.created_by === me?.id || canApprove(order));
                const canCancelOrder =
                  canApprove(order) ||
                  (order.created_by === me?.id &&
                    (order.status === "draft" || order.status === "submitted"));
                return (
                  <Fragment key={order.id}>
                    <TableRow key={order.id}>
                      <TableCell>
                        <button
                          className="text-left text-primary"
                          onClick={() => setExpandedOrderId(isExpanded ? null : order.id)}
                        >
                          PO-{order.id.slice(0, 8).toUpperCase()}
                        </button>
                        <div className="text-xs text-muted-foreground">
                          {new Date(order.created_at).toLocaleDateString()}
                        </div>
                      </TableCell>
                      <TableCell>{supplierById.get(order.supplier_id) ?? "—"}</TableCell>
                      <TableCell>
                        {branches.find((row) => row.id === order.branch_id)?.name ?? "—"}
                      </TableCell>
                      <TableCell>
                        <Badge variant={statusVariant(order.status)}>
                          {statusLabel(order.status, t)}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        {receivedQty} / {orderedQty}
                      </TableCell>
                      <TableCell className="text-right">{taka(expected)}</TableCell>
                      <TableCell className="text-right">{taka(receivedCost)}</TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          {order.status === "draft" && canManageDraft && (
                            <>
                              <Button size="sm" variant="outline" onClick={() => editDraft(order)}>
                                {t("Edit")}
                              </Button>
                              <Button size="sm" onClick={() => void submitOrder(order)}>
                                {t("Submit")}
                              </Button>
                            </>
                          )}
                          {order.status === "submitted" && canApproveThis && (
                            <Button size="sm" onClick={() => void approveOrder(order)}>
                              {t("Approve")}
                            </Button>
                          )}
                          {(order.status === "approved" || order.status === "partially_received") &&
                            canManage(order) && (
                              <Button
                                size="sm"
                                variant={isReceiving ? "secondary" : "outline"}
                                onClick={() =>
                                  isReceiving ? setReceivingOrderId(null) : startReceiving(order)
                                }
                              >
                                {isReceiving ? t("Receiving…") : t("Receive")}
                              </Button>
                            )}
                          {!["received", "cancelled"].includes(order.status) && canCancelOrder && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="text-destructive"
                              onClick={() => void cancelOrder(order)}
                            >
                              {t("Cancel")}
                            </Button>
                          )}
                          {isSuperAdmin(me) && isDeletablePurchaseOrder(order) && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="text-destructive"
                              onClick={() => void deleteOrder(order)}
                            >
                              {t("Delete")}
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                    {isExpanded && (
                      <TableRow className="bg-muted/30">
                        <TableCell colSpan={8}>
                          <div className="space-y-2">
                            {lines.map((line) => (
                              <div
                                key={line.id}
                                className="flex flex-wrap justify-between gap-2 text-sm"
                              >
                                <span>{productLabel(productById.get(line.product_id))}</span>
                                <span>
                                  {line.received_qty} / {line.ordered_qty} {t("units")} ·{" "}
                                  {t("Quote")} {taka(line.ordered_qty * line.unit_cost)} ·{" "}
                                  {t("Received")} {taka(line.received_cost_total)}
                                </span>
                              </div>
                            ))}
                            {order.note && (
                              <p className="text-sm">
                                {t("Note")}: {order.note}
                              </p>
                            )}
                            {order.approval_note && (
                              <p className="text-sm">
                                {t("Approval note")}: {order.approval_note}
                              </p>
                            )}
                            {order.cancel_reason && (
                              <p className="text-sm text-destructive">
                                {t("Cancellation")}: {order.cancel_reason}
                              </p>
                            )}
                            {received.map((receipt) => (
                              <div
                                key={receipt.id}
                                className="border-t pt-2 text-xs text-muted-foreground"
                              >
                                {t("Receipt")} {new Date(receipt.received_at).toLocaleString()}
                                {receipt.variance_reason &&
                                  ` · ${t("Variance")}: ${receipt.variance_reason}`}
                                {receipt.note && ` · ${receipt.note}`}
                              </div>
                            ))}
                            {order.status === "submitted" &&
                              (order.created_by === me?.id || order.submitted_by === me?.id) &&
                              !canApproveThis && (
                                <p className="text-xs text-muted-foreground">
                                  {t("The creator or submitter must not approve this order.")}
                                </p>
                              )}
                          </div>
                        </TableCell>
                      </TableRow>
                    )}
                  </Fragment>
                );
              })}
              {orders.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8} className="py-8 text-center text-muted-foreground">
                    {t("No purchase orders for this branch.")}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </Card>
    </div>
  );
}
