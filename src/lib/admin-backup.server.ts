/**
 * SalesnStock 360 backup / restore / reset v2 — server core.
 *
 * Called only from /api/admin-backup/* routes after
 * authenticateSuperAdmin (JWT + user_roles check) with the
 * service-role client. The actor id is passed into every 0089 RPC,
 * which re-checks super_admin in the database (auth.uid() is NULL
 * for service-role calls, so the check must be explicit).
 *
 * Export: one-transaction DB snapshot into staging (0089), then a
 * streamed zip — tables/<table>.ndjson (deflated), every object of
 * the five storage buckets (stored), manifest.json last with
 * per-table/per-object sha256. An object listed in metadata but
 * missing in the bucket (orphan row, e.g. deleted avatar) is
 * recorded in manifest.warnings and skipped — it must not kill the
 * whole backup (live failure 2026-12-13). Any other read error
 * still aborts: a transient failure must fail loudly, never
 * silently omit data.
 *
 * Restore: zip (or Telegram parts) uploaded by the browser straight
 * to the private admin-backups bucket via signed URLs, downloaded
 * here, fully validated (zip guards, manifest, sha256, row counts,
 * schema version, missing Auth users), staged, then applied by one
 * RPC transaction. Storage objects are re-uploaded after the DB
 * commit with per-object results; a storage-only retry is possible
 * from the same session without touching the DB again.
 *
 * Reset: one RPC transaction for the DB; optional storage purge
 * (factory only, explicit opt-in) runs here after it.
 *
 * Auto-backup: nightly 22:00 Dhaka complete backup -> stored in the
 * admin-backups bucket (local-folder source, kept 7 days; split
 * into <=40MB .partNNN-of-NNN objects when the zip exceeds the
 * Supabase project upload cap — see AUTO_BACKUP_STORE_PART_MAX_BYTES)
 * and sent
 * to the configured Telegram chat as one document or <=49MB parts.
 * Idempotent per date via nightly_delivery_log kind 'auto_backup'.
 */
import { createHash, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  ADMIN_BACKUPS_BUCKET,
  AUTO_BACKUP_KEEP_DAYS,
  BACKUP_BUCKETS,
  BACKUP_EXCLUDES,
  BACKUP_FORMAT_V2,
  BACKUP_SCHEMA_VERSION,
  BACKUP_TABLES,
  backupFileName,
  partFileName,
  storedBackupPlan,
  splitPlan,
  validateManifest,
  type BackupManifest,
  type ManifestBucket,
  type ManifestStorageObject,
  isMissingStorageObject,
  type ManifestTable,
  type ManifestWarning,
  type ResetScope,
} from "@/lib/admin-backup";
import {
  extractZipEntry,
  readZipIndex,
  zipStream,
  type ZipWriteEntry,
} from "@/lib/admin-backup-zip.server";

export type Admin = SupabaseClient;

/** Restore caps (honest platform limits, stated in the UI). */
export const RESTORE_MAX_ZIP_BYTES = 1024 * 1024 * 1024; // 1GB reassembled
export const RESTORE_MAX_PARTS = 64;

const PAGE = 1000;
const encoder = new TextEncoder();

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

async function rpc<T>(admin: Admin, name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await admin.rpc(name as never, args as never);
  if (error) throw new Error(`${name}: ${error.message}`);
  return data as T;
}

/* ------------------------------------------------------------ export */

type SnapshotResult = {
  snapshot_id: string;
  counts: Record<string, number>;
  total_rows: number;
  created_at: string;
};

export type StorageObjectRef = {
  bucket: string;
  path: string;
  bytes: number;
  contentType: string | null;
};

/**
 * Recursively list every object in a bucket. Supabase list() returns
 * folders as entries with id === null. A missing bucket is reported
 * as status "missing" (fresh project), any other error throws.
 */
export async function listBucketObjects(
  admin: Admin,
  bucket: string,
): Promise<{ status: "ok" | "missing"; objects: StorageObjectRef[] }> {
  const objects: StorageObjectRef[] = [];
  const walk = async (prefix: string): Promise<"ok" | "missing"> => {
    let offset = 0;
    for (;;) {
      const { data, error } = await admin.storage
        .from(bucket)
        .list(prefix, { limit: PAGE, offset, sortBy: { column: "name", order: "asc" } });
      if (error) {
        if (/not found|does not exist/i.test(error.message)) return "missing";
        throw new Error(`storage list ${bucket}/${prefix}: ${error.message}`);
      }
      const entries = data ?? [];
      for (const entry of entries) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.id === null) {
          const sub = await walk(path);
          if (sub === "missing") return "missing";
        } else {
          const meta = (entry.metadata ?? {}) as { size?: number; mimetype?: string };
          objects.push({
            bucket,
            path,
            bytes: typeof meta.size === "number" ? meta.size : 0,
            contentType: meta.mimetype ?? null,
          });
        }
      }
      if (entries.length < PAGE) return "ok";
      offset += PAGE;
    }
  };
  const status = await walk("");
  return { status, objects: status === "ok" ? objects : [] };
}

