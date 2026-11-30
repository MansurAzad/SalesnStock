const productionRef = requiredEnv("PRODUCTION_PROJECT_REF");
const stagingRef = requiredEnv("STAGING_PROJECT_REF");
const productionDatabase = requiredEnv("PRODUCTION_DB_URL");
const stagingDatabase = requiredEnv("STAGING_DB_URL");
const stagingApiUrl = requiredEnv("STAGING_SUPABASE_URL");

if (!/^[a-z0-9]{20}$/.test(productionRef) || !/^[a-z0-9]{20}$/.test(stagingRef)) {
  throw new Error("Production and staging project refs must be valid Supabase refs.");
}
if (productionRef === stagingRef) {
  throw new Error("Refusing to restore into the production Supabase project.");
}

const apiHost = new URL(stagingApiUrl).hostname;
if (apiHost !== `${stagingRef}.supabase.co`) {
  throw new Error("STAGING_SUPABASE_URL does not match STAGING_PROJECT_REF.");
}
if (databaseProjectRef(stagingDatabase) !== stagingRef) {
  throw new Error("STAGING_DB_URL does not match STAGING_PROJECT_REF.");
}
if (databaseProjectRef(productionDatabase) !== productionRef) {
  throw new Error("PRODUCTION_DB_URL does not match PRODUCTION_PROJECT_REF.");
}
if (stagingDatabase === productionDatabase) {
  throw new Error("Refusing to restore into the production database.");
}
console.log(`Restore target verified: isolated project ${stagingRef}.`);

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function databaseProjectRef(connectionString) {
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username);
  const userMatch = username.match(/(?:^|\.)([a-z0-9]{20})$/);
  if (userMatch) return userMatch[1];
  const hostMatch = url.hostname.match(/^(?:db\.)([a-z0-9]{20})\.supabase\.co$/);
  return hostMatch?.[1] ?? null;
}
