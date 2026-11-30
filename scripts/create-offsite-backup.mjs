import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import postgres from "postgres";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = path.resolve(requiredEnv("BACKUP_OUTPUT_DIR"));
const projectRef = requiredEnv("BACKUP_PROJECT_REF");
const supabaseUrl = requiredEnv("SUPABASE_URL");
const serviceRoleKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY");
const databaseUrl = requiredEnv("DB_URL");

if (!/^[a-z0-9]{20}$/.test(projectRef)) {
  throw new Error("BACKUP_PROJECT_REF must be the 20-character Supabase project ref.");
}
if (new URL(supabaseUrl).hostname !== `${projectRef}.supabase.co`) {
  throw new Error("SUPABASE_URL does not match BACKUP_PROJECT_REF.");
}
if (databaseProjectRef(databaseUrl) !== projectRef) {
  throw new Error("DB_URL does not match BACKUP_PROJECT_REF.");
}

await mkdir(outputDir, { recursive: true });
if ((await readdir(outputDir)).length > 0) {
  throw new Error("BACKUP_OUTPUT_DIR must be empty.");
}

const databaseDir = path.join(outputDir, "database");
const storageDir = path.join(outputDir, "storage");
const contextDir = path.join(outputDir, "restore-context");
await Promise.all([
  mkdir(databaseDir, { recursive: true }),
  mkdir(storageDir, { recursive: true }),
  mkdir(contextDir, { recursive: true }),
]);

await pgDump([
  "--format=custom",
  "--no-owner",
  "--schema=public",
  `--file=${path.join(databaseDir, "public.dump")}`,
  databaseUrl,
]);
await pgDump([
  "--format=custom",
  "--data-only",
  "--no-owner",
  "--no-acl",
  "--table=auth.users",
  "--table=auth.identities",
  `--file=${path.join(databaseDir, "auth-users.dump")}`,
  databaseUrl,
]);

const supabase = createClient(supabaseUrl, serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const users = await readAuthUsers(supabase);
await writeFile(path.join(storageDir, "auth-users.json"), JSON.stringify(users));

const { data: buckets, error: bucketError } = await supabase.storage.listBuckets();
if (bucketError) throw new Error(`Could not list Storage buckets: ${bucketError.message}`);
const bucketManifest = [];
const storageObjects = [];
for (const bucket of buckets) {
  const bucketName = safeSegment(bucket.name, "bucket name");
  bucketManifest.push({
    name: bucketName,
    public: Boolean(bucket.public),
    fileSizeLimit: bucket.file_size_limit ?? null,
    allowedMimeTypes: bucket.allowed_mime_types ?? null,
  });
  const bucketDir = path.join(storageDir, bucketName);
  await mkdir(bucketDir, { recursive: true });
  await captureDirectory(supabase, bucket.name, bucketDir, "", storageObjects);
}

const database = postgres(databaseUrl, { max: 1 });
let storageMetadata;
try {
  storageMetadata = await database`
    select bucket_id as bucket, name as path, owner, owner_id as "ownerId",
      created_at as "createdAt", updated_at as "updatedAt",
      last_accessed_at as "lastAccessedAt", metadata, user_metadata as "userMetadata"
    from storage.objects
    where archived_at is null and coalesce(is_delete_marker, false) = false
  `;
} finally {
  await database.end();
}
const metadataByObject = new Map(
  storageMetadata.map((row) => [JSON.stringify([row.bucket, row.path]), row]),
);
for (const object of storageObjects) {
  const metadata = metadataByObject.get(JSON.stringify([object.bucket, object.path]));
  if (!metadata) {
    throw new Error(`Storage metadata is missing for an object in bucket ${object.bucket}.`);
  }
  Object.assign(object, metadata);
}

await writeFile(path.join(storageDir, "buckets.json"), JSON.stringify(bucketManifest, null, 2));
await writeFile(path.join(storageDir, "objects.json"), JSON.stringify(storageObjects));

await Promise.all([
  copyIntoContext("supabase/config.toml"),
  copyIntoContext("vercel.json"),
  copyIntoContext(".env.example"),
  copyIntoContext("README.md"),
]);
await copyDirectory(
  path.join(root, "drizzle", "migrations"),
  path.join(contextDir, "drizzle-migrations"),
);
await writeFile(
  path.join(contextDir, "source-commit.txt"),
  `${process.env.GITHUB_SHA ?? "unknown"}\n`,
);

const manifest = {
  format: "salesnstock-offsite-backup-v1",
  createdAt: new Date().toISOString(),
  projectRef,
  sourceCommit: process.env.GITHUB_SHA ?? "unknown",
  database: {
    publicDump: "database/public.dump",
    authUsersDump: "database/auth-users.dump",
    authUsersMetadata: "storage/auth-users.json",
  },
  storage: {
    buckets: bucketManifest.length,
    objects: storageObjects.length,
  },
  restoreContext: "restore-context/",
  notes: [
    "Database and Auth dumps contain sensitive personal data and password hashes; keep this archive encrypted.",
    "Auth sessions and refresh tokens are not exported. Users must sign in again after restoration.",
    "Supabase dashboard settings and deployment secret values are not exported; see README recovery runbook.",
    "Device-local unsynced operations are not visible to a scheduled server backup; export them from Offline sync.",
  ],
};
await writeFile(path.join(outputDir, "manifest.json"), JSON.stringify(manifest, null, 2));
console.log(
  `Captured public database, ${users.length} Auth users, ${bucketManifest.length} Storage buckets, and ${storageObjects.length} Storage objects.`,
);

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function pgDump(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("pg_dump", args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`pg_dump failed with exit code ${code ?? "unknown"}.`));
    });
  });
}