async function downloadObject(
  admin: Admin,
  bucket: string,
  path: string,
): Promise<Uint8Array | null> {
  const { data, error } = await admin.storage.from(bucket).download(path);
  if (error || !data) {
    const message = error?.message ?? "no data";
    // Orphan metadata: listed but the object is gone. Caller records
    // a manifest warning and continues with everything that exists.
    if (isMissingStorageObject(message)) return null;
    throw new Error(`storage download ${bucket}/${path}: ${message}`);
  }
  return new Uint8Array(await data.arrayBuffer());
}

/**
 * Build the complete backup zip as a stream. The DB snapshot is one
 * transaction; storage is read afterwards, so an object uploaded in
 * the same seconds may or may not be included (stated in the UI —
 * DB and storage cannot be snapshotted atomically together).
 * `onDone` receives the manifest once the stream finishes.
 */
export async function buildBackupZip(
  admin: Admin,
  actor: string,
  opts: { label: string; backupDate: string | null },
): Promise<{
  stream: AsyncGenerator<Uint8Array>;
  snapshotId: string;
  manifest: () => BackupManifest;
}> {
  const snapshot = await rpc<SnapshotResult>(admin, "backup_snapshot_create", {
    _actor: actor,
  });

  // List storage up front so the manifest bucket summary is known and
  // a listing failure aborts before any bytes are sent.
  const bucketListings: {
    bucket: string;
    status: "ok" | "missing";
    objects: StorageObjectRef[];
  }[] = [];
  for (const bucket of BACKUP_BUCKETS) {
    const listing = await listBucketObjects(admin, bucket);
    bucketListings.push({ bucket, ...listing });
  }

  const manifestTables: ManifestTable[] = [];
  const manifestStorage: ManifestStorageObject[] = [];
  const manifestWarnings: ManifestWarning[] = [];
  let finalManifest: BackupManifest | null = null;

  async function* entries(): AsyncGenerator<ZipWriteEntry> {
    yield {
      name: "README.txt",
      method: 8,
      data: encoder.encode(
        [
          "SalesnStock complete backup (format v2)",
          `Created: ${snapshot.created_at}`,
          `Label: ${opts.label}`,
          "",
          "Restore from Settings -> Backup & Restore (Super Admin).",
          "manifest.json lists every table and storage object with sha256 checksums.",
          "This file contains ALL business data, chat messages and call recordings.",
          "Keep it private. Auth passwords and server secrets are never included.",
          "",
        ].join("\n"),
      ),
    };

    for (const table of BACKUP_TABLES) {
      const hash = createHash("sha256");
      let rows = 0;
      let bytes = 0;
      const tableData = (async function* (): AsyncGenerator<Uint8Array> {
        let offset = 0;
        for (;;) {
          const { data, error } = await admin
            .from("admin_backup_snapshot_rows" as never)
            .select("row_data")
            .eq("snapshot_id", snapshot.snapshot_id)
            .eq("table_name", table)
            .order("id", { ascending: true })
            .range(offset, offset + PAGE - 1);
          if (error) throw new Error(`snapshot read ${table}: ${error.message}`);
          const page = (data ?? []) as unknown as { row_data: unknown }[];
          for (const row of page) {
            const line = encoder.encode(`${JSON.stringify(row.row_data)}\n`);
            hash.update(line);
            rows += 1;
            bytes += line.length;
            yield line;
          }
          if (page.length < PAGE) break;
          offset += PAGE;
        }
      })();
      yield { name: `tables/${table}.ndjson`, method: 8, data: tableData };
      // zipStream fully consumes the entry before asking for the next,
      // so rows/bytes/hash are final here.
      const expected = snapshot.counts[table] ?? 0;
      if (rows !== expected) {
        throw new Error(`Backup aborted: ${table} snapshot has ${expected} rows, streamed ${rows}`);
      }
      manifestTables.push({
        name: table,
        file: `tables/${table}.ndjson`,
        rows,
        bytes,
        sha256: hash.digest("hex"),
      });
    }

    for (const listing of bucketListings) {
      for (const object of listing.objects) {
        const bytes = await downloadObject(admin, object.bucket, object.path);
        if (bytes === null) {
          manifestWarnings.push({
            bucket: object.bucket,
            path: object.path,
            error:
              "Object listed in storage metadata but missing in the bucket (orphan reference — e.g. a deleted avatar file; re-upload or clear the stale reference). Not included in this backup.",
          });
          continue;
        }
        manifestStorage.push({
          bucket: object.bucket,
          path: object.path,
          file: `storage/${object.bucket}/${object.path}`,
          bytes: bytes.length,
          sha256: sha256Hex(bytes),
          contentType: object.contentType,
        });
        yield {
          name: `storage/${object.bucket}/${object.path}`,
          method: 0,
          data: bytes,
        };
      }
    }

    const buckets: ManifestBucket[] = bucketListings.map((listing) => ({
      bucket: listing.bucket,
      status: listing.status,
      objects: manifestStorage.filter((o) => o.bucket === listing.bucket).length,
      bytes: manifestStorage
        .filter((o) => o.bucket === listing.bucket)
        .reduce((a, o) => a + o.bytes, 0),
    }));
    finalManifest = {
      format: BACKUP_FORMAT_V2,
      schemaVersion: BACKUP_SCHEMA_VERSION,
      createdAt: snapshot.created_at,
      label: opts.label,
      backupDate: opts.backupDate,
      tables: manifestTables,
      buckets,
      storage: manifestStorage,
      totalRows: manifestTables.reduce((a, t) => a + t.rows, 0),
      totalStorageObjects: manifestStorage.length,
      totalStorageBytes: manifestStorage.reduce((a, o) => a + o.bytes, 0),
      warnings: manifestWarnings,
      excludes: BACKUP_EXCLUDES,
    };
    yield {
      name: "manifest.json",
      method: 8,
      data: encoder.encode(JSON.stringify(finalManifest, null, 2)),
    };
  }

  return {
    stream: zipStream(entries()),
    snapshotId: snapshot.snapshot_id,
    manifest: () => {
      if (!finalManifest) throw new Error("Backup manifest is not ready yet");
      return finalManifest;
    },
  };
}

