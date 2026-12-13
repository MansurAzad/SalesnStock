import { createFileRoute } from "@tanstack/react-router";
import { dhakaDate } from "@/lib/date";
import { backupFileName } from "@/lib/admin-backup";

/**
 * Complete backup download — Super Admin only.
 * POST /api/admin-backup/export { label? } -> streamed .zip (v2:
 * all 55 tables as NDJSON + every storage object + sha256 manifest).
 * Streamed so large call recordings never sit in server memory;
 * the DB snapshot staging is dropped when the stream ends/aborts.
 */
export const Route = createFileRoute("/api/admin-backup/export")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { requireSuperAdminAdmin, buildBackupZip, dropSnapshot } =
          await import("@/lib/admin-backup.server");
        const auth = await requireSuperAdminAdmin(request);
        if (auth instanceof Response) return auth;
        const body = (await request.json().catch(() => null)) as { label?: unknown } | null;
        const label =
          typeof body?.label === "string" && body.label.trim()
            ? body.label.trim().slice(0, 120)
            : "Complete backup";
        try {
          const { stream, snapshotId } = await buildBackupZip(auth.admin, auth.actor, {
            label,
            backupDate: null,
          });
          const iterator = stream[Symbol.asyncIterator]();
          const readable = new ReadableStream<Uint8Array>({
            async pull(controller) {
              try {
                const next = await iterator.next();
                if (next.done) {
                  controller.close();
                  await dropSnapshot(auth.admin, auth.actor, snapshotId);
                } else {
                  controller.enqueue(next.value);
                }
              } catch (e) {
                controller.error(e);
                await dropSnapshot(auth.admin, auth.actor, snapshotId);
              }
            },
            async cancel() {
              await iterator.return?.(undefined);
              await dropSnapshot(auth.admin, auth.actor, snapshotId);
            },
          });
          return new Response(readable, {
            headers: {
              "Content-Type": "application/zip",
              "Content-Disposition": `attachment; filename="${backupFileName(dhakaDate(new Date()))}"`,
              "Cache-Control": "no-store",
            },
          });
        } catch (e) {
          console.error("[admin-backup] export failed", (e as Error).message);
          return Response.json({ error: (e as Error).message }, { status: 502 });
        }
      },
    },
  },
});
