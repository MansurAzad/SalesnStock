import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  DatabaseBackup,
  Download,
  FolderOpen,
  RotateCcw,
  Send,
  Trash2,
  Upload,
} from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useT } from "@/lib/i18n";
import { ADMIN_BACKUPS_BUCKET, BACKUP_FORMAT_V1, planRestoreUpload } from "@/lib/admin-backup";
import {
  downloadLatestAutoBackup,
  pickAutoSaveFolder,
  savedFolderName,
  supportsDirectoryPicker,
} from "@/lib/nightly-auto-save";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { Progress } from "@/components/ui/progress";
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

/**
 * Settings -> Backup, Restore & Reset (Super Admin only; the card is
 * not rendered for anyone else and every endpoint/RPC re-checks).
 *
 * v2 backup = one .zip with ALL 55 tables + every storage object
 * (chat voice/media, avatars, call recordings, nightly reports)
 * and a sha256 manifest. Nightly 22:00 auto-backup sends the same
 * file to Telegram (split into parts over 49MB) and stores it for
 * local-folder saving on app open. v1 JSON backups still restore.
 * Honest limits are stated on the card: no Auth passwords/secrets,
 * no unsynced offline queue, PWA cannot write while closed.
 */

type RestorePreview = {
  importId: string;
  label: string;
  createdAt: string;
  totalRows: number;
  tables: { name: string; rows: number }[];
  buckets: { bucket: string; status: string; objects: number; bytes: number }[];
  totalStorageObjects: number;
  totalStorageBytes: number;
  missingAuthUsers: string[];
};

type AutoStatus = {
  settings: {
    telegramEnabled: boolean;
    localEnabled: boolean;
    telegramChatId: string | null;
    telegramTokenSet: boolean;
  };
  last: {
    date: string;
    status: string;
    detail: Record<string, unknown> | null;
    updatedAt: string;
  } | null;
  downloadUrl: string | null;
};

async function authHeaders(): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  return { Authorization: `Bearer ${data.session?.access_token ?? ""}` };
}

async function apiJson<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(await authHeaders()), "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error(data?.error ?? `Request failed (${res.status})`);
  return data as T;
}

