import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { fetchAllPages } from "@/lib/paginated-query";
import { notifyChatPush } from "@/lib/push";

/**
 * In-app chat messenger (WhatsApp-like) — data layer.
 *
 * The generated Database type does not include the chat tables yet
 * (migration 0061), so chat queries go through an untyped client handle.
 * Everything else (profiles, user_roles, branches, auth) uses the typed
 * client exactly as users.tsx / erp.ts do. No money, stock, sales or
 * transfer data is ever read or written here.
 *
 * AUDIT: conversation creation goes through the SECURITY DEFINER RPC
 * create_chat_conversation (migration 0068), which inserts the
 * conversation, its participants and the audit_logs row in one
 * transaction. Message bodies are never logged anywhere.
 */

// The chat tables are not in the generated Database type, so the typed
// client's `.from()` would reject their names at compile time. The
// untyped handle accepts any table name; every row is mapped into a
// typed interface below before it leaves this module. The same
// one-place cast covers the create_chat_conversation RPC (migration
// 0068) — drop the cast after the types are regenerated post-apply.
const db = supabase as unknown as SupabaseClient;

export const CHAT_VOICE_BUCKET = "chat-voice";
export const CHAT_MEDIA_BUCKET = "chat-media";
export const CHAT_MAX_TEXT_LENGTH = 4000;
/** Largest file that may be sent as an image/file message (20 MB). */
export const CHAT_MAX_FILE_BYTES = 20 * 1024 * 1024;

/**
 * File types that must never be sent through chat: web pages and
 * scripts (stored-XSS when a signed URL is opened) and executables.
 * The chat-media bucket enforces the same idea server-side
 * (migration 0125); this check gives a clear message before upload.
 */
const BLOCKED_CHAT_EXTENSIONS = new Set([
  "html",
  "htm",
  "xhtml",
  "svg",
  "xml",
  "js",
  "mjs",
  "jsx",
  "ts",
  "tsx",
  "php",
  "asp",
  "aspx",
  "jsp",
  "py",
  "rb",
  "pl",
  "sh",
  "bash",
  "zsh",
  "exe",
  "dll",
  "com",
  "bat",
  "cmd",
  "ps1",
  "vbs",
  "jar",
  "apk",
  "msi",
  "scr",
  "hta",
  "swf",
]);
const BLOCKED_CHAT_MIME_TYPES = new Set([
  "text/html",
  "image/svg+xml",
  "application/xhtml+xml",
  "text/javascript",
  "application/javascript",
  "application/x-msdownload",
  "application/x-executable",
  "application/x-sh",
]);

export function assertChatFileAllowed(file: { name: string; type: string }): void {
  const ext = file.name.includes(".")
    ? file.name
        .split(".")
        .pop()!
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "")
    : "";
  const mime = (file.type || "").split(";")[0]!.trim().toLowerCase();
  if (BLOCKED_CHAT_EXTENSIONS.has(ext) || BLOCKED_CHAT_MIME_TYPES.has(mime)) {
    throw new Error(
      "This file type cannot be sent for safety — send a photo, PDF, document or zip instead",
    );
  }
}
/** A last-seen stamp this fresh counts as "online" (v2 feature 2). */
export const ONLINE_FRESH_MS = 2 * 60 * 1000;

export type ChatKind = "direct" | "group";
/** 'call' rows are call-log entries written by the call RPCs (0082). */
export type ChatMessageKind = "text" | "voice" | "image" | "file" | "call";
export type ChatParticipantRole = "member" | "admin";

/** Delivered tick state for one of my messages (v2 feature 1). */
export type MessageTick = "sent" | "delivered" | "read";

export interface ChatConversation {
  id: string;
  kind: ChatKind;
  title: string | null;
  /** Storage path of the group photo in the chat-media bucket (groups only, v2 feature 7). */
  avatar_url: string | null;
  direct_key: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  last_message_at: string | null;
  /** Participants, when the fetch included them. */
  participants?: ChatParticipant[];
  /** Newest message, when the fetch included it. */
  lastMessage?: ChatMessage | null;
  /** Messages after my last_read_at, excluding my own and deleted ones. */
  unreadCount?: number;
}

export interface ChatParticipant {
  conversation_id: string;
  user_id: string;
  role: ChatParticipantRole;
  joined_at: string;
  last_read_at: string | null;
  muted: boolean;
}

export interface ChatMessage {
  id: string;
  conversation_id: string;
  sender_id: string;
  kind: ChatMessageKind;
  body: string;
  voice_url: string | null;
  voice_seconds: number | null;
  /** Storage path in the chat-media bucket (image/file messages, v2 feature 6). */
  file_url: string | null;
  /** Original file name as sent (image/file messages). */
  file_name: string | null;
  /** File size in bytes (image/file messages). */
  file_size: number | null;
  reply_to: string | null;
  created_at: string;
  edited_at: string | null;
  deleted_at: string | null;
}

/** One delivery row: a participant's client received a message (v2 feature 1). */
export interface ChatDelivery {
  message_id: string;
  user_id: string;
  delivered_at: string;
}

/** One last-seen row (v2 feature 2). */
export interface ChatPresence {
  user_id: string;
  last_seen_at: string | null;
}

/** One staff member as shown in the chat user directory. No money data. */
export interface ChatUser {
  id: string;
  name: string;
  email: string | null;
  branchName: string | null;
  roles: string[];
  /** Profile-photo storage path in the avatars bucket (0084), or null. */
  avatarUrl: string | null;
}

// ------------------------------------------------------------------ pure
// Pure helpers — no Supabase, unit-tested in src/test/chat.test.ts.

/** Direct-chat key: the two user ids sorted lexicographically, joined with ':'. */
export function directKey(a: string, b: string): string {
  return [a, b].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)).join(":");
}

