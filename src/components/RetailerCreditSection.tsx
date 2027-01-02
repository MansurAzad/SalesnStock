import { SaleDetailButton } from "@/components/SalePurchaseDetail";
import { EntryDateField } from "@/components/EntryDateField";
import { applyEntryDate } from "@/lib/entry-date";
import { localToday } from "@/lib/date";
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  HandCoins,
  MessageCircle,
  Pencil,
  Plus,
  Printer,
  ReceiptText,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { taka } from "@/lib/erp";
import { fetchPriceList, isBelowMinimum } from "@/lib/price-list";
import { useT } from "@/lib/i18n";
import type { Retailer, RetailerSrAssignment } from "@/lib/retailers";
import {
  RETAILER_METHOD_LABELS,
  RETAILER_PAYMENT_METHODS,
  activeWriteOffAllocations,
  agingReport,
  assignmentBalances,
  buildRetailerCollectionOfflinePayload,
  buildRetailerCreditSaleOfflinePayload,
  canTransactAssignment,
  collectionsInMonth,
  commissionTotalsPerSr,
  createRetailerCreditSale,
  creditLocalDate,
  creditSalePreview,
  daysBetween,
  deleteRetailerCollection,
  deleteRetailerCreditSale,
  dueReminders,
  fetchDealerStock,
  fetchRetailerCollectionAllocations,
  fetchRetailerCollections,
  fetchRetailerCreditSaleItems,
  fetchRetailerCreditSales,
  fetchRetailerLedger,
  fetchRetailerWriteOffAllocations,
  fetchRetailerWriteOffs,
  fetchSrCommissionAccruals,
  fifoAllocationPreview,
  isReturnedSale,
  isSuperAdmin,
  num,
  openingUnpaidPerAssignment,
  provisionalOfflineRef,
  queuedRetailerNetByAssignment,
  queuedRetailerOps,
  recordRetailerCollection,
  recordRetailerWriteOff,
  retailerOfflineDisplay,
  returnRetailerCreditSale,
  saleBalance,
  saleWrittenOff,
  salePaidTotal,
  searchStock,
  setRetailerChequeStatus,
  stockForBrand,
  stockItemLabel,
  unpaidInvoices,
  updateRetailerCollection,
  updateRetailerCreditSale,
  validateCollectionInput,
  validateCreditSaleInput,
  validateReason,
  validateWriteOffInput,
  voidRetailerWriteOff,
  whatsappLink,
  type AllocationDraft,
  type DealerStockItem,
  type RetailerCollection,
  type RetailerCreditSale,
  type RetailerCreditSaleItem,
  type RetailerWriteOff,
  type RetailerWriteOffAllocation,
} from "@/lib/retailer-credit";
import {
  enqueue,
  isNetworkError,
  offlineSoldIds,
  useOnline,
  useOutbox,
  type OutboxOp,
} from "@/lib/offline";
import { statementInRange, tableSheet } from "@/lib/retailer-reports";
import { downloadXlsx } from "@/lib/xlsx";
import { RetailerReportsSection } from "@/components/RetailerReportsSection";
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
import { Textarea } from "@/components/ui/textarea";

// Dealer House 360° Phase 2+3 UI: retailer credit sales, collections,
// statement, ageing, due reminders and SR commission. All money writes
// go through the 0093 RPCs (server re-checks role/limits/stock); the
// gates here only decide which buttons render. An SR only ever sees
// their own assignments (RLS + the visibleAssignments filter upstream).

export type RetailerCreditSectionProps = {
  retailers: Retailer[];
  assignments: RetailerSrAssignment[];
  me: { id: string; roles: string[] } | null;
  srName: (userId: string) => string;
  approver: boolean;
  reader: boolean;
};

