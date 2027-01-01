/**
 * SalesnStock 360 backup / restore / reset — v2 pure core.
 *
 * Client-safe (no node imports): the table allowlist, storage buckets,
 * reset scopes, manifest shape + validation, Telegram part splitting
 * and the auto-backup schedule live here so the Settings UI, the
 * server routes and the tests all share ONE definition. The server
 * half (zip, snapshot RPC, storage transfer) is admin-backup.server.ts;
 * the database half is migration 0089 (extended by 0092-0124), whose allowlist must match
 * BACKUP_TABLES below (a completeness test parses every migration's
 * CREATE TABLE and fails if a public table is unclassified).
 *
 * Coverage promise: every public application table except the ones in
 * EXCLUDED_TABLES (documented there), plus every object in the five
 * storage buckets. That includes the six LEGACY_LIVE_ONLY_TABLES
 * found on the production database in 2026-12: no migration creates
 * them and no app code uses them, but they may hold historical rows,
 * so they are backed up (and reset) like any other data table. On a
 * fresh database they do not exist and snapshot/restore/reset treat
 * them as empty (migration 0097). NOT included, by design and stated in the UI:
 * Supabase Auth accounts/passwords, server secrets/env, and offline
 * operations still queued on a device that has not synced.
 */

export const BACKUP_FORMAT_V2 = "salesnstock-full-backup-v2";
export const BACKUP_FORMAT_V1 = "salesnstock-full-backup-v1";
/** Highest migration the backup format understands (0124). */
export const BACKUP_SCHEMA_VERSION = 127;
/** Private bucket holding restore uploads + nightly auto-backups. */
export const ADMIN_BACKUPS_BUCKET = "admin-backups";

/**
 * All 138 application tables in FK-safe INSERT order (parents first).
 * brand_bank_accounts precedes policy_claims (claim bank_account_id FK).
 * sr_commission_payouts precedes sr_commission_accruals (payout_id FK).
 * Restore inserts in this order; reset deletes in reverse order.
 * chat_messages.reply_to is a self-FK handled two-pass by 0089.
 * The six legacy live-only tables are appended last: their exact FKs
 * are unknown, so every known parent is inserted before them.
 */
