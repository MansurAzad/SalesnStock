import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useMemo, useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/BranchPicker";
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
import { Textarea } from "@/components/ui/textarea";
import { taka, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { downloadXlsx } from "@/lib/xlsx";
import { PdfSheetsButton } from "@/components/ListTools";
import {
  ENTRY_KINDS,
  SOURCE_LABELS,
  ageingBucket,
  autoMatchBankRecon,
  bankReconExcelRows,
  bankReconSuggestions,
  canManageBankRecon,
  confidenceLabel,
  createBankEntry,
  deleteBankStatementAccount,
  getBankRecon,
  guessMapping,
  ignoreBankLine,
  importBankStatement,
  isBankReconReadOnly,
  listBankReconAccounts,
  matchBankLine,
  normalizeRows,
  parseDelimited,
  parseXlsx,
  sha256Hex,
  unmatchBankLine,
  upsertBankStatementAccount,
  voidBankImport,
  type BankReconCandidate,
  type BankReconLine,
  type ColumnMapping,
  type StatementRow,
} from "@/lib/bank-recon";

export const Route = createFileRoute("/_authenticated/bank-recon")({
  head: () => ({ meta: [{ title: "Bank & MFS reconciliation — Dealer ERP" }] }),
  component: BankReconPage,
});

const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
const monthStart = () => `${today().slice(0, 8)}01`;
const esc = (s: unknown) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

function BankReconPage() {
  const { t } = useT();
  const { data: me } = useMe();
  const qc = useQueryClient();
  const roles = me?.roles ?? [];
  const manage = canManageBankRecon(roles);
  const readOnly = isBankReconReadOnly(roles);
  const isSuper = roles.includes("super_admin");

  const [accountId, setAccountId] = useState("");
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [status, setStatus] = useState("all");
  const [busy, setBusy] = useState(false);

  const accountsQ = useQuery({
    queryKey: ["bank-recon-accounts"],
    queryFn: listBankReconAccounts,
  });
  const accounts = accountsQ.data?.accounts ?? [];
  const selectedAccount = accounts.find((a) => a.id === accountId) ?? accounts[0] ?? null;
  const activeAccountId = selectedAccount?.id ?? "";

  const wsQ = useQuery({
    queryKey: ["bank-recon", activeAccountId, from, to, status],
    enabled: !!activeAccountId,
    queryFn: () => getBankRecon(activeAccountId, from, to, status === "all" ? null : status),
  });
  const ws = wsQ.data ?? null;

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ["bank-recon-accounts"] });
    await qc.invalidateQueries({ queryKey: ["bank-recon"] });
  };
  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    try {
      toast.success(await fn());
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed");
    } finally {
      setBusy(false);
    }
  };

  // ------------------------------------------------ account form
  const [showAccountForm, setShowAccountForm] = useState(false);
  const [acct, setAcct] = useState({
    name: "",
    kind: "bank",
    provider: "bkash",
    bank_name: "",
    account_name: "",
    account_no: "",
    branch_id: "",
    brand: "",
    opening_balance: "0",
    opening_date: "",
    match_window_days: "7",
    auto_threshold: "90",
    bank_account_id: "",
    brand_bank_account_id: "",
  });

  // ------------------------------------------------ import state
  const [rows, setRows] = useState<StatementRow[]>([]);
  const [mapping, setMapping] = useState<ColumnMapping | null>(null);
  const [source, setSource] = useState<"csv" | "excel" | "paste">("csv");
  const [fileName, setFileName] = useState("");
  const [fileHash, setFileHash] = useState("");
  const [paste, setPaste] = useState("");
  const normalized = useMemo(
    () => (mapping && rows.length ? normalizeRows(rows, mapping) : null),
    [rows, mapping],
  );

  const loadRows = async (
    r: StatementRow[],
    src: "csv" | "excel" | "paste",
    name: string,
    hashData: Uint8Array | string,
  ) => {
    if (!r.length) {
      toast.error(t("No rows found in this statement"));
      return;
    }
    setRows(r);
    setMapping(guessMapping(r));
    setSource(src);
    setFileName(name);
    setFileHash(await sha256Hex(hashData));
  };

  const onFile = async (file: File) => {
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      if (/\.xlsx$/i.test(file.name)) {
        await loadRows(await parseXlsx(buf), "excel", file.name, buf);
      } else {
        const text = new TextDecoder().decode(buf);
        await loadRows(parseDelimited(text), "csv", file.name, buf);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not read this file");
    }
  };

  // ------------------------------------------------ line actions
  const [openLine, setOpenLine] = useState("");
  const [suggestions, setSuggestions] = useState<BankReconCandidate[]>([]);
  const [matchAmounts, setMatchAmounts] = useState<Record<string, string>>({});
  const [entryKind, setEntryKind] = useState<Record<string, string>>({});

  const showSuggestions = async (line: BankReconLine) => {
    if (openLine === line.id) {
      setOpenLine("");
      return;
    }
    setOpenLine(line.id);
    setSuggestions([]);
    try {
      const r = await bankReconSuggestions(line.id);
      setSuggestions(r.suggestions);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed");
    }
  };

  const printReport = () => {
    if (!ws) return;
    const s = ws.summary;
    const html = `<!doctype html><html><head><title>Bank reconciliation</title>
<style>body{font-family:sans-serif;font-size:12px}table{border-collapse:collapse;width:100%}
td,th{border:1px solid #ccc;padding:4px;text-align:left}.r{text-align:right}</style></head><body>
<h2>${esc(ws.account.name)} — reconciliation ${esc(ws.from)} to ${esc(ws.to)}</h2>
<p>Statement balance: <b>${taka(s.statement_balance)}</b> · Book balance:
<b>${taka(s.book_balance)}</b> · Difference: <b>${taka(s.difference)}</b><br/>
Matched: ${taka(s.matched_amount)} · Unmatched statement (net):
${taka(s.unmatched_statement_net)} · Outstanding book (net):
${taka(s.outstanding_book_net)}</p>
<table><tr><th>Date</th><th>Description</th><th>Ref</th><th class="r">Debit</th>
<th class="r">Credit</th><th>Status</th><th class="r">Remaining</th></tr>
${ws.lines
  .map(
    (l) =>
      `<tr><td>${esc(l.txn_date)}</td><td>${esc(l.description)}</td><td>${esc(l.reference)}</td>` +
      `<td class="r">${l.debit ? taka(l.debit) : ""}</td><td class="r">${l.credit ? taka(l.credit) : ""}</td>` +
      `<td>${esc(l.status)}</td><td class="r">${taka(l.remaining)}</td></tr>`,
  )
  .join("")}
</table><h3>Outstanding book items</h3>
<table><tr><th>Date</th><th>Type</th><th>Label</th><th class="r">Remaining</th></tr>
${ws.outstanding_book
  .map(
    (c) =>
      `<tr><td>${esc(c.txn_date)}</td><td>${esc(SOURCE_LABELS[c.source_kind] ?? c.source_kind)}</td>` +
      `<td>${esc(c.label)}</td><td class="r">${taka(c.remaining)}</td></tr>`,
  )
  .join("")}
</table></body></html>`;
    const w = window.open("", "_blank");
    if (!w) {
      toast.error(t("Allow pop-ups to print"));
      return;
    }
    w.document.write(html);
    w.document.close();
    w.print();
  };

  const mapSelect = (
    label: string,
    key: keyof Omit<ColumnMapping, "headerRow">,
    allowNone = true,
  ) => (
    <div className="space-y-1">
      <Label>{t(label)}</Label>
      <Select
        value={String(mapping?.[key] ?? -1)}
        onValueChange={(v) => mapping && setMapping({ ...mapping, [key]: Number(v) })}
      >
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {allowNone && <SelectItem value="-1">{t("— none —")}</SelectItem>}
          {(rows[mapping?.headerRow ?? 0] ?? []).map((h, i) => (
            <SelectItem key={i} value={String(i)}>
              {h || `Column ${i + 1}`}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );

  return (
    <div className="space-y-4">
      <PageHeader title={t("Bank & MFS reconciliation")} />
      <p className="text-sm text-muted-foreground">
        {t(
          "Import a bank / bKash / Nagad statement (CSV, Excel or paste), auto-match it against collections, supplier payments, policy receipts, transfer settlements and expenses, and see exactly what is still unmatched. No bank password is ever needed.",
        )}
      </p>
      {readOnly && (
        <Badge variant="outline">
          {t("Read-only for your role — Super Admin, Dealer Admin or Accountant manages matching")}
        </Badge>
      )}

      {/* ------------------------------------------------ accounts */}
      <Card className="space-y-3 p-4">
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-64 flex-1 space-y-1">
            <Label>{t("Bank / MFS account")}</Label>
            <Select value={activeAccountId} onValueChange={setAccountId}>
              <SelectTrigger>
                <SelectValue placeholder={t("Choose an account")} />
              </SelectTrigger>
              <SelectContent>
                {accounts.map((a) => (
                  <SelectItem key={a.id} value={a.id}>
                    {a.name}
                    {a.account_no ? ` · ${a.account_no}` : ""}
                    {a.unmatched_count ? ` · ${a.unmatched_count} ${t("unmatched")}` : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label>{t("From")}</Label>
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label>{t("To")}</Label>
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
          {manage && (
            <Button variant="outline" onClick={() => setShowAccountForm((v) => !v)}>
              {t("Add / link account")}
            </Button>
          )}
        </div>
        {accountsQ.isLoading && <p className="text-sm">{t("Loading…")}</p>}
        {!accountsQ.isLoading && accounts.length === 0 && (
          <p className="text-sm text-muted-foreground">
            {t(
              "No reconciliation account yet. Add one — link an existing branch bank account or a brand bank account, or add a bKash/Nagad wallet.",
            )}
          </p>
        )}
        {selectedAccount && (
          <p className="text-sm text-muted-foreground">
            {selectedAccount.kind === "mfs"
              ? `MFS · ${selectedAccount.provider ?? ""}`
              : `${t("Bank")} · ${selectedAccount.bank_name ?? ""}`}
            {selectedAccount.branch_name ? ` · ${selectedAccount.branch_name}` : ""}
            {selectedAccount.brand ? ` · ${selectedAccount.brand}` : ""} · {t("Opening")}{" "}
            {taka(selectedAccount.opening_balance)} · {t("match window")}{" "}
            {selectedAccount.match_window_days} {t("days")} · {t("auto-match at")}{" "}
            {selectedAccount.auto_threshold}+
          </p>
        )}

        {manage && showAccountForm && (
          <div className="grid gap-3 border-t pt-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className="space-y-1">
              <Label>{t("Link existing branch bank account")}</Label>
              <Select
                value={acct.bank_account_id || "none"}
                onValueChange={(v) =>
                  setAcct({
                    ...acct,
                    bank_account_id: v === "none" ? "" : v,
                    brand_bank_account_id: "",
                  })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">{t("— none —")}</SelectItem>
                  {(accountsQ.data?.existing_bank_accounts ?? []).map((b) => (
                    <SelectItem key={b.id} value={b.id}>
                      {b.name} {b.account_no ?? ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>{t("Link brand bank account (policy money)")}</Label>
              <Select
                value={acct.brand_bank_account_id || "none"}
                onValueChange={(v) =>
                  setAcct({
                    ...acct,
                    brand_bank_account_id: v === "none" ? "" : v,
                    bank_account_id: "",
                  })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">{t("— none —")}</SelectItem>
                  {(accountsQ.data?.existing_brand_bank_accounts ?? []).map((b) => (
                    <SelectItem key={b.id} value={b.id}>
                      {b.brand} — {b.bank_name} {b.account_number}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>{t("Name")}</Label>
              <Input
                value={acct.name}
                onChange={(e) => setAcct({ ...acct, name: e.target.value })}
                placeholder={t("e.g. Konabari bKash / TECNO policy bank")}
              />
            </div>
            <div className="space-y-1">
              <Label>{t("Kind")}</Label>
              <Select value={acct.kind} onValueChange={(v) => setAcct({ ...acct, kind: v })}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="bank">{t("Bank")}</SelectItem>
                  <SelectItem value="mfs">MFS (bKash/Nagad/Rocket)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {acct.kind === "mfs" && (
              <div className="space-y-1">
                <Label>{t("Provider")}</Label>
                <Select
                  value={acct.provider}
                  onValueChange={(v) => setAcct({ ...acct, provider: v })}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="bkash">bKash</SelectItem>
                    <SelectItem value="nagad">Nagad</SelectItem>
                    <SelectItem value="rocket">Rocket</SelectItem>
                    <SelectItem value="other">{t("Other")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}
            <div className="space-y-1">
              <Label>{t("Bank name")}</Label>
              <Input
                value={acct.bank_name}
                onChange={(e) => setAcct({ ...acct, bank_name: e.target.value })}
              />
            </div>
            <div className="space-y-1">
              <Label>{t("Account number")}</Label>
              <Input
                value={acct.account_no}
                onChange={(e) => setAcct({ ...acct, account_no: e.target.value })}
              />
            </div>
            <div className="space-y-1">
              <Label>{t("Branch (own-branch scope)")}</Label>
              <Select
                value={acct.branch_id || "none"}
                onValueChange={(v) => setAcct({ ...acct, branch_id: v === "none" ? "" : v })}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">{t("— HQ / none —")}</SelectItem>
                  {(accountsQ.data?.branches ?? []).map((b) => (
                    <SelectItem key={b.id} value={b.id}>
                      {b.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>{t("Brand (policy accounts)")}</Label>
              <Input
                value={acct.brand}
                onChange={(e) => setAcct({ ...acct, brand: e.target.value })}
              />
            </div>
            <div className="space-y-1">
              <Label>{t("Opening balance")}</Label>
              <Input
                type="number"
                value={acct.opening_balance}
                onChange={(e) => setAcct({ ...acct, opening_balance: e.target.value })}
              />
            </div>
            <div className="space-y-1">
              <Label>{t("Match window (days)")}</Label>
              <Input
                type="number"
                value={acct.match_window_days}
                onChange={(e) => setAcct({ ...acct, match_window_days: e.target.value })}
              />
            </div>
            <div className="space-y-1">
              <Label>{t("Auto-match confidence (50–100)")}</Label>
              <Input
                type="number"
                value={acct.auto_threshold}
                onChange={(e) => setAcct({ ...acct, auto_threshold: e.target.value })}
              />
            </div>
            <div className="flex items-end gap-2">
              <Button
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await upsertBankStatementAccount({
                      name: acct.name || null,
                      kind: acct.kind,
                      provider: acct.kind === "mfs" ? acct.provider : null,
                      bank_name: acct.bank_name || null,
                      account_no: acct.account_no || null,
                      branch_id: acct.branch_id || null,
                      brand: acct.brand || null,
                      opening_balance: acct.opening_balance,
                      match_window_days: acct.match_window_days,
                      auto_threshold: acct.auto_threshold,
                      bank_account_id: acct.bank_account_id || null,
                      brand_bank_account_id: acct.brand_bank_account_id || null,
                    });
                    setShowAccountForm(false);
                    return t("Account saved");
                  })
                }
              >
                {t("Save account")}
              </Button>
              {isSuper && selectedAccount && (
                <Button
                  variant="destructive"
                  disabled={busy}
                  onClick={() => {
                    const reason = window.prompt(t("Reason for deleting this account?"));
                    if (!reason) return;
                    void run(async () => {
                      await deleteBankStatementAccount(selectedAccount.id, reason);
                      setAccountId("");
                      return t("Account deleted");
                    });
                  }}
                >
                  {t("Delete selected")}
                </Button>
              )}
            </div>
          </div>
        )}
      </Card>

      {/* ------------------------------------------------ import */}
      {manage && selectedAccount && (
        <Card className="space-y-3 p-4">
          <h3 className="font-semibold">{t("Import statement")}</h3>
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label>{t("CSV / Excel file")}</Label>
              <Input
                type="file"
                accept=".csv,.tsv,.txt,.xlsx"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void onFile(f);
                }}
              />
            </div>
            <div className="min-w-64 flex-1 space-y-1">
              <Label>{t("…or paste statement rows")}</Label>
              <Textarea
                value={paste}
                onChange={(e) => setPaste(e.target.value)}
                placeholder={"Date\tDescription\tDebit\tCredit\tBalance"}
                rows={3}
              />
            </div>
            <Button
              variant="outline"
              disabled={!paste.trim()}
              onClick={() => void loadRows(parseDelimited(paste), "paste", "pasted", paste)}
            >
              {t("Preview pasted rows")}
            </Button>
          </div>

          {mapping && rows.length > 0 && (
            <>
              <p className="text-sm text-muted-foreground">
                {fileName} · {rows.length} {t("rows")} ·{" "}
                {t(
                  "check the column mapping, then import. Duplicate files and duplicate lines are skipped automatically.",
                )}
              </p>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {mapSelect("Date column", "date", false)}
                {mapSelect("Description column", "description", false)}
                {mapSelect("Reference column", "reference")}
                {mapSelect("Debit (money out)", "debit")}
                {mapSelect("Credit (money in)", "credit")}
                {mapSelect("Signed amount column", "amount")}
                {mapSelect("Balance column", "balance")}
                <div className="space-y-1">
                  <Label>{t("Header row")}</Label>
                  <Input
                    type="number"
                    min={1}
                    value={mapping.headerRow + 1}
                    onChange={(e) =>
                      setMapping({ ...mapping, headerRow: Math.max(0, Number(e.target.value) - 1) })
                    }
                  />
                </div>
              </div>
              {normalized && (
                <>
                  <p className="text-sm">
                    {normalized.lines.length} {t("lines ready")}
                    {normalized.errors.length
                      ? ` · ${normalized.errors.length} ${t("rows skipped")}`
                      : ""}
                  </p>
                  {normalized.errors.slice(0, 5).map((e, i) => (
                    <p key={i} className="text-sm text-destructive">
                      {t("Row")} {e.row}: {e.message}
                    </p>
                  ))}
                  <div className="max-h-64 overflow-auto rounded border">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b text-left">
                          <th className="p-2">{t("Date")}</th>
                          <th className="p-2">{t("Description")}</th>
                          <th className="p-2">{t("Reference")}</th>
                          <th className="p-2 text-right">{t("Debit")}</th>
                          <th className="p-2 text-right">{t("Credit")}</th>
                          <th className="p-2 text-right">{t("Balance")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {normalized.lines.slice(0, 50).map((l, i) => (
                          <tr key={i} className="border-b">
                            <td className="p-2">{l.date}</td>
                            <td className="p-2">{l.description}</td>
                            <td className="p-2">{l.reference ?? ""}</td>
                            <td className="p-2 text-right">{l.debit ? taka(l.debit) : ""}</td>
                            <td className="p-2 text-right">{l.credit ? taka(l.credit) : ""}</td>
                            <td className="p-2 text-right">
                              {l.balance != null ? taka(l.balance) : ""}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <Button
                    disabled={busy || normalized.lines.length === 0}
                    onClick={() =>
                      run(async () => {
                        const r = await importBankStatement({
                          account: activeAccountId,
                          source,
                          fileName,
                          fileHash,
                          mapping,
                          lines: normalized.lines,
                        });
                        setRows([]);
                        setMapping(null);
                        setPaste("");
                        return r.duplicate_file
                          ? t("This exact statement was already imported — nothing duplicated")
                          : `${r.inserted} ${t("lines imported")}, ${r.skipped} ${t("duplicates skipped")}`;
                      })
                    }
                  >
                    {t("Import")} {normalized.lines.length} {t("lines")}
                  </Button>
                </>
              )}
            </>
          )}
        </Card>
      )}

      {/* ------------------------------------------------ summary */}
      {ws && (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[
              [t("Statement balance"), ws.summary.statement_balance],
              [t("Book balance"), ws.summary.book_balance],
              [t("Difference"), ws.summary.difference],
              [t("Matched"), ws.summary.matched_amount],
              [t("Unmatched statement (net)"), ws.summary.unmatched_statement_net],
              [t("Outstanding book (net)"), ws.summary.outstanding_book_net],
              [t("Statement credits"), ws.summary.statement_credits],
              [t("Statement debits"), ws.summary.statement_debits],
            ].map(([label, value]) => (
              <Card key={String(label)} className="p-3">
                <p className="text-xs text-muted-foreground">{label}</p>
                <p className="text-lg font-semibold">{taka(Number(value))}</p>
              </Card>
            ))}
          </div>

          <Card className="space-y-2 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="mr-2 font-semibold">{t("Unmatched queue ageing")}</h3>
              {ws.ageing.length === 0 && (
                <span className="text-sm text-muted-foreground">{t("Nothing unmatched 🎉")}</span>
              )}
              {ws.ageing.map((a) => (
                <Badge key={a.bucket} variant="outline">
                  {a.bucket}: {a.count} · {taka(a.amount)}
                </Badge>
              ))}
              <span className="flex-1" />
              {manage && (
                <Button
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      const r = await autoMatchBankRecon(activeAccountId, from, to);
                      return `${r.applied} ${t("lines auto-matched")} (${r.lines_seen} ${t("checked")})`;
                    })
                  }
                >
                  {t("Auto-match now")}
                </Button>
              )}
              <Button
                variant="outline"
                onClick={() =>
                  downloadXlsx(
                    [{ name: "Reconciliation", rows: bankReconExcelRows(ws) }],
                    `bank-recon-${ws.account.name}-${from}-${to}.xlsx`,
                  )
                }
              >
                Excel
              </Button>
              <PdfSheetsButton
                title="Bank reconciliation"
                sheets={() => [{ name: "Reconciliation", rows: bankReconExcelRows(ws) }]}
              />
              <Button variant="outline" onClick={printReport}>
                {t("Print")}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {t(
                "Auto-match only applies an unambiguous exact-amount candidate at or above the account confidence threshold. Everything else stays as a suggestion below. Book rows are scoped by branch/brand and method; the match itself tags a book row to this account.",
              )}
            </p>
          </Card>

          {/* ------------------------------------------------ lines */}
          <Card className="space-y-3 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-semibold">{t("Statement lines")}</h3>
              <Select value={status} onValueChange={setStatus}>
                <SelectTrigger className="w-44">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t("All")}</SelectItem>
                  <SelectItem value="unmatched">{t("Unmatched")}</SelectItem>
                  <SelectItem value="partial">{t("Partially matched")}</SelectItem>
                  <SelectItem value="matched">{t("Matched")}</SelectItem>
                  <SelectItem value="ignored">{t("Ignored")}</SelectItem>
                </SelectContent>
              </Select>
              <span className="text-sm text-muted-foreground">
                {ws.lines.length} {t("lines")}
              </span>
            </div>
            <div className="overflow-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left">
                    <th className="p-2">{t("Date")}</th>
                    <th className="p-2">{t("Description")}</th>
                    <th className="p-2 text-right">{t("Debit")}</th>
                    <th className="p-2 text-right">{t("Credit")}</th>
                    <th className="p-2">{t("Status")}</th>
                    <th className="p-2 text-right">{t("Remaining")}</th>
                    <th className="p-2" />
                  </tr>
                </thead>
                <tbody>
                  {ws.lines.map((l) => (
                    <Fragment key={l.id}>
                      <tr className="border-b align-top">
                        <td className="whitespace-nowrap p-2">{l.txn_date}</td>
                        <td className="p-2">
                          {l.description}
                          {l.reference && (
                            <span className="text-muted-foreground"> · {l.reference}</span>
                          )}
                          {l.status !== "matched" && l.status !== "ignored" && (
                            <Badge variant="outline" className="ml-2">
                              {ageingBucket(l.age_days)}
                            </Badge>
                          )}
                          {l.matches.map((m) => (
                            <div key={m.id} className="text-xs text-muted-foreground">
                              ✓ {t(SOURCE_LABELS[m.source_kind] ?? m.source_kind)} {taka(m.amount)}
                              {m.confidence != null ? ` · ${m.confidence}%` : ""} ({m.match_type})
                              {manage && m.source_kind !== "journal_entry" && (
                                <button
                                  className="ml-2 underline"
                                  disabled={busy}
                                  onClick={() =>
                                    run(async () => {
                                      await unmatchBankLine(m.id);
                                      return t("Match removed");
                                    })
                                  }
                                >
                                  {t("unmatch")}
                                </button>
                              )}
                            </div>
                          ))}
                          {l.ignore_reason && (
                            <div className="text-xs text-muted-foreground">
                              {t("Ignored")}: {l.ignore_reason}
                            </div>
                          )}
                        </td>
                        <td className="p-2 text-right">{l.debit ? taka(l.debit) : ""}</td>
                        <td className="p-2 text-right">{l.credit ? taka(l.credit) : ""}</td>
                        <td className="p-2">
                          <Badge
                            variant={
                              l.status === "matched"
                                ? "default"
                                : l.status === "ignored"
                                  ? "secondary"
                                  : "outline"
                            }
                          >
                            {t(l.status)}
                          </Badge>
                        </td>
                        <td className="p-2 text-right">{taka(l.remaining)}</td>
                        <td className="whitespace-nowrap p-2">
                          {l.remaining > 0 && l.status !== "ignored" && (
                            <Button size="sm" variant="outline" onClick={() => showSuggestions(l)}>
                              {t("Match")}
                            </Button>
                          )}
                          {manage && l.status === "ignored" && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busy}
                              onClick={() =>
                                run(async () => {
                                  await ignoreBankLine(l.id, false);
                                  return t("Line restored");
                                })
                              }
                            >
                              {t("Un-ignore")}
                            </Button>
                          )}
                        </td>
                      </tr>
                      {openLine === l.id && (
                        <tr className="border-b bg-muted/30">
                          <td colSpan={7} className="space-y-2 p-3">
                            <p className="text-sm font-medium">
                              {t("Suggestions")} — {t("remaining")} {taka(l.remaining)}
                            </p>
                            {suggestions.length === 0 && (
                              <p className="text-sm text-muted-foreground">
                                {t(
                                  "No likely book entry in the match window. It may be a bank charge/interest, or the book entry is still missing.",
                                )}
                              </p>
                            )}
                            {suggestions.map((c) => (
                              <div
                                key={`${c.source_kind}-${c.source_id}`}
                                className="flex flex-wrap items-center gap-2 text-sm"
                              >
                                <Badge>
                                  {c.score ?? 0}% · {t(confidenceLabel(c.score ?? 0))}
                                </Badge>
                                <span>
                                  {t(SOURCE_LABELS[c.source_kind] ?? c.source_kind)} — {c.label}
                                </span>
                                <span className="text-muted-foreground">
                                  {c.txn_date} · {c.method ?? ""} · {t("remaining")}{" "}
                                  {taka(c.remaining)}
                                </span>
                                {manage && (
                                  <>
                                    <Input
                                      className="w-32"
                                      type="number"
                                      placeholder={String(Math.min(l.remaining, c.remaining))}
                                      value={matchAmounts[`${l.id}-${c.source_id}`] ?? ""}
                                      onChange={(e) =>
                                        setMatchAmounts({
                                          ...matchAmounts,
                                          [`${l.id}-${c.source_id}`]: e.target.value,
                                        })
                                      }
                                    />
                                    <Button
                                      size="sm"
                                      disabled={busy}
                                      onClick={() =>
                                        run(async () => {
                                          const amt = matchAmounts[`${l.id}-${c.source_id}`];
                                          await matchBankLine({
                                            line: l.id,
                                            sourceKind: c.source_kind,
                                            sourceId: c.source_id,
                                            amount: amt ? Number(amt) : null,
                                          });
                                          setOpenLine("");
                                          return t("Matched");
                                        })
                                      }
                                    >
                                      {t("Match")}
                                    </Button>
                                  </>
                                )}
                              </div>
                            ))}
                            {manage && (
                              <div className="flex flex-wrap items-center gap-2 border-t pt-2">
                                <Select
                                  value={
                                    entryKind[l.id] ?? (l.debit > 0 ? "bank_charge" : "interest")
                                  }
                                  onValueChange={(v) => setEntryKind({ ...entryKind, [l.id]: v })}
                                >
                                  <SelectTrigger className="w-56">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {ENTRY_KINDS.filter(
                                      (k) => k.side === (l.debit > 0 ? "debit" : "credit"),
                                    ).map((k) => (
                                      <SelectItem key={k.key} value={k.key}>
                                        {t(k.label)}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={busy}
                                  onClick={() =>
                                    run(async () => {
                                      const r = await createBankEntry({
                                        line: l.id,
                                        kind:
                                          entryKind[l.id] ??
                                          (l.debit > 0 ? "bank_charge" : "interest"),
                                      });
                                      setOpenLine("");
                                      return `${t("Journal created")} ${r.voucher_no} · ${taka(r.amount)}`;
                                    })
                                  }
                                >
                                  {t("Create charge/interest entry")}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={busy}
                                  onClick={() => {
                                    const reason = window.prompt(t("Why ignore this line?"));
                                    if (!reason) return;
                                    void run(async () => {
                                      await ignoreBankLine(l.id, true, reason);
                                      setOpenLine("");
                                      return t("Line ignored");
                                    });
                                  }}
                                >
                                  {t("Ignore line")}
                                </Button>
                                <span className="text-xs text-muted-foreground">
                                  {t(
                                    "Charge/interest goes to Accounting as a journal — Daily Cash is not touched.",
                                  )}
                                </span>
                              </div>
                            )}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
              {ws.lines.length === 0 && (
                <p className="p-3 text-sm text-muted-foreground">
                  {t("No statement lines in this period yet — import a statement above.")}
                </p>
              )}
            </div>
          </Card>

          {/* ------------------------------------------------ outstanding + imports */}
          <div className="grid gap-4 lg:grid-cols-2">
            <Card className="space-y-2 p-4">
              <h3 className="font-semibold">{t("Outstanding book items")}</h3>
              <p className="text-xs text-muted-foreground">
                {t("In the books for this period, not yet seen in the statement.")}
              </p>
              {ws.outstanding_book.slice(0, 50).map((c) => (
                <div
                  key={`${c.source_kind}-${c.source_id}`}
                  className="flex flex-wrap gap-2 border-b py-1 text-sm"
                >
                  <span>{c.txn_date}</span>
                  <span>{t(SOURCE_LABELS[c.source_kind] ?? c.source_kind)}</span>
                  <span className="text-muted-foreground">{c.label}</span>
                  <span className="ml-auto">
                    {c.direction === "in" ? "+" : "−"}
                    {taka(c.remaining)}
                  </span>
                </div>
              ))}
              {ws.outstanding_book.length === 0 && (
                <p className="text-sm text-muted-foreground">{t("Nothing outstanding.")}</p>
              )}
            </Card>
            <Card className="space-y-2 p-4">
              <h3 className="font-semibold">{t("Imports")}</h3>
              {ws.imports.map((i) => (
                <div key={i.id} className="flex flex-wrap items-center gap-2 border-b py-1 text-sm">
                  <span>{i.file_name ?? i.source}</span>
                  <span className="text-muted-foreground">
                    {i.period_from ?? ""} → {i.period_to ?? ""} · {i.inserted_count} {t("lines")}
                    {i.skipped_count
                      ? ` · ${i.skipped_count} ${t("duplicates skipped")}`
                      : ""} · {i.status}
                  </span>
                  {manage && i.status === "completed" && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => {
                        const reason = window.prompt(t("Reason for voiding this import?"));
                        if (!reason) return;
                        void run(async () => {
                          await voidBankImport(i.id, reason);
                          return t("Import voided");
                        });
                      }}
                    >
                      {t("Void")}
                    </Button>
                  )}
                </div>
              ))}
              {ws.imports.length === 0 && (
                <p className="text-sm text-muted-foreground">{t("No imports yet.")}</p>
              )}
            </Card>
          </div>
        </>
      )}
      {wsQ.isLoading && selectedAccount && <p className="text-sm">{t("Loading…")}</p>}
      {wsQ.error && (
        <p className="text-sm text-destructive">
          {wsQ.error instanceof Error ? wsQ.error.message : "Failed to load"}
        </p>
      )}
    </div>
  );
}
