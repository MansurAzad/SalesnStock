import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useT } from "@/lib/i18n";
import { useOnline } from "@/lib/offline";
import { EXPENSE_HEADS } from "@/lib/expense-heads";
import { PAYMENT_METHODS, methodLabel } from "@/lib/payment-methods";
import {
  dhakaDayOf,
  invalidateAfterCrud,
  trimmedReason,
  updateApprovedExpense,
  updateHqDeposit,
  updateManualIncome,
  validateCrudAmount,
  validateCrudDay,
} from "@/lib/full-crud-phase1";
import { Button } from "@/components/ui/button";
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

export type HqDepositEntry = {
  id: string;
  amount: number;
  method: string | null;
  note: string | null;
  created_at: string;
};

export type ManualIncomeEntry = {
  id: string;
  category: string;
  amount: number;
  method: string | null;
  note: string | null;
};

export type ApprovedExpenseEntry = {
  id: string;
  voucher_no: string | null;
  amount: number;
  category: string;
  method: string;
  expense_date: string;
};

function MethodSelect({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <select
      id={id}
      className="w-full rounded-md border bg-background px-2 py-2"
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      {PAYMENT_METHODS.map((m) => (
        <option key={m} value={m}>
          {methodLabel(m)}
        </option>
      ))}
    </select>
  );
}

function OfflineNote() {
  const { t } = useT();
  const online = useOnline();
  if (online) return null;
  return (
    <p className="rounded-md border border-warning/40 bg-warning/10 p-2 text-sm text-accent-foreground">
      {t("Connect to the internet to edit or delete entries")}
    </p>
  );
}

/**
 * Edit an HQ deposit (0072). Super Admin only — the caller in DailyCash
 * hides the button for everyone else, and the RPC refuses anyone without
 * the super_admin role server-side. The date moves the money to another
 * Dhaka day in the day book; the counted drawer for either day is
 * untouched, so the variance moves with it (plan §8 risk 2).
 */
