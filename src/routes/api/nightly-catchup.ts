import { createFileRoute } from "@tanstack/react-router";

/**
 * Nightly catch-up — called by the app on open (and every few
 * minutes while open). If the 22:00 Telegram summary or the 23:00
 * branch reports were missed (cron failure, phone off, whatever),
 * the overdue day's accounts are sent/generated immediately, once,
 * guarded by the nightly_delivery_log marker (0088). See
 * src/lib/nightly-catchup.server.ts.
 *
 * Any signed-in user may trigger report generation (files remain
 * RLS-scoped; managers then auto-save to their local folder on the
 * same open). The Telegram/email summary leg only runs when the
 * caller is super_admin / owner / dealer_admin.
 */
export const Route = createFileRoute("/api/nightly-catchup")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { authenticateAnyUser } = await import("@/lib/nightly-admin-auth.server");
        const auth = await authenticateAnyUser(request);
        if (auth instanceof Response) return auth;

        const { adminClient } = await import("@/lib/push-server.server");
        const { admin, problem } = await adminClient();
        if (!admin) {
          console.error("[nightly-catchup] server client unavailable:", problem);
          return Response.json({ error: problem ?? "Server not configured" }, { status: 500 });
        }
        const canTriggerSummary = auth.roles.some((r) =>
          ["super_admin", "owner", "dealer_admin"].includes(r),
        );
        try {
          const { runNightlyCatchup } = await import("@/lib/nightly-catchup.server");
          const result = await runNightlyCatchup(admin, {
            canTriggerSummary,
            // The auto-backup file contains ALL business data: only a
            // Super Admin opening the app may trigger a missed backup.
            canTriggerBackup: auth.roles.includes("super_admin"),
          });
          if (result.errors.length > 0) {
            console.error("[nightly-catchup] errors", result.errors);
          }
          return Response.json(result);
        } catch (e) {
          console.error("[nightly-catchup] failed", (e as Error).message);
          return Response.json({ error: "Catch-up failed" }, { status: 502 });
        }
      },
    },
  },
});
