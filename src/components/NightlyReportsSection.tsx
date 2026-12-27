import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Download, FileText, Play, RefreshCw } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { dhakaDate } from "@/lib/date";
import { useBranches, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { kindLabelBn, monthRange, type NightlyReportFileRow } from "@/lib/nightly-reports";
import {
  downloadReportFiles,
  isAutoSaveEnabled,
  saveFilesToFolder,
  signedReportUrl,
  supportsDirectoryPicker,
  unsavedFiles,
} from "@/lib/nightly-auto-save";
import { NightlyAutoSaveCard } from "@/components/NightlyAutoSave";

/**
 * Nightly 11pm reports UI.
 *
 *  - Manager view (branch_manager / dealer_admin): ONLY their own
 *    branch's PDF + 4 images by date, previews + downloads + the
 *    auto-save card. RLS (0086) enforces the same bound.
 *  - Super Admin section (also embedded on /boss): combined PDF +
 *    images by date, every branch's files, and the manual
 *    "এখনই তৈরি করুন" run button.
 *
 * Files are private; previews/downloads use short-lived signed
 * URLs minted under the storage read policy.
 */

const KIND_ORDER = [
  "pdf",
  "combined_pdf",
  "combined_image_summary",
  "image_sales",
  "combined_image_sales",
  "image_stock",
  "combined_image_stock",
  "image_expense",
  "combined_image_expense",
  "image_due",
  "combined_image_due",
  "image_dealer",
  "combined_image_dealer",
  "monthly_pdf",
  "combined_monthly_pdf",
];

function sortFiles(files: NightlyReportFileRow[]): NightlyReportFileRow[] {
  return [...files].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
}

async function fetchFiles(
  date: string,
  periodType: "daily" | "monthly" = "daily",
): Promise<NightlyReportFileRow[]> {
  const { data, error } = await supabase
    .from("nightly_reports" as never)
    .select("id,period_type,report_date,branch_id,kind,storage_path,size_bytes,created_at")
    .eq("period_type", periodType)
    .eq("report_date", date)
    .order("kind", { ascending: true });
  if (error) throw error;
  return sortFiles((data ?? []) as unknown as NightlyReportFileRow[]);
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function FileCard({ file, branchName }: { file: NightlyReportFileRow; branchName: string | null }) {
  const { t } = useT();
  const [preview, setPreview] = useState<string | null>(null);
  const isPdf = file.kind.endsWith("pdf");
  useEffect(() => {
    if (isPdf) return;
    let cancelled = false;
    signedReportUrl(file, branchName, false)
      .then((url) => {
        if (!cancelled) setPreview(url);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [file, branchName, isPdf]);

  async function download() {
    try {
      const url = await signedReportUrl(file, branchName, true);
      window.open(url, "_blank", "noopener");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("Download failed"));
    }
  }

  return (
    <Card className="overflow-hidden">
      {isPdf ? (
        <div className="flex aspect-[4/3] flex-col items-center justify-center gap-2 bg-muted/40 p-4 text-center">
          <FileText className="h-10 w-10 text-primary" />
          <p className="text-sm font-semibold">{kindLabelBn(file.kind)}</p>
          <p className="text-xs text-muted-foreground">{formatSize(file.size_bytes)}</p>
        </div>
      ) : preview ? (
        <img
          src={preview}
          alt={kindLabelBn(file.kind)}
          className="aspect-[4/3] w-full object-cover object-top"
          loading="lazy"
        />
      ) : (
        <div className="flex aspect-[4/3] items-center justify-center bg-muted/40 text-sm text-muted-foreground">
          {t("Loading…")}
        </div>
      )}
      <div className="flex items-center gap-2 p-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold">{kindLabelBn(file.kind)}</p>
          <p className="text-xs text-muted-foreground">{formatSize(file.size_bytes)}</p>
        </div>
        <Button size="sm" variant="outline" onClick={() => void download()}>
          <Download className="mr-1 h-4 w-4" /> {t("Save")}
        </Button>
      </div>
    </Card>
  );
}

function FileGrid({
  files,
  branchName,
  emptyText,
}: {
  files: NightlyReportFileRow[];
  branchName: string | null;
  emptyText: string;
}) {
  const { t } = useT();
  const [saving, setSaving] = useState(false);
  if (files.length === 0) {
    return <Card className="p-6 text-center text-sm text-muted-foreground">{emptyText}</Card>;
  }
  async function saveAll() {
    setSaving(true);
    try {
      const pending = unsavedFiles(files);
      const toSave = pending.length > 0 ? pending : files;
      let saved = 0;
      if (supportsDirectoryPicker()) {
        saved = await saveFilesToFolder(toSave, branchName, { requestPermission: true });
      }
      if (saved === 0) saved = await downloadReportFiles(toSave, branchName);
      if (saved > 0) toast.success(t("Reports saved to your phone"));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("Download failed"));
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="space-y-3">
      <Button onClick={() => void saveAll()} disabled={saving} className="w-full sm:w-auto">
        <Download className="mr-2 h-4 w-4" />
        {saving ? t("Saving…") : t("Save all (PDF + images)")}
      </Button>
      <div className="grid grid-cols-1 gap-3 min-[480px]:grid-cols-2 lg:grid-cols-3">
        {files.map((file) => (
          <FileCard key={file.id} file={file} branchName={branchName} />
        ))}
      </div>
    </div>
  );
}

function DatePicker({ date, setDate }: { date: string; setDate: (d: string) => void }) {
  const { t } = useT();
  return (
    <label className="flex items-center gap-2 text-sm font-medium">
      {t("Report date")}
      <input
        type="date"
        value={date}
        max={dhakaDate(new Date())}
        onChange={(e) => e.target.value && setDate(e.target.value)}
        className="rounded-md border bg-card px-2 py-1.5 text-sm"
      />
    </label>
  );
}

export type ReportTab = "daily" | "monthly";

function ReportTabs({ tab, setTab }: { tab: ReportTab; setTab: (t: ReportTab) => void }) {
  const { t } = useT();
  return (
    <div className="flex rounded-md border bg-card p-0.5" role="tablist" aria-label={t("Period")}>
      {(["daily", "monthly"] as const).map((value) => (
        <button
          key={value}
          type="button"
          role="tab"
          aria-selected={tab === value}
          onClick={() => setTab(value)}
          className={`rounded px-3 py-1.5 text-sm font-semibold ${
            tab === value ? "bg-primary text-primary-foreground" : "text-muted-foreground"
          }`}
        >
          {t(value === "daily" ? "Daily" : "Monthly")}
        </button>
      ))}
    </div>
  );
}

function MonthPicker({ month, setMonth }: { month: string; setMonth: (m: string) => void }) {
  const { t } = useT();
  return (
    <label className="flex items-center gap-2 text-sm font-medium">
      {t("Report month")}
      <input
        type="month"
        value={month}
        max={dhakaDate(new Date()).slice(0, 7)}
        onChange={(e) => e.target.value && setMonth(e.target.value)}
        className="rounded-md border bg-card px-2 py-1.5 text-sm"
      />
    </label>
  );
}

/** Manager view: own branch only. `saveLanding` = arrived from the push tap. */
export function ManagerNightlyReports({
  initialDate,
  saveLanding,
  initialTab,
  initialMonth,
}: {
  initialDate?: string | undefined;
  saveLanding?: boolean | undefined;
  initialTab?: ReportTab | undefined;
  initialMonth?: string | undefined;
}) {
  const { t } = useT();
  const { data: me } = useMe();
  const { data: branches } = useBranches();
  const [tab, setTab] = useState<ReportTab>(initialTab ?? "daily");
  const [date, setDate] = useState(initialDate || dhakaDate(new Date()));
  const [month, setMonth] = useState(initialMonth || dhakaDate(new Date()).slice(0, 7));
  const [files, setFiles] = useState<NightlyReportFileRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const triedAutoSave = useRef(false);

  const branchName = useMemo(
    () => branches?.find((b) => b.id === me?.branch_id)?.name ?? null,
    [branches, me?.branch_id],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const rows =
        tab === "monthly"
          ? await fetchFiles(monthRange(month).to, "monthly")
          : await fetchFiles(date);
      // RLS already scopes (own branch; dealer_manager: dealer
      // house only); filter again so the page can never render a
      // combined file or another branch even if policies change.
      // A dealer_manager with no pinned branch sees the dealer
      // house files RLS returned.
      const unpinnedDealerManager = !me?.branch_id && me?.roles.includes("dealer_manager");
      setFiles(
        rows.filter(
          (r) => r.branch_id !== null && (unpinnedDealerManager || r.branch_id === me?.branch_id),
        ),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not load reports"));
    } finally {
      setLoading(false);
    }
  }, [date, month, tab, me?.branch_id, me?.roles, t]);

  useEffect(() => {
    if (me) void load();
  }, [me, load]);

  // Notification-tap landing: if auto-save is on, try to save right
  // away; the Save-all button below is the one-tap fallback.
  useEffect(() => {
    if (!saveLanding || triedAutoSave.current || files.length === 0) return;
    triedAutoSave.current = true;
    if (!isAutoSaveEnabled()) return;
    void (async () => {
      const pending = unsavedFiles(files);
      if (pending.length === 0) return;
      let saved = 0;
      if (supportsDirectoryPicker()) {
        saved = await saveFilesToFolder(pending, branchName, { requestPermission: true });
      }
      if (saved > 0) toast.success(t("Reports saved to your phone"));
    })();
  }, [saveLanding, files, branchName, t]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <ReportTabs tab={tab} setTab={setTab} />
        {tab === "daily" ? (
          <DatePicker date={date} setDate={setDate} />
        ) : (
          <MonthPicker month={month} setMonth={setMonth} />
        )}
        <Button variant="ghost" size="sm" onClick={() => void load()}>
          <RefreshCw className="mr-1 h-4 w-4" /> {t("Refresh")}
        </Button>
        {branchName && <span className="text-sm font-semibold">{branchName}</span>}
      </div>
      {saveLanding && (
        <Card className="border-primary/40 bg-primary/5 p-4 text-sm">
          {t("Today's reports are ready. Tap Save all to keep the PDF and images on this phone.")}
        </Card>
      )}
      {loading ? (
        <p className="py-10 text-center text-sm text-muted-foreground">{t("Loading…")}</p>
      ) : error ? (
        <Card className="border-destructive/50 p-6 text-center text-sm">{error}</Card>
      ) : (
        <FileGrid
          files={files}
          branchName={branchName}
          emptyText={
            tab === "monthly"
              ? t(
                  "No monthly report for this month yet. It is made on the last night of the month.",
                )
              : t("No report for this date yet. Reports are made every night at 11pm.")
          }
        />
      )}
      <NightlyAutoSaveCard />
    </div>
  );
}

/** Super Admin section: combined + every branch + manual run. */
export function NightlyReportsAdminSection({
  initialDate,
  initialTab,
  initialMonth,
}: {
  initialDate?: string | undefined;
  initialTab?: ReportTab | undefined;
  initialMonth?: string | undefined;
}) {
  const { t } = useT();
  const { data: me } = useMe();
  const { data: branches } = useBranches();
  const [tab, setTab] = useState<ReportTab>(initialTab ?? "daily");
  const [date, setDate] = useState(initialDate || dhakaDate(new Date()));
  const [month, setMonth] = useState(initialMonth || dhakaDate(new Date()).slice(0, 7));
  const [files, setFiles] = useState<NightlyReportFileRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  // Manual generation stays Super Admin only (API enforces it);
  // owner/dealer_admin get the read view (0110 full audience).
  const canRun = me?.roles.includes("super_admin") ?? false;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setFiles(
        tab === "monthly"
          ? await fetchFiles(monthRange(month).to, "monthly")
          : await fetchFiles(date),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not load reports"));
    } finally {
      setLoading(false);
    }
  }, [date, month, tab, t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function runNow() {
    setRunning(true);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      if (!token) throw new Error(t("Sign in required"));
      const response = await fetch("/api/nightly-reports/run", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(tab === "monthly" ? { monthly: month } : { date }),
      });
      const result = (await response.json().catch(() => null)) as {
        branches?: { error?: string }[];
        monthly?: { branches?: { error?: string }[]; combinedError?: string };
        combinedFiles?: number;
        combinedError?: string;
        error?: string;
      } | null;
      if (!response.ok) throw new Error(result?.error ?? t("Report generation failed"));
      const failed = (result?.monthly?.branches ?? result?.branches ?? []).filter(
        (b) => b.error,
      ).length;
      // C-M9: a failed COMBINED file must not hide behind a success
      // toast — branch files can succeed while combined fails.
      const combinedError = result?.monthly?.combinedError ?? result?.combinedError;
      if (failed > 0) {
        toast.error(`${failed} ${t("branches failed — see server log")}`);
      }
      if (combinedError) {
        toast.error(`${t("Combined report failed")}: ${combinedError}`);
      }
      if (failed === 0 && !combinedError) {
        toast.success(t("Reports created and managers notified"));
      }
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("Report generation failed"));
    } finally {
      setRunning(false);
    }
  }

  const combined = files.filter((f) => f.branch_id === null);
  const byBranch = useMemo(() => {
    const map = new Map<string, NightlyReportFileRow[]>();
    for (const f of files) {
      if (!f.branch_id) continue;
      map.set(f.branch_id, [...(map.get(f.branch_id) ?? []), f]);
    }
    return map;
  }, [files]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <ReportTabs tab={tab} setTab={setTab} />
        {tab === "daily" ? (
          <DatePicker date={date} setDate={setDate} />
        ) : (
          <MonthPicker month={month} setMonth={setMonth} />
        )}
        {canRun && (
          <Button onClick={() => void runNow()} disabled={running}>
            <Play className="mr-2 h-4 w-4" />
            {running
              ? t("Creating reports…")
              : tab === "monthly"
                ? t("Create monthly report")
                : t("Create now")}
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={() => void load()}>
          <RefreshCw className="mr-1 h-4 w-4" /> {t("Refresh")}
        </Button>
        <span className="text-sm text-muted-foreground">
          {tab === "monthly"
            ? t("Automatic on the last night of the month")
            : t("Automatic every night at 11pm")}
        </span>
      </div>
      {loading ? (
        <p className="py-10 text-center text-sm text-muted-foreground">{t("Loading…")}</p>
      ) : error ? (
        <Card className="border-destructive/50 p-6 text-center text-sm">{error}</Card>
      ) : (
        <>
          <section className="space-y-3">
            <h3 className="text-lg font-bold">{t("All branches together")}</h3>
            <FileGrid
              files={combined}
              branchName={null}
              emptyText={t("No report for this date yet. Reports are made every night at 11pm.")}
            />
          </section>
          {(branches ?? [])
            .filter((b) => byBranch.has(b.id))
            .map((branch) => (
              <section key={branch.id} className="space-y-3">
                <h3 className="text-lg font-bold">{branch.name}</h3>
                <FileGrid
                  files={byBranch.get(branch.id) ?? []}
                  branchName={branch.name}
                  emptyText={t("No report for this date yet.")}
                />
              </section>
            ))}
        </>
      )}
      <NightlyAutoSaveCard />
    </div>
  );
}
