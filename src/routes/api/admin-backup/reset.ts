import { createFileRoute } from "@tanstack/react-router";

/**
 * Reset v2 — Super Admin only, typed scope word required.
 * POST { scope: operational|master|factory, confirmation, purgeStorage? }
 * Storage purge is factory-only and explicit; DB reset is one RPC
 * transaction that can never remove the acting Super Admin.
 */
export const Route = createFileRoute("/api/admin-backup/reset")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { requireSuperAdminAdmin, resetDataV2 } = await import("@/lib/admin-backup.server");
        const auth = await requireSuperAdminAdmin(request);
        if (auth instanceof Response) return auth;
        const body = (await request.json().catch(() => null)) as {
          scope?: unknown;
          confirmation?: unknown;
          purgeStorage?: unknown;
        } | null;
        const scope = body?.scope;
        if (scope !== "operational" && scope !== "master" && scope !== "factory") {
          return Response.json({ error: "Invalid reset scope" }, { status: 400 });
        }
        const confirmation = typeof body?.confirmation === "string" ? body.confirmation : "";
        try {
          const result = await resetDataV2(auth.admin, auth.actor, scope, confirmation, {
            purgeStorage: body?.purgeStorage === true,
          });
          return Response.json(result);
        } catch (e) {
          console.error("[admin-backup] reset failed", (e as Error).message);
          return Response.json({ error: (e as Error).message }, { status: 400 });
        }
      },
    },
  },
});
