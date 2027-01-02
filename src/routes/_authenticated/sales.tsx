import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { ChevronDown, ChevronRight, Download, Filter, Printer, RefreshCw, X } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
import {
  canAccessMenu,
  canDeleteBranchRecord,
  productLabel,
  taka,
  useBranches,
  useMe,
} from "@/lib/erp";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useT } from "@/lib/i18n";
import { EditPartnerSaleDialog } from "@/components/EditPartnerSaleDialog";
import { SaleDetailButton } from "@/components/SalePurchaseDetail";
import {
  EditCashSaleDialog,
  SwapCashSaleItemDialog,
  type CashSaleEntry,
  type CashSaleLine,
} from "@/components/FullCrudDialogs";
import { isEditableCashSale } from "@/lib/full-crud-phase3";
import { salePaymentDiscountRows } from "@/lib/sale-discount-rows";
import {
  downPaymentGross,
  latestPartnerBySale,
  lineProductLabel,
  lineQty,
} from "@/lib/report-math";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ScanButton } from "@/components/BarcodeScanner";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { FilterDrawer } from "@/components/FilterDrawer";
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
import { fetchAllPages } from "@/lib/paginated-query";
import { PAYMENT_METHODS, methodLabel } from "@/lib/payment-methods";
import {
  buildReturnSaleArgs,
  effectivePartnerRefundMethod,
  partnerRefundOwed,
  settlementMethod,
  settledCases,
  type SettledCaseInfo,
} from "@/lib/return-sale";
import { isPaidDeleteRefusal, paidAmountFromRefusal } from "@/lib/force-delete";
import { deleteSaleReturn } from "@/lib/full-crud-phase6";
import {
  canSeeDueBadges,
  badgeRecordToMap,
  fetchPolicyBadges,
  fetchSaleDueBadges,
  updateCustomerCreditSale,
  validateCreditSaleEdit,
} from "@/lib/crud-integration-0105";
import { invalidateAfterCrud } from "@/lib/full-crud-phase1";
import { downloadCsv } from "@/lib/csv";
import { RecordExportButtons } from "@/components/ListTools";
import { localDate, localDayEndIso, localDayStartIso } from "@/lib/date";
import { useDebouncedValue } from "@/lib/use-debounced-value";
import { FilterChips, type FilterChip } from "@/components/FilterChips";
import { Highlight } from "@/components/Highlight";
import {
  deleteSavedFilter,
  listSavedFilters,
  saveFilter,
  type SavedFilter,
} from "@/lib/saved-filters";
import { useSearchShortcuts } from "@/lib/search-shortcuts";
import {
  MONEY_CACHE_TTL_MS,
  invalidateMoneyQueries,
  invalidateQueryRoots,
} from "@/lib/query-invalidation";

const DATE_PRESETS = ["today", "yesterday", "week", "month", "30", "custom", "all"] as const;
type DatePreset = (typeof DATE_PRESETS)[number];

/** The Sales page filter state, as stored by a saved filter set. */
type SalesFilters = {
  search: string;
  type: string;
  status: string;
  method: string;
  partner: string;
  preset: DatePreset;
  from: string;
  to: string;
  phone: string;
  min: string;
  max: string;
};

const PRESET_LABELS: Record<DatePreset, string> = {
  today: "Today",
  yesterday: "Yesterday",
  week: "This week",
  month: "This month",
  "30": "Last 30 days",
  custom: "Custom range",
  all: "All time",
};

function isDatePreset(value: unknown): value is DatePreset {
  return typeof value === "string" && (DATE_PRESETS as readonly string[]).includes(value);
}

/** Resolve a date preset to a created_at range (ISO instants, local days). */
function presetRange(
  preset: DatePreset,
  from: string,
  to: string,
): { from: string | null; to: string | null } {
  const today = localDate();
  switch (preset) {
    case "today":
      return { from: localDayStartIso(today), to: localDayEndIso(today) };
    case "yesterday": {
      const y = localDate(new Date(Date.now() - 86400000));
      return { from: localDayStartIso(y), to: localDayEndIso(y) };
    }
    case "week": {
      const d = new Date();
      const dow = (d.getDay() + 6) % 7; // Monday = 0
      const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - dow);
      return { from: localDayStartIso(localDate(monday)), to: localDayEndIso(today) };
    }
    case "month": {
      const d = new Date();
      return {
        from: localDayStartIso(localDate(new Date(d.getFullYear(), d.getMonth(), 1))),
        to: localDayEndIso(today),
      };
    }
    case "30":
      return { from: new Date(Date.now() - 30 * 86400000).toISOString(), to: null };
    case "custom":
      return {
        from: from ? localDayStartIso(from) : null,
        to: to ? localDayEndIso(to) : null,
      };
    case "all":
      return { from: null, to: null };
  }
}

export const Route = createFileRoute("/_authenticated/sales")({
  head: () => ({ meta: [{ title: "Sales — Dealer ERP" }] }),
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    q?: string | undefined;
    type?: string | undefined;
    status?: string | undefined;
    method?: string | undefined;
    partner?: string | undefined;
    preset?: DatePreset | undefined;
    from?: string | undefined;
    to?: string | undefined;
    phone?: string | undefined;
    min?: string | undefined;
    max?: string | undefined;
  } => ({
    q: typeof search["q"] === "string" ? search["q"] : undefined,
    type: typeof search["type"] === "string" ? search["type"] : undefined,
    status: typeof search["status"] === "string" ? search["status"] : undefined,
    method: typeof search["method"] === "string" ? search["method"] : undefined,
    partner: typeof search["partner"] === "string" ? search["partner"] : undefined,
    preset: isDatePreset(search["preset"]) ? search["preset"] : undefined,
    from: typeof search["from"] === "string" ? search["from"] : undefined,
    to: typeof search["to"] === "string" ? search["to"] : undefined,
    phone: typeof search["phone"] === "string" ? search["phone"] : undefined,
    min: typeof search["min"] === "string" ? search["min"] : undefined,
    max: typeof search["max"] === "string" ? search["max"] : undefined,
  }),
  component: Sales,
});

