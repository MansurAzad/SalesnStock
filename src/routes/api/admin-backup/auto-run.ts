import { createFileRoute } from "@tanstack/react-router";
import { dhakaDate } from "@/lib/date";
import { AUTO_BACKUP_KIND } from "@/lib/admin-backup";

/**
 * Manual "run auto-backup now" — Super Admin only. Same complete
 * backup + Telegram/local-store path as the 22:00 nightly run;
 * updates today's delivery marker so catch-up does not repeat it.
 */
export const Route = createFileRoute("/api/admin-backup/auto-run")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { requireSuperAdminAdmin, runAutoBackup } = await import("@/lib/admin-backup.server");
        const auth = await requireSuperAdminAdmin(request);
        if (auth instanceof Response) return auth;
        const date = dhakaDate(new Date());
        try {
          const result = await runAutoBackup(auth.admin, date);
          await auth.admin.from("nightly_delivery_log" as never).upsert(
            {
              kind: AUTO_BACKUP_KIND,
              report_date: date,
              status: result.telegramError || result.localError ? "failed" : "sent",
              detail: { ...result, via: "manual" },
              updated_at: new Date().toISOString(),
            } as never,
            { onConflict: "kind,report_date" } as never,
          );
          return Response.json(result);
        } catch (e) {
          const message = (e as Error).message;
          if (message !== "auto_backup_disabled") {
            await auth.admin.from("nightly_delivery_log" as never).upsert(
              {
                kind: AUTO_BACKUP_KIND,
                report_date: date,
                status: "failed",
                detail: { error: message, via: "manual" },
                updated_at: new Date().toISOString(),
              } as never,
              { onConflict: "kind,report_date" } as never,
            );
          }
          return Response.json(
            {
              error:
                message === "auto_backup_disabled"
                  ? "Auto-backup is turned off for both Telegram and local folder"
                  : message,
            },
            { status: 502 },
          );
        }
      },
    },
  },
});
