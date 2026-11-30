import { readFile, stat } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(requiredEnv("BACKUP_EXTRACT_DIR"));
const expectedProjectRef = requiredEnv("PRODUCTION_PROJECT_REF");
const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
if (manifest.format !== "salesnstock-offsite-backup-v1") {
  throw new Error("Unsupported off-site backup format.");
}
if (manifest.projectRef !== expectedProjectRef) {
  throw new Error("Backup manifest does not match the configured production project.");
}
for (const requiredPath of [
  manifest.database?.publicDump,
  manifest.database?.authUsersDump,
  manifest.database?.authUsersMetadata,
  "storage/buckets.json",
  "storage/objects.json",
]) {
  if (
    !requiredPath ||
    (!requiredPath.startsWith("database/") && !requiredPath.startsWith("storage/"))
  ) {
    throw new Error("Backup manifest contains an invalid artifact path.");
  }
  if (!requiredPath.split("/").every((segment) => segment && segment !== "." && segment !== "..")) {
    throw new Error("Backup manifest contains an unsafe artifact path.");
  }
  const artifact = await stat(path.join(root, requiredPath));
  if (!artifact.isFile() || artifact.size === 0) {
    throw new Error(`Backup artifact is missing or empty: ${requiredPath}`);
  }
}
console.log(`Verified backup manifest for project ${expectedProjectRef}.`);

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}
