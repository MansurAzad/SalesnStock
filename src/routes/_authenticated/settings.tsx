import { logoSrc } from "@/lib/brand";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Check, DatabaseBackup, Download, RotateCcw, Send, Trash2, Upload, X } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { nightlyDeliveryErrorHttpStatus, nightlyDeliveryErrorText } from "@/lib/boss-nightly";
import { PageHeader } from "@/components/BranchPicker";
import { useMe, useSettings } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { HqOnly } from "@/components/HqOnly";
import { MyPhotoRow } from "@/components/MyPhoto";
import { NightlyAutoSaveCard } from "@/components/NightlyAutoSave";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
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

export const Route = createFileRoute("/_authenticated/settings")({
  head: () => ({
    meta: [
      { title: "Branding settings — Dealer ERP" },
      { name: "description", content: "Company name, logo and invoice details." },
    ],
  }),
  component: SettingsPage,
});

const fields = [
  ["company_name", "Company name"],
  ["tagline", "Tagline"],
  ["logo_url", "Logo image link (https://...)"],
  ["phone", "Phone"],
  ["address", "Address"],
] as const;

/** Readiness of one nightly channel, from GET /api/boss-nightly-status (booleans only). */
type NightlyChannelStatus = {
  enabled: boolean;
  addressSet?: boolean;
  chatIdSet?: boolean;
  serverConfigured: boolean;
  ready: boolean;
};

type NightlyStatus = {
  configuredTime: string;
  cronSchedule: string;
  scheduleMatches: boolean;
  email: NightlyChannelStatus;
  telegram: NightlyChannelStatus;
  anyChannelReady: boolean;
};

type NightlyChannelResult =
  | { success: true; providerMessageId: string | null; warnings?: string[] }
  | {
      success: false;
      retryable: boolean;
      errorCode: string;
    };

type NightlyTestReport = {
  date: string;
  branches: number;
  sent: number;
  failed: number;
  skipped?: string;
  results: {
    branchId: string;
    branchName: string;
    telegram: NightlyChannelResult | "disabled";
    email: NightlyChannelResult | "disabled";
  }[];
};

type NightlyLastTest = {
  at: string;
  date: string;
  branches: number;
  sent: number;
  failed: number;
  skipped?: string | null;
};

const NIGHTLY_LAST_TEST_KEY = "nightly-last-test";

