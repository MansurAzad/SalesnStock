import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";

/**
 * Web Push + app-icon badge for chat (Phase 1: notifications; audio
 * calls are Phase 2). Everything here degrades silently: no VAPID key
 * configured, no service worker, no Notification API, or a denied
 * permission all leave chat itself fully working.
 *
 * The push_subscriptions table (migration 0081) is not in the
 * generated Database type yet, so queries use the same one-place
 * untyped handle as src/lib/chat.ts.
 */
const db = supabase as unknown as SupabaseClient;

export const PUSH_DISMISSED_KEY = "chat-push-dismissed-at";
export const PUSH_LAST_ERROR_KEY = "chat-push-last-error";
/** After "Later", don't show the enable banner again for 30 days. */
export const PUSH_DISMISS_DAYS = 30;

/** Remember the last enable/save failure so the banner can show it. */
export function recordPushError(message: string): void {
  try {
    localStorage.setItem(PUSH_LAST_ERROR_KEY, message.slice(0, 300));
  } catch {
    // ignore
  }
  console.warn("[chat-push]", message);
}

export function lastPushError(): string | null {
  try {
    return localStorage.getItem(PUSH_LAST_ERROR_KEY);
  } catch {
    return null;
  }
}

function clearPushError(): void {
  try {
    localStorage.removeItem(PUSH_LAST_ERROR_KEY);
  } catch {
    // ignore
  }
}

export type PushUiState =
  | "unsupported" // no SW / PushManager / Notification on this device
  | "unconfigured" // VITE_VAPID_PUBLIC_KEY not set on the deployment
  | "blocked" // user denied notification permission in the browser
  | "enabled" // permission granted and this device is subscribed
  | "prompt" // can ask: show the enable banner
  | "dismissed"; // user tapped "Later" recently: stay quiet

export function vapidPublicKey(): string | null {
  let key = (import.meta.env["VITE_VAPID_PUBLIC_KEY"] as string | undefined)?.trim() ?? "";
  // A quoted paste into Vercel env would otherwise break subscribe().
  if (
    key.length >= 2 &&
    ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'")))
  ) {
    key = key.slice(1, -1).trim();
  }
  return key ? key : null;
}

export function pushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

/** Pure UI-state decision — unit-tested. */
export function resolvePushUiState(input: {
  supported: boolean;
  configured: boolean;
  permission: NotificationPermission | "unsupported";
  hasSubscription: boolean;
  dismissedAtMs: number | null;
  nowMs?: number;
}): PushUiState {
  if (!input.supported || input.permission === "unsupported") return "unsupported";
  if (!input.configured) return "unconfigured";
  if (input.permission === "denied") return "blocked";
  if (input.permission === "granted" && input.hasSubscription) return "enabled";
  if (input.permission === "granted") return "prompt"; // granted but not subscribed yet
  const now = input.nowMs ?? Date.now();
  if (
    input.dismissedAtMs !== null &&
    now - input.dismissedAtMs < PUSH_DISMISS_DAYS * 24 * 60 * 60 * 1000
  ) {
    return "dismissed";
  }
  return "prompt";
}

