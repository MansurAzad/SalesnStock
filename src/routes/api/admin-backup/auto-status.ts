import { createFileRoute } from "@tanstack/react-router";
import { ADMIN_BACKUPS_BUCKET } from "@/lib/admin-backup";

/**
 * Nightly auto-backup status + toggles — Super Admin only.
 * GET  -> { settings, last, downloadUrl } (signed URL for the latest
 *         stored auto-backup, used by local-folder auto-save)
 * POST { telegramEnabled?, localEnabled? } -> updated status
 */
export const Route = createFileRoute("/api/admin-backup/auto-status")({
  server: {
    handlers: {
      GET: async ({ request }) => status(request),
      POST: async ({ request }) => {
        const { requireSuperAdminAdmin } = await import("@/lib/admin-backup.server");
        const auth = await requireSuperAdminAdmin(request);
        if (auth instanceof Response) return auth;
        const body = (await request.json().catch(() => null)) as {
          telegramEnabled?: unknown;
          localEnabled?: unknown;
        } | null;
        const update: Record<string, boolean> = {};
        if (typeof body?.telegramEnabled === "boolean") {
          update["auto_backup_telegram_enabled"] = body.telegramEnabled;
        }
        if (typeof body?.localEnabled === "boolean") {
          update["auto_backup_local_enabled"] = body.localEnabled;
        }
        if (Object.keys(update).length === 0) {
          return Response.json({ error: "Nothing to update" }, { status: 400 });
        }
        const { error } = await auth.admin
          .from("app_settings")
          .update(update as never)
          .eq("id", 1);
        if (error) {
          return Response.json(
            { error: `${error.message} (is migration 0089 applied?)` },
            { status: 502 },
          );
        }
        return status(request);
      },
    },
  },
});

async function status(request: Request): Promise<Response> {
  const { requireSuperAdminAdmin, latestAutoBackupStatus } =
    await import("@/lib/admin-backup.server");
  const auth = await requireSuperAdminAdmin(request);
  if (auth instanceof Response) return auth;
  try {
    const result = await latestAutoBackupStatus(auth.admin);
    let downloadUrl: string | null = null;
    const storedPath = result.last?.detail?.["storedPath"];
    const fileName = result.last?.detail?.["fileName"];
    if (typeof storedPath === "string" && result.last?.status === "sent") {
      const { data } = await auth.admin.storage
        .from(ADMIN_BACKUPS_BUCKET)
        .createSignedUrl(
          storedPath,
          3600,
          typeof fileName === "string" ? { download: fileName } : undefined,
        );
      downloadUrl = data?.signedUrl ?? null;
    }
    return Response.json({ ...result, downloadUrl });
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 502 });
  }
}
