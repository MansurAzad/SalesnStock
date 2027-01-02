import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { taka, useBranches } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useOnline } from "@/lib/offline";
import { EXPENSE_METHODS, methodLabel } from "@/lib/payment-methods";
import { dhakaDate, dhakaDayEndIso, dhakaDayStartIso } from "@/lib/date";
import {
  askDeleteReason,
  deleteDailyCashRecord,
  deleteHqDeposit,
  invalidateAfterCrud,
} from "@/lib/full-crud-phase1";
import { EditHqDepositDialog, type HqDepositEntry } from "@/components/FullCrudDialogs";
import { dailyCashRow } from "@/lib/daily-cash-row";
import { EntryDateField } from "@/components/EntryDateField";
import { ExportButtons } from "@/components/ListTools";
import { localToday } from "@/lib/date";
import { isFutureEntryDate } from "@/lib/entry-date";

/**
 * The showroom day book (requirement B): the opening till, every bucket of
 * money that came in or went out today, and the count that closes the day.
 *
 * The figures are not added up in the browser. daily_cash_reconciliation reads
 * the same ledger rows the rest of the app writes, buckets them by the Dhaka
 * calendar day, and hands back the closing figure, so what the screen shows is
 * what the database proved.
 */
export function DailyCash({
  branch,
  canWrite,
  isSuperAdmin = false,
  onShowTransactions,
}: {
  branch: string;
  canWrite: boolean;
  /** Phase 1 (0072/0073): deposit Edit/Delete and day-record Delete are Super Admin only. */
  isSuperAdmin?: boolean;
  onShowTransactions?: (day: string) => void;
}) {
  const { t } = useT();
  const qc = useQueryClient();
  const online = useOnline();
  // The day boundary the ledger buckets by is the Dhaka calendar day, so the
  // screen opens on the same day the server is counting.
  const [day, setDay] = useState(() => dhakaDate());
  const [opening, setOpening] = useState("");
  const [counted, setCounted] = useState("");
  const [note, setNote] = useState("");
  const [dep, setDep] = useState({ amount: "", method: "cash", note: "" });
  // Owner-approved 2027-01-02: HQ deposit entry date (Troyee-style,
  // default today) + Excel/PDF export of the deposit list. Nothing
  // else in Daily Cash changes.
  const [depDate, setDepDate] = useState(() => localToday());
  const [depReason, setDepReason] = useState("");
  const { data: branches = [] } = useBranches();
  const branchName = branches.find((b) => b.id === branch)?.name;
  const [editingDeposit, setEditingDeposit] = useState<HqDepositEntry | null>(null);
  // Only copy the saved numbers into the boxes the first time a day loads, so
  // typing is never overwritten by a background refetch.
  const [seeded, setSeeded] = useState("");

  // Phase 1 (0072): the day's HQ deposit rows — the reconciliation only
  // returns the day's total, so the rows themselves are listed here for
  // the Super Admin Edit/Delete buttons.
  const { data: deposits = [] } = useQuery({
    queryKey: ["daily-cash-deposits", branch, day],
    enabled: !!branch && branch !== "all",
    queryFn: async () => {
      const { data, error } = await supabase
        .from("transactions")
        .select("id,amount,method,note,created_at")
        .eq("branch_id", branch)
        .eq("kind", "expense")
        .eq("category", "HQ deposit")
        .gte("created_at", dhakaDayStartIso(day))
        .lte("created_at", dhakaDayEndIso(day))
        .order("created_at", { ascending: false });
      if (error) throw error;
      return data ?? [];
    },
  });

  // Phase 1 (0073): a day's record exists only when somebody saved an
  // opening/counted figure for it — the Delete button shows only then.
  const { data: dayRecord } = useQuery({
    queryKey: ["daily-cash-record", branch, day],
    enabled: !!branch && branch !== "all",
    queryFn: async () => {
      const { data, error } = await supabase
        .from("daily_cash_records")
        .select("branch_id,day")
        .eq("branch_id", branch)
        .eq("day", day)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  const {
    data: s,
    error,
    isFetching,
    fetchStatus,
    refetch,
  } = useQuery({
    queryKey: ["daily-cash", branch, day],
    enabled: !!branch && branch !== "all",
    // The day book is a single-branch money figure, not a list to serve
    // from cache: always attempt the fetch. With the default network
    // mode a browser that reports itself offline pauses the query
    // (fetchStatus "paused", isFetching false, no data, no error) and
    // the card below used to misread that as "no branch chosen" even
    // with a branch selected (live, 2026-12-14).
    networkMode: "always",
    queryFn: async () => {
      const { data, error } = await supabase.rpc("daily_cash_reconciliation", {
        _branch: branch,
        _day: day,
      });
      if (error) throw error;
      // The RPC always returns exactly one row for a branch; an empty
      // result is a failure to surface (with Retry), never a silent
      // "choose a branch". dailyCashRow also reads a single-object
      // result (live 2026-12-14: no [0] on the result) as that row.
      const row = dailyCashRow(data);
      if (!row) throw new Error("The day book came back empty for this branch");
      return row;
    },
  });

  useEffect(() => {
    if (!s) return;
    const key = `${branch}|${day}`;
    if (seeded === key) return;
    setOpening(String(Number(s.opening_cash)));
    setCounted(s.counted_cash === null ? "" : String(Number(s.counted_cash)));
    setSeeded(key);
  }, [s, branch, day, seeded]);

  async function save(confirmed = false) {
    const n = (v: string) => (v.trim() === "" ? null : Number(v));
    const o = n(opening);
    const c = n(counted);
    if (o !== null && (!Number.isFinite(o) || o < 0)) {
      toast.error("Opening cash cannot be negative");
      return;
    }
    if (c !== null && (!Number.isFinite(c) || c < 0)) {
      toast.error("Counted cash cannot be negative");
      return;
    }
    if (o === null && c === null) {
      toast.error("Enter the opening cash, the counted cash, or both");
      return;
    }
    // M-6: the day book shows the computed carry-forward as the opening.
    // A typed opening that differs from it needs an explicit confirmation
    // — a typo here silently moves every later day's closing. The server
    // enforces the same check, so this warning is only the friendly path.
    if (o !== null && !confirmed && s && o !== Number(s.opening_cash)) {
      const ok = window.confirm(
        `Opening cash ${taka(o)} differs from the computed carry-forward ${taka(Number(s.opening_cash))} for ${day}. Save it anyway?`,
      );
      if (!ok) return;
      return save(true);
    }
    const { error } = await supabase.rpc("save_daily_cash_opening", {
      _branch: branch,
      _day: day,
      _opening: o,
      _counted: c,
      _note: note.trim(),
      _confirmed: confirmed,
    });
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Day book saved");
    setNote("");
    setSeeded("");
    qc.invalidateQueries({ queryKey: ["daily-cash"] });
    qc.invalidateQueries({ queryKey: ["transactions"] });
  }

  async function deposit() {
    const amount = Number(dep.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      toast.error("Enter an amount greater than zero");
      return;
    }
    if (isFutureEntryDate(depDate)) {
      toast.error(t("Entry date cannot be in the future"));
      return;
    }
    // Atomic in SQL (0132): a refused date (future, counted day
    // without Super Admin + reason) rolls the deposit back too.
    const { error } = await (
      supabase as unknown as {
        rpc: (
          n: string,
          a: Record<string, unknown>,
        ) => Promise<{ error: { message: string } | null }>;
      }
    ).rpc("record_hq_deposit_dated", {
      _branch: branch,
      _amount: amount,
      _method: dep.method,
      _note: dep.note.trim(),
      _date: depDate,
      _reason: depReason.trim() || null,
    });
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Deposit recorded");
    setDep({ amount: "", method: "cash", note: "" });
    setDepReason("");
    // Show the day the deposit landed in.
    if (depDate !== day) setDay(depDate);
    qc.invalidateQueries({ queryKey: ["daily-cash"] });
    qc.invalidateQueries({ queryKey: ["daily-cash-deposits"] });
    qc.invalidateQueries({ queryKey: ["transactions"] });
  }

  const offlineTitle = online ? undefined : t("Connect to the internet to edit or delete entries");

  // Phase 1 (0072/0073): Super Admin only, online only, reason required —
  // the delete_sale confirm-then-prompt pattern in sales.tsx. The server
  // RPC is the final guard; the button is hidden for everyone else.
  async function deleteDeposit(d: HqDepositEntry) {
    if (!online) {
      toast.error(t("Connect to the internet to edit or delete entries"));
      return;
    }
    const reason = askDeleteReason(
      `${t("Delete this deposit permanently?")} ${taka(Number(d.amount))} — ${methodLabel(d.method ?? "cash")}`,
      "Reason for deleting this deposit?",
    );
    if (!reason) return;
    try {
      await deleteHqDeposit(d.id, reason);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not delete the deposit");
      return;
    }
    toast.success(t("Deposit deleted"));
    void invalidateAfterCrud(qc);
  }

  async function deleteDayRecord() {
    if (!online) {
      toast.error(t("Connect to the internet to edit or delete entries"));
      return;
    }
    const reason = askDeleteReason(
      t(
        "Delete this day's record permanently? The next day's opening will be worked out again from the earlier record.",
      ),
      "Reason for deleting this day's record?",
    );
    if (!reason) return;
    try {
      await deleteDailyCashRecord({ branch, day, reason });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not delete the day record");
      return;
    }
    toast.success(t("Day record deleted"));
    setSeeded("");
    void invalidateAfterCrud(qc);
  }

  // A line that moves no cash is a memo: useful in the day book, but it must
  // not look like part of the till when somebody balances the drawer.
  const line = (label: string, value: number, opts: { memo?: boolean; cash?: boolean } = {}) => (
    <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
      <span className={opts.memo ? "text-muted-foreground" : ""}>{t(label)}</span>
      <span
        className={`tabular ${
          opts.memo ? "text-muted-foreground" : opts.cash ? "font-semibold text-success" : ""
        }`}
      >
        {taka(value)}
      </span>
    </div>
  );

  return (
    <Card className="mb-4 p-4">
      <div className="mb-3 flex flex-wrap items-end gap-2">
        <h2 className="mr-auto text-base font-medium">{t("Daily cash")}</h2>
        <div className="space-y-1">
          <Label className="text-xs" htmlFor="dc-day">
            {t("Date")}
          </Label>
          <Input
            id="dc-day"
            type="date"
            className="w-40"
            value={day}
            onChange={(e) => setDay(e.target.value)}
          />
        </div>
        {onShowTransactions && (
          <Button variant="outline" size="sm" onClick={() => onShowTransactions(day)}>
            {t("View day's entries")}
          </Button>
        )}
        {day !== dhakaDate() && (
          <Button variant="ghost" size="sm" onClick={() => setDay(dhakaDate())}>
            Today
          </Button>
        )}
      </div>
      {error && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          <span className="mr-auto">Could not build the day book: {error.message}</span>
          <Button variant="outline" size="sm" onClick={() => void refetch()}>
            {t("Retry")}
          </Button>
        </div>
      )}
      {!s && !error && (!branch || branch === "all") && (
        <p className="text-sm text-muted-foreground">Choose a branch to see its day book.</p>
      )}
      {!s && !error && !!branch && branch !== "all" && (isFetching || fetchStatus === "paused") && (
        <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
      )}
      {s && (
        <>
          <div className="grid gap-x-6 md:grid-cols-2">
            <div>
              <div className="mb-1 text-xs uppercase text-muted-foreground">{t("Money in")}</div>
              {line("Opening cash", Number(s.opening_cash), { cash: true })}
              {line("Cash sales", Number(s.cash_sales), { cash: true })}
              {line("Bank / card sales", Number(s.bank_card_sales))}
              {line("MFS sales", Number(s.mfs_sales))}
              {/* L-14b: credit_sales sums Σ(total − paid) over
                  sale_type='installment', which includes partner-financed
                  sales — that balance is the partner's, not a customer's
                  kisti. The figure is a memo either way; the label now
                  says what it actually contains. */}
              {line(
                "Sold on credit today, still to collect (kisti + partner receivables)",
                Number(s.credit_sales),
                {
                  memo: true,
                },
              )}
              {line("Kisti collected today", Number(s.collections))}
              {line("of which cash", Number(s.cash_collections), { cash: true })}
              {line("of which bKash / Nagad / Rocket", Number(s.mfs_collections), { memo: true })}
              {line("Other income today", Number(s.other_income))}
              {line("of which cash", Number(s.cash_other_income), { cash: true })}
            </div>
            <div>
              <div className="mb-1 mt-3 text-xs uppercase text-muted-foreground md:mt-6">
                {t("Money out")}
              </div>
              {line("Expenses today", Number(s.expenses))}
              {line("of which cash", Number(s.cash_expenses), { cash: true })}
              {line("Deposited to head office", Number(s.hq_deposits))}
              {line("of which cash", Number(s.cash_deposits), { cash: true })}
              <div className="mt-4 rounded-md border bg-muted/40 p-3">
                <div className="flex items-baseline justify-between">
                  <span className="text-sm">{t("Closing cash")}</span>
                  <span className="font-display text-xl tabular">{taka(s.closing_cash)}</span>
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                  {t("opening + cash sales + cash collected − cash spent − cash deposited")}
                </div>
                <div className="mt-2 flex items-baseline justify-between">
                  <span className="text-sm">{t("Counted in the drawer")}</span>
                  <span className="tabular">
                    {s.counted_cash === null ? "—" : taka(s.counted_cash)}
                  </span>
                </div>
                <div className="mt-1 flex items-baseline justify-between">
                  <span className="text-sm">{t("Variance")}</span>
                  <span
                    className={`tabular ${
                      s.variance !== null && Math.abs(Number(s.variance)) >= 0.005
                        ? "font-semibold text-destructive"
                        : ""
                    }`}
                  >
                    {s.variance === null ? "—" : taka(s.variance)}
                  </span>
                </div>
                <div className="mt-2">
                  {s.balanced ? (
                    <span className="rounded-full bg-success/15 px-2 py-0.5 text-xs font-semibold text-success">
                      {t("Balanced")}
                    </span>
                  ) : (
                    <span className="rounded-full bg-warning/20 px-2 py-0.5 text-xs font-semibold text-accent-foreground">
                      {s.counted_cash === null
                        ? t("Not counted yet")
                        : t("Does not match the drawer")}
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>
          {/* Phase 1 (0072): the day's HQ deposit rows, with Super Admin
              Edit/Delete. The reconciliation above only returns the day's
              total, so the rows are listed here. */}
          <div className="mt-4 border-t pt-3">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <h3 className="mr-auto text-sm font-medium">{t("Deposits to head office today")}</h3>
              <ExportButtons
                title={`${t("HQ deposits")} ${day}`}
                rows={deposits}
                branch={branchName}
                columns={[
                  {
                    header: t("Date"),
                    value: (d) => new Date(d.created_at).toLocaleString(),
                  },
                  { header: t("Amount"), value: (d) => Number(d.amount), total: true },
                  { header: t("Method"), value: (d) => methodLabel(d.method ?? "cash") },
                  { header: t("Note"), value: (d) => d.note ?? "" },
                ]}
              />
              {isSuperAdmin && dayRecord && (
                <Button
                  size="sm"
                  variant="outline"
                  className="text-destructive"
                  disabled={!online}
                  title={offlineTitle}
                  onClick={() => void deleteDayRecord()}
                >
                  {t("Delete day record")}
                </Button>
              )}
            </div>
            {deposits.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {t("No deposits recorded for this day")}
              </p>
            ) : (
              <ul className="space-y-2">
                {deposits.map((d) => (
                  <li
                    key={d.id}
                    className="flex flex-wrap items-center gap-2 rounded-md border p-2 text-sm"
                  >
                    <span className="font-semibold tabular">{taka(Number(d.amount))}</span>
                    <span className="text-muted-foreground">{methodLabel(d.method ?? "cash")}</span>
                    <span className="text-muted-foreground">
                      {new Date(d.created_at).toLocaleTimeString()}
                    </span>
                    {d.note && (
                      <span
                        className="min-w-0 flex-1 truncate text-muted-foreground"
                        title={d.note}
                      >
                        {d.note}
                      </span>
                    )}
                    {isSuperAdmin && (
                      <span className="ml-auto flex gap-1">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!online}
                          title={offlineTitle}
                          onClick={() => setEditingDeposit(d)}
                        >
                          {t("Edit")}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          className="text-destructive"
                          disabled={!online}
                          title={offlineTitle}
                          onClick={() => void deleteDeposit(d)}
                        >
                          {t("Delete")}
                        </Button>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <EditHqDepositDialog deposit={editingDeposit} onClose={() => setEditingDeposit(null)} />
          {canWrite && (
            <div className="mt-4 grid gap-2 border-t pt-4 md:grid-cols-4">
              <div className="space-y-1">
                <Label className="text-xs" htmlFor="dc-opening">
                  {t("Opening cash")}
                </Label>
                <Input
                  id="dc-opening"
                  type="number"
                  min={0}
                  step="0.01"
                  value={opening}
                  onChange={(e) => setOpening(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs" htmlFor="dc-counted">
                  {t("Counted cash at close")}
                </Label>
                <Input
                  id="dc-counted"
                  type="number"
                  min={0}
                  step="0.01"
                  value={counted}
                  onChange={(e) => setCounted(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs" htmlFor="dc-note">
                  {t("Note")}
                </Label>
                <Input
                  id="dc-note"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder={t("Any explanation of a difference")}
                />
              </div>
              <div className="flex items-end">
                <Button className="w-full" onClick={() => save()}>
                  {t("Save day book")}
                </Button>
              </div>
              <div className="md:col-span-2">
                <EntryDateField
                  id="dc-dep-date"
                  value={depDate}
                  onChange={setDepDate}
                  reason={depReason}
                  onReasonChange={setDepReason}
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs" htmlFor="dc-dep-amount">
                  {t("Deposit to head office")}
                </Label>
                <Input
                  id="dc-dep-amount"
                  type="number"
                  min={0}
                  step="0.01"
                  value={dep.amount}
                  onChange={(e) => setDep({ ...dep, amount: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs" htmlFor="dc-dep-method">
                  {t("Method")}
                </Label>
                <select
                  id="dc-dep-method"
                  className="w-full rounded-md border bg-background px-2 py-2"
                  value={dep.method}
                  onChange={(e) => setDep({ ...dep, method: e.target.value })}
                >
                  {EXPENSE_METHODS.map((m) => (
                    <option key={m} value={m}>
                      {methodLabel(m)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <Label className="text-xs" htmlFor="dc-dep-note">
                  {t("Note")}
                </Label>
                <Input
                  id="dc-dep-note"
                  value={dep.note}
                  onChange={(e) => setDep({ ...dep, note: e.target.value })}
                  placeholder={t("Slip or reference")}
                />
              </div>
              <div className="flex items-end">
                <Button
                  className="w-full"
                  variant="outline"
                  onClick={deposit}
                  disabled={!(Number(dep.amount) > 0)}
                >
                  {t("Record deposit")}
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </Card>
  );
}
