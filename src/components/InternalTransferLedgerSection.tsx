/**
 * Internal transfer ledger section (0112) for the Transfers page:
 * pair balances + ageing, obligations, settlements (cash/bank/bKash/
 * cheque), per-shop statement, opening balance, backfill preview and
 * transfer voucher print. Role gates here only decide which buttons
 * render; the RPCs re-check every write.
 */
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Printer } from "lucide-react";
import { toast } from "sonner";
import { taka, useBranches, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { dhakaDate } from "@/lib/date";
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  buildShopStatement,
  canAdminInternalTransfers,
  canConfirmInternalCheque,
  canManageInternalTransfers,
  canSettleInternalPair,
  canViewInternalLedger,
  fetchInternalLedger,
  fetchInternalVoucher,
  fifoPreview,
  internalBackfillApply,
  internalBackfillPreview,
  obligationCollectable,
  obligationOutstanding,
  obligationPaid,
  obligationPendingCheque,
  pairBalances,
  recordInternalOpeningBalance,
  recordInternalSettlement,
  resolveTransferException,
  setInternalChequeStatus,
  voidInternalObligation,
  voidInternalSettlement,
  type BackfillPreviewRow,
  type InternalObligation,
  type InternalVoucher,
} from "@/lib/internal-transfer-ledger";

