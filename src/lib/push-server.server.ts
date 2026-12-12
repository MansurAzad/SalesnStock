/**
 * Shared server helpers for chat push routes (/api/chat-push and
 * /api/chat-push-test). Server-only: reads env, uses service role.
 *
 * Failure visibility: every "not configured" path names WHAT is
 * missing (env var names only, never values) so the self-test can
 * pinpoint the setup mistake instead of failing silently.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { SUPABASE_URL } from "@/integrations/supabase/config";
import {
  cleanEnvValue,
  normalizeVapidSubject,
  sendWebPush,
  vapidProblem,
  type PushSendOptions,
  type PushSendResult,
  type VapidConfig,
} from "@/lib/web-push.server";

export interface VapidEnvState {
  vapid: VapidConfig | null;
  /** Env var names that are missing/invalid — safe to show to the user. */
  missing: string[];
}

export function vapidFromEnv(): VapidEnvState {
  const publicKey = cleanEnvValue(process.env["VITE_VAPID_PUBLIC_KEY"]);
  const privateKey = cleanEnvValue(process.env["VAPID_PRIVATE_KEY"]);
  const missing: string[] = [];
  if (!publicKey) missing.push("VITE_VAPID_PUBLIC_KEY");
  if (!privateKey) missing.push("VAPID_PRIVATE_KEY");
  if (missing.length > 0) return { vapid: null, missing };
  const vapid: VapidConfig = {
    publicKey,
    privateKey,
    subject: normalizeVapidSubject(process.env["VAPID_SUBJECT"] ?? ""),
  };
  const problem = vapidProblem(vapid);
  if (problem) {
    console.error("[chat-push] VAPID config invalid:", problem);
    return { vapid: null, missing: [problem] };
  }
  return { vapid, missing: [] };
}

export interface AdminState {
  admin: SupabaseClient | null;
  /** Plain reason when admin is unavailable (env names only). */
  problem: string | null;
}

/**
 * Service-role client, with the env preconditions checked explicitly.
 * The generated client.server module throws lazily on first property
 * access (Proxy), which previously escaped the routes' try/catch and
 * surfaced as an opaque 500 — check up front instead.
 */
export async function adminClient(): Promise<AdminState> {
  const serviceKey = cleanEnvValue(process.env["SUPABASE_SERVICE_ROLE_KEY"]);
  const urlEnv = cleanEnvValue(process.env["SUPABASE_URL"]).replace(/\/+$/, "");
  if (!serviceKey) {
    return { admin: null, problem: "SUPABASE_SERVICE_ROLE_KEY is not set on the server" };
  }
  if (!urlEnv) {
    return { admin: null, problem: "SUPABASE_URL is not set on the server" };
  }
  if (urlEnv !== SUPABASE_URL) {
    return {
      admin: null,
      problem: "SUPABASE_URL on the server does not match the app Supabase project",
    };
  }
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    return { admin: supabaseAdmin as unknown as SupabaseClient, problem: null };
  } catch (e) {
    const message = e instanceof Error ? e.message : "server client failed";
    console.error("[chat-push] admin client unavailable:", message);
    return { admin: null, problem: message };
  }
}

export interface StoredSubscription {
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushAttempt {
  /** Push service host only (e.g. fcm.googleapis.com) — never the full endpoint. */
  host: string;
  ok: boolean;
  status: number;
  error?: string;
}

export function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return "unknown";
  }
}

/** Send to subscriptions, prune dead ones, log failures with status. */
export async function sendToSubscriptions(
  admin: SupabaseClient,
  subs: StoredSubscription[],
  payloadFor: (sub: StoredSubscription) => string,
  vapid: VapidConfig,
  options?: PushSendOptions,
): Promise<{ sent: number; failed: number; pruned: number; attempts: PushAttempt[] }> {
  const attempts: PushAttempt[] = [];
  const deadEndpoints: string[] = [];
  let sent = 0;
  await Promise.all(
    subs.map(async (sub) => {
      const result: PushSendResult = await sendWebPush(
        sub,
        payloadFor(sub),
        vapid,
        undefined,
        options,
      );
      attempts.push({
        host: endpointHost(sub.endpoint),
        ok: result.ok,
        status: result.status,
        ...(result.ok ? {} : { error: result.error ?? "send failed" }),
      });
      if (result.ok) {
        sent++;
      } else {
        console.error(
          `[chat-push] push send failed host=${endpointHost(sub.endpoint)} status=${result.status} error=${result.error ?? ""}`,
        );
        if (result.gone) deadEndpoints.push(sub.endpoint);
      }
    }),
  );
  if (deadEndpoints.length > 0) {
    await admin.from("push_subscriptions").delete().in("endpoint", deadEndpoints);
  }
  return { sent, failed: subs.length - sent, pruned: deadEndpoints.length, attempts };
}

