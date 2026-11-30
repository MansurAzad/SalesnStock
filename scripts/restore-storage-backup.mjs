import { readFile } from "node:fs/promises";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import postgres from "postgres";

const root = path.resolve(requiredEnv("BACKUP_EXTRACT_DIR"));
const projectRef = requiredEnv("STAGING_PROJECT_REF");
const supabaseUrl = requiredEnv("STAGING_SUPABASE_URL");
const serviceRoleKey = requiredEnv("STAGING_SERVICE_ROLE_KEY");
if (new URL(supabaseUrl).hostname !== `${projectRef}.supabase.co`) {
  throw new Error("STAGING_SUPABASE_URL does not match STAGING_PROJECT_REF.");
}

const client = createClient(supabaseUrl, serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const buckets = JSON.parse(await readFile(path.join(root, "storage", "buckets.json"), "utf8"));
const objects = JSON.parse(await readFile(path.join(root, "storage", "objects.json"), "utf8"));
if (!Array.isArray(buckets) || !Array.isArray(objects)) {
  throw new Error("Storage backup metadata is invalid.");
}
for (const bucket of buckets) safeSegment(bucket.name);
const expectedBuckets = new Map(buckets.map((bucket) => [bucket.name, bucket]));
const { data: existingBuckets, error: listError } = await client.storage.listBuckets();
if (listError) throw new Error(`Could not list staging Storage buckets: ${listError.message}`);

for (const bucket of existingBuckets) {
  await clearBucket(client, bucket.name);
  if (!expectedBuckets.has(bucket.name)) {
    const { error } = await client.storage.deleteBucket(bucket.name);
    if (error) throw new Error(`Could not delete staging bucket ${bucket.name}: ${error.message}`);
  }
}

for (const bucket of buckets) {
  const options = {
    public: bucket.public,
    fileSizeLimit: bucket.fileSizeLimit ?? undefined,
    allowedMimeTypes: bucket.allowedMimeTypes ?? undefined,
  };
  const exists = existingBuckets.some((existing) => existing.name === bucket.name);
  const result = exists
    ? await client.storage.updateBucket(bucket.name, options)
    : await client.storage.createBucket(bucket.name, options);
  if (result.error) {
    throw new Error(`Could not prepare staging bucket ${bucket.name}: ${result.error.message}`);
  }
}

for (const object of objects) {
  const bucketName = safeSegment(object.bucket);
  if (!expectedBuckets.has(bucketName)) {
    throw new Error(`Storage object references an unknown bucket: ${bucketName}`);
  }
  const source = safeObjectPath(path.join(root, "storage", bucketName), object.path);
  const body = await readFile(source);
  const { error } = await client.storage.from(bucketName).upload(object.path, body, {
    upsert: true,
    contentType: object.contentType ?? "application/octet-stream",
    cacheControl: object.cacheControl ?? "3600",
  });
  if (error) {
    throw new Error(
      `Could not restore a Storage object in bucket ${bucketName} (HTTP ${error.statusCode ?? "unknown"}).`,
    );
  }
}
const database = postgres(requiredEnv("STAGING_DB_URL"), { max: 1 });
try {
  for (const object of objects) {
    const bucketName = safeSegment(object.bucket);
    const [updated] = await database`
      update storage.objects
      set owner = ${object.owner ?? null},
          owner_id = ${object.ownerId ?? null},
          created_at = ${object.createdAt},
          updated_at = ${object.updatedAt},
          last_accessed_at = ${object.lastAccessedAt},
          metadata = ${database.json(object.metadata ?? {})},
          user_metadata = ${database.json(object.userMetadata ?? {})}
      where bucket_id = ${bucketName}
        and name = ${object.path}
        and archived_at is null
      returning id
    `;
    if (!updated) {
      throw new Error(`Could not restore Storage metadata in bucket ${bucketName}.`);
    }
  }
} finally {
  await database.end();
}
console.log(`Restored ${buckets.length} buckets and ${objects.length} Storage objects to staging.`);

async function clearBucket(client, bucketName) {
  const storage = client.storage.from(bucketName);
  const paths = [];
  await listDirectory(storage, "", paths);
  if (paths.length === 0) return;
  for (let start = 0; start < paths.length; start += 100) {
    const { error } = await storage.remove(paths.slice(start, start + 100));
    if (error) throw new Error(`Could not clear staging bucket ${bucketName}: ${error.message}`);
  }
}

async function listDirectory(storage, directory, paths) {
  for (let offset = 0; ; offset += 100) {
    const { data, error } = await storage.list(directory, {
      limit: 100,
      offset,
      sortBy: { column: "name", order: "asc" },
    });
    if (error) throw new Error(`Could not enumerate staging Storage: ${error.message}`);
    for (const entry of data) {
      const name = safeSegment(entry.name);
      const objectPath = directory ? `${directory}/${name}` : name;
      if (entry.id) paths.push(objectPath);
      else await listDirectory(storage, objectPath, paths);
    }
    if (data.length < 100) return;
  }
}

function safeObjectPath(baseDir, objectPath) {
  const segments = objectPath.split("/").map(safeSegment);
  const destination = path.resolve(baseDir, ...segments);
  if (!destination.startsWith(`${path.resolve(baseDir)}${path.sep}`)) {
    throw new Error("Storage object path escapes its bucket directory.");
  }
  return destination;
}

function safeSegment(value) {
  if (!value || value === "." || value === ".." || value.includes("/") || value.includes("\\")) {
    throw new Error("Unsafe Storage path in backup.");
  }
  return value;
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}
