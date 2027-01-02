/**
 * Dealer House 360 Phase 5-7 — supplier detail: profile, opening
 * payable, ledger/statement, payment/advance/rebate/credit-note,
 * cheque clear/bounce, payable ageing, voucher print/WhatsApp.
 * Writes go through migration 0094 RPCs; UI gates only show buttons.
 */
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MessageCircle, Printer } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
import { taka, useBranches } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { invalidateMoneyQueries } from "@/lib/query-invalidation";
import { EntryDateField } from "@/components/EntryDateField";
import { applyEntryDate } from "@/lib/entry-date";
import {
  SUPPLIER_KIND_LABELS,
  SUPPLIER_METHODS,
  SUPPLIER_METHOD_LABELS,
  advanceBalance,
  applySupplierAdvance,
  canManageSuppliers,
  deleteSupplierEntry,
  fetchLegacyPayments,
  fetchSupplierAllocations,
  fetchSupplierEntries,
  fetchSupplierLedger,
  fetchSupplierPurchases,
  isSuperAdminRole,
  num,
  payableAgeing,
  recordSupplierEntry,
  setSupplierChequeStatus,
  setSupplierOpening,
  statementRows,
  supplierBalance,
  updateSupplierEntry,
  upsertSupplier,
  validateEntryInput,
  voucherText,
  whatsappLink,
  type Supplier,
  type SupplierEntry,
} from "@/lib/supplier-accounts";

const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
function openPrintWindow(title: string, body: string): boolean {
  const w = window.open("", "_blank", "width=800,height=900");
  if (!w) return false;
  w.document.write(
    `<html><head><title>${escapeHtml(title)}</title><style>
     body{font-family:sans-serif;padding:24px}table{width:100%;border-collapse:collapse}
     td,th{border:1px solid #ccc;padding:6px;text-align:left}.r{text-align:right}
     </style></head><body>${body}</body></html>`,
  );
  w.document.close();
  setTimeout(() => w.print(), 250);
  return true;
}

