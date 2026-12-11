import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "@/integrations/supabase/config";
import {
  adminClient,
  sendToSubscriptions,
  unreadCountFor,
  vapidFromEnv,
} from "@/lib/push-server.server";

/**
 * POST /api/chat-push-test
 *
 * Self-test from the chat banner ("টেস্ট নোটিফিকেশন পাঠান"): sends a
 * test push to the CALLER's own stored subscriptions and returns a
 * detailed, user-showable result so a setup mistake is pinpointed
 * in the UI instead of failing silently:
 *   configured=false + missing[]  -> VAPID env vars absent/invalid
 *   problem                       -> service-role env problem
 *   subscriptions=0               -> this account has no saved device
 *   attempts[].status             -> push service HTTP status
 *                                    (401/403 = VAPID key mismatch,
 *                                     404/410 = dead subscription)
 *   sent>0                        -> push service accepted it; if the
 *                                    phone still shows nothing, the
 *                                    issue is on-device (permission,
 *                                    battery, notification settings)
 */

export const Route = createFileRoute("/api/chat-push-test")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
        if (!token) return new Response("Sign in required", { status: 401 });
        const sb = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${token}` } },
        });
        const { data: u, error: authError } = await sb.auth.getUser(token);
        if (!u.user) {
          console.error("[chat-push-test] auth failed:", authError?.message ?? "no user");
          return new Response("Sign in required", { status: 401 });
        }

        const { vapid, missing } = vapidFromEnv();
        if (!vapid) {
          return Response.json({
            ok: false,
            configured: false,
            missing,
            subscriptions: 0,
            sent: 0,
            failed: 0,
            attempts: [],
          });
        }

        const { admin, problem } = await adminClient();
        if (!admin) {
          return Response.json({
            ok: false,
            configured: true,
            problem,
            subscriptions: 0,
            sent: 0,
            failed: 0,
            attempts: [],
          });
        }

        const { data: subscriptions, error: subsError } = await admin
          .from("push_subscriptions")
          .select("user_id, endpoint, p256dh, auth")
          .eq("user_id", u.user.id);
        if (subsError) {
          console.error("[chat-push-test] subscriptions lookup failed:", subsError.message);
          return Response.json(
            {
              ok: false,
              configured: true,
              problem: `push_subscriptions lookup failed: ${subsError.message}`,
              subscriptions: 0,
              sent: 0,
              failed: 0,
              attempts: [],
            },
            { status: 500 },
          );
        }
        const subs = subscriptions ?? [];
        if (subs.length === 0) {
          return Response.json({
            ok: false,
            configured: true,
            subscriptions: 0,
            sent: 0,
            failed: 0,
            attempts: [],
          });
        }

        const badgeCount = await unreadCountFor(admin, u.user.id).catch(() => 0);
        const payload = JSON.stringify({
          title: "টেস্ট নোটিফিকেশন",
          body: "নোটিফিকেশন কাজ করছে — মেসেজ এলে এভাবেই জানতে পারবেন",
          tag: "chat-push-test",
          url: "/",
          conversationId: null,
          badgeCount,
        });
        const result = await sendToSubscriptions(admin, subs, () => payload, vapid);
        return Response.json({
          ok: result.sent > 0,
          configured: true,
          subscriptions: subs.length,
          ...result,
        });
      },
    },
  },
});