export const BACKUP_TABLES = [
  "app_settings",
  "branches",
  "finance_partners",
  "suppliers",
  "profiles",
  "user_roles",
  "retailers",
  "sr_profiles",
  "sr_brands",
  "retailer_sr_assignments",
  "products",
  "employees",
  "customers",
  "inventory_items",
  "purchases",
  "purchase_items",
  "purchase_orders",
  "purchase_order_items",
  "purchase_order_receipts",
  "purchase_order_receipt_items",
  "purchase_payments",
  "sales",
  "sale_items",
  "installment_plans",
  "installments",
  "finance_cases",
  "finance_partner_ledger",
  "stock_transfers",
  "transfer_items",
  "inventory_movements",
  "expenses",
  "transactions",
  "supplier_account_entries",
  "supplier_entry_allocations",
  "retailer_collections",
  "retailer_collection_allocations",
  "retailer_ledger",
  "retailer_write_offs",
  "retailer_write_off_allocations",
  "customer_collections",
  "customer_collection_allocations",
  "customer_due_followups",
  "customer_due_obligations",
  "policy_master",
  "brand_bank_accounts",
  "policy_claims",
  "policy_accruals",
  "policy_settlements",
  "policy_income_recognitions",
  "sr_commission_payouts",
  "sr_commission_accruals",
  "sr_collection_targets",
  "accessory_stock",
  "accessory_movements",
  "stock_counts",
  "stock_count_lines",
  "attendance",
  "employee_payroll",
  "daily_cash_records",
  "device_warranties",
  "service_cases",
  "service_case_events",
  "due_reminder_preferences",
  "due_reminder_consent_events",
  "due_reminders",
  "due_reminder_attempts",
  "due_follow_ups",
  "offline_ops",
  "audit_logs",
  "chat_conversations",
  "chat_participants",
  "chat_messages",
  "chat_message_deliveries",
  "chat_presence",
  "chat_calls",
  "call_recordings",
  "push_subscriptions",
  "nightly_reports",
  "nightly_delivery_log",
  "chart_of_accounts",
  "capital_entries",
  "fixed_assets",
  "loans",
  "loan_payments",
  "bank_accounts",
  "bank_reconciliations",
  "journal_entries",
  "journal_lines",
  // 0112 internal transfer ledger (obligations/lines/settlements/
  // allocations; every FK parent above).
  "internal_transfer_obligations",
  "internal_transfer_lines",
  "internal_transfer_settlements",
  "internal_transfer_allocations",
  // 0114 price list (product_prices after products; claims after
  // policy_accruals; lines after claims).
  "product_prices",
  "price_protection_claims",
  "price_protection_lines",
  // 0116 DOA/warranty claims (claims after every FK parent above;
  // events after claims).
  "device_claims",
  "device_claim_events",
  // 0117 sales orders (orders after assignments/retailers;
  // lines after orders/products; challans after orders/sales;
  // allocations after lines/items/challans; events last).
  "sales_orders",
  "sales_order_lines",
  "sales_order_challans",
  "sales_order_allocations",
  "sales_order_events",
  // 0118 SR field (routes after profiles; stops after
  // routes/retailers/assignments; workdays after profiles;
  // visits after orders/collections; points after workdays/
  // visits; targets after profiles).
  "sr_routes",
  "sr_route_stops",
  "sr_workdays",
  "sr_visits",
  "sr_location_points",
  "sr_field_targets",
  // 0119 bank/MFS reconciliation (accounts after branches/
  // bank_accounts/brand_bank_accounts; imports/lines after
  // accounts; matches after lines/journal_entries).
  "bank_statement_accounts",
  "bank_statement_imports",
  "bank_statement_lines",
  "bank_recon_matches",
  // 0121 VAT / Mushak (rates/entries/notes; notes after
  // entries for the original_entry_id FK).
  "vat_rates",
  "vat_entries",
  "vat_notes",
  // 0122 WhatsApp centre (templates/opt-outs before queue
  // for the template_id FK).
  "whatsapp_templates",
  "whatsapp_opt_outs",
  "whatsapp_queue",
  // 0123 SIM/spare/bin/import (locations before items/assignments;
  // items before movements; stocktakes before lines; batches
  // before rows).
  "stock_locations",
  "sim_spare_items",
  "sim_spare_movements",
  "stock_bin_assignments",
  "bin_stocktakes",
  "bin_stocktake_lines",
  "import_batches",
  "import_batch_rows",
  // 0124 payroll + retailer portal.
  "employee_salary_structures",
  "employee_advances",
  "payroll_runs",
  "payroll_lines",
  "retailer_portal_tokens",
  "retailer_portal_access_log",
  // 0127 SR consignment (issues before lines/sales/settlements;
  // settlements before deposits/liabilities/events).
  "sr_consignment_issues",
  "sr_consignment_lines",
  "sr_consignment_sales",
  "sr_consignment_settlements",
  "sr_consignment_deposits",
  "sr_liabilities",
  "sr_consignment_events",
  "sr_commission_chart",
  // Legacy live-only tables (see LEGACY_LIVE_ONLY_TABLES below).
  "transfers",
  "employee_attendance",
  "salary_payments",
  "daily_cash",
  "chat_conversation_members",
  "chat_call_signals",
] as const;

export type BackupTable = (typeof BACKUP_TABLES)[number];

/** Migration that introduced each post-0089 table. A backup whose
 *  schemaVersion predates a table legitimately does not list it;
 *  restore treats the missing table as empty (H2). */
