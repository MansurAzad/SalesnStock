// SalesnStock 360 backup/restore/reset v2 + nightly auto-backup.
// Completeness is the point: every public table created by any
// migration must be classified (backed up or documented-excluded),
// the FK insert order must respect migration FKs, the zip must
// round-trip and reject hostile archives, manifest validation must
// refuse partial backups, reset scopes must be explicit, Telegram
// part splitting/reassembly must be exact, and the 22:00 schedule /
// catch-up / retry logic must be idempotent per date.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  AUTO_BACKUP_STORE_PART_MAX_BYTES,
  AUTO_BACKUP_TIME,
  BACKUP_BUCKETS,
  BACKUP_SCHEMA_VERSION,
  BACKUP_TABLES,
  EXCLUDED_TABLES,
  LEGACY_LIVE_ONLY_TABLES,
  RESET_SCOPE_TABLES,
  TELEGRAM_PART_MAX_BYTES,
  autoBackupRetryDue,
  backupFileName,
  orderRestoreParts,
  parsePartFileName,
  partFileName,
  splitPlan,
  storedBackupPaths,
  storedBackupPlan,
  validateManifest,
  type BackupManifest,
} from "@/lib/admin-backup";
import { extractZipEntry, readZipIndex, zipToBuffer } from "@/lib/admin-backup-zip.server";
import {
  buildBackupZipBuffer,
  sendBackupToTelegram,
  storeAutoBackupZip,
  validateAndStageRestore,
} from "@/lib/admin-backup.server";
import { dueCatchupDates, markerDecision } from "@/lib/nightly-catchup";
import migRaw from "../../drizzle/migrations/0089_admin_backup_v2.sql?raw";
import mig92Raw from "../../drizzle/migrations/0092_retailers_sr.sql?raw";
import mig93Raw from "../../drizzle/migrations/0093_retailer_credit_collections.sql?raw";
import mig94Raw from "../../drizzle/migrations/0094_supplier_accounts.sql?raw";
import mig95Raw from "../../drizzle/migrations/0095_stock_sr_final.sql?raw";
import mig97Raw from "../../drizzle/migrations/0097_full_accounting.sql?raw";
import mig100Raw from "../../drizzle/migrations/0100_admin_backups_bucket_limit.sql?raw";
import mig101Raw from "../../drizzle/migrations/0101_customer_due_360.sql?raw";
import mig102Raw from "../../drizzle/migrations/0102_policy_incentive_360.sql?raw";
import mig103Raw from "../../drizzle/migrations/0103_policy_answers.sql?raw";
import mig104Raw from "../../drizzle/migrations/0104_audit_fixes_2026_12_24.sql?raw";
import mig108Raw from "../../drizzle/migrations/0108_manager_customer_due_down_payment.sql?raw";
import mig109Raw from "../../drizzle/migrations/0109_sr_policy_accrual_retailer_write_off.sql?raw";
import mig112Raw from "../../drizzle/migrations/0112_internal_transfer_ledger.sql?raw";
import mig114Raw from "../../drizzle/migrations/0114_price_list_360.sql?raw";
import mig116Raw from "../../drizzle/migrations/0116_doa_warranty_claim_360.sql?raw";
import mig117Raw from "../../drizzle/migrations/0117_sales_order_360.sql?raw";
import mig118Raw from "../../drizzle/migrations/0118_sr_field_360.sql?raw";
import mig119Raw from "../../drizzle/migrations/0119_bank_recon_360.sql?raw";
import mig121Raw from "../../drizzle/migrations/0121_vat_mushak_360.sql?raw";
import mig122Raw from "../../drizzle/migrations/0122_whatsapp_queue_360.sql?raw";
import mig123Raw from "../../drizzle/migrations/0123_sim_spare_bin_import_360.sql?raw";
import mig124Raw from "../../drizzle/migrations/0124_payroll_retailer_portal_360.sql?raw";
import mig127Raw from "../../drizzle/migrations/0127_sr_consignment_360.sql?raw";
import journalRaw from "../../drizzle/migrations/meta/_journal.json?raw";
import settingsRaw from "../routes/_authenticated/settings.tsx?raw";
import cardRaw from "../components/AdminBackupCard.tsx?raw";
import i18nRaw from "../lib/i18n.tsx?raw";

const mig = migRaw.toLowerCase();
const MIGRATIONS_DIR = join(process.cwd(), "drizzle/migrations");

