import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/BranchPicker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { taka, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { useOnline } from "@/lib/offline";
import { fetchPriceList } from "@/lib/price-list";
import { fetchRetailerAssignments, fetchRetailers, fetchSrUsers } from "@/lib/retailers";
import { downloadXlsx } from "@/lib/xlsx";
import { PdfSheetsButton } from "@/components/ListTools";
import {
  SO_STATUS_LABELS,
  allocateSalesOrderAuto,
  allocateSalesOrderItems,
  approveSalesOrder,
  cancelSalesOrder,
  canManageSalesOrders,
  createSalesOrder,
  deleteSalesOrder,
  deliverSalesOrder,
  enqueueSalesOrder,
  expireSalesOrders,
  getSalesOrder,
  getSalesOrderReports,
  getSalesOrders,
  isExpiringSoon,
  isOpenSalesOrder,
  isSalesOrderReadOnly,
  lineRemaining,
  lineUnallocated,
  previewOrderTotal,
  releaseSalesOrderAllocation,
  salesOrderChallanHtml,
  salesOrderExcelRows,
  salesOrderPrintHtml,
  salesOrderStockOptions,
  salesOrderWhatsAppText,
  updateSalesOrder,
  type SalesOrderLineInput,
  type SalesOrderRow,
} from "@/lib/sales-orders";

export const Route = createFileRoute("/_authenticated/sales-orders")({
  head: () => ({ meta: [{ title: "Sales orders — Dealer ERP" }] }),
  component: SalesOrdersPage,
});

function openPrint(html: string) {
  const w = window.open("", "_blank");
  if (!w) {
    toast.error("Allow pop-ups to print");
    return;
  }
  w.document.write(html);
  w.document.close();
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

type DraftLine = { product_id: string; qty: string; unit_price: string };

function SalesOrdersPage() {
  const { t } = useT();
  const { data: me } = useMe();
  const qc = useQueryClient();
  const online = useOnline();
  const roles = me?.roles ?? [];
  const manage = canManageSalesOrders(roles);
  const readOnly = isSalesOrderReadOnly(roles);
  const isSr = roles.includes("sr");
  const isSuper = roles.includes("super_admin");

  const [status, setStatus] = useState("open");
  const [search, setSearch] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [showReports, setShowReports] = useState(false);
  const [busy, setBusy] = useState(false);

  const ordersQ = useQuery({
    queryKey: ["sales-orders", status, search, from, to],
    queryFn: () =>
      getSalesOrders({
        status: status || null,
        search: search.trim() || null,
        from: from || null,
        to: to || null,
      }),
  });
  const rows = useMemo(() => ordersQ.data?.rows ?? [], [ordersQ.data]);
  const selected = rows.find((r) => r.id === selectedId) ?? null;

  const detailQ = useQuery({
    queryKey: ["sales-order", selectedId],
    enabled: !!selectedId,
    queryFn: () => getSalesOrder(selectedId),
  });
  const reportsQ = useQuery({
    queryKey: ["sales-order-reports", from, to],
    enabled: showReports,
    queryFn: () => getSalesOrderReports(from || null, to || null),
  });

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ["sales-orders"] });
    await qc.invalidateQueries({ queryKey: ["sales-order"] });
    await qc.invalidateQueries({ queryKey: ["sales-order-reports"] });
    await qc.invalidateQueries({ queryKey: ["sales-order-stock"] });
  };

  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    try {
      const msg = await fn();
      toast.success(msg);
      await refresh();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const openRows = rows.filter((r) => isOpenSalesOrder(r.status));
  const pendingApproval = rows.filter((r) => r.status === "pending_approval");
  const expiring = rows.filter((r) => isExpiringSoon(r));

  return (
    <div className="space-y-4">
      <PageHeader title={t("Sales orders")} />
      <p className="text-sm text-muted-foreground">
        {t(
          "Retailer order → approval (credit check) → IMEI reservation → challan and invoice at delivery. No stock or ledger moves until delivery.",
        )}
        {!online && ` ${t("You are offline — new orders will queue on this device.")}`}
      </p>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">{t("Open orders")}</div>
          <div className="text-xl font-bold">{openRows.length}</div>
          <div className="text-xs">{taka(openRows.reduce((s, r) => s + r.remaining_value, 0))}</div>
        </Card>
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">{t("Pending approval")}</div>
          <div className="text-xl font-bold">{pendingApproval.length}</div>
          <div className="text-xs">
            {taka(pendingApproval.reduce((s, r) => s + r.remaining_value, 0))}
          </div>
        </Card>
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">{t("Reserved IMEIs")}</div>
          <div className="text-xl font-bold">{rows.reduce((s, r) => s + r.qty_reserved, 0)}</div>
        </Card>
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">{t("Expiring in 2 days")}</div>
          <div className="text-xl font-bold">{expiring.length}</div>
          <div className="text-xs">{taka(expiring.reduce((s, r) => s + r.remaining_value, 0))}</div>
        </Card>
      </div>

      {!readOnly && <CreateOrderForm manage={manage} online={online} onDone={refresh} />}

      <Card className="space-y-3 p-4">
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <Label>{t("Status")}</Label>
            <Select value={status} onValueChange={setStatus}>
              <SelectTrigger className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="open">{t("Open orders")}</SelectItem>
                <SelectItem value="all">{t("All orders")}</SelectItem>
                {Object.entries(SO_STATUS_LABELS).map(([k, v]) => (
                  <SelectItem key={k} value={k}>
                    {t(v)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="min-w-48 flex-1">
            <Label>{t("Search")}</Label>
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("Order no, retailer, phone, IMEI, brand")}
            />
          </div>
          <div>
            <Label>{t("From")}</Label>
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <Label>{t("To")}</Label>
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
          <Button
            variant="outline"
            onClick={() =>
              downloadXlsx(
                [{ name: "Sales orders", rows: salesOrderExcelRows(rows) }],
                "sales-orders.xlsx",
              )
            }
          >
            Excel
          </Button>
          <PdfSheetsButton
            title="Sales orders"
            sheets={() => [{ name: "Sales orders", rows: salesOrderExcelRows(rows) }]}
          />
          <Button variant="outline" onClick={() => setShowReports((s) => !s)}>
            {t("Reports")}
          </Button>
          {manage && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const r = await expireSalesOrders();
                  return `${r.expired} ${t("orders expired")}`;
                })
              }
            >
              {t("Expire stale orders")}
            </Button>
          )}
        </div>

        {showReports && reportsQ.data && (
          <div className="grid gap-3 text-sm md:grid-cols-3">
            <div>
              <div className="font-semibold">{t("Pending value by SR")}</div>
              {reportsQ.data.pending_by_sr.map((r) => (
                <div key={r.sr_user_id} className="flex justify-between">
                  <span>
                    {r.sr_name ?? "—"} ({r.orders})
                  </span>
                  <span>{taka(r.value)}</span>
                </div>
              ))}
              {reportsQ.data.pending_by_sr.length === 0 && <div>—</div>}
            </div>
            <div>
              <div className="font-semibold">{t("Pending value by brand")}</div>
              {reportsQ.data.pending_by_brand.map((r) => (
                <div key={r.brand} className="flex justify-between">
                  <span>
                    {r.brand} ({r.orders})
                  </span>
                  <span>{taka(r.value)}</span>
                </div>
              ))}
              {reportsQ.data.pending_by_brand.length === 0 && <div>—</div>}
            </div>
            <div>
              <div className="font-semibold">{t("Ageing (open orders)")}</div>
              {reportsQ.data.ageing.map((r) => (
                <div key={r.bucket} className="flex justify-between">
                  <span>
                    {r.bucket} ({r.orders})
                  </span>
                  <span>{taka(r.value)}</span>
                </div>
              ))}
              <div className="mt-2 font-semibold">{t("Delivered in period")}</div>
              <div>
                {reportsQ.data.delivered_period.challans} {t("challans")} ·{" "}
                {reportsQ.data.delivered_period.qty} pcs ·{" "}
                {taka(reportsQ.data.delivered_period.value)}
              </div>
            </div>
          </div>
        )}

        {ordersQ.isLoading && <p className="text-sm">{t("Loading…")}</p>}
        {ordersQ.error && <p className="text-sm text-destructive">{errText(ordersQ.error)}</p>}
        {!ordersQ.isLoading && rows.length === 0 && (
          <p className="text-sm text-muted-foreground">{t("No sales orders found.")}</p>
        )}
        <div className="space-y-2">
          {rows.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => setSelectedId(r.id === selectedId ? "" : r.id)}
              className={`w-full rounded-md border p-3 text-left ${r.id === selectedId ? "border-primary" : ""}`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{r.order_no}</span>
                <Badge variant={r.status === "pending_approval" ? "destructive" : "secondary"}>
                  {t(SO_STATUS_LABELS[r.status] ?? r.status)}
                </Badge>
                {isExpiringSoon(r) && <Badge variant="outline">{t("Expiring soon")}</Badge>}
                {r.credit?.overdue && isOpenSalesOrder(r.status) && (
                  <Badge variant="destructive">{t("Retailer overdue")}</Badge>
                )}
                <span className="text-sm">
                  {r.retailer_name} · {r.brand} · SR {r.sr_name ?? "—"}
                </span>
                <span className="ml-auto font-semibold">{taka(r.total)}</span>
              </div>
              <div className="mt-1 text-xs text-muted-foreground">
                {r.order_date} → {t("valid")} {r.valid_until} · {r.age_days} {t("days old")} ·{" "}
                {r.qty_delivered}/{r.qty_ordered} {t("delivered")} · {r.qty_reserved}{" "}
                {t("reserved")} · {t("remaining")} {taka(r.remaining_value)}
              </div>
            </button>
          ))}
        </div>
      </Card>

      {selected && (
        <OrderDetail
          row={detailQ.data?.order ?? selected}
          events={detailQ.data?.events ?? []}
          manage={manage}
          isSr={isSr}
          isSuper={isSuper}
          readOnly={readOnly}
          busy={busy}
          run={run}
        />
      )}
    </div>
  );
}

