import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { taka, useBranches } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { quantityProductLabel } from "@/lib/button-phone";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { EntryDateField } from "@/components/EntryDateField";
import { applyEntryDate } from "@/lib/entry-date";
import { localToday } from "@/lib/date";

const selectCls = "h-10 w-full rounded-md border bg-background px-2 text-sm";

async function rpc(name: string, args: Record<string, unknown>) {
  const { data, error } = await supabase.rpc(name as never, args as never);
  if (error) throw error;
  return data as never;
}

type QtyProduct = {
  id: string;
  brand: string;
  model: string;
  variant: string | null;
  kind: string;
  tracking_mode: string;
  sale_price: number;
};

function useQuantityProducts() {
  return useQuery({
    queryKey: ["quantity-products"],
    queryFn: async (): Promise<QtyProduct[]> => {
      const { data, error } = await supabase
        .from("products")
        .select("id,brand,model,variant,kind,tracking_mode,sale_price")
        .or("kind.eq.accessory,tracking_mode.eq.quantity")
        .order("brand")
        .order("model")
        .limit(1000);
      if (error) throw error;
      return (data ?? []) as QtyProduct[];
    },
  });
}

function QtyStepper(props: { value: string; onChange: (v: string) => void; label: string }) {
  const n = Number(props.value || 0);
  return (
    <div>
      <Label>{props.label}</Label>
      <div className="flex items-center gap-1">
        <Button
          type="button"
          variant="outline"
          className="h-10 w-10 shrink-0"
          onClick={() => props.onChange(String(Math.max(0, n - 1)))}
        >
          −
        </Button>
        <Input
          inputMode="numeric"
          className="text-center"
          value={props.value}
          onChange={(e) => props.onChange(e.target.value)}
        />
        <Button
          type="button"
          variant="outline"
          className="h-10 w-10 shrink-0"
          onClick={() => props.onChange(String(n + 1))}
        >
          +
        </Button>
      </div>
    </div>
  );
}