function databaseProjectRef(connectionString) {
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username);
  const userMatch = username.match(/(?:^|\.)([a-z0-9]{20})$/);
  if (userMatch) return userMatch[1];
  const hostMatch = url.hostname.match(/^db\.([a-z0-9]{20})\.supabase\.co$/);
  return hostMatch?.[1] ?? null;
}

async function readAuthUsers(client) {
  const allUsers = [];
  const perPage = 500;
  for (let page = 1; ; page += 1) {
    const { data, error } = await client.auth.admin.listUsers({ page, perPage });
    if (error) throw new Error(`Could not list Auth users: ${error.message}`);
    allUsers.push(...data.users);
    if (data.users.length < perPage) return allUsers;
  }
}

async function captureDirectory(client, bucket, localRoot, remotePath, objects) {
  const storage = client.storage.from(bucket);
  for (let offset = 0; ; offset += 100) {
    const { data: entries, error } = await storage.list(remotePath, {
      limit: 100,
      offset,
      sortBy: { column: "name", order: "asc" },
    });
    if (error) throw new Error(`Could not list Storage objects in ${bucket}: ${error.message}`);
    for (const entry of entries) {
      const name = safeSegment(entry.name, "Storage object name");
      const objectPath = remotePath ? `${remotePath}/${name}` : name;
      if (!entry.id) {
        await captureDirectory(client, bucket, localRoot, objectPath, objects);
        continue;
      }

      const destination = safeObjectPath(localRoot, objectPath);
      await mkdir(path.dirname(destination), { recursive: true });
      const { data: blob, error: downloadError } = await storage.download(objectPath);
      if (downloadError) {
        throw new Error(
          `Could not download a Storage object from bucket ${bucket} (HTTP ${downloadError.statusCode ?? "unknown"}).`,
        );
      }
      await writeFile(destination, Buffer.from(await blob.arrayBuffer()));
      objects.push({
        bucket,
        path: objectPath,
        contentType: entry.metadata?.mimetype ?? entry.metadata?.contentType ?? null,
        cacheControl: entry.metadata?.cacheControl ?? null,
      });
    }
    if (entries.length < 100) return;
  }
}

function safeSegment(value, label) {
  if (!value || value === "." || value === ".." || value.includes("/") || value.includes("\\")) {
    throw new Error(`Unsafe ${label} in Storage response.`);
  }
  return value;
}

function safeObjectPath(baseDir, objectPath) {
  const segments = objectPath.split("/").map((segment) => safeSegment(segment, "Storage path"));
  const destination = path.resolve(baseDir, ...segments);
  if (!destination.startsWith(`${path.resolve(baseDir)}${path.sep}`)) {
    throw new Error("Storage object path escapes its bucket directory.");
  }
  return destination;
}

async function copyIntoContext(relativePath) {
  const source = path.join(root, relativePath);
  const destination = path.join(contextDir, relativePath.replaceAll("/", path.sep));
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, await readFile(source));
}

async function copyDirectory(source, destination) {
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const sourcePath = path.join(source, entry.name);
    const destinationPath = path.join(destination, entry.name);
    if (entry.isDirectory()) await copyDirectory(sourcePath, destinationPath);
    else if (entry.isFile()) await writeFile(destinationPath, await readFile(sourcePath));
  }
}
