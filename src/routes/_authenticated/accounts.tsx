import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
import { PartnerAccounts } from "@/components/PartnerAccounts";
import { DailyCash } from "@/components/DailyCash";
import { ServerRefreshButton } from "@/components/ServerRefreshButton";
import { MONEY_CACHE_TTL_MS } from "@/lib/query-invalidation";
import { taka, useBranches, useMe, type Me } from "@/lib/erp";
import { EXPENSE_HEADS } from "@/lib/expense-heads";
import { useOnline } from "@/lib/offline";
import { useT } from "@/lib/i18n";
import {
  askDeleteReason,
  deleteHqDeposit,
  deleteManualIncome,
  invalidateAfterCrud,
  isDeletableManualIncome,
  isEditableManualIncome,
  isHqDepositRow,
  isSuperAdmin,
  toManualIncomeIdSet,
} from "@/lib/full-crud-phase1";
import { invalidateQueryRoots } from "@/lib/query-invalidation";
import { EditHqDepositDialog, EditManualIncomeDialog } from "@/components/FullCrudDialogs";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { fetchAllPages } from "@/lib/paginated-query";
import { downloadCsv } from "@/lib/csv";
import { dhakaDate, dhakaDayEndIso, dhakaDayStartIso } from "@/lib/date";
import { PAYMENT_METHODS, methodLabel } from "@/lib/payment-methods";
import { filterLedgerRows, summarizeLedger, summarizeLedgerCategories } from "@/lib/accounting";
import { safeUrl } from "@/lib/url";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export const Route = createFileRoute("/_authenticated/accounts")({
  head: () => ({ meta: [{ title: "Accounts — Dealer ERP" }] }),
  component: Accounts,
});

const METHODS = PAYMENT_METHODS;

const firstOfMonth = () => {
  return `${dhakaDate().slice(0, 7)}-01`;
};

type TransactionRow = {
  id: string;
  branch_id: string;
  kind: string;
  category: string;
  amount: number;
  note: string | null;
  ref_id: string | null;
  method: string | null;
  created_by: string | null;
  created_at: string;
};

type TransactionSource = {
  title: string;
  fields: [string, string][];
  saleId?: string;
  purchaseId?: string;
  receiptUrl?: string | null;
};

const sourceValue = (value: string | number | null | undefined) =>
  value === null || value === undefined || value === "" ? "—" : String(value);

// L-3: every category the drill-down knows how to resolve — a system
// category with its own branch in loadTransactionSource, or an expense
// head handled by the expenses lookup. Anything else on an income row is
// a free-text manual-income category (add_manual_income takes any text,
// default "Other income") with no separate source record behind it.
const KNOWN_TRANSACTION_CATEGORIES = new Set<string>([
  "Sales",
  "Sale",
  "Down payment",
  "Sale refund",
  "finance_settlement",
  "finance_settlement_reversal",
  "Purchase payment",
  "Supplier advance",
  "Supplier refund",
  "Installment",
  "Finance partner receipt",
  "Finance partner payment",
  "Reversal",
  "HQ deposit",
  ...EXPENSE_HEADS,
]);

export function isFreeTextManualIncome(tx: Pick<TransactionRow, "kind" | "category">): boolean {
  return tx.kind === "income" && !KNOWN_TRANSACTION_CATEGORIES.has(tx.category);
}

// L-3: the manual-income entry itself is the source record — there is no
// sale, case, purchase or expense to link to, so the drill-down shows the
// entry's own fields instead of "No linked source record is available".
export function manualIncomeSource(tx: TransactionRow): TransactionSource {
  return {
    title: "Manual income entry",
    fields: [
      ["Category", tx.category],
      ["Amount", taka(tx.amount)],
      ["Method", methodLabel(tx.method ?? "cash")],
      ["Date", new Date(tx.created_at).toLocaleString()],
      ["Note", sourceValue(tx.note)],
      ["Source", "No separate record — this entry itself is the source."],
    ],
  };
}

