import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Download, FileText, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useT } from "@/lib/i18n";
import type { XlsxSheet } from "@/lib/xlsx";
import {
  exportListExcel,
  exportSheetsPdf,
  exportListPdf,
  columnsFromRows,
  readSectionOpen,
  writeSectionOpen,
  type ListColumn,
} from "@/lib/list-tools";

/** Excel + PDF export buttons for the currently filtered rows. */
export function ExportButtons<T>({
  title,
  rows,
  columns,
  branch,
}: {
  title: string;
  rows: T[];
  columns: ListColumn<T>[];
  branch?: string | undefined;
}) {
  const { t } = useT();
  return (
    <span className="inline-flex flex-wrap gap-1.5">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={rows.length === 0}
        onClick={() => exportListExcel(title, rows, columns, branch)}
      >
        <Download className="mr-1 h-4 w-4" /> {t("Excel")}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={rows.length === 0}
        onClick={() => exportListPdf(title, rows, columns, branch)}
      >
        <FileText className="mr-1 h-4 w-4" /> {t("PDF")}
      </Button>
    </span>
  );
}

/** Instant search box + result count + clear. */
export function ListSearch({
  value,
  onChange,
  count,
  total,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  count?: number;
  total?: number;
  placeholder?: string;
}) {
  const { t } = useT();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="relative min-w-52 flex-1 sm:max-w-sm">
        <Search className="pointer-events-none absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
        <Input
          className="pl-8"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder ?? t("Search…")}
          aria-label={t("Search")}
        />
      </div>
      {value ? (
        <Button type="button" size="sm" variant="ghost" onClick={() => onChange("")}>
          <X className="mr-1 h-4 w-4" /> {t("Clear")}
        </Button>
      ) : null}
      {count !== undefined ? (
        <span className="text-xs text-muted-foreground">
          {count}
          {total !== undefined && total !== count ? ` / ${total}` : ""} {t("rows")}
        </span>
      ) : null}
    </div>
  );
}

/**
 * Expand/collapse section card — every page section can be folded,
 * state remembered per page+section on this device.
 */
export function CollapsibleSection({
  page,
  section,
  title,
  children,
  defaultOpen = true,
  actions,
}: {
  page: string;
  section: string;
  title: string;
  children: ReactNode;
  defaultOpen?: boolean;
  actions?: ReactNode;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(() => readSectionOpen(page, section, defaultOpen));
  const toggle = () => {
    setOpen((v) => {
      writeSectionOpen(page, section, !v);
      return !v;
    });
  };
  return (
    <Card className="p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-semibold"
        >
          {open ? (
            <ChevronDown className="h-5 w-5 shrink-0" />
          ) : (
            <ChevronRight className="h-5 w-5 shrink-0" />
          )}
          <span className="truncate">{title}</span>
          <span className="text-xs font-normal text-muted-foreground">
            {open ? t("Collapse") : t("Expand")}
          </span>
        </button>
        {actions}
      </div>
      {open ? <div className="mt-3">{children}</div> : null}
    </Card>
  );
}

/** Excel + PDF buttons for plain record rows (same rows as CSV export). */
export function RecordExportButtons({
  title,
  rows,
  branch,
}: {
  title: string;
  rows: Record<string, unknown>[];
  branch?: string | undefined;
}) {
  return (
    <ExportButtons title={title} rows={rows} columns={columnsFromRows(rows)} branch={branch} />
  );
}

/** PDF button beside an existing Excel (xlsx sheets) export. */
export function PdfSheetsButton({
  title,
  sheets,
  disabled,
}: {
  title: string;
  sheets: () => XlsxSheet[];
  disabled?: boolean;
}) {
  const { t } = useT();
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      disabled={disabled}
      onClick={() => exportSheetsPdf(title, sheets())}
    >
      <FileText className="mr-1 h-4 w-4" /> {t("PDF")}
    </Button>
  );
}