export async function dropSnapshot(admin: Admin, actor: string, snapshotId: string): Promise<void> {
  try {
    await rpc(admin, "backup_snapshot_drop", { _actor: actor, _snapshot_id: snapshotId });
  } catch (e) {
    // Staging is pruned within a day by the next snapshot; never fail
    // a completed download because cleanup hiccuped.
    console.error("[admin-backup] snapshot drop failed", (e as Error).message);
  }
}

/** Collect a backup zip in memory (auto-backup: Telegram + bucket). */
export async function buildBackupZipBuffer(
  admin: Admin,
  actor: string,
  opts: { label: string; backupDate: string | null },
): Promise<{ zip: Uint8Array; manifest: BackupManifest; sha256: string }> {
  const { stream, snapshotId, manifest } = await buildBackupZip(admin, actor, opts);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      chunks.push(chunk);
      total += chunk.length;
      if (total > RESTORE_MAX_ZIP_BYTES) {
        throw new Error("Backup exceeds the 1GB auto-backup limit; use manual download instead");
      }
    }
  } finally {
    await dropSnapshot(admin, actor, snapshotId);
  }
  const zip = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    zip.set(chunk, at);
    at += chunk.length;
  }
  return { zip, manifest: manifest(), sha256: sha256Hex(zip) };
}

/* ----------------------------------------------------------- restore */

export type RestorePreview = {
  importId: string;
  label: string;
  createdAt: string;
  schemaVersion: number;
  totalRows: number;
  tables: { name: string; rows: number }[];
  buckets: ManifestBucket[];
  totalStorageObjects: number;
  totalStorageBytes: number;
  /** Profile/role user ids with no Auth account on this project. */
  missingAuthUsers: string[];
  zipBytes: number;
  zipSha256: string;
};

/**
 * Validate a reassembled backup zip and stage its rows. Nothing in
 * the live tables is touched here. Throws with a plain-language
 * reason on any problem; the caller surfaces it to the Super Admin.
 */
