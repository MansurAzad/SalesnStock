/**
 * 1-to-1 audio + video calls — pure logic shared by the call UI, the server
 * routes and unit tests. No Supabase, no browser APIs here; the data
 * layer is src/lib/call-api.ts and the WebRTC engine is
 * src/lib/call-engine.ts.
 *
 * The durable state machine lives in migration 0082 (chat_calls +
 * SECURITY DEFINER RPCs). This module mirrors it for the UI so screens
 * can be decided locally without guessing: which screen a call row
 * means for me, when a ring has timed out, what a call-log line says.
 */

export type ChatCallStatus =
  "ringing" | "accepted" | "declined" | "ended" | "missed" | "cancelled" | "busy";

/** Audio or video (migration 0098 chat_calls.kind; old rows = audio). */
export type ChatCallKind = "audio" | "video";

/** Anything unrecognised (pre-0098 row, junk) is an audio call. */
export function normalizeCallKind(raw: unknown): ChatCallKind {
  return raw === "video" ? "video" : "audio";
}

/** Plain Bangla name of a call kind, for screens and push. */
export function callKindLabelBn(kind: ChatCallKind): string {
  return kind === "video" ? "ভিডিও কল" : "অডিও কল";
}

/** Incoming-ring line: "ভিডিও কল আসছে…" / "অডিও কল আসছে…". */
export function incomingCallLabelBn(kind: ChatCallKind): string {
  return `${callKindLabelBn(kind)} আসছে…`;
}

export interface ChatCall {
  id: string;
  conversation_id: string;
  caller_id: string;
  callee_id: string;
  status: ChatCallStatus;
  kind: ChatCallKind;
  started_at: string;
  answered_at: string | null;
  ended_at: string | null;
  created_at: string;
}

/** How long the callee's phone rings before the call is missed. */
export const CALL_RING_TIMEOUT_MS = 45_000;

/**
 * An 'accepted' row older than this is treated as a stuck row (the
 * peer hung up / the app died without the end transition landing),
 * not a call to resume. Six hours is far past any real staff call,
 * so a mid-call reload always resumes; yesterday's stuck row never
 * reopens a call screen (or a microphone) on app open.
 */
export const ACCEPTED_CALL_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** True when an accepted call is too old to adopt/resume. */
export function isStaleAcceptedCall(
  call: Pick<ChatCall, "status" | "started_at" | "answered_at">,
  nowMs: number = Date.now(),
  maxAgeMs: number = ACCEPTED_CALL_MAX_AGE_MS,
): boolean {
  if (call.status !== "accepted") return false;
  const since = new Date(call.answered_at ?? call.started_at).getTime();
  if (Number.isNaN(since)) return true; // unparseable stamp: never resume blind
  return nowMs - since > maxAgeMs;
}

export const TERMINAL_CALL_STATUSES: readonly ChatCallStatus[] = [
  "declined",
  "ended",
  "missed",
  "cancelled",
  "busy",
];

export function isTerminalCallStatus(status: ChatCallStatus): boolean {
  return TERMINAL_CALL_STATUSES.includes(status);
}

/** The other party's user id, or null when I am not in this call. */
export function otherPartyId(
  call: Pick<ChatCall, "caller_id" | "callee_id">,
  myId: string,
): string | null {
  if (call.caller_id === myId) return call.callee_id;
  if (call.callee_id === myId) return call.caller_id;
  return null;
}

export type CallScreen =
  | "outgoing" // I called, waiting for an answer
  | "incoming" // they called, I can answer/decline
  | "in-call" // connected (or connecting media)
  | "finished"; // terminal: show the plain-language result briefly

/** Which screen a call row means for me. Null when it is not my call. */
export function callScreenFor(
  call: Pick<ChatCall, "caller_id" | "callee_id" | "status">,
  myId: string,
): CallScreen | null {
  if (otherPartyId(call, myId) === null) return null;
  if (isTerminalCallStatus(call.status)) return "finished";
  if (call.status === "accepted") return "in-call";
  return call.caller_id === myId ? "outgoing" : "incoming";
}

/**
 * Plain Bangla result line for a finished call, from MY point of view.
 * Staff read these on the call screen and in the chat call-log.
 */
export function callResultLabel(
  call: Pick<ChatCall, "caller_id" | "callee_id" | "status" | "answered_at" | "ended_at"> &
    Partial<Pick<ChatCall, "kind">>,
  myId: string,
): string {
  const iCalled = call.caller_id === myId;
  switch (call.status) {
    case "ended": {
      const seconds = callDurationSeconds(call);
      return seconds !== null ? `কল শেষ • ${formatCallDuration(seconds)}` : "কল শেষ";
    }
    case "missed":
      if (iCalled) return "কল ধরা হয়নি";
      return call.kind === "video" ? "মিসড ভিডিও কল" : "মিসড কল";
    case "declined":
      return iCalled ? "কল কেটে দেওয়া হয়েছে" : "কল বাতিল করেছেন";
    case "cancelled":
      return iCalled ? "কল বাতিল করেছেন" : "কল বাতিল করা হয়েছে";
    case "busy":
      return "ব্যস্ত আছেন — পরে আবার চেষ্টা করুন";
    default:
      return "";
  }
}