function loadNightlyLastTest(): NightlyLastTest | null {
  try {
    const raw = localStorage.getItem(NIGHTLY_LAST_TEST_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as NightlyLastTest;
    if (!parsed || typeof parsed.at !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

/** One readiness row in the nightly status panel (green tick / red cross). */
function NightlyStatusRow({
  label,
  ready,
  detail,
}: {
  label: string;
  ready: boolean;
  detail: string;
}) {
  return (
    <div className="flex items-start gap-2 text-sm">
      {ready ? (
        <Check className="mt-0.5 h-4 w-4 shrink-0 text-green-600" />
      ) : (
        <X className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
      )}
      <div className="min-w-0">
        <span className="font-medium">{label}</span>
        <span className="text-muted-foreground"> — {detail}</span>
      </div>
    </div>
  );
}

/** Ready / not-ready for one channel, with the plain-words reason when not ready. */
function nightlyChannelDetail(
  channel: NightlyChannelStatus,
  missingDestination: string,
  missingServer: string,
  t: (s: string) => string,
): { ready: boolean; detail: string } {
  if (!channel.enabled) return { ready: false, detail: t("Switch is off") };
  const destinationSet = channel.addressSet ?? channel.chatIdSet ?? false;
  if (!destinationSet) return { ready: false, detail: t(missingDestination) };
  if (!channel.serverConfigured) return { ready: false, detail: t(missingServer) };
  return { ready: true, detail: t("Ready") };
}

/** One channel's outcome inside a test result: sent, off, or the failure reason. */
function NightlyChannelResultLine({
  label,
  channel,
  t,
}: {
  label: string;
  channel: NightlyChannelResult | "disabled";
  t: (s: string) => string;
}) {
  if (channel === "disabled") {
    return (
      <div className="flex items-start gap-2 text-sm text-muted-foreground">
        <span className="font-medium">{label}</span>
        <span>— {t("Off")}</span>
      </div>
    );
  }
  if (channel.success) {
    const warnings = channel.warnings ?? [];
    return (
      <div className="flex items-start gap-2 text-sm">
        <Check className="mt-0.5 h-4 w-4 shrink-0 text-green-600" />
        <span>
          <span className="font-medium">{label}</span> —{" "}
          {warnings.length > 0 ? t("Sent, but with warnings") : t("Sent")}
          {warnings.map((warning) => (
            <span key={warning} className="block text-xs text-amber-700 dark:text-amber-400">
              {warning}
            </span>
          ))}
        </span>
      </div>
    );
  }
  const httpStatus = nightlyDeliveryErrorHttpStatus(channel.errorCode);
  return (
    <div className="flex items-start gap-2 text-sm">
      <X className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
      <span>
        <span className="font-medium">{label}</span> —{" "}
        {t(nightlyDeliveryErrorText(channel.errorCode))}
        {httpStatus !== null ? ` (HTTP ${httpStatus})` : ""}
      </span>
    </div>
  );
}

function SettingsPage() {
  const { t } = useT();
  const { data: me } = useMe();
  const { data } = useSettings();
  const qc = useQueryClient();
  const [f, setF] = useState<Record<string, string>>({});
  const [loaded, setLoaded] = useState(false);
  const [allowStaffProductCreation, setAllowStaffProductCreation] = useState(false);
  const [allowStaffPurchasing, setAllowStaffPurchasing] = useState(false);
  const [nightlyTime, setNightlyTime] = useState("22:00");
  const [nightlyEmail, setNightlyEmail] = useState("");
  const [nightlyTelegramChatId, setNightlyTelegramChatId] = useState("");
  const [nightlyEmailEnabled, setNightlyEmailEnabled] = useState(false);
  const [nightlyTelegramEnabled, setNightlyTelegramEnabled] = useState(false);
  useEffect(() => {
    // The form is filled once. A later refetch (another admin saved, the tab
    // regained focus) must not throw away what this admin has typed.
    if (data && !loaded) {
      setF(
        Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v == null ? "" : String(v)])),
      );
      setAllowStaffProductCreation(data.allow_staff_product_creation);
      setAllowStaffPurchasing(data.allow_staff_purchasing);
      setNightlyTime(data.nightly_time || "22:00");
      setNightlyEmail(data.nightly_email ?? "");
      setNightlyTelegramChatId(data.nightly_telegram_chat_id ?? "");
      setNightlyEmailEnabled(data.nightly_email_enabled);
      setNightlyTelegramEnabled(data.nightly_telegram_enabled);
      setLoaded(true);
    }
  }, [data, loaded]);

  async function save() {
    const logo = f["logo_url"]?.trim() ?? "";
    if (logo && !/^https?:\/\//i.test(logo)) {
      toast.error("Logo link must start with http:// or https://");
      return;
    }
    const { error } = await supabase
      .from("app_settings")
      .update({
        company_name: f["company_name"] || "Dealer ERP",
        tagline: f["tagline"] || null,
        logo_url: logo || null,
        phone: f["phone"] || null,
        address: f["address"] || null,
        invoice_footer: f["invoice_footer"] || null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", 1);
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Saved");
    qc.invalidateQueries({ queryKey: ["settings"] });
  }

  async function saveStaffAccess() {
    const { error } = await supabase
      .from("app_settings")
      .update({
        allow_staff_product_creation: allowStaffProductCreation,
        allow_staff_purchasing: allowStaffPurchasing,
        updated_at: new Date().toISOString(),
      })
      .eq("id", 1);
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Staff access settings saved");
    qc.invalidateQueries({ queryKey: ["settings"] });
  }

  /**
   * Save the nightly form. Returns false when validation or the save
   * itself fails (the error is already toasted). The test-send button
   * calls this first with `silentSuccess` so the settings it tests are
   * exactly the settings on screen — an unsaved change is never tested.
   */
  async function saveNightly(silentSuccess = false): Promise<boolean> {
    if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(nightlyTime.trim())) {
      toast.error(t("Send time must be HH:MM, for example 22:00"));
      return false;
    }
    if (nightlyEmailEnabled && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nightlyEmail.trim())) {
      toast.error(t("Enter a valid email address for the nightly summary"));
      return false;
    }
    if (nightlyTelegramEnabled && !nightlyTelegramChatId.trim()) {
      toast.error(t("Enter the Telegram chat id for the nightly summary"));
      return false;
    }
    // Saved through set_nightly_settings (migration 0060): the
    // app_settings UPDATE policy is can_write_hq-only, so the owner
    // could never save directly. The RPC validates server-side and
    // updates ONLY the five nightly_* columns, for super_admin or owner.
    const { error } = await supabase.rpc("set_nightly_settings", {
      _time: nightlyTime.trim(),
      _email: nightlyEmail.trim() || null,
      _chat_id: nightlyTelegramChatId.trim() || null,
      _email_enabled: nightlyEmailEnabled,
      _telegram_enabled: nightlyTelegramEnabled,
    });
    if (error) {
      toast.error(error.message);
      return false;
    }
    if (!silentSuccess) toast.success(t("Nightly summary settings saved"));
    qc.invalidateQueries({ queryKey: ["settings"] });
    qc.invalidateQueries({ queryKey: ["nightly-status"] });
    return true;
  }

  const canEdit = !!me?.canWriteHq;
  // The nightly summary is Super Admin + Owner: dealer_admin and other
  // HQ roles never see the card, and the status/test endpoints enforce
  // the same gate server-side (migration 0060). The owner sees ONLY this
  // card — every other settings card is hidden from them below.
  const isSuperAdmin = (me?.roles ?? []).includes("super_admin");
  const isOwner = (me?.roles ?? []).includes("owner");
  const canManageNightly = isSuperAdmin || isOwner;

  // Delivery readiness, from the server (booleans only — no secrets).
  // Refreshed after every save and every test send.
  const {
    data: nightlyStatus,
    isLoading: nightlyStatusLoading,
    isError: nightlyStatusError,
  } = useQuery({
    queryKey: ["nightly-status"],
    enabled: canManageNightly,
    queryFn: async (): Promise<NightlyStatus> => {
      const { data: s } = await supabase.auth.getSession();
      const res = await fetch("/api/boss-nightly-status", {
        headers: { Authorization: `Bearer ${s.session?.access_token ?? ""}` },
      });
      if (!res.ok) throw new Error("Could not check delivery status");
      return (await res.json()) as NightlyStatus;
    },
  });

  const [testingNightly, setTestingNightly] = useState(false);
  const [nightlyTestResult, setNightlyTestResult] = useState<NightlyTestReport | null>(null);
  const [nightlyLastTest, setNightlyLastTest] = useState<NightlyLastTest | null>(null);
  useEffect(() => {
    setNightlyLastTest(loadNightlyLastTest());
  }, []);

  /** Save the form first, then send today's summary through the enabled channels. */
  async function testNightly() {
    if (testingNightly) return;
    setTestingNightly(true);
    try {
      const saved = await saveNightly(true);
      if (!saved) return;
      const { data: s } = await supabase.auth.getSession();
      const res = await fetch("/api/boss-nightly-test", {
        method: "POST",
        headers: { Authorization: `Bearer ${s.session?.access_token ?? ""}` },
      });
      if (!res.ok) {
        toast.error(t("Test send failed. Please try again."));
        return;
      }
      const report = (await res.json()) as NightlyTestReport;
      setNightlyTestResult(report);
      const last: NightlyLastTest = {
        at: new Date().toISOString(),
        date: report.date,
        branches: report.branches,
        sent: report.sent,
        failed: report.failed,
        skipped: report.skipped ?? null,
      };
      setNightlyLastTest(last);
      try {
        localStorage.setItem(NIGHTLY_LAST_TEST_KEY, JSON.stringify(last));
      } catch {
        // Private mode / full storage: the on-screen result still shows.
      }
      qc.invalidateQueries({ queryKey: ["nightly-status"] });
    } catch {
      toast.error(t("Test send failed. Please try again."));
    } finally {
      setTestingNightly(false);
    }
  }
  const [backupLabel, setBackupLabel] = useState("Application data backup");
  const [creatingBackup, setCreatingBackup] = useState(false);
  const [pendingUpload, setPendingUpload] = useState<Record<string, unknown> | null>(null);
  const [restoreText, setRestoreText] = useState("");
  const [historyRestoreId, setHistoryRestoreId] = useState("");
  const [historyRestoreText, setHistoryRestoreText] = useState("");
  const [resetScope, setResetScope] = useState("operational");
  const [resetText, setResetText] = useState("");
  const [resetting, setResetting] = useState(false);

  const { data: backups = [], isLoading: backupsLoading } = useQuery({
    queryKey: ["admin-backups"],
    enabled: canEdit,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("admin_backups")
        .select("id,label,row_count,checksum,created_by,created_at")
        .order("created_at", { ascending: false })
        .limit(50);
      if (error) throw error;
      return data ?? [];
    },
  });

  function downloadPayload(payload: unknown, label: string) {
    const json = JSON.stringify(payload, null, 2);
    const blob = new Blob([json], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `salesnstock-backup-${new Date().toISOString().replace(/[:.]/g, "-")}-${label
      .replace(/[^a-z0-9]+/gi, "-")
      .toLowerCase()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }

  async function createBackup(download = true) {
    setCreatingBackup(true);
    try {
      const { data: backupId, error } = await supabase.rpc("create_admin_backup", {
        _label: backupLabel.trim() || "Application data backup",
      });
      if (error) throw error;
      if (!backupId) throw new Error("Backup was not created");

      const { data: backup, error: readError } = await supabase
        .from("admin_backups")
        .select("payload,label")
        .eq("id", backupId)
        .single();
      if (readError) throw readError;
      if (download && backup) downloadPayload(backup.payload, backup.label);

      toast.success(`Backup created — ${backup?.label ?? backupLabel}`);
      qc.invalidateQueries({ queryKey: ["admin-backups"] });
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setCreatingBackup(false);
    }
  }

  async function readUpload(file: File | undefined) {
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        (parsed as { format?: unknown }).format !== "salesnstock-full-backup-v1"
      ) {
        throw new Error("This is not a valid SalesnStock application data backup");
      }
      setPendingUpload(parsed as Record<string, unknown>);
      setRestoreText("");
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  async function restoreUpload() {
    if (!pendingUpload) return;
    try {
      const { error } = await supabase.rpc("restore_admin_payload", {
        _payload: pendingUpload as never,
        _confirmation: restoreText,
      });
      if (error) throw error;
      toast.success("Backup restored successfully");
      setPendingUpload(null);
      setRestoreText("");
      await qc.cancelQueries();
      qc.clear();
      window.location.reload();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  async function restoreHistory() {
    if (!historyRestoreId) return;
    try {
      const { error } = await supabase.rpc("restore_admin_backup", {
        _backup_id: historyRestoreId,
        _confirmation: historyRestoreText,
      });
      if (error) throw error;
      toast.success("Backup restored successfully");
      setHistoryRestoreId("");
      setHistoryRestoreText("");
      await qc.cancelQueries();
      qc.clear();
      window.location.reload();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  async function deleteBackup(id: string) {
    if (!window.confirm("Delete this backup record? A downloaded copy is not removed.")) return;
    const { error } = await supabase.from("admin_backups").delete().eq("id", id);
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Backup record deleted");
    qc.invalidateQueries({ queryKey: ["admin-backups"] });
  }

  async function resetData() {
    setResetting(true);
    try {
      const { error } = await supabase.rpc("reset_admin_data", {
        _scope: resetScope,
        _confirmation: resetText,
      });
      if (error) throw error;
      toast.success("Data reset completed");
      setResetText("");
      await qc.cancelQueries();
      qc.clear();
      window.location.reload();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setResetting(false);
    }
  }
  return (
    <HqOnly>
      <div className="max-w-5xl space-y-6">
        <PageHeader title={t("Settings")} />
        {/* My profile photo (0084) — own photo only. Staff who cannot
            open Settings use the same dialog from the Messenger list
            header (their own photo button). */}
        <Card className="space-y-3 p-6">
          <h2 className="font-semibold">{t("My photo")}</h2>
          <MyPhotoRow
            myName={me?.full_name ?? me?.email ?? ""}
            myAvatarPath={me?.avatar_url ?? null}
            onChanged={() => void qc.invalidateQueries({ queryKey: ["me"] })}
          />
        </Card>
        {/* Nightly report auto-save permission for this device. */}
        <NightlyAutoSaveCard />
        {isSuperAdmin && (
          <Card className="space-y-3 p-6">
            <h2 className="font-semibold">{t("Call recordings")}</h2>
            <p className="text-sm text-muted-foreground">
              {t(
                "Every connected staff call is recorded on both phones — both sides see the recording notice during the call. Only Super Admin can listen here.",
              )}
            </p>
            <Button asChild variant="outline" className="w-fit">
              <Link to="/call-recordings">{t("Open call recordings")}</Link>
            </Button>
          </Card>
        )}
        {!isOwner && (
          <Card className="space-y-4 p-6">
            {fields.map(([k, l]) => (
              <div key={k} className="space-y-1">
                <Label>{l}</Label>
                <Input
                  disabled={!canEdit}
                  value={f[k] ?? ""}
                  onChange={(e) => setF({ ...f, [k]: e.target.value })}
                />
              </div>
            ))}
            {
              <img
                src={logoSrc(f["logo_url"])}
                alt="Logo preview"
                className="h-16 w-auto rounded border object-contain p-1"
              />
            }
            <div className="space-y-1">
              <Label>Invoice / label footer</Label>
              <Textarea
                disabled={!canEdit}
                value={f["invoice_footer"] ?? ""}
                onChange={(e) => setF({ ...f, invoice_footer: e.target.value })}
              />
            </div>
            {canEdit && <Button onClick={save}>{t("Save")}</Button>}
          </Card>
        )}

        {canEdit && (
          <>
            <Card className="space-y-5 p-6">
              <div>
                <h2 className="font-semibold">Staff product & purchase access</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  {t(
                    "These switches allow assigned branch staff (Branch Manager, Sales/Cashier and Accountant) to use the selected workflows. Branch products stay private to that branch; admins can see all branches.",
                  )}{" "}
                  {t("Changes are enforced by database permissions as well as the interface.")}
                </p>
              </div>
              <div className="space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="space-y-1">
                    <Label htmlFor="allow-staff-products">Allow staff to add products</Label>
                    <p className="text-sm text-muted-foreground">
                      {t(
                        "Staff may add a new product from Inventory → Products. They cannot edit or delete existing products.",
                      )}
                    </p>
                  </div>
                  <Switch
                    id="allow-staff-products"
                    checked={allowStaffProductCreation}
                    onCheckedChange={setAllowStaffProductCreation}
                    aria-label="Allow staff to add products"
                  />
                </div>
                <div className="flex items-start justify-between gap-4">
                  <div className="space-y-1">
                    <Label htmlFor="allow-staff-purchasing">
                      {t("Allow staff to prepare purchase orders")}
                    </Label>
                    <p className="text-sm text-muted-foreground">
                      {t(
                        "Assigned branch staff may prepare and submit purchase orders, receive stock after approval, record supplier payments and return eligible items for their own branch. The creator or submitter cannot approve their own order.",
                      )}
                    </p>
                  </div>
                  <Switch
                    id="allow-staff-purchasing"
                    checked={allowStaffPurchasing}
                    onCheckedChange={setAllowStaffPurchasing}
                    aria-label="Allow staff to prepare purchase orders"
                  />
                </div>
              </div>
              <Button onClick={() => void saveStaffAccess()}>Save staff access</Button>
            </Card>

            <Card className="space-y-5 p-6">
              <div className="flex items-start gap-3">
                <DatabaseBackup className="mt-0.5 h-5 w-5 text-primary" />
                <div>
                  <h2 className="font-semibold">Application Data Backup & Restore</h2>
                  <p className="text-sm text-muted-foreground">
                    Creates a JSON snapshot of public application data, including settings,
                    branches, user profiles and roles, inventory, sales, purchases, finance, payroll
                    and audit history. Supabase Auth accounts and credentials are not included.
                    Restoring requires the matching Auth user IDs to already exist in Supabase. This
                    is not a complete Supabase project backup; keep the downloaded file secure.
                    {` ${t("Before relying on a backup, sync every showroom device and resolve its conflicts. Pending offline operations stored only on a device are not included. Test restores on staging, never production.")}`}
                  </p>
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-[1fr_auto_auto]">
                <div className="space-y-1">
                  <Label htmlFor="backup-label">Backup name</Label>
                  <Input
                    id="backup-label"
                    value={backupLabel}
                    onChange={(e) => setBackupLabel(e.target.value)}
                  />
                </div>
                <Button
                  className="sm:mt-6"
                  onClick={() => void createBackup(true)}
                  disabled={creatingBackup}
                >
                  <Download className="mr-2 h-4 w-4" />
                  {creatingBackup ? "Creating…" : "Create & download"}
                </Button>
                <Button
                  className="sm:mt-6"
                  variant="outline"
                  onClick={() => void createBackup(false)}
                  disabled={creatingBackup}
                >
                  Save only
                </Button>
              </div>

              <div className="space-y-2">
                <Label htmlFor="backup-upload">Restore from a downloaded JSON backup</Label>
                <Input
                  id="backup-upload"
                  type="file"
                  accept=".json,application/json"
                  onChange={(e) => void readUpload(e.target.files?.[0])}
                />
                <p className="text-xs text-muted-foreground">
                  Restore replaces public application data after checksum and format validation.
                  Authentication accounts and password credentials are not included or deleted. The
                  target Supabase project must already contain the Auth users referenced by the
                  backup.
                </p>
              </div>

              <AlertDialog
                open={!!pendingUpload}
                onOpenChange={(open) => {
                  if (!open) {
                    setPendingUpload(null);
                    setRestoreText("");
                  }
                }}
              >
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Restore this application data snapshot?</AlertDialogTitle>
                    <AlertDialogDescription>
                      This will replace branches, stock, sales, purchases, accounts, payroll,
                      expenses and audit data with the uploaded snapshot. Matching Supabase Auth
                      users must already exist and are not restored by this file. Download a fresh
                      backup first. Type <strong>RESTORE</strong> to continue.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <Input
                    value={restoreText}
                    onChange={(e) => setRestoreText(e.target.value)}
                    placeholder="RESTORE"
                    aria-label="Restore confirmation"
                  />
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                      disabled={restoreText !== "RESTORE"}
                      onClick={() => void restoreUpload()}
                    >
                      <Upload className="mr-2 h-4 w-4" />
                      Restore backup
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </Card>

            <Card>
              <div className="border-b p-5">
                <h2 className="font-semibold">Saved backup history</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  Maximum 50 most recent server-side snapshots. Download important backups offline.
                </p>
              </div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Created</TableHead>
                    <TableHead>Name</TableHead>
                    <TableHead className="text-right">Rows</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {backups.map((b) => (
                    <TableRow key={b.id}>
                      <TableCell className="whitespace-nowrap text-xs">
                        {new Date(b.created_at).toLocaleString()}
                      </TableCell>
                      <TableCell>{b.label}</TableCell>
                      <TableCell className="text-right tabular">{b.row_count}</TableCell>
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-1">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setHistoryRestoreId(b.id)}
                          >
                            <RotateCcw className="mr-1 h-3.5 w-3.5" />
                            Restore
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Delete backup ${b.label}`}
                            onClick={() => void deleteBackup(b.id)}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                  {backupsLoading && (
                    <TableRow>
                      <TableCell colSpan={4} className="py-8 text-center text-muted-foreground">
                        Loading backups…
                      </TableCell>
                    </TableRow>
                  )}
                  {!backupsLoading && backups.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={4} className="py-8 text-center text-muted-foreground">
                        No server-side backup history.
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </Card>

            <AlertDialog
              open={!!historyRestoreId}
              onOpenChange={(open) => {
                if (!open) {
                  setHistoryRestoreId("");
                  setHistoryRestoreText("");
                }
              }}
            >
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Restore this saved snapshot?</AlertDialogTitle>
                  <AlertDialogDescription>
                    The full application database data will be replaced by this snapshot. Type{" "}
                    <strong>RESTORE</strong> to confirm.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <Input
                  value={historyRestoreText}
                  onChange={(e) => setHistoryRestoreText(e.target.value)}
                  placeholder="RESTORE"
                  aria-label="Saved backup restore confirmation"
                />
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction
                    disabled={historyRestoreText !== "RESTORE"}
                    onClick={() => void restoreHistory()}
                  >
                    Restore snapshot
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>

            <Card className="border-destructive/40 space-y-4 p-6">
              <div>
                <h2 className="font-semibold text-destructive">Permanent Data Reset</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  Choose the reset scope carefully. Reset actions are audited and cannot be undone
                  unless a backup is restored.
                </p>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label>Reset scope</Label>
                  <Select value={resetScope} onValueChange={setResetScope}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="operational">Operational reset</SelectItem>
                      <SelectItem value="master">Master + operational reset</SelectItem>
                      <SelectItem value="factory">Factory reset</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="rounded-md border p-3 text-sm">
                {resetScope === "operational" && (
                  <>
                    Clears sales, purchases, stock, transfers, expenses, finance, payroll,
                    transactions and customer records. Preserves users, branches, products,
                    suppliers and finance partners.
                  </>
                )}
                {resetScope === "master" && (
                  <>
                    Clears all operational data plus branches, products, suppliers, partners,
                    employees and customers. Preserves app settings and administrator accounts.
                  </>
                )}
                {resetScope === "factory" && (
                  <>
                    Clears all application data, removes other public profiles and roles, resets
                    branding to defaults and keeps only the current administrator as Super Admin.
                    Authentication accounts themselves are not deleted.
                  </>
                )}
              </div>

              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button variant="destructive" disabled={resetting}>
                    <Trash2 className="mr-2 h-4 w-4" />
                    Reset {resetScope} data
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Permanently reset {resetScope} data?</AlertDialogTitle>
                    <AlertDialogDescription>
                      Create and download a backup before continuing. Type{" "}
                      <strong>{resetScope.toUpperCase()}</strong> to confirm.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <Input
                    value={resetText}
                    onChange={(e) => setResetText(e.target.value)}
                    placeholder={resetScope.toUpperCase()}
                    aria-label="Reset confirmation"
                  />
                  <AlertDialogFooter>
                    <AlertDialogCancel onClick={() => setResetText("")}>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                      disabled={resetText !== resetScope.toUpperCase() || resetting}
                      onClick={() => void resetData()}
                    >
                      Reset permanently
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </Card>
          </>
        )}

        {canManageNightly && (
          <Card className="space-y-5 p-6">
            <div>
              <h2 className="font-semibold">{t("Nightly summary")}</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {t(
                  "Every night each branch's daily summary is rendered as an image at the time below and sent through the channels you enable. The owner can also download the image in the app with no setup.",
                )}
              </p>
              {isOwner && (
                <p className="mt-1 text-sm font-semibold text-primary">
                  {t("Only the nightly summary settings are shown for the Owner account.")}
                </p>
              )}
            </div>
            <div className="space-y-1">
              <Label htmlFor="nightly-time">{t("Send time (Dhaka)")}</Label>
              <Input
                id="nightly-time"
                type="time"
                value={nightlyTime}
                onChange={(e) => setNightlyTime(e.target.value)}
              />
              <p className="text-sm text-muted-foreground">
                {t(
                  "If you change the send time, the scheduled job in vercel.json must move to the same time (UTC = Dhaka time minus 6 hours) and be redeployed.",
                )}
              </p>
            </div>
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-4">
                <div className="flex-1 space-y-1">
                  <Label htmlFor="nightly-email">{t("Send by email")}</Label>
                  <Input
                    id="nightly-email"
                    type="email"
                    placeholder="owner@example.com"
                    value={nightlyEmail}
                    onChange={(e) => setNightlyEmail(e.target.value)}
                  />
                </div>
                <Switch
                  id="nightly-email-enabled"
                  checked={nightlyEmailEnabled}
                  onCheckedChange={setNightlyEmailEnabled}
                  aria-label="Send by email"
                />
              </div>
              <div className="flex items-start justify-between gap-4">
                <div className="flex-1 space-y-1">
                  <Label htmlFor="nightly-telegram-chat-id">{t("Send by Telegram")}</Label>
                  <Input
                    id="nightly-telegram-chat-id"
                    inputMode="numeric"
                    placeholder="123456789"
                    value={nightlyTelegramChatId}
                    onChange={(e) => setNightlyTelegramChatId(e.target.value)}
                  />
                  <p className="text-sm text-muted-foreground">
                    {t(
                      "The Telegram bot token is set on the server (TELEGRAM_BOT_TOKEN), not here. Message the bot once, then paste your chat id above.",
                    )}
                  </p>
                </div>
                <Switch
                  id="nightly-telegram-enabled"
                  checked={nightlyTelegramEnabled}
                  onCheckedChange={setNightlyTelegramEnabled}
                  aria-label="Send by Telegram"
                />
              </div>
            </div>

            <div className="space-y-3 rounded-md border p-4">
              <h3 className="font-semibold">{t("Delivery status")}</h3>
              {nightlyStatusLoading && (
                <p className="text-sm text-muted-foreground">{t("Checking delivery status…")}</p>
              )}
              {nightlyStatusError && (
                <p className="text-sm text-destructive">
                  {t("Could not check delivery status. Save the settings and try again.")}
                </p>
              )}
              {nightlyStatus && (
                <>
                  <NightlyStatusRow
                    label={t("Send by email")}
                    {...nightlyChannelDetail(
                      nightlyStatus.email,
                      "No email address saved",
                      "Email sending is not set up on the server",
                      t,
                    )}
                  />
                  <NightlyStatusRow
                    label={t("Send by Telegram")}
                    {...nightlyChannelDetail(
                      nightlyStatus.telegram,
                      "No Telegram chat id saved",
                      "Telegram bot is not set up on the server",
                      t,
                    )}
                  />
                  <NightlyStatusRow
                    label={t("Schedule")}
                    ready={nightlyStatus.scheduleMatches}
                    detail={
                      nightlyStatus.scheduleMatches
                        ? t("Send time matches the scheduled job")
                        : t(
                            "Send time does not match the scheduled job. Move the cron entry in vercel.json to the UTC equivalent of the send time (Dhaka minus 6 hours) and redeploy, or set the time back to the scheduled time.",
                          )
                    }
                  />
                  <p className="text-xs text-muted-foreground">
                    {t("Send time")} {nightlyStatus.configuredTime} · {t("Scheduled job")}{" "}
                    {nightlyStatus.cronSchedule}
                  </p>
                </>
              )}
            </div>

            <div className="flex flex-col gap-2 sm:flex-row">
              <Button onClick={() => void saveNightly()}>{t("Save nightly settings")}</Button>
              <Button
                variant="outline"
                onClick={() => void testNightly()}
                disabled={testingNightly}
              >
                <Send className="mr-2 h-4 w-4" />
                {testingNightly ? t("Sending test…") : t("Send test now")}
              </Button>
            </div>
            <p className="text-sm text-muted-foreground">
              {t(
                "Test send saves the settings above first, then sends today's summary now through the enabled channels.",
              )}
            </p>

            {nightlyTestResult && (
              <div className="space-y-3 rounded-md border p-4">
                <h3 className="font-semibold">
                  {t("Test result")} — {nightlyTestResult.date}
                </h3>
                {nightlyTestResult.skipped === "no_channels_enabled" ? (
                  <p className="text-sm text-muted-foreground">
                    {t("Nothing to send — enable email or Telegram first.")}
                  </p>
                ) : (
                  <>
                    <p className="text-sm">
                      {t("Sent")}: {nightlyTestResult.sent} · {t("Failed")}:{" "}
                      {nightlyTestResult.failed} · {t("Branches")}: {nightlyTestResult.branches}
                    </p>
                    {nightlyTestResult.results.map((r) => (
                      <div
                        key={r.branchId}
                        className="space-y-1 border-t pt-2 first:border-t-0 first:pt-0"
                      >
                        <p className="text-sm font-medium">{r.branchName}</p>
                        <NightlyChannelResultLine
                          label={t("Send by email")}
                          channel={r.email}
                          t={t}
                        />
                        <NightlyChannelResultLine
                          label={t("Send by Telegram")}
                          channel={r.telegram}
                          t={t}
                        />
                      </div>
                    ))}
                  </>
                )}
              </div>
            )}

            <p className="text-sm text-muted-foreground">
              {nightlyLastTest
                ? `${t("Last test:")} ${new Date(nightlyLastTest.at).toLocaleString()} — ${t("Sent")}: ${nightlyLastTest.sent}, ${t("Failed")}: ${nightlyLastTest.failed}`
                : t("No test sent yet")}
            </p>
          </Card>
        )}
      </div>
    </HqOnly>
  );
}