export const BACKUP_TABLE_SINCE: Record<string, number> = {
  retailers: 92,
  sr_profiles: 92,
  sr_brands: 92,
  retailer_sr_assignments: 92,
  retailer_collections: 93,
  retailer_collection_allocations: 93,
  retailer_ledger: 93,
  sr_commission_accruals: 93,
  supplier_account_entries: 94,
  supplier_entry_allocations: 94,
  accessory_stock: 95,
  accessory_movements: 95,
  stock_counts: 95,
  stock_count_lines: 95,
  sr_collection_targets: 95,
  sr_commission_payouts: 95,
  chart_of_accounts: 97,
  capital_entries: 97,
  fixed_assets: 97,
  loans: 97,
  loan_payments: 97,
  bank_accounts: 97,
  bank_reconciliations: 97,
  journal_entries: 97,
  journal_lines: 97,
  customer_collections: 101,
  customer_collection_allocations: 101,
  customer_due_followups: 101,
  policy_master: 102,
  policy_claims: 102,
  policy_accruals: 102,
  policy_settlements: 102,
  brand_bank_accounts: 103,
  policy_income_recognitions: 104,
  customer_due_obligations: 108,
  retailer_write_offs: 109,
  retailer_write_off_allocations: 109,
  internal_transfer_obligations: 112,
  internal_transfer_lines: 112,
  internal_transfer_settlements: 112,
  internal_transfer_allocations: 112,
  product_prices: 114,
  price_protection_claims: 114,
  price_protection_lines: 114,
  device_claims: 116,
  device_claim_events: 116,
  sales_orders: 117,
  sales_order_lines: 117,
  sales_order_challans: 117,
  sales_order_allocations: 117,
  sales_order_events: 117,
  sr_routes: 118,
  sr_route_stops: 118,
  sr_workdays: 118,
  sr_visits: 118,
  sr_location_points: 118,
  sr_field_targets: 118,
  bank_statement_accounts: 119,
  bank_statement_imports: 119,
  bank_statement_lines: 119,
  bank_recon_matches: 119,
  vat_rates: 121,
  vat_entries: 121,
  vat_notes: 121,
  whatsapp_templates: 122,
  whatsapp_opt_outs: 122,
  whatsapp_queue: 122,
  stock_locations: 123,
  sim_spare_items: 123,
  sim_spare_movements: 123,
  stock_bin_assignments: 123,
  bin_stocktakes: 123,
  bin_stocktake_lines: 123,
  import_batches: 123,
  import_batch_rows: 123,
  employee_salary_structures: 124,
  employee_advances: 124,
  payroll_runs: 124,
  payroll_lines: 124,
  retailer_portal_tokens: 124,
  retailer_portal_access_log: 124,
  sr_consignment_issues: 127,
  sr_consignment_lines: 127,
  sr_consignment_sales: 127,
  sr_consignment_settlements: 127,
  sr_consignment_deposits: 127,
  sr_liabilities: 127,
  sr_consignment_events: 127,
  sr_commission_chart: 127,
};

/** Tables a backup of this schemaVersion must list. */
export function requiredBackupTables(schemaVersion: number): string[] {
  return BACKUP_TABLES.filter(
    (t) => !(t in LEGACY_LIVE_ONLY_TABLES) && (BACKUP_TABLE_SINCE[t] ?? 89) <= schemaVersion,
  );
}

/** Client-side split plan for a manual restore upload: a single zip
 *  over the storage object cap is sliced into .partNNN-of-NNN parts
 *  in the browser (M3), exactly like Telegram parts. */
export function planRestoreUpload(
  name: string,
  size: number,
  maxPartBytes: number = TELEGRAM_PART_MAX_BYTES,
): { name: string; start: number; end: number }[] {
  if (size <= maxPartBytes) return [{ name, start: 0, end: size }];
  const total = Math.ceil(size / maxPartBytes);
  return Array.from({ length: total }, (_, i) => ({
    name: partFileName(name, i + 1, total),
    start: i * maxPartBytes,
    end: Math.min(size, (i + 1) * maxPartBytes),
  }));
}

