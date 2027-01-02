import { logoSrc } from "@/lib/brand";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ChevronRight, Download, Printer } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
import { productLabel, taka, useBranches, useMe, useProducts, useSettings } from "@/lib/erp";
import { canSeeCost, fetchItemCosts } from "@/lib/cost";
import { downloadCsv } from "@/lib/csv";
import { RecordExportButtons } from "@/components/ListTools";
import { useT } from "@/lib/i18n";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { ScanButton } from "@/components/BarcodeScanner";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { fetchAllPages } from "@/lib/paginated-query";
import { dhakaDate, dhakaDayEndIso, dhakaDayStartIso } from "@/lib/date";
import { sumKistiCollected } from "@/lib/full-crud-phase5";
import { methodLabel, isMfs } from "@/lib/payment-methods";
import { EXPENSE_HEADS } from "@/lib/expense-heads";
import { matchesImei } from "@/lib/imei";
import { netSalesBreakdown } from "@/lib/sales-breakdown";
import { isValidCalendarDate, reportRangeError } from "@/lib/nightly-reports";
import { allocateDiscount } from "@/lib/owner-reports";
import {
  allocateInvoiceDiscount,
  isZeroCostLine,
  lineBrand,
  lineCost,
  lineProductLabel,
  lineQty,
  livePartnerSaleIds,
  saleKindFor,
  type SaleKind as ReportSaleKind,
} from "@/lib/report-math";
import { Stock360Section } from "@/components/Stock360Section";

export const Route = createFileRoute("/_authenticated/reports")({
  head: () => ({
    meta: [
      { title: "Reports — Dealer ERP" },
      { name: "description", content: "Sales, inventory, transfer and kisti reports." },
    ],
  }),
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    brand?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
  } => {
    // C-M3: invalid / future deep-link dates are dropped, never run.
    const today = dhakaDate();
    const valid = (v: unknown) =>
      typeof v === "string" && isValidCalendarDate(v) && v <= today ? v : undefined;
    return {
      brand: typeof search["brand"] === "string" ? search["brand"] : undefined,
      from: valid(search["from"]),
      to: valid(search["to"]),
    };
  },
  component: Reports,
});

type Row = Record<string, string | number>;
// Dhaka calendar-day bounds as ISO instants, independent of the device's
// timezone (M-8): new Date("YYYY-MM-DDT00:00:00") parses as *local* time,
// so a non-Dhaka device shifted every range by its UTC offset.
const fromTs = (d: string) => dhakaDayStartIso(d);
const toTs = (d: string) => dhakaDayEndIso(d);
const dt = (s: string | null) => (s ? new Date(s).toLocaleString() : "");

// L-12: the same rule as the accounts page (periodError there) — a
// reversed range runs the queries and shows "No data", so the banner
// says so first instead of letting every tab look empty.
export function isReversedPeriod(from: string, to: string): boolean {
  return !!from && !!to && from > to;
}

// L-11: the stock_imei_ledger (LIMIT 5000) and customer_dues (LIMIT 500)
// RPCs used to cut silently. The server now returns a `truncated`
// boolean on every row (true when the query hit its LIMIT); on an older
// DB without that column the only signal is a full page, so hitting the
// limit warns too. The RPCs return all columns, so no select change is
// needed to receive the flag.
export const STOCK_LEDGER_LIMIT = 5000;
export const CUSTOMER_DUES_LIMIT = 500;
export function rowsTruncated(rows: readonly unknown[], limit: number): boolean {
  // The `truncated` column only exists on a DB with the L-11 server
  // migration applied (and in the generated types once they are
  // regenerated), so rows are inspected at runtime, not typed.
  if (
    rows.some(
      (r) =>
        typeof r === "object" && r !== null && (r as { truncated?: unknown }).truncated === true,
    )
  )
    return true;
  // Fallback for a DB without the `truncated` column (pre-L-11 server):
  // a page filled exactly to the LIMIT is the only sign the cut happened.
  return rows.length >= limit;
}

// L-14a: a partner-financed sale is stored as sale_type='installment'
// (create_partner_financed_sale calls create_sale with 'installment',
// then deletes the temporary plan and records a finance_case), so
// sale_type alone cannot tell a kisti sale from a partner sale — the
// finance_cases link is the authority.
export type SaleKind = ReportSaleKind;
export function saleKind(
  sale: { id: string; sale_type: string },
  partnerSaleIds: ReadonlySet<string>,
): SaleKind {
  // customer_credit = বাকি (due), retailer_credit = retailer —
  // neither is cash. partnerSaleIds holds only pending/settled
  // cases, so a cancelled case never makes a sale "partner".
  return saleKindFor(sale.sale_type, partnerSaleIds.has(sale.id));
}

// L-14c: a cancelled transfer moved nothing — it must not count in
// "Transfers" or "Units moved". It keeps its own bucket, and its rows
// stay in the table below with their status, so nothing disappears.
export function summarizeTransfers(transfers: readonly { status: string; units: number }[]): {
  transfers: number;
  unitsMoved: number;
  inTransit: number;
  received: number;
  cancelled: number;
} {
  const active = transfers.filter((tr) => tr.status !== "cancelled");
  return {
    transfers: active.length,
    unitsMoved: active.reduce((a, tr) => a + tr.units, 0),
    inTransit: active.filter((tr) => tr.status === "in_transit").length,
    received: active.filter((tr) => tr.status === "received").length,
    cancelled: transfers.length - active.length,
  };
}

// L-13: "Entries" used to mix every status, and the pending amount was
// never shown — only the count. The summary now splits entries by status
// and shows the pending money (the head-wise table stays approved-only,
// which is correct: only approved expenses hit the cash book).
export function summarizeExpenses(
  expenses: readonly { status: string; amount: number | string }[],
): {
  approvedCount: number;
  pendingCount: number;
  rejectedCount: number;
  approvedAmount: number;
  pendingAmount: number;
  rejectedAmount: number;
} {
  const pick = (status: string) => expenses.filter((e) => e.status === status);
  const sum = (list: readonly { amount: number | string }[]) =>
    list.reduce((a, e) => a + Number(e.amount), 0);
  const approved = pick("approved");
  const pending = pick("pending");
  const rejected = pick("rejected");
  return {
    approvedCount: approved.length,
    pendingCount: pending.length,
    rejectedCount: rejected.length,
    approvedAmount: sum(approved),
    pendingAmount: sum(pending),
    rejectedAmount: sum(rejected),
  };
}