function migrationTables(): Set<string> {
  const tables = new Set<string>();
  for (const file of readdirSync(MIGRATIONS_DIR)) {
    if (!file.endsWith(".sql")) continue;
    const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    for (const m of sql.matchAll(/create table (?:if not exists )?public\.([a-z_0-9]+)/gi)) {
      tables.add(m[1]!.toLowerCase());
    }
  }
  return tables;
}

describe("0089 journal + completeness", () => {
  it("is registered as idx 89 after 0088", () => {
    const journal = JSON.parse(journalRaw) as { entries: { idx: number; tag: string }[] };
    const at = journal.entries.findIndex((e) => e.idx === 89);
    expect(journal.entries[at]).toMatchObject({ idx: 89, tag: "0089_admin_backup_v2" });
    expect(journal.entries[at - 1]).toMatchObject({ idx: 88, tag: "0088_nightly_delivery_log" });
    expect(BACKUP_SCHEMA_VERSION).toBe(127);
  });

  it("every public table in every migration is classified", () => {
    const all = migrationTables();
    const classified = new Set([...BACKUP_TABLES, ...Object.keys(EXCLUDED_TABLES)]);
    for (const table of all) {
      expect(classified.has(table), `table ${table} is not classified for backup`).toBe(true);
    }
    // 138 backed up (0124 adds payroll/portal) + admin_backups + 3 staging.
    expect(BACKUP_TABLES).toHaveLength(146);
    expect(new Set(BACKUP_TABLES).size).toBe(146);
    for (const table of BACKUP_TABLES) {
      // Legacy live-only tables exist on production but are created
      // by no migration (0097 guard, 2026-12-15); every other backed
      // up table must be created by a migration.
      if (table in LEGACY_LIVE_ONLY_TABLES) expect(all.has(table)).toBe(false);
      else expect(all.has(table), `table ${table} not created by any migration`).toBe(true);
    }
    // The six legacy tables are backed up, never excluded.
    expect(Object.keys(LEGACY_LIVE_ONLY_TABLES).sort()).toEqual([
      "chat_call_signals",
      "chat_conversation_members",
      "daily_cash",
      "employee_attendance",
      "salary_payments",
      "transfers",
    ]);
    for (const table of Object.keys(LEGACY_LIVE_ONLY_TABLES)) {
      expect(BACKUP_TABLES).toContain(table);
      expect(EXCLUDED_TABLES).not.toHaveProperty(table);
    }
  });

  it("previously-missing tables and buckets are covered", () => {
    for (const table of [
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
    ]) {
      expect(BACKUP_TABLES).toContain(table);
    }
    expect([...BACKUP_BUCKETS]).toEqual([
      "chat-voice",
      "chat-media",
      "avatars",
      "call-recordings",
      "nightly-reports",
      "sr-visit-photos",
    ]);
  });

  it("FK insert order respects migration foreign keys", () => {
    const position = new Map(BACKUP_TABLES.map((t, i) => [t, i]));
    const refs = new Map<string, Set<string>>();
    for (const file of readdirSync(MIGRATIONS_DIR)) {
      if (!file.endsWith(".sql")) continue;
      const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      for (const m of sql.matchAll(
        /create table (?:if not exists )?public\.([a-z_0-9]+)\s*\((.*?)\n\);/gis,
      )) {
        const table = m[1]!.toLowerCase();
        for (const r of m[2]!.matchAll(/references\s+public\.([a-z_0-9]+)/gi)) {
          const target = r[1]!.toLowerCase();
          if (target === table) continue;
          if (!refs.has(table)) refs.set(table, new Set());
          refs.get(table)!.add(target);
        }
      }
    }
    for (const [table, targets] of refs) {
      if (!position.has(table as never)) continue;
      for (const target of targets) {
        if (!position.has(target as never)) continue;
        expect(
          position.get(target as never)!,
          `${target} must be inserted before ${table}`,
        ).toBeLessThan(position.get(table as never)!);
      }
    }
  });

  it("migration allowlist matches the TS allowlist and guard fails unclassified", () => {
    // Allowlist lives in 0089, extended by 0092-0097 (retailer/SR/supplier/stock/accounting tables)
    // 0101 (customer due tables) and 0102 (policy incentive tables);
    // 0098 adds only chat_calls.kind.
    const migAll =
      mig +
      mig92Raw.toLowerCase() +
      mig93Raw.toLowerCase() +
      mig94Raw.toLowerCase() +
      mig95Raw.toLowerCase() +
      mig97Raw.toLowerCase() +
      mig101Raw.toLowerCase() +
      mig102Raw.toLowerCase() +
      mig103Raw.toLowerCase() +
      mig104Raw.toLowerCase() +
      mig108Raw.toLowerCase() +
      mig109Raw.toLowerCase() +
      mig112Raw.toLowerCase() +
      mig114Raw.toLowerCase() +
      mig116Raw.toLowerCase() +
      mig117Raw.toLowerCase() +
      mig118Raw.toLowerCase() +
      mig119Raw.toLowerCase() +
      mig121Raw.toLowerCase() +
      mig122Raw.toLowerCase() +
      mig123Raw.toLowerCase() +
      mig124Raw.toLowerCase() +
      mig127Raw.toLowerCase();
    for (const table of BACKUP_TABLES) expect(migAll).toContain(`'${table}'`);
    expect(mig97Raw.toLowerCase()).toContain("backup allowlist is not 82 tables");
    expect(mig97Raw.toLowerCase()).toContain("legacy live-only tables are not classified");
    expect(mig).toContain("unclassified public tables would be omitted from backups");
    expect(mig).toContain("admin-backups");
    expect(mig).toContain("auto_backup_telegram_enabled");
    expect(mig).toContain("'auto_backup'");
  });

  it("RPCs are service_role only and re-check the actor", () => {
    for (const fn of [
      "backup_snapshot_create(uuid)",
      "backup_snapshot_drop(uuid, uuid)",
      "backup_missing_auth_users(uuid, uuid[])",
      "backup_import_apply(uuid, uuid, text)",
      "reset_admin_data_v2(uuid, text, text)",
    ]) {
      expect(mig).toContain(`revoke all on function public.${fn} from public, anon, authenticated`);
    }
    expect(mig).toContain("has_role(_actor, 'super_admin')");
    expect(mig).toContain("grant execute on function %s to service_role");
  });

  it("restore bypasses user triggers incl. installment guard, two-pass reply_to", () => {
    expect(mig).toContain("backup_v2_disable_user_triggers");
    expect(mig).toContain("not t.tgisinternal");
    expect(mig).toContain("disable trigger");
    expect(mig).toContain(`'{"reply_to": null}'`);
    expect(mig).toContain("set reply_to");
    expect(mig).toContain("restore verification failed");
    expect(mig).toContain("statement_timeout = '10min'");
  });
});