/**
 * Tables that exist on the production database but are created by no
 * migration and read/written by no app code (found by the 0097 guard,
 * 2026-12-15). Each is superseded by a current table, but may still
 * hold historical business rows, so all six are IN BACKUP_TABLES
 * rather than excluded: a 360 backup must not silently omit salary /
 * attendance / daily-cash / transfer history, and factory reset must
 * not leave it behind. chat_call_signals is ephemeral call-setup
 * data, included for the same completeness reason (the app never
 * reads it, so restoring stale rows is inert; excluding it could
 * also block factory deletion of chat_calls/chat_conversations).
 * Because a fresh database lacks them, migration 0097's backup
 * functions treat a missing legacy table as empty, restore refuses
 * by name to drop staged legacy rows onto a database without the
 * table, and validateManifest accepts pre-fix backups that do not
 * list them.
 */
export const LEGACY_LIVE_ONLY_TABLES: Record<string, string> = {
  transfers: "legacy stock transfers; superseded by stock_transfers + transfer_items",
  employee_attendance: "legacy attendance; superseded by attendance",
  salary_payments: "legacy salary payments; superseded by employee_payroll",
  daily_cash: "legacy daily cash; superseded by daily_cash_records",
  chat_conversation_members: "legacy chat membership; superseded by chat_participants",
  chat_call_signals: "legacy ephemeral call-setup signals; no successor, app never reads it",
};

/**
 * Public tables deliberately NOT in a backup, with the reason. The
 * 0089 guard DO block fails the migration if a live public table is
 * in neither BACKUP_TABLES nor this list, so a future table can never
 * be silently omitted again.
 */
export const EXCLUDED_TABLES: Record<string, string> = {
  admin_backups:
    "v1 server-side backup history — backing up backups would nest payloads; the v2 file itself is the backup",
  admin_backup_snapshot_rows: "0089 export staging (transient, pruned within a day)",
  admin_backup_imports: "0089 restore staging session (transient)",
  admin_backup_import_rows: "0089 restore staging rows (transient)",
};

/** Every storage bucket whose objects are part of a complete backup. */
export const BACKUP_BUCKETS = [
  "chat-voice",
  "chat-media",
  "avatars",
  "call-recordings",
  "nightly-reports",
  // 0118 SR visit photos.
  "sr-visit-photos",
] as const;

/** Migration that introduced each post-0089 bucket; older
 *  backups legitimately do not list it. */
export const BACKUP_BUCKET_SINCE: Record<string, number> = {
  "sr-visit-photos": 118,
};

export type BackupBucket = (typeof BACKUP_BUCKETS)[number];

/* ---------------------------------------------------------- manifest */

export type ManifestTable = {
  name: string;
  /** Entry inside the zip, e.g. tables/sales.ndjson */
  file: string;
  rows: number;
  bytes: number;
  sha256: string;
};

export type ManifestStorageObject = {
  bucket: string;
  path: string;
  /** Entry inside the zip, e.g. storage/chat-media/<path> */
  file: string;
  bytes: number;
  sha256: string;
  contentType: string | null;
};

export type ManifestBucket = {
  bucket: string;
  /** "ok" when listed; "missing" when the bucket does not exist yet. */
  status: "ok" | "missing";
  objects: number;
  bytes: number;
};

export type ManifestWarning = {
  bucket: string;
  path: string;
  /** Why the object is not in the zip (e.g. orphan metadata). */
  error: string;
};

export type BackupManifest = {
  format: typeof BACKUP_FORMAT_V2;
  schemaVersion: number;
  createdAt: string;
  label: string;
  /** Dhaka date for nightly auto-backups, else null. */
  backupDate: string | null;
  tables: ManifestTable[];
  buckets: ManifestBucket[];
  storage: ManifestStorageObject[];
  totalRows: number;
  totalStorageObjects: number;
  totalStorageBytes: number;
  /**
   * Storage objects listed in metadata but missing in the bucket
   * (orphan rows, e.g. a deleted avatar file whose profile row still
   * points at it). Recorded, never fatal: the backup contains
   * everything that exists and names what does not.
   */
  warnings?: ManifestWarning[];
  /** Plain-language list of what a backup can never contain. */
  excludes: string[];
};