const ALL = "all";
const fmtDate = (value: string | null | undefined) => (value ? value.slice(0, 10) : "—");

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Open a clean print window (invoice / receipt / statement). */
function openPrintWindow(title: string, bodyHtml: string): boolean {
  const win = window.open("", "_blank", "width=800,height=900");
  if (!win) return false;
  win.document.write(
    `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
      `<style>body{font-family:system-ui,sans-serif;margin:24px;color:#111}` +
      `h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:16px 0 6px}` +
      `table{width:100%;border-collapse:collapse;font-size:13px}` +
      `th,td{border:1px solid #ccc;padding:5px 7px;text-align:left}` +
      `td.n,th.n{text-align:right}.muted{color:#555;font-size:12px}` +
      `.total{font-weight:700}</style></head><body>${bodyHtml}</body></html>`,
  );
  win.document.close();
  win.focus();
  window.setTimeout(() => win.print(), 250);
  return true;
}

type LastResult = {
  title: string;
  bodyHtml: string;
  waText: string;
  phone: string | null;
};

type ReasonAction =
  | { kind: "delete-sale"; sale: RetailerCreditSale }
  | { kind: "return-sale"; sale: RetailerCreditSale }
  | { kind: "delete-collection"; collection: RetailerCollection }
  | { kind: "cheque-clear"; collection: RetailerCollection }
  | { kind: "cheque-bounce"; collection: RetailerCollection }
  | { kind: "void-writeoff"; writeOff: RetailerWriteOff };

export function RetailerCreditSection({
  retailers,
  assignments,
  me,
  srName,
  approver,
  reader,
}: RetailerCreditSectionProps) {
  const { t } = useT();
  const qc = useQueryClient();
  const roles = me?.roles ?? [];
  const superAdmin = isSuperAdmin(roles);
  const today = creditLocalDate();

  const [selected, setSelected] = useState<string>(ALL);
  const [busy, setBusy] = useState<string | null>(null);
  const [saleOpen, setSaleOpen] = useState(false);
  const [collectionFor, setCollectionFor] = useState<
    { mode: "create" } | { mode: "edit"; collection: RetailerCollection } | null
  >(null);
  const [editSale, setEditSale] = useState<RetailerCreditSale | null>(null);
  const [reasonAction, setReasonAction] = useState<ReasonAction | null>(null);
  const [lastResult, setLastResult] = useState<LastResult | null>(null);
  const [writeOffOpen, setWriteOffOpen] = useState(false);
  const [statementFrom, setStatementFrom] = useState("");
  const [statementTo, setStatementTo] = useState("");

  const salesQuery = useQuery({
    queryKey: ["retailer-credit-sales"],
    queryFn: async () => {
      const sales = await fetchRetailerCreditSales();
      const items = await fetchRetailerCreditSaleItems(sales.map((s) => s.id));
      return { sales, items };
    },
    retry: false,
  });
  const collectionsQuery = useQuery({
    queryKey: ["retailer-credit-collections"],
    queryFn: fetchRetailerCollections,
    retry: false,
  });
  const allocationsQuery = useQuery({
    queryKey: ["retailer-credit-allocations"],
    queryFn: fetchRetailerCollectionAllocations,
    retry: false,
  });
  const ledgerQuery = useQuery({
    queryKey: ["retailer-credit-ledger"],
    queryFn: fetchRetailerLedger,
    retry: false,
  });
  const writeOffsQuery = useQuery({
    queryKey: ["retailer-credit-write-offs"],
    queryFn: fetchRetailerWriteOffs,
    retry: false,
  });
  const writeOffAllocationsQuery = useQuery({
    queryKey: ["retailer-credit-write-off-allocations"],
    queryFn: fetchRetailerWriteOffAllocations,
    retry: false,
  });
  const commissionsQuery = useQuery({
    queryKey: ["retailer-credit-commissions"],
    queryFn: fetchSrCommissionAccruals,
    retry: false,
  });
  const stockQuery = useQuery({
    queryKey: ["retailer-credit-stock"],
    queryFn: fetchDealerStock,
    retry: false,
  });

  const sales = useMemo(() => salesQuery.data?.sales ?? [], [salesQuery.data]);
  const saleItems = useMemo(() => salesQuery.data?.items ?? [], [salesQuery.data]);
  const collections = useMemo(() => collectionsQuery.data ?? [], [collectionsQuery.data]);
  const allocations = useMemo(() => allocationsQuery.data ?? [], [allocationsQuery.data]);
  const ledger = useMemo(() => ledgerQuery.data ?? [], [ledgerQuery.data]);
  const commissions = useMemo(() => commissionsQuery.data ?? [], [commissionsQuery.data]);
  const writeOffs = useMemo(() => writeOffsQuery.data ?? [], [writeOffsQuery.data]);
  const writeOffAllocationsAll = useMemo(
    () => writeOffAllocationsQuery.data ?? [],
    [writeOffAllocationsQuery.data],
  );
  const writeOffAllocations = useMemo(
    () => activeWriteOffAllocations(writeOffs, writeOffAllocationsAll),
    [writeOffs, writeOffAllocationsAll],
  );
  const stock = useMemo(() => stockQuery.data ?? [], [stockQuery.data]);

  // Offline queue (0111): this device's queued retailer sales/collections.
  const online = useOnline();
  const meId = me?.id;
  const box = useOutbox(meId);
  const retailerOps = useMemo(
    () => queuedRetailerOps(box.ops.filter((o) => o.user_id === meId)),
    [box.ops, meId],
  );
  const queuedNet = useMemo(() => queuedRetailerNetByAssignment(retailerOps), [retailerOps]);
  const queuedNetTotal = useMemo(
    () => [...queuedNet.values()].reduce((sum, v) => sum + v, 0),
    [queuedNet],
  );
  // Phones already handed over in a pending offline sale (POS or retailer
  // credit) must not be offered again from the cached stock list.
  const pickerStock = useMemo(() => {
    const sold = offlineSoldIds(box.ops);
    return sold.size ? stock.filter((item) => !sold.has(item.id)) : stock;
  }, [stock, box.ops]);

  const retailerById = useMemo(() => new Map(retailers.map((r) => [r.id, r])), [retailers]);
  const assignmentById = useMemo(() => new Map(assignments.map((a) => [a.id, a])), [assignments]);
  const itemsBySale = useMemo(() => {
    const map = new Map<string, RetailerCreditSaleItem[]>();
    for (const item of saleItems) {
      const list = map.get(item.sale_id) ?? [];
      list.push(item);
      map.set(item.sale_id, list);
    }
    return map;
  }, [saleItems]);

  const balances = useMemo(() => assignmentBalances(ledger), [ledger]);
  const openingUnpaid = useMemo(
    () =>
      openingUnpaidPerAssignment(
        assignments,
        collections,
        allocations,
        writeOffs,
        writeOffAllocations,
      ),
    [assignments, collections, allocations, writeOffs, writeOffAllocations],
  );
  const aging = useMemo(
    () =>
      agingReport({
        sales,
        allocations,
        assignments,
        collections,
        today,
        writeOffs,
        writeOffAllocations,
      }),
    [sales, allocations, assignments, collections, today, writeOffs, writeOffAllocations],
  );
  const reminders = useMemo(
    () => dueReminders(sales, allocations, today, collections, writeOffAllocations),
    [sales, allocations, today, collections, writeOffAllocations],
  );
  const commissionRows = useMemo(() => commissionTotalsPerSr(commissions), [commissions]);

  // Projected balances include this device's queued offline due /
  // collections, so a second offline sale sees the first one's due in
  // the credit-limit check instead of selling against a stale balance.
  const projectedBalances = useMemo(() => {
    const map = new Map(balances);
    for (const [assignmentId, delta] of queuedNet)
      map.set(assignmentId, (map.get(assignmentId) ?? 0) + delta);
    return map;
  }, [balances, queuedNet]);
  const retailerBalances = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of assignments)
      map.set(a.retailer_id, (map.get(a.retailer_id) ?? 0) + (projectedBalances.get(a.id) ?? 0));
    return map;
  }, [assignments, projectedBalances]);
  const overdueRetailerIds = useMemo(
    () => new Set(reminders.map((r) => r.sale.retailer_id)),
    [reminders],
  );
  const totalDue = useMemo(
    () => assignments.reduce((sum, a) => sum + Math.max(0, balances.get(a.id) ?? 0), 0),
    [assignments, balances],
  );
  const overdueTotal = reminders.reduce((sum, r) => sum + r.balance, 0);
  const monthCollections = collectionsInMonth(collections, today.slice(0, 7));
  const commissionAccrued = commissionRows.reduce((sum, r) => sum + r.accrued, 0);

  const transactable = useMemo(
    () => (me ? assignments.filter((a) => canTransactAssignment(a, me, approver)) : []),
    [assignments, me, approver],
  );
  const canTransactOn = (assignmentId: string) => transactable.some((a) => a.id === assignmentId);

  // A credit sale needs an approved, active retailer (0093); collecting
  // against an existing account does not.
  const saleAssignments = useMemo(
    () =>
      transactable.filter((a) => {
        const retailer = retailerById.get(a.retailer_id);
        return retailer?.approval_status === "approved" && retailer?.status === "active";
      }),
    [transactable, retailerById],
  );

  const shownSales = sales.filter((s) => selected === ALL || s.assignment_id === selected);
  const shownCollections = collections.filter(
    (c) => selected === ALL || c.assignment_id === selected,
  );
  const shownWriteOffs = writeOffs.filter((w) => selected === ALL || w.assignment_id === selected);
  const statementRange =
    selected === ALL
      ? { openingBalance: 0, rows: [], closingBalance: 0 }
      : statementInRange(ledger, selected, statementFrom, statementTo);
  const statement = statementRange.rows;
  const selectedAssignment = selected === ALL ? null : assignmentById.get(selected);

  const loadError =
    salesQuery.error ??
    collectionsQuery.error ??
    allocationsQuery.error ??
    ledgerQuery.error ??
    writeOffsQuery.error ??
    commissionsQuery.error;
  const isLoading = salesQuery.isLoading || collectionsQuery.isLoading || ledgerQuery.isLoading;

  function assignmentLabel(assignment: RetailerSrAssignment): string {
    const retailer = retailerById.get(assignment.retailer_id);
    return `${retailer?.shop_name ?? t("Retailer")} — ${assignment.brand} — ${srName(assignment.sr_user_id)}`;
  }

  function refresh() {
    void qc.invalidateQueries({
      predicate: (query) =>
        typeof query.queryKey[0] === "string" &&
        (query.queryKey[0] as string).startsWith("retailer-credit-"),
    });
  }

  async function run(key: string, action: () => Promise<void>, success: string) {
    setBusy(key);
    try {
      await action();
      toast.success(t(success));
      refresh();
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setBusy(null);
    }
  }

  function print(title: string, bodyHtml: string) {
    if (!openPrintWindow(title, bodyHtml)) toast.error(t("Allow pop-ups to print"));
  }

  // --- Invoice / receipt / statement documents ---------------------------

  function invoiceHtml(sale: RetailerCreditSale): string {
    const retailer = retailerById.get(sale.retailer_id);
    const assignment = assignmentById.get(sale.assignment_id);
    const items = itemsBySale.get(sale.id) ?? [];
    const balance = saleBalance(sale, allocations, collections, writeOffAllocations);
    const rows = items
      .map(
        (item) =>
          `<tr><td>${escapeHtml([item.brand, item.model, item.variant].filter(Boolean).join(" "))}</td>` +
          `<td>${escapeHtml(item.imei ?? "")}</td><td class="n">${taka(item.price)}</td></tr>`,
      )
      .join("");
    return (
      `<h1>${escapeHtml(t("Retailer credit invoice"))} ${escapeHtml(sale.invoice_no)}</h1>` +
      `<p class="muted">${escapeHtml(retailer?.shop_name ?? "")} · ${escapeHtml(assignment?.brand ?? "")} · ` +
      `${escapeHtml(t("Date"))}: ${fmtDate(sale.created_at)} · ${escapeHtml(t("Due date"))}: ${fmtDate(sale.due_date)}</p>` +
      `<table><thead><tr><th>${escapeHtml(t("Phone model"))}</th><th>IMEI</th>` +
      `<th class="n">${escapeHtml(t("Price"))}</th></tr></thead><tbody>${rows}</tbody></table>` +
      `<p>${escapeHtml(t("Subtotal"))}: ${taka(sale.subtotal)}<br>` +
      `${escapeHtml(t("Discount"))}: ${taka(sale.discount)}<br>` +
      `<span class="total">${escapeHtml(t("Total"))}: ${taka(sale.total)}</span><br>` +
      `${escapeHtml(t("Paid"))}: ${taka(salePaidTotal(sale))}<br>` +
      (saleWrittenOff(sale.id, writeOffAllocations) > 0
        ? `${escapeHtml(t("Written off (মাফ)"))}: ${taka(saleWrittenOff(sale.id, writeOffAllocations))}<br>`
        : "") +
      `<span class="total">${escapeHtml(t("Balance due"))}: ${taka(balance)}</span></p>`
    );
  }

  function invoiceWaText(sale: RetailerCreditSale): string {
    const retailer = retailerById.get(sale.retailer_id);
    const balance = saleBalance(sale, allocations, collections, writeOffAllocations);
    return [
      `${t("Retailer credit invoice")} ${sale.invoice_no}`,
      retailer?.shop_name ?? "",
      `${t("Total")}: ${taka(sale.total)}`,
      `${t("Paid")}: ${taka(salePaidTotal(sale))}`,
      `${t("Balance due")}: ${taka(balance)}`,
      `${t("Due date")}: ${fmtDate(sale.due_date)}`,
    ]
      .filter(Boolean)
      .join("\n");
  }

  function receiptHtml(collection: RetailerCollection): string {
    const retailer = retailerById.get(collection.retailer_id);
    const assignment = assignmentById.get(collection.assignment_id);
    const own = allocations.filter((a) => a.collection_id === collection.id);
    const rows = own
      .map((a) => {
        const sale = a.sale_id ? sales.find((s) => s.id === a.sale_id) : null;
        const label =
          a.allocation_type === "invoice"
            ? `${t("Invoice")} ${sale?.invoice_no ?? ""}`
            : a.allocation_type === "opening"
              ? t("Opening due")
              : t("Advance");
        return `<tr><td>${escapeHtml(label)}</td><td class="n">${taka(a.amount)}</td></tr>`;
      })
      .join("");
    return (
      `<h1>${escapeHtml(t("Collection receipt"))} ${escapeHtml(collection.receipt_no)}</h1>` +
      `<p class="muted">${escapeHtml(retailer?.shop_name ?? "")} · ${escapeHtml(assignment?.brand ?? "")} · ` +
      `${escapeHtml(t("Date"))}: ${fmtDate(collection.collected_on)}</p>` +
      `<p><span class="total">${escapeHtml(t("Amount received"))}: ${taka(collection.amount)}</span><br>` +
      `${escapeHtml(t("Method"))}: ${escapeHtml(t(RETAILER_METHOD_LABELS[collection.method] ?? collection.method))}` +
      (collection.reference
        ? `<br>${escapeHtml(t("Reference"))}: ${escapeHtml(collection.reference)}`
        : "") +
      (collection.cheque_no
        ? `<br>${escapeHtml(t("Cheque"))}: ${escapeHtml(collection.cheque_no)} (${fmtDate(collection.cheque_date)})`
        : "") +
      `</p>` +
      (rows ? `<h2>${escapeHtml(t("Applied to"))}</h2><table><tbody>${rows}</tbody></table>` : "") +
      `<p>${escapeHtml(t("Balance due"))}: ${taka(Math.max(0, balances.get(collection.assignment_id) ?? 0))}</p>`
    );
  }

  function receiptWaText(collection: RetailerCollection): string {
    const retailer = retailerById.get(collection.retailer_id);
    return [
      `${t("Collection receipt")} ${collection.receipt_no}`,
      retailer?.shop_name ?? "",
      `${t("Amount received")}: ${taka(collection.amount)}`,
      `${t("Method")}: ${t(RETAILER_METHOD_LABELS[collection.method] ?? collection.method)}`,
      `${t("Balance due")}: ${taka(Math.max(0, balances.get(collection.assignment_id) ?? 0))}`,
    ]
      .filter(Boolean)
      .join("\n");
  }

  function statementHtml(): string {
    if (!selectedAssignment) return "";
    const rows = statement
      .map(
        (row) =>
          `<tr><td>${fmtDate(row.entry_date)}</td><td>${escapeHtml(t(entryTypeLabel(row.entry_type)))}</td>` +
          `<td>${escapeHtml(row.note ?? "")}</td><td class="n">${num(row.debit) ? taka(row.debit) : ""}</td>` +
          `<td class="n">${num(row.credit) ? taka(row.credit) : ""}</td>` +
          `<td class="n">${taka(row.running_balance)}</td></tr>`,
      )
      .join("");
    return (
      `<h1>${escapeHtml(t("Retailer statement"))}</h1>` +
      `<p class="muted">${escapeHtml(t("Opening balance"))}: ${taka(statementRange.openingBalance)}</p>` +
      `<p class="muted">${escapeHtml(assignmentLabel(selectedAssignment))} · ${today}</p>` +
      `<table><thead><tr><th>${escapeHtml(t("Date"))}</th><th>${escapeHtml(t("Type"))}</th>` +
      `<th>${escapeHtml(t("Note"))}</th><th class="n">${escapeHtml(t("Debit"))}</th>` +
      `<th class="n">${escapeHtml(t("Credit"))}</th><th class="n">${escapeHtml(t("Balance"))}</th></tr></thead>` +
      `<tbody>${rows}</tbody></table>` +
      `<p class="total">${escapeHtml(t("Closing balance"))}: ${taka(statementRange.closingBalance)}</p>` +
      `<p class="total">${escapeHtml(t("Balance due"))}: ${taka(Math.max(0, balances.get(selectedAssignment.id) ?? 0))}</p>`
    );
  }

  // --- Offline queue (0111) ------------------------------------------------
  // Provisional documents: clearly marked not-yet-synced, numbered
  // OFF-<ref8>. The final invoice/receipt number is issued by the server
  // at sync; the server also re-checks stock, credit limit, overdue and
  // override then, so a clash becomes a visible conflict (first sync
  // wins) for a dealer approver — never a silent drop.

  function provisionalSaleResult(op: OutboxOp, projectedBalance: number): LastResult {
    const display = retailerOfflineDisplay(op);
    const ref = provisionalOfflineRef(op.client_ref);
    const paid = num(op.payload["paid"] as number);
    const rows = (display.items ?? [])
      .map(
        (item) =>
          `<tr><td>${escapeHtml(item.label)}</td>` +
          `<td>${escapeHtml(item.imei)}</td><td class="n">${taka(item.price)}</td></tr>`,
      )
      .join("");
    const warning = t(
      "Provisional — saved offline on this device, not yet synced. The final invoice number will be issued after sync.",
    );
    return {
      title: `${t("Provisional retailer credit invoice")} ${ref}`,
      phone: display.retailer_phone,
      waText: [
        `${t("Provisional retailer credit invoice")} ${ref}`,
        warning,
        display.retailer_name,
        `${t("Total")}: ${taka(display.total ?? 0)}`,
        `${t("Paid")}: ${taka(paid)}`,
        `${t("Balance due")}: ${taka(projectedBalance)}`,
        display.due_date ? `${t("Due date")}: ${display.due_date}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
      bodyHtml:
        `<h1>${escapeHtml(t("Provisional retailer credit invoice"))} ${escapeHtml(ref)}</h1>` +
        `<p><strong>${escapeHtml(warning)}</strong></p>` +
        `<p class="muted">${escapeHtml(display.retailer_name)} · ${escapeHtml(display.brand)} · ` +
        `${escapeHtml(t("Date"))}: ${fmtDate(op.queued_at)}` +
        (display.due_date
          ? ` · ${escapeHtml(t("Due date"))}: ${escapeHtml(display.due_date)}`
          : "") +
        `</p>` +
        `<table><thead><tr><th>${escapeHtml(t("Phone model"))}</th><th>IMEI</th>` +
        `<th class="n">${escapeHtml(t("Price"))}</th></tr></thead><tbody>${rows}</tbody></table>` +
        `<p>${escapeHtml(t("Subtotal"))}: ${taka(display.subtotal ?? 0)}<br>` +
        `${escapeHtml(t("Discount"))}: ${taka(display.discount ?? 0)}<br>` +
        `<span class="total">${escapeHtml(t("Total"))}: ${taka(display.total ?? 0)}</span><br>` +
        `${escapeHtml(t("Paid"))}: ${taka(paid)}<br>` +
        `<span class="total">${escapeHtml(t("Balance due"))}: ${taka(projectedBalance)}</span></p>`,
    };
  }

  function provisionalCollectionResult(op: OutboxOp, projectedBalance: number): LastResult {
    const display = retailerOfflineDisplay(op);
    const ref = provisionalOfflineRef(op.client_ref);
    const amount = num(op.payload["amount"] as number);
    const method = String(op.payload["method"] ?? "cash");
    const warning = t(
      "Provisional — saved offline on this device, not yet synced. The final receipt number will be issued after sync.",
    );
    return {
      title: `${t("Provisional collection receipt")} ${ref}`,
      phone: display.retailer_phone,
      waText: [
        `${t("Provisional collection receipt")} ${ref}`,
        warning,
        display.retailer_name,
        `${t("Amount received")}: ${taka(amount)}`,
        `${t("Method")}: ${t(RETAILER_METHOD_LABELS[method] ?? method)}`,
        `${t("Balance due")}: ${taka(Math.max(0, projectedBalance))}`,
      ]
        .filter(Boolean)
        .join("\n"),
      bodyHtml:
        `<h1>${escapeHtml(t("Provisional collection receipt"))} ${escapeHtml(ref)}</h1>` +
        `<p><strong>${escapeHtml(warning)}</strong></p>` +
        `<p class="muted">${escapeHtml(display.retailer_name)} · ${escapeHtml(display.brand)} · ` +
        `${escapeHtml(t("Date"))}: ${escapeHtml(String(op.payload["collected_on"] ?? fmtDate(op.queued_at)))}</p>` +
        `<p><span class="total">${escapeHtml(t("Amount received"))}: ${taka(amount)}</span><br>` +
        `${escapeHtml(t("Method"))}: ${escapeHtml(t(RETAILER_METHOD_LABELS[method] ?? method))}` +
        (op.payload["reference"]
          ? `<br>${escapeHtml(t("Reference"))}: ${escapeHtml(String(op.payload["reference"]))}`
          : "") +
        (op.payload["cheque_no"]
          ? `<br>${escapeHtml(t("Cheque"))}: ${escapeHtml(String(op.payload["cheque_no"]))} (${escapeHtml(String(op.payload["cheque_date"] ?? ""))})`
          : "") +
        `<br><span class="total">${escapeHtml(t("Balance due"))}: ${taka(Math.max(0, projectedBalance))}</span></p>`,
    };
  }

  type CreditSaleInput = {
    assignmentId: string;
    items: { item_id: string; price: number }[];
    paid: number;
    method: string;
    overrideReason: string;
    note: string;
    entryDate: string;
    entryReason: string;
  };

  async function queueCreditSale(input: CreditSaleInput): Promise<boolean> {
    const assignment = assignmentById.get(input.assignmentId);
    const retailer = assignment ? retailerById.get(assignment.retailer_id) : undefined;
    if (!assignment || !retailer || !me) {
      toast.error(t("Select a retailer assignment"));
      return false;
    }
    const snapshots = input.items.map((item) => {
      const phone = stock.find((s) => s.id === item.item_id);
      return {
        item_id: item.item_id,
        imei: phone?.imei ?? "",
        label: phone ? stockItemLabel(phone) : "",
        price: item.price,
      };
    });
    const preview = creditSalePreview(
      input.items.map((i) => i.price),
      num(retailer.discount_pct),
      input.paid,
    );
    try {
      const op = await enqueue(
        "retailer_credit_sale",
        buildRetailerCreditSaleOfflinePayload({
          assignmentId: input.assignmentId,
          branchId: stock.find((s) => s.id === input.items[0]?.item_id)?.branch_id ?? null,
          items: input.items,
          paid: input.paid,
          method: input.method,
          overrideReason: input.overrideReason,
          note: input.note,
          retailerName: retailer.shop_name,
          retailerPhone: retailer.phone,
          brand: assignment.brand,
          srUserId: assignment.sr_user_id,
          discountPct: num(retailer.discount_pct),
          paymentDays: num(retailer.payment_days),
          queuedDate: creditLocalDate(),
          itemSnapshots: snapshots,
        }),
        `Retailer credit sale ${taka(preview.total)} · ${retailer.shop_name} · ${input.items.length} pcs`,
        me.id,
      );
      toast.success(
        t("Offline — credit sale saved on this device and will sync when internet returns"),
      );
      setLastResult(
        provisionalSaleResult(op, (projectedBalances.get(input.assignmentId) ?? 0) + preview.due),
      );
      setSaleOpen(false);
      return true;
    } catch (error) {
      // Storage failed too: keep the dialog open so nothing is lost.
      toast.error(
        `${t("Could not save the sale on this device")}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  async function submitCreditSale(input: CreditSaleInput): Promise<boolean> {
    if (busy !== null) return false;
    setBusy("create-credit-sale");
    try {
      if (!navigator.onLine) return await queueCreditSale(input);
      let created: Awaited<ReturnType<typeof createRetailerCreditSale>>;
      try {
        created = await createRetailerCreditSale(input);
      } catch (error) {
        // Genuine transport failure only — a server rejection (limit,
        // stock, permission) is surfaced, never queued.
        if (isNetworkError(error)) return await queueCreditSale(input);
        throw error;
      }
      try {
        await applyEntryDate("sale", created.sale_id, input.entryDate, input.entryReason);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e));
      }
      toast.success(t("Credit sale saved"));
      refresh();
      const assignment = assignmentById.get(input.assignmentId);
      const retailer = assignment ? retailerById.get(assignment.retailer_id) : undefined;
      const itemRows = input.items
        .map((item) => {
          const phone = stock.find((s) => s.id === item.item_id);
          return (
            `<tr><td>${escapeHtml(phone ? stockItemLabel(phone) : "")}</td>` +
            `<td>${escapeHtml(phone?.imei ?? "")}</td>` +
            `<td class="n">${taka(item.price)}</td></tr>`
          );
        })
        .join("");
      setLastResult({
        title: `${t("Retailer credit invoice")} ${created.invoice_no}`,
        phone: retailer?.phone ?? null,
        waText: [
          `${t("Retailer credit invoice")} ${created.invoice_no}`,
          retailer?.shop_name ?? "",
          `${t("Total")}: ${taka(created.total)}`,
          `${t("Balance due")}: ${taka(created.balance)}`,
          `${t("Due date")}: ${fmtDate(created.due_date)}`,
        ]
          .filter(Boolean)
          .join("\n"),
        bodyHtml:
          `<h1>${escapeHtml(t("Retailer credit invoice"))} ${escapeHtml(created.invoice_no)}</h1>` +
          `<p class="muted">${escapeHtml(retailer?.shop_name ?? "")} · ${escapeHtml(assignment?.brand ?? "")} · ` +
          `${escapeHtml(t("Due date"))}: ${fmtDate(created.due_date)}</p>` +
          `<table><thead><tr><th>${escapeHtml(t("Phone model"))}</th><th>IMEI</th>` +
          `<th class="n">${escapeHtml(t("Price"))}</th></tr></thead><tbody>${itemRows}</tbody></table>` +
          `<p>${escapeHtml(t("Discount"))}: ${taka(created.discount)}<br>` +
          `<span class="total">${escapeHtml(t("Total"))}: ${taka(created.total)}</span><br>` +
          `<span class="total">${escapeHtml(t("Balance due"))}: ${taka(created.balance)}</span></p>`,
      });
      setSaleOpen(false);
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function queueCollection(input: CollectionSubmitInput): Promise<boolean> {
    const assignment = assignmentById.get(input.assignmentId);
    const retailer = assignment ? retailerById.get(assignment.retailer_id) : undefined;
    if (!assignment || !retailer || !me) {
      toast.error(t("Select a retailer assignment"));
      return false;
    }
    try {
      const op = await enqueue(
        "retailer_collection",
        buildRetailerCollectionOfflinePayload({
          assignmentId: input.assignmentId,
          // Dealer-house stock rows carry the house branch; if the cache
          // has no stock the server fills it in at replay.
          branchId: stock[0]?.branch_id ?? null,
          amount: input.amount,
          method: input.method,
          reference: input.reference,
          collectedOn: input.collectedOn,
          allocations: input.allocations,
          note: input.note,
          chequeNo: input.chequeNo,
          chequeDate: input.chequeDate,
          retailerName: retailer.shop_name,
          retailerPhone: retailer.phone,
          brand: assignment.brand,
          srUserId: assignment.sr_user_id,
        }),
        `Retailer collection ${taka(input.amount)} · ${retailer.shop_name}`,
        me.id,
      );
      toast.success(
        t("Offline — collection saved on this device and will sync when internet returns"),
      );
      setLastResult(
        provisionalCollectionResult(
          op,
          (projectedBalances.get(input.assignmentId) ?? 0) - input.amount,
        ),
      );
      setCollectionFor(null);
      return true;
    } catch (error) {
      toast.error(
        `${t("Could not save the collection on this device")}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  async function submitCollection(input: CollectionSubmitInput): Promise<boolean> {
    if (!collectionFor) return false;
    if (collectionFor.mode === "edit") {
      if (!navigator.onLine) {
        toast.error(t("Editing a collection needs an internet connection."));
        return false;
      }
      const ok = await run(
        "update-collection",
        async () => {
          await updateRetailerCollection({
            collectionId: collectionFor.collection.id,
            amount: input.amount,
            method: input.method,
            reference: input.reference,
            collectedOn: input.collectedOn,
            allocations: input.allocations,
            note: input.note,
            reason: input.reason,
          });
        },
        "Collection updated",
      );
      if (ok) setCollectionFor(null);
      return ok;
    }
    if (busy !== null) return false;
    setBusy("record-collection");
    try {
      if (!navigator.onLine) return await queueCollection(input);
      let created: Awaited<ReturnType<typeof recordRetailerCollection>>;
      try {
        created = await recordRetailerCollection({
          assignmentId: input.assignmentId,
          amount: input.amount,
          method: input.method,
          reference: input.reference,
          collectedOn: input.collectedOn,
          allocations: input.allocations,
          note: input.note,
          chequeNo: input.chequeNo,
          chequeDate: input.chequeDate,
        });
      } catch (error) {
        if (isNetworkError(error)) return await queueCollection(input);
        throw error;
      }
      try {
        await applyEntryDate(
          "retailer_collection",
          created.collection_id,
          input.collectedOn,
          input.reason,
        );
      } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e));
      }
      toast.success(t("Collection recorded"));
      refresh();
      const assignment = assignmentById.get(input.assignmentId);
      const retailer = assignment ? retailerById.get(assignment.retailer_id) : undefined;
      setLastResult({
        title: `${t("Collection receipt")} ${created.receipt_no}`,
        phone: retailer?.phone ?? null,
        waText: [
          `${t("Collection receipt")} ${created.receipt_no}`,
          retailer?.shop_name ?? "",
          `${t("Amount received")}: ${taka(input.amount)}`,
          `${t("Method")}: ${t(RETAILER_METHOD_LABELS[input.method] ?? input.method)}`,
          `${t("Balance due")}: ${taka(created.balance)}`,
        ]
          .filter(Boolean)
          .join("\n"),
        bodyHtml:
          `<h1>${escapeHtml(t("Collection receipt"))} ${escapeHtml(created.receipt_no)}</h1>` +
          `<p class="muted">${escapeHtml(retailer?.shop_name ?? "")} · ${escapeHtml(assignment?.brand ?? "")} · ` +
          `${escapeHtml(t("Date"))}: ${input.collectedOn}</p>` +
          `<p><span class="total">${escapeHtml(t("Amount received"))}: ${taka(input.amount)}</span><br>` +
          `${escapeHtml(t("Method"))}: ${escapeHtml(t(RETAILER_METHOD_LABELS[input.method] ?? input.method))}` +
          (input.reference
            ? `<br>${escapeHtml(t("Reference"))}: ${escapeHtml(input.reference)}`
            : "") +
          (input.method === "cheque" && input.chequeNo
            ? `<br>${escapeHtml(t("Cheque"))}: ${escapeHtml(input.chequeNo)} (${input.chequeDate ?? ""})`
            : "") +
          `<br><span class="total">${escapeHtml(t("Balance due"))}: ${taka(created.balance)}</span></p>`,
      });
      setCollectionFor(null);
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setBusy(null);
    }
  }

  // --- Render -------------------------------------------------------------

  if (!me || (!reader && !roles.includes("sr"))) return null;

  const summaryCards: { label: string; value: string; danger?: boolean }[] = [
    { label: "Total due", value: taka(totalDue) },
    { label: "Overdue due", value: taka(overdueTotal), danger: overdueTotal > 0 },
    { label: "Collections this month", value: taka(monthCollections) },
    { label: "Commission accrued", value: taka(commissionAccrued) },
  ];

  return (
    <section className="mt-8">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          <HandCoins className="h-5 w-5" /> {t("Retailer credit & collections")}
        </h2>
        <div className="ml-auto flex flex-wrap gap-2">
          {transactable.length > 0 && (
            <>
              {saleAssignments.length > 0 && (
                <Button size="sm" onClick={() => setSaleOpen(true)}>
                  <Plus className="mr-1 h-4 w-4" /> {t("New credit sale")}
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                onClick={() => setCollectionFor({ mode: "create" })}
              >
                <ReceiptText className="mr-1 h-4 w-4" /> {t("Record collection")}
              </Button>
            </>
          )}
          {superAdmin && assignments.length > 0 && (
            <Button size="sm" variant="outline" onClick={() => setWriteOffOpen(true)}>
              {t("Write off due (মাফ)")}
            </Button>
          )}
        </div>
      </div>

      <p className="mb-4 text-sm text-muted-foreground">
        {approver
          ? t("Credit sales from dealer-house stock, due collection, statements and SR commission.")
          : reader
            ? t("Retailer credit sales, collections, statements and SR commission (read-only).")
            : t("Your retailers' credit sales, due collection and commission.")}
      </p>

      {loadError && (
        <p className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {t("Could not load retailer credit data")}: {loadError.message}
        </p>
      )}

      {!online &&
        (assignments.length === 0 && stock.length === 0 ? (
          <p className="mb-4 rounded-md border border-amber-600/40 bg-amber-600/10 p-3 text-sm">
            {t(
              "Offline and no saved retailer data on this device yet. Connect to the internet once to load retailers, assignments and dealer-house stock; after that, credit sales and collections can be saved offline.",
            )}
          </p>
        ) : (
          <p className="mb-4 rounded-md border border-amber-600/40 bg-amber-600/10 p-3 text-sm">
            {t(
              "Offline — showing the last saved data, which may be out of date. New credit sales and collections are saved on this device with a provisional number and sync when internet returns; the server re-checks stock and credit limit at sync.",
            )}
          </p>
        ))}
      {online && loadError && (sales.length > 0 || stock.length > 0) && (
        <p className="mb-4 rounded-md border border-amber-600/40 bg-amber-600/10 p-3 text-sm">
          {t("Showing the last saved data — it may be out of date.")}
        </p>
      )}
      {box.error && (
        <p className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {box.error}
        </p>
      )}

      {retailerOps.length > 0 && (
        <Card className="mb-4 border-amber-600/40 bg-amber-600/5 p-4">
          <h3 className="mb-1 font-semibold">
            {t("Waiting to sync (this device)")} · {retailerOps.length}
          </h3>
          <p className="mb-3 text-sm text-muted-foreground">
            {t("Queued offline due/collections included in projected balances")}:{" "}
            {taka(queuedNetTotal)}
          </p>
          <div className="grid gap-2">
            {retailerOps.map((op) => {
              const display = retailerOfflineDisplay(op);
              const assignmentId = String(op.payload["assignment"] ?? "");
              const result =
                op.kind === "retailer_credit_sale"
                  ? provisionalSaleResult(op, projectedBalances.get(assignmentId) ?? 0)
                  : provisionalCollectionResult(op, projectedBalances.get(assignmentId) ?? 0);
              const wa = whatsappLink(display.retailer_phone, result.waText);
              return (
                <div
                  key={op.client_ref}
                  className="flex flex-wrap items-center gap-2 rounded-md bg-card px-3 py-2 text-sm"
                >
                  <span className="font-mono font-medium">
                    {provisionalOfflineRef(op.client_ref)}
                  </span>
                  <span>
                    {op.kind === "retailer_credit_sale"
                      ? t("Retailer credit sale (offline)")
                      : t("Retailer collection (offline)")}
                    {display.retailer_name ? ` · ${display.retailer_name}` : ""} ·{" "}
                    {taka(
                      op.kind === "retailer_credit_sale"
                        ? (display.total ?? 0)
                        : num(op.payload["amount"] as number),
                    )}
                  </span>
                  <span className="text-muted-foreground">{fmtDate(op.queued_at)}</span>
                  {op.state === "pending" ? (
                    <Badge variant="secondary">{t("Waiting to sync")}</Badge>
                  ) : (
                    <span className="text-destructive">
                      {t("Sync conflict")} — {op.error}
                    </span>
                  )}
                  <span className="ml-auto flex flex-wrap gap-1.5">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => print(result.title, result.bodyHtml)}
                    >
                      <Printer className="mr-1 h-3.5 w-3.5" /> {t("Print provisional")}
                    </Button>
                    {wa && (
                      <Button size="sm" variant="outline" asChild>
                        <a href={wa} target="_blank" rel="noreferrer">
                          <MessageCircle className="mr-1 h-3.5 w-3.5" /> {t("WhatsApp")}
                        </a>
                      </Button>
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        </Card>
      )}

      <div className="mb-4 grid grid-cols-2 gap-3 xl:grid-cols-4">
        {summaryCards.map((card) => (
          <Card key={card.label} className="p-4">
            <div className="text-sm text-muted-foreground">{t(card.label)}</div>
            <div
              className={`mt-1 text-xl font-bold sm:text-2xl ${card.danger ? "text-destructive" : ""}`}
            >
              {card.value}
            </div>
          </Card>
        ))}
      </div>

      {lastResult && (
        <Card className="mb-4 flex flex-wrap items-center gap-2 border-emerald-600/40 bg-emerald-600/5 p-4">
          <span className="font-medium">{lastResult.title}</span>
          <div className="ml-auto flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => print(lastResult.title, lastResult.bodyHtml)}
            >
              <Printer className="mr-1 h-4 w-4" /> {t("Print")}
            </Button>
            {whatsappLink(lastResult.phone, lastResult.waText) && (
              <Button size="sm" variant="outline" asChild>
                <a
                  href={whatsappLink(lastResult.phone, lastResult.waText) ?? "#"}
                  target="_blank"
                  rel="noreferrer"
                >
                  <MessageCircle className="mr-1 h-4 w-4" /> {t("WhatsApp")}
                </a>
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => setLastResult(null)}>
              {t("Close")}
            </Button>
          </div>
        </Card>
      )}

      <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center">
        <Label htmlFor="retailer-credit-assignment" className="shrink-0">
          {t("Retailer assignment")}
        </Label>
        <Select value={selected} onValueChange={setSelected}>
          <SelectTrigger id="retailer-credit-assignment" className="bg-card sm:max-w-md">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>{t("All assignments")}</SelectItem>
            {assignments.map((a) => (
              <SelectItem key={a.id} value={a.id}>
                {assignmentLabel(a)}
                {!a.active ? ` (${t("Inactive")})` : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {selectedAssignment && (
          <span className="text-sm text-muted-foreground">
            {t("Balance due")}{" "}
            <span className="font-semibold text-foreground">
              {taka(projectedBalances.get(selectedAssignment.id) ?? 0)}
            </span>
            {(queuedNet.get(selectedAssignment.id) ?? 0) !== 0 && (
              <>
                {" "}
                ({t("includes queued offline")} {taka(queuedNet.get(selectedAssignment.id) ?? 0)})
              </>
            )}
            {(openingUnpaid.get(selectedAssignment.id) ?? 0) > 0 && (
              <>
                {" · "}
                {t("Opening due")}{" "}
                <span className="font-medium text-foreground">
                  {taka(openingUnpaid.get(selectedAssignment.id) ?? 0)}
                </span>
              </>
            )}
          </span>
        )}
      </div>

      {isLoading ? (
        <p className="py-10 text-center text-sm text-muted-foreground">{t("Loading…")}</p>
      ) : (
        <div className="space-y-6">
          <RetailerReportsSection
            retailers={retailers}
            assignments={assignments}
            sales={sales}
            collections={collections}
            allocations={allocations}
            writeOffs={writeOffs}
            writeOffAllocations={writeOffAllocations}
            ledger={ledger}
            srName={srName}
            today={today}
            print={print}
            onSelectAssignment={(id) => {
              setSelected(id);
              document
                .getElementById("retailer-statement")
                ?.scrollIntoView({ behavior: "smooth", block: "start" });
            }}
          />

          {/* Credit sales */}
          <div>
            <h3 className="mb-2 font-semibold">{t("Credit sales")}</h3>
            {shownSales.length === 0 ? (
              <Card className="p-6 text-center text-sm text-muted-foreground">
                {t("No credit sales yet.")}
              </Card>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {shownSales.map((sale) => {
                  const retailer = retailerById.get(sale.retailer_id);
                  const assignment = assignmentById.get(sale.assignment_id);
                  const balance = saleBalance(sale, allocations, collections, writeOffAllocations);
                  const items = itemsBySale.get(sale.id) ?? [];
                  const overdueDays = sale.due_date ? daysBetween(sale.due_date, today) : 0;
                  const wa = whatsappLink(retailer?.phone, invoiceWaText(sale));
                  return (
                    <Card key={sale.id} className="flex flex-col gap-2 p-4">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="truncate font-semibold">{sale.invoice_no}</div>
                          <div className="truncate text-sm text-muted-foreground">
                            {retailer?.shop_name ?? t("Retailer")}
                            {assignment ? ` · ${assignment.brand}` : ""} · {srName(sale.sr_user_id)}
                          </div>
                        </div>
                        <SaleStatusBadge sale={sale} balance={balance} overdueDays={overdueDays} />
                      </div>
                      <div className="space-y-0.5 text-sm text-muted-foreground">
                        <div>
                          {fmtDate(sale.created_at)} · {t("Due date")} {fmtDate(sale.due_date)}
                          {balance > 0 && overdueDays > 0 && (
                            <span className="font-medium text-destructive">
                              {" "}
                              ({overdueDays} {t("days overdue")})
                            </span>
                          )}
                        </div>
                        <div>
                          {t("Total")}{" "}
                          <span className="font-medium text-foreground">{taka(sale.total)}</span>
                          {" · "}
                          {t("Paid")} {taka(salePaidTotal(sale))}
                          {saleWrittenOff(sale.id, writeOffAllocations) > 0 && (
                            <>
                              {" · "}
                              {t("Written off (মাফ)")}{" "}
                              {taka(saleWrittenOff(sale.id, writeOffAllocations))}
                            </>
                          )}
                          {" · "}
                          {t("Balance due")}{" "}
                          <span className="font-semibold text-foreground">{taka(balance)}</span>
                        </div>
                        {items.length > 0 && (
                          <div className="truncate">
                            {items
                              .map(
                                (item) =>
                                  `${[item.brand, item.model, item.variant].filter(Boolean).join(" ")} (${item.imei ?? ""})`,
                              )
                              .join(", ")}
                          </div>
                        )}
                      </div>
                      <div className="mt-auto flex flex-wrap gap-1.5 border-t pt-3">
                        <SaleDetailButton saleId={sale.id} />
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => print(sale.invoice_no, invoiceHtml(sale))}
                        >
                          <Printer className="mr-1 h-3.5 w-3.5" /> {t("Print invoice")}
                        </Button>
                        {wa && (
                          <Button size="sm" variant="outline" asChild>
                            <a href={wa} target="_blank" rel="noreferrer">
                              <MessageCircle className="mr-1 h-3.5 w-3.5" /> {t("WhatsApp")}
                            </a>
                          </Button>
                        )}
                        {superAdmin && !isReturnedSale(sale) && (
                          <Button size="sm" variant="outline" onClick={() => setEditSale(sale)}>
                            <Pencil className="mr-1 h-3.5 w-3.5" /> {t("Edit")}
                          </Button>
                        )}
                        {canTransactOn(sale.assignment_id) && !isReturnedSale(sale) && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setReasonAction({ kind: "return-sale", sale })}
                          >
                            <RotateCcw className="mr-1 h-3.5 w-3.5" /> {t("Return")}
                          </Button>
                        )}
                        {superAdmin && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="text-destructive"
                            onClick={() => setReasonAction({ kind: "delete-sale", sale })}
                          >
                            <Trash2 className="mr-1 h-3.5 w-3.5" /> {t("Delete")}
                          </Button>
                        )}
                      </div>
                    </Card>
                  );
                })}
              </div>
            )}
          </div>

          {/* Collections */}
          <div>
            <h3 className="mb-2 font-semibold">{t("Collections")}</h3>
            {shownCollections.length === 0 ? (
              <Card className="p-6 text-center text-sm text-muted-foreground">
                {t("No collections yet.")}
              </Card>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {shownCollections.map((collection) => {
                  const retailer = retailerById.get(collection.retailer_id);
                  const assignment = assignmentById.get(collection.assignment_id);
                  const own = allocations.filter((a) => a.collection_id === collection.id);
                  const wa = whatsappLink(retailer?.phone, receiptWaText(collection));
                  const chequePending =
                    collection.method === "cheque" &&
                    (!collection.cheque_status || collection.cheque_status === "pending");
                  return (
                    <Card key={collection.id} className="flex flex-col gap-2 p-4">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="truncate font-semibold">{collection.receipt_no}</div>
                          <div className="truncate text-sm text-muted-foreground">
                            {retailer?.shop_name ?? t("Retailer")}
                            {assignment ? ` · ${assignment.brand}` : ""} ·{" "}
                            {srName(collection.sr_user_id)}
                          </div>
                        </div>
                        <div className="shrink-0 text-right">
                          <div className="font-bold">{taka(collection.amount)}</div>
                          <div className="text-xs text-muted-foreground">
                            {fmtDate(collection.collected_on)}
                          </div>
                        </div>
                      </div>
                      <div className="space-y-0.5 text-sm text-muted-foreground">
                        <div>
                          {t(RETAILER_METHOD_LABELS[collection.method] ?? collection.method)}
                          {collection.reference ? ` · ${collection.reference}` : ""}
                          {collection.status !== "active" && collection.status
                            ? ` · ${collection.status}`
                            : ""}
                        </div>
                        {collection.method === "cheque" && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span>
                              {t("Cheque")} {collection.cheque_no ?? ""} ·{" "}
                              {fmtDate(collection.cheque_date)}
                            </span>
                            <ChequeBadge status={collection.cheque_status} />
                          </div>
                        )}
                        {own.length > 0 && (
                          <div>
                            {own
                              .map((a) => {
                                const sale = a.sale_id
                                  ? sales.find((s) => s.id === a.sale_id)
                                  : null;
                                const label =
                                  a.allocation_type === "invoice"
                                    ? (sale?.invoice_no ?? t("Invoice"))
                                    : a.allocation_type === "opening"
                                      ? t("Opening due")
                                      : t("Advance");
                                return `${label}: ${taka(a.amount)}`;
                              })
                              .join(" · ")}
                          </div>
                        )}
                        {collection.note && <div>{collection.note}</div>}
                      </div>
                      <div className="mt-auto flex flex-wrap gap-1.5 border-t pt-3">
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => print(collection.receipt_no, receiptHtml(collection))}
                        >
                          <Printer className="mr-1 h-3.5 w-3.5" /> {t("Print receipt")}
                        </Button>
                        {wa && (
                          <Button size="sm" variant="outline" asChild>
                            <a href={wa} target="_blank" rel="noreferrer">
                              <MessageCircle className="mr-1 h-3.5 w-3.5" /> {t("WhatsApp")}
                            </a>
                          </Button>
                        )}
                        {chequePending && canTransactOn(collection.assignment_id) && (
                          <>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => setReasonAction({ kind: "cheque-clear", collection })}
                            >
                              {t("Cheque cleared")}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className="text-destructive"
                              onClick={() => setReasonAction({ kind: "cheque-bounce", collection })}
                            >
                              {t("Cheque bounced")}
                            </Button>
                          </>
                        )}
                        {superAdmin && (
                          <>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => setCollectionFor({ mode: "edit", collection })}
                            >
                              <Pencil className="mr-1 h-3.5 w-3.5" /> {t("Edit")}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className="text-destructive"
                              onClick={() =>
                                setReasonAction({ kind: "delete-collection", collection })
                              }
                            >
                              <Trash2 className="mr-1 h-3.5 w-3.5" /> {t("Delete")}
                            </Button>
                          </>
                        )}
                      </div>
                    </Card>
                  );
                })}
              </div>
            )}
          </div>

          {/* Due write-offs (মাফ) */}
          <div>
            <h3 className="mb-2 font-semibold">{t("Due write-offs (মাফ)")}</h3>
            {shownWriteOffs.length === 0 ? (
              <Card className="p-6 text-center text-sm text-muted-foreground">
                {t("No due write-offs yet.")}
              </Card>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {shownWriteOffs.map((writeOff) => {
                  const retailer = retailerById.get(writeOff.retailer_id);
                  const assignment = assignmentById.get(writeOff.assignment_id);
                  const own = writeOffAllocationsAll.filter((a) => a.write_off_id === writeOff.id);
                  return (
                    <Card key={writeOff.id} className="flex flex-col gap-2 p-4">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="truncate font-semibold">{writeOff.voucher_no}</div>
                          <div className="truncate text-sm text-muted-foreground">
                            {retailer?.shop_name ?? t("Retailer")}
                            {assignment ? ` · ${assignment.brand}` : ""} ·{" "}
                            {srName(writeOff.sr_user_id)}
                          </div>
                        </div>
                        <div className="shrink-0 text-right">
                          <div className="font-bold">{taka(writeOff.amount)}</div>
                          <div className="text-xs text-muted-foreground">
                            {fmtDate(writeOff.written_off_on)}
                          </div>
                        </div>
                      </div>
                      <div className="space-y-0.5 text-sm text-muted-foreground">
                        <div>
                          {writeOff.status === "void" ? (
                            <Badge variant="destructive">{t("Void")}</Badge>
                          ) : (
                            <Badge variant="secondary">{t("Written off (মাফ)")}</Badge>
                          )}
                        </div>
                        <div>{writeOff.reason}</div>
                        {own.length > 0 && (
                          <div>
                            {own
                              .map((a) => {
                                const sale = a.sale_id
                                  ? sales.find((x) => x.id === a.sale_id)
                                  : null;
                                const label =
                                  a.allocation_type === "invoice"
                                    ? (sale?.invoice_no ?? t("Invoice"))
                                    : t("Opening due");
                                return `${label}: ${taka(a.amount)}`;
                              })
                              .join(" · ")}
                          </div>
                        )}
                        {writeOff.commission_paid_flag && (
                          <div className="font-medium text-amber-600">
                            {t("Paid SR commission exists on this invoice — not changed.")}
                          </div>
                        )}
                        {writeOff.status === "void" && writeOff.void_reason && (
                          <div>
                            {t("Void reason")}: {writeOff.void_reason} (
                            {fmtDate(writeOff.voided_on)})
                          </div>
                        )}
                      </div>
                      {superAdmin && writeOff.status === "active" && (
                        <div className="mt-auto border-t pt-3">
                          <Button
                            size="sm"
                            variant="outline"
                            className="text-destructive"
                            onClick={() => setReasonAction({ kind: "void-writeoff", writeOff })}
                          >
                            {t("Void write-off")}
                          </Button>
                        </div>
                      )}
                    </Card>
                  );
                })}
              </div>
            )}
          </div>

          {/* Statement */}
          <Card className="p-4" id="retailer-statement">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <h3 className="font-semibold">{t("Statement")}</h3>
              {selectedAssignment && (
                <span className="ml-auto flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      downloadXlsx(
                        [
                          tableSheet(
                            "Statement",
                            ["Date", "Type", "Note", "Debit", "Credit", "Balance"],
                            statement.map((row) => [
                              fmtDate(row.entry_date),
                              entryTypeLabel(row.entry_type),
                              row.note ?? "",
                              num(row.debit),
                              num(row.credit),
                              row.running_balance,
                            ]),
                            ["Closing balance", "", "", "", "", statementRange.closingBalance],
                          ),
                        ],
                        `retailer-statement-${today}.xlsx`,
                      )
                    }
                  >
                    {t("Excel download")}
                  </Button>
                  <Button size="sm" variant="outline" asChild>
                    <a
                      href={`https://wa.me/?text=${encodeURIComponent(
                        `${t("Retailer statement")}: ${assignmentLabel(selectedAssignment)}\n${t("Opening balance")}: ${taka(statementRange.openingBalance)}\n${t("Closing balance")}: ${taka(statementRange.closingBalance)}`,
                      )}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <MessageCircle className="mr-1 h-3.5 w-3.5" /> {t("WhatsApp summary")}
                    </a>
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => print(t("Retailer statement"), statementHtml())}
                  >
                    <Printer className="mr-1 h-3.5 w-3.5" /> {t("Print statement")}
                  </Button>
                </span>
              )}
            </div>
            {selectedAssignment && (
              <div className="mb-3 flex flex-wrap items-end gap-2">
                <div>
                  <Label className="text-xs">{t("From")}</Label>
                  <Input
                    type="date"
                    value={statementFrom}
                    onChange={(e) => setStatementFrom(e.target.value)}
                  />
                </div>
                <div>
                  <Label className="text-xs">{t("To")}</Label>
                  <Input
                    type="date"
                    value={statementTo}
                    onChange={(e) => setStatementTo(e.target.value)}
                  />
                </div>
                <p className="text-sm text-muted-foreground">
                  {t("Opening balance")}{" "}
                  <span className="font-semibold text-foreground">
                    {taka(statementRange.openingBalance)}
                  </span>{" "}
                  · {t("Closing balance")}{" "}
                  <span className="font-semibold text-foreground">
                    {taka(statementRange.closingBalance)}
                  </span>
                </p>
              </div>
            )}
            {!selectedAssignment ? (
              <p className="text-sm text-muted-foreground">
                {t("Select one retailer assignment above to see its statement.")}
              </p>
            ) : statement.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("No statement entries yet.")}</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] text-sm">
                  <thead>
                    <tr className="border-b text-left text-muted-foreground">
                      <th className="py-1.5 pr-2 font-medium">{t("Date")}</th>
                      <th className="py-1.5 pr-2 font-medium">{t("Type")}</th>
                      <th className="py-1.5 pr-2 font-medium">{t("Note")}</th>
                      <th className="py-1.5 pr-2 text-right font-medium">{t("Debit")}</th>
                      <th className="py-1.5 pr-2 text-right font-medium">{t("Credit")}</th>
                      <th className="py-1.5 text-right font-medium">{t("Balance")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {statement.map((row) => (
                      <tr key={row.id} className="border-b last:border-0">
                        <td className="py-1.5 pr-2 whitespace-nowrap">{fmtDate(row.entry_date)}</td>
                        <td className="py-1.5 pr-2">{t(entryTypeLabel(row.entry_type))}</td>
                        <td className="py-1.5 pr-2 text-muted-foreground">{row.note ?? ""}</td>
                        <td className="py-1.5 pr-2 text-right">
                          {num(row.debit) ? taka(row.debit) : "—"}
                        </td>
                        <td className="py-1.5 pr-2 text-right">
                          {num(row.credit) ? taka(row.credit) : "—"}
                        </td>
                        <td className="py-1.5 text-right font-medium">
                          {taka(row.running_balance)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {/* Ageing */}
          <Card className="p-4">
            <h3 className="mb-2 font-semibold">{t("Due ageing")}</h3>
            {aging.rows.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("No due outstanding.")}</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[640px] text-sm">
                  <thead>
                    <tr className="border-b text-left text-muted-foreground">
                      <th className="py-1.5 pr-2 font-medium">{t("Retailer assignment")}</th>
                      <th className="py-1.5 pr-2 text-right font-medium">{t("Current")}</th>
                      <th className="py-1.5 pr-2 text-right font-medium">1–7 {t("days")}</th>
                      <th className="py-1.5 pr-2 text-right font-medium">8–15 {t("days")}</th>
                      <th className="py-1.5 pr-2 text-right font-medium">16–30 {t("days")}</th>
                      <th className="py-1.5 pr-2 text-right font-medium">30+ {t("days")}</th>
                      <th className="py-1.5 text-right font-medium">{t("Total")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {aging.rows
                      .filter((row) => selected === ALL || row.assignment_id === selected)
                      .map((row) => {
                        const assignment = assignmentById.get(row.assignment_id);
                        return (
                          <tr key={row.assignment_id} className="border-b last:border-0">
                            <td className="py-1.5 pr-2">
                              {assignment ? assignmentLabel(assignment) : row.assignment_id}
                            </td>
                            <td className="py-1.5 pr-2 text-right">{taka(row.current)}</td>
                            <td className="py-1.5 pr-2 text-right">{taka(row.d1_7)}</td>
                            <td className="py-1.5 pr-2 text-right">{taka(row.d8_15)}</td>
                            <td className="py-1.5 pr-2 text-right">{taka(row.d16_30)}</td>
                            <td className="py-1.5 pr-2 text-right font-medium text-destructive">
                              {taka(row.d30plus)}
                            </td>
                            <td className="py-1.5 text-right font-semibold">{taka(row.total)}</td>
                          </tr>
                        );
                      })}
                    <tr className="font-semibold">
                      <td className="py-1.5 pr-2">{t("Total")}</td>
                      <td className="py-1.5 pr-2 text-right">{taka(aging.totals.current)}</td>
                      <td className="py-1.5 pr-2 text-right">{taka(aging.totals.d1_7)}</td>
                      <td className="py-1.5 pr-2 text-right">{taka(aging.totals.d8_15)}</td>
                      <td className="py-1.5 pr-2 text-right">{taka(aging.totals.d16_30)}</td>
                      <td className="py-1.5 pr-2 text-right">{taka(aging.totals.d30plus)}</td>
                      <td className="py-1.5 text-right">{taka(aging.totals.total)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {/* Due reminders */}
          <div>
            <h3 className="mb-2 flex items-center gap-2 font-semibold">
              <AlertTriangle className="h-4 w-4 text-destructive" /> {t("Overdue due list")}
            </h3>
            {reminders.filter((r) => selected === ALL || r.sale.assignment_id === selected)
              .length === 0 ? (
              <Card className="p-6 text-center text-sm text-muted-foreground">
                {t("Nothing overdue.")}
              </Card>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {reminders
                  .filter((r) => selected === ALL || r.sale.assignment_id === selected)
                  .map((reminder) => {
                    const retailer = retailerById.get(reminder.sale.retailer_id);
                    const assignment = assignmentById.get(reminder.sale.assignment_id);
                    const wa = whatsappLink(
                      retailer?.phone,
                      [
                        `${t("Due reminder")}: ${reminder.sale.invoice_no}`,
                        retailer?.shop_name ?? "",
                        `${t("Balance due")}: ${taka(reminder.balance)}`,
                        `${t("Due date")}: ${fmtDate(reminder.sale.due_date)} (${reminder.daysOverdue} ${t("days overdue")})`,
                      ]
                        .filter(Boolean)
                        .join("\n"),
                    );
                    return (
                      <Card key={reminder.sale.id} className="flex flex-col gap-2 p-4">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="truncate font-semibold">
                              {retailer?.shop_name ?? t("Retailer")}
                            </div>
                            <div className="truncate text-sm text-muted-foreground">
                              {reminder.sale.invoice_no}
                              {assignment ? ` · ${assignment.brand}` : ""} ·{" "}
                              {srName(reminder.sale.sr_user_id)}
                            </div>
                          </div>
                          <Badge variant="destructive">
                            {reminder.daysOverdue} {t("days overdue")}
                          </Badge>
                        </div>
                        <div className="text-sm text-muted-foreground">
                          {t("Due date")} {fmtDate(reminder.sale.due_date)} · {t("Balance due")}{" "}
                          <span className="font-semibold text-foreground">
                            {taka(reminder.balance)}
                          </span>
                        </div>
                        {wa && (
                          <div className="mt-auto border-t pt-3">
                            <Button size="sm" variant="outline" asChild>
                              <a href={wa} target="_blank" rel="noreferrer">
                                <MessageCircle className="mr-1 h-3.5 w-3.5" />{" "}
                                {t("Send WhatsApp reminder")}
                              </a>
                            </Button>
                          </div>
                        )}
                      </Card>
                    );
                  })}
              </div>
            )}
          </div>

          {/* Commission */}
          <Card className="p-4">
            <h3 className="mb-2 font-semibold">{t("SR commission report")}</h3>
            {commissionRows.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("No commission accrued yet.")}</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[480px] text-sm">
                  <thead>
                    <tr className="border-b text-left text-muted-foreground">
                      <th className="py-1.5 pr-2 font-medium">{t("SR")}</th>
                      <th className="py-1.5 pr-2 text-right font-medium">{t("Entries")}</th>
                      <th className="py-1.5 pr-2 text-right font-medium">{t("Accrued")}</th>
                      <th className="py-1.5 pr-2 text-right font-medium">{t("Paid")}</th>
                      <th className="py-1.5 text-right font-medium">{t("Total")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {commissionRows.map((row) => (
                      <tr key={row.sr_user_id} className="border-b last:border-0">
                        <td className="py-1.5 pr-2">{srName(row.sr_user_id)}</td>
                        <td className="py-1.5 pr-2 text-right">{row.count}</td>
                        <td className="py-1.5 pr-2 text-right">{taka(row.accrued)}</td>
                        <td className="py-1.5 pr-2 text-right">{taka(row.paid)}</td>
                        <td className="py-1.5 text-right font-semibold">{taka(row.total)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>
      )}

      {/* Dialogs */}
      {saleOpen && (
        <CreditSaleDialog
          assignments={saleAssignments}
          approver={approver}
          retailerBalances={retailerBalances}
          overdueRetailerIds={overdueRetailerIds}
          retailerById={retailerById}
          assignmentLabel={assignmentLabel}
          balances={projectedBalances}
          queuedNet={queuedNet}
          online={online}
          stock={pickerStock}
          stockError={stockQuery.error}
          stockLoading={stockQuery.isLoading}
          defaultAssignmentId={selected !== ALL ? selected : undefined}
          busy={busy !== null}
          onClose={() => setSaleOpen(false)}
          onSubmit={submitCreditSale}
        />
      )}

      {collectionFor && (
        <CollectionDialog
          key={collectionFor.mode === "edit" ? collectionFor.collection.id : "create"}
          mode={collectionFor.mode}
          collection={collectionFor.mode === "edit" ? collectionFor.collection : null}
          assignments={collectionFor.mode === "edit" ? assignments : transactable}
          assignmentLabel={assignmentLabel}
          sales={sales}
          allocations={allocations}
          collections={collections}
          writeOffAllocations={writeOffAllocations}
          openingUnpaid={openingUnpaid}
          online={online}
          defaultAssignmentId={selected !== ALL ? selected : undefined}
          busy={busy !== null}
          onClose={() => setCollectionFor(null)}
          onSubmit={submitCollection}
        />
      )}

      {writeOffOpen && (
        <WriteOffDialog
          assignments={assignments}
          assignmentLabel={assignmentLabel}
          balances={balances}
          defaultAssignmentId={selected !== ALL ? selected : undefined}
          busy={busy !== null}
          onClose={() => setWriteOffOpen(false)}
          onSubmit={async (input) => {
            let created: Awaited<ReturnType<typeof recordRetailerWriteOff>> | null = null;
            const ok = await run(
              "record-write-off",
              async () => {
                created = await recordRetailerWriteOff(input);
              },
              "Due write-off recorded",
            );
            if (ok && created) {
              const result = created as Awaited<ReturnType<typeof recordRetailerWriteOff>>;
              if (result.commission_paid_flag)
                toast.warning(t("Paid SR commission exists on this invoice — not changed."));
              setWriteOffOpen(false);
            }
            return ok;
          }}
        />
      )}

      {editSale && (
        <EditCreditSaleDialog
          sale={editSale}
          busy={busy !== null}
          onClose={() => setEditSale(null)}
          onSubmit={async (discount, dueDate, reason) => {
            const ok = await run(
              "update-credit-sale",
              async () => {
                await updateRetailerCreditSale({
                  saleId: editSale.id,
                  discount,
                  dueDate,
                  reason,
                });
              },
              "Credit sale updated",
            );
            if (ok) setEditSale(null);
            return ok;
          }}
        />
      )}

      {reasonAction && (
        <ReasonDialog
          action={reasonAction}
          busy={busy !== null}
          onClose={() => setReasonAction(null)}
          onSubmit={async (reason, refundMethod) => {
            const action = reasonAction;
            const ok = await run(
              `reason-${action.kind}`,
              async () => {
                if (action.kind === "delete-sale")
                  await deleteRetailerCreditSale(action.sale.id, reason);
                else if (action.kind === "return-sale")
                  await returnRetailerCreditSale({
                    saleId: action.sale.id,
                    reason,
                    refundMethod,
                  });
                else if (action.kind === "delete-collection")
                  await deleteRetailerCollection(action.collection.id, reason);
                else if (action.kind === "cheque-clear")
                  await setRetailerChequeStatus(action.collection.id, "cleared", reason);
                else if (action.kind === "void-writeoff")
                  await voidRetailerWriteOff(action.writeOff.id, reason);
                else await setRetailerChequeStatus(action.collection.id, "bounced", reason);
              },
              action.kind === "delete-sale"
                ? "Credit sale deleted"
                : action.kind === "return-sale"
                  ? "Credit sale returned"
                  : action.kind === "delete-collection"
                    ? "Collection deleted"
                    : action.kind === "cheque-clear"
                      ? "Cheque marked cleared"
                      : action.kind === "void-writeoff"
                        ? "Write-off voided — due restored"
                        : "Cheque marked bounced",
            );
            if (ok) setReasonAction(null);
            return ok;
          }}
        />
      )}
    </section>
  );
}

function entryTypeLabel(entryType: string): string {
  const labels: Record<string, string> = {
    opening: "Opening due",
    opening_due: "Opening due",
    sale: "Credit sale",
    credit_sale: "Credit sale",
    collection: "Collection",
    payment: "Collection",
    return: "Return",
    sale_return: "Return",
    adjustment: "Adjustment",
    writeoff: "Due write-off (মাফ)",
    advance: "Advance",
    cheque_bounce: "Cheque bounced",
    cheque_clear: "Cheque cleared",
  };
  return labels[entryType] ?? entryType;
}

function SaleStatusBadge({
  sale,
  balance,
  overdueDays,
}: {
  sale: RetailerCreditSale;
  balance: number;
  overdueDays: number;
}) {
  const { t } = useT();
  if (isReturnedSale(sale)) return <Badge variant="outline">{t("Returned")}</Badge>;
  if (balance <= 0.005)
    return <Badge className="bg-emerald-600 text-white hover:bg-emerald-600">{t("Paid")}</Badge>;
  if (overdueDays > 0) return <Badge variant="destructive">{t("Overdue")}</Badge>;
  if (num(sale.paid) > 0) return <Badge variant="secondary">{t("Partially paid")}</Badge>;
  return <Badge className="bg-amber-500 text-white hover:bg-amber-500">{t("Due")}</Badge>;
}

function ChequeBadge({ status }: { status: string | null }) {
  const { t } = useT();
  if (status === "cleared")
    return (
      <Badge className="bg-emerald-600 text-white hover:bg-emerald-600">
        {t("Cheque cleared")}
      </Badge>
    );
  if (status === "bounced") return <Badge variant="destructive">{t("Cheque bounced")}</Badge>;
  return (
    <Badge className="bg-amber-500 text-white hover:bg-amber-500">{t("Cheque pending")}</Badge>
  );
}

function MethodSelect({
  id,
  value,
  onChange,
  methods = RETAILER_PAYMENT_METHODS,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  methods?: readonly string[];
}) {
  const { t } = useT();
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {methods.map((method) => (
          <SelectItem key={method} value={method}>
            {t(RETAILER_METHOD_LABELS[method] ?? method)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

// ---------------------------------------------------------------------------
// New credit sale dialog
// ---------------------------------------------------------------------------

function CreditSaleDialog({
  assignments,
  approver,
  retailerBalances,
  overdueRetailerIds,
  retailerById,
  assignmentLabel,
  balances,
  queuedNet,
  online,
  stock,
  stockError,
  stockLoading,
  defaultAssignmentId,
  busy,
  onClose,
  onSubmit,
}: {
  assignments: RetailerSrAssignment[];
  approver: boolean;
  retailerBalances: Map<string, number>;
  overdueRetailerIds: Set<string>;
  retailerById: Map<string, Retailer>;
  assignmentLabel: (a: RetailerSrAssignment) => string;
  /** Projected balances (server ledger + queued offline net). */
  balances: Map<string, number>;
  queuedNet: Map<string, number>;
  online: boolean;
  stock: DealerStockItem[];
  stockError: Error | null;
  stockLoading: boolean;
  defaultAssignmentId?: string | undefined;
  busy: boolean;
  onClose: () => void;
  onSubmit: (input: {
    assignmentId: string;
    items: { item_id: string; price: number }[];
    paid: number;
    method: string;
    overrideReason: string;
    note: string;
    entryDate: string;
    entryReason: string;
  }) => Promise<boolean>;
}) {
  const { t } = useT();
  const [assignmentId, setAssignmentId] = useState(
    assignments.some((a) => a.id === defaultAssignmentId)
      ? (defaultAssignmentId as string)
      : (assignments[0]?.id ?? ""),
  );
  const [search, setSearch] = useState("");
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [paid, setPaid] = useState("0");
  const [method, setMethod] = useState<string>("cash");
  const [overrideReason, setOverrideReason] = useState("");
  const [note, setNote] = useState("");
  const [entryDate, setEntryDate] = useState(() => localToday());
  const [entryReason, setEntryReason] = useState("");

  // 0114: retailer price from the price list is the default sale
  // price (fallback: catalogue sale_price when offline/no row).
  const priceList = useQuery({
    queryKey: ["price-list", "retailer-default"],
    queryFn: () => fetchPriceList(),
    staleTime: 5 * 60_000,
  });
  const priceByProduct = useMemo(
    () => new Map((priceList.data?.rows ?? []).map((r) => [r.product_id, r])),
    [priceList.data],
  );
  const retailerPriceFor = (item: DealerStockItem) =>
    priceByProduct.get(item.product_id)?.retailer_price ?? item.sale_price;
  const assignment = assignments.find((a) => a.id === assignmentId);
  const retailer = assignment ? retailerById.get(assignment.retailer_id) : undefined;
  const discountPct = num(retailer?.discount_pct);
  const brandStock = useMemo(
    () => (assignment ? stockForBrand(stock, assignment.brand) : []),
    [stock, assignment],
  );
  const shownStock = useMemo(() => searchStock(brandStock, search), [brandStock, search]);
  const items = Object.entries(chosen).map(([item_id, price]) => ({
    item_id,
    price: Number(price || 0),
  }));
  const preview = creditSalePreview(
    items.map((i) => i.price),
    discountPct,
    Number(paid || 0),
  );
  const currentBalance = assignment ? (balances.get(assignment.id) ?? 0) : 0;
  const retailerBalance = retailer ? (retailerBalances.get(retailer.id) ?? 0) : 0;
  const projected = retailerBalance + preview.due;
  const creditLimit = num(retailer?.credit_limit);
  // 0093: an approver override (with reason) is required when there is
  // no credit limit, the retailer-wide balance would exceed it, or an
  // overdue invoice already exists for this retailer.
  const overLimit =
    preview.due > 0 &&
    !!retailer &&
    (creditLimit <= 0 || projected > creditLimit || overdueRetailerIds.has(retailer.id));

  async function submit() {
    const errors = validateCreditSaleInput({
      assignmentId,
      items,
      paid: Number(paid || 0),
      method,
      discountPct,
    });
    // All phones must sit at one dealer-house branch (server rule);
    // catching it here keeps a doomed sale out of the offline queue.
    const chosenBranches = new Set(
      items.map((i) => stock.find((s) => s.id === i.item_id)?.branch_id).filter(Boolean),
    );
    if (chosenBranches.size > 1)
      errors.push("All phones must be from the same dealer-house branch");
    // Online, an SR over the limit is stopped here. Offline the sale is
    // queued instead of lost in the field: at sync the server re-checks
    // and it becomes a conflict a dealer approver can apply with an
    // override reason (or reject) — it never applies silently.
    if (overLimit && !approver && online)
      errors.push(
        "Credit limit exceeded or overdue invoice exists — a dealer approver must complete this sale",
      );
    else if (overLimit && !overrideReason.trim())
      errors.push("Credit limit will be exceeded — give an override reason");
    // 0114: a price changed from the retailer list price, or below
    // the minimum selling price, needs an override reason (the
    // server enforces below-minimum and audit-logs overrides).
    const priceChanged = items.some((i) => {
      const item = stock.find((s) => s.id === i.item_id);
      if (!item) return false;
      const list = priceByProduct.get(item.product_id);
      return (
        isBelowMinimum(i.price, list?.min_price ?? null) ||
        (list?.retailer_price != null && i.price !== list.retailer_price)
      );
    });
    if (priceChanged && !overrideReason.trim())
      errors.push("Price changed from the retailer price list — give an override reason");
    if (errors.length) {
      toast.error(errors.map((e) => t(e)).join(" · "));
      return;
    }
    await onSubmit({
      assignmentId,
      items,
      paid: Number(paid || 0),
      method,
      overrideReason,
      note,
      entryDate,
      entryReason,
    });
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("New credit sale")}</DialogTitle>
          <DialogDescription>
            {t(
              "Phones come from dealer-house stock of the assignment brand. The retailer discount applies automatically.",
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="credit-sale-assignment">{t("Retailer assignment")}</Label>
            <Select
              value={assignmentId}
              onValueChange={(value) => {
                setAssignmentId(value);
                setChosen({});
              }}
            >
              <SelectTrigger id="credit-sale-assignment">
                <SelectValue placeholder={t("Select a retailer assignment")} />
              </SelectTrigger>
              <SelectContent>
                {assignments.map((a) => (
                  <SelectItem key={a.id} value={a.id}>
                    {assignmentLabel(a)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {retailer && (
              <p className="text-sm text-muted-foreground">
                {t("Credit limit")} {taka(creditLimit)} · {t("Discount")} {discountPct}% ·{" "}
                {retailer.payment_days} {t("days")} · {t("Balance due")} {taka(currentBalance)}
                {(queuedNet.get(assignmentId) ?? 0) !== 0 && (
                  <>
                    {" "}
                    ({t("includes queued offline")} {taka(queuedNet.get(assignmentId) ?? 0)})
                  </>
                )}
              </p>
            )}
            {!online && (
              <p className="rounded-md border border-amber-600/40 bg-amber-600/10 p-2.5 text-sm">
                {t(
                  "Offline — this sale will be saved on this device with a provisional invoice number and sync when internet returns. Stock and credit limit are re-checked at sync.",
                )}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="credit-sale-search">{t("Search stock by IMEI, model or brand")}</Label>
            <Input
              id="credit-sale-search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("IMEI / model / brand")}
            />
          </div>

          {stockError ? (
            <p className="text-sm text-destructive">
              {t("Could not load dealer-house stock")}: {stockError.message}
            </p>
          ) : stockLoading ? (
            <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
          ) : shownStock.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {!online && stock.length === 0
                ? t(
                    "Offline and no saved dealer-house stock on this device yet. Connect to the internet once to load stock; after that, credit sales can be saved offline.",
                  )
                : t("No dealer-house stock for this brand.")}
            </p>
          ) : (
            <div className="max-h-64 space-y-1.5 overflow-y-auto pr-1">
              {shownStock.slice(0, 100).map((item) => {
                const checked = item.id in chosen;
                return (
                  <div
                    key={item.id}
                    className="flex flex-wrap items-center gap-2 rounded-md bg-muted/60 px-2.5 py-2 text-sm"
                  >
                    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) =>
                          setChosen((prev) => {
                            const next = { ...prev };
                            if (e.target.checked)
                              next[item.id] = String(retailerPriceFor(item) || "");
                            else delete next[item.id];
                            return next;
                          })
                        }
                      />
                      <span className="min-w-0">
                        <span className="block truncate font-medium">{stockItemLabel(item)}</span>
                        <span className="block truncate text-muted-foreground">
                          IMEI {item.imei}
                          {item.imei2 ? ` / ${item.imei2}` : ""}
                        </span>
                      </span>
                    </label>
                    {checked ? (
                      <Input
                        aria-label={t("Price")}
                        type="number"
                        inputMode="decimal"
                        className="w-32 bg-card"
                        value={chosen[item.id] ?? ""}
                        onChange={(e) =>
                          setChosen((prev) => ({ ...prev, [item.id]: e.target.value }))
                        }
                      />
                    ) : (
                      <span className="text-muted-foreground">{taka(retailerPriceFor(item))}</span>
                    )}
                  </div>
                );
              })}
              {shownStock.length > 100 && (
                <p className="text-xs text-muted-foreground">
                  {t("Showing first 100 — search to narrow the list.")}
                </p>
              )}
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="credit-sale-paid">{t("Paid now (৳)")}</Label>
              <Input
                id="credit-sale-paid"
                type="number"
                inputMode="decimal"
                value={paid}
                onChange={(e) => setPaid(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="credit-sale-method">{t("Payment method")}</Label>
              <MethodSelect
                id="credit-sale-method"
                value={method}
                onChange={setMethod}
                methods={RETAILER_PAYMENT_METHODS.filter((m) => m !== "cheque")}
              />
            </div>
          </div>

          <div className="rounded-md border p-3 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">
                {t("Subtotal")} ({items.length} {t("phones")})
              </span>
              <span>{taka(preview.subtotal)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">
                {t("Discount")} {discountPct}%
              </span>
              <span>-{taka(preview.discount)}</span>
            </div>
            <div className="flex justify-between font-semibold">
              <span>{t("Total")}</span>
              <span>{taka(preview.total)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">{t("Due after this sale")}</span>
              <span className="font-medium">{taka(preview.due)}</span>
            </div>
            {overLimit && (
              <p className="mt-2 font-medium text-destructive">
                {t(
                  "Approver override required: no credit limit, limit would be exceeded, or an overdue invoice exists.",
                )}{" "}
                ({taka(projected)} / {taka(creditLimit)})
                {!approver &&
                  (online
                    ? ` ${t("A dealer approver must complete this sale with an override reason.")}`
                    : ` ${t("Offline: the sale will queue and a dealer approver must approve it with an override reason at sync.")}`)}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="credit-sale-override">
              {t("Override reason (over limit or price changed)")}
            </Label>
            <Input
              id="credit-sale-override"
              value={overrideReason}
              onChange={(e) => setOverrideReason(e.target.value)}
            />
          </div>
          <EntryDateField
            value={entryDate}
            onChange={setEntryDate}
            reason={entryReason}
            onReasonChange={setEntryReason}
            id="retailer-sale-entry-date"
          />
          <div className="space-y-1.5">
            <Label htmlFor="credit-sale-note">{t("Note")}</Label>
            <Textarea
              id="credit-sale-note"
              rows={2}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
        </div>

        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {t("Cancel")}
          </Button>
          <Button disabled={busy} onClick={() => void submit()}>
            {online ? t("Save credit sale") : t("Save offline (provisional)")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Record / edit collection dialog
// ---------------------------------------------------------------------------

type CollectionSubmitInput = {
  assignmentId: string;
  amount: number;
  method: string;
  reference: string;
  collectedOn: string;
  allocations: AllocationDraft[] | null;
  note: string;
  chequeNo: string;
  chequeDate: string;
  reason: string;
};

function CollectionDialog({
  mode,
  collection,
  assignments,
  assignmentLabel,
  sales,
  allocations,
  collections,
  writeOffAllocations = [],
  openingUnpaid,
  online,
  defaultAssignmentId,
  busy,
  onClose,
  onSubmit,
}: {
  mode: "create" | "edit";
  collection: RetailerCollection | null;
  assignments: RetailerSrAssignment[];
  assignmentLabel: (a: RetailerSrAssignment) => string;
  sales: RetailerCreditSale[];
  allocations: {
    collection_id: string;
    sale_id: string | null;
    allocation_type: string;
    amount: number;
  }[];
  collections: RetailerCollection[];
  writeOffAllocations?: RetailerWriteOffAllocation[];
  openingUnpaid: Map<string, number>;
  online: boolean;
  defaultAssignmentId?: string | undefined;
  busy: boolean;
  onClose: () => void;
  onSubmit: (input: CollectionSubmitInput) => Promise<boolean>;
}) {
  const { t } = useT();
  const existingAllocations = useMemo(
    () => (collection ? allocations.filter((a) => a.collection_id === collection.id) : []),
    [allocations, collection],
  );
  const [assignmentId, setAssignmentId] = useState(
    collection?.assignment_id ??
      (assignments.some((a) => a.id === defaultAssignmentId)
        ? (defaultAssignmentId as string)
        : (assignments[0]?.id ?? "")),
  );
  const [amount, setAmount] = useState(collection ? String(num(collection.amount)) : "");
  const [method, setMethod] = useState<string>(collection?.method ?? "cash");
  const [reference, setReference] = useState(collection?.reference ?? "");
  const [collectedOn, setCollectedOn] = useState(
    collection ? fmtDate(collection.collected_on) : creditLocalDate(),
  );
  const [chequeNo, setChequeNo] = useState(collection?.cheque_no ?? "");
  const [chequeDate, setChequeDate] = useState(
    collection?.cheque_date ? fmtDate(collection.cheque_date) : creditLocalDate(),
  );
  const [note, setNote] = useState(collection?.note ?? "");
  const [reason, setReason] = useState("");
  const [manual, setManual] = useState(mode === "edit");
  const [manualAmounts, setManualAmounts] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const a of existingAllocations) {
      const key = a.allocation_type === "invoice" && a.sale_id ? a.sale_id : a.allocation_type;
      initial[key] = String(num(a.amount));
    }
    return initial;
  });

  const today = creditLocalDate();
  const unpaid = useMemo(
    () => unpaidInvoices(sales, allocations, today, assignmentId, collections, writeOffAllocations),
    [sales, allocations, today, assignmentId, collections, writeOffAllocations],
  );
  // In edit mode this collection's own allocations are already deducted
  // from invoice balances, so add them back to what may be re-allocated.
  const owedBySale = useMemo(() => {
    const map = new Map(unpaid.map((u) => [u.sale.id, u.balance]));
    for (const a of existingAllocations) {
      if (a.allocation_type === "invoice" && a.sale_id)
        map.set(a.sale_id, (map.get(a.sale_id) ?? 0) + num(a.amount));
    }
    return map;
  }, [unpaid, existingAllocations]);
  const openingOwed =
    (openingUnpaid.get(assignmentId) ?? 0) +
    existingAllocations
      .filter((a) => a.allocation_type === "opening")
      .reduce((sum, a) => sum + num(a.amount), 0);
  const fifoPreview = fifoAllocationPreview(
    Number(amount || 0),
    unpaid.map((u) => ({ ...u, balance: owedBySale.get(u.sale.id) ?? u.balance })),
    openingOwed,
  );

  function manualDrafts(): AllocationDraft[] {
    const drafts: AllocationDraft[] = [];
    for (const [key, value] of Object.entries(manualAmounts)) {
      const draftAmount = Number(value || 0);
      if (!draftAmount) continue;
      if (key === "opening")
        drafts.push({ allocation_type: "opening", sale_id: null, amount: draftAmount });
      else if (key === "advance")
        drafts.push({ allocation_type: "advance", sale_id: null, amount: draftAmount });
      else drafts.push({ allocation_type: "invoice", sale_id: key, amount: draftAmount });
    }
    return drafts;
  }

  async function submit() {
    const drafts = manual ? manualDrafts() : null;
    const errors = validateCollectionInput({
      assignmentId,
      amount: Number(amount || 0),
      method,
      collectedOn,
      chequeNo,
      chequeDate,
      allocations: drafts,
      unpaidBalances: owedBySale,
      openingUnpaid: openingOwed,
    });
    if (mode === "edit") errors.push(...validateReason(reason));
    if (errors.length) {
      toast.error(errors.map((e) => t(e)).join(" · "));
      return;
    }
    await onSubmit({
      assignmentId,
      amount: Number(amount || 0),
      method,
      reference,
      collectedOn,
      allocations: drafts && drafts.length > 0 ? drafts : null,
      note,
      chequeNo,
      chequeDate,
      reason,
    });
  }

  const manualRow = (key: string, label: string, owed: number) => (
    <div key={key} className="flex flex-wrap items-center gap-2 text-sm">
      <span className="min-w-0 flex-1 truncate">
        {label} <span className="text-muted-foreground">({taka(owed)})</span>
      </span>
      <Input
        aria-label={label}
        type="number"
        inputMode="decimal"
        className="w-32 bg-card"
        value={manualAmounts[key] ?? ""}
        onChange={(e) => setManualAmounts((prev) => ({ ...prev, [key]: e.target.value }))}
        placeholder="0"
      />
    </div>
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {mode === "edit"
              ? `${t("Edit collection")} ${collection?.receipt_no ?? ""}`
              : t("Record collection")}
          </DialogTitle>
          <DialogDescription>
            {t("Money received from the retailer against opening due and credit invoices.")}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3">
          {!online && (
            <p className="rounded-md border border-amber-600/40 bg-amber-600/10 p-2.5 text-sm">
              {mode === "edit"
                ? t("Editing a collection needs an internet connection.")
                : t(
                    "Offline — this collection will be saved on this device with a provisional receipt number and sync when internet returns.",
                  )}
            </p>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="collection-assignment">{t("Retailer assignment")}</Label>
            <Select
              value={assignmentId}
              onValueChange={(value) => {
                setAssignmentId(value);
                setManualAmounts({});
              }}
              disabled={mode === "edit"}
            >
              <SelectTrigger id="collection-assignment">
                <SelectValue placeholder={t("Select a retailer assignment")} />
              </SelectTrigger>
              <SelectContent>
                {assignments.map((a) => (
                  <SelectItem key={a.id} value={a.id}>
                    {assignmentLabel(a)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="collection-amount">{t("Amount (৳)")}</Label>
              <Input
                id="collection-amount"
                type="number"
                inputMode="decimal"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="collection-method">{t("Payment method")}</Label>
              <MethodSelect id="collection-method" value={method} onChange={setMethod} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="collection-date">{t("Collection date")}</Label>
              <Input
                id="collection-date"
                type="date"
                value={collectedOn}
                onChange={(e) => setCollectedOn(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="collection-reference">{t("Reference")}</Label>
              <Input
                id="collection-reference"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder={t("Transaction ID / bank reference")}
              />
            </div>
          </div>

          {method === "cheque" && mode === "create" && (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="collection-cheque-no">{t("Cheque number")}</Label>
                <Input
                  id="collection-cheque-no"
                  value={chequeNo}
                  onChange={(e) => setChequeNo(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="collection-cheque-date">{t("Cheque date")}</Label>
                <Input
                  id="collection-cheque-date"
                  type="date"
                  value={chequeDate}
                  onChange={(e) => setChequeDate(e.target.value)}
                />
              </div>
            </div>
          )}
          {method === "cheque" && mode === "edit" && collection?.cheque_no && (
            <p className="text-sm text-muted-foreground">
              {t("Cheque")} {collection.cheque_no} · {fmtDate(collection.cheque_date)}
            </p>
          )}

          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" checked={manual} onChange={(e) => setManual(e.target.checked)} />
            {t("Allocate manually to invoices")}
          </label>

          {manual ? (
            <div className="space-y-2 rounded-md border p-3">
              {openingOwed > 0 && manualRow("opening", t("Opening due"), openingOwed)}
              {unpaid.map((u) =>
                manualRow(
                  u.sale.id,
                  `${u.sale.invoice_no} · ${t("Due date")} ${fmtDate(u.sale.due_date)}`,
                  owedBySale.get(u.sale.id) ?? u.balance,
                ),
              )}
              {openingOwed <= 0 && unpaid.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  {t("No unpaid invoice or opening due — the full amount will be advance.")}
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                {t("Any amount left unallocated stays as advance.")}
              </p>
            </div>
          ) : (
            <div className="rounded-md border p-3 text-sm">
              <p className="mb-1 font-medium">{t("Applied oldest first (FIFO)")}</p>
              {fifoPreview.length === 0 ? (
                <p className="text-muted-foreground">
                  {t("Enter an amount to preview how it will be applied.")}
                </p>
              ) : (
                fifoPreview.map((draft, index) => {
                  const sale = draft.sale_id ? sales.find((s) => s.id === draft.sale_id) : null;
                  const label =
                    draft.allocation_type === "invoice"
                      ? `${t("Invoice")} ${sale?.invoice_no ?? ""}`
                      : draft.allocation_type === "opening"
                        ? t("Opening due")
                        : t("Advance");
                  return (
                    <div key={index} className="flex justify-between">
                      <span className="text-muted-foreground">{label}</span>
                      <span>{taka(draft.amount)}</span>
                    </div>
                  );
                })
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="collection-note">{t("Note")}</Label>
            <Textarea
              id="collection-note"
              rows={2}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
          {mode === "edit" && (
            <div className="space-y-1.5">
              <Label htmlFor="collection-reason">{t("Reason for edit")}</Label>
              <Textarea
                id="collection-reason"
                rows={2}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {t("Cancel")}
          </Button>
          <Button disabled={busy} onClick={() => void submit()}>
            {mode === "edit"
              ? t("Save changes")
              : online
                ? t("Save collection")
                : t("Save offline (provisional)")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Edit credit sale (Super Admin) + reason dialogs
// ---------------------------------------------------------------------------

function EditCreditSaleDialog({
  sale,
  busy,
  onClose,
  onSubmit,
}: {
  sale: RetailerCreditSale;
  busy: boolean;
  onClose: () => void;
  onSubmit: (discount: number, dueDate: string | null, reason: string) => Promise<boolean>;
}) {
  const { t } = useT();
  const [discount, setDiscount] = useState(String(num(sale.discount)));
  const [dueDate, setDueDate] = useState(sale.due_date ? fmtDate(sale.due_date) : "");
  const [reason, setReason] = useState("");

  async function submit() {
    const errors: string[] = [];
    if (!Number.isFinite(Number(discount)) || Number(discount) < 0)
      errors.push("Discount cannot be negative");
    errors.push(...validateReason(reason));
    if (errors.length) {
      toast.error(errors.map((e) => t(e)).join(" · "));
      return;
    }
    await onSubmit(Number(discount || 0), dueDate || null, reason);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t("Edit credit sale")} — {sale.invoice_no}
          </DialogTitle>
          <DialogDescription>
            {t("Super Admin only. Ledger, balance and commission update with the sale.")}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="edit-sale-discount">{t("Discount (৳)")}</Label>
            <Input
              id="edit-sale-discount"
              type="number"
              inputMode="decimal"
              value={discount}
              onChange={(e) => setDiscount(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-sale-due">{t("Due date")}</Label>
            <Input
              id="edit-sale-due"
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-sale-reason">{t("Reason for edit")}</Label>
            <Textarea
              id="edit-sale-reason"
              rows={2}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {t("Cancel")}
          </Button>
          <Button disabled={busy} onClick={() => void submit()}>
            {t("Save changes")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ReasonDialog({
  action,
  busy,
  onClose,
  onSubmit,
}: {
  action: ReasonAction;
  busy: boolean;
  onClose: () => void;
  onSubmit: (reason: string, refundMethod: string) => Promise<boolean>;
}) {
  const { t } = useT();
  const [reason, setReason] = useState("");
  const [refundMethod, setRefundMethod] = useState<string>("cash");

  const title =
    action.kind === "delete-sale"
      ? `${t("Delete credit sale")} — ${action.sale.invoice_no}`
      : action.kind === "return-sale"
        ? `${t("Return credit sale")} — ${action.sale.invoice_no}`
        : action.kind === "delete-collection"
          ? `${t("Delete collection")} — ${action.collection.receipt_no}`
          : action.kind === "cheque-clear"
            ? `${t("Cheque cleared")} — ${action.collection.receipt_no}`
            : action.kind === "void-writeoff"
              ? `${t("Void write-off")} — ${action.writeOff.voucher_no}`
              : `${t("Cheque bounced")} — ${action.collection.receipt_no}`;
  const description =
    action.kind === "delete-sale"
      ? t("Super Admin only. Stock, ledger and commission are reversed with the sale.")
      : action.kind === "return-sale"
        ? t(
            "Stock goes back to the dealer house and the due is reversed. Paid money is refunded by the chosen method.",
          )
        : action.kind === "delete-collection"
          ? t(
              "Super Admin only. Allocations, ledger and commission are reversed with the collection.",
            )
          : action.kind === "cheque-clear"
            ? t("Mark this cheque as cleared by the bank.")
            : action.kind === "void-writeoff"
              ? t("Super Admin only. The forgiven due becomes payable again.")
              : t("Mark this cheque as bounced — the due becomes payable again.");
  const destructive =
    action.kind === "delete-sale" ||
    action.kind === "delete-collection" ||
    action.kind === "cheque-bounce" ||
    action.kind === "void-writeoff";
  const confirmLabel =
    action.kind === "delete-sale" || action.kind === "delete-collection"
      ? t("Delete")
      : action.kind === "return-sale"
        ? t("Return")
        : action.kind === "cheque-clear"
          ? t("Cheque cleared")
          : action.kind === "void-writeoff"
            ? t("Void write-off")
            : t("Cheque bounced");

  async function submit() {
    const errors = validateReason(reason);
    if (errors.length) {
      toast.error(errors.map((e) => t(e)).join(" · "));
      return;
    }
    await onSubmit(reason, refundMethod);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          {action.kind === "return-sale" && (
            <div className="space-y-1.5">
              <Label htmlFor="return-refund-method">{t("Refund method")}</Label>
              <MethodSelect
                id="return-refund-method"
                value={refundMethod}
                onChange={setRefundMethod}
              />
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="reason-text">{t("Reason")}</Label>
            <Textarea
              id="reason-text"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {t("Cancel")}
          </Button>
          <Button
            variant={destructive ? "destructive" : "default"}
            disabled={busy}
            onClick={() => void submit()}
          >
            {confirmLabel}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Due write-off / মাফ dialog (Super Admin only; server re-checks)
// ---------------------------------------------------------------------------

function WriteOffDialog({
  assignments,
  assignmentLabel,
  balances,
  defaultAssignmentId,
  busy,
  onClose,
  onSubmit,
}: {
  assignments: RetailerSrAssignment[];
  assignmentLabel: (a: RetailerSrAssignment) => string;
  balances: Map<string, number>;
  defaultAssignmentId?: string | undefined;
  busy: boolean;
  onClose: () => void;
  onSubmit: (input: { assignmentId: string; amount: number; reason: string }) => Promise<boolean>;
}) {
  const { t } = useT();
  const [assignmentId, setAssignmentId] = useState(
    assignments.some((a) => a.id === defaultAssignmentId)
      ? (defaultAssignmentId as string)
      : (assignments[0]?.id ?? ""),
  );
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const outstanding = Math.max(0, balances.get(assignmentId) ?? 0);

  async function submit() {
    const errors = validateWriteOffInput({
      assignmentId,
      amount: Number(amount || 0),
      reason,
      outstanding,
    });
    if (errors.length) {
      toast.error(errors.map((e) => t(e)).join(" · "));
      return;
    }
    await onSubmit({ assignmentId, amount: Number(amount || 0), reason });
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("Write off retailer due (মাফ)")}</DialogTitle>
          <DialogDescription>
            {t(
              "Super Admin only. The oldest due is forgiven first. This is not cash — no money is received, and the amount becomes a write-off expense.",
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="write-off-assignment">{t("Retailer assignment")}</Label>
            <Select value={assignmentId} onValueChange={setAssignmentId}>
              <SelectTrigger id="write-off-assignment">
                <SelectValue placeholder={t("Select a retailer assignment")} />
              </SelectTrigger>
              <SelectContent>
                {assignments.map((a) => (
                  <SelectItem key={a.id} value={a.id}>
                    {assignmentLabel(a)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-sm text-muted-foreground">
              {t("Outstanding due")} {taka(outstanding)}
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="write-off-amount">{t("Write-off amount (৳)")}</Label>
            <Input
              id="write-off-amount"
              type="number"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="write-off-reason">{t("Reason")}</Label>
            <Textarea
              id="write-off-reason"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {t("Cancel")}
          </Button>
          <Button disabled={busy} onClick={() => void submit()}>
            {t("Record write-off")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
