import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { FolderOpen, HardDriveDownload } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import {
  autoSaveScope,
  fetchLatestAutoSaveFiles,
  isAutoSaveEnabled,
  pickAutoSaveFolder,
  runAutoSavePass,
  runBackupAutoSavePass,
  savedFolderName,
  setAutoSaveEnabled,
  supportsDirectoryPicker,
  unsavedFiles,
} from "@/lib/nightly-auto-save";

/**
 * "রিপোর্ট ফোনে অটো-সেভ" settings card + the background runner.
 * Honest copy is the point: files are ready at 23:00, but a PWA
 * cannot write to the phone while closed — saving happens when the
 * app is opened with this permission on (folder where the browser
 * supports it, one-tap download everywhere else).
 */
export function NightlyAutoSaveCard() {
  const { t } = useT();
  const { data: me } = useMe();
  const [enabled, setEnabled] = useState(isAutoSaveEnabled);
  const [folder, setFolder] = useState<string | null>(null);
  const [pending, setPending] = useState<number | null>(null);
  const picker = supportsDirectoryPicker();
  const inScope = !!me && autoSaveScope(me) !== null;

  const refresh = useCallback(async () => {
    setFolder(await savedFolderName());
    if (!me || !autoSaveScope(me)) return;
    try {
      setPending(unsavedFiles(await fetchLatestAutoSaveFiles(me)).length);
    } catch {
      setPending(null);
    }
  }, [me]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!inScope) return null;

  async function toggle(on: boolean) {
    if (on && picker && !folder) {
      const picked = await pickAutoSaveFolder();
      if (!picked) {
        toast.error(t("Folder not chosen — auto-save stays off"));
        return;
      }
    }
    setAutoSaveEnabled(on);
    setEnabled(on);
    if (on && me) {
      const branchName = await ownBranchName(me.branch_id);
      const saved = await runAutoSavePass({ ...me, branchName });
      if (saved > 0) toast.success(t("Reports saved to your phone"));
      void refresh();
    }
  }

  return (
    <Card className="space-y-3 p-6">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <Label htmlFor="nightly-autosave" className="flex items-center gap-2 font-semibold">
            <HardDriveDownload className="h-4 w-4 text-primary" />
            {t("Auto-save reports to phone")}
          </Label>
          <p className="text-sm text-muted-foreground">
            {t(
              "Reports are ready every night at 11pm. A phone app cannot save files while it is closed, so with this on, the PDF and images are saved to your phone when you open the app (or tap the notification).",
            )}
          </p>
          {picker ? (
            <p className="text-sm text-muted-foreground">
              {folder
                ? `${t("Saving folder")}: ${folder}`
                : t("You will choose a folder once; after that saving is automatic.")}
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">
              {t(
                "This phone's browser cannot pick a folder, so use the one-tap Save all button on the reports page — files go to Downloads.",
              )}
            </p>
          )}
          {pending !== null && pending > 0 && (
            <p className="text-sm font-medium">
              {pending} {t("report files waiting to be saved")}
            </p>
          )}
        </div>
        <Switch
          id="nightly-autosave"
          checked={enabled}
          onCheckedChange={(on) => void toggle(on)}
          aria-label={t("Auto-save reports to phone")}
        />
      </div>
      {picker && enabled && (
        <Button
          variant="outline"
          size="sm"
          className="w-fit"
          onClick={async () => {
            if (await pickAutoSaveFolder()) void refresh();
          }}
        >
          <FolderOpen className="mr-2 h-4 w-4" /> {t("Choose saving folder")}
        </Button>
      )}
    </Card>
  );
}

async function ownBranchName(branchId: string | null): Promise<string | null> {
  if (!branchId) return null;
  const { data } = await supabase.from("branches").select("name").eq("id", branchId).maybeSingle();
  return (data?.name as string | undefined) ?? null;
}

/**
 * Background pass mounted in the authenticated layout: on open, on
 * foreground, and every 5 minutes while open (covers the app being
 * open across 23:00). Silent unless it actually saved something.
 */
