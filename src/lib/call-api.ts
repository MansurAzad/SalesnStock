import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import {
  hasTurnServer,
  normalizeCallKind,
  shapeIceServers,
  type ChatCall,
  type ChatCallKind,
  type ChatCallStatus,
  type IceServerConfig,
} from "@/lib/chat-call";

/**
 * Audio/video-call data layer (Phase 2 + 0098). All state changes go through the
 * SECURITY DEFINER RPCs of migration 0082 — the client never writes
 * chat_calls directly (RLS grants SELECT-own only). chat_calls is not
 * in the generated Database type yet, so queries use the same
 * one-place untyped handle as src/lib/chat.ts.
 */
const db = supabase as unknown as SupabaseClient;

interface CallRow {
  id: string;
  conversation_id: string;
  caller_id: string;
  callee_id: string;
  status: string;
  /** Migration 0098; absent on pre-0098 rows -> audio. */
  kind?: string | null;
  started_at: string;
  answered_at: string | null;
  ended_at: string | null;
  created_at: string;
}

export function toChatCall(row: CallRow): ChatCall {
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    caller_id: row.caller_id,
    callee_id: row.callee_id,
    status: row.status as ChatCallStatus,
    kind: normalizeCallKind(row.kind),
    started_at: row.started_at,
    answered_at: row.answered_at ?? null,
    ended_at: row.ended_at ?? null,
    created_at: row.created_at,
  };
}

async function rpcCall(fn: string, args: Record<string, string>): Promise<ChatCall> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(error.message || "কল করা যায়নি — আবার চেষ্টা করুন");
  const row = (Array.isArray(data) ? data[0] : data) as CallRow | null | undefined;
  if (!row) throw new Error("কল করা যায়নি — আবার চেষ্টা করুন");
  return toChatCall(row);
}

/**
 * Start (or, on glare/double-tap, join) the 1-to-1 call for a direct
 * conversation. A 'busy' row comes back when the other person is
 * already ringing/talking with someone else; a ringing row whose
 * caller is the OTHER person means they called me at the same moment
 * — the UI shows the incoming screen for it.
 */
export function createChatCall(
  conversationId: string,
  kind: ChatCallKind = "audio",
): Promise<ChatCall> {
  return rpcCall("create_chat_call", { _conversation: conversationId, _kind: kind });
}

export function acceptChatCall(callId: string): Promise<ChatCall> {
  return rpcCall("accept_chat_call", { _call: callId });
}

export function declineChatCall(callId: string): Promise<ChatCall> {
  return rpcCall("decline_chat_call", { _call: callId });
}

export function cancelChatCall(callId: string): Promise<ChatCall> {
  return rpcCall("cancel_chat_call", { _call: callId });
}

export function missChatCall(callId: string): Promise<ChatCall> {
  return rpcCall("miss_chat_call", { _call: callId });
}

export function endChatCall(callId: string): Promise<ChatCall> {
  return rpcCall("end_chat_call", { _call: callId });
}

/** One call by id (RLS: only my own calls are visible). */
export async function fetchChatCall(callId: string): Promise<ChatCall | null> {
  const { data, error } = await db.from("chat_calls").select("*").eq("id", callId).maybeSingle();
  if (error) throw new Error(error.message || "কলের তথ্য পাওয়া যায়নি");
  return data ? toChatCall(data as CallRow) : null;
}

/**
 * My currently-live call (ringing or accepted), newest first — used on
 * app open so a call that arrived while the PWA was closed (or a
 * reload mid-call) is picked up instead of lost.
 */
export async function fetchMyLiveCall(myId: string): Promise<ChatCall | null> {
  const { data, error } = await db
    .from("chat_calls")
    .select("*")
    .or(`caller_id.eq.${myId},callee_id.eq.${myId}`)
    .in("status", ["ringing", "accepted"])
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw new Error(error.message || "কলের তথ্য পাওয়া যায়নি");
  const row = ((data ?? []) as CallRow[])[0];
  return row ? toChatCall(row) : null;
}

/** Display name + profile-photo path for a user id (profiles RLS
 * decides visibility; avatar_url is migration 0084, read through the
 * untyped handle until the generated types catch up). */
export async function fetchProfileSummary(
  userId: string,
): Promise<{ name: string | null; avatarUrl: string | null }> {
  const { data, error } = await db
    .from("profiles")
    .select("full_name, email, avatar_url")
    .eq("id", userId)
    .maybeSingle();
  if (error) {
    // Migration 0084 not applied yet: avatar_url does not exist.
    // The call screen must still show the name — retry without it.
    const { data: plain } = await supabase
      .from("profiles")
      .select("full_name, email")
      .eq("id", userId)
      .maybeSingle();
    return {
      name: (plain?.full_name as string | null) ?? (plain?.email as string | null) ?? null,
      avatarUrl: null,
    };
  }
  const row = data as {
    full_name: string | null;
    email: string | null;
    avatar_url: string | null;
  } | null;
  return {
    name: row?.full_name ?? row?.email ?? null,
    avatarUrl: row?.avatar_url ?? null,
  };
}

/** Display name for a user id (profiles RLS decides visibility). */
export async function fetchProfileName(userId: string): Promise<string | null> {
  return (await fetchProfileSummary(userId)).name;
}

/**
 * Tell the server to ring the callee's phone (push). Fire-and-forget
 * like notifyChatPush: the in-app realtime ring still works if this
 * fails, and the failure is logged, never thrown into the call flow.
 */
export function notifyIncomingCallPush(callId: string): void {
  void (async () => {
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session?.access_token) {
        console.warn("[chat-call-push] notify skipped: no session");
        return;
      }
      const res = await fetch("/api/chat-call-push", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ callId }),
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
          `[chat-call-push] notify result status=${res.status} sent=${body?.sent ?? "?"} failed=${body?.failed ?? "?"} skipped=${body?.skipped ?? "-"}`,
        );
      }
    } catch (e) {
      console.warn("[chat-call-push] notify failed:", e instanceof Error ? e.message : e);
    }
  })();
}

export interface IceServersResult {
  iceServers: IceServerConfig[];
  /** False = no TURN relay: cross-network/mobile-data calls likely fail. */
  turnConfigured: boolean;
}

/**
 * ICE servers from /api/ice-servers (STUN + TURN when configured),
 * with TURN diagnostics for the call screen. Any failure degrades to
 * STUN-only — calling must not break because the config route
 * hiccuped — but the missing relay is reported, never silent.
 */
export async function fetchIceServersWithStatus(callId: string): Promise<IceServersResult> {
  const fallback = (): IceServersResult => ({
    iceServers: shapeIceServers(null),
    turnConfigured: false,
  });
  try {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    if (!session?.access_token) return fallback();
    const res = await fetch(`/api/ice-servers?callId=${encodeURIComponent(callId)}`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    if (!res.ok) return fallback();
    const body = (await res.json().catch(() => null)) as {
      turn?: { configured?: unknown };
    } | null;
    const iceServers = shapeIceServers(body);
    const turnConfigured =
      typeof body?.turn?.configured === "boolean"
        ? body.turn.configured
        : hasTurnServer(iceServers);
    if (!turnConfigured) {
      console.warn(
        "[chat-call] TURN relay not configured (TURN_KEY_ID/TURN_KEY_API_TOKEN missing in Vercel) — mobile-data calls may not connect.",
      );
    }
    return { iceServers, turnConfigured };
  } catch {
    return fallback();
  }
}

export async function fetchIceServers(callId: string): Promise<IceServerConfig[]> {
  return (await fetchIceServersWithStatus(callId)).iceServers;
}
