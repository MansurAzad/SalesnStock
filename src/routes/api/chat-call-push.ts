import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "@/integrations/supabase/config";
import { buildCallPushPayload } from "@/lib/push-content";
import {
  adminClient,
  checkPushRate,
  claimPushSend,
  sendToSubscriptions,
  vapidFromEnv,
} from "@/lib/push-server.server";

/**
 * POST /api/chat-call-push { callId }
 *
 * Called by the caller's client right after create_chat_call returns a
 * ringing call (src/lib/call-api.ts notifyIncomingCallPush). Sends a
 * high-urgency, short-TTL Web Push to the callee's devices so a closed
 * PWA wakes with "অডিও কল আসছে…" / "ভিডিও কল আসছে…" and উত্তর দিন / বাতিল actions.
 *
 * Trust model (same as /api/chat-push): valid Supabase JWT, caller must
 * be the call's caller, the call must still be ringing and fresh
 * (started within 60s — it only rings ~45s). Callee subscriptions are
 * read with the service role. Mute does NOT silence calls: a muted
 * chat still rings, like WhatsApp calls vs muted chats. Every
 * skip/failure is logged and returned — never silent.
 */

const FRESH_MS = 60 * 1000;
/** Push-service hold time: past the ring, the alert is useless. */
const CALL_PUSH_TTL_SECONDS = 45;

export const Route = createFileRoute("/api/chat-call-push")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { vapid, missing } = vapidFromEnv();
        if (!vapid) {
          console.error(
            "[chat-call-push] skipped: push not configured, missing:",
            missing.join(", "),
          );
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
          console.error("[chat-call-push] auth failed:", authError?.message ?? "no user");
          return new Response("Sign in required", { status: 401 });
        }

        const body = (await request.json().catch(() => ({}))) as { callId?: string };
        const callId = String(body.callId ?? "");
        if (!callId) return new Response("callId required", { status: 400 });

        const { admin, problem } = await adminClient();
        if (!admin) {
          console.error("[chat-call-push] skipped:", problem);
          return Response.json({ ok: false, skipped: "server key not configured", problem });
        }

        // kind is migration 0098: if that column is not there yet
        // (code deployed a breath before the migration), retry the
        // select without it and ring as an audio call — the push
        // must never break over a missing optional column.
        let { data: call, error: callError } = await admin
          .from("chat_calls")
          .select("id, conversation_id, caller_id, callee_id, status, started_at, kind")
          .eq("id", callId)
          .maybeSingle();
        if (callError && /kind/.test(callError.message)) {
          const retry = await admin
            .from("chat_calls")
            .select("id, conversation_id, caller_id, callee_id, status, started_at")
            .eq("id", callId)
            .maybeSingle();
          call = retry.data ? { ...retry.data, kind: "audio" } : null;
          callError = retry.error;
        }
        if (callError) {
          console.error("[chat-call-push] call lookup failed:", callError.message);
          return Response.json({ ok: false, error: callError.message }, { status: 500 });
        }
        if (!call) return new Response("Call not found", { status: 404 });
        if (call.caller_id !== u.user.id) {
          return new Response("Only the caller can ring", { status: 403 });
        }
        if (call.status !== "ringing") {
          return Response.json({ ok: true, sent: 0, skipped: `call is ${call.status}` });
        }
        if (Date.now() - new Date(call.started_at as string).getTime() > FRESH_MS) {
          return Response.json({ ok: true, sent: 0, skipped: "stale call" });
        }
        // Rate (M4): a caller cannot spam ring pushes. (Dedupe is
        // claimed just before send, after subscription checks.)
        if (!checkPushRate(`call-caller:${u.user.id}`, 10, 60 * 1000)) {
          return Response.json({ ok: true, sent: 0, skipped: "rate limited" });
        }

        const [{ data: subscriptions, error: subsError }, { data: callerProfile }] =
          await Promise.all([
            admin
              .from("push_subscriptions")
              .select("user_id, endpoint, p256dh, auth")
              .eq("user_id", call.callee_id),
            admin.from("profiles").select("full_name").eq("id", u.user.id).maybeSingle(),
          ]);
        if (subsError) {
          console.error("[chat-call-push] subscriptions lookup failed:", subsError.message);
          return Response.json({ ok: false, error: subsError.message }, { status: 500 });
        }
        const subs = subscriptions ?? [];
        if (subs.length === 0) {
          console.error(
            "[chat-call-push] callee has no stored subscription — notifications are not enabled on their phone",
          );
          return Response.json({ ok: true, sent: 0, skipped: "no subscriptions" });
        }

        // No email fallback in the push title (lock-screen privacy).
        const callKind = (call as { kind?: string | null }).kind ?? "audio";
        const callerName =
          (callerProfile?.full_name as string | null) ||
          (callKind === "video" ? "ভিডিও কল" : "অডিও কল");
        const payload = JSON.stringify(
          buildCallPushPayload({
            callId: call.id as string,
            conversationId: call.conversation_id as string,
            callerName,
            kind: callKind,
          }),
        );
        if (!claimPushSend(`call:${callId}`, 60 * 1000)) {
          return Response.json({ ok: true, sent: 0, skipped: "duplicate" });
        }
        const result = await sendToSubscriptions(admin, subs, () => payload, vapid, {
          ttlSeconds: CALL_PUSH_TTL_SECONDS,
          urgency: "high",
        });
        return Response.json({ ok: result.failed === 0, ...result });
      },
    },
  },
});
