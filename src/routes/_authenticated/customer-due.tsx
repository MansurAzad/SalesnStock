import { SaleDetailButton } from "@/components/SalePurchaseDetail";
import { EntryDateField } from "@/components/EntryDateField";
import { applyEntryDate } from "@/lib/entry-date";
import { localToday } from "@/lib/date";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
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
import { downloadCsv } from "@/lib/csv";
import { RecordExportButtons } from "@/components/ListTools";
import {
  CUSTOMER_DUE_METHODS,
  canAdminCustomerDue,
  canUseCustomerDue,
  customerDueWhatsapp,
  fetchCustomerDueCentre,
  fifoAllocations,
  recordCustomerCollection,
  recordCustomerDueFollowup,
  recordCustomerWriteOff,
  setCustomerChequeStatus,
  setCustomerCreditLimit,
  voidCustomerCollection,
  type CollectionResult,
  type CustomerDueCustomer,
} from "@/lib/customer-due";
import { taka, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { methodLabel } from "@/lib/payment-methods";
import { invalidateMoneyQueries } from "@/lib/query-invalidation";
import {
  deleteCustomerDueFollowup,
  isSuperAdminRole,
  updateCustomerDueFollowup,
} from "@/lib/crud-integration-0105";

// Customer Due centre (বাকি দেওয়া + বাকি আদায়), migrations
// 0101+0108. Admins: every branch + override/write-off/void/limit.
// Branch manager: own branch only — collect, cheque clear/bounce,
// follow-ups, statement; the admin-only sections are hidden and
// the RPCs deny them server-side.
export const Route = createFileRoute("/_authenticated/customer-due")({
  head: () => ({ meta: [{ title: "Customer Due — Dealer ERP" }] }),
  component: CustomerDuePage,
});

function CustomerDuePage() {
  const { t } = useT();
  const { data: me } = useMe();
  const qc = useQueryClient();
  const [branch, setBranch] = useState("all");
  const [q, setQ] = useState("");
  const [onlyOverdue, setOnlyOverdue] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<{
    result: CollectionResult;
    customer: CustomerDueCustomer;
  } | null>(null);

  const allowed = !!me && canUseCustomerDue(me.roles);
  const isAdmin = !!me && canAdminCustomerDue(me.roles);
  const managerBranch = !isAdmin && me?.roles.includes("branch_manager") ? me.branch_id : null;
  const effectiveBranch = isAdmin ? branch : (managerBranch ?? "all");
  const { data, isLoading, error } = useQuery({
    queryKey: ["customer-due-centre", effectiveBranch],
    enabled: allowed && (isAdmin || !!managerBranch),
    queryFn: () => fetchCustomerDueCentre(effectiveBranch === "all" ? null : effectiveBranch),
  });

  const customers = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (data?.customers ?? []).filter(
      (c) =>
        (!onlyOverdue || c.overdue > 0) &&
        (!needle ||
          c.name.toLowerCase().includes(needle) ||
          c.phone.includes(needle) ||
          c.branch_name.toLowerCase().includes(needle)),
    );
  }, [data, q, onlyOverdue]);

  const selected = data?.customers.find((c) => c.customer_id === selectedId) ?? null;
  const selectedInvoices = (data?.invoices ?? []).filter((i) => i.customer_id === selectedId);
  const selectedCollections = (data?.collections ?? []).filter((c) => c.customer_id === selectedId);
  const selectedFollowups = (data?.followups ?? []).filter((f) => f.customer_id === selectedId);

  function refresh() {
    void invalidateMoneyQueries(qc);
    qc.invalidateQueries({ queryKey: ["customer-due-centre"] });
    qc.invalidateQueries({ queryKey: ["customer-dues"] });
  }

  if (me && !allowed) {
    return (
      <Card className="mx-auto mt-16 max-w-md p-8 text-center">
        <h2 className="text-xl font-semibold">{t("Customer Due")}</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          {t(
            "Customer due is for Super Admin, Dealer House Admin and branch managers (own branch) only.",
          )}
        </p>
      </Card>
    );
  }

  const s = data?.summary;
  return (
    <div>
      <div className="print:hidden">
        <PageHeader title={t("Customer Due")}>
          {isAdmin ? (
            <BranchPicker value={branch} onChange={setBranch} allowAll />
          ) : (
            <span className="text-sm text-muted-foreground">{t("Your branch only")}</span>
          )}
        </PageHeader>

        <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
          <SummaryCard label={t("Total due")} value={taka(s?.total_due ?? 0)} />
          <SummaryCard
            label={t("Overdue")}
            value={taka(s?.overdue ?? 0)}
            danger={(s?.overdue ?? 0) > 0}
          />
          <SummaryCard label={t("Pending cheque")} value={taka(s?.pending_cheque ?? 0)} />
          <SummaryCard label={t("Collected today")} value={taka(s?.collected_today ?? 0)} />
          <SummaryCard label={t("Customers with due")} value={String(s?.customers ?? 0)} />
        </div>

        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Input
            className="max-w-xs"
            placeholder={t("Search name, phone or branch")}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <Button
            variant={onlyOverdue ? "default" : "outline"}
            size="sm"
            onClick={() => setOnlyOverdue((v) => !v)}
          >
            {t("Overdue only")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!customers.length}
            onClick={() =>
              downloadCsv(
                customers.map((c) => ({
                  Customer: c.name,
                  Phone: c.phone,
                  Branch: c.branch_name,
                  "Credit limit": c.credit_limit ?? "",
                  "Due (excl. legacy kisti)": c.due,
                  "Legacy kisti due": c.kisti_due,
                  Overdue: c.overdue,
                  "Not yet due": c.not_yet_due,
                  "1-30 days": c.age_1_30,
                  "31-60 days": c.age_31_60,
                  "61-90 days": c.age_61_90,
                  "Over 90 days": c.age_over_90,
                  "Pending cheque": c.pending_cheque,
                  "Oldest due date": c.oldest_due_date ?? "",
                  Invoices: c.invoice_count,
                })),
                "customer-due.csv",
              )
            }
          >
            {t("Export Excel (CSV)")}
          </Button>
          <RecordExportButtons
            title="Customer due list"
            rows={customers.map((c) => ({
              Customer: c.name,
              Phone: c.phone,
              Branch: c.branch_name,
              "Credit limit": c.credit_limit ?? "",
              "Due (excl. legacy kisti)": c.due,
              "Legacy kisti due": c.kisti_due,
              Overdue: c.overdue,
              "Not yet due": c.not_yet_due,
              "1-30 days": c.age_1_30,
              "31-60 days": c.age_31_60,
              "61-90 days": c.age_61_90,
              "Over 90 days": c.age_over_90,
              "Pending cheque": c.pending_cheque,
              "Oldest due date": c.oldest_due_date ?? "",
              Invoices: c.invoice_count,
            }))}
          />
          <Button
            variant="outline"
            size="sm"
            onClick={() => window.print()}
            disabled={!customers.length}
          >
            {t("Print statement")}
          </Button>
        </div>

        {error ? (
          <Card className="p-6 text-sm text-destructive">{(error as Error).message}</Card>
        ) : isLoading ? (
          <Card className="p-6 text-sm text-muted-foreground">{t("Loading…")}</Card>
        ) : customers.length === 0 ? (
          <Card className="p-6 text-sm text-muted-foreground">
            {t("No customer due. Give due from POS (Due / বাকি sale type).")}
          </Card>
        ) : (
          <Card className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Customer")}</TableHead>
                  <TableHead>{t("Branch")}</TableHead>
                  <TableHead className="text-right">
                    {t("Due")} ({t("excl. legacy kisti")})
                  </TableHead>
                  <TableHead className="text-right">{t("Legacy kisti")}</TableHead>
                  <TableHead className="text-right">{t("Overdue")}</TableHead>
                  <TableHead className="text-right">{t("Not yet due / no date")}</TableHead>
                  <TableHead className="text-right">1–30</TableHead>
                  <TableHead className="text-right">31–60</TableHead>
                  <TableHead className="text-right">61–90</TableHead>
                  <TableHead className="text-right">90+</TableHead>
                  <TableHead className="text-right">{t("Credit limit")}</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {customers.map((c) => (
                  <TableRow
                    key={c.customer_id}
                    className={c.customer_id === selectedId ? "bg-muted/60" : undefined}
                  >
                    <TableCell>
                      <div className="font-medium">{c.name}</div>
                      <div className="text-xs text-muted-foreground">
                        {c.phone} · {c.invoice_count} {t("invoices")}
                        {c.oldest_due_date ? ` · ${t("oldest")} ${c.oldest_due_date}` : ""}
                      </div>
                    </TableCell>
                    <TableCell>{c.branch_name}</TableCell>
                    <TableCell className="text-right font-semibold tabular">
                      {taka(c.due)}
                    </TableCell>
                    <AgeCell v={c.kisti_due} />
                    <TableCell className="text-right tabular">
                      {c.overdue > 0 ? <Badge variant="destructive">{taka(c.overdue)}</Badge> : "—"}
                    </TableCell>
                    <AgeCell v={c.not_yet_due} />
                    <AgeCell v={c.age_1_30} />
                    <AgeCell v={c.age_31_60} />
                    <AgeCell v={c.age_61_90} />
                    <AgeCell v={c.age_over_90} />
                    <TableCell className="text-right tabular">
                      {c.credit_limit === null ? t("No limit") : taka(c.credit_limit)}
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        size="sm"
                        variant={c.customer_id === selectedId ? "default" : "outline"}
                        onClick={() =>
                          setSelectedId(c.customer_id === selectedId ? null : c.customer_id)
                        }
                      >
                        {t("Collect / details")}
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        )}

        {selected && data && (
          <CustomerPanel
            key={selected.customer_id}
            customer={selected}
            invoices={selectedInvoices}
            collections={selectedCollections}
            followups={selectedFollowups}
            isSuperAdmin={isSuperAdminRole(me?.roles)}
            isAdmin={isAdmin}
            onDone={refresh}
            onReceipt={(result) => setReceipt({ result, customer: selected })}
          />
        )}

        {(data?.collections ?? []).some(
          (c) => c.cheque_status === "pending" && c.status === "active",
        ) && (
          <Card className="mt-4 p-4">
            <div className="mb-2 font-semibold">{t("Pending cheques")}</div>
            <div className="space-y-2">
              {(data?.collections ?? [])
                .filter((c) => c.cheque_status === "pending" && c.status === "active")
                .map((c) => (
                  <ChequeRow key={c.id} collection={c} onDone={refresh} />
                ))}
            </div>
          </Card>
        )}
      </div>

      {/* Print-only receipt (when a receipt is open, Print prints
          the receipt, not the statement — H6) */}
      {receipt && (
        <div className="hidden print:block">
          <h1 className="mb-1 text-xl font-bold">
            {t("Collection receipt")} {receipt.result.receipt_no}
          </h1>
          <p className="mb-2 text-sm">
            {receipt.customer.name} · {receipt.customer.phone} · {receipt.customer.branch_name}
          </p>
          <p className="text-sm">
            {t("Received")}: {taka(receipt.result.amount)} (
            {methodLabel(receipt.result.method ?? "")})
          </p>
          {(receipt.result.allocations ?? []).map((a) => (
            <p key={a.sale_id} className="text-sm">
              {a.invoice_no}: {taka(a.amount)}
            </p>
          ))}
          <p className="text-sm">
            {t("Remaining due")}: {taka(receipt.result.remaining_due)}
          </p>
        </div>
      )}

      {/* Print-only statement */}
      <div className={receipt ? "hidden" : "hidden print:block"}>
        <h1 className="mb-1 text-xl font-bold">
          {t("Customer Due")} — {t("statement")}
        </h1>
        <p className="mb-4 text-sm">
          {data?.today} · {t("Total due")} {taka(s?.total_due ?? 0)} · {t("Overdue")}{" "}
          {taka(s?.overdue ?? 0)}
        </p>
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr>
              {["Customer", "Phone", "Branch", "Due", "Overdue", "Oldest"].map((h) => (
                <th key={h} className="border px-2 py-1 text-left">
                  {t(h)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {customers.map((c) => (
              <tr key={c.customer_id}>
                <td className="border px-2 py-1">{c.name}</td>
                <td className="border px-2 py-1">{c.phone}</td>
                <td className="border px-2 py-1">{c.branch_name}</td>
                <td className="border px-2 py-1 text-right">{taka(c.due)}</td>
                <td className="border px-2 py-1 text-right">{taka(c.overdue)}</td>
                <td className="border px-2 py-1">{c.oldest_due_date ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Dialog open={!!receipt} onOpenChange={(o) => !o && setReceipt(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t("Collection receipt")} {receipt?.result.receipt_no}
            </DialogTitle>
            <DialogDescription>
              {receipt?.customer.name} · {receipt?.customer.phone} · {receipt?.customer.branch_name}
            </DialogDescription>
          </DialogHeader>
          {receipt && (
            <div className="space-y-1 text-sm tabular">
              <Row l={t("Received")} v={taka(receipt.result.amount)} />
              <Row l={t("Method")} v={methodLabel(receipt.result.method ?? "")} />
              {(receipt.result.allocations ?? []).map((a) => (
                <Row key={a.sale_id} l={a.invoice_no} v={taka(a.amount)} />
              ))}
              <Row l={t("Remaining due")} v={taka(receipt.result.remaining_due)} />
              {receipt.result.cheque_status === "pending" && (
                <p className="text-muted-foreground">
                  {t("Cheque is pending — due reduces when the cheque clears.")}
                </p>
              )}
              <div className="flex gap-2 pt-2">
                <Button onClick={() => window.print()}>{t("Print")}</Button>
                {customerDueWhatsapp(receipt.customer) && (
                  <Button variant="outline" asChild>
                    <a
                      href={customerDueWhatsapp(receipt.customer) ?? "#"}
                      target="_blank"
                      rel="noreferrer"
                    >
                      WhatsApp
                    </a>
                  </Button>
                )}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function SummaryCard({ label, value, danger }: { label: string; value: string; danger?: boolean }) {
  return (
    <Card className="p-4">
      <div className="text-xs uppercase text-muted-foreground">{label}</div>
      <div className={`mt-1 font-display text-xl tabular ${danger ? "text-destructive" : ""}`}>
        {value}
      </div>
    </Card>
  );
}

function AgeCell({ v }: { v: number }) {
  return <TableCell className="text-right tabular">{v > 0 ? taka(v) : "—"}</TableCell>;
}

function Row({ l, v }: { l: string; v: string }) {
  return (
    <div className="flex justify-between">
      <span className="text-muted-foreground">{l}</span>
      <span className="font-medium">{v}</span>
    </div>
  );
}

function ChequeRow({
  collection,
  onDone,
}: {
  collection: {
    id: string;
    receipt_no: string;
    customer_name: string;
    branch_name: string;
    amount: number;
    cheque_no: string | null;
    cheque_date: string | null;
  };
  onDone: () => void;
}) {
  const { t } = useT();
  const mut = useMutation({
    mutationFn: (status: "cleared" | "bounced") => setCustomerChequeStatus(collection.id, status),
    onSuccess: (_d, status) => {
      toast.success(status === "cleared" ? t("Cheque cleared") : t("Cheque bounced"));
      onDone();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="font-medium">{collection.customer_name}</span>
      <span className="text-muted-foreground">
        {collection.branch_name} · {collection.receipt_no} · {t("Cheque")} {collection.cheque_no} ·{" "}
        {collection.cheque_date}
      </span>
      <span className="tabular font-semibold">{taka(collection.amount)}</span>
      <Button size="sm" disabled={mut.isPending} onClick={() => mut.mutate("cleared")}>
        {t("Clear")}
      </Button>
      <Button
        size="sm"
        variant="destructive"
        disabled={mut.isPending}
        onClick={() => mut.mutate("bounced")}
      >
        {t("Bounce")}
      </Button>
    </div>
  );
}

function CustomerPanel({
  customer,
  invoices,
  collections,
  followups,
  isSuperAdmin,
  isAdmin,
  onDone,
  onReceipt,
}: {
  customer: CustomerDueCustomer;
  invoices: import("@/lib/customer-due").CustomerDueInvoice[];
  collections: import("@/lib/customer-due").CustomerDueCollection[];
  followups: import("@/lib/customer-due").CustomerDueFollowup[];
  isSuperAdmin: boolean;
  /** Admin-only actions: write-off, credit limit, void. */
  isAdmin: boolean;
  onDone: () => void;
  onReceipt: (r: CollectionResult) => void;
}) {
  const { t } = useT();
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState("cash");
  const [reference, setReference] = useState("");
  const [chequeNo, setChequeNo] = useState("");
  const [chequeDate, setChequeDate] = useState("");
  const [note, setNote] = useState("");
  const [entryDate, setEntryDate] = useState(() => localToday());
  const [entryReason, setEntryReason] = useState("");
  const [writeOff, setWriteOff] = useState("");
  const [writeOffReason, setWriteOffReason] = useState("");
  const [limit, setLimit] = useState(
    customer.credit_limit === null ? "" : String(customer.credit_limit),
  );
  const [channel, setChannel] = useState("phone");
  const [outcome, setOutcome] = useState("promised_to_pay");
  const [promisedDate, setPromisedDate] = useState("");
  const [promisedAmount, setPromisedAmount] = useState("");
  const [followNote, setFollowNote] = useState("");

  const collectAmount = Number(amount) || 0;
  const preview = collectAmount > 0 ? fifoAllocations(invoices, collectAmount) : null;
  const wa = customerDueWhatsapp(customer, customer.branch_name);

  const collect = useMutation({
    mutationFn: async () => {
      const result = await recordCustomerCollection({
        customerId: customer.customer_id,
        amount: collectAmount,
        method,
        reference,
        chequeNo,
        chequeDate,
        collectedOn: entryDate,
        note,
      });
      await applyEntryDate("customer_collection", result.id, entryDate, entryReason);
      return result;
    },
    onSuccess: (result) => {
      toast.success(t("Collection recorded"));
      setAmount("");
      setReference("");
      setChequeNo("");
      setChequeDate("");
      setNote("");
      onDone();
      onReceipt(result);
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const writeOffMut = useMutation({
    mutationFn: () =>
      recordCustomerWriteOff({
        customerId: customer.customer_id,
        amount: Number(writeOff) || 0,
        reason: writeOffReason,
      }),
    onSuccess: () => {
      toast.success(t("Write-off recorded"));
      setWriteOff("");
      setWriteOffReason("");
      onDone();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const limitMut = useMutation({
    mutationFn: () =>
      setCustomerCreditLimit(customer.customer_id, limit.trim() === "" ? null : Number(limit)),
    onSuccess: () => {
      toast.success(t("Credit limit saved"));
      onDone();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const followMut = useMutation({
    mutationFn: () =>
      recordCustomerDueFollowup({
        customerId: customer.customer_id,
        channel,
        outcome,
        note: followNote,
        promisedDate,
        promisedAmount: promisedAmount ? Number(promisedAmount) : undefined,
      }),
    onSuccess: () => {
      toast.success(t("Follow-up recorded"));
      setFollowNote("");
      setPromisedDate("");
      setPromisedAmount("");
      onDone();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  // 0105: follow-up correction/removal — Super Admin only, reason +
  // audit server-side; buttons hidden for Dealer House Admin.
  const followEditMut = useMutation({
    mutationFn: (f: import("@/lib/customer-due").CustomerDueFollowup) => {
      const note = window.prompt(t("Follow-up note"), f.note);
      if (!note?.trim()) throw new Error(t("A reason is required"));
      const reason = window.prompt(t("Reason for edit"));
      if (!reason?.trim()) throw new Error(t("A reason is required"));
      return updateCustomerDueFollowup({
        followupId: f.id,
        channel: f.channel,
        outcome: f.outcome,
        promisedDate: f.promised_date,
        promisedAmount: f.promised_amount,
        note,
        reason,
      });
    },
    onSuccess: () => {
      toast.success(t("Follow-up updated"));
      onDone();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const followDeleteMut = useMutation({
    mutationFn: (id: string) => {
      if (!window.confirm(t("Delete this follow-up permanently?"))) throw new Error(t("Cancelled"));
      const reason = window.prompt(t("Reason for deleting this follow-up"));
      if (!reason?.trim()) throw new Error(t("A reason is required"));
      return deleteCustomerDueFollowup(id, reason);
    },
    onSuccess: () => {
      toast.success(t("Follow-up deleted"));
      onDone();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const voidMut = useMutation({
    mutationFn: (id: string) => {
      const reason = window.prompt(t("Reason to void this collection"));
      if (!reason?.trim()) throw new Error(t("A reason is required"));
      return voidCustomerCollection(id, reason);
    },
    onSuccess: () => {
      toast.success(t("Collection voided"));
      onDone();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <Card className="mt-4 space-y-5 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="font-semibold">
          {customer.name} · {customer.phone} · {customer.branch_name}
        </div>
        <Badge variant="outline">
          {t("Due")} {taka(customer.due)}
        </Badge>
        {customer.overdue > 0 && (
          <Badge variant="destructive">
            {t("Overdue")} {taka(customer.overdue)}
          </Badge>
        )}
        {customer.pending_cheque > 0 && (
          <Badge variant="secondary">
            {t("Pending cheque")} {taka(customer.pending_cheque)}
          </Badge>
        )}
        {customer.kisti_due > 0 && (
          <Badge variant="secondary">
            {t("Legacy kisti due")} {taka(customer.kisti_due)}
          </Badge>
        )}
        <div className="ml-auto flex gap-2">
          {wa && (
            <Button size="sm" variant="outline" asChild>
              <a href={wa} target="_blank" rel="noreferrer">
                WhatsApp {t("reminder")}
              </a>
            </Button>
          )}
          <Button size="sm" variant="outline" asChild>
            <Link to="/customers/$customerId" params={{ customerId: customer.customer_id }}>
              {t("Customer ledger")}
            </Link>
          </Button>
        </div>
      </div>

      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("Invoice")}</TableHead>
              <TableHead>{t("Type")}</TableHead>
              <TableHead>{t("Due date")}</TableHead>
              <TableHead className="text-right">{t("Due base")}</TableHead>
              <TableHead className="text-right">{t("Paid")}</TableHead>
              <TableHead className="text-right">{t("Write-off")}</TableHead>
              <TableHead className="text-right">{t("Due")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {invoices.map((i) => (
              <TableRow key={i.sale_id}>
                <TableCell>
                  {i.invoice_no} <SaleDetailButton saleId={i.sale_id} />
                </TableCell>
                <TableCell>
                  <Badge variant="outline">
                    {i.due_kind === "down_payment" ? t("Down payment due") : t("Cash due")}
                  </Badge>
                </TableCell>
                <TableCell>
                  {i.due_date ?? "—"}
                  {i.overdue_days > 0 && (
                    <Badge variant="destructive" className="ml-2">
                      {i.overdue_days} {t("days overdue")}
                    </Badge>
                  )}
                </TableCell>
                <TableCell className="text-right tabular">{taka(i.due_base)}</TableCell>
                <TableCell className="text-right tabular">
                  {taka(Math.max(0, i.due_base - i.due - i.written_off))}
                </TableCell>
                <TableCell className="text-right tabular">{taka(i.written_off)}</TableCell>
                <TableCell className="text-right font-semibold tabular">{taka(i.due)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <div className="space-y-2">
          <div className="font-semibold">{t("Collect due (বাকি আদায়)")}</div>
          <EntryDateField
            value={entryDate}
            onChange={setEntryDate}
            reason={entryReason}
            onReasonChange={setEntryReason}
            id="customer-collection-entry-date"
          />
          <div className="grid grid-cols-2 gap-2">
            <div>
              <Label className="text-xs">{t("Amount")}</Label>
              <Input
                type="number"
                min={0}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </div>
            <div>
              <Label className="text-xs">{t("Method")}</Label>
              <Select value={method} onValueChange={setMethod}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CUSTOMER_DUE_METHODS.map((m) => (
                    <SelectItem key={m} value={m}>
                      {methodLabel(m)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {method === "cheque" ? (
              <>
                <div>
                  <Label className="text-xs">{t("Cheque number")}</Label>
                  <Input value={chequeNo} onChange={(e) => setChequeNo(e.target.value)} />
                </div>
                <div>
                  <Label className="text-xs">{t("Cheque date")}</Label>
                  <Input
                    type="date"
                    value={chequeDate}
                    onChange={(e) => setChequeDate(e.target.value)}
                  />
                </div>
              </>
            ) : (
              <div>
                <Label className="text-xs">{t("Reference (optional)")}</Label>
                <Input value={reference} onChange={(e) => setReference(e.target.value)} />
              </div>
            )}
            <div>
              <Label className="text-xs">{t("Note (optional)")}</Label>
              <Input value={note} onChange={(e) => setNote(e.target.value)} />
            </div>
          </div>
          {collectAmount > 0 &&
            (preview ? (
              <p className="text-xs text-muted-foreground">
                {t("FIFO")}: {preview.map((a) => `${a.invoice_no} ${taka(a.amount)}`).join(" · ")}
              </p>
            ) : (
              <p className="text-xs text-destructive">
                {t("Amount exceeds the open due (advance is not accepted).")}
              </p>
            ))}
          <Button
            disabled={
              collect.isPending ||
              collectAmount <= 0 ||
              !preview ||
              (method === "cheque" && (!chequeNo.trim() || !chequeDate))
            }
            onClick={() => collect.mutate()}
          >
            {t("Record collection")}
          </Button>
        </div>

        {isAdmin && (
          <div className="space-y-4">
            <div className="space-y-2">
              <div className="font-semibold">{t("Discount / write-off (admin approval)")}</div>
              <div className="grid grid-cols-2 gap-2">
                <Input
                  type="number"
                  min={0}
                  placeholder={t("Amount")}
                  value={writeOff}
                  onChange={(e) => setWriteOff(e.target.value)}
                />
                <Input
                  placeholder={t("Reason (required)")}
                  value={writeOffReason}
                  onChange={(e) => setWriteOffReason(e.target.value)}
                />
              </div>
              <Button
                variant="outline"
                disabled={
                  writeOffMut.isPending || !(Number(writeOff) > 0) || !writeOffReason.trim()
                }
                onClick={() => writeOffMut.mutate()}
              >
                {t("Record write-off")}
              </Button>
            </div>
            <div className="space-y-2">
              <div className="font-semibold">{t("Credit limit")}</div>
              <p className="text-xs text-muted-foreground">
                {t(
                  "Empty = no limit. 0 = no due allowed. Over the limit needs an override reason at POS.",
                )}
              </p>
              <div className="flex gap-2">
                <Input
                  type="number"
                  min={0}
                  className="max-w-40"
                  value={limit}
                  onChange={(e) => setLimit(e.target.value)}
                />
                <Button
                  variant="outline"
                  disabled={limitMut.isPending}
                  onClick={() => limitMut.mutate()}
                >
                  {t("Save limit")}
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="space-y-2">
        <div className="font-semibold">{t("Promise to pay / reminder log")}</div>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          <Select value={channel} onValueChange={setChannel}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {["phone", "whatsapp", "sms", "in_person", "other"].map((c) => (
                <SelectItem key={c} value={c}>
                  {t(c)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={outcome} onValueChange={setOutcome}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {["promised_to_pay", "reached", "no_answer", "disputed", "paid", "other"].map((o) => (
                <SelectItem key={o} value={o}>
                  {t(o)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Input
            type="date"
            aria-label={t("Promised date")}
            value={promisedDate}
            onChange={(e) => setPromisedDate(e.target.value)}
          />
          <Input
            type="number"
            min={0}
            placeholder={t("Promised amount")}
            value={promisedAmount}
            onChange={(e) => setPromisedAmount(e.target.value)}
          />
          <Input
            placeholder={t("Note (required)")}
            value={followNote}
            onChange={(e) => setFollowNote(e.target.value)}
          />
        </div>
        <Button
          variant="outline"
          disabled={
            followMut.isPending ||
            !followNote.trim() ||
            (outcome === "promised_to_pay" && !promisedDate)
          }
          onClick={() => followMut.mutate()}
        >
          {t("Record follow-up")}
        </Button>
        {followups.length > 0 && (
          <ul className="space-y-1 text-sm text-muted-foreground">
            {followups.map((f) => (
              <li key={f.id}>
                {f.created_at.slice(0, 10)} · {t(f.channel)} · {t(f.outcome)}
                {f.promised_date ? ` · ${f.promised_date}` : ""}
                {f.promised_amount ? ` · ${taka(f.promised_amount)}` : ""} — {f.note}
                {isSuperAdmin && (
                  <>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={followEditMut.isPending}
                      onClick={() => followEditMut.mutate(f)}
                    >
                      {t("Edit")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-destructive"
                      disabled={followDeleteMut.isPending}
                      onClick={() => followDeleteMut.mutate(f.id)}
                    >
                      {t("Delete")}
                    </Button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {collections.length > 0 && (
        <div className="space-y-2">
          <div className="font-semibold">{t("Collection history")}</div>
          <div className="space-y-1 text-sm">
            {collections.map((c) => (
              <div key={c.id} className="flex flex-wrap items-center gap-2 border-b py-1">
                <span>{c.collected_on}</span>
                <span className="font-medium">{c.receipt_no}</span>
                <span>{c.kind === "write_off" ? t("Write-off") : methodLabel(c.method ?? "")}</span>
                {c.cheque_status === "pending" && (
                  <Badge variant="secondary">{t("Cheque pending")}</Badge>
                )}
                {c.cheque_status === "bounced" && (
                  <Badge variant="destructive">{t("Cheque bounced")}</Badge>
                )}
                {c.status === "void" && <Badge variant="outline">{t("Void")}</Badge>}
                <span className="tabular font-semibold">{taka(c.amount)}</span>
                {c.reason && <span className="text-muted-foreground">{c.reason}</span>}
                {isAdmin && c.status === "active" && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="ml-auto"
                    disabled={voidMut.isPending}
                    onClick={() => voidMut.mutate(c.id)}
                  >
                    {t("Void")}
                  </Button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}
