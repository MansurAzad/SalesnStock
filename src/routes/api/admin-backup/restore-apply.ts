import { createFileRoute } from "@tanstack/react-router";
import { ADMIN_BACKUPS_BUCKET, validateManifest } from "@/lib/admin-backup";

/**
 * Restore step 3 — Super Admin only, typed RESTORE required.
 * Applies the staged DB restore in one RPC transaction, then
 * re-uploads storage objects (mirror-delete optional). If storage
 * partially fails, the DB stays restored and the same session can
 * retry with { storageOnly: true }.
 * POST { importId, confirmation, mirror?, storageOnly? }
 */
export const Route = createFileRoute("/api/admin-backup/restore-apply")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { requireSuperAdminAdmin, restoreStorageObjects } =
          await import("@/lib/admin-backup.server");
        const auth = await requireSuperAdminAdmin(request);
        if (auth instanceof Response) return auth;
        const body = (await request.json().catch(() => null)) as {
          importId?: unknown;
          confirmation?: unknown;
          mirror?: unknown;
          storageOnly?: unknown;
        } | null;
        const importId = typeof body?.importId === "string" ? body.importId : "";
        const confirmation = typeof body?.confirmation === "string" ? body.confirmation : "";
        const mirror = body?.mirror !== false;
        const storageOnly = body?.storageOnly === true;
        if (!/^[0-9a-f-]{36}$/.test(importId)) {
          return Response.json({ error: "Invalid restore session" }, { status: 400 });
        }
        if (confirmation !== "RESTORE") {
          return Response.json({ error: "Type RESTORE exactly to confirm" }, { status: 400 });
        }
        try {
          const { data: session, error: sessionError } = await auth.admin
            .from("admin_backup_imports" as never)
            .select("id,actor,manifest,status")
            .eq("id", importId)
            .maybeSingle();
          if (sessionError || !session) {
            return Response.json(
              { error: "Restore session not found; upload and validate the backup again" },
              { status: 404 },
            );
          }
          const row = session as unknown as {
            actor: string;
            manifest: Record<string, unknown>;
            status: string;
          };
          if (row.actor !== auth.actor) {
            return Response.json(
              { error: "This restore session belongs to another Super Admin" },
              { status: 403 },
            );
          }
          const restoreMeta = row.manifest["_restore"] as
            | { zipPath?: string | null; zipPaths?: string[] | null }
            | undefined;
          const zipPaths =
            restoreMeta?.zipPaths?.length
              ? restoreMeta.zipPaths
              : restoreMeta?.zipPath
                ? [restoreMeta.zipPath]
                : [];
          const zipPath = zipPaths[0];
          const { _restore, ...manifestRaw } = row.manifest;
          void _restore;
          const { manifest, problems } = validateManifest(manifestRaw);
          if (!manifest || !zipPath) {
            return Response.json(
              { error: `Restore session is damaged: ${problems.join("; ")}` },
              { status: 400 },
            );
          }

          let dbResult: Record<string, unknown> | null = null;
          if (!storageOnly) {
            if (row.status !== "validated") {
              return Response.json(
                { error: "This backup was already applied; upload it again to restore again" },
                { status: 409 },
              );
            }
            // Block before touching anything when Auth accounts the
            // backup references do not exist on this project.
            const ids = new Set<string>();
            for (let offset = 0; ; offset += 1000) {
              const { data: idRows } = await auth.admin
                .from("admin_backup_import_rows" as never)
                .select("table_name,row_data")
                .eq("import_id", importId)
                .in("table_name", ["profiles", "user_roles"])
                .order("id", { ascending: true })
                .range(offset, offset + 999);
              const page = (idRows ?? []) as unknown as {
                table_name: string;
                row_data: Record<string, unknown>;
              }[];
              for (const r of page) {
                const id = r.table_name === "profiles" ? r.row_data["id"] : r.row_data["user_id"];
                if (typeof id === "string") ids.add(id);
              }
              if (page.length < 1000) break;
            }
            const { data: missing, error: missingError } = await auth.admin.rpc(
              "backup_missing_auth_users" as never,
              { _actor: auth.actor, _ids: [...ids] } as never,
            );
            if (missingError) throw new Error(missingError.message);
            const missingIds = (missing ?? []) as string[];
            if (missingIds.length > 0) {
              return Response.json(
                {
                  error: `This backup references ${missingIds.length} login account(s) that do not exist in this Supabase project. Create those Auth users first (passwords are never in a backup), then restore.`,
                  missingAuthUsers: missingIds,
                },
                { status: 409 },
              );
            }
            const { data, error } = await auth.admin.rpc(
              "backup_import_apply" as never,
              {
                _actor: auth.actor,
                _import_id: importId,
                _confirmation: confirmation,
              } as never,
            );
            if (error) throw new Error(error.message);
            dbResult = data as Record<string, unknown>;
          } else if (!["applied", "storage_failed", "storage_done"].includes(row.status)) {
            return Response.json(
              { error: "Database restore has not run yet for this session" },
              { status: 409 },
            );
          }

          // Reassemble from the uploaded parts (H1).
          const chunks: Uint8Array[] = [];
          let zipTotal = 0;
          for (const partPath of zipPaths) {
            const { data: partBlob, error: partError } = await auth.admin.storage
              .from(ADMIN_BACKUPS_BUCKET)
              .download(partPath);
            if (partError || !partBlob) {
              throw new Error("Staged backup file could not be read for the storage phase");
            }
            const bytes = new Uint8Array(await partBlob.arrayBuffer());
            chunks.push(bytes);
            zipTotal += bytes.length;
          }
          const zip = new Uint8Array(zipTotal);
          let zipAt = 0;
          for (const chunk of chunks) {
            zip.set(chunk, zipAt);
            zipAt += chunk.length;
          }
          const storage = await restoreStorageObjects(auth.admin, zip, manifest, { mirror });
          const ok = storage.failures.length === 0;
          await auth.admin
            .from("admin_backup_imports" as never)
            .update({ status: ok ? "storage_done" : "storage_failed" } as never)
            .eq("id", importId);
          if (ok) {
            // Clean the session uploads; the backup file itself is
            // the user's downloaded copy / Telegram parts.
            const folder = zipPath!.split("/").slice(0, 2).join("/");
            const { data: files } = await auth.admin.storage
              .from(ADMIN_BACKUPS_BUCKET)
              .list(folder, { limit: 100 });
            const paths = (files ?? []).map((f) => `${folder}/${f.name}`);
            if (paths.length > 0) {
              await auth.admin.storage.from(ADMIN_BACKUPS_BUCKET).remove(paths);
            }
          }
          return Response.json({ db: dbResult, storage, storageOk: ok });
        } catch (e) {
          console.error("[admin-backup] restore apply failed", (e as Error).message);
          return Response.json({ error: (e as Error).message }, { status: 502 });
        }
      },
    },
  },
});
