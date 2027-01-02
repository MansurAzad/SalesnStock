import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Download, MessageCircle, Pencil, Printer, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { taka, useBranches } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { downloadCsv } from "@/lib/csv";
import { PAYMENT_METHODS, methodLabel } from "@/lib/payment-methods";
import { invalidateMoneyQueries } from "@/lib/query-invalidation";
import { untypedFrom } from "@/lib/paginated-query";
import {
  deletePurchaseFull,
  deleteSaleFull,
  fetchPurchaseDetail,
  fetchSaleDetail,
  itemLabel,
  previewPurchaseTotals,
  previewSaleTotals,
  purchaseDetailCsvRows,
  purchaseWhatsAppText,
  saleDetailCsvRows,
  saleTypeLabel,
  saleWhatsAppText,
  updatePurchaseFull,
  updateSaleFull,
  unitPriceFromLineTotal,
  lineTotalFromUnitPrice,
  validatePurchaseLines,
  validateSaleLines,
  type DetailItem,
  type PurchaseDetail,
  type SaleDetail,
} from "@/lib/sale-purchase-crud";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

// 0129 — one detailed invoice view + full edit/delete for every
// sale type and every purchase type. Reachable from every row via
// SaleDetailDialog / PurchaseDetailDialog (saleId / purchaseId).
// Edit/delete buttons render only when the detail RPC says
// can_edit (Super Admin); the RPCs enforce the same gate.

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  if (value === null || value === undefined || value === "") return null;
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right font-medium">{value}</dd>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
      </div>
      <dl className="space-y-1 text-sm">{children}</dl>
    </div>
  );
}

function fmtDate(v: unknown): string {
  if (!v) return "";
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString("en-GB");
}

