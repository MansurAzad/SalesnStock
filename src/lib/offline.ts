import { useEffect, useState, useSyncExternalStore } from "react";
import { get, set } from "idb-keyval";
import { supabase } from "@/integrations/supabase/client";
import { SUPABASE_PROJECT_ID } from "@/integrations/supabase/config";

/**
 * Offline outbox: sales, expenses, retailer credit sales/collections
 * (0111), accessory sales (0113, method + reference in the payload),
 * sales orders (0117) and SR field visits (0118, kind 'sr_visit':
 * workday/visit check-in/out, route points, new retailer — replayed
 * through the same RPCs, GPS consent re-checked server-side)
 * made without internet are stored on this device and sent to the
 * server (apply_offline_op) when online.
 * The server applies each op once (client_ref) and records clashes as "conflict"
 * — first sync wins. A retailer credit sale replay calls the public
 * create_retailer_credit_sale RPC, so credit-limit/overdue/override and the
 * atomic policy accrual (0109) are re-checked exactly as online; a clash
 * (e.g. the IMEI was sold first, or the limit no longer allows it) stays a
 * visible conflict for a dealer approver instead of being dropped.
 *
 * Kisti collections are no longer queued: showroom collection is disabled and
 * installments are collected directly by the finance partner. The "kisti" kind
 * is kept only so ops queued before that change still load, restore and replay
 * — the server rejects them (pay_installment raises), so they land as conflicts
 * instead of being silently dropped.
 *
 * Every entry carries the id of the user who made it, so a shared showroom device
 * never books one cashier's sale under another cashier's name, and signing out
 * cannot throw away a sale that has not synced yet.
 *
 * Multi-tab safety: every save re-reads IndexedDB and three-way merges by
 * client_ref (stored vs the last state this tab persisted vs this tab's
 * current state), so an op queued/dismissed/synced in another tab is never
 * clobbered by this tab's stale in-memory copy. Web Locks serialise the
 * read-merge-write across tabs where available; the merge alone still
 * protects the common case where they are not.
 */
export type OpKind =
  | "sale"
  | "kisti"
  | "expense"
  | "retailer_credit_sale"
  | "retailer_collection"
  | "accessory_sale"
  | "sales_order"
  | "sr_visit"
  | "sr_consignment_sale";
export type OutboxOp = {
  client_ref: string;
  kind: OpKind;
  payload: Record<string, unknown>;
  queued_at: string;
  label: string;
  state: "pending" | "conflict";
  /** The user who made the entry; entries without one predate this field. */
  user_id?: string | undefined;
  error?: string | undefined;
  /** Replay attempts that failed transiently (network/5xx/lock); stays pending. */
  attempts?: number | undefined;
};

// Do not replay an older backend's queued transactions into this project.
const KEY = `erp-outbox:${SUPABASE_PROJECT_ID}`;
let ops: OutboxOp[] = [];
/** JSON of each op as last read from / written to IndexedDB by this tab. */
let baseOps = new Map<string, string>();
let loaded = false;
let loadPromise: Promise<boolean> | null = null;
let saveChain: Promise<void> = Promise.resolve();
let syncing = false;
let storageError: string | null = null;
// The snapshot must change identity whenever anything the UI shows changes —
// including the syncing flag, which used to live in a plain variable and so
// never triggered a re-render.
let snapshot: { ops: OutboxOp[]; syncing: boolean; error: string | null } = {
  ops,
  syncing,
  error: storageError,
};
const subs = new Set<() => void>();
const UNKNOWN_OWNER_ERROR = "Owner unknown. Review and claim this entry before syncing.";
const emit = () => {
  snapshot = { ops, syncing, error: storageError };
  subs.forEach((f) => f());
};

const normalize = (op: OutboxOp): OutboxOp =>
  op.user_id ? op : { ...op, state: "conflict", error: UNKNOWN_OWNER_ERROR };

const errorMessage = (e: unknown) =>
  e instanceof Error ? e.message : String((e as { message?: string })?.message ?? e);

/**
 * Merge this tab's changes onto the freshly stored queue. An op counts as
 * changed by this tab only when it differs from baseOps (the state this tab
 * last persisted); everything else keeps the stored version, so ops added,
 * dismissed or synced by another tab survive this tab's save.
 */