export function EditHqDepositDialog({
  deposit,
  onClose,
  onSaved,
}: {
  deposit: HqDepositEntry | null;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const { t } = useT();
  const qc = useQueryClient();
  const online = useOnline();
  const [f, setF] = useState({ amount: "", method: "cash", note: "", day: "", reason: "" });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!deposit) return;
    setF({
      amount: String(Number(deposit.amount)),
      method: deposit.method ?? "cash",
      note: deposit.note ?? "",
      day: dhakaDayOf(deposit.created_at),
      reason: "",
    });
  }, [deposit]);

  const amount = Number(f.amount);
  const amountError = validateCrudAmount(amount);
  const dayError = validateCrudDay(f.day);
  const canSave =
    !!deposit && online && !saving && !amountError && !dayError && !!trimmedReason(f.reason);

  async function save() {
    if (!deposit || !canSave) return;
    setSaving(true);
    try {
      await updateHqDeposit({
        transaction: deposit.id,
        amount,
        method: f.method,
        note: f.note.trim(),
        day: f.day || null,
        reason: f.reason,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update the deposit");
      setSaving(false);
      return;
    }
    setSaving(false);
    toast.success(t("Deposit updated"));
    onClose();
    onSaved?.();
    void invalidateAfterCrud(qc);
  }

  return (
    <Dialog
      open={!!deposit}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("Edit deposit")}</DialogTitle>
          <DialogDescription>{t("Only Super Admin can edit or delete entries")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <OfflineNote />
          <div className="space-y-1">
            <Label htmlFor="fcp-dep-amount">{t("Amount")} ৳</Label>
            <Input
              id="fcp-dep-amount"
              type="number"
              min="0.01"
              step="0.01"
              value={f.amount}
              onChange={(e) => setF({ ...f, amount: e.target.value })}
            />
            {amountError && <p className="text-xs text-destructive">{amountError}</p>}
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-dep-method">{t("Method")}</Label>
            <MethodSelect
              id="fcp-dep-method"
              value={f.method}
              onChange={(method) => setF({ ...f, method })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-dep-day">{t("Deposit date")}</Label>
            <Input
              id="fcp-dep-day"
              type="date"
              value={f.day}
              onChange={(e) => setF({ ...f, day: e.target.value })}
            />
            {dayError && <p className="text-xs text-destructive">{dayError}</p>}
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-dep-note">{t("Note")}</Label>
            <Input
              id="fcp-dep-note"
              value={f.note}
              onChange={(e) => setF({ ...f, note: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-dep-reason">{t("Reason")} *</Label>
            <Textarea
              id="fcp-dep-reason"
              value={f.reason}
              onChange={(e) => setF({ ...f, reason: e.target.value })}
            />
            {!trimmedReason(f.reason) && (
              <p className="text-xs text-destructive">{t("Reason is required")}</p>
            )}
          </div>
          <Button className="w-full" disabled={!canSave} onClick={() => void save()}>
            {t("Save changes")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Edit a manual income entry (0072). Super Admin only — the caller in
 * accounts.tsx hides the button for everyone else, and the RPC refuses
 * anyone without the super_admin role server-side. The date the money
 * landed is deliberately untouched (plan §4.1).
 */
export function EditManualIncomeDialog({
  entry,
  onClose,
  onSaved,
}: {
  entry: ManualIncomeEntry | null;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const { t } = useT();
  const qc = useQueryClient();
  const online = useOnline();
  const [f, setF] = useState({ category: "", amount: "", method: "cash", note: "", reason: "" });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!entry) return;
    setF({
      category: entry.category,
      amount: String(Number(entry.amount)),
      method: entry.method ?? "cash",
      note: entry.note ?? "",
      reason: "",
    });
  }, [entry]);

  const amount = Number(f.amount);
  const amountError = validateCrudAmount(amount);
  const canSave =
    !!entry &&
    online &&
    !saving &&
    !amountError &&
    !!f.category.trim() &&
    !!trimmedReason(f.reason);

  async function save() {
    if (!entry || !canSave) return;
    setSaving(true);
    try {
      await updateManualIncome({
        transaction: entry.id,
        category: f.category,
        amount,
        note: f.note.trim(),
        method: f.method,
        reason: f.reason,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update the income entry");
      setSaving(false);
      return;
    }
    setSaving(false);
    toast.success(t("Income entry updated"));
    onClose();
    onSaved?.();
    void invalidateAfterCrud(qc);
  }

  return (
    <Dialog
      open={!!entry}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("Edit income entry")}</DialogTitle>
          <DialogDescription>{t("Only Super Admin can edit or delete entries")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <OfflineNote />
          <div className="space-y-1">
            <Label htmlFor="fcp-inc-category">{t("Income category")}</Label>
            <Input
              id="fcp-inc-category"
              value={f.category}
              onChange={(e) => setF({ ...f, category: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-inc-amount">{t("Amount")} ৳</Label>
            <Input
              id="fcp-inc-amount"
              type="number"
              min="0.01"
              step="0.01"
              value={f.amount}
              onChange={(e) => setF({ ...f, amount: e.target.value })}
            />
            {amountError && <p className="text-xs text-destructive">{amountError}</p>}
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-inc-method">{t("Method")}</Label>
            <MethodSelect
              id="fcp-inc-method"
              value={f.method}
              onChange={(method) => setF({ ...f, method })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-inc-note">{t("Note")}</Label>
            <Input
              id="fcp-inc-note"
              value={f.note}
              onChange={(e) => setF({ ...f, note: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-inc-reason">{t("Reason")} *</Label>
            <Textarea
              id="fcp-inc-reason"
              value={f.reason}
              onChange={(e) => setF({ ...f, reason: e.target.value })}
            />
            {!trimmedReason(f.reason) && (
              <p className="text-xs text-destructive">{t("Reason is required")}</p>
            )}
          </div>
          <Button className="w-full" disabled={!canSave} onClick={() => void save()}>
            {t("Save changes")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Edit an approved expense (0073). Super Admin only — the caller in
 * expenses.tsx hides the button for everyone else, and the RPC refuses
 * anyone without the super_admin role server-side. L-2: the cash-book row
 * stays stamped on approval day; only the expense date on the record
 * moves, so a backdated expense still appears in the cash book on
 * approval day.
 */
export function EditApprovedExpenseDialog({
  expense,
  onClose,
  onSaved,
}: {
  expense: ApprovedExpenseEntry | null;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const { t } = useT();
  const qc = useQueryClient();
  const online = useOnline();
  const [f, setF] = useState({
    amount: "",
    category: "Other",
    method: "cash",
    day: "",
    reason: "",
  });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!expense) return;
    setF({
      amount: String(Number(expense.amount)),
      category: expense.category,
      method: expense.method,
      day: expense.expense_date.slice(0, 10),
      reason: "",
    });
  }, [expense]);

  const amount = Number(f.amount);
  const amountError = validateCrudAmount(amount);
  const dayError = validateCrudDay(f.day);
  const canSave =
    !!expense && online && !saving && !amountError && !dayError && !!trimmedReason(f.reason);

  async function save() {
    if (!expense || !canSave) return;
    setSaving(true);
    try {
      await updateApprovedExpense({
        expense: expense.id,
        amount,
        category: f.category,
        method: f.method,
        day: f.day || null,
        reason: f.reason,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update the expense");
      setSaving(false);
      return;
    }
    setSaving(false);
    toast.success(t("Expense updated"));
    onClose();
    onSaved?.();
    void invalidateAfterCrud(qc);
  }

  return (
    <Dialog
      open={!!expense}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t("Edit approved expense")}
            {expense?.voucher_no ? ` ${expense.voucher_no}` : ""}
          </DialogTitle>
          <DialogDescription>{t("Only Super Admin can edit or delete entries")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <OfflineNote />
          <div className="space-y-1">
            <Label htmlFor="fcp-exp-amount">{t("Amount")} ৳</Label>
            <Input
              id="fcp-exp-amount"
              type="number"
              min="0.01"
              step="0.01"
              value={f.amount}
              onChange={(e) => setF({ ...f, amount: e.target.value })}
            />
            {amountError && <p className="text-xs text-destructive">{amountError}</p>}
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-exp-category">{t("Category")}</Label>
            <select
              id="fcp-exp-category"
              className="w-full rounded-md border bg-background px-2 py-2"
              value={f.category}
              onChange={(e) => setF({ ...f, category: e.target.value })}
            >
              {EXPENSE_HEADS.map((c) => (
                <option key={c} value={c}>
                  {t(c)}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-exp-method">{t("Method")}</Label>
            <MethodSelect
              id="fcp-exp-method"
              value={f.method}
              onChange={(method) => setF({ ...f, method })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-exp-day">{t("Expense date")}</Label>
            <Input
              id="fcp-exp-day"
              type="date"
              value={f.day}
              onChange={(e) => setF({ ...f, day: e.target.value })}
            />
            {dayError && <p className="text-xs text-destructive">{dayError}</p>}
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-exp-reason">{t("Reason")} *</Label>
            <Textarea
              id="fcp-exp-reason"
              value={f.reason}
              onChange={(e) => setF({ ...f, reason: e.target.value })}
            />
            {!trimmedReason(f.reason) && (
              <p className="text-xs text-destructive">{t("Reason is required")}</p>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {t(
              "The cash-book entry stays on the day the expense was approved — only the expense date on the record changes.",
            )}
          </p>
          <Button className="w-full" disabled={!canSave} onClick={() => void save()}>
            {t("Save changes")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