export async function validateAndStageRestore(
  admin: Admin,
  actor: string,
  zip: Uint8Array,
  opts: {
    expectedZipSha256?: string | null;
    zipPath?: string | null;
    /** Uploaded part paths in restore order (H1: never re-upload
     *  one assembled object; apply reassembles from these). */
    zipPaths?: string[] | null;
  },
): Promise<RestorePreview> {
  if (zip.length > RESTORE_MAX_ZIP_BYTES) {
    throw new Error(
      `Backup file is ${(zip.length / 1024 / 1024).toFixed(0)}MB; restore supports up to 1GB`,
    );
  }
  const zipSha256 = sha256Hex(zip);
  if (opts.expectedZipSha256 && opts.expectedZipSha256 !== zipSha256) {
    throw new Error("Backup file checksum mismatch — the upload was damaged. Upload it again.");
  }

  const index = readZipIndex(zip);
  const byName = new Map(index.map((e) => [e.name, e]));
  const manifestEntry = byName.get("manifest.json");
  if (!manifestEntry)
    throw new Error("This zip has no manifest.json — not a SalesnStock v2 backup");
  let manifestRaw: unknown;
  try {
    manifestRaw = JSON.parse(new TextDecoder().decode(extractZipEntry(zip, manifestEntry)));
  } catch {
    throw new Error("manifest.json is damaged and cannot be read");
  }
  const { manifest, problems } = validateManifest(manifestRaw);
  if (!manifest) throw new Error(`Invalid backup manifest: ${problems.join("; ")}`);

  // Every zip entry must be accounted for by the manifest (+ README).
  const accounted = new Set<string>(["manifest.json", "README.txt"]);
  for (const t of manifest.tables) accounted.add(t.file);
  for (const o of manifest.storage) accounted.add(o.file);
  for (const entry of index) {
    if (!accounted.has(entry.name)) {
      throw new Error(`Zip contains an unexpected file: ${entry.name}`);
    }
  }

  // Verify every table file: sha256, NDJSON parse, row count.
  const stagedRows = new Map<string, unknown[]>();
  const authUserIds = new Set<string>();
  for (const table of manifest.tables) {
    const entry = byName.get(table.file);
    if (!entry) throw new Error(`Backup is missing ${table.file}`);
    const bytes = extractZipEntry(zip, entry);
    if (sha256Hex(bytes) !== table.sha256) {
      throw new Error(`Checksum mismatch for ${table.file} — the file is damaged`);
    }
    const text = new TextDecoder().decode(bytes);
    const rows: unknown[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        throw new Error(`${table.file} contains a damaged row`);
      }
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        throw new Error(`${table.file} contains a row that is not an object`);
      }
      rows.push(row);
      if (table.name === "profiles") {
        const id = (row as { id?: unknown }).id;
        if (typeof id === "string") authUserIds.add(id);
      }
      if (table.name === "user_roles") {
        const id = (row as { user_id?: unknown }).user_id;
        if (typeof id === "string") authUserIds.add(id);
      }
    }
    if (rows.length !== table.rows) {
      throw new Error(
        `${table.file} row count mismatch: manifest says ${table.rows}, file has ${rows.length}`,
      );
    }
    stagedRows.set(table.name, rows);
  }

  // Verify every storage object checksum before staging anything.
  for (const object of manifest.storage) {
    const entry = byName.get(object.file);
    if (!entry) throw new Error(`Backup is missing storage file ${object.file}`);
    const bytes = extractZipEntry(zip, entry);
    if (bytes.length !== object.bytes || sha256Hex(bytes) !== object.sha256) {
      throw new Error(`Checksum mismatch for ${object.file} — the file is damaged`);
    }
  }

  const missingAuthUsers = await rpc<string[]>(admin, "backup_missing_auth_users", {
    _actor: actor,
    _ids: [...authUserIds],
  });

  const importId = randomUUID();
  const { error: importError } = await admin.from("admin_backup_imports" as never).insert({
    id: importId,
    actor,
    label: manifest.label,
    manifest:
      opts.zipPaths?.length || opts.zipPath
        ? {
            ...manifest,
            _restore: { zipPath: opts.zipPath ?? null, zipPaths: opts.zipPaths ?? null },
          }
        : manifest,
    status: "validated",
  } as never);
  if (importError) throw new Error(`restore staging: ${importError.message}`);

  try {
    for (const table of BACKUP_TABLES) {
      const rows = stagedRows.get(table) ?? [];
      for (let at = 0; at < rows.length; at += 500) {
        const batch = rows.slice(at, at + 500).map((row_data) => ({
          import_id: importId,
          table_name: table,
          row_data,
        }));
        const { error } = await admin
          .from("admin_backup_import_rows" as never)
          .insert(batch as never);
        if (error) throw new Error(`restore staging ${table}: ${error.message}`);
      }
    }
  } catch (e) {
    await admin
      .from("admin_backup_imports" as never)
      .delete()
      .eq("id", importId);
    throw e;
  }

  return {
    importId,
    label: manifest.label,
    createdAt: manifest.createdAt,
    schemaVersion: manifest.schemaVersion,
    totalRows: manifest.totalRows,
    tables: manifest.tables.map((t) => ({ name: t.name, rows: t.rows })),
    buckets: manifest.buckets,
    totalStorageObjects: manifest.totalStorageObjects,
    totalStorageBytes: manifest.totalStorageBytes,
    missingAuthUsers: missingAuthUsers ?? [],
    zipBytes: zip.length,
    zipSha256,
  };
}

