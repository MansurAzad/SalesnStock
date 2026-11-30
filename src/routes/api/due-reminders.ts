import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/due-reminders")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { authenticateReminderCron } =
          await import("@/integrations/supabase/reminder-cron-auth.server");
        const authError = authenticateReminderCron(request);
        if (authError) return authError;

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const queued = await supabaseAdmin.rpc("enqueue_due_reminders");
        if (queued.error) {
          console.error("Due reminder enqueue failed", queued.error.message);
          return new Response("Could not schedule due reminders", { status: 502 });
        }

        const claimed = await supabaseAdmin.rpc("claim_due_reminders", { _limit: 10 });
        if (claimed.error) {
          console.error("Due reminder claim failed", claimed.error.message);
          return new Response("Could not claim due reminders", { status: 502 });
        }

        const { deliverDueReminder, isDueReminderChannel } =
          await import("@/lib/due-reminder-provider.server");
        const summary = { queued: queued.data, sent: 0, retried: 0, failed: 0 };
        let completionFailed = false;

        await Promise.all(
          claimed.data.map(async (reminder) => {
            const result = isDueReminderChannel(reminder.channel)
              ? await deliverDueReminder({ ...reminder, channel: reminder.channel })
              : {
                  success: false as const,
                  retryable: false,
                  errorCode: "unsupported_channel",
                };
            const completion = await supabaseAdmin.rpc("complete_due_reminder", {
              _attempt: reminder.attempt_id,
              _success: result.success,
              _provider_message_id: result.success ? result.providerMessageId : null,
              _error_code: result.success ? null : result.errorCode,
              _retryable: result.success ? false : result.retryable,
            });

            if (completion.error) {
              completionFailed = true;
              console.error("Due reminder completion failed", {
                reminderId: reminder.reminder_id,
                message: completion.error.message,
              });
              return;
            }

            if (completion.data === "sent") summary.sent += 1;
            else if (completion.data === "retry") summary.retried += 1;
            else summary.failed += 1;
          }),
        );

        if (completionFailed) {
          return new Response("One or more reminder results could not be recorded", {
            status: 502,
          });
        }
        return Response.json(summary);
      },
    },
  },
});