/** Talk seconds for an answered call, else null. */
export function callDurationSeconds(
  call: Pick<ChatCall, "answered_at" | "ended_at">,
  nowMs: number = Date.now(),
): number | null {
  if (!call.answered_at) return null;
  const start = new Date(call.answered_at).getTime();
  const end = call.ended_at ? new Date(call.ended_at).getTime() : nowMs;
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  return Math.max(0, Math.floor((end - start) / 1000));
}

/** "0:07", "12:34", "1:02:03" — call timer / duration label. */
export function formatCallDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/** True when a ringing call has rung past the timeout (→ missed). */
export function isRingExpired(
  call: Pick<ChatCall, "status" | "started_at">,
  nowMs: number = Date.now(),
  timeoutMs: number = CALL_RING_TIMEOUT_MS,
): boolean {
  if (call.status !== "ringing") return false;
  const started = new Date(call.started_at).getTime();
  return !Number.isNaN(started) && nowMs - started >= timeoutMs;
}

/** Milliseconds of ring left (0 when expired / not ringing). */
export function ringRemainingMs(
  call: Pick<ChatCall, "status" | "started_at">,
  nowMs: number = Date.now(),
  timeoutMs: number = CALL_RING_TIMEOUT_MS,
): number {
  if (call.status !== "ringing") return 0;
  const started = new Date(call.started_at).getTime();
  if (Number.isNaN(started)) return 0;
  return Math.max(0, timeoutMs - (nowMs - started));
}

/**
 * Should this incoming ringing call take over my screen? Only when it
 * is addressed to me, still ringing, not expired, and I am not already
 * in another live call (that case is 'busy' server-side; a second
 * ringing row for me should never hijack the current call screen).
 */
export function shouldShowIncoming(
  call: ChatCall,
  myId: string,
  activeCallId: string | null,
  nowMs: number = Date.now(),
): boolean {
  if (call.callee_id !== myId || call.status !== "ringing") return false;
  if (isRingExpired(call, nowMs)) return false;
  if (activeCallId && activeCallId !== call.id) return false;
  return true;
}

// ------------------------------------------------------------ signaling
/**
 * WebRTC signaling payloads over the private broadcast channel
 * call:<call-id> (migration 0082 authorizes only caller+callee).
 * Validation here is defence in depth: a payload is accepted only for
 * THIS call and only from the OTHER party, with sane SDP/ICE shapes
 * and size caps, so a stray or spoofed message can never drive the
 * peer connection.
 */
export type SignalKind = "offer" | "answer" | "ice" | "hangup" | "ready";

export interface SignalMessage {
  kind: SignalKind;
  callId: string;
  from: string;
  /** SDP text for offer/answer. */
  sdp?: string;
  /** ICE candidate fields (candidate string may be empty = end). */
  candidate?: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
}

const SIGNAL_KINDS: readonly SignalKind[] = ["offer", "answer", "ice", "hangup", "ready"];
const MAX_SDP_CHARS = 64_000;
const MAX_CANDIDATE_CHARS = 2_000;

export function parseSignalMessage(
  raw: unknown,
  expected: { callId: string; otherUserId: string },
): SignalMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const msg = raw as Record<string, unknown>;
  if (typeof msg["kind"] !== "string" || !SIGNAL_KINDS.includes(msg["kind"] as SignalKind)) {
    return null;
  }
  if (msg["callId"] !== expected.callId) return null;
  if (msg["from"] !== expected.otherUserId) return null;
  const kind = msg["kind"] as SignalKind;
  const out: SignalMessage = { kind, callId: expected.callId, from: expected.otherUserId };
  if (kind === "offer" || kind === "answer") {
    if (typeof msg["sdp"] !== "string" || msg["sdp"].length === 0) return null;
    if (msg["sdp"].length > MAX_SDP_CHARS) return null;
    out.sdp = msg["sdp"];
  }
  if (kind === "ice") {
    if (typeof msg["candidate"] !== "string") return null;
    if (msg["candidate"].length > MAX_CANDIDATE_CHARS) return null;
    out.candidate = msg["candidate"];
    out.sdpMid = typeof msg["sdpMid"] === "string" ? msg["sdpMid"].slice(0, 64) : null;
    out.sdpMLineIndex =
      typeof msg["sdpMLineIndex"] === "number" && Number.isFinite(msg["sdpMLineIndex"])
        ? Math.floor(msg["sdpMLineIndex"])
        : null;
  }
  return out;
}

/** Broadcast channel name for a call's signaling. */
export function callChannelName(callId: string): string {
  return `call:${callId}`;
}

