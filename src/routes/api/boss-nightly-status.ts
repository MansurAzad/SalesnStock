import { createFileRoute } from "@tanstack/react-router";
import {
  cronScheduleMatchesDhakaTime,
  isEmailChannelReady,
  isTelegramChannelReady,
  NIGHTLY_CRON_SCHEDULE,
  parseNightlySettings,
} from "@/lib/boss-nightly";

/**
 * Nightly delivery status — for the Super Admin Settings card.
 *
 * GET /api/boss-nightly-status — signed-in super_admin only (see
 * `authenticateNightlyAdmin`; the role is verified server-side, never
 * trusted from the client). Returns BOOLEANS ONLY about readiness — no
 * secret values, no bot token, no email credentials, no chat id:
 *
 *  {
 *    configuredTime: "22:00",            // Dhaka time from app_settings
 *    cronSchedule: "0 16 * * *",          // vercel.json slot (see NIGHTLY_CRON_SCHEDULE)
 *    scheduleMatches: true,              // configured time == cron slot
 *    email:    { enabled, addressSet, serverConfigured, ready },
 *    telegram: { enabled, chatIdSet, serverConfigured, ready },
 *    anyChannelReady: true,
 *  }
 *
 *  - `enabled` / `addressSet` / `chatIdSet` come from the saved settings.
 *  - `serverConfigured` is only whether the server env vars exist
 *    (RESEND_API_KEY + REMINDER_EMAIL_FROM for email, TELEGRAM_BOT_TOKEN
 *    for Telegram) — never their values.
 *  - `ready` means the channel would actually send on the next nightly run.
 *  - `scheduleMatches` is false when the configured Dhaka time drifted
 *    away from the vercel.json cron slot; the nightly route then skips
 *    every run until the cron entry is moved + redeployed (or the time
 *    is set back).
 */
export const Route = createFileRoute("/api/boss-nightly-status")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { authenticateNightlyAdmin } = await import("@/lib/nightly-admin-auth.server");
        const auth = await authenticateNightlyAdmin(request);
        if (auth instanceof Response) return auth;

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { data: row, error: settingsError } = await supabaseAdmin
          .from("app_settings")
          .select(
            "nightly_time,nightly_email,nightly_telegram_chat_id,nightly_email_enabled,nightly_telegram_enabled",
          )
          .eq("id", 1)
          .maybeSingle();
        if (settingsError) {
          console.error("Boss nightly status read failed", settingsError.message);
          return new Response("Could not load nightly settings", { status: 502 });
        }
        const settings = parseNightlySettings(row);
        const emailServerConfigured = Boolean(
          process.env["RESEND_API_KEY"] && process.env["REMINDER_EMAIL_FROM"],
        );
        const telegramServerConfigured = Boolean(process.env["TELEGRAM_BOT_TOKEN"]);
        const emailReady = isEmailChannelReady(settings) && emailServerConfigured;
        const telegramReady =
          isTelegramChannelReady(settings, telegramServerConfigured) && telegramServerConfigured;
        let markers: unknown = null;
        try {
          markers = (
            await supabaseAdmin
              .from("nightly_delivery_log" as never)
              .select("kind,report_date,status,detail,updated_at")
              .in("kind", ["boss_summary", "nightly_reports"])
              .order("report_date", { ascending: false })
              .limit(10)
          ).data;
        } catch {
          /* 0088 not applied yet: status still shows */
        }
        const lastOf = (kind: string) =>
          (
            (markers ?? []) as {
              kind: string;
              report_date: string;
              status: string;
              detail: { error?: string; progress?: string } | null;
            }[]
          ).find((m) => m.kind === kind) ?? null;
        const lastSummary = lastOf("boss_summary");
        const lastReports = lastOf("nightly_reports");
        return Response.json({
          lastSummary: lastSummary && {
            date: lastSummary.report_date,
            status: lastSummary.status,
            error: lastSummary.detail?.error ?? null,
          },
          lastReports: lastReports && {
            date: lastReports.report_date,
            status: lastReports.status,
            error: lastReports.detail?.error ?? lastReports.detail?.progress ?? null,
          },
          configuredTime: settings.time,
          cronSchedule: NIGHTLY_CRON_SCHEDULE,
          scheduleMatches: cronScheduleMatchesDhakaTime(NIGHTLY_CRON_SCHEDULE, settings.time),
          email: {
            enabled: settings.emailEnabled,
            addressSet: settings.email !== null,
            serverConfigured: emailServerConfigured,
            ready: emailReady,
          },
          telegram: {
            enabled: settings.telegramEnabled,
            chatIdSet: settings.telegramChatId !== null,
            serverConfigured: telegramServerConfigured,
            ready: telegramReady,
          },
          anyChannelReady: emailReady || telegramReady,
        });
      },
    },
  },
});
