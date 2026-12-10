import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { fetchAllPages } from "@/lib/paginated-query";

/**
 * In-app chat messenger (WhatsApp-like) — data layer.
 *
 * The generated Database type does not include the chat tables yet
 * (migration 0061), so chat queries go through an untyped client handle.
 * Everything else (profiles, user_roles, branches, auth) uses the typed
 * client exactly as users.tsx / erp.ts do. No money, stock, sales or
 * transfer data is ever read or written here.
 *
 * AUDIT: conversation creation is NOT written to audit_logs from here.
 * There is no client-side audit-insert pattern in this repo — every
 * audit_logs insert happens inside a SECURITY DEFINER function
 * (admin_set_user, set_nightly_settings, …). Message bodies are never
 * logged anywhere.
 */

// The chat tables are not in the generated Database type, so the typed
// client's `.from()` would reject their names at compile time. The
// untyped handle accepts any table name; every row is mapped into a
// typed interface below before it leaves this module.
const db = supabase as unknown as SupabaseClient;

export const CHAT_VOICE_BUCKET = "chat-voice";
export const CHAT_MAX_TEXT_LENGTH = 4000;

export type ChatKind = "direct" | "group";
export type ChatMessageKind = "text" | "voice";
export type ChatParticipantRole = "member" | "admin";

export interface ChatConversation {
  id: string;
  kind: ChatKind;
  title: string | null;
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
  reply_to: string | null;
  created_at: string;
  edited_at: string | null;
  deleted_at: string | null;
}

/** One staff member as shown in the chat user directory. No money data. */
export interface ChatUser {
  id: string;
  name: string;
  email: string | null;
  branchName: string | null;
  roles: string[];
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

/** One-line preview for a conversation list row. Never returns a body of a deleted message. */
export function messagePreview(
  msg: Pick<ChatMessage, "kind" | "body" | "voice_seconds" | "deleted_at">,
): string {
  if (msg.deleted_at) return "This message was deleted";
  if (msg.kind === "voice") return `Voice message • ${formatVoiceSeconds(msg.voice_seconds)}`;
  const text = (msg.body ?? "").trim();
  if (!text) return "";
  return text.length > 80 ? `${text.slice(0, 80).trimEnd()}…` : text;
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
    }))
    .filter((u) => u.roles.length > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The direct chat with another user, creating it (with both participant
 * rows) if it does not exist yet. A unique-violation race — two devices
 * creating the same pair at once — re-selects and returns the existing
 * chat instead of failing.
 */
export async function ensureDirectConversation(otherUserId: string): Promise<ChatConversation> {
  const me = await requireMyId();
  if (!otherUserId) throw new Error("Choose a person to chat with");
  if (otherUserId === me) throw new Error("You cannot start a chat with yourself");
  const key = directKey(me, otherUserId);

  const selectExisting = async (): Promise<ChatConversation | null> => {
    const { data, error } = await db
      .from("chat_conversations")
      .select("*")
      .eq("direct_key", key)
      .maybeSingle();
    throwIfError(error, "Could not open the chat");
    return data ? toConversation(data as ConversationRow) : null;
  };

  const existing = await selectExisting();
  if (existing) return existing;

  const { data: created, error: insertError } = await db
    .from("chat_conversations")
    .insert({ kind: "direct", direct_key: key, created_by: me })
    .select("*")
    .single();
  if (insertError) {
    // 23505 = the partial unique index on direct_key fired — the other
    // side created this chat first. Return the existing chat.
    if ((insertError as { code?: string }).code === "23505") {
      const raced = await selectExisting();
      if (raced) return raced;
    }
    throw new Error(insertError.message || "Could not start the chat");
  }
  const conversation = toConversation(created as ConversationRow);
  const { error: participantError } = await db.from("chat_participants").upsert(
    [
      { conversation_id: conversation.id, user_id: me, role: "member" },
      { conversation_id: conversation.id, user_id: otherUserId, role: "member" },
    ],
    { onConflict: "conversation_id,user_id", ignoreDuplicates: true },
  );
  throwIfError(participantError, "Could not start the chat");
  return conversation;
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

  const { data, error } = await db
    .from("chat_conversations")
    .insert({ kind: "group", title: cleanTitle, created_by: me })
    .select("*")
    .single();
  throwIfError(error, "Could not create the group");
  const conversation = toConversation(data as ConversationRow);
  const { error: participantError } = await db
    .from("chat_participants")
    .insert([
      { conversation_id: conversation.id, user_id: me, role: "admin" },
      ...others.map((user_id) => ({ conversation_id: conversation.id, user_id, role: "member" })),
    ]);
  throwIfError(participantError, "Could not add members to the group");
  return conversation;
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
    .limit(1, { foreignTable: "chat_messages" });
  throwIfError(convError, "Could not load your chats");

  // Unread counts: one capped scan, counted per conversation below.
  const { data: recentRows, error: recentError } = await db
    .from("chat_messages")
    .select("conversation_id, sender_id, created_at, deleted_at")
    .in("conversation_id", ids)
    .neq("sender_id", me)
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
  opts: { before?: string; limit?: number } = {},
): Promise<ChatMessage[]> {
  if (!conversationId) throw new Error("Choose a chat first");
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  let query = db
    .from("chat_messages")
    .select("*")
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (opts.before) query = query.lt("created_at", opts.before);
  const { data, error } = await query;
  throwIfError(error, "Could not load messages");
  return ((data ?? []) as MessageRow[]).map(toMessage).reverse();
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
  return toMessage(data as MessageRow);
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
  return toMessage(data as MessageRow);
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

/**
 * Soft-delete my own message for everyone: blank the body, clear the
 * voice file reference, stamp deleted_at. The row stays so replies and
 * ordering do not break.
 */
export async function deleteMessageForEveryone(messageId: string): Promise<void> {
  const me = await requireMyId();
  if (!messageId) throw new Error("Choose a message first");
  const { data, error } = await db
    .from("chat_messages")
    .update({ deleted_at: new Date().toISOString(), body: "", voice_url: null })
    .eq("id", messageId)
    .eq("sender_id", me)
    .select("id")
    .maybeSingle();
  throwIfError(error, "Could not delete the message");
  if (!data) throw new Error("Message not found, or it is not yours to delete");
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
