import { useEffect, useState, useSyncExternalStore } from "react";
import { get, set } from "idb-keyval";
import { supabase } from "@/integrations/supabase/client";
import { SUPABASE_PROJECT_ID } from "@/integrations/supabase/config";

/**
 * Offline outbox: sales and expenses made without internet are stored on this
 * device and sent to the server (apply_offline_op) when online.
 * The server applies each op once (client_ref) and records clashes as "conflict"
 * — first sync wins.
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
 */
export type OpKind = "sale" | "kisti" | "expense";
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
};

// Do not replay an older backend's queued transactions into this project.
const KEY = `erp-outbox:${SUPABASE_PROJECT_ID}`;
let ops: OutboxOp[] = [];
let loaded = false;
let loadPromise: Promise<void> | null = null;
let syncing = false;
// The snapshot must change identity whenever anything the UI shows changes —
// including the syncing flag, which used to live in a plain variable and so
// never triggered a re-render.
let snapshot: { ops: OutboxOp[]; syncing: boolean } = { ops, syncing };
const subs = new Set<() => void>();
const UNKNOWN_OWNER_ERROR = "Owner unknown. Review and claim this entry before syncing.";
const emit = () => {
  snapshot = { ops, syncing };
  subs.forEach((f) => f());
};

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

/**
 * The queue is read once per page load. The promise is memoised because two
 * concurrent reads used to race: the slower one could overwrite a sale that was
 * queued in between, and the sale was lost.
 */
function load(): Promise<void> {
  if (loaded) return Promise.resolve();
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    if (typeof indexedDB === "undefined") {
      loaded = true;
      return;
    }
    const stored = ((await get(KEY)) as OutboxOp[] | undefined) ?? [];
    ops = stored.map((op): OutboxOp =>
      op.user_id
        ? op
        : {
            ...op,
            state: "conflict",
            error: UNKNOWN_OWNER_ERROR,
          },
    );
    loaded = true;
    emit();
  })();
  return loadPromise;
}
async function save() {
  await set(KEY, ops);
  emit();
}

export function isNetworkError(e: unknown) {
  if (typeof navigator !== "undefined" && !navigator.onLine) return true;
  const m = String((e as { message?: string })?.message ?? e ?? "").toLowerCase();
  return (
    m.includes("failed to fetch") ||
    m.includes("networkerror") ||
    m.includes("network request failed") ||
    m.includes("load failed")
  );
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

export async function enqueue(
  kind: OpKind,
  payload: Record<string, unknown>,
  label: string,
  userId?: string,
) {
  await load();
  let owner = userId;
  if (!owner) {
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    owner = data.session?.user.id;
  }
  if (!owner) throw new Error("Sign in before saving an offline operation.");
  ops = [
    ...ops,
    {
      client_ref: uuid(),
      kind,
      payload,
      label,
      queued_at: new Date().toISOString(),
      state: "pending",
      user_id: owner,
    },
  ];
  await save();
}

export async function dismiss(ref: string) {
  await load();
  ops = ops.filter((o) => o.client_ref !== ref);
  await save();
}

export async function getOwnedOutboxOperations(userId: string) {
  if (!userId) throw new Error("Sign in before exporting offline operations.");
  await load();
  return ops.filter((operation) => operation.user_id === userId);
}

export async function restoreOwnedOutboxOperations(userId: string, imported: OutboxOp[]) {
  if (!userId) throw new Error("Sign in before restoring offline operations.");
  await load();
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
  await load();
  const op = ops.find((entry) => entry.client_ref === ref);
  if (!op) throw new Error("Offline operation not found.");
  if (op.user_id && op.user_id !== userId) {
    throw new Error("This offline operation belongs to another account.");
  }
  ops = ops.map((entry) =>
    entry.client_ref === ref
      ? { ...entry, user_id: userId, state: "pending", error: undefined }
      : entry,
  );
  await save();
}

/** Drop the entries of one user — used when a device is handed over. */
export async function clearOutbox(userId?: string) {
  await load();
  ops = userId ? ops.filter((o) => o.user_id !== userId) : [];
  await save();
}

export async function syncNow(): Promise<{ applied: number; conflicts: number }> {
  await load();
  if (syncing || !navigator.onLine) return { applied: 0, conflicts: 0 };
  syncing = true;
  emit();
  let applied = 0,
    conflicts = 0;
  try {
    const { data: s } = await supabase.auth.getSession();
    if (!s.session) return { applied, conflicts };
    const uid = s.session.user.id;
    for (const op of ops.filter((o) => o.state === "pending" && o.user_id === uid)) {
      const { data, error } = await supabase.rpc("apply_offline_op", {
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
      if (error) {
        if (isNetworkError(error)) break;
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
          o.client_ref === op.client_ref ? { ...o, state: "conflict", error: error.message } : o,
        );
        conflicts++;
      } else if ((data as { status?: string })?.status === "conflict") {
        ops = ops.map((o) =>
          o.client_ref === op.client_ref
            ? { ...o, state: "conflict", error: (data as { error?: string }).error }
            : o,
        );
        conflicts++;
      } else {
        ops = ops.filter((o) => o.client_ref !== op.client_ref);
        applied++;
      }
      await save();
    }
  } finally {
    syncing = false;
    emit();
  }
  return { applied, conflicts };
}

const snap = () => snapshot;
const serverSnapshot = { ops: [] as OutboxOp[], syncing: false };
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

/** Item ids sold offline on this device — hide them from the local stock view. */
export function offlineSoldIds(list: OutboxOp[]) {
  return new Set(
    list
      .filter((o) => o.kind === "sale" && o.state === "pending")
      .flatMap((o) => ((o.payload["items"] as { item_id: string }[]) ?? []).map((i) => i.item_id)),
  );
}