/** POS fast sale: button phone by quantity, +/- , no IMEI. */
export function ButtonPhonePosCard({ branch }: { branch: string }) {
  const { t } = useT();
  const qc = useQueryClient();
  const productsQ = useQuantityProducts();
  const [product, setProduct] = useState("");
  const [qty, setQty] = useState("1");
  const [price, setPrice] = useState("");
  const [method, setMethod] = useState("cash");
  const [busy, setBusy] = useState(false);
  const [entryDate, setEntryDate] = useState(() => localToday());
  const [entryReason, setEntryReason] = useState("");
  const picked = (productsQ.data ?? []).find((p) => p.id === product);
  const unit = Number(price || picked?.sale_price || 0);
  const total = unit * Number(qty || 0);
  if (!branch) return null;
  return (
    <Card className="space-y-3 p-3 sm:p-4">
      <h3 className="font-semibold">{t("Button phone fast sale (IMEI ছাড়া)")}</h3>
      <div className="grid gap-2 sm:grid-cols-4">
        <div className="sm:col-span-2">
          <Label>{t("Button phone model")}</Label>
          <select
            className={selectCls}
            value={product}
            onChange={(e) => setProduct(e.target.value)}
          >
            <option value="">{t("Select model")}</option>
            {(productsQ.data ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {quantityProductLabel(p)} — {taka(p.sale_price)}
              </option>
            ))}
          </select>
        </div>
        <QtyStepper label={t("Quantity")} value={qty} onChange={setQty} />
        <div>
          <Label>{t("Price per piece")}</Label>
          <Input
            inputMode="decimal"
            placeholder={picked ? String(picked.sale_price) : ""}
            value={price}
            onChange={(e) => setPrice(e.target.value)}
          />
        </div>
        <div>
          <Label>{t("Payment method")}</Label>
          <select className={selectCls} value={method} onChange={(e) => setMethod(e.target.value)}>
            <option value="cash">{t("Cash")}</option>
            <option value="bkash">bKash</option>
            <option value="nagad">Nagad</option>
            <option value="bank">{t("Bank")}</option>
            <option value="card">{t("Card")}</option>
          </select>
        </div>
      </div>
      <EntryDateField
        value={entryDate}
        onChange={setEntryDate}
        reason={entryReason}
        onReasonChange={setEntryReason}
        id="qty-sale-entry-date"
      />
      <Button
        disabled={busy || !product || Number(qty) <= 0 || total <= 0}
        onClick={async () => {
          setBusy(true);
          try {
            const saleId = (await rpc("create_quantity_sale", {
              _branch: branch,
              _customer: null,
              _lines: [{ product_id: product, qty: Number(qty), price: unit }],
              _discount: 0,
              _paid: total,
              _method: method,
              _discount_reason: null,
            })) as string;
            await applyEntryDate("sale", saleId, entryDate, entryReason);
            toast.success(`${t("Button phone sale")} · ${qty} ${t("pcs")} · ${taka(total)}`);
            setQty("1");
            await qc.invalidateQueries({ queryKey: ["button-phone-stock"] });
          } catch (e) {
            toast.error(e instanceof Error ? e.message : String(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {t("Sell")} · {taka(total)}
      </Button>
    </Card>
  );
}

/** Direct retailer button-phone credit sale (due stays retailer due). */
export function ButtonPhoneRetailerSaleCard(props: {
  assignments: Array<{
    id: string;
    retailer_id: string;
    sr_user_id: string;
    brand: string;
    active: boolean;
  }>;
  retailers: Array<{ id: string; shop_name: string }>;
  srName: (id: string) => string;
}) {
  const { t } = useT();
  const qc = useQueryClient();
  const productsQ = useQuantityProducts();
  const [assignment, setAssignment] = useState("");
  const [product, setProduct] = useState("");
  const [qty, setQty] = useState("1");
  const [price, setPrice] = useState("");
  const [paid, setPaid] = useState("0");
  const [method, setMethod] = useState("cash");
  const [override, setOverride] = useState("");
  const [busy, setBusy] = useState(false);
  const [entryDate, setEntryDate] = useState(() => localToday());
  const [entryReason, setEntryReason] = useState("");
  const a = props.assignments.find((x) => x.id === assignment);
  const products = useMemo(
    () =>
      (productsQ.data ?? []).filter(
        (p) => !a || p.brand.trim().toLowerCase() === a.brand.trim().toLowerCase(),
      ),
    [productsQ.data, a],
  );
  const picked = products.find((p) => p.id === product);
  const unit = Number(price || picked?.sale_price || 0);
  const total = unit * Number(qty || 0);
  const retailerName = (id: string) =>
    props.retailers.find((r) => r.id === id)?.shop_name ?? id.slice(0, 8);
  return (
    <Card className="space-y-3 p-3 sm:p-4">
      <h3 className="font-semibold">{t("Button phone sale to retailer (IMEI ছাড়া)")}</h3>
      <p className="text-sm text-muted-foreground">
        {t(
          "Quantity only. Unpaid money stays as retailer due; SR commission is pending until Central Dealer House pays it.",
        )}
      </p>
      <div className="grid gap-2 sm:grid-cols-3">
        <div>
          <Label>{t("Retailer / SR / brand")}</Label>
          <select
            className={selectCls}
            value={assignment}
            onChange={(e) => setAssignment(e.target.value)}
          >
            <option value="">{t("Select")}</option>
            {props.assignments
              .filter((x) => x.active)
              .map((x) => (
                <option key={x.id} value={x.id}>
                  {retailerName(x.retailer_id)} · {props.srName(x.sr_user_id)} · {x.brand}
                </option>
              ))}
          </select>
        </div>
        <div>
          <Label>{t("Button phone model")}</Label>
          <select
            className={selectCls}
            value={product}
            onChange={(e) => setProduct(e.target.value)}
          >
            <option value="">{t("Select model")}</option>
            {products.map((p) => (
              <option key={p.id} value={p.id}>
                {quantityProductLabel(p)} — {taka(p.sale_price)}
              </option>
            ))}
          </select>
        </div>
        <QtyStepper label={t("Quantity")} value={qty} onChange={setQty} />
        <div>
          <Label>{t("Price per piece")}</Label>
          <Input
            inputMode="decimal"
            placeholder={picked ? String(picked.sale_price) : ""}
            value={price}
            onChange={(e) => setPrice(e.target.value)}
          />
        </div>
        <div>
          <Label>{t("Paid now")}</Label>
          <Input inputMode="decimal" value={paid} onChange={(e) => setPaid(e.target.value)} />
        </div>
        <div>
          <Label>{t("Payment method")}</Label>
          <select className={selectCls} value={method} onChange={(e) => setMethod(e.target.value)}>
            <option value="cash">{t("Cash")}</option>
            <option value="bkash">bKash</option>
            <option value="nagad">Nagad</option>
            <option value="bank">{t("Bank")}</option>
          </select>
        </div>
        <div className="sm:col-span-3">
          <Label>{t("Override reason (credit limit / below minimum)")}</Label>
          <Input value={override} onChange={(e) => setOverride(e.target.value)} />
        </div>
      </div>
      <EntryDateField
        value={entryDate}
        onChange={setEntryDate}
        reason={entryReason}
        onReasonChange={setEntryReason}
        id="qty-retailer-entry-date"
      />
      <Button
        disabled={busy || !assignment || !product || Number(qty) <= 0 || total <= 0}
        onClick={async () => {
          setBusy(true);
          try {
            const r = (await rpc("create_retailer_quantity_sale", {
              _assignment: assignment,
              _lines: [{ product_id: product, qty: Number(qty), price: unit }],
              _paid: Number(paid || 0),
              _method: method,
              _override_reason: override || null,
              _note: null,
            })) as { sale_id: string; invoice_no: string; total: number; due: number };
            await applyEntryDate("sale", r.sale_id, entryDate, entryReason);
            toast.success(`${r.invoice_no} · ${taka(r.total)} · ${t("due")} ${taka(r.due)}`);
            await qc.invalidateQueries({ queryKey: ["retailers"] });
            await qc.invalidateQueries({ queryKey: ["retailer-assignments"] });
          } catch (e) {
            toast.error(e instanceof Error ? e.message : String(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {t("Sell to retailer")} · {taka(total)}
      </Button>
    </Card>
  );
}

/** Button-phone purchase by quantity (supplier ledger, no IMEI). */
export function ButtonPhonePurchaseCard() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: branches = [] } = useBranches();
  const productsQ = useQuantityProducts();
  const suppliersQ = useQuery({
    queryKey: ["suppliers-button-phone"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("suppliers")
        .select("id,name")
        .order("name")
        .limit(500);
      if (error) throw error;
      return data ?? [];
    },
  });
  const [supplier, setSupplier] = useState("");
  const [branch, setBranch] = useState("");
  const [product, setProduct] = useState("");
  const [qty, setQty] = useState("");
  const [cost, setCost] = useState("");
  const [paid, setPaid] = useState("0");
  const [invoice, setInvoice] = useState("");
  const [busy, setBusy] = useState(false);
  const [entryDate, setEntryDate] = useState(() => localToday());
  const [entryReason, setEntryReason] = useState("");
  const total = Number(qty || 0) * Number(cost || 0);
  return (
    <Card className="space-y-3 p-3 sm:p-4">
      <h3 className="font-semibold">{t("Button phone purchase (IMEI ছাড়া)")}</h3>
      <div className="grid gap-2 sm:grid-cols-3">
        <div>
          <Label>{t("Supplier")}</Label>
          <select
            className={selectCls}
            value={supplier}
            onChange={(e) => setSupplier(e.target.value)}
          >
            <option value="">{t("Select supplier")}</option>
            {(suppliersQ.data ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <Label>{t("Branch")}</Label>
          <select className={selectCls} value={branch} onChange={(e) => setBranch(e.target.value)}>
            <option value="">{t("Select branch")}</option>
            {branches
              .filter((b) => b.is_dealer_house)
              .map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
          </select>
        </div>
        <div>
          <Label>{t("Button phone model")}</Label>
          <select
            className={selectCls}
            value={product}
            onChange={(e) => setProduct(e.target.value)}
          >
            <option value="">{t("Select model")}</option>
            {(productsQ.data ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {quantityProductLabel(p)}
              </option>
            ))}
          </select>
        </div>
        <QtyStepper label={t("Quantity")} value={qty} onChange={setQty} />
        <div>
          <Label>{t("Cost per piece")}</Label>
          <Input inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} />
        </div>
        <div>
          <Label>{t("Paid now")}</Label>
          <Input inputMode="decimal" value={paid} onChange={(e) => setPaid(e.target.value)} />
        </div>
        <div>
          <Label>{t("Supplier invoice")}</Label>
          <Input value={invoice} onChange={(e) => setInvoice(e.target.value)} />
        </div>
      </div>
      <EntryDateField
        value={entryDate}
        onChange={setEntryDate}
        reason={entryReason}
        onReasonChange={setEntryReason}
        id="qty-purchase-entry-date"
      />
      <Button
        disabled={busy || !supplier || !branch || !product || total <= 0}
        onClick={async () => {
          setBusy(true);
          try {
            const purchaseId = (await rpc("create_quantity_purchase", {
              _supplier: supplier,
              _branch: branch,
              _invoice: invoice || null,
              _lines: [{ product_id: product, qty: Number(qty), cost: Number(cost) }],
              _paid: Number(paid || 0),
              _method: "cash",
              _note: null,
            })) as string;
            await applyEntryDate("purchase", purchaseId, entryDate, entryReason);
            toast.success(`${t("Button phone purchase")} · ${qty} ${t("pcs")} · ${taka(total)}`);
            setQty("");
            await qc.invalidateQueries({ queryKey: ["button-phone-stock"] });
          } catch (e) {
            toast.error(e instanceof Error ? e.message : String(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {t("Record purchase")} · {taka(total)}
      </Button>
    </Card>
  );
}
