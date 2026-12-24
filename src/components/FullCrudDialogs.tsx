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
import {
  maxPayableAfterEdit,
  updatePurchase,
  updatePurchasePayment,
  validatePurchasePaymentAmount,
} from "@/lib/full-crud-phase2";
import {
  lookupSwapCandidate,
  previewCashSaleEdit,
  previewCashSaleItemSwap,
  updateCashSale,
  updateCashSaleItems,
  validateCashSaleDiscount,
  type SwapCandidate,
} from "@/lib/full-crud-phase3";
import { previewPartnerSaleItemSwap, updatePartnerSaleItems } from "@/lib/full-crud-phase4";
import {
  previewKistiPaymentEdit,
  updateKistiPayment,
  validateKistiPaymentAmount,
  type KistiPaymentRow,
} from "@/lib/full-crud-phase5";
import { taka } from "@/lib/erp";
import { ScanButton } from "@/components/BarcodeScanner";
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

export type PurchaseEntry = {
  id: string;
  supplier_id: string;
  note: string | null;
  created_at: string;
};

export type SupplierOption = {
  id: string;
  name: string;
};

/**
 * Edit a purchase (0074). Super Admin only — the caller in purchases.tsx
 * hides the button for everyone else, and the RPC refuses anyone without
 * the super_admin role server-side. Supplier/note/date only:
 * total/paid/returned come from the lines and payments and never change
 * here. The date moves the purchase to another Dhaka day in the history
 * filters; the drawer counts for either day are untouched (plan §8
 * risk 2).
 */
