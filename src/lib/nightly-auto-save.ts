import { get as idbGet, set as idbSet, del as idbDel } from "idb-keyval";
import { supabase } from "@/integrations/supabase/client";
import {
  NIGHTLY_REPORTS_BUCKET,
  nightlyReportFileName,
  pendingAutoSaveFiles,
  type NightlyReportFileRow,
  type NightlyReportKind,
} from "@/lib/nightly-reports";

/**
 * "রিপোর্ট ফোনে অটো-সেভ" — saving nightly report files to the
 * phone's local storage, with honest platform limits:
 *
 *  - A PWA cannot silently write to the gallery/Downloads while it
 *    is closed. No browser allows that. Files are ready at 23:00;
 *    they reach the phone when the app is opened (or from the
 *    notification tap) with this permission ON.
 *  - Where the File System Access API exists (desktop Chrome/Edge,
 *    some Android Chrome), the user picks a folder ONCE; the handle
 *    is kept in IndexedDB and pending files are written there
 *    automatically on app open/foreground (permission re-checked;
 *    re-requested only from a user tap, as browsers require).
 *  - Where it does not (most Android PWAs, iOS), the fallback is a
 *    one-tap "সব সেভ করুন" that downloads the PDF + images, offered
 *    on the reports page and on notification-tap landing.
 *  - Saved file ids are remembered on-device so nothing is saved
 *    twice. Regenerated files get a new created_at but keep their
 *    row id on upsert conflict... actually Postgres upsert keeps
 *    the original id, so a regenerated same-date file would look
 *    "already saved". The saved marker therefore stores
 *    `id@created_at`, and regeneration (new created_at) re-saves.
 */

const ENABLED_KEY = "nightly-autosave-enabled";
const SAVED_KEY = "nightly-autosave-saved";
const DIR_HANDLE_KEY = "nightly-autosave-dir";
const MAX_SAVED_MARKERS = 1000;