export type StorageRestoreResult = {
  uploaded: number;
  deleted: number;
  failures: { bucket: string; path: string; error: string }[];
};

/**
 * Re-upload storage objects from the zip after the DB restore.
 * Upserts every manifest object; when `mirror` is on, objects in a
 * backed-up bucket that are not in the backup are deleted so the
 * bucket matches the backup exactly. Per-object failures are
 * collected, never hidden.
 */
export async function restoreStorageObjects(
  admin: Admin,
  zip: Uint8Array,
  manifest: BackupManifest,
  opts: { mirror: boolean },
): Promise<StorageRestoreResult> {
  const index = readZipIndex(zip);
  const byName = new Map(index.map((e) => [e.name, e]));
  const result: StorageRestoreResult = { uploaded: 0, deleted: 0, failures: [] };

  for (const object of manifest.storage) {
    try {
      const entry = byName.get(object.file);
      if (!entry) throw new Error("missing from zip");
      const bytes = extractZipEntry(zip, entry);
      const { error } = await admin.storage.from(object.bucket).upload(object.path, bytes, {
        upsert: true,
        contentType: object.contentType ?? "application/octet-stream",
      });
      if (error) throw new Error(error.message);
      result.uploaded += 1;
    } catch (e) {
      result.failures.push({
        bucket: object.bucket,
        path: object.path,
        error: (e as Error).message,
      });
    }
  }

  if (opts.mirror) {
    for (const bucketInfo of manifest.buckets) {
      if (bucketInfo.status !== "ok") continue;
      const keep = new Set(
        manifest.storage.filter((o) => o.bucket === bucketInfo.bucket).map((o) => o.path),
      );
      try {
        const listing = await listBucketObjects(admin, bucketInfo.bucket);
        const extra = listing.objects.filter((o) => !keep.has(o.path)).map((o) => o.path);
        for (let at = 0; at < extra.length; at += 100) {
          const batch = extra.slice(at, at + 100);
          const { error } = await admin.storage.from(bucketInfo.bucket).remove(batch);
          if (error) throw new Error(error.message);
          result.deleted += batch.length;
        }
      } catch (e) {
        result.failures.push({
          bucket: bucketInfo.bucket,
          path: "(mirror delete)",
          error: (e as Error).message,
        });
      }
    }
  }
  return result;
}

/* ------------------------------------------------------------- reset */

export async function purgeStorageBuckets(
  admin: Admin,
  buckets: readonly string[],
): Promise<{ deleted: number; failures: { bucket: string; error: string }[] }> {
  let deleted = 0;
  const failures: { bucket: string; error: string }[] = [];
  for (const bucket of buckets) {
    try {
      const listing = await listBucketObjects(admin, bucket);
      const paths = listing.objects.map((o) => o.path);
      for (let at = 0; at < paths.length; at += 100) {
        const batch = paths.slice(at, at + 100);
        const { error } = await admin.storage.from(bucket).remove(batch);
        if (error) throw new Error(error.message);
        deleted += batch.length;
      }
    } catch (e) {
      failures.push({ bucket, error: (e as Error).message });
    }
  }
  return { deleted, failures };
}

export async function resetDataV2(
  admin: Admin,
  actor: string,
  scope: ResetScope,
  confirmation: string,
  opts: { purgeStorage: boolean },
): Promise<Record<string, unknown>> {
  if (opts.purgeStorage && scope !== "factory") {
    throw new Error("Storage files can only be purged with a factory reset");
  }
  const result = await rpc<Record<string, unknown>>(admin, "reset_admin_data_v2", {
    _actor: actor,
    _scope: scope,
    _confirmation: confirmation,
  });
  if (opts.purgeStorage) {
    const purge = await purgeStorageBuckets(admin, BACKUP_BUCKETS);
    result["storagePurged"] = purge.deleted;
    result["storageFailures"] = purge.failures;
  }
  return result;
}

