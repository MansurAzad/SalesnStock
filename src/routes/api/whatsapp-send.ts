import { createFileRoute } from "@tanstack/react-router";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "@/integrations/supabase/config";

/**
 * POST /api/whatsapp-send { queue_id }
 *
 * Real WhatsApp Business Platform (Meta Cloud API) send for
 * ONE approved queue row — DISABLED until configured:
 *   1. WHATSAPP_ACCESS_TOKEN + WHATSAPP_PHONE_NUMBER_ID set
 *      in Vercel environment variables (never DB/code/chat),
 *   2. Super Admin enables the API switch in the WhatsApp
 *      centre (app_settings.whatsapp_api_enabled).
 * While disabled this returns 503 { configured: false } and
 * the row stays 'approved' — never marked sent.
 *
 * Auth: signed-in user; the row must be visible to them
 * under RLS and they must be a dealer approver or the
 * own-branch manager (wa_can_approve, checked via the
 * centre RPC shape). Opt-out, schedule and daily-cap guards
 * are re-checked here. Only a Meta response carrying
 * messages[0].id records 'api_sent' (wa_record_api_result,
 * service-role only); any provider error records 'failed'.
 */
export const Route = createFileRoute("/api/whatsapp-send")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
        if (!token) return new Response("Sign in required", { status: 401 });
        const sb = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${token}` } },
        });
        const { data: u } = await sb.auth.getUser(token);
        if (!u.user) return new Response("Sign in required", { status: 401 });

        const body = (await request.json().catch(() => ({}))) as {
          queue_id?: string;
        };
        if (!body.queue_id) {
          return Response.json(
            { configured: false, message: "queue_id is required" },
            { status: 400 },
          );
        }

        const { whatsappProviderConfig, sendWhatsAppApiMessage } =
          await import("@/lib/whatsapp-provider.server");
        const config = whatsappProviderConfig();
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const admin = supabaseAdmin as unknown as SupabaseClient;

        const { data: settings } = await admin
          .from("app_settings")
          .select("whatsapp_api_enabled, whatsapp_daily_cap")
          .eq("id", 1)
          .maybeSingle();
        if (!config.configured || !settings?.whatsapp_api_enabled) {
          return Response.json(
            {
              configured: false,
              message: !config.configured
                ? `WhatsApp API is not configured yet (set ${config.missing.join(" and ")} in Vercel environment variables). The message stays approved — use the wa.me manual send meanwhile.`
                : "WhatsApp API switch is OFF in the WhatsApp centre. The message stays approved — use the wa.me manual send meanwhile.",
            },
            { status: 503 },
          );
        }

        // Row must be visible to the caller under RLS.
        const userDb = sb as unknown as SupabaseClient;
        const { data: row } = await userDb
          .from("whatsapp_queue")
          .select("id, status, phone_normalized, message_body, scheduled_for, branch_id")
          .eq("id", body.queue_id)
          .maybeSingle();
        if (!row) {
          return Response.json(
            { configured: true, message: "Queue row not found" },
            { status: 404 },
          );
        }
        if (row.status !== "approved") {
          return Response.json(
            {
              configured: true,
              message: "Only an approved message can be API-sent",
            },
            { status: 409 },
          );
        }
        if (new Date(row.scheduled_for as string).getTime() > Date.now()) {
          return Response.json(
            { configured: true, message: "This message is scheduled for later" },
            { status: 409 },
          );
        }
        const { data: optOut } = await admin
          .from("whatsapp_opt_outs")
          .select("id")
          .eq("phone_normalized", row.phone_normalized)
          .maybeSingle();
        if (optOut) {
          return Response.json(
            {
              configured: true,
              message: "This number is on the WhatsApp opt-out list",
            },
            { status: 409 },
          );
        }
        // Daily throttle: API sends today (Dhaka) under cap.
        const dhakaToday = new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 10);
        const { count } = await admin
          .from("whatsapp_queue")
          .select("id", { count: "exact", head: true })
          .eq("status", "api_sent")
          .gte("updated_at", `${dhakaToday}T00:00:00+06:00`);
        if ((count ?? 0) >= (settings.whatsapp_daily_cap ?? 200)) {
          return Response.json(
            { configured: true, message: "Daily WhatsApp API cap reached" },
            { status: 429 },
          );
        }

        const result = await sendWhatsAppApiMessage({
          toPhoneNormalized: row.phone_normalized as string,
          body: row.message_body as string,
        });
        const { data: recorded, error: recordError } = await admin.rpc("wa_record_api_result", {
          _id: row.id,
          _actor: u.user.id,
          _success: result.success,
          _provider_message_id: result.success ? result.providerMessageId : null,
          _error: result.success ? null : result.error,
        });
        if (recordError) {
          console.error("[whatsapp-send] record failed:", recordError.message);
          return Response.json(
            {
              configured: true,
              message: "Provider answered but recording the result failed",
            },
            { status: 502 },
          );
        }
        return Response.json(
          {
            configured: true,
            status: (recorded as { status?: string })?.status,
            message: result.success
              ? "Sent via WhatsApp API"
              : `WhatsApp API failed: ${result.error}`,
          },
          { status: result.success ? 200 : 502 },
        );
      },
    },
  },
});