export function isAutoSaveEnabled(): boolean {
  try {
    return localStorage.getItem(ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

export function setAutoSaveEnabled(on: boolean): void {
  try {
    if (on) localStorage.setItem(ENABLED_KEY, "1");
    else localStorage.removeItem(ENABLED_KEY);
  } catch {
    /* storage blocked: toggle simply will not persist */
  }
}

export function supportsDirectoryPicker(): boolean {
  return typeof window !== "undefined" && "showDirectoryPicker" in window;
}

type DirHandle = FileSystemDirectoryHandle & {
  queryPermission?: (opts: { mode: string }) => Promise<PermissionState>;
  requestPermission?: (opts: { mode: string }) => Promise<PermissionState>;
};

export async function pickAutoSaveFolder(): Promise<boolean> {
  if (!supportsDirectoryPicker()) return false;
  try {
    const picker = (
      window as unknown as {
        showDirectoryPicker: (opts: { mode: string }) => Promise<FileSystemDirectoryHandle>;
      }
    ).showDirectoryPicker;
    const handle = await picker({ mode: "readwrite" });
    await idbSet(DIR_HANDLE_KEY, handle);
    return true;
  } catch {
    return false; // user cancelled the picker
  }
}

export async function savedFolderName(): Promise<string | null> {
  try {
    const handle = (await idbGet(DIR_HANDLE_KEY)) as DirHandle | undefined;
    return handle?.name ?? null;
  } catch {
    return null;
  }
}

export async function clearAutoSaveFolder(): Promise<void> {
  try {
    await idbDel(DIR_HANDLE_KEY);
  } catch {
    /* nothing stored */
  }
}

function savedMarkers(): string[] {
  try {
    const raw = localStorage.getItem(SAVED_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function fileMarker(file: Pick<NightlyReportFileRow, "id" | "created_at">): string {
  return `${file.id}@${file.created_at}`;
}

export function markFilesSaved(files: readonly NightlyReportFileRow[]): void {
  try {
    const next = [...new Set([...savedMarkers(), ...files.map(fileMarker)])].slice(
      -MAX_SAVED_MARKERS,
    );
    localStorage.setItem(SAVED_KEY, JSON.stringify(next));
  } catch {
    /* markers are a convenience; failing to store only re-offers */
  }
}

export function unsavedFiles(files: readonly NightlyReportFileRow[]): NightlyReportFileRow[] {
  const saved = new Set(savedMarkers());
  return pendingAutoSaveFiles(
    files.map((f) => ({ ...f, id: fileMarker(f) })),
    saved,
  ).map((f) => files.find((orig) => fileMarker(orig) === f.id)!);
}

/**
 * Which files auto-save for this user: combined for super_admin /
 * owner (0110 full audience), own branch for branch_manager /
 * dealer_admin / dealer_manager pinned to a branch. An unpinned
 * dealer_manager downloads manually from the reports page (their
 * dealer house files are RLS-scoped there).
 */
export function autoSaveScope(me: { roles: string[]; branch_id: string | null }): {
  branchId: string | null;
} | null {
  if (me.roles.includes("super_admin") || me.roles.includes("owner")) return { branchId: null };
  if (
    (me.roles.includes("branch_manager") ||
      me.roles.includes("dealer_admin") ||
      me.roles.includes("dealer_manager")) &&
    me.branch_id
  ) {
    return { branchId: me.branch_id };
  }
  return null;
}

/**
 * Last 3 report dates' files in scope (RLS enforces the same bound).
 * Catch-up can generate several missed days at once; saving only the
 * latest date would strand the older days on the server forever.
 */
export async function fetchLatestAutoSaveFiles(me: {
  roles: string[];
  branch_id: string | null;
}): Promise<NightlyReportFileRow[]> {
  const scope = autoSaveScope(me);
  if (!scope) return [];
  const fetchLatest = async (periodType: "daily" | "monthly") => {
    let query = supabase
      .from("nightly_reports" as never)
      .select("id,period_type,report_date,branch_id,kind,storage_path,size_bytes,created_at")
      .eq("period_type", periodType)
      .order("report_date", { ascending: false })
      .order("kind", { ascending: true })
      .limit(200);
    query =
      scope.branchId === null ? query.is("branch_id", null) : query.eq("branch_id", scope.branchId);
    const { data, error } = await query;
    if (error) throw error;
    const rows = (data ?? []) as unknown as NightlyReportFileRow[];
    if (rows.length === 0) return [];
    const dates = [...new Set(rows.map((r) => r.report_date))].slice(0, 3);
    return rows.filter((r) => dates.includes(r.report_date));
  };
  // Recent daily sets + recent monthly PDFs (month-end) together.
  const [daily, monthly] = await Promise.all([fetchLatest("daily"), fetchLatest("monthly")]);
  return [...daily, ...monthly];
}

export async function signedReportUrl(
  file: NightlyReportFileRow,
  branchName: string | null,
  download: boolean,
): Promise<string> {
  const fileName = nightlyReportFileName({
    branchName,
    date: file.report_date,
    kind: file.kind as NightlyReportKind,
  });
  const { data, error } = await supabase.storage
    .from(NIGHTLY_REPORTS_BUCKET)
    .createSignedUrl(file.storage_path, 3600, download ? { download: fileName } : undefined);
  if (error || !data?.signedUrl) throw error ?? new Error("Could not create download link");
  return data.signedUrl;
}

async function fetchFileBlob(file: NightlyReportFileRow, branchName: string | null): Promise<Blob> {
  const url = await signedReportUrl(file, branchName, false);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download failed (${response.status})`);
  return response.blob();
}

/**
 * Write files into the picked folder. Returns how many were saved.
 * `requestPermission` may only be true from a user gesture.
 */
export async function saveFilesToFolder(
  files: readonly NightlyReportFileRow[],
  branchName: string | null,
  opts: { requestPermission: boolean },
): Promise<number> {
  const handle = (await idbGet(DIR_HANDLE_KEY)) as DirHandle | undefined;
  if (!handle) return 0;
  let permission = handle.queryPermission
    ? await handle.queryPermission({ mode: "readwrite" })
    : "granted";
  if (permission !== "granted" && opts.requestPermission && handle.requestPermission) {
    permission = await handle.requestPermission({ mode: "readwrite" });
  }
  if (permission !== "granted") return 0;
  let saved = 0;
  try {
    for (const file of files) {
      const blob = await fetchFileBlob(file, branchName);
      const name = nightlyReportFileName({
        branchName,
        date: file.report_date,
        kind: file.kind as NightlyReportKind,
      });
      const fileHandle = await handle.getFileHandle(name, { create: true });
      const writable = await fileHandle.createWritable();
      await writable.write(blob);
      await writable.close();
      saved += 1;
      // Mark each file as it lands: a partial failure must not
      // silently re-save or lose track of what did save (M1).
      markFilesSaved([file]);
    }
  } catch (e) {
    console.error("[nightly-auto-save] partial save", saved, "of", files.length, e);
    throw e;
  }
  return saved;
}

/** Fallback one-tap save: browser downloads (Downloads folder / gallery prompt). */
export async function downloadReportFiles(
  files: readonly NightlyReportFileRow[],
  branchName: string | null,
): Promise<number> {
  let done = 0;
  for (const file of files) {
    const url = await signedReportUrl(file, branchName, true);
    const a = document.createElement("a");
    a.href = url;
    a.download = nightlyReportFileName({
      branchName,
      date: file.report_date,
      kind: file.kind as NightlyReportKind,
    });
    document.body.appendChild(a);
    a.click();
    a.remove();
    done += 1;
    // Small gap so the browser does not swallow rapid downloads.
    await new Promise((resolve) => setTimeout(resolve, 450));
  }
  if (done > 0) markFilesSaved(files);
  return done;
}

/**
 * The auto-save pass run on app open / foreground / periodically
 * while open: if enabled and a folder is picked with permission
 * already granted, write whatever is pending. Returns saved count.
 * Never prompts (no user gesture here) and never throws.
 */
export async function runAutoSavePass(me: {
  roles: string[];
  branch_id: string | null;
  branchName?: string | null;
}): Promise<number> {
  try {
    if (!isAutoSaveEnabled() || !supportsDirectoryPicker()) return 0;
    const files = unsavedFiles(await fetchLatestAutoSaveFiles(me));
    if (files.length === 0) return 0;
    return await saveFilesToFolder(files, me.branchName ?? null, { requestPermission: false });
  } catch (e) {
    console.error("[nightly-auto-save] pass failed", e);
    return 0;
  }
}

/* ------------------------------------------- nightly backup local save */

const BACKUP_SAVED_KEY = "nightly-backup-saved";

export type AutoBackupLocalStatus = {
  date: string;
  fileName: string;
  sha256: string | null;
  downloadUrl: string;
  /** Every stored file in restore order (parts when split). */
  files: { fileName: string; url: string }[];
  alreadySaved: boolean;
};

/**
 * Latest stored nightly auto-backup (Super Admin only — the status
 * endpoint enforces it). Returns null when there is nothing to save
 * or local auto-backup is turned off in Settings.
 */
export async function fetchAutoBackupLocalStatus(): Promise<AutoBackupLocalStatus | null> {
  const { data: session } = await supabase.auth.getSession();
  const token = session.session?.access_token;
  if (!token) return null;
  const res = await fetch("/api/admin-backup/auto-status", {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const body = (await res.json()) as {
    settings?: { localEnabled?: boolean };
    last?: {
      date: string;
      status: string;
      detail?: { fileName?: string; sha256?: string } | null;
    } | null;
    downloadUrl?: string | null;
    downloadUrls?: { fileName: string; url: string }[];
  };
  const legs = (body.last?.detail as { legs?: { local?: string } } | null | undefined)?.legs;
  if (
    !body.settings?.localEnabled ||
    !body.last ||
    (body.last.status !== "sent" && legs?.local !== "stored")
  )
    return null;
  if (!body.downloadUrl || !body.last.detail?.fileName) return null;
  const marker = `${body.last.date}:${body.last.detail.sha256 ?? ""}`;
  let alreadySaved = false;
  try {
    alreadySaved = localStorage.getItem(BACKUP_SAVED_KEY) === marker;
  } catch {
    /* marker is a convenience only */
  }
  const files =
    Array.isArray(body.downloadUrls) && body.downloadUrls.length > 0
      ? body.downloadUrls
      : [{ fileName: body.last.detail.fileName, url: body.downloadUrl }];
  return {
    date: body.last.date,
    fileName: body.last.detail.fileName,
    sha256: body.last.detail.sha256 ?? null,
    downloadUrl: body.downloadUrl,
    files,
    alreadySaved,
  };
}

function markBackupSaved(status: AutoBackupLocalStatus): void {
  try {
    localStorage.setItem(BACKUP_SAVED_KEY, `${status.date}:${status.sha256 ?? ""}`);
  } catch {
    /* ignore */
  }
}

/**
 * Save the latest nightly backup into the picked folder (same folder
 * as report auto-save). Honest platform limit, stated in Settings:
 * a PWA cannot write files while closed — this runs on app
 * open/foreground. Returns "saved" | "pending" (needs the one-tap
 * download in Settings) | "none".
 */
export async function runBackupAutoSavePass(me: {
  roles: string[];
}): Promise<"saved" | "pending" | "none"> {
  try {
    if (!me.roles.includes("super_admin")) return "none";
    const status = await fetchAutoBackupLocalStatus();
    if (!status || status.alreadySaved) return "none";
    if (!supportsDirectoryPicker()) return "pending";
    const handle = (await idbGet(DIR_HANDLE_KEY)) as DirHandle | undefined;
    if (!handle) return "pending";
    const permission = handle.queryPermission
      ? await handle.queryPermission({ mode: "readwrite" })
      : "granted";
    if (permission !== "granted") return "pending";
    for (const file of status.files) {
      const response = await fetch(file.url);
      if (!response.ok) return "pending";
      const blob = await response.blob();
      const fileHandle = await handle.getFileHandle(file.fileName, { create: true });
      const writable = await fileHandle.createWritable();
      await writable.write(blob);
      await writable.close();
    }
    markBackupSaved(status);
    return "saved";
  } catch (e) {
    // Partial save stays pending (never silently "none") so the
    // one-tap download remains available (M1).
    console.error("[nightly-auto-save] backup save failed", e);
    return "pending";
  }
}

/** One-tap download of the latest nightly backup (Settings button). */
export async function downloadLatestAutoBackup(): Promise<boolean> {
  const status = await fetchAutoBackupLocalStatus();
  if (!status) return false;
  for (const file of status.files) {
    const a = document.createElement("a");
    a.href = file.url;
    a.download = file.fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Gap between parts so the browser does not swallow rapid
    // downloads (M2).
    await new Promise((resolve) => setTimeout(resolve, 450));
  }
  markBackupSaved(status);
  return true;
}