/* ------------------------------------------------------- auto-backup */

export type AutoBackupSettings = {
  telegramEnabled: boolean;
  localEnabled: boolean;
  telegramChatId: string | null;
  telegramTokenSet: boolean;
};

export async function readAutoBackupSettings(admin: Admin): Promise<AutoBackupSettings> {
  const { data, error } = await admin
    .from("app_settings")
    .select(
      "nightly_telegram_chat_id,auto_backup_telegram_enabled,auto_backup_local_enabled" as never,
    )
    .eq("id", 1)
    .maybeSingle();
  if (error) {
    throw new Error(`auto-backup settings: ${error.message} (is migration 0089 applied?)`);
  }
  const row = (data ?? {}) as unknown as Record<string, unknown>;
  return {
    telegramEnabled: row["auto_backup_telegram_enabled"] !== false,
    localEnabled: row["auto_backup_local_enabled"] !== false,
    telegramChatId:
      typeof row["nightly_telegram_chat_id"] === "string" && row["nightly_telegram_chat_id"]
        ? (row["nightly_telegram_chat_id"] as string)
        : null,
    telegramTokenSet: Boolean(process.env["TELEGRAM_BOT_TOKEN"]),
  };
}

async function findSuperAdminActor(admin: Admin): Promise<string> {
  const { data, error } = await admin
    .from("user_roles")
    .select("user_id")
    .eq("role", "super_admin" as never)
    .limit(1);
  if (error) throw new Error(`super admin lookup: ${error.message}`);
  const actor = (data ?? [])[0]?.user_id as string | undefined;
  if (!actor) throw new Error("No Super Admin account exists; auto-backup cannot run");
  return actor;
}

export type TelegramSendResult = { parts: number; bytes: number };

/**
 * Send the backup zip to Telegram as one document, or split into
 * <=49MB parts (Bot API limit 50MB) named .partNNN-of-NNN with
 * per-part sha256 in the caption. Restore accepts the parts and
 * reassembles them in order.
 */
export async function sendBackupToTelegram(
  zip: Uint8Array,
  opts: {
    token: string;
    chatId: string;
    fileName: string;
    date: string;
    zipSha256: string;
    fetchFn?: typeof fetch;
  },
): Promise<TelegramSendResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const plan = splitPlan(zip.length);
  for (const part of plan) {
    const chunk = zip.subarray(part.start, part.end);
    const name =
      plan.length === 1 ? opts.fileName : partFileName(opts.fileName, part.index, part.total);
    const caption =
      plan.length === 1
        ? `SalesnStock complete backup ${opts.date}\nsha256: ${opts.zipSha256}\nContains ALL business data — keep private, admin chat only.`
        : `SalesnStock complete backup ${opts.date} — part ${part.index}/${part.total}\npart sha256: ${sha256Hex(chunk)}\nfull file sha256: ${opts.zipSha256}\nDownload all ${part.total} parts; restore accepts them together. Contains ALL business data — keep private.`;
    const form = new FormData();
    form.append("chat_id", opts.chatId);
    form.append("caption", caption);
    form.append("document", new Blob([chunk as BlobPart], { type: "application/zip" }), name);
    const response = await fetchFn(
      `https://api.telegram.org/bot${encodeURIComponent(opts.token)}/sendDocument`,
      { method: "POST", body: form },
    );
    if (!response.ok) {
      throw new Error(`Telegram sendDocument failed (HTTP ${response.status}) for ${name}`);
    }
    const body = (await response.json().catch(() => null)) as { ok?: boolean } | null;
    if (body && body.ok === false) {
      throw new Error(`Telegram rejected ${name}`);
    }
  }
  return { parts: plan.length, bytes: zip.length };
}

export type AutoBackupResult = {
  date: string;
  fileName: string;
  bytes: number;
  sha256: string;
  totalRows: number;
  storageObjects: number;
  telegram: "sent" | "disabled" | "failed";
  telegramParts: number;
  telegramError?: string;
  localError?: string;
  legs: { local: string; telegram: string };
  /** First stored object (the whole zip when storedParts is 1). */
  storedPath: string;
  /** Every stored object in restore order (parts when split). */
  storedPaths: string[];
  storedParts: number;
  pruned: number;
  /** Orphan storage objects skipped (see manifest.warnings). */
  warningCount: number;
  warnings: ManifestWarning[];
};

