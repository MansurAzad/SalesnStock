import { createFileRoute } from "@tanstack/react-router";
import { dhakaDate } from "@/lib/date";
import {
  isEmailChannelReady,
  isTelegramChannelReady,
  parseNightlySettings,
} from "@/lib/boss-nightly";
import { deliverNightlyBranch, fetchBranchDailySummaries } from "@/lib/boss-nightly.server";

/**
 * Nightly test send — for the Super Admin Settings card.
 *
 * POST /api/boss-nightly-test — signed-in super_admin only (see
 * `authenticateNightlyAdmin`; the role is verified server-side, never
 * trusted from the client). Force semantics: sends TODAY'S summary
 * (Dhaka date) right now through the currently enabled channels,
 * ignoring the schedule check — that is the point of a test. The
 * Settings UI saves the form values before calling this, so what is
 * tested is exactly what is saved.
 *
 * Response: `{ date, branches, sent, failed, skipped?, results }` where
 * each result is `{ branchId, branchName, telegram, email }` and each
 * channel is `"disabled"` or a `NightlyDeliveryResult`
 * (`{ success, providerMessageId }` / `{ success: false, retryable,
 * errorCode }`). When no channel is ready the run is skipped with
 * `skipped: "no_channels_enabled"` and `results: []` — the UI shows the
 * reason instead of pretending anything was sent.
 *
 * This shares the delivery code with the Vercel Cron route
 * (`/api/boss-nightly`); only the auth (user session instead of
 * CRON_SECRET) and the schedule check (skipped — force) differ.
 */
export const Route = createFileRoute("/api/boss-nightly-test")({
  server: {
    handlers: {
      POST: async ({ request }) => {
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
          console.error("Boss nightly test settings read failed", settingsError.message);
          return new Response("Could not load nightly settings", { status: 502 });
        }
        const settings = parseNightlySettings(row);
        const day = dhakaDate(new Date());

        const telegramReady = isTelegramChannelReady(
          settings,
          Boolean(process.env["TELEGRAM_BOT_TOKEN"]),
        );
        const emailReady =
          isEmailChannelReady(settings) &&
          Boolean(process.env["RESEND_API_KEY"] && process.env["REMINDER_EMAIL_FROM"]);
        if (!telegramReady && !emailReady) {
          return Response.json({
            date: day,
            branches: 0,
            sent: 0,
            failed: 0,
            skipped: "no_channels_enabled",
            results: [],
          });
        }

        let summaries;
        try {
          summaries = await fetchBranchDailySummaries(supabaseAdmin, day);
        } catch (e) {
          console.error("Boss nightly test build failed", (e as Error).message);
          return new Response("Could not build nightly summaries", { status: 502 });
        }

        const results = [];
        let sent = 0;
        let failed = 0;
        for (const summary of summaries) {
          const delivery = await deliverNightlyBranch(summary, settings);
          for (const channel of [delivery.telegram, delivery.email]) {
            if (channel === "disabled" || channel === "already-sent") continue;
            if (channel.success) sent += 1;
            else {
              failed += 1;
              console.error("Boss nightly test delivery failed", {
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
