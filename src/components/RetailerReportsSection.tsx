import { useMemo, useState } from "react";
import { ChevronDown, Download, MessageCircle, Printer, Save, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { taka } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import type { Retailer, RetailerSrAssignment } from "@/lib/retailers";
import {
  agingReport,
  dueReminders,
  type RetailerCollection,
  type RetailerCollectionAllocation,
  type RetailerCreditSale,
  type RetailerLedgerEntry,
  type RetailerWriteOff,
  type RetailerWriteOffAllocation,
} from "@/lib/retailer-credit";
import {
  CUSTOM_COLUMN_LABELS,
  CUSTOM_REPORT_COLUMNS,
  DEFAULT_CUSTOM_REPORT,
  EMPTY_REPORT_FILTERS,
  MONEY_COLUMNS,
  PRESET_STORAGE_KEY,
  assignmentReportRows,
  balanceListSheet,
  customReportRows,
  groupReportRows,
  parsePresets,
  reportTotals,
  retailerBalanceRows,
  sanitizeConfig,
  tableSheet,
  whatsappSummaryText,
  type CustomReportColumn,
  type CustomReportConfig,
  type DueStatusFilter,
  type ReportGroupBy,
  type ReportPreset,
  type RetailerReportFilters,
} from "@/lib/retailer-reports";
import { downloadXlsx } from "@/lib/xlsx";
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

// Retailer reports: closing-balance list (one row per retailer), group
// subtotals by SR/brand/area, filters, Excel/print/WhatsApp export and
// a custom report builder with saved presets (this device). All rows
// come from the already RLS-scoped data of RetailerCreditSection, so
// an SR only ever totals their own assignments.

const ALL = "all";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export type RetailerReportsSectionProps = {
  retailers: Retailer[];
  assignments: RetailerSrAssignment[];
  sales: RetailerCreditSale[];
  collections: RetailerCollection[];
  allocations: RetailerCollectionAllocation[];
  writeOffs?: RetailerWriteOff[];
  writeOffAllocations?: RetailerWriteOffAllocation[];
  ledger: RetailerLedgerEntry[];
  srName: (userId: string) => string;
  today: string;
  onSelectAssignment: (assignmentId: string) => void;
  print: (title: string, bodyHtml: string) => void;
};

export function RetailerReportsSection(props: RetailerReportsSectionProps) {
  const { t } = useT();
  const { retailers, assignments, sales, collections, allocations, ledger, srName, today } = props;
  const writeOffs = useMemo(() => props.writeOffs ?? [], [props.writeOffs]);
  const writeOffAllocations = useMemo(
    () => props.writeOffAllocations ?? [],
    [props.writeOffAllocations],
  );
  const [filters, setFilters] = useState<RetailerReportFilters>(EMPTY_REPORT_FILTERS);
  const [groupBy, setGroupBy] = useState<ReportGroupBy>("sr");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [custom, setCustom] = useState<CustomReportConfig>(DEFAULT_CUSTOM_REPORT);
  const [presetName, setPresetName] = useState("");
  const [presets, setPresets] = useState<ReportPreset[]>(() =>
    typeof window === "undefined" ? [] : parsePresets(localStorage.getItem(PRESET_STORAGE_KEY)),
  );

  const setFilter = (patch: Partial<RetailerReportFilters>) =>
    setFilters((f) => ({ ...f, ...patch }));

  const rows = useMemo(
    () =>
      assignmentReportRows({
        retailers,
        assignments,
        ledger,
        sales,
        collections,
        allocations,
        writeOffAllocations,
        filters,
        today,
      }),
    [
      retailers,
      assignments,
      ledger,
      sales,
      collections,
      allocations,
      writeOffAllocations,
      filters,
      today,
    ],
  );
  const balanceRows = useMemo(() => retailerBalanceRows(rows), [rows]);
  const totals = useMemo(() => reportTotals(rows), [rows]);
  const groupRows = useMemo(() => groupReportRows(rows, groupBy, srName), [rows, groupBy, srName]);

  // Custom report uses the same filter bar plus its own saved filters
  // only when a preset is loaded (preset filters replace the bar).
  const customRows = useMemo(() => customReportRows(rows, custom, srName), [rows, custom, srName]);

  const srIds = useMemo(() => [...new Set(assignments.map((a) => a.sr_user_id))], [assignments]);
  const brands = useMemo(() => [...new Set(assignments.map((a) => a.brand))].sort(), [assignments]);
  const areas = useMemo(
    () => [...new Set(retailers.map((r) => r.area ?? "").filter(Boolean))].sort(),
    [retailers],
  );
  const retailerById = useMemo(() => new Map(retailers.map((r) => [r.id, r])), [retailers]);

  function ageingSheet() {
    const aging = agingReport({
      sales,
      allocations,
      assignments,
      collections,
      today,
      writeOffs,
      writeOffAllocations,
    });
    const assignmentById = new Map(assignments.map((a) => [a.id, a]));
    return tableSheet(
      "Due ageing",
      [
        "Retailer",
        "Brand",
        "SR",
        "Current",
        "1-7 days",
        "8-15 days",
        "16-30 days",
        "30+ days",
        "Total",
      ],
      aging.rows.map((row) => {
        const a = assignmentById.get(row.assignment_id);
        return [
          a ? (retailerById.get(a.retailer_id)?.shop_name ?? "") : "",
          a?.brand ?? "",
          a ? srName(a.sr_user_id) : "",
          row.current,
          row.d1_7,
          row.d8_15,
          row.d16_30,
          row.d30plus,
          row.total,
        ];
      }),
      [
        "Total",
        "",
        "",
        aging.totals.current,
        aging.totals.d1_7,
        aging.totals.d8_15,
        aging.totals.d16_30,
        aging.totals.d30plus,
        aging.totals.total,
      ],
    );
  }

  function overdueSheet() {
    const reminders = dueReminders(sales, allocations, today, collections, writeOffAllocations);
    return tableSheet(
      "Overdue list",
      ["Retailer", "Invoice", "Brand", "SR", "Due date", "Days overdue", "Balance due"],
      reminders.map((r) => {
        const a = assignments.find((x) => x.id === r.sale.assignment_id);
        return [
          retailerById.get(r.sale.retailer_id)?.shop_name ?? "",
          r.sale.invoice_no,
          a?.brand ?? "",
          srName(r.sale.sr_user_id),
          r.sale.due_date ?? "",
          r.daysOverdue,
          r.balance,
        ];
      }),
    );
  }

  function customSheet() {
    return tableSheet(
      "Custom report",
      custom.columns.map((c) => CUSTOM_COLUMN_LABELS[c]),
      customRows.map((row) => custom.columns.map((c) => row[c] ?? "")),
    );
  }

  function groupSheet() {
    return tableSheet(
      "Group subtotals",
      ["Group", "Retailers", "Opening", "Sales", "Collections", "Closing balance", "Overdue"],
      groupRows.map((g) => [
        g.label,
        g.retailers,
        g.opening,
        g.sales,
        g.collections,
        g.closing,
        g.overdue,
      ]),
      [
        "Total",
        totals.retailers,
        totals.opening,
        totals.sales,
        totals.collections,
        totals.closing,
        totals.overdue,
      ],
    );
  }

  function exportExcel() {
    downloadXlsx(
      [balanceListSheet(balanceRows), groupSheet(), ageingSheet(), overdueSheet(), customSheet()],
      `retailer-reports-${today}.xlsx`,
    );
  }

  function printTable(title: string, headers: string[], bodyRows: string[][]) {
    const head = headers
      .map((h, i) => `<th class="${i > 0 ? "n" : ""}">${escapeHtml(h)}</th>`)
      .join("");
    const body = bodyRows
      .map(
        (row) =>
          `<tr>${row
            .map((cell, i) => `<td class="${i > 0 ? "n" : ""}">${escapeHtml(cell)}</td>`)
            .join("")}</tr>`,
      )
      .join("");
    props.print(
      title,
      `<h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(today)}</p>` +
        `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`,
    );
  }

  function printBalances() {
    printTable(
      t("Retailer closing balances"),
      [t("Shop"), t("Opening"), t("Sales"), t("Collections"), t("Closing balance"), t("Overdue")],
      [
        ...balanceRows.map((r) => [
          r.shop_name,
          taka(r.opening),
          taka(r.sales),
          taka(r.collections),
          taka(r.closing),
          taka(r.overdue),
        ]),
        [
          t("Total"),
          taka(totals.opening),
          taka(totals.sales),
          taka(totals.collections),
          taka(totals.closing),
          taka(totals.overdue),
        ],
      ],
    );
  }

  function printAgeingOverdue() {
    const aging = agingReport({
      sales,
      allocations,
      assignments,
      collections,
      today,
      writeOffs,
      writeOffAllocations,
    });
    const assignmentById = new Map(assignments.map((a) => [a.id, a]));
    printTable(
      t("Due ageing"),
      [t("Retailer assignment"), t("Current"), "1–7", "8–15", "16–30", "30+", t("Total")],
      aging.rows.map((row) => {
        const a = assignmentById.get(row.assignment_id);
        const label = a
          ? `${retailerById.get(a.retailer_id)?.shop_name ?? ""} — ${a.brand} — ${srName(a.sr_user_id)}`
          : row.assignment_id;
        return [
          label,
          taka(row.current),
          taka(row.d1_7),
          taka(row.d8_15),
          taka(row.d16_30),
          taka(row.d30plus),
          taka(row.total),
        ];
      }),
    );
  }

  const waSummary = `https://wa.me/?text=${encodeURIComponent(
    whatsappSummaryText({
      title: `${t("Retailer closing balances")} — ${today}`,
      totals,
      topDue: balanceRows,
      taka,
    }),
  )}`;

  function savePreset() {
    const name = presetName.trim();
    if (!name) {
      toast.error(t("Give the report a name"));
      return;
    }
    const next = [
      ...presets.filter((p) => p.name !== name),
      { name, config: sanitizeConfig({ ...custom, filters }) },
    ];
    setPresets(next);
    localStorage.setItem(PRESET_STORAGE_KEY, JSON.stringify(next));
    setPresetName("");
    toast.success(t("Report preset saved"));
  }

  function loadPreset(preset: ReportPreset) {
    const config = sanitizeConfig(preset.config);
    setCustom(config);
    setFilters(config.filters);
    toast.success(t("Report preset loaded"));
  }

  function deletePreset(name: string) {
    const next = presets.filter((p) => p.name !== name);
    setPresets(next);
    localStorage.setItem(PRESET_STORAGE_KEY, JSON.stringify(next));
  }

  const filterSelect = (
    label: string,
    value: string,
    onChange: (v: string) => void,
    options: { value: string; label: string }[],
  ) => (
    <div className="min-w-[130px] flex-1">
      <Label className="text-xs">{label}</Label>
      <Select value={value || ALL} onValueChange={(v) => onChange(v === ALL ? "" : v)}>
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );

  return (
    <div className="space-y-4">
      {/* Filters */}
      <Card className="p-4">
        <h3 className="mb-2 font-semibold">{t("Retailer reports")}</h3>
        <div className="flex flex-wrap gap-2">
          <div className="min-w-[140px] flex-1">
            <Label className="text-xs">{t("From")}</Label>
            <Input
              type="date"
              value={filters.from}
              onChange={(e) => setFilter({ from: e.target.value })}
            />
          </div>
          <div className="min-w-[140px] flex-1">
            <Label className="text-xs">{t("To")}</Label>
            <Input
              type="date"
              value={filters.to}
              onChange={(e) => setFilter({ to: e.target.value })}
            />
          </div>
          {filterSelect(t("SR"), filters.srUserId, (v) => setFilter({ srUserId: v }), [
            { value: ALL, label: t("All SRs") },
            ...srIds.map((id) => ({ value: id, label: srName(id) })),
          ])}
          {filterSelect(t("Brand"), filters.brand, (v) => setFilter({ brand: v }), [
            { value: ALL, label: t("All brands") },
            ...brands.map((b) => ({ value: b, label: b })),
          ])}
          {filterSelect(t("Area"), filters.area, (v) => setFilter({ area: v }), [
            { value: ALL, label: t("All areas") },
            ...areas.map((a) => ({ value: a, label: a })),
          ])}
          {filterSelect(
            t("Due status"),
            filters.dueStatus === "all" ? "" : filters.dueStatus,
            (v) => setFilter({ dueStatus: (v || "all") as DueStatusFilter }),
            [
              { value: ALL, label: t("All") },
              { value: "due", label: t("Due") },
              { value: "overdue", label: t("Overdue") },
              { value: "advance", label: t("Advance") },
              { value: "zero", label: t("Zero balance") },
            ],
          )}
          <div className="min-w-[160px] flex-[2]">
            <Label className="text-xs">{t("Search")}</Label>
            <Input
              value={filters.search}
              placeholder={t("Search shop, owner, phone, area…")}
              onChange={(e) => setFilter({ search: e.target.value })}
            />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => setFilters(EMPTY_REPORT_FILTERS)}>
            {t("Clear filters")}
          </Button>
          <Button size="sm" variant="outline" onClick={exportExcel}>
            <Download className="mr-1 h-3.5 w-3.5" /> {t("Excel download")}
          </Button>
          <Button size="sm" variant="outline" onClick={printBalances}>
            <Printer className="mr-1 h-3.5 w-3.5" /> {t("Print balances")}
          </Button>
          <Button size="sm" variant="outline" onClick={printAgeingOverdue}>
            <Printer className="mr-1 h-3.5 w-3.5" /> {t("Print ageing")}
          </Button>
          <Button size="sm" variant="outline" asChild>
            <a href={waSummary} target="_blank" rel="noreferrer">
              <MessageCircle className="mr-1 h-3.5 w-3.5" /> {t("WhatsApp summary")}
            </a>
          </Button>
        </div>
        <p className="mt-2 text-sm text-muted-foreground">
          {totals.retailers} {t("retailers")} · {t("Closing balance")}{" "}
          <span className="font-semibold text-foreground">{taka(totals.closing)}</span> ·{" "}
          {t("Overdue")}{" "}
          <span className="font-semibold text-destructive">{taka(totals.overdue)}</span>
        </p>
      </Card>

      {/* Closing balance list — one row per retailer */}
      <Card className="p-4">
        <h3 className="mb-2 font-semibold">{t("Retailer closing balances")}</h3>
        {balanceRows.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("No retailers match the filters.")}</p>
        ) : (
          <div className="space-y-2">
            {balanceRows.map((row) => (
              <div key={row.retailer_id} className="rounded-lg border p-3">
                <button
                  type="button"
                  className="flex w-full items-start justify-between gap-2 text-left"
                  onClick={() => setExpanded(expanded === row.retailer_id ? null : row.retailer_id)}
                >
                  <span className="min-w-0">
                    <span className="block truncate font-semibold">{row.shop_name}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {[row.owner_name, row.area, row.phone].filter(Boolean).join(" · ")}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {t("Opening")} {taka(row.opening)} · {t("Sales")} {taka(row.sales)} ·{" "}
                      {t("Collections")} {taka(row.collections)}
                      {row.last_transaction
                        ? ` · ${t("Last transaction")} ${row.last_transaction}`
                        : ""}
                    </span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span
                      className={`block text-lg font-bold ${row.closing < 0 ? "text-emerald-600" : ""}`}
                    >
                      {taka(row.closing)}
                    </span>
                    {row.overdue > 0 && (
                      <Badge variant="destructive">
                        {t("Overdue")} {taka(row.overdue)}
                      </Badge>
                    )}
                    {row.closing < -0.005 && <Badge variant="secondary">{t("Advance")}</Badge>}
                    <ChevronDown className="ml-auto mt-1 h-4 w-4 text-muted-foreground" />
                  </span>
                </button>
                {expanded === row.retailer_id && (
                  <div className="mt-2 space-y-1 border-t pt-2">
                    {row.assignments.map((a) => (
                      <div
                        key={a.assignment_id}
                        className="flex flex-wrap items-center gap-2 text-sm"
                      >
                        <span className="min-w-0 flex-1 truncate">
                          {a.brand} · {srName(a.sr_user_id)}
                          {!a.active && (
                            <Badge variant="secondary" className="ml-1">
                              {t("Inactive")}
                            </Badge>
                          )}{" "}
                          — {t("Opening")} {taka(a.opening)}, {t("Sales")} {taka(a.sales)},{" "}
                          {t("Collections")} {taka(a.collections)},{" "}
                          <span className="font-semibold">
                            {t("Closing balance")} {taka(a.closing)}
                          </span>
                        </span>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => props.onSelectAssignment(a.assignment_id)}
                        >
                          {t("View statement")}
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
            <div className="flex justify-between border-t pt-2 font-semibold">
              <span>{t("Total")}</span>
              <span>{taka(totals.closing)}</span>
            </div>
          </div>
        )}
      </Card>

      {/* Group subtotals */}
      <Card className="p-4">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h3 className="font-semibold">{t("Group subtotals")}</h3>
          <div className="ml-auto flex gap-1">
            {(["sr", "brand", "area"] as ReportGroupBy[]).map((g) => (
              <Button
                key={g}
                size="sm"
                variant={groupBy === g ? "default" : "outline"}
                onClick={() => setGroupBy(g)}
              >
                {t(g === "sr" ? "SR" : g === "brand" ? "Brand" : "Area")}
              </Button>
            ))}
          </div>
        </div>
        {groupRows.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("No retailers match the filters.")}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-sm">
              <thead>
                <tr className="border-b text-left text-muted-foreground">
                  <th className="py-1.5 pr-2 font-medium">{t("Group")}</th>
                  <th className="py-1.5 pr-2 text-right font-medium">{t("Retailers")}</th>
                  <th className="py-1.5 pr-2 text-right font-medium">{t("Sales")}</th>
                  <th className="py-1.5 pr-2 text-right font-medium">{t("Collections")}</th>
                  <th className="py-1.5 pr-2 text-right font-medium">{t("Closing balance")}</th>
                  <th className="py-1.5 text-right font-medium">{t("Overdue")}</th>
                </tr>
              </thead>
              <tbody>
                {groupRows.map((g) => (
                  <tr key={g.key} className="border-b last:border-0">
                    <td className="py-1.5 pr-2 font-medium">{g.label}</td>
                    <td className="py-1.5 pr-2 text-right">{g.retailers}</td>
                    <td className="py-1.5 pr-2 text-right">{taka(g.sales)}</td>
                    <td className="py-1.5 pr-2 text-right">{taka(g.collections)}</td>
                    <td className="py-1.5 pr-2 text-right font-semibold">{taka(g.closing)}</td>
                    <td className="py-1.5 text-right text-destructive">{taka(g.overdue)}</td>
                  </tr>
                ))}
                <tr className="font-semibold">
                  <td className="py-1.5 pr-2">{t("Total")}</td>
                  <td className="py-1.5 pr-2 text-right">{totals.retailers}</td>
                  <td className="py-1.5 pr-2 text-right">{taka(totals.sales)}</td>
                  <td className="py-1.5 pr-2 text-right">{taka(totals.collections)}</td>
                  <td className="py-1.5 pr-2 text-right">{taka(totals.closing)}</td>
                  <td className="py-1.5 text-right">{taka(totals.overdue)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Custom report builder */}
      <Card className="p-4">
        <h3 className="mb-2 font-semibold">{t("Custom report")}</h3>
        <div className="flex flex-wrap gap-2">
          {filterSelect(
            t("Group by"),
            custom.groupBy,
            (v) => setCustom((c) => ({ ...c, groupBy: (v || "retailer") as ReportGroupBy })),
            [
              { value: "retailer", label: t("Retailer") },
              { value: "sr", label: t("SR") },
              { value: "brand", label: t("Brand") },
              { value: "area", label: t("Area") },
              { value: "none", label: t("No grouping (assignments)") },
            ],
          )}
          {filterSelect(
            t("Sort by"),
            custom.sortBy,
            (v) => setCustom((c) => ({ ...c, sortBy: (v || "closing") as CustomReportColumn })),
            CUSTOM_REPORT_COLUMNS.map((c) => ({ value: c, label: t(CUSTOM_COLUMN_LABELS[c]) })),
          )}
          {filterSelect(
            t("Order"),
            custom.sortDir,
            (v) => setCustom((c) => ({ ...c, sortDir: v === "asc" ? "asc" : "desc" })),
            [
              { value: "desc", label: t("High to low") },
              { value: "asc", label: t("Low to high") },
            ],
          )}
        </div>
        <div className="mt-3 flex flex-wrap gap-1.5">
          {CUSTOM_REPORT_COLUMNS.map((column) => {
            const active = custom.columns.includes(column);
            return (
              <Button
                key={column}
                size="sm"
                variant={active ? "default" : "outline"}
                onClick={() =>
                  setCustom((c) => ({
                    ...c,
                    columns: active
                      ? c.columns.filter((x) => x !== column)
                      : [...c.columns, column],
                  }))
                }
              >
                {t(CUSTOM_COLUMN_LABELS[column])}
              </Button>
            );
          })}
        </div>
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <div className="min-w-[160px] flex-1">
            <Label className="text-xs">{t("Preset name")}</Label>
            <Input
              value={presetName}
              placeholder={t("e.g. Weekly overdue by SR")}
              onChange={(e) => setPresetName(e.target.value)}
            />
          </div>
          <Button size="sm" variant="outline" onClick={savePreset}>
            <Save className="mr-1 h-3.5 w-3.5" /> {t("Save preset")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => downloadXlsx([customSheet()], `retailer-custom-report-${today}.xlsx`)}
          >
            <Download className="mr-1 h-3.5 w-3.5" /> {t("Excel download")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              printTable(
                t("Custom report"),
                custom.columns.map((c) => t(CUSTOM_COLUMN_LABELS[c])),
                customRows.map((row) =>
                  custom.columns.map((c) =>
                    MONEY_COLUMNS.has(c) ? taka(Number(row[c] ?? 0)) : String(row[c] ?? ""),
                  ),
                ),
              )
            }
          >
            <Printer className="mr-1 h-3.5 w-3.5" /> {t("Print")}
          </Button>
        </div>
        {presets.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {presets.map((preset) => (
              <span key={preset.name} className="inline-flex items-center gap-1">
                <Button size="sm" variant="secondary" onClick={() => loadPreset(preset)}>
                  {preset.name}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`${t("Delete preset")} ${preset.name}`}
                  onClick={() => deletePreset(preset.name)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </span>
            ))}
          </div>
        )}
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[520px] text-sm">
            <thead>
              <tr className="border-b text-left text-muted-foreground">
                {custom.columns.map((c) => (
                  <th
                    key={c}
                    className={`py-1.5 pr-2 font-medium ${MONEY_COLUMNS.has(c) ? "text-right" : ""}`}
                  >
                    {t(CUSTOM_COLUMN_LABELS[c])}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {customRows.map((row) => (
                <tr key={row.key} className="border-b last:border-0">
                  {custom.columns.map((c) => (
                    <td
                      key={c}
                      className={`py-1.5 pr-2 ${MONEY_COLUMNS.has(c) ? "text-right" : ""}`}
                    >
                      {MONEY_COLUMNS.has(c) ? taka(Number(row[c] ?? 0)) : String(row[c] ?? "—")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {customRows.length === 0 && (
            <p className="py-2 text-sm text-muted-foreground">
              {t("No retailers match the filters.")}
            </p>
          )}
        </div>
      </Card>
    </div>
  );
}