interface ParticipantRow {
  conversation_id: string;
  user_id: string;
  muted: boolean;
  last_read_at: string | null;
}

/**
 * Recipient's total unread across unmuted conversations — the same
 * definition totalUnread() uses on the client, capped scan.
 */
export async function unreadCountFor(admin: SupabaseClient, userId: string): Promise<number> {
  const { data: mine, error } = await admin
    .from("chat_participants")
    .select("conversation_id, muted, last_read_at")
    .eq("user_id", userId);
  if (error) throw new Error(error.message);
  const rows = ((mine ?? []) as ParticipantRow[]).filter((r) => !r.muted);
  if (rows.length === 0) return 0;
  const lastRead = new Map(rows.map((r) => [r.conversation_id, r.last_read_at]));
  const { data: recent, error: msgError } = await admin
    .from("chat_messages")
    .select("conversation_id, created_at")
    .in(
      "conversation_id",
      rows.map((r) => r.conversation_id),
    )
    .neq("sender_id", userId)
    .neq("kind", "call")
    .is("deleted_at", null)
    .order("created_at", { ascending: false })
    .limit(1000);
  if (msgError) throw new Error(msgError.message);
  let total = 0;
  for (const row of (recent ?? []) as { conversation_id: string; created_at: string }[]) {
    const readAt = lastRead.get(row.conversation_id);
    if (readAt && row.created_at <= readAt) continue;
    total++;
  }
  return total;
}

// ------------------------------------------------- dedupe + rate (M4)
// In-memory, per server instance: a double-tap / client retry /
// duplicate notify for the same message or call must not buzz the
// recipient twice. Across instances a duplicate can still slip
// through once — the notification tag collapses it on the phone —
// but the common same-instance retry is stopped here. Bounded so a
// long-lived instance cannot grow the maps without limit.
const DEDUPE_MAX_ENTRIES = 5_000;
const dedupeUntil = new Map<string, number>();
const rateHits = new Map<string, number[]>();

function pruneDedupe(nowMs: number): void {
  if (dedupeUntil.size <= DEDUPE_MAX_ENTRIES) return;
  for (const [key, until] of dedupeUntil) {
    if (until <= nowMs) dedupeUntil.delete(key);
  }
  while (dedupeUntil.size > DEDUPE_MAX_ENTRIES) {
    const oldest = dedupeUntil.keys().next().value;
    if (oldest === undefined) break;
    dedupeUntil.delete(oldest);
  }
}

/**
 * Claim `key` for `windowMs`. True = first claim, send it;
 * false = already claimed inside the window, skip as duplicate.
 */
export function claimPushSend(key: string, windowMs: number, nowMs: number = Date.now()): boolean {
  const until = dedupeUntil.get(key);
  if (until !== undefined && until > nowMs) return false;
  dedupeUntil.set(key, nowMs + windowMs);
  pruneDedupe(nowMs);
  return true;
}

/** Sliding-window rate check: true when this hit is allowed. */
export function checkPushRate(
  key: string,
  limit: number,
  windowMs: number,
  nowMs: number = Date.now(),
): boolean {
  const hits = (rateHits.get(key) ?? []).filter((at) => nowMs - at < windowMs);
  if (hits.length >= limit) {
    rateHits.set(key, hits);
    return false;
  }
  hits.push(nowMs);
  rateHits.set(key, hits);
  if (rateHits.size > DEDUPE_MAX_ENTRIES) {
    for (const [k, v] of rateHits) {
      if (v.every((at) => nowMs - at >= windowMs)) rateHits.delete(k);
    }
  }
  return true;
}

/** Test hook: forget all dedupe/rate state. */
export function resetPushDedupeForTests(): void {
  dedupeUntil.clear();
  rateHits.clear();
}