function mergeWithStored(stored: OutboxOp[]): OutboxOp[] {
  const result = new Map(stored.map((op) => [op.client_ref, normalize(op)]));
  const localRefs = new Set(ops.map((op) => op.client_ref));
  for (const ref of baseOps.keys()) {
    if (!localRefs.has(ref)) result.delete(ref); // deleted by this tab
  }
  for (const op of ops) {
    if (baseOps.get(op.client_ref) !== JSON.stringify(op)) {
      result.set(op.client_ref, op); // added or changed by this tab
    }
  }
  return [...result.values()];
}

async function readStored(): Promise<OutboxOp[]> {
  if (typeof indexedDB === "undefined") return [];
  const stored = (await get(KEY)) as OutboxOp[] | undefined;
  if (stored === undefined) return [];
  if (!Array.isArray(stored) || stored.some((op) => !op || typeof op.client_ref !== "string")) {
    throw new Error("The offline queue on this device is corrupted and could not be read.");
  }
  return stored;
}

/**
 * Read the queue once per page load (memoised: concurrent reads used to race
 * and the slower one could overwrite a sale queued in between). A failed
 * read is NOT fatal and never throws into render/auto-sync: the error is
 * kept in the snapshot for the UI to surface, `loaded` stays false so the
 * next caller retries, and enqueue can still recover through save()'s
 * re-read merge. Returns whether the queue is loaded.
 */
function load(): Promise<boolean> {
  if (loaded) return Promise.resolve(true);
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const stored = await readStored();
      // Merge, not overwrite: unsaved local changes (from a save that
      // failed earlier) must survive a successful retry of the read.
      ops = mergeWithStored(stored);
      baseOps = new Map(stored.map((op) => [op.client_ref, JSON.stringify(normalize(op))]));
      loaded = true;
      storageError = null;
      emit();
      return true;
    } catch (e) {
      storageError = `Could not read the offline queue: ${errorMessage(e)}`;
      loadPromise = null; // allow the next caller to retry
      emit();
      return false;
    }
  })();
  return loadPromise;
}

async function requireLoaded() {
  if (!(await load())) {
    throw new Error(storageError ?? "Could not read the offline queue.");
  }
}

async function saveLocked() {
  let merged: OutboxOp[];
  try {
    merged = mergeWithStored(await readStored());
    ops = merged;
    await set(KEY, merged);
  } catch (e) {
    // Keep the local ops (and the old baseOps) so the next save retries the
    // same changes instead of believing they were persisted.
    storageError = `Could not save the offline queue: ${errorMessage(e)}`;
    emit();
    throw new Error(storageError);
  }
  baseOps = new Map(merged.map((op) => [op.client_ref, JSON.stringify(op)]));
  loaded = true;
  storageError = null;
  emit();
}

function save(): Promise<void> {
  const run = async () => {
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (locks && typeof locks.request === "function") {
      let innerRan = false;
      try {
        await locks.request(KEY, async () => {
          innerRan = true;
          await saveLocked();
        });
        return;
      } catch (e) {
        if (innerRan) throw e; // a real storage failure, already surfaced
        // Locking itself unavailable/refused — fall through to merge-only.
      }
    }
    await saveLocked();
  };
  // Serialise saves within this tab so two mutations cannot interleave
  // their read-merge-write cycles.
  const result = saveChain.then(run, run);
  saveChain = result.catch(() => undefined);
  return result;
}

/**
 * Genuine transport failure only. navigator.onLine is deliberately NOT
 * consulted: it reports the OS link state, so a validation error returned
 * by the server while the link flapped used to be misread as "offline" and
 * the rejected sale was queued instead of surfaced to the cashier.
 */
export function isNetworkError(e: unknown) {
  const m = errorMessage(e).toLowerCase();
  const name = String((e as { name?: string })?.name ?? "").toLowerCase();
  return (
    m.includes("failed to fetch") ||
    m.includes("fetch failed") ||
    m.includes("networkerror") ||
    m.includes("network request failed") ||
    m.includes("network connection was lost") ||
    m.includes("internet connection appears to be offline") ||
    m.includes("err_network") ||
    m.includes("err_internet_disconnected") ||
    m.includes("econnreset") ||
    m.includes("econnrefused") ||
    m.includes("etimedout") ||
    m.includes("load failed") ||
    (name === "typeerror" && m.includes("fetch"))
  );
}

