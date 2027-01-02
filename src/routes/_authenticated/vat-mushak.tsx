import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Download, FileText, Printer, RefreshCw, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
import { taka, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { dhakaDate } from "@/lib/date";
import { downloadXlsx } from "@/lib/xlsx";
import { PdfSheetsButton } from "@/components/ListTools";
import {
  canManageVat,
  canViewVat,
  createVatNote,
  deleteVatRate,
  fetchVatCentre,
  generateVatEntries,
  isVatReadOnly,
  mushakInvoices,
  postVatAccounting,
  setVatSettings,
  updateVatEntryParty,
  upsertVatRate,
  vatExcelSheets,
  vatLedgerRows,
  VAT_SOURCE_LABELS,
  VAT_TREATMENT_LABELS,
  type VatCentre,
  type VatEntry,
  type VatPriceMode,
  type VatTreatment,
} from "@/lib/vat-mushak";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

export const Route = createFileRoute("/_authenticated/vat-mushak")({
  head: () => ({ meta: [{ title: "VAT / Mushak — Dealer ERP" }] }),
  component: VatMushakPage,
});

const esc = (v: string | null | undefined) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

function printHtml(html: string, blockedMsg: string) {
  const w = window.open("", "_blank");
  if (!w) {
    toast.error(blockedMsg);
    return;
  }
  w.document.write(html);
  w.document.close();
  w.print();
}

const PRINT_CSS = `<style>body{font-family:sans-serif;padding:24px;color:#111}
table{border-collapse:collapse;width:100%;margin:12px 0;font-size:13px}
td,th{border:1px solid #999;padding:5px;text-align:left}.r{text-align:right}
.small{font-size:12px;color:#444}</style>`;

function mushak63Html(centre: VatCentre, mushakNo: string) {
  const inv = mushakInvoices(centre.entries).find((i) => i.mushakNo === mushakNo);
  if (!inv) return "";
  const s = centre.settings;
  const seller = s.registered_name || s.company_name || "";
  const sellerAddress = s.registered_address || s.company_address || "";
  return `<html><head><title>${esc(mushakNo)}</title>${PRINT_CSS}</head><body>
<h2>Tax Invoice (Mushak 6.3 style)</h2>
<p><b>Seller:</b> ${esc(seller)}<br/>${esc(sellerAddress)}<br/>
<b>BIN:</b> ${esc(s.bin)}</p>
<p><b>Buyer:</b> ${esc(inv.partyName)}<br/>${esc(inv.partyAddress)}<br/>
<b>Buyer BIN:</b> ${esc(inv.partyBin || "—")}</p>
<p><b>Mushak no:</b> ${esc(inv.mushakNo)} · <b>Date:</b> ${esc(inv.date)} ·
<b>Invoice no:</b> ${esc(inv.invoiceNo)} · <b>Branch:</b> ${esc(inv.branchName)}</p>
<table><tr><th>Sl</th><th>Description</th><th class="r">Qty</th>
<th class="r">Value excl. VAT</th><th class="r">VAT rate %</th>
<th class="r">VAT amount</th><th class="r">Total incl. VAT</th></tr>
${inv.lines
  .map(
    (l, i) =>
      `<tr><td>${i + 1}</td><td>${esc(l.description)}</td>` +
      `<td class="r">${l.qty}</td><td class="r">${taka(l.taxable_value)}</td>` +
      `<td class="r">${l.rate_pct}</td><td class="r">${taka(l.vat_amount)}</td>` +
      `<td class="r">${taka(l.total_value)}</td></tr>`,
  )
  .join("")}
<tr><td colspan="3"><b>Total</b></td><td class="r"><b>${taka(inv.taxable)}</b></td>
<td></td><td class="r"><b>${taka(inv.vat)}</b></td>
<td class="r"><b>${taka(inv.total)}</b></td></tr></table>
<p class="small">Helper document in Mushak 6.3 style. Confirm the format with
your VAT accountant / NBR rules before issuing to buyers.</p>
<p style="margin-top:48px">Authorised signature: ____________________</p>
</body></html>`;
}

function registerHtml(centre: VatCentre, direction: "input" | "output") {
  const title =
    direction === "input"
      ? "Purchase register (Mushak 6.1 style)"
      : "Sales register (Mushak 6.2 style)";
  const rows = centre.entries.filter((e) => e.direction === direction);
  return `<html><head><title>${esc(title)}</title>${PRINT_CSS}</head><body>
<h2>${esc(title)}</h2>
<p>${esc(centre.from)} to ${esc(centre.to)} · BIN: ${esc(centre.settings.bin)}</p>
<table><tr><th>Date</th><th>Mushak / invoice</th><th>Party</th><th>BIN</th>
<th>Description</th><th class="r">Taxable</th><th class="r">Rate %</th>
<th class="r">VAT</th><th class="r">Total</th></tr>
${rows
  .map(
    (e) =>
      `<tr><td>${esc(e.entry_date)}</td><td>${esc(e.mushak_no ?? e.invoice_no)}</td>` +
      `<td>${esc(e.party_name)}</td><td>${esc(e.party_bin)}</td>` +
      `<td>${esc(e.description)}</td><td class="r">${taka(e.taxable_value)}</td>` +
      `<td class="r">${e.rate_pct}</td><td class="r">${taka(e.vat_amount)}</td>` +
      `<td class="r">${taka(e.total_value)}</td></tr>`,
  )
  .join("")}
</table><p class="small">Helper register for your accountant — not an NBR filing.</p>
</body></html>`;
}

function VatMushakPage() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const roles = me?.roles ?? [];
  const canView = canViewVat(roles);
  const canManage = canManageVat(roles);
  const readOnly = isVatReadOnly(roles);
  const superAdmin = roles.includes("super_admin");

  const today = dhakaDate();
  const [from, setFrom] = useState(`${today.slice(0, 8)}01`);
  const [to, setTo] = useState(today);
  const [branchId, setBranchId] = useState("all");
  const branch = branchId === "all" ? null : branchId;

  const query = useQuery({
    queryKey: ["vat-centre", from, to, branch],
    queryFn: () => fetchVatCentre(from, to, branch),
    enabled: canView,
  });
  const centre = query.data;
  const enabled = centre?.settings.enabled === true;

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["vat-centre"] });
    qc.invalidateQueries({ queryKey: ["settings"] });
  };
  const fail = (e: Error) => toast.error(e.message);

  // Settings form (Super Admin). Seeded from the server once.
  const [bin, setBin] = useState("");
  const [regName, setRegName] = useState("");
  const [regAddress, setRegAddress] = useState("");
  const [priceMode, setPriceMode] = useState<VatPriceMode>("inclusive");
  const [confirmEnable, setConfirmEnable] = useState(false);
  const [seeded, setSeeded] = useState(false);
  useEffect(() => {
    if (centre && !seeded) {
      setBin(centre.settings.bin ?? "");
      setRegName(centre.settings.registered_name ?? "");
      setRegAddress(centre.settings.registered_address ?? "");
      setPriceMode(centre.settings.price_mode);
      setSeeded(true);
    }
  }, [centre, seeded]);

  const settingsMutation = useMutation({
    mutationFn: (nextEnabled: boolean) =>
      setVatSettings({
        enabled: nextEnabled,
        confirm: confirmEnable,
        bin,
        registered_name: regName,
        registered_address: regAddress,
        price_mode: priceMode,
      }),
    onSuccess: (r) => {
      toast.success(r.enabled ? t("VAT is now ON") : t("VAT settings saved (still OFF)"));
      setConfirmEnable(false);
      invalidate();
    },
    onError: fail,
  });

  const generateMutation = useMutation({
    mutationFn: () => generateVatEntries(from, to),
    onSuccess: (r) => {
      toast.success(
        `${t("VAT entries created")}: ${r.created} · ${t("already there")}: ${r.skipped}` +
          (r.unrated ? ` · ${t("no rate found")}: ${r.unrated}` : ""),
      );
      invalidate();
    },
    onError: fail,
  });

  const postMutation = useMutation({
    mutationFn: () => postVatAccounting(from, to),
    onSuccess: () => {
      toast.success(t("VAT posted to accounting for this period"));
      invalidate();
    },
    onError: fail,
  });

  // Rate form.
  const [rateCategory, setRateCategory] = useState("all");
  const [rateBrand, setRateBrand] = useState("");
  const [ratePct, setRatePct] = useState("15");
  const [rateTreatment, setRateTreatment] = useState<VatTreatment>("standard");
  const [rateFrom, setRateFrom] = useState(today);
  const rateMutation = useMutation({
    mutationFn: () =>
      upsertVatRate({
        category: rateCategory,
        brand: rateBrand,
        rate_pct: rateTreatment === "zero" || rateTreatment === "exempt" ? 0 : Number(ratePct),
        treatment: rateTreatment,
        effective_from: rateFrom,
        active: true,
      }),
    onSuccess: () => {
      toast.success(t("VAT rate saved"));
      invalidate();
    },
    onError: fail,
  });
  const deleteRateMutation = useMutation({
    mutationFn: (id: string) => deleteVatRate(id),
    onSuccess: () => {
      toast.success(t("VAT rate deleted"));
      invalidate();
    },
    onError: fail,
  });

  // Credit / debit note form.
  const [noteEntryId, setNoteEntryId] = useState("");
  const [noteType, setNoteType] = useState<"credit" | "debit">("credit");
  const [noteTaxable, setNoteTaxable] = useState("");
  const [noteReason, setNoteReason] = useState("");
  const noteMutation = useMutation({
    mutationFn: () =>
      createVatNote({
        original_entry_id: noteEntryId,
        note_type: noteType,
        note_date: today,
        taxable_value: Number(noteTaxable),
        reason: noteReason,
      }),
    onSuccess: (r) => {
      toast.success(`${t("VAT note created")}: ${r.note_no}`);
      setNoteTaxable("");
      setNoteReason("");
      invalidate();
    },
    onError: fail,
  });

  // Buyer BIN edit for one entry (Mushak 6.3 print).
  const [partyEntryId, setPartyEntryId] = useState("");
  const [partyBin, setPartyBin] = useState("");
  const partyMutation = useMutation({
    mutationFn: () => updateVatEntryParty({ id: partyEntryId, party_bin: partyBin }),
    onSuccess: () => {
      toast.success(t("Buyer BIN saved"));
      invalidate();
    },
    onError: fail,
  });

  const invoices = useMemo(() => (centre ? mushakInvoices(centre.entries) : []), [centre]);
  const ledger = useMemo(() => (centre ? vatLedgerRows(centre.entries) : []), [centre]);

  if (!canView)
    return (
      <div className="p-4">
        <PageHeader title={t("VAT / Mushak")} />
        <Card className="p-4 text-sm">
          {t(
            "VAT / Mushak is only for Super Admin, Dealer House Admin, Accountant and Dealer Manager (read-only)",
          )}
        </Card>
      </div>
    );

  const stat = (label: string, value: string, hint?: string) => (
    <Card className="p-3">
      <div className="text-xs text-muted-foreground">{t(label)}</div>
      <div className="text-lg font-semibold">{value}</div>
      {hint ? <div className="text-xs text-muted-foreground">{t(hint)}</div> : null}
    </Card>
  );

  const entryTable = (rows: VatEntry[], showMushakPrint: boolean) => (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b text-left text-xs text-muted-foreground">
            <th className="px-2 py-1.5">{t("Date")}</th>
            <th className="px-2 py-1.5">{t("Mushak / invoice")}</th>
            <th className="px-2 py-1.5">{t("Party")}</th>
            <th className="px-2 py-1.5">{t("Description")}</th>
            <th className="px-2 py-1.5 text-right">{t("Taxable value")}</th>
            <th className="px-2 py-1.5 text-right">{t("Rate %")}</th>
            <th className="px-2 py-1.5 text-right">{t("VAT")}</th>
            <th className="px-2 py-1.5 text-right">{t("Total")}</th>
            {showMushakPrint ? <th className="px-2 py-1.5" /> : null}
          </tr>
        </thead>
        <tbody>
          {rows.map((e) => (
            <tr key={e.id} className="border-b">
              <td className="px-2 py-1.5">{e.entry_date}</td>
              <td className="px-2 py-1.5">
                {e.mushak_no ?? e.invoice_no ?? "—"}
                <div className="text-xs text-muted-foreground">
                  {t(VAT_SOURCE_LABELS[e.source_kind ?? ""] ?? e.source_type)}
                </div>
              </td>
              <td className="px-2 py-1.5">
                {e.party_name ?? "—"}
                {e.party_bin ? (
                  <div className="text-xs text-muted-foreground">BIN {e.party_bin}</div>
                ) : null}
              </td>
              <td className="px-2 py-1.5">{e.description ?? "—"}</td>
              <td className="px-2 py-1.5 text-right">{taka(e.taxable_value)}</td>
              <td className="px-2 py-1.5 text-right">
                {e.rate_pct}
                {e.treatment !== "standard" ? (
                  <div className="text-xs text-muted-foreground">
                    {t(VAT_TREATMENT_LABELS[e.treatment] ?? e.treatment)}
                  </div>
                ) : null}
              </td>
              <td className="px-2 py-1.5 text-right">{taka(e.vat_amount)}</td>
              <td className="px-2 py-1.5 text-right">{taka(e.total_value)}</td>
              {showMushakPrint ? (
                <td className="px-2 py-1.5">
                  {e.mushak_no &&
                  e.source_type !== "credit_note" &&
                  e.source_type !== "debit_note" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        centre &&
                        printHtml(mushak63Html(centre, e.mushak_no!), t("Allow pop-ups to print"))
                      }
                    >
                      <Printer className="mr-1 h-4 w-4" /> 6.3
                    </Button>
                  ) : null}
                </td>
              ) : null}
            </tr>
          ))}
          {rows.length === 0 ? (
            <tr>
              <td colSpan={9} className="px-2 py-4 text-center text-muted-foreground">
                {t("Nothing here yet")}
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );

  const s = centre?.summary;

  return (
    <div className="p-4">
      <PageHeader title={t("VAT / Mushak")}>
        <Badge variant={enabled ? "default" : "secondary"}>
          {enabled ? t("VAT ON") : t("VAT OFF")}
        </Badge>
        {readOnly ? <Badge variant="outline">{t("Read-only")}</Badge> : null}
        <Button
          variant="outline"
          disabled={!centre}
          onClick={() =>
            centre && downloadXlsx(vatExcelSheets(centre), `vat-mushak-${from}-${to}.xlsx`)
          }
        >
          <Download className="mr-1 h-4 w-4" /> Excel
        </Button>
        <PdfSheetsButton
          title="VAT Mushak"
          disabled={!centre}
          sheets={() => (centre ? vatExcelSheets(centre) : [])}
        />
      </PageHeader>

      <Card className="mb-4 border-amber-300 bg-amber-50 p-3 text-sm dark:bg-amber-950/30">
        <div className="flex gap-2">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p>
              {t(
                "Helper only — not a legal filing. No NBR submission happens here; file the real return through your VAT accountant.",
              )}
            </p>
            {!enabled ? (
              <p className="mt-1">
                {t(
                  "VAT is OFF. While it is off, no invoice, sale, purchase or account changes in any way.",
                )}
              </p>
            ) : null}
          </div>
        </div>
      </Card>

      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label>{t("From")}</Label>
          <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label>{t("To")}</Label>
          <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label>{t("Branch")}</Label>
          <BranchPicker value={branchId} onChange={setBranchId} allowAll />
        </div>
        {canManage ? (
          <Button
            disabled={!enabled || generateMutation.isPending}
            onClick={() => generateMutation.mutate()}
          >
            <RefreshCw className="mr-1 h-4 w-4" />
            {t("Generate VAT entries for this period")}
          </Button>
        ) : null}
      </div>

      {query.isLoading ? <p className="text-sm">{t("Loading…")}</p> : null}
      {query.isError ? (
        <Card className="p-4 text-sm text-destructive">{(query.error as Error).message}</Card>
      ) : null}

      {centre && s ? (
        <Tabs defaultValue="summary">
          <TabsList className="flex flex-wrap">
            <TabsTrigger value="summary">{t("Return summary")}</TabsTrigger>
            <TabsTrigger value="sales">{t("Sales register 6.2")}</TabsTrigger>
            <TabsTrigger value="purchases">{t("Purchase register 6.1")}</TabsTrigger>
            <TabsTrigger value="ledger">{t("VAT ledger")}</TabsTrigger>
            <TabsTrigger value="settings">{t("Rates & settings")}</TabsTrigger>
          </TabsList>

          <TabsContent value="summary">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              {stat("Output VAT (sales)", taka(s.output_vat), "Taxable sales value below")}
              {stat("Input VAT (purchases)", taka(s.input_vat))}
              {stat("VAT payable", taka(s.payable), "Output minus input, if positive")}
              {stat("Refund / carried forward", taka(s.refund_carried))}
              {stat("Taxable sales value", taka(s.output_taxable))}
              {stat("Taxable purchase value", taka(s.input_taxable))}
              {stat("Exempt sales value", taka(s.exempt_value))}
              {stat("Zero-rated sales value", taka(s.zero_value))}
            </div>
            <Card className="mt-4 space-y-1 p-4 text-sm">
              <p>
                {t("Monthly VAT return summary (Mushak 9.1 style helper)")}: {from} — {to}
              </p>
              <p>
                {t("Credit note VAT adjustment")}: {taka(s.credit_note_vat)} ·{" "}
                {t("Debit note VAT adjustment")}: {taka(s.debit_note_vat)}
              </p>
              <p>
                {t("Net VAT (output - input)")}: <b>{taka(s.net_vat)}</b>
              </p>
              {centre.entries_truncated ? (
                <p className="text-muted-foreground">
                  {t("Showing first 3000 entries; totals cover the full period.")}
                </p>
              ) : null}
              {canManage ? (
                <div className="flex flex-wrap items-center gap-2 pt-2">
                  <Button
                    variant="outline"
                    disabled={!enabled || s.posted_to_accounting || postMutation.isPending}
                    onClick={() => postMutation.mutate()}
                  >
                    <FileText className="mr-1 h-4 w-4" />
                    {s.posted_to_accounting
                      ? t("Already posted to accounting")
                      : t("Post VAT to accounting (one journal)")}
                  </Button>
                  <span className="text-xs text-muted-foreground">
                    {t(
                      "Only while VAT is ON. Creates VAT payable / input credit accounts on first posting.",
                    )}
                  </span>
                </div>
              ) : null}
            </Card>
          </TabsContent>

          <TabsContent value="sales">
            <div className="mb-2 flex justify-end">
              <Button
                variant="outline"
                onClick={() =>
                  printHtml(registerHtml(centre, "output"), t("Allow pop-ups to print"))
                }
              >
                <Printer className="mr-1 h-4 w-4" /> {t("Print register")}
              </Button>
            </div>
            <Card className="p-2">
              {entryTable(
                centre.entries.filter((e) => e.direction === "output"),
                true,
              )}
            </Card>
            {canManage ? (
              <Card className="mt-4 space-y-3 p-4">
                <h3 className="font-semibold">{t("Buyer BIN for Mushak 6.3")}</h3>
                <div className="flex flex-wrap items-end gap-3">
                  <div className="min-w-64 space-y-1">
                    <Label>{t("Sale entry")}</Label>
                    <Select value={partyEntryId} onValueChange={setPartyEntryId}>
                      <SelectTrigger>
                        <SelectValue placeholder={t("Choose an entry")} />
                      </SelectTrigger>
                      <SelectContent>
                        {centre.entries
                          .filter((e) => e.direction === "output")
                          .slice(0, 200)
                          .map((e) => (
                            <SelectItem key={e.id} value={e.id}>
                              {e.mushak_no ?? e.invoice_no} · {e.party_name}
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label>{t("Buyer BIN")}</Label>
                    <Input value={partyBin} onChange={(e) => setPartyBin(e.target.value)} />
                  </div>
                  <Button
                    disabled={!partyEntryId || partyMutation.isPending}
                    onClick={() => partyMutation.mutate()}
                  >
                    {t("Save")}
                  </Button>
                </div>
              </Card>
            ) : null}
          </TabsContent>

          <TabsContent value="purchases">
            <div className="mb-2 flex justify-end">
              <Button
                variant="outline"
                onClick={() =>
                  printHtml(registerHtml(centre, "input"), t("Allow pop-ups to print"))
                }
              >
                <Printer className="mr-1 h-4 w-4" /> {t("Print register")}
              </Button>
            </div>
            <Card className="p-2">
              {entryTable(
                centre.entries.filter((e) => e.direction === "input"),
                false,
              )}
            </Card>
          </TabsContent>

          <TabsContent value="ledger">
            <Card className="p-2">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b text-left text-xs text-muted-foreground">
                      <th className="px-2 py-1.5">{t("Date")}</th>
                      <th className="px-2 py-1.5">{t("Reference")}</th>
                      <th className="px-2 py-1.5">{t("Party")}</th>
                      <th className="px-2 py-1.5 text-right">{t("Debit (input)")}</th>
                      <th className="px-2 py-1.5 text-right">{t("Credit (output)")}</th>
                      <th className="px-2 py-1.5 text-right">{t("Balance payable")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ledger.map(({ entry: e, debit, credit, balance }) => (
                      <tr key={e.id} className="border-b">
                        <td className="px-2 py-1.5">{e.entry_date}</td>
                        <td className="px-2 py-1.5">{e.mushak_no ?? e.invoice_no ?? "—"}</td>
                        <td className="px-2 py-1.5">{e.party_name ?? "—"}</td>
                        <td className="px-2 py-1.5 text-right">{debit ? taka(debit) : ""}</td>
                        <td className="px-2 py-1.5 text-right">{credit ? taka(credit) : ""}</td>
                        <td className="px-2 py-1.5 text-right">{taka(balance)}</td>
                      </tr>
                    ))}
                    {ledger.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="px-2 py-4 text-center text-muted-foreground">
                          {t("Nothing here yet")}
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
            </Card>

            {canManage ? (
              <Card className="mt-4 space-y-3 p-4">
                <h3 className="font-semibold">
                  {t("Credit / debit note (Mushak 6.7 / 6.8 style)")}
                </h3>
                <div className="flex flex-wrap items-end gap-3">
                  <div className="min-w-64 space-y-1">
                    <Label>{t("Original entry")}</Label>
                    <Select value={noteEntryId} onValueChange={setNoteEntryId}>
                      <SelectTrigger>
                        <SelectValue placeholder={t("Choose an entry")} />
                      </SelectTrigger>
                      <SelectContent>
                        {centre.entries
                          .filter(
                            (e) =>
                              e.source_type !== "credit_note" && e.source_type !== "debit_note",
                          )
                          .slice(0, 200)
                          .map((e) => (
                            <SelectItem key={e.id} value={e.id}>
                              {e.mushak_no ?? e.invoice_no} · {e.party_name} · {taka(e.vat_amount)}
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label>{t("Note type")}</Label>
                    <Select
                      value={noteType}
                      onValueChange={(v) => setNoteType(v as "credit" | "debit")}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="credit">{t("Credit note (reduce VAT)")}</SelectItem>
                        <SelectItem value="debit">{t("Debit note (increase VAT)")}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label>{t("Taxable value")}</Label>
                    <Input
                      type="number"
                      value={noteTaxable}
                      onChange={(e) => setNoteTaxable(e.target.value)}
                    />
                  </div>
                  <div className="min-w-48 space-y-1">
                    <Label>{t("Reason")}</Label>
                    <Input value={noteReason} onChange={(e) => setNoteReason(e.target.value)} />
                  </div>
                  <Button
                    disabled={!enabled || !noteEntryId || !noteTaxable || noteMutation.isPending}
                    onClick={() => noteMutation.mutate()}
                  >
                    {t("Create note")}
                  </Button>
                </div>
                {centre.notes.length ? (
                  <div className="text-sm">
                    {centre.notes.map((n) => (
                      <p key={n.id}>
                        {n.note_no} · {n.note_date} ·{" "}
                        {t(n.note_type === "credit" ? "Credit note" : "Debit note")} ·{" "}
                        {taka(n.vat_amount)} · {n.reason}
                      </p>
                    ))}
                  </div>
                ) : null}
              </Card>
            ) : null}
          </TabsContent>

          <TabsContent value="settings">
            <Card className="space-y-3 p-4">
              <h3 className="font-semibold">{t("VAT rates")}</h3>
              <p className="text-sm text-muted-foreground">
                {t(
                  "Rates can be prepared while VAT is OFF. Nothing is calculated until Super Admin enables VAT.",
                )}
              </p>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b text-left text-xs text-muted-foreground">
                      <th className="px-2 py-1.5">{t("Category")}</th>
                      <th className="px-2 py-1.5">{t("Brand")}</th>
                      <th className="px-2 py-1.5 text-right">{t("Rate %")}</th>
                      <th className="px-2 py-1.5">{t("Treatment")}</th>
                      <th className="px-2 py-1.5">{t("Effective from")}</th>
                      <th className="px-2 py-1.5">{t("Active")}</th>
                      {canManage ? <th className="px-2 py-1.5" /> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {centre.rates.map((r) => (
                      <tr key={r.id} className="border-b">
                        <td className="px-2 py-1.5">{r.category}</td>
                        <td className="px-2 py-1.5">{r.brand ?? t("All brands")}</td>
                        <td className="px-2 py-1.5 text-right">{r.rate_pct}</td>
                        <td className="px-2 py-1.5">
                          {t(VAT_TREATMENT_LABELS[r.treatment] ?? r.treatment)}
                        </td>
                        <td className="px-2 py-1.5">{r.effective_from}</td>
                        <td className="px-2 py-1.5">{r.active ? t("Yes") : t("No")}</td>
                        {canManage ? (
                          <td className="px-2 py-1.5">
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => deleteRateMutation.mutate(r.id)}
                            >
                              {t("Delete")}
                            </Button>
                          </td>
                        ) : null}
                      </tr>
                    ))}
                    {centre.rates.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="px-2 py-4 text-center text-muted-foreground">
                          {t("No VAT rate yet — owner must confirm the real rates")}
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
              {canManage ? (
                <div className="flex flex-wrap items-end gap-3">
                  <div className="space-y-1">
                    <Label>{t("Category")}</Label>
                    <Select value={rateCategory} onValueChange={setRateCategory}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">{t("All products")}</SelectItem>
                        <SelectItem value="phone">{t("Phone")}</SelectItem>
                        <SelectItem value="accessory">{t("Accessory")}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label>{t("Brand (blank = all)")}</Label>
                    <Input value={rateBrand} onChange={(e) => setRateBrand(e.target.value)} />
                  </div>
                  <div className="space-y-1">
                    <Label>{t("Treatment")}</Label>
                    <Select
                      value={rateTreatment}
                      onValueChange={(v) => setRateTreatment(v as VatTreatment)}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="standard">{t("Standard rate")}</SelectItem>
                        <SelectItem value="reduced">{t("Reduced rate")}</SelectItem>
                        <SelectItem value="zero">{t("Zero-rated")}</SelectItem>
                        <SelectItem value="exempt">{t("Exempt")}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label>{t("Rate %")}</Label>
                    <Input
                      type="number"
                      value={ratePct}
                      disabled={rateTreatment === "zero" || rateTreatment === "exempt"}
                      onChange={(e) => setRatePct(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label>{t("Effective from")}</Label>
                    <Input
                      type="date"
                      value={rateFrom}
                      onChange={(e) => setRateFrom(e.target.value)}
                    />
                  </div>
                  <Button disabled={rateMutation.isPending} onClick={() => rateMutation.mutate()}>
                    {t("Save rate")}
                  </Button>
                </div>
              ) : null}
            </Card>

            <Card className="mt-4 space-y-3 border-red-300 p-4">
              <h3 className="font-semibold">{t("VAT on / off (Super Admin only)")}</h3>
              <div className="rounded-md bg-red-50 p-3 text-sm dark:bg-red-950/30">
                <p className="font-semibold">
                  সতর্কতা: VAT চালু করার আগে নিশ্চিত হোন — আপনার VAT রেজিস্ট্রেশন (BIN) আছে এবং কোন
                  পণ্যে কত পারসেন্ট VAT প্রযোজ্য তা অ্যাকাউন্ট্যান্টের কাছ থেকে নিশ্চিত করেছেন। ভুল
                  BIN বা ভুল রেট দিয়ে চালু করলে হিসাব ভুল হবে। চালু না করা পর্যন্ত কোনো ইনভয়েস বা
                  হিসাবে কোনো পরিবর্তন হবে না।
                </p>
                <p className="mt-2">
                  {t(
                    "Warning: before enabling VAT, confirm your VAT registration (BIN) and the exact rate for each product with your accountant. Until enabled, no invoice or account changes.",
                  )}
                </p>
              </div>
              {superAdmin ? (
                <>
                  <div className="flex flex-wrap items-end gap-3">
                    <div className="space-y-1">
                      <Label>{t("BIN (9-13 digits)")}</Label>
                      <Input value={bin} onChange={(e) => setBin(e.target.value)} />
                    </div>
                    <div className="space-y-1">
                      <Label>{t("Registered name")}</Label>
                      <Input value={regName} onChange={(e) => setRegName(e.target.value)} />
                    </div>
                    <div className="min-w-64 space-y-1">
                      <Label>{t("Registered address")}</Label>
                      <Input value={regAddress} onChange={(e) => setRegAddress(e.target.value)} />
                    </div>
                    <div className="space-y-1">
                      <Label>{t("Prices include VAT?")}</Label>
                      <Select
                        value={priceMode}
                        onValueChange={(v) => setPriceMode(v as VatPriceMode)}
                      >
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="inclusive">{t("Yes — price includes VAT")}</SelectItem>
                          <SelectItem value="exclusive">
                            {t("No — VAT added on top (ledger only)")}
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <label className="flex items-center gap-2 text-sm">
                    <Switch checked={confirmEnable} onCheckedChange={setConfirmEnable} />
                    {t("I confirm BIN and rates are correct")}
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      disabled={settingsMutation.isPending}
                      onClick={() => settingsMutation.mutate(false)}
                    >
                      {t("Save settings, keep VAT OFF")}
                    </Button>
                    {!enabled ? (
                      <Button
                        disabled={!confirmEnable || settingsMutation.isPending}
                        onClick={() => settingsMutation.mutate(true)}
                      >
                        {t("Enable VAT")}
                      </Button>
                    ) : (
                      <Button
                        variant="destructive"
                        disabled={settingsMutation.isPending}
                        onClick={() => settingsMutation.mutate(false)}
                      >
                        {t("Turn VAT OFF")}
                      </Button>
                    )}
                  </div>
                </>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {t("Only Super Admin can enable VAT or change BIN settings.")}
                  {centre.settings.bin ? ` BIN: ${centre.settings.bin}` : ""}
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                {invoices.length} {t("Mushak 6.3 style invoices in this period")}
              </p>
            </Card>
          </TabsContent>
        </Tabs>
      ) : null}
    </div>
  );
}
