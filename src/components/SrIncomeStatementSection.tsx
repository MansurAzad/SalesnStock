/**
 * 0113 — unified SR income statement: retailer-collection commission
 * + policy SR incentive (direct brand vs via dealer house) + payouts
 * in ONE statement per SR, with payable ageing, print / Excel /
 * WhatsApp text. Data comes from sr_income_statement() (SECURITY
 * DEFINER, role-checked server-side: the SR themself, Super Admin,
 * Dealer Admin, Dealer Manager, Accountant — never a branch manager
 * or another SR).
 */
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { SupabaseClient } from "@supabase/supabase-js";
import { Download, MessageCircle, Printer } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { taka } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { downloadXlsx } from "@/lib/xlsx";
import {
  canReadSrStatement,
  normalizeSrStatement,
  srStatementExcelRows,
  srStatementWhatsAppText,
  type SrIncomeStatement,
} from "@/lib/dealer-accounting-0113";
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

const db = supabase as unknown as SupabaseClient;
const dhakaToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
const monthStart = () => `${dhakaToday().slice(0, 8)}01`;

function escapeHtml(v: string): string {
  return v
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function SrIncomeStatementSection(props: {
  me: { id: string; roles: string[] } | null;
  srUsers: { id: string; full_name: string | null; email: string | null }[];
}) {
  const { t } = useT();
  const roles = props.me?.roles ?? [];
  const isSr = roles.includes("sr");
  const [srId, setSrId] = useState("");
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(dhakaToday());
  const effectiveSr = isSr && props.me ? props.me.id : srId;
  const allowed =
    effectiveSr !== "" && canReadSrStatement(roles, props.me?.id ?? null, effectiveSr);

  const q = useQuery({
    queryKey: ["sr-income-statement", effectiveSr, from, to],
    enabled: allowed,
    retry: false,
    queryFn: async (): Promise<SrIncomeStatement> => {
      const { data, error } = await db.rpc("sr_income_statement", {
        _sr: effectiveSr,
        _from: from || null,
        _to: to || null,
      });
      if (error) throw new Error(error.message);
      return normalizeSrStatement(data);
    },
  });
  const s = q.data;

  const summaryRows = useMemo(
    () =>
      s
        ? [
            {
              label: "Retailer collection commission",
              earned: s.commission.accrued,
              paid: s.commission.paid,
              payable: s.commission.payable,
            },
            {
              label: "Policy incentive via dealer house",
              earned: s.policy_via.accrued,
              paid: s.policy_via.paid,
              payable: s.policy_via.payable,
            },
            {
              label: "Policy incentive direct from brand",
              earned: s.policy_direct.accrued,
              paid: s.policy_direct.paid_by_brand,
              payable: s.policy_direct.payable_by_brand,
            },
          ]
        : [],
    [s],
  );

  if (!props.me) return null;
  const readerRole = roles.some((r) =>
    ["super_admin", "dealer_admin", "dealer_manager", "accountant"].includes(r),
  );
  if (!isSr && !readerRole) return null;

  function printStatement() {
    if (!s) return;
    const rows = summaryRows
      .map(
        (r) =>
          `<tr><td>${escapeHtml(t(r.label))}</td><td class="r">${taka(r.earned)}</td>` +
          `<td class="r">${taka(r.paid)}</td><td class="r">${taka(r.payable)}</td></tr>`,
      )
      .join("");
    const lines = s.lines
      .map(
        (l) =>
          `<tr><td>${escapeHtml(l.date)}</td><td>${escapeHtml(l.label)}</td>` +
          `<td class="r">${taka(l.amount)}</td><td class="r">${taka(l.paid)}</td>` +
          `<td class="r">${taka(l.payable)}</td></tr>`,
      )
      .join("");
    const w = window.open("", "_blank", "width=900,height=900");
    if (!w) return;
    w.document.write(
      `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(t("SR income statement"))}</title>` +
        `<style>body{font-family:system-ui,sans-serif;margin:24px;color:#111}` +
        `table{width:100%;border-collapse:collapse;margin:8px 0 20px}` +
        `td,th{border:1px solid #ccc;padding:5px 7px;text-align:left;font-size:13px}` +
        `.r{text-align:right}</style></head><body>` +
        `<h2>${escapeHtml(t("SR income statement"))} — ${escapeHtml(s.sr.name)}</h2>` +
        `<p>${escapeHtml(s.from)} — ${escapeHtml(s.to)}</p>` +
        `<table><tr><th>${escapeHtml(t("Section"))}</th><th>${escapeHtml(t("Earned"))}</th>` +
        `<th>${escapeHtml(t("Paid"))}</th><th>${escapeHtml(t("Payable"))}</th></tr>${rows}` +
        `<tr><td><b>${escapeHtml(t("Total earned"))}</b></td><td class="r"><b>${taka(s.totals.earned)}</b></td>` +
        `<td class="r"><b>${taka(s.totals.paid_in_period)}</b></td>` +
        `<td class="r"><b>${taka(s.payable_as_of.total)}</b></td></tr></table>` +
        `<p>${escapeHtml(t("Payable ageing"))}: 0–30 ${taka(s.ageing.d0_30)} · ` +
        `31–60 ${taka(s.ageing.d31_60)} · 61–90 ${taka(s.ageing.d61_90)} · ` +
        `90+ ${taka(s.ageing.d90_plus)}</p>` +
        `<table><tr><th>${escapeHtml(t("Date"))}</th><th>${escapeHtml(t("Details"))}</th>` +
        `<th>${escapeHtml(t("Amount"))}</th><th>${escapeHtml(t("Paid"))}</th>` +
        `<th>${escapeHtml(t("Payable"))}</th></tr>${lines}</table>` +
        `</body></html>`,
    );
    w.document.close();
    setTimeout(() => w.print(), 250);
  }

  return (
    <Card className="space-y-3 p-3 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{t("SR income statement")}</h3>
        <Badge variant="outline">{t("Commission + policy incentive in one statement")}</Badge>
      </div>
      <p className="text-sm text-muted-foreground">
        {t(
          "Collection commission and policy incentive together. Direct-brand incentive is paid by the brand; via-dealer-house incentive is payable by the dealer house.",
        )}
      </p>
      <div className="grid gap-3 sm:grid-cols-3">
        {!isSr && (
          <div className="space-y-1">
            <Label>{t("SR")}</Label>
            <Select value={srId} onValueChange={setSrId}>
              <SelectTrigger>
                <SelectValue placeholder={t("Select SR")} />
              </SelectTrigger>
              <SelectContent>
                {props.srUsers.map((u) => (
                  <SelectItem key={u.id} value={u.id}>
                    {u.full_name || u.email || u.id.slice(0, 8)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <div className="space-y-1">
          <Label>{t("From date")}</Label>
          <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label>{t("To date")}</Label>
          <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
      </div>

      {!effectiveSr ? (
        <p className="text-sm text-muted-foreground">{t("Select an SR to see the statement.")}</p>
      ) : q.isLoading ? (
        <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
      ) : q.error ? (
        <p className="text-sm text-destructive">
          {q.error instanceof Error ? q.error.message : String(q.error)}
        </p>
      ) : s ? (
        <>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Section")}</TableHead>
                  <TableHead className="text-right">{t("Earned")}</TableHead>
                  <TableHead className="text-right">{t("Paid")}</TableHead>
                  <TableHead className="text-right">{t("Payable")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {summaryRows.map((r) => (
                  <TableRow key={r.label}>
                    <TableCell>{t(r.label)}</TableCell>
                    <TableCell className="text-right">{taka(r.earned)}</TableCell>
                    <TableCell className="text-right">{taka(r.paid)}</TableCell>
                    <TableCell className="text-right font-medium">{taka(r.payable)}</TableCell>
                  </TableRow>
                ))}
                <TableRow>
                  <TableCell className="font-semibold">{t("Total earned")}</TableCell>
                  <TableCell className="text-right font-semibold">
                    {taka(s.totals.earned)}
                  </TableCell>
                  <TableCell className="text-right font-semibold">
                    {taka(s.totals.paid_in_period)}
                  </TableCell>
                  <TableCell className="text-right font-semibold">
                    {taka(s.payable_as_of.total)}
                  </TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </div>
          <div className="grid gap-2 text-sm sm:grid-cols-2">
            <p>
              {t("Brand received (via dealer house)")}: <b>{taka(s.policy_via.brand_received)}</b> ·{" "}
              {t("Claim submitted")}: <b>{taka(s.policy_via.claim_submitted)}</b>
            </p>
            <p>
              {t("Payable ageing")}: 0–30 {taka(s.ageing.d0_30)} · 31–60 {taka(s.ageing.d31_60)} ·
              61–90 {taka(s.ageing.d61_90)} · 90+ {taka(s.ageing.d90_plus)}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={printStatement}>
              <Printer className="mr-1 h-4 w-4" /> {t("Print")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                downloadXlsx(
                  [
                    {
                      name: "SR income statement",
                      rows: srStatementExcelRows(s),
                      widths: [22, 18, 34, 16, 16, 16, 14],
                    },
                  ],
                  `sr-income-statement-${s.from}-${s.to}.xlsx`,
                )
              }
            >
              <Download className="mr-1 h-4 w-4" /> {t("Excel")}
            </Button>
            <Button size="sm" variant="outline" asChild>
              <a
                href={`https://wa.me/?text=${encodeURIComponent(srStatementWhatsAppText(s, taka))}`}
                target="_blank"
                rel="noreferrer"
              >
                <MessageCircle className="mr-1 h-4 w-4" /> {t("WhatsApp")}
              </a>
            </Button>
          </div>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Date")}</TableHead>
                  <TableHead>{t("Details")}</TableHead>
                  <TableHead className="text-right">{t("Amount")}</TableHead>
                  <TableHead className="text-right">{t("Paid")}</TableHead>
                  <TableHead className="text-right">{t("Payable")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {s.lines.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={5} className="text-muted-foreground">
                      {t("No income in this period.")}
                    </TableCell>
                  </TableRow>
                ) : (
                  s.lines.map((l, i) => (
                    <TableRow key={`${l.date}-${l.kind}-${i}`}>
                      <TableCell>{l.date}</TableCell>
                      <TableCell>
                        {l.label} <Badge variant="outline">{t(l.status)}</Badge>
                      </TableCell>
                      <TableCell className="text-right">{taka(l.amount)}</TableCell>
                      <TableCell className="text-right">{taka(l.paid)}</TableCell>
                      <TableCell className="text-right">{taka(l.payable)}</TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </>
      ) : null}
    </Card>
  );
}
