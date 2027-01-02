import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { ScanButton } from "@/components/BarcodeScanner";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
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
import { downloadXlsx } from "@/lib/xlsx";
import { PdfSheetsButton } from "@/components/ListTools";
import {
  ACCESSORY_ITEMS,
  CLAIM_DECISIONS,
  CLAIM_DECISION_LABELS,
  CLAIM_FINANCIAL_DECISIONS,
  CLAIM_SOURCES,
  CLAIM_STATUS_LABELS,
  CLAIM_TYPES,
  canManageClaims,
  claimChallanHtml,
  claimExcelRows,
  claimReceiptHtml,
  claimWhatsAppText,
  createDeviceClaim,
  doaWindowWarning,
  finalizeDeviceClaim,
  getClaimReports,
  getDeviceClaim,
  getDeviceClaims,
  isClaimReadOnly,
  isOpenClaim,
  lookupClaimImei,
  settlementOptions,
  updateClaimProgress,
  type ClaimLookup,
  type ClaimRow,
} from "@/lib/device-claims";

export const Route = createFileRoute("/_authenticated/claims")({
  head: () => ({ meta: [{ title: "DOA & warranty claims — Dealer ERP" }] }),
  component: ClaimsPage,
});

const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });

function openPrint(html: string) {
  const w = window.open("", "_blank");
  if (!w) {
    toast.error("Allow pop-ups to print");
    return;
  }
  w.document.write(html);
  w.document.close();
}