describe("reset scopes are explicit", () => {
  it("operational keeps master, users, chat, nightly", () => {
    const op = RESET_SCOPE_TABLES.operational;
    for (const kept of [
      "branches",
      "products",
      "suppliers",
      "finance_partners",
      "employees",
      "profiles",
      "user_roles",
      "app_settings",
      "chat_messages",
      "call_recordings",
      "push_subscriptions",
      "nightly_reports",
    ]) {
      expect(op).not.toContain(kept);
    }
    expect(op).toContain("customers");
    expect(op).toContain("sales");
    expect(op).toContain("due_reminders");
    expect(op).toContain("service_cases");
    // Legacy operational data clears in every scope, like its
    // successors; legacy chat tables are kept until factory.
    for (const legacy of ["transfers", "employee_attendance", "salary_payments", "daily_cash"]) {
      expect(op).toContain(legacy);
      expect(RESET_SCOPE_TABLES.master).toContain(legacy);
      expect(RESET_SCOPE_TABLES.factory).toContain(legacy);
    }
    for (const legacyChat of ["chat_conversation_members", "chat_call_signals"]) {
      expect(op).not.toContain(legacyChat);
      expect(RESET_SCOPE_TABLES.master).not.toContain(legacyChat);
      expect(RESET_SCOPE_TABLES.factory).toContain(legacyChat);
    }
  });

  it("master adds branches/products/employees/nightly, keeps users+chat", () => {
    const master = RESET_SCOPE_TABLES.master;
    for (const cleared of ["branches", "products", "employees", "nightly_reports"]) {
      expect(master).toContain(cleared);
    }
    expect(master).not.toContain("chat_messages");
    expect(master).not.toContain("profiles");
  });

  it("factory clears everything except actor-handled tables", () => {
    const factory = RESET_SCOPE_TABLES.factory;
    for (const cleared of [
      "chat_conversations",
      "chat_messages",
      "chat_calls",
      "call_recordings",
      "push_subscriptions",
      "nightly_delivery_log",
    ]) {
      expect(factory).toContain(cleared);
    }
    // profiles/user_roles/app_settings are handled specially so the
    // actor can never be locked out.
    expect(factory).not.toContain("profiles");
    expect(factory).not.toContain("user_roles");
    expect(factory).not.toContain("app_settings");
    expect(factory).toHaveLength(143);
    expect(mig).toContain("delete from public.admin_backups");
    expect(mig).toContain("auto_backup_telegram_enabled = false");
    expect(mig).toContain("where user_id <> _actor");
  });
});

