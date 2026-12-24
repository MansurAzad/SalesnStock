import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useMemo, useState } from "react";
import { Download, Pencil, Plus, Printer, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
import { taka, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { dhakaDate } from "@/lib/date";
import { downloadXlsx } from "@/lib/xlsx";
import {
  accumulatedDepreciation,
  accountingXlsxSheets,
  AS_OF_WARNING_TEXT,
  balanceSheetAsOfXlsxSheets,
  buildBalanceSheetAsOf,
  compareBalanceSheets,
  fetchBalanceSheetAsOf,
  acctNum,
  assetBookValue,
  buildReports,
  canManageBooks,
  canManageCapital,
  canViewAccounting,
  deleteAccountingEntry,
  fetchAccountingData,
  fetchBankBookBalance,
  generalLedger,
  isAccountingSuperAdmin,
  loanBalance,
  monthlyDepreciation,
  saveBankAccount,
  saveBankReconciliation,
  saveCapitalEntry,
  saveChartAccount,
  saveFixedAsset,
  saveJournalEntry,
  saveLoan,
  saveLoanPayment,
  validateJournalLines,
  type AccountingData,
} from "@/lib/full-accounting";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";

export const Route = createFileRoute("/_authenticated/accounting")({
  head: () => ({ meta: [{ title: "Accounting — Dealer ERP" }] }),
  component: AccountingPage,
});

const METHODS = ["cash", "bank", "bkash", "nagad", "rocket", "card", "cheque", "online"];
const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function openPrint(title: string, body: string) {
  const win = window.open("", "_blank", "width=850,height=1000");
  if (!win) return false;
  win.document.write(
    `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>` +
      `<style>@page{size:A4;margin:14mm}body{font-family:system-ui,sans-serif;color:#111}` +
      `h1{font-size:19px;margin:0 0 4px}h2{font-size:15px;margin:18px 0 6px}` +
      `table{width:100%;border-collapse:collapse;font-size:12.5px}` +
      `th,td{border:1px solid #ccc;padding:5px 7px;text-align:left}` +
      `td.n,th.n{text-align:right}.total{font-weight:700}.muted{color:#555;font-size:12px}</style>` +
      `</head><body>${body}</body></html>`,
  );
  win.document.close();
  win.focus();
  window.setTimeout(() => win.print(), 250);
  return true;
}

type FormKind =
  "chart" | "capital" | "asset" | "loan" | "loanPayment" | "bank" | "reconciliation" | "journal";

function AccountingPage() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const roles = me?.roles ?? [];
  const viewer = canViewAccounting(roles);
  const manageCapital = canManageCapital(roles);
  const manageBooks = canManageBooks(roles);
  const superAdmin = isAccountingSuperAdmin(roles);

  const today = dhakaDate();
  const [from, setFrom] = useState(`${today.slice(0, 8)}01`);
  const [to, setTo] = useState(today);
  const [branchId, setBranchId] = useState("");
  const filters = useMemo(
    () => ({ from, to, branchId: branchId === "all" ? "" : branchId }),
    [from, to, branchId],
  );

  const query = useQuery({
    queryKey: ["accounting", filters],
    queryFn: () => fetchAccountingData(filters),
    enabled: viewer,
  });
  const data: AccountingData | undefined = query.data;
  const reports = useMemo(() => (data ? buildReports(data, filters) : null), [data, filters]);

  // 0107: historical (as-of date) balance sheet, additive tab.
  const [tab, setTab] = useState("reports");
  const [asOfDate, setAsOfDate] = useState(today);
  const [compareDate, setCompareDate] = useState("");
  const asOfBranch = branchId === "all" ? "" : branchId;
  const asOfQuery = useQuery({
    queryKey: ["accounting-bs-asof", asOfDate, asOfBranch],
    queryFn: () => fetchBalanceSheetAsOf(asOfDate, asOfBranch),
    enabled: viewer && tab === "bs-asof" && !!asOfDate,
  });
  const compareQuery = useQuery({
    queryKey: ["accounting-bs-asof", compareDate, asOfBranch],
    queryFn: () => fetchBalanceSheetAsOf(compareDate, asOfBranch),
    enabled: viewer && tab === "bs-asof" && !!compareDate,
  });
  const bsAsOf = useMemo(
    () =>
      data && asOfQuery.data
        ? buildBalanceSheetAsOf(data, asOfDate, asOfBranch, asOfQuery.data)
        : null,
    [data, asOfQuery.data, asOfDate, asOfBranch],
  );
  const bsCompare = useMemo(
    () =>
      data && compareDate && compareQuery.data
        ? buildBalanceSheetAsOf(data, compareDate, asOfBranch, compareQuery.data)
        : null,
    [data, compareQuery.data, compareDate, asOfBranch],
  );

  const [formKind, setFormKind] = useState<FormKind | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [journalLines, setJournalLines] = useState<
    { account_id: string; debit: string; credit: string }[]
  >([
    { account_id: "", debit: "", credit: "" },
    { account_id: "", debit: "", credit: "" },
  ]);
  const [ledgerAccount, setLedgerAccount] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<{
    entity: string;
    id: string;
    label: string;
  } | null>(null);
  const [deleteReason, setDeleteReason] = useState("");

  const invalidate = () => qc.invalidateQueries({ queryKey: ["accounting"] });

  const saveMutation = useMutation({
    mutationFn: async () => {
      const p: Record<string, unknown> = { ...form };
      for (const k of [
        "amount",
        "cost",
        "salvage_value",
        "disposal_amount",
        "principal",
        "annual_rate_pct",
        "principal_part",
        "interest_part",
        "opening_balance",
        "opening_debit",
        "opening_credit",
        "statement_balance",
      ])
        if (p[k] !== undefined && p[k] !== "") p[k] = Number(p[k]);
      for (const k of ["life_months", "term_months"])
        if (p[k] !== undefined && p[k] !== "") p[k] = Number(p[k]);
      if (form["id"]) p["_reason"] = form["_reason"] || "Correction";
      switch (formKind) {
        case "chart":
          return saveChartAccount(p);
        case "capital":
          return saveCapitalEntry(p);
        case "asset":
          return saveFixedAsset(p);
        case "loan":
          return saveLoan(p);
        case "loanPayment":
          return saveLoanPayment(p);
        case "bank":
          return saveBankAccount(p);
        case "reconciliation":
          return saveBankReconciliation(p);
        case "journal": {
          const lines = journalLines.map((l) => ({
            account_id: l.account_id,
            debit: Number(l.debit) || 0,
            credit: Number(l.credit) || 0,
          }));
          const errors = validateJournalLines(lines);
          if (errors.length) throw new Error(errors.join("; "));
          return saveJournalEntry({ ...p, lines });
        }
        default:
          throw new Error("Nothing to save");
      }
    },
    onSuccess: () => {
      toast.success(t("Saved"));
      setFormKind(null);
      setForm({});
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const deleteMutation = useMutation({
    mutationFn: () => deleteAccountingEntry(deleteTarget!.entity, deleteTarget!.id, deleteReason),
    onSuccess: () => {
      toast.success(t("Deleted"));
      setDeleteTarget(null);
      setDeleteReason("");
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  if (!viewer)
    return (
      <div className="p-4">
        <PageHeader title={t("Accounting")} />
        <Card className="p-4 text-sm">
          {t("Accounting is limited to owner, super admin, accountant and auditor")}
        </Card>
      </div>
    );

  const openForm = (kind: FormKind, preset: Record<string, string> = {}) => {
    setForm({
      entry_date: today,
      purchase_date: today,
      start_date: today,
      pay_date: today,
      statement_date: today,
      method: "cash",
      ...preset,
    });
    setJournalLines([
      { account_id: "", debit: "", credit: "" },
      { account_id: "", debit: "", credit: "" },
    ]);
    setFormKind(kind);
  };
  const editForm = (kind: FormKind, row: Record<string, unknown>) => {
    const preset: Record<string, string> = {};
    for (const [k, v] of Object.entries(row))
      preset[k] = v === null || v === undefined ? "" : String(v);
    openForm(kind, preset);
  };
  const field = (label: string, key: string, type = "text") => (
    <div className="space-y-1">
      <Label>{t(label)}</Label>
      <Input
        type={type}
        value={form[key] ?? ""}
        onChange={(e) => setForm({ ...form, [key]: e.target.value })}
      />
    </div>
  );
  const selectField = (label: string, key: string, options: string[]) => (
    <div className="space-y-1">
      <Label>{t(label)}</Label>
      <Select
        value={form[key] ?? options[0] ?? ""}
        onValueChange={(v) => setForm({ ...form, [key]: v })}
      >
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o} value={o}>
              {t(o)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
  const rowActions = (
    kind: FormKind,
    entity: string,
    row: Record<string, unknown>,
    label: string,
    canManage: boolean,
  ) =>
    canManage || superAdmin ? (
      <span className="flex gap-1">
        {superAdmin && (
          <Button size="sm" variant="ghost" onClick={() => editForm(kind, row)}>
            <Pencil className="h-4 w-4" />
          </Button>
        )}
        {superAdmin && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setDeleteTarget({ entity, id: String(row["id"]), label })}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        )}
      </span>
    ) : null;

  const money = (n: number) => taka(n);
  const reportTable = (
    title: string,
    lines: { label: string; amount: number }[],
    totalLabel: string,
    total: number,
  ) => (
    <Card className="p-4">
      <h3 className="mb-2 font-semibold">{t(title)}</h3>
      <div className="space-y-1 text-sm">
        {lines.map((l, i) => (
          <div key={i} className="flex justify-between gap-3">
            <span>{t(l.label)}</span>
            <span className="tabular-nums">{money(l.amount)}</span>
          </div>
        ))}
        <div className="flex justify-between gap-3 border-t pt-2 font-bold">
          <span>{t(totalLabel)}</span>
          <span className="tabular-nums">{money(total)}</span>
        </div>
      </div>
    </Card>
  );

  const printReports = () => {
    if (!reports || !data) return;
    const sheets = accountingXlsxSheets(reports, data, filters);
    const body =
      `<h1>${esc(t("Accounting"))}</h1>` +
      `<p class="muted">${filters.from} — ${filters.to}</p>` +
      sheets
        .map((s) => {
          const rows = s.rows
            .slice(1)
            .map(
              (r, i) =>
                `<tr${i === 0 ? ' class="total"' : ""}>` +
                r
                  .map(
                    (c) =>
                      `<td class="${typeof c === "number" ? "n" : ""}">${
                        typeof c === "number" ? esc(money(c)) : esc(String(c ?? ""))
                      }</td>`,
                  )
                  .join("") +
                `</tr>`,
            )
            .join("");
          return `<h2>${esc(s.name)}</h2><table>${rows}</table>`;
        })
        .join("");
    if (!openPrint(t("Accounting reports"), body)) toast.error(t("Allow pop-ups to print"));
  };

  const ledger = data && ledgerAccount ? generalLedger(data, ledgerAccount, filters) : [];

  return (
    <div className="p-4">
      <PageHeader title={t("Accounting")}>
        <Button
          variant="outline"
          disabled={!reports}
          onClick={() =>
            reports &&
            data &&
            downloadXlsx(
              accountingXlsxSheets(reports, data, filters),
              `accounting-${from}-to-${to}.xlsx`,
            )
          }
        >
          <Download className="mr-1 h-4 w-4" /> {t("Excel download")}
        </Button>
        <Button variant="outline" disabled={!reports} onClick={printReports}>
          <Printer className="mr-1 h-4 w-4" /> {t("Print / PDF")}
        </Button>
      </PageHeader>

      <Card className="mb-4 flex flex-wrap items-end gap-3 p-3">
        <div className="space-y-1">
          <Label>{t("From")}</Label>
          <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label>{t("To")}</Label>
          <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
        <div className="min-w-44 space-y-1">
          <Label>{t("Branch")}</Label>
          <BranchPicker value={branchId || "all"} onChange={setBranchId} allowAll />
        </div>
        <p className="w-full text-xs text-muted-foreground">
          {t(
            "Stock, receivable and payable balances are current sub-ledger balances. For a past date the balance sheet is a current snapshot, not a historical one — profit & loss and cash flow follow the chosen period.",
          )}
        </p>
      </Card>

      {query.isLoading && <p className="text-sm">{t("Loading…")}</p>}
      {query.isError && (
        <Card className="p-4 text-sm text-destructive">{(query.error as Error).message}</Card>
      )}

      {data && reports && (
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList className="flex h-auto flex-wrap justify-start">
            <TabsTrigger value="reports">{t("Reports")}</TabsTrigger>
            <TabsTrigger value="bs-asof">{t("Balance sheet (as of date)")}</TabsTrigger>
            <TabsTrigger value="chart">{t("Chart of accounts")}</TabsTrigger>
            <TabsTrigger value="capital">{t("Owner capital")}</TabsTrigger>
            <TabsTrigger value="assets">{t("Fixed assets")}</TabsTrigger>
            <TabsTrigger value="loans">{t("Loans")}</TabsTrigger>
            <TabsTrigger value="bank">{t("Bank")}</TabsTrigger>
            <TabsTrigger value="journal">{t("Journal")}</TabsTrigger>
            <TabsTrigger value="ledger">{t("General ledger")}</TabsTrigger>
          </TabsList>

          <TabsContent value="reports" className="space-y-4 pt-3">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {[
                ["Total assets", reports.balanceSheet.totalAssets],
                ["Total liabilities", reports.balanceSheet.totalLiabilities],
                ["Total equity", reports.balanceSheet.totalEquity],
                ["Net profit", reports.profitLoss.netProfit],
              ].map(([label, amount]) => (
                <Card key={label as string} className="p-4">
                  <p className="text-xs text-muted-foreground">{t(label as string)}</p>
                  <p className="text-lg font-bold tabular-nums">{money(amount as number)}</p>
                </Card>
              ))}
            </div>
            <Badge variant={reports.balanceSheet.balanced ? "default" : "destructive"}>
              {reports.balanceSheet.balanced
                ? t("Balance sheet balanced")
                : t("Balance sheet does not balance")}
            </Badge>

            <Card className="overflow-x-auto p-4">
              <h3 className="mb-2 font-semibold">{t("Trial balance")}</h3>
              <table className="w-full min-w-[520px] text-sm">
                <thead>
                  <tr className="border-b text-left">
                    <th className="py-1">{t("Code")}</th>
                    <th>{t("Account")}</th>
                    <th className="text-right">{t("Debit")}</th>
                    <th className="text-right">{t("Credit")}</th>
                  </tr>
                </thead>
                <tbody>
                  {reports.trialBalance.rows.map((r) => (
                    <tr key={r.code} className="border-b">
                      <td className="py-1">{r.code}</td>
                      <td>{t(r.name)}</td>
                      <td className="text-right tabular-nums">{r.debit ? money(r.debit) : "—"}</td>
                      <td className="text-right tabular-nums">
                        {r.credit ? money(r.credit) : "—"}
                      </td>
                    </tr>
                  ))}
                  <tr className="font-bold">
                    <td colSpan={2}>{t("Total")}</td>
                    <td className="text-right tabular-nums">
                      {money(reports.trialBalance.totalDebit)}
                    </td>
                    <td className="text-right tabular-nums">
                      {money(reports.trialBalance.totalCredit)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </Card>

            <div className="grid gap-4 lg:grid-cols-2">
              {reportTable(
                "Assets",
                reports.balanceSheet.assets,
                "Total assets",
                reports.balanceSheet.totalAssets,
              )}
              <div className="space-y-4">
                {reportTable(
                  "Liabilities",
                  reports.balanceSheet.liabilities,
                  "Total liabilities",
                  reports.balanceSheet.totalLiabilities,
                )}
                {reportTable(
                  "Equity",
                  reports.balanceSheet.equity,
                  "Total equity",
                  reports.balanceSheet.totalEquity,
                )}
              </div>
              {reportTable(
                "Profit & loss",
                [
                  { label: "Sales revenue", amount: reports.profitLoss.revenue },
                  { label: "Accessory sales", amount: reports.profitLoss.accessoryRevenue },
                  { label: "Cost of goods sold", amount: -reports.profitLoss.cogs },
                  {
                    label: "Accessory cost of goods sold",
                    amount: -reports.profitLoss.accessoryCogs,
                  },
                  { label: "Gross profit", amount: reports.profitLoss.grossProfit },
                  { label: "Other income", amount: reports.profitLoss.otherIncome },
                  ...reports.profitLoss.expenses.map((e) => ({
                    label: e.label,
                    amount: -e.amount,
                  })),
                  { label: "Depreciation", amount: -reports.profitLoss.depreciation },
                  { label: "Interest", amount: -reports.profitLoss.interest },
                  { label: "Journal income/expense (net)", amount: reports.profitLoss.journalNet },
                ],
                "Net profit",
                reports.profitLoss.netProfit,
              )}
              {reportTable(
                "Cash flow",
                [
                  ...reports.cashFlow.operating,
                  { label: "Net operating", amount: reports.cashFlow.operatingNet },
                  ...reports.cashFlow.investing,
                  { label: "Net investing", amount: reports.cashFlow.investingNet },
                  ...reports.cashFlow.financing,
                  { label: "Net financing", amount: reports.cashFlow.financingNet },
                  {
                    label: "Cash-book change in period",
                    amount: reports.cashFlow.cashBookChange,
                  },
                  {
                    label: "Reconciliation difference (non-cash entries)",
                    amount: reports.cashFlow.reconciliationDifference,
                  },
                ],
                "Net change in cash",
                reports.cashFlow.netChange,
              )}
              {reportTable(
                "Equity statement",
                [
                  { label: "Opening capital (net)", amount: reports.equity.openingCapital },
                  { label: "Capital introduced", amount: reports.equity.introduced },
                  { label: "Drawings", amount: -reports.equity.drawings },
                  { label: "Net profit", amount: reports.equity.netProfit },
                  {
                    label: "Opening / balancing & other equity movements",
                    amount: reports.equity.otherEquityMovements,
                  },
                ],
                "Closing equity",
                reports.equity.closingEquity,
              )}
            </div>
          </TabsContent>

          <TabsContent value="bs-asof" className="space-y-4 pt-3">
            <Card className="flex flex-wrap items-end gap-3 p-3">
              <div className="space-y-1">
                <Label>{t("Balance sheet as of")}</Label>
                <Input
                  type="date"
                  value={asOfDate}
                  max={today}
                  onChange={(e) => setAsOfDate(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label>{t("Compare with (optional)")}</Label>
                <Input
                  type="date"
                  value={compareDate}
                  max={today}
                  onChange={(e) => setCompareDate(e.target.value)}
                />
              </div>
              {compareDate && (
                <Button variant="ghost" size="sm" onClick={() => setCompareDate("")}>
                  {t("Clear compare")}
                </Button>
              )}
              <Button
                variant="outline"
                disabled={!bsAsOf}
                onClick={() =>
                  bsAsOf &&
                  downloadXlsx(
                    balanceSheetAsOfXlsxSheets(bsAsOf, bsCompare),
                    `balance-sheet-as-of-${asOfDate}.xlsx`,
                  )
                }
              >
                <Download className="mr-1 h-4 w-4" /> {t("Excel download")}
              </Button>
              <Button
                variant="outline"
                disabled={!bsAsOf}
                onClick={() => {
                  if (!bsAsOf) return;
                  const sheets = balanceSheetAsOfXlsxSheets(bsAsOf, bsCompare);
                  const body =
                    `<h1>${esc(t("Balance sheet (as of date)"))}</h1>` +
                    `<p class="muted">${esc(asOfDate)}${
                      bsCompare ? ` · ${t("compared with")} ${esc(compareDate)}` : ""
                    }</p>` +
                    sheets
                      .map((sh) => {
                        const rowsHtml = sh.rows
                          .slice(1)
                          .map(
                            (r, i) =>
                              `<tr${i === 0 ? ' class="total"' : ""}>` +
                              r
                                .map(
                                  (c) =>
                                    `<td class="${typeof c === "number" ? "n" : ""}">${
                                      typeof c === "number" ? esc(money(c)) : esc(String(c ?? ""))
                                    }</td>`,
                                )
                                .join("") +
                              `</tr>`,
                          )
                          .join("");
                        return `<table>${rowsHtml}</table>`;
                      })
                      .join("");
                  if (!openPrint(t("Balance sheet (as of date)"), body))
                    toast.error(t("Allow pop-ups to print"));
                }}
              >
                <Printer className="mr-1 h-4 w-4" /> {t("Print / PDF")}
              </Button>
              <p className="w-full text-xs text-muted-foreground">
                {t(
                  "Computed from dated transactions up to the chosen date for the branch selected above (or all branches). The Reports tab keeps the current snapshot.",
                )}
              </p>
            </Card>

            {(asOfQuery.isLoading || compareQuery.isLoading) && (
              <p className="text-sm">{t("Loading…")}</p>
            )}
            {(asOfQuery.isError || compareQuery.isError) && (
              <Card className="p-4 text-sm text-destructive">
                {((asOfQuery.error || compareQuery.error) as Error).message}
              </Card>
            )}

            {bsAsOf && (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={bsAsOf.balanceSheet.balanced ? "default" : "destructive"}>
                    {bsAsOf.balanceSheet.balanced
                      ? t("Balance sheet balanced")
                      : t("Balance sheet does not balance")}
                  </Badge>
                  <Badge variant="outline">
                    {t("Total assets")}: {money(bsAsOf.balanceSheet.totalAssets)}
                  </Badge>
                  <Badge variant="outline">
                    {t("Liabilities + Equity")}:{" "}
                    {money(bsAsOf.balanceSheet.totalLiabilities + bsAsOf.balanceSheet.totalEquity)}
                  </Badge>
                  <Badge variant="secondary">
                    {t("Cumulative net profit up to date")}: {money(bsAsOf.profitUpToDate)}
                  </Badge>
                  {bsAsOf.balanceSheet.balancingRetained !== 0 && (
                    <Badge variant="outline">
                      {t("Opening / balancing retained earnings (residual)")}:{" "}
                      {money(bsAsOf.balanceSheet.balancingRetained)}
                    </Badge>
                  )}
                </div>

                <Card className="overflow-x-auto p-4">
                  <h3 className="mb-2 font-semibold">
                    {t("Balance sheet as of")} {asOfDate}
                    {bsCompare ? ` · ${t("compared with")} ${compareDate}` : ""}
                  </h3>
                  <table className="w-full min-w-[520px] text-sm">
                    <thead>
                      <tr className="border-b text-left">
                        <th className="py-1">{t("Item")}</th>
                        <th className="text-right">{asOfDate}</th>
                        {bsCompare && <th className="text-right">{compareDate}</th>}
                        {bsCompare && <th className="text-right">{t("Change")}</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {(["assets", "liabilities", "equity"] as const).map((section) => (
                        <Fragment key={section}>
                          <tr key={`${section}-head`} className="bg-muted/50 font-semibold">
                            <td className="py-1" colSpan={bsCompare ? 4 : 2}>
                              {t(
                                section === "assets"
                                  ? "Assets"
                                  : section === "liabilities"
                                    ? "Liabilities"
                                    : "Equity",
                              )}
                            </td>
                          </tr>
                          {compareBalanceSheets(bsAsOf, bsCompare)
                            .filter((r) => r.section === section)
                            .map((r) => (
                              <tr key={`${section}-${r.label}`} className="border-b">
                                <td className="py-1">{t(r.label)}</td>
                                <td className="text-right tabular-nums">{money(r.amount)}</td>
                                {bsCompare && (
                                  <td className="text-right tabular-nums">
                                    {money(r.compareAmount ?? 0)}
                                  </td>
                                )}
                                {bsCompare && (
                                  <td className="text-right tabular-nums">
                                    {money(r.change ?? 0)}
                                  </td>
                                )}
                              </tr>
                            ))}
                          <tr key={`${section}-total`} className="border-b font-bold">
                            <td className="py-1">
                              {t(
                                section === "assets"
                                  ? "Total assets"
                                  : section === "liabilities"
                                    ? "Total liabilities"
                                    : "Total equity",
                              )}
                            </td>
                            <td className="text-right tabular-nums">
                              {money(
                                section === "assets"
                                  ? bsAsOf.balanceSheet.totalAssets
                                  : section === "liabilities"
                                    ? bsAsOf.balanceSheet.totalLiabilities
                                    : bsAsOf.balanceSheet.totalEquity,
                              )}
                            </td>
                            {bsCompare && (
                              <td className="text-right tabular-nums">
                                {money(
                                  section === "assets"
                                    ? bsCompare.balanceSheet.totalAssets
                                    : section === "liabilities"
                                      ? bsCompare.balanceSheet.totalLiabilities
                                      : bsCompare.balanceSheet.totalEquity,
                                )}
                              </td>
                            )}
                            {bsCompare && (
                              <td className="text-right tabular-nums">
                                {money(
                                  (section === "assets"
                                    ? bsAsOf.balanceSheet.totalAssets -
                                      bsCompare.balanceSheet.totalAssets
                                    : section === "liabilities"
                                      ? bsAsOf.balanceSheet.totalLiabilities -
                                        bsCompare.balanceSheet.totalLiabilities
                                      : bsAsOf.balanceSheet.totalEquity -
                                        bsCompare.balanceSheet.totalEquity) || 0,
                                )}
                              </td>
                            )}
                          </tr>
                        </Fragment>
                      ))}
                    </tbody>
                  </table>
                </Card>

                <Card className="border-amber-300 bg-amber-50 p-4 text-sm dark:bg-amber-950/30">
                  <h3 className="mb-2 font-semibold">
                    {t("Approximations / undated items — read before relying on this date")}
                  </h3>
                  <ul className="list-disc space-y-1 pl-5">
                    {bsAsOf.warnings.map((w) => (
                      <li key={w.code}>
                        {t(AS_OF_WARNING_TEXT[w.code] ?? w.code)}
                        {w.count > 1 ? ` (${w.count})` : ""}
                        {w.amount !== null && w.amount !== undefined ? ` — ${money(w.amount)}` : ""}
                      </li>
                    ))}
                  </ul>
                </Card>
              </>
            )}
          </TabsContent>

          <TabsContent value="chart" className="space-y-3 pt-3">
            {manageBooks && (
              <Button
                onClick={() =>
                  openForm("chart", { account_type: "asset", normal_balance: "debit" })
                }
              >
                <Plus className="mr-1 h-4 w-4" /> {t("Add account")}
              </Button>
            )}
            {data.chart.map((c) => (
              <Card key={c.id} className="flex items-center justify-between gap-3 p-3 text-sm">
                <span>
                  <b>{c.code}</b> {t(c.name)} <Badge variant="outline">{t(c.account_type)}</Badge>
                  {c.is_system && <Badge variant="secondary">{t("System")}</Badge>}
                </span>
                <span className="flex items-center gap-2">
                  <span className="tabular-nums">
                    {acctNum(c.opening_debit)
                      ? `${t("Debit")} ${money(acctNum(c.opening_debit))}`
                      : ""}
                    {acctNum(c.opening_credit)
                      ? `${t("Credit")} ${money(acctNum(c.opening_credit))}`
                      : ""}
                  </span>
                  {rowActions(
                    "chart",
                    "chart_account",
                    c as unknown as Record<string, unknown>,
                    c.name,
                    manageBooks,
                  )}
                </span>
              </Card>
            ))}
          </TabsContent>

          <TabsContent value="capital" className="space-y-3 pt-3">
            <div className="flex flex-wrap gap-3 text-sm">
              <Badge>
                {t("Capital introduced")}: {money(reports.capitalTotals.introduced)}
              </Badge>
              <Badge variant="outline">
                {t("Drawings")}: {money(reports.capitalTotals.drawings)}
              </Badge>
              <Badge variant="secondary">
                {t("Net capital")}: {money(reports.capitalTotals.net)}
              </Badge>
            </div>
            {manageCapital && (
              <Button onClick={() => openForm("capital", { kind: "introduced" })}>
                <Plus className="mr-1 h-4 w-4" /> {t("Add capital entry")}
              </Button>
            )}
            {data.capital.map((c) => (
              <Card key={c.id} className="flex items-center justify-between gap-3 p-3 text-sm">
                <span>
                  {c.entry_date} · {t(c.kind)} · {t(c.method)}
                  {c.note ? ` · ${c.note}` : ""}
                </span>
                <span className="flex items-center gap-2">
                  <b className="tabular-nums">{money(acctNum(c.amount))}</b>
                  {rowActions(
                    "capital",
                    "capital",
                    c as unknown as Record<string, unknown>,
                    c.kind,
                    manageCapital,
                  )}
                </span>
              </Card>
            ))}
          </TabsContent>

          <TabsContent value="assets" className="space-y-3 pt-3">
            <div className="flex flex-wrap gap-3 text-sm">
              <Badge>
                {t("Cost")}: {money(reports.fixedAssetTotals.cost)}
              </Badge>
              <Badge variant="outline">
                {t("Accumulated depreciation")}: {money(reports.fixedAssetTotals.accumulated)}
              </Badge>
              <Badge variant="secondary">
                {t("Book value")}: {money(reports.fixedAssetTotals.bookValue)}
              </Badge>
            </div>
            {manageCapital && (
              <Button
                onClick={() => openForm("asset", { category: "Equipment", life_months: "60" })}
              >
                <Plus className="mr-1 h-4 w-4" /> {t("Add fixed asset")}
              </Button>
            )}
            {data.assets.map((a) => (
              <Card key={a.id} className="flex items-center justify-between gap-3 p-3 text-sm">
                <span>
                  <b>{a.name}</b> · {t(a.category)} · {a.purchase_date}
                  <br />
                  <span className="text-muted-foreground">
                    {t("Monthly depreciation")} {money(monthlyDepreciation(a))} · {t("Accumulated")}{" "}
                    {money(accumulatedDepreciation(a, to))} · {t("Book value")}{" "}
                    {money(assetBookValue(a, to))}
                    {a.disposed_on ? ` · ${t("Disposed")} ${a.disposed_on}` : ""}
                  </span>
                </span>
                <span className="flex items-center gap-2">
                  <b className="tabular-nums">{money(acctNum(a.cost))}</b>
                  {rowActions(
                    "asset",
                    "fixed_asset",
                    a as unknown as Record<string, unknown>,
                    a.name,
                    manageCapital,
                  )}
                </span>
              </Card>
            ))}
          </TabsContent>

          <TabsContent value="loans" className="space-y-3 pt-3">
            <div className="flex flex-wrap gap-3 text-sm">
              <Badge>
                {t("Loan balance")}: {money(reports.loanTotals.balance)}
              </Badge>
              <Badge variant="outline">
                {t("Interest paid")}: {money(reports.loanTotals.interestPaid)}
              </Badge>
            </div>
            {manageCapital && (
              <Button onClick={() => openForm("loan", { term_months: "12" })}>
                <Plus className="mr-1 h-4 w-4" /> {t("Add loan")}
              </Button>
            )}
            {data.loans.map((l) => (
              <Card key={l.id} className="space-y-2 p-3 text-sm">
                <div className="flex items-center justify-between gap-3">
                  <span>
                    <b>{l.lender}</b> · {l.start_date} · {acctNum(l.annual_rate_pct)}% ·{" "}
                    {l.term_months} {t("months")}
                    <br />
                    <span className="text-muted-foreground">
                      {t("Principal")} {money(acctNum(l.principal))} · {t("Balance")}{" "}
                      {money(loanBalance(l, data.loanPayments, to))}
                    </span>
                  </span>
                  <span className="flex items-center gap-2">
                    {manageCapital && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => openForm("loanPayment", { loan_id: l.id, method: "bank" })}
                      >
                        {t("Record payment")}
                      </Button>
                    )}
                    {rowActions(
                      "loan",
                      "loan",
                      l as unknown as Record<string, unknown>,
                      l.lender,
                      manageCapital,
                    )}
                  </span>
                </div>
                {data.loanPayments
                  .filter((p) => p.loan_id === l.id)
                  .map((p) => (
                    <div key={p.id} className="flex items-center justify-between border-t pt-2">
                      <span>
                        {p.pay_date} · {t("Principal")} {money(acctNum(p.principal_part))} ·{" "}
                        {t("Interest")} {money(acctNum(p.interest_part))}
                      </span>
                      <span className="flex items-center gap-2">
                        <b className="tabular-nums">{money(acctNum(p.amount))}</b>
                        {rowActions(
                          "loanPayment",
                          "loan_payment",
                          p as unknown as Record<string, unknown>,
                          l.lender,
                          manageCapital,
                        )}
                      </span>
                    </div>
                  ))}
              </Card>
            ))}
          </TabsContent>

          <TabsContent value="bank" className="space-y-3 pt-3">
            {manageBooks && (
              <Button onClick={() => openForm("bank")}>
                <Plus className="mr-1 h-4 w-4" /> {t("Add bank account")}
              </Button>
            )}
            {data.bankAccounts.map((b) => (
              <Card key={b.id} className="space-y-2 p-3 text-sm">
                <div className="flex items-center justify-between gap-3">
                  <span>
                    <b>{b.name}</b>
                    {b.bank_name ? ` · ${b.bank_name}` : ""}
                    {b.account_no ? ` · ${b.account_no}` : ""}
                    <br />
                    <span className="text-muted-foreground">
                      {t("Opening balance")} {money(acctNum(b.opening_balance))}
                    </span>
                  </span>
                  <span className="flex items-center gap-2">
                    {manageBooks && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={async () => {
                          openForm("reconciliation", { bank_account_id: b.id });
                          try {
                            const book = await fetchBankBookBalance(b.id, to);
                            toast.info(`${t("Book balance")}: ${money(book)}`);
                          } catch {
                            /* statement save recomputes server-side */
                          }
                        }}
                      >
                        {t("Reconcile")}
                      </Button>
                    )}
                    {rowActions(
                      "bank",
                      "bank_account",
                      b as unknown as Record<string, unknown>,
                      b.name,
                      manageBooks,
                    )}
                  </span>
                </div>
                {data.reconciliations
                  .filter((r) => r.bank_account_id === b.id)
                  .map((r) => (
                    <div key={r.id} className="flex items-center justify-between border-t pt-2">
                      <span>
                        {r.statement_date} · {t("Statement")} {money(acctNum(r.statement_balance))}{" "}
                        · {t("Book")} {money(acctNum(r.book_balance))}
                      </span>
                      <span className="flex items-center gap-2">
                        <Badge
                          variant={
                            Math.abs(acctNum(r.difference)) < 0.005 ? "default" : "destructive"
                          }
                        >
                          {t("Difference")} {money(acctNum(r.difference))}
                        </Badge>
                        {superAdmin && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              setDeleteTarget({
                                entity: "bank_reconciliation",
                                id: r.id,
                                label: b.name,
                              })
                            }
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        )}
                      </span>
                    </div>
                  ))}
              </Card>
            ))}
          </TabsContent>

          <TabsContent value="journal" className="space-y-3 pt-3">
            {manageBooks && (
              <Button onClick={() => openForm("journal", { source: "manual" })}>
                <Plus className="mr-1 h-4 w-4" /> {t("New journal entry")}
              </Button>
            )}
            {data.journals
              .filter((j) => j.entry_date >= from && j.entry_date <= to)
              .map((j) => (
                <Card key={j.id} className="space-y-1 p-3 text-sm">
                  <div className="flex items-center justify-between gap-3">
                    <b>
                      {j.voucher_no} · {j.entry_date}
                      {j.memo ? ` · ${j.memo}` : ""}
                    </b>
                    {superAdmin && (
                      <span className="flex gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            editForm("journal", j as unknown as Record<string, unknown>);
                            setJournalLines(
                              data.journalLines
                                .filter((l) => l.entry_id === j.id)
                                .map((l) => ({
                                  account_id: l.account_id,
                                  debit: acctNum(l.debit) ? String(l.debit) : "",
                                  credit: acctNum(l.credit) ? String(l.credit) : "",
                                })),
                            );
                          }}
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            setDeleteTarget({ entity: "journal", id: j.id, label: j.voucher_no })
                          }
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </span>
                    )}
                  </div>
                  {data.journalLines
                    .filter((l) => l.entry_id === j.id)
                    .map((l) => {
                      const acct = data.chart.find((c) => c.id === l.account_id);
                      return (
                        <div key={l.id} className="flex justify-between gap-3 border-t pt-1">
                          <span>
                            {acct?.code} {acct ? t(acct.name) : ""}
                          </span>
                          <span className="tabular-nums">
                            {acctNum(l.debit)
                              ? `${t("Debit")} ${money(acctNum(l.debit))}`
                              : `${t("Credit")} ${money(acctNum(l.credit))}`}
                          </span>
                        </div>
                      );
                    })}
                </Card>
              ))}
          </TabsContent>

          <TabsContent value="ledger" className="space-y-3 pt-3">
            <div className="max-w-md space-y-1">
              <Label>{t("Account")}</Label>
              <Select value={ledgerAccount} onValueChange={setLedgerAccount}>
                <SelectTrigger>
                  <SelectValue placeholder={t("Select account")} />
                </SelectTrigger>
                <SelectContent>
                  {data.chart.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.code} — {t(c.name)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {ledgerAccount && (
              <Card className="overflow-x-auto p-4">
                <table className="w-full min-w-[560px] text-sm">
                  <thead>
                    <tr className="border-b text-left">
                      <th className="py-1">{t("Date")}</th>
                      <th>{t("Voucher")}</th>
                      <th>{t("Memo")}</th>
                      <th className="text-right">{t("Debit")}</th>
                      <th className="text-right">{t("Credit")}</th>
                      <th className="text-right">{t("Balance")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ledger.map((l, i) => (
                      <tr key={i} className="border-b">
                        <td className="py-1">{l.date}</td>
                        <td>{l.voucher}</td>
                        <td>{l.memo}</td>
                        <td className="text-right tabular-nums">
                          {l.debit ? money(l.debit) : "—"}
                        </td>
                        <td className="text-right tabular-nums">
                          {l.credit ? money(l.credit) : "—"}
                        </td>
                        <td className="text-right tabular-nums">{money(l.balance)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Card>
            )}
          </TabsContent>
        </Tabs>
      )}

      <Dialog open={formKind !== null} onOpenChange={(o) => !o && setFormKind(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {form["id"] ? t("Edit") : t("Add")} — {t(formKind ?? "")}
            </DialogTitle>
            <DialogDescription>
              {form["id"]
                ? t("Super Admin edit — a reason is recorded in the audit log.")
                : t("Accounting entry")}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            {formKind === "chart" && (
              <>
                {field("Code", "code")}
                {field("Name", "name")}
                {selectField("Type", "account_type", [
                  "asset",
                  "liability",
                  "equity",
                  "income",
                  "expense",
                ])}
                {selectField("Normal balance", "normal_balance", ["debit", "credit"])}
                {field("Opening debit", "opening_debit", "number")}
                {field("Opening credit", "opening_credit", "number")}
              </>
            )}
            {formKind === "capital" && (
              <>
                {selectField("Kind", "kind", ["introduced", "drawings"])}
                {field("Amount", "amount", "number")}
                {selectField("Method", "method", METHODS)}
                {field("Date", "entry_date", "date")}
              </>
            )}
            {formKind === "asset" && (
              <>
                {field("Name", "name")}
                {field("Category", "category")}
                {field("Purchase date", "purchase_date", "date")}
                {field("Cost", "cost", "number")}
                {field("Salvage value", "salvage_value", "number")}
                {field("Life (months)", "life_months", "number")}
                {field("Disposed on", "disposed_on", "date")}
                {field("Disposal amount", "disposal_amount", "number")}
              </>
            )}
            {formKind === "loan" && (
              <>
                {field("Lender", "lender")}
                {field("Principal", "principal", "number")}
                {field("Annual interest %", "annual_rate_pct", "number")}
                {field("Start date", "start_date", "date")}
                {field("Term (months)", "term_months", "number")}
              </>
            )}
            {formKind === "loanPayment" && (
              <>
                {field("Date", "pay_date", "date")}
                {field("Amount", "amount", "number")}
                {field("Principal part", "principal_part", "number")}
                {field("Interest part", "interest_part", "number")}
                {selectField("Method", "method", METHODS)}
              </>
            )}
            {formKind === "bank" && (
              <>
                {field("Name", "name")}
                {field("Bank name", "bank_name")}
                {field("Account no", "account_no")}
                {field("Opening balance", "opening_balance", "number")}
              </>
            )}
            {formKind === "reconciliation" && (
              <>
                {field("Statement date", "statement_date", "date")}
                {field("Statement balance", "statement_balance", "number")}
              </>
            )}
            {formKind === "journal" && (
              <>
                {field("Date", "entry_date", "date")}
                {selectField("Source", "source", ["manual", "opening", "adjustment"])}
                <div className="space-y-1 sm:col-span-2">
                  <Label>{t("Memo")}</Label>
                  <Textarea
                    value={form["memo"] ?? ""}
                    onChange={(e) => setForm({ ...form, memo: e.target.value })}
                  />
                </div>
                <div className="space-y-2 sm:col-span-2">
                  {journalLines.map((l, i) => (
                    <div key={i} className="grid grid-cols-[1fr_90px_90px] gap-2">
                      <Select
                        value={l.account_id}
                        onValueChange={(v) => {
                          const next = [...journalLines];
                          next[i] = { ...l, account_id: v };
                          setJournalLines(next);
                        }}
                      >
                        <SelectTrigger>
                          <SelectValue placeholder={t("Account")} />
                        </SelectTrigger>
                        <SelectContent>
                          {(data?.chart ?? [])
                            .filter((c) => c.is_active)
                            .map((c) => (
                              <SelectItem key={c.id} value={c.id}>
                                {c.code} — {t(c.name)}
                              </SelectItem>
                            ))}
                        </SelectContent>
                      </Select>
                      <Input
                        type="number"
                        placeholder={t("Debit")}
                        value={l.debit}
                        onChange={(e) => {
                          const next = [...journalLines];
                          next[i] = { ...l, debit: e.target.value };
                          setJournalLines(next);
                        }}
                      />
                      <Input
                        type="number"
                        placeholder={t("Credit")}
                        value={l.credit}
                        onChange={(e) => {
                          const next = [...journalLines];
                          next[i] = { ...l, credit: e.target.value };
                          setJournalLines(next);
                        }}
                      />
                    </div>
                  ))}
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      setJournalLines([...journalLines, { account_id: "", debit: "", credit: "" }])
                    }
                  >
                    <Plus className="mr-1 h-4 w-4" /> {t("Add line")}
                  </Button>
                  <p className="text-xs text-muted-foreground">
                    {t("Debit total")}:{" "}
                    {money(journalLines.reduce((s, l) => s + (Number(l.debit) || 0), 0))} ·{" "}
                    {t("Credit total")}:{" "}
                    {money(journalLines.reduce((s, l) => s + (Number(l.credit) || 0), 0))}
                  </p>
                </div>
              </>
            )}
            {formKind !== "journal" && (
              <div className="space-y-1 sm:col-span-2">
                <Label>{t("Note")}</Label>
                <Textarea
                  value={form["note"] ?? ""}
                  onChange={(e) => setForm({ ...form, note: e.target.value })}
                />
              </div>
            )}
            {form["id"] && field("Reason for edit", "_reason")}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setFormKind(null)}>
              {t("Cancel")}
            </Button>
            <Button disabled={saveMutation.isPending} onClick={() => saveMutation.mutate()}>
              {t("Save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={deleteTarget !== null} onOpenChange={(o) => !o && setDeleteTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t("Delete")} — {deleteTarget?.label}
            </DialogTitle>
            <DialogDescription>
              {t("Super Admin delete — a reason is recorded in the audit log.")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1">
            <Label>{t("Reason")}</Label>
            <Textarea value={deleteReason} onChange={(e) => setDeleteReason(e.target.value)} />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>
              {t("Cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={!deleteReason.trim() || deleteMutation.isPending}
              onClick={() => deleteMutation.mutate()}
            >
              {t("Delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