export const BACKUP_EXCLUDES = [
  "Supabase Auth accounts and passwords (matching Auth user IDs must already exist on restore)",
  "Server secrets and environment variables (bot token, service-role key, VAPID keys)",
  "Offline operations still queued on a device that has not synced yet",
  "admin_backups v1 history rows and 0089 staging tables",
];

const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * Validate a parsed manifest.json. Returns a list of problems (empty
 * = valid). A v2 backup must list EVERY allowlisted table exactly
 * once — a missing table is a damaged/foreign file, never a partial
 * restore. The only exception is the legacy live-only tables, which
 * backups made before 2026-12-15 do not list.
 */
export function validateManifest(raw: unknown): {
  manifest: BackupManifest | null;
  problems: string[];
} {
  const problems: string[] = [];
  if (!raw || typeof raw !== "object")
    return { manifest: null, problems: ["manifest is not an object"] };
  const m = raw as Record<string, unknown>;
  if (m["format"] !== BACKUP_FORMAT_V2) problems.push(`format must be ${BACKUP_FORMAT_V2}`);
  if (typeof m["schemaVersion"] !== "number" || !Number.isInteger(m["schemaVersion"])) {
    problems.push("schemaVersion must be an integer");
  } else if ((m["schemaVersion"] as number) > BACKUP_SCHEMA_VERSION) {
    problems.push(
      `backup schemaVersion ${m["schemaVersion"]} is newer than this app (${BACKUP_SCHEMA_VERSION}); update the app / apply migrations first`,
    );
  } else if ((m["schemaVersion"] as number) < 89) {
    problems.push(`backup schemaVersion ${m["schemaVersion"]} predates the v2 format`);
  }
  if (typeof m["createdAt"] !== "string" || Number.isNaN(Date.parse(m["createdAt"]))) {
    problems.push("createdAt must be an ISO timestamp");
  }

  const tables = Array.isArray(m["tables"]) ? (m["tables"] as Record<string, unknown>[]) : null;
  if (!tables) {
    problems.push("tables must be an array");
  } else {
    const names = tables.map((t) => t["name"]);
    const schemaVersion = typeof m["schemaVersion"] === "number" ? m["schemaVersion"] : 89;
    for (const expected of requiredBackupTables(schemaVersion)) {
      if (!names.includes(expected)) problems.push(`manifest is missing table ${expected}`);
    }
    for (const t of tables) {
      if (
        typeof t["name"] !== "string" ||
        !(BACKUP_TABLES as readonly string[]).includes(t["name"])
      ) {
        problems.push(`manifest lists unknown table ${String(t["name"])}`);
        continue;
      }
      if (t["file"] !== `tables/${t["name"]}.ndjson`) {
        problems.push(`table ${t["name"]} must be stored as tables/${t["name"]}.ndjson`);
      }
      if (
        typeof t["rows"] !== "number" ||
        !Number.isInteger(t["rows"]) ||
        (t["rows"] as number) < 0
      ) {
        problems.push(`table ${t["name"]} rows must be a non-negative integer`);
      }
      if (typeof t["sha256"] !== "string" || !SHA256_RE.test(t["sha256"])) {
        problems.push(`table ${t["name"]} sha256 is malformed`);
      }
    }
    if (new Set(names).size !== names.length) problems.push("manifest lists a table twice");
  }

  const buckets = Array.isArray(m["buckets"]) ? (m["buckets"] as Record<string, unknown>[]) : null;
  if (!buckets) {
    problems.push("buckets must be an array");
  } else {
    const names = buckets.map((b) => b["bucket"]);
    const bucketSchemaVersion = typeof m["schemaVersion"] === "number" ? m["schemaVersion"] : 89;
    for (const expected of BACKUP_BUCKETS.filter(
      (b) => (BACKUP_BUCKET_SINCE[b] ?? 89) <= bucketSchemaVersion,
    )) {
      if (!names.includes(expected)) problems.push(`manifest is missing bucket ${expected}`);
    }
    for (const b of buckets) {
      if (b["status"] !== "ok" && b["status"] !== "missing") {
        problems.push(`bucket ${String(b["bucket"])} status must be ok or missing`);
      }
    }
  }

  const storage = Array.isArray(m["storage"]) ? (m["storage"] as Record<string, unknown>[]) : null;
  if (!storage) {
    problems.push("storage must be an array");
  } else {
    const seen = new Set<string>();
    for (const o of storage) {
      const bucket = o["bucket"];
      const path = o["path"];
      if (typeof bucket !== "string" || !(BACKUP_BUCKETS as readonly string[]).includes(bucket)) {
        problems.push(`storage entry has unknown bucket ${String(bucket)}`);
        continue;
      }
      if (
        typeof path !== "string" ||
        path.length === 0 ||
        path.startsWith("/") ||
        path.includes("..")
      ) {
        problems.push(`storage entry in ${bucket} has an unsafe path`);
        continue;
      }
      if (o["file"] !== `storage/${bucket}/${path}`) {
        problems.push(`storage entry ${bucket}/${path} has a mismatched zip file name`);
      }
      if (typeof o["sha256"] !== "string" || !SHA256_RE.test(o["sha256"])) {
        problems.push(`storage entry ${bucket}/${path} sha256 is malformed`);
      }
      const key = `${bucket}/${path}`;
      if (seen.has(key)) problems.push(`storage entry ${key} is listed twice`);
      seen.add(key);
    }
  }

  const warnings = m["warnings"];
  if (warnings !== undefined) {
    if (!Array.isArray(warnings)) {
      problems.push("warnings must be an array");
    } else {
      for (const w of warnings as Record<string, unknown>[]) {
        if (
          !w ||
          typeof w["bucket"] !== "string" ||
          typeof w["path"] !== "string" ||
          typeof w["error"] !== "string"
        ) {
          problems.push("warning entries need bucket, path and error strings");
          break;
        }
      }
    }
  }

  return { manifest: problems.length === 0 ? (raw as BackupManifest) : null, problems };
}