/** base64url -> bytes, for PushManager.subscribe applicationServerKey. */
export function urlBase64ToUint8Array(base64Url: string): Uint8Array {
  const padding = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export interface PushSubscriptionRow {
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string;
}

/** Shape a browser PushSubscription into the stored row. Pure. */
export function subscriptionToRow(
  userId: string,
  subscription: {
    endpoint?: string | undefined;
    keys?: { p256dh?: string | undefined; auth?: string | undefined } | undefined;
  },
  userAgent: string,
): PushSubscriptionRow | null {
  const p256dh = subscription.keys?.p256dh;
  const auth = subscription.keys?.auth;
  if (!userId || !subscription.endpoint || !p256dh || !auth) return null;
  return {
    user_id: userId,
    endpoint: subscription.endpoint,
    p256dh,
    auth,
    user_agent: userAgent.slice(0, 300),
  };
}

/**
 * App-icon badge (installed PWA). Feature-detected and silent where
 * unsupported (desktop browsers, older Android launchers). Count 0
 * clears the badge.
 */
let badgeSeq = 0;
let badgeChain: Promise<void> = Promise.resolve();

export async function syncAppBadge(
  count: number,
  nav: Navigator | undefined = typeof navigator !== "undefined" ? navigator : undefined,
): Promise<void> {
  // Sequenced latest-wins (M9): concurrent refreshes (FAB, bell,
  // panel close) must not let an older count land after a newer one
  // and resurrect a cleared badge. Calls run in order; a call that
  // has been superseded by the time its turn comes is skipped.
  const seq = ++badgeSeq;
  const run = async () => {
    if (seq !== badgeSeq) return;
    try {
      const n = nav as
        | (Navigator & {
            setAppBadge?: (count?: number) => Promise<void>;
            clearAppBadge?: () => Promise<void>;
          })
        | undefined;
      if (!n) return;
      if (count > 0) await n.setAppBadge?.(Math.floor(count));
      else await n.clearAppBadge?.();
    } catch {
      // Badge is decoration; never break chat over it.
    }
  };
  badgeChain = badgeChain.then(run, run);
  return badgeChain;
}

function dismissedAt(): number | null {
  try {
    const raw = localStorage.getItem(PUSH_DISMISSED_KEY);
    const value = raw ? Number(raw) : NaN;
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

export function dismissPushPrompt(): void {
  try {
    localStorage.setItem(PUSH_DISMISSED_KEY, String(Date.now()));
  } catch {
    // Private mode etc. — the banner may reappear; acceptable.
  }
}

/** How long to wait for an active service worker before giving up. */
export const SERVICE_WORKER_READY_TIMEOUT_MS = 5_000;

/**
 * navigator.serviceWorker.ready with a timeout (M8): it never
 * resolves when no SW ever activates (broken deploy, SW blocked),
 * which used to hang enable/disable/sign-out cleanup forever.
 * Resolves null on timeout instead. Pure-ish; unit-tested.
 */
export async function serviceWorkerReady(
  ready: Promise<ServiceWorkerRegistration> = typeof navigator !== "undefined" &&
  "serviceWorker" in navigator
    ? navigator.serviceWorker.ready
    : Promise.reject(new Error("no service worker")),
  timeoutMs: number = SERVICE_WORKER_READY_TIMEOUT_MS,
): Promise<ServiceWorkerRegistration | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      ready,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function currentSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  const registration = await serviceWorkerReady();
  if (!registration) return null;
  return registration.pushManager.getSubscription();
}

export async function getPushUiState(): Promise<PushUiState> {
  if (!pushSupported()) {
    return resolvePushUiState({
      supported: false,
      configured: !!vapidPublicKey(),
      permission: "unsupported",
      hasSubscription: false,
      dismissedAtMs: null,
    });
  }
  let hasSubscription = false;
  try {
    hasSubscription = (await currentSubscription()) !== null;
  } catch {
    hasSubscription = false;
  }
  return resolvePushUiState({
    supported: true,
    configured: !!vapidPublicKey(),
    permission: Notification.permission,
    hasSubscription,
    dismissedAtMs: dismissedAt(),
  });
}

/**
 * Does an existing subscription belong to the CURRENT VAPID key?
 * A subscription created under a different key (keys regenerated, or
 * an earlier test build) can never receive pushes signed with the
 * new private key — the push service rejects them (401/403) — so it
 * must be dropped and re-created. Pure; unit-tested.
 */
export function applicationServerKeyMatches(
  existingKey: ArrayBuffer | Uint8Array | null | undefined,
  vapidPublicKeyBase64Url: string,
): boolean {
  if (!existingKey) return false;
  const existing = existingKey instanceof Uint8Array ? existingKey : new Uint8Array(existingKey);
  let expected: Uint8Array;
  try {
    expected = urlBase64ToUint8Array(vapidPublicKeyBase64Url);
  } catch {
    return false;
  }
  if (existing.length !== expected.length) return false;
  return existing.every((byte, i) => byte === expected[i]);
}

/**
 * Get a subscription for the current VAPID key, replacing a stale
 * one bound to a different key.
 */
async function subscribeWithCurrentKey(
  registration: ServiceWorkerRegistration,
  key: string,
): Promise<PushSubscription> {
  const existing = await registration.pushManager.getSubscription();
  if (existing && applicationServerKeyMatches(existing.options.applicationServerKey, key)) {
    return existing;
  }
  if (existing) {
    console.warn("[chat-push] dropping subscription bound to a different VAPID key");
    await existing.unsubscribe().catch(() => false);
  }
  return registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(key) as BufferSource,
  });
}