export type OfflineErrorClass = "transient" | "permanent";

/**
 * Transient replay failures (transport, gateway/5xx, rate limit, Postgres
 * serialization/deadlock/lock contention) keep the op pending for the next
 * sync; everything else is a permanent rejection the server would repeat
 * forever, so it becomes a visible conflict instead of retrying silently.
 */
export function classifyOfflineError(e: unknown): OfflineErrorClass {
  if (isNetworkError(e)) return "transient";
  const err = e as { code?: string; status?: number; statusCode?: number };
  const status = err?.status ?? err?.statusCode;
  if (status === 408 || status === 429 || (typeof status === "number" && status >= 500)) {
    return "transient";
  }
  if (
    err?.code &&
    ["40001", "40P01", "55P03", "57014", "57P03", "08000", "08003", "08006", "53300"].includes(
      err.code,
    )
  ) {
    return "transient";
  }
  const m = errorMessage(e).toLowerCase();
  if (
    m.includes("timed out") ||
    m.includes("timeout") ||
    m.includes("temporarily unavailable") ||
    m.includes("connection reset") ||
    m.includes("bad gateway") ||
    m.includes("service unavailable") ||
    m.includes("gateway timeout") ||
    m.includes("too many requests")
  ) {
    return "transient";
  }
  return "permanent";
}

