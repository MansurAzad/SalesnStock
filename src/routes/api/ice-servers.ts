import { createFileRoute } from "@tanstack/react-router";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "@/integrations/supabase/config";
import { iceRequestDecision, iceServersFromEnv, type ChatCallStatus } from "@/lib/chat-call";
import { cleanEnvValue } from "@/lib/web-push.server";

/**
 * GET /api/ice-servers?callId=<id>
 *
 * WebRTC ICE servers for audio calls: Google STUN always, plus TURN
 * from server env (TURN_URLS comma-separated, TURN_USERNAME,
 * TURN_CREDENTIAL) when configured — some mobile networks block
 * peer-to-peer audio and need a TURN relay.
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

        return Response.json(
          {
            iceServers: iceServersFromEnv({
              TURN_URLS: cleanEnvValue(process.env["TURN_URLS"]),
              TURN_USERNAME: cleanEnvValue(process.env["TURN_USERNAME"]),
              TURN_CREDENTIAL: cleanEnvValue(process.env["TURN_CREDENTIAL"]),
            }),
          },
          { headers: { "Cache-Control": "private, no-store" } },
        );
      },
    },
  },
});