export interface PushDiagnostics {
  state: PushUiState;
  permission: NotificationPermission | "unsupported";
  /** This browser/device holds a push subscription. */
  hasBrowserSubscription: boolean;
  /** That subscription is stored in push_subscriptions (null = unknown). */
  savedInDb: boolean | null;
  lastError: string | null;
}

/**
 * Banner visibility (user requirement 2026-12-12): notifications stay
 * always on from the app side — once enabled AND saved on the server,
 * the banner (text, on/off and test buttons) disappears completely.
 * It only shows when action is needed: not yet enabled, permission
 * blocked, granted-but-not-saved, or a repair error to fix. If the
 * user revokes permission in phone settings, state leaves "enabled"
 * and the prompt returns — the app cannot override the OS.
 */
export function pushBannerVisible(
  diag: Pick<PushDiagnostics, "state" | "savedInDb" | "lastError">,
): boolean {
  if (diag.state === "unsupported" || diag.state === "unconfigured" || diag.state === "dismissed") {
    return false;
  }
  if (diag.state === "enabled") return diag.savedInDb !== true || diag.lastError !== null;
  return true; // prompt | blocked
}

/** Full visible state for the banner — no silent unknowns. */
export async function getPushDiagnostics(): Promise<PushDiagnostics> {
  const state = await getPushUiState();
  const permission: PushDiagnostics["permission"] = pushSupported()
    ? Notification.permission
    : "unsupported";
  let subscription: PushSubscription | null = null;
  try {
    subscription = await currentSubscription();
  } catch {
    subscription = null;
  }
  let savedInDb: boolean | null = null;
  if (subscription) {
    try {
      const { data, error } = await db
        .from("push_subscriptions")
        .select("endpoint")
        .eq("endpoint", subscription.endpoint)
        .maybeSingle();
      savedInDb = error ? null : data !== null;
      if (error) recordPushError(`Subscription check failed: ${error.message}`);
    } catch {
      savedInDb = null;
    }
  }
  return {
    state,
    permission,
    hasBrowserSubscription: subscription !== null,
    savedInDb,
    lastError: lastPushError(),
  };
}

/**
 * Is this PostgREST error "the save_push_subscription RPC does not
 * exist yet" (migration 0083 not applied)? Then the client falls back
 * to the direct own-row upsert so nothing regresses before the apply.
 * Pure; unit-tested.
 */
export function isMissingSavePushRpcError(error: {
  code?: string | null;
  message?: string | null;
}): boolean {
  if (error.code === "PGRST202") return true;
  const message = (error.message ?? "").toLowerCase();
  return (
    message.includes("save_push_subscription") &&
    (message.includes("could not find") ||
      message.includes("schema cache") ||
      message.includes("does not exist"))
  );
}

/**
 * Translate a raw save failure into a plain-language guidance key for
 * the banner (i18n key, English source). The shared-browser case: the
 * endpoint row belongs to another account, so the direct upsert hits
 * the own-row RLS policy. After 0083 the RPC reassigns the device on
 * Turn on; before it is applied this tells the user what happened
 * instead of showing raw SQL. Returns null for unknown errors (raw
 * detail stays secondary). Pure; unit-tested.
 */
export function pushErrorGuidanceKey(message: string): string | null {
  const m = message.toLowerCase();
  if (m.includes("row-level security") && m.includes("push_subscriptions")) {
    return "This browser is saved for another account — tap Turn on again and notifications will move to this account";
  }
  return null;
}

