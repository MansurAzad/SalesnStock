import { createFileRoute } from "@tanstack/react-router";
import { dhakaDate } from "@/lib/date";
import {
  isEmailChannelReady,
  isTelegramChannelReady,
  parseNightlySettings,
} from "@/lib/boss-nightly";
import { deliverNightlyBranch, fetchBranchDailySummaries } from "@/lib/boss-nightly.server";
import { nightlySendDue } from "@/lib/nightly-catchup";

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
          // Summary channels off must not block the 22:00 auto-backup.
          const autoBackup = nightlySendDue(new Date(), "22:00")
            ? await runAutoBackupLeg(supabaseAdmin, dhakaDate(new Date()))
            : { skipped: "not_due_yet" };
          return Response.json({
            sent: 0,
            skipped: "no_channels_enabled",
            hint: "Enable email or Telegram in Settings → Nightly summary, with a recipient / chat id.",
            autoBackup,
          });
        }

        const url = new URL(request.url);
        const force = url.searchParams.get("force") === "1";
        // Late is fine, early skips: Vercel Hobby cron fires sometime
        // WITHIN the scheduled hour (22:00 slot may run 22:47). The
        // old ±15-minute match skipped those runs entirely and the
        // summary never went out (2026-12-12). The delivery marker
        // below prevents duplicates; app-open catch-up covers a
        // cron that never fires at all.
        if (!force && !nightlySendDue(new Date(), settings.time)) {
          // Summary time moved later must not delay the 22:00 backup.
          const autoBackup = nightlySendDue(new Date(), "22:00")
            ? await runAutoBackupLeg(supabaseAdmin, dhakaDate(new Date()))
            : { skipped: "not_due_yet" };
          return Response.json({
            sent: 0,
            autoBackup,
            skipped: "not_due_yet",
            configuredTime: settings.time,
            hint: "The configured Dhaka send time has not been reached yet today. The app-open catch-up will send it after that time, or move the vercel.json cron slot to the UTC equivalent (Dhaka minus 6 hours).",
          });
        }

        const day = url.searchParams.get("date")?.trim() || dhakaDate(new Date());
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
          return new Response("Invalid date, use YYYY-MM-DD", { status: 400 });
        }

        // Claim today's marker so cron + app-open catch-up can never
        // double-send. Pre-0088 (table missing) keeps old behaviour.
        const { claimDelivery, finishDelivery, readDeliveryLegs } =
          await import("@/lib/nightly-catchup.server");
        const claim = force ? "claimed" : await claimDelivery(supabaseAdmin, "boss_summary", day);
        if (claim === "skip") {
          const autoBackup = await runAutoBackupLeg(supabaseAdmin, day);
          return Response.json({ date: day, sent: 0, skipped: "already_sent", autoBackup });
        }

        let summaries;
        try {
          summaries = await fetchBranchDailySummaries(supabaseAdmin, day);
        } catch (e) {
          console.error("Boss nightly summary build failed", (e as Error).message);
          if (claim === "claimed")
            await finishDelivery(supabaseAdmin, "boss_summary", day, false, {
              error: "summary build failed",
            });
          return new Response("Could not build nightly summaries", { status: 502 });
        }

        const results = [];
        let sent = 0;
        let failed = 0;
        // 0106: per-leg state — partial retry skips sent legs, and
        // the marker is only "sent" when no leg failed.
        const legs: Record<string, string> =
          claim === "claimed"
            ? await readDeliveryLegs(supabaseAdmin, "boss_summary", day)
            : {};
        for (const summary of summaries) {
          const delivery = await deliverNightlyBranch(summary, settings, {
            telegram: legs[`${summary.branchId}:telegram`] === "sent",
            email: legs[`${summary.branchId}:email`] === "sent",
          });
          for (const [name, channel] of [
            ["telegram", delivery.telegram],
            ["email", delivery.email],
          ] as const) {
            if (channel === "disabled") continue;
            if (channel === "already-sent") {
              sent += 1;
              continue;
            }
            legs[`${summary.branchId}:${name}`] = channel.success
              ? "sent"
              : "failed";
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
        if (claim === "claimed") {
          await finishDelivery(
            supabaseAdmin,
            "boss_summary",
            day,
            sent > 0 && failed === 0,
            { sent, failed, legs, via: "cron" },
          );
        }
        const autoBackup = await runAutoBackupLeg(supabaseAdmin, day);
        return Response.json({
          date: day,
          branches: summaries.length,
          sent,
          failed,
          results,
          autoBackup,
        });
      },
    },
  },
});

/**
 * 22:00 complete auto-backup leg of the same cron slot: builds the
 * v2 backup, stores it for local-folder auto-save and sends it to
 * Telegram (parts if >49MB). Marker-guarded per date so cron +
 * app-open catch-up never double-send; the summary above keeps its
 * own marker, so integrating here cannot double-send the summary.
 * Only for today's Dhaka date — a ?date= summary re-send must not
 * label today's data as an old backup.
 */
async function runAutoBackupLeg(
  admin: Parameters<typeof import("@/lib/nightly-catchup.server").claimDelivery>[0],
  day: string,
): Promise<Record<string, unknown>> {
  if (day !== dhakaDate(new Date())) return { skipped: "not_today" };
  const { claimDelivery, finishDelivery } = await import("@/lib/nightly-catchup.server");
  const claim = await claimDelivery(admin, "auto_backup", day);
  if (claim === "skip") return { skipped: "already_sent" };
  if (claim === "unavailable") return { skipped: "marker_unavailable" };
  try {
    const { runAutoBackup } = await import("@/lib/admin-backup.server");
    const result = await runAutoBackup(admin, day);
    await finishDelivery(admin, "auto_backup", day, true, { ...result, via: "cron" });
    return { ...result };
  } catch (e) {
    const message = (e as Error).message;
    if (message === "auto_backup_disabled") {
      await finishDelivery(admin, "auto_backup", day, true, {
        skipped: "auto_backup_disabled",
      });
      return { skipped: "auto_backup_disabled" };
    }
    await finishDelivery(admin, "auto_backup", day, false, { error: message, via: "cron" });
    console.error("[boss-nightly] auto-backup failed", message);
    return { error: message };
  }
}