function CreateOrderForm({
  manage,
  online,
  onDone,
}: {
  manage: boolean;
  online: boolean;
  onDone: () => Promise<void>;
}) {
  const { t } = useT();
  const { data: me } = useMe();
  const [assignmentId, setAssignmentId] = useState("");
  const [lines, setLines] = useState<DraftLine[]>([{ product_id: "", qty: "1", unit_price: "" }]);
  const [validDays, setValidDays] = useState("7");
  const [note, setNote] = useState("");
  const [overrideReason, setOverrideReason] = useState("");
  const [busy, setBusy] = useState(false);

  const retailersQ = useQuery({ queryKey: ["retailers"], queryFn: fetchRetailers });
  const assignmentsQ = useQuery({
    queryKey: ["retailer-assignments"],
    queryFn: fetchRetailerAssignments,
  });
  const srUsersQ = useQuery({ queryKey: ["sr-users"], queryFn: fetchSrUsers });
  const priceQ = useQuery({
    queryKey: ["price-list", "sales-order"],
    queryFn: () => fetchPriceList(),
  });

  const retailerById = useMemo(
    () => new Map((retailersQ.data ?? []).map((r) => [r.id, r])),
    [retailersQ.data],
  );
  const srName = useMemo(
    () => new Map((srUsersQ.data ?? []).map((u) => [u.id, u.full_name ?? u.email])),
    [srUsersQ.data],
  );
  const assignments = (assignmentsQ.data ?? []).filter(
    (a) =>
      a.active &&
      retailerById.get(a.retailer_id)?.status === "active" &&
      retailerById.get(a.retailer_id)?.approval_status === "approved",
  );
  const assignment = assignments.find((a) => a.id === assignmentId);
  const retailer = assignment ? retailerById.get(assignment.retailer_id) : undefined;
  const products = (priceQ.data?.rows ?? []).filter(
    (p) => !assignment || p.brand.toLowerCase() === assignment.brand.toLowerCase(),
  );
  const priceByProduct = useMemo(
    () => new Map((priceQ.data?.rows ?? []).map((r) => [r.product_id, r])),
    [priceQ.data],
  );

  const preview = previewOrderTotal(
    lines
      .filter((l) => l.product_id)
      .map((l) => ({
        qty: Number(l.qty) || 0,
        unit_price: Number(l.unit_price) || priceByProduct.get(l.product_id)?.retailer_price || 0,
      })),
    retailer?.discount_pct ?? 0,
  );

  const submit = async () => {
    if (!assignment) {
      toast.error(t("Select a retailer assignment first"));
      return;
    }
    const clean: SalesOrderLineInput[] = lines
      .filter((l) => l.product_id && Number(l.qty) > 0)
      .map((l) => ({
        product_id: l.product_id,
        qty: Number(l.qty),
        unit_price: l.unit_price ? Number(l.unit_price) : null,
      }));
    if (clean.length === 0) {
      toast.error(t("Add at least one product line"));
      return;
    }
    setBusy(true);
    try {
      const input = {
        assignment: assignment.id,
        lines: clean,
        validDays: Number(validDays) || 7,
        note: note.trim() || null,
        overrideReason: overrideReason.trim() || null,
      };
      if (!online) {
        await enqueueSalesOrder(
          input,
          `Sales order — ${retailer?.shop_name ?? ""} (${assignment.brand})`,
          me?.id,
        );
        toast.success(t("Offline: order queued on this device and will sync when online"));
      } else {
        const r = await createSalesOrder(input);
        toast.success(`${r.order_no} ${t("created — pending approval")} · ${taka(r.total)}`);
      }
      setLines([{ product_id: "", qty: "1", unit_price: "" }]);
      setNote("");
      setOverrideReason("");
      await onDone();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="space-y-3 p-4">
      <div className="font-semibold">{t("New sales order")}</div>
      <div className="grid gap-2 md:grid-cols-3">
        <div>
          <Label>{t("Retailer (SR assignment)")}</Label>
          <Select value={assignmentId} onValueChange={setAssignmentId}>
            <SelectTrigger>
              <SelectValue placeholder={t("Select retailer")} />
            </SelectTrigger>
            <SelectContent>
              {assignments.map((a) => (
                <SelectItem key={a.id} value={a.id}>
                  {retailerById.get(a.retailer_id)?.shop_name} · {a.brand} · SR{" "}
                  {srName.get(a.sr_user_id) ?? ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {retailer && (
            <p className="mt-1 text-xs text-muted-foreground">
              {t("Credit limit")} {taka(retailer.credit_limit)} · {t("discount")}{" "}
              {retailer.discount_pct}% · {t("payment")} {retailer.payment_days} {t("days")}
            </p>
          )}
        </div>
        <div>
          <Label>{t("Valid for (days)")}</Label>
          <Input
            type="number"
            min={1}
            max={90}
            value={validDays}
            onChange={(e) => setValidDays(e.target.value)}
          />
        </div>
        <div>
          <Label>{t("Note")}</Label>
          <Input value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
      </div>

      {lines.map((line, i) => {
        const price = priceByProduct.get(line.product_id);
        return (
          <div key={i} className="grid items-end gap-2 md:grid-cols-[1fr_110px_150px_auto]">
            <div>
              <Label>{t("Product")}</Label>
              <Select
                value={line.product_id}
                onValueChange={(v) =>
                  setLines(lines.map((l, j) => (j === i ? { ...l, product_id: v } : l)))
                }
              >
                <SelectTrigger>
                  <SelectValue placeholder={t("Select product")} />
                </SelectTrigger>
                <SelectContent>
                  {products.map((p) => (
                    <SelectItem key={p.product_id} value={p.product_id}>
                      {p.brand} {p.model} {p.variant ?? ""} — {taka(p.retailer_price)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {price?.min_price != null && (
                <p className="mt-1 text-xs text-muted-foreground">
                  {t("Minimum price")} {taka(price.min_price)}
                </p>
              )}
            </div>
            <div>
              <Label>{t("Qty")}</Label>
              <Input
                type="number"
                min={1}
                value={line.qty}
                onChange={(e) =>
                  setLines(lines.map((l, j) => (j === i ? { ...l, qty: e.target.value } : l)))
                }
              />
            </div>
            <div>
              <Label>{t("Unit price (blank = retailer price)")}</Label>
              <Input
                type="number"
                min={0}
                value={line.unit_price}
                placeholder={price ? String(price.retailer_price) : ""}
                onChange={(e) =>
                  setLines(
                    lines.map((l, j) => (j === i ? { ...l, unit_price: e.target.value } : l)),
                  )
                }
              />
            </div>
            <Button
              variant="outline"
              disabled={lines.length === 1}
              onClick={() => setLines(lines.filter((_, j) => j !== i))}
            >
              {t("Remove")}
            </Button>
          </div>
        );
      })}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          onClick={() => setLines([...lines, { product_id: "", qty: "1", unit_price: "" }])}
        >
          {t("Add line")}
        </Button>
        <span className="text-sm">
          {t("Subtotal")} {taka(preview.subtotal)}
          {preview.discount > 0 && ` · ${t("discount")} -${taka(preview.discount)}`} ·{" "}
          <b>
            {t("Total")} {taka(preview.total)}
          </b>
        </span>
      </div>
      {manage && (
        <div>
          <Label>{t("Override reason (below-minimum price only)")}</Label>
          <Input value={overrideReason} onChange={(e) => setOverrideReason(e.target.value)} />
        </div>
      )}
      <Button disabled={busy} onClick={submit}>
        {online ? t("Create order") : t("Queue order offline")}
      </Button>
    </Card>
  );
}

function OrderDetail({
  row,
  events,
  manage,
  isSr,
  isSuper,
  readOnly,
  busy,
  run,
}: {
  row: SalesOrderRow;
  events: {
    id: string;
    event_type: string;
    note: string | null;
    created_by_name: string | null;
    created_at: string;
  }[];
  manage: boolean;
  isSr: boolean;
  isSuper: boolean;
  readOnly: boolean;
  busy: boolean;
  run: (fn: () => Promise<string>) => Promise<void>;
}) {
  const { t } = useT();
  const [reason, setReason] = useState("");
  const [pickedItems, setPickedItems] = useState<string[]>([]);
  const [pickedAlloc, setPickedAlloc] = useState<string[]>([]);
  const [paid, setPaid] = useState("0");
  const [method, setMethod] = useState("cash");
  const [receiver, setReceiver] = useState("");
  const [vehicle, setVehicle] = useState("");
  const [editQty, setEditQty] = useState<Record<string, string>>({});

  const stockQ = useQuery({
    queryKey: ["sales-order-stock", row.id],
    enabled: manage && (row.status === "approved" || row.status === "partially_invoiced"),
    queryFn: () => salesOrderStockOptions(row.id),
  });

  const reserved = row.allocations.filter((a) => a.status === "reserved");
  const canDeliver =
    !readOnly &&
    (manage || isSr) &&
    (row.status === "approved" || row.status === "partially_invoiced") &&
    reserved.length > 0;
  const deliverAlloc = pickedAlloc.length > 0 ? pickedAlloc : reserved.map((a) => a.id);
  const deliverGross = reserved
    .filter((a) => deliverAlloc.includes(a.id))
    .reduce((s, a) => s + (row.lines.find((l) => l.id === a.line_id)?.unit_price ?? 0), 0);
  const deliverNet = Math.round(deliverGross * (100 - row.discount_pct)) / 100;

  return (
    <Card className="space-y-4 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-lg font-bold">{row.order_no}</span>
        <Badge>{t(SO_STATUS_LABELS[row.status] ?? row.status)}</Badge>
        <span className="text-sm">
          {row.retailer_name} ({row.retailer_phone}) · {row.brand} · SR {row.sr_name ?? "—"}
        </span>
        <span className="ml-auto flex gap-2">
          <Button variant="outline" size="sm" onClick={() => openPrint(salesOrderPrintHtml(row))}>
            {t("Print order")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={async () => {
              const text = salesOrderWhatsAppText(row);
              const phone = (row.retailer_phone ?? "").replace(/\D/g, "");
              if (phone) {
                const intl = phone.startsWith("880") ? phone : `88${phone}`;
                window.open(`https://wa.me/${intl}?text=${encodeURIComponent(text)}`, "_blank");
              } else {
                await navigator.clipboard.writeText(text);
                toast.success(t("WhatsApp text copied"));
              }
            }}
          >
            WhatsApp
          </Button>
        </span>
      </div>

      <div className="grid gap-2 text-sm md:grid-cols-4">
        <div>
          {t("Order date")}: {row.order_date} · {t("valid until")} {row.valid_until}
        </div>
        <div>
          {t("Total")}: <b>{taka(row.total)}</b> · {t("remaining")} {taka(row.remaining_value)}
        </div>
        <div>
          {t("Credit limit")}: {taka(row.credit.credit_limit)} · {t("balance")}{" "}
          {taka(row.credit.balance)}
        </div>
        <div>
          {t("Other approved orders")}: {taka(row.credit.pending_orders_value)} · {t("available")}{" "}
          {taka(row.credit.available)}
          {row.credit.overdue && (
            <span className="text-destructive">
              {" "}
              · {t("overdue")} {taka(row.credit.overdue_amount)}
            </span>
          )}
        </div>
      </div>
      {row.credit.needs_override && isOpenSalesOrder(row.status) && (
        <p className="text-sm text-destructive">
          {t(
            "Credit check: this order needs an override reason (limit exceeded, no credit limit, or overdue invoice).",
          )}
        </p>
      )}
      {row.note && (
        <p className="text-sm">
          {t("Note")}: {row.note}
        </p>
      )}
      {row.approval_override_reason && (
        <p className="text-sm">
          {t("Override reason")}: {row.approval_override_reason}
        </p>
      )}
      {row.rejection_reason && (
        <p className="text-sm text-destructive">
          {t("Rejection reason")}: {row.rejection_reason}
        </p>
      )}
      {row.cancel_reason && (
        <p className="text-sm">
          {t("Cancel reason")}: {row.cancel_reason}
        </p>
      )}

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-left">
              <th className="py-1">{t("Product")}</th>
              <th>{t("Qty")}</th>
              <th>{t("Rate")}</th>
              <th>{t("Reserved")}</th>
              <th>{t("Delivered")}</th>
              <th>{t("Available stock")}</th>
            </tr>
          </thead>
          <tbody>
            {row.lines.map((l) => (
              <tr key={l.id} className="border-b">
                <td className="py-1">{l.product_label}</td>
                <td>{l.qty_ordered}</td>
                <td>{taka(l.unit_price)}</td>
                <td>{l.qty_reserved}</td>
                <td>
                  {l.qty_delivered} ({t("remaining")} {lineRemaining(l)})
                </td>
                <td>{l.available_stock}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {row.allocations.length > 0 && (
        <div>
          <div className="font-semibold">{t("IMEI allocations")}</div>
          <div className="space-y-1 text-sm">
            {row.allocations.map((a) => (
              <div key={a.id} className="flex flex-wrap items-center gap-2">
                {a.status === "reserved" && canDeliver && (
                  <Checkbox
                    checked={pickedAlloc.includes(a.id)}
                    onCheckedChange={(c) =>
                      setPickedAlloc(
                        c ? [...pickedAlloc, a.id] : pickedAlloc.filter((x) => x !== a.id),
                      )
                    }
                  />
                )}
                <span className="font-mono">{a.imei}</span>
                <Badge variant="secondary">{t(a.status)}</Badge>
                <span className="text-muted-foreground">
                  {row.lines.find((l) => l.id === a.line_id)?.product_label}
                </span>
                {a.status === "reserved" && manage && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        await releaseSalesOrderAllocation(a.id, reason || null);
                        return `${a.imei} ${t("released")}`;
                      })
                    }
                  >
                    {t("Release")}
                  </Button>
                )}
              </div>
            ))}
          </div>
          {canDeliver && (
            <p className="mt-1 text-xs text-muted-foreground">
              {t("Tick IMEIs for a partial delivery; none ticked = deliver all reserved.")}
            </p>
          )}
        </div>
      )}

      {row.challans.length > 0 && (
        <div>
          <div className="font-semibold">{t("Challans / invoices")}</div>
          {row.challans.map((c) => (
            <div key={c.id} className="flex flex-wrap items-center gap-2 text-sm">
              <span>
                {c.challan_no} · {c.issued_on} · {c.qty} pcs · {taka(c.net_value)} · {t("invoice")}{" "}
                {c.invoice_no ?? "—"}
                {c.receiver_name ? ` · ${t("received by")} ${c.receiver_name}` : ""}
              </span>
              <Button
                variant="outline"
                size="sm"
                onClick={() => openPrint(salesOrderChallanHtml(row, c))}
              >
                {t("Print challan")}
              </Button>
            </div>
          ))}
        </div>
      )}

      {!readOnly && isOpenSalesOrder(row.status) && (
        <div className="space-y-3 border-t pt-3">
          <div>
            <Label>{t("Reason (approval override / reject / cancel / edit / delete)")}</Label>
            <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} />
          </div>
          <div className="flex flex-wrap gap-2">
            {manage && row.status === "pending_approval" && (
              <>
                <Button
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      await approveSalesOrder(row.id, true, reason || null);
                      return `${row.order_no} ${t("approved")}`;
                    })
                  }
                >
                  {t("Approve")}
                </Button>
                <Button
                  variant="destructive"
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      await approveSalesOrder(row.id, false, reason);
                      return `${row.order_no} ${t("rejected")}`;
                    })
                  }
                >
                  {t("Reject")}
                </Button>
              </>
            )}
            {manage &&
              (row.status === "approved" || row.status === "partially_invoiced") &&
              row.lines.some((l) => lineUnallocated(l) > 0) && (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      const r = await allocateSalesOrderAuto(row.id);
                      return `${r.allocated} ${t("IMEIs reserved")} (${r.reserved_total} ${t("total")})`;
                    })
                  }
                >
                  {t("Auto-allocate oldest stock")}
                </Button>
              )}
            {(manage || isSr) && (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    const r = await cancelSalesOrder(row.id, reason);
                    return `${row.order_no} ${t("cancelled")}, ${r.released_allocations} ${t("reservations released")}`;
                  })
                }
              >
                {t("Cancel order")}
              </Button>
            )}
            {isSuper && row.status === "pending_approval" && (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await updateSalesOrder({
                      order: row.id,
                      lines: row.lines.map((l) => ({
                        product_id: l.product_id,
                        qty: Number(editQty[l.id] ?? l.qty_ordered),
                        unit_price: l.unit_price,
                      })),
                      reason,
                    });
                    return `${row.order_no} ${t("updated")}`;
                  })
                }
              >
                {t("Save edited quantities (Super Admin)")}
              </Button>
            )}
            {isSuper && row.qty_delivered === 0 && (
              <Button
                variant="destructive"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await deleteSalesOrder(row.id, reason);
                    return `${row.order_no} ${t("deleted")}`;
                  })
                }
              >
                {t("Delete (Super Admin)")}
              </Button>
            )}
          </div>
          {isSuper && row.status === "pending_approval" && (
            <div className="flex flex-wrap gap-2">
              {row.lines.map((l) => (
                <div key={l.id}>
                  <Label>
                    {l.product_label} {t("qty")}
                  </Label>
                  <Input
                    type="number"
                    min={1}
                    className="w-24"
                    value={editQty[l.id] ?? String(l.qty_ordered)}
                    onChange={(e) => setEditQty({ ...editQty, [l.id]: e.target.value })}
                  />
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {manage &&
        (row.status === "approved" || row.status === "partially_invoiced") &&
        row.lines.some((l) => lineUnallocated(l) > 0) && (
          <div className="space-y-2 border-t pt-3">
            <div className="font-semibold">{t("Allocate IMEIs from dealer-house stock")}</div>
            {stockQ.isLoading && <p className="text-sm">{t("Loading stock…")}</p>}
            <div className="max-h-64 space-y-1 overflow-y-auto text-sm">
              {(stockQ.data?.items ?? []).map((item) => (
                <label key={item.item_id} className="flex items-center gap-2">
                  <Checkbox
                    checked={pickedItems.includes(item.item_id)}
                    onCheckedChange={(c) =>
                      setPickedItems(
                        c
                          ? [...pickedItems, item.item_id]
                          : pickedItems.filter((x) => x !== item.item_id),
                      )
                    }
                  />
                  <span className="font-mono">{item.imei}</span>
                  <span>{item.product_label}</span>
                  <span className="text-muted-foreground">{item.branch_name}</span>
                </label>
              ))}
              {stockQ.data && stockQ.data.items.length === 0 && (
                <p className="text-muted-foreground">
                  {t("No unreserved dealer-house stock for the remaining lines.")}
                </p>
              )}
            </div>
            <Button
              disabled={busy || pickedItems.length === 0}
              onClick={() =>
                run(async () => {
                  const r = await allocateSalesOrderItems(row.id, pickedItems);
                  setPickedItems([]);
                  return `${r.allocated} ${t("IMEIs reserved")} (${r.reserved_total} ${t("total")})`;
                })
              }
            >
              {t("Reserve selected IMEIs")} ({pickedItems.length})
            </Button>
          </div>
        )}

      {canDeliver && (
        <div className="space-y-2 border-t pt-3">
          <div className="font-semibold">
            {t("Deliver + invoice")} — {deliverAlloc.length} pcs · {taka(deliverNet)}
          </div>
          <div className="grid gap-2 md:grid-cols-4">
            <div>
              <Label>{t("Paid now")}</Label>
              <Input type="number" min={0} value={paid} onChange={(e) => setPaid(e.target.value)} />
            </div>
            <div>
              <Label>{t("Method")}</Label>
              <Select value={method} onValueChange={setMethod}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {["cash", "bkash", "nagad", "bank", "rocket", "card", "online"].map((m) => (
                    <SelectItem key={m} value={m}>
                      {m}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label>{t("Received by")}</Label>
              <Input value={receiver} onChange={(e) => setReceiver(e.target.value)} />
            </div>
            <div>
              <Label>{t("Vehicle")}</Label>
              <Input value={vehicle} onChange={(e) => setVehicle(e.target.value)} />
            </div>
          </div>
          <Button
            disabled={busy}
            onClick={() =>
              run(async () => {
                const r = await deliverSalesOrder({
                  order: row.id,
                  allocationIds: pickedAlloc.length > 0 ? pickedAlloc : null,
                  paid: Number(paid) || 0,
                  method,
                  overrideReason: reason || null,
                  receiverName: receiver || null,
                  vehicle: vehicle || null,
                });
                setPickedAlloc([]);
                return `${t("Challan")} ${r.challan_no} · ${t("invoice")} ${r.invoice_no} · ${taka(r.total)} · ${t("due")} ${r.due_date}`;
              })
            }
          >
            {t("Issue challan + invoice")}
          </Button>
        </div>
      )}

      {events.length > 0 && (
        <div className="border-t pt-3">
          <div className="font-semibold">{t("History")}</div>
          <div className="space-y-1 text-sm">
            {events.map((e) => (
              <div key={e.id}>
                <span className="text-muted-foreground">
                  {new Date(e.created_at).toLocaleString()}
                </span>{" "}
                · {e.event_type}
                {e.created_by_name ? ` · ${e.created_by_name}` : ""}
                {e.note ? ` · ${e.note}` : ""}
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}