async function sha256OfFile(file: File): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function AdminBackupCard() {
  const { t } = useT();
  const qc = useQueryClient();
  const [label, setLabel] = useState("Complete backup");
  const [exporting, setExporting] = useState(false);
  const [exportBytes, setExportBytes] = useState(0);
  const [restoreStage, setRestoreStage] = useState("");
  const [preview, setPreview] = useState<RestorePreview | null>(null);
  const [restoreText, setRestoreText] = useState("");
  const [mirror, setMirror] = useState(true);
  const [applying, setApplying] = useState(false);
  const [storageFailures, setStorageFailures] = useState<
    { bucket: string; path: string; error: string }[]
  >([]);
  const [v1Upload, setV1Upload] = useState<Record<string, unknown> | null>(null);
  const [v1Text, setV1Text] = useState("");
  const [historyRestoreId, setHistoryRestoreId] = useState("");
  const [historyText, setHistoryText] = useState("");
  const [resetScope, setResetScope] = useState<"operational" | "master" | "factory">("operational");
  const [resetText, setResetText] = useState("");
  const [purgeStorage, setPurgeStorage] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [runningAuto, setRunningAuto] = useState(false);
  const [folder, setFolder] = useState<string | null>(null);

  const { data: backups = [], isLoading: backupsLoading } = useQuery({
    queryKey: ["admin-backups"],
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

  const {
    data: autoStatus,
    error: autoStatusError,
    refetch: refetchAuto,
  } = useQuery({
    queryKey: ["admin-auto-backup-status"],
    queryFn: () => apiJson<AutoStatus>("/api/admin-backup/auto-status"),
  });

  async function exportBackup() {
    setExporting(true);
    setExportBytes(0);
    try {
      const res = await fetch("/api/admin-backup/export", {
        method: "POST",
        headers: { ...(await authHeaders()), "Content-Type": "application/json" },
        body: JSON.stringify({ label: label.trim() || "Complete backup" }),
      });
      if (!res.ok || !res.body) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error ?? `Backup failed (${res.status})`);
      }
      const disposition = res.headers.get("content-disposition") ?? "";
      const fileName = /filename="([^"]+)"/.exec(disposition)?.[1] ?? "salesnstock-backup.zip";
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          total += value.length;
          setExportBytes(total);
        }
      }
      const blob = new Blob(chunks as BlobPart[], { type: "application/zip" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      toast.success(t("Complete backup downloaded"));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setExporting(false);
    }
  }

  async function prepareRestore(files: FileList | null) {
    if (!files || files.length === 0) return;
    const list = [...files];
    // Legacy v1 JSON keeps its old restore path.
    if (list.length === 1 && list[0]!.name.toLowerCase().endsWith(".json")) {
      try {
        const parsed = JSON.parse(await list[0]!.text()) as Record<string, unknown>;
        if (parsed["format"] !== BACKUP_FORMAT_V1) {
          throw new Error(t("This is not a valid SalesnStock backup file"));
        }
        setV1Upload(parsed);
        setV1Text("");
      } catch (e) {
        toast.error((e as Error).message);
      }
      return;
    }
    setRestoreStage(t("Checking files…"));
    try {
      // M3: a single zip over the storage cap is sliced into parts
      // in the browser before upload (restore accepts parts).
      const uploadFiles: File[] = [];
      for (const file of list) {
        const plan = planRestoreUpload(file.name, file.size);
        if (plan.length === 1) {
          uploadFiles.push(file);
        } else {
          toast.info(
            t("Large backup file — splitting into parts for upload"),
          );
          for (const part of plan) {
            uploadFiles.push(
              new File([file.slice(part.start, part.end)], part.name, {
                type: "application/zip",
              }),
            );
          }
        }
      }
      const meta = [];
      for (const file of uploadFiles) {
        meta.push({ name: file.name, size: file.size, sha256: await sha256OfFile(file) });
      }
      const prepared = await apiJson<{
        sessionId: string;
        uploads: { name: string; path: string; token: string; sha256: string }[];
      }>("/api/admin-backup/restore-prepare", { files: meta });
      for (const [index, upload] of prepared.uploads.entries()) {
        setRestoreStage(`${t("Uploading backup file")} ${index + 1}/${prepared.uploads.length}…`);
        const file = uploadFiles.find((f) => f.name === upload.name);
        if (!file) throw new Error(`${t("File not found")}: ${upload.name}`);
        const { error } = await supabase.storage
          .from(ADMIN_BACKUPS_BUCKET)
          .uploadToSignedUrl(upload.path, upload.token, file);
        if (error) throw new Error(error.message);
      }
      setRestoreStage(t("Validating backup (checksums, tables, files)…"));
      const result = await apiJson<RestorePreview>("/api/admin-backup/restore-validate", {
        sessionId: prepared.sessionId,
        files: prepared.uploads,
      });
      setPreview(result);
      setRestoreText("");
      setStorageFailures([]);
      setRestoreStage("");
    } catch (e) {
      setRestoreStage("");
      toast.error((e as Error).message);
    }
  }

  async function applyRestore(storageOnly: boolean) {
    if (!preview) return;
    setApplying(true);
    try {
      const result = await apiJson<{
        db: { total_rows?: number } | null;
        storage: {
          uploaded: number;
          deleted: number;
          failures: { bucket: string; path: string; error: string }[];
        };
        storageOk: boolean;
      }>("/api/admin-backup/restore-apply", {
        importId: preview.importId,
        confirmation: restoreText,
        mirror,
        storageOnly,
      });
      setStorageFailures(result.storage.failures);
      if (result.storageOk) {
        toast.success(t("Backup restored successfully"));
        setPreview(null);
        await qc.cancelQueries();
        qc.clear();
        window.location.reload();
      } else {
        toast.error(
          t("Database restored, but some files could not be uploaded. Retry the file upload."),
        );
      }
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setApplying(false);
    }
  }

  async function restoreV1() {
    if (!v1Upload) return;
    try {
      const { error } = await supabase.rpc("restore_admin_payload", {
        _payload: v1Upload as never,
        _confirmation: v1Text,
      });
      if (error) throw error;
      toast.success(t("Backup restored successfully"));
      await qc.cancelQueries();
      qc.clear();
      window.location.reload();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  async function restoreHistory() {
    try {
      const { error } = await supabase.rpc("restore_admin_backup", {
        _backup_id: historyRestoreId,
        _confirmation: historyText,
      });
      if (error) throw error;
      toast.success(t("Backup restored successfully"));
      await qc.cancelQueries();
      qc.clear();
      window.location.reload();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  async function deleteBackup(id: string, name: string) {
    if (!window.confirm(`${t("Delete this backup record?")} ${name}`)) return;
    const { error } = await supabase.from("admin_backups").delete().eq("id", id);
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success(t("Backup record deleted"));
    void qc.invalidateQueries({ queryKey: ["admin-backups"] });
  }

  async function resetData() {
    setResetting(true);
    try {
      const result = await apiJson<{
        storagePurged?: number;
        storageFailures?: { bucket: string; error: string }[];
      }>("/api/admin-backup/reset", {
        scope: resetScope,
        confirmation: resetText,
        purgeStorage: resetScope === "factory" && purgeStorage,
      });
      if (result.storageFailures && result.storageFailures.length > 0) {
        toast.error(
          `${t("Data reset completed, but some storage files could not be deleted")}: ${result.storageFailures
            .map((f) => f.bucket)
            .join(", ")}`,
        );
      } else {
        toast.success(t("Data reset completed"));
      }
      await qc.cancelQueries();
      qc.clear();
      window.location.reload();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setResetting(false);
    }
  }

  async function saveAutoToggle(patch: { telegramEnabled?: boolean; localEnabled?: boolean }) {
    try {
      await apiJson("/api/admin-backup/auto-status", patch);
      await refetchAuto();
      toast.success(t("Auto-backup settings saved"));
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  async function runAutoNow() {
    setRunningAuto(true);
    try {
      const result = await apiJson<{
        telegram: string;
        telegramParts: number;
        bytes: number;
        warningCount?: number;
      }>("/api/admin-backup/auto-run", {});
      toast.success(
        result.telegram === "sent"
          ? `${t("Auto-backup sent to Telegram")} (${mb(result.bytes)}, ${result.telegramParts} ${t("file(s)")})`
          : t("Auto-backup stored for local folder saving"),
      );
      if ((result.warningCount ?? 0) > 0) {
        toast.error(
          `${result.warningCount} ${t("missing file(s) were skipped — see backup warnings in Settings")}`,
        );
      }
      await refetchAuto();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setRunningAuto(false);
    }
  }

  const lastDetail = autoStatus?.last?.detail ?? null;

  return (
    <>
      <Card className="space-y-5 p-6">
        <div className="flex items-start gap-3">
          <DatabaseBackup className="mt-0.5 h-5 w-5 text-primary" />
          <div>
            <h2 className="font-semibold">{t("Complete Backup & Restore")}</h2>
            <p className="text-sm text-muted-foreground">
              {t(
                "One zip file with everything: all tables (settings, branches, users and roles, stock, sales, purchases, finance, payroll, chat, calls, push, nightly reports, audit history) and every stored file (voice notes, chat media, profile photos, call recordings, nightly report files), with sha256 checksums. Super Admin only.",
              )}{" "}
              {t(
                "Not included: login passwords and server secrets (matching login accounts must already exist when restoring), and offline entries still queued on a device that has not synced. Sync every showroom device first. This file contains all business data — keep it private.",
              )}
            </p>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
          <div className="space-y-1">
            <Label htmlFor="backup-label">{t("Backup name")}</Label>
            <Input id="backup-label" value={label} onChange={(e) => setLabel(e.target.value)} />
          </div>
          <Button className="sm:mt-6" onClick={() => void exportBackup()} disabled={exporting}>
            <Download className="mr-2 h-4 w-4" />
            {exporting
              ? `${t("Creating backup…")} ${mb(exportBytes)}`
              : t("Create & download complete backup")}
          </Button>
        </div>
        {exporting && <Progress value={undefined} className="animate-pulse" />}

        <div className="space-y-2">
          <Label htmlFor="backup-upload">
            {t("Restore from a backup zip, Telegram parts, or old JSON backup")}
          </Label>
          <Input
            id="backup-upload"
            type="file"
            multiple
            onChange={(e) => void prepareRestore(e.target.files)}
          />
          <p className="text-xs text-muted-foreground">
            {t(
              "For a Telegram backup larger than 49MB, select all part files together. The backup is fully checked (checksums, every table and file) and previewed before anything is replaced. Download a fresh backup first. Test restores on staging, never production.",
            )}
          </p>
          {restoreStage && <p className="text-sm font-medium">{restoreStage}</p>}
        </div>

        {preview && (
          <div className="space-y-3 rounded-md border p-4">
            <h3 className="font-semibold">{t("Restore preview")}</h3>
            <p className="text-sm">
              {preview.label} — {new Date(preview.createdAt).toLocaleString()} —{" "}
              {preview.totalRows.toLocaleString()} {t("rows")},{" "}
              {preview.totalStorageObjects.toLocaleString()} {t("files")} (
              {mb(preview.totalStorageBytes)})
            </p>
            <div className="grid max-h-48 gap-x-6 gap-y-1 overflow-y-auto text-xs sm:grid-cols-2">
              {preview.tables
                .filter((row) => row.rows > 0)
                .map((row) => (
                  <div key={row.name} className="flex justify-between gap-2">
                    <span>{row.name}</span>
                    <span className="tabular">{row.rows.toLocaleString()}</span>
                  </div>
                ))}
              {preview.buckets.map((b) => (
                <div key={b.bucket} className="flex justify-between gap-2">
                  <span>
                    {b.bucket}
                    {b.status === "missing" ? ` (${t("bucket did not exist")})` : ""}
                  </span>
                  <span className="tabular">
                    {b.objects} {t("files")}
                  </span>
                </div>
              ))}
            </div>
            {preview.missingAuthUsers.length > 0 && (
              <p className="text-sm font-medium text-destructive">
                {preview.missingAuthUsers.length}{" "}
                {t(
                  "login account(s) in this backup do not exist in this project. Create those login accounts first, then restore. Restore is blocked until then.",
                )}
              </p>
            )}
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={mirror}
                onCheckedChange={(v) => setMirror(v === true)}
                aria-label={t("Delete stored files that are not in the backup")}
              />
              {t("Delete stored files that are not in the backup (exact restore)")}
            </label>
            {storageFailures.length > 0 && (
              <div className="space-y-1 text-sm text-destructive">
                <p className="font-medium">{t("Files that could not be uploaded")}:</p>
                {storageFailures.slice(0, 10).map((f) => (
                  <p key={`${f.bucket}/${f.path}`} className="text-xs">
                    {f.bucket}/{f.path}: {f.error}
                  </p>
                ))}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Input
                className="w-40"
                value={restoreText}
                onChange={(e) => setRestoreText(e.target.value)}
                placeholder="RESTORE"
                aria-label={t("Restore confirmation")}
              />
              <Button
                variant="destructive"
                disabled={
                  restoreText !== "RESTORE" || applying || preview.missingAuthUsers.length > 0
                }
                onClick={() => void applyRestore(storageFailures.length > 0)}
              >
                <Upload className="mr-2 h-4 w-4" />
                {applying
                  ? t("Restoring…")
                  : storageFailures.length > 0
                    ? t("Retry file upload")
                    : t("Restore backup")}
              </Button>
              <Button variant="outline" onClick={() => setPreview(null)} disabled={applying}>
                {t("Cancel")}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {t(
                "Type RESTORE to replace all current data with this backup. Your own Super Admin login and role are always kept.",
              )}
            </p>
          </div>
        )}

        <AlertDialog open={!!v1Upload} onOpenChange={(open) => !open && setV1Upload(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t("Restore this old JSON backup?")}</AlertDialogTitle>
              <AlertDialogDescription>
                {t(
                  "Old-format backups contain tables only — no chat, calls, recordings or stored files. Type RESTORE to continue.",
                )}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <Input
              value={v1Text}
              onChange={(e) => setV1Text(e.target.value)}
              placeholder="RESTORE"
              aria-label={t("Restore confirmation")}
            />
            <AlertDialogFooter>
              <AlertDialogCancel>{t("Cancel")}</AlertDialogCancel>
              <AlertDialogAction disabled={v1Text !== "RESTORE"} onClick={() => void restoreV1()}>
                {t("Restore backup")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </Card>

      <Card className="space-y-4 p-6">
        <div className="flex items-start gap-3">
          <Send className="mt-0.5 h-5 w-5 text-primary" />
          <div>
            <h2 className="font-semibold">{t("Nightly auto-backup (10pm)")}</h2>
            <p className="text-sm text-muted-foreground">
              {t(
                "Every night at 10pm (Dhaka) the complete backup is sent to the Telegram chat below and stored for saving to your local folder. If a night is missed, it is sent when a Super Admin next opens the app — once per date, never twice. Files over 49MB are split into numbered parts; restore accepts all parts together.",
              )}{" "}
              <strong>
                {t(
                  "Warning: the backup contains ALL business data, chat and call recordings. Use an admin-only Telegram chat, never a staff group.",
                )}
              </strong>{" "}
              {t(
                "A phone app cannot write to a folder while it is closed: the local copy is saved into your chosen folder when you open the app, or with the one-tap download below.",
              )}
            </p>
          </div>
        </div>
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-4">
            <Label htmlFor="auto-backup-telegram">{t("Send nightly backup to Telegram")}</Label>
            <Switch
              id="auto-backup-telegram"
              checked={autoStatus?.settings.telegramEnabled ?? false}
              onCheckedChange={(on) => void saveAutoToggle({ telegramEnabled: on })}
              aria-label={t("Send nightly backup to Telegram")}
            />
          </div>
          <div className="flex items-center justify-between gap-4">
            <Label htmlFor="auto-backup-local">{t("Save nightly backup to local folder")}</Label>
            <Switch
              id="auto-backup-local"
              checked={autoStatus?.settings.localEnabled ?? false}
              onCheckedChange={(on) => void saveAutoToggle({ localEnabled: on })}
              aria-label={t("Save nightly backup to local folder")}
            />
          </div>
          {autoStatusError && (
            <p className="text-sm font-medium text-destructive">
              {t("Auto-backup status unavailable — apply migration 0089 first.")}
            </p>
          )}
          {autoStatus && !autoStatus.settings.telegramChatId && (
            <p className="text-sm font-medium text-destructive">
              {t("Telegram chat id is not set yet — set it in Nightly summary below.")}
            </p>
          )}
          {autoStatus && !autoStatus.settings.telegramTokenSet && (
            <p className="text-sm font-medium text-destructive">
              {t("Telegram bot is not configured on the server.")}
            </p>
          )}
          <p className="text-sm text-muted-foreground">
            {autoStatus?.last
              ? `${t("Last auto-backup")}: ${autoStatus.last.date} — ${
                  autoStatus.last.status === "sent"
                    ? t("sent")
                    : autoStatus.last.status === "failed"
                      ? `${t("failed")}: ${String(lastDetail?.["error"] ?? "")}`
                      : autoStatus.last.status === "stuck"
                        ? t("stuck — will retry automatically on next app open")
                        : t("running…")
                }${
                  typeof lastDetail?.["bytes"] === "number"
                    ? ` (${mb(lastDetail["bytes"] as number)})`
                    : ""
                }`
              : t("No auto-backup has run yet.")}
          </p>
          {typeof lastDetail?.["warningCount"] === "number" &&
            (lastDetail["warningCount"] as number) > 0 && (
              <p className="text-sm font-medium text-destructive">
                {lastDetail["warningCount"] as number}{" "}
                {t(
                  "file(s) listed in storage were missing and skipped (orphan reference, e.g. a deleted avatar). Everything else is in the backup; re-upload or clear the stale reference.",
                )}
              </p>
            )}
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => void runAutoNow()} disabled={runningAuto}>
              {runningAuto ? t("Creating backup…") : t("Run auto-backup now")}
            </Button>
            <Button
              variant="outline"
              disabled={!autoStatus?.downloadUrl}
              onClick={() =>
                void downloadLatestAutoBackup().then((ok) =>
                  ok
                    ? toast.success(t("Nightly backup download started"))
                    : toast.error(t("No nightly backup stored yet")),
                )
              }
            >
              <Download className="mr-2 h-4 w-4" />
              {t("Download latest nightly backup")}
            </Button>
            {supportsDirectoryPicker() && (
              <Button
                variant="outline"
                onClick={() =>
                  void pickAutoSaveFolder().then(async (ok) => {
                    if (ok) setFolder(await savedFolderName());
                  })
                }
              >
                <FolderOpen className="mr-2 h-4 w-4" />
                {folder ? `${t("Saving folder")}: ${folder}` : t("Choose saving folder")}
              </Button>
            )}
          </div>
        </div>
      </Card>

      <Card>
        <div className="border-b p-5">
          <h2 className="font-semibold">{t("Saved backup history (old format)")}</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t(
              "Server-side snapshots from the old JSON backup (tables only). The 50 most recent are kept. Download complete zip backups and keep them offline.",
            )}
          </p>
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("Created")}</TableHead>
              <TableHead>{t("Name")}</TableHead>
              <TableHead className="text-right">{t("Rows")}</TableHead>
              <TableHead className="text-right">{t("Actions")}</TableHead>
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
                    <Button size="sm" variant="outline" onClick={() => setHistoryRestoreId(b.id)}>
                      <RotateCcw className="mr-1 h-3.5 w-3.5" />
                      {t("Restore")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`${t("Delete backup")} ${b.label}`}
                      onClick={() => void deleteBackup(b.id, b.label)}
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
                  {t("Loading backups…")}
                </TableCell>
              </TableRow>
            )}
            {!backupsLoading && backups.length === 0 && (
              <TableRow>
                <TableCell colSpan={4} className="py-8 text-center text-muted-foreground">
                  {t("No server-side backup history.")}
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
            setHistoryText("");
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("Restore this saved snapshot?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t(
                "Application table data will be replaced by this old-format snapshot. Type RESTORE to confirm.",
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Input
            value={historyText}
            onChange={(e) => setHistoryText(e.target.value)}
            placeholder="RESTORE"
            aria-label={t("Restore confirmation")}
          />
          <AlertDialogFooter>
            <AlertDialogCancel>{t("Cancel")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={historyText !== "RESTORE"}
              onClick={() => void restoreHistory()}
            >
              {t("Restore snapshot")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Card className="border-destructive/40 space-y-4 p-6">
        <div>
          <h2 className="font-semibold text-destructive">{t("Permanent Data Reset")}</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t(
              "Choose the reset scope carefully. Reset actions are audited and cannot be undone unless a backup is restored. Create and download a complete backup first.",
            )}
          </p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label>{t("Reset scope")}</Label>
            <Select value={resetScope} onValueChange={(v) => setResetScope(v as typeof resetScope)}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="operational">{t("Operational reset")}</SelectItem>
                <SelectItem value="master">{t("Master + operational reset")}</SelectItem>
                <SelectItem value="factory">{t("Factory reset")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
        <div className="rounded-md border p-3 text-sm">
          {resetScope === "operational" &&
            t(
              "Clears sales, purchases, stock, transfers, expenses, finance, payroll, transactions, service, due reminders and customer records. Keeps users, branches, products, suppliers, finance partners, employees, settings, chat, calls, recordings and nightly reports.",
            )}
          {resetScope === "master" &&
            t(
              "Clears all operational data plus branches, products, suppliers, partners, employees and nightly reports. Keeps app settings, user accounts, chat, calls and recordings.",
            )}
          {resetScope === "factory" &&
            t(
              "Clears everything: all business data, chat, calls, recordings, push subscriptions, nightly reports, other users' profiles and roles, and old backup history. Settings return to defaults and nightly auto-backup turns off. Only your Super Admin login and role are kept. Login accounts themselves are not deleted.",
            )}
        </div>
        {resetScope === "factory" && (
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={purgeStorage}
              onCheckedChange={(v) => setPurgeStorage(v === true)}
              aria-label={t("Also delete all stored files")}
            />
            {t(
              "Also delete all stored files (voice notes, chat media, photos, call recordings, nightly report files)",
            )}
          </label>
        )}
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="destructive" disabled={resetting}>
              <Trash2 className="mr-2 h-4 w-4" />
              {t("Reset")} {resetScope} {t("data")}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t("Permanently reset")} {resetScope} {t("data?")}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t("Create and download a backup before continuing. Type")}{" "}
                <strong>{resetScope.toUpperCase()}</strong> {t("to confirm.")}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <Input
              value={resetText}
              onChange={(e) => setResetText(e.target.value)}
              placeholder={resetScope.toUpperCase()}
              aria-label={t("Reset confirmation")}
            />
            <AlertDialogFooter>
              <AlertDialogCancel onClick={() => setResetText("")}>{t("Cancel")}</AlertDialogCancel>
              <AlertDialogAction
                disabled={resetText !== resetScope.toUpperCase() || resetting}
                onClick={() => void resetData()}
              >
                {t("Reset permanently")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </Card>
    </>
  );
}