function ClaimsPage() {
  const { t } = useT();
  const { data: me } = useMe();
  const qc = useQueryClient();
  const roles = me?.roles ?? [];
  const manage = canManageClaims(roles);
  const readOnly = isClaimReadOnly(roles);
  const isSr = roles.includes("sr");
  const isBranchManager = roles.includes("branch_manager");

  const [status, setStatus] = useState("open");
  const [search, setSearch] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [showReports, setShowReports] = useState(false);

  const claimsQ = useQuery({
    queryKey: ["device-claims", status, search, from, to],
    queryFn: () =>
      getDeviceClaims({
        status: status || null,
        search: search.trim() || null,
        from: from || null,
        to: to || null,
      }),
  });
  const rows = useMemo(() => claimsQ.data?.rows ?? [], [claimsQ.data]);
  const canSeeCost = claimsQ.data?.can_see_cost ?? false;
  const selected = rows.find((r) => r.id === selectedId) ?? null;

  const reportsQ = useQuery({
    queryKey: ["claim-reports", from, to],
    enabled: showReports,
    queryFn: () => getClaimReports(from || null, to || null),
  });
  const openCount = useMemo(() => rows.filter((r) => isOpenClaim(r.status)).length, [rows]);
  const overdueCount = useMemo(() => rows.filter((r) => r.overdue).length, [rows]);

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ["device-claims"] });
    await qc.invalidateQueries({ queryKey: ["claim-reports"] });
    await qc.invalidateQueries({ queryKey: ["device-claim"] });
  };

  return (
    <div className="space-y-4">
      <PageHeader title={t("DOA & warranty claims")} />
      <p className="text-sm text-muted-foreground">
        {t(
          "DOA, warranty, damage and brand-return claims. A claimed phone cannot be sold until the claim closes.",
        )}
      </p>

      <div className="grid grid-cols-3 gap-2">
        <Card className="p-3 text-center">
          <div className="text-2xl font-bold">{openCount}</div>
          <div className="text-xs text-muted-foreground">{t("Open claims")}</div>
        </Card>
        <Card className="p-3 text-center">
          <div className="text-2xl font-bold text-destructive">{overdueCount}</div>
          <div className="text-xs text-muted-foreground">{t("Overdue")}</div>
        </Card>
        <Card className="p-3 text-center">
          <div className="text-2xl font-bold">{rows.length}</div>
          <div className="text-xs text-muted-foreground">{t("Shown")}</div>
        </Card>
      </div>

      {!readOnly && (
        <IntakeCard
          manage={manage}
          isSr={isSr}
          isBranchManager={isBranchManager}
          onDone={refresh}
        />
      )}

      <Card className="space-y-3 p-4">
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <Label>{t("Status")}</Label>
            <Select value={status} onValueChange={setStatus}>
              <SelectTrigger className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="open">{t("Open claims")}</SelectItem>
                <SelectItem value="overdue">{t("Overdue")}</SelectItem>
                <SelectItem value="">{t("All claims")}</SelectItem>
                {Object.entries(CLAIM_STATUS_LABELS).map(([k, v]) => (
                  <SelectItem key={k} value={k}>
                    {t(v)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="min-w-44 flex-1 space-y-1">
            <Label>{t("Search IMEI / claim no / RMA")}</Label>
            <Input value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label>{t("From")}</Label>
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label>{t("To")}</Label>
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={!rows.length}
            onClick={() =>
              downloadXlsx(
                [{ name: "Claims", rows: claimExcelRows(rows, canSeeCost), headerRow: 1 }],
                `claims-${today()}.xlsx`,
              )
            }
          >
            Excel
          </Button>
          <PdfSheetsButton
            title="Claims"
            disabled={!rows.length}
            sheets={() => [
              { name: "Claims", rows: claimExcelRows(rows, canSeeCost), headerRow: 1 },
            ]}
          />
          <Button size="sm" variant="outline" onClick={() => setShowReports((v) => !v)}>
            {t("Reports")}
          </Button>
        </div>

        {claimsQ.isLoading && <p className="text-sm">{t("Loading…")}</p>}
        {claimsQ.error && (
          <p className="text-sm text-destructive">
            {claimsQ.error instanceof Error ? claimsQ.error.message : String(claimsQ.error)}
          </p>
        )}
        {!claimsQ.isLoading && rows.length === 0 && (
          <p className="text-sm text-muted-foreground">{t("No claims found.")}</p>
        )}
        <div className="space-y-2">
          {rows.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => setSelectedId(r.id === selectedId ? "" : r.id)}
              className={`w-full rounded-md border p-3 text-left hover:bg-muted/50 ${
                r.id === selectedId ? "border-primary bg-primary/5" : ""
              }`}
            >
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">
                  {r.claim_no} · {r.product_label}
                </span>
                <span className="flex gap-1">
                  {r.overdue && <Badge variant="destructive">{t("Overdue")}</Badge>}
                  <Badge variant={isOpenClaim(r.status) ? "secondary" : "outline"}>
                    {t(CLAIM_STATUS_LABELS[r.status] ?? r.status)}
                  </Badge>
                </span>
              </span>
              <span className="mt-1 block text-xs text-muted-foreground">
                IMEI {r.imei} · {r.retailer_name ?? r.contact_name ?? r.source_type}
                {r.sr_name ? ` · SR ${r.sr_name}` : ""} · {r.received_on}
                {r.age_days !== null ? ` · ${r.age_days} ${t("days")}` : ""}
                {r.rma_no ? ` · RMA ${r.rma_no}` : ""}
              </span>
              <span className="mt-1 line-clamp-1 block text-sm">{r.problem}</span>
            </button>
          ))}
        </div>
      </Card>

      {selected && (
        <ClaimDetail
          row={selected}
          manage={manage}
          readOnly={readOnly}
          canSeeCost={canSeeCost}
          isBranchManager={isBranchManager}
          ownBranchId={me?.branch_id ?? null}
          onDone={refresh}
        />
      )}

      {showReports && (
        <Card className="space-y-3 p-4">
          <h2 className="font-semibold">{t("Claim reports")}</h2>
          {reportsQ.isLoading && <p className="text-sm">{t("Loading…")}</p>}
          {reportsQ.data && <ReportsView data={reportsQ.data} />}
        </Card>
      )}
    </div>
  );
}

