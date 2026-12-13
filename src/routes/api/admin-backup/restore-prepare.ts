import { createFileRoute } from "@tanstack/react-router";
import { ADMIN_BACKUPS_BUCKET, orderRestoreParts } from "@/lib/admin-backup";

/**
 * Restore step 1 — Super Admin only. The browser uploads the zip
 * (or Telegram parts) DIRECTLY to the private admin-backups bucket
 * with signed URLs, bypassing the serverless request-body cap.
 * POST { files: [{ name, size, sha256 }] } -> { sessionId, uploads }
 */
export const Route = createFileRoute("/api/admin-backup/restore-prepare")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { requireSuperAdminAdmin, RESTORE_MAX_PARTS, RESTORE_MAX_ZIP_BYTES } =
          await import("@/lib/admin-backup.server");
        const auth = await requireSuperAdminAdmin(request);
        if (auth instanceof Response) return auth;
        const body = (await request.json().catch(() => null)) as {
          files?: { name?: unknown; size?: unknown; sha256?: unknown }[];
        } | null;
        const files = (body?.files ?? []).map((f) => ({
          name: typeof f.name === "string" ? f.name.split("/").pop()! : "",
          size: typeof f.size === "number" ? f.size : 0,
          sha256: typeof f.sha256 === "string" ? f.sha256 : "",
        }));
        if (files.length === 0 || files.length > RESTORE_MAX_PARTS) {
          return Response.json({ error: "Choose a backup .zip or its parts" }, { status: 400 });
        }
        if (files.some((f) => !f.name || f.size <= 0 || !/^[0-9a-f]{64}$/.test(f.sha256))) {
          return Response.json({ error: "Invalid file list" }, { status: 400 });
        }
        const total = files.reduce((a, f) => a + f.size, 0);
        if (total > RESTORE_MAX_ZIP_BYTES) {
          return Response.json(
            { error: "Backup file is larger than the 1GB restore limit" },
            { status: 400 },
          );
        }
        let ordered;
        try {
          ordered = orderRestoreParts(files);
        } catch (e) {
          return Response.json({ error: (e as Error).message }, { status: 400 });
        }
        const sessionId = crypto.randomUUID();
        const uploads = [];
        for (const file of ordered) {
          const path = `restore/${sessionId}/${file.name}`;
          const { data, error } = await auth.admin.storage
            .from(ADMIN_BACKUPS_BUCKET)
            .createSignedUploadUrl(path);
          if (error || !data) {
            return Response.json(
              {
                error: `Could not prepare upload: ${error?.message ?? "unknown"} (is migration 0089 applied?)`,
              },
              { status: 502 },
            );
          }
          uploads.push({ name: file.name, path, token: data.token, sha256: file.sha256 });
        }
        return Response.json({ sessionId, uploads });
      },
    },
  },
});