async function saveSubscription(subscription: PushSubscription): Promise<void> {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) throw new Error("Sign in required");
  const json = subscription.toJSON();
  const row = subscriptionToRow(user.id, json, navigator.userAgent ?? "");
  if (!row) throw new Error("Could not read the push subscription");
  // Preferred path (migration 0083): SECURITY DEFINER RPC reassigns
  // this browser's endpoint to the signed-in account — on a shared
  // desktop the row may belong to whoever enabled notifications
  // before, which the own-row RLS upsert below cannot touch.
  const { error: rpcError } = await db.rpc("save_push_subscription", {
    _endpoint: row.endpoint,
    _p256dh: row.p256dh,
    _auth: row.auth,
    _user_agent: row.user_agent,
  });
  if (!rpcError) return;
  if (!isMissingSavePushRpcError(rpcError)) {
    throw new Error(rpcError.message || "Could not save the push subscription");
  }
  // 0083 not applied yet: direct own-row upsert (pre-0083 behaviour).
  const { error } = await db.from("push_subscriptions").upsert(row, { onConflict: "endpoint" });
  if (error) throw new Error(error.message || "Could not save the push subscription");
}

/**
 * Ask permission (must be called from a user tap), subscribe this
 * device and store the subscription. Throws a plain Error with a
 * user-readable message on failure; callers toast it.
 */
export async function enablePushNotifications(): Promise<PushUiState> {
  const key = vapidPublicKey();
  if (!pushSupported()) return "unsupported";
  if (!key) return "unconfigured";
  try {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") return permission === "denied" ? "blocked" : "prompt";
    const registration = await serviceWorkerReady();
    if (!registration)
      throw new Error(
        "Notifications are not ready on this device yet — reopen the app and try again",
      );
    const subscription = await subscribeWithCurrentKey(registration, key);
    await saveSubscription(subscription);
  } catch (e) {
    recordPushError(e instanceof Error ? e.message : "Could not turn on notifications");
    throw e;
  }
  clearPushError();
  try {
    localStorage.removeItem(PUSH_DISMISSED_KEY);
  } catch {
    // ignore
  }
  return "enabled";
}

/** Turn notifications off on this device (unsubscribe + delete row). */
export async function disablePushNotifications(): Promise<PushUiState> {
  try {
    const subscription = await currentSubscription();
    if (subscription) {
      const endpoint = subscription.endpoint;
      await subscription.unsubscribe().catch(() => false);
      const { error } = await db.from("push_subscriptions").delete().eq("endpoint", endpoint);
      if (error) {
        // The browser side is off; a leftover row only wastes a send
        // until the server prunes the dead endpoint. Surface it in
        // the diagnostics instead of pretending it is gone.
        recordPushError(`Could not delete the saved subscription: ${error.message}`);
      }
    }
  } catch {
    // Best effort — the server also prunes dead endpoints on send.
  }
  return getPushUiState();
}

/**
 * Sign-out cleanup (H3) — MUST run while still signed in, before
 * supabase.auth.signOut(), because deleting the subscription row
 * needs the user's own RLS rights. On a shared shop phone the next
 * account must not inherit this account's push endpoint (message
 * previews would keep arriving), app-icon badge, Windows-widget
 * totals, or cached authenticated pages (erp-pages). Every step is
 * attempted even if another fails, and nothing here throws:
 * sign-out itself must never be blocked by cleanup.
 */
export async function cleanupPushOnSignOut(): Promise<void> {
  // 1. Push subscription: delete the stored row, then unsubscribe
  //    the browser. Row first so a failure after it cannot leave a
  //    live endpoint the server still pushes to.
  try {
    const subscription = await currentSubscription();
    if (subscription) {
      const endpoint = subscription.endpoint;
      try {
        const { error } = await db.from("push_subscriptions").delete().eq("endpoint", endpoint);
        if (error) console.warn("[chat-push] sign-out row delete failed:", error.message);
      } catch (e) {
        console.warn("[chat-push] sign-out row delete failed:", e instanceof Error ? e.message : e);
      }
      await subscription.unsubscribe().catch(() => false);
    }
  } catch {
    // No SW / no subscription: nothing to remove.
  }
  // 2. App-icon badge.
  await syncAppBadge(0);
  // 3. Widget totals + cached authenticated pages, and tell the SW
  //    to re-render the widget from its placeholder.
  try {
    if (typeof caches !== "undefined") {
      await Promise.allSettled([caches.delete("erp-widget-data"), caches.delete("erp-pages")]);
    }
  } catch {
    // Cache Storage unavailable: nothing cached to clear.
  }
  try {
    const registration = await serviceWorkerReady(undefined, 1_000);
    const worker = navigator.serviceWorker?.controller ?? registration?.active ?? null;
    worker?.postMessage({ type: "widget-clear", tag: "firoza-today" });
  } catch {
    // No controller: the cache delete above already dropped totals.
  }
  // 4. Per-account leftovers: push prompt/error state and any queued
  //    notification tap (it names a conversation of this account).
  try {
    localStorage.removeItem(PUSH_DISMISSED_KEY);
    localStorage.removeItem(PUSH_LAST_ERROR_KEY);
  } catch {
    // ignore
  }
  try {
    sessionStorage.removeItem("chat:pending-open");
    sessionStorage.removeItem("chat:pending-call");
  } catch {
    // ignore
  }
}