/** Voice length as "m:ss" (0 -> "0:00", 65 -> "1:05"). */
export function formatVoiceSeconds(seconds: number | null | undefined): string {
  const total = Math.max(0, Math.floor(seconds ?? 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

const DHAKA_TZ = "Asia/Dhaka";

/**
 * Chat timestamp in Dhaka time: time only for today ("14:32"), date +
 * time otherwise ("7 Dec 2026, 14:32"). `lang` picks the locale
 * ("en" -> en-GB, "bn" -> bn-BD).
 */
export function formatChatTime(iso: string, lang: "en" | "bn" = "en"): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const locale = lang === "bn" ? "bn-BD" : "en-GB";
  const dayKey = (d: Date) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: DHAKA_TZ,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
  const time = new Intl.DateTimeFormat(locale, {
    timeZone: DHAKA_TZ,
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
  if (dayKey(date) === dayKey(new Date())) return time;
  const day = new Intl.DateTimeFormat(locale, {
    timeZone: DHAKA_TZ,
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(date);
  return `${day}, ${time}`;
}

/** Newest first by last_message_at; chats with no messages go last. */
export function sortConversations<T extends { last_message_at: string | null; created_at: string }>(
  list: readonly T[],
): T[] {
  return [...list].sort((a, b) => {
    if (a.last_message_at && b.last_message_at) {
      return b.last_message_at.localeCompare(a.last_message_at);
    }
    if (a.last_message_at) return -1;
    if (b.last_message_at) return 1;
    return b.created_at.localeCompare(a.created_at);
  });
}

/**
 * Message order: (created_at, id). The id tiebreaker matters when
 * several messages share a timestamp (bulk inserts, call-log rows):
 * without it paging can skip or repeat a message at a page edge.
 */
export function compareMessages(
  a: Pick<ChatMessage, "created_at" | "id">,
  b: Pick<ChatMessage, "created_at" | "id">,
): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** One-line preview for a conversation list row. Never returns a body of a deleted message. */
export function messagePreview(
  msg: Pick<ChatMessage, "kind" | "body" | "voice_seconds" | "file_name" | "deleted_at">,
): string {
  if (msg.deleted_at) return "This message was deleted";
  if (msg.kind === "voice") return `Voice message • ${formatVoiceSeconds(msg.voice_seconds)}`;
  if (msg.kind === "image") return "Photo";
  if (msg.kind === "file") return msg.file_name ? msg.file_name : "File";
  if (msg.kind === "call") return msg.body;
  const text = (msg.body ?? "").trim();
  if (!text) return "";
  return text.length > 80 ? `${text.slice(0, 80).trimEnd()}…` : text;
}

/**
 * Translated list preview (chat list rows, notification dropdown).
 * Same content as messagePreview, but with the caller's `t` so the
 * voice/photo/file labels come out in the user's language.
 */
export function listPreview(msg: ChatMessage, t: (s: string) => string): string {
  if (msg.deleted_at) return t("This message was deleted");
  if (msg.kind === "voice")
    return `${t("Voice message")} • ${formatVoiceSeconds(msg.voice_seconds)}`;
  if (msg.kind === "image") return t("Photo");
  if (msg.kind === "file") return msg.file_name ?? t("File");
  if (msg.kind === "call") return msg.body;
  return messagePreview(msg);
}

/** File size as "12 KB" / "3.4 MB" (0 -> "0 KB", null -> ""). */
export function formatFileSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

/**
 * Delivered tick for one of MY messages (v2 feature 1). `deliveries`
 * maps message id -> the user ids with a delivery row for it.
 *   sent      — no other participant has a delivery row yet;
 *   delivered — at least one other participant received it;
 *   read      — EVERY other participant's last_read_at is past the
 *               message. Groups need ALL readers, not just one —
 *               a single early reader must not blue-tick a message
 *               the rest of the group has not opened.
 * Direct chats have exactly one other participant, so the any/all
 * distinction collapses there.
 */
export function messageTick(
  msg: Pick<ChatMessage, "id" | "created_at">,
  myId: string,
  participants: readonly Pick<ChatParticipant, "user_id" | "last_read_at">[],
  deliveries: ReadonlyMap<string, ReadonlySet<string>>,
): MessageTick {
  const others = participants.filter((p) => p.user_id !== myId);
  if (others.length === 0) return "sent";
  const deliveredTo = deliveries.get(msg.id);
  const delivered = others.some((p) => deliveredTo?.has(p.user_id) ?? false);
  const read = others.every((p) => p.last_read_at !== null && p.last_read_at >= msg.created_at);
  if (read) return "read";
  if (delivered) return "delivered";
  return "sent";
}

/**
 * Total unread across conversations, EXCLUDING muted ones. The bell
 * and the FAB badge must agree, so both use this one function —
 * a muted chat still shows its count in its own list row, but never
 * in a badge.
 */
export function totalUnread(conversations: readonly ChatConversation[], myId: string): number {
  let total = 0;
  for (const conv of conversations) {
    const mine = (conv.participants ?? []).find((p) => p.user_id === myId);
    if (mine?.muted) continue;
    total += conv.unreadCount ?? 0;
  }
  return total;
}

/** True when a last-seen stamp is fresh enough to count as "online". */
export function isLastSeenFresh(
  lastSeenAt: string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!lastSeenAt) return false;
  const seen = new Date(lastSeenAt).getTime();
  if (Number.isNaN(seen)) return false;
  return nowMs - seen <= ONLINE_FRESH_MS;
}

/**
 * Last-seen suffix for a direct-chat header, without the "Last seen"
 * prefix (the caller adds it via t, so both languages read right):
 * "today at 14:32" for today, "7 Dec 2026, 14:32" otherwise.
 * Returns null when there is no stamp at all.
 */
export function formatLastSeen(
  lastSeenAt: string | null | undefined,
  lang: "en" | "bn" = "en",
  now: Date = new Date(),
): string | null {
  if (!lastSeenAt) return null;
  const seen = new Date(lastSeenAt);
  if (Number.isNaN(seen.getTime())) return null;
  const time = formatChatTime(lastSeenAt, lang);
  const dayKey = (d: Date) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: DHAKA_TZ,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
  if (dayKey(seen) === dayKey(now)) return `today at ${time}`;
  return time ? formatChatTime(lastSeenAt, lang) : null;
}

export interface ChatDirectoryGroup {
  role: string;
  branches: { branchName: string; users: ChatUser[] }[];
}

const DIRECTORY_ROLE_ORDER = [
  "super_admin",
  "dealer_admin",
  "owner",
  "branch_manager",
  "accountant",
  "auditor",
  "sales",
];

/**
 * Group directory users by role, then by branch name. A user holding
 * several roles appears under each of them; users with no role land
 * under "unassigned". Roles follow the app's role order, branches and
 * users are alphabetical.
 */
export function groupDirectoryUsers(users: ChatUser[]): ChatDirectoryGroup[] {
  const byRole = new Map<string, Map<string, ChatUser[]>>();
  for (const user of users) {
    const roles = user.roles.length ? user.roles : ["unassigned"];
    for (const role of roles) {
      let branches = byRole.get(role);
      if (!branches) {
        branches = new Map();
        byRole.set(role, branches);
      }
      const key = user.branchName ?? "No branch";
      const list = branches.get(key) ?? [];
      list.push(user);
      branches.set(key, list);
    }
  }
  const roleRank = (role: string) => {
    const i = DIRECTORY_ROLE_ORDER.indexOf(role);
    return i === -1 ? DIRECTORY_ROLE_ORDER.length : i;
  };
  return [...byRole.entries()]
    .sort((a, b) => roleRank(a[0]) - roleRank(b[0]) || a[0].localeCompare(b[0]))
    .map(([role, branches]) => ({
      role,
      branches: [...branches.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([branchName, list]) => ({
          branchName,
          users: [...list].sort((x, y) => x.name.localeCompare(y.name)),
        })),
    }));
}

// --------------------------------------------------------------- helpers
async function requireMyId(): Promise<string> {
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user) throw new Error("You are not signed in — please sign in again");
  return data.user.id;
}

function throwIfError(error: { message?: string } | null, fallback: string): void {
  if (error) throw new Error(error.message || fallback);
}

/** Raw rows from the untyped client, mapped into typed interfaces below. */
interface ConversationRow {
  id: string;
  kind: string;
  title: string | null;
  avatar_url: string | null;
  direct_key: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  last_message_at: string | null;
  chat_participants?: ParticipantRow[];
  chat_messages?: MessageRow[];
}

interface ParticipantRow {
  conversation_id: string;
  user_id: string;
  role: string;
  joined_at: string;
  last_read_at: string | null;
  muted: boolean;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  sender_id: string;
  kind: string;
  body: string | null;
  voice_url: string | null;
  voice_seconds: number | null;
  file_url: string | null;
  file_name: string | null;
  file_size: number | null;
  reply_to: string | null;
  created_at: string;
  edited_at: string | null;
  deleted_at: string | null;
}

function toConversation(row: ConversationRow): ChatConversation {
  return {
    id: row.id,
    kind: row.kind as ChatKind,
    title: row.title ?? null,
    avatar_url: row.avatar_url ?? null,
    direct_key: row.direct_key ?? null,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_message_at: row.last_message_at ?? null,
  };
}

function toParticipant(row: ParticipantRow): ChatParticipant {
  return {
    conversation_id: row.conversation_id,
    user_id: row.user_id,
    role: row.role as ChatParticipantRole,
    joined_at: row.joined_at,
    last_read_at: row.last_read_at ?? null,
    muted: Boolean(row.muted),
  };
}

function toMessage(row: MessageRow): ChatMessage {
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    sender_id: row.sender_id,
    kind: row.kind as ChatMessageKind,
    body: row.body ?? "",
    voice_url: row.voice_url ?? null,
    voice_seconds:
      row.voice_seconds === null || row.voice_seconds === undefined
        ? null
        : Number(row.voice_seconds),
    file_url: row.file_url ?? null,
    file_name: row.file_name ?? null,
    file_size: row.file_size === null || row.file_size === undefined ? null : Number(row.file_size),
    reply_to: row.reply_to ?? null,
    created_at: row.created_at,
    edited_at: row.edited_at ?? null,
    deleted_at: row.deleted_at ?? null,
  };
}

function randomId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") return cryptoObj.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// (bucket, path) -> { signed url, expiry epoch ms }. Shared by the
// media/voice bubbles and group avatars: a signed URL lives an
// hour, the cache entry lives the same hour (plus a 60s safety
// margin on reads). Bounded (oldest evicted) and cleared whenever
// the signed-in account changes, so a shared phone never serves the
// previous account's signed URLs from memory.
export const SIGNED_URL_CACHE_MAX = 200;
const signedUrlCache = new Map<string, { url: string; expiresAt: number }>();

export function clearChatSignedUrlCache(): void {
  signedUrlCache.clear();
}

/** Current cache size — diagnostics/tests only. */
export function chatSignedUrlCacheSize(): number {
  return signedUrlCache.size;
}

let signedUrlCacheUserId: string | null | undefined;
try {
  supabase.auth.onAuthStateChange((_event, session) => {
    const userId = session?.user?.id ?? null;
    if (signedUrlCacheUserId !== undefined && signedUrlCacheUserId !== userId) {
      clearChatSignedUrlCache();
    }
    signedUrlCacheUserId = userId;
  });
} catch {
  // Auth listener unavailable (tests): sign-out cleanup clears too.
}

/**
 * Signed URL for a path in a private chat bucket (chat-media /
 * chat-voice). Cached per (bucket, path) for an hour.
 */
export async function getSignedChatUrl(bucket: string, path: string): Promise<string> {
  const key = `${bucket}:${path}`;
  const cached = signedUrlCache.get(key);
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    // Refresh recency so hot entries survive eviction.
    signedUrlCache.delete(key);
    signedUrlCache.set(key, cached);
    return cached.url;
  }
  const { data, error } = await supabase.storage.from(bucket).createSignedUrl(path, 3600);
  if (error || !data?.signedUrl) {
    throw new Error(error?.message || "Could not load the file");
  }
  signedUrlCache.set(key, { url: data.signedUrl, expiresAt: Date.now() + 3600_000 });
  while (signedUrlCache.size > SIGNED_URL_CACHE_MAX) {
    const oldest = signedUrlCache.keys().next().value;
    if (oldest === undefined) break;
    signedUrlCache.delete(oldest);
  }
  return data.signedUrl;
}

// ------------------------------------------------------------ data layer
/**
 * Staff directory for starting chats. Same tables/columns as
 * users.tsx: profiles (id, full_name, email, branch_id), user_roles
 * (user_id, role) and branches (id, name). Only users with at least one
 * role ("active") are listed. What RLS lets the caller see is what they
 * get — a branch user sees same-branch profiles (migration 0057).
 */
export async function fetchUserDirectory(): Promise<ChatUser[]> {
  const [profiles, roleRows, branches] = await Promise.all([
    fetchAllPages(supabase.from("profiles").select("*").order("created_at")),
    fetchAllPages(supabase.from("user_roles").select("*")),
    fetchAllPages(
      supabase
        .from("branches")
        .select("*")
        .order("is_dealer_house", { ascending: false })
        .order("name"),
    ),
  ]);
  const branchName = new Map(branches.map((b) => [b.id, b.name as string]));
  const rolesByUser = new Map<string, string[]>();
  for (const row of roleRows) {
    const list = rolesByUser.get(row.user_id as string) ?? [];
    list.push(row.role as string);
    rolesByUser.set(row.user_id as string, list);
  }
  return profiles
    .map((p) => ({
      id: p.id as string,
      name: (p.full_name as string | null) ?? (p.email as string | null) ?? "Unknown",
      email: p.email as string | null,
      branchName: branchName.get(p.branch_id as string) ?? null,
      roles: rolesByUser.get(p.id as string) ?? [],
      // avatar_url (0084) is not in the generated profiles type yet;
      // select("*") above already returns it once the migration lands.
      avatarUrl: (p as { avatar_url?: string | null }).avatar_url ?? null,
    }))
    .filter((u) => u.roles.length > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The direct chat with another user, creating it (with both participant
 * rows) if it does not exist yet. Creation goes through the
 * create_chat_conversation RPC (migration 0068): the conversation,
 * its participants and the audit_logs row land in one transaction,
 * and the two-devices-at-once race returns the existing chat instead
 * of failing (with no second audit row).
 */
export async function ensureDirectConversation(otherUserId: string): Promise<ChatConversation> {
  const me = await requireMyId();
  if (!otherUserId) throw new Error("Choose a person to chat with");
  if (otherUserId === me) throw new Error("You cannot start a chat with yourself");
  const { data, error } = await db.rpc("create_chat_conversation", {
    _kind: "direct",
    _title: null,
    _user_ids: [otherUserId],
  });
  throwIfError(error, "Could not start the chat");
  const row = (Array.isArray(data) ? data[0] : data) as ConversationRow | null | undefined;
  if (!row) throw new Error("Could not start the chat");
  return toConversation(row);
}

/** Create a group chat titled `title` with `memberIds` (plus me as admin). */
export async function createGroupConversation(
  title: string,
  memberIds: string[],
): Promise<ChatConversation> {
  const me = await requireMyId();
  const cleanTitle = title.trim();
  if (!cleanTitle) throw new Error("Give the group a name");
  const others = [...new Set(memberIds.filter((id) => id && id !== me))];
  if (others.length === 0) throw new Error("Add at least one other person to the group");
  const { data, error } = await db.rpc("create_chat_conversation", {
    _kind: "group",
    _title: cleanTitle,
    _user_ids: others,
  });
  throwIfError(error, "Could not create the group");
  const row = (Array.isArray(data) ? data[0] : data) as ConversationRow | null | undefined;
  if (!row) throw new Error("Could not create the group");
  return toConversation(row);
}

/**
 * My conversations with participants and the newest message, newest
 * first, each with an unread count (messages after my last_read_at,
 * excluding my own and deleted ones). The unread scan is capped at
 * 1000 recent messages across all chats — enough for a badge count.
 */
export async function fetchConversations(): Promise<ChatConversation[]> {
  const me = await requireMyId();
  const { data: myRows, error: participantError } = await db
    .from("chat_participants")
    .select("*")
    .eq("user_id", me);
  throwIfError(participantError, "Could not load your chats");
  const mine = (myRows ?? []) as ParticipantRow[];
  if (mine.length === 0) return [];
  const ids = mine.map((r) => String(r.conversation_id));
  const lastRead = new Map(
    mine.map((r) => [String(r.conversation_id), r.last_read_at as string | null]),
  );

  const { data: convRows, error: convError } = await db
    .from("chat_conversations")
    .select("*, chat_participants(*), chat_messages(*)")
    .in("id", ids)
    .order("last_message_at", { ascending: false, nullsFirst: false })
    .order("created_at", { foreignTable: "chat_messages", ascending: false })
    .order("id", { foreignTable: "chat_messages", ascending: false })
    .limit(1, { foreignTable: "chat_messages" });
  throwIfError(convError, "Could not load your chats");

  // Unread counts: one capped scan, counted per conversation below.
  const { data: recentRows, error: recentError } = await db
    .from("chat_messages")
    .select("conversation_id, sender_id, created_at, deleted_at")
    .in("conversation_id", ids)
    .neq("sender_id", me)
    // Call-log rows never count as unread (the ring already alerted).
    .neq("kind", "call")
    .is("deleted_at", null)
    .order("created_at", { ascending: false })
    .limit(1000);
  throwIfError(recentError, "Could not load your chats");
  const unread = new Map<string, number>();
  for (const row of (recentRows ?? []) as Pick<
    MessageRow,
    "conversation_id" | "created_at" | "deleted_at"
  >[]) {
    const convId = row.conversation_id;
    const readAt = lastRead.get(convId);
    if (readAt && row.created_at <= readAt) continue;
    unread.set(convId, (unread.get(convId) ?? 0) + 1);
  }

  return sortConversations(
    ((convRows ?? []) as ConversationRow[]).map((row) => {
      const participants = (row.chat_participants ?? []).map(toParticipant);
      const messages = (row.chat_messages ?? []).map(toMessage);
      return {
        ...toConversation(row),
        participants,
        lastMessage: messages[0] ?? null,
        unreadCount: unread.get(row.id) ?? 0,
      };
    }),
  );
}

/**
 * One page of messages, oldest first for display. `before` pages
 * backwards from a message timestamp; `limit` defaults to 50.
 */
export async function fetchMessages(
  conversationId: string,
  opts: { before?: string; beforeId?: string; limit?: number } = {},
): Promise<ChatMessage[]> {
  if (!conversationId) throw new Error("Choose a chat first");
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  let query = db
    .from("chat_messages")
    .select("*")
    .eq("conversation_id", conversationId)
    // (created_at, id) order + cursor: messages sharing a timestamp
    // page without skips/repeats at the boundary.
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit);
  if (opts.before) {
    // Only a UUID cursor id is interpolated into the or() filter.
    const beforeId =
      opts.beforeId &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(opts.beforeId)
        ? opts.beforeId
        : null;
    query = beforeId
      ? query.or(`created_at.lt.${opts.before},and(created_at.eq.${opts.before},id.lt.${beforeId})`)
      : query.lt("created_at", opts.before);
  }
  const { data, error } = await query;
  throwIfError(error, "Could not load messages");
  return ((data ?? []) as MessageRow[]).map(toMessage).sort(compareMessages);
}

/** Send a text message. Trims, rejects empty, rejects over 4000 chars. */
export async function sendTextMessage(
  conversationId: string,
  body: string,
  replyTo?: string | null,
): Promise<ChatMessage> {
  const me = await requireMyId();
  if (!conversationId) throw new Error("Choose a chat first");
  const text = body.trim();
  if (!text) throw new Error("Write a message first");
  if (text.length > CHAT_MAX_TEXT_LENGTH) {
    throw new Error(`Message is too long — keep it under ${CHAT_MAX_TEXT_LENGTH} characters`);
  }
  const { data, error } = await db
    .from("chat_messages")
    .insert({
      conversation_id: conversationId,
      sender_id: me,
      kind: "text",
      body: text,
      reply_to: replyTo ?? null,
    })
    .select("*")
    .single();
  throwIfError(error, "Could not send the message");
  const message = toMessage(data as MessageRow);
  notifyChatPush(message.id);
  return message;
}

/**
 * Record a voice message: upload the recording to the 'chat-voice'
 * bucket, then insert the voice message row. If the bucket does not
 * exist yet the upload fails and NO message row is inserted.
 */
export async function uploadVoice(
  conversationId: string,
  blob: Blob,
  seconds: number,
): Promise<ChatMessage> {
  const me = await requireMyId();
  if (!conversationId) throw new Error("Choose a chat first");
  if (!blob || blob.size === 0) throw new Error("Nothing was recorded");
  if (blob.size > CHAT_MAX_FILE_BYTES) {
    throw new Error(`Recording is too big — keep it under ${formatFileSize(CHAT_MAX_FILE_BYTES)}`);
  }
  const path = `${conversationId}/${randomId()}.webm`;
  const { error: uploadError } = await supabase.storage
    .from(CHAT_VOICE_BUCKET)
    .upload(path, blob, { contentType: blob.type || "audio/webm", upsert: false });
  if (uploadError) {
    const message = uploadError.message ?? "";
    if (/bucket|not found|404/i.test(message)) {
      throw new Error(
        "Voice storage is not set up yet — ask an admin to create the chat-voice bucket",
      );
    }
    throw new Error(message || "Could not upload the voice message");
  }
  const { data, error } = await db
    .from("chat_messages")
    .insert({
      conversation_id: conversationId,
      sender_id: me,
      kind: "voice",
      body: "",
      voice_url: path,
      voice_seconds: Math.max(0, Math.round(seconds)),
    })
    .select("*")
    .single();
  throwIfError(error, "Voice uploaded but the message could not be saved");
  const message = toMessage(data as MessageRow);
  notifyChatPush(message.id);
  return message;
}

/** Upload + insert a voice message (see uploadVoice). */
export async function sendVoiceMessage(
  conversationId: string,
  blob: Blob,
  seconds: number,
): Promise<ChatMessage> {
  return uploadVoice(conversationId, blob, seconds);
}

/** Mark a conversation read (my participant row's last_read_at = now). */
export async function markConversationRead(conversationId: string): Promise<void> {
  const me = await requireMyId();
  if (!conversationId) throw new Error("Choose a chat first");
  const { error } = await db
    .from("chat_participants")
    .update({ last_read_at: new Date().toISOString() })
    .eq("conversation_id", conversationId)
    .eq("user_id", me);
  throwIfError(error, "Could not mark the chat as read");
}

/** A stored chat file, as the RPCs and the Storage API see it. */
export interface ChatStoredObject {
  bucket: string;
  path: string;
}

/**
 * The stored object a message row points at, if any. voice_url and
 * file_url hold storage paths (`<conversationId>/<uuid>.<ext>`), never
 * signed URLs, so the path goes straight to Storage remove().
 */
export function chatObjectForMessage(
  msg: Pick<ChatMessage, "kind" | "voice_url" | "file_url">,
): ChatStoredObject | null {
  if (msg.kind === "voice" && msg.voice_url) {
    return { bucket: CHAT_VOICE_BUCKET, path: msg.voice_url };
  }
  if ((msg.kind === "image" || msg.kind === "file") && msg.file_url) {
    return { bucket: CHAT_MEDIA_BUCKET, path: msg.file_url };
  }
  return null;
}

/** One stored file that could not be removed from its bucket. */
export interface ChatObjectRemovalFailure extends ChatStoredObject {
  error: string;
}

/**
 * The rows were deleted/unlinked, but removing the stored file(s)
 * failed (H7). Callers must still apply the deletion locally — the
 * message is gone from the app — and surface this error so the
 * orphaned file is not silently forgotten. `cleared` carries the
 * clear-history count when thrown from clearChatHistory.
 */
export class ChatStorageCleanupError extends Error {
  readonly failures: ChatObjectRemovalFailure[];
  readonly cleared?: number;
  constructor(failures: ChatObjectRemovalFailure[], cleared?: number) {
    super(
      `Deleted, but ${failures.length} stored file(s) could not be removed: ${failures
        .map((f) => f.error)
        .join("; ")}`,
    );
    this.name = "ChatStorageCleanupError";
    this.failures = failures;
    if (cleared !== undefined) this.cleared = cleared;
  }
}

/**
 * Remove stored chat files through the Storage API, grouped by
 * bucket. Storage remove() RESOLVES with { error } instead of
 * throwing, so the error must be checked explicitly (H7) — it used
 * to be silently dropped. Returns the failures (empty = all gone)
 * and logs each one; the matching storage DELETE policies live in
 * migration 0070.
 */
export async function removeChatObjects(
  objects: ChatStoredObject[],
): Promise<ChatObjectRemovalFailure[]> {
  const byBucket = new Map<string, string[]>();
  for (const o of objects) {
    if (!o?.path) continue;
    const list = byBucket.get(o.bucket) ?? [];
    list.push(o.path);
    byBucket.set(o.bucket, list);
  }
  const failures: ChatObjectRemovalFailure[] = [];
  for (const [bucket, paths] of byBucket) {
    try {
      const { error } = await supabase.storage.from(bucket).remove(paths);
      if (error) {
        for (const path of paths) {
          failures.push({ bucket, path, error: error.message || "storage remove failed" });
        }
        console.warn(`[chat] storage remove failed bucket=${bucket}:`, error.message);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : "storage remove failed";
      for (const path of paths) failures.push({ bucket, path, error: message });
      console.warn(`[chat] storage remove failed bucket=${bucket}:`, message);
    }
  }
  return failures;
}

/**
 * Soft-delete my own message for everyone: blank the body, clear the
 * voice and file references, stamp deleted_at, and remove the stored
 * voice/media file so the message is really gone for both sides. The
 * row stays so replies and ordering do not break.
 */
export async function deleteMessageForEveryone(messageId: string): Promise<void> {
  const me = await requireMyId();
  if (!messageId) throw new Error("Choose a message first");
  // Fetch first: the update below clears the file references, and the
  // stored path is needed to remove the object from its bucket.
  const { data: row, error: fetchError } = await db
    .from("chat_messages")
    .select("id, kind, voice_url, file_url")
    .eq("id", messageId)
    .eq("sender_id", me)
    .maybeSingle();
  throwIfError(fetchError, "Could not delete the message");
  if (!row) throw new Error("Message not found, or it is not yours to delete");
  const { error } = await db
    .from("chat_messages")
    .update({
      deleted_at: new Date().toISOString(),
      body: "",
      voice_url: null,
      file_url: null,
      file_name: null,
      file_size: null,
    })
    .eq("id", messageId)
    .eq("sender_id", me);
  throwIfError(error, "Could not delete the message");
  const object = chatObjectForMessage(row as Pick<ChatMessage, "kind" | "voice_url" | "file_url">);
  if (object) {
    const failures = await removeChatObjects([object]);
    // The row is already unlinked: report the orphaned file (H7)
    // instead of pretending the stored file is gone.
    if (failures.length > 0) throw new ChatStorageCleanupError(failures);
  }
}

/**
 * Clear every message in a conversation at once, for everyone.
 * Super Admin only — the server RPC enforces the gate (migration
 * 0070). Returns how many messages were cleared. The RPC also returns
 * the stored voice/media paths, which are removed from their buckets
 * here (see removeChatObjects for why the removal is best-effort).
 */
export async function clearChatHistory(conversationId: string): Promise<number> {
  if (!conversationId) throw new Error("Choose a chat first");
  const { data, error } = await db.rpc("clear_chat_history", {
    _conversation: conversationId,
  });
  throwIfError(error, "Could not clear the chat history");
  const result = (data ?? {}) as {
    cleared?: number;
    objects?: ChatStoredObject[];
  };
  const failures = await removeChatObjects(result.objects ?? []);
  if (failures.length > 0) {
    throw new ChatStorageCleanupError(failures, result.cleared ?? 0);
  }
  return result.cleared ?? 0;
}

/** Rename a group chat (group admins only — enforced by RLS). */
export async function renameGroup(conversationId: string, title: string): Promise<void> {
  await requireMyId();
  if (!conversationId) throw new Error("Choose a chat first");
  const cleanTitle = title.trim();
  if (!cleanTitle) throw new Error("Give the group a name");
  const { error } = await db
    .from("chat_conversations")
    .update({ title: cleanTitle })
    .eq("id", conversationId);
  throwIfError(error, "Could not rename the group");
}

/** Add members to a group chat (creator or group admin — enforced by RLS). */
export async function addGroupMembers(conversationId: string, userIds: string[]): Promise<void> {
  await requireMyId();
  if (!conversationId) throw new Error("Choose a chat first");
  const unique = [...new Set(userIds.filter(Boolean))];
  if (unique.length === 0) throw new Error("Choose at least one person to add");
  const { error } = await db.from("chat_participants").upsert(
    unique.map((user_id) => ({ conversation_id: conversationId, user_id, role: "member" })),
    { onConflict: "conversation_id,user_id", ignoreDuplicates: true },
  );
  throwIfError(error, "Could not add members to the group");
}

/** Remove someone from a group chat (group admin — enforced by RLS). */
export async function removeGroupMember(conversationId: string, userId: string): Promise<void> {
  const me = await requireMyId();
  if (!conversationId) throw new Error("Choose a chat first");
  if (userId === me) throw new Error("Use Leave group to remove yourself");
  const { error } = await db
    .from("chat_participants")
    .delete()
    .eq("conversation_id", conversationId)
    .eq("user_id", userId);
  throwIfError(error, "Could not remove that person from the group");
}

/** Leave a group chat (deletes my own participant row). */
export async function leaveGroup(conversationId: string): Promise<void> {
  const me = await requireMyId();
  if (!conversationId) throw new Error("Choose a chat first");
  const { error } = await db
    .from("chat_participants")
    .delete()
    .eq("conversation_id", conversationId)
    .eq("user_id", me);
  throwIfError(error, "Could not leave the group");
}

// ------------------------------------------------------- v2: deliveries
/**
 * Delivery rows for the given messages, as message id -> the user ids
 * who received them. RLS limits the rows to conversations I
 * participate in, so passing ids from my open chat is all it takes.
 */
export async function fetchDeliveries(messageIds: string[]): Promise<Map<string, Set<string>>> {
  const ids = [...new Set(messageIds.filter(Boolean))];
  const out = new Map<string, Set<string>>();
  if (ids.length === 0) return out;
  const { data, error } = await db
    .from("chat_message_deliveries")
    .select("message_id, user_id")
    .in("message_id", ids);
  throwIfError(error, "Could not load delivery status");
  for (const row of (data ?? []) as Pick<ChatDelivery, "message_id" | "user_id">[]) {
    const set = out.get(row.message_id) ?? new Set<string>();
    set.add(row.user_id);
    out.set(row.message_id, set);
  }
  return out;
}

/**
 * Mark messages delivered by me. Best-effort by design: a delivery
 * row is a tick hint, never load-bearing, so callers fire-and-forget
 * this and swallow failures. Idempotent (upsert on the PK).
 */
export async function markMessagesDelivered(messageIds: string[]): Promise<void> {
  const me = await requireMyId();
  const ids = [...new Set(messageIds.filter(Boolean))];
  if (ids.length === 0) return;
  const { error } = await db.from("chat_message_deliveries").upsert(
    ids.map((message_id) => ({ message_id, user_id: me })),
    {
      onConflict: "message_id,user_id",
      ignoreDuplicates: true,
    },
  );
  throwIfError(error, "Could not mark messages delivered");
}

// -------------------------------------------------------- v2: presence
/** Last-seen rows for the given users (RLS: only people I share a chat with). */
export async function fetchPresence(userIds: string[]): Promise<Map<string, ChatPresence>> {
  const ids = [...new Set(userIds.filter(Boolean))];
  const out = new Map<string, ChatPresence>();
  if (ids.length === 0) return out;
  const { data, error } = await db
    .from("chat_presence")
    .select("user_id, last_seen_at")
    .in("user_id", ids);
  throwIfError(error, "Could not load presence");
  for (const row of (data ?? []) as ChatPresence[]) {
    out.set(row.user_id, { user_id: row.user_id, last_seen_at: row.last_seen_at ?? null });
  }
  return out;
}

/**
 * Heartbeat: stamp my own last_seen_at = now. Called when the app /
 * Messenger opens and every minute while the Messenger is open.
 * A failure is swallowed by callers — presence must never break chat.
 */
export async function touchPresence(): Promise<void> {
  const me = await requireMyId();
  const { error } = await db
    .from("chat_presence")
    .upsert({ user_id: me, last_seen_at: new Date().toISOString() }, { onConflict: "user_id" });
  throwIfError(error, "Could not update presence");
}

// ------------------------------------------------------------ v2: mute
/**
 * Mute or unmute a conversation for me only. Muted chats keep
 * delivering messages; only the badge counts ignore them (see
 * totalUnread). The update policy allows only my own row.
 */
export async function setConversationMuted(conversationId: string, muted: boolean): Promise<void> {
  const me = await requireMyId();
  if (!conversationId) throw new Error("Choose a chat first");
  const { error } = await db
    .from("chat_participants")
    .update({ muted })
    .eq("conversation_id", conversationId)
    .eq("user_id", me);
  throwIfError(error, "Could not change the mute setting");
}

// ------------------------------------------------------------ v2: edit
/**
 * Edit my own TEXT message: new body + edited_at stamp, which the UI
 * shows as an "edited" marker. The messages-update policy (sender
 * only) already permits exactly this — no widening. Voice, image
 * and file messages cannot be edited in v1 (delete them instead).
 */
export async function editMessage(messageId: string, body: string): Promise<ChatMessage> {
  const me = await requireMyId();
  if (!messageId) throw new Error("Choose a message first");
  const text = body.trim();
  if (!text) throw new Error("Write a message first");
  if (text.length > CHAT_MAX_TEXT_LENGTH) {
    throw new Error(`Message is too long — keep it under ${CHAT_MAX_TEXT_LENGTH} characters`);
  }
  const { data, error } = await db
    .from("chat_messages")
    .update({ body: text, edited_at: new Date().toISOString() })
    .eq("id", messageId)
    .eq("sender_id", me)
    .select("*")
    .maybeSingle();
  throwIfError(error, "Could not edit the message");
  if (!data) throw new Error("Message not found, or it is not yours to edit");
  return toMessage(data as MessageRow);
}

// ----------------------------------------------------------- v2: media
/**
 * Send an image or file message: upload to the private 'chat-media'
 * bucket at `<conversationId>/<uuid>.<ext>`, then insert the message
 * row (kind image when the file is an image, else file). If the bucket
 * does not exist yet the upload fails and NO message row is inserted
 * — same contract as voice (see uploadVoice).
 */
export async function uploadMedia(conversationId: string, file: File): Promise<ChatMessage> {
  const me = await requireMyId();
  if (!conversationId) throw new Error("Choose a chat first");
  if (!file || file.size === 0) throw new Error("Choose a file first");
  if (file.size > CHAT_MAX_FILE_BYTES) {
    throw new Error(`File is too big — keep it under ${formatFileSize(CHAT_MAX_FILE_BYTES)}`);
  }
  assertChatFileAllowed(file);
  const isImage = file.type.startsWith("image/");
  const ext = file.name.includes(".")
    ? file.name
        .split(".")
        .pop()!
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "")
    : "";
  const path = `${conversationId}/${randomId()}${ext ? `.${ext}` : ""}`;
  const { error: uploadError } = await supabase.storage.from(CHAT_MEDIA_BUCKET).upload(path, file, {
    ...(file.type ? { contentType: file.type } : {}),
    upsert: false,
  });
  if (uploadError) {
    const message = uploadError.message ?? "";
    if (/bucket|not found|404/i.test(message)) {
      throw new Error(
        "Media storage is not set up yet — ask an admin to create the chat-media bucket",
      );
    }
    throw new Error(message || "Could not upload the file");
  }
  const { data, error } = await db
    .from("chat_messages")
    .insert({
      conversation_id: conversationId,
      sender_id: me,
      kind: isImage ? "image" : "file",
      body: "",
      file_url: path,
      file_name: file.name,
      file_size: file.size,
    })
    .select("*")
    .single();
  throwIfError(error, "File uploaded but the message could not be saved");
  const message = toMessage(data as MessageRow);
  notifyChatPush(message.id);
  return message;
}

/**
 * Upload a group photo (group admins only — enforced by the
 * conversations-update RLS policy) and store its path as the
 * conversation's avatar_url. The replaced photo is removed from
 * the bucket (failure is logged, not hidden — the new photo is
 * already saved either way).
 */
export async function uploadGroupAvatar(conversationId: string, file: File): Promise<string> {
  await requireMyId();
  if (!conversationId) throw new Error("Choose a chat first");
  if (!file || !file.type.startsWith("image/")) throw new Error("Choose a photo");
  if (file.size > CHAT_MAX_FILE_BYTES) {
    throw new Error(`Photo is too big — keep it under ${formatFileSize(CHAT_MAX_FILE_BYTES)}`);
  }
  const ext = file.name.includes(".")
    ? file.name
        .split(".")
        .pop()!
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "")
    : "";
  const path = `${conversationId}/avatar/${randomId()}${ext ? `.${ext}` : ""}`;
  const { error: uploadError } = await supabase.storage.from(CHAT_MEDIA_BUCKET).upload(path, file, {
    ...(file.type ? { contentType: file.type } : {}),
    upsert: false,
  });
  if (uploadError) {
    const message = uploadError.message ?? "";
    if (/bucket|not found|404/i.test(message)) {
      throw new Error(
        "Media storage is not set up yet — ask an admin to create the chat-media bucket",
      );
    }
    throw new Error(message || "Could not upload the photo");
  }
  const { data: previous } = await db
    .from("chat_conversations")
    .select("avatar_url")
    .eq("id", conversationId)
    .maybeSingle();
  const { error } = await db
    .from("chat_conversations")
    .update({ avatar_url: path })
    .eq("id", conversationId);
  if (error) {
    // Uploaded but not linked: remove the orphan (checked/logged).
    await removeChatObjects([{ bucket: CHAT_MEDIA_BUCKET, path }]);
    throwIfError(error, "Could not save the group photo");
  }
  const oldPath = (previous?.avatar_url as string | null) ?? null;
  if (oldPath && oldPath !== path) {
    // removeChatObjects logs + returns failures; the new photo is
    // saved, so an orphaned old file must not fail the upload.
    await removeChatObjects([{ bucket: CHAT_MEDIA_BUCKET, path: oldPath }]);
  }
  return path;
}

/**
 * Remove a group photo (group admins only — RLS): unlink
 * avatar_url, then delete the stored file. A storage failure
 * throws ChatStorageCleanupError AFTER unlinking, so the UI drops
 * the photo and still surfaces the orphaned file (H7).
 */
export async function clearGroupAvatar(conversationId: string): Promise<void> {
  await requireMyId();
  if (!conversationId) throw new Error("Choose a chat first");
  const { data: previous, error: fetchError } = await db
    .from("chat_conversations")
    .select("avatar_url")
    .eq("id", conversationId)
    .maybeSingle();
  throwIfError(fetchError, "Could not remove the group photo");
  const { error } = await db
    .from("chat_conversations")
    .update({ avatar_url: null })
    .eq("id", conversationId);
  throwIfError(error, "Could not remove the group photo");
  const oldPath = (previous?.avatar_url as string | null) ?? null;
  if (oldPath) {
    signedUrlCache.delete(`${CHAT_MEDIA_BUCKET}:${oldPath}`);
    const failures = await removeChatObjects([{ bucket: CHAT_MEDIA_BUCKET, path: oldPath }]);
    if (failures.length > 0) throw new ChatStorageCleanupError(failures);
  }
}
