import { createFileRoute } from "@tanstack/react-router";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "@/integrations/supabase/config";
import { buildChatPushPayload, type ChatPushMessageKind } from "@/lib/push-content";
import { sendWebPush, type VapidConfig } from "@/lib/web-push.server";

/**
 * POST /api/chat-push { messageId }
 *
 * Called fire-and-forget by the sender's client right after a chat
 * message is inserted (src/lib/push.ts notifyChatPush). Sends a Web
 * Push notification to every OTHER participant who has not muted the
 * conversation and has a stored subscription (migration 0081).
 *
 * Trust model: the caller must present a valid Supabase JWT and must
 * be the message's sender; the message must be fresh (10 minutes) so
 * the endpoint cannot be replayed to spam old messages. Recipient
 * subscriptions are read with the service role (RLS lets users see
 * only their own rows) — the same pattern as the nightly jobs.
 * Without VAPID env vars the route is a quiet no-op, so chat works
 * exactly as before until push is configured.
 */

const FRESH_MS = 10 * 60 * 1000;

function vapidFromEnv(): VapidConfig | null {
  const publicKey = process.env["VITE_VAPID_PUBLIC_KEY"]?.trim();
  const privateKey = process.env["VAPID_PRIVATE_KEY"]?.trim();
  const subject = process.env["VAPID_SUBJECT"]?.trim() || "mailto:admin@firoza.com";
  if (!publicKey || !privateKey) return null;
  return { publicKey, privateKey, subject };
}

interface ParticipantRow {
  conversation_id: string;
  user_id: string;
  muted: boolean;
  last_read_at: string | null;
}

/**
 * Recipient's total unread across unmuted conversations — the same
 * definition totalUnread() uses on the client (messages after my
 * last_read_at, excluding my own and deleted ones), capped scan.
 */
async function unreadCountFor(admin: SupabaseClient, userId: string): Promise<number> {
  const { data: mine } = await admin
    .from("chat_participants")
    .select("conversation_id, muted, last_read_at")
    .eq("user_id", userId);
  const rows = ((mine ?? []) as ParticipantRow[]).filter((r) => !r.muted);
  if (rows.length === 0) return 0;
  const lastRead = new Map(rows.map((r) => [r.conversation_id, r.last_read_at]));
  const { data: recent } = await admin
    .from("chat_messages")
    .select("conversation_id, created_at")
    .in(
      "conversation_id",
      rows.map((r) => r.conversation_id),
    )
    .neq("sender_id", userId)
    .is("deleted_at", null)
    .order("created_at", { ascending: false })
    .limit(1000);
  let total = 0;
  for (const row of (recent ?? []) as { conversation_id: string; created_at: string }[]) {
    const readAt = lastRead.get(row.conversation_id);
    if (readAt && row.created_at <= readAt) continue;
    total++;
  }
  return total;
}

export const Route = createFileRoute("/api/chat-push")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const vapid = vapidFromEnv();
        if (!vapid) {
          return Response.json({ ok: true, skipped: "push not configured" });
        }
        const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
        if (!token) return new Response("Sign in required", { status: 401 });
        const sb = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${token}` } },
        });
        const { data: u } = await sb.auth.getUser(token);
        if (!u.user) return new Response("Sign in required", { status: 401 });

        const body = (await request.json().catch(() => ({}))) as { messageId?: string };
        const messageId = String(body.messageId ?? "");
        if (!messageId) return new Response("messageId required", { status: 400 });

        let admin: SupabaseClient;
        try {
          const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
          admin = supabaseAdmin as unknown as SupabaseClient;
        } catch {
          return Response.json({ ok: true, skipped: "server key not configured" });
        }

        const { data: message } = await admin
          .from("chat_messages")
          .select(
            "id, conversation_id, sender_id, kind, body, voice_seconds, file_name, created_at, deleted_at",
          )
          .eq("id", messageId)
          .maybeSingle();
        if (!message) return new Response("Message not found", { status: 404 });
        if (message.sender_id !== u.user.id) {
          return new Response("Only the sender can notify", { status: 403 });
        }
        if (message.deleted_at) return Response.json({ ok: true, skipped: "deleted" });
        if (Date.now() - new Date(message.created_at as string).getTime() > FRESH_MS) {
          return Response.json({ ok: true, skipped: "stale message" });
        }

        const [{ data: participants }, { data: conversation }, { data: senderProfile }] =
          await Promise.all([
            admin
              .from("chat_participants")
              .select("conversation_id, user_id, muted, last_read_at")
              .eq("conversation_id", message.conversation_id),
            admin
              .from("chat_conversations")
              .select("id, kind, title")
              .eq("id", message.conversation_id)
              .maybeSingle(),
            admin.from("profiles").select("full_name, email").eq("id", u.user.id).maybeSingle(),
          ]);

        const recipients = ((participants ?? []) as ParticipantRow[]).filter(
          (p) => p.user_id !== u.user.id && !p.muted,
        );
        if (recipients.length === 0) return Response.json({ ok: true, sent: 0 });

        const { data: subscriptions } = await admin
          .from("push_subscriptions")
          .select("user_id, endpoint, p256dh, auth")
          .in(
            "user_id",
            recipients.map((r) => r.user_id),
          );
        const subs = (subscriptions ?? []) as {
          user_id: string;
          endpoint: string;
          p256dh: string;
          auth: string;
        }[];
        if (subs.length === 0) return Response.json({ ok: true, sent: 0 });

        const senderName =
          (senderProfile?.full_name as string | null) ||
          (senderProfile?.email as string | null) ||
          "মেসেজ";

        // One unread count per recipient (badge), computed once each.
        const badgeByUser = new Map<string, number>();
        await Promise.all(
          [...new Set(subs.map((s) => s.user_id))].map(async (userId) => {
            badgeByUser.set(userId, await unreadCountFor(admin, userId).catch(() => 0));
          }),
        );

        let sent = 0;
        const deadEndpoints: string[] = [];
        await Promise.all(
          subs.map(async (sub) => {
            const payload = buildChatPushPayload({
              conversationId: message.conversation_id as string,
              conversationKind: conversation?.kind === "group" ? "group" : "direct",
              conversationTitle: (conversation?.title as string | null) ?? null,
              senderName,
              message: {
                kind: message.kind as ChatPushMessageKind,
                body: message.body as string | null,
                voice_seconds: message.voice_seconds as number | null,
                file_name: message.file_name as string | null,
              },
              badgeCount: badgeByUser.get(sub.user_id) ?? 0,
            });
            const result = await sendWebPush(sub, JSON.stringify(payload), vapid);
            if (result.ok) sent++;
            else if (result.gone) deadEndpoints.push(sub.endpoint);
          }),
        );

        if (deadEndpoints.length > 0) {
          await admin.from("push_subscriptions").delete().in("endpoint", deadEndpoints);
        }
        return Response.json({ ok: true, sent, pruned: deadEndpoints.length });
      },
    },
  },
});