function Sales() {
  const urlSearch = Route.useSearch();
  const navigate = useNavigate();
  const { t } = useT();
  const [branch, setBranch] = useState("");
  const [search, setSearch] = useState(urlSearch.q ?? "");
  const [typeFilter, setTypeFilter] = useState(urlSearch.type ?? "any");
  const [statusFilter, setStatusFilter] = useState(urlSearch.status ?? "any");
  const [methodFilter, setMethodFilter] = useState(urlSearch.method ?? "any");
  const [partnerFilter, setPartnerFilter] = useState(urlSearch.partner ?? "any");
  const [preset, setPreset] = useState<DatePreset>(urlSearch.preset ?? "30");
  const [from, setFrom] = useState(urlSearch.from ?? "");
  const [to, setTo] = useState(urlSearch.to ?? "");
  const [phone, setPhone] = useState(urlSearch.phone ?? "");
  const [minAmt, setMinAmt] = useState(urlSearch.min ?? "");
  const [maxAmt, setMaxAmt] = useState(urlSearch.max ?? "");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // "/" focuses the search box (shared shortcut helper); typing is debounced
  // so the list filters 300ms after the last keystroke.
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  useSearchShortcuts({ inputRef: searchInputRef });
  const debouncedSearch = useDebouncedValue(search, 300);
  // Saved filter sets (localStorage, loaded after mount to avoid SSR mismatch).
  const [savedName, setSavedName] = useState("");
  const [savedTick, setSavedTick] = useState(0);
  const [savedFilters, setSavedFilters] = useState<SavedFilter<SalesFilters>[]>([]);
  useEffect(() => {
    setSavedFilters(listSavedFilters<SalesFilters>("sales"));
  }, [savedTick]);
  const [filtersOpen, setFiltersOpen] = useState(
    () => typeof window === "undefined" || window.innerWidth >= 768,
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  // H-3 return dialog (migration 0047): a real dialog, not window.prompt,
  // so a settled finance case can ask for partner-refund confirmation.
  const [returnSale, setReturnSale] = useState<{
    id: string;
    invoice_no: string;
    payment_method: string;
  } | null>(null);
  const [returnReason, setReturnReason] = useState("");
  const [refundMethod, setRefundMethod] = useState("cash");
  // Partner-refund confirmation — DEFAULT OFF. Only shown (and only
  // meaningful) when the sale has a settled finance case.
  const [partnerConfirmed, setPartnerConfirmed] = useState(false);
  // The partner-refund method the user picked; "" means "none picked"
  // (pass NULL — never the sale/customer-refund method). Defaults to the
  // settlement method once the case loads, else stays "".
  const [partnerMethod, setPartnerMethod] = useState("");
  const [returnCases, setReturnCases] = useState<{
    settled: SettledCaseInfo[];
    owed: number;
    settlementMethod: string | null;
  } | null>(null);
  const [returnCasesLoading, setReturnCasesLoading] = useState(false);
  const [returning, setReturning] = useState(false);
  // M-4 force-delete dialog (migration 0053): delete_sale refuses a paid
  // sale unless _force_paid is passed. The refusal opens this in-app
  // dialog (never window.confirm) showing the paid amount; confirming
  // retries the same delete with _force_paid: true.
  const [forceDeleteSale, setForceDeleteSale] = useState<{
    id: string;
    invoice_no: string;
    paid: number;
    reason: string;
  } | null>(null);
  const [forceDeleting, setForceDeleting] = useState(false);
  const { data: branches = [] } = useBranches();

  // Shared link reopens the same filters: URL -> local state.
  useEffect(() => {
    setSearch(urlSearch.q ?? "");
    setTypeFilter(urlSearch.type ?? "any");
    setStatusFilter(urlSearch.status ?? "any");
    setMethodFilter(urlSearch.method ?? "any");
    setPartnerFilter(urlSearch.partner ?? "any");
    setPreset(urlSearch.preset ?? "30");
    setFrom(urlSearch.from ?? "");
    setTo(urlSearch.to ?? "");
    setPhone(urlSearch.phone ?? "");
    setMinAmt(urlSearch.min ?? "");
    setMaxAmt(urlSearch.max ?? "");
  }, [
    urlSearch.q,
    urlSearch.type,
    urlSearch.status,
    urlSearch.method,
    urlSearch.partner,
    urlSearch.preset,
    urlSearch.from,
    urlSearch.to,
    urlSearch.phone,
    urlSearch.min,
    urlSearch.max,
  ]);

  // Local state -> URL, so a copied link reopens the same filters. The
  // JSON guard keeps this from navigating when nothing changed.
  const searchOut = useMemo(
    () => ({
      q: search || undefined,
      type: typeFilter === "any" ? undefined : typeFilter,
      status: statusFilter === "any" ? undefined : statusFilter,
      method: methodFilter === "any" ? undefined : methodFilter,
      partner: partnerFilter === "any" ? undefined : partnerFilter,
      preset: preset === "30" ? undefined : preset,
      from: from || undefined,
      to: to || undefined,
      phone: phone || undefined,
      min: minAmt || undefined,
      max: maxAmt || undefined,
    }),
    [
      search,
      typeFilter,
      statusFilter,
      methodFilter,
      partnerFilter,
      preset,
      from,
      to,
      phone,
      minAmt,
      maxAmt,
    ],
  );
  const searchOutJson = JSON.stringify(searchOut);
  const urlJson = JSON.stringify({
    q: urlSearch.q,
    type: urlSearch.type,
    status: urlSearch.status,
    method: urlSearch.method,
    partner: urlSearch.partner,
    preset: urlSearch.preset,
    from: urlSearch.from,
    to: urlSearch.to,
    phone: urlSearch.phone,
    min: urlSearch.min,
    max: urlSearch.max,
  });
  useEffect(() => {
    if (searchOutJson !== urlJson) {
      navigate({ to: "/sales", search: searchOut, replace: true });
    }
  }, [searchOutJson, urlJson, navigate, searchOut]);

  const range = presetRange(preset, from, to);
  const { data = [], error } = useQuery({
    // The date range / method live in the key, so changing a filter
    // refetches the filtered set instead of filtering stale cached rows.
    queryKey: ["sales", branch, preset, from, to, methodFilter],
    // H-1: money lists live at most a day in cache (see query-invalidation.ts).
    gcTime: MONEY_CACHE_TTL_MS,
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase
        .from("sales")
        .select(
          "*, customers(name,phone), sale_items(id, item_id, product_id, qty, price, products(brand,model,variant), inventory_items(imei, imei2, products(brand,model,variant)))",
        )
        .order("created_at", { ascending: false });
      if (branch !== "all") q = q.eq("branch_id", branch);
      if (range.from) q = q.gte("created_at", range.from);
      if (range.to) q = q.lte("created_at", range.to);
      if (methodFilter !== "any") q = q.eq("payment_method", methodFilter);
      return fetchAllPages(q, 1000, { tiebreaker: "id" });
    },
  });
  // Partner is recorded on finance_cases (sale_id -> partner_id), not on the
  // sale row itself, so the partner map is fetched alongside and applied here.
  const { data: salePartners = [] } = useQuery({
    queryKey: ["sales-partner-map", branch],
    // H-1: money lists live at most a day in cache (see query-invalidation.ts).
    gcTime: MONEY_CACHE_TTL_MS,
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase.from("finance_cases").select("sale_id,partner_id,status,created_at");
      if (branch !== "all") q = q.eq("branch_id", branch);
      return fetchAllPages(q, 1000, { tiebreaker: "id" });
    },
  });
  const { data: partners = [] } = useQuery({
    queryKey: ["partners"],
    queryFn: async () =>
      fetchAllPages(
        supabase.from("finance_partners").select("id,name,active").order("name"),
        1000,
        {
          tiebreaker: "id",
        },
      ),
  });
  // Pending/settled only, latest wins — a cancelled case must not
  // label the sale as partner-financed.
  const partnerOfSale = useMemo(
    () =>
      new Map(
        [...latestPartnerBySale(salePartners).entries()].map(([saleId, c]) => [
          saleId,
          c.partner_id,
        ]),
      ),
    [salePartners],
  );
  const { data: me } = useMe();
  const canViewService = !!me && canAccessMenu("inventory", me);
  // 0062: the partner-sale edit is Super Admin only — dealer_admin and
  // owner are NOT admitted (unlike canWriteHq, which covers both HQ
  // admin roles). The server RPC enforces the same gate.
  const isSuperAdmin = !!me && me.roles.includes("super_admin");
  // 0105+0108: বাকি due + policy/cashback badges on the sales list.
  // Due rows come from a role-gated RPC (manager: own branch only,
  // cash due + down-payment due); policy rows are RLS-scoped. Both
  // are display-only and never block the list.
  const showDueBadges = canSeeDueBadges(me?.roles);
  const creditSaleIds = useMemo(() => data.map((x) => x.id), [data]);
  const { data: dueBadges } = useQuery({
    queryKey: ["sale-due-badges", creditSaleIds],
    enabled: showDueBadges && creditSaleIds.length > 0,
    queryFn: () => fetchSaleDueBadges(creditSaleIds),
    select: badgeRecordToMap,
  });
  const allSaleIds = useMemo(() => data.map((x) => x.id), [data]);
  const { data: policyBadges } = useQuery({
    queryKey: ["sale-policy-badges", allSaleIds],
    enabled: allSaleIds.length > 0,
    queryFn: () => fetchPolicyBadges(allSaleIds),
    select: badgeRecordToMap,
  });
  const [editingCreditSale, setEditingCreditSale] = useState<{
    id: string;
    invoice_no: string;
    subtotal: number;
    discount: number;
    paid: number;
    due_date: string | null;
  } | null>(null);
  const [creditDiscount, setCreditDiscount] = useState("");
  const [creditDueDate, setCreditDueDate] = useState("");
  const [creditReason, setCreditReason] = useState("");
  const [creditSaving, setCreditSaving] = useState(false);
  const [editingPartnerSale, setEditingPartnerSale] = useState<{
    id: string;
    invoice_no: string;
    subtotal: number;
    total: number;
    paid: number;
    down_payment_discount: number;
    discount_reason: string | null;
  } | null>(null);
  // 0076: cash-sale edit (discount/method/date) and one-IMEI swaps.
  // Super Admin only — the RPCs enforce the same gate server-side.
  const [editingCashSale, setEditingCashSale] = useState<
    (CashSaleEntry & { branch_id: string }) | null
  >(null);
  const [swappingLine, setSwappingLine] = useState<{
    sale: CashSaleEntry & { branch_id: string };
    line: CashSaleLine;
  } | null>(null);
  const qc = useQueryClient();
  // Synchronous busy guard: state alone cannot stop a double-click that
  // lands before the re-render disables the button.
  const busyRef = useRef(new Set<string>());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const acquireBusy = (key: string) => {
    if (busyRef.current.has(key)) return false;
    busyRef.current.add(key);
    setBusyKeys(new Set(busyRef.current));
    return true;
  };
  const releaseBusy = (key: string) => {
    busyRef.current.delete(key);
    setBusyKeys(new Set(busyRef.current));
  };
  // Return-dialog request token: closing/reopening for another sale
  // invalidates any in-flight finance-case load for the previous sale.
  const returnRequestRef = useRef(0);
  const returningRef = useRef(false);
  const closeReturnDialog = () => {
    if (returningRef.current) return;
    returnRequestRef.current++;
    setReturnCasesLoading(false);
    setReturnSale(null);
  };
  const canReturn = (s: { branch_id: string }) =>
    !!me &&
    (me.canWriteHq || (me.branch_id === s.branch_id && me.roles.includes("branch_manager")));
  // Server delete_sale is Super Admin only (0087) — button matches.
  const canDelete = (_s: { branch_id: string }) => isSuperAdmin;
  async function deleteSale(s: { id: string; invoice_no: string; status: string; paid: number }) {
    if (
      !window.confirm(
        `Delete sale ${s.invoice_no}? ${
          s.status !== "returned"
            ? "The sale is reversed first — stock goes back and a refund is recorded — and then "
            : ""
        }the sale and its money records are permanently deleted.`,
      )
    )
      return;
    const reason = window.prompt(`Reason for deleting sale ${s.invoice_no}?`);
    if (!reason?.trim()) return;
    if (!acquireBusy(`delete-sale:${s.id}`)) return;
    try {
      const { error } = await supabase.rpc("delete_sale", {
        _sale: s.id,
        _reason: reason.trim(),
      });
      if (error) {
        // M-4 (0053): a paid sale is refused unless the delete is forced.
        // Open the in-app force dialog with the paid amount instead of a
        // bare error toast; the amount comes from the RPC message when it
        // names one, else from the row.
        if (isPaidDeleteRefusal(error.message)) {
          setForceDeleteSale({
            id: s.id,
            invoice_no: s.invoice_no,
            paid: paidAmountFromRefusal(error.message) ?? Number(s.paid),
            reason: reason.trim(),
          });
          return;
        }
        toast.error(error.message);
        return;
      }
      toast.success("Sale deleted");
      // H-1: a deleted sale also changes customer dues, stock and report
      // aggregates, so every money list goes stale — not just ["sales"].
      void invalidateMoneyQueries(qc);
    } finally {
      releaseBusy(`delete-sale:${s.id}`);
    }
  }
  async function submitForceDeleteSale() {
    if (!forceDeleteSale || forceDeleting) return;
    setForceDeleting(true);
    const { error } = await supabase.rpc("delete_sale", {
      _sale: forceDeleteSale.id,
      _reason: forceDeleteSale.reason,
      _force_paid: true,
    });
    setForceDeleting(false);
    if (error) {
      toast.error(error.message);
      setForceDeleteSale(null);
      return;
    }
    toast.success("Sale deleted");
    setForceDeleteSale(null);
    void invalidateMoneyQueries(qc);
  }
  /**
   * 0079: undo a sale return (Super Admin only — the RPC enforces the
   * same gate server-side). The sale goes back to sold, the items
   * return to stock and the refund is removed; the RPC refuses when
   * the partner refund was already sent back or an item has since
   * been re-sold or moved.
   */
  async function undoReturn(s: { id: string; invoice_no: string }) {
    if (
      !window.confirm(
        `Undo the return of sale ${s.invoice_no}? The sale goes back to sold, the items return to stock and the refund is removed.`,
      )
    )
      return;
    const reason = window.prompt(`Reason for undoing the return of sale ${s.invoice_no}?`);
    if (!reason?.trim()) return;
    if (!acquireBusy(`undo-return:${s.id}`)) return;
    try {
      await deleteSaleReturn(s.id, reason.trim());
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not undo the return");
      return;
    } finally {
      releaseBusy(`undo-return:${s.id}`);
    }
    toast.success(t("Return undone"));
    // H-1: the undo changes the sale, stock, cash book, kisti and
    // partner cases, so every money list — and the audit log — goes stale.
    void invalidateAfterCrud(qc);
  }
  /**
   * H-3 return flow (migration 0047). Opens the return dialog and loads
   * the sale's finance cases: only a SETTLED case shows the
   * partner-refund section. The amount owed back is what the partner
   * actually paid (Σ ledger `received` rows), not the case amount, and
   * the method picker defaults to the settlement method — never to the
   * sale/customer-refund method. If the case cannot be loaded we abort
   * instead of returning blind: a missed settled case would silently
   * skip the confirmation step.
   */
  async function openReturnDialog(s: { id: string; invoice_no: string; payment_method: string }) {
    const token = ++returnRequestRef.current;
    const isCurrent = () => returnRequestRef.current === token;
    setReturnSale(s);
    setReturnReason("");
    setRefundMethod(s.payment_method || "cash");
    setPartnerConfirmed(false);
    setPartnerMethod("");
    setReturnCases(null);
    setReturnCasesLoading(true);
    try {
      const { data: cases, error: casesError } = await supabase
        .from("finance_cases")
        .select("id,status,amount,partner_id,ref_no")
        .eq("sale_id", s.id);
      if (casesError) throw casesError;
      if (!isCurrent()) return;
      const settled = settledCases(cases ?? []);
      let owed = 0;
      let method: string | null = null;
      if (settled.length > 0) {
        const { data: rows, error: ledgerError } = await supabase
          .from("finance_partner_ledger")
          .select("case_id,amount,method,created_at")
          .in(
            "case_id",
            settled.map((c) => c.id),
          )
          .eq("kind", "received")
          .order("created_at", { ascending: false })
          .order("id", { ascending: false });
        if (ledgerError) throw ledgerError;
        if (!isCurrent()) return;
        const received = rows ?? [];
        owed = partnerRefundOwed(
          settled.map((c) => c.id),
          received,
        );
        method = settlementMethod(received);
      }
      if (!isCurrent()) return;
      setReturnCases({ settled, owed, settlementMethod: method });
      setPartnerMethod(method ?? "");
    } catch (e) {
      if (!isCurrent()) return;
      toast.error(e instanceof Error ? e.message : "Could not load the finance case");
      setReturnSale(null);
    } finally {
      if (isCurrent()) setReturnCasesLoading(false);
    }
  }
  async function submitReturn() {
    if (!returnSale || returningRef.current || returnCasesLoading) return;
    if (!returnReason.trim()) {
      toast.error(t("Reason is required"));
      return;
    }
    if (!(PAYMENT_METHODS as readonly string[]).includes(refundMethod)) {
      toast.error("Unknown payment method");
      return;
    }
    const hasSettledCase = (returnCases?.settled.length ?? 0) > 0;
    const args = buildReturnSaleArgs({
      saleId: returnSale.id,
      reason: returnReason.trim(),
      method: refundMethod,
      hasSettledCase,
      partnerConfirmed,
      partnerMethod: partnerMethod || null,
    });
    returningRef.current = true;
    setReturning(true);
    // The 5-arg overload: every parameter explicit, no server defaults.
    const { error } = await supabase.rpc("return_sale", args);
    returningRef.current = false;
    setReturning(false);
    if (error) {
      // An unknown partner method raises server-side and aborts the
      // whole return — surface it plainly instead of hiding it.
      toast.error(error.message);
      return;
    }
    const owed = returnCases?.owed ?? 0;
    if (hasSettledCase && owed > 0 && partnerConfirmed) {
      toast.success(
        `${t("Sale returned")}. ${t("Partner refund recorded")}: ${taka(owed)} (${methodLabel(
          effectivePartnerRefundMethod(
            partnerMethod || null,
            returnCases?.settlementMethod ?? null,
          ),
        )})`,
      );
    } else if (hasSettledCase && owed > 0) {
      // Unconfirmed: the return still completed and the customer refund
      // was still paid, but NO partner `paid` leg was written — the
      // amount is still owed back to the partner (case note + audit log,
      // visible on the Finance page).
      toast.success(
        `${t("Sale returned")}. ${t("Partner refund still owed")}: ${taka(owed)} — ${t(
          "The partner refund was NOT recorded in the cash book.",
        )} ${t("See the Finance page.")}`,
      );
    } else if (hasSettledCase) {
      toast.success(
        `${t("Sale returned")}. ${t("No settlement money was received, so no partner refund is owed.")}`,
      );
    } else {
      toast.success(t("Sale returned"));
    }
    setReturnSale(null);
    // H-1: a return also changes finance, customer dues and report
    // aggregates, so every money list goes stale — not just ["sales"].
    void invalidateMoneyQueries(qc);
  }
  const bname = (id: string) => branches.find((b) => b.id === id)?.name ?? "";
  const shown = data.filter((s) => {
    const text = [
      s.invoice_no,
      s.customers?.name,
      s.customers?.phone,
      ...s.sale_items.flatMap((i) => [
        i.inventory_items?.imei,
        i.inventory_items?.imei2,
        lineProductLabel(i),
        `${lineQty(i)} pcs`,
      ]),
    ]
      .join(" ")
      .toLowerCase();
    const min = minAmt === "" ? null : Number(minAmt);
    const max = maxAmt === "" ? null : Number(maxAmt);
    return (
      (!debouncedSearch || text.includes(debouncedSearch.toLowerCase())) &&
      (typeFilter === "any" || s.sale_type === typeFilter) &&
      (statusFilter === "any" || s.status === statusFilter) &&
      (partnerFilter === "any" ||
        (partnerFilter === "direct"
          ? !partnerOfSale.has(s.id)
          : partnerOfSale.get(s.id) === partnerFilter)) &&
      (!phone || (s.customers?.phone ?? "").includes(phone)) &&
      (min === null || !Number.isFinite(min) || Number(s.total) >= min) &&
      (max === null || !Number.isFinite(max) || Number(s.total) <= max)
    );
  });
  const filtersActive = [
    search,
    typeFilter !== "any",
    statusFilter !== "any",
    methodFilter !== "any",
    partnerFilter !== "any",
    preset !== "30",
    from,
    to,
    phone,
    minAmt,
    maxAmt,
  ].filter(Boolean).length;
  function clearAll() {
    setSearch("");
    setTypeFilter("any");
    setStatusFilter("any");
    setMethodFilter("any");
    setPartnerFilter("any");
    setPreset("30");
    setFrom("");
    setTo("");
    setPhone("");
    setMinAmt("");
    setMaxAmt("");
  }
  // Removable chips for every active filter (rendered under the toolbar).
  const chips: FilterChip[] = [
    ...(search ? [{ key: "q", label: `Search: ${search}`, onRemove: () => setSearch("") }] : []),
    ...(typeFilter !== "any"
      ? [{ key: "type", label: `Type: ${typeFilter}`, onRemove: () => setTypeFilter("any") }]
      : []),
    ...(statusFilter !== "any"
      ? [
          {
            key: "status",
            label: `Status: ${statusFilter}`,
            onRemove: () => setStatusFilter("any"),
          },
        ]
      : []),
    ...(methodFilter !== "any"
      ? [
          {
            key: "method",
            label: `Method: ${methodLabel(methodFilter)}`,
            onRemove: () => setMethodFilter("any"),
          },
        ]
      : []),
    ...(partnerFilter !== "any"
      ? [
          {
            key: "partner",
            label: `Partner: ${
              partnerFilter === "direct"
                ? "Direct"
                : (partners.find((p) => p.id === partnerFilter)?.name ?? partnerFilter)
            }`,
            onRemove: () => setPartnerFilter("any"),
          },
        ]
      : []),
    ...(preset !== "30"
      ? [
          {
            key: "preset",
            label: `Period: ${PRESET_LABELS[preset]}`,
            onRemove: () => setPreset("30"),
          },
        ]
      : []),
    ...(from ? [{ key: "from", label: `From: ${from}`, onRemove: () => setFrom("") }] : []),
    ...(to ? [{ key: "to", label: `To: ${to}`, onRemove: () => setTo("") }] : []),
    ...(phone ? [{ key: "phone", label: `Phone: ${phone}`, onRemove: () => setPhone("") }] : []),
    ...(minAmt ? [{ key: "min", label: `Min: ${minAmt}`, onRemove: () => setMinAmt("") }] : []),
    ...(maxAmt ? [{ key: "max", label: `Max: ${maxAmt}`, onRemove: () => setMaxAmt("") }] : []),
  ];
  function currentFilters(): SalesFilters {
    return {
      search,
      type: typeFilter,
      status: statusFilter,
      method: methodFilter,
      partner: partnerFilter,
      preset,
      from,
      to,
      phone,
      min: minAmt,
      max: maxAmt,
    };
  }
  function applyFilters(f: SalesFilters) {
    setSearch(f.search ?? "");
    setTypeFilter(f.type ?? "any");
    setStatusFilter(f.status ?? "any");
    setMethodFilter(f.method ?? "any");
    setPartnerFilter(f.partner ?? "any");
    setPreset(isDatePreset(f.preset) ? f.preset : "30");
    setFrom(f.from ?? "");
    setTo(f.to ?? "");
    setPhone(f.phone ?? "");
    setMinAmt(f.min ?? "");
    setMaxAmt(f.max ?? "");
  }
  function saveCurrentFilter() {
    const name = savedName.trim();
    if (!name) return;
    saveFilter("sales", name, currentFilters());
    setSavedName("");
    setSavedTick((n) => n + 1);
  }
  function exportRows() {
    return shown.map((s) => ({
      Invoice: s.invoice_no,
      Date: new Date(s.created_at).toLocaleString(),
      Branch: bname(s.branch_id),
      Customer: s.customers?.name ?? "Walk-in",
      Phone: s.customers?.phone ?? "",
      Items: s.sale_items
        .map(
          (i) =>
            `${lineProductLabel(i)} x${lineQty(i)}${i.inventory_items?.imei ? ` ${i.inventory_items.imei}` : ""}`,
        )
        .join("; "),
      Qty: s.sale_items.reduce((a, i) => a + lineQty(i), 0),
      Type: s.sale_type,
      Method: methodLabel(s.payment_method),
      Total: Number(s.total),
      Paid: Number(s.paid),
      Discount: Number(s.discount),
      Status: s.status,
    }));
  }
  function exportCsv() {
    downloadCsv(exportRows(), `sales-${preset}${from ? `-${from}` : ""}-to-${to || "all"}.csv`);
  }
  const toggleExpand = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  // The same filter controls render inline on desktop (inside the
  // collapsible panel) and inside the mobile FilterDrawer — one source
  // of truth, no duplicated filter logic.
  const renderFilterControls = () => (
    <div className="mb-3 flex flex-wrap items-end gap-2 rounded-md border bg-card/50 p-3">
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Search</Label>
        <Input
          className="w-64 bg-card"
          placeholder="Search invoice, customer, phone, model or IMEI"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          ref={searchInputRef}
        />
      </div>
      <ScanButton
        label={t("Scan IMEI")}
        onScan={(code) => {
          setSearch(code);
          setPreset("all");
          setTypeFilter("any");
          setStatusFilter("any");
        }}
      />
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Sale type</Label>
        <Select value={typeFilter} onValueChange={setTypeFilter}>
          <SelectTrigger className="w-40 bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any">All sale types</SelectItem>
            <SelectItem value="cash">Cash</SelectItem>
            <SelectItem value="installment">Installment</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Status</Label>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-40 bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any">All statuses</SelectItem>
            <SelectItem value="completed">Completed</SelectItem>
            <SelectItem value="returned">Returned</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Payment method</Label>
        <Select value={methodFilter} onValueChange={setMethodFilter}>
          <SelectTrigger className="w-40 bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any">All methods</SelectItem>
            {PAYMENT_METHODS.map((m) => (
              <SelectItem key={m} value={m} className="capitalize">
                {methodLabel(m)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Partner</Label>
        <Select value={partnerFilter} onValueChange={setPartnerFilter}>
          <SelectTrigger className="w-44 bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any">All partners</SelectItem>
            <SelectItem value="direct">Direct (no partner)</SelectItem>
            {partners.map((p) => (
              <SelectItem key={p.id} value={p.id}>
                {p.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Date range</Label>
        <Select
          value={preset}
          onValueChange={(v) => {
            if (isDatePreset(v)) setPreset(v);
          }}
        >
          <SelectTrigger className="w-44 bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="today">Today</SelectItem>
            <SelectItem value="yesterday">Yesterday</SelectItem>
            <SelectItem value="week">This week</SelectItem>
            <SelectItem value="month">This month</SelectItem>
            <SelectItem value="30">Last 30 days</SelectItem>
            <SelectItem value="custom">Custom range</SelectItem>
            <SelectItem value="all">All time</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {preset === "custom" && (
        <>
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground">From</Label>
            <Input
              type="date"
              className="w-40 bg-card"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground">To</Label>
            <Input
              type="date"
              className="w-40 bg-card"
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </div>
        </>
      )}
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Customer phone</Label>
        <Input
          className="w-40 bg-card"
          placeholder="01XXXXXXXXX"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Min total ৳</Label>
        <Input
          type="number"
          min="0"
          className="w-32 bg-card"
          value={minAmt}
          onChange={(e) => setMinAmt(e.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Max total ৳</Label>
        <Input
          type="number"
          min="0"
          className="w-32 bg-card"
          value={maxAmt}
          onChange={(e) => setMaxAmt(e.target.value)}
        />
      </div>
      <div className="w-full space-y-1 border-t pt-3">
        <Label className="text-xs text-muted-foreground">Saved filters</Label>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            className="w-48 bg-card"
            placeholder="Name this filter set"
            value={savedName}
            onChange={(e) => setSavedName(e.target.value)}
          />
          <Button
            variant="outline"
            size="sm"
            onClick={saveCurrentFilter}
            disabled={!savedName.trim()}
          >
            Save
          </Button>
          {savedFilters.map((sf) => (
            <span
              key={sf.id}
              className="inline-flex items-center gap-1 rounded-full border px-2 py-1 text-xs"
            >
              <button
                type="button"
                className="hover:underline"
                onClick={() => applyFilters(sf.filters)}
              >
                {sf.name}
              </button>
              <button
                type="button"
                aria-label={`Delete saved filter ${sf.name}`}
                className="text-muted-foreground hover:text-destructive"
                onClick={() => {
                  deleteSavedFilter("sales", sf.id);
                  setSavedTick((n) => n + 1);
                }}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      </div>
    </div>
  );

  return (
    <div>
      <PageHeader title={t("Sales")}>
        <BranchPicker value={branch} onChange={setBranch} allowAll />
        <Button
          variant="outline"
          size="sm"
          title={t("Refresh from server")}
          onClick={() => void invalidateQueryRoots(qc, ["sales", "sales-partner-map", "partners"])}
        >
          <RefreshCw className="mr-1 h-4 w-4" />
          {t("Refresh")}
        </Button>
      </PageHeader>
      <Collapsible open={filtersOpen} onOpenChange={setFiltersOpen}>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <CollapsibleTrigger asChild>
            <Button variant="outline" size="sm" className="hidden md:inline-flex">
              <Filter className="mr-1 h-4 w-4" />
              {t("Filters")}
              {filtersActive > 0 && (
                <Badge variant="secondary" className="ml-1">
                  {filtersActive}
                </Badge>
              )}
              <ChevronDown
                className={`ml-1 h-4 w-4 transition-transform ${filtersOpen ? "rotate-180" : ""}`}
              />
            </Button>
          </CollapsibleTrigger>
          <FilterDrawer
            open={drawerOpen}
            onOpenChange={setDrawerOpen}
            title={t("Filters")}
            activeFilterCount={filtersActive}
            onClearAll={clearAll}
          >
            {renderFilterControls()}
          </FilterDrawer>
          <span className="text-sm text-muted-foreground">
            {shown.length} of {data.length} {t("sales")}
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setExpanded(new Set(shown.map((s) => s.id)))}
              disabled={!shown.length}
            >
              Expand all
            </Button>
            <Button variant="outline" size="sm" onClick={() => setExpanded(new Set())}>
              Collapse all
            </Button>
            <Button variant="outline" size="sm" onClick={exportCsv} disabled={!shown.length}>
              <Download className="mr-1 h-4 w-4" /> CSV
            </Button>
            <RecordExportButtons title="Sales list" rows={exportRows()} />
            {filtersActive > 0 && (
              <Button variant="ghost" size="sm" onClick={clearAll}>
                <X className="mr-1 h-4 w-4" /> Clear all
              </Button>
            )}
          </div>
        </div>
        <CollapsibleContent>{renderFilterControls()}</CollapsibleContent>
      </Collapsible>
      {chips.length > 0 && (
        <div className="mb-3">
          <FilterChips chips={chips} />
        </div>
      )}
      {error && (
        <p
          role="alert"
          className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive"
        >
          Could not load sales: {error.message}
        </p>
      )}
      <Card>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-8" />
              <TableHead>Invoice</TableHead>
              <TableHead>{t("Date")}</TableHead>
              <TableHead>{t("Branch")}</TableHead>
              <TableHead>{t("Customer")}</TableHead>
              <TableHead>Items</TableHead>
              <TableHead>Type</TableHead>
              <TableHead className="text-right">{t("Total")}</TableHead>
              <TableHead className="text-right">{t("Paid")}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((s) => (
              <Fragment key={s.id}>
                <TableRow>
                  <TableCell>
                    <button
                      type="button"
                      aria-label={expanded.has(s.id) ? "Collapse sale" : "Expand sale"}
                      onClick={() => toggleExpand(s.id)}
                      className="rounded p-1 text-muted-foreground hover:bg-muted"
                    >
                      <ChevronRight
                        className={`h-4 w-4 transition-transform ${expanded.has(s.id) ? "rotate-90" : ""}`}
                      />
                    </button>
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    <Highlight text={s.invoice_no} query={debouncedSearch} />
                  </TableCell>
                  <TableCell>{new Date(s.created_at).toLocaleString()}</TableCell>
                  <TableCell>{bname(s.branch_id)}</TableCell>
                  <TableCell>
                    {s.customers && s.customer_id ? (
                      <>
                        <Link
                          to="/customers/$customerId"
                          params={{ customerId: s.customer_id }}
                          className="text-primary hover:underline"
                        >
                          <Highlight text={s.customers.name} query={debouncedSearch} />
                        </Link>{" "}
                        <span className="tabular">{s.customers.phone}</span>
                      </>
                    ) : s.customers ? (
                      <>
                        <Highlight text={s.customers.name} query={debouncedSearch} />{" "}
                        <span className="tabular">{s.customers.phone}</span>
                      </>
                    ) : (
                      "Walk-in"
                    )}
                  </TableCell>
                  <TableCell className="text-xs">
                    {s.sale_items.map((i, k) => (
                      <div key={k}>
                        {productLabel(
                          i.inventory_items?.products ??
                            (
                              i as unknown as {
                                products?: { brand: string; model: string; variant: string | null };
                              }
                            ).products,
                        )}{" "}
                        {!i.inventory_items?.imei && `${(i as { qty?: number }).qty ?? 1} pcs `}
                        {i.inventory_items?.imei ? (
                          <Link
                            to="/imei/$imei"
                            params={{ imei: i.inventory_items!.imei }}
                            className="font-mono text-primary hover:underline"
                          >
                            <Highlight text={i.inventory_items.imei} query={debouncedSearch} />
                          </Link>
                        ) : (
                          <span className="font-mono text-muted-foreground">—</span>
                        )}
                        {i.inventory_items?.imei2 && (
                          <div className="font-mono text-muted-foreground">
                            IMEI 2:{" "}
                            <Link
                              to="/imei/$imei"
                              params={{ imei: i.inventory_items!.imei2! }}
                              className="font-mono text-primary hover:underline"
                            >
                              {i.inventory_items.imei2}
                            </Link>
                          </div>
                        )}
                        {canViewService && s.status !== "returned" && i.inventory_items?.imei && (
                          <Link
                            to="/service"
                            search={{ imei: i.inventory_items.imei }}
                            className="ml-2 text-primary hover:underline"
                          >
                            {t("Service history")}
                          </Link>
                        )}
                      </div>
                    ))}
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline" className="capitalize">
                      {s.sale_type}
                    </Badge>
                    {s.status === "returned" && (
                      <Badge variant="destructive" className="ml-1">
                        Returned
                      </Badge>
                    )}
                    {Number(s.discount) > 0 && (
                      <div className="text-xs text-muted-foreground">
                        {s.sale_type === "installment" ? "Down-payment discount " : ""}−
                        {taka(s.discount)} {s.discount_reason}
                      </div>
                    )}
                    {showDueBadges &&
                      dueBadges?.get(s.id) &&
                      dueBadges.get(s.id)!.due_amount > 0 && (
                        <div className="mt-1">
                          <Badge
                            variant={dueBadges.get(s.id)!.overdue ? "destructive" : "secondary"}
                          >
                            {t("Due")} {taka(dueBadges.get(s.id)!.due_amount)}
                            {dueBadges.get(s.id)!.overdue ? ` · ${t("Overdue")}` : ""}
                          </Badge>
                        </div>
                      )}
                    {policyBadges?.get(s.id) && (
                      <div className="mt-1 text-xs text-muted-foreground">
                        {t("Policy")} {taka(policyBadges.get(s.id)!.total)}
                        {policyBadges.get(s.id)!.cashbackGiven ? ` · ${t("Cashback given")}` : ""}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular">
                    {s.sale_type === "installment" ? (
                      <>
                        {taka(s.subtotal)}
                        <div className="text-xs text-muted-foreground">
                          to receive {taka(s.total)}
                        </div>
                      </>
                    ) : (
                      taka(s.total)
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular">{taka(s.paid)}</TableCell>
                  <TableCell>
                    <SaleDetailButton saleId={s.id} />
                    <Link
                      to="/receipt/$saleId"
                      params={{ saleId: s.id }}
                      className="inline-flex items-center gap-1 text-sm text-primary"
                    >
                      <Printer className="h-4 w-4" /> Print
                    </Link>
                    {canReturn(s) && s.status !== "returned" && (
                      <button
                        className="ml-3 text-sm text-destructive"
                        onClick={() => void openReturnDialog(s)}
                      >
                        {t("Return all")}
                      </button>
                    )}
                    {isSuperAdmin && s.status === "returned" && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="ml-3 text-destructive"
                        disabled={busyKeys.has(`undo-return:${s.id}`)}
                        onClick={() => void undoReturn(s)}
                      >
                        {t("Undo return")}
                      </Button>
                    )}
                    {canDelete(s) && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="ml-3 text-destructive"
                        disabled={busyKeys.has(`delete-sale:${s.id}`)}
                        onClick={() => void deleteSale(s)}
                      >
                        Delete
                      </Button>
                    )}
                    {isSuperAdmin &&
                      s.sale_type === "installment" &&
                      partnerOfSale.has(s.id) &&
                      s.status !== "returned" && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="ml-3"
                          onClick={() => setEditingPartnerSale(s)}
                        >
                          {t("Edit")}
                        </Button>
                      )}
                    {isSuperAdmin && isEditableCashSale(s) && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="ml-3"
                        onClick={() => setEditingCashSale(s)}
                      >
                        {t("Edit")}
                      </Button>
                    )}
                    {isSuperAdmin &&
                      s.sale_type === "customer_credit" &&
                      s.status !== "returned" && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="ml-3"
                          onClick={() => {
                            setEditingCreditSale({
                              id: s.id,
                              invoice_no: s.invoice_no,
                              subtotal: Number(s.subtotal),
                              discount: Number(s.discount),
                              paid: Number(s.paid),
                              due_date: (s as { due_date?: string | null }).due_date ?? null,
                            });
                            setCreditDiscount(String(Number(s.discount)));
                            setCreditDueDate((s as { due_date?: string | null }).due_date ?? "");
                            setCreditReason("");
                          }}
                        >
                          {t("Edit")}
                        </Button>
                      )}
                  </TableCell>
                </TableRow>
                {expanded.has(s.id) && (
                  <TableRow key={`${s.id}-detail`} className="bg-muted/40">
                    <TableCell />
                    <TableCell colSpan={9} className="py-3">
                      <div className="grid gap-4 text-sm sm:grid-cols-2">
                        <div>
                          <div className="mb-1 text-xs font-semibold text-muted-foreground">
                            Items
                          </div>
                          <ul className="space-y-1">
                            {s.sale_items.map((i, k) => (
                              <li key={k} className="flex flex-wrap items-center gap-x-2 text-xs">
                                <span>
                                  {lineProductLabel(i)}
                                  {!i.inventory_items?.imei && ` · ${lineQty(i)} pcs`}
                                </span>
                                {i.inventory_items?.imei && (
                                  <Link
                                    to="/imei/$imei"
                                    params={{ imei: i.inventory_items!.imei }}
                                    className="font-mono text-primary hover:underline"
                                  >
                                    <Highlight
                                      text={i.inventory_items.imei}
                                      query={debouncedSearch}
                                    />
                                  </Link>
                                )}
                                {i.inventory_items?.imei2 && (
                                  <Link
                                    to="/imei/$imei"
                                    params={{ imei: i.inventory_items!.imei2! }}
                                    className="font-mono text-primary hover:underline"
                                  >
                                    IMEI 2: {i.inventory_items.imei2}
                                  </Link>
                                )}
                                <span className="tabular text-muted-foreground">
                                  {taka(i.price)}
                                </span>
                                {isSuperAdmin && isEditableCashSale(s) && i.item_id && (
                                  <button
                                    className="text-primary hover:underline"
                                    onClick={() =>
                                      setSwappingLine({
                                        sale: s,
                                        line: {
                                          item_id: i.item_id!,
                                          imei: i.inventory_items?.imei ?? null,
                                          price: Number(i.price),
                                          label: productLabel(i.inventory_items?.products),
                                        },
                                      })
                                    }
                                  >
                                    {t("Swap")}
                                  </button>
                                )}
                              </li>
                            ))}
                          </ul>
                        </div>
                        <div>
                          <div className="mb-1 text-xs font-semibold text-muted-foreground">
                            Payment
                          </div>
                          <dl className="space-y-1 text-xs">
                            <div className="flex justify-between gap-4">
                              <dt className="text-muted-foreground">Method</dt>
                              <dd>{methodLabel(s.payment_method)}</dd>
                            </div>
                            <div className="flex justify-between gap-4">
                              <dt className="text-muted-foreground">
                                {s.sale_type === "installment" ? "Product price" : "Subtotal"}
                              </dt>
                              <dd className="tabular">{taka(s.subtotal)}</dd>
                            </div>
                            {s.sale_type === "installment" && (
                              <div className="flex justify-between gap-4">
                                <dt className="text-muted-foreground">
                                  Down payment (before discount)
                                </dt>
                                <dd className="tabular">
                                  {taka(
                                    downPaymentGross(
                                      Number(s.paid),
                                      Number(s.down_payment_discount),
                                      dueBadges?.get(s.id)?.due_amount ?? 0,
                                    ),
                                  )}
                                </dd>
                              </div>
                            )}
                            {salePaymentDiscountRows({
                              discount: Number(s.discount),
                              downPaymentDiscount: Number(s.down_payment_discount),
                              discountReason: s.discount_reason,
                            }).map((row) => (
                              <div key={row.label} className="flex justify-between gap-4">
                                <dt className="text-muted-foreground">{row.label}</dt>
                                <dd className="tabular">
                                  {taka(row.value)}
                                  {row.reason ? ` (${row.reason})` : ""}
                                </dd>
                              </div>
                            ))}
                            <div className="flex justify-between gap-4">
                              <dt className="text-muted-foreground">
                                {s.sale_type === "installment" ? "Total to receive" : "Total"}
                              </dt>
                              <dd className="tabular font-medium">{taka(s.total)}</dd>
                            </div>
                            <div className="flex justify-between gap-4">
                              <dt className="text-muted-foreground">Paid</dt>
                              <dd className="tabular font-medium">{taka(s.paid)}</dd>
                            </div>
                            {partnerOfSale.has(s.id) && (
                              <div className="flex justify-between gap-4">
                                <dt className="text-muted-foreground">Finance partner</dt>
                                <dd>
                                  {partners.find((p) => p.id === partnerOfSale.get(s.id))?.name ??
                                    ""}
                                </dd>
                              </div>
                            )}
                          </dl>
                        </div>
                      </div>
                    </TableCell>
                  </TableRow>
                )}
              </Fragment>
            ))}
            {shown.length === 0 && (
              <TableRow>
                <TableCell colSpan={10} className="py-8 text-center text-muted-foreground">
                  {error
                    ? "Could not load sales."
                    : data.length
                      ? "No sales match these filters."
                      : "No sales yet."}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
      <Dialog
        open={!!returnSale}
        onOpenChange={(open) => {
          if (!open) closeReturnDialog();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t("Return sale")} {returnSale?.invoice_no}
            </DialogTitle>
            <DialogDescription>
              {t("Return the entire invoice")} {returnSale?.invoice_no} ({t("all items")})?{" "}
              {t("Stock goes back and a refund is recorded.")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1">
              <Label>{t("Reason")}</Label>
              <Textarea value={returnReason} onChange={(e) => setReturnReason(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label>{t("Refund method")}</Label>
              <Select value={refundMethod} onValueChange={setRefundMethod}>
                <SelectTrigger className="bg-card">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PAYMENT_METHODS.map((m) => (
                    <SelectItem key={m} value={m} className="capitalize">
                      {methodLabel(m)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {returnCasesLoading && (
              <p className="text-sm text-muted-foreground">{t("Loading partner case…")}</p>
            )}
            {!returnCasesLoading && returnCases && returnCases.settled.length > 0 && (
              <div className="space-y-3 rounded-md border border-amber-500/40 bg-amber-500/5 p-3">
                <div className="font-medium">{t("Partner refund")}</div>
                <p className="text-sm text-muted-foreground">
                  {t(
                    "This sale was settled by a finance partner. The partner's money is only recorded as paid back when you confirm it was actually sent.",
                  )}
                </p>
                <div className="flex justify-between gap-4 text-sm">
                  <span className="text-muted-foreground">{t("Partner refund owed")}</span>
                  <span className="tabular font-medium">{taka(returnCases.owed)}</span>
                </div>
                {returnCases.settled.map((c) => (
                  <div
                    key={c.id}
                    className="flex justify-between gap-4 text-xs text-muted-foreground"
                  >
                    <span>
                      {partners.find((p) => p.id === c.partner_id)?.name ?? c.partner_id}
                      {c.ref_no ? ` · ${c.ref_no}` : ""}
                    </span>
                    <span className="tabular">{taka(c.amount)}</span>
                  </div>
                ))}
                {returnCases.owed > 0 ? (
                  <>
                    <div className="flex items-start gap-2">
                      <Checkbox
                        id="partner-refund-confirmed"
                        checked={partnerConfirmed}
                        onCheckedChange={(v) => setPartnerConfirmed(v === true)}
                      />
                      <Label
                        htmlFor="partner-refund-confirmed"
                        className="text-sm font-normal leading-snug"
                      >
                        {t("I confirm the partner money was actually sent back")}
                      </Label>
                    </div>
                    <div className="space-y-1">
                      <Label>{t("Partner refund method")}</Label>
                      <Select
                        value={partnerMethod || "__settlement__"}
                        onValueChange={(v) => setPartnerMethod(v === "__settlement__" ? "" : v)}
                      >
                        <SelectTrigger className="bg-card">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__settlement__">
                            {t("Use settlement method")}
                            {returnCases.settlementMethod
                              ? ` (${methodLabel(returnCases.settlementMethod)})`
                              : ""}
                          </SelectItem>
                          {PAYMENT_METHODS.map((m) => (
                            <SelectItem key={m} value={m} className="capitalize">
                              {methodLabel(m)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    {t("No settlement money was received, so no partner refund is owed.")}
                  </p>
                )}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="outline" disabled={returning} onClick={closeReturnDialog}>
                {t("Cancel")}
              </Button>
              <Button
                variant="destructive"
                disabled={!returnReason.trim() || returnCasesLoading || returning}
                onClick={() => void submitReturn()}
              >
                {returning ? t("Saving") : t("Return sale")}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!forceDeleteSale}
        onOpenChange={(open) => {
          if (!open) setForceDeleteSale(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete paid sale {forceDeleteSale?.invoice_no}?</DialogTitle>
            <DialogDescription>
              This sale already has {taka(forceDeleteSale?.paid ?? 0)} paid. Deleting it permanently
              removes the sale and its cash-book rows for that money.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              The paid amount is recorded in the audit log with the delete, but the money records
              themselves are gone. Only delete a paid sale when the payment was a mistake or test
              entry.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setForceDeleteSale(null)}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                disabled={forceDeleting}
                onClick={() => void submitForceDeleteSale()}
              >
                {forceDeleting ? "Deleting…" : "Delete anyway"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
      <EditPartnerSaleDialog
        sale={editingPartnerSale}
        partners={partners}
        onClose={() => setEditingPartnerSale(null)}
      />
      <EditCashSaleDialog sale={editingCashSale} onClose={() => setEditingCashSale(null)} />
      <SwapCashSaleItemDialog
        sale={swappingLine?.sale ?? null}
        line={swappingLine?.line ?? null}
        onClose={() => setSwappingLine(null)}
      />
      <Dialog
        open={!!editingCreditSale}
        onOpenChange={(open) => {
          if (!open) setEditingCreditSale(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t("Edit due sale")} {editingCreditSale?.invoice_no}
            </DialogTitle>
            <DialogDescription>
              {t(
                "Super Admin edit — discount and due date only. Collected money never changes; a reason is recorded in the audit log.",
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>{t("Discount (৳)")}</Label>
              <Input
                type="number"
                min={0}
                value={creditDiscount}
                onChange={(e) => setCreditDiscount(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label>{t("Due date")}</Label>
              <Input
                type="date"
                value={creditDueDate}
                onChange={(e) => setCreditDueDate(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label>{t("Reason for edit")}</Label>
              <Textarea value={creditReason} onChange={(e) => setCreditReason(e.target.value)} />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setEditingCreditSale(null)}>
                {t("Cancel")}
              </Button>
              <Button
                disabled={creditSaving || !creditReason.trim()}
                onClick={async () => {
                  if (!editingCreditSale) return;
                  const discount = Number(creditDiscount || 0);
                  const problem = validateCreditSaleEdit({
                    subtotal: editingCreditSale.subtotal,
                    discount,
                    paid: editingCreditSale.paid,
                  });
                  if (problem) {
                    toast.error(problem);
                    return;
                  }
                  setCreditSaving(true);
                  try {
                    await updateCustomerCreditSale({
                      saleId: editingCreditSale.id,
                      discount,
                      dueDate: creditDueDate || null,
                      reason: creditReason,
                    });
                    toast.success(t("Due sale updated"));
                    setEditingCreditSale(null);
                    void invalidateMoneyQueries(qc);
                    qc.invalidateQueries({ queryKey: ["sales"] });
                    qc.invalidateQueries({ queryKey: ["sale-due-badges"] });
                    qc.invalidateQueries({ queryKey: ["customer-due-centre"] });
                  } catch (e) {
                    toast.error(e instanceof Error ? e.message : String(e));
                  } finally {
                    setCreditSaving(false);
                  }
                }}
              >
                {creditSaving ? t("Saving…") : t("Save")}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
