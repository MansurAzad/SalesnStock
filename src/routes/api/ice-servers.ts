import { createFileRoute } from "@tanstack/react-router";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "@/integrations/supabase/config";
import {
  hasTurnServer,
  iceRequestDecision,
  iceServersFromEnv,
  type ChatCallStatus,
} from "@/lib/chat-call";
import { cloudflareIceServers } from "@/lib/cloudflare-turn.server";
import { cleanEnvValue } from "@/lib/web-push.server";

/**
 * GET /api/ice-servers?callId=<id>
 *
 * WebRTC ICE servers for audio/video calls: Google STUN always, plus
 * a TURN relay when configured — some mobile networks block
 * peer-to-peer media and need one. Preferred: Cloudflare Realtime
 * TURN via TURN_KEY_ID + TURN_KEY_API_TOKEN (server env only; each
 * call gets short-lived credentials). Fallback: legacy static TURN
 * env (TURN_URLS comma-separated, TURN_USERNAME, TURN_CREDENTIAL),
 * else STUN-only.
 *
 * Auth: a valid Supabase JWT is required, so TURN credentials are
 * never handed to anonymous visitors. callId is REQUIRED (M3) and
 * the caller must be that live call's caller or callee (checked
 * through RLS with the caller's own token — chat_calls select-own
 * policy); a bare authenticated request gets no TURN credentials.
 * Without TURN env this returns STUN-only and calls still work on
 * most networks; the client also falls back to STUN-only if this
 * route is unreachable.
 */
export const Route = createFileRoute("/api/ice-servers")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
        if (!token) return new Response("Sign in required", { status: 401 });
        const sb = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${token}` } },
        });
        const { data: u, error: authError } = await sb.auth.getUser(token);
        if (!u.user) {
          console.error("[ice-servers] auth failed:", authError?.message ?? "no user");
          return new Response("Sign in required", { status: 401 });
        }

        const callId = new URL(request.url).searchParams.get("callId");
        // RLS (select own) hides other people's calls, so a found row
        // proves the caller is a party to this call.
        // chat_calls is not in the generated Database type yet
        // (migration 0082) — same one-place untyped handle as chat.ts.
        let call: { status: ChatCallStatus } | null = null;
        if (callId) {
          const db = sb as unknown as SupabaseClient;
          const { data, error } = await db
            .from("chat_calls")
            .select("id, status")
            .eq("id", callId)
            .maybeSingle();
          if (!error && data) call = { status: data.status as ChatCallStatus };
        }
        const decision = iceRequestDecision({ callId, call });
        if (!decision.ok) return new Response(decision.message, { status: decision.status });

        // Cloudflare short-lived credentials first; any failure falls
        // back to the previous static-TURN/STUN behaviour unchanged.
        const cloudflare = await cloudflareIceServers({
          TURN_KEY_ID: cleanEnvValue(process.env["TURN_KEY_ID"]),
          TURN_KEY_API_TOKEN: cleanEnvValue(process.env["TURN_KEY_API_TOKEN"]),
        });
        const iceServers =
          cloudflare ??
          iceServersFromEnv({
            TURN_URLS: cleanEnvValue(process.env["TURN_URLS"]),
            TURN_USERNAME: cleanEnvValue(process.env["TURN_USERNAME"]),
            TURN_CREDENTIAL: cleanEnvValue(process.env["TURN_CREDENTIAL"]),
          });
        const turnConfigured = hasTurnServer(iceServers);
        if (!turnConfigured) {
          // Diagnostics (no secrets): without TURN, cross-network /
          // mobile-data calls generally cannot connect. The client
          // shows the same warning on the call screen.
          console.warn(
            "[ice-servers] TURN relay NOT configured — set TURN_KEY_ID + TURN_KEY_API_TOKEN in Vercel env (or legacy TURN_URLS/TURN_USERNAME/TURN_CREDENTIAL). Mobile-data calls will likely fail to connect.",
          );
        }

        return Response.json(
          {
            iceServers,
            turn: {
              configured: turnConfigured,
              source: cloudflare ? "cloudflare" : turnConfigured ? "static" : "none",
            },
          },
          { headers: { "Cache-Control": "private, no-store" } },
        );
      },
    },
  },
});
