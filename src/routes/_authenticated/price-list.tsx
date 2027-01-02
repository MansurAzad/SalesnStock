import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/BranchPicker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { downloadCsv } from "@/lib/csv";
import { taka, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import {
  approveProtectionClaim,
  bulkImportPrices,
  canManagePrices,
  canSeeDealerPrice,
  createProtectionClaim,
  fetchPriceAlerts,
  fetchPriceHistory,
  fetchPriceList,
  fetchPriceRegister,
  fetchProtectionClaims,
  fetchStockValuation,
  findImportDuplicates,
  marginPreview,
  parsePriceImportText,
  priceLabel,
  priceListExcelRows,
  priceListWhatsAppText,
  rejectProtectionClaim,
  setProductPrice,
  type PriceRow,
  type ProtectionFigures,
} from "@/lib/price-list";
import { downloadXlsx } from "@/lib/xlsx";
import { PdfSheetsButton } from "@/components/ListTools";

// Price List 360 (0114). Dealer price is masked by the server for
// SR / sales / branch managers — this page only renders what the
// RPC returned. Manage (set/import/protection) is Super Admin +
// Dealer House Admin; Dealer Manager views incl. dealer price.
export const Route = createFileRoute("/_authenticated/price-list")({
  head: () => ({ meta: [{ title: "Price List — Dealer ERP" }] }),
  component: PriceListPage,
});

const todayDhaka = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(new Date());

type Tab = "list" | "import" | "protection" | "register" | "valuation";

function PriceListPage() {
  const { t } = useT();
  const { data: me } = useMe();
  const qc = useQueryClient();
  const roles = me?.roles ?? [];
  const canDealer = canSeeDealerPrice(roles);
  const canManage = canManagePrices(roles);
  const [tab, setTab] = useState<Tab>("list");
  const [on, setOn] = useState(todayDhaka());
  const [brand, setBrand] = useState("");
  const [search, setSearch] = useState("");
  const [editRow, setEditRow] = useState<PriceRow | null>(null);
  const [historyRow, setHistoryRow] = useState<PriceRow | null>(null);
  const [protectionOffer, setProtectionOffer] = useState<ProtectionFigures | null>(null);

  const list = useQuery({
    queryKey: ["price-list", on, brand],
    queryFn: () => fetchPriceList(on, brand || undefined),
  });
  const alerts = useQuery({ queryKey: ["price-alerts"], queryFn: fetchPriceAlerts });
  const rows = useMemo(() => {
    const all = list.data?.rows ?? [];
    const q = search.trim().toLowerCase();
    return q ? all.filter((r) => priceLabel(r).toLowerCase().includes(q)) : all;
  }, [list.data, search]);
  const brands = useMemo(
    () => [...new Set((list.data?.rows ?? []).map((r) => r.brand))].sort(),
    [list.data],
  );

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["price-list"] });
    qc.invalidateQueries({ queryKey: ["price-alerts"] });
    qc.invalidateQueries({ queryKey: ["price-protection"] });
    qc.invalidateQueries({ queryKey: ["price-register"] });
  };

  const a = alerts.data as
    | {
        effective_today?: unknown[];
        upcoming?: { brand: string; model: string; effective_from: string }[];
        without_price?: unknown[];
        protection_pending?: { count: number; amount: number } | null;
        protection_receivable?: { count: number; amount: number } | null;
      }
    | undefined;

  function printList() {
    const head = canDealer
      ? "<th>Model</th><th>Dealer</th><th>Retailer</th><th>Retail</th><th>Minimum</th>"
      : "<th>Model</th><th>Retailer</th><th>Retail</th><th>Minimum</th>";
    const body = rows
      .map(
        (r) =>
          `<tr><td>${priceLabel(r)}</td>${canDealer ? `<td>${r.dealer_price ?? ""}</td>` : ""}<td>${r.retailer_price ?? ""}</td><td>${r.retail_price ?? ""}</td><td>${r.min_price ?? ""}</td></tr>`,
      )
      .join("");
    const w = window.open("", "_blank");
    if (!w) return;
    w.document.write(
      `<html><head><title>Price list ${on}</title><style>body{font-family:sans-serif}table{width:100%;border-collapse:collapse}td,th{border:1px solid #999;padding:4px 8px;text-align:right}td:first-child,th:first-child{text-align:left}</style></head><body><h2>Firoza Enterprise — ${t("Price list")} (${on})${brand ? ` · ${brand}` : ""}</h2><table><tr>${head}</tr>${body}</table><script>window.print()</script></body></html>`,
    );
    w.document.close();
  }

  return (
    <div className="space-y-4 p-4">
      <PageHeader title={t("Price list")} />
      <p className="text-sm text-muted-foreground">
        {t(
          "Initial prices were seeded from the current product prices; retailer price starts equal to retail price until you set real retailer prices. Price history is permanent — a change adds a new price, old prices stay provable.",
        )}
      </p>
      {a && (
        <div className="flex flex-wrap gap-2 text-sm">
          {(a.effective_today?.length ?? 0) > 0 && (
            <Badge>
              {t("Price changes effective today")}: {a.effective_today!.length}
            </Badge>
          )}
          {(a.upcoming?.length ?? 0) > 0 && (
            <Badge variant="secondary">
              {t("Upcoming price changes")}: {a.upcoming!.length} ({a.upcoming![0]!.brand}{" "}
              {a.upcoming![0]!.model} · {a.upcoming![0]!.effective_from})
            </Badge>
          )}
          {(a.without_price?.length ?? 0) > 0 && (
            <Badge variant="destructive">
              {t("Models without price")}: {a.without_price!.length}
            </Badge>
          )}
          {canDealer && (a.protection_pending?.count ?? 0) > 0 && (
            <Badge variant="secondary">
              {t("Price protection pending approval")}: {a.protection_pending!.count} ·{" "}
              {taka(a.protection_pending!.amount)}
            </Badge>
          )}
          {canDealer && (a.protection_receivable?.count ?? 0) > 0 && (
            <Badge variant="secondary">
              {t("Price protection receivable")}: {taka(a.protection_receivable!.amount)}
            </Badge>
          )}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {(
          [
            ["list", t("Price list")],
            ...(canManage ? [["import", t("Bulk import")] as [Tab, string]] : []),
            ...(canDealer ? [["protection", t("Price protection")] as [Tab, string]] : []),
            ["register", t("Price change register")],
            ...(canDealer
              ? [["valuation", t("Stock value at dealer price")] as [Tab, string]]
              : []),
          ] as [Tab, string][]
        ).map(([key, label]) => (
          <Button
            key={key}
            size="sm"
            variant={tab === key ? "default" : "outline"}
            onClick={() => setTab(key)}
          >
            {label}
          </Button>
        ))}
      </div>

      {tab === "list" && (
        <>
          <div className="flex flex-wrap items-end gap-2">
            <div>
              <Label>{t("Price on date")}</Label>
              <Input type="date" value={on} onChange={(e) => setOn(e.target.value)} />
            </div>
            <div>
              <Label>{t("Brand")}</Label>
              <select
                className="h-10 rounded-md border bg-background px-2"
                value={brand}
                onChange={(e) => setBrand(e.target.value)}
              >
                <option value="">{t("All brands")}</option>
                {brands.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            </div>
            <div className="min-w-40 flex-1">
              <Label>{t("Search model")}</Label>
              <Input value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                downloadXlsx(
                  [{ name: "Price list", rows: priceListExcelRows(rows, canDealer), headerRow: 1 }],
                  `price-list-${on}.xlsx`,
                )
              }
            >
              Excel
            </Button>
            <PdfSheetsButton
              title="Price list"
              sheets={() => [
                { name: "Price list", rows: priceListExcelRows(rows, canDealer), headerRow: 1 },
              ]}
            />
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                downloadCsv(
                  rows.map((r) => ({
                    brand: r.brand,
                    model: r.model,
                    variant: r.variant ?? "",
                    ...(canDealer ? { dealer_price: r.dealer_price } : {}),
                    retailer_price: r.retailer_price,
                    retail_price: r.retail_price,
                    min_price: r.min_price,
                    effective_from: r.effective_from ?? "",
                  })),
                  `price-list-${on}.csv`,
                )
              }
            >
              CSV
            </Button>
            <Button size="sm" variant="outline" onClick={printList}>
              {t("Print / PDF")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={async () => {
                const text = priceListWhatsAppText(rows, {
                  ...(brand ? { brand } : {}),
                  on,
                  canSeeDealer: canDealer,
                });
                await navigator.clipboard.writeText(text);
                toast.success(t("WhatsApp price list copied"));
                window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank");
              }}
            >
              WhatsApp
            </Button>
          </div>
          <Card className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Model")}</TableHead>
                  {canDealer && <TableHead className="text-right">{t("Dealer price")}</TableHead>}
                  <TableHead className="text-right">{t("Retailer price")}</TableHead>
                  <TableHead className="text-right">{t("Retail / MRP")}</TableHead>
                  <TableHead className="text-right">{t("Minimum price")}</TableHead>
                  {canDealer && <TableHead className="text-right">{t("Margin")}</TableHead>}
                  <TableHead>{t("Effective from")}</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => {
                  const m = marginPreview(r);
                  return (
                    <TableRow key={r.product_id}>
                      <TableCell>
                        {priceLabel(r)}
                        {r.kind === "accessory" && (
                          <Badge variant="secondary" className="ml-2">
                            {t("Accessory")}
                          </Badge>
                        )}
                        {!r.has_price && (
                          <Badge variant="destructive" className="ml-2">
                            {t("No price")}
                          </Badge>
                        )}
                      </TableCell>
                      {canDealer && (
                        <TableCell className="text-right">
                          {r.dealer_price !== null ? taka(r.dealer_price) : "—"}
                        </TableCell>
                      )}
                      <TableCell className="text-right">
                        {r.retailer_price !== null ? taka(r.retailer_price) : "—"}
                      </TableCell>
                      <TableCell className="text-right">
                        {r.retail_price !== null ? taka(r.retail_price) : "—"}
                      </TableCell>
                      <TableCell className="text-right">
                        {r.min_price !== null ? taka(r.min_price) : "—"}
                      </TableCell>
                      {canDealer && (
                        <TableCell className="text-right text-xs">
                          {m.dealerToRetailer !== null
                            ? `${taka(m.dealerToRetailer)} → ${m.retailerToRetail !== null ? taka(m.retailerToRetail) : "—"}`
                            : "—"}
                        </TableCell>
                      )}
                      <TableCell>{r.effective_from ?? "—"}</TableCell>
                      <TableCell className="whitespace-nowrap">
                        <Button size="sm" variant="ghost" onClick={() => setHistoryRow(r)}>
                          {t("History")}
                        </Button>
                        {canManage && (
                          <Button size="sm" variant="outline" onClick={() => setEditRow(r)}>
                            {t("Set price")}
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </Card>
          {list.isLoading && <p className="text-sm">{t("Loading…")}</p>}
        </>
      )}

      {tab === "import" && canManage && <ImportSection onDone={invalidate} />}
      {tab === "protection" && canDealer && (
        <ProtectionSection canManage={canManage} onDone={invalidate} />
      )}
      {tab === "register" && <RegisterSection canDealer={canDealer} />}
      {tab === "valuation" && canDealer && <ValuationSection />}

      {editRow && (
        <SetPriceDialog
          row={editRow}
          onClose={() => setEditRow(null)}
          onSaved={(protection) => {
            setEditRow(null);
            invalidate();
            if (protection && protection.dealer_drop > 0 && protection.total_qty > 0)
              setProtectionOffer(protection);
          }}
        />
      )}
      {historyRow && (
        <HistoryDialog row={historyRow} canDealer={canDealer} onClose={() => setHistoryRow(null)} />
      )}
      {protectionOffer && (
        <Dialog open onOpenChange={() => setProtectionOffer(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t("Price dropped — protection claim?")}</DialogTitle>
              <DialogDescription>
                {protectionOffer.brand} {protectionOffer.model}: {t("dealer price dropped")}{" "}
                {taka(protectionOffer.dealer_drop)} × {protectionOffer.total_qty}{" "}
                {t("pcs in stock")} = {taka(protectionOffer.claim_amount)}
              </DialogDescription>
            </DialogHeader>
            <div className="flex gap-2">
              <Button
                onClick={async () => {
                  try {
                    const c = await createProtectionClaim(protectionOffer.price_change_id);
                    toast.success(`${t("Protection claim created")} ${c.claim_no}`);
                    setProtectionOffer(null);
                    invalidate();
                  } catch (e) {
                    toast.error(e instanceof Error ? e.message : String(e));
                  }
                }}
              >
                {t("Create protection claim")}
              </Button>
              <Button variant="outline" onClick={() => setProtectionOffer(null)}>
                {t("Later")}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

function SetPriceDialog({
  row,
  onClose,
  onSaved,
}: {
  row: PriceRow;
  onClose: () => void;
  onSaved: (p: ProtectionFigures) => void;
}) {
  const { t } = useT();
  const [dealer, setDealer] = useState(String(row.dealer_price ?? ""));
  const [retailer, setRetailer] = useState(String(row.retailer_price ?? ""));
  const [retail, setRetail] = useState(String(row.retail_price ?? ""));
  const [min, setMin] = useState(row.min_price !== null ? String(row.min_price) : "");
  const [effective, setEffective] = useState(todayDhaka());
  const [reason, setReason] = useState("");
  const save = useMutation({
    mutationFn: () =>
      setProductPrice({
        productId: row.product_id,
        dealer: Number(dealer || 0),
        retailer: Number(retailer || 0),
        retail: Number(retail || 0),
        min: min === "" ? null : Number(min),
        effectiveFrom: effective,
        reason,
      }),
    onSuccess: (r) => {
      toast.success(t("Price saved"));
      onSaved(r.protection);
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
  });
  const field = (label: string, value: string, set: (v: string) => void) => (
    <div>
      <Label>{label}</Label>
      <Input inputMode="numeric" value={value} onChange={(e) => set(e.target.value)} />
    </div>
  );
  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t("Set price")} — {priceLabel(row)}
          </DialogTitle>
          <DialogDescription>
            {t("A future date keeps today's price until that day.")}
          </DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-3">
          {field(t("Dealer price"), dealer, setDealer)}
          {field(t("Retailer price"), retailer, setRetailer)}
          {field(t("Retail / MRP"), retail, setRetail)}
          {field(t("Minimum selling price"), min, setMin)}
          <div>
            <Label>{t("Effective from")}</Label>
            <Input type="date" value={effective} onChange={(e) => setEffective(e.target.value)} />
          </div>
          <div>
            <Label>{t("Reason")}</Label>
            <Input value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
        </div>
        <div className="flex gap-2">
          <Button disabled={save.isPending} onClick={() => save.mutate()}>
            {t("Save price")}
          </Button>
          <Button variant="outline" onClick={onClose}>
            {t("Cancel")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function HistoryDialog({
  row,
  canDealer,
  onClose,
}: {
  row: PriceRow;
  canDealer: boolean;
  onClose: () => void;
}) {
  const { t } = useT();
  const history = useQuery({
    queryKey: ["price-history", row.product_id],
    queryFn: () => fetchPriceHistory(row.product_id),
  });
  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {t("Price history")} — {priceLabel(row)}
          </DialogTitle>
        </DialogHeader>
        <div className="max-h-96 overflow-y-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("Effective from")}</TableHead>
                {canDealer && <TableHead className="text-right">{t("Dealer")}</TableHead>}
                <TableHead className="text-right">{t("Retailer")}</TableHead>
                <TableHead className="text-right">{t("Retail")}</TableHead>
                <TableHead>{t("Reason / by")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(history.data ?? []).map((h) => (
                <TableRow key={h.id}>
                  <TableCell>{h.effective_from}</TableCell>
                  {canDealer && (
                    <TableCell className="text-right">
                      {h.dealer_price !== null ? taka(h.dealer_price) : "—"}
                    </TableCell>
                  )}
                  <TableCell className="text-right">{taka(h.retailer_price)}</TableCell>
                  <TableCell className="text-right">{taka(h.retail_price)}</TableCell>
                  <TableCell className="text-xs">
                    {h.reason ?? ""} {h.created_by_name ? `· ${h.created_by_name}` : ""} ({h.source}
                    )
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ImportSection({ onDone }: { onDone: () => void }) {
  const { t } = useT();
  const [text, setText] = useState("");
  const [effective, setEffective] = useState(todayDhaka());
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof bulkImportPrices>> | null>(null);
  const parsed = useMemo(() => parsePriceImportText(text), [text]);
  const dupes = useMemo(() => findImportDuplicates(parsed.rows), [parsed.rows]);

  async function run(dryRun: boolean) {
    try {
      const r = await bulkImportPrices({
        rows: parsed.rows,
        effectiveFrom: effective,
        reason,
        dryRun,
      });
      setPreview(r);
      if (!dryRun) {
        toast.success(`${t("Prices imported")}: ${r.applied}`);
        onDone();
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <Card className="space-y-3 p-4">
      <p className="text-sm text-muted-foreground">
        {t(
          "Paste from Excel or CSV. Columns: brand, model, variant, dealer_price, retailer_price, retail_price, min_price. Preview first — nothing is saved until you apply, and one bad row stops the whole import.",
        )}
      </p>
      <textarea
        className="h-40 w-full rounded-md border bg-background p-2 font-mono text-xs"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setPreview(null);
        }}
        placeholder={"brand\tmodel\tvariant\tdealer_price\tretailer_price\tretail_price\tmin_price"}
      />
      <div className="flex flex-wrap items-end gap-2">
        <div>
          <Label>{t("Effective from")}</Label>
          <Input type="date" value={effective} onChange={(e) => setEffective(e.target.value)} />
        </div>
        <div>
          <Label>{t("Reason")}</Label>
          <Input value={reason} onChange={(e) => setReason(e.target.value)} />
        </div>
        <span className="text-sm">
          {parsed.rows.length} {t("rows")}
          {dupes.length > 0 && (
            <span className="text-destructive">
              {" "}
              · {t("duplicates")}: {dupes.join(", ")}
            </span>
          )}
          {parsed.errors.map((e) => (
            <span key={e} className="text-destructive">
              {" "}
              · {e}
            </span>
          ))}
        </span>
        <Button variant="outline" disabled={parsed.rows.length === 0} onClick={() => run(true)}>
          {t("Preview import")}
        </Button>
        <Button
          disabled={!preview || preview.errors > 0 || preview.ok === 0}
          onClick={() => run(false)}
        >
          {t("Apply import")}
        </Button>
      </div>
      {preview && (
        <div className="max-h-80 overflow-y-auto">
          <p className="text-sm">
            {t("OK")}: {preview.ok} · {t("Errors")}: {preview.errors}
          </p>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>#</TableHead>
                <TableHead>{t("Model")}</TableHead>
                <TableHead className="text-right">{t("Dealer old → new")}</TableHead>
                <TableHead className="text-right">{t("Retailer old → new")}</TableHead>
                <TableHead className="text-right">{t("Retail old → new")}</TableHead>
                <TableHead>{t("Result")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {preview.results.map((r, i) => (
                <TableRow key={i}>
                  <TableCell>{String(r.row)}</TableCell>
                  <TableCell>
                    {String(r.brand ?? "")} {String(r.model ?? "")} {String(r.variant ?? "")}
                  </TableCell>
                  <TableCell className="text-right">
                    {r.ok ? `${r.old_dealer_price ?? "—"} → ${r.dealer_price ?? "—"}` : ""}
                  </TableCell>
                  <TableCell className="text-right">
                    {r.ok ? `${r.old_retailer_price ?? "—"} → ${r.retailer_price ?? "—"}` : ""}
                  </TableCell>
                  <TableCell className="text-right">
                    {r.ok ? `${r.old_retail_price ?? "—"} → ${r.retail_price ?? "—"}` : ""}
                  </TableCell>
                  <TableCell className={r.ok ? "" : "text-destructive"}>
                    {r.ok ? t("OK") : String(r.error)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </Card>
  );
}

function ProtectionSection({ canManage, onDone }: { canManage: boolean; onDone: () => void }) {
  const { t } = useT();
  const claims = useQuery({
    queryKey: ["price-protection"],
    queryFn: fetchProtectionClaims,
  });
  async function act(fn: () => Promise<unknown>, ok: string) {
    try {
      await fn();
      toast.success(ok);
      claims.refetch();
      onDone();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  }
  return (
    <Card className="overflow-x-auto">
      <p className="p-3 text-sm text-muted-foreground">
        {t(
          "When dealer price drops, claim = stock on hand × drop. Approving books it into Policy & Incentive as a brand receivable — income counts only when the bank money arrives and Super Admin approves.",
        )}
      </p>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t("Claim")}</TableHead>
            <TableHead>{t("Model")}</TableHead>
            <TableHead className="text-right">{t("Drop × stock")}</TableHead>
            <TableHead className="text-right">{t("Claim amount")}</TableHead>
            <TableHead>{t("Status")}</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {(claims.data ?? []).map((c) => (
            <TableRow key={c.id}>
              <TableCell>{c.claim_no}</TableCell>
              <TableCell>
                {c.brand} {c.model} {c.variant ?? ""}
                <div className="text-xs text-muted-foreground">
                  {taka(c.old_dealer_price)} → {taka(c.new_dealer_price)}
                  {c.supplier_name ? ` · ${c.supplier_name}` : ""}
                </div>
              </TableCell>
              <TableCell className="text-right">
                {taka(c.dealer_drop)} × {c.total_qty}
              </TableCell>
              <TableCell className="text-right">{taka(c.claim_amount)}</TableCell>
              <TableCell>
                <Badge variant={c.status === "rejected" ? "destructive" : "secondary"}>
                  {c.status}
                </Badge>
                {c.accrual_status && (
                  <div className="text-xs text-muted-foreground">
                    {t("Policy")}: {c.accrual_status}
                    {c.policy_claim_no ? ` · ${c.policy_claim_no}` : ""}
                    {c.income_recognized_at ? ` · ${t("income recognised")}` : ""}
                  </div>
                )}
                {c.reject_reason && (
                  <div className="text-xs text-muted-foreground">{c.reject_reason}</div>
                )}
              </TableCell>
              <TableCell className="whitespace-nowrap">
                {canManage && c.status === "draft" && (
                  <>
                    <Button
                      size="sm"
                      onClick={() => act(() => approveProtectionClaim(c.id), t("Claim approved"))}
                    >
                      {t("Approve")}
                    </Button>{" "}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        const reason = window.prompt(t("Reason for rejecting this claim"));
                        if (reason)
                          act(() => rejectProtectionClaim(c.id, reason), t("Claim rejected"));
                      }}
                    >
                      {t("Reject")}
                    </Button>
                  </>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {(claims.data ?? []).length === 0 && (
        <p className="p-3 text-sm text-muted-foreground">{t("No protection claims yet")}</p>
      )}
    </Card>
  );
}

function RegisterSection({ canDealer }: { canDealer: boolean }) {
  const { t } = useT();
  const [from, setFrom] = useState(todayDhaka().slice(0, 8) + "01");
  const [to, setTo] = useState(todayDhaka());
  const reg = useQuery({
    queryKey: ["price-register", from, to],
    queryFn: () => fetchPriceRegister(from, to),
  });
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <div>
          <Label>{t("From")}</Label>
          <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div>
          <Label>{t("To")}</Label>
          <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            downloadCsv(
              (reg.data ?? []).map((r) => ({
                effective_from: r.effective_from,
                brand: r.brand,
                model: r.model,
                variant: r.variant ?? "",
                ...(canDealer ? { old_dealer: r.old_dealer_price, dealer: r.dealer_price } : {}),
                old_retailer: r.old_retailer_price,
                retailer: r.retailer_price,
                old_retail: r.old_retail_price,
                retail: r.retail_price,
                reason: r.reason ?? "",
                by: r.created_by_name ?? "",
              })),
              `price-changes-${from}-${to}.csv`,
            )
          }
        >
          CSV
        </Button>
      </div>
      <Card className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("Effective from")}</TableHead>
              <TableHead>{t("Model")}</TableHead>
              {canDealer && <TableHead className="text-right">{t("Dealer old → new")}</TableHead>}
              <TableHead className="text-right">{t("Retailer old → new")}</TableHead>
              <TableHead className="text-right">{t("Retail old → new")}</TableHead>
              <TableHead>{t("Reason / by")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {(reg.data ?? []).map((r, i) => (
              <TableRow key={i}>
                <TableCell>{String(r.effective_from)}</TableCell>
                <TableCell>
                  {String(r.brand)} {String(r.model)} {String(r.variant ?? "")}
                </TableCell>
                {canDealer && (
                  <TableCell className="text-right">
                    {String(r.old_dealer_price ?? "—")} → {String(r.dealer_price ?? "—")}
                  </TableCell>
                )}
                <TableCell className="text-right">
                  {String(r.old_retailer_price ?? "—")} → {String(r.retailer_price ?? "—")}
                </TableCell>
                <TableCell className="text-right">
                  {String(r.old_retail_price ?? "—")} → {String(r.retail_price ?? "—")}
                </TableCell>
                <TableCell className="text-xs">
                  {String(r.reason ?? "")}
                  {r.created_by_name ? ` · ${String(r.created_by_name)}` : ""} ({String(r.source)})
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}

function ValuationSection() {
  const { t } = useT();
  const val = useQuery({
    queryKey: ["price-valuation"],
    queryFn: fetchStockValuation,
  });
  const total = (val.data ?? []).reduce((s, r) => s + Number(r.total_value ?? 0), 0);
  return (
    <Card className="overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t("Brand")}</TableHead>
            <TableHead className="text-right">{t("Phone stock")}</TableHead>
            <TableHead className="text-right">{t("Phone value")}</TableHead>
            <TableHead className="text-right">{t("Accessory stock")}</TableHead>
            <TableHead className="text-right">{t("Accessory value")}</TableHead>
            <TableHead className="text-right">{t("Total value")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {(val.data ?? []).map((r, i) => (
            <TableRow key={i}>
              <TableCell>{String(r.brand)}</TableCell>
              <TableCell className="text-right">{String(r.imei_qty)}</TableCell>
              <TableCell className="text-right">{taka(Number(r.imei_value ?? 0))}</TableCell>
              <TableCell className="text-right">{String(r.accessory_qty)}</TableCell>
              <TableCell className="text-right">{taka(Number(r.accessory_value ?? 0))}</TableCell>
              <TableCell className="text-right">{taka(Number(r.total_value ?? 0))}</TableCell>
            </TableRow>
          ))}
          <TableRow>
            <TableCell className="font-semibold">{t("Total")}</TableCell>
            <TableCell />
            <TableCell />
            <TableCell />
            <TableCell />
            <TableCell className="text-right font-semibold">{taka(total)}</TableCell>
          </TableRow>
        </TableBody>
      </Table>
    </Card>
  );
}