/**
 * Store the auto-backup zip in the admin-backups bucket, split into
 * parts under the Supabase project upload cap when needed (the
 * 2026-12-20 failure: one >50MB object, "The object exceeded the
 * maximum allowed size"). Part names match the Telegram/restore
 * convention, so the local-folder copies restore as-is. Stale
 * objects from an earlier, larger attempt for the same date are
 * removed after a successful store so the folder never mixes two
 * backups. Throws on the first failed part; a retry upserts the
 * same names.
 */
export async function storeAutoBackupZip(
  admin: Admin,
  date: string,
  fileName: string,
  zip: Uint8Array,
  maxPartBytes?: number,
): Promise<{ storedPath: string; storedPaths: string[]; storedParts: number }> {
  const plan = storedBackupPlan(fileName, zip.length, maxPartBytes);
  const storedPaths: string[] = [];
  for (const part of plan) {
    const path = `auto/${date}/${part.name}`;
    const { error } = await admin.storage
      .from(ADMIN_BACKUPS_BUCKET)
      .upload(path, zip.subarray(part.start, part.end), {
        upsert: true,
        contentType: "application/zip",
      });
    if (error) {
      throw new Error(
        `auto-backup store: ${error.message} (part ${part.index}/${part.total}, ${part.end - part.start} bytes; is migration 0100 applied?)`,
      );
    }
    storedPaths.push(path);
  }
  // Remove stale objects for this date that are not part of this
  // store (e.g. extra parts from a previous larger attempt).
  try {
    const { data: existing } = await admin.storage
      .from(ADMIN_BACKUPS_BUCKET)
      .list(`auto/${date}`, { limit: 100 });
    const keep = new Set(plan.map((part) => part.name));
    const stale = (existing ?? [])
      .filter((entry) => entry.id !== null && !keep.has(entry.name))
      .map((entry) => `auto/${date}/${entry.name}`);
    if (stale.length > 0) {
      await admin.storage.from(ADMIN_BACKUPS_BUCKET).remove(stale);
    }
  } catch (e) {
    console.error("[admin-backup] stale auto-backup cleanup failed", (e as Error).message);
  }
  return { storedPath: storedPaths[0]!, storedPaths, storedParts: plan.length };
}

/**
 * One nightly auto-backup: build the complete zip, store it in the
 * private admin-backups bucket (the local-folder auto-save source;
 * a PWA cannot write to a folder while closed, so the file reaches
 * the folder on next app open), prune copies older than 7 days, and
 * send it to Telegram when enabled. Throws on failure so the
 * delivery marker records 'failed' and catch-up retries.
 */