function Reports() {
  const urlSearch = Route.useSearch();
  const navigate = useNavigate();
  const { t } = useT();
  const [branch, setBranch] = useState("");
  // The default range is the current Dhaka month to Dhaka today (M-8).
  const todayStr = dhakaDate();
  const [from, setFrom] = useState(urlSearch.from ?? `${todayStr.slice(0, 7)}-01`);
  const [to, setTo] = useState(urlSearch.to ?? todayStr);
  const [brand, setBrand] = useState(urlSearch.brand ?? "any");
  const [tab, setTab] = useState("sales");
  const { data: branches = [] } = useBranches();
  const { data: settings } = useSettings();
  const { data: products = [] } = useProducts();
  const { data: me } = useMe();
  // Cost/profit columns, summaries and CSV fields exist only for the
  // server's can_see_cost roles (0091); branch staff get the same report
  // without them — the values are never fetched for them.
  const seeCost = canSeeCost(me?.roles);
  const brandOptions = useMemo(
    () => [...new Set(products.map((p) => p.brand))].sort((a, b) => a.localeCompare(b)),
    [products],
  );
  const bname = (id: string | null) => branches.find((b) => b.id === id)?.name ?? "";
  const f = { branch, from, to, brand, seeCost };
  // L-12 + C-M3: reversed, invalid and future ranges never run.
  const periodError = reportRangeError(from, to, todayStr);

  // Shared link reopens the same filters: URL -> local state.
  useEffect(() => {
    if (urlSearch.brand !== undefined) setBrand(urlSearch.brand);
    if (urlSearch.from !== undefined) setFrom(urlSearch.from);
    if (urlSearch.to !== undefined) setTo(urlSearch.to);
  }, [urlSearch.brand, urlSearch.from, urlSearch.to]);

  // Local state -> URL, so a copied link reopens the same filters.
  const searchOut = useMemo(
    () => ({
      brand: brand === "any" ? undefined : brand,
      from: from || undefined,
      to: to || undefined,
    }),
    [brand, from, to],
  );
  const searchOutJson = JSON.stringify(searchOut);
  const urlJson = JSON.stringify({
    brand: urlSearch.brand,
    from: urlSearch.from,
    to: urlSearch.to,
  });
  useEffect(() => {
    if (searchOutJson !== urlJson) {
      navigate({ to: "/reports", search: searchOut, replace: true });
    }
  }, [searchOutJson, urlJson, navigate, searchOut]);

  return (
    <div className="reports-print">
      <PageHeader title={t("Reports")}>
        <BranchPicker value={branch} onChange={setBranch} allowAll />
        <div className="flex min-w-36 flex-1 items-center gap-1 sm:flex-none">
          <Label className="text-xs">From</Label>
          <Input
            type="date"
            className="w-full bg-card sm:w-40"
            value={from}
            max={todayStr}
            onChange={(e) => setFrom(e.target.value)}
          />
        </div>
        <div className="flex min-w-36 flex-1 items-center gap-1 sm:flex-none">
          <Label className="text-xs">To</Label>
          <Input
            type="date"
            className="w-full bg-card sm:w-40"
            value={to}
            max={todayStr}
            onChange={(e) => setTo(e.target.value)}
          />
        </div>
        <div className="flex min-w-36 flex-1 items-center gap-1 sm:flex-none">
          <Label className="text-xs">Brand</Label>
          <Select value={brand} onValueChange={setBrand}>
            <SelectTrigger className="w-full bg-card sm:w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="any">All brands</SelectItem>
              {brandOptions.map((b) => (
                <SelectItem key={b} value={b}>
                  {b}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Button
          variant="outline"
          className="print:hidden"
          disabled={!branch || periodError !== null}
          onClick={() => window.print()}
        >
          <Printer className="mr-1 h-4 w-4" /> Print / PDF
        </Button>
      </PageHeader>
      {periodError && (
        <p className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {t(periodError)}
        </p>
      )}
      {brand !== "any" && (
        <p className="mb-3 text-xs text-muted-foreground">
          Brand filter “{brand}” applies to the Sales, Inventory, Stock ledger and Transfers tabs.
          The Kisti and Expenses tabs have no brand and ignore it.
        </p>
      )}
      <div className="mb-4 hidden print:block">
        <div className="flex items-center gap-2">
          <img
            src={logoSrc(settings?.logo_url)}
            alt="Company logo"
            className="h-8 w-28 shrink-0 object-contain"
          />
          <div className="text-xl font-bold">{settings?.company_name}</div>
        </div>
        {settings?.address && (
          <div className="text-xs">
            {settings.address} {settings.phone}
          </div>
        )}
        <h2 className="text-lg font-semibold">
          {
            (
              {
                sales: "Sales",
                inventory: "Inventory",
                stockledger: "Stock ledger",
                transfers: "Transfer",
                kisti: "Kisti",
                expenses: "Expense",
                stock360: "Stock 360",
              } as Record<string, string>
            )[tab]
          }{" "}
          report
        </h2>
        <div className="text-sm">
          Branch: {branch === "all" ? "All branches" : bname(branch)} · {from} to {to} · Printed{" "}
          {new Date().toLocaleString()}
        </div>
      </div>
      {periodError === null && (
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList className="print:hidden">
            <TabsTrigger value="sales">{t("Sales")}</TabsTrigger>
            <TabsTrigger value="inventory">{t("Inventory")}</TabsTrigger>
            <TabsTrigger value="stockledger">{t("Stock ledger")}</TabsTrigger>
            <TabsTrigger value="transfers">{t("Transfers")}</TabsTrigger>
            <TabsTrigger value="kisti">{t("Installments")}</TabsTrigger>
            <TabsTrigger value="expenses">{t("Expenses")}</TabsTrigger>
            <TabsTrigger value="stock360">{t("Stock 360")}</TabsTrigger>
          </TabsList>
          <TabsContent value="sales">
            <SalesReport {...f} bname={bname} />
          </TabsContent>
          <TabsContent value="inventory">
            <InventoryReport {...f} bname={bname} />
          </TabsContent>
          <TabsContent value="stockledger">
            <StockLedgerReport {...f} bname={bname} />
          </TabsContent>
          <TabsContent value="transfers">
            <TransferReport {...f} bname={bname} />
          </TabsContent>
          <TabsContent value="kisti">
            <KistiReport {...f} bname={bname} />
          </TabsContent>
          <TabsContent value="stock360">
            <Stock360Section
              branch={branch || "all"}
              branches={branches}
              me={me ? { id: me.id, roles: me.roles, branch_id: me.branch_id } : null}
            />
          </TabsContent>
          <TabsContent value="expenses">
            <ExpenseReport {...f} bname={bname} />
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}

type P = {
  branch: string;
  from: string;
  to: string;
  brand: string;
  /** can_see_cost (0091): cost/profit shown only when true. */
  seeCost: boolean;
  bname: (id: string | null) => string;
};

/** A report sub-section that can be folded away (plan §5). */
function ReportSection({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <section className="mt-6 first:mt-0">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="mb-2 flex items-center gap-1 font-medium hover:underline print:hidden">
          <ChevronRight className={`h-4 w-4 transition-transform ${open ? "rotate-90" : ""}`} />
          {title}
        </CollapsibleTrigger>
        <h3 className="mb-2 hidden font-medium print:block">{title}</h3>
        <CollapsibleContent>{children}</CollapsibleContent>
      </Collapsible>
    </section>
  );
}

function Summary({ items }: { items: [string, string | number][] }) {
  return (
    <div className="mb-3 grid grid-cols-2 gap-3 md:grid-cols-4">
      {items.map(([k, v]) => (
        <Card key={k} className="p-4">
          <div className="text-xs text-muted-foreground">{k}</div>
          <div className="text-lg font-semibold tabular">{v}</div>
        </Card>
      ))}
    </div>
  );
}

function DataTable({ rows, name, money = [] }: { rows: Row[]; name: string; money?: string[] }) {
  const headers = rows[0] ? Object.keys(rows[0]) : [];
  return (
    <Card>
      <div className="flex items-center justify-between border-b p-3">
        <span className="text-sm text-muted-foreground">{rows.length} rows</span>
        <Button
          size="sm"
          variant="outline"
          className="print:hidden"
          disabled={!rows.length}
          onClick={() => downloadCsv(rows, `${name}.csv`)}
        >
          <Download className="mr-1 h-4 w-4" /> CSV
        </Button>
        <span className="print:hidden">
          <RecordExportButtons title={name} rows={rows} />
        </span>
      </div>
      <div className="max-h-[60vh] overflow-auto print:max-h-none print:overflow-visible">
        <Table>
          <TableHeader>
            <TableRow>
              {headers.map((h) => (
                <TableHead key={h} className={money.includes(h) ? "text-right" : ""}>
                  {h}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r, i) => (
              <TableRow
                key={i}
                className={i >= 500 ? "hidden print:table-row" : "break-inside-avoid"}
              >
                {headers.map((h) => (
                  <TableCell
                    key={h}
                    className={money.includes(h) ? "text-right tabular" : "text-xs"}
                  >
                    {(h === "IMEI" || h === "IMEI 2") && r[h] ? (
                      <Link
                        to="/imei/$imei"
                        params={{ imei: String(r[h]) }}
                        className="font-mono text-primary hover:underline"
                      >
                        {r[h]}
                      </Link>
                    ) : money.includes(h) ? (
                      taka(r[h])
                    ) : (
                      r[h]
                    )}
                  </TableCell>
                ))}
              </TableRow>
            ))}
            {!rows.length && (
              <TableRow>
                <TableCell className="py-8 text-center text-muted-foreground">
                  No data for these filters.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      {rows.length > 500 && (
        <div className="print:hidden p-2 text-center text-xs text-muted-foreground">
          Showing 500 of {rows.length}; CSV has all rows.
        </div>
      )}
    </Card>
  );
}

function SalesReport({ branch, from, to, brand, seeCost, bname }: P) {
  const { t } = useT();
  const [imeiFilter, setImeiFilter] = useState("");
  const { data = [] } = useQuery({
    queryKey: ["rep-sales", branch, from, to, seeCost ? "cost" : "nocost"],
    enabled: !!branch,
    queryFn: async () => {
      // No purchase_price in the embed (0091 revokes the column); item
      // costs are merged from the inventory_item_costs RPC, and only
      // requested for can_see_cost roles.
      // unit_cost is cost data: only requested for can_see_cost
      // roles, exactly like the IMEI cost RPC below.
      const itemCols = seeCost
        ? "sale_items(price,qty,unit_cost,item_id,product_id,products(brand,model,variant,sale_price),inventory_items(id,imei,imei2,products(brand,model,variant,sale_price)))"
        : "sale_items(price,qty,item_id,product_id,products(brand,model,variant,sale_price),inventory_items(id,imei,imei2,products(brand,model,variant,sale_price)))";
      let q = supabase
        .from("sales")
        .select(`*, customers(name,phone), retailers(shop_name,phone), ${itemCols}` as never)
        .gte("created_at", fromTs(from))
        .lte("created_at", toTs(to))
        .order("created_at", { ascending: false });
      if (branch !== "all") q = q.eq("branch_id", branch);
      const sales = (await fetchAllPages(q, 1000, { tiebreaker: "id" })) as unknown as {
        id: string;
        invoice_no: string;
        created_at: string;
        branch_id: string;
        sale_type: string;
        status: string;
        subtotal: number | string;
        discount: number | string;
        total: number | string;
        paid: number | string;
        payment_method: string;
        created_by: string | null;
        customers?: { name?: string | null; phone?: string | null } | null;
        retailers?: { shop_name?: string | null; phone?: string | null } | null;
        sale_items: {
          price: number | string;
          qty?: number | string | null;
          unit_cost?: number | string | null;
          item_id?: string | null;
          product_id?: string | null;
          products?: {
            brand?: string | null;
            model?: string | null;
            variant?: string | null;
            sale_price?: number | string | null;
          } | null;
          inventory_items?: {
            id?: string;
            imei?: string | null;
            imei2?: string | null;
            purchase_price?: number;
            products?: {
              brand?: string | null;
              model?: string | null;
              variant?: string | null;
              sale_price?: number | string | null;
            } | null;
          } | null;
        }[];
      }[];
      const costs = seeCost
        ? await fetchItemCosts(
            sales.flatMap((sale) => sale.sale_items.map((i) => i.inventory_items?.id)),
          )
        : new Map<string, number>();
      return sales.map((sale) => ({
        ...sale,
        sale_items: sale.sale_items.map((i) => ({
          ...i,
          inventory_items: i.inventory_items
            ? {
                ...i.inventory_items,
                purchase_price: i.inventory_items.id ? costs.get(i.inventory_items.id) : undefined,
              }
            : i.inventory_items,
        })),
      }));
    },
  });
  const matchingSales = data.filter(
    (sale) =>
      (!imeiFilter ||
        sale.sale_items.some(
          (item) =>
            matchesImei(item.inventory_items?.imei, imeiFilter) ||
            matchesImei(item.inventory_items?.imei2, imeiFilter),
        )) &&
      // Brand scope is invoice-level here: an invoice counts when it
      // contains at least one item of the brand.
      (brand === "any" || sale.sale_items.some((item) => lineBrand(item) === brand)),
  );
  // sales.created_by has no foreign key, so PostgREST cannot embed the name.
  // The staff list is short, and knowing which salesman sold what is half the
  // point of a showroom day book.
  const { data: staff = [] } = useQuery({
    queryKey: ["rep-staff"],
    queryFn: async () =>
      fetchAllPages(supabase.from("profiles").select("id,full_name"), 1000, { tiebreaker: "id" }),
  });
  // L-14a: the set of sales a finance case points at — the authority for
  // "partner-financed" (see saleKind). The cases table is small, so the
  // whole branch's case links are fetched, not just the period's.
  const { data: partnerCases = [] } = useQuery({
    queryKey: ["rep-partner-cases", branch],
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase.from("finance_cases").select("sale_id,amount,status");
      if (branch !== "all") q = q.eq("branch_id", branch);
      return fetchAllPages(q, 1000, { tiebreaker: "id" });
    },
  });
  const partnerSaleIds = useMemo(() => livePartnerSaleIds(partnerCases), [partnerCases]);
  // Cash-book money actually collected IN the period (all income
  // rows) — distinct from breakdown.paid, which counts partner
  // settlements whenever they landed.
  const { data: periodCollected = 0 } = useQuery({
    queryKey: ["rep-period-collected", branch, from, to],
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase
        .from("transactions")
        .select("amount")
        .eq("kind", "income")
        .gte("created_at", fromTs(from))
        .lte("created_at", toTs(to));
      if (branch !== "all") q = q.eq("branch_id", branch);
      const rows = await fetchAllPages(q, 1000, { tiebreaker: "id" });
      return rows.reduce((a, r) => a + Number(r.amount), 0);
    },
  });
  const activeSales = matchingSales.filter((s) => s.status !== "returned");
  const returnedSales = matchingSales.filter((s) => s.status === "returned");
  const rows: Row[] = activeSales.flatMap((s) => {
    // Item prices stored by create_sale are already net of the
    // discount (they sum to sales.total), so allocating the full
    // invoice discount again deducted it twice from per-item profit
    // (user report 2027-01-02: discount minus from product price AND
    // down payment). Only any amount by which item prices exceed the
    // sale total is still unallocated.
    const itemSum = s.sale_items.reduce((a, i) => a + Number(i.price), 0);
    const shares = allocateDiscount(
      s.sale_items.map((i) => Number(i.price)),
      Math.max(0, itemSum - Number(s.total ?? 0)),
    );
    // Discount column = this line's share of the INVOICE discount
    // (display only; line prices are already net). It used to be
    // current list price − price, which invents a discount whenever
    // the list price changed after the sale.
    const invoiceDiscountShares = allocateInvoiceDiscount(
      s.sale_items.map((i) => Number(i.price)),
      Number(s.discount ?? 0),
    );
    return s.sale_items.map((i, itemIndex) => {
      const qty = lineQty(i);
      const list =
        Number(i.products?.sale_price ?? i.inventory_items?.products?.sale_price ?? 0) * qty;
      const price = Number(i.price);
      const discountShare = shares[itemIndex] ?? 0;
      const cost = lineCost(i);
      return {
        Invoice: s.invoice_no,
        Date: dt(s.created_at),
        Branch: bname(s.branch_id),
        Customer: s.retailers?.shop_name ?? s.customers?.name ?? "Walk-in",
        Phone: s.retailers?.phone ?? s.customers?.phone ?? "",
        Model: lineProductLabel(i),
        IMEI: i.inventory_items?.imei ?? "",
        "IMEI 2": i.inventory_items?.imei2 ?? "",
        // Quantity/button/accessory lines carry their pieces here.
        Qty: qty,
        "List price": list,
        Discount: invoiceDiscountShares[itemIndex] ?? 0,
        "Invoice discount share": discountShare,
        "Sale price": price,
        ...(seeCost
          ? {
              Cost: cost,
              // Net of the allocated excess only — item profits sum
              // to the invoice gross profit, discount counted once.
              Profit: price - discountShare - cost,
            }
          : {}),
        // L-14a: a partner-financed sale is not a kisti sale — the balance
        // is the partner's, not the customer's — so it gets its own type.
        Type: saleKind(s, partnerSaleIds),
        Method: methodLabel(s.payment_method),
        "Sold by": staff.find((u) => u.id === s.created_by)?.full_name ?? "",
      };
    });
  });
  // H-6: the headline total INCLUDES partner receivables (Σ total),
  // but the cash book only ever saw Σ paid — so the summary labels the
  // total as such and splits it into collected vs partner-receivable.
  // Returned sales are already excluded via activeSales.
  const breakdown = netSalesBreakdown(activeSales, partnerCases);
  const total = breakdown.total;
  // sale.total is the authoritative revenue (the server stores the effective
  // price after discount), so profit must be revenue minus cost — deriving it
  // from the per-item price and subtracting the discount again double-counts.
  const cost = rows.reduce((a, r) => a + Number(r["Cost"] ?? 0), 0);
  const profit = total - cost;
  const unitsSold = rows.reduce((a, r) => a + Number(r["Qty"] ?? 0), 0);
  const zeroCostUnits = seeCost
    ? activeSales.reduce(
        (a, s) => a + s.sale_items.reduce((x, i) => x + (isZeroCostLine(i) ? lineQty(i) : 0), 0),
        0,
      )
    : 0;
  return (
    <>
      <div className="mb-3 flex max-w-lg flex-wrap gap-2 print:hidden">
        <Input
          value={imeiFilter}
          onChange={(event) => setImeiFilter(event.target.value)}
          placeholder={t("Filter sales report by IMEI")}
          aria-label={t("Filter sales report by IMEI")}
          className="min-w-52 flex-1 bg-card font-mono"
        />
        <ScanButton label={t("Scan IMEI")} onScan={setImeiFilter} />
      </div>
      {brand !== "any" && (
        <p className="mb-2 text-xs text-muted-foreground">Showing invoices containing {brand}.</p>
      )}
      <Summary
        items={[
          ["Invoices", activeSales.length],
          ["Units sold", unitsSold],
          [t("Net sales (incl. partner receivables)"), taka(total)],
          ...(seeCost ? [["Gross profit", taka(profit)] as [string, string]] : []),
          ...(zeroCostUnits > 0
            ? [
                [t("Warning: zero-cost units sold (profit overstated)"), zeroCostUnits] as [
                  string,
                  number,
                ],
              ]
            : []),
          [t("Collected at sale (down payments)"), taka(breakdown.paidAtSale)],
          ...(breakdown.settled > 0
            ? [
                [t("Partner settled (whenever settled)"), taka(breakdown.settled)] as [
                  string,
                  string,
                ],
              ]
            : []),
          [t("Cash-book collected in period"), taka(periodCollected)],
          [t("Partner receivables"), taka(breakdown.receivable)],
          ...(breakdown.otherDue > 0
            ? [[t("Customer due"), taka(breakdown.otherDue)] as [string, string]]
            : []),
          ["Discounts", taka(activeSales.reduce((a, s) => a + Number(s.discount), 0))],
          ["Cash sales", activeSales.filter((s) => saleKind(s, partnerSaleIds) === "cash").length],
          // L-14a: split, not relabelled — the owner needs both numbers:
          // kisti the customer still owes, and partner receivables.
          [
            "Kisti sales",
            activeSales.filter((s) => saleKind(s, partnerSaleIds) === "kisti").length,
          ],
          [
            "Partner-financed sales",
            activeSales.filter((s) => saleKind(s, partnerSaleIds) === "partner").length,
          ],
          [
            "Customer due sales (বাকি)",
            activeSales.filter((s) => saleKind(s, partnerSaleIds) === "due").length,
          ],
          [
            "Retailer credit sales",
            activeSales.filter((s) => saleKind(s, partnerSaleIds) === "retailer").length,
          ],
          ["Returned invoices", returnedSales.length],
          ["Returned sale value", taka(returnedSales.reduce((a, s) => a + Number(s.total), 0))],
        ]}
      />
      <DataTable
        rows={rows}
        name={`sales_${from}_${to}`}
        money={["List price", "Discount", "Invoice discount share", "Sale price", "Cost", "Profit"]}
      />
    </>
  );
}

function InventoryReport({ branch, from, to, brand, seeCost, bname }: P) {
  const { data = [] } = useQuery({
    queryKey: ["rep-inv", branch, from, to, seeCost ? "cost" : "nocost"],
    enabled: !!branch,
    queryFn: async () => {
      // Explicit columns — `select *` would include purchase_price,
      // whose column SELECT is revoked (0091) and would error. Cost is
      // merged from the inventory_item_costs RPC for can_see_cost roles.
      let q = supabase
        .from("inventory_items")
        .select(
          "id,imei,imei2,branch_id,product_id,status,supplier,created_at,products(brand,model,variant,sale_price)",
        )
        .gte("created_at", fromTs(from))
        .lte("created_at", toTs(to))
        .order("created_at", { ascending: false });
      if (branch !== "all") q = q.eq("branch_id", branch);
      const rows = await fetchAllPages(q, 1000, { tiebreaker: "id" });
      const costs = seeCost
        ? await fetchItemCosts(rows.map((r) => r.id))
        : new Map<string, number>();
      return rows.map((r) => ({ ...r, purchase_price: costs.get(r.id) }));
    },
  });
  // What is on the shelf right now is a different question from "what came in
  // during this range", so it is counted separately and ignores the dates.
  const { data: onHand = [] } = useQuery({
    queryKey: ["rep-stock-on-hand", branch],
    enabled: !!branch,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("stock_on_hand", {
        _branch: branch === "all" ? null : branch,
      });
      if (error) throw error;
      return data ?? [];
    },
  });
  // M-11: "sold in period" comes from the movement ledger, not from
  // receipt-date + current status — a phone received last month and sold
  // this month counts here, and it now agrees with the Stock ledger tab,
  // which uses the same formula (-sum(qty) over movement_type='sale').
  const { data: soldMovements = [] } = useQuery({
    queryKey: ["rep-inv-sold", branch, from, to],
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase
        .from("inventory_movements")
        .select("qty, products(brand)")
        .eq("movement_type", "sale")
        .gte("moved_at", fromTs(from))
        .lte("moved_at", toTs(to));
      if (branch !== "all") q = q.eq("branch_id", branch);
      return fetchAllPages(q, 1000, { tiebreaker: "id" });
    },
  });
  // M-15: damaged and in-transit phones are owned stock too, but no stock
  // value counts them — they are listed separately, right now (no dates).
  const { data: nonSellable = [] } = useQuery({
    queryKey: ["rep-stock-nonsellable", branch, seeCost ? "cost" : "nocost"],
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase
        .from("inventory_items")
        .select("id,status,products(brand)")
        .in("status", ["damaged", "in_transit"]);
      if (branch !== "all") q = q.eq("branch_id", branch);
      const rows = await fetchAllPages(q, 1000, { tiebreaker: "id" });
      const costs = seeCost
        ? await fetchItemCosts(rows.map((r) => r.id))
        : new Map<string, number>();
      return rows.map((r) => ({ ...r, purchase_price: costs.get(r.id) }));
    },
  });
  // Model-wise summary
  const items = data.filter((i) => brand === "any" || i.products?.brand === brand);
  const onHandScoped = onHand.filter((s) => brand === "any" || s.brand === brand);
  const soldInPeriod = soldMovements
    .filter((m) => brand === "any" || m.products?.brand === brand)
    .reduce((a, m) => a - Number(m.qty), 0);
  const nonSellableScoped = nonSellable.filter(
    (i) => brand === "any" || i.products?.brand === brand,
  );
  const damagedNow = nonSellableScoped.filter((i) => i.status === "damaged");
  const inTransitNow = nonSellableScoped.filter((i) => i.status === "in_transit");
  const damagedValueNow = damagedNow.reduce((a, i) => a + Number(i.purchase_price ?? 0), 0);
  const inTransitValueNow = inTransitNow.reduce((a, i) => a + Number(i.purchase_price ?? 0), 0);
  const map = new Map<string, Row>();
  for (const i of items) {
    const key = `${i.branch_id}|${i.product_id}`;
    const r = map.get(key) ?? {
      Branch: bname(i.branch_id),
      Product: productLabel(i.products),
      "In stock": 0,
      "In transit": 0,
      "Sold since receipt": 0,
      Damaged: 0,
      Other: 0,
      ...(seeCost
        ? {
            "Still-in-stock value (cost)": 0,
            "Damaged value (cost)": 0,
            "In-transit value (cost)": 0,
          }
        : {}),
    };
    if (i.status === "in_stock") {
      r["In stock"] = Number(r["In stock"]) + 1;
      if (seeCost)
        r["Still-in-stock value (cost)"] =
          Number(r["Still-in-stock value (cost)"]) + Number(i.purchase_price ?? 0);
    } else if (i.status === "in_transit") {
      r["In transit"] = Number(r["In transit"]) + 1;
      if (seeCost)
        r["In-transit value (cost)"] =
          Number(r["In-transit value (cost)"]) + Number(i.purchase_price ?? 0);
    } else if (i.status === "sold") r["Sold since receipt"] = Number(r["Sold since receipt"]) + 1;
    else if (i.status === "damaged") {
      r["Damaged"] = Number(r["Damaged"]) + 1;
      if (seeCost)
        r["Damaged value (cost)"] =
          Number(r["Damaged value (cost)"]) + Number(i.purchase_price ?? 0);
    } else r["Other"] = Number(r["Other"]) + 1;
    map.set(key, r);
  }
  const summary = [...map.values()];
  const detail: Row[] = items.map((i) => ({
    "Received on": dt(i.created_at),
    Branch: bname(i.branch_id),
    Product: productLabel(i.products),
    IMEI: i.imei,
    IMEI2: i.imei2 ?? "",
    Status: i.status,
    Supplier: i.supplier ?? "",
    ...(seeCost ? { Cost: Number(i.purchase_price ?? 0) } : {}),
    MRP: Number(i.products?.sale_price ?? 0),
  }));
  const inStock = items.filter((i) => i.status === "in_stock");
  const onHandRows: Row[] = onHandScoped.map((s) => ({
    Branch: bname(s.branch_id),
    Product: `${s.brand} ${s.model}${s.variant ? " " + s.variant : ""}`,
    "In stock": Number(s.qty),
    ...(seeCost ? { "Cost value": Number(s.cost_value) } : {}),
    "Retail value": Number(s.retail_value),
  }));
  const onHandCost = onHandRows.reduce((a, r) => a + Number(r["Cost value"] ?? 0), 0);
  const onHandRetail = onHandRows.reduce((a, r) => a + Number(r["Retail value"]), 0);
  return (
    <>
      {/* M-11: this whole section is about items RECEIVED in the range —
          "still in stock" and "sold since receipt" are both counted among
          those received items. The only headline stock value on the page
          is the stock-on-hand one below; the range section carries no
          stock-value headline of its own any more. */}
      <p className="mb-2 text-xs text-muted-foreground">
        Items received in the selected dates — still in stock / sold since receipt.
      </p>
      <Summary
        items={[
          ["Items received", items.length],
          ["Still in stock", inStock.length],
          ["Sold in period", soldInPeriod],
        ]}
      />
      <ReportSection title="Model-wise summary (received in range)">
        <DataTable
          rows={summary}
          name={`stock_summary_${from}_${to}`}
          money={["Still-in-stock value (cost)", "Damaged value (cost)", "In-transit value (cost)"]}
        />
      </ReportSection>
      <ReportSection title="Stock on hand right now">
        <p className="mb-2 text-xs text-muted-foreground">
          Every model currently on the shelf, whatever the date range.
        </p>
        <Summary
          items={[
            ["Models in stock", onHandRows.length],
            ["Units on hand", onHandRows.reduce((a, r) => a + Number(r["In stock"]), 0)],
            ...(seeCost ? [["Stock value (cost)", taka(onHandCost)] as [string, string]] : []),
            ["Stock value (retail)", taka(onHandRetail)],
            // M-15: damaged and in-transit phones are owned stock, valued
            // at cost — count × Σ purchase_price. Branch staff see the
            // counts only, never the cost values.
            ...(seeCost
              ? ([
                  ["Damaged value (cost)", `${damagedNow.length} pcs — ${taka(damagedValueNow)}`],
                  [
                    "In-transit value (cost)",
                    `${inTransitNow.length} pcs — ${taka(inTransitValueNow)}`,
                  ],
                ] as [string, string][])
              : ([
                  ["Damaged", `${damagedNow.length} pcs`],
                  ["In transit", `${inTransitNow.length} pcs`],
                ] as [string, string][])),
          ]}
        />
        <DataTable
          rows={onHandRows}
          name={`stock_on_hand_${from}_${to}`}
          money={["Cost value", "Retail value"]}
        />
      </ReportSection>
      <ReportSection title="IMEI detail">
        <DataTable rows={detail} name={`stock_imei_${from}_${to}`} money={["Cost", "MRP"]} />
      </ReportSection>
    </>
  );
}

function TransferReport({ branch, from, to, brand, bname }: P) {
  const { data = [] } = useQuery({
    queryKey: ["rep-tr", branch, from, to],
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase
        .from("stock_transfers")
        .select("*, transfer_items(inventory_items(imei, products(brand,model,variant)))")
        .gte("created_at", fromTs(from))
        .lte("created_at", toTs(to))
        .order("created_at", { ascending: false });
      if (branch !== "all") q = q.or(`from_branch_id.eq.${branch},to_branch_id.eq.${branch}`);
      return fetchAllPages(q, 1000, { tiebreaker: "id" });
    },
  });
  const matching = data.filter(
    (tr) =>
      brand === "any" ||
      tr.transfer_items.some((i) => i.inventory_items?.products?.brand === brand),
  );
  const rows: Row[] = matching.flatMap((tr) =>
    tr.transfer_items
      .filter((i) => brand === "any" || i.inventory_items?.products?.brand === brand)
      .map((i) => ({
        Transfer: tr.transfer_no,
        Sent: dt(tr.created_at),
        From: bname(tr.from_branch_id),
        To: bname(tr.to_branch_id),
        Product: productLabel(i.inventory_items?.products),
        IMEI: i.inventory_items?.imei ?? "",
        Status: tr.status,
        Received: dt(tr.received_at),
        Note: tr.note ?? "",
      })),
  );
  // L-14c: cancelled transfers moved nothing — they are excluded from
  // "Transfers" and "Units moved" and counted in their own bucket. Their
  // rows stay in the table below with their status, so nothing disappears.
  const transferSummary = summarizeTransfers(
    matching.map((tr) => ({
      status: tr.status,
      units: tr.transfer_items.filter(
        (i) => brand === "any" || i.inventory_items?.products?.brand === brand,
      ).length,
    })),
  );
  return (
    <>
      <Summary
        items={[
          ["Transfers", transferSummary.transfers],
          ["Units moved", transferSummary.unitsMoved],
          ["In transit", transferSummary.inTransit],
          ["Received", transferSummary.received],
          ["Cancelled", transferSummary.cancelled],
        ]}
      />
      {transferSummary.cancelled > 0 && (
        <p className="mb-2 text-xs text-muted-foreground">
          Cancelled transfers are listed below with their status but excluded from the counts above.
        </p>
      )}
      <DataTable rows={rows} name={`transfers_${from}_${to}`} />
    </>
  );
}

function KistiReport({ branch, from, to, bname }: P) {
  const { data = [] } = useQuery({
    queryKey: ["rep-kisti", branch, from, to],
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase
        .from("installments")
        .select("*, installment_plans(months, sales(invoice_no), customers(name,phone))")
        .eq("cancelled", false)
        .gte("due_date", from)
        .lte("due_date", to)
        .order("due_date");
      if (branch !== "all") q = q.eq("branch_id", branch);
      return fetchAllPages(q, 1000, { tiebreaker: "id" });
    },
  });
  // Overdue money is late whether or not it falls inside the chosen dates, so
  // it is listed separately — the date filter would otherwise hide it.
  const { data: overdue = [] } = useQuery({
    queryKey: ["rep-kisti-overdue", branch],
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase
        .from("installments")
        .select("*, installment_plans(months, sales(invoice_no), customers(name,phone))")
        .eq("cancelled", false)
        .lt("due_date", dhakaDate())
        .order("due_date");
      if (branch !== "all") q = q.eq("branch_id", branch);
      return fetchAllPages(q, 1000, { tiebreaker: "id" });
    },
  });
  const { data: dues = [] } = useQuery({
    queryKey: ["rep-dues", branch],
    enabled: !!branch,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("customer_dues", {
        _branch: branch === "all" ? null : branch,
      });
      if (error) throw error;
      return data ?? [];
    },
  });
  // H-8 (0078): the period's collections are the Installment income
  // rows whose created_at falls inside the selected Dhaka days — the
  // per-kisti "Paid" column below is still each kisti's lifetime
  // paid_amount (what that kisti has had paid so far), but the
  // "Collected" summary must be the period flow, not that lifetime
  // sum. A kisti edited or deleted by a Super Admin moves or removes
  // its cash-book row with it (0078), so this figure follows
  // corrections without any extra work.
  const { data: collectedTx = [] } = useQuery({
    queryKey: ["rep-kisti-collected", branch, from, to],
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase
        .from("transactions")
        .select("amount")
        .eq("kind", "income")
        .eq("category", "Installment")
        .gte("created_at", fromTs(from))
        .lte("created_at", toTs(to));
      if (branch !== "all") q = q.eq("branch_id", branch);
      return fetchAllPages(q, 1000, { tiebreaker: "id" });
    },
  });
  const collected = sumKistiCollected(collectedTx);
  const todayStr = dhakaDate();
  const rows: Row[] = data.map((i) => {
    const due = Number(i.amount) - Number(i.paid_amount);
    const status =
      due <= 0
        ? "paid"
        : i.due_date < todayStr
          ? "overdue"
          : Number(i.paid_amount) > 0
            ? "partial"
            : "upcoming";
    return {
      "Due date": i.due_date,
      Branch: bname(i.branch_id),
      Invoice: i.installment_plans?.sales?.invoice_no ?? "",
      Customer: i.installment_plans?.customers?.name ?? "",
      Phone: i.installment_plans?.customers?.phone ?? "",
      Kisti: `${i.seq}/${i.installment_plans?.months ?? ""}`,
      Amount: Number(i.amount),
      Paid: Number(i.paid_amount),
      Due: Math.max(0, due),
      Status: status,
      "Paid at": dt(i.paid_at),
    };
  });
  const sum = (k: string, pred: (r: Row) => boolean = () => true) =>
    rows.filter(pred).reduce((a, r) => a + Number(r[k]), 0);
  const overdueRows: Row[] = overdue
    .filter((i) => Number(i.paid_amount) < Number(i.amount))
    .map((i) => ({
      "Due date": i.due_date,
      Branch: bname(i.branch_id),
      Invoice: i.installment_plans?.sales?.invoice_no ?? "",
      Customer: i.installment_plans?.customers?.name ?? "",
      Phone: i.installment_plans?.customers?.phone ?? "",
      Amount: Number(i.amount),
      Paid: Number(i.paid_amount),
      Due: Math.max(0, Number(i.amount) - Number(i.paid_amount)),
    }));
  const overdueTotal = overdueRows.reduce((a, r) => a + Number(r["Due"]), 0);
  return (
    <>
      <p className="mb-2 text-xs text-muted-foreground">
        Kistis falling due in the selected dates.
      </p>
      <Summary
        items={[
          ["Kistis due", rows.length],
          ["Expected", taka(sum("Amount"))],
          ["Collected", taka(collected)],
          ["Outstanding", taka(sum("Due"))],
          ["Overdue count", rows.filter((r) => r["Status"] === "overdue").length],
          ["Overdue amount", taka(sum("Due", (r) => r["Status"] === "overdue"))],
        ]}
      />
      <DataTable rows={rows} name={`kisti_${from}_${to}`} money={["Amount", "Paid", "Due"]} />

      <ReportSection title="All overdue (any date)">
        <p className="mb-2 text-xs text-muted-foreground">
          {overdueRows.length} kistis are late — {taka(overdueTotal)} is past its due date.
        </p>
        <DataTable
          rows={overdueRows}
          name={`kisti_overdue_${from}_${to}`}
          money={["Amount", "Paid", "Due"]}
        />
      </ReportSection>

      <ReportSection title="Who owes what">
        <p className="mb-2 text-xs text-muted-foreground">
          Every customer with an unpaid kisti, heaviest debt first.
        </p>
        {rowsTruncated(dues, CUSTOMER_DUES_LIMIT) && (
          <p
            role="alert"
            className="mb-3 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm"
          >
            Showing only the first {CUSTOMER_DUES_LIMIT} customers with unpaid kisti — pick a single
            branch to see the rest.
          </p>
        )}
        <Card>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Customer</TableHead>
                <TableHead>Phone</TableHead>
                <TableHead>Branch</TableHead>
                <TableHead className="text-right">Open kistis</TableHead>
                <TableHead className="text-right">Overdue</TableHead>
                {/* M-12 (render only): the customer_dues RPC already returns
                    overdue_amount — show the money, not just the count. */}
                <TableHead className="text-right">Overdue amount</TableHead>
                <TableHead className="text-right">Due</TableHead>
                <TableHead>Oldest due</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {dues.map((d) => (
                <TableRow key={d.customer_id}>
                  <TableCell className="font-medium">
                    <Link
                      to="/customers/$customerId"
                      params={{ customerId: d.customer_id }}
                      className="text-primary hover:underline"
                    >
                      {d.name}
                    </Link>
                  </TableCell>
                  <TableCell className="tabular">{d.phone}</TableCell>
                  <TableCell>{bname(d.branch_id)}</TableCell>
                  <TableCell className="text-right tabular">{d.due_count}</TableCell>
                  <TableCell className="text-right tabular">
                    {d.overdue_count > 0 ? (
                      <span className="text-destructive">{d.overdue_count}</span>
                    ) : (
                      0
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular">
                    {Number(d.overdue_amount ?? 0) > 0 ? (
                      <span className="text-destructive">{taka(d.overdue_amount)}</span>
                    ) : (
                      taka(0)
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular">{taka(d.due_amount)}</TableCell>
                  <TableCell>{d.oldest_due_date}</TableCell>
                </TableRow>
              ))}
              {dues.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8} className="py-8 text-center text-muted-foreground">
                    No outstanding kisti.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </Card>
      </ReportSection>
    </>
  );
}

// The day book of the shelf: what the branch opened with, every document that
// moved a phone in or out, and what the ledger says should be on the shelf at
// the end. The last column is the audit — the ledger's closing figure against
// the phones actually counted as in_stock right now.
function StockLedgerReport({ branch, from, to, brand, bname }: P) {
  const {
    data = [],
    error,
    isFetching,
  } = useQuery({
    queryKey: ["rep-stock-ledger", branch, from, to],
    enabled: !!branch,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("stock_reconciliation", {
        _branch: branch === "all" ? null : branch,
        _from: from || null,
        _to: to || null,
      });
      if (error) throw error;
      return data ?? [];
    },
  });
  const { data: trail = [] } = useQuery({
    queryKey: ["rep-stock-trail", branch, from, to],
    enabled: !!branch,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("stock_imei_ledger", {
        _branch: branch === "all" ? null : branch,
        _from: from || null,
        _to: to || null,
      });
      if (error) throw error;
      return data ?? [];
    },
  });
  const scoped = data.filter((r) => brand === "any" || r.brand === brand);
  const scopedTrail = trail.filter((m) => brand === "any" || m.brand === brand);
  const sum = (k: keyof (typeof data)[number]) => scoped.reduce((a, r) => a + Number(r[k] ?? 0), 0);
  const mismatches = scoped.filter((r) => !r.matches);
  const rows: Row[] = scoped.map((r) => ({
    Branch: bname(r.branch_id),
    Model: `${r.brand} ${r.model}${r.variant ? " " + r.variant : ""}`,
    Opening: Number(r.opening),
    Receive: Number(r.receive),
    "Transfer in": Number(r.transfer_in),
    "Transfer out": Number(r.transfer_out),
    Sales: Number(r.sales),
    "Sales return": Number(r.sales_return),
    "Purchase return": Number(r.purchase_return),
    Damage: Number(r.damage),
    Restored: Number(r.damage_restore),
    Adjustment: Number(r.adjustment),
    Closing: Number(r.closing),
    "On shelf": Number(r.on_shelf),
    Matches: r.matches ? "yes" : "NO",
  }));
  const trailRows: Row[] = scopedTrail.map((m) => ({
    "Moved at": dt(m.moved_at),
    Branch: bname(m.branch_id),
    Model: `${m.brand} ${m.model}${m.variant ? " " + m.variant : ""}`,
    IMEI: m.imei,
    "IMEI 2": m.imei2 ?? "",
    Movement: m.movement_type.replace(/_/g, " "),
    Qty: Number(m.qty),
    Voucher: m.voucher_no ?? "",
    Reason: m.reason ?? "",
    Ref: m.ref_type ?? "",
    "Item now": m.status,
  }));
  if (!branch) return <p className="text-sm text-muted-foreground">Choose a branch.</p>;
  return (
    <>
      {error && (
        <p className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          Could not build the ledger: {error.message}
        </p>
      )}
      <p className="mb-2 text-xs text-muted-foreground">
        Closing = Opening + Receive + Transfer in − Sales − Transfer out + Sales return − Purchase
        return − Damage ± Adjustment. “On shelf” counts the phones sitting in stock at this moment,
        so a row that does not match is a real difference to chase.
      </p>
      <Summary
        items={[
          ["Models", rows.length],
          ["Opening", sum("opening")],
          ["Received", sum("receive")],
          ["Sold", sum("sales")],
          ["Transferred in", sum("transfer_in")],
          ["Transferred out", sum("transfer_out")],
          ["Damaged", sum("damage")],
          ["Adjusted", sum("adjustment")],
          ["Closing", sum("closing")],
          ["On shelf", sum("on_shelf")],
        ]}
      />
      {mismatches.length > 0 && (
        <p
          role="alert"
          className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm"
        >
          {mismatches.length} model{mismatches.length > 1 ? "s" : ""} where the ledger and the shelf
          disagree
          {isFetching ? "" : `: ${mismatches.map((m) => `${m.brand} ${m.model}`).join(", ")}`}.
        </p>
      )}
      <DataTable rows={rows} name={`stock_ledger_${from}_${to}`} />
      <ReportSection title="Every IMEI movement in the period">
        {rowsTruncated(trail, STOCK_LEDGER_LIMIT) && (
          <p
            role="alert"
            className="mb-3 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm"
          >
            Showing only the first {STOCK_LEDGER_LIMIT.toLocaleString()} IMEI movements for this
            range — narrow the dates or pick a single branch to see the rest. The totals above are
            unaffected.
          </p>
        )}
        <DataTable rows={trailRows} name={`stock_imei_ledger_${from}_${to}`} />
      </ReportSection>
    </>
  );
}

function ExpenseReport({ branch, from, to, bname }: P) {
  const { data = [] } = useQuery({
    queryKey: ["rep-expenses", branch, from, to],
    enabled: !!branch,
    queryFn: async () => {
      let q = supabase
        .from("expenses")
        .select("*")
        .gte("expense_date", from)
        .lte("expense_date", to)
        .order("expense_date", { ascending: false });
      if (branch !== "all") q = q.eq("branch_id", branch);
      return fetchAllPages(q, 1000, { tiebreaker: "id" });
    },
  });
  // approved_by has no foreign key, so the signature is looked up by hand.
  const { data: staff = [] } = useQuery({
    queryKey: ["rep-staff"],
    queryFn: async () =>
      fetchAllPages(supabase.from("profiles").select("id,full_name"), 1000, { tiebreaker: "id" }),
  });
  const approved = data.filter((e) => e.status === "approved");
  const rows: Row[] = data.map((e) => ({
    Voucher: e.voucher_no ?? "",
    Date: e.expense_date.slice(0, 10),
    Branch: bname(e.branch_id),
    Head: e.category,
    Bill: e.bill_no ?? "",
    Note: e.note ?? "",
    Method: methodLabel(e.method),
    Amount: Number(e.amount),
    Status: e.status,
    "Approved by": staff.find((u) => u.id === e.approved_by)?.full_name ?? "",
    "Approved on": dt(e.approved_at),
  }));
  // Every head gets a line, even an empty one: a showroom that booked no rent
  // this month should see that, not a missing row.
  const heads: Row[] = EXPENSE_HEADS.map((h) => {
    const inHead = approved.filter((e) => e.category === h);
    return {
      Head: h,
      Entries: inHead.length,
      Cash: inHead.filter((e) => e.method === "cash").reduce((a, e) => a + Number(e.amount), 0),
      MFS: inHead.filter((e) => isMfs(e.method)).reduce((a, e) => a + Number(e.amount), 0),
      "Bank / card": inHead
        .filter((e) => !["cash"].includes(e.method) && !isMfs(e.method))
        .reduce((a, e) => a + Number(e.amount), 0),
      Total: inHead.reduce((a, e) => a + Number(e.amount), 0),
    };
  });
  // L-13: entries are split by status and the pending amount is shown,
  // not just the count.
  const expenseSummary = summarizeExpenses(data);
  const unproved = approved.filter((e) => !e.bill_no && !e.attachment_url);
  return (
    <>
      <Summary
        items={[
          ["Entries (approved)", expenseSummary.approvedCount],
          ["Entries (pending)", expenseSummary.pendingCount],
          ["Entries (rejected)", expenseSummary.rejectedCount],
          ["Approved", taka(expenseSummary.approvedAmount)],
          ["Pending amount", taka(expenseSummary.pendingAmount)],
          ["No bill or receipt", unproved.length],
        ]}
      />
      <ReportSection title="By head">
        <DataTable
          rows={heads}
          name={`expense_heads_${from}_${to}`}
          money={["Cash", "MFS", "Bank / card", "Total"]}
        />
      </ReportSection>
      <ReportSection title="Every expense in the period">
        {unproved.length > 0 && (
          <p className="mb-2 text-xs text-muted-foreground">
            {unproved.length} approved {unproved.length === 1 ? "entry has" : "entries have"} no
            bill number or receipt link. The rule is that every expense carries its bill, its
            voucher or its approval as proof.
          </p>
        )}
        <DataTable rows={rows} name={`expenses_${from}_${to}`} money={["Amount"]} />
      </ReportSection>
    </>
  );
}