/* ------------------------------------------------------------- reset */

export type ResetScope = "operational" | "master" | "factory";

/**
 * Explicit per-scope table lists (delete order is reverse FK order,
 * computed in 0089 from BACKUP_TABLES order).
 *
 * - operational: all business transactions + customers. Keeps users,
 *   branches, products, suppliers, partners, employees, settings,
 *   chat/calls/recordings, push subscriptions and nightly reports.
 * - master: operational + employees, products, suppliers, finance
 *   partners, branches and the nightly report rows that hang off
 *   branches. Keeps settings, user profiles/roles, chat, push.
 * - factory: master + chat, calls, recordings, push, nightly log,
 *   other users' profiles/roles, v1 backup history; settings reset
 *   to defaults (incl. nightly + auto-backup fields); sequences
 *   reset. The acting Super Admin's profile, role and login always
 *   survive — a factory reset can never lock the actor out.
 * profiles/user_roles/app_settings are handled specially by 0089 and
 * therefore never appear in these delete lists.
 */
const OPERATIONAL_TABLES: readonly string[] = BACKUP_TABLES.filter(
  (t) =>
    ![
      "app_settings",
      "branches",
      "finance_partners",
      "suppliers",
      "profiles",
      "user_roles",
      "products",
      "employees",
      "sr_profiles",
      "sr_brands",
      "chat_conversations",
      "chat_participants",
      "chat_messages",
      "chat_message_deliveries",
      "chat_presence",
      "chat_calls",
      "call_recordings",
      "push_subscriptions",
      "nightly_reports",
      "nightly_delivery_log",
      // VAT rate config survives operational reset (entries
      // and notes clear); master/factory clear rates too.
      "vat_rates",
      // WhatsApp templates survive operational reset (queue
      // and opt-outs clear); master/factory clear them too.
      "whatsapp_templates",
      // Legacy chat tables follow chat: kept until factory reset.
      // (The other four legacy tables are operational data and
      // clear in every scope, like their successors.)
      "chat_conversation_members",
      "chat_call_signals",
    ].includes(t),
);