/**
 * On app load: if permission was already granted, make sure this
 * device still has a live subscription stored (browsers rotate them,
 * and a fresh install has none). Never prompts. Silent on failure.
 */
export async function ensurePushSubscription(): Promise<boolean> {
  try {
    const key = vapidPublicKey();
    if (!pushSupported() || !key) return false;
    if (Notification.permission !== "granted") return false;
    const registration = await serviceWorkerReady();
    if (!registration) return false;
    const subscription = await subscribeWithCurrentKey(registration, key);
    await saveSubscription(subscription);
    clearPushError();
    return true;
  } catch (e) {
    // Recorded + shown in the banner; chat itself never breaks.
    recordPushError(e instanceof Error ? e.message : "Push subscription save failed");
    return false;
  }
}

/**
 * Tell the server a message was just sent so other participants get a
 * push. Fire-and-forget: a failure here must never fail the send.
 */
export function notifyChatPush(messageId: string): void {
  void (async () => {
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session?.access_token) {
        console.warn("[chat-push] notify skipped: no session");
        return;
      }
      const res = await fetch("/api/chat-push", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ messageId }),
        keepalive: true,
      });
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        sent?: number;
        failed?: number;
        skipped?: string;
      } | null;
      if (!res.ok || body?.skipped || (body?.failed ?? 0) > 0) {
        console.warn(
          `[chat-push] notify result status=${res.status} sent=${body?.sent ?? "?"} failed=${body?.failed ?? "?"} skipped=${body?.skipped ?? "-"}`,
        );
      }
    } catch (e) {
      console.warn("[chat-push] notify failed:", e instanceof Error ? e.message : e);
    }
  })();
}

export interface PushTestAttempt {
  host: string;
  ok: boolean;
  status: number;
  error?: string;
}

export interface PushTestResult {
  ok: boolean;
  configured: boolean;
  missing?: string[];
  problem?: string;
  subscriptions: number;
  sent: number;
  failed: number;
  attempts: PushTestAttempt[];
}

/** Shape whatever the test endpoint returned into a safe result. Pure. */
export function shapePushTestResult(raw: unknown): PushTestResult {
  const r = (raw ?? {}) as Partial<PushTestResult>;
  return {
    ok: r.ok === true,
    configured: r.configured === true,
    ...(Array.isArray(r.missing) ? { missing: r.missing.map(String) } : {}),
    ...(typeof r.problem === "string" ? { problem: r.problem } : {}),
    subscriptions: typeof r.subscriptions === "number" ? r.subscriptions : 0,
    sent: typeof r.sent === "number" ? r.sent : 0,
    failed: typeof r.failed === "number" ? r.failed : 0,
    attempts: Array.isArray(r.attempts)
      ? r.attempts.map((a) => ({
          host: String((a as PushTestAttempt)?.host ?? "unknown"),
          ok: (a as PushTestAttempt)?.ok === true,
          status:
            typeof (a as PushTestAttempt)?.status === "number" ? (a as PushTestAttempt).status : 0,
          ...((a as PushTestAttempt)?.error
            ? { error: String((a as PushTestAttempt).error).slice(0, 200) }
            : {}),
        }))
      : [],
  };
}

/**
 * Self-test: ask the server to push to MY OWN subscriptions and
 * report exactly what happened. Throws only on network/auth failure.
 */
export async function sendTestPush(): Promise<PushTestResult> {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session?.access_token) throw new Error("Sign in required");
  const res = await fetch("/api/chat-push-test", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.access_token}`,
    },
    body: "{}",
  });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok && !body) throw new Error(`Test request failed (${res.status})`);
  return shapePushTestResult(body);
}
