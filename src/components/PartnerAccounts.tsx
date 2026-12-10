import { useQuery } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { taka } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Card } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { fetchAllPages } from "@/lib/paginated-query";
import { methodLabel } from "@/lib/payment-methods";

export type PartnerCaseLike = {
  id?: string;
  amount: number;
  commission: number;
  status: string;
};

export type PartnerLedgerLike = {
  kind: string;
  amount: number;
  case_id?: string | null;
};

/**
 * Partner balance: unpaid sale receivables owed to the showroom by each partner.
 *
 * Before (H-4): owed counted every non-cancelled case (settled cases net of
 * commission) and `received` was the only ledger movement used, so a reversed
 * legacy partial settlement kept showing its old commission as still owed:
 * owed = full amount, received = what actually arrived, `paid` ignored.
 *
 * After (0077, H-4 completed): the reversal `paid` leg is credited back
 * for EVERY case that has one, capped at what was actually received for
 * that case, so a reversal leg can never invent a new receivable. The
 * earlier fix credited it only for `reversed` cases — but a settlement
 * unwound with reverse_finance_settlement (0051) leaves the case
 * `pending` again (commission reset to 0, received = paid), and then
 * the balance showed amount - received instead of the full amount the
 * partner owes again (e.g. a 129,997 case settled for 120,000 and then
 * reversed showed 9,997 owed instead of 129,997). Standalone legacy
 * outgoing rows (case_id NULL) are not business receivables and stay
 * out, as before.
 */
export function partnerBalance(cases: PartnerCaseLike[], ledger: PartnerLedgerLike[]) {
  const owed = cases
    .filter((c) => c.status !== "cancelled" && c.status !== "reversed")
    .reduce(
      (sum, c) => sum + Number(c.amount) - (c.status === "settled" ? Number(c.commission) : 0),
      0,
    );
  const received = ledger
    .filter((entry) => entry.kind === "received")
    .reduce((sum, entry) => sum + Number(entry.amount), 0);
  // 0077 H-4: credit every case's 'paid' leg back, capped at what that
  // case actually received — not just reversed cases. A pending case
  // after a settlement reversal (received = paid) owes its full amount
  // again; a reversed case nets to zero; a settled case has no paid
  // leg, so its credit is zero and the formula is unchanged for it.
  const caseIds = new Set(cases.filter((c) => c.id).map((c) => c.id as string));
  const returnedToPartner = [...caseIds].reduce((sum, caseId) => {
    const receivedForCase = ledger
      .filter((entry) => entry.kind === "received" && entry.case_id === caseId)
      .reduce((s, entry) => s + Number(entry.amount), 0);
    const paidForCase = ledger
      .filter((entry) => entry.kind === "paid" && entry.case_id === caseId)
      .reduce((s, entry) => s + Number(entry.amount), 0);
    return sum + Math.min(paidForCase, receivedForCase);
  }, 0);
  return owed - received + returnedToPartner;
}

export function PartnerAccounts({ branch }: { branch: string }) {
  const { t } = useT();
  const [expanded, setExpanded] = useState<string | null>(null);
  const { data } = useQuery({
    queryKey: ["partner-accounts", branch],
    enabled: !!branch,
    queryFn: async () => {
      let c = supabase.from("finance_cases").select("id, partner_id, amount, commission, status");
      let l = supabase
        .from("finance_partner_ledger")
        .select("*")
        .order("created_at", { ascending: false });
      if (branch !== "all") {
        c = c.eq("branch_id", branch);
        l = l.eq("branch_id", branch);
      }
      const [partners, cases, ledger] = await Promise.all([
        fetchAllPages(supabase.from("finance_partners").select("*").order("name")),
        fetchAllPages(c),
        fetchAllPages(l),
      ]);
      return { partners, cases, ledger };
    },
  });
  const partners = data?.partners ?? [];

  return (
    <Card className="mb-4 p-4">
      <div className="mb-1 font-semibold">Finance partner receivables</div>
      <p className="mb-3 text-xs text-muted-foreground">
        Partner receipts are posted from the linked sale in Finance after the money reaches the
        business bank account. This statement is read-only to prevent duplicate receipts or outgoing
        partner payments.
      </p>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Partner</TableHead>
            <TableHead className="text-right">Received</TableHead>
            <TableHead className="text-right">Partner owes us</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {partners.map((partner) => {
            const cases = (data?.cases ?? []).filter((item) => item.partner_id === partner.id);
            const ledger = (data?.ledger ?? []).filter((item) => item.partner_id === partner.id);
            const received = ledger
              .filter((item) => item.kind === "received")
              .reduce((sum, item) => sum + Number(item.amount), 0);
            const open = expanded === partner.id;
            return (
              <Fragment key={partner.id}>
                <TableRow>
                  <TableCell>
                    <button
                      type="button"
                      className="text-left hover:underline"
                      aria-expanded={open}
                      onClick={() => setExpanded(open ? null : partner.id)}
                    >
                      {partner.name}
                    </button>
                  </TableCell>
                  <TableCell className="text-right tabular">{taka(received)}</TableCell>
                  <TableCell className="text-right tabular font-semibold">
                    {taka(partnerBalance(cases, ledger))}
                  </TableCell>
                </TableRow>
                {open && (
                  <TableRow>
                    <TableCell colSpan={3} className="bg-muted/40">
                      {ledger.length === 0 ? (
                        <span className="text-sm text-muted-foreground">
                          No settlement history with {partner.name} yet.
                        </span>
                      ) : (
                        <div className="space-y-1">
                          <div className="text-xs font-semibold uppercase text-muted-foreground">
                            Settlement statement — {partner.name}
                          </div>
                          {ledger.map((entry) => (
                            <div
                              key={entry.id}
                              className="flex flex-wrap items-center justify-between gap-2 text-sm"
                            >
                              <span>
                                {new Date(entry.created_at).toLocaleString()} ·{" "}
                                {entry.kind === "received"
                                  ? "Received"
                                  : entry.case_id
                                    ? t("Returned to partner")
                                    : // M-16: a 'paid' row WITHOUT case_id is
                                      // genuinely legacy, not a current
                                      // reversal — the pre-0030 partner_payment
                                      // (0019) wrote ledger rows with case_id
                                      // NULL, and its 0030 version always
                                      // raises. No current writer produces a
                                      // case-less 'paid' row (return_sale
                                      // 0047 and reverse_finance_settlement
                                      // 0051 both set case_id), so labelling
                                      // these "Returned to partner" would
                                      // mislabel old outgoing payments as
                                      // today's reversals.
                                      "Legacy outgoing entry"}
                                {entry.note ? ` — ${entry.note}` : ""}
                              </span>
                              <span className="tabular">
                                {entry.kind === "received" ? "+" : "−"} {taka(entry.amount)} (
                                {methodLabel(entry.method ?? "bank")})
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                )}
              </Fragment>
            );
          })}
          {!partners.length && (
            <TableRow>
              <TableCell colSpan={3} className="py-6 text-center text-muted-foreground">
                No finance partners yet — add them on the Finance page.
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </Card>
  );
}
