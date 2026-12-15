import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { defaultPickerBranch, isDealerHouseManager, useBranches, useMe } from "@/lib/erp";
import { resolvePickerBranch, setGlobalBranch, useGlobalBranch } from "@/lib/global-branch";
import { useT } from "@/lib/i18n";
import { useEffect, useRef, type ReactNode } from "react";

/** Branch selector. HQ users can choose any branch (or all); branch users are locked to theirs. Dealer-house managers can choose any branch too, defaulting to their own. With defaultOwnBranch, HQ users also land on their own branch (or the first branch) instead of "all", so a form that needs a branch works immediately. */
export function BranchPicker({
  value,
  onChange,
  allowAll = false,
  defaultOwnBranch = false,
}: {
  value: string;
  onChange: (v: string) => void;
  allowAll?: boolean;
  defaultOwnBranch?: boolean;
}) {
  const { data: me } = useMe();
  const { data: branches = [] } = useBranches();
  const globalBranch = useGlobalBranch();
  const { t } = useT();
  const dealerHouseManager = isDealerHouseManager(me?.roles ?? [], me?.branch_id ?? null, branches);

  // Keep the latest callback in a ref: callers often pass an inline arrow, and putting it in
  // the effect deps would re-run the effect on every render (wiping page-level state).
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  });
  useEffect(() => {
    if (!me) return;
    if (!me.isHq && !dealerHouseManager) {
      // Branch-locked staff: always their own branch, global choice
      // never applies and is never written (fail-closed, unchanged).
      if (me.branch_id && value !== me.branch_id) onChangeRef.current(me.branch_id);
      return;
    }
    // Global branch selection (2026-12-15): a branch / All branches
    // chosen on the Dashboard or any page stays selected everywhere.
    // Always enforce the adapted global value once branches are
    // loaded — an explicit pick writes the global first, so this
    // never fights the user, and a stale local/URL value can never
    // outlive the global choice. While branches load, apply
    // nothing: page defaults must not overwrite the global choice.
    if (branches.length === 0) return;
    const resolved = resolvePickerBranch(
      globalBranch,
      allowAll,
      branches.map((b) => b.id),
      value,
    );
    if (resolved) {
      onChangeRef.current(resolved);
      return;
    }
    if (globalBranch) return;
    // Nothing chosen yet: record this page's settled default as the
    // global choice (allowAll pages only, branches loaded) so every
    // other page opens on the same branch / All branches.
    if (allowAll && me.isHq && value) {
      setGlobalBranch(value);
      return;
    }
    if (me.isHq) {
      if (!value)
        onChangeRef.current(
          defaultPickerBranch({
            isHq: true,
            ownBranchId: me.branch_id ?? null,
            branches,
            allowAll,
            defaultOwnBranch,
          }),
        );
      return;
    }
    // Dealer-house managers visit every branch: default to their own branch,
    // but the picker stays enabled so they can switch.
    if (!value && me.branch_id) onChangeRef.current(me.branch_id);
  }, [me, branches, value, allowAll, dealerHouseManager, defaultOwnBranch, globalBranch]);

  const noBranch = !!me && !me.isHq && !me.branch_id;
  const disabled = !!me && !me.isHq && !dealerHouseManager;
  return (
    <Select
      value={value}
      onValueChange={(v) => {
        // An explicit pick becomes the global selection for all pages.
        if (!disabled) setGlobalBranch(v);
        onChange(v);
      }}
      disabled={disabled}
    >
      <SelectTrigger className="w-64 bg-card">
        <SelectValue placeholder={noBranch ? t("No branch assigned") : t("Branch")} />
      </SelectTrigger>
      <SelectContent>
        {allowAll && !noBranch && <SelectItem value="all">{t("All branches")}</SelectItem>}
        {branches.map((b) => (
          <SelectItem key={b.id} value={b.id}>
            {b.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function PageHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-col gap-3 sm:mb-6 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between print:flex-row">
      <h1 className="min-w-0 truncate text-xl font-semibold sm:text-2xl">{title}</h1>
      <div className="flex flex-wrap items-center gap-2 [&>*]:max-sm:min-w-[9rem] [&>*]:max-sm:flex-1">
        {children}
      </div>
    </div>
  );
}
