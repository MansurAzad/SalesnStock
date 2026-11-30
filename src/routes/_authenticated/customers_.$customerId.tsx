import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { PageHeader } from "@/components/BranchPicker";
import { taka, useBranches, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { fetchAllPages } from "@/lib/paginated-query";
import { localToday } from "@/lib/date";
import { COLLECTION_METHODS, methodLabel } from "@/lib/payment-methods";
import { enqueue, isNetworkError } from "@/lib/offline";

export const Route = createFileRoute("/_authenticated/customers_/$customerId")({
  head: () => ({ meta: [{ title: "Customer — Dealer ERP" }] }),
  component: CustomerDetail,
});

function CustomerDetail() {
  const { customerId } = Route.useParams();
  const { t } = useT();
  const { data: me } = useMe();
  const qc = useQueryClient();
  const { data: branches = [] } = useBranches();
  const [notes, setNotes] = useState<string | null>(null);
  const [savingNotes, setSavingNotes] = useState(false);
  const [collectAmounts, setCollectAmounts] = useState<Record<string, string>>({});
  // The day book splits the drawer from the wallet, so a collection has to say
  // which one the money arrived in.
  const [collectMethods, setCollectMethods] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [reminderChannel, setReminderChannel] = useState<string | null>(null);
  const [smsConsent, setSmsConsent] = useState<boolean | null>(null);
  const [telegramConsent, setTelegramConsent] = useState<boolean | null>(null);
  const [emailConsent, setEmailConsent] = useState<boolean | null>(null);
  const [telegramChatId, setTelegramChatId] = useState<string | null>(null);
  const [reminderEmail, setReminderEmail] = useState<string | null>(null);
  const [consentSource, setConsentSource] = useState<string | null>(null);
  const [savingReminderPreferences, setSavingReminderPreferences] = useState(false);
  const [followUpInstallment, setFollowUpInstallment] = useState("");
  const [followUpChannel, setFollowUpChannel] = useState("phone");
  const [followUpOutcome, setFollowUpOutcome] = useState("reached");
  const [followUpNote, setFollowUpNote] = useState("");
  const [savingFollowUp, setSavingFollowUp] = useState(false);

  useEffect(() => {
    setReminderChannel(null);
    setSmsConsent(null);
    setTelegramConsent(null);
    setEmailConsent(null);
    setTelegramChatId(null);
    setReminderEmail(null);
    setConsentSource(null);
    setFollowUpInstallment("");
    setFollowUpChannel("phone");
    setFollowUpOutcome("reached");
    setFollowUpNote("");
  }, [customerId]);

  const { data, error } = useQuery({
    queryKey: ["customer", customerId],
    enabled: !!customerId,
    queryFn: async () => {
      const [cust, sales] = await Promise.all([
        supabase.from("customers").select("*").eq("id", customerId).maybeSingle(),
        fetchAllPages(
          supabase
            .from("sales")
            .select("*")
            .eq("customer_id", customerId)
            .order("created_at", { ascending: false }),
        ),
      ]);
      const plans = await fetchAllPages(
        supabase.from("installment_plans").select("*").eq("customer_id", customerId),
      );
      const insts = plans.length
        ? await fetchAllPages(
            supabase
              .from("installments")
              .select("*")
              .in(
                "plan_id",
                plans.map((p) => p.id),
              ),
          )
        : [];
      const [preference, consentHistory, followUps, reminders] = await Promise.all([
        supabase
          .from("due_reminder_preferences")
          .select("*")
          .eq("customer_id", customerId)
          .maybeSingle(),
        fetchAllPages(
          supabase
            .from("due_reminder_consent_events")
            .select("*")
            .eq("customer_id", customerId)
            .order("created_at", { ascending: false }),
        ),
        fetchAllPages(
          supabase
            .from("due_follow_ups")
            .select("*")
            .eq("customer_id", customerId)
            .order("created_at", { ascending: false }),
        ),
        fetchAllPages(
          supabase
            .from("due_reminders")
            .select("*")
            .eq("customer_id", customerId)
            .order("scheduled_for", { ascending: false }),
        ),
      ]);
      if (preference.error) throw preference.error;
      const attempts = reminders.length
        ? await fetchAllPages(
            supabase
              .from("due_reminder_attempts")
              .select("*")
              .in(
                "reminder_id",
                reminders.map((reminder) => reminder.id),
              )
              .order("started_at", { ascending: false }),
          )
        : [];
      return {
        customer: cust.data,
        sales,
        plans,
        installments: insts,
        reminderPreference: preference.data,
        consentHistory,
        followUps,
        reminders,
        reminderAttempts: attempts,
      };
    },
  });

  const customer = data?.customer ?? null;
  const sales = data?.sales ?? [];
  const plans = data?.plans ?? [];
  const installments = data?.installments ?? [];
  const reminderPreference = data?.reminderPreference ?? null;
  const consentHistory = data?.consentHistory ?? [];
  const followUps = data?.followUps ?? [];
  const reminders = data?.reminders ?? [];
  const reminderAttempts = data?.reminderAttempts ?? [];
  const bname = (id: string) => branches.find((b) => b.id === id)?.name ?? "";

  const totalBought = sales
    .filter((s) => s.status !== "returned")
    .reduce((a, s) => a + Number(s.total), 0);
  const totalPaid = sales
    .filter((s) => s.status !== "returned")
    .reduce((a, s) => a + Number(s.paid), 0);
  const kistiPaid = installments
    .filter((i) => !i.cancelled)
    .reduce((a, i) => a + Number(i.paid_amount), 0);
  const kistiDue = installments
    .filter((i) => !i.cancelled)
    .reduce((a, i) => a + Math.max(0, Number(i.amount) - Number(i.paid_amount)), 0);
  const overdue = installments
    .filter(
      (i) => !i.cancelled && i.due_date < localToday() && Number(i.paid_amount) < Number(i.amount),
    )
    .reduce((a, i) => a + (Number(i.amount) - Number(i.paid_amount)), 0);
  const outstanding = Math.max(0, totalBought - totalPaid - kistiPaid);

  const canEdit =
    !!me &&
    !!customer &&
    (me.canWriteHq ||
      (me.branch_id === customer.branch_id &&
        me.roles.some((r) => ["branch_manager", "sales", "accountant"].includes(r))));

  async function collect(installmentId: string, amount: number, method: string) {
    if (!(amount > 0)) {
      toast.error("Enter an amount greater than zero");
      return;
    }
    if (busy) return;
    setBusy(true);
    const offline = async () => {
      await enqueue(
        "kisti",
        { inst: installmentId, amount, method },
        `Kisti ${taka(amount)}`,
        me?.id,
      );
      toast.success("Offline — collection saved and will sync when internet returns");
    };
    try {
      if (!navigator.onLine) {
        await offline();
        return;
      }
      const { error: e } = await supabase.rpc("pay_installment", {
        _inst: installmentId,
        _amount: amount,
        _method: method,
      });
      if (e && isNetworkError(e)) {
        await offline();
        return;
      }
      if (e) {
        toast.error(e.message);
        return;
      }
      toast.success(`${taka(amount)} collected`);
      setCollectAmounts((prev) => ({ ...prev, [installmentId]: "" }));
      qc.invalidateQueries({ queryKey: ["customer", customerId] });
      qc.invalidateQueries({ queryKey: ["installments"] });
    } finally {
      setBusy(false);
    }
  }

  async function saveNotes() {
    if (!customer) return;
    setSavingNotes(true);
    const { error: e } = await supabase
      .from("customers")
      .update({ notes: notes?.trim() || null })
      .eq("id", customer.id);
    setSavingNotes(false);
    if (e) {
      toast.error(e.message);
      return;
    }
    toast.success("Note saved");
    qc.invalidateQueries({ queryKey: ["customer", customerId] });
  }

  async function saveReminderPreferences() {
    if (!customer || savingReminderPreferences) return;
    setSavingReminderPreferences(true);
    const { error: saveError } = await supabase.rpc("set_due_reminder_preferences", {
      _customer: customer.id,
      _preferred_channel: reminderChannel ?? reminderPreference?.preferred_channel ?? "none",
      _sms_consent: smsConsent ?? reminderPreference?.sms_consent ?? false,
      _telegram_consent: telegramConsent ?? reminderPreference?.telegram_consent ?? false,
      _email_consent: emailConsent ?? reminderPreference?.email_consent ?? false,
      _telegram_chat_id: telegramChatId ?? reminderPreference?.telegram_chat_id ?? null,
      _email_address: reminderEmail ?? reminderPreference?.email_address ?? null,
      _consent_source: consentSource ?? reminderPreference?.consent_source ?? "staff_recorded",
    });
    setSavingReminderPreferences(false);
    if (saveError) {
      toast.error(saveError.message);
      return;
    }
    toast.success("Reminder preferences saved");
    qc.invalidateQueries({ queryKey: ["customer", customerId] });
  }

  async function recordFollowUp() {
    if (!followUpInstallment || !followUpNote.trim() || savingFollowUp) {
      toast.error("Choose an installment and enter a follow-up note");
      return;
    }
    setSavingFollowUp(true);
    const { error: followUpError } = await supabase.rpc("record_installment_follow_up", {
      _installment: followUpInstallment,
      _contact_channel: followUpChannel,
      _outcome: followUpOutcome,
      _note: followUpNote.trim(),
    });
    setSavingFollowUp(false);
    if (followUpError) {
      toast.error(followUpError.message);
      return;
    }
    setFollowUpNote("");
    toast.success("Follow-up recorded");
    qc.invalidateQueries({ queryKey: ["customer", customerId] });
  }

  if (error) {
    return (
      <div>
        <PageHeader title={t("Customers")} />
        <p className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          Could not load this customer: {error.message}
        </p>
      </div>
    );
  }

  if (!customer) {
    return (
      <div>
        <PageHeader title={t("Customers")} />
        <p className="p-6 text-sm text-muted-foreground">This customer does not exist any more.</p>
      </div>
    );
  }

  return (
    <div>
      <PageHeader title={customer.name}>
        <Link to="/customers" className="text-sm text-primary hover:underline">
          ← {t("Customers")}
        </Link>
      </PageHeader>

      <div className="mb-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="p-5">
          <div className="text-xs uppercase text-muted-foreground">Total bought</div>
          <div className="mt-1 font-display text-2xl tabular">{taka(totalBought)}</div>
        </Card>
        <Card className="p-5">
          <div className="text-xs uppercase text-muted-foreground">Paid so far</div>
          <div className="mt-1 font-display text-2xl text-success tabular">
            {taka(totalPaid + kistiPaid)}
          </div>
        </Card>
        <Card className="p-5">
          <div className="text-xs uppercase text-muted-foreground">Outstanding</div>
          <div
            className={`mt-1 font-display text-2xl tabular ${outstanding > 0 ? "text-destructive" : ""}`}
          >
            {taka(outstanding)}
          </div>
        </Card>
        <Card className="p-5">
          <div className="text-xs uppercase text-muted-foreground">Overdue kisti</div>
          <div
            className={`mt-1 font-display text-2xl tabular ${overdue > 0 ? "text-destructive" : ""}`}
          >
            {taka(overdue)}
          </div>
        </Card>
      </div>

      <Card className="mb-4 p-5">
        <div className="mb-3 font-semibold">Details</div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <div className="text-xs uppercase text-muted-foreground">{t("Name")}</div>
            <div className="font-medium">{customer.name}</div>
          </div>
          <div>
            <div className="text-xs uppercase text-muted-foreground">{t("Phone")}</div>
            <div className="font-medium tabular">{customer.phone}</div>
          </div>
          <div>
            <div className="text-xs uppercase text-muted-foreground">NID</div>
            <div className="font-medium">{customer.nid || "—"}</div>
          </div>
          <div>
            <div className="text-xs uppercase text-muted-foreground">{t("Branch")}</div>
            <div className="font-medium">{bname(customer.branch_id)}</div>
          </div>
        </div>
        <div className="mt-3">
          <div className="text-xs uppercase text-muted-foreground">{t("Address")}</div>
          <div className="font-medium">{customer.address || "—"}</div>
        </div>
        <div className="mt-3">
          <Label className="text-xs" htmlFor="cust-notes">
            Notes
          </Label>
          <div className="flex gap-2">
            <Input
              id="cust-notes"
              value={notes ?? customer.notes ?? ""}
              disabled={!canEdit}
              placeholder="Anything worth remembering about this customer"
              onChange={(e) => setNotes(e.target.value)}
            />
            {canEdit && (
              <Button
                variant="outline"
                disabled={savingNotes || (notes ?? customer.notes ?? "") === (customer.notes ?? "")}
                onClick={saveNotes}
              >
                Save note
              </Button>
            )}
          </div>
        </div>
      </Card>

      <Card className="mb-4">
        <div className="border-b p-4 font-semibold">Sales</div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("Date")}</TableHead>
              <TableHead>Invoice</TableHead>
              <TableHead>{t("Branch")}</TableHead>
              <TableHead>Type</TableHead>
              <TableHead className="text-right">{t("Amount")}</TableHead>
              <TableHead className="text-right">{t("Paid")}</TableHead>
              <TableHead>{t("Status")}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {sales.map((s) => (
              <TableRow key={s.id}>
                <TableCell>{new Date(s.created_at).toLocaleDateString()}</TableCell>
                <TableCell className="font-mono text-xs">{s.invoice_no}</TableCell>
                <TableCell>{bname(s.branch_id)}</TableCell>
                <TableCell>{s.sale_type}</TableCell>
                <TableCell className="text-right tabular">{taka(s.total)}</TableCell>
                <TableCell className="text-right tabular">{taka(s.paid)}</TableCell>
                <TableCell>
                  <Badge variant="outline" className="capitalize">
                    {s.status ?? "active"}
                  </Badge>
                </TableCell>
                <TableCell className="text-right">
                  <Link
                    to="/receipt/$saleId"
                    params={{ saleId: s.id }}
                    className="text-sm text-primary hover:underline"
                  >
                    Receipt
                  </Link>
                </TableCell>
              </TableRow>
            ))}
            {!sales.length && (
              <TableRow>
                <TableCell colSpan={8} className="py-8 text-center text-muted-foreground">
                  No purchases yet.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>

      <Card>
        <div className="border-b p-4 font-semibold">Kisti schedule</div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>#</TableHead>
              <TableHead>Invoice</TableHead>
              <TableHead>{t("Due date")}</TableHead>
              <TableHead className="text-right">{t("Amount")}</TableHead>
              <TableHead className="text-right">{t("Paid")}</TableHead>
              <TableHead className="text-right">{t("Due")}</TableHead>
              <TableHead>{t("Status")}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {installments
              .slice()
              .sort((a, b) => a.due_date.localeCompare(b.due_date))
              .map((i) => {
                const plan = plans.find((p) => p.id === i.plan_id);
                const sale = sales.find((s) => s.id === plan?.sale_id);
                const due = Math.max(0, Number(i.amount) - Number(i.paid_amount));
                const late = !i.cancelled && due > 0 && i.due_date < localToday();
                return (
                  <TableRow key={i.id}>
                    <TableCell className="tabular">{i.seq}</TableCell>
                    <TableCell className="font-mono text-xs">{sale?.invoice_no ?? "—"}</TableCell>
                    <TableCell>{i.due_date}</TableCell>
                    <TableCell className="text-right tabular">{taka(i.amount)}</TableCell>
                    <TableCell className="text-right tabular">{taka(i.paid_amount)}</TableCell>
                    <TableCell className="text-right tabular">{taka(due)}</TableCell>
                    <TableCell>
                      {i.cancelled ? (
                        <Badge variant="outline">cancelled</Badge>
                      ) : late ? (
                        <Badge variant="destructive">overdue</Badge>
                      ) : due === 0 ? (
                        <Badge variant="outline" className="text-success">
                          paid
                        </Badge>
                      ) : (
                        <Badge variant="outline">due</Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex items-center justify-end gap-2">
                        {due > 0 && !i.cancelled && canEdit && (
                          <>
                            <select
                              aria-label={`How kisti ${i.seq} was paid`}
                              className="h-8 w-24 rounded-md border bg-background px-1 text-sm"
                              value={collectMethods[i.id] ?? "cash"}
                              onChange={(e) =>
                                setCollectMethods((prev) => ({ ...prev, [i.id]: e.target.value }))
                              }
                            >
                              {COLLECTION_METHODS.map((m) => (
                                <option key={m} value={m}>
                                  {methodLabel(m)}
                                </option>
                              ))}
                            </select>
                            <Input
                              type="number"
                              className="h-8 w-24"
                              aria-label={`Amount to collect for kisti ${i.seq}`}
                              placeholder={String(due)}
                              value={collectAmounts[i.id] ?? ""}
                              onChange={(e) =>
                                setCollectAmounts((prev) => ({
                                  ...prev,
                                  [i.id]: e.target.value,
                                }))
                              }
                            />
                            <Button
                              size="sm"
                              disabled={busy}
                              onClick={() => {
                                const raw = collectAmounts[i.id];
                                // An empty box means "collect the full due"; a typed
                                // value has to be a real amount, so 0 can never become
                                // a full collection.
                                const typed =
                                  raw === undefined || raw.trim() === "" ? due : Number(raw);
                                if (!Number.isFinite(typed) || typed <= 0) {
                                  toast.error("Enter an amount greater than zero");
                                  return;
                                }
                                void collect(
                                  i.id,
                                  Math.min(typed, due),
                                  collectMethods[i.id] ?? "cash",
                                );
                              }}
                            >
                              {t("Pay")}
                            </Button>
                          </>
                        )}
                        <Link
                          to="/kisti-receipt/$installmentId"
                          params={{ installmentId: i.id }}
                          className="text-sm text-primary hover:underline"
                        >
                          Receipt
                        </Link>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            {!installments.length && (
              <TableRow>
                <TableCell colSpan={8} className="py-8 text-center text-muted-foreground">
                  No installment plan for this customer.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>

      <Card className="mt-4">
        <div className="border-b p-4">
          <div className="font-semibold">{t("Due reminders & consent")}</div>
          <p className="mt-1 text-sm text-muted-foreground">
            {t(
              "Send reminders only through the customer’s selected channel after recording their consent. Automated reminders run at 9:00 AM Bangladesh time: 3 days before, on the due date, and 3, 7, and 14 days overdue.",
            )}
          </p>
        </div>
        <div className="grid gap-4 p-4 md:grid-cols-2">
          <div>
            <Label htmlFor="reminder-channel">{t("Preferred reminder channel")}</Label>
            <select
              id="reminder-channel"
              className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
              disabled={!canEdit}
              value={reminderChannel ?? reminderPreference?.preferred_channel ?? "none"}
              onChange={(event) => setReminderChannel(event.target.value)}
            >
              <option value="none">{t("No automated reminders")}</option>
              <option value="sms">SMS</option>
              <option value="telegram">Telegram</option>
              <option value="email">Email</option>
            </select>
          </div>
          <div>
            <Label htmlFor="consent-source">{t("Consent recorded as")}</Label>
            <select
              id="consent-source"
              className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
              disabled={!canEdit}
              value={consentSource ?? reminderPreference?.consent_source ?? "staff_recorded"}
              onChange={(event) => setConsentSource(event.target.value)}
            >
              <option value="staff_recorded">{t("Staff recorded")}</option>
              <option value="verbal">{t("Verbal")}</option>
              <option value="written">{t("Written")}</option>
              <option value="customer_portal">{t("Customer portal")}</option>
            </select>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              disabled={!canEdit}
              checked={smsConsent ?? reminderPreference?.sms_consent ?? false}
              onChange={(event) => setSmsConsent(event.target.checked)}
            />
            {t("Customer has consented to SMS reminders")}
          </label>
          <div>
            <Label htmlFor="reminder-phone">{t("SMS recipient")}</Label>
            <Input id="reminder-phone" value={customer.phone} disabled readOnly />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              disabled={!canEdit}
              checked={telegramConsent ?? reminderPreference?.telegram_consent ?? false}
              onChange={(event) => setTelegramConsent(event.target.checked)}
            />
            {t("Customer has consented to Telegram reminders")}
          </label>
          <div>
            <Label htmlFor="telegram-chat-id">{t("Telegram chat ID")}</Label>
            <Input
              id="telegram-chat-id"
              value={telegramChatId ?? reminderPreference?.telegram_chat_id ?? ""}
              disabled={!canEdit}
              onChange={(event) => setTelegramChatId(event.target.value)}
              placeholder={t("Numeric Telegram chat ID")}
            />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              disabled={!canEdit}
              checked={emailConsent ?? reminderPreference?.email_consent ?? false}
              onChange={(event) => setEmailConsent(event.target.checked)}
            />
            {t("Customer has consented to email reminders")}
          </label>
          <div>
            <Label htmlFor="reminder-email">{t("Reminder email address")}</Label>
            <Input
              id="reminder-email"
              type="email"
              value={reminderEmail ?? reminderPreference?.email_address ?? ""}
              disabled={!canEdit}
              onChange={(event) => setReminderEmail(event.target.value)}
              placeholder="customer@example.com"
            />
          </div>
          {canEdit && (
            <div className="md:col-span-2">
              <Button
                onClick={() => void saveReminderPreferences()}
                disabled={savingReminderPreferences}
              >
                {savingReminderPreferences ? t("Saving…") : t("Save reminder preferences")}
              </Button>
            </div>
          )}
        </div>
        <div className="border-t p-4">
          <div className="mb-2 text-sm font-medium">{t("Consent history")}</div>
          {consentHistory.length ? (
            <ul className="space-y-1 text-sm text-muted-foreground">
              {consentHistory.map((event) => (
                <li key={event.id}>
                  {event.channel.toUpperCase()}{" "}
                  {t(event.consent ? "Consent granted" : "Consent withdrawn")} {t("via")}{" "}
                  {t(event.consent_source.replaceAll("_", " "))} —{" "}
                  {new Date(event.created_at).toLocaleString("en-BD", { timeZone: "Asia/Dhaka" })}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">{t("No consent changes recorded")}</p>
          )}
        </div>
        <div className="border-t p-4">
          <div className="mb-2 text-sm font-medium">{t("Automated delivery history")}</div>
          {reminders.length ? (
            <div className="space-y-3">
              {reminders.map((reminder) => (
                <div key={reminder.id} className="rounded-md border p-3 text-sm">
                  <div className="flex flex-wrap justify-between gap-2">
                    <span className="font-medium">
                      {reminder.channel.toUpperCase()} ·{" "}
                      {t(reminder.event_type.replaceAll("_", " "))}
                    </span>
                    <Badge variant={reminder.status === "failed" ? "destructive" : "outline"}>
                      {t(reminder.status)}
                    </Badge>
                  </div>
                  <div className="mt-1 text-muted-foreground">
                    {t("Scheduled")}{" "}
                    {new Date(reminder.scheduled_for).toLocaleString("en-BD", {
                      timeZone: "Asia/Dhaka",
                    })}
                    {" · "}
                    {t("Attempts")}: {reminder.attempt_count}
                  </div>
                  {reminderAttempts
                    .filter((attempt) => attempt.reminder_id === reminder.id)
                    .map((attempt) => (
                      <div key={attempt.id} className="mt-1 text-xs text-muted-foreground">
                        {t("Attempt")} {attempt.attempt_no}: {t(attempt.status)}
                        {attempt.error_code ? ` (${attempt.error_code})` : ""}
                      </div>
                    ))}
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{t("No reminder deliveries recorded")}</p>
          )}
        </div>
      </Card>

      <Card className="mt-4">
        <div className="border-b p-4">
          <div className="font-semibold">{t("Overdue follow-up history")}</div>
          <p className="mt-1 text-sm text-muted-foreground">
            {t(
              "Record calls, visits, payment promises, disputes, and other collection follow-ups.",
            )}
          </p>
        </div>
        {canEdit && (
          <div className="grid gap-3 p-4 md:grid-cols-2">
            <div>
              <Label htmlFor="follow-up-installment">{t("Installment")}</Label>
              <select
                id="follow-up-installment"
                className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
                value={followUpInstallment}
                onChange={(event) => setFollowUpInstallment(event.target.value)}
              >
                <option value="">{t("Choose an installment")}</option>
                {installments
                  .filter((installment) => !installment.cancelled)
                  .sort((a, b) => a.due_date.localeCompare(b.due_date))
                  .map((installment) => (
                    <option key={installment.id} value={installment.id}>
                      #{installment.seq} · {installment.due_date} ·{" "}
                      {taka(
                        Math.max(0, Number(installment.amount) - Number(installment.paid_amount)),
                      )}
                    </option>
                  ))}
              </select>
            </div>
            <div>
              <Label htmlFor="follow-up-channel">{t("Contact channel")}</Label>
              <select
                id="follow-up-channel"
                className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
                value={followUpChannel}
                onChange={(event) => setFollowUpChannel(event.target.value)}
              >
                <option value="phone">{t("Phone")}</option>
                <option value="sms">SMS</option>
                <option value="telegram">Telegram</option>
                <option value="email">Email</option>
                <option value="in_person">{t("In person")}</option>
                <option value="other">{t("Other")}</option>
              </select>
            </div>
            <div>
              <Label htmlFor="follow-up-outcome">{t("Outcome")}</Label>
              <select
                id="follow-up-outcome"
                className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
                value={followUpOutcome}
                onChange={(event) => setFollowUpOutcome(event.target.value)}
              >
                <option value="reached">{t("Reached")}</option>
                <option value="no_answer">{t("No answer")}</option>
                <option value="promised_to_pay">{t("Promised to pay")}</option>
                <option value="disputed">{t("Disputed")}</option>
                <option value="paid">{t("Paid")}</option>
                <option value="other">{t("Other")}</option>
              </select>
            </div>
            <div>
              <Label htmlFor="follow-up-note">{t("Follow-up note")}</Label>
              <Input
                id="follow-up-note"
                value={followUpNote}
                maxLength={2000}
                onChange={(event) => setFollowUpNote(event.target.value)}
                placeholder={t("Conversation summary or promised payment date")}
              />
            </div>
            <div className="md:col-span-2">
              <Button onClick={() => void recordFollowUp()} disabled={savingFollowUp}>
                {savingFollowUp ? t("Saving…") : t("Record follow-up")}
              </Button>
            </div>
          </div>
        )}
        <div className="border-t p-4">
          {followUps.length ? (
            <div className="space-y-3">
              {followUps.map((followUp) => {
                const installment = installments.find(
                  (item) => item.id === followUp.installment_id,
                );
                return (
                  <div key={followUp.id} className="rounded-md border p-3 text-sm">
                    <div className="flex flex-wrap justify-between gap-2">
                      <span className="font-medium">
                        {t(followUp.contact_channel.replaceAll("_", " "))} ·{" "}
                        {t(followUp.outcome.replaceAll("_", " "))}
                        {installment ? ` · installment #${installment.seq}` : ""}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {new Date(followUp.created_at).toLocaleString("en-BD", {
                          timeZone: "Asia/Dhaka",
                        })}
                      </span>
                    </div>
                    <p className="mt-1 whitespace-pre-wrap text-muted-foreground">
                      {followUp.note}
                    </p>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{t("No follow-ups recorded")}</p>
          )}
        </div>
      </Card>
    </div>
  );
}