export async function runAutoBackup(
  admin: Admin,
  date: string,
  opts?: { fetchFn?: typeof fetch },
): Promise<AutoBackupResult> {
  const settings = await readAutoBackupSettings(admin);
  if (!settings.telegramEnabled && !settings.localEnabled) {
    throw new Error("auto_backup_disabled");
  }
  // H5: legs are decoupled — a Telegram config/send failure must
  // never block the local store, and vice versa. Each leg reports
  // its own outcome in `legs`; the caller marks the delivery row
  // failed (retryable) when any enabled leg failed.
  let telegramError: string | undefined;
  if (settings.telegramEnabled) {
    if (!settings.telegramTokenSet) {
      telegramError = "TELEGRAM_BOT_TOKEN is not set on the server";
    } else if (!settings.telegramChatId) {
      telegramError = "Telegram chat id is not set in Settings (Nightly summary)";
    }
  }
  const actor = await findSuperAdminActor(admin);
  const fileName = backupFileName(date);
  const { zip, manifest, sha256 } = await buildBackupZipBuffer(admin, actor, {
    label: `Nightly auto-backup ${date}`,
    backupDate: date,
  });

  let storedPath = "";
  let storedPaths: string[] = [];
  let storedParts = 0;
  let localError: string | undefined;
  if (settings.localEnabled) {
    try {
      ({ storedPath, storedPaths, storedParts } = await storeAutoBackupZip(
        admin,
        date,
        fileName,
        zip,
      ));
    } catch (e) {
      localError = (e as Error).message;
    }
  }

  // Prune stored auto-backups older than the keep window.
  let pruned = 0;
  try {
    const { data: folders } = await admin.storage
      .from(ADMIN_BACKUPS_BUCKET)
      .list("auto", { limit: 100 });
    const cutoff = new Date(`${date}T00:00:00Z`);
    cutoff.setUTCDate(cutoff.getUTCDate() - AUTO_BACKUP_KEEP_DAYS);
    for (const folder of folders ?? []) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(folder.name)) continue;
      if (new Date(`${folder.name}T00:00:00Z`) >= cutoff) continue;
      const listing = await listBucketObjects(admin, ADMIN_BACKUPS_BUCKET).catch(() => null);
      const paths = (listing?.objects ?? [])
        .filter((o) => o.path.startsWith(`auto/${folder.name}/`))
        .map((o) => o.path);
      if (paths.length > 0) {
        const { error } = await admin.storage.from(ADMIN_BACKUPS_BUCKET).remove(paths);
        if (!error) pruned += paths.length;
      }
    }
  } catch (e) {
    console.error("[admin-backup] auto-backup prune failed", (e as Error).message);
  }

  let telegram: "sent" | "disabled" | "failed" = settings.telegramEnabled ? "failed" : "disabled";
  let telegramParts = 0;
  if (settings.telegramEnabled && !telegramError) {
    try {
      const sent = await sendBackupToTelegram(zip, {
        token: process.env["TELEGRAM_BOT_TOKEN"]!,
        chatId: settings.telegramChatId!,
        fileName,
        date,
        zipSha256: sha256,
        ...(opts?.fetchFn ? { fetchFn: opts.fetchFn } : {}),
      });
      telegram = "sent";
      telegramParts = sent.parts;
    } catch (e) {
      telegramError = (e as Error).message;
    }
  }
  if (localError && telegram !== "sent") {
    throw new Error(
      `auto-backup failed: local: ${localError}` +
        (telegramError ? `; telegram: ${telegramError}` : ""),
    );
  }

  return {
    date,
    fileName,
    bytes: zip.length,
    sha256,
    totalRows: manifest.totalRows,
    storageObjects: manifest.totalStorageObjects,
    telegram,
    telegramParts,
    storedPath,
    storedPaths,
    storedParts,
    pruned,
    ...(telegramError ? { telegramError } : {}),
    ...(localError ? { localError } : {}),
    legs: {
      local: !settings.localEnabled ? "disabled" : localError ? "failed" : "stored",
      telegram,
    },
    warningCount: manifest.warnings?.length ?? 0,
    warnings: (manifest.warnings ?? []).slice(0, 20),
  };
}

export async function latestAutoBackupStatus(admin: Admin): Promise<{
  settings: AutoBackupSettings;
  last: {
    date: string;
    status: string;
    detail: Record<string, unknown> | null;
    updatedAt: string;
  } | null;
}> {
  const settings = await readAutoBackupSettings(admin);
  const { data, error } = await admin
    .from("nightly_delivery_log" as never)
    .select("report_date,status,detail,updated_at")
    .eq("kind", "auto_backup")
    // Most recent activity, not highest date: a manual run today
    // must not be hidden behind an older claimed catch-up row.
    .order("updated_at", { ascending: false })
    .limit(1);
  if (error) throw new Error(`auto-backup status: ${error.message}`);
  const row = ((data ?? []) as unknown as Record<string, unknown>[])[0];
  const { effectiveMarkerStatus } = await import("@/lib/nightly-catchup");
  return {
    settings,
    last: row
      ? {
          date: row["report_date"] as string,
          status: effectiveMarkerStatus(
            {
              status: row["status"] as "claimed" | "sent" | "failed",
              updated_at: row["updated_at"] as string,
            },
            new Date(),
          ),
          detail: (row["detail"] as Record<string, unknown> | null) ?? null,
          updatedAt: row["updated_at"] as string,
        }
      : null,
  };
}

/** Route helper: Super Admin JWT + service-role client, fail closed. */
export async function requireSuperAdminAdmin(
  request: Request,
): Promise<{ actor: string; admin: Admin } | Response> {
  const { authenticateSuperAdmin } = await import("@/lib/nightly-admin-auth.server");
  const actor = await authenticateSuperAdmin(request);
  if (actor instanceof Response) return actor;
  const { adminClient } = await import("@/lib/push-server.server");
  const { admin, problem } = await adminClient();
  if (!admin) {
    console.error("[admin-backup] server client unavailable:", problem);
    return Response.json({ error: problem ?? "Server not configured" }, { status: 500 });
  }
  return { actor, admin };
}