function validManifest(): BackupManifest {
  return {
    format: "salesnstock-full-backup-v2",
    schemaVersion: 97,
    createdAt: "2026-12-13T16:00:00.000Z",
    label: "test",
    backupDate: null,
    tables: BACKUP_TABLES.map((name) => ({
      name,
      file: `tables/${name}.ndjson`,
      rows: 0,
      bytes: 0,
      sha256: "0".repeat(64),
    })),
    buckets: BACKUP_BUCKETS.map((bucket) => ({
      bucket,
      status: "ok" as const,
      objects: 0,
      bytes: 0,
    })),
    storage: [],
    totalRows: 0,
    totalStorageObjects: 0,
    totalStorageBytes: 0,
    excludes: [],
  };
}

describe("manifest validation", () => {
  it("accepts a complete manifest", () => {
    expect(validateManifest(validManifest()).problems).toEqual([]);
  });

  it("refuses a manifest missing a table or bucket (no partial restore)", () => {
    const m = validManifest();
    m.tables = m.tables.filter((t) => t.name !== "chat_messages");
    expect(validateManifest(m).problems.join(" ")).toContain("chat_messages");
    const m2 = validManifest();
    m2.buckets = m2.buckets.filter((b) => b.bucket !== "call-recordings");
    expect(validateManifest(m2).problems.join(" ")).toContain("call-recordings");
  });

  it("accepts a pre-fix backup that does not list the legacy tables", () => {
    const m = validManifest();
    m.tables = m.tables.filter((t) => !(t.name in LEGACY_LIVE_ONLY_TABLES));
    expect(m.tables).toHaveLength(140);
    expect(validateManifest(m).problems).toEqual([]);
  });

  it("refuses newer schema and unsafe storage paths", () => {
    const m = validManifest();
    m.schemaVersion = 128;
    expect(validateManifest(m).problems.join(" ")).toContain("newer");
    const m2 = validManifest();
    m2.storage = [
      {
        bucket: "chat-media",
        path: "../escape.txt",
        file: "storage/chat-media/../escape.txt",
        bytes: 1,
        sha256: "0".repeat(64),
        contentType: null,
      },
    ];
    expect(validateManifest(m2).problems.length).toBeGreaterThan(0);
  });
});

describe("zip writer/reader", () => {
  it("round-trips stored + deflated streaming entries", async () => {
    const big = new TextEncoder().encode("x".repeat(100_000));
    async function* chunks() {
      yield new TextEncoder().encode("hello ");
      yield new TextEncoder().encode("world\n");
    }
    const zip = await zipToBuffer([
      { name: "tables/sales.ndjson", method: 8, data: chunks() },
      { name: "storage/chat-media/a/b.bin", method: 0, data: big },
      { name: "manifest.json", method: 8, data: new TextEncoder().encode("{}") },
    ]);
    const index = readZipIndex(zip);
    expect(index.map((e) => e.name)).toEqual([
      "tables/sales.ndjson",
      "storage/chat-media/a/b.bin",
      "manifest.json",
    ]);
    expect(new TextDecoder().decode(extractZipEntry(zip, index[0]!))).toBe("hello world\n");
    expect(Buffer.from(extractZipEntry(zip, index[1]!)).equals(Buffer.from(big))).toBe(true);
    // Deflate actually compressed the NDJSON entry.
    expect(index[0]!.compressedBytes).toBeLessThan(index[0]!.bytes + 20);
  });

  it("rejects zip-slip, duplicates, truncation and CRC damage", async () => {
    await expect(
      zipToBuffer([{ name: "../evil.txt", method: 0, data: new Uint8Array([1]) }]),
    ).rejects.toThrow(/Unsafe zip entry/);
    const zip = await zipToBuffer([
      { name: "a.txt", method: 0, data: new TextEncoder().encode("data") },
    ]);
    expect(() => readZipIndex(zip.subarray(0, zip.length - 10))).toThrow();
    const damaged = new Uint8Array(zip);
    const at = damaged.indexOf(0x64); // 'd' of data (stored)
    damaged[at] = 0x65;
    const index = readZipIndex(damaged);
    expect(() => extractZipEntry(damaged, index[0]!)).toThrow(/CRC mismatch/);
    // Duplicate names in a hand-built archive are refused by index.
    const dup = await zipToBuffer([
      { name: "a.txt", method: 0, data: new Uint8Array([1]) },
      { name: "a.txt", method: 0, data: new Uint8Array([2]) },
    ]);
    expect(() => readZipIndex(dup)).toThrow(/twice/);
  });

  it("rejects zip bombs by ratio and size caps", async () => {
    const bomb = await zipToBuffer([
      { name: "bomb.ndjson", method: 8, data: new Uint8Array(5_000_000) },
    ]);
    expect(() =>
      readZipIndex(bomb, {
        maxEntries: 10,
        maxEntryBytes: 10_000_000,
        maxTotalBytes: 10_000_000,
        maxRatio: 50,
      }),
    ).toThrow(/ratio/);
    expect(() =>
      readZipIndex(bomb, {
        maxEntries: 10,
        maxEntryBytes: 1000,
        maxTotalBytes: 10_000_000,
        maxRatio: 10000,
      }),
    ).toThrow(/too large/);
  });
});

