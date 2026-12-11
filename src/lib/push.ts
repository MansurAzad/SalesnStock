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
/** After "Later", don't show the enable banner again for 30 days. */
export const PUSH_DISMISS_DAYS = 30;

export type PushUiState =
  | "unsupported" // no SW / PushManager / Notification on this device
  | "unconfigured" // VITE_VAPID_PUBLIC_KEY not set on the deployment
  | "blocked" // user denied notification permission in the browser
  | "enabled" // permission granted and this device is subscribed
  | "prompt" // can ask: show the enable banner
  | "dismissed"; // user tapped "Later" recently: stay quiet

export function vapidPublicKey(): string | null {
  const key = (import.meta.env["VITE_VAPID_PUBLIC_KEY"] as string | undefined)?.trim();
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
export async function syncAppBadge(
  count: number,
  nav: Navigator | undefined = typeof navigator !== "undefined" ? navigator : undefined,
): Promise<void> {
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

async function currentSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  const registration = await navigator.serviceWorker.ready;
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

async function saveSubscription(subscription: PushSubscription): Promise<void> {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) throw new Error("Sign in required");
  const json = subscription.toJSON();
  const row = subscriptionToRow(user.id, json, navigator.userAgent ?? "");
  if (!row) throw new Error("Could not read the push subscription");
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
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "blocked" : "prompt";
  const registration = await navigator.serviceWorker.ready;
  const subscription =
    (await registration.pushManager.getSubscription()) ??
    (await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(key) as BufferSource,
    }));
  await saveSubscription(subscription);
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
      await db.from("push_subscriptions").delete().eq("endpoint", endpoint);
    }
  } catch {
    // Best effort — the server also prunes dead endpoints on send.
  }
  return getPushUiState();
}

/**
 * On app load: if permission was already granted, make sure this
 * device still has a live subscription stored (browsers rotate them,
 * and a fresh install has none). Never prompts. Silent on failure.
 */
export async function ensurePushSubscription(): Promise<void> {
  try {
    if (!pushSupported() || !vapidPublicKey()) return;
    if (Notification.permission !== "granted") return;
    const registration = await navigator.serviceWorker.ready;
    const existing = await registration.pushManager.getSubscription();
    if (existing) {
      await saveSubscription(existing);
      return;
    }
    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey()!) as BufferSource,
    });
    await saveSubscription(subscription);
  } catch {
    // Push is best-effort; chat must never break over it.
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
      if (!session?.access_token) return;
      await fetch("/api/chat-push", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ messageId }),
        keepalive: true,
      });
    } catch {
      // Best effort.
    }
  })();
}