const MASTER_TABLES: readonly string[] = [
  ...OPERATIONAL_TABLES,
  "vat_rates",
  "whatsapp_templates",
  "employees",
  "sr_brands",
  "sr_profiles",
  "products",
  "suppliers",
  "finance_partners",
  "branches",
  "nightly_reports",
  "nightly_delivery_log",
];

const FACTORY_TABLES: readonly string[] = [
  ...MASTER_TABLES,
  "chat_conversations",
  "chat_participants",
  "chat_messages",
  "chat_message_deliveries",
  "chat_presence",
  "chat_calls",
  "call_recordings",
  "push_subscriptions",
  "chat_conversation_members",
  "chat_call_signals",
];

export const RESET_SCOPE_TABLES: Record<ResetScope, readonly string[]> = {
  operational: OPERATIONAL_TABLES,
  master: MASTER_TABLES,
  factory: FACTORY_TABLES,
};

/** Typed confirmation word per scope (same words as v1). */
export function resetConfirmationWord(scope: ResetScope): string {
  return scope.toUpperCase();
}

/* ------------------------------------------------- files and parts */

/** Telegram Bot API sendDocument limit is 50MB; stay safely under. */
export const TELEGRAM_PART_MAX_BYTES = 49_000_000;

export function backupFileName(date: string): string {
  return `salesnstock-backup-${date}.zip`;
}

export function partFileName(fileName: string, index: number, total: number): string {
  const pad = (n: number) => String(n).padStart(3, "0");
  return `${fileName}.part${pad(index)}-of-${pad(total)}`;
}

const PART_RE = /^(.+\.zip)\.part(\d{3})-of-(\d{3})$/;

export function parsePartFileName(
  name: string,
): { base: string; index: number; total: number } | null {
  const m = PART_RE.exec(name.split("/").pop() ?? name);
  if (!m) return null;
  const index = Number(m[2]);
  const total = Number(m[3]);
  if (index < 1 || total < 1 || index > total) return null;
  return { base: m[1]!, index, total };
}

/** Byte ranges for splitting a file into Telegram-sized parts. */
export function splitPlan(
  totalBytes: number,
  maxPartBytes: number = TELEGRAM_PART_MAX_BYTES,
): { index: number; total: number; start: number; end: number }[] {
  if (!Number.isInteger(totalBytes) || totalBytes < 0) throw new Error("totalBytes must be >= 0");
  if (maxPartBytes <= 0) throw new Error("maxPartBytes must be > 0");
  const total = Math.max(1, Math.ceil(totalBytes / maxPartBytes));
  return Array.from({ length: total }, (_, i) => ({
    index: i + 1,
    total,
    start: i * maxPartBytes,
    end: Math.min(totalBytes, (i + 1) * maxPartBytes),
  }));
}

/**
 * Order + completeness check for restore part uploads. Returns the
 * files sorted by part index, or throws naming what is wrong
 * (missing/duplicate/mismatched parts) — restore never guesses.
 */
export function orderRestoreParts<T extends { name: string }>(files: readonly T[]): T[] {
  if (files.length === 1 && !parsePartFileName(files[0]!.name)) return [...files];
  const parsed = files.map((f) => ({ file: f, part: parsePartFileName(f.name) }));
  const bad = parsed.filter((p) => !p.part);
  if (bad.length > 0) {
    throw new Error(
      `These files are not backup parts: ${bad.map((b) => b.file.name).join(", ")}. Upload either one .zip or all .partNNN-of-NNN files.`,
    );
  }
  const totals = new Set(parsed.map((p) => p.part!.total));
  const bases = new Set(parsed.map((p) => p.part!.base));
  if (totals.size !== 1 || bases.size !== 1) {
    throw new Error("Backup parts do not belong to the same backup file");
  }
  const total = parsed[0]!.part!.total;
  const byIndex = new Map<number, T>();
  for (const p of parsed) {
    if (byIndex.has(p.part!.index))
      throw new Error(`Backup part ${p.part!.index} was uploaded twice`);
    byIndex.set(p.part!.index, p.file);
  }
  const missing: number[] = [];
  for (let i = 1; i <= total; i += 1) if (!byIndex.has(i)) missing.push(i);
  if (missing.length > 0) {
    throw new Error(`Backup parts missing: ${missing.join(", ")} of ${total}. Upload every part.`);
  }
  return Array.from({ length: total }, (_, i) => byIndex.get(i + 1)!);
}