describe("Telegram parts", () => {
  it("split plan respects the 49MB cap and covers every byte", () => {
    const total = TELEGRAM_PART_MAX_BYTES * 2 + 123;
    const plan = splitPlan(total);
    expect(plan).toHaveLength(3);
    expect(plan[0]).toMatchObject({ index: 1, total: 3, start: 0 });
    expect(plan[2]!.end).toBe(total);
    for (const part of plan) {
      expect(part.end - part.start).toBeLessThanOrEqual(TELEGRAM_PART_MAX_BYTES);
    }
    expect(splitPlan(100)).toHaveLength(1);
    expect(backupFileName("2026-12-13")).toBe("salesnstock-backup-2026-12-13.zip");
    expect(partFileName("a.zip", 2, 3)).toBe("a.zip.part002-of-003");
    expect(parsePartFileName("a.zip.part002-of-003")).toEqual({
      base: "a.zip",
      index: 2,
      total: 3,
    });
  });

  it("restore parts must be complete, unique and from one backup", () => {
    const ordered = orderRestoreParts([
      { name: "b.zip.part002-of-002" },
      { name: "b.zip.part001-of-002" },
    ]);
    expect(ordered.map((f) => f.name)).toEqual(["b.zip.part001-of-002", "b.zip.part002-of-002"]);
    expect(() => orderRestoreParts([{ name: "b.zip.part002-of-002" }])).toThrow(/missing/);
    expect(() =>
      orderRestoreParts([{ name: "b.zip.part001-of-002" }, { name: "b.zip.part001-of-002" }]),
    ).toThrow(/twice/);
    expect(() =>
      orderRestoreParts([{ name: "a.zip.part001-of-002" }, { name: "b.zip.part002-of-002" }]),
    ).toThrow(/same backup/);
    expect(orderRestoreParts([{ name: "whole.zip" }])).toHaveLength(1);
  });

  it("sendBackupToTelegram splits, names and captions parts with sha256", async () => {
    const zip = new Uint8Array(TELEGRAM_PART_MAX_BYTES + 10);
    const sent: { name: string; caption: string }[] = [];
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      const form = init?.body as FormData;
      const doc = form.get("document") as File;
      sent.push({ name: doc.name, caption: String(form.get("caption")) });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const result = await sendBackupToTelegram(zip, {
      token: "test-token",
      chatId: "123",
      fileName: "salesnstock-backup-2026-12-13.zip",
      date: "2026-12-13",
      zipSha256: "a".repeat(64),
      fetchFn: fetchFn as never,
    });
    expect(result.parts).toBe(2);
    expect(sent.map((s) => s.name)).toEqual([
      "salesnstock-backup-2026-12-13.zip.part001-of-002",
      "salesnstock-backup-2026-12-13.zip.part002-of-002",
    ]);
    expect(sent[0]!.caption).toContain("part 1/2");
    expect(sent[0]!.caption).toContain("part sha256:");
  });
});