// ------------------------------------------------------------------ ICE
export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/**
 * Free public STUN (Google + Cloudflare) — enough on most home/shop
 * Wi-Fi and mobile data. Several servers so one unreachable STUN
 * host does not sink candidate gathering. STUN alone cannot cross
 * symmetric NAT / strict carrier NAT: that needs a TURN relay from
 * server env (TURN_URLS/TURN_USERNAME/TURN_CREDENTIAL, see
 * iceServersFromEnv) — credentials are never hardcoded here.
 */
export const DEFAULT_ICE_SERVERS: IceServerConfig[] = [
  {
    urls: [
      "stun:stun.l.google.com:19302",
      "stun:stun1.l.google.com:19302",
      "stun:stun2.l.google.com:19302",
      "stun:stun3.l.google.com:19302",
      "stun:stun4.l.google.com:19302",
      "stun:stun.cloudflare.com:3478",
    ],
  },
];

/**
 * Shape /api/ice-servers output into RTCIceServer[]. Anything malformed
 * falls back to STUN-only — a bad TURN config must never break calling
 * outright. Only stun:/turn:/turns: URLs are accepted.
 */
export function shapeIceServers(raw: unknown): IceServerConfig[] {
  const list = (raw as { iceServers?: unknown } | null)?.iceServers;
  if (!Array.isArray(list)) return DEFAULT_ICE_SERVERS;
  const out: IceServerConfig[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const urlsRaw = Array.isArray(e["urls"]) ? e["urls"] : [e["urls"]];
    const urls = urlsRaw.filter(
      (u): u is string => typeof u === "string" && /^(stun|turn|turns):[^\s]+$/.test(u.trim()),
    );
    if (urls.length === 0) continue;
    const server: IceServerConfig = { urls: urls.length === 1 ? urls[0]! : urls };
    if (typeof e["username"] === "string" && e["username"]) server.username = e["username"];
    if (typeof e["credential"] === "string" && e["credential"]) {
      server.credential = e["credential"];
    }
    out.push(server);
  }
  return out.length > 0 ? out : DEFAULT_ICE_SERVERS;
}

/** True when the ICE list carries a usable TURN relay entry. */
export function hasTurnServer(servers: IceServerConfig[]): boolean {
  return servers.some((server) => {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    return (
      urls.some((u) => u.startsWith("turn:") || u.startsWith("turns:")) &&
      Boolean(server.username) &&
      Boolean(server.credential)
    );
  });
}

/**
 * Shown on the call screen when no TURN relay is configured: without
 * it, calls between different networks (mobile data) usually cannot
 * connect at all — say so plainly instead of a silent failure.
 */
export const TURN_MISSING_LABEL_BN =
  "TURN relay বসানো নেই — মোবাইল ডাটায় কল connect নাও হতে পারে। অ্যাডমিনকে জানান (Vercel-এ TURN_KEY_ID ও TURN_KEY_API_TOKEN বসাতে হবে)।";

/**
 * Server-side: build the ICE list from TURN env values. TURN_URLS is
 * comma/space separated; username/credential apply to turn:/turns:
 * entries. Returns STUN-only when TURN is not configured.
 */
export function iceServersFromEnv(env: {
  TURN_URLS?: string;
  TURN_USERNAME?: string;
  TURN_CREDENTIAL?: string;
}): IceServerConfig[] {
  const urls = (env.TURN_URLS ?? "")
    .split(/[\s,]+/)
    .map((u) => u.trim())
    .filter((u) => /^(turn|turns):[^\s]+$/.test(u));
  if (urls.length === 0) return DEFAULT_ICE_SERVERS;
  const turn: IceServerConfig = { urls };
  if (env.TURN_USERNAME?.trim()) turn.username = env.TURN_USERNAME.trim();
  if (env.TURN_CREDENTIAL?.trim()) turn.credential = env.TURN_CREDENTIAL.trim();
  return [...DEFAULT_ICE_SERVERS, turn];
}

/**
 * /api/ice-servers gate (M3): TURN credentials are only handed out
 * for a specific LIVE call the requester is a party to. A bare
 * authenticated request (no callId) gets nothing — otherwise any
 * signed-in account could harvest TURN credentials at will. The
 * route looks the call up through RLS (select-own), so a found row
 * already proves participation; this decides the rest. Pure.
 */
export type IceRequestDecision =
  { ok: true } | { ok: false; status: 400 | 404 | 409; message: string };

export function iceRequestDecision(input: {
  callId: string | null | undefined;
  call: Pick<ChatCall, "status"> | null;
}): IceRequestDecision {
  if (!input.callId?.trim()) {
    return { ok: false, status: 400, message: "callId required" };
  }
  if (!input.call) return { ok: false, status: 404, message: "Call not found" };
  if (isTerminalCallStatus(input.call.status)) {
    return { ok: false, status: 409, message: "Call is not live" };
  }
  return { ok: true };
}
