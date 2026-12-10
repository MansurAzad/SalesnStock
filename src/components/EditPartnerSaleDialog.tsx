import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { SupabaseClient } from "@supabase/supabase-js";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { calculatePartnerFinancing } from "@/lib/partner-financing";
import { taka } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { invalidateMoneyQueries } from "@/lib/query-invalidation";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

// The generated Database type does not include update_partner_financed_sale
// yet (migration 0062), so the typed client's `.rpc()` would reject it at
// compile time. The untyped handle accepts any function name; drop this
// cast after the types are regenerated post-apply. The finance-case read
// below uses the typed client — finance_cases is in the generated type.
const db = supabase as unknown as SupabaseClient;

export type EditablePartnerSale = {
  id: string;
  invoice_no: string;
  subtotal: number;
  paid: number;
  down_payment_discount: number;
  discount_reason: string | null;
};

type FinanceCase = {
  id: string;
  partner_id: string;
  payer_name: string | null;
  ref_no: string | null;
  amount: number;
  status: string;
};

/**
 * Edit a partner-financed sale (0062). Super Admin only — the caller in
 * sales.tsx hides the button for everyone else, and the RPC refuses
 * anyone without the super_admin role server-side.
 *
 * Fields mirror the POS: base down payment (before discount) and the
 * down-payment discount. The preview is computed with the same formula
 * the server uses (partner-financing.ts): the discount is funded by
 * Firoza, so the partner receivable (subtotal minus base down payment)
 * does not move with the discount.
 */
export function EditPartnerSaleDialog({
  sale,
  partners,
  onClose,
}: {
  sale: EditablePartnerSale | null;
  partners: { id: string; name: string; active: boolean }[];
  onClose: () => void;
}) {
  const { t } = useT();
  const qc = useQueryClient();
  const [f, setF] = useState({
    downPayment: "",
    discount: "",
    partner_id: "",
    payer_name: "",
    ref: "",
    reason: "",
  });
  const [financeCase, setFinanceCase] = useState<FinanceCase | null>(null);
  const [caseLoading, setCaseLoading] = useState(false);
  const [caseError, setCaseError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!sale) {
      setFinanceCase(null);
      setCaseError(null);
      return;
    }
    setCaseLoading(true);
    setCaseError(null);
    supabase
      .from("finance_cases")
      .select("id,partner_id,payer_name,ref_no,amount,status")
      .eq("sale_id", sale.id)
      .maybeSingle()
      .then(({ data, error }) => {
        setCaseLoading(false);
        if (error || !data) {
          setCaseError(error?.message ?? "Finance case not found for this sale");
          return;
        }
        setFinanceCase(data);
        setF({
          downPayment: String(Number(sale.paid) + Number(sale.down_payment_discount)),
          discount: String(Number(sale.down_payment_discount)),
          partner_id: data.partner_id,
          payer_name: data.payer_name ?? "",
          ref: data.ref_no ?? "",
          reason: sale.discount_reason ?? "",
        });
      });
  }, [sale]);

  const subtotal = Number(sale?.subtotal ?? 0);
  const baseDP = Number(f.downPayment);
  const discount = Number(f.discount);
  const preview =
    sale && Number.isFinite(baseDP) && Number.isFinite(discount)
      ? (() => {
          try {
            return calculatePartnerFinancing(subtotal, baseDP, discount);
          } catch {
            return null;
          }
        })()
      : null;
  const caseBlocked = !!financeCase && financeCase.status !== "pending";
  const reasonRequired = discount > 0;
  const canSave =
    !!sale &&
    !caseLoading &&
    !caseError &&
    !caseBlocked &&
    !saving &&
    !!preview &&
    !!f.partner_id &&
    !(reasonRequired && !f.reason.trim());

  async function save() {
    if (!sale || !canSave || !preview) return;
    setSaving(true);
    const { error } = await db.rpc("update_partner_financed_sale", {
      _sale: sale.id,
      _down_payment: baseDP,
      _down_payment_discount: discount,
      _partner: f.partner_id,
      _payer_name: f.payer_name.trim() || null,
      _ref: f.ref.trim() || null,
      _discount_reason: f.reason.trim() || null,
    });
    setSaving(false);
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success(t("Partner sale updated"));
    onClose();
    void invalidateMoneyQueries(qc);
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
            {t("Edit partner sale")}
            {sale ? ` ${sale.invoice_no}` : ""}
          </DialogTitle>
          <DialogDescription>
            {t("Only Super Admin can edit a partner-financed sale")}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {caseLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
          {caseError && <p className="text-sm text-destructive">{caseError}</p>}
          {caseBlocked && (
            <p className="text-sm text-destructive">
              {t("This finance case is no longer pending and cannot be edited")}
            </p>
          )}
          <div className="space-y-1">
            <Label>{t("Down payment (before discount)")}</Label>
            <Input
              type="number"
              min="0.01"
              step="0.01"
              value={f.downPayment}
              onChange={(e) => setF({ ...f, downPayment: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <Label>{t("Down-payment discount")}</Label>
            <Input
              type="number"
              min="0"
              step="0.01"
              value={f.discount}
              onChange={(e) => setF({ ...f, discount: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <Label>{t("Finance partner")}</Label>
            <Select value={f.partner_id} onValueChange={(partner_id) => setF({ ...f, partner_id })}>
              <SelectTrigger>
                <SelectValue placeholder={t("Finance partner")} />
              </SelectTrigger>
              <SelectContent>
                {partners
                  .filter((p) => p.active)
                  .map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label>{t("Payer name")}</Label>
            <Input
              value={f.payer_name}
              onChange={(e) => setF({ ...f, payer_name: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <Label>{t("Reference")}</Label>
            <Input value={f.ref} onChange={(e) => setF({ ...f, ref: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label>
              {t("Reason")}
              {reasonRequired ? " *" : ""}
            </Label>
            <Textarea value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} />
          </div>
          {preview && (
            <dl className="space-y-1 border-t pt-2 text-xs">
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{t("Actually received")}</dt>
                <dd className="tabular">{taka(preview.customerDownPayment)}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{t("Total")}</dt>
                <dd className="tabular font-medium">{taka(preview.netSaleTotal)}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{t("Partner receivable")}</dt>
                <dd className="tabular">{taka(preview.partnerReceivable)}</dd>
              </div>
            </dl>
          )}
          <Button className="w-full" disabled={!canSave} onClick={save}>
            {t("Save changes")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
