/**
 * Chat push notification content — pure builder shared by the server
 * route (src/routes/api/chat-push.ts) and unit tests. No Supabase, no
 * browser APIs.
 *
 * Privacy: the payload carries the sender's name and a short preview
 * only (WhatsApp-like). Voice/photo/file messages never leak a storage
 * path or file contents — just a plain label. File names are shown
 * (the recipient would see them in chat anyway), truncated.
 */

export type ChatPushMessageKind = "text" | "voice" | "image" | "file";

export interface ChatPushPayload {
  title: string;
  body: string;
  /** Collapse key: one notification per conversation on the phone. */
  tag: string;
  /** App-relative URL the notification click opens. */
  url: string;
  conversationId: string;
  /** Recipient's total unread (muted excluded) for the app-icon badge. */
  badgeCount: number;
}

const PREVIEW_MAX = 120;

function truncate(text: string, max = PREVIEW_MAX): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/**
 * One-line preview for a push body. Labels are Bangla-first because
 * staff phones are the audience; the sender name + message text carry
 * the meaning either way.
 */
export function chatPushPreview(message: {
  kind: ChatPushMessageKind;
  body?: string | null;
  voice_seconds?: number | null;
  file_name?: string | null;
}): string {
  switch (message.kind) {
    case "voice": {
      const seconds = Math.max(0, Math.floor(message.voice_seconds ?? 0));
      const mmss = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
      return `🎤 ভয়েস মেসেজ (${mmss})`;
    }
    case "image":
      return "📷 ছবি পাঠিয়েছেন";
    case "file":
      return message.file_name ? `📎 ${truncate(message.file_name, 60)}` : "📎 ফাইল পাঠিয়েছেন";
    default:
      return truncate(message.body ?? "") || "নতুন মেসেজ";
  }
}

export function buildChatPushPayload(input: {
  conversationId: string;
  conversationKind: "direct" | "group";
  conversationTitle: string | null;
  senderName: string;
  message: {
    kind: ChatPushMessageKind;
    body?: string | null;
    voice_seconds?: number | null;
    file_name?: string | null;
  };
  badgeCount: number;
}): ChatPushPayload {
  const sender = truncate(input.senderName || "মেসেজ", 60);
  const preview = chatPushPreview(input.message);
  const isGroup = input.conversationKind === "group";
  return {
    title: isGroup ? truncate(input.conversationTitle || "গ্রুপ চ্যাট", 60) : sender,
    body: isGroup ? `${sender}: ${preview}` : preview,
    tag: `chat-${input.conversationId}`,
    url: `/?chat=${encodeURIComponent(input.conversationId)}`,
    conversationId: input.conversationId,
    badgeCount: Math.max(0, Math.floor(input.badgeCount) || 0),
  };
}

/** Incoming audio/video-call push payload (Phase 2 + 0098). */
export interface CallPushPayload {
  /** Discriminator the service worker branches on. */
  type: "call";
  title: string;
  body: string;
  /** One notification per call; replaces any earlier ring for it. */
  tag: string;
  /** App-relative URL the notification click opens. */
  url: string;
  callId: string;
  conversationId: string;
}

export function buildCallPushPayload(input: {
  callId: string;
  conversationId: string;
  callerName: string;
  /** Migration 0098; omitted/unknown = audio (old callers unchanged). */
  kind?: string | null;
}): CallPushPayload {
  const video = input.kind === "video";
  return {
    type: "call",
    title: truncate(input.callerName || (video ? "ভিডিও কল" : "অডিও কল"), 60),
    body: video ? "ভিডিও কল আসছে…" : "অডিও কল আসছে…",
    tag: `call-${input.callId}`,
    url: `/?call=${encodeURIComponent(input.callId)}`,
    callId: input.callId,
    conversationId: input.conversationId,
  };
}