const METHODS = ["cash", "bank", "bkash", "nagad", "rocket", "cheque", "online"] as const;
const METHOD_LABELS: Record<string, string> = {
  cash: "Cash",
  bank: "Bank transfer",
  bkash: "bKash",
  nagad: "Nagad",
  rocket: "Rocket",
  cheque: "Cheque",
  online: "Online",
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function openPrintWindow(title: string, body: string): boolean {
  const w = window.open("", "_blank", "width=800,height=900");
  if (!w) return false;
  w.document.write(
    `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
      `<style>body{font-family:system-ui,sans-serif;padding:24px;color:#111}` +
      `h1{font-size:20px}table{border-collapse:collapse;width:100%;margin:12px 0}` +
      `th,td{border:1px solid #ccc;padding:6px 8px;text-align:left;font-size:13px}` +
      `.r{text-align:right}.muted{color:#555}.sign{display:flex;justify-content:space-between;margin-top:48px}</style>` +
      `</head><body>${body}</body></html>`,
  );
  w.document.close();
  w.focus();
  w.print();
  return true;
}

export function InternalTransferLedgerSection() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const { data: branches = [] } = useBranches();
  const today = dhakaDate();
  const [shopFilter, setShopFilter] = useState("any");
  const [statementShop, setStatementShop] = useState("");
  const [busy, setBusy] = useState("");
  const [settlePair, setSettlePair] = useState<{ creditor: string; debtor: string } | null>(null);
  const [openingOpen, setOpeningOpen] = useState(false);
  const [backfillRows, setBackfillRows] = useState<BackfillPreviewRow[] | null>(null);
  const [voucher, setVoucher] = useState<InternalVoucher | null>(null);

  const visible = canViewInternalLedger(me);
  const { data, isLoading, error } = useQuery({
    queryKey: ["internal-transfer-ledger"],
    queryFn: fetchInternalLedger,
    enabled: visible,
  });

  const bname = (id: string) => branches.find((b) => b.id === id)?.name ?? id.slice(0, 8);
  const pairs = useMemo(() => (data ? pairBalances(data, today) : []), [data, today]);
  const shownPairs = pairs.filter(
    (p) =>
      shopFilter === "any" ||
      p.creditor_branch_id === shopFilter ||
      p.debtor_branch_id === shopFilter,
  );
  const obligations = useMemo(() => {
    const rows = [...(data?.obligations ?? [])].sort((a, b) =>
      b.created_at.localeCompare(a.created_at),
    );
    return rows.filter(
      (o) =>
        shopFilter === "any" ||
        o.creditor_branch_id === shopFilter ||
        o.debtor_branch_id === shopFilter,
    );
  }, [data, shopFilter]);
  const settlements = useMemo(() => {
    const rows = [...(data?.settlements ?? [])].sort((a, b) =>
      b.created_at.localeCompare(a.created_at),
    );
    return rows.filter(
      (s) =>
        shopFilter === "any" ||
        s.creditor_branch_id === shopFilter ||
        s.debtor_branch_id === shopFilter,
    );
  }, [data, shopFilter]);
  const statementBranch = statementShop || me?.branch_id || branches[0]?.id || "";
  const statement = useMemo(
    () => (data && statementBranch ? buildShopStatement(statementBranch, data, bname) : []),
    // bname is derived from branches; statementBranch/data cover changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, statementBranch, branches],
  );

  if (!visible) return null;

  async function run(key: string, action: () => Promise<unknown>, ok: string) {
    setBusy(key);
    try {
      await action();
      toast.success(t(ok));
      await qc.invalidateQueries({ queryKey: ["internal-transfer-ledger"] });
      await qc.invalidateQueries({ queryKey: ["transfers"] });
      await qc.invalidateQueries({ queryKey: ["inventory"] });
      return true;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy("");
    }
  }

  async function showVoucher(obligation: InternalObligation) {
    try {
      setVoucher(await fetchInternalVoucher(obligation.id));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  }

  function printVoucher(v: InternalVoucher) {
    const o = v.obligation;
    const lines = v.lines
      .map(
        (l) =>
          `<tr><td>${escapeHtml(l.product_label ?? "")}</td>` +
          `<td>${escapeHtml(l.imei ?? "")}${l.imei2 ? ` / ${escapeHtml(l.imei2)}` : ""}</td>` +
          `<td class="r">${l.qty}</td>` +
          `<td class="r">${l.unit_cost === null ? "—" : escapeHtml(taka(l.unit_cost))}</td>` +
          `<td class="r">${l.line_amount === null ? "—" : escapeHtml(taka(l.line_amount))}</td>` +
          `<td>${escapeHtml(l.exception_status === "none" ? "" : l.exception_status)}${l.included_in_amount ? "" : " (excluded)"}</td></tr>`,
      )
      .join("");
    const body =
      `<h1>${escapeHtml(t("Internal transfer voucher"))} ${escapeHtml(o.voucher_no)}</h1>` +
      `<p class="muted">${escapeHtml(v.creditor_name ?? "")} → ${escapeHtml(v.debtor_name ?? "")}` +
      `${v.transfer_no ? ` · ${escapeHtml(v.transfer_no)}` : ""} · ${escapeHtml(o.status)}</p>` +
      `<table><tr><th>${escapeHtml(t("Product"))}</th><th>IMEI</th><th class="r">${escapeHtml(t("Qty"))}</th>` +
      `<th class="r">${escapeHtml(t("Unit cost"))}</th><th class="r">${escapeHtml(t("Amount"))}</th><th>${escapeHtml(t("Exception"))}</th></tr>${lines}</table>` +
      `<table>` +
      `<tr><th>${escapeHtml(t("Total payable"))}</th><td class="r">${escapeHtml(taka(o.amount))}</td></tr>` +
      `<tr><th>${escapeHtml(t("Paid"))}</th><td class="r">${escapeHtml(taka(v.paid))}</td></tr>` +
      `<tr><th>${escapeHtml(t("Pending cheque"))}</th><td class="r">${escapeHtml(taka(v.pending_cheque))}</td></tr>` +
      `<tr><th>${escapeHtml(t("Outstanding"))}</th><td class="r">${escapeHtml(taka(v.outstanding))}</td></tr></table>` +
      `<div class="sign"><span>${escapeHtml(t("Sent by"))} ______________</span>` +
      `<span>${escapeHtml(t("Received by"))} ______________</span></div>`;
    if (!openPrintWindow(t("Internal transfer voucher"), body))
      toast.error(t("Allow pop-ups to print"));
  }

  function printStatement() {
    const rows = statement
      .map(
        (r) =>
          `<tr><td>${escapeHtml(r.date)}</td><td>${escapeHtml(r.voucher_no)}</td>` +
          `<td>${escapeHtml(r.description)}</td>` +
          `<td class="r">${r.debit ? escapeHtml(taka(r.debit)) : ""}</td>` +
          `<td class="r">${r.credit ? escapeHtml(taka(r.credit)) : ""}</td>` +
          `<td class="r">${escapeHtml(taka(r.balance))}</td></tr>`,
      )
      .join("");
    const body =
      `<h1>${escapeHtml(t("Internal transfer statement"))} — ${escapeHtml(bname(statementBranch))}</h1>` +
      `<table><tr><th>${escapeHtml(t("Date"))}</th><th>${escapeHtml(t("Voucher"))}</th><th>${escapeHtml(t("Description"))}</th>` +
      `<th class="r">${escapeHtml(t("Debit"))}</th><th class="r">${escapeHtml(t("Credit"))}</th><th class="r">${escapeHtml(t("Balance"))}</th></tr>${rows}</table>`;
    if (!openPrintWindow(t("Internal transfer statement"), body))
      toast.error(t("Allow pop-ups to print"));
  }

  const canManage = !!me && canManageInternalTransfers(me.roles);
  const canAdmin = !!me && canAdminInternalTransfers(me.roles);
  const isSuper = !!me && me.roles.includes("super_admin");
  const canResolve =
    !!me && me.roles.some((r) => ["super_admin", "dealer_admin", "dealer_manager"].includes(r));

  return (
    <div className="mt-6 space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">{t("Internal transfer ledger")}</h2>
        <Select value={shopFilter} onValueChange={setShopFilter}>
          <SelectTrigger className="w-48 bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any">{t("All shops")}</SelectItem>
            {branches.map((b) => (
              <SelectItem key={b.id} value={b.id}>
                {b.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="ml-auto flex flex-wrap gap-2">
          {canAdmin && (
            <Button variant="outline" size="sm" onClick={() => setOpeningOpen(true)}>
              {t("Opening internal balance")}
            </Button>
          )}
          {canManage && (
            <Button
              variant="outline"
              size="sm"
              disabled={busy === "backfill-preview"}
              onClick={() =>
                void run(
                  "backfill-preview",
                  async () => setBackfillRows((await internalBackfillPreview()).rows),
                  "Backfill preview ready",
                )
              }
            >
              {t("Backfill preview")}
            </Button>
          )}
        </div>
      </div>
      <p className="text-sm text-muted-foreground">
        {t(
          "Stock sent from the dealer house (or another shop) becomes that shop's payable at cost price when it is received. Settling it moves cash between the two branches; it is never sales income.",
        )}
      </p>
      {isLoading && <Card className="p-4 text-sm">{t("Loading…")}</Card>}
      {error && (
        <Card className="p-4 text-sm text-destructive">
          {error instanceof Error ? error.message : String(error)}
        </Card>
      )}

      {data && (
        <>
          <Card>
            <div className="border-b px-4 py-2 font-medium">{t("Balances and ageing")}</div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Receivable by")}</TableHead>
                  <TableHead>{t("Payable by")}</TableHead>
                  <TableHead className="text-right">{t("Outstanding")}</TableHead>
                  <TableHead className="text-right">{t("Pending cheque")}</TableHead>
                  <TableHead className="text-right">{t("In transit")}</TableHead>
                  <TableHead className="text-right">{t("Advance")}</TableHead>
                  <TableHead className="text-right">0–30</TableHead>
                  <TableHead className="text-right">31–60</TableHead>
                  <TableHead className="text-right">61–90</TableHead>
                  <TableHead className="text-right">90+</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {shownPairs.map((p) => (
                  <TableRow key={`${p.creditor_branch_id}|${p.debtor_branch_id}`}>
                    <TableCell>{bname(p.creditor_branch_id)}</TableCell>
                    <TableCell>{bname(p.debtor_branch_id)}</TableCell>
                    <TableCell className="text-right font-medium">{taka(p.outstanding)}</TableCell>
                    <TableCell className="text-right">{taka(p.pending_cheque)}</TableCell>
                    <TableCell className="text-right">{taka(p.in_transit_value)}</TableCell>
                    <TableCell className="text-right">{taka(p.advance)}</TableCell>
                    <TableCell className="text-right">{taka(p.ageing.bucket_0_30)}</TableCell>
                    <TableCell className="text-right">{taka(p.ageing.bucket_31_60)}</TableCell>
                    <TableCell className="text-right">{taka(p.ageing.bucket_61_90)}</TableCell>
                    <TableCell className="text-right">{taka(p.ageing.bucket_90_plus)}</TableCell>
                    <TableCell className="text-right">
                      {canSettleInternalPair(me, p.debtor_branch_id) && (
                        <Button
                          size="sm"
                          onClick={() =>
                            setSettlePair({
                              creditor: p.creditor_branch_id,
                              debtor: p.debtor_branch_id,
                            })
                          }
                        >
                          {t("Settle")}
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
                {shownPairs.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={11} className="py-6 text-center text-muted-foreground">
                      {t("No internal balances yet.")}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </Card>

          <Card>
            <div className="border-b px-4 py-2 font-medium">{t("Obligations")}</div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Voucher")}</TableHead>
                  <TableHead>{t("From → To")}</TableHead>
                  <TableHead>{t("Type")}</TableHead>
                  <TableHead>{t("Date")}</TableHead>
                  <TableHead>{t("Status")}</TableHead>
                  <TableHead className="text-right">{t("Amount")}</TableHead>
                  <TableHead className="text-right">{t("Paid")}</TableHead>
                  <TableHead className="text-right">{t("Outstanding")}</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {obligations.slice(0, 200).map((o) => (
                  <TableRow key={o.id}>
                    <TableCell className="font-mono text-xs">{o.voucher_no}</TableCell>
                    <TableCell>
                      {bname(o.creditor_branch_id)} → {bname(o.debtor_branch_id)}
                    </TableCell>
                    <TableCell>{t(o.kind)}</TableCell>
                    <TableCell>{o.entry_date ?? o.dispatch_date}</TableCell>
                    <TableCell>
                      <Badge variant="outline">{t(o.status.replace("_", " "))}</Badge>
                    </TableCell>
                    <TableCell className="text-right">{taka(o.amount)}</TableCell>
                    <TableCell className="text-right">{taka(obligationPaid(o.id, data))}</TableCell>
                    <TableCell className="text-right font-medium">
                      {taka(obligationOutstanding(o, data))}
                      {obligationPendingCheque(o.id, data) > 0 && (
                        <span className="block text-xs text-muted-foreground">
                          {t("cheque")} {taka(obligationPendingCheque(o.id, data))}
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <Button size="sm" variant="ghost" onClick={() => void showVoucher(o)}>
                        <Printer className="mr-1 h-4 w-4" /> {t("Voucher")}
                      </Button>
                      {canAdmin &&
                        o.status === "open" &&
                        (o.kind === "opening" || o.kind === "adjustment") && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy === `void-ob:${o.id}`}
                            onClick={() => {
                              const reason = window.prompt(t("Reason for voiding"));
                              if (!reason?.trim()) return;
                              void run(
                                `void-ob:${o.id}`,
                                () => voidInternalObligation(o.id, reason.trim()),
                                "Obligation voided",
                              );
                            }}
                          >
                            {t("Void")}
                          </Button>
                        )}
                    </TableCell>
                  </TableRow>
                ))}
                {obligations.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={9} className="py-6 text-center text-muted-foreground">
                      {t("No obligations yet.")}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </Card>

          <Card>
            <div className="border-b px-4 py-2 font-medium">{t("Settlements")}</div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Voucher")}</TableHead>
                  <TableHead>{t("Paid by → Received by")}</TableHead>
                  <TableHead>{t("Method")}</TableHead>
                  <TableHead>{t("Date")}</TableHead>
                  <TableHead>{t("Status")}</TableHead>
                  <TableHead className="text-right">{t("Amount")}</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {settlements.slice(0, 200).map((s) => (
                  <TableRow key={s.id}>
                    <TableCell className="font-mono text-xs">{s.voucher_no}</TableCell>
                    <TableCell>
                      {bname(s.debtor_branch_id)} → {bname(s.creditor_branch_id)}
                    </TableCell>
                    <TableCell>
                      {t(METHOD_LABELS[s.method] ?? s.method)}
                      {s.cheque_no ? ` ${s.cheque_no}` : ""}
                    </TableCell>
                    <TableCell>{s.cleared_on ?? s.settled_on}</TableCell>
                    <TableCell>
                      <Badge variant="outline">{t(s.status)}</Badge>
                    </TableCell>
                    <TableCell className="text-right font-medium">{taka(s.amount)}</TableCell>
                    <TableCell className="text-right">
                      {s.status === "pending" &&
                        canConfirmInternalCheque(me, s.creditor_branch_id) && (
                          <>
                            <Button
                              size="sm"
                              disabled={busy === `cheque:${s.id}`}
                              onClick={() =>
                                void run(
                                  `cheque:${s.id}`,
                                  () => setInternalChequeStatus(s.id, "cleared"),
                                  "Cheque cleared",
                                )
                              }
                            >
                              {t("Clear cheque")}
                            </Button>{" "}
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busy === `cheque:${s.id}`}
                              onClick={() => {
                                const reason = window.prompt(t("Bounce reason (optional)"));
                                void run(
                                  `cheque:${s.id}`,
                                  () =>
                                    setInternalChequeStatus(s.id, "bounced", reason ?? undefined),
                                  "Cheque bounced",
                                );
                              }}
                            >
                              {t("Bounce")}
                            </Button>
                          </>
                        )}
                      {canManage && (s.status === "cleared" || s.status === "pending") && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy === `void-st:${s.id}`}
                          onClick={() => {
                            const reason = window.prompt(t("Reason for voiding"));
                            if (!reason?.trim()) return;
                            void run(
                              `void-st:${s.id}`,
                              () => voidInternalSettlement(s.id, reason.trim()),
                              "Settlement voided",
                            );
                          }}
                        >
                          {t("Void")}
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
                {settlements.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={7} className="py-6 text-center text-muted-foreground">
                      {t("No settlements yet.")}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </Card>

          <Card>
            <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
              <span className="font-medium">{t("Shop statement")}</span>
              <Select value={statementBranch} onValueChange={setStatementShop}>
                <SelectTrigger className="w-48 bg-card">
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
              <Button size="sm" variant="outline" onClick={printStatement}>
                <Printer className="mr-1 h-4 w-4" /> {t("Print")}
              </Button>
            </div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Date")}</TableHead>
                  <TableHead>{t("Voucher")}</TableHead>
                  <TableHead>{t("Description")}</TableHead>
                  <TableHead className="text-right">{t("Debit")}</TableHead>
                  <TableHead className="text-right">{t("Credit")}</TableHead>
                  <TableHead className="text-right">{t("Balance")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {statement.map((r, i) => (
                  <TableRow key={`${r.voucher_no}-${i}`}>
                    <TableCell>{r.date}</TableCell>
                    <TableCell className="font-mono text-xs">{r.voucher_no}</TableCell>
                    <TableCell>
                      {r.description}
                      {r.status !== "open" && r.status !== "cleared" && (
                        <span className="ml-2 text-xs text-muted-foreground">
                          ({t(r.status.replace("_", " "))})
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="text-right">{r.debit ? taka(r.debit) : ""}</TableCell>
                    <TableCell className="text-right">{r.credit ? taka(r.credit) : ""}</TableCell>
                    <TableCell className="text-right font-medium">{taka(r.balance)}</TableCell>
                  </TableRow>
                ))}
                {statement.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="py-6 text-center text-muted-foreground">
                      {t("No statement rows for this shop yet.")}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </Card>
        </>
      )}

      {settlePair && data && (
        <SettleDialog
          creditor={settlePair.creditor}
          debtor={settlePair.debtor}
          bname={bname}
          obligations={data.obligations.filter(
            (o) =>
              o.creditor_branch_id === settlePair.creditor &&
              o.debtor_branch_id === settlePair.debtor,
          )}
          data={data}
          onClose={() => setSettlePair(null)}
          onDone={async () => {
            setSettlePair(null);
            await qc.invalidateQueries({ queryKey: ["internal-transfer-ledger"] });
          }}
        />
      )}
      {openingOpen && (
        <OpeningDialog
          branches={branches}
          onClose={() => setOpeningOpen(false)}
          onDone={async () => {
            setOpeningOpen(false);
            await qc.invalidateQueries({ queryKey: ["internal-transfer-ledger"] });
          }}
        />
      )}
      {backfillRows && (
        <BackfillDialog
          rows={backfillRows}
          bname={bname}
          isSuper={isSuper}
          onClose={() => setBackfillRows(null)}
          onDone={async () => {
            setBackfillRows(null);
            await qc.invalidateQueries({ queryKey: ["internal-transfer-ledger"] });
          }}
        />
      )}
      {voucher && (
        <Dialog open onOpenChange={() => setVoucher(null)}>
          <DialogContent className="max-w-3xl">
            <DialogHeader>
              <DialogTitle>
                {t("Internal transfer voucher")} {voucher.obligation.voucher_no}
              </DialogTitle>
              <DialogDescription>
                {voucher.creditor_name} → {voucher.debtor_name}
                {voucher.transfer_no ? ` · ${voucher.transfer_no}` : ""} ·{" "}
                {t(voucher.obligation.status.replace("_", " "))}
              </DialogDescription>
            </DialogHeader>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Product")}</TableHead>
                  <TableHead>IMEI</TableHead>
                  <TableHead className="text-right">{t("Qty")}</TableHead>
                  <TableHead className="text-right">{t("Unit cost")}</TableHead>
                  <TableHead className="text-right">{t("Amount")}</TableHead>
                  <TableHead>{t("Exception")}</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {voucher.lines.map((l) => (
                  <TableRow key={l.id}>
                    <TableCell>{l.product_label ?? ""}</TableCell>
                    <TableCell className="font-mono text-xs">
                      {l.imei ?? ""}
                      {l.imei2 ? ` / ${l.imei2}` : ""}
                    </TableCell>
                    <TableCell className="text-right">{l.qty}</TableCell>
                    <TableCell className="text-right">
                      {l.unit_cost === null ? "—" : taka(l.unit_cost)}
                    </TableCell>
                    <TableCell className="text-right">
                      {l.line_amount === null ? "—" : taka(l.line_amount)}
                    </TableCell>
                    <TableCell>
                      {l.exception_status !== "none" && (
                        <Badge variant="outline">
                          {t(l.exception_status)}
                          {l.resolution ? ` · ${t(l.resolution)}` : ""}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      {canResolve && l.exception_status !== "none" && !l.resolution && (
                        <Select
                          onValueChange={(resolution) => {
                            const reason = window.prompt(t("Reason"));
                            if (!reason?.trim()) return;
                            void run(
                              `resolve:${l.id}`,
                              async () => {
                                await resolveTransferException(
                                  l.id,
                                  resolution as
                                    "charged" | "returned_to_source" | "written_off" | "found",
                                  reason.trim(),
                                );
                                setVoucher(await fetchInternalVoucher(voucher.obligation.id));
                              },
                              "Exception resolved",
                            );
                          }}
                        >
                          <SelectTrigger className="w-40">
                            <SelectValue placeholder={t("Resolve")} />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="charged">{t("Charge the shop")}</SelectItem>
                            {l.exception_status === "damaged" && (
                              <SelectItem value="returned_to_source">
                                {t("Return to source")}
                              </SelectItem>
                            )}
                            {l.exception_status === "lost" && (
                              <SelectItem value="found">{t("Found — back to source")}</SelectItem>
                            )}
                            <SelectItem value="written_off">{t("Write off")}</SelectItem>
                          </SelectContent>
                        </Select>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <div className="flex flex-wrap items-center gap-4 text-sm">
              <span>
                {t("Total payable")}: <b>{taka(voucher.obligation.amount)}</b>
              </span>
              <span>
                {t("Paid")}: <b>{taka(voucher.paid)}</b>
              </span>
              <span>
                {t("Outstanding")}: <b>{taka(voucher.outstanding)}</b>
              </span>
              <Button className="ml-auto" onClick={() => printVoucher(voucher)}>
                <Printer className="mr-1 h-4 w-4" /> {t("Print voucher")}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

function SettleDialog({
  creditor,
  debtor,
  bname,
  obligations,
  data,
  onClose,
  onDone,
}: {
  creditor: string;
  debtor: string;
  bname: (id: string) => string;
  obligations: InternalObligation[];
  data: Parameters<typeof fifoPreview>[1];
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const { t } = useT();
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<string>("cash");
  const [date, setDate] = useState(dhakaDate());
  const [reference, setReference] = useState("");
  const [chequeNo, setChequeNo] = useState("");
  const [chequeDate, setChequeDate] = useState("");
  const [busy, setBusy] = useState(false);
  const value = Number(amount) || 0;
  const preview = fifoPreview(obligations, data, value);
  const collectable = obligations.reduce((s, o) => s + obligationCollectable(o, data), 0);

  async function submit() {
    setBusy(true);
    try {
      const result = await recordInternalSettlement({
        creditor,
        debtor,
        amount: value,
        method,
        date,
        reference,
        chequeNo,
        chequeDate,
      });
      toast.success(
        result.status === "pending" ? t("Cheque recorded as pending") : t("Settlement recorded"),
      );
      await onDone();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("Settle internal balance")}</DialogTitle>
          <DialogDescription>
            {bname(debtor)} → {bname(creditor)} · {t("Collectable now")}: {taka(collectable)}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <Label>{t("Amount (৳)")}</Label>
              <Input
                type="number"
                min="0"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label>{t("Method")}</Label>
              <Select value={method} onValueChange={setMethod}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {METHODS.map((m) => (
                    <SelectItem key={m} value={m}>
                      {t(METHOD_LABELS[m] ?? m)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>{t("Date")}</Label>
              <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label>{t("Reference (optional)")}</Label>
              <Input value={reference} onChange={(e) => setReference(e.target.value)} />
            </div>
            {method === "cheque" && (
              <>
                <div className="space-y-1">
                  <Label>{t("Cheque number")}</Label>
                  <Input value={chequeNo} onChange={(e) => setChequeNo(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label>{t("Cheque date")}</Label>
                  <Input
                    type="date"
                    value={chequeDate}
                    onChange={(e) => setChequeDate(e.target.value)}
                  />
                </div>
              </>
            )}
          </div>
          {value > 0 && (
            <div className="rounded-md border p-3 text-sm">
              <div className="font-medium">{t("Oldest first (FIFO)")}</div>
              {preview.allocations.map((a) => (
                <div key={a.obligation_id} className="flex justify-between">
                  <span className="font-mono text-xs">{a.voucher_no}</span>
                  <span>{taka(a.amount)}</span>
                </div>
              ))}
              {preview.advance > 0 && (
                <div className="flex justify-between text-muted-foreground">
                  <span>{t("Advance for next transfer")}</span>
                  <span>{taka(preview.advance)}</span>
                </div>
              )}
            </div>
          )}
          <Button
            className="w-full"
            disabled={busy || value <= 0 || (method === "cheque" && !chequeNo.trim())}
            onClick={() => void submit()}
          >
            {t("Record settlement")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function OpeningDialog({
  branches,
  onClose,
  onDone,
}: {
  branches: { id: string; name: string }[];
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const { t } = useT();
  const [creditor, setCreditor] = useState("");
  const [debtor, setDebtor] = useState("");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(dhakaDate());
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit() {
    setBusy(true);
    try {
      await recordInternalOpeningBalance({
        creditor,
        debtor,
        amount: Number(amount) || 0,
        date,
        note: note.trim(),
      });
      toast.success(t("Opening internal balance recorded"));
      await onDone();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const branchSelect = (
    label: string,
    value: string,
    onChange: (v: string) => void,
    exclude: string,
  ) => (
    <div className="space-y-1">
      <Label>{label}</Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger>
          <SelectValue placeholder={t("Choose shop")} />
        </SelectTrigger>
        <SelectContent>
          {branches
            .filter((b) => b.id !== exclude)
            .map((b) => (
              <SelectItem key={b.id} value={b.id}>
                {b.name}
              </SelectItem>
            ))}
        </SelectContent>
      </Select>
    </div>
  );

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("Opening internal balance")}</DialogTitle>
          <DialogDescription>
            {t(
              "For stock already sent before this ledger started. This is entered by hand — old transfers never become debt automatically.",
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2">
            {branchSelect(t("Receivable by"), creditor, setCreditor, debtor)}
            {branchSelect(t("Payable by"), debtor, setDebtor, creditor)}
            <div className="space-y-1">
              <Label>{t("Amount (৳)")}</Label>
              <Input
                type="number"
                min="0"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label>{t("Date")}</Label>
              <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </div>
          </div>
          <div className="space-y-1">
            <Label>{t("Note")}</Label>
            <Input value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
          <Button
            className="w-full"
            disabled={busy || !creditor || !debtor || !(Number(amount) > 0) || !note.trim()}
            onClick={() => void submit()}
          >
            {t("Record opening balance")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function BackfillDialog({
  rows,
  bname,
  isSuper,
  onClose,
  onDone,
}: {
  rows: BackfillPreviewRow[];
  bname: (id: string) => string;
  isSuper: boolean;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const { t } = useT();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const total = rows
    .filter((r) => selected.has(r.source_id))
    .reduce((s, r) => s + Number(r.amount), 0);

  async function apply() {
    setBusy(true);
    try {
      const result = await internalBackfillApply([...selected], reason.trim());
      toast.success(`${t("Backfill applied")}: ${result.created} · ${taka(result.total)}`);
      await onDone();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t("Backfill preview")}</DialogTitle>
          <DialogDescription>
            {t(
              "Old received transfers with no ledger entry, valued at today's cost. Nothing is owed until Super Admin applies selected rows; the entry date will be today.",
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-80 overflow-y-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead />
                <TableHead>{t("Reference")}</TableHead>
                <TableHead>{t("From → To")}</TableHead>
                <TableHead>{t("Date")}</TableHead>
                <TableHead className="text-right">{t("Qty")}</TableHead>
                <TableHead className="text-right">{t("Amount")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.source_id}>
                  <TableCell>
                    <input
                      type="checkbox"
                      checked={selected.has(r.source_id)}
                      onChange={(e) =>
                        setSelected((prev) => {
                          const next = new Set(prev);
                          if (e.target.checked) next.add(r.source_id);
                          else next.delete(r.source_id);
                          return next;
                        })
                      }
                    />
                  </TableCell>
                  <TableCell className="font-mono text-xs">{r.reference}</TableCell>
                  <TableCell>
                    {bname(r.creditor_branch_id)} → {bname(r.debtor_branch_id)}
                  </TableCell>
                  <TableCell>{r.on_date}</TableCell>
                  <TableCell className="text-right">{r.qty}</TableCell>
                  <TableCell className="text-right">{taka(r.amount)}</TableCell>
                </TableRow>
              ))}
              {rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} className="py-6 text-center text-muted-foreground">
                    {t("No old transfers without a ledger entry.")}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        {isSuper && rows.length > 0 && (
          <div className="space-y-2">
            <Input
              placeholder={t("Reason for backfill")}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
            <Button
              className="w-full"
              disabled={busy || selected.size === 0 || !reason.trim()}
              onClick={() => void apply()}
            >
              {t("Apply selected")} ({selected.size} · {taka(total)})
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
