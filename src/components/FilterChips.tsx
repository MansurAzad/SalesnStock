import { X } from "lucide-react";

import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

/** One active filter shown as a removable chip. */
export interface FilterChip {
  /** Stable id for the chip (e.g. the filter field name). */
  key: string;
  /** Human-readable label, e.g. "Status: Unpaid". */
  label: string;
  /** Called when the chip's × is clicked; clears just this filter. */
  onRemove: () => void;
}

export interface FilterChipsProps {
  /** Chips for the filters that are currently active. Renders nothing when empty. */
  chips: FilterChip[];
  /** Called when "Clear all" is clicked; clears every filter. Omit to hide the button. */
  onClearAll?: () => void;
  /** Override the clear-all button label (default: t("Clear all")). */
  clearAllLabel?: string;
  className?: string;
}

/**
 * Renders the currently active filters as removable chips, plus a "Clear all"
 * action. Pages build the `chips` list from their own filter state, e.g.
 * `{ key: "status", label: "Status: Unpaid", onRemove: () => setStatus("all") }`.
 */
export function FilterChips({ chips, onClearAll, clearAllLabel, className }: FilterChipsProps) {
  const { t } = useT();
  if (chips.length === 0) return null;
  return (
    <div className={cn("flex flex-wrap items-center gap-2", className)}>
      {chips.map((chip) => (
        <span
          key={chip.key}
          className="inline-flex items-center gap-1 rounded-full border bg-secondary px-2.5 py-0.5 text-xs font-medium text-secondary-foreground"
        >
          {chip.label}
          <button
            type="button"
            onClick={chip.onRemove}
            aria-label={t(`Remove filter: ${chip.label}`)}
            className="inline-flex cursor-pointer items-center justify-center rounded-full p-0.5 hover:bg-background focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </span>
      ))}
      {onClearAll && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onClearAll}
          className="h-6 px-2 text-xs"
        >
          {clearAllLabel ?? t("Clear all")}
        </Button>
      )}
    </div>
  );
}
