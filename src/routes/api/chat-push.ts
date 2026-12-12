import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "@/integrations/supabase/config";
import { buildChatPushPayload, type ChatPushMessageKind } from "@/lib/push-content";
import {
  adminClient,
  checkPushRate,
  claimPushSend,
  sendToSubscriptions,
  unreadCountFor,
  vapidFromEnv,
} from "@/lib/push-server.server";

/**
 * POST /api/chat-push { messageId }
 *
 * Called fire-and-forget by the sender's client right after a chat
 * message is inserted (src/lib/push.ts notifyChatPush). Sends a Web
 * Push notification to every OTHER participant who has not muted the
 * conversation and has a stored subscription (migration 0081).
 *
 * Trust model: valid Supabase JWT, caller must be the message sender,
 * message must be fresh (10 minutes). Recipient subscriptions are
 * read with the service role (RLS: own rows only).
 *
 * Every skip/failure is logged with its reason and returned in the
 * JSON body ({ skipped } / { sent, failed, attempts }) — the first
 * phone test failed silently at one of these steps, so none of them
 * may be quiet any more. The self-test route /api/chat-push-test
 * surfaces the same reasons in the UI.
 */

const FRESH_MS = 10 * 60 * 1000;
/** Same message notified twice inside this window sends once (M4). */
const DEDUPE_WINDOW_MS = 60 * 1000;
/** Push-service hold time (M4): an hour-old chat buzz is noise. */
const MESSAGE_PUSH_TTL_SECONDS = 60 * 60;

interface ParticipantRow {
  conversation_id: string;
  user_id: string;
  muted: boolean;
  last_read_at: string | null;
}

export const Route = createFileRoute("/api/chat-push")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { vapid, missing } = vapidFromEnv();
        if (!vapid) {
          console.error("[chat-push] skipped: push not configured, missing:", missing.join(", "));
          return Response.json({ ok: false, skipped: "push not configured", missing });
        }
        const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
        if (!token) return new Response("Sign in required", { status: 401 });
        const sb = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${token}` } },
        });
        const { data: u, error: authError } = await sb.auth.getUser(token);
        if (!u.user) {
          console.error("[chat-push] auth failed:", authError?.message ?? "no user");
          return new Response("Sign in required", { status: 401 });
        }

        const body = (await request.json().catch(() => ({}))) as { messageId?: string };
        const messageId = String(body.messageId ?? "");
        if (!messageId) return new Response("messageId required", { status: 400 });

        const { admin, problem } = await adminClient();
        if (!admin) {
          console.error("[chat-push] skipped:", problem);
          return Response.json({ ok: false, skipped: "server key not configured", problem });
        }

        const { data: message, error: messageError } = await admin
          .from("chat_messages")
          .select(
            "id, conversation_id, sender_id, kind, body, voice_seconds, file_name, created_at, deleted_at",
          )
          .eq("id", messageId)
          .maybeSingle();
        if (messageError) {
          console.error("[chat-push] message lookup failed:", messageError.message);
          return Response.json({ ok: false, error: messageError.message }, { status: 500 });
        }
        if (!message) return new Response("Message not found", { status: 404 });
        if (message.sender_id !== u.user.id) {
          return new Response("Only the sender can notify", { status: 403 });
        }
        if (message.deleted_at) return Response.json({ ok: true, skipped: "deleted" });
        // Call-log rows (kind 'call', migration 0082) never push: the
        // ring already notified, and a "missed call" buzz after the
        // fact would only confuse. The client never asks either.
        if (message.kind === "call") {
          return Response.json({ ok: true, sent: 0, skipped: "call log" });
        }
        if (Date.now() - new Date(message.created_at as string).getTime() > FRESH_MS) {
          return Response.json({ ok: true, skipped: "stale message" });
        }
        // Rate (M4): a sender flooding notifies must not buzz
        // phones repeatedly. (Dedupe is claimed just before send,
        // after recipient checks, so a no-recipient attempt does
        // not consume the claim.)
        if (!checkPushRate(`msg-sender:${u.user.id}`, 60, 60 * 1000)) {
          return Response.json({ ok: true, sent: 0, skipped: "rate limited" });
        }

        const [
          { data: participants, error: participantsError },
          { data: conversation },
          { data: senderProfile },
        ] = await Promise.all([
          admin
            .from("chat_participants")
            .select("conversation_id, user_id, muted, last_read_at")
            .eq("conversation_id", message.conversation_id),
          admin
            .from("chat_conversations")
            .select("id, kind, title")
            .eq("id", message.conversation_id)
            .maybeSingle(),
          admin.from("profiles").select("full_name").eq("id", u.user.id).maybeSingle(),
        ]);
        if (participantsError) {
          console.error("[chat-push] participants lookup failed:", participantsError.message);
          return Response.json({ ok: false, error: participantsError.message }, { status: 500 });
        }

        const recipients = ((participants ?? []) as ParticipantRow[]).filter(
          (p) =>
            p.user_id !== u.user.id &&
            !p.muted &&
            // Already read it in the app (M4): no buzz for a message
            // the recipient has seen.
            !(p.last_read_at && p.last_read_at >= (message.created_at as string)),
        );
        if (recipients.length === 0) {
          return Response.json({ ok: true, sent: 0, skipped: "no recipients" });
        }

        const { data: subscriptions, error: subsError } = await admin
          .from("push_subscriptions")
          .select("user_id, endpoint, p256dh, auth")
          .in(
            "user_id",
            recipients.map((r) => r.user_id),
          );
        if (subsError) {
          console.error("[chat-push] subscriptions lookup failed:", subsError.message);
          return Response.json({ ok: false, error: subsError.message }, { status: 500 });
        }
        const subs = subscriptions ?? [];
        if (subs.length === 0) {
          console.error(
            `[chat-push] no stored subscriptions for ${recipients.length} recipient(s) — recipients have not enabled notifications (or the save failed)`,
          );
          return Response.json({ ok: true, sent: 0, skipped: "no subscriptions" });
        }

        // No email fallback in the push title: an email address on a
        // lock screen is a privacy leak, a generic label is not.
        const senderName = (senderProfile?.full_name as string | null) || "মেসেজ";

        const badgeByUser = new Map<string, number>();
        await Promise.all(
          [...new Set(subs.map((s) => s.user_id as string))].map(async (userId) => {
            badgeByUser.set(
              userId,
              await unreadCountFor(admin, userId).catch((e: unknown) => {
                console.error(
                  "[chat-push] unread count failed:",
                  e instanceof Error ? e.message : e,
                );
                return 0;
              }),
            );
          }),
        );

        if (!claimPushSend(`msg:${messageId}`, DEDUPE_WINDOW_MS)) {
          return Response.json({ ok: true, sent: 0, skipped: "duplicate" });
        }
        const result = await sendToSubscriptions(
          admin,
          subs,
          (sub) =>
            JSON.stringify(
              buildChatPushPayload({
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
              }),
            ),
          vapid,
          { ttlSeconds: MESSAGE_PUSH_TTL_SECONDS, urgency: "high" },
        );
        return Response.json({ ok: result.failed === 0, ...result });
      },
    },
  },
});
