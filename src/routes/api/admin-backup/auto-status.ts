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
    // Stored auto-backups may be split into .partNNN-of-NNN objects
    // (zip over the Supabase upload cap); sign every part in restore
    // order. Older single-file backups only have storedPath.
    const detailPaths = result.last?.detail?.["storedPaths"];
    const storedPath = result.last?.detail?.["storedPath"];
    const paths =
      Array.isArray(detailPaths) && detailPaths.every((p) => typeof p === "string")
        ? (detailPaths as string[])
        : typeof storedPath === "string"
          ? [storedPath]
          : [];
    const downloadUrls: { fileName: string; url: string }[] = [];
    const legs = result.last?.detail?.["legs"] as { local?: string } | undefined;
    if (result.last?.status === "sent" || legs?.local === "stored") {
      for (const path of paths) {
        const name = path.split("/").pop() ?? path;
        const { data } = await auth.admin.storage
          .from(ADMIN_BACKUPS_BUCKET)
          .createSignedUrl(path, 3600, { download: name });
        if (data?.signedUrl) downloadUrls.push({ fileName: name, url: data.signedUrl });
      }
    }
    return Response.json({
      ...result,
      downloadUrl: downloadUrls[0]?.url ?? null,
      downloadUrls,
    });
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 502 });
  }
}
