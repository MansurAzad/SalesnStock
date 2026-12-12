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