describe("auto-backup schedule + catch-up", () => {
  it("22:00 Dhaka slot: due after 22:00, missed days caught up (max 3 back)", () => {
    expect(AUTO_BACKUP_TIME).toBe("22:00");
    // 2026-12-13 21:59 Dhaka = 15:59 UTC: today not due yet.
    const before = dueCatchupDates(new Date("2026-12-13T15:59:00Z"), AUTO_BACKUP_TIME);
    expect(before).not.toContain("2026-12-13");
    expect(before).toContain("2026-12-12");
    // 22:00 Dhaka = 16:00 UTC: today due.
    const at = dueCatchupDates(new Date("2026-12-13T16:00:00Z"), AUTO_BACKUP_TIME);
    expect(at).toContain("2026-12-13");
    expect(at).toHaveLength(4); // today + 3 catch-up days
  });

  it("marker decisions prevent duplicates; failed backup retries are throttled", () => {
    const now = new Date("2026-12-13T16:05:00Z");
    expect(markerDecision(null, now)).toBe("claim");
    expect(markerDecision({ status: "sent", updated_at: now.toISOString() }, now)).toBe("skip");
    expect(autoBackupRetryDue(null, now)).toBe(true);
    expect(autoBackupRetryDue({ status: "sent", updated_at: now.toISOString() }, now)).toBe(false);
    expect(
      autoBackupRetryDue(
        { status: "failed", updated_at: new Date(now.getTime() - 5 * 60000).toISOString() },
        now,
      ),
    ).toBe(false);
    expect(
      autoBackupRetryDue(
        { status: "failed", updated_at: new Date(now.getTime() - 31 * 60000).toISOString() },
        now,
      ),
    ).toBe(true);
  });
});