function IntakeCard({
  manage,
  isSr,
  onDone,
}: {
  manage: boolean;
  isSr: boolean;
  isBranchManager: boolean;
  onDone: () => Promise<void>;
}) {
  const { t } = useT();
  const [imei, setImei] = useState("");
  const [lookup, setLookup] = useState<ClaimLookup | null>(null);
  const [claimType, setClaimType] = useState("doa");
  const [source, setSource] = useState("");
  const [problem, setProblem] = useState("");
  const [contactName, setContactName] = useState("");
  const [contactPhone, setContactPhone] = useState("");
  const [expected, setExpected] = useState("");
  const [photos, setPhotos] = useState("");
  const [branchId, setBranchId] = useState("");
  const [accessories, setAccessories] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);

  async function search(value = imei) {
    if (!value.trim()) return;
    setBusy(true);
    try {
      const found = await lookupClaimImei(value.trim());
      setLookup(found);
      setSource(found.suggested_source);
      setContactName(found.retailer_name ?? found.customer_name ?? "");
      setContactPhone(found.customer_phone ?? "");
      if (found.open_claim_no)
        toast.error(`${t("This IMEI already has open claim")} ${found.open_claim_no}`);
    } catch (e) {
      setLookup(null);
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (!lookup || !problem.trim()) {
      toast.error(t("Describe the problem before opening a claim"));
      return;
    }
    setBusy(true);
    try {
      await createDeviceClaim({
        imei: lookup.imei,
        claim_type: claimType,
        source_type: source || lookup.suggested_source,
        problem: problem.trim(),
        contact_name: contactName || null,
        contact_phone: contactPhone || null,
        expected_return_date: expected || null,
        branch_id: manage && branchId && branchId !== "all" ? branchId : null,
        accessories,
        photo_urls: photos
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean),
      });
      toast.success(t("Claim opened"));
      setLookup(null);
      setImei("");
      setProblem("");
      setAccessories({});
      setPhotos("");
      await onDone();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const warning = lookup ? doaWindowWarning(claimType, lookup.sale_date, today()) : null;

  return (
    <Card className="space-y-3 p-4">
      <h2 className="font-semibold">{t("Open a claim")}</h2>
      <div className="flex flex-wrap gap-2">
        <Input
          aria-label={t("Scan or type IMEI")}
          className="min-w-52 flex-1 font-mono"
          placeholder={t("Scan or type IMEI")}
          value={imei}
          onChange={(e) => {
            setImei(e.target.value);
            setLookup(null);
          }}
          onKeyDown={(e) => e.key === "Enter" && void search()}
        />
        <ScanButton
          label={t("Scan IMEI")}
          onScan={(v) => {
            setImei(v);
            void search(v);
          }}
        />
        <Button onClick={() => void search()} disabled={busy || !imei.trim()}>
          {t("Search")}
        </Button>
      </div>
      {lookup && (
        <>
          <div className="grid gap-2 rounded-md border p-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
            <Info label={t("Device")} value={lookup.product_label} />
            <Info label="IMEI" value={lookup.imei} />
            <Info label={t("Stock status")} value={lookup.item_status} />
            <Info label={t("Invoice")} value={lookup.invoice_no ?? "—"} />
            <Info label={t("Sale date")} value={lookup.sale_date ?? "—"} />
            <Info
              label={t("Sale price")}
              value={lookup.sale_price !== null ? taka(lookup.sale_price) : "—"}
            />
            <Info label={t("Retailer")} value={lookup.retailer_name ?? "—"} />
            <Info label="SR" value={lookup.sr_name ?? "—"} />
            <Info label={t("Customer")} value={lookup.customer_name ?? "—"} />
            <Info label={t("Supplier")} value={lookup.supplier_name ?? "—"} />
            {lookup.purchase_cost !== null && (
              <Info label={t("Purchase cost")} value={taka(lookup.purchase_cost)} />
            )}
            <Info
              label={t("Warranty")}
              value={`${lookup.warranty_status}${lookup.warranty_end ? ` · ${lookup.warranty_end}` : ""}`}
            />
          </div>
          {warning && (
            <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
              {t(warning)}
            </p>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>{t("Claim type")}</Label>
              <Select value={claimType} onValueChange={setClaimType}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CLAIM_TYPES.map((x) => (
                    <SelectItem key={x.key} value={x.key}>
                      {t(x.label)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>{t("Received from")}</Label>
              <Select value={source} onValueChange={setSource} disabled={isSr}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CLAIM_SOURCES.map((x) => (
                    <SelectItem key={x.key} value={x.key}>
                      {t(x.label)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {manage && (
              <div className="space-y-1">
                <Label>{t("Receiving branch")}</Label>
                <BranchPicker value={branchId} onChange={setBranchId} allowAll />
              </div>
            )}
            <div className="space-y-1">
              <Label>{t("Expected return date (optional)")}</Label>
              <Input type="date" value={expected} onChange={(e) => setExpected(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label>{t("Contact name")}</Label>
              <Input value={contactName} onChange={(e) => setContactName(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label>{t("Contact phone")}</Label>
              <Input value={contactPhone} onChange={(e) => setContactPhone(e.target.value)} />
            </div>
          </div>
          <div className="space-y-1">
            <Label>{t("Problem")}</Label>
            <Textarea
              maxLength={4000}
              value={problem}
              onChange={(e) => setProblem(e.target.value)}
              placeholder={t("What is wrong with the device?")}
            />
          </div>
          <div>
            <Label>{t("Accessories received")}</Label>
            <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
              {ACCESSORY_ITEMS.map((a) => (
                <label key={a.key} className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={!!accessories[a.key]}
                    onCheckedChange={(v) => setAccessories((s) => ({ ...s, [a.key]: v === true }))}
                  />
                  {t(a.label)}
                </label>
              ))}
            </div>
          </div>
          <div className="space-y-1">
            <Label>{t("Photo links (optional, one per line)")}</Label>
            <Textarea
              value={photos}
              onChange={(e) => setPhotos(e.target.value)}
              placeholder="https://…"
            />
          </div>
          <Button onClick={() => void submit()} disabled={busy || !problem.trim()}>
            {busy ? t("Opening…") : t("Open claim")}
          </Button>
        </>
      )}
    </Card>
  );
}

function ClaimDetail({
  row,
  manage,
  readOnly,
  canSeeCost,
  isBranchManager,
  ownBranchId,
  onDone,
}: {
  row: ClaimRow;
  manage: boolean;
  readOnly: boolean;
  canSeeCost: boolean;
  isBranchManager: boolean;
  ownBranchId: string | null;
  onDone: () => Promise<void>;
}) {
  const { t } = useT();
  const [sentTo, setSentTo] = useState("");
  const [rma, setRma] = useState("");
  const [decision, setDecision] = useState("repair");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [settlement, setSettlement] = useState("");
  const [method, setMethod] = useState("cash");
  const [replacementImei, setReplacementImei] = useState("");
  const [busy, setBusy] = useState(false);

  const detailQ = useQuery({
    queryKey: ["device-claim", row.id],
    queryFn: () => getDeviceClaim(row.id),
  });
  const events = detailQ.data?.events ?? [];
  const open = isOpenClaim(row.status);
  const canAct = manage || (isBranchManager && ownBranchId === row.branch_id);
  const options = settlementOptions(row.decision, row.source_type);
  const effectiveSettlement = settlement || options[0]?.key || "";

  async function run(fn: () => Promise<unknown>, ok: string) {
    setBusy(true);
    try {
      await fn();
      toast.success(t(ok));
      setNote("");
      await onDone();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">
          {row.claim_no} · {row.product_label}
        </h2>
        <Badge variant={open ? "secondary" : "outline"}>
          {t(CLAIM_STATUS_LABELS[row.status] ?? row.status)}
        </Badge>
      </div>
      <div className="grid gap-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
        <Info label="IMEI" value={row.imei} />
        <Info
          label={t("Received from")}
          value={row.retailer_name ?? row.contact_name ?? row.source_type}
        />
        <Info label={t("Branch")} value={row.branch_name ?? "—"} />
        <Info label={t("Received on")} value={row.received_on} />
        <Info label={t("Expected return")} value={row.expected_return_date ?? "—"} />
        <Info
          label={t("Decision")}
          value={t(CLAIM_DECISION_LABELS[row.decision] ?? row.decision)}
        />
        <Info label={t("Invoice")} value={row.invoice_no ?? "—"} />
        <Info
          label={t("Sale price")}
          value={row.sale_price !== null ? taka(row.sale_price) : "—"}
        />
        {canSeeCost && row.purchase_cost !== null && (
          <Info label={t("Purchase cost")} value={taka(row.purchase_cost)} />
        )}
        <Info label={t("Supplier")} value={row.supplier_name ?? "—"} />
        <Info label="RMA" value={row.rma_no ?? "—"} />
        <Info label={t("Sent to")} value={row.sent_to ?? "—"} />
        {row.replacement_imei && (
          <Info label={t("Replacement IMEI")} value={row.replacement_imei} />
        )}
        {row.turnaround_days !== null && (
          <Info label={t("Turnaround")} value={`${row.turnaround_days} ${t("days")}`} />
        )}
      </div>
      <p className="text-sm">
        <span className="text-muted-foreground">{t("Problem")}: </span>
        {row.problem}
      </p>
      {row.photo_urls.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {row.photo_urls.map((u) => (
            <a
              key={u}
              href={u}
              target="_blank"
              rel="noreferrer"
              className="text-sm text-primary underline"
            >
              {t("Photo")}
            </a>
          ))}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => openPrint(claimReceiptHtml(row))}>
          {t("Print receipt")}
        </Button>
        <Button size="sm" variant="outline" onClick={() => openPrint(claimChallanHtml(row))}>
          {t("Print brand challan")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            const text = claimWhatsAppText(row);
            const phone = (row.contact_phone ?? row.retailer_phone ?? "").replace(/\D/g, "");
            const intl = phone.startsWith("880")
              ? phone
              : phone
                ? `880${phone.replace(/^0/, "")}`
                : "";
            window.open(`https://wa.me/${intl}?text=${encodeURIComponent(text)}`, "_blank");
          }}
        >
          WhatsApp
        </Button>
      </div>

      {events.length > 0 && (
        <div className="space-y-2 border-l pl-4">
          {events.map((e) => (
            <div key={e.id} className="text-sm">
              <span className="font-medium">
                {t(CLAIM_STATUS_LABELS[e.status_to] ?? e.status_to)}
              </span>{" "}
              <span className="text-xs text-muted-foreground">
                {new Date(e.created_at).toLocaleString()}
                {e.created_by_name ? ` · ${e.created_by_name}` : ""}
              </span>
              {e.note && <p className="text-muted-foreground">{e.note}</p>}
            </div>
          ))}
        </div>
      )}

      {open && !readOnly && (
        <div className="space-y-4 border-t pt-4">
          {canAct && row.status === "received" && (
            <div className="grid gap-2 sm:grid-cols-3">
              <Input
                placeholder={t("Sent to (brand / service centre)")}
                value={sentTo}
                onChange={(e) => setSentTo(e.target.value)}
              />
              <Input placeholder="RMA no" value={rma} onChange={(e) => setRma(e.target.value)} />
              <Button
                disabled={busy}
                onClick={() =>
                  void run(
                    () =>
                      updateClaimProgress(row.id, "send_to_brand", {
                        sent_to: sentTo || null,
                        rma_no: rma || null,
                      }),
                    "Sent to brand / service",
                  )
                }
              >
                {t("Send to brand / service")}
              </Button>
            </div>
          )}

          {canAct && (
            <div className="grid gap-2 sm:grid-cols-3">
              <Select value={decision} onValueChange={setDecision}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CLAIM_DECISIONS.map((d) => (
                    <SelectItem key={d.key} value={d.key}>
                      {t(d.label)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Input
                type="number"
                min="0"
                placeholder={t("Decision amount (if any)")}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void run(
                    () =>
                      updateClaimProgress(row.id, "record_decision", {
                        decision,
                        decision_amount: amount ? Number(amount) : null,
                        note: note || null,
                      }),
                    "Decision recorded",
                  )
                }
              >
                {t("Record decision")}
              </Button>
            </div>
          )}

          {row.decision !== "pending" && canAct && (
            <div className="space-y-2 rounded-md border p-3">
              <p className="text-sm font-medium">
                {t("Close claim")} — {t(CLAIM_DECISION_LABELS[row.decision] ?? row.decision)}
                {CLAIM_FINANCIAL_DECISIONS.includes(row.decision) && !manage
                  ? ` (${t("manager only")})`
                  : ""}
              </p>
              {options.length > 0 && (
                <div className="grid gap-2 sm:grid-cols-3">
                  <Select value={effectiveSettlement} onValueChange={setSettlement}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {options.map((o) => (
                        <SelectItem key={o.key} value={o.key}>
                          {t(o.label)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Input
                    type="number"
                    min="0"
                    placeholder={t("Amount")}
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                  />
                  {effectiveSettlement === "cash_refund" && (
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
                  )}
                </div>
              )}
              {row.decision === "replacement" && (
                <div className="flex flex-wrap gap-2">
                  <Input
                    className="min-w-52 flex-1 font-mono"
                    placeholder={t("Replacement IMEI")}
                    value={replacementImei}
                    onChange={(e) => setReplacementImei(e.target.value)}
                  />
                  <ScanButton label={t("Scan IMEI")} onScan={setReplacementImei} />
                </div>
              )}
              <Button
                disabled={busy || (CLAIM_FINANCIAL_DECISIONS.includes(row.decision) && !manage)}
                onClick={() =>
                  void run(
                    () =>
                      finalizeDeviceClaim(row.id, {
                        settlement_mode: effectiveSettlement || null,
                        amount: amount ? Number(amount) : null,
                        method: effectiveSettlement === "cash_refund" ? method : null,
                        replacement_imei: replacementImei || null,
                        note: note || null,
                      }),
                    "Claim closed",
                  )
                }
              >
                {t("Close claim")}
              </Button>
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <Input
              className="min-w-52 flex-1"
              placeholder={t("Note")}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !note.trim()}
              onClick={() =>
                void run(() => updateClaimProgress(row.id, "add_note", { note }), "Note added")
              }
            >
              {t("Add note")}
            </Button>
            {canAct && (
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive"
                disabled={busy || !note.trim()}
                onClick={() =>
                  void run(() => updateClaimProgress(row.id, "cancel", { note }), "Claim cancelled")
                }
              >
                {t("Cancel claim")}
              </Button>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}

function ReportsView({ data }: { data: Awaited<ReturnType<typeof getClaimReports>> }) {
  const { t } = useT();
  return (
    <div className="space-y-4 text-sm">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Info label={t("Open claims")} value={String(data.open_count)} />
        <Info label={t("Overdue")} value={String(data.overdue_count)} />
        <Info label={t("Open value")} value={taka(data.open_value)} />
        <Info
          label={t("Avg turnaround")}
          value={`${data.turnaround_overall.avg_days} ${t("days")} (${data.turnaround_overall.closed})`}
        />
      </div>
      <div>
        <h3 className="font-medium">{t("Open ageing")}</h3>
        <p className="text-muted-foreground">
          0–7: {data.ageing.d0_7} · 8–14: {data.ageing.d8_14} · 15–30: {data.ageing.d15_30} · 30+:{" "}
          {data.ageing.d30_plus}
        </p>
      </div>
      <ReportTable
        title={t("Open by brand")}
        head={[t("Brand"), t("Open"), t("Overdue"), t("Value")]}
        rows={data.open_by_brand.map((x) => [x.brand, x.open, x.overdue, taka(x.value)])}
      />
      <ReportTable
        title={t("Open by retailer")}
        head={[t("Retailer"), t("Open")]}
        rows={data.open_by_retailer.map((x) => [x.retailer_name ?? "—", x.open])}
      />
      <ReportTable
        title={t("Open by SR")}
        head={["SR", t("Open")]}
        rows={data.open_by_sr.map((x) => [x.sr_name ?? "—", x.open])}
      />
      <ReportTable
        title={t("DOA rate by model")}
        head={[t("Model"), "DOA", t("Sold"), "DOA %"]}
        rows={data.doa_by_model.map((x) => [
          x.product_label,
          x.doa_claims,
          x.sold_qty,
          `${x.doa_rate_pct}%`,
        ])}
      />
      <ReportTable
        title={t("Turnaround by brand")}
        head={[t("Brand"), t("Closed"), t("Avg days"), t("Max days")]}
        rows={data.turnaround_by_brand.map((x) => [x.brand, x.closed, x.avg_days, x.max_days])}
      />
      <ReportTable
        title={t("Decisions")}
        head={[t("Decision"), t("Count"), t("Amount")]}
        rows={data.by_decision.map((x) => [
          t(CLAIM_DECISION_LABELS[x.decision] ?? x.decision),
          x.count,
          taka(x.amount),
        ])}
      />
    </div>
  );
}

function ReportTable({
  title,
  head,
  rows,
}: {
  title: string;
  head: string[];
  rows: (string | number)[][];
}) {
  if (!rows.length) return null;
  return (
    <div className="overflow-x-auto">
      <h3 className="mb-1 font-medium">{title}</h3>
      <table className="w-full text-left">
        <thead>
          <tr className="border-b text-xs text-muted-foreground">
            {head.map((h) => (
              <th key={h} className="py-1 pr-3 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-b last:border-0">
              {r.map((c, j) => (
                <td key={j} className="py-1 pr-3">
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Info({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="break-words font-medium">{value}</div>
    </div>
  );
}