async function loadTransactionSource(tx: TransactionRow): Promise<TransactionSource | null> {
  const id = tx.ref_id;
  if (!id) return null;

  if (tx.category === "Reversal") {
    const { data, error } = await supabase
      .from("transactions")
      .select("*")
      .eq("id", id)
      .maybeSingle();
    if (error) throw error;
    if (!data) return null;
    const linkedSource = data.ref_id ? await loadTransactionSource(data) : null;
    return {
      title: "Original transaction",
      ...(linkedSource?.saleId ? { saleId: linkedSource.saleId } : {}),
      ...(linkedSource?.purchaseId ? { purchaseId: linkedSource.purchaseId } : {}),
      ...(linkedSource?.receiptUrl ? { receiptUrl: linkedSource.receiptUrl } : {}),
      fields: [
        ["Transaction ID", data.id],
        ["Category", data.category],
        ["Type", data.kind],
        ["Amount", taka(data.amount)],
        ["Method", methodLabel(data.method ?? "cash")],
        ["Date", new Date(data.created_at).toLocaleString()],
        ["Note", sourceValue(data.note)],
        ["Source reference", sourceValue(data.ref_id)],
      ],
    };
  }

  if (["Sales", "Sale", "Down payment", "Sale refund"].includes(tx.category)) {
    const { data, error } = await supabase
      .from("sales")
      .select("id,invoice_no,created_at,total,paid,status,sale_type,customers(name,phone)")
      .eq("id", id)
      .maybeSingle();
    if (error) throw error;
    return data
      ? {
          title: "Sale",
          saleId: data.id,
          fields: [
            ["Invoice", sourceValue(data.invoice_no)],
            ["Date", new Date(data.created_at).toLocaleString()],
            ["Customer", sourceValue(data.customers?.name)],
            ["Phone", sourceValue(data.customers?.phone)],
            ["Sale type", data.sale_type],
            ["Total", taka(data.total)],
            ["Paid", taka(data.paid)],
            ["Status", data.status],
          ],
        }
      : null;
  }

  // L-3: a settlement reversal writes ref_id = the finance case id
  // (return_sale, 0040), exactly like a settlement — so it resolves
  // through finance_cases the same way instead of falling through to
  // the expenses lookup and reporting "no linked source".
  if (["finance_settlement", "finance_settlement_reversal"].includes(tx.category)) {
    const { data, error } = await supabase
      .from("finance_cases")
      .select("id,customer_name,customer_phone,payer_name,ref_no,amount,status,settled_at,sale_id")
      .eq("id", id)
      .maybeSingle();
    if (error) throw error;
    return data
      ? {
          title:
            tx.category === "finance_settlement_reversal"
              ? "Finance settlement reversal"
              : "Finance settlement",
          ...(data.sale_id ? { saleId: data.sale_id } : {}),
          fields: [
            ["Case ID", data.id],
            ["Customer", data.customer_name],
            ["Phone", sourceValue(data.customer_phone)],
            ["Payment sender", sourceValue(data.payer_name)],
            ["Reference", sourceValue(data.ref_no)],
            ["Receivable", taka(data.amount)],
            ["Status", data.status],
            ["Settled at", data.settled_at ? new Date(data.settled_at).toLocaleString() : "—"],
          ],
        }
      : null;
  }

  if (["Purchase payment", "Supplier refund"].includes(tx.category)) {
    const { data, error } = await supabase
      .from("purchases")
      .select("id,supplier_invoice,total,paid,returned,created_at,suppliers(name)")
      .eq("id", id)
      .maybeSingle();
    if (error) throw error;
    return data
      ? {
          title: "Purchase",
          purchaseId: data.id,
          fields: [
            ["Supplier", sourceValue(data.suppliers?.name)],
            ["Supplier invoice", sourceValue(data.supplier_invoice)],
            ["Date", new Date(data.created_at).toLocaleString()],
            ["Total", taka(data.total)],
            ["Paid", taka(data.paid)],
            ["Returned", taka(data.returned)],
            [
              "Due",
              taka(Math.max(0, Number(data.total) - Number(data.returned) - Number(data.paid))),
            ],
          ],
        }
      : null;
  }

  if (tx.category === "Installment") {
    const { data, error } = await supabase
      .from("installment_plans")
      .select(
        "id,months,status,financed_amount,down_payment,monthly_amount,sale_id,sales(invoice_no),customers(name,phone)",
      )
      .eq("id", id)
      .maybeSingle();
    if (error) throw error;
    const sequence = Number(/Installment #(\d+)/i.exec(tx.note ?? "")?.[1]);
    let installment: {
      seq: number;
      due_date: string;
      amount: number;
      paid_amount: number;
      paid_at: string | null;
    } | null = null;
    if (Number.isInteger(sequence) && sequence > 0) {
      const { data: row, error: installmentError } = await supabase
        .from("installments")
        .select("seq,due_date,amount,paid_amount,paid_at")
        .eq("plan_id", id)
        .eq("seq", sequence)
        .maybeSingle();
      if (installmentError) throw installmentError;
      installment = row;
    }
    const installmentFields: [string, string][] = installment
      ? [
          ["Installment no.", String(installment.seq)],
          ["Due date", installment.due_date],
          ["Installment amount", taka(installment.amount)],
          ["Paid amount", taka(installment.paid_amount)],
          ["Paid at", installment.paid_at ? new Date(installment.paid_at).toLocaleString() : "—"],
        ]
      : [];
    return data
      ? {
          title: "Installment plan",
          saleId: data.sale_id,
          fields: [
            ["Invoice", sourceValue(data.sales?.invoice_no)],
            ["Customer", sourceValue(data.customers?.name)],
            ["Phone", sourceValue(data.customers?.phone)],
            ["Financed amount", taka(data.financed_amount)],
            ["Down payment", taka(data.down_payment)],
            ["Monthly amount", taka(data.monthly_amount)],
            ["Months", String(data.months)],
            ["Status", data.status],
            ...installmentFields,
          ],
        }
      : null;
  }

  if (["Finance partner receipt", "Finance partner payment"].includes(tx.category)) {
    const { data, error } = await supabase
      .from("finance_partners")
      .select("id,name,contact")
      .eq("id", id)
      .maybeSingle();
    if (error) throw error;
    return data
      ? {
          title: "Finance partner",
          fields: [
            ["Partner", data.name],
            ["Contact", sourceValue(data.contact)],
            ["Partner ID", data.id],
          ],
        }
      : null;
  }

  // L-3: a free-text manual-income category has no document to resolve
  // to — add_manual_income writes ref_id NULL and the entry itself is the
  // source. (Rows with ref_id NULL never reach here: loadTransactionSource
  // returns null early and the dialog says "No source record is linked",
  // which is accurate for them. This branch is for legacy rows that carry
  // a ref_id with a free-text income category, which used to fall through
  // to the expenses lookup and report "no linked source".)
  if (isFreeTextManualIncome(tx)) return manualIncomeSource(tx);

  const { data, error } = await supabase
    .from("expenses")
    .select(
      "id,voucher_no,expense_date,category,amount,status,bill_no,note,method,attachment_url,approved_at",
    )
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  return data
    ? {
        title: "Expense",
        receiptUrl: data.attachment_url,
        fields: [
          ["Voucher", sourceValue(data.voucher_no)],
          ["Date", data.expense_date],
          ["Category", data.category],
          ["Amount", taka(data.amount)],
          ["Method", methodLabel(data.method)],
          ["Bill / token", sourceValue(data.bill_no)],
          ["Status", data.status],
          ["Approved at", data.approved_at ? new Date(data.approved_at).toLocaleString() : "—"],
          ["Note", sourceValue(data.note)],
        ],
      }
    : null;
}

/**
 * Mirror of reverse_manual_transaction (drizzle/migrations/0029) for the
 * Reverse button. The RPC accepts a row only when ALL of these hold:
 * - the caller is HQ or an accountant / branch manager of the row's branch
 *   (canReverseRole),
 * - kind is income (add_manual_income only ever writes income),
 * - ref_id IS NULL and category is not 'Reversal',
 * - the row has not already been reversed (a Reversal row points at it),
 * - an audit_logs row action='add_manual_income' names the transaction.
 *
 * The last check is the one the old button missed: legacy rows inserted
 * directly through the pre-C-1 open income policy (e.g. a 'Sales' row with
 * ref_id NULL) pass every column check but the RPC rejects them, so the
 * button must not be offered for them.
 *
 * audit_logs is HQ-readable only (RLS "hq read audit"), so manualIncomeIds
 * is null for branch staff: the column checks are the best the client can
 * do there and the RPC remains the final guard (its error toast still
 * explains the rejection). While the HQ lookup is loading, the caller passes
 * null too, so genuine rows never flicker away — a legacy row may briefly
 * show Reverse until the set arrives.
 */
export type ReversibleTransactionRow = Pick<TransactionRow, "id" | "kind" | "category" | "ref_id">;

export function isReversibleTransaction(
  x: ReversibleTransactionRow,
  opts: {
    canReverseRole: boolean;
    manualIncomeIds: Set<string> | null;
    reversedIds: Set<string>;
  },
): boolean {
  if (!opts.canReverseRole) return false;
  if (x.kind !== "income") return false;
  if (x.ref_id !== null) return false;
  if (x.category === "Reversal") return false;
  if (opts.reversedIds.has(x.id)) return false;
  if (opts.manualIncomeIds !== null && !opts.manualIncomeIds.has(x.id)) return false;
  return true;
}

/**
 * Mirror of add_manual_income (drizzle/migrations/0022) for the manual
 * income form: HQ writers, or an accountant / branch manager of the branch
 * itself (and never "all branches" — one branch must be picked).
 *
 * L-20 note: the audit cited the superseded 0017 text, under which only
 * the accountant passed the check, and the UI offering the form to a
 * branch manager looked like a mismatch. But 0022 — whose header says
 * "The check now matches what it says" — already lets a branch manager
 * add income, so UI and server already agree in-tree; removing
 * branch_manager from the UI would break that agreement, not fix it.
 * The matching error text ("Only an accountant, branch manager or admin
 * can add an income entry") is accurate under 0022 as well.
 */
export function canAddManualIncome(
  me: Pick<Me, "canWriteHq" | "branch_id" | "roles"> | null | undefined,
  branch: string,
): boolean {
  return (
    !!me &&
    !!branch &&
    branch !== "all" &&
    (me.canWriteHq ||
      (me.branch_id === branch &&
        me.roles.some((r) => ["branch_manager", "accountant"].includes(r))))
  );
}

/**
 * Mirror of save_daily_cash_opening (0024) and record_hq_deposit (0029)
 * for the DailyCash card: the same people as manual income — HQ writers,
 * or an accountant / branch manager of the branch itself. Kept as its own
 * function (rather than aliasing canAddManualIncome) so a future
 * server-rule change on either side stays visible here.
 */
export function canWriteDailyCash(
  me: Pick<Me, "canWriteHq" | "branch_id" | "roles"> | null | undefined,
  branch: string,
): boolean {
  return (
    !!me &&
    !!branch &&
    branch !== "all" &&
    (me.canWriteHq ||
      (me.branch_id === branch &&
        me.roles.some((r) => ["branch_manager", "accountant"].includes(r))))
  );
}

function Accounts() {
  const { t } = useT();
  const { data: me } = useMe();
  const qc = useQueryClient();
  const online = useOnline();
  const isSuperAdminUser = isSuperAdmin(me);
  const [editingManualIncome, setEditingManualIncome] = useState<TransactionRow | null>(null);
  const [editingHqDeposit, setEditingHqDeposit] = useState<TransactionRow | null>(null);
  const [branch, setBranch] = useState("");
  const [search, setSearch] = useState("");
  const [kindFilter, setKindFilter] = useState("all");
  const [methodFilter, setMethodFilter] = useState("all");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [selectedTransaction, setSelectedTransaction] = useState<TransactionRow | null>(null);
  const [from, setFrom] = useState(firstOfMonth);
  const [to, setTo] = useState(dhakaDate);
  const [f, setF] = useState({
    category: "Other income",
    amount: "",
    method: "cash",
    note: "",
  });
  const { data: branches = [] } = useBranches();
  const { data = [], error } = useQuery({
    queryKey: ["transactions", branch],
    // H-1: money lists live at most a day in cache (see query-invalidation.ts).
    gcTime: MONEY_CACHE_TTL_MS,
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase.from("transactions").select("*").order("created_at", { ascending: false });
      if (branch !== "all") q = q.eq("branch_id", branch);
      return fetchAllPages(q);
    },
  });
  // Ids of transactions add_manual_income actually created (audit log).
  // The reverse RPC only reverses those; see isReversibleTransaction.
  // audit_logs is HQ-readable only, so this stays disabled for branch staff.
  // The query data MUST stay JSON-serializable (string[]): the React
  // Query cache is persisted to IndexedDB as JSON, and a Set round-trips
  // to a plain {} — the restored value then crashed Accounts render on
  // `manualIncomeIds.has(...)` ("has is not a function") for HQ users
  // after every app reload. `select` rebuilds the Set on every read,
  // including restored data, and tolerates a poisoned pre-fix cache.
  const { data: manualIncomeIds } = useQuery({
    queryKey: ["manual-income-transactions"],
    gcTime: MONEY_CACHE_TTL_MS,
    enabled: !!me?.isHq,
    select: toManualIncomeIdSet,
    queryFn: async () => {
      const rows = await fetchAllPages(
        supabase.from("audit_logs").select("details").eq("action", "add_manual_income"),
      );
      const ids: string[] = [];
      for (const row of rows) {
        const details: unknown = row.details;
        if (typeof details === "object" && details !== null) {
          const id = (details as { transaction?: unknown }).transaction;
          if (typeof id === "string") ids.push(id);
        }
      }
      return ids;
    },
  });
  const bname = (id: string) => branches.find((b) => b.id === id)?.name ?? "";
  const canAddIncome = canAddManualIncome(me, branch);
  const canDailyCash = canWriteDailyCash(me, branch);
  const canReverse = (x: { branch_id: string }) =>
    !!me &&
    (me.canWriteHq ||
      (me.branch_id === x.branch_id &&
        me.roles.some((r) => ["branch_manager", "accountant"].includes(r))));
  const reversedIds = new Set(
    data
      .filter(
        (x): x is typeof x & { ref_id: string } => x.category === "Reversal" && x.ref_id !== null,
      )
      .map((x) => x.ref_id),
  );

  // The ledger the user is actually looking at: branch + period + search.
  const dateAndSearchRows = data.filter((x) => {
    const at = new Date(x.created_at);
    if (from && at < new Date(dhakaDayStartIso(from))) return false;
    if (to && at > new Date(dhakaDayEndIso(to))) return false;
    if (
      search &&
      !`${x.category} ${x.note ?? ""} ${bname(x.branch_id)} ${x.method ?? ""} ${x.id} ${x.ref_id ?? ""}`
        .toLowerCase()
        .includes(search.toLowerCase())
    )
      return false;
    return true;
  });
  const categoryRows = summarizeLedgerCategories(dateAndSearchRows);
  const shown = filterLedgerRows(dateAndSearchRows, kindFilter, methodFilter).filter(
    (row) => categoryFilter === "all" || row.category === categoryFilter,
  );
  const { income, expense, netMovement, byMethod } = summarizeLedger(dateAndSearchRows);

  async function add() {
    if (branch === "all" || !branch) {
      toast.error("Choose one branch before adding an entry");
      return;
    }
    if (!f.category.trim()) {
      toast.error("Enter a category");
      return;
    }
    const amount = Number(f.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      toast.error("Enter an amount greater than zero");
      return;
    }
    const { error } = await supabase.rpc("add_manual_income", {
      _branch: branch,
      _category: f.category.trim(),
      _amount: amount,
      _note: f.note.trim(),
      _method: f.method,
    });
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Entry saved");
    setF({ ...f, amount: "", note: "" });
    qc.invalidateQueries({ queryKey: ["transactions"] });
  }

  async function reverse(id: string) {
    const reason = window.prompt("Why does this income entry need reversal?");
    if (!reason?.trim()) return;
    const { error } = await supabase.rpc("reverse_manual_transaction", {
      _transaction: id,
      _reason: reason.trim(),
    });
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Reversal recorded");
    qc.invalidateQueries({ queryKey: ["transactions"] });
  }

  // Phase 1 (0072): Super Admin only, online only, reason required — the
  // delete_sale confirm-then-prompt pattern in sales.tsx. The RPC is the
  // final guard; the buttons are hidden for everyone else.
  const offlineTitle = online ? undefined : t("Connect to the internet to edit or delete entries");

  async function deleteManualIncomeRow(x: TransactionRow) {
    if (!online) {
      toast.error(t("Connect to the internet to edit or delete entries"));
      return;
    }
    const reason = askDeleteReason(
      `${t("Delete this income entry permanently?")} ${x.category} — ${taka(Number(x.amount))}`,
      "Reason for deleting this income entry?",
    );
    if (!reason) return;
    try {
      await deleteManualIncome(x.id, reason);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not delete the income entry");
      return;
    }
    toast.success(t("Income entry deleted"));
    await invalidateAfterCrud(qc);
    await invalidateQueryRoots(qc, ["manual-income-transactions"]);
  }

  // Full-CRUD Phase 7 list audit: HQ deposit rows in this cashbook table
  // had Edit/Delete only in the DailyCash section below (which needs a
  // single branch selected). A Super Admin reading the cashbook can now
  // fix a wrong deposit here too — same dialog and RPC as DailyCash
  // (0072), same confirm + reason flow as the manual-income delete
  // above. The DailyCash buttons stay: they are the per-day view of
  // the same rows.
  async function deleteHqDepositRow(x: TransactionRow) {
    if (!online) {
      toast.error(t("Connect to the internet to edit or delete entries"));
      return;
    }
    const reason = askDeleteReason(
      `${t("Delete this deposit permanently?")} ${x.category} — ${taka(Number(x.amount))}`,
      "Reason for deleting this deposit?",
    );
    if (!reason) return;
    try {
      await deleteHqDeposit(x.id, reason);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not delete the deposit");
      return;
    }
    toast.success(t("Deposit deleted"));
    await invalidateAfterCrud(qc);
  }

  function exportCsv() {
    if (from && to && from > to) {
      toast.error(t("The From date cannot be after the To date."));
      return;
    }
    downloadCsv(
      shown.map((x) => ({
        Date: new Date(x.created_at).toLocaleString(),
        Branch: bname(x.branch_id),
        Category: x.category,
        Note: x.note ?? "",
        Method: methodLabel(x.method ?? "cash"),
        Type: x.kind,
        Amount: Number(x.amount),
      })),
      `accounts-${from || "all"}-to-${to || "all"}.csv`,
    );
  }

  const filtered = !!(from || to || search);
  const hasDrilldownFilter =
    kindFilter !== "all" || methodFilter !== "all" || categoryFilter !== "all";
  const periodError = !!(from && to && from > to);

  return (
    <div>
      <PageHeader title={t("Accounts")}>
        <BranchPicker value={branch} onChange={setBranch} allowAll />
        <ServerRefreshButton queryKeys={[["transactions"], ["manual-income-transactions"]]} />
      </PageHeader>
      <div className="mb-4 flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <label className="text-xs text-muted-foreground" htmlFor="acc-from">
            From
          </label>
          <Input
            id="acc-from"
            type="date"
            className="w-40"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <label className="text-xs text-muted-foreground" htmlFor="acc-to">
            To
          </label>
          <Input
            id="acc-to"
            type="date"
            className="w-40"
            value={to}
            onChange={(e) => setTo(e.target.value)}
          />
        </div>
        {(from || to) && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setFrom("");
              setTo("");
            }}
          >
            All time
          </Button>
        )}
        <Button
          variant="outline"
          size="sm"
          onClick={exportCsv}
          disabled={!shown.length || periodError}
        >
          Export CSV
        </Button>
      </div>
      {periodError && (
        <p className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {t("The From date cannot be after the To date.")}
        </p>
      )}
      {branch && branch !== "all" && (
        <DailyCash
          branch={branch}
          canWrite={canDailyCash}
          isSuperAdmin={isSuperAdminUser}
          onShowTransactions={(day) => {
            setFrom(day);
            setTo(day);
            setSearch("");
            setKindFilter("all");
            setMethodFilter("all");
            setCategoryFilter("all");
            document.getElementById("account-transactions")?.scrollIntoView({ behavior: "smooth" });
          }}
        />
      )}
      <div className="mb-4 grid gap-4 sm:grid-cols-3">
        <Card className="p-5">
          <div className="text-xs uppercase text-muted-foreground">{t("Income")}</div>
          <div className="mt-1 font-display text-2xl text-success tabular">{taka(income)}</div>
          <Button
            variant="link"
            size="sm"
            className="h-auto p-0"
            onClick={() => {
              setKindFilter(kindFilter === "income" ? "all" : "income");
              setMethodFilter("all");
              setCategoryFilter("all");
            }}
          >
            {t("View income entries")}
          </Button>
        </Card>
        <Card className="p-5">
          <div className="text-xs uppercase text-muted-foreground">{t("Expense")}</div>
          <div className="mt-1 font-display text-2xl text-destructive tabular">{taka(expense)}</div>
          <Button
            variant="link"
            size="sm"
            className="h-auto p-0"
            onClick={() => {
              setKindFilter(kindFilter === "expense" ? "all" : "expense");
              setMethodFilter("all");
              setCategoryFilter("all");
            }}
          >
            {t("View expense entries")}
          </Button>
        </Card>
        <Card className="border-accent bg-accent/15 p-5">
          <div className="text-xs uppercase text-muted-foreground">
            {t("Net movement (all methods)")}
          </div>
          <div className="mt-1 font-display text-2xl tabular">{taka(netMovement)}</div>
          {filtered && (
            <div className="mt-1 text-xs text-muted-foreground">{t("for the selected period")}</div>
          )}
          <Button
            variant="link"
            size="sm"
            className="h-auto p-0"
            onClick={() => {
              setKindFilter("all");
              setMethodFilter("all");
              setCategoryFilter("all");
            }}
          >
            {t("View all entries")}
          </Button>
        </Card>
      </div>
      {byMethod.some((m) => m.in || m.out) && (
        <div className="mb-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {byMethod
            .filter((m) => m.in || m.out)
            .map((m) => (
              <button
                type="button"
                key={m.method}
                className="text-left"
                aria-pressed={methodFilter === m.method}
                onClick={() => {
                  setMethodFilter(methodFilter === m.method ? "all" : m.method);
                  setKindFilter("all");
                  setCategoryFilter("all");
                }}
              >
                <Card
                  className={`h-full p-4 ${methodFilter === m.method ? "border-primary ring-1 ring-primary" : ""}`}
                >
                  <div className="text-xs uppercase text-muted-foreground">
                    {methodLabel(m.method)}
                  </div>
                  <div className="mt-1 font-display text-xl tabular">{taka(m.net)}</div>
                  <div className="mt-1 text-xs text-muted-foreground tabular">
                    +{taka(m.in)} / −{taka(m.out)}
                  </div>
                </Card>
              </button>
            ))}
        </div>
      )}
      {categoryRows.length > 0 && (
        <div className="mb-4">
          <div className="mb-2 text-xs font-semibold uppercase text-muted-foreground">
            {t("Drill down by category")}
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {categoryRows.map((row) => (
              <button
                type="button"
                key={row.category}
                className="text-left"
                aria-pressed={categoryFilter === row.category}
                onClick={() => {
                  setCategoryFilter(categoryFilter === row.category ? "all" : row.category);
                  setKindFilter("all");
                  setMethodFilter("all");
                }}
              >
                <Card
                  className={`h-full p-3 ${categoryFilter === row.category ? "border-primary ring-1 ring-primary" : ""}`}
                >
                  <div className="truncate text-sm font-medium" title={row.category}>
                    {row.category}
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground tabular">
                    +{taka(row.in)} / −{taka(row.out)}
                  </div>
                  <div className="mt-1 text-sm font-semibold tabular">{taka(row.net)}</div>
                </Card>
              </button>
            ))}
          </div>
        </div>
      )}
      {canAddIncome && (
        <Card className="mb-4 flex flex-wrap items-end gap-2 p-4">
          <div className="space-y-1">
            <label className="text-xs text-muted-foreground" htmlFor="acc-cat">
              {t("Income category")}
            </label>
            <Input
              id="acc-cat"
              className="w-40"
              placeholder={t("Income category")}
              value={f.category}
              onChange={(e) => setF({ ...f, category: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs text-muted-foreground" htmlFor="acc-amount">
              {t("Amount")}
            </label>
            <Input
              id="acc-amount"
              type="number"
              className="w-36"
              placeholder={t("Amount")}
              value={f.amount}
              onChange={(e) => setF({ ...f, amount: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs text-muted-foreground" htmlFor="acc-method">
              Method
            </label>
            <select
              id="acc-method"
              className="h-9 rounded-md border bg-background px-2 text-sm"
              value={f.method}
              onChange={(e) => setF({ ...f, method: e.target.value })}
            >
              {METHODS.map((m) => (
                <option key={m} value={m}>
                  {methodLabel(m)}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-xs text-muted-foreground" htmlFor="acc-note">
              {t("Note")}
            </label>
            <Input
              id="acc-note"
              className="w-64"
              placeholder={t("Note")}
              value={f.note}
              onChange={(e) => setF({ ...f, note: e.target.value })}
            />
          </div>
          <Button onClick={add} disabled={!(Number(f.amount) > 0) || !f.category.trim()}>
            {t("Add")}
          </Button>
        </Card>
      )}
      {branch && <PartnerAccounts branch={branch} />}
      <Input
        className="mb-3 max-w-sm bg-card"
        aria-label="Search transactions"
        placeholder="Search category, note, branch or method"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      {hasDrilldownFilter && (
        <div className="mb-3 flex items-center gap-2 text-sm text-muted-foreground">
          {t("Showing filtered entries")}
          {kindFilter !== "all" && <span className="capitalize">· {kindFilter}</span>}
          {methodFilter !== "all" && <span>· {methodLabel(methodFilter)}</span>}
          {categoryFilter !== "all" && <span>· {categoryFilter}</span>}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setKindFilter("all");
              setMethodFilter("all");
              setCategoryFilter("all");
            }}
          >
            {t("Clear filters")}
          </Button>
        </div>
      )}
      {error && (
        <p className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          Could not load the ledger: {error.message}
        </p>
      )}
      <Card>
        <div id="account-transactions" />
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("Date")}</TableHead>
              <TableHead>{t("Branch")}</TableHead>
              <TableHead>{t("Category")}</TableHead>
              <TableHead>{t("Note")}</TableHead>
              <TableHead>Method</TableHead>
              <TableHead className="text-right">{t("Amount")}</TableHead>
              <TableHead>{t("Details")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((x) => (
              <TableRow key={x.id}>
                <TableCell>{new Date(x.created_at).toLocaleString()}</TableCell>
                <TableCell>{bname(x.branch_id)}</TableCell>
                <TableCell>{x.category}</TableCell>
                <TableCell className="text-muted-foreground">{x.note}</TableCell>
                <TableCell>{methodLabel(x.method ?? "cash")}</TableCell>
                <TableCell
                  className={`text-right tabular ${x.kind === "income" ? "text-success" : "text-destructive"}`}
                >
                  {x.kind === "income" ? "+" : "−"} {taka(x.amount)}
                </TableCell>
                <TableCell>
                  <div className="flex justify-end gap-1">
                    <Button size="sm" variant="ghost" onClick={() => setSelectedTransaction(x)}>
                      {t("Details")}
                    </Button>
                    {isReversibleTransaction(x, {
                      canReverseRole: canReverse(x),
                      manualIncomeIds: manualIncomeIds ?? null,
                      reversedIds,
                    }) && (
                      <Button size="sm" variant="outline" onClick={() => reverse(x.id)}>
                        Reverse
                      </Button>
                    )}
                    {isSuperAdminUser && isEditableManualIncome(x, manualIncomeIds ?? null) && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!online}
                        title={offlineTitle}
                        onClick={() => setEditingManualIncome(x)}
                      >
                        {t("Edit")}
                      </Button>
                    )}
                    {isSuperAdminUser &&
                      isDeletableManualIncome(x, manualIncomeIds ?? null, reversedIds) && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="text-destructive"
                          disabled={!online}
                          title={offlineTitle}
                          onClick={() => void deleteManualIncomeRow(x)}
                        >
                          {t("Delete")}
                        </Button>
                      )}
                    {isSuperAdminUser && isHqDepositRow(x) && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!online}
                        title={offlineTitle}
                        onClick={() => setEditingHqDeposit(x)}
                      >
                        {t("Edit")}
                      </Button>
                    )}
                    {isSuperAdminUser && isHqDepositRow(x) && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="text-destructive"
                        disabled={!online}
                        title={offlineTitle}
                        onClick={() => void deleteHqDepositRow(x)}
                      >
                        {t("Delete")}
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
            {shown.length === 0 && (
              <TableRow>
                <TableCell colSpan={7} className="py-8 text-center text-muted-foreground">
                  {data.length
                    ? t("No entries match the selected filters.")
                    : t("No transactions yet.")}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
      {selectedTransaction && (
        <TransactionDetailsDialog
          transaction={selectedTransaction}
          branchName={bname(selectedTransaction.branch_id)}
          onClose={() => setSelectedTransaction(null)}
        />
      )}
      <EditManualIncomeDialog
        entry={editingManualIncome}
        onClose={() => setEditingManualIncome(null)}
        onSaved={() => void invalidateQueryRoots(qc, ["manual-income-transactions"])}
      />
      <EditHqDepositDialog deposit={editingHqDeposit} onClose={() => setEditingHqDeposit(null)} />
    </div>
  );
}

function TransactionDetailsDialog({
  transaction,
  branchName,
  onClose,
}: {
  transaction: TransactionRow;
  branchName: string;
  onClose: () => void;
}) {
  const { t } = useT();
  const {
    data: source,
    error,
    isFetching,
  } = useQuery({
    queryKey: ["transaction-source", transaction.id],
    enabled: !!transaction.ref_id,
    queryFn: () => loadTransactionSource(transaction),
  });
  const fields: [string, string][] = [
    [t("Transaction ID"), transaction.id],
    [t("Branch"), branchName],
    [t("Date"), new Date(transaction.created_at).toLocaleString()],
    [t("Type"), transaction.kind],
    [t("Category"), transaction.category],
    [t("Amount"), taka(transaction.amount)],
    [t("Method"), methodLabel(transaction.method ?? "cash")],
    [t("Note"), sourceValue(transaction.note)],
    [t("Source reference"), sourceValue(transaction.ref_id)],
  ];
  if (transaction.created_by) {
    fields.push([t("Recorded by user ID"), transaction.created_by]);
  }
  const receiptUrl = source?.receiptUrl ? safeUrl(source.receiptUrl) : null;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("Transaction details")}</DialogTitle>
          <DialogDescription>
            {t("Trace this ledger entry to its source record.")}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
          {fields.map(([label, value]) => (
            <div key={label} className="min-w-0">
              <div className="text-xs text-muted-foreground">{label}</div>
              <div className="break-all text-sm">{value}</div>
            </div>
          ))}
        </div>
        {!transaction.ref_id && (
          <p className="text-sm text-muted-foreground">
            {t("No source record is linked to this transaction.")}
          </p>
        )}
        {transaction.ref_id && (
          <div className="border-t pt-4">
            <h3 className="mb-2 font-semibold">{t("Linked source")}</h3>
            {isFetching && <p className="text-sm text-muted-foreground">{t("Loading source…")}</p>}
            {error && (
              <p className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
                {t("Could not load the linked source")}: {error.message}
              </p>
            )}
            {!isFetching && !error && !source && (
              <p className="text-sm text-muted-foreground">
                {t("No linked source record is available for this entry.")}
              </p>
            )}
            {source && (
              <>
                <h4 className="mb-2 text-sm font-medium">{t(source.title)}</h4>
                <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
                  {source.fields.map(([label, value]) => (
                    <div key={label} className="min-w-0">
                      <div className="text-xs text-muted-foreground">{t(label)}</div>
                      <div className="break-all text-sm">{value}</div>
                    </div>
                  ))}
                </div>
                <div className="mt-4 flex flex-wrap gap-2">
                  {source.saleId && (
                    <Button size="sm" asChild>
                      <Link to="/receipt/$saleId" params={{ saleId: source.saleId }}>
                        {t("Open invoice")}
                      </Link>
                    </Button>
                  )}
                  {source.purchaseId && (
                    <Button size="sm" variant="outline" asChild>
                      <Link
                        to="/purchase-print/$purchaseId"
                        params={{ purchaseId: source.purchaseId }}
                      >
                        {t("Open purchase")}
                      </Link>
                    </Button>
                  )}
                  {receiptUrl && (
                    <Button size="sm" variant="outline" asChild>
                      <a href={receiptUrl} target="_blank" rel="noreferrer noopener">
                        {t("Open receipt")}
                      </a>
                    </Button>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
