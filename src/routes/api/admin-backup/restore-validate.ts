import { createFileRoute } from "@tanstack/react-router";
import { createHash } from "node:crypto";
import { ADMIN_BACKUPS_BUCKET, orderRestoreParts } from "@/lib/admin-backup";

/**
 * Restore step 2 — Super Admin only. Downloads the uploaded zip /
 * parts from the admin-backups bucket, verifies per-part sha256,
 * reassembles, fully validates (zip guards, manifest, table +
 * storage sha256, row counts, schema, missing Auth users) and
 * stages rows. Live data is NOT touched. Returns the preview.
 * POST { sessionId, files: [{ name, path, sha256 }] }
 */
export const Route = createFileRoute("/api/admin-backup/restore-validate")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { requireSuperAdminAdmin, validateAndStageRestore } =
          await import("@/lib/admin-backup.server");
        const auth = await requireSuperAdminAdmin(request);
        if (auth instanceof Response) return auth;
        const body = (await request.json().catch(() => null)) as {
          sessionId?: unknown;
          files?: { name?: unknown; path?: unknown; sha256?: unknown }[];
        } | null;
        const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
        const files = (body?.files ?? []).map((f) => ({
          name: typeof f.name === "string" ? f.name : "",
          path: typeof f.path === "string" ? f.path : "",
          sha256: typeof f.sha256 === "string" ? f.sha256 : "",
        }));
        if (!/^[0-9a-f-]{36}$/.test(sessionId) || files.length === 0) {
          return Response.json({ error: "Invalid restore session" }, { status: 400 });
        }
        // Paths must stay inside this session's folder.
        if (
          files.some((f) => !f.path.startsWith(`restore/${sessionId}/`) || f.path.includes(".."))
        ) {
          return Response.json({ error: "Invalid upload path" }, { status: 400 });
        }
        try {
          const ordered = orderRestoreParts(files);
          const chunks: Uint8Array[] = [];
          let total = 0;
          for (const file of ordered) {
            const { data, error } = await auth.admin.storage
              .from(ADMIN_BACKUPS_BUCKET)
              .download(file.path);
            if (error || !data) {
              throw new Error(`Uploaded file ${file.name} could not be read; upload it again`);
            }
            const bytes = new Uint8Array(await data.arrayBuffer());
            const digest = createHash("sha256").update(bytes).digest("hex");
            if (digest !== file.sha256) {
              throw new Error(
                `Checksum mismatch for ${file.name} — the upload was damaged. Upload it again.`,
              );
            }
            chunks.push(bytes);
            total += bytes.length;
          }
          const zip = new Uint8Array(total);
          let at = 0;
          for (const chunk of chunks) {
            zip.set(chunk, at);
            at += chunk.length;
          }
          // Keep the assembled zip for the storage phase of apply.
          const zipPath = `restore/${sessionId}/assembled.zip`;
          const { error: storeError } = await auth.admin.storage
            .from(ADMIN_BACKUPS_BUCKET)
            .upload(zipPath, zip, { upsert: true, contentType: "application/zip" });
          if (storeError) throw new Error(`restore staging store: ${storeError.message}`);
          const preview = await validateAndStageRestore(auth.admin, auth.actor, zip, {
            zipPath,
          });
          return Response.json(preview);
        } catch (e) {
          console.error("[admin-backup] restore validate failed", (e as Error).message);
          return Response.json({ error: (e as Error).message }, { status: 400 });
        }
      },
    },
  },
});