export function EditPurchaseDialog({
  purchase,
  suppliers,
  onClose,
  onSaved,
}: {
  purchase: PurchaseEntry | null;
  suppliers: SupplierOption[];
  onClose: () => void;
  onSaved?: () => void;
}) {
  const { t } = useT();
  const qc = useQueryClient();
  const online = useOnline();
  const [f, setF] = useState({ supplier: "", note: "", day: "", reason: "" });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!purchase) return;
    setF({
      supplier: purchase.supplier_id,
      note: purchase.note ?? "",
      day: dhakaDayOf(purchase.created_at),
      reason: "",
    });
  }, [purchase]);

  const dayError = validateCrudDay(f.day);
  const canSave =
    !!purchase && online && !saving && !!f.supplier && !dayError && !!trimmedReason(f.reason);

  async function save() {
    if (!purchase || !canSave) return;
    setSaving(true);
    try {
      await updatePurchase({
        purchase: purchase.id,
        supplier: f.supplier,
        note: f.note.trim(),
        day: f.day || null,
        reason: f.reason,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update the purchase");
      setSaving(false);
      return;
    }
    setSaving(false);
    toast.success(t("Purchase updated"));
    onClose();
    onSaved?.();
    void invalidateAfterCrud(qc);
  }

  return (
    <Dialog
      open={!!purchase}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("Edit purchase")}</DialogTitle>
          <DialogDescription>{t("Only Super Admin can edit or delete entries")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <OfflineNote />
          <div className="space-y-1">
            <Label htmlFor="fcp-pur-supplier">{t("Supplier")}</Label>
            <select
              id="fcp-pur-supplier"
              className="w-full rounded-md border bg-background px-2 py-2"
              value={f.supplier}
              onChange={(e) => setF({ ...f, supplier: e.target.value })}
            >
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-pur-day">{t("Purchase date")}</Label>
            <Input
              id="fcp-pur-day"
              type="date"
              value={f.day}
              onChange={(e) => setF({ ...f, day: e.target.value })}
            />
            {dayError && <p className="text-xs text-destructive">{dayError}</p>}
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-pur-note">{t("Note")}</Label>
            <Input
              id="fcp-pur-note"
              value={f.note}
              onChange={(e) => setF({ ...f, note: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-pur-reason">{t("Reason")} *</Label>
            <Textarea
              id="fcp-pur-reason"
              value={f.reason}
              onChange={(e) => setF({ ...f, reason: e.target.value })}
            />
            {!trimmedReason(f.reason) && (
              <p className="text-xs text-destructive">{t("Reason is required")}</p>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {t(
              "Total, paid and returned never change here — they come from the items and payments.",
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

export type PurchasePaymentEntry = {
  id: string;
  amount: number;
  method: string;
  created_at: string;
};

export type PurchasePaymentTotals = {
  total: number;
  returned: number;
  paid: number;
};

/**
 * Edit one supplier payment (0074). Super Admin only — the caller in
 * purchases.tsx hides the button for everyone else, and the RPC refuses
 * anyone without the super_admin role server-side. The payment row,
 * purchases.paid and the linked 'Purchase payment' cash-book row move
 * together; the new total paid may not pass total − returned (0032's
 * cap). The date moves the payment (and its cash-book row) to another
 * Dhaka day. Reversal rows (negative amounts, 0075 L-7) are never
 * offered for edit.
 */
export function EditPurchasePaymentDialog({
  payment,
  purchase,
  onClose,
  onSaved,
}: {
  payment: PurchasePaymentEntry | null;
  purchase: PurchasePaymentTotals | null;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const { t } = useT();
  const qc = useQueryClient();
  const online = useOnline();
  const [f, setF] = useState({ amount: "", method: "cash", day: "", reason: "" });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!payment) return;
    setF({
      amount: String(Number(payment.amount)),
      method: payment.method,
      day: dhakaDayOf(payment.created_at),
      reason: "",
    });
  }, [payment]);

  const amount = Number(f.amount);
  const amountError = purchase
    ? validatePurchasePaymentAmount(amount, purchase, Number(payment?.amount ?? 0))
    : validateCrudAmount(amount);
  const dayError = validateCrudDay(f.day);
  const canSave =
    !!payment &&
    !!purchase &&
    online &&
    !saving &&
    !amountError &&
    !dayError &&
    !!trimmedReason(f.reason);

  async function save() {
    if (!payment || !purchase || !canSave) return;
    setSaving(true);
    try {
      await updatePurchasePayment({
        payment: payment.id,
        amount,
        method: f.method,
        day: f.day || null,
        reason: f.reason,
        purchase,
        oldAmount: Number(payment.amount),
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update the payment");
      setSaving(false);
      return;
    }
    setSaving(false);
    toast.success(t("Supplier payment updated"));
    onClose();
    onSaved?.();
    void invalidateAfterCrud(qc);
  }

  return (
    <Dialog
      open={!!payment}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("Edit supplier payment")}</DialogTitle>
          <DialogDescription>{t("Only Super Admin can edit or delete entries")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <OfflineNote />
          <div className="space-y-1">
            <Label htmlFor="fcp-pay-amount">{t("Amount")} ৳</Label>
            <Input
              id="fcp-pay-amount"
              type="number"
              min="0.01"
              step="0.01"
              value={f.amount}
              onChange={(e) => setF({ ...f, amount: e.target.value })}
            />
            {amountError && <p className="text-xs text-destructive">{amountError}</p>}
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-pay-method">{t("Method")}</Label>
            <MethodSelect
              id="fcp-pay-method"
              value={f.method}
              onChange={(method) => setF({ ...f, method })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-pay-day">{t("Payment date")}</Label>
            <Input
              id="fcp-pay-day"
              type="date"
              value={f.day}
              onChange={(e) => setF({ ...f, day: e.target.value })}
            />
            {dayError && <p className="text-xs text-destructive">{dayError}</p>}
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-pay-reason">{t("Reason")} *</Label>
            <Textarea
              id="fcp-pay-reason"
              value={f.reason}
              onChange={(e) => setF({ ...f, reason: e.target.value })}
            />
            {!trimmedReason(f.reason) && (
              <p className="text-xs text-destructive">{t("Reason is required")}</p>
            )}
          </div>
          {purchase && payment && (
            <p className="text-xs text-muted-foreground">
              {t("Total paid on this purchase is currently")} ৳
              {Number(purchase.paid).toLocaleString("en-IN")} — {t("after this edit at most")} ৳
              {maxPayableAfterEdit(purchase, Number(payment.amount)).toLocaleString("en-IN")}.
            </p>
          )}
          <Button className="w-full" disabled={!canSave} onClick={() => void save()}>
            {t("Save changes")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export type CashSaleEntry = {
  id: string;
  invoice_no: string;
  subtotal: number;
  discount: number;
  total: number;
  paid: number;
  payment_method: string;
  created_at: string;
};

/**
 * Edit a cash sale (0076). Super Admin only — the caller in sales.tsx
 * hides the button for everyone else, and the RPC refuses anyone
 * without the super_admin role server-side. Discount, method and
 * date: total = subtotal − discount, paid = total, and the single
 * 'Sales' cash-book row moves with the sale (amount, method and
 * date), so the day book follows. The date moves the money to
 * another Dhaka day in the day book; the counted drawer for either
 * day is untouched, so the variance moves with it (plan §8 risk 2).
 * The branch and the invoice number never change.
 */
export function EditCashSaleDialog({
  sale,
  onClose,
  onSaved,
}: {
  sale: CashSaleEntry | null;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const { t } = useT();
  const qc = useQueryClient();
  const online = useOnline();
  const [f, setF] = useState({ discount: "", method: "cash", day: "", reason: "" });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!sale) return;
    setF({
      discount: String(Number(sale.discount)),
      method: sale.payment_method ?? "cash",
      day: dhakaDayOf(sale.created_at),
      reason: "",
    });
  }, [sale]);

  const discount = Number(f.discount);
  const discountError = sale ? validateCashSaleDiscount(discount, Number(sale.subtotal)) : null;
  const dayError = validateCrudDay(f.day);
  const preview =
    sale && !discountError && Number.isFinite(discount)
      ? previewCashSaleEdit(Number(sale.subtotal), discount)
      : null;
  const canSave =
    !!sale &&
    online &&
    !saving &&
    !discountError &&
    !dayError &&
    !!preview &&
    !!trimmedReason(f.reason);

  async function save() {
    if (!sale || !canSave || !preview) return;
    setSaving(true);
    try {
      await updateCashSale({
        sale: sale.id,
        discount,
        method: f.method,
        day: f.day || null,
        reason: f.reason,
        subtotal: Number(sale.subtotal),
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update the sale");
      setSaving(false);
      return;
    }
    setSaving(false);
    toast.success(t("Cash sale updated"));
    onClose();
    onSaved?.();
    void invalidateAfterCrud(qc);
  }

  return (
    <Dialog
      open={!!sale}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t("Edit cash sale")}
            {sale ? ` ${sale.invoice_no}` : ""}
          </DialogTitle>
          <DialogDescription>{t("Only Super Admin can edit or delete entries")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <OfflineNote />
          <div className="space-y-1">
            <Label htmlFor="fcp-sale-discount">{t("Discount")} ৳</Label>
            <Input
              id="fcp-sale-discount"
              type="number"
              min="0"
              step="0.01"
              value={f.discount}
              onChange={(e) => setF({ ...f, discount: e.target.value })}
            />
            {discountError && <p className="text-xs text-destructive">{discountError}</p>}
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-sale-method">{t("Method")}</Label>
            <MethodSelect
              id="fcp-sale-method"
              value={f.method}
              onChange={(method) => setF({ ...f, method })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-sale-day">{t("Sale date")}</Label>
            <Input
              id="fcp-sale-day"
              type="date"
              value={f.day}
              onChange={(e) => setF({ ...f, day: e.target.value })}
            />
            {dayError && <p className="text-xs text-destructive">{dayError}</p>}
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-sale-reason">{t("Reason")} *</Label>
            <Textarea
              id="fcp-sale-reason"
              value={f.reason}
              onChange={(e) => setF({ ...f, reason: e.target.value })}
            />
            {!trimmedReason(f.reason) && (
              <p className="text-xs text-destructive">{t("Reason is required")}</p>
            )}
          </div>
          {sale && preview && (
            <dl className="space-y-1 border-t pt-2 text-xs">
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{t("Subtotal")}</dt>
                <dd className="tabular">{taka(sale.subtotal)}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{t("Total")}</dt>
                <dd className="tabular font-medium">{taka(preview.total)}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{t("Paid")}</dt>
                <dd className="tabular font-medium">{taka(preview.paid)}</dd>
              </div>
            </dl>
          )}
          <p className="text-xs text-muted-foreground">
            {t(
              "The sale and its cash-book entry move to the new date together — the counted cash for either day does not change.",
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

export type CashSaleLine = {
  item_id: string;
  imei: string | null;
  price: number;
  label: string;
};

/**
 * Swap one IMEI on a cash sale (0076). Super Admin only — the caller
 * in sales.tsx hides the button for everyone else, and the RPC
 * refuses anyone without the super_admin role server-side. The old
 * phone goes back in stock (adjustment movement, SWP- voucher), the
 * new phone is sold, the warranty row moves to the new phone, and
 * subtotal/total/paid follow the catalogue price difference with the
 * discount carried over unchanged. The replacement is found by IMEI
 * (typed or scanned) in the same branch and must be in stock.
 */
export function SwapCashSaleItemDialog({
  sale,
  line,
  onClose,
  onSaved,
}: {
  sale: (CashSaleEntry & { branch_id: string }) | null;
  line: CashSaleLine | null;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const { t } = useT();
  const qc = useQueryClient();
  const online = useOnline();
  const [newImei, setNewImei] = useState("");
  const [candidate, setCandidate] = useState<SwapCandidate | null>(null);
  const [oldCandidate, setOldCandidate] = useState<SwapCandidate | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookingUp, setLookingUp] = useState(false);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!sale || !line) {
      setOldCandidate(null);
      setCandidate(null);
      setLookupError(null);
      setNewImei("");
      setReason("");
      return;
    }
    setNewImei("");
    setCandidate(null);
    setLookupError(null);
    setReason("");
    if (line.imei) {
      lookupSwapCandidate(line.imei, sale.branch_id)
        .then(setOldCandidate)
        .catch(() => setOldCandidate(null));
    } else {
      setOldCandidate(null);
    }
  }, [sale, line]);

  async function lookup(imei: string) {
    if (!sale) return;
    const code = imei.trim();
    if (!code) return;
    setLookingUp(true);
    setLookupError(null);
    setCandidate(null);
    try {
      const found = await lookupSwapCandidate(code, sale.branch_id);
      if (!found) {
        setLookupError(t("No phone with this IMEI in this branch"));
      } else if (found.id === line?.item_id) {
        setLookupError(t("The replacement phone is the same as the current one"));
      } else if (found.status !== "in_stock") {
        setLookupError(t("That phone is not in stock"));
      } else {
        setCandidate(found);
      }
    } catch (error) {
      setLookupError(error instanceof Error ? error.message : "Could not look up the phone");
    } finally {
      setLookingUp(false);
    }
  }

  const preview =
    sale && line && candidate && oldCandidate
      ? previewCashSaleItemSwap({
          subtotal: Number(sale.subtotal),
          discount: Number(sale.discount),
          oldListPrice: oldCandidate.listPrice,
          newListPrice: candidate.listPrice,
          otherLinesTotal: Number(sale.total) - Number(line.price),
        })
      : null;
  const canSave =
    !!sale &&
    !!line &&
    !!candidate &&
    !!preview &&
    !preview.error &&
    online &&
    !saving &&
    !!trimmedReason(reason);

  async function save() {
    if (!sale || !line || !candidate || !canSave) return;
    setSaving(true);
    try {
      await updateCashSaleItems({
        sale: sale.id,
        oldItem: line.item_id,
        newItem: candidate.id,
        reason,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not swap the item");
      setSaving(false);
      return;
    }
    setSaving(false);
    toast.success(t("Sale item swapped"));
    onClose();
    onSaved?.();
    void invalidateAfterCrud(qc);
  }

  return (
    <Dialog
      open={!!sale && !!line}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t("Swap sale item")}
            {sale ? ` ${sale.invoice_no}` : ""}
          </DialogTitle>
          <DialogDescription>{t("Only Super Admin can edit or delete entries")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <OfflineNote />
          {line && (
            <p className="text-sm">
              {line.label}{" "}
              <span className="font-mono text-muted-foreground">{line.imei ?? "—"}</span>{" "}
              <span className="tabular text-muted-foreground">{taka(line.price)}</span>
            </p>
          )}
          <div className="space-y-1">
            <Label htmlFor="fcp-swap-imei">{t("New IMEI")}</Label>
            <div className="flex gap-2">
              <Input
                id="fcp-swap-imei"
                className="font-mono"
                value={newImei}
                onChange={(e) => {
                  setNewImei(e.target.value);
                  setCandidate(null);
                  setLookupError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void lookup(newImei);
                }}
              />
              <ScanButton
                label={t("Scan IMEI")}
                onScan={(code) => {
                  setNewImei(code);
                  void lookup(code);
                }}
              />
            </div>
            <div className="flex justify-end">
              <Button
                size="sm"
                variant="outline"
                disabled={!newImei.trim() || lookingUp}
                onClick={() => void lookup(newImei)}
              >
                {lookingUp ? t("Checking…") : t("Check phone")}
              </Button>
            </div>
            {lookupError && <p className="text-xs text-destructive">{lookupError}</p>}
            {candidate && (
              <p className="text-xs">
                {candidate.label}{" "}
                <span className="font-mono text-muted-foreground">{candidate.imei}</span>{" "}
                <span className="tabular">{taka(candidate.listPrice)}</span>
              </p>
            )}
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-swap-reason">{t("Reason")} *</Label>
            <Textarea
              id="fcp-swap-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
            {!trimmedReason(reason) && (
              <p className="text-xs text-destructive">{t("Reason is required")}</p>
            )}
          </div>
          {preview && !preview.error && (
            <dl className="space-y-1 border-t pt-2 text-xs">
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{t("Subtotal")}</dt>
                <dd className="tabular">{taka(preview.newSubtotal)}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{t("Total")}</dt>
                <dd className="tabular font-medium">{taka(preview.newTotal)}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{t("Paid")}</dt>
                <dd className="tabular font-medium">{taka(preview.newPaid)}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{t("New line price")}</dt>
                <dd className="tabular">{taka(preview.newLinePrice)}</dd>
              </div>
            </dl>
          )}
          {preview?.error && <p className="text-xs text-destructive">{preview.error}</p>}
          <p className="text-xs text-muted-foreground">
            {t(
              "The old phone goes back in stock and the warranty moves to the new phone. The discount stays the same — the total moves only by the price difference.",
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

export type PartnerSaleEntry = {
  id: string;
  invoice_no: string;
  subtotal: number;
  down_payment_discount: number;
  total: number;
  paid: number;
  branch_id: string;
  /** finance_cases.status for the sale's single case, when known. */
  caseStatus?: string | null;
};

/**
 * Swap one IMEI on a partner-financed sale (0077). Super Admin only —
 * the caller hides the button for everyone else, and the RPC refuses
 * anyone without the super_admin role server-side. The down payment
 * never moves in a swap (the customer already paid it), so the paid
 * amount stays put and only the subtotal, total and partner
 * receivable follow the price difference. On a settled case the
 * settlement ledger + cash-book rows move to the new receivable too,
 * so the dialog warns and confirms that move explicitly.
 */
export function SwapPartnerSaleItemDialog({
  sale,
  line,
  onClose,
  onSaved,
}: {
  sale: PartnerSaleEntry | null;
  line: CashSaleLine | null;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const { t } = useT();
  const qc = useQueryClient();
  const online = useOnline();
  const [newImei, setNewImei] = useState("");
  const [candidate, setCandidate] = useState<SwapCandidate | null>(null);
  const [oldCandidate, setOldCandidate] = useState<SwapCandidate | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookingUp, setLookingUp] = useState(false);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!sale || !line) {
      setOldCandidate(null);
      setCandidate(null);
      setLookupError(null);
      setNewImei("");
      setReason("");
      return;
    }
    setNewImei("");
    setCandidate(null);
    setLookupError(null);
    setReason("");
    if (line.imei) {
      lookupSwapCandidate(line.imei, sale.branch_id)
        .then(setOldCandidate)
        .catch(() => setOldCandidate(null));
    } else {
      setOldCandidate(null);
    }
  }, [sale, line]);

  async function lookup(imei: string) {
    if (!sale) return;
    const code = imei.trim();
    if (!code) return;
    setLookingUp(true);
    setLookupError(null);
    setCandidate(null);
    try {
      const found = await lookupSwapCandidate(code, sale.branch_id);
      if (!found) {
        setLookupError(t("No phone with this IMEI in this branch"));
      } else if (found.id === line?.item_id) {
        setLookupError(t("The replacement phone is the same as the current one"));
      } else if (found.status !== "in_stock") {
        setLookupError(t("That phone is not in stock"));
      } else {
        setCandidate(found);
      }
    } catch (error) {
      setLookupError(error instanceof Error ? error.message : "Could not look up the phone");
    } finally {
      setLookingUp(false);
    }
  }

  const caseSettled = sale?.caseStatus === "settled";
  const preview =
    sale && line && candidate && oldCandidate
      ? previewPartnerSaleItemSwap({
          // 0106: actual base (total + dp discount), not stored
          // subtotal — see EditPartnerSaleDialog.
          subtotal: Number(sale.total) + Number(sale.down_payment_discount),
          downPaymentDiscount: Number(sale.down_payment_discount),
          baseDownPayment: Number(sale.paid) + Number(sale.down_payment_discount),
          oldListPrice: oldCandidate.listPrice,
          newListPrice: candidate.listPrice,
          otherLinesTotal: Number(sale.total) - Number(line.price),
        })
      : null;
  const canSave =
    !!sale &&
    !!line &&
    !!candidate &&
    !!preview &&
    !preview.error &&
    online &&
    !saving &&
    !!trimmedReason(reason);

  async function save() {
    if (!sale || !line || !candidate || !canSave) return;
    if (
      caseSettled &&
      !window.confirm(
        t(
          "This finance case is already settled. Saving will move its settlement ledger and cash-book rows to the new partner receivable. Continue?",
        ),
      )
    )
      return;
    setSaving(true);
    try {
      await updatePartnerSaleItems({
        sale: sale.id,
        oldItem: line.item_id,
        newItem: candidate.id,
        reason,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not swap the item");
      setSaving(false);
      return;
    }
    setSaving(false);
    toast.success(t("Sale item swapped"));
    onClose();
    onSaved?.();
    void invalidateAfterCrud(qc);
  }

  return (
    <Dialog
      open={!!sale && !!line}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t("Swap sale item")}
            {sale ? ` ${sale.invoice_no}` : ""}
          </DialogTitle>
          <DialogDescription>{t("Only Super Admin can edit or delete entries")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <OfflineNote />
          {caseSettled && (
            <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-sm">
              {t(
                "This finance case is already settled. Saving will move its settlement ledger and cash-book rows to the new partner receivable. The case stays settled.",
              )}
            </p>
          )}
          {line && (
            <p className="text-sm">
              {line.label}{" "}
              <span className="font-mono text-muted-foreground">{line.imei ?? "—"}</span>{" "}
              <span className="tabular text-muted-foreground">{taka(line.price)}</span>
            </p>
          )}
          <div className="space-y-1">
            <Label htmlFor="fcp-partner-swap-imei">{t("New IMEI")}</Label>
            <div className="flex gap-2">
              <Input
                id="fcp-partner-swap-imei"
                className="font-mono"
                value={newImei}
                onChange={(e) => {
                  setNewImei(e.target.value);
                  setCandidate(null);
                  setLookupError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void lookup(newImei);
                }}
              />
              <ScanButton
                label={t("Scan IMEI")}
                onScan={(code) => {
                  setNewImei(code);
                  void lookup(code);
                }}
              />
            </div>
            <div className="flex justify-end">
              <Button
                size="sm"
                variant="outline"
                disabled={!newImei.trim() || lookingUp}
                onClick={() => void lookup(newImei)}
              >
                {lookingUp ? t("Checking…") : t("Check phone")}
              </Button>
            </div>
            {lookupError && <p className="text-xs text-destructive">{lookupError}</p>}
            {candidate && (
              <p className="text-xs">
                {candidate.label}{" "}
                <span className="font-mono text-muted-foreground">{candidate.imei}</span>{" "}
                <span className="tabular">{taka(candidate.listPrice)}</span>
              </p>
            )}
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-partner-swap-reason">{t("Reason")} *</Label>
            <Textarea
              id="fcp-partner-swap-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
            {!trimmedReason(reason) && (
              <p className="text-xs text-destructive">{t("Reason is required")}</p>
            )}
          </div>
          {preview && !preview.error && (
            <dl className="space-y-1 border-t pt-2 text-xs">
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{t("Subtotal")}</dt>
                <dd className="tabular">{taka(preview.newSubtotal)}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{t("Total")}</dt>
                <dd className="tabular font-medium">{taka(preview.newTotal)}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{t("Paid")}</dt>
                <dd className="tabular font-medium">{taka(preview.newPaid)}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{t("Partner receivable")}</dt>
                <dd className="tabular">{taka(preview.newReceivable)}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{t("New line price")}</dt>
                <dd className="tabular">{taka(preview.newLinePrice)}</dd>
              </div>
            </dl>
          )}
          {preview?.error && <p className="text-xs text-destructive">{preview.error}</p>}
          <p className="text-xs text-muted-foreground">
            {t(
              "The old phone goes back in stock and the warranty moves to the new phone. The down payment stays the same — the total and the partner receivable move only by the price difference.",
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

export type KistiPaymentEntry = {
  id: string;
  plan_id: string;
  seq: number;
  amount: number;
  paid_amount: number;
  paid_at: string | null;
  cancelled: boolean;
  planStatus?: string | null;
};

/**
 * Edit one legacy kisti collection (0078). Super Admin only — the
 * caller in installments.tsx hides the button for everyone else, and
 * the RPC refuses anyone without the super_admin role server-side.
 * The collected amount and the cash-book row move together; the plan
 * status is recomputed from the rows (the preview below shows where
 * it lands). The method defaults to "Keep current" — the old
 * pay_installment never wrote one, so legacy rows carry the 'cash'
 * default, and picking one overwrites it. A zero amount is not an edit:
 * use Delete to remove the collection entirely.
 */
export function EditKistiPaymentDialog({
  kisti,
  planInstallments,
  onClose,
  onSaved,
}: {
  kisti: KistiPaymentEntry | null;
  planInstallments: KistiPaymentRow[];
  onClose: () => void;
  onSaved?: () => void;
}) {
  const { t } = useT();
  const qc = useQueryClient();
  const online = useOnline();
  const [f, setF] = useState({ amount: "", method: "", reason: "" });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!kisti) return;
    setF({
      amount: String(Number(kisti.paid_amount)),
      method: "",
      reason: "",
    });
  }, [kisti]);

  const amount = Number(f.amount);
  const amountError = kisti ? validateKistiPaymentAmount(amount, Number(kisti.amount)) : null;
  const preview =
    kisti && !amountError && Number.isFinite(amount)
      ? previewKistiPaymentEdit({
          installments: planInstallments,
          editingId: kisti.id,
          newAmount: amount,
        })
      : null;
  const canSave =
    !!kisti &&
    online &&
    !saving &&
    !amountError &&
    !!preview &&
    !preview.error &&
    !!trimmedReason(f.reason);

  async function save() {
    if (!kisti || !canSave) return;
    setSaving(true);
    try {
      await updateKistiPayment({
        installment: kisti.id,
        amount,
        method: f.method || null,
        reason: f.reason,
        kistiAmount: Number(kisti.amount),
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update the kisti payment");
      setSaving(false);
      return;
    }
    setSaving(false);
    toast.success(t("Kisti payment updated"));
    onClose();
    onSaved?.();
    void invalidateAfterCrud(qc);
  }

  return (
    <Dialog
      open={!!kisti}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t("Edit kisti payment")}
            {kisti ? ` ${kisti.seq}` : ""}
          </DialogTitle>
          <DialogDescription>{t("Only Super Admin can edit or delete entries")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <OfflineNote />
          {kisti && (
            <p className="text-sm">
              {t("Kisti amount")} <span className="tabular font-medium">{taka(kisti.amount)}</span>{" "}
              <span className="text-muted-foreground">
                — {t("currently paid")} {taka(kisti.paid_amount)}
              </span>
            </p>
          )}
          <div className="space-y-1">
            <Label htmlFor="fcp-kisti-amount">{t("Paid amount")} ৳</Label>
            <Input
              id="fcp-kisti-amount"
              type="number"
              min="0.01"
              step="0.01"
              value={f.amount}
              onChange={(e) => setF({ ...f, amount: e.target.value })}
            />
            {amountError && <p className="text-xs text-destructive">{amountError}</p>}
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-kisti-method">{t("Method")}</Label>
            <select
              id="fcp-kisti-method"
              className="w-full rounded-md border bg-background px-2 py-2"
              value={f.method}
              onChange={(e) => setF({ ...f, method: e.target.value })}
            >
              <option value="">{t("Keep current method")}</option>
              {PAYMENT_METHODS.map((m) => (
                <option key={m} value={m}>
                  {methodLabel(m)}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="fcp-kisti-reason">{t("Reason")} *</Label>
            <Textarea
              id="fcp-kisti-reason"
              value={f.reason}
              onChange={(e) => setF({ ...f, reason: e.target.value })}
            />
            {!trimmedReason(f.reason) && (
              <p className="text-xs text-destructive">{t("Reason is required")}</p>
            )}
          </div>
          {kisti && preview && !preview.error && (
            <dl className="space-y-1 border-t pt-2 text-xs">
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{t("Paid after this edit")}</dt>
                <dd className="tabular font-medium">{taka(amount)}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{t("Plan status after this edit")}</dt>
                <dd className="tabular font-medium">
                  {preview.newPlanStatus === "completed" ? t("Paid") : t("Active")}
                </dd>
              </div>
            </dl>
          )}
          {preview?.error && <p className="text-xs text-destructive">{preview.error}</p>}
          <p className="text-xs text-muted-foreground">
            {t(
              "The kisti and its cash-book entry move together — the plan status follows from what is paid. To remove the collection entirely, delete it instead.",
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
