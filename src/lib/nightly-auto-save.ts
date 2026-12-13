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

/** Which files auto-save for this user: own branch, or combined for Super Admin. */
export function autoSaveScope(me: { roles: string[]; branch_id: string | null }): {
  branchId: string | null;
} | null {
  if (me.roles.includes("super_admin")) return { branchId: null };
  if ((me.roles.includes("branch_manager") || me.roles.includes("dealer_admin")) && me.branch_id) {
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
  }
  if (saved > 0) markFilesSaved(files.slice(0, saved));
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
  } catch {
    return 0;
  }
}