export function NightlyAutoSaveRunner() {
  const { data: me } = useMe();
  const { t } = useT();
  useEffect(() => {
    if (!me || !autoSaveScope(me) || !isAutoSaveEnabled()) return;
    let cancelled = false;
    const pass = async () => {
      const branchName = await ownBranchName(me.branch_id);
      const saved = await runAutoSavePass({ ...me, branchName });
      if (!cancelled && saved > 0) toast.success(t("Reports saved to your phone"));
    };
    void pass();
    const onVisible = () => {
      if (document.visibilityState === "visible") void pass();
    };
    document.addEventListener("visibilitychange", onVisible);
    const id = setInterval(() => void pass(), 5 * 60 * 1000);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      clearInterval(id);
    };
  }, [me, t]);
  return null;
}

/**
 * App-open catch-up runner: whenever the app is opened (and every
 * 5 minutes while open), ask the server whether the 22:00 Telegram
 * summary or 23:00 branch reports were missed; the server sends /
 * generates the overdue day immediately, once (marker-guarded).
 * Afterwards the auto-save pass runs so freshly generated files
 * land in the local folder on the same open. Silent unless
 * something was actually sent/generated/saved.
 */
export function NightlyCatchupRunner() {
  const { data: me } = useMe();
  const { t } = useT();
  useEffect(() => {
    if (!me) return;
    let cancelled = false;
    let errorShown = false;
    const pass = async () => {
      try {
        const { data: session } = await supabase.auth.getSession();
        const token = session.session?.access_token;
        if (!token) return;
        // Server does one heavy job per call; drain the backlog in
        // this same app-open instead of one job per 5 minutes
        // (live failure 2026-12-13: 9 jobs = 45 min, nothing seen).
        type CatchupReply = {
          done: { kind: string; date: string }[];
          pending: { kind: string; date: string }[];
          progress?: { kind: string; date: string }[];
          markerUnavailable?: boolean;
          errors?: string[];
        };
        const doneAll: CatchupReply["done"] = [];
        for (let attempt = 0; attempt < 12 && !cancelled; attempt += 1) {
          const res = await fetch("/api/nightly-catchup", {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
          });
          if (!res.ok || cancelled) return;
          const result = (await res.json()) as CatchupReply;
          doneAll.push(...result.done);
          if (!errorShown && (result.markerUnavailable || (result.errors?.length ?? 0) > 0)) {
            errorShown = true;
            toast.error(
              result.markerUnavailable
                ? t("Nightly catch-up is waiting for migration 0088")
                : `${t("Nightly catch-up problem")}: ${result.errors![0]}`,
            );
          }
          if (result.pending.length === 0 && !result.progress?.length) break;
          if (result.done.length === 0 && !result.progress?.length) break;
        }
        const result = { done: doneAll };
        if (cancelled) return;
        if (result.done.some((d) => d.kind === "boss_summary")) {
          toast.success(t("Missed nightly report sent to Telegram"));
        }
        if (result.done.some((d) => d.kind === "auto_backup")) {
          toast.success(t("Nightly backup sent to Telegram"));
        }
        if (result.done.some((d) => d.kind !== "boss_summary" && d.kind !== "auto_backup")) {
          toast.success(t("Missed nightly reports are ready"));
        }
        // Latest nightly backup -> local folder (Super Admin only).
        if ((await runBackupAutoSavePass(me)) === "saved" && !cancelled) {
          toast.success(t("Nightly backup saved to your folder"));
        }
        // Save freshly generated (or previously pending) files to
        // the local folder right away.
        if (autoSaveScope(me) && isAutoSaveEnabled()) {
          const branchName = await ownBranchName(me.branch_id);
          const saved = await runAutoSavePass({ ...me, branchName });
          if (!cancelled && saved > 0) toast.success(t("Reports saved to your phone"));
        }
      } catch {
        /* offline / server hiccup: next open retries */
      }
    };
    void pass();
    const onVisible = () => {
      if (document.visibilityState === "visible") void pass();
    };
    document.addEventListener("visibilitychange", onVisible);
    const id = setInterval(() => void pass(), 5 * 60 * 1000);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      clearInterval(id);
    };
  }, [me, t]);
  return null;
}
