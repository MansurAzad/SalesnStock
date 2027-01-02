import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import {
  Download,
  MessageCircle,
  Printer,
  RefreshCw,
  ShieldAlert,
  TriangleAlert,
} from "lucide-react";
import { toast } from "sonner";
import { PageHeader } from "@/components/BranchPicker";
import { useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { downloadXlsx } from "@/lib/xlsx";
import { PdfSheetsButton } from "@/components/ListTools";
import {
  canManageWhatsapp,
  canUseWhatsapp,
  enqueueWaMessage,
  fetchWaCentre,
  generateWaQueue,
  isValidBdPhone,
  missingWaVariables,
  normalizeBdPhone,
  previewWaGenerate,
  renderWaTemplate,
  requestWaApiSend,
  setWaOptOut,
  setWaSettings,
  upsertWaTemplate,
  waExcelSheets,
  waMeLink,
  waQueueAction,
  waSummaryLine,
  WA_KINDS,
  WA_KIND_LABELS,
  WA_STATUSES,
  WA_STATUS_LABELS,
  type WaCandidate,
  type WaKind,
  type WaQueueRow,
} from "@/lib/whatsapp-queue";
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
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

export const Route = createFileRoute("/_authenticated/whatsapp")({
  head: () => ({ meta: [{ title: "WhatsApp centre — Dealer ERP" }] }),
  component: WhatsappPage,
});

const esc = (v: string | null | undefined) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

function printQueue(rows: WaQueueRow[], blockedMsg: string) {
  const w = window.open("", "_blank");
  if (!w) {
    toast.error(blockedMsg);
    return;
  }
  w.document.write(
    `<html><head><title>WhatsApp queue</title><style>` +
      `body{font-family:sans-serif;padding:24px;color:#111}` +
      `table{border-collapse:collapse;width:100%;font-size:13px}` +
      `td,th{border:1px solid #999;padding:5px;text-align:left;vertical-align:top}</style></head><body>` +
      `<h2>WhatsApp queue</h2><table><tr><th>Status</th><th>Recipient</th>` +
      `<th>Phone</th><th>Message</th><th>Scheduled</th></tr>` +
      rows
        .map(
          (q) =>
            `<tr><td>${esc(WA_STATUS_LABELS[q.status] ?? q.status)}</td>` +
            `<td>${esc(q.recipient_name)}</td><td>${esc(q.phone_normalized)}</td>` +
            `<td>${esc(q.message_body)}</td><td>${esc(q.scheduled_for)}</td></tr>`,
        )
        .join("") +
      `</table></body></html>`,
  );
  w.document.close();
  w.print();
}

function WhatsappPage() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const roles = me?.roles ?? [];
  const canUse = canUseWhatsapp(roles);
  const canManage = canManageWhatsapp(roles);
  const superAdmin = roles.includes("super_admin");

  const [statusFilter, setStatusFilter] = useState("all");
  const [kindFilter, setKindFilter] = useState("all");
  const query = useQuery({
    queryKey: ["whatsapp-centre", statusFilter, kindFilter],
    queryFn: () =>
      fetchWaCentre({
        ...(statusFilter === "all" ? {} : { status: statusFilter }),
        ...(kindFilter === "all" ? {} : { kind: kindFilter }),
      }),
    enabled: canUse,
  });
  const centre = query.data;
  const invalidate = () => qc.invalidateQueries({ queryKey: ["whatsapp-centre"] });
  const fail = (e: Error) => toast.error(e.message);

  const actionMutation = useMutation({
    mutationFn: (p: Record<string, unknown>) => waQueueAction(p),
    onSuccess: (r) => {
      toast.success(`${t("WhatsApp queue updated")}: ${WA_STATUS_LABELS[r.status] ?? r.status}`);
      invalidate();
    },
    onError: fail,
  });

  // Generate / preview.
  const [genKind, setGenKind] = useState<WaKind>("retailer_due");
  const [genLang, setGenLang] = useState<"bn" | "en">("bn");
  const [genSchedule, setGenSchedule] = useState("");
  const [candidates, setCandidates] = useState<WaCandidate[] | null>(null);
  const previewMutation = useMutation({
    mutationFn: () => previewWaGenerate(genKind, genLang),
    onSuccess: (r) => {
      setCandidates(r.candidates);
      if (!r.template_found) toast.error(t("No active template for this kind/language"));
    },
    onError: fail,
  });
  const generateMutation = useMutation({
    mutationFn: () =>
      generateWaQueue(
        genKind,
        genLang,
        genSchedule ? new Date(genSchedule).toISOString() : undefined,
      ),
    onSuccess: (r) => {
      const counts = Object.entries(r.counts)
        .map(([k, v]) => `${k}: ${v}`)
        .join(" · ");
      toast.success(`${t("Queued for approval (nothing sent)")} — ${counts || "0"}`);
      setCandidates(null);
      invalidate();
    },
    onError: fail,
  });

  // Manual custom message (still queued for approval).
  const [manualName, setManualName] = useState("");
  const [manualPhone, setManualPhone] = useState("");
  const [manualBody, setManualBody] = useState("");
  const [manualSchedule, setManualSchedule] = useState("");
  const manualMutation = useMutation({
    mutationFn: () =>
      enqueueWaMessage({
        template_kind: "custom",
        lang: genLang,
        recipient_name: manualName,
        phone: manualPhone,
        message_body: manualBody,
        branch_id: me?.branch_id ?? null,
        scheduled_for: manualSchedule ? new Date(manualSchedule).toISOString() : null,
      }),
    onSuccess: (r) => {
      toast.success(
        r.status === "duplicate"
          ? t("Already in the queue (duplicate guard)")
          : t("Queued for approval (nothing sent)"),
      );
      setManualBody("");
      invalidate();
    },
    onError: fail,
  });

  // Template editor.
  const [tplKind, setTplKind] = useState<WaKind>("retailer_due");
  const [tplLang, setTplLang] = useState<"bn" | "en">("bn");
  const [tplTitle, setTplTitle] = useState("");
  const [tplBody, setTplBody] = useState("");
  const [tplMetaName, setTplMetaName] = useState("");
  const currentTemplate = useMemo(
    () => centre?.templates.find((x) => x.kind === tplKind && x.lang === tplLang),
    [centre, tplKind, tplLang],
  );
  useEffect(() => {
    if (currentTemplate) {
      setTplTitle(currentTemplate.title);
      setTplBody(currentTemplate.body);
      setTplMetaName(currentTemplate.meta_template_name ?? "");
    }
  }, [currentTemplate?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const templateMutation = useMutation({
    mutationFn: () =>
      upsertWaTemplate({
        kind: tplKind,
        lang: tplLang,
        title: tplTitle,
        body: tplBody,
        meta_template_name: tplMetaName,
        active: true,
      }),
    onSuccess: () => {
      toast.success(t("WhatsApp template saved"));
      invalidate();
    },
    onError: fail,
  });

  // Opt-out.
  const [optName, setOptName] = useState("");
  const [optPhone, setOptPhone] = useState("");
  const [optReason, setOptReason] = useState("");
  const optOutMutation = useMutation({
    mutationFn: (p: Record<string, unknown>) => setWaOptOut(p),
    onSuccess: () => {
      toast.success(t("Opt-out list updated"));
      setOptPhone("");
      invalidate();
    },
    onError: fail,
  });

  // Provider settings (Super Admin). No credential fields —
  // secrets live only in Vercel environment variables.
  const [apiEnabled, setApiEnabled] = useState(false);
  const [confirmEnable, setConfirmEnable] = useState(false);
  const [businessNumber, setBusinessNumber] = useState("");
  const [dailyCap, setDailyCap] = useState("200");
  const [phoneCap, setPhoneCap] = useState("3");
  const [dupWindow, setDupWindow] = useState("7");
  const [seeded, setSeeded] = useState(false);
  useEffect(() => {
    if (centre && !seeded) {
      setApiEnabled(centre.settings.api_enabled);
      setBusinessNumber(centre.settings.business_number ?? "");
      setDailyCap(String(centre.settings.daily_cap));
      setPhoneCap(String(centre.settings.per_phone_daily_cap));
      setDupWindow(String(centre.settings.duplicate_window_days));
      setSeeded(true);
    }
  }, [centre, seeded]);
  const settingsMutation = useMutation({
    mutationFn: () =>
      setWaSettings({
        api_enabled: apiEnabled,
        confirm: confirmEnable,
        business_number: businessNumber,
        daily_cap: Number(dailyCap),
        per_phone_daily_cap: Number(phoneCap),
        duplicate_window_days: Number(dupWindow),
      }),
    onSuccess: (r) => {
      toast.success(
        r.api_enabled
          ? t("WhatsApp API switch ON (env vars still required)")
          : t("WhatsApp settings saved (API OFF)"),
      );
      setConfirmEnable(false);
      invalidate();
    },
    onError: fail,
  });

  const apiSendMutation = useMutation({
    mutationFn: (id: string) => requestWaApiSend(id),
    onSuccess: (r) => {
      if (r.ok) toast.success(r.message);
      else toast.error(r.message);
      invalidate();
    },
    onError: fail,
  });

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBody, setEditBody] = useState("");

  if (!canUse) {
    return (
      <div className="p-4">
        <PageHeader title={t("WhatsApp centre")} />
        <Card className="p-4 text-sm">{t("No WhatsApp centre access")}</Card>
      </div>
    );
  }

  return (
    <div className="p-4">
      <PageHeader title={t("WhatsApp centre")}>
        <Button variant="outline" onClick={() => query.refetch()}>
          <RefreshCw className="mr-1 h-4 w-4" /> {t("Refresh")}
        </Button>
        <Button
          variant="outline"
          disabled={!centre}
          onClick={() => centre && downloadXlsx(waExcelSheets(centre), "whatsapp-queue.xlsx")}
        >
          <Download className="mr-1 h-4 w-4" /> Excel
        </Button>
        <PdfSheetsButton
          title="WhatsApp queue"
          disabled={!centre}
          sheets={() => (centre ? waExcelSheets(centre) : [])}
        />
        <Button
          variant="outline"
          disabled={!centre}
          onClick={() => centre && printQueue(centre.queue, t("Allow pop-ups to print"))}
        >
          <Printer className="mr-1 h-4 w-4" /> {t("Print")}
        </Button>
      </PageHeader>

      <Card className="mb-4 flex items-start gap-2 border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
        <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
        <div>
          <b>{t("Preview + approval mode — nothing is sent automatically.")}</b>{" "}
          {t(
            "Messages are queued first. After approval, open WhatsApp with the wa.me button, send it yourself, then confirm “I sent it”. The WhatsApp API stays off until the owner adds the Meta credentials in Vercel.",
          )}
          {centre && <div className="mt-1 font-medium">{waSummaryLine(centre.summary)}</div>}
        </div>
      </Card>

      <Tabs defaultValue="queue">
        <TabsList className="flex-wrap">
          <TabsTrigger value="queue">{t("Queue")}</TabsTrigger>
          <TabsTrigger value="generate">{t("Generate reminders")}</TabsTrigger>
          <TabsTrigger value="templates">{t("Templates")}</TabsTrigger>
          <TabsTrigger value="optout">
            {t("Opt-out list")} ({centre?.opt_out_count ?? 0})
          </TabsTrigger>
          <TabsTrigger value="settings">{t("Provider settings")}</TabsTrigger>
        </TabsList>

        <TabsContent value="queue" className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger className="w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t("All statuses")}</SelectItem>
                {WA_STATUSES.map((s) => (
                  <SelectItem key={s} value={s}>
                    {WA_STATUS_LABELS[s]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={kindFilter} onValueChange={setKindFilter}>
              <SelectTrigger className="w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t("All kinds")}</SelectItem>
                {WA_KINDS.map((k) => (
                  <SelectItem key={k} value={k}>
                    {WA_KIND_LABELS[k]}
                  </SelectItem>
                ))}
                <SelectItem value="custom">{WA_KIND_LABELS["custom"]}</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {query.isLoading && <Card className="p-4 text-sm">{t("Loading…")}</Card>}
          {centre?.queue.length === 0 && <Card className="p-4 text-sm">{t("Queue is empty")}</Card>}
          {centre?.queue.map((q) => {
            const link = waMeLink(q.phone_normalized, q.message_body);
            const scheduledFuture = new Date(q.scheduled_for).getTime() > Date.now();
            return (
              <Card key={q.id} className="space-y-2 p-3">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <Badge>{WA_STATUS_LABELS[q.status] ?? q.status}</Badge>
                  <span className="font-medium">{q.recipient_name ?? q.phone_normalized}</span>
                  <span className="text-muted-foreground">{q.phone_normalized}</span>
                  <span className="text-muted-foreground">
                    {WA_KIND_LABELS[q.template_kind] ?? q.template_kind}
                    {q.source_ref ? ` · ${q.source_ref}` : ""}
                  </span>
                  {scheduledFuture && (
                    <Badge variant="outline">
                      {t("Scheduled")}: {new Date(q.scheduled_for).toLocaleString()}
                    </Badge>
                  )}
                  {q.failure_reason && <span className="text-destructive">{q.failure_reason}</span>}
                </div>
                {editingId === q.id ? (
                  <div className="space-y-2">
                    <textarea
                      className="min-h-24 w-full rounded-md border bg-background p-2 text-sm"
                      value={editBody}
                      onChange={(e) => setEditBody(e.target.value)}
                    />
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        onClick={() => {
                          actionMutation.mutate({
                            id: q.id,
                            action: "edit",
                            message_body: editBody,
                          });
                          setEditingId(null);
                        }}
                      >
                        {t("Save (needs re-approval)")}
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => setEditingId(null)}>
                        {t("Cancel")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <p className="whitespace-pre-wrap rounded-md bg-muted p-2 text-sm">
                    {q.message_body}
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  {q.status === "queued" && q.can_approve && (
                    <Button
                      size="sm"
                      onClick={() => actionMutation.mutate({ id: q.id, action: "approve" })}
                    >
                      {t("Approve")}
                    </Button>
                  )}
                  {(q.status === "queued" || q.status === "approved") && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => actionMutation.mutate({ id: q.id, action: "reject" })}
                    >
                      {t("Reject")}
                    </Button>
                  )}
                  {["queued", "approved", "rejected"].includes(q.status) && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setEditingId(q.id);
                        setEditBody(q.message_body);
                      }}
                    >
                      {t("Edit")}
                    </Button>
                  )}
                  {q.status === "approved" && link && !scheduledFuture && (
                    <>
                      <Button size="sm" asChild>
                        <a href={link} target="_blank" rel="noreferrer">
                          <MessageCircle className="mr-1 h-4 w-4" />
                          {t("Open WhatsApp (wa.me)")}
                        </a>
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          if (
                            window.confirm(
                              t(
                                "Did you actually send this message in WhatsApp? Only confirm after sending.",
                              ),
                            )
                          ) {
                            actionMutation.mutate({
                              id: q.id,
                              action: "manual_sent",
                              confirm: true,
                            });
                          }
                        }}
                      >
                        {t("I sent it — mark manually sent")}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={apiSendMutation.isPending}
                        onClick={() => apiSendMutation.mutate(q.id)}
                      >
                        {t("Send via API")}
                      </Button>
                    </>
                  )}
                  {["failed", "rejected", "cancelled"].includes(q.status) && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => actionMutation.mutate({ id: q.id, action: "requeue" })}
                    >
                      {t("Requeue")}
                    </Button>
                  )}
                  {["queued", "approved", "failed"].includes(q.status) && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => actionMutation.mutate({ id: q.id, action: "cancel" })}
                    >
                      {t("Cancel")}
                    </Button>
                  )}
                </div>
              </Card>
            );
          })}
        </TabsContent>

        <TabsContent value="generate" className="space-y-3">
          <Card className="space-y-3 p-4">
            <div className="flex flex-wrap items-end gap-2">
              <div>
                <Label>{t("Reminder kind")}</Label>
                <Select
                  value={genKind}
                  onValueChange={(v) => {
                    setGenKind(v as WaKind);
                    setCandidates(null);
                  }}
                >
                  <SelectTrigger className="w-64">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {WA_KINDS.map((k) => (
                      <SelectItem key={k} value={k}>
                        {WA_KIND_LABELS[k]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label>{t("Language")}</Label>
                <Select value={genLang} onValueChange={(v) => setGenLang(v as "bn" | "en")}>
                  <SelectTrigger className="w-36">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="bn">বাংলা</SelectItem>
                    <SelectItem value="en">English</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label>{t("Schedule for (optional)")}</Label>
                <Input
                  type="datetime-local"
                  value={genSchedule}
                  onChange={(e) => setGenSchedule(e.target.value)}
                />
              </div>
              <Button
                variant="outline"
                disabled={previewMutation.isPending}
                onClick={() => previewMutation.mutate()}
              >
                {t("Preview")}
              </Button>
              <Button
                disabled={generateMutation.isPending || !candidates}
                onClick={() => generateMutation.mutate()}
              >
                {t("Queue these for approval")}
              </Button>
            </div>
            <p className="text-sm text-muted-foreground">
              {t(
                "Preview first — generation only queues drafts. Opted-out, duplicate and invalid numbers are skipped and counted.",
              )}
            </p>
            {candidates?.length === 0 && (
              <p className="text-sm">{t("No candidates found for this kind")}</p>
            )}
            {candidates?.map((c, i) => (
              <div key={i} className="rounded-md border p-2 text-sm">
                <div className="flex flex-wrap gap-2">
                  <span className="font-medium">{c.recipient_name}</span>
                  <span>{c.phone_normalized ?? c.phone}</span>
                  {c.opted_out && <Badge variant="destructive">{t("Opted out")}</Badge>}
                  {c.duplicate && <Badge variant="outline">{t("Already queued")}</Badge>}
                  {!c.phone_normalized && <Badge variant="destructive">{t("Invalid phone")}</Badge>}
                </div>
                <p className="mt-1 whitespace-pre-wrap text-muted-foreground">
                  {c.message_preview}
                </p>
              </div>
            ))}
          </Card>

          <Card className="space-y-3 p-4">
            <h3 className="font-medium">{t("Custom message (queued for approval)")}</h3>
            <div className="grid gap-2 sm:grid-cols-2">
              <div>
                <Label>{t("Recipient name")}</Label>
                <Input value={manualName} onChange={(e) => setManualName(e.target.value)} />
              </div>
              <div>
                <Label>{t("Mobile (01… or +8801…)")}</Label>
                <Input
                  value={manualPhone}
                  onChange={(e) => setManualPhone(e.target.value)}
                  placeholder="01712345678"
                />
                {manualPhone && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {isValidBdPhone(manualPhone)
                      ? `→ ${normalizeBdPhone(manualPhone)}`
                      : t("Invalid Bangladesh mobile number")}
                  </p>
                )}
              </div>
            </div>
            <textarea
              className="min-h-24 w-full rounded-md border bg-background p-2 text-sm"
              value={manualBody}
              onChange={(e) => setManualBody(e.target.value)}
              placeholder={t("Message text")}
            />
            <div className="flex flex-wrap items-end gap-2">
              <div>
                <Label>{t("Schedule for (optional)")}</Label>
                <Input
                  type="datetime-local"
                  value={manualSchedule}
                  onChange={(e) => setManualSchedule(e.target.value)}
                />
              </div>
              <Button
                disabled={
                  manualMutation.isPending || !isValidBdPhone(manualPhone) || !manualBody.trim()
                }
                onClick={() => manualMutation.mutate()}
              >
                {t("Queue for approval")}
              </Button>
            </div>
          </Card>
        </TabsContent>

        <TabsContent value="templates" className="space-y-3">
          <Card className="space-y-3 p-4">
            {!canManage && (
              <p className="text-sm text-muted-foreground">
                {t("Templates are managed by Super Admin / Dealer House Admin / Dealer Manager.")}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Select value={tplKind} onValueChange={(v) => setTplKind(v as WaKind)}>
                <SelectTrigger className="w-64">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {WA_KINDS.map((k) => (
                    <SelectItem key={k} value={k}>
                      {WA_KIND_LABELS[k]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={tplLang} onValueChange={(v) => setTplLang(v as "bn" | "en")}>
                <SelectTrigger className="w-36">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="bn">বাংলা</SelectItem>
                  <SelectItem value="en">English</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label>{t("Title")}</Label>
              <Input
                value={tplTitle}
                disabled={!canManage}
                onChange={(e) => setTplTitle(e.target.value)}
              />
            </div>
            <div>
              <Label>{t("Message body — variables like {{name}}, {{amount}}, {{due_date}}")}</Label>
              <textarea
                className="min-h-28 w-full rounded-md border bg-background p-2 text-sm"
                value={tplBody}
                disabled={!canManage}
                onChange={(e) => setTplBody(e.target.value)}
              />
              <p className="mt-1 text-xs text-muted-foreground">
                {t("Variables")}: {missingWaVariables(tplBody).join(", ") || "—"} · {t("Preview")}:{" "}
                {renderWaTemplate(tplBody, {
                  name: "উদাহরণ দোকান",
                  amount: "12,500.00",
                  due_date: "2026-01-15",
                  company: centre?.settings.company_name ?? "Firoza Enterprise",
                })}
              </p>
            </div>
            <div>
              <Label>{t("Meta approved template name (for future API template messages)")}</Label>
              <Input
                value={tplMetaName}
                disabled={!canManage}
                onChange={(e) => setTplMetaName(e.target.value)}
                placeholder="retailer_due_reminder_bn"
              />
            </div>
            {canManage && (
              <Button
                disabled={templateMutation.isPending}
                onClick={() => templateMutation.mutate()}
              >
                {t("Save template")}
              </Button>
            )}
          </Card>
        </TabsContent>

        <TabsContent value="optout" className="space-y-3">
          <Card className="space-y-3 p-4">
            <p className="text-sm text-muted-foreground">
              {t(
                "Numbers on this list are never queued or sent to. Adding a number cancels its open queue rows.",
              )}
            </p>
            <div className="grid gap-2 sm:grid-cols-3">
              <div>
                <Label>{t("Recipient name")}</Label>
                <Input value={optName} onChange={(e) => setOptName(e.target.value)} />
              </div>
              <div>
                <Label>{t("Mobile (01… or +8801…)")}</Label>
                <Input value={optPhone} onChange={(e) => setOptPhone(e.target.value)} />
              </div>
              <div>
                <Label>{t("Reason")}</Label>
                <Input value={optReason} onChange={(e) => setOptReason(e.target.value)} />
              </div>
            </div>
            <Button
              disabled={optOutMutation.isPending || !isValidBdPhone(optPhone)}
              onClick={() =>
                optOutMutation.mutate({
                  phone: optPhone,
                  recipient_name: optName,
                  reason: optReason,
                  opt_out: true,
                })
              }
            >
              <ShieldAlert className="mr-1 h-4 w-4" /> {t("Add to opt-out list")}
            </Button>
            {centre?.opt_outs.map((o) => (
              <div
                key={o.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2 text-sm"
              >
                <span>
                  <b>{o.phone_normalized}</b> {o.recipient_name ?? ""}{" "}
                  <span className="text-muted-foreground">{o.reason ?? ""}</span>
                </span>
                {canManage && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      optOutMutation.mutate({ phone: o.phone_normalized, opt_out: false })
                    }
                  >
                    {t("Remove")}
                  </Button>
                )}
              </div>
            ))}
          </Card>
        </TabsContent>

        <TabsContent value="settings" className="space-y-3">
          <Card className="space-y-3 p-4">
            <h3 className="font-medium">
              {t("WhatsApp Business API (Meta Cloud API) — currently")}{" "}
              {centre?.settings.api_enabled ? t("switch ON") : t("OFF")}
            </h3>
            <p className="text-sm text-muted-foreground">
              {t(
                "No credential is stored in this software. The owner sets these Vercel environment variables (Production), then redeploys:",
              )}
            </p>
            <ul className="list-inside list-disc font-mono text-sm">
              {(centre?.provider_env_vars ?? []).map((v) => (
                <li key={v}>{v}</li>
              ))}
            </ul>
            <p className="text-sm text-muted-foreground">
              {t(
                "Until then, “Send via API” refuses and the message stays approved — use the wa.me manual send. A message is marked API-sent only after Meta returns a real message id.",
              )}
            </p>
            {!superAdmin && (
              <p className="text-sm">{t("Only Super Admin can change these settings.")}</p>
            )}
            <div className="grid gap-2 sm:grid-cols-2">
              <div>
                <Label>{t("Business WhatsApp number (display only)")}</Label>
                <Input
                  value={businessNumber}
                  disabled={!superAdmin}
                  onChange={(e) => setBusinessNumber(e.target.value)}
                  placeholder="+8801…"
                />
              </div>
              <div>
                <Label>{t("Daily queue/API cap")}</Label>
                <Input
                  type="number"
                  value={dailyCap}
                  disabled={!superAdmin}
                  onChange={(e) => setDailyCap(e.target.value)}
                />
              </div>
              <div>
                <Label>{t("Per-phone daily cap")}</Label>
                <Input
                  type="number"
                  value={phoneCap}
                  disabled={!superAdmin}
                  onChange={(e) => setPhoneCap(e.target.value)}
                />
              </div>
              <div>
                <Label>{t("Duplicate window (days)")}</Label>
                <Input
                  type="number"
                  value={dupWindow}
                  disabled={!superAdmin}
                  onChange={(e) => setDupWindow(e.target.value)}
                />
              </div>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <Switch checked={apiEnabled} disabled={!superAdmin} onCheckedChange={setApiEnabled} />
              {t("Enable WhatsApp API sending (needs the Vercel env vars above)")}
            </label>
            {apiEnabled && !centre?.settings.api_enabled && (
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={confirmEnable}
                  onChange={(e) => setConfirmEnable(e.target.checked)}
                />
                {t("I confirm the Meta app, phone number id and token are set in Vercel")}
              </label>
            )}
            {superAdmin && (
              <Button
                disabled={settingsMutation.isPending}
                onClick={() => settingsMutation.mutate()}
              >
                {t("Save settings")}
              </Button>
            )}
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