/* ----------------------------------------------------- auto-backup */

/** Nightly auto-backup runs at 22:00 Dhaka (same slot as the summary). */
export const AUTO_BACKUP_TIME = "22:00";
export const AUTO_BACKUP_KIND = "auto_backup";
/** Auto-backup zips kept in the admin-backups bucket (local-save source). */
export const AUTO_BACKUP_KEEP_DAYS = 7;
/**
 * A failed auto-backup (e.g. Telegram not configured yet) is retried
 * on app open, but not more often than this — building the zip is
 * heavy and the catch-up pass runs every few minutes.
 */
export const AUTO_BACKUP_RETRY_MS = 30 * 60 * 1000;
/**
 * Max bytes per object stored in the admin-backups bucket. The
 * bucket itself has no file_size_limit (migration 0089), so the
 * Supabase project-global upload cap applies — 50MB on the current
 * plan. The complete zip crossed that on 2026-12-20 (storage
 * objects are embedded, nightly-reports alone was ~55MB) and every
 * nightly store failed with "The object exceeded the maximum
 * allowed size". Stored auto-backups are therefore split into
 * parts safely under the cap, using the same .partNNN-of-NNN naming
 * restore already accepts for Telegram parts; a backup that fits
 * keeps its plain single-file name exactly as before. Migration
 * 0100 also sets an explicit bucket limit so a future plan/global
 * raise is not blocked by the bucket, but the parts are what make
 * the store work under today's cap and as data keeps growing.
 */
export const AUTO_BACKUP_STORE_PART_MAX_BYTES = 40_000_000;

export type StoredBackupPart = {
  /** File name inside auto/<date>/ (plain zip name when one part). */
  name: string;
  index: number;
  total: number;
  start: number;
  end: number;
};

/** How a backup zip is stored in the admin-backups bucket. */
export function storedBackupPlan(
  fileName: string,
  totalBytes: number,
  maxPartBytes: number = AUTO_BACKUP_STORE_PART_MAX_BYTES,
): StoredBackupPart[] {
  const plan = splitPlan(totalBytes, maxPartBytes);
  return plan.map((part) => ({
    name: plan.length === 1 ? fileName : partFileName(fileName, part.index, part.total),
    ...part,
  }));
}

/** Bucket paths for a stored auto-backup, in restore order. */
export function storedBackupPaths(
  date: string,
  fileName: string,
  totalBytes: number,
  maxPartBytes: number = AUTO_BACKUP_STORE_PART_MAX_BYTES,
): string[] {
  return storedBackupPlan(fileName, totalBytes, maxPartBytes).map(
    (part) => `auto/${date}/${part.name}`,
  );
}

/** Supabase storage "object listed but gone" error (orphan metadata). */
export function isMissingStorageObject(message: string): boolean {
  return /object not found|not found|does not exist|no such key/i.test(message);
}

export function autoBackupRetryDue(
  marker: { status: "claimed" | "sent" | "failed"; updated_at: string } | null,
  now: Date,
): boolean {
  if (!marker) return true;
  if (marker.status === "sent") return false;
  if (marker.status === "claimed") {
    return now.getTime() - new Date(marker.updated_at).getTime() >= AUTO_BACKUP_RETRY_MS;
  }
  return now.getTime() - new Date(marker.updated_at).getTime() >= AUTO_BACKUP_RETRY_MS;
}
