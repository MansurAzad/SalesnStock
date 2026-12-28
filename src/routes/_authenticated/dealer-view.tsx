import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Download, Eye, Printer } from "lucide-react";
import { toast } from "sonner";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
import { taka, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { dhakaDate } from "@/lib/date";
import { downloadXlsx } from "@/lib/xlsx";
import {
  accountingXlsxSheets,
  buildReports,
  fetchAccountingData,
  generalLedger,
} from "@/lib/full-accounting";
import {
  ageingRows,
  canOpenDealerView,
  dealerPolicyExcelRows,
  fetchDealerPolicyView,
  fetchDealerViewEnabled,
  isDealerViewSuperAdmin,
  setDealerViewEnabled,
} from "@/lib/dealer-view";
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

export const Route = createFileRoute("/_authenticated/dealer-view")({
  head: () => ({ meta: [{ title: "Dealer Manager view — Dealer ERP" }] }),
  component: DealerViewPage,
});

const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function DealerViewPage() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const roles = me?.roles ?? [];
  const canOpen = canOpenDealerView(roles);
  const superAdmin = isDealerViewSuperAdmin(roles);

  const today = dhakaDate();
  const [from, setFrom] = useState(`${today.slice(0, 8)}01`);
  const [to, setTo] = useState(today);
  const [branchId, setBranchId] = useState("all");
  const branch = branchId === "all" ? "" : branchId;
  const filters = useMemo(() => ({ from, to, branchId: branch }), [from, to, branch]);
  const [ledgerAccount, setLedgerAccount] = useState("");

  const enabledQuery = useQuery({
    queryKey: ["dealer-view-enabled"],
    queryFn: fetchDealerViewEnabled,
    enabled: canOpen,
  });
  const enabled = enabledQuery.data !== false;
  const dataEnabled = canOpen && (superAdmin || enabled);

  const accountingQuery = useQuery({
    queryKey: ["dealer-view-accounting", filters],
    queryFn: () => fetchAccountingData(filters),
    enabled: dataEnabled,
  });
  const policyQuery = useQuery({
    queryKey: ["dealer-view-policy", branch, from, to],
    queryFn: () => fetchDealerPolicyView(branch || null, from, to),
    enabled: dataEnabled,
  });
  const reports = useMemo(
    () => (accountingQuery.data ? buildReports(accountingQuery.data, filters) : null),
    [accountingQuery.data, filters],
  );
  const ledger = useMemo(
    () =>
      accountingQuery.data && ledgerAccount
        ? generalLedger(accountingQuery.data, ledgerAccount, filters)
        : [],
    [accountingQuery.data, ledgerAccount, filters],
  );

  const toggleMutation = useMutation({
    mutationFn: (next: boolean) => setDealerViewEnabled(next),
    onSuccess: (next) => {
      toast.success(
        next
          ? t("Dealer Manager can now see the read-only view")
          : t("Dealer Manager read-only view is now off"),
      );
      qc.invalidateQueries({ queryKey: ["dealer-view-enabled"] });
      qc.invalidateQueries({ queryKey: ["dealer-view-accounting"] });
      qc.invalidateQueries({ queryKey: ["dealer-view-policy"] });
      qc.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  if (!canOpen)
    return (
      <div className="p-4">
        <PageHeader title={t("Dealer Manager view")} />
        <Card className="p-4 text-sm">
          {t("This read-only view is only for the Dealer Manager")}
        </Card>
      </div>
    );

  const money = (n: number) => taka(n);
  const stat = (label: string, value: string, hint?: string) => (
    <Card className="p-3">
      <div className="text-xs text-muted-foreground">{t(label)}</div>
      <div className="text-lg font-semibold">{value}</div>
      {hint ? <div className="text-xs text-muted-foreground">{t(hint)}</div> : null}
    </Card>
  );
  const table = (heads: string[], rows: (string | number)[][], numericFrom = 1) => (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b text-left text-xs text-muted-foreground">
            {heads.map((h, i) => (
              <th key={h} className={`px-2 py-1.5 ${i >= numericFrom ? "text-right" : ""}`}>
                {t(h)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, ri) => (
            <tr key={ri} className="border-b last:border-0">
              {r.map((c, ci) => (
                <td key={ci} className={`px-2 py-1.5 ${ci >= numericFrom ? "text-right" : ""}`}>
                  {c}
                </td>
              ))}
            </tr>
          ))}
          {rows.length === 0 ? (
            <tr>
              <td className="px-2 py-3 text-muted-foreground" colSpan={heads.length}>
                {t("Nothing here yet")}
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );

  const printSummary = () => {
    if (!reports || !policyQuery.data) return;
    const pl = reports.profitLoss;
    const bs = reports.balanceSheet;
    const s = policyQuery.data.summary;
    const win = window.open("", "_blank", "width=850,height=1000");
    if (!win) return;
    win.document.write(
      `<!doctype html><html><head><meta charset="utf-8"><title>${esc(t("Dealer Manager view"))}</title>` +
        `<style>@page{size:A4;margin:14mm}body{font-family:system-ui,sans-serif;color:#111}` +
        `h1{font-size:19px}table{width:100%;border-collapse:collapse;font-size:12.5px}` +
        `td{border:1px solid #ccc;padding:5px 7px}td.n{text-align:right}</style></head><body>` +
        `<h1>${esc(t("Dealer Manager view"))} (${esc(from)} – ${esc(to)})</h1>` +
        `<p>${esc(t("Read-only — nothing can be changed from this page"))}</p><table>` +
        [
          [t("Sales income"), money(pl.revenue)],
          [t("Net profit"), money(pl.netProfit)],
          [t("Total assets"), money(bs.totalAssets)],
          [t("Total liabilities"), money(bs.totalLiabilities)],
          [t("Brand will pay (receivable)"), money(s.brand_receivable)],
          [t("SR will get (payable)"), money(s.sr_payable)],
          [t("Retailer will get (payable)"), money(s.retailer_payable)],
        ]
          .map(([a, b]) => `<tr><td>${esc(a!)}</td><td class="n">${esc(b!)}</td></tr>`)
          .join("") +
        `</table></body></html>`,
    );
    win.document.close();
    win.focus();
    window.setTimeout(() => win.print(), 250);
  };

  const policy = policyQuery.data;
  const err = accountingQuery.error ?? policyQuery.error;

  return (
    <div className="space-y-4 p-4">
      <PageHeader title={t("Dealer Manager view")}>
        <Badge variant="secondary" className="gap-1">
          <Eye className="h-3.5 w-3.5" /> {t("Read-only")}
        </Badge>
        <Button
          variant="outline"
          size="sm"
          disabled={!reports || !policy}
          onClick={() => {
            if (!reports || !accountingQuery.data || !policy) return;
            downloadXlsx(
              [
                ...accountingXlsxSheets(reports, accountingQuery.data, filters),
                ...dealerPolicyExcelRows(policy),
              ],
              `dealer-manager-view-${from}-${to}.xlsx`,
            );
          }}
        >
          <Download className="mr-1 h-4 w-4" /> {t("Excel")}
        </Button>
        <Button variant="outline" size="sm" disabled={!reports || !policy} onClick={printSummary}>
          <Printer className="mr-1 h-4 w-4" /> {t("Print")}
        </Button>
      </PageHeader>

      <Card className="p-3 text-sm">
        {t(
          "Read-only — nothing can be changed from this page. Accounting and policy money can only be seen here; entries, settlement and approval stay with Super Admin / Dealer House Admin.",
        )}
      </Card>

      {superAdmin ? (
        <Card className="flex flex-wrap items-center justify-between gap-3 p-3">
          <div>
            <div className="text-sm font-medium">
              {t("Dealer Manager can see this read-only view")}
            </div>
            <div className="text-xs text-muted-foreground">
              {t(
                "Super Admin setting. Turning it off closes accounting and policy reading for the Dealer Manager at once.",
              )}
            </div>
          </div>
          <Switch
            checked={enabled}
            disabled={toggleMutation.isPending || enabledQuery.isLoading}
            onCheckedChange={(next) => toggleMutation.mutate(next)}
            aria-label={t("Dealer Manager can see this read-only view")}
          />
        </Card>
      ) : null}

      {!superAdmin && !enabled ? (
        <Card className="p-4 text-sm">
          {t("Super Admin has turned this view off. Please ask Super Admin to turn it on.")}
        </Card>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-3">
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
          </div>

          {err ? (
            <Card className="p-4 text-sm text-destructive">{(err as Error).message}</Card>
          ) : null}
          {accountingQuery.isLoading || policyQuery.isLoading ? (
            <Card className="p-4 text-sm">{t("Loading…")}</Card>
          ) : null}

          {reports && policy ? (
            <Tabs defaultValue="accounting">
              <TabsList>
                <TabsTrigger value="accounting">{t("Accounting")}</TabsTrigger>
                <TabsTrigger value="policy">{t("Policy & Incentive")}</TabsTrigger>
              </TabsList>

              <TabsContent value="accounting" className="space-y-4">
                <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                  {stat("Sales income", money(reports.profitLoss.revenue))}
                  {stat("Net profit", money(reports.profitLoss.netProfit))}
                  {stat("Total assets", money(reports.balanceSheet.totalAssets))}
                  {stat("Total liabilities", money(reports.balanceSheet.totalLiabilities))}
                </div>
                <Card className="p-3">
                  <h2 className="mb-2 font-semibold">{t("Profit and loss")}</h2>
                  {table(
                    ["Item", "Amount"],
                    [
                      [t("Sales income"), money(reports.profitLoss.revenue)],
                      [t("Cost of goods sold"), money(reports.profitLoss.cogs)],
                      [t("Gross profit"), money(reports.profitLoss.grossProfit)],
                      [t("Other income"), money(reports.profitLoss.otherIncome)],
                      [t("Total expenses"), money(reports.profitLoss.totalExpenses)],
                      [t("Net profit"), money(reports.profitLoss.netProfit)],
                    ],
                  )}
                </Card>
                <Card className="p-3">
                  <h2 className="mb-2 font-semibold">{t("Balance sheet")}</h2>
                  {table(
                    ["Item", "Amount"],
                    [
                      ...reports.balanceSheet.assets.map(
                        (a) => [t(a.label), money(a.amount)] as (string | number)[],
                      ),
                      [t("Total assets"), money(reports.balanceSheet.totalAssets)],
                      ...reports.balanceSheet.liabilities.map(
                        (a) => [t(a.label), money(a.amount)] as (string | number)[],
                      ),
                      [t("Total liabilities"), money(reports.balanceSheet.totalLiabilities)],
                      [t("Total equity"), money(reports.balanceSheet.totalEquity)],
                    ],
                  )}
                </Card>
                <Card className="p-3">
                  <h2 className="mb-2 font-semibold">{t("Trial balance")}</h2>
                  {table(
                    ["Code", "Account", "Debit", "Credit"],
                    [
                      ...reports.trialBalance.rows.map(
                        (r) =>
                          [
                            r.code,
                            t(r.name),
                            r.debit ? money(r.debit) : "—",
                            r.credit ? money(r.credit) : "—",
                          ] as (string | number)[],
                      ),
                      [
                        "",
                        t("Total"),
                        money(reports.trialBalance.totalDebit),
                        money(reports.trialBalance.totalCredit),
                      ],
                    ],
                    2,
                  )}
                </Card>
                <Card className="p-3">
                  <h2 className="mb-2 font-semibold">{t("Cash flow")}</h2>
                  {table(
                    ["Item", "Amount"],
                    [
                      [t("Operating"), money(reports.cashFlow.operatingNet)],
                      [t("Investing"), money(reports.cashFlow.investingNet)],
                      [t("Financing"), money(reports.cashFlow.financingNet)],
                      [t("Net change"), money(reports.cashFlow.netChange)],
                    ],
                  )}
                </Card>
                <Card className="space-y-3 p-3">
                  <h2 className="font-semibold">{t("Ledger")}</h2>
                  <Select value={ledgerAccount} onValueChange={setLedgerAccount}>
                    <SelectTrigger className="max-w-md">
                      <SelectValue placeholder={t("Choose an account")} />
                    </SelectTrigger>
                    <SelectContent>
                      {(accountingQuery.data?.chart ?? []).map((c) => (
                        <SelectItem key={c.id} value={c.id}>
                          {c.code} — {t(c.name)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {ledgerAccount
                    ? table(
                        ["Date", "Voucher", "Debit", "Credit", "Balance"],
                        ledger.map((l) => [
                          l.date,
                          l.voucher,
                          l.debit ? money(l.debit) : "—",
                          l.credit ? money(l.credit) : "—",
                          money(l.balance),
                        ]),
                        2,
                      )
                    : null}
                </Card>
              </TabsContent>

              <TabsContent value="policy" className="space-y-4">
                <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                  {stat("Brand will pay (receivable)", money(policy.summary.brand_receivable))}
                  {stat("SR will get (payable)", money(policy.summary.sr_payable))}
                  {stat("Retailer will get (payable)", money(policy.summary.retailer_payable))}
                  {stat("Open accruals", String(policy.summary.pending_count))}
                  {stat(
                    "Cashback given, brand not yet paid",
                    money(policy.summary.cashback_outstanding),
                  )}
                  {stat(
                    "Received from brands this month",
                    money(policy.summary.received_this_month),
                  )}
                  {stat("Written off", money(policy.summary.written_off_total))}
                  {stat("Rejected", money(policy.summary.rejected_total))}
                </div>
                {policy.profit ? (
                  <Card className="p-3">
                    <h2 className="mb-2 font-semibold">{t("Profit with policy")}</h2>
                    {table(
                      ["Item", "Amount"],
                      [
                        [t("Sales income"), money(policy.profit.revenue)],
                        [t("Cost of goods sold"), money(policy.profit.cogs)],
                        [
                          t("Retailer margin (inside profit)"),
                          money(policy.profit.retailer_margin),
                        ],
                        [t("Policy income"), money(policy.profit.policy_income)],
                        [t("Dealer-funded policy cost"), money(policy.profit.dealer_funded_cost)],
                        [t("Cashback given"), money(policy.profit.cashback_given)],
                        [t("Received from brands"), money(policy.profit.brand_received)],
                      ],
                    )}
                  </Card>
                ) : null}
                <Card className="p-3">
                  <h2 className="mb-2 font-semibold">{t("Brand receivable ageing")}</h2>
                  {table(
                    ["Age", "Amount"],
                    ageingRows(policy.summary).map((r) => [t(r.label), money(r.amount)]),
                  )}
                </Card>
                <Card className="p-3">
                  <h2 className="mb-2 font-semibold">{t("Receivable by brand")}</h2>
                  {table(
                    ["Brand", "Receivable", "Accruals"],
                    policy.summary.by_brand.map((b) => [b.brand, money(b.receivable), b.accruals]),
                  )}
                </Card>
                <Card className="p-3">
                  <h2 className="mb-2 font-semibold">{t("Policies")}</h2>
                  {table(
                    ["Policy", "Brand", "Fixed", "Percent", "Active"],
                    policy.policies.map((p) => [
                      p.name,
                      p.brand,
                      p.fixed_amount ? money(p.fixed_amount) : "—",
                      p.percent ? `${p.percent}%` : "—",
                      p.active ? t("Yes") : t("No"),
                    ]),
                    2,
                  )}
                </Card>
                <Card className="p-3">
                  <h2 className="mb-2 font-semibold">{t("Accruals")}</h2>
                  {table(
                    ["Date", "Policy", "Brand", "Amount", "Outstanding", "Status"],
                    policy.accruals
                      .slice(0, 200)
                      .map((a) => [
                        a.sale_date,
                        a.policy_name,
                        a.brand,
                        money(a.amount),
                        money(a.outstanding),
                        t(a.status),
                      ]),
                    3,
                  )}
                </Card>
                <Card className="p-3">
                  <h2 className="mb-2 font-semibold">{t("Claims")}</h2>
                  {table(
                    ["Claim", "Brand", "Total", "Received", "Outstanding", "Status"],
                    policy.claims
                      .slice(0, 200)
                      .map((c) => [
                        c.claim_no,
                        c.brand,
                        money(c.total_amount),
                        money(c.received_amount),
                        money(c.outstanding),
                        t(c.status),
                      ]),
                    2,
                  )}
                </Card>
              </TabsContent>
            </Tabs>
          ) : null}
        </>
      )}
    </div>
  );
}
