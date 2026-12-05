import type { ReactNode } from "react";
import { SlidersHorizontal } from "lucide-react";

import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";

export interface FilterDrawerProps {
  /** Controlled open state. Closed by default; pages own the state. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Title shown at the top of the drawer. */
  title: string;
  /** The filter controls (selects, date inputs, …) rendered inside the drawer. */
  children: ReactNode;
  /** Extra footer content rendered between "Clear all" and "Done". */
  footer?: ReactNode;
  /** Badge count on the trigger button (number of active filters). */
  activeFilterCount?: number;
  /** Called by the "Clear all" footer button; omit to hide it. */
  onClearAll?: () => void;
  /** Called by the "Done" footer button; defaults to closing the drawer. */
  onApply?: () => void;
  /** Override the trigger button label (default: t("Filters")). */
  triggerLabel?: string;
  /** Render the trigger button that opens the drawer. Default true. */
  showTrigger?: boolean;
  /** Extra classes for the trigger wrapper. Default hides the trigger on
   *  desktop (`md:hidden`) — pages that show inline filters on desktop. */
  triggerClassName?: string;
  className?: string;
}

/**
 * Mobile filter drawer: a bottom sheet (vaul Drawer) that slides up from the
 * bottom on small screens and holds arbitrary filter controls as children.
 * Esc closes it, as does tapping the overlay or the Done button — all handled
 * by the underlying Drawer via `onOpenChange`.
 *
 * Typical wiring on a list page:
 * ```tsx
 * const [filtersOpen, setFiltersOpen] = useState(false);
 * <FilterDrawer open={filtersOpen} onOpenChange={setFiltersOpen}
 *   title={t("Filters")} activeFilterCount={activeCount} onClearAll={clearAll}>
 *   <StatusSelect ... /> <DateRangeInputs ... />
 * </FilterDrawer>
 * ```
 * On desktop the trigger is hidden (`md:hidden`); pages render the same
 * controls inline there instead.
 */
export function FilterDrawer({
  open,
  onOpenChange,
  title,
  children,
  footer,
  activeFilterCount,
  onClearAll,
  onApply,
  triggerLabel,
  showTrigger = true,
  triggerClassName,
  className,
}: FilterDrawerProps) {
  const { t } = useT();
  const close = () => onOpenChange(false);
  return (
    <>
      {showTrigger && (
        <div className={cn("md:hidden", triggerClassName)}>
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(true)}>
            <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
            {triggerLabel ?? t("Filters")}
            {activeFilterCount !== undefined && activeFilterCount > 0 && (
              <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1.5 text-[11px] font-semibold text-primary-foreground">
                {activeFilterCount}
              </span>
            )}
          </Button>
        </div>
      )}
      <Drawer open={open} onOpenChange={onOpenChange}>
        <DrawerContent className={cn("max-h-[85vh]", className)}>
          <DrawerHeader>
            <DrawerTitle>{title}</DrawerTitle>
          </DrawerHeader>
          <div className="overflow-y-auto px-4 pb-4">
            <div className="grid gap-4">{children}</div>
          </div>
          <DrawerFooter>
            {footer}
            <div className="flex items-center justify-between gap-2">
              {onClearAll ? (
                <Button type="button" variant="ghost" onClick={onClearAll}>
                  {t("Clear all")}
                </Button>
              ) : (
                <span />
              )}
              <DrawerClose asChild>
                <Button type="button" onClick={onApply ?? close}>
                  {t("Done")}
                </Button>
              </DrawerClose>
            </div>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </>
  );
}