describe("settings UI gate + i18n", () => {
  it("backup card is Super Admin only, not canEdit", () => {
    expect(settingsRaw).toContain("{isSuperAdmin && <AdminBackupCard />}");
    expect(settingsRaw).not.toContain("Application Data Backup & Restore");
  });

  it("every backup card string has a Bangla translation", () => {
    const dictKeys = new Set([
      ...[...i18nRaw.matchAll(/^\s{2}"((?:[^"\\]|\\.)*)":/gm)].map((m) => m[1]),
      ...[...i18nRaw.matchAll(/^\s{2}([A-Za-z]+):/gm)].map((m) => m[1]),
    ]);
    const used = [...cardRaw.matchAll(/\bt\(\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!);
    const missing = [...new Set(used)].filter((s) => !dictKeys.has(s));
    expect(missing).toEqual([]);
  });
});

/* -------------------------------------------------- stub round-trip */

function stubAdmin(orphanAvatar = false) {
  const snapshotRows = new Map<string, unknown[]>();
  for (const table of BACKUP_TABLES) snapshotRows.set(table, []);
  snapshotRows.set("branches", [{ id: "b1", name: "TECNO Konabari" }]);
  snapshotRows.set("profiles", [{ id: "user-1", full_name: "Admin" }]);
  snapshotRows.set("user_roles", [{ user_id: "user-1", role: "super_admin" }]);
  snapshotRows.set("chat_messages", [
    { id: "m1", body: "hello", reply_to: null },
    { id: "m2", body: "reply", reply_to: "m1" },
  ]);
  const counts = Object.fromEntries(
    [...snapshotRows.entries()].map(([t, rows]) => [t, rows.length]),
  );
  const storageObjects = new Map<string, Map<string, Uint8Array>>([
    ["chat-voice", new Map([["conv1/voice.webm", new Uint8Array([1, 2, 3])]])],
    ["chat-media", new Map()],
    [
      "avatars",
      new Map([
        ["user-1.jpg", new Uint8Array([9, 9])],
        ...(orphanAvatar
          ? [["user-1/avatar/ghost.jpg", new Uint8Array([1])] as [string, Uint8Array]]
          : []),
      ]),
    ],
    ["call-recordings", new Map()],
    ["nightly-reports", new Map([["2026-12-13/report.pdf", new Uint8Array([7])]])],
  ]);
  const staged: { import_id: string; table_name: string; row_data: unknown }[] = [];

  const admin = {
    rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === "backup_snapshot_create") {
        return {
          data: {
            snapshot_id: "snap-1",
            counts,
            total_rows: Object.values(counts).reduce((a, b) => a + b, 0),
            created_at: "2026-12-13T16:00:00.000Z",
          },
          error: null,
        };
      }
      if (name === "backup_snapshot_drop") return { data: true, error: null };
      if (name === "backup_missing_auth_users") {
        const ids = args["_ids"] as string[];
        return { data: ids.filter((id) => id !== "user-1"), error: null };
      }
      throw new Error(`unexpected rpc ${name}`);
    }),
    from: vi.fn((table: string) => {
      if (table === "admin_backup_snapshot_rows") {
        let tableName = "";
        const builder = {
          select: () => builder,
          eq: (col: string, value: string) => {
            if (col === "table_name") tableName = value;
            return builder;
          },
          order: () => builder,
          range: async (from: number, to: number) => ({
            data: (snapshotRows.get(tableName) ?? [])
              .slice(from, to + 1)
              .map((row_data) => ({ row_data })),
            error: null,
          }),
        };
        return builder;
      }
      if (table === "admin_backup_imports") {
        return {
          insert: async () => ({ error: null }),
          delete: () => ({ eq: async () => ({ error: null }) }),
        };
      }
      if (table === "admin_backup_import_rows") {
        return {
          insert: async (batch: typeof staged) => {
            staged.push(...batch);
            return { error: null };
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    }),
    storage: {
      from: vi.fn((bucket: string) => ({
        list: async (prefix: string) => {
          const objects = storageObjects.get(bucket) ?? new Map();
          const names = new Map<string, { id: string | null; metadata?: object }>();
          for (const path of objects.keys()) {
            if (prefix && !path.startsWith(`${prefix}/`)) continue;
            const rest = prefix ? path.slice(prefix.length + 1) : path;
            const [head, ...tail] = rest.split("/");
            if (tail.length > 0) names.set(head!, { id: null });
            else {
              names.set(head!, {
                id: `id-${path}`,
                metadata: { size: objects.get(path)!.length, mimetype: "application/octet-stream" },
              });
            }
          }
          return {
            data: [...names.entries()].map(([name, v]) => ({ name, ...v })),
            error: null,
          };
        },
        download: async (path: string) => {
          if (path.includes("ghost")) {
            return { data: null, error: { message: "Object not found" } };
          }
          const bytes = storageObjects.get(bucket)?.get(path);
          if (!bytes) return { data: null, error: { message: "not found" } };
          return { data: { arrayBuffer: async () => bytes.buffer }, error: null };
        },
      })),
    },
  };
  return { admin: admin as never, staged };
}

describe("stub export -> validate round-trip", () => {
  it("exports all tables + storage, then validates and stages the same zip", async () => {
    const { admin, staged } = stubAdmin();
    const { zip, manifest, sha256 } = await buildBackupZipBuffer(admin, "user-1", {
      label: "stub",
      backupDate: null,
    });
    expect(manifest.tables).toHaveLength(146);
    expect(manifest.totalRows).toBe(5);
    expect(manifest.totalStorageObjects).toBe(3);
    expect(manifest.buckets.map((b) => b.bucket)).toEqual([...BACKUP_BUCKETS]);
    expect(sha256).toBe(createHash("sha256").update(zip).digest("hex"));

    const preview = await validateAndStageRestore(admin, "user-1", zip, {
      expectedZipSha256: sha256,
    });
    expect(preview.totalRows).toBe(5);
    expect(preview.totalStorageObjects).toBe(3);
    expect(preview.missingAuthUsers).toEqual([]);
    expect(staged).toHaveLength(5);
    expect(staged.filter((r) => r.table_name === "chat_messages")).toHaveLength(2);
  });

  it("rejects a tampered zip and a wrong expected checksum", async () => {
    const { admin } = stubAdmin();
    const { zip } = await buildBackupZipBuffer(admin, "user-1", {
      label: "stub",
      backupDate: null,
    });
    await expect(
      validateAndStageRestore(admin, "user-1", zip, { expectedZipSha256: "f".repeat(64) }),
    ).rejects.toThrow(/checksum mismatch/i);
    const tampered = new Uint8Array(zip);
    // Flip a byte inside the stored voice object.
    const at = tampered.findIndex(
      (b, i) => b === 1 && tampered[i + 1] === 2 && tampered[i + 2] === 3,
    );
    tampered[at] = 42;
    await expect(validateAndStageRestore(admin, "user-1", tampered, {})).rejects.toThrow(
      /CRC mismatch|Checksum mismatch/,
    );
  });
  it("orphan storage object warns and continues, never hard-fails (2026-12-13)", async () => {
    const { admin } = stubAdmin(true);
    const { zip, manifest } = await buildBackupZipBuffer(admin, "user-1", {
      label: "stub",
      backupDate: null,
    });
    expect(manifest.warnings).toHaveLength(1);
    expect(manifest.warnings![0]).toMatchObject({
      bucket: "avatars",
      path: "user-1/avatar/ghost.jpg",
    });
    expect(manifest.totalStorageObjects).toBe(3);
    expect(validateManifest(manifest).problems).toEqual([]);
    const preview = await validateAndStageRestore(admin, "user-1", zip, {});
    expect(preview.totalStorageObjects).toBe(3);
  });
});

describe("auto-backup store parts (2026-12-20 size failure)", () => {
  it("part cap stays safely under the 50MB Supabase project upload cap", () => {
    expect(AUTO_BACKUP_STORE_PART_MAX_BYTES).toBeLessThan(50_000_000);
    // The live zip crossed 50MB after 2026-12-17 (31.0MB stored);
    // a 62MB zip must now store as parts, never one object.
    const plan = storedBackupPlan("salesnstock-backup-2026-12-23.zip", 62_000_000);
    expect(plan.length).toBeGreaterThan(1);
    for (const part of plan) {
      expect(part.end - part.start).toBeLessThanOrEqual(AUTO_BACKUP_STORE_PART_MAX_BYTES);
    }
    expect(plan.map((p) => p.name)).toEqual([
      "salesnstock-backup-2026-12-23.zip.part001-of-002",
      "salesnstock-backup-2026-12-23.zip.part002-of-002",
    ]);
    // Restore already accepts exactly these names, in order.
    expect(orderRestoreParts(plan.map((p) => ({ name: p.name }))).map((f) => f.name)).toEqual(
      plan.map((p) => p.name),
    );
  });

  it("a backup that fits keeps the plain single-file name and path", () => {
    expect(storedBackupPlan("salesnstock-backup-2026-12-17.zip", 31_022_853)).toEqual([
      {
        name: "salesnstock-backup-2026-12-17.zip",
        index: 1,
        total: 1,
        start: 0,
        end: 31_022_853,
      },
    ]);
    expect(
      storedBackupPaths("2026-12-17", "salesnstock-backup-2026-12-17.zip", 31_022_853),
    ).toEqual(["auto/2026-12-17/salesnstock-backup-2026-12-17.zip"]);
  });

  it("storeAutoBackupZip uploads parts under a hard object cap and reassembles exactly", async () => {
    const cap = 1000;
    const objects = new Map<string, Uint8Array>();
    // Stale extra part from an earlier larger attempt for the date.
    objects.set(
      "auto/2026-12-23/salesnstock-backup-2026-12-23.zip.part003-of-003",
      new Uint8Array(5),
    );
    const admin = {
      storage: {
        from: () => ({
          upload: async (path: string, body: Uint8Array) => {
            if (body.length > cap) {
              return { error: { message: "The object exceeded the maximum allowed size" } };
            }
            objects.set(path, new Uint8Array(body));
            return { error: null };
          },
          list: async (prefix: string) => ({
            data: [...objects.keys()]
              .filter((path) => path.startsWith(`${prefix}/`))
              .map((path) => ({ name: path.slice(prefix.length + 1), id: `id-${path}` })),
            error: null,
          }),
          remove: async (paths: string[]) => {
            for (const path of paths) objects.delete(path);
            return { error: null };
          },
        }),
      },
    };
    const zip = new Uint8Array(2500).map((_, i) => i % 251);
    const result = await storeAutoBackupZip(
      admin as never,
      "2026-12-23",
      "salesnstock-backup-2026-12-23.zip",
      zip,
      cap,
    );
    expect(result.storedParts).toBe(3);
    expect(result.storedPath).toBe(result.storedPaths[0]);
    const reassembled = new Uint8Array(zip.length);
    let at = 0;
    for (const path of result.storedPaths) {
      const part = objects.get(path)!;
      expect(part.length).toBeLessThanOrEqual(cap);
      reassembled.set(part, at);
      at += part.length;
    }
    expect(reassembled).toEqual(zip);
    // Stale part from the earlier attempt is gone; only this store remains.
    expect([...objects.keys()].sort()).toEqual([...result.storedPaths].sort());
  });

  it("migration 0100 sets the explicit bucket limit and is journal idx 100", () => {
    const journal = JSON.parse(journalRaw) as { entries: { idx: number; tag: string }[] };
    const at = journal.entries.findIndex((e) => e.idx === 100);
    expect(journal.entries[at]).toMatchObject({ idx: 100, tag: "0100_admin_backups_bucket_limit" });
    expect(journal.entries[at - 1]).toMatchObject({ idx: 99 });
    const mig100 = mig100Raw.toLowerCase();
    expect(mig100).toContain("file_size_limit");
    expect(mig100).toContain("1073741824");
    expect(mig100).toContain("on conflict (id) do update");
    // No schema change: backup format version stays 98.
    expect(BACKUP_SCHEMA_VERSION).toBe(127);
  });
});
