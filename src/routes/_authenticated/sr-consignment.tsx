import { SaleDetailButton } from "@/components/SalePurchaseDetail";
import { EntryDateField } from "@/components/EntryDateField";
import { applyEntryDate } from "@/lib/entry-date";
import { localToday } from "@/lib/date";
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
import { supabase } from "@/integrations/supabase/client";
import { taka, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { useOnline } from "@/lib/offline";
import { fetchRetailerAssignments, fetchRetailers, fetchSrUsers } from "@/lib/retailers";
import { downloadXlsx } from "@/lib/xlsx";
import { fetchAllPages } from "@/lib/paginated-query";
import {
  acceptLiability,
  acknowledgeConsignment,
  canManageConsignment,
  cancelConsignmentIssue,
  closeSettlement,
  consignmentExcelRows,
  consignmentPrintHtml,
  consignmentWhatsAppText,
  declareShortage,
  depositConsignment,
  fetchConsignmentDashboard,
  isConsignmentReadOnly,
  issueConsignment,
  openPrintWindow,
  openSettlement,
  queueConsignmentSaleOffline,
  returnConsignment,
  sellConsignment,
  settleLiability,
  summaryBalances,
  summaryRows,
  voidConsignmentDeposit,
  voidConsignmentSale,
  upsertCommissionChart,
  endCommissionChart,
  recordCommissionPayout,
  voidCommissionPayout,
  decideLiability,
  type ConsignmentCustody,
} from "@/lib/sr-consignment";

export const Route = createFileRoute("/_authenticated/sr-consignment")({
  head: () => ({ meta: [{ title: "SR consignment — Dealer ERP" }] }),
  component: SrConsignmentPage,
});

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const selectCls = "h-10 w-full rounded-md border bg-background px-2 text-sm";
const METHODS = ["cash", "bkash", "nagad", "bank", "rocket", "card", "online", "cheque"];

function SrConsignmentPage() {
  const { t } = useT();
  const { data: me } = useMe();
  const qc = useQueryClient();
  const online = useOnline();
  const roles = me?.roles ?? [];
  const manage = canManageConsignment(roles);
  const readOnly = isConsignmentReadOnly(roles);
  const isSr = roles.includes("sr");
  const isSuper = roles.includes("super_admin");
  const [busy, setBusy] = useState(false);
  const [srFilter, setSrFilter] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const dashQ = useQuery({
    queryKey: ["sr-consignment", srFilter, from, to],
    queryFn: () => fetchConsignmentDashboard(srFilter || null, from || null, to || null),
  });
  const dash = dashQ.data;
  const srUsersQ = useQuery({ queryKey: ["sr-users"], queryFn: fetchSrUsers, enabled: manage });
  const assignmentsQ = useQuery({
    queryKey: ["retailer-assignments"],
    queryFn: fetchRetailerAssignments,
  });
  const retailersQ = useQuery({ queryKey: ["retailers"], queryFn: fetchRetailers });
  const accessoriesQ = useQuery({
    queryKey: ["accessory-products"],
    enabled: manage,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("products")
        .select("id,brand,model,variant,sale_price,kind,tracking_mode")
        .or("kind.eq.accessory,tracking_mode.eq.quantity")
        .order("brand")
        .order("model");
      if (error) throw error;
      return data ?? [];
    },
  });

  const productsQ = useQuery({
    queryKey: ["all-products-chart"],
    enabled: manage,
    queryFn: async () =>
      fetchAllPages(
        supabase
          .from("products")
          .select("id,brand,model,variant,kind")
          .order("brand")
          .order("model"),
        1000,
        { tiebreaker: "id" },
      ),
  });
  const [chartProduct, setChartProduct] = useState("");
  const [chartType, setChartType] = useState<"percent" | "fixed">("fixed");
  const [chartRate, setChartRate] = useState("");
  const [chartBase, setChartBase] = useState<"collected" | "sale_price">("collected");
  const [payoutSr, setPayoutSr] = useState("");
  const [payoutAmount, setPayoutAmount] = useState("");
  const [payoutMethod, setPayoutMethod] = useState("cash");
  const [payoutRef, setPayoutRef] = useState("");

  const retailerName = useMemo(() => {
    const m = new Map((retailersQ.data ?? []).map((r) => [r.id, r.shop_name]));
    return (id: string) => m.get(id) ?? id.slice(0, 8);
  }, [retailersQ.data]);

  const myAssignments = useMemo(() => {
    const all = (assignmentsQ.data ?? []).filter((a) => a.active);
    return isSr && !manage ? all.filter((a) => a.sr_user_id === me?.id) : all;
  }, [assignmentsQ.data, isSr, manage, me?.id]);

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ["sr-consignment"] });
  };
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      const r = await fn();
      toast.success(t(ok));
      await refresh();
      return r;
    } catch (e) {
      toast.error(errText(e));
      return null;
    } finally {
      setBusy(false);
    }
  };

  // ---- issue form
  const [issueSr, setIssueSr] = useState("");
  const [issueBrand, setIssueBrand] = useState("");
  const [issueImeis, setIssueImeis] = useState("");
  const [issueAcc, setIssueAcc] = useState("");
  const [issueAccQty, setIssueAccQty] = useState("");
  const [issueNote, setIssueNote] = useState("");

  // ---- route sale form
  const [saleAssignment, setSaleAssignment] = useState("");
  const [saleChecked, setSaleChecked] = useState<Record<string, boolean>>({});
  const [saleQty, setSaleQty] = useState<Record<string, string>>({});
  const [salePrice, setSalePrice] = useState<Record<string, string>>({});
  const [receivedNow, setReceivedNow] = useState("");
  const [receivedMethod, setReceivedMethod] = useState("cash");
  const [overrideReason, setOverrideReason] = useState("");
  const [saleEntryDate, setSaleEntryDate] = useState(() => localToday());
  const [saleEntryReason, setSaleEntryReason] = useState("");

  // ---- settlement
  const openSt = dash?.settlements.find((s) => s.status === "open") ?? null;
  const [settleSr, setSettleSr] = useState("");
  const [returnChecked, setReturnChecked] = useState<Record<string, boolean>>({});
  const [returnQty, setReturnQty] = useState<Record<string, string>>({});
  const [depositAssignment, setDepositAssignment] = useState("");
  const [depositAmount, setDepositAmount] = useState("");
  const [depositMethod, setDepositMethod] = useState("cash");
  const [depositRef, setDepositRef] = useState("");
  const [chequeNo, setChequeNo] = useState("");
  const [chequeDate, setChequeDate] = useState("");
  const [shortageKind, setShortageKind] = useState<"shortage" | "damage">("shortage");
  const [shortageReason, setShortageReason] = useState("");
  const [depositEntryDate, setDepositEntryDate] = useState(() => localToday());
  const [depositEntryReason, setDepositEntryReason] = useState("");
  const [payoutEntryDate, setPayoutEntryDate] = useState(() => localToday());
  const [payoutEntryReason, setPayoutEntryReason] = useState("");

  const saleAssignmentRow = myAssignments.find((a) => a.id === saleAssignment);
  const saleCustody = (dash?.custody ?? []).filter(
    (c) =>
      saleAssignmentRow &&
      c.sr_user_id === saleAssignmentRow.sr_user_id &&
      c.brand.toLowerCase() === saleAssignmentRow.brand.toLowerCase(),
  );
  const settleCustody = (dash?.custody ?? []).filter(
    (c) => !openSt || c.sr_user_id === openSt.sr_user_id,
  );

  const summary = dash?.summary;
  const balances = summary ? summaryBalances(summary) : null;

  const shareWhatsApp = () => {
    if (!summary) return;
    const text = consignmentWhatsAppText(t("SR consignment summary"), summary, taka);
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank");
  };
  const printSummary = (title: string, detail: string[] = []) => {
    if (!summary) return;
    openPrintWindow(consignmentPrintHtml(title, summary, taka, detail));
  };
  const excelSummary = () => {
    if (!summary) return;
    downloadXlsx(
      [
        {
          name: "SR consignment",
          rows: consignmentExcelRows(t("SR consignment summary"), summary),
          headerRow: 2,
          widths: [46, 14, 18],
        },
        {
          name: "Custody",
          rows: [
            ["SR", "Brand", "Product", "IMEI", "Qty in hand", "Unit price", "Value", "Age days"],
            ...(dash?.custody ?? []).map((c) => [
              c.sr_name ?? "",
              c.brand,
              c.product_label,
              c.imei ?? "",
              c.qty_in_hand,
              c.unit_price,
              c.value,
              c.age_days,
            ]),
          ],
          headerRow: 1,
          widths: [20, 12, 30, 18, 12, 14, 14, 10],
        },
      ],
      "sr-consignment.xlsx",
    );
  };

  const custodyRow = (
    c: ConsignmentCustody,
    checked: Record<string, boolean>,
    setChecked: (v: Record<string, boolean>) => void,
    qty: Record<string, string>,
    setQty: (v: Record<string, string>) => void,
    price?: Record<string, string>,
    setPrice?: (v: Record<string, string>) => void,
  ) => (
    <label key={c.id} className="flex items-start gap-2 border-b py-2 text-sm">
      <Checkbox
        checked={!!checked[c.id]}
        onCheckedChange={(v) => setChecked({ ...checked, [c.id]: !!v })}
      />
      <span className="flex-1">
        {c.product_label}
        {c.imei ? ` · IMEI ${c.imei}` : ""} · {c.qty_in_hand} pcs · {taka(c.unit_price)} ·{" "}
        {c.age_days} {t("days")}
        {c.age_days > 7 ? (
          <Badge variant="destructive" className="ml-1">
            {t("old")}
          </Badge>
        ) : null}
      </span>
      {c.kind !== "phone" ? (
        <Input
          className="w-20"
          inputMode="numeric"
          placeholder={t("Qty")}
          value={qty[c.id] ?? ""}
          onChange={(e) => setQty({ ...qty, [c.id]: e.target.value })}
        />
      ) : null}
      {price && setPrice ? (
        <Input
          className="w-24"
          inputMode="decimal"
          placeholder={String(c.unit_price)}
          value={price[c.id] ?? ""}
          onChange={(e) => setPrice({ ...price, [c.id]: e.target.value })}
        />
      ) : null}
    </label>
  );

  const pickedLines = (
    rows: ConsignmentCustody[],
    checked: Record<string, boolean>,
    qty: Record<string, string>,
    price?: Record<string, string>,
  ) =>
    rows
      .filter((c) => checked[c.id])
      .map((c) => ({
        line_id: c.id,
        qty: c.kind !== "phone" ? Number(qty[c.id] || c.qty_in_hand) : 1,
        ...(price?.[c.id] ? { price: Number(price[c.id]) } : {}),
      }));

  return (
    <div className="space-y-4 p-3 sm:p-4">
      <PageHeader title={t("SR consignment")}>
        <p className="text-sm text-muted-foreground">
          {t(
            "Central Dealer House: goods given to SR, route sale, return, deposit and retailer due — quantity and taka for everything",
          )}
        </p>
      </PageHeader>
      {!online ? (
        <Card className="p-3 text-sm">
          {t("Offline — route sale will queue on this device and sync later (first sync wins).")}
        </Card>
      ) : null}
      {dashQ.isLoading ? <p className="text-sm">{t("Loading…")}</p> : null}
      {dashQ.error ? <p className="text-sm text-destructive">{errText(dashQ.error)}</p> : null}
      {dash &&
      ((dash.custody?.length ?? 0) >= 200 ||
        (dash.settlements?.length ?? 0) >= 100 ||
        (dash.liabilities?.length ?? 0) >= 200) ? (
        <Card className="border-amber-500/50 p-3 text-sm">
          {t(
            "List truncated at the server limit — narrow the SR/date filter to see everything. Summary totals are complete.",
          )}
        </Card>
      ) : null}

      {manage ? (
        <Card className="grid gap-2 p-3 sm:grid-cols-4">
          <div>
            <Label>{t("SR")}</Label>
            <select
              className={selectCls}
              value={srFilter}
              onChange={(e) => setSrFilter(e.target.value)}
            >
              <option value="">{t("All SRs")}</option>
              {(srUsersQ.data ?? []).map((u) => (
                <option key={u.id} value={u.id}>
                  {u.full_name ?? u.email ?? u.id.slice(0, 8)}
                </option>
              ))}
            </select>
          </div>
          <div>
            <Label>{t("From")}</Label>
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <Label>{t("To")}</Label>
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
          <div className="flex items-end gap-2">
            <Button variant="outline" onClick={() => printSummary(t("SR consignment summary"))}>
              {t("Print")}
            </Button>
            <Button variant="outline" onClick={shareWhatsApp}>
              WhatsApp
            </Button>
            <Button variant="outline" onClick={excelSummary}>
              Excel
            </Button>
          </div>
        </Card>
      ) : null}

      {summary ? (
        <Card className="p-3">
          <h2 className="mb-2 font-semibold">{t("Complete account — quantity and taka")}</h2>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {summaryRows(summary).map((r) => (
              <div key={r.label} className="rounded-md border p-2">
                <div className="text-xs text-muted-foreground">{t(r.label)}</div>
                <div className="font-semibold">
                  {r.qty === null ? "" : `${r.qty} ${t("pcs")} · `}
                  {taka(r.value)}
                </div>
              </div>
            ))}
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            {t("Ageing")}: 0–3 {t("days")} {summary.ageing.days_0_3_qty} {t("pcs")} · 4–7{" "}
            {summary.ageing.days_4_7_qty} · 8+ {summary.ageing.days_8_plus_qty} {t("pcs")} (
            {taka(summary.ageing.days_8_plus_value)})
            {balances
              ? ` · ${t("Quantity account")} ${balances.qtyOk ? "✓" : "✗"} · ${t("Money account")} ${balances.moneyOk ? "✓" : "✗"}`
              : ""}
          </p>
          {dash?.stock_locations ? (
            <p className="text-xs text-muted-foreground">
              {t("Stock")}: {t("Dealer house")} {dash.stock_locations.dealer_house_qty} ·{" "}
              {t("With SRs")} {dash.stock_locations.sr_custody_qty} (
              {taka(dash.stock_locations.sr_custody_value)}) · {t("Shops")}{" "}
              {dash.stock_locations.shop_qty} · {t("Total owned")}{" "}
              {dash.stock_locations.total_owned_qty}
            </p>
          ) : null}
          {!manage ? (
            <div className="mt-2 flex gap-2">
              <Button variant="outline" onClick={() => printSummary(t("My consignment summary"))}>
                {t("Print")}
              </Button>
              <Button variant="outline" onClick={shareWhatsApp}>
                WhatsApp
              </Button>
              <Button variant="outline" onClick={excelSummary}>
                Excel
              </Button>
            </div>
          ) : null}
        </Card>
      ) : null}

      {(dash?.alerts.length ?? 0) > 0 ? (
        <Card className="border-destructive/50 p-3">
          <h2 className="font-semibold">{t("Goods with SR more than 7 days")}</h2>
          {dash!.alerts.map((a, i) => (
            <p key={i} className="text-sm">
              {a.sr_name ?? ""} · {a.product_label} {a.imei ?? ""} · {a.qty} {t("pcs")} ·{" "}
              {taka(a.value)} · {a.age_days} {t("days")}
            </p>
          ))}
        </Card>
      ) : null}

      {manage ? (
        <Card className="space-y-2 p-3">
          <h2 className="font-semibold">{t("Give goods to SR (issue challan — not a sale)")}</h2>
          <div className="grid gap-2 sm:grid-cols-2">
            <div>
              <Label>{t("SR")}</Label>
              <select
                className={selectCls}
                value={issueSr}
                onChange={(e) => setIssueSr(e.target.value)}
              >
                <option value="">{t("Select SR")}</option>
                {(srUsersQ.data ?? []).map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.full_name ?? u.email ?? u.id.slice(0, 8)}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <Label>{t("Brand")}</Label>
              <Input
                value={issueBrand}
                onChange={(e) => setIssueBrand(e.target.value)}
                placeholder="TECNO"
              />
            </div>
          </div>
          <div>
            <Label>{t("IMEI list (one per line, scan or paste)")}</Label>
            <textarea
              className="min-h-24 w-full rounded-md border bg-background p-2 text-sm"
              value={issueImeis}
              onChange={(e) => setIssueImeis(e.target.value)}
            />
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <div>
              <Label>{t("Button phone / accessory (optional, quantity)")}</Label>
              <select
                className={selectCls}
                value={issueAcc}
                onChange={(e) => setIssueAcc(e.target.value)}
              >
                <option value="">{t("None")}</option>
                {(accessoriesQ.data ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.brand} {p.model} {p.variant ?? ""}
                    {p.kind === "phone" ? ` · ${t("Button phone (IMEI ছাড়া)")}` : ""} —{" "}
                    {taka(p.sale_price)}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <Label>{t("Quantity")}</Label>
              <Input
                inputMode="numeric"
                value={issueAccQty}
                onChange={(e) => setIssueAccQty(e.target.value)}
              />
            </div>
          </div>
          <Input
            placeholder={t("Note")}
            value={issueNote}
            onChange={(e) => setIssueNote(e.target.value)}
          />
          <Button
            disabled={busy || !issueSr || !issueBrand.trim()}
            onClick={() =>
              run(async () => {
                const imeis = issueImeis
                  .split(/[\s,]+/)
                  .map((x) => x.trim())
                  .filter(Boolean);
                const r = await issueConsignment({
                  sr: issueSr,
                  brand: issueBrand.trim(),
                  items: imeis.map((imei) => ({ imei })),
                  accessories:
                    issueAcc && Number(issueAccQty) > 0
                      ? [{ product_id: issueAcc, qty: Number(issueAccQty) }]
                      : [],
                  note: issueNote || undefined,
                });
                toast.success(`${r.challan_no} · ${r.qty} ${t("pcs")} · ${taka(r.value)}`);
                setIssueImeis("");
                setIssueAccQty("");
              }, "Goods issued to SR")
            }
          >
            {t("Issue challan")}
          </Button>
        </Card>
      ) : null}

      {!readOnly ? (
        <Card className="space-y-2 p-3">
          <h2 className="font-semibold">{t("Route sale from SR custody")}</h2>
          <div>
            <Label>{t("Retailer (own assigned)")}</Label>
            <select
              className={selectCls}
              value={saleAssignment}
              onChange={(e) => {
                setSaleAssignment(e.target.value);
                setSaleChecked({});
              }}
            >
              <option value="">{t("Select retailer")}</option>
              {myAssignments.map((a) => (
                <option key={a.id} value={a.id}>
                  {retailerName(a.retailer_id)} — {a.brand}
                </option>
              ))}
            </select>
          </div>
          {saleAssignment && saleCustody.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t("No custody goods for this retailer brand.")}
            </p>
          ) : null}
          {saleCustody.map((c) =>
            custodyRow(
              c,
              saleChecked,
              setSaleChecked,
              saleQty,
              setSaleQty,
              salePrice,
              setSalePrice,
            ),
          )}
          <div className="grid gap-2 sm:grid-cols-3">
            <div>
              <Label>{t("Money received from retailer now")}</Label>
              <Input
                inputMode="decimal"
                value={receivedNow}
                onChange={(e) => setReceivedNow(e.target.value)}
              />
            </div>
            <div>
              <Label>{t("Received method")}</Label>
              <select
                className={selectCls}
                value={receivedMethod}
                onChange={(e) => setReceivedMethod(e.target.value)}
              >
                {METHODS.filter((m) => m !== "cheque").map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <Label>{t("Override reason (credit limit / below minimum)")}</Label>
              <Input value={overrideReason} onChange={(e) => setOverrideReason(e.target.value)} />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            {t(
              "Unpaid part stays as retailer due. Received money stays with the SR until deposit.",
            )}
          </p>
          <EntryDateField
            value={saleEntryDate}
            onChange={setSaleEntryDate}
            reason={saleEntryReason}
            onReasonChange={setSaleEntryReason}
            id="consignment-sale-entry-date"
          />
          <Button
            disabled={busy || !saleAssignment}
            onClick={() =>
              run(async () => {
                const lines = pickedLines(saleCustody, saleChecked, saleQty, salePrice);
                if (!lines.length) throw new Error(t("Select at least one item"));
                const input = {
                  assignment: saleAssignment,
                  lines,
                  receivedNow: Number(receivedNow || 0),
                  receivedMethod,
                  overrideReason: overrideReason || undefined,
                };
                if (!online) {
                  await queueConsignmentSaleOffline(
                    input,
                    `SR consignment sale ${retailerName(saleAssignmentRow!.retailer_id)}`,
                    me?.id,
                  );
                  toast.success(t("Saved offline — will sync when online"));
                } else {
                  const r = await sellConsignment(input);
                  if (r.sale_id)
                    await applyEntryDate("sale", r.sale_id, saleEntryDate, saleEntryReason);
                  if (r.accessory_sale_id)
                    await applyEntryDate(
                      "sale",
                      r.accessory_sale_id,
                      saleEntryDate,
                      saleEntryReason,
                    );
                  toast.success(
                    `${r.invoice_no ?? ""} · ${r.qty} ${t("pcs")} · ${taka(r.total)} · ${t("retailer due")} ${taka(r.retailer_due)}`,
                  );
                }
                setSaleChecked({});
                setReceivedNow("");
              }, "Route sale saved")
            }
          >
            {t("Sell from custody")}
          </Button>
        </Card>
      ) : null}

      {!readOnly ? (
        <Card className="space-y-2 p-3">
          <h2 className="font-semibold">
            {t("Settlement — return goods + deposit money together")}
          </h2>
          {!openSt ? (
            <div className="flex flex-wrap items-end gap-2">
              {manage ? (
                <div className="min-w-48 flex-1">
                  <Label>{t("SR")}</Label>
                  <select
                    className={selectCls}
                    value={settleSr}
                    onChange={(e) => setSettleSr(e.target.value)}
                  >
                    <option value="">{t("Select SR")}</option>
                    {(srUsersQ.data ?? []).map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.full_name ?? u.email ?? u.id.slice(0, 8)}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
              <Button
                disabled={busy || (manage && !settleSr)}
                onClick={() =>
                  run(() => openSettlement(manage ? settleSr : (me?.id ?? "")), "Settlement opened")
                }
              >
                {t("Open settlement")}
              </Button>
            </div>
          ) : (
            <>
              <p className="text-sm">
                {openSt.settlement_no} · {openSt.sr_name ?? ""} · {t("open")}
              </p>
              <h3 className="text-sm font-semibold">
                {t("Return unsold goods / shortage / damage")}
              </h3>
              {settleCustody.map((c) =>
                custodyRow(c, returnChecked, setReturnChecked, returnQty, setReturnQty),
              )}
              {manage ? (
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        const lines = pickedLines(settleCustody, returnChecked, returnQty);
                        if (!lines.length) throw new Error(t("Select at least one item"));
                        const r = await returnConsignment(openSt.id, lines);
                        toast.success(
                          `${t("Returned")} ${r.returned_qty} ${t("pcs")} · ${taka(r.returned_value)}`,
                        );
                        setReturnChecked({});
                      }, "Goods returned to house")
                    }
                  >
                    {t("Receive returned goods")}
                  </Button>
                  <select
                    className="h-10 rounded-md border bg-background px-2 text-sm"
                    value={shortageKind}
                    onChange={(e) => setShortageKind(e.target.value as "shortage" | "damage")}
                  >
                    <option value="shortage">{t("Shortage")}</option>
                    <option value="damage">{t("Damaged")}</option>
                  </select>
                  <Input
                    className="min-w-48 flex-1"
                    placeholder={t("Reason (required)")}
                    value={shortageReason}
                    onChange={(e) => setShortageReason(e.target.value)}
                  />
                  <Button
                    variant="destructive"
                    disabled={busy || !shortageReason.trim()}
                    onClick={() =>
                      run(async () => {
                        const lines = pickedLines(settleCustody, returnChecked, returnQty);
                        if (!lines.length) throw new Error(t("Select at least one item"));
                        await declareShortage(openSt.id, lines, shortageKind, shortageReason);
                        setReturnChecked({});
                        setShortageReason("");
                      }, "Shortage/damage recorded as SR liability")
                    }
                  >
                    {t("Declare shortage/damage")}
                  </Button>
                </div>
              ) : null}
              <h3 className="text-sm font-semibold">{t("Deposit money")}</h3>
              <div className="grid gap-2 sm:grid-cols-3">
                <div>
                  <Label>{t("Retailer")}</Label>
                  <select
                    className={selectCls}
                    value={depositAssignment}
                    onChange={(e) => setDepositAssignment(e.target.value)}
                  >
                    <option value="">{t("Select retailer")}</option>
                    {myAssignments
                      .filter((a) => !openSt || a.sr_user_id === openSt.sr_user_id)
                      .map((a) => (
                        <option key={a.id} value={a.id}>
                          {retailerName(a.retailer_id)} — {a.brand}
                        </option>
                      ))}
                  </select>
                </div>
                <div>
                  <Label>{t("Amount")}</Label>
                  <Input
                    inputMode="decimal"
                    value={depositAmount}
                    onChange={(e) => setDepositAmount(e.target.value)}
                  />
                </div>
                <div>
                  <Label>{t("Method (only cash counts as cash)")}</Label>
                  <select
                    className={selectCls}
                    value={depositMethod}
                    onChange={(e) => setDepositMethod(e.target.value)}
                  >
                    {METHODS.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>
                <Input
                  placeholder={t("Reference")}
                  value={depositRef}
                  onChange={(e) => setDepositRef(e.target.value)}
                />
                {depositMethod === "cheque" ? (
                  <>
                    <Input
                      placeholder={t("Cheque number")}
                      value={chequeNo}
                      onChange={(e) => setChequeNo(e.target.value)}
                    />
                    <Input
                      type="date"
                      value={chequeDate}
                      onChange={(e) => setChequeDate(e.target.value)}
                    />
                  </>
                ) : null}
              </div>
              <EntryDateField
                value={depositEntryDate}
                onChange={setDepositEntryDate}
                reason={depositEntryReason}
                onReasonChange={setDepositEntryReason}
                id="consignment-deposit-entry-date"
              />
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={busy || !depositAssignment || !(Number(depositAmount) > 0)}
                  onClick={() =>
                    run(async () => {
                      const r = await depositConsignment({
                        settlement: openSt.id,
                        assignment: depositAssignment,
                        amount: Number(depositAmount),
                        method: depositMethod,
                        reference: depositRef || undefined,
                        chequeNo: chequeNo || undefined,
                        chequeDate: chequeDate || undefined,
                      });
                      await applyEntryDate(
                        "retailer_collection",
                        r.collection_id,
                        depositEntryDate,
                        depositEntryReason,
                      );
                      toast.success(
                        `${r.receipt_no} · ${t("retailer due remaining")} ${taka(r.balance)}`,
                      );
                      setDepositAmount("");
                    }, "Money deposited")
                  }
                >
                  {t("Deposit")}
                </Button>
                {manage ? (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        const r = await closeSettlement(openSt.id);
                        toast.success(`${r.settlement_no} ${t("closed")}`);
                      }, "Settlement closed — complete summary saved")
                    }
                  >
                    {t("Close settlement")}
                  </Button>
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">
                {t(
                  "Partial settlement is allowed — unsold goods may stay with the SR; ageing shows above. Cheque counts only after it clears.",
                )}
              </p>
            </>
          )}
        </Card>
      ) : null}

      {(dash?.sr_summaries.length ?? 0) > 1 ? (
        <Card className="p-3">
          <h2 className="mb-2 font-semibold">{t("SR-wise complete account")}</h2>
          {dash!.sr_summaries.map((x) => (
            <p key={x.sr_user_id} className="border-b py-1 text-sm">
              <b>{x.sr_name ?? x.sr_user_id.slice(0, 8)}</b> · {t("given")} {x.summary.issued_qty}{" "}
              {t("pcs")} {taka(x.summary.issued_value)} · {t("sold")} {x.summary.sold_qty}{" "}
              {taka(x.summary.sold_value)} · {t("returned")} {x.summary.returned_qty}{" "}
              {taka(x.summary.returned_value)} · {t("deposited")} {taka(x.summary.deposited_total)}{" "}
              · {t("retailer due")} {taka(x.summary.retailer_due_remaining)} · {t("in hand")}{" "}
              {x.summary.in_hand_qty} {taka(x.summary.in_hand_value)} · {t("shortage")}{" "}
              {x.summary.shortage_qty} {taka(x.summary.shortage_value)}
            </p>
          ))}
        </Card>
      ) : null}

      <Card className="p-3">
        <h2 className="mb-2 font-semibold">{t("Issue challans")}</h2>
        {(dash?.issues ?? []).map((i) => (
          <div key={i.id} className="border-b py-2 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <b>{i.challan_no}</b>
              <span>{i.sr_name ?? ""}</span>
              <Badge variant="outline">{i.brand}</Badge>
              <Badge variant="secondary">{t(i.status)}</Badge>
              <span>{i.issued_on}</span>
            </div>
            <p>
              {t("given")} {i.qty} {t("pcs")} {taka(i.value)} · {t("sold")} {i.sold_qty}{" "}
              {taka(i.sold_value)} · {t("returned")} {i.returned_qty} {taka(i.returned_value)} ·{" "}
              {t("in hand")} {i.in_hand_qty} {taka(i.in_hand_value)} · {t("shortage")}{" "}
              {i.shortage_qty} {taka(i.shortage_value)}
            </p>
            <p className="text-xs text-muted-foreground">
              {i.lines
                .map((l) => `${l.product_label}${l.imei ? ` ${l.imei}` : ""} ×${l.qty_issued}`)
                .join(" · ")}
            </p>
            <div className="mt-1 flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  printSummary(
                    `${t("Issue challan")} ${i.challan_no} — ${i.sr_name ?? ""} (${i.brand})`,
                    i.lines.map(
                      (l) =>
                        `${l.product_label}${l.imei ? ` IMEI ${l.imei}` : ""} ×${l.qty_issued} @ ${taka(l.unit_price)}`,
                    ),
                  )
                }
              >
                {t("Print challan")}
              </Button>
              {isSr && !i.acknowledged_at ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    run(() => acknowledgeConsignment(i.id), "Goods received confirmed")
                  }
                >
                  {t("I received these goods")}
                </Button>
              ) : null}
              {manage && i.status !== "cancelled" && i.sold_qty === 0 && i.shortage_qty === 0 ? (
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busy}
                  onClick={() => {
                    const reason = window.prompt(t("Cancel reason"));
                    if (reason?.trim())
                      void run(() => cancelConsignmentIssue(i.id, reason), "Challan cancelled");
                  }}
                >
                  {t("Cancel challan")}
                </Button>
              ) : null}
            </div>
          </div>
        ))}
        {(dash?.issues.length ?? 0) === 0 ? (
          <p className="text-sm text-muted-foreground">{t("No challan yet.")}</p>
        ) : null}
      </Card>

      <Card className="p-3">
        <h2 className="mb-2 font-semibold">{t("Route sales")}</h2>
        {(dash?.sales ?? []).map((s) => (
          <div key={s.id} className="flex flex-wrap items-center gap-2 border-b py-2 text-sm">
            <span className="flex-1">
              {s.invoice_no ?? s.accessory_invoice_no ?? ""} · {s.retailer_name ?? ""} ·{" "}
              {s.sr_name ?? ""} · {s.qty} {t("pcs")} · {taka(s.total)} · {t("discount")}{" "}
              {taka(s.discount)} · {t("received")} {taka(s.received_now)} · {t("retailer due")}{" "}
              {taka(s.retailer_due)}
              {s.status === "void" ? (
                <Badge variant="destructive" className="ml-1">
                  {t("void")}
                </Badge>
              ) : null}
            </span>
            {(s.sale_id || s.accessory_sale_id) && (
              <SaleDetailButton saleId={(s.sale_id || s.accessory_sale_id)!} />
            )}
            {isSuper && s.status === "active" ? (
              <Button
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() => {
                  const reason = window.prompt(t("Void reason (Super Admin)"));
                  if (reason?.trim())
                    void run(
                      () => voidConsignmentSale(s.id, reason),
                      "Sale voided, goods back in custody",
                    );
                }}
              >
                {t("Void")}
              </Button>
            ) : null}
          </div>
        ))}
      </Card>

      <Card className="p-3">
        <h2 className="mb-2 font-semibold">{t("Deposits")}</h2>
        {(dash?.deposits ?? []).map((d) => (
          <div key={d.id} className="flex flex-wrap items-center gap-2 border-b py-2 text-sm">
            <span className="flex-1">
              {d.receipt_no ?? ""} · {d.retailer_name ?? ""} · {d.sr_name ?? ""} · {d.method} ·{" "}
              {taka(d.amount)} · {d.deposited_on}
              {d.cheque_status && d.cheque_status !== "not_applicable"
                ? ` · ${t("cheque")} ${d.cheque_status}`
                : ""}
              {d.status === "void" ? (
                <Badge variant="destructive" className="ml-1">
                  {t("void")}
                </Badge>
              ) : null}
            </span>
            {isSuper && d.status === "active" ? (
              <Button
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() => {
                  const reason = window.prompt(t("Void reason (Super Admin)"));
                  if (reason?.trim())
                    void run(() => voidConsignmentDeposit(d.id, reason), "Deposit voided");
                }}
              >
                {t("Void")}
              </Button>
            ) : null}
          </div>
        ))}
      </Card>

      <Card className="space-y-2 p-3">
        <h2 className="font-semibold">{t("SR commission — chart per product")}</h2>
        <p className="text-sm">
          {t("Calculated / pending (to be given)")}:{" "}
          <b>{taka(dash?.commission.calculated_pending ?? 0)}</b> · {t("Actually paid / received")}:{" "}
          <b>{taka(dash?.commission.paid_received ?? 0)}</b> · {t("Remaining to be given")}:{" "}
          <b>{taka(dash?.commission.remaining_to_give ?? 0)}</b>
        </p>
        <p className="text-xs text-muted-foreground">
          {t(
            "Commission is received only when Central Dealer House actually gives it through a payout entry below — never automatically on sale or collection. Percentage base is shown in the chart: collected amount (default) or sale price. Fixed means taka per piece. Products without a chart row keep the existing SR profile percentage on collected money.",
          )}
        </p>
        {(dash?.commission_chart ?? [])
          .filter((c) => c.active)
          .map((c) => (
            <div key={c.id} className="flex flex-wrap items-center gap-2 border-b py-1 text-sm">
              <span className="flex-1">
                {c.brand} {c.model} {c.variant ?? ""} —{" "}
                {c.commission_type === "fixed"
                  ? `${taka(c.rate)} ${t("per piece")}`
                  : `${c.rate}% ${t("of")} ${t(c.base_type === "collected" ? "collected amount" : "sale price")}`}{" "}
                · {t("from")} {c.effective_from}
              </span>
              {manage ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => run(() => endCommissionChart(c.id), "Chart row ended")}
                >
                  {t("End")}
                </Button>
              ) : null}
            </div>
          ))}
        {manage ? (
          <div className="grid gap-2 sm:grid-cols-4">
            <div>
              <Label>{t("Product")}</Label>
              <select
                className={selectCls}
                value={chartProduct}
                onChange={(e) => setChartProduct(e.target.value)}
              >
                <option value="">{t("Select product")}</option>
                {(productsQ.data ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.brand} {p.model} {p.variant ?? ""}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <Label>{t("Type")}</Label>
              <select
                className={selectCls}
                value={chartType}
                onChange={(e) => setChartType(e.target.value as "percent" | "fixed")}
              >
                <option value="fixed">{t("Fixed per piece (taka)")}</option>
                <option value="percent">{t("Percentage")}</option>
              </select>
            </div>
            <div>
              <Label>
                {chartType === "fixed" ? t("Taka per piece (10/20/40/50…)") : t("Percent")}
              </Label>
              <Input
                inputMode="decimal"
                value={chartRate}
                onChange={(e) => setChartRate(e.target.value)}
              />
            </div>
            <div>
              <Label>{t("Percentage base")}</Label>
              <select
                className={selectCls}
                value={chartBase}
                disabled={chartType === "fixed"}
                onChange={(e) => setChartBase(e.target.value as "collected" | "sale_price")}
              >
                <option value="collected">{t("Collected amount")}</option>
                <option value="sale_price">{t("Sale price")}</option>
              </select>
            </div>
            <Button
              disabled={busy || !chartProduct || !(Number(chartRate) >= 0) || chartRate === ""}
              onClick={() =>
                run(
                  () =>
                    upsertCommissionChart({
                      product: chartProduct,
                      type: chartType,
                      rate: Number(chartRate),
                      base: chartBase,
                    }),
                  "Commission chart saved",
                )
              }
            >
              {t("Save chart row")}
            </Button>
          </div>
        ) : null}
        <h3 className="text-sm font-semibold">{t("Give commission (Dealer House payout)")}</h3>
        {manage ? (
          <div className="grid gap-2 sm:grid-cols-4">
            <div>
              <Label>{t("SR")}</Label>
              <select
                className={selectCls}
                value={payoutSr}
                onChange={(e) => setPayoutSr(e.target.value)}
              >
                <option value="">{t("Select SR")}</option>
                {(srUsersQ.data ?? []).map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.full_name ?? u.email ?? u.id.slice(0, 8)}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <Label>{t("Amount given")}</Label>
              <Input
                inputMode="decimal"
                value={payoutAmount}
                onChange={(e) => setPayoutAmount(e.target.value)}
              />
            </div>
            <div>
              <Label>{t("Method")}</Label>
              <select
                className={selectCls}
                value={payoutMethod}
                onChange={(e) => setPayoutMethod(e.target.value)}
              >
                {METHODS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <Label>{t("Reference")}</Label>
              <Input value={payoutRef} onChange={(e) => setPayoutRef(e.target.value)} />
            </div>
            <EntryDateField
              value={payoutEntryDate}
              onChange={setPayoutEntryDate}
              reason={payoutEntryReason}
              onReasonChange={setPayoutEntryReason}
              id="commission-payout-entry-date"
            />
            <Button
              disabled={busy || !payoutSr || !(Number(payoutAmount) > 0)}
              onClick={() =>
                run(async () => {
                  const payoutId = await recordCommissionPayout({
                    sr: payoutSr,
                    amount: Number(payoutAmount),
                    method: payoutMethod,
                    reference: payoutRef || undefined,
                    paidOn: payoutEntryDate,
                  });
                  await applyEntryDate(
                    "commission_payout",
                    payoutId,
                    payoutEntryDate,
                    payoutEntryReason,
                  );
                  setPayoutAmount("");
                }, "Commission given — SR has now received it")
              }
            >
              {t("Give commission")}
            </Button>
          </div>
        ) : null}
        {(dash?.commission.payouts ?? []).map((po) => (
          <div key={po.id} className="flex flex-wrap items-center gap-2 border-b py-1 text-sm">
            <span className="flex-1">
              {po.voucher_no} · {po.sr_name ?? ""} · {po.method} · {taka(po.amount)} · {po.paid_on}
              {po.status === "void" ? (
                <Badge variant="destructive" className="ml-1">
                  {t("void")}
                </Badge>
              ) : null}
            </span>
            {isSuper && po.status === "active" ? (
              <Button
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() => {
                  const reason = window.prompt(t("Void reason (Super Admin)"));
                  if (reason?.trim())
                    void run(() => voidCommissionPayout(po.id, reason), "Payout voided");
                }}
              >
                {t("Void")}
              </Button>
            ) : null}
          </div>
        ))}
      </Card>

      <Card className="p-3">
        <h2 className="mb-2 font-semibold">{t("SR liability (shortage / damage)")}</h2>
        {(dash?.liabilities ?? []).map((l) => (
          <div key={l.id} className="flex flex-wrap items-center gap-2 border-b py-2 text-sm">
            <span className="flex-1">
              {l.sr_name ?? ""} · {t(l.kind)} · {l.qty} {t("pcs")} · {taka(l.amount)} ·{" "}
              {t(l.status)} · {l.reason} · {t("decision")}: {t(l.decision_type)}
              {l.decision_amount ? ` ${taka(l.decision_amount)}` : ""}
              {l.responsible_name ? ` · ${l.responsible_name}` : ""}
            </span>
            {isSuper || roles.includes("owner") ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  const choice = window.prompt(
                    t(
                      "Owner decision: 1 institution bears, 2 SR pays separately, 3 responsible person pays, 4 investigation, 5 waived, 6 deduct from commission, 7 deduct from salary",
                    ),
                  );
                  const map: Record<string, string> = {
                    "1": "institution_bears",
                    "2": "sr_pays_separately",
                    "3": "responsible_pays",
                    "4": "investigation",
                    "5": "waived",
                    "6": "deduct_from_commission",
                    "7": "deduct_from_salary",
                  };
                  const decision = choice ? map[choice.trim()] : undefined;
                  if (!decision) return;
                  const note = window.prompt(t("Decision note / reason")) ?? undefined;
                  void run(
                    () => decideLiability(l.id, decision, undefined, undefined, note),
                    "Owner decision recorded — no automatic deduction",
                  );
                }}
              >
                {t("Owner decision")}
              </Button>
            ) : null}
            {manage && l.status === "open" ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => run(() => acceptLiability(l.id), "Liability accepted")}
              >
                {t("Accept")}
              </Button>
            ) : null}
            {manage && (l.status === "open" || l.status === "accepted") ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  const note = window.prompt(t("How was it settled? (paid / forgiven / other)"));
                  if (note?.trim())
                    void run(() => settleLiability(l.id, note), "Liability settled");
                }}
              >
                {t("Settle")}
              </Button>
            ) : null}
          </div>
        ))}
        {(dash?.liabilities.length ?? 0) === 0 ? (
          <p className="text-sm text-muted-foreground">{t("No liability.")}</p>
        ) : null}
        <p className="mt-1 text-xs text-muted-foreground">
          {t(
            "Shortage is never deducted from SR commission or salary by default. Default is pending owner decision; only an explicit owner decision records how it is handled, and nothing is netted automatically.",
          )}
        </p>
      </Card>

      <Card className="p-3">
        <h2 className="mb-2 font-semibold">{t("Settlement history")}</h2>
        {(dash?.settlements ?? []).map((s) => (
          <p key={s.id} className="border-b py-1 text-sm">
            {s.settlement_no} · {s.sr_name ?? ""} · {t(s.status)} · {s.opened_on}
            {s.summary
              ? ` · ${t("given")} ${s.summary.issued_qty} ${taka(s.summary.issued_value)} · ${t("sold")} ${s.summary.sold_qty} ${taka(s.summary.sold_value)} · ${t("returned")} ${s.summary.returned_qty} ${taka(s.summary.returned_value)} · ${t("deposited")} ${taka(s.summary.deposited_total)} · ${t("retailer due")} ${taka(s.summary.retailer_due_remaining)} · ${t("in hand")} ${s.summary.in_hand_qty} ${taka(s.summary.in_hand_value)} · ${t("shortage")} ${s.summary.shortage_qty} ${taka(s.summary.shortage_value)}`
              : ""}
          </p>
        ))}
      </Card>
    </div>
  );
}