export function SupplierAccountsSection({
  suppliers,
  branch,
  roles,
}: {
  suppliers: Supplier[];
  branch: string;
  roles: string[];
}) {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: branches = [] } = useBranches();
  const manage = canManageSuppliers(roles);
  const superAdmin = isSuperAdminRole(roles);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState("");
  const [entryForm, setEntryForm] = useState<null | {
    kind: string;
    edit: SupplierEntry | null;
  }>(null);
  const [openingOpen, setOpeningOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [lastVoucher, setLastVoucher] = useState<{
    title: string;
    text: string;
    phone: string | null;
  } | null>(null);

  const entriesQ = useQuery({
    queryKey: ["supplier-entries"],
    queryFn: fetchSupplierEntries,
    retry: false,
  });
  const allocQ = useQuery({
    queryKey: ["supplier-allocations"],
    queryFn: fetchSupplierAllocations,
    retry: false,
  });
  const purchasesQ = useQuery({
    queryKey: ["supplier-purchases-all"],
    queryFn: fetchSupplierPurchases,
    retry: false,
  });
  const legacyQ = useQuery({
    queryKey: ["supplier-legacy-payments"],
    queryFn: fetchLegacyPayments,
    retry: false,
  });
  const supplier = suppliers.find((s) => s.id === selected) ?? null;
  const ledgerQ = useQuery({
    queryKey: ["supplier-ledger", selected],
    queryFn: () => fetchSupplierLedger(selected),
    enabled: !!selected,
    retry: false,
  });

  const entries = entriesQ.data ?? [];
  const allocations = allocQ.data ?? [];
  const purchases = purchasesQ.data ?? [];
  const legacy = legacyQ.data ?? [];
  const purchaseSupplier = useMemo(
    () => new Map(purchases.map((p) => [p.id, p.supplier_id])),
    [purchases],
  );
  const legacyOf = (supplierId: string) =>
    legacy
      .filter(
        (l) =>
          !l.supplier_entry_id &&
          purchaseSupplier.get(l.purchase_id) === supplierId &&
          num(l.amount) > 0,
      )
      .reduce((s, l) => s + num(l.amount), 0);
  const balanceOf = (supplierId: string) =>
    supplierBalance({
      purchases: purchases.filter((p) => p.supplier_id === supplierId),
      entries: entries.filter((e) => e.supplier_id === supplierId),
      legacyPayments: legacyOf(supplierId),
    });
  const totalPayable = suppliers.reduce((s, x) => s + Math.max(balanceOf(x.id), 0), 0);
  const totalAdvance = suppliers.reduce(
    (s, x) =>
      s +
      advanceBalance(
        entries.filter((e) => e.supplier_id === x.id),
        allocations,
      ),
    0,
  );
  const pendingCheques = entries.filter((e) => e.status === "pending");
  const ageingOf = (supplierId: string) => {
    const opening = entries.find((e) => e.supplier_id === supplierId && e.kind === "opening");
    const openingAllocated = allocations
      .filter(
        (a) =>
          a.allocation_type === "opening" &&
          entries.some((e) => e.id === a.entry_id && e.status === "cleared"),
      )
      .reduce((s, a) => s + num(a.amount), 0);
    return payableAgeing({
      purchases: purchases.filter((p) => p.supplier_id === supplierId),
      openingUnpaid: Math.max(num(opening?.amount) - openingAllocated, 0),
      today: today(),
    });
  };
  const overdueTotal = suppliers.reduce((s, x) => {
    const a = ageingOf(x.id);
    return s + a.d1_7 + a.d8_15 + a.d16_30 + a.d30p;
  }, 0);

  async function run(key: string, action: () => Promise<unknown>, ok: string) {
    setBusy(key);
    try {
      await action();
      toast.success(t(ok));
      await invalidateMoneyQueries(qc);
      await qc.invalidateQueries({
        predicate: (q) => String(q.queryKey[0]).startsWith("supplier"),
      });
      return true;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy("");
    }
  }

  const statement = statementRows(ledgerQ.data ?? []);
  const supplierEntries = entries
    .filter((e) => e.supplier_id === selected)
    .sort((a, b) => (a.entry_date < b.entry_date ? 1 : -1));

  return (
    <div className="mt-4 space-y-4">
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        {[
          { label: "Total payable", value: taka(totalPayable), danger: false },
          { label: "Overdue payable", value: taka(overdueTotal), danger: overdueTotal > 0 },
          { label: "Advance / credit balance", value: taka(totalAdvance), danger: false },
          {
            label: "Pending cheques",
            value: `${pendingCheques.length} · ${taka(pendingCheques.reduce((s, e) => s + num(e.amount), 0))}`,
            danger: false,
          },
        ].map((c) => (
          <Card key={c.label} className="p-4">
            <p className="text-xs text-muted-foreground">{t(c.label)}</p>
            <p className={`text-xl font-bold ${c.danger ? "text-destructive" : ""}`}>{c.value}</p>
          </Card>
        ))}
      </div>

      {lastVoucher && (
        <Card className="flex flex-wrap items-center gap-2 border-green-600/40 bg-green-600/10 p-4">
          <p className="mr-auto font-medium">{lastVoucher.title}</p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              if (
                !openPrintWindow(
                  lastVoucher.title,
                  `<h2>${escapeHtml(lastVoucher.title)}</h2><pre>${escapeHtml(lastVoucher.text)}</pre>`,
                )
              )
                toast.error(t("Allow pop-ups to print"));
            }}
          >
            <Printer className="mr-1 h-4 w-4" /> {t("Print voucher")}
          </Button>
          {whatsappLink(lastVoucher.phone, lastVoucher.text) && (
            <Button size="sm" variant="outline" asChild>
              <a
                href={whatsappLink(lastVoucher.phone, lastVoucher.text)!}
                target="_blank"
                rel="noreferrer"
              >
                <MessageCircle className="mr-1 h-4 w-4" /> WhatsApp
              </a>
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => setLastVoucher(null)}>
            {t("Close")}
          </Button>
        </Card>
      )}

      <Card className="p-4">
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-56 flex-1 space-y-1">
            <Label>{t("Supplier detail")}</Label>
            <Select value={selected} onValueChange={setSelected}>
              <SelectTrigger>
                <SelectValue placeholder={t("Select a supplier")} />
              </SelectTrigger>
              <SelectContent>
                {suppliers.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.name} · {taka(balanceOf(s.id))}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {supplier && manage && (
            <>
              <Button onClick={() => setEntryForm({ kind: "payment", edit: null })}>
                {t("Record payment")}
              </Button>
              <Button
                variant="outline"
                onClick={() => setEntryForm({ kind: "advance", edit: null })}
              >
                {t("Advance payment")}
              </Button>
              <Button
                variant="outline"
                onClick={() => setEntryForm({ kind: "rebate", edit: null })}
              >
                {t("Rebate / credit note")}
              </Button>
              <Button variant="outline" onClick={() => setOpeningOpen(true)}>
                {t("Opening payable")}
              </Button>
              <Button variant="outline" onClick={() => setProfileOpen(true)}>
                {t("Supplier profile")}
              </Button>
              <Button
                variant="outline"
                disabled={busy === "apply-advance"}
                onClick={() =>
                  void run(
                    "apply-advance",
                    () => applySupplierAdvance(supplier.id),
                    "Advance applied to dues",
                  )
                }
              >
                {t("Apply advance")}
              </Button>
            </>
          )}
        </div>
        {supplier && (
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
            <span>
              {t("Balance payable")}:{" "}
              <b className="text-foreground">{taka(balanceOf(supplier.id))}</b>
            </span>
            <span>
              {t("Advance / credit balance")}:{" "}
              {taka(
                advanceBalance(
                  entries.filter((e) => e.supplier_id === supplier.id),
                  allocations,
                ),
              )}
            </span>
            {supplier.company && <span>{supplier.company}</span>}
            {supplier.contact_person && <span>{supplier.contact_person}</span>}
            {supplier.phone && <a href={`tel:${supplier.phone}`}>{supplier.phone}</a>}
            <span>
              {t("Credit days")}: {supplier.credit_days} · {t("Credit limit")}:{" "}
              {taka(num(supplier.credit_limit))}
            </span>
            {!supplier.is_active && <Badge variant="destructive">{t("Inactive")}</Badge>}
          </div>
        )}
      </Card>

      <Card className="overflow-x-auto p-4">
        <h3 className="mb-2 font-semibold">{t("Payable ageing")}</h3>
        <Table className="min-w-[720px]">
          <TableHeader>
            <TableRow>
              <TableHead>{t("Supplier")}</TableHead>
              <TableHead className="text-right">{t("Current")}</TableHead>
              <TableHead className="text-right">1–7</TableHead>
              <TableHead className="text-right">8–15</TableHead>
              <TableHead className="text-right">16–30</TableHead>
              <TableHead className="text-right">30+</TableHead>
              <TableHead className="text-right">{t("Total due")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {suppliers.map((s) => {
              const a = ageingOf(s.id);
              return (
                <TableRow key={s.id}>
                  <TableCell>
                    <button
                      className="font-medium underline-offset-2 hover:underline"
                      onClick={() => setSelected(s.id)}
                    >
                      {s.name}
                    </button>
                  </TableCell>
                  <TableCell className="text-right">{taka(a.current)}</TableCell>
                  <TableCell className="text-right">{taka(a.d1_7)}</TableCell>
                  <TableCell className="text-right">{taka(a.d8_15)}</TableCell>
                  <TableCell className="text-right">{taka(a.d16_30)}</TableCell>
                  <TableCell className="text-right text-destructive">{taka(a.d30p)}</TableCell>
                  <TableCell className="text-right font-semibold">{taka(a.total)}</TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Card>

      {supplier && (
        <>
          <Card className="overflow-x-auto p-4">
            <div className="mb-2 flex items-center justify-between">
              <h3 className="font-semibold">
                {t("Supplier statement")} — {supplier.name}
              </h3>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  const rows = statement
                    .map(
                      (r) =>
                        `<tr><td>${r.entry_date}</td><td>${escapeHtml(t(SUPPLIER_KIND_LABELS[r.kind] ?? r.kind))}</td><td>${escapeHtml(r.ref ?? "")}</td><td class="r">${num(r.debit) ? taka(num(r.debit)) : ""}</td><td class="r">${num(r.credit) ? taka(num(r.credit)) : ""}</td><td class="r">${taka(r.running)}</td></tr>`,
                    )
                    .join("");
                  if (
                    !openPrintWindow(
                      `${t("Supplier statement")} — ${supplier.name}`,
                      `<h2>${escapeHtml(supplier.name)}</h2><table><tr><th>${t("Date")}</th><th>${t("Type")}</th><th>${t("Reference")}</th><th class="r">${t("Debit")}</th><th class="r">${t("Credit")}</th><th class="r">${t("Balance")}</th></tr>${rows}</table>`,
                    )
                  )
                    toast.error(t("Allow pop-ups to print"));
                }}
              >
                <Printer className="mr-1 h-4 w-4" /> {t("Print statement")}
              </Button>
            </div>
            <Table className="min-w-[640px]">
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Date")}</TableHead>
                  <TableHead>{t("Type")}</TableHead>
                  <TableHead>{t("Reference")}</TableHead>
                  <TableHead className="text-right">{t("Debit")}</TableHead>
                  <TableHead className="text-right">{t("Credit")}</TableHead>
                  <TableHead className="text-right">{t("Balance")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {statement.map((r, i) => (
                  <TableRow key={`${r.source_id}-${i}`}>
                    <TableCell>{r.entry_date}</TableCell>
                    <TableCell>
                      {t(SUPPLIER_KIND_LABELS[r.kind] ?? r.kind)}
                      {r.status === "pending" && (
                        <Badge className="ml-2" variant="secondary">
                          {t("Cheque pending")}
                        </Badge>
                      )}
                      {r.status === "bounced" && (
                        <Badge className="ml-2" variant="destructive">
                          {t("Cheque bounced")}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell>{r.ref}</TableCell>
                    <TableCell className="text-right">
                      {num(r.debit) ? taka(num(r.debit)) : "—"}
                    </TableCell>
                    <TableCell className="text-right">
                      {num(r.credit) ? taka(num(r.credit)) : "—"}
                    </TableCell>
                    <TableCell className="text-right font-medium">{taka(r.running)}</TableCell>
                  </TableRow>
                ))}
                {statement.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="py-6 text-center text-muted-foreground">
                      {t("No transactions yet.")}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </Card>

          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {supplierEntries.map((e) => (
              <Card key={e.id} className="flex flex-col p-4">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="font-semibold">{t(SUPPLIER_KIND_LABELS[e.kind] ?? e.kind)}</p>
                    <p className="text-xs text-muted-foreground">
                      {e.voucher_no} · {e.entry_date}
                    </p>
                  </div>
                  <p className="font-bold">{taka(num(e.amount))}</p>
                </div>
                <p className="mt-1 text-sm text-muted-foreground">
                  {t(SUPPLIER_METHOD_LABELS[e.method ?? ""] ?? e.method ?? "")}
                  {e.cheque_no ? ` · ${t("Cheque")} ${e.cheque_no}` : ""}
                  {e.reference ? ` · ${e.reference}` : ""}
                  {e.note ? ` · ${e.note}` : ""}
                </p>
                <Badge
                  className="mt-2 w-fit"
                  variant={
                    e.status === "bounced"
                      ? "destructive"
                      : e.status === "pending"
                        ? "secondary"
                        : "default"
                  }
                >
                  {t(
                    e.status === "pending"
                      ? "Cheque pending"
                      : e.status === "bounced"
                        ? "Cheque bounced"
                        : "Cleared",
                  )}
                </Badge>
                <div className="mt-auto flex flex-wrap gap-2 border-t pt-3">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      setLastVoucher({
                        title: `${t("Payment voucher")} ${e.voucher_no}`,
                        text: voucherText({
                          supplierName: supplier.name,
                          entry: e,
                          balanceAfter: balanceOf(supplier.id),
                        }),
                        phone: supplier.phone,
                      })
                    }
                  >
                    {t("Voucher")}
                  </Button>
                  {manage && e.status === "pending" && (
                    <>
                      <Button
                        size="sm"
                        disabled={busy === `clear-${e.id}`}
                        onClick={() =>
                          void run(
                            `clear-${e.id}`,
                            () => setSupplierChequeStatus(e.id, "cleared", ""),
                            "Cheque cleared",
                          )
                        }
                      >
                        {t("Cheque cleared")}
                      </Button>
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={busy === `bounce-${e.id}`}
                        onClick={() => {
                          const reason = window.prompt(t("Reason"));
                          if (reason === null) return;
                          void run(
                            `bounce-${e.id}`,
                            () => setSupplierChequeStatus(e.id, "bounced", reason),
                            "Cheque bounced",
                          );
                        }}
                      >
                        {t("Cheque bounced")}
                      </Button>
                    </>
                  )}
                  {superAdmin && e.kind !== "opening" && (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setEntryForm({ kind: e.kind, edit: e })}
                      >
                        {t("Edit")}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive"
                        onClick={() => {
                          const reason = window.prompt(t("Reason"));
                          if (!reason) return;
                          void run(
                            `del-${e.id}`,
                            () => deleteSupplierEntry(e.id, reason),
                            "Entry deleted",
                          );
                        }}
                      >
                        {t("Delete")}
                      </Button>
                    </>
                  )}
                </div>
              </Card>
            ))}
          </div>
        </>
      )}

      {entryForm && supplier && (
        <EntryDialog
          supplier={supplier}
          kind={entryForm.kind}
          edit={entryForm.edit}
          branches={branches}
          defaultBranch={branch !== "all" ? branch : (supplier.branch_id ?? "")}
          onClose={() => setEntryForm(null)}
          onDone={(entry) => {
            setEntryForm(null);
            if (entry)
              setLastVoucher({
                title: `${t("Payment voucher")} ${entry.voucher_no}`,
                text: voucherText({
                  supplierName: supplier.name,
                  entry,
                  balanceAfter: balanceOf(supplier.id),
                }),
                phone: supplier.phone,
              });
          }}
          run={run}
        />
      )}
      {openingOpen && supplier && (
        <OpeningDialog supplier={supplier} onClose={() => setOpeningOpen(false)} run={run} />
      )}
      {profileOpen && supplier && (
        <ProfileDialog
          supplier={supplier}
          branches={branches}
          onClose={() => setProfileOpen(false)}
          run={run}
        />
      )}
    </div>
  );
}

type RunFn = (key: string, action: () => Promise<unknown>, ok: string) => Promise<boolean>;

function EntryDialog({
  supplier,
  kind,
  edit,
  branches,
  defaultBranch,
  onClose,
  onDone,
  run,
}: {
  supplier: Supplier;
  kind: string;
  edit: SupplierEntry | null;
  branches: { id: string; name: string }[];
  defaultBranch: string;
  onClose: () => void;
  onDone: (entry: SupplierEntry | null) => void;
  run: RunFn;
}) {
  const { t } = useT();
  const [entryKind, setEntryKind] = useState(edit?.kind ?? kind);
  const [amount, setAmount] = useState(edit ? String(num(edit.amount)) : "");
  const [method, setMethod] = useState(edit?.method ?? "cash");
  const [branchId, setBranchId] = useState(edit?.branch_id ?? defaultBranch);
  const [date, setDate] = useState(edit?.entry_date ?? today());
  const [reference, setReference] = useState(edit?.reference ?? "");
  const [chequeNo, setChequeNo] = useState(edit?.cheque_no ?? "");
  const [chequeDate, setChequeDate] = useState(edit?.cheque_date ?? "");
  const [note, setNote] = useState(edit?.note ?? "");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit() {
    const errors = validateEntryInput({
      amount: Number(amount),
      method,
      kind: entryKind,
      branchId,
    });
    if (edit && !reason.trim()) errors.push("Reason is required");
    if (errors.length) {
      toast.error(errors.map((e) => t(e)).join(" · "));
      return;
    }
    setBusy(true);
    const ok = await run(
      "entry",
      async () => {
        if (edit) {
          await updateSupplierEntry({
            entry: edit.id,
            amount: Number(amount),
            method,
            date,
            reference: reference || null,
            chequeNo: chequeNo || null,
            chequeDate: chequeDate || null,
            note: note || null,
            reason,
          });
          await applyEntryDate("supplier_entry", edit.id, date, reason);
          return null;
        }
        const id = (await recordSupplierEntry({
          supplier: supplier.id,
          branch: branchId || null,
          kind: entryKind,
          amount: Number(amount),
          method,
          date,
          reference: reference || null,
          chequeNo: chequeNo || null,
          chequeDate: chequeDate || null,
          note: note || null,
        })) as string;
        await applyEntryDate("supplier_entry", id, date, reason);
        return id;
      },
      edit ? "Entry updated" : "Entry recorded",
    );
    setBusy(false);
    if (ok)
      onDone(
        edit
          ? { ...edit, amount: Number(amount), method, entry_date: date }
          : {
              id: "",
              voucher_no: "",
              supplier_id: supplier.id,
              branch_id: branchId || null,
              kind: entryKind as SupplierEntry["kind"],
              amount: Number(amount),
              method,
              status: method === "cheque" ? "pending" : "cleared",
              reference: reference || null,
              cheque_no: chequeNo || null,
              cheque_date: chequeDate || null,
              entry_date: date,
              note: note || null,
              transaction_id: null,
              created_by: null,
              created_at: "",
            },
      );
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {edit ? t("Edit entry") : t("Record supplier payment")} — {supplier.name}
          </DialogTitle>
          <DialogDescription>
            {t("Cheque stays pending until cleared; advance allocates to oldest dues first.")}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {!edit && (
            <div className="space-y-1">
              <Label>{t("Type")}</Label>
              <Select value={entryKind} onValueChange={setEntryKind}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {["payment", "advance", "rebate", "credit_note"].map((k) => (
                    <SelectItem key={k} value={k}>
                      {t(SUPPLIER_KIND_LABELS[k] ?? k)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label>{t("Amount")}</Label>
              <Input
                inputMode="decimal"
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
                  {SUPPLIER_METHODS.map((m) => (
                    <SelectItem key={m} value={m}>
                      {t(SUPPLIER_METHOD_LABELS[m] ?? m)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>{t("Paying branch")}</Label>
              <Select value={branchId} onValueChange={setBranchId}>
                <SelectTrigger>
                  <SelectValue placeholder={t("Select branch")} />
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
            <div className="space-y-1">
              <EntryDateField
                value={date}
                onChange={setDate}
                reason={reason}
                onReasonChange={setReason}
                id="supplier-entry-date"
              />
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
            <div className="space-y-1">
              <Label>{t("Reference")}</Label>
              <Input value={reference} onChange={(e) => setReference(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label>{t("Note")}</Label>
              <Input value={note} onChange={(e) => setNote(e.target.value)} />
            </div>
          </div>
          {edit && (
            <div className="space-y-1">
              <Label>{t("Reason")}</Label>
              <Input value={reason} onChange={(e) => setReason(e.target.value)} />
            </div>
          )}
          <div className="flex gap-2">
            <Button variant="outline" className="flex-1" onClick={onClose}>
              {t("Cancel")}
            </Button>
            <Button className="flex-1" disabled={busy} onClick={() => void submit()}>
              {t("Save")}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function OpeningDialog({
  supplier,
  onClose,
  run,
}: {
  supplier: Supplier;
  onClose: () => void;
  run: RunFn;
}) {
  const { t } = useT();
  const [amount, setAmount] = useState(String(num(supplier.opening_payable)));
  const [date, setDate] = useState(today());
  const [note, setNote] = useState("");
  const [reason, setReason] = useState("");
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t("Opening payable")} — {supplier.name}
          </DialogTitle>
          <DialogDescription>
            {t("Payable from before this software. Reason is recorded in audit log.")}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label>{t("Amount")}</Label>
            <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label>{t("Date")}</Label>
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label>{t("Note")}</Label>
            <Input value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label>{t("Reason")}</Label>
            <Input value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
          <Button
            className="w-full"
            disabled={!reason.trim()}
            onClick={async () => {
              if (
                await run(
                  "opening",
                  () =>
                    setSupplierOpening({
                      supplier: supplier.id,
                      amount: Number(amount),
                      date,
                      note: note || null,
                      reason,
                    }),
                  "Opening payable saved",
                )
              )
                onClose();
            }}
          >
            {t("Save")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ProfileDialog({
  supplier,
  branches,
  onClose,
  run,
}: {
  supplier: Supplier;
  branches: { id: string; name: string }[];
  onClose: () => void;
  run: RunFn;
}) {
  const { t } = useT();
  const [f, setF] = useState({
    name: supplier.name,
    phone: supplier.phone ?? "",
    address: supplier.address ?? "",
    company: supplier.company ?? "",
    contact_person: supplier.contact_person ?? "",
    email: supplier.email ?? "",
    tin: supplier.tin ?? "",
    trade_licence: supplier.trade_licence ?? "",
    bank_account: supplier.bank_account ?? "",
    mfs_account: supplier.mfs_account ?? "",
    credit_days: String(supplier.credit_days ?? 0),
    credit_limit: String(num(supplier.credit_limit)),
    branch_id: supplier.branch_id ?? "",
    is_active: supplier.is_active,
    note: supplier.note ?? "",
  });
  const field = (key: keyof typeof f, label: string) => (
    <div className="space-y-1" key={key}>
      <Label>{t(label)}</Label>
      <Input value={String(f[key])} onChange={(e) => setF({ ...f, [key]: e.target.value })} />
    </div>
  );
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("Supplier profile")}</DialogTitle>
          <DialogDescription>{supplier.name}</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-3">
          {field("name", "Name")}
          {field("company", "Company / brand")}
          {field("contact_person", "Contact person")}
          {field("phone", "Phone")}
          {field("email", "Email")}
          {field("address", "Address")}
          {field("tin", "TIN")}
          {field("trade_licence", "Trade licence")}
          {field("bank_account", "Bank account")}
          {field("mfs_account", "MFS account")}
          {field("credit_days", "Credit days")}
          {field("credit_limit", "Credit limit")}
          <div className="space-y-1">
            <Label>{t("Home branch")}</Label>
            <Select
              value={f.branch_id || "all"}
              onValueChange={(v) => setF({ ...f, branch_id: v === "all" ? "" : v })}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t("All branches")}</SelectItem>
                {branches.map((b) => (
                  <SelectItem key={b.id} value={b.id}>
                    {b.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {field("note", "Note")}
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={f.is_active}
              onChange={(e) => setF({ ...f, is_active: e.target.checked })}
            />
            {t("Active")}
          </label>
        </div>
        <Button
          className="w-full"
          disabled={!f.name.trim()}
          onClick={async () => {
            if (
              await run(
                "profile",
                () =>
                  upsertSupplier({
                    id: supplier.id,
                    ...f,
                    credit_days: Number(f.credit_days) || 0,
                    credit_limit: Number(f.credit_limit) || 0,
                    branch_id: f.branch_id || null,
                  }),
                "Supplier updated",
              )
            )
              onClose();
          }}
        >
          {t("Save changes")}
        </Button>
      </DialogContent>
    </Dialog>
  );
}