/** crypto.randomUUID() only exists in a secure context; showrooms on plain http need a fallback. */
function uuid(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  if (c && typeof c.getRandomValues === "function") {
    const b = c.getRandomValues(new Uint8Array(16));
    b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
    b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
    const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 14)}`;
}

export function deviceName() {
  try {
    if (typeof localStorage === "undefined") return "device";
    let d = localStorage.getItem("erp-device");
    if (!d) {
      d = `${/Windows/.test(navigator.userAgent) ? "PC" : "Device"}-${uuid().slice(0, 6)}`;
      localStorage.setItem("erp-device", d);
    }
    return d;
  } catch {
    // A locked-down browser (private mode, embedded webview) refuses storage;
    // the name is only a label, so a fallback is enough.
    return "device";
  }
}

/**
 * Queue one offline op and return it, so the caller can show the
 * provisional reference (OFF-<ref8>) on the printed/WhatsApp document.
 * Existing callers may ignore the return value.
 */
export async function enqueue(
  kind: OpKind,
  payload: Record<string, unknown>,
  label: string,
  userId?: string,
): Promise<OutboxOp> {
  // A failed initial read does not block queueing: save() re-reads and
  // merges, and throws (surfaced to the caller) only if storage truly fails.
  await load();
  let owner = userId;
  if (!owner) {
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    owner = data.session?.user.id;
  }
  if (!owner) throw new Error("Sign in before saving an offline operation.");
  const op: OutboxOp = {
    client_ref: uuid(),
    kind,
    payload,
    label,
    queued_at: new Date().toISOString(),
    state: "pending",
    user_id: owner,
  };
  ops = [...ops, op];
  await save();
  return op;
}

export async function dismiss(ref: string) {
  await requireLoaded();
  ops = ops.filter((o) => o.client_ref !== ref);
  await save();
}

export async function getOwnedOutboxOperations(userId: string) {
  if (!userId) throw new Error("Sign in before exporting offline operations.");
  await requireLoaded();
  return ops.filter((operation) => operation.user_id === userId);
}

export async function restoreOwnedOutboxOperations(userId: string, imported: OutboxOp[]) {
  if (!userId) throw new Error("Sign in before restoring offline operations.");
  await requireLoaded();
  if (imported.some((operation) => operation.user_id !== userId)) {
    throw new Error("Offline backup contains operations for another account.");
  }

  const existing = new Map(ops.map((operation) => [operation.client_ref, operation]));
  const additions: OutboxOp[] = [];
  for (const operation of imported) {
    const current = existing.get(operation.client_ref);
    if (current && JSON.stringify(current) !== JSON.stringify(operation)) {
      throw new Error("Offline backup conflicts with an existing operation reference.");
    }
    if (!current) additions.push(operation);
  }
  if (additions.length > 0) {
    ops = [...ops, ...additions];
    await save();
  }
  return additions.length;
}

export async function claimOutboxOperation(ref: string, userId: string) {
  if (!userId) throw new Error("Sign in before claiming an offline operation.");
  await requireLoaded();
  const op = ops.find((entry) => entry.client_ref === ref);
  if (!op) throw new Error("Offline operation not found.");
  if (op.user_id && op.user_id !== userId) {
    throw new Error("This offline operation belongs to another account.");
  }
  ops = ops.map((entry) =>
    entry.client_ref === ref
      ? { ...entry, user_id: userId, state: "pending", error: undefined, attempts: 0 }
      : entry,
  );
  await save();
}

/** Drop the entries of one user — used when a device is handed over. */
export async function clearOutbox(userId?: string) {
  await requireLoaded();
  ops = userId ? ops.filter((o) => o.user_id !== userId) : [];
  await save();
}

export type SyncResult = { applied: number; conflicts: number; error?: string };

/**
 * Replay pending ops oldest-first. Never throws: the auto-sync interval
 * calls this without a catch, so failures are returned in `error` for the
 * Sync page to toast instead of becoming unhandled rejections.
 */
export async function syncNow(): Promise<SyncResult> {
  if (syncing || (typeof navigator !== "undefined" && !navigator.onLine)) {
    return { applied: 0, conflicts: 0 };
  }
  if (!(await load())) {
    return { applied: 0, conflicts: 0, error: storageError ?? "Could not read the offline queue." };
  }
  if (syncing) return { applied: 0, conflicts: 0 };
  syncing = true;
  emit();
  let applied = 0,
    conflicts = 0;
  try {
    const { data: s, error: sessionError } = await supabase.auth.getSession();
    if (sessionError) return { applied, conflicts, error: sessionError.message };
    if (!s.session) return { applied, conflicts };
    const uid = s.session.user.id;
    const queue = ops
      .filter((o) => o.state === "pending" && o.user_id === uid)
      .sort((a, b) => {
        const ta = Date.parse(a.queued_at);
        const tb = Date.parse(b.queued_at);
        const va = Number.isNaN(ta) ? Number.POSITIVE_INFINITY : ta;
        const vb = Number.isNaN(tb) ? Number.POSITIVE_INFINITY : tb;
        return va - vb || a.client_ref.localeCompare(b.client_ref);
      });
    for (const op of queue) {
      let data: unknown;
      let error: { code?: string; message: string } | null;
      try {
        const result = await supabase.rpc("apply_offline_op", {
          _client_ref: op.client_ref,
          _kind: op.kind,
          _payload: op.payload as never,
          _queued_at: op.queued_at,
          _device: deviceName(),
          // The server books the replayed document under this id and under the
          // queued_at date, so a sale made on Monday stays in Monday's book even
          // if the shop only got internet on Wednesday.
          _actor: op.user_id ?? uid,
        });
        data = result.data;
        error = result.error;
      } catch (e) {
        error = { message: errorMessage(e) };
      }
      if (error) {
        if (classifyOfflineError(error) === "transient") {
          // Keep it pending for the next sync and stop here: the transport
          // or server is struggling, hammering the rest of the queue only
          // burns attempts. The attempt count + last error stay visible.
          ops = ops.map((o) =>
            o.client_ref === op.client_ref
              ? { ...o, state: "pending", attempts: (o.attempts ?? 0) + 1, error: error.message }
              : o,
          );
          await save();
          break;
        }
        // 23505 = this client_ref was already recorded by another
        // device/session — but that no longer means "applied". With
        // claim-then-apply (0049) the replay may have lost the claim and
        // recorded a conflict instead, and a 23505 can also come from
        // inside the replay. The server row is the source of truth: only
        // drop/count the op as applied when the row says 'applied';
        // otherwise the op stays visible with the stored error.
        if (error.code === "23505" || /duplicate key|already exists/i.test(error.message)) {
          const { data: row } = await supabase
            .from("offline_ops")
            .select("status,error")
            .eq("client_ref", op.client_ref)
            .maybeSingle();
          if (row?.status === "applied") {
            ops = ops.filter((o) => o.client_ref !== op.client_ref);
            applied++;
          } else {
            ops = ops.map((o) =>
              o.client_ref === op.client_ref
                ? {
                    ...o,
                    state: "conflict",
                    attempts: (o.attempts ?? 0) + 1,
                    error:
                      row?.error ??
                      "This entry was already synced by another device, but the result could not be read. Check the Sync page.",
                  }
                : o,
            );
            conflicts++;
          }
          await save();
          continue;
        }
        ops = ops.map((o) =>
          o.client_ref === op.client_ref
            ? { ...o, state: "conflict", attempts: (o.attempts ?? 0) + 1, error: error.message }
            : o,
        );
        conflicts++;
      } else if ((data as { status?: string })?.status === "conflict") {
        ops = ops.map((o) =>
          o.client_ref === op.client_ref
            ? {
                ...o,
                state: "conflict",
                attempts: (o.attempts ?? 0) + 1,
                error: (data as { error?: string }).error,
              }
            : o,
        );
        conflicts++;
      } else {
        // Policy accruals / offline cashback (H5): record against
        // the synced POS sale, best-effort — the sale itself applied.
        // Retailer credit sales need no such call: accruals are recorded
        // atomically inside create_retailer_credit_sale (0109), including
        // on offline replay (0111).
        const saleId = (data as { result?: { sale_id?: string } })?.result?.sale_id;
        if (op.kind === "sale" && saleId) {
          try {
            const { recordPolicyAccrualsForSale } = await import("@/lib/policy-incentive");
            await recordPolicyAccrualsForSale(
              saleId,
              op.payload["cashback_given"] === true,
              typeof op.payload["cashback_method"] === "string"
                ? op.payload["cashback_method"]
                : null,
            );
          } catch (e) {
            console.error("[offline] policy accruals after sync failed", e);
          }
        }
        ops = ops.filter((o) => o.client_ref !== op.client_ref);
        applied++;
      }
      await save();
    }
    return { applied, conflicts };
  } catch (e) {
    return { applied, conflicts, error: errorMessage(e) };
  } finally {
    syncing = false;
    emit();
  }
}

const snap = () => snapshot;
const serverSnapshot = { ops: [] as OutboxOp[], syncing: false, error: null as string | null };
export function useOutbox(userId?: string) {
  useEffect(() => {
    void load();
  }, []);
  const state = useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    snap,
    () => serverSnapshot,
  );
  const list = userId ? state.ops.filter((o) => !o.user_id || o.user_id === userId) : [];
  return {
    ops: list,
    pending: list.filter((o) => o.state === "pending").length,
    conflicts: list.filter((o) => o.state === "conflict").length,
    syncing: state.syncing,
    /** Last IndexedDB read/write failure, for the UI to surface; null when healthy. */
    error: state.error,
  };
}

export function useOnline() {
  const [on, setOn] = useState(true);
  useEffect(() => {
    const f = () => setOn(navigator.onLine);
    f();
    window.addEventListener("online", f);
    window.addEventListener("offline", f);
    return () => {
      window.removeEventListener("online", f);
      window.removeEventListener("offline", f);
    };
  }, []);
  return on;
}

/**
 * Item ids sold offline on this device — hide them from the local stock
 * view. Covers POS sales and retailer credit sales (0111): a phone handed
 * to a retailer offline must not be offered again from the cached stock
 * list. Only pending ops hide stock; a conflicted op is shown with its
 * error for a manager/approver to resolve (first sync wins).
 */
export function offlineSoldIds(list: OutboxOp[]) {
  return new Set(
    list
      .filter(
        (o) => (o.kind === "sale" || o.kind === "retailer_credit_sale") && o.state === "pending",
      )
      .flatMap((o) =>
        ((o.payload["items"] as { item_id?: string }[]) ?? [])
          .map((i) => i.item_id)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
  );
}
