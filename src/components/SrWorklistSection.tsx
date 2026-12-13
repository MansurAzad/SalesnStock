/**
 * Dealer House 360 final phases — SR worklist UI: today's follow-ups /
 * dues / overdue per SR (RPC sr_worklist), monthly collection targets,
 * commission accruals + payouts (record / SA edit / SA delete), payout
 * voucher print, and a per-SR performance summary (collected this month,
 * target %, due, overdue, commission accrued/paid).
 *
 * Self-contained: shaping is component-local (no dealer-final import) and
 * new tables/RPCs are reached through an untyped Supabase handle, so this
 * compiles before the final-phase migrations/types land. Assumed server
 * contract (integration step), all RPC args prefixed `_`:
 *   RPC sr_worklist(_today) → jsonb, either an array of rows or
 *     { rows|worklist|items: [...] }; row keys are read flexibly
 *     (sr_user_id, retailer/shop name, due/overdue amounts, collected
 *     month, target, commission accrued/paid, next follow-up, …).
 *   RPC set_sr_target(_sr_user_id,_month,_target_amount,_note)
 *   table sr_commission_accruals (existing), sr_commission_payouts
 *   RPC record_sr_commission_payout / update_sr_commission_payout /
 *     delete_sr_commission_payout (SA only for edit/delete)
 * Role gates here only decide which buttons render; RPCs re-check.
 */
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { SupabaseClient } from "@supabase/supabase-js";
import { AlertTriangle, Pencil, Printer, Target, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { taka } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";

const db = supabase as unknown as SupabaseClient;

export type SrWorklistSectionProps = {
  me: { id: string; roles: string[] } | null;
  srName: (id: string) => string;
  approver: boolean;
  reader: boolean;
};

type Row = Record<string, unknown>;
const s = (r: Row | null | undefined, ...keys: string[]): string => {
  for (const k of keys) {
    const v = r?.[k];
    if (v !== null && v !== undefined && String(v) !== "") return String(v);
  }
  return "";
};
const n = (v: unknown): number => {
  const x = Number(v ?? 0);
  return Number.isFinite(x) ? x : 0;
};
const numOf = (r: Row, ...keys: string[]): number => {
  for (const k of keys) if (r[k] !== null && r[k] !== undefined) return n(r[k]);
  return 0;
};
const todayDhaka = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
const fmtDate = (v: string) => (v ? v.slice(0, 10) : "—");
/** Collection progress as a capped percentage; no target → null. */
function targetProgress(collected: number, target: number): number | null {
  if (!target || target <= 0) return null;
  return Math.min(999, Math.round((collected / target) * 100));
}

async function fetchRows(table: string, cap = 5000): Promise<Row[]> {
  const out: Row[] = [];
  for (let from = 0; from < cap; from += 1000) {
    const { data, error } = await db
      .from(table)
      .select("*")
      .order("created_at", { ascending: false })
      .range(from, Math.min(from + 999, cap - 1));
    if (error) throw new Error(error.message);
    const page = (data ?? []) as unknown as Row[];
    out.push(...page);
    if (page.length < 1000) break;
  }
  return out;
}
async function rpc(name: string, args: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw new Error(error.message);
  return data;
}

function escapeHtml(v: string): string {
  return v
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
function openPrintWindow(title: string, body: string): boolean {
  const w = window.open("", "_blank", "width=800,height=900");
  if (!w) return false;
  w.document.write(
    `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
      `<style>body{font-family:system-ui,sans-serif;margin:24px;color:#111}` +
      `table{width:100%;border-collapse:collapse}td,th{border:1px solid #ccc;padding:6px;text-align:left}` +
      `.r{text-align:right}.sign{margin-top:48px;display:flex;justify-content:space-between}` +
      `</style></head><body>${body}</body></html>`,
  );
  w.document.close();
  setTimeout(() => w.print(), 250);
  return true;
}

type WorkRow = {
  raw: Row;
  srId: string;
  retailer: string;
  phone: string;
  brand: string;
  due: number;
  overdue: number;
  overdueDays: number;
  nextFollowUp: string;
  note: string;
  collectedMonth: number;
  target: number;
};
type Payout = {
  raw: Row;
  id: string;
  srId: string;
  amount: number;
  method: string;
  paidOn: string;
  period: string;
  note: string;
};

const METHODS = ["cash", "bank", "bkash", "nagad", "cheque"];

export function SrWorklistSection({ me, srName, approver, reader }: SrWorklistSectionProps) {
  const { t } = useT();
  const qc = useQueryClient();
  const superAdmin = (me?.roles ?? []).includes("super_admin");
  const today = todayDhaka();
  const month = today.slice(0, 7);
  const [busy, setBusy] = useState("");
  const [srFilter, setSrFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [targetOpen, setTargetOpen] = useState(false);
  const [payoutForm, setPayoutForm] = useState<null | { edit: Payout | null }>(null);
  const [deleteOf, setDeleteOf] = useState<Payout | null>(null);

  const workQ = useQuery({
    queryKey: ["sr-worklist", today],
    queryFn: () => rpc("sr_worklist", { _today: today }),
    retry: false,
    enabled: reader,
  });
  const accrualsQ = useQuery({
    queryKey: ["sr-commission-accruals"],
    queryFn: () => fetchRows("sr_commission_accruals"),
    retry: false,
    enabled: reader,
  });
  const payoutsQ = useQuery({
    queryKey: ["sr-commission-payouts"],
    queryFn: () => fetchRows("sr_commission_payouts"),
    retry: false,
    enabled: reader,
  });

  const workRows: WorkRow[] = useMemo(() => {
    const data = workQ.data;
    const list: Row[] = Array.isArray(data)
      ? (data as Row[])
      : Array.isArray((data as Row | null)?.["rows"])
        ? ((data as Row)["rows"] as Row[])
        : Array.isArray((data as Row | null)?.["worklist"])
          ? ((data as Row)["worklist"] as Row[])
          : Array.isArray((data as Row | null)?.["items"])
            ? ((data as Row)["items"] as Row[])
            : [];
    return list.map((raw) => ({
      raw,
      srId: s(raw, "sr_user_id", "sr_id", "user_id"),
      retailer: s(raw, "retailer_name", "shop_name", "retailer", "name"),
      phone: s(raw, "phone", "retailer_phone"),
      brand: s(raw, "brand"),
      due: numOf(raw, "due", "due_amount", "balance", "outstanding"),
      overdue: numOf(raw, "overdue", "overdue_amount"),
      overdueDays: numOf(raw, "overdue_days", "days_overdue", "age_days"),
      nextFollowUp: s(raw, "next_follow_up", "follow_up_date", "due_date"),
      note: s(raw, "note", "last_note", "reason"),
      collectedMonth: numOf(raw, "collected_month", "collected_this_month", "collection_month"),
      target: numOf(raw, "target", "target_amount", "monthly_target"),
    }));
  }, [workQ.data]);

  const accruals = useMemo(() => accrualsQ.data ?? [], [accrualsQ.data]);
  const payouts: Payout[] = useMemo(
    () =>
      (payoutsQ.data ?? []).map((raw) => ({
        raw,
        id: s(raw, "id"),
        srId: s(raw, "sr_user_id", "sr_id", "user_id"),
        amount: numOf(raw, "amount"),
        method: s(raw, "method", "payment_method"),
        paidOn: s(raw, "paid_on", "paid_at", "created_at"),
        period: s(raw, "period", "month"),
        note: s(raw, "note"),
      })),
    [payoutsQ.data],
  );

  const srIds = useMemo(
    () =>
      [
        ...new Set(
          [
            ...workRows.map((r) => r.srId),
            ...accruals.map((r) => s(r, "sr_user_id")),
            ...payouts.map((r) => r.srId),
          ].filter(Boolean),
        ),
      ].sort((a, b) => srName(a).localeCompare(srName(b))),
    [workRows, accruals, payouts, srName],
  );

  const performance = useMemo(
    () =>
      srIds.map((srId) => {
        const rows = workRows.filter((r) => r.srId === srId);
        // collected/target may repeat on every row for an SR — take max.
        const collected = Math.max(0, ...rows.map((r) => r.collectedMonth));
        const target = Math.max(0, ...rows.map((r) => r.target));
        const accrued = accruals
          .filter(
            (r) =>
              s(r, "sr_user_id") === srId &&
              !["reversed", "cancelled", "void", "paid"].includes(s(r, "status")),
          )
          .reduce((a, r) => a + Math.max(0, n(r["amount"]) - n(r["paid_amount"])), 0);
        const paidFromAccruals = accruals
          .filter((r) => s(r, "sr_user_id") === srId)
          .reduce((a, r) => a + n(r["paid_amount"]), 0);
        const paid = Math.max(
          paidFromAccruals,
          payouts.filter((p) => p.srId === srId).reduce((a, p) => a + p.amount, 0),
        );
        return {
          srId,
          collected,
          target,
          pct: targetProgress(collected, target),
          due: rows.reduce((a, r) => a + r.due, 0),
          overdue: rows.reduce((a, r) => a + r.overdue, 0),
          shops: rows.length,
          accrued,
          paid,
        };
      }),
    [srIds, workRows, accruals, payouts],
  );

  const filteredWork = useMemo(() => {
    const q = search.trim().toLowerCase();
    return workRows
      .filter((r) => srFilter === "all" || r.srId === srFilter)
      .filter(
        (r) =>
          !q || [r.retailer, r.phone, r.brand, srName(r.srId)].join(" ").toLowerCase().includes(q),
      )
      .sort((a, b) => b.overdue - a.overdue || b.due - a.due);
  }, [workRows, srFilter, search, srName]);

  const errors = [workQ, accrualsQ, payoutsQ].map((q) => q.error).filter(Boolean) as Error[];

  async function run(key: string, action: () => Promise<unknown>, ok: string) {
    setBusy(key);
    try {
      await action();
      toast.success(t(ok));
      await qc.invalidateQueries({
        predicate: (q) =>
          ["sr-worklist", "sr-commission-accruals", "sr-commission-payouts"].includes(
            String(q.queryKey[0]),
          ),
      });
      return true;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy("");
    }
  }

  function printVoucher(p: Payout) {
    const body =
      `<h1>${escapeHtml(t("Commission payout voucher"))}</h1>` +
      `<table>` +
      `<tr><th>${escapeHtml(t("SR"))}</th><td>${escapeHtml(srName(p.srId))}</td></tr>` +
      `<tr><th>${escapeHtml(t("Amount"))}</th><td class="r">${escapeHtml(taka(p.amount))}</td></tr>` +
      `<tr><th>${escapeHtml(t("Method"))}</th><td>${escapeHtml(t(p.method || "cash"))}</td></tr>` +
      `<tr><th>${escapeHtml(t("Paid on"))}</th><td>${escapeHtml(fmtDate(p.paidOn))}</td></tr>` +
      (p.period
        ? `<tr><th>${escapeHtml(t("Period"))}</th><td>${escapeHtml(p.period)}</td></tr>`
        : "") +
      (p.note ? `<tr><th>${escapeHtml(t("Note"))}</th><td>${escapeHtml(p.note)}</td></tr>` : "") +
      `</table>` +
      `<div class="sign"><span>${escapeHtml(t("Received by"))} ______________</span>` +
      `<span>${escapeHtml(t("Paid by"))} ______________</span></div>`;
    if (!openPrintWindow(t("Commission payout voucher"), body))
      toast.error(t("Allow pop-ups to print"));
  }

  if (!reader) {
    return (
      <Card className="p-4 text-sm text-muted-foreground">
        {t("You do not have access to the SR worklist")}
      </Card>
    );
  }

  const totals = {
    due: performance.reduce((a, r) => a + r.due, 0),
    overdue: performance.reduce((a, r) => a + r.overdue, 0),
    collected: performance.reduce((a, r) => a + r.collected, 0),
    accrued: performance.reduce((a, r) => a + r.accrued, 0),
    paid: performance.reduce((a, r) => a + r.paid, 0),
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={srFilter} onValueChange={setSrFilter}>
          <SelectTrigger className="w-52">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("All SRs")}</SelectItem>
            {srIds.map((id) => (
              <SelectItem key={id} value={id}>
                {srName(id)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          className="min-w-40 flex-1"
          placeholder={t("Search shop, phone, brand…")}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {approver && (
          <>
            <Button variant="outline" onClick={() => setTargetOpen(true)}>
              <Target className="mr-1 h-4 w-4" /> {t("Set target")}
            </Button>
            <Button variant="outline" onClick={() => setPayoutForm({ edit: null })}>
              {t("Record commission payout")}
            </Button>
          </>
        )}
      </div>

      {errors.length > 0 && (
        <Card className="border-amber-400/60 p-3 text-sm">
          <span className="flex items-center gap-2 font-medium">
            <AlertTriangle className="h-4 w-4" /> {t("Some SR data could not be loaded")}
          </span>
          <span className="text-muted-foreground">{errors[0]?.message}</span>
        </Card>
      )}

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
        {(
          [
            [t("Collected this month"), taka(totals.collected)],
            [t("Total due"), taka(totals.due)],
            [t("Overdue"), taka(totals.overdue)],
            [t("Commission accrued"), taka(totals.accrued)],
            [t("Commission paid"), taka(totals.paid)],
          ] as [string, string][]
        ).map(([label, value]) => (
          <Card key={label} className="p-3">
            <div className="text-xs text-muted-foreground">{label}</div>
            <div className="text-lg font-bold">{value}</div>
          </Card>
        ))}
      </div>

      {/* Performance per SR */}
      <Card className="space-y-2 p-3 sm:p-4">
        <h3 className="font-semibold">
          {t("SR performance")} — {month}
        </h3>
        {performance.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("No SR data yet")}</p>
        ) : (
          <>
            <div className="space-y-2 sm:hidden">
              {performance.map((r) => (
                <div key={r.srId} className="rounded-md border p-2 text-sm">
                  <div className="flex items-center justify-between">
                    <span className="font-medium">{srName(r.srId)}</span>
                    <Badge variant="outline">{r.pct === null ? t("No target") : `${r.pct}%`}</Badge>
                  </div>
                  <div className="mt-1 text-muted-foreground">
                    {t("Collected")}: {taka(r.collected)}
                    {r.target > 0 ? ` / ${taka(r.target)}` : ""} · {t("Due")}: {taka(r.due)} ·{" "}
                    {t("Overdue")}: {taka(r.overdue)}
                  </div>
                  <div className="text-muted-foreground">
                    {t("Commission accrued")}: {taka(r.accrued)} · {t("Paid")}: {taka(r.paid)}
                  </div>
                  {r.pct !== null && (
                    <div className="mt-2 h-2 overflow-hidden rounded bg-muted">
                      <div
                        className="h-full bg-primary"
                        style={{ width: `${Math.min(100, r.pct)}%` }}
                      />
                    </div>
                  )}
                </div>
              ))}
            </div>
            <div className="hidden overflow-x-auto sm:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("SR")}</TableHead>
                    <TableHead className="text-right">{t("Collected this month")}</TableHead>
                    <TableHead className="text-right">{t("Target")}</TableHead>
                    <TableHead className="text-right">{t("Target %")}</TableHead>
                    <TableHead className="text-right">{t("Due")}</TableHead>
                    <TableHead className="text-right">{t("Overdue")}</TableHead>
                    <TableHead className="text-right">{t("Commission accrued")}</TableHead>
                    <TableHead className="text-right">{t("Commission paid")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {performance.map((r) => (
                    <TableRow key={r.srId}>
                      <TableCell>{srName(r.srId)}</TableCell>
                      <TableCell className="text-right">{taka(r.collected)}</TableCell>
                      <TableCell className="text-right">
                        {r.target > 0 ? taka(r.target) : "—"}
                      </TableCell>
                      <TableCell className="text-right">
                        {r.pct === null ? "—" : `${r.pct}%`}
                      </TableCell>
                      <TableCell className="text-right">{taka(r.due)}</TableCell>
                      <TableCell className="text-right font-medium text-destructive">
                        {taka(r.overdue)}
                      </TableCell>
                      <TableCell className="text-right">{taka(r.accrued)}</TableCell>
                      <TableCell className="text-right">{taka(r.paid)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </>
        )}
      </Card>

      {/* Today's worklist */}
      <Card className="space-y-2 p-3 sm:p-4">
        <h3 className="font-semibold">
          {t("Today's worklist")} — {today}
        </h3>
        {workQ.isLoading ? (
          <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
        ) : filteredWork.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("Nothing due today")}</p>
        ) : (
          <>
            <div className="space-y-2 sm:hidden">
              {filteredWork.slice(0, 100).map((r, idx) => (
                <div key={idx} className="rounded-md border p-2 text-sm">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-medium">{r.retailer || "—"}</div>
                      <div className="text-muted-foreground">
                        {srName(r.srId)}
                        {r.brand ? ` · ${r.brand}` : ""}
                        {r.phone ? ` · ${r.phone}` : ""}
                      </div>
                    </div>
                    {r.overdue > 0 && <Badge variant="destructive">{t("Overdue")}</Badge>}
                  </div>
                  <div className="mt-1">
                    {t("Due")}: {taka(r.due)}
                    {r.overdue > 0
                      ? ` · ${t("Overdue")}: ${taka(r.overdue)} (${r.overdueDays} ${t("days")})`
                      : ""}
                  </div>
                  {(r.nextFollowUp || r.note) && (
                    <div className="text-muted-foreground">
                      {r.nextFollowUp ? `${t("Follow-up")}: ${fmtDate(r.nextFollowUp)}` : ""}
                      {r.note ? ` · ${r.note}` : ""}
                    </div>
                  )}
                </div>
              ))}
            </div>
            <div className="hidden overflow-x-auto sm:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("SR")}</TableHead>
                    <TableHead>{t("Retailer")}</TableHead>
                    <TableHead>{t("Brand")}</TableHead>
                    <TableHead className="text-right">{t("Due")}</TableHead>
                    <TableHead className="text-right">{t("Overdue")}</TableHead>
                    <TableHead className="text-right">{t("Overdue days")}</TableHead>
                    <TableHead>{t("Follow-up")}</TableHead>
                    <TableHead>{t("Note")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredWork.slice(0, 200).map((r, idx) => (
                    <TableRow key={idx}>
                      <TableCell>{srName(r.srId)}</TableCell>
                      <TableCell>
                        {r.retailer || "—"}
                        {r.phone && <div className="text-xs text-muted-foreground">{r.phone}</div>}
                      </TableCell>
                      <TableCell>{r.brand || "—"}</TableCell>
                      <TableCell className="text-right">{taka(r.due)}</TableCell>
                      <TableCell className="text-right font-medium text-destructive">
                        {r.overdue > 0 ? taka(r.overdue) : "—"}
                      </TableCell>
                      <TableCell className="text-right">{r.overdueDays || "—"}</TableCell>
                      <TableCell>{fmtDate(r.nextFollowUp)}</TableCell>
                      <TableCell>{r.note || "—"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </>
        )}
      </Card>

      {/* Commission accruals */}
      <Card className="space-y-2 p-3 sm:p-4">
        <h3 className="font-semibold">{t("Commission accruals")}</h3>
        {accruals.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("No commission accrued yet")}</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Date")}</TableHead>
                  <TableHead>{t("SR")}</TableHead>
                  <TableHead className="text-right">{t("Base amount")}</TableHead>
                  <TableHead className="text-right">{t("Commission %")}</TableHead>
                  <TableHead className="text-right">{t("Commission")}</TableHead>
                  <TableHead>{t("Status")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {accruals
                  .filter((r) => srFilter === "all" || s(r, "sr_user_id") === srFilter)
                  .slice(0, 100)
                  .map((r) => (
                    <TableRow key={s(r, "id")}>
                      <TableCell>{fmtDate(s(r, "created_at"))}</TableCell>
                      <TableCell>{srName(s(r, "sr_user_id"))}</TableCell>
                      <TableCell className="text-right">{taka(n(r["base_amount"]))}</TableCell>
                      <TableCell className="text-right">{n(r["commission_pct"])}%</TableCell>
                      <TableCell className="text-right font-medium">
                        {taka(n(r["amount"]))}
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline">{t(s(r, "status") || "accrued")}</Badge>
                      </TableCell>
                    </TableRow>
                  ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Card>

      {/* Commission payouts */}
      <Card className="space-y-2 p-3 sm:p-4">
        <h3 className="font-semibold">{t("Commission payouts")}</h3>
        {payouts.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("No commission payout yet")}</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Paid on")}</TableHead>
                  <TableHead>{t("SR")}</TableHead>
                  <TableHead className="text-right">{t("Amount")}</TableHead>
                  <TableHead>{t("Method")}</TableHead>
                  <TableHead>{t("Period")}</TableHead>
                  <TableHead>{t("Note")}</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {payouts
                  .filter((p) => srFilter === "all" || p.srId === srFilter)
                  .slice(0, 100)
                  .map((p) => (
                    <TableRow key={p.id}>
                      <TableCell>{fmtDate(p.paidOn)}</TableCell>
                      <TableCell>{srName(p.srId)}</TableCell>
                      <TableCell className="text-right font-medium">{taka(p.amount)}</TableCell>
                      <TableCell>{t(p.method || "cash")}</TableCell>
                      <TableCell>{p.period || "—"}</TableCell>
                      <TableCell>{p.note || "—"}</TableCell>
                      <TableCell>
                        <div className="flex justify-end gap-1">
                          <Button size="sm" variant="ghost" onClick={() => printVoucher(p)}>
                            <Printer className="h-4 w-4" />
                          </Button>
                          {superAdmin && (
                            <>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => setPayoutForm({ edit: p })}
                              >
                                <Pencil className="h-4 w-4" />
                              </Button>
                              <Button size="sm" variant="ghost" onClick={() => setDeleteOf(p)}>
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Card>

      {targetOpen && (
        <TargetDialog
          srIds={srIds}
          srName={srName}
          month={month}
          busy={busy === "target"}
          onClose={() => setTargetOpen(false)}
          onSave={async (args) => {
            const ok = await run("target", () => rpc("set_sr_target", args), "Target saved");
            if (ok) setTargetOpen(false);
          }}
        />
      )}
      {payoutForm && (
        <PayoutDialog
          edit={payoutForm.edit}
          srIds={srIds}
          srName={srName}
          today={today}
          month={month}
          busy={busy === "payout"}
          onClose={() => setPayoutForm(null)}
          onSave={async (args) => {
            const ok = await run(
              "payout",
              () =>
                payoutForm.edit
                  ? rpc("update_sr_commission_payout", { _id: payoutForm.edit.id, ...args })
                  : rpc("record_sr_commission_payout", args),
              payoutForm.edit ? "Payout updated" : "Payout recorded",
            );
            if (ok) setPayoutForm(null);
          }}
        />
      )}
      {deleteOf && (
        <DeletePayoutDialog
          payout={deleteOf}
          srName={srName}
          busy={busy === "delete-payout"}
          onClose={() => setDeleteOf(null)}
          onSave={async (reason) => {
            const ok = await run(
              "delete-payout",
              () => rpc("delete_sr_commission_payout", { _id: deleteOf.id, _reason: reason }),
              "Payout deleted",
            );
            if (ok) setDeleteOf(null);
          }}
        />
      )}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <Label>{label}</Label>
      {children}
    </div>
  );
}
function SrSelect({
  srIds,
  srName,
  value,
  onChange,
}: {
  srIds: string[];
  srName: (id: string) => string;
  value: string;
  onChange: (v: string) => void;
}) {
  const { t } = useT();
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger>
        <SelectValue placeholder={t("Select SR")} />
      </SelectTrigger>
      <SelectContent>
        {srIds.map((id) => (
          <SelectItem key={id} value={id}>
            {srName(id)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function TargetDialog(props: {
  srIds: string[];
  srName: (id: string) => string;
  month: string;
  busy: boolean;
  onClose: () => void;
  onSave: (args: Record<string, unknown>) => Promise<void>;
}) {
  const { t } = useT();
  const [srId, setSrId] = useState("");
  const [month, setMonth] = useState(props.month);
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("Set SR collection target")}</DialogTitle>
          <DialogDescription>{t("Monthly collection target for the SR")}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t("SR")}>
            <SrSelect srIds={props.srIds} srName={props.srName} value={srId} onChange={setSrId} />
          </Field>
          <Field label={t("Month")}>
            <Input type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
          </Field>
          <Field label={t("Target amount")}>
            <Input
              type="number"
              min="0"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </Field>
        </div>
        <Field label={t("Note")}>
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={props.onClose}>
            {t("Cancel")}
          </Button>
          <Button
            disabled={props.busy || !srId || !month || n(amount) < 0 || amount === ""}
            onClick={() =>
              void props.onSave({
                _sr_user_id: srId,
                _month: month,
                _target_amount: n(amount),
                _note: note.trim() || null,
              })
            }
          >
            {t("Save")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function PayoutDialog(props: {
  edit: Payout | null;
  srIds: string[];
  srName: (id: string) => string;
  today: string;
  month: string;
  busy: boolean;
  onClose: () => void;
  onSave: (args: Record<string, unknown>) => Promise<void>;
}) {
  const { t } = useT();
  const e = props.edit;
  const [f, setF] = useState({
    srId: e?.srId ?? "",
    amount: e ? String(e.amount) : "",
    method: e?.method || "cash",
    paidOn: e ? fmtDate(e.paidOn) : props.today,
    period: e?.period || props.month,
    note: e?.note ?? "",
    reason: "",
  });
  const set = (k: keyof typeof f) => (v: string) => setF((x) => ({ ...x, [k]: v }));
  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {e ? t("Edit commission payout") : t("Record commission payout")}
          </DialogTitle>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t("SR")}>
            <SrSelect
              srIds={props.srIds}
              srName={props.srName}
              value={f.srId}
              onChange={set("srId")}
            />
          </Field>
          <Field label={t("Amount")}>
            <Input
              type="number"
              min="0"
              value={f.amount}
              onChange={(ev) => set("amount")(ev.target.value)}
            />
          </Field>
          <Field label={t("Method")}>
            <Select value={f.method} onValueChange={set("method")}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {METHODS.map((m) => (
                  <SelectItem key={m} value={m}>
                    {t(m)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label={t("Paid on")}>
            <Input type="date" value={f.paidOn} onChange={(ev) => set("paidOn")(ev.target.value)} />
          </Field>
          <Field label={t("Period (month)")}>
            <Input
              type="month"
              value={f.period}
              onChange={(ev) => set("period")(ev.target.value)}
            />
          </Field>
        </div>
        <Field label={t("Note")}>
          <Textarea value={f.note} onChange={(ev) => set("note")(ev.target.value)} />
        </Field>
        {e && (
          <Field label={t("Reason (required)")}>
            <Textarea value={f.reason} onChange={(ev) => set("reason")(ev.target.value)} />
          </Field>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={props.onClose}>
            {t("Cancel")}
          </Button>
          <Button
            disabled={props.busy || !f.srId || n(f.amount) <= 0 || (Boolean(e) && !f.reason.trim())}
            onClick={() =>
              void props.onSave({
                _sr_user_id: f.srId,
                _amount: n(f.amount),
                _method: f.method,
                _paid_on: f.paidOn || null,
                _period: f.period || null,
                _note: f.note.trim() || null,
                ...(e ? { _reason: f.reason.trim() } : {}),
              })
            }
          >
            {t("Save")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function DeletePayoutDialog(props: {
  payout: Payout;
  srName: (id: string) => string;
  busy: boolean;
  onClose: () => void;
  onSave: (reason: string) => Promise<void>;
}) {
  const { t } = useT();
  const [reason, setReason] = useState("");
  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("Delete commission payout")}</DialogTitle>
          <DialogDescription>
            {props.srName(props.payout.srId)} · {taka(props.payout.amount)} ·{" "}
            {fmtDate(props.payout.paidOn)}
          </DialogDescription>
        </DialogHeader>
        <Field label={t("Reason (required)")}>
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={props.onClose}>
            {t("Cancel")}
          </Button>
          <Button
            variant="destructive"
            disabled={props.busy || !reason.trim()}
            onClick={() => void props.onSave(reason.trim())}
          >
            {t("Delete")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
