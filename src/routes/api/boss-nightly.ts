import { createFileRoute } from "@tanstack/react-router";
import { dhakaDate } from "@/lib/date";
import {
  isEmailChannelReady,
  isTelegramChannelReady,
  nightlyTimeMatches,
  parseNightlySettings,
} from "@/lib/boss-nightly";
import { deliverNightlyBranch, fetchBranchDailySummaries } from "@/lib/boss-nightly.server";

/**
 * Nightly boss summary — Vercel Cron target.
 *
 * Schedule lives in vercel.json (`0 16 * * *` = 22:00 Dhaka, the default
 * send time). Vercel Cron authenticates with the same `CRON_SECRET` Bearer
 * token as /api/due-reminders. The route:
 *  1. reads the nightly settings from `app_settings` (id = 1),
 *  2. skips quietly when no channel is enabled, or when the configured
 *     Dhaka send time no longer matches this cron slot (the vercel.json
 *     schedule must be moved with it — see docs/boss-nightly.md),
 *  3. builds one daily summary per active branch for the Dhaka day
 *     (`?date=YYYY-MM-DD` overrides it; `?force=1` bypasses the time
 *     check for a manual re-send — both still need CRON_SECRET),
 *  4. delivers each summary by Telegram and/or email and returns a JSON
 *     report of what was sent.
 *
 * The in-app PNG download needs no server at all — see
 * `downloadBranchDailySummaryPng` in `@/lib/boss-nightly`.
 */
export const Route = createFileRoute("/api/boss-nightly")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { authenticateReminderCron } =
          await import("@/integrations/supabase/reminder-cron-auth.server");
        const authError = authenticateReminderCron(request);
        if (authError) return authError;

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { data: row, error: settingsError } = await supabaseAdmin
          .from("app_settings")
          .select(
            "nightly_time,nightly_email,nightly_telegram_chat_id,nightly_email_enabled,nightly_telegram_enabled",
          )
          .eq("id", 1)
          .maybeSingle();
        if (settingsError) {
          console.error("Boss nightly settings read failed", settingsError.message);
          return new Response("Could not load nightly settings", { status: 502 });
        }
        const settings = parseNightlySettings(row);
        const emailReady = isEmailChannelReady(settings);
        const telegramReady = isTelegramChannelReady(
          settings,
          Boolean(process.env["TELEGRAM_BOT_TOKEN"]),
        );
        if (!emailReady && !telegramReady) {
          return Response.json({
            sent: 0,
            skipped: "no_channels_enabled",
            hint: "Enable email or Telegram in Settings → Nightly summary, with a recipient / chat id.",
          });
        }

        const url = new URL(request.url);
        const force = url.searchParams.get("force") === "1";
        if (!force && !nightlyTimeMatches(new Date(), settings.time)) {
          return Response.json({
            sent: 0,
            skipped: "schedule_mismatch",
            configuredTime: settings.time,
            hint: "The vercel.json cron schedule does not match the configured Dhaka send time. Move the cron entry to the UTC equivalent of the configured time (Dhaka minus 6 hours) and redeploy, or set the time back to match the cron slot.",
          });
        }

        const day = url.searchParams.get("date")?.trim() || dhakaDate(new Date());
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
          return new Response("Invalid date, use YYYY-MM-DD", { status: 400 });
        }

        let summaries;
        try {
          summaries = await fetchBranchDailySummaries(supabaseAdmin, day);
        } catch (e) {
          console.error("Boss nightly summary build failed", (e as Error).message);
          return new Response("Could not build nightly summaries", { status: 502 });
        }

        const results = [];
        let sent = 0;
        let failed = 0;
        for (const summary of summaries) {
          const delivery = await deliverNightlyBranch(summary, settings);
          for (const channel of [delivery.telegram, delivery.email]) {
            if (channel === "disabled") continue;
            if (channel.success) sent += 1;
            else {
              failed += 1;
              console.error("Boss nightly delivery failed", {
                branch: summary.branchName,
                errorCode: channel.errorCode,
                retryable: channel.retryable,
              });
            }
          }
          results.push(delivery);
        }
        return Response.json({ date: day, branches: summaries.length, sent, failed, results });
      },
    },
  },
});