function ItemsTable({
  items,
  priceHead,
  showCost,
}: {
  items: DetailItem[];
  priceHead: string;
  showCost: boolean;
}) {
  const { t } = useT();
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b text-left text-xs text-muted-foreground">
            <th className="py-1 pr-2">#</th>
            <th className="py-1 pr-2">{t("Product / IMEI")}</th>
            <th className="py-1 pr-2 text-right">{t("Qty")}</th>
            <th className="py-1 pr-2 text-right">{t("Unit price")}</th>
            <th className="py-1 text-right">{priceHead}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((i, k) => (
            <tr key={i.id} className="border-b border-dashed align-top">
              <td className="py-1 pr-2">{k + 1}</td>
              <td className="py-1 pr-2">
                <div className="font-medium">{itemLabel(i)}</div>
                <div className="font-mono text-xs text-muted-foreground">
                  {i.imei
                    ? `IMEI: ${i.imei}${i.imei2 ? ` / ${i.imei2}` : ""}`
                    : t("Button phone / accessory (IMEI ছাড়া)")}
                  {i.item_status ? ` · ${i.item_status}` : ""}
                  {i.returned ? ` · ${t("Returned")}` : ""}
                </div>
                {showCost && i.unit_cost != null && (
                  <div className="text-xs text-muted-foreground">
                    {t("Cost")} {taka(i.unit_cost)}
                  </div>
                )}
                {i.commission_amount != null && Number(i.commission_amount) > 0 && (
                  <div className="text-xs text-muted-foreground">
                    {t("Commission")} {taka(i.commission_amount)}
                  </div>
                )}
              </td>
              <td className="py-1 pr-2 text-right tabular">{i.qty} pcs</td>
              <td className="py-1 pr-2 text-right tabular">{taka(i.unit_price ?? i.cost ?? 0)}</td>
              <td className="py-1 text-right tabular font-medium">
                {taka(i.price ?? i.line_cost ?? 0)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type EditLine = {
  key: string;
  item_id: string | null;
  product_id: string | null;
  label: string;
  imei: string | null;
  imei2?: string | null;
  qty: string;
  /** Unit price (sale) or unit cost (purchase), per piece. */
  amount: string;
  unitCost?: number | null;
  returned?: boolean;
};

function useQuantityProducts(enabled: boolean) {
  return useQuery({
    queryKey: ["quantity-products-0129"],
    enabled,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("products")
        .select("id,brand,model,variant,kind,tracking_mode,sale_price,purchase_price")
        .or("kind.eq.accessory,tracking_mode.eq.quantity")
        .order("brand")
        .limit(1000);
      if (error) throw error;
      return data ?? [];
    },
  });
}

async function lookupImeiItem(imei: string) {
  const { data, error } = await supabase
    .from("inventory_items")
    .select(
      "id,imei,imei2,status,branch_id,product_id,purchase_price,products(brand,model,variant,sale_price,purchase_price)",
    )
    .eq("imei", imei.trim())
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

function LineEditor({
  lines,
  setLines,
  amountLabel,
  showReturned,
  branchId,
  kind,
}: {
  lines: EditLine[];
  setLines: (l: EditLine[]) => void;
  amountLabel: string;
  showReturned?: boolean;
  branchId?: string;
  kind: "sale" | "purchase";
}) {
  const { t } = useT();
  const { data: products = [] } = useQuantityProducts(true);
  const [search, setSearch] = useState("");
  const [addImei, setAddImei] = useState("");
  const { data: stockRows = [] } = useQuery({
    queryKey: ["quantity-stock-0134", branchId],
    enabled: !!branchId,
    queryFn: async () => {
      const { data, error } = await untypedFrom(supabase, "accessory_stock")
        .select("product_id,qty_on_hand,avg_cost")
        .eq("branch_id", branchId!);
      if (error) throw error;
      return (data ?? []) as Array<{
        product_id: string;
        qty_on_hand: number;
        avg_cost: number | null;
      }>;
    },
  });
  const stockOf = (productId: string | null) =>
    productId ? (stockRows.find((r) => r.product_id === productId)?.qty_on_hand ?? 0) : null;
  const patch = (key: string, p: Partial<EditLine>) =>
    setLines(lines.map((l) => (l.key === key ? { ...l, ...p } : l)));
  const q = search.trim().toLowerCase();
  const matches = q
    ? products
        .filter((p) =>
          [p.brand, p.model, p.variant].filter(Boolean).join(" ").toLowerCase().includes(q),
        )
        .slice(0, 20)
    : [];
  const grand = lines.reduce((a, l) => a + (Number(l.qty) || 0) * (Number(l.amount) || 0), 0);
  return (
    <div className="space-y-3">
      {lines.map((l, idx) => {
        const lineTotal = (Number(l.qty) || 0) * (Number(l.amount) || 0);
        const stock = stockOf(l.product_id);
        return (
          <div key={l.key} className="rounded-md border p-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-sm font-semibold">
                  {idx + 1}. {l.label}
                </div>
                <div className="font-mono text-xs text-muted-foreground">
                  {l.imei
                    ? `IMEI: ${l.imei}${l.imei2 ? ` / IMEI2: ${l.imei2}` : ""}`
                    : t("Quantity (IMEI ছাড়া)")}
                </div>
                <div className="text-xs text-muted-foreground">
                  {stock != null && (
                    <>
                      {t("Stock now")}: {stock} pcs ·{" "}
                    </>
                  )}
                  {l.unitCost != null && kind === "sale" && (
                    <>
                      {t("Cost")} {taka(l.unitCost)}/pc ·{" "}
                    </>
                  )}
                  {t("Line total")}: <span className="font-semibold">{taka(lineTotal)}</span>
                </div>
                {showReturned && (
                  <label className="mt-1 flex items-center gap-1 text-xs">
                    <input
                      type="checkbox"
                      checked={!!l.returned}
                      onChange={(e) => patch(l.key, { returned: e.target.checked })}
                    />
                    {t("Returned")}
                  </label>
                )}
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="shrink-0 border-destructive/60 text-destructive"
                onClick={() => setLines(lines.filter((x) => x.key !== l.key))}
              >
                <Trash2 className="mr-1 h-4 w-4" /> {t("Delete")}
              </Button>
            </div>
            <div className="mt-2 grid grid-cols-3 gap-2">
              <div>
                <Label className="text-xs">{t("Qty (pcs)")}</Label>
                <Input
                  inputMode="numeric"
                  value={l.qty}
                  disabled={!!l.item_id}
                  onChange={(e) => patch(l.key, { qty: e.target.value })}
                />
              </div>
              <div>
                <Label className="text-xs">{amountLabel}</Label>
                <Input
                  inputMode="decimal"
                  value={l.amount}
                  onChange={(e) => patch(l.key, { amount: e.target.value })}
                />
              </div>
              <div>
                <Label className="text-xs">{t("Line total")}</Label>
                <Input value={taka(lineTotal)} readOnly className="bg-muted/50" />
              </div>
            </div>
          </div>
        );
      })}
      <div className="rounded-md bg-muted/50 p-3 text-sm font-semibold tabular">
        {t("Items total")}: {taka(grand)} · {lines.length} {t("lines")} ·{" "}
        {lines.reduce((a, l) => a + (Number(l.qty) || 0), 0)} pcs
      </div>
      <div className="space-y-2 rounded-md border border-dashed p-3">
        <Label className="text-xs">{t("Add button-phone / accessory (search product)")}</Label>
        <Input
          placeholder={t("Type brand or model…")}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {matches.map((p) => {
          const price = kind === "sale" ? p.sale_price : p.purchase_price;
          return (
            <button
              key={p.id}
              type="button"
              className="flex w-full items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-sm hover:bg-muted/60"
              onClick={() => {
                setLines([
                  ...lines,
                  {
                    key: `new-${Date.now()}-${p.id}`,
                    item_id: null,
                    product_id: p.id,
                    label: [p.brand, p.model, p.variant].filter(Boolean).join(" "),
                    imei: null,
                    qty: "1",
                    amount: String(Number(price ?? 0)),
                  },
                ]);
                setSearch("");
              }}
            >
              <span>{[p.brand, p.model, p.variant].filter(Boolean).join(" ")}</span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {t("Stock now")}: {stockOf(p.id) ?? 0} pcs · {taka(Number(price ?? 0))}
              </span>
            </button>
          );
        })}
        <div className="flex gap-2">
          <Input
            placeholder={t("Add by IMEI")}
            value={addImei}
            onChange={(e) => setAddImei(e.target.value)}
          />
          <Button
            type="button"
            variant="outline"
            disabled={!addImei.trim()}
            onClick={async () => {
              try {
                const item = await lookupImeiItem(addImei);
                if (!item) {
                  toast.error(t("IMEI not found"));
                  return;
                }
                if (lines.some((l) => l.item_id === item.id)) {
                  toast.error(t("This IMEI is already in the list"));
                  return;
                }
                const prod = item.products as {
                  brand?: string;
                  model?: string;
                  variant?: string | null;
                  sale_price?: number;
                  purchase_price?: number;
                } | null;
                const price =
                  kind === "sale"
                    ? Number(prod?.sale_price ?? 0)
                    : Number(item.purchase_price ?? prod?.purchase_price ?? 0);
                setLines([
                  ...lines,
                  {
                    key: `imei-${item.id}`,
                    item_id: item.id,
                    product_id: item.product_id,
                    label: [prod?.brand, prod?.model, prod?.variant].filter(Boolean).join(" "),
                    imei: item.imei,
                    imei2: item.imei2,
                    qty: "1",
                    amount: String(price),
                    unitCost: item.purchase_price != null ? Number(item.purchase_price) : null,
                  },
                ]);
                setAddImei("");
                toast.success(`${item.imei} · ${item.status} · ${taka(price)}`);
              } catch (e) {
                toast.error(e instanceof Error ? e.message : "IMEI lookup failed");
              }
            }}
          >
            {t("Add")}
          </Button>
        </div>
      </div>
    </div>
  );
}

function DeleteBox({
  label,
  paid,
  onDelete,
  defaultOpen = false,
}: {
  label: string;
  paid: number;
  onDelete: (reason: string, force: boolean) => Promise<void>;
  defaultOpen?: boolean;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(defaultOpen);
  const [reason, setReason] = useState("");
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!open)
    return (
      <Button variant="destructive" onClick={() => setOpen(true)}>
        <Trash2 className="mr-1 h-4 w-4" /> {label}
      </Button>
    );
  return (
    <div className="w-full space-y-2 rounded-md border border-destructive/40 p-3">
      <p className="text-sm">
        {t("Delete permanently? Stock and money records are reversed.")}
        {paid > 0 && (
          <>
            {" "}
            {t("Paid")} {taka(paid)} {t("will also be removed.")}
          </>
        )}
      </p>
      <Textarea
        placeholder={t("Reason for delete (required)")}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      {paid > 0 && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
          {t("Yes, force delete including the paid money")}
        </label>
      )}
      <div className="flex gap-2">
        <Button
          variant="destructive"
          disabled={busy || !reason.trim() || (paid > 0 && !force)}
          onClick={async () => {
            setBusy(true);
            try {
              await onDelete(reason, force);
            } finally {
              setBusy(false);
            }
          }}
        >
          {t("Confirm delete")}
        </Button>
        <Button variant="outline" onClick={() => setOpen(false)}>
          {t("Cancel")}
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- sale
export type DetailMode = "detail" | "edit" | "delete";

export function SaleDetailDialog({
  saleId,
  onClose,
  initialMode = "detail",
}: {
  saleId: string | null;
  onClose: () => void;
  initialMode?: DetailMode;
}) {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: branches = [] } = useBranches();
  const [editing, setEditing] = useState(false);
  const { data, isLoading, error } = useQuery({
    queryKey: ["sale-detail-0129", saleId],
    enabled: !!saleId,
    queryFn: () => fetchSaleDetail(saleId!),
  });
  useEffect(() => setEditing(false), [saleId]);

  const s = data?.sale;
  const isInstallment = s?.sale_type === "installment";
  const [form, setForm] = useState<{
    customer_id: string;
    branch_id: string;
    day: string;
    method: string;
    discount: string;
    down_payment: string;
    down_payment_discount: string;
    paid: string;
    due_date: string;
    discount_reason: string;
    partner_id: string;
    payer_name: string;
    ref_no: string;
    supplier_id: string;
    supplier_invoice: string;
    note: string;
  }>({
    customer_id: "",
    branch_id: "",
    day: "",
    method: "cash",
    discount: "0",
    down_payment: "0",
    down_payment_discount: "0",
    paid: "0",
    due_date: "",
    discount_reason: "",
    partner_id: "",
    payer_name: "",
    ref_no: "",
    supplier_id: "",
    supplier_invoice: "",
    note: "",
  });
  const [lines, setLines] = useState<EditLine[]>([]);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const { data: customers = [] } = useQuery({
    queryKey: ["customers-0129"],
    enabled: editing,
    queryFn: async () => {
      const { data: rows, error: e } = await supabase
        .from("customers")
        .select("id,name,phone")
        .order("name")
        .limit(1000);
      if (e) throw e;
      return rows ?? [];
    },
  });
  const { data: partners = [] } = useQuery({
    queryKey: ["partners-0129"],
    enabled: editing && isInstallment,
    queryFn: async () => {
      const { data: rows, error: e } = await supabase
        .from("finance_partners")
        .select("id,name,active")
        .order("name");
      if (e) throw e;
      return rows ?? [];
    },
  });

  const startEdit = (d: SaleDetail) => {
    const sale = d.sale;
    setForm({
      ...form,
      customer_id: sale.customer_id ?? "",
      branch_id: sale.branch_id,
      day: String(sale.created_at).slice(0, 10),
      method: sale.payment_method,
      discount: String(Number(sale.discount)),
      down_payment: String(Number(sale.paid) + Number(sale.down_payment_discount)),
      down_payment_discount: String(Number(sale.down_payment_discount)),
      paid: String(Number(sale.paid)),
      due_date: sale.due_date ?? "",
      discount_reason: sale.discount_reason ?? "",
      partner_id: d.finance_case?.partner_id ?? "",
      payer_name: String(d.finance_case?.payer_name ?? ""),
      ref_no: String(d.finance_case?.ref_no ?? ""),
    });
    // Line amount = amount before sale discount. Stored IMEI lines
    // are net of discount, so gross them up proportionally once;
    // quantity lines already store the gross line amount.
    const netSum = d.items.reduce((a, i) => a + Number(i.price ?? 0), 0);
    const grossTarget = Number(sale.subtotal);
    setLines(
      d.items.map((i) => {
        const grossLine =
          netSum > 0 && Math.abs(netSum - grossTarget) > 0.01
            ? (Number(i.price ?? 0) * grossTarget) / netSum
            : Number(i.price ?? 0);
        return {
          key: i.id,
          item_id: i.item_id,
          product_id: i.product_id,
          label: itemLabel(i),
          imei: i.imei,
          imei2: i.imei2,
          qty: String(i.qty),
          // Unit price per piece; line total = qty x unit price.
          amount: String(unitPriceFromLineTotal(grossLine, i.qty)),
          unitCost: i.unit_cost != null ? Number(i.unit_cost) : null,
        };
      }),
    );
    setReason("");
    setEditing(true);
  };

  const autoEditDone = useRef(false);
  useEffect(() => {
    if (
      initialMode === "edit" &&
      data &&
      data.can_edit &&
      data.sale.status !== "returned" &&
      !autoEditDone.current
    ) {
      autoEditDone.current = true;
      startEdit(data);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialMode, data]);

  const preview = useMemo(() => {
    if (!s) return null;
    return previewSaleTotals({
      saleType: s.sale_type,
      lines: lines.map((l) => ({
        qty: Number(l.qty) || 0,
        price: lineTotalFromUnitPrice(Number(l.amount) || 0, Number(l.qty) || 0),
      })),
      discount: Number(form.discount) || 0,
      downPayment: Number(form.down_payment) || 0,
      downPaymentDiscount: Number(form.down_payment_discount) || 0,
      paid: Number(form.paid) || 0,
    });
  }, [s, lines, form]);

  const save = async () => {
    if (!data || !s) return;
    const lineInputs = lines.map((l) => ({
      item_id: l.item_id,
      product_id: l.item_id ? null : l.product_id,
      qty: Number(l.qty),
      price: lineTotalFromUnitPrice(Number(l.amount), Number(l.qty)),
    }));
    const err = validateSaleLines(lineInputs);
    if (err) {
      toast.error(err);
      return;
    }
    if (!reason.trim()) {
      toast.error(t("A reason is required"));
      return;
    }
    setBusy(true);
    try {
      await updateSaleFull(
        s.id,
        {
          customer_id: form.customer_id || null,
          branch_id: form.branch_id,
          day: form.day,
          method: form.method,
          discount: Number(form.discount) || 0,
          down_payment: Number(form.down_payment) || 0,
          down_payment_discount: Number(form.down_payment_discount) || 0,
          ...(s.sale_type === "retailer_credit" ? {} : { paid: Number(form.paid) || 0 }),
          due_date: form.due_date || null,
          discount_reason: form.discount_reason,
          partner_id: form.partner_id || null,
          payer_name: form.payer_name,
          ref_no: form.ref_no,
          lines: lineInputs,
        },
        reason,
      );
      toast.success(t("Sale updated"));
      setEditing(false);
      void qc.invalidateQueries({ queryKey: ["sale-detail-0129", saleId] });
      void invalidateMoneyQueries(qc);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Update failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!saleId} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            {t("Sale invoice")} {s?.invoice_no ?? ""}
          </DialogTitle>
          <DialogDescription>
            {s ? `${saleTypeLabel(s.sale_type)} · ${s.status}` : t("Loading…")}
          </DialogDescription>
        </DialogHeader>
        {isLoading && <p className="text-sm text-muted-foreground">{t("Loading…")}</p>}
        {error && (
          <p className="text-sm text-destructive">
            {error instanceof Error ? error.message : "Could not load sale"}
          </p>
        )}
        {data && s && initialMode !== "detail" && !data.can_edit && (
          <p className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
            {t("Edit and delete are Super Admin only. Sign in with the Super Admin account.")}
          </p>
        )}
        {data &&
          s &&
          initialMode === "edit" &&
          data.can_edit &&
          s.status === "returned" &&
          !editing && (
            <p className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
              {t(
                "This sale is returned, so it cannot be edited. Undo the return first, or delete it.",
              )}
            </p>
          )}
        {data && s && !editing && (
          <div className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Section title={t("Sale")}>
                <Row label={t("Invoice no")} value={s.invoice_no} />
                <Row label={t("Type")} value={saleTypeLabel(s.sale_type)} />
                <Row label={t("Status")} value={s.status} />
                <Row label={t("Date & time")} value={fmtDate(s.created_at)} />
                <Row label={t("Branch")} value={data.branch?.name} />
                <Row label={t("Method")} value={methodLabel(s.payment_method)} />
                <Row label={t("Due date")} value={s.due_date} />
                <Row label={t("Entered by")} value={data.created_by_profile?.full_name} />
              </Section>
              <Section title={t("Customer / retailer / SR")}>
                <Row label={t("Customer")} value={data.customer?.name ?? t("Walk-in")} />
                <Row label={t("Phone")} value={data.customer?.phone} />
                <Row label={t("NID")} value={data.customer?.nid} />
                <Row label={t("Address")} value={data.customer?.address} />
                <Row label={t("Retailer")} value={data.retailer?.shop_name} />
                <Row label={t("Retailer owner")} value={data.retailer?.owner_name} />
                <Row label={t("Retailer phone")} value={data.retailer?.phone} />
                <Row label="SR" value={data.sr?.full_name} />
              </Section>
            </div>
            <Section title={`${t("Items")} (${data.items.reduce((a, i) => a + i.qty, 0)} pcs)`}>
              <ItemsTable
                items={data.items}
                priceHead={t("Line price")}
                showCost={data.cost_visible}
              />
            </Section>
            <div className="grid gap-4 sm:grid-cols-2">
              <Section title={t("Payment")}>
                <Row
                  label={isInstallment ? t("Product price") : t("Subtotal")}
                  value={taka(s.subtotal)}
                />
                {isInstallment ? (
                  <>
                    <Row
                      label={t("Down payment (before discount)")}
                      value={taka(Number(s.paid) + Number(s.down_payment_discount))}
                    />
                    <Row
                      label={t("Down-payment discount")}
                      value={`−${taka(s.down_payment_discount)}`}
                    />
                    <Row label={t("Down payment paid")} value={taka(s.paid)} />
                    <Row
                      label={t("Partner receivable")}
                      value={
                        data.finance_case
                          ? taka(data.finance_case.amount)
                          : taka(Number(s.total) - Number(s.paid))
                      }
                    />
                  </>
                ) : (
                  <>
                    <Row label={t("Discount")} value={`−${taka(s.discount)}`} />
                    <Row label={t("Total")} value={taka(s.total)} />
                    <Row label={t("Paid")} value={taka(s.paid)} />
                    <Row label={t("Due")} value={taka(Number(s.total) - Number(s.paid))} />
                  </>
                )}
                <Row label={t("Discount reason")} value={s.discount_reason} />
                <Row label={t("Total to receive")} value={taka(s.total)} />
              </Section>
              <Section title={t("Partner / kisti / due")}>
                <Row label={t("Financial partner")} value={data.finance_case?.partner_name} />
                <Row label={t("Partner case status")} value={data.finance_case?.status} />
                <Row label={t("Payer")} value={data.finance_case?.payer_name} />
                <Row label={t("Reference")} value={data.finance_case?.ref_no} />
                <Row
                  label={t("Partner commission")}
                  value={data.finance_case ? taka(data.finance_case.commission) : null}
                />
                <Row
                  label={t("Kisti financed")}
                  value={
                    data.installment_plan
                      ? taka(Number(data.installment_plan["financed_amount"] ?? 0))
                      : null
                  }
                />
                <Row
                  label={t("Kisti collected")}
                  value={
                    data.installments.length
                      ? taka(
                          data.installments.reduce((a, x) => a + Number(x["paid_amount"] ?? 0), 0),
                        )
                      : null
                  }
                />
                <Row
                  label={t("Due obligations")}
                  value={
                    data.due_obligations.length
                      ? taka(data.due_obligations.reduce((a, x) => a + Number(x["amount"] ?? 0), 0))
                      : null
                  }
                />
                <Row
                  label={t("Collections")}
                  value={
                    data.customer_collections.length + data.retailer_collections.length
                      ? taka(
                          [...data.customer_collections, ...data.retailer_collections].reduce(
                            (a, x) => a + Number(x["allocated_amount"] ?? 0),
                            0,
                          ),
                        )
                      : null
                  }
                />
                <Row
                  label={t("Policy")}
                  value={
                    data.policy_accruals.length
                      ? taka(data.policy_accruals.reduce((a, x) => a + Number(x["amount"] ?? 0), 0))
                      : null
                  }
                />
                <Row
                  label={t("SR commission")}
                  value={
                    data.sr_commission.length
                      ? `${taka(data.sr_commission.reduce((a, x) => a + Number(x["amount"] ?? 0), 0))} (${t("paid")} ${taka(data.sr_commission.reduce((a, x) => a + Number(x["paid_amount"] ?? 0), 0))})`
                      : null
                  }
                />
                {data.consignment.length > 0 && (
                  <Row label={t("SR consignment sale")} value={t("Yes — custody linked")} />
                )}
              </Section>
            </div>
            {data.installments.length > 0 && (
              <Section title={t("Kisti schedule")}>
                {data.installments.map((x, k) => (
                  <Row
                    key={k}
                    label={`${x["seq"] ?? k + 1}. ${x["due_date"] ?? ""}`}
                    value={`${taka(Number(x["amount"] ?? 0))} · ${t("paid")} ${taka(Number(x["paid_amount"] ?? 0))}`}
                  />
                ))}
              </Section>
            )}
            <div className="flex flex-wrap gap-2">
              <Button asChild variant="outline">
                <Link to="/receipt/$saleId" params={{ saleId: s.id }}>
                  <Printer className="mr-1 h-4 w-4" /> {t("Print invoice")}
                </Link>
              </Button>
              <Button
                variant="outline"
                onClick={() => downloadCsv(saleDetailCsvRows(data), `${s.invoice_no}.csv`)}
              >
                <Download className="mr-1 h-4 w-4" /> Excel
              </Button>
              <Button
                variant="outline"
                onClick={() =>
                  window.open(
                    `https://wa.me/?text=${encodeURIComponent(saleWhatsAppText(data))}`,
                    "_blank",
                  )
                }
              >
                <MessageCircle className="mr-1 h-4 w-4" /> WhatsApp
              </Button>
              {data.can_edit && s.status !== "returned" && (
                <Button onClick={() => startEdit(data)}>{t("Edit full sale")}</Button>
              )}
              {data.can_edit && (
                <DeleteBox
                  defaultOpen={initialMode === "delete"}
                  label={t("Delete sale")}
                  paid={Number(s.paid)}
                  onDelete={async (r, force) => {
                    try {
                      await deleteSaleFull(s.id, r, force);
                      toast.success(t("Sale deleted"));
                      void invalidateMoneyQueries(qc);
                      onClose();
                    } catch (e) {
                      toast.error(e instanceof Error ? e.message : "Delete failed");
                    }
                  }}
                />
              )}
            </div>
          </div>
        )}
        {data && s && editing && (
          <div className="space-y-4">
            <div className="rounded-md border border-primary/30 bg-primary/5 p-3 text-sm">
              <div className="font-semibold">
                {t("Original entry")}: {s.invoice_no} · {saleTypeLabel(s.sale_type)} · {s.status}
              </div>
              <div className="tabular text-muted-foreground">
                {fmtDate(s.created_at)} · {data.branch?.name ?? ""} · {t("Subtotal")}{" "}
                {taka(s.subtotal)} · {t("Discount")} {taka(s.discount)} · {t("Total")}{" "}
                {taka(s.total)} · {t("Paid")} {taka(s.paid)} · {t("Due")}{" "}
                {taka(Number(s.total) - Number(s.paid))}
              </div>
              {(data.retailer || data.sr || data.customer) && (
                <div className="text-muted-foreground">
                  {data.customer &&
                    `${t("Customer")}: ${data.customer.name} ${data.customer.phone ?? ""} `}
                  {data.retailer &&
                    `${t("Retailer")}: ${data.retailer.shop_name} ${data.retailer.phone ?? ""} `}
                  {data.sr && `SR: ${data.sr.full_name}`}
                </div>
              )}
              {s.sale_type === "retailer_credit" && (
                <div className="text-xs text-muted-foreground">
                  {t(
                    "Retailer and SR stay as entered so the retailer ledger stays correct; lines, prices, discount and date can be edited.",
                  )}
                </div>
              )}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <Label>{t("Customer")}</Label>
                <Select
                  value={form.customer_id || "walkin"}
                  onValueChange={(v) => setForm({ ...form, customer_id: v === "walkin" ? "" : v })}
                >
                  <SelectTrigger className="bg-card">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="walkin">{t("Walk-in")}</SelectItem>
                    {customers.map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {c.name} {c.phone ?? ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label>{t("Branch")}</Label>
                <Select
                  value={form.branch_id}
                  onValueChange={(v) => setForm({ ...form, branch_id: v })}
                >
                  <SelectTrigger className="bg-card">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {branches.map((b) => (
                      <SelectItem key={b.id} value={b.id}>
                        {b.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label>{t("Date")}</Label>
                <Input
                  type="date"
                  value={form.day}
                  onChange={(e) => setForm({ ...form, day: e.target.value })}
                />
              </div>
              <div>
                <Label>{t("Method")}</Label>
                <Select value={form.method} onValueChange={(v) => setForm({ ...form, method: v })}>
                  <SelectTrigger className="bg-card">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PAYMENT_METHODS.map((m) => (
                      <SelectItem key={m} value={m}>
                        {methodLabel(m)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {isInstallment ? (
                <>
                  <div>
                    <Label>{t("Down payment (before discount)")}</Label>
                    <Input
                      inputMode="decimal"
                      value={form.down_payment}
                      onChange={(e) => setForm({ ...form, down_payment: e.target.value })}
                    />
                  </div>
                  <div>
                    <Label>{t("Down-payment discount")}</Label>
                    <Input
                      inputMode="decimal"
                      value={form.down_payment_discount}
                      onChange={(e) => setForm({ ...form, down_payment_discount: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t(
                        "Discount comes only from the down payment — product price and partner receivable do not change.",
                      )}
                    </p>
                  </div>
                  {data.finance_case && (
                    <>
                      <div>
                        <Label>{t("Financial partner")}</Label>
                        <Select
                          value={form.partner_id}
                          onValueChange={(v) => setForm({ ...form, partner_id: v })}
                        >
                          <SelectTrigger className="bg-card">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {partners.map((p) => (
                              <SelectItem key={p.id} value={p.id}>
                                {p.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div>
                        <Label>{t("Payer")}</Label>
                        <Input
                          value={form.payer_name}
                          onChange={(e) => setForm({ ...form, payer_name: e.target.value })}
                        />
                      </div>
                      <div>
                        <Label>{t("Reference")}</Label>
                        <Input
                          value={form.ref_no}
                          onChange={(e) => setForm({ ...form, ref_no: e.target.value })}
                        />
                      </div>
                    </>
                  )}
                </>
              ) : (
                <>
                  <div>
                    <Label>{t("Discount")}</Label>
                    <Input
                      inputMode="decimal"
                      value={form.discount}
                      onChange={(e) => setForm({ ...form, discount: e.target.value })}
                    />
                  </div>
                  {s.sale_type !== "retailer_credit" && (
                    <div>
                      <Label>{t("Paid")}</Label>
                      <Input
                        inputMode="decimal"
                        value={form.paid}
                        onChange={(e) => setForm({ ...form, paid: e.target.value })}
                      />
                    </div>
                  )}
                </>
              )}
              <div>
                <Label>{t("Due date")}</Label>
                <Input
                  type="date"
                  value={form.due_date}
                  onChange={(e) => setForm({ ...form, due_date: e.target.value })}
                />
              </div>
              <div>
                <Label>{t("Discount reason")}</Label>
                <Input
                  value={form.discount_reason}
                  onChange={(e) => setForm({ ...form, discount_reason: e.target.value })}
                />
              </div>
            </div>
            <Section title={t("Items (line price before discount)")}>
              <LineEditor
                lines={lines}
                setLines={setLines}
                amountLabel={t("Unit price")}
                branchId={form.branch_id}
                kind="sale"
              />
            </Section>
            {preview && (
              <div className="space-y-1 rounded-md bg-muted/50 p-3 text-sm tabular">
                <div>
                  {t("Items total")} {taka(preview.subtotal)}
                  {isInstallment
                    ? ` − ${t("Down-payment discount")} ${taka(Number(form.down_payment_discount) || 0)}`
                    : ` − ${t("Discount")} ${taka(Number(form.discount) || 0)}`}{" "}
                  ={" "}
                  <span className="font-semibold">
                    {t("Total")} {taka(preview.total)}
                  </span>
                </div>
                <div>
                  {t("Paid")} {taka(preview.paid)} · {t("Due")} {taka(preview.due)}
                  {preview.partnerReceivable != null &&
                    ` · ${t("Partner receivable")} ${taka(preview.partnerReceivable)}`}
                </div>
              </div>
            )}
            <div>
              <Label>{t("Reason for edit (required)")}</Label>
              <Textarea value={reason} onChange={(e) => setReason(e.target.value)} />
            </div>
            <div className="flex gap-2">
              <Button disabled={busy} onClick={() => void save()}>
                {t("Save full sale")}
              </Button>
              <Button variant="outline" onClick={() => setEditing(false)}>
                {t("Cancel")}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ------------------------------------------------------------ purchase
export function PurchaseDetailDialog({
  purchaseId,
  onClose,
  initialMode = "detail",
}: {
  purchaseId: string | null;
  onClose: () => void;
  initialMode?: DetailMode;
}) {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: branches = [] } = useBranches();
  const [editing, setEditing] = useState(false);
  const { data, isLoading, error } = useQuery({
    queryKey: ["purchase-detail-0129", purchaseId],
    enabled: !!purchaseId,
    queryFn: () => fetchPurchaseDetail(purchaseId!),
  });
  useEffect(() => setEditing(false), [purchaseId]);
  const p = data?.purchase;
  const [form, setForm] = useState<{
    customer_id: string;
    branch_id: string;
    day: string;
    method: string;
    discount: string;
    down_payment: string;
    down_payment_discount: string;
    paid: string;
    due_date: string;
    discount_reason: string;
    partner_id: string;
    payer_name: string;
    ref_no: string;
    supplier_id: string;
    supplier_invoice: string;
    note: string;
  }>({
    customer_id: "",
    branch_id: "",
    day: "",
    method: "cash",
    discount: "0",
    down_payment: "0",
    down_payment_discount: "0",
    paid: "0",
    due_date: "",
    discount_reason: "",
    partner_id: "",
    payer_name: "",
    ref_no: "",
    supplier_id: "",
    supplier_invoice: "",
    note: "",
  });
  const [lines, setLines] = useState<EditLine[]>([]);
  const [payments, setPayments] = useState<{ amount: string; method: string; day: string }[]>([]);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const { data: suppliers = [] } = useQuery({
    queryKey: ["suppliers-0129"],
    enabled: editing,
    queryFn: async () => {
      const { data: rows, error: e } = await supabase
        .from("suppliers")
        .select("id,name")
        .order("name")
        .limit(1000);
      if (e) throw e;
      return rows ?? [];
    },
  });

  const startEdit = (d: PurchaseDetail) => {
    setForm({
      ...form,
      supplier_id: d.purchase.supplier_id,
      branch_id: d.purchase.branch_id,
      supplier_invoice: d.purchase.supplier_invoice ?? "",
      note: d.purchase.note ?? "",
      day: String(d.purchase.created_at).slice(0, 10),
      due_date: d.purchase.due_date ?? "",
    });
    setLines(
      d.items.map((i) => ({
        key: i.id,
        item_id: i.item_id,
        product_id: i.product_id,
        label: itemLabel(i),
        imei: i.imei,
        imei2: i.imei2,
        qty: String(i.qty),
        amount: String(Number(i.cost ?? 0)),
        returned: !!i.returned,
      })),
    );
    setPayments(
      d.payments
        .filter((x) => Number(x["amount"]) > 0 && !x.supplier_entry_id)
        .map((x) => ({
          amount: String(Number(x["amount"])),
          method: x.method,
          day: String(x.created_at).slice(0, 10),
        })),
    );
    setReason("");
    setEditing(true);
  };

  const autoEditDone = useRef(false);
  useEffect(() => {
    if (initialMode === "edit" && data && data.can_edit && !autoEditDone.current) {
      autoEditDone.current = true;
      startEdit(data);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialMode, data]);

  const preview = useMemo(
    () =>
      previewPurchaseTotals(
        lines.map((l) => ({
          qty: Number(l.qty) || 0,
          cost: Number(l.amount) || 0,
          returned: !!l.returned,
        })),
        payments.map((x) => ({ amount: Number(x["amount"]) || 0 })),
      ),
    [lines, payments],
  );

  const save = async () => {
    if (!data || !p) return;
    const lineInputs = lines.map((l) => ({
      item_id: l.item_id,
      product_id: l.item_id ? null : l.product_id,
      qty: Number(l.qty),
      cost: Number(l.amount),
      returned: !!l.returned,
    }));
    const err = validatePurchaseLines(lineInputs);
    if (err) {
      toast.error(err);
      return;
    }
    if (!reason.trim()) {
      toast.error(t("A reason is required"));
      return;
    }
    const hasSupplierMoney =
      data.supplier_allocations.length > 0 || data.payments.some((x) => x.supplier_entry_id);
    setBusy(true);
    try {
      await updatePurchaseFull(
        p.id,
        {
          supplier_id: form.supplier_id,
          branch_id: form.branch_id,
          supplier_invoice: form.supplier_invoice,
          note: form.note,
          day: form.day,
          due_date: form.due_date || null,
          lines: lineInputs,
          ...(hasSupplierMoney
            ? {}
            : {
                payments: payments
                  .filter((x) => Number(x["amount"]) > 0)
                  .map((x) => ({
                    amount: Number(x["amount"]),
                    method: x.method,
                    day: x.day || null,
                  })),
              }),
        },
        reason,
      );
      toast.success(t("Purchase updated"));
      setEditing(false);
      void qc.invalidateQueries({ queryKey: ["purchase-detail-0129", purchaseId] });
      void invalidateMoneyQueries(qc);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Update failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!purchaseId} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            {t("Purchase invoice")} {p?.supplier_invoice || (p?.seq_no ? `PUR-${p.seq_no}` : "")}
          </DialogTitle>
          <DialogDescription>{data?.supplier?.name ?? t("Loading…")}</DialogDescription>
        </DialogHeader>
        {isLoading && <p className="text-sm text-muted-foreground">{t("Loading…")}</p>}
        {error && (
          <p className="text-sm text-destructive">
            {error instanceof Error ? error.message : "Could not load purchase"}
          </p>
        )}
        {data && p && initialMode !== "detail" && !data.can_edit && (
          <p className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
            {t("Edit and delete are Super Admin only. Sign in with the Super Admin account.")}
          </p>
        )}
        {data && p && !editing && (
          <div className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Section title={t("Purchase")}>
                <Row label={t("Supplier invoice no")} value={p.supplier_invoice} />
                <Row label={t("Date & time")} value={fmtDate(p.created_at)} />
                <Row label={t("Branch")} value={data.branch?.name} />
                <Row label={t("Due date")} value={p.due_date} />
                <Row label={t("Entered by")} value={data.created_by_profile?.full_name} />
                <Row label={t("Note")} value={p.note} />
                {data.purchase_order_receipts.length > 0 && (
                  <Row
                    label={t("Purchase order")}
                    value={String(
                      data.purchase_order_receipts[0]?.["order_status"] ?? t("Received"),
                    )}
                  />
                )}
              </Section>
              <Section title={t("Supplier")}>
                <Row label={t("Supplier")} value={data.supplier?.name} />
                <Row label={t("Phone")} value={data.supplier?.phone} />
                <Row label={t("Address")} value={data.supplier?.address} />
              </Section>
            </div>
            <Section title={`${t("Items")} (${data.items.reduce((a, i) => a + i.qty, 0)} pcs)`}>
              <ItemsTable items={data.items} priceHead={t("Line cost")} showCost={false} />
            </Section>
            <div className="grid gap-4 sm:grid-cols-2">
              <Section title={t("Payment")}>
                <Row label={t("Total")} value={taka(p.total)} />
                <Row label={t("Returned")} value={`−${taka(p.returned)}`} />
                <Row label={t("Paid")} value={taka(p.paid)} />
                <Row
                  label={t("Supplier due")}
                  value={taka(Number(p.total) - Number(p.returned) - Number(p.paid))}
                />
              </Section>
              <Section title={t("Payments")}>
                {data.payments.length === 0 && <Row label={t("Payments")} value={t("None")} />}
                {data.payments.map((x) => (
                  <Row
                    key={x.id}
                    label={`${fmtDate(x.created_at)} (${methodLabel(x.method)})${x.supplier_entry_id ? ` · ${t("Supplier account")}` : ""}`}
                    value={taka(x["amount"])}
                  />
                ))}
                {data.supplier_allocations.length > 0 && (
                  <Row
                    label={t("Supplier account allocations")}
                    value={taka(
                      data.supplier_allocations.reduce((a, x) => a + Number(x["amount"] ?? 0), 0),
                    )}
                  />
                )}
              </Section>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button asChild variant="outline">
                <Link to="/purchase-print/$purchaseId" params={{ purchaseId: p.id }}>
                  <Printer className="mr-1 h-4 w-4" /> {t("Print purchase")}
                </Link>
              </Button>
              <Button
                variant="outline"
                onClick={() =>
                  downloadCsv(purchaseDetailCsvRows(data), `purchase-${p.seq_no ?? p.id}.csv`)
                }
              >
                <Download className="mr-1 h-4 w-4" /> Excel
              </Button>
              <Button
                variant="outline"
                onClick={() =>
                  window.open(
                    `https://wa.me/?text=${encodeURIComponent(purchaseWhatsAppText(data))}`,
                    "_blank",
                  )
                }
              >
                <MessageCircle className="mr-1 h-4 w-4" /> WhatsApp
              </Button>
              {data.can_edit && (
                <Button onClick={() => startEdit(data)}>{t("Edit full purchase")}</Button>
              )}
              {data.can_edit && (
                <DeleteBox
                  defaultOpen={initialMode === "delete"}
                  label={t("Delete purchase")}
                  paid={Number(p.paid)}
                  onDelete={async (r, force) => {
                    try {
                      await deletePurchaseFull(p.id, r, force);
                      toast.success(t("Purchase deleted"));
                      void invalidateMoneyQueries(qc);
                      onClose();
                    } catch (e) {
                      toast.error(e instanceof Error ? e.message : "Delete failed");
                    }
                  }}
                />
              )}
            </div>
          </div>
        )}
        {data && p && editing && (
          <div className="space-y-4">
            <div className="rounded-md border border-primary/30 bg-primary/5 p-3 text-sm">
              <div className="font-semibold">
                {t("Original entry")}: {p.supplier_invoice ?? `#${p.seq_no ?? ""}`} ·{" "}
                {data.supplier?.name ?? ""} {data.supplier?.phone ?? ""}
              </div>
              <div className="tabular text-muted-foreground">
                {fmtDate(p.created_at)} · {data.branch?.name ?? ""} · {t("Total")} {taka(p.total)} ·{" "}
                {t("Returned")} {taka(p.returned)} · {t("Paid")} {taka(p.paid)} ·{" "}
                {t("Supplier due")} {taka(Number(p.total) - Number(p.returned) - Number(p.paid))}
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <Label>{t("Supplier")}</Label>
                <Select
                  value={form.supplier_id}
                  onValueChange={(v) => setForm({ ...form, supplier_id: v })}
                >
                  <SelectTrigger className="bg-card">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {suppliers.map((x) => (
                      <SelectItem key={x.id} value={x.id}>
                        {x.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label>{t("Branch")}</Label>
                <Select
                  value={form.branch_id}
                  onValueChange={(v) => setForm({ ...form, branch_id: v })}
                >
                  <SelectTrigger className="bg-card">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {branches.map((b) => (
                      <SelectItem key={b.id} value={b.id}>
                        {b.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label>{t("Supplier invoice no")}</Label>
                <Input
                  value={form.supplier_invoice}
                  onChange={(e) => setForm({ ...form, supplier_invoice: e.target.value })}
                />
              </div>
              <div>
                <Label>{t("Date")}</Label>
                <Input
                  type="date"
                  value={form.day}
                  onChange={(e) => setForm({ ...form, day: e.target.value })}
                />
              </div>
              <div>
                <Label>{t("Due date")}</Label>
                <Input
                  type="date"
                  value={form.due_date}
                  onChange={(e) => setForm({ ...form, due_date: e.target.value })}
                />
              </div>
              <div>
                <Label>{t("Note")}</Label>
                <Input
                  value={form.note}
                  onChange={(e) => setForm({ ...form, note: e.target.value })}
                />
              </div>
            </div>
            <Section title={t("Items (unit cost)")}>
              <LineEditor
                lines={lines}
                setLines={setLines}
                amountLabel={t("Unit cost")}
                showReturned
                branchId={form.branch_id}
                kind="purchase"
              />
            </Section>
            <Section title={t("Payment split")}>
              <div className="space-y-2">
                {payments.map((x, k) => (
                  <div key={k} className="grid grid-cols-[1fr_130px_150px_auto] gap-2">
                    <Input
                      inputMode="decimal"
                      value={x["amount"]}
                      onChange={(e) =>
                        setPayments(
                          payments.map((y, j) => (j === k ? { ...y, amount: e.target.value } : y)),
                        )
                      }
                    />
                    <Select
                      value={x.method}
                      onValueChange={(v) =>
                        setPayments(payments.map((y, j) => (j === k ? { ...y, method: v } : y)))
                      }
                    >
                      <SelectTrigger className="bg-card">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {PAYMENT_METHODS.map((m) => (
                          <SelectItem key={m} value={m}>
                            {methodLabel(m)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Input
                      type="date"
                      value={x.day}
                      onChange={(e) =>
                        setPayments(
                          payments.map((y, j) => (j === k ? { ...y, day: e.target.value } : y)),
                        )
                      }
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="text-destructive"
                      onClick={() => setPayments(payments.filter((_, j) => j !== k))}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                ))}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setPayments([...payments, { amount: "", method: "cash", day: form.day }])
                  }
                >
                  {t("Add payment")}
                </Button>
                {(data.supplier_allocations.length > 0 ||
                  data.payments.some((x) => x.supplier_entry_id)) && (
                  <p className="text-xs text-muted-foreground">
                    {t(
                      "Supplier-account money exists — payment split is changed from Supplier Accounts.",
                    )}
                  </p>
                )}
              </div>
            </Section>
            <div className="rounded-md bg-muted/50 p-3 text-sm tabular">
              {t("Total")} {taka(preview.total)} · {t("Returned")} {taka(preview.returned)} ·{" "}
              {t("Paid")} {taka(preview.paid)} · {t("Supplier due")} {taka(preview.due)}
            </div>
            <div>
              <Label>{t("Reason for edit (required)")}</Label>
              <Textarea value={reason} onChange={(e) => setReason(e.target.value)} />
            </div>
            <div className="flex gap-2">
              <Button disabled={busy} onClick={() => void save()}>
                {t("Save full purchase")}
              </Button>
              <Button variant="outline" onClick={() => setEditing(false)}>
                {t("Cancel")}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function SaleDetailButton({
  saleId,
  mode = "detail",
}: {
  saleId: string;
  mode?: DetailMode;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="sm"
        variant={mode === "detail" ? "ghost" : "outline"}
        className={mode === "delete" ? "border-destructive/60 text-destructive" : undefined}
        data-testid={`sale-${mode}-button`}
        onClick={() => setOpen(true)}
      >
        {mode === "edit" && <Pencil className="mr-1 h-4 w-4" />}
        {mode === "delete" && <Trash2 className="mr-1 h-4 w-4" />}
        {mode === "edit" ? t("Edit") : mode === "delete" ? t("Delete") : t("Detail")}
      </Button>
      {open && (
        <SaleDetailDialog saleId={saleId} initialMode={mode} onClose={() => setOpen(false)} />
      )}
    </>
  );
}

export function PurchaseDetailButton({
  purchaseId,
  mode = "detail",
}: {
  purchaseId: string;
  mode?: DetailMode;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="sm"
        variant={mode === "detail" ? "ghost" : "outline"}
        className={mode === "delete" ? "border-destructive/60 text-destructive" : undefined}
        data-testid={`purchase-${mode}-button`}
        onClick={() => setOpen(true)}
      >
        {mode === "edit" && <Pencil className="mr-1 h-4 w-4" />}
        {mode === "delete" && <Trash2 className="mr-1 h-4 w-4" />}
        {mode === "edit" ? t("Edit") : mode === "delete" ? t("Delete") : t("Detail")}
      </Button>
      {open && (
        <PurchaseDetailDialog
          purchaseId={purchaseId}
          initialMode={mode}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

export function DetailBadge({ children }: { children: React.ReactNode }) {
  return <Badge variant="outline">{children}</Badge>;
}
