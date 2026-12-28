import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  canManageWhatsapp,
  canUseWhatsapp,
  isValidBdPhone,
  isWhatsappLimited,
  missingWaVariables,
  normalizeBdPhone,
  renderWaTemplate,
  shapeWaCentre,
  waExcelSheets,
  waMeLink,
  waReadyToSend,
  waSummaryLine,
  WA_KINDS,
  WA_PROVIDER_ENV_VARS,
  type WaQueueRow,
} from "@/lib/whatsapp-queue";
import { sendWhatsAppApiMessage, whatsappProviderConfig } from "@/lib/whatsapp-provider.server";
import { canAccessMenu, menuKeyForPath } from "@/lib/erp";
import {
  BACKUP_SCHEMA_VERSION,
  BACKUP_TABLES,
  BACKUP_TABLE_SINCE,
  RESET_SCOPE_TABLES,
} from "@/lib/admin-backup";
import migRaw from "../../drizzle/migrations/0122_whatsapp_queue_360.sql?raw";
import journalRaw from "../../drizzle/migrations/meta/_journal.json?raw";
import pageRaw from "../routes/_authenticated/whatsapp.tsx?raw";
import routeRaw from "../routes/api/whatsapp-send.ts?raw";
import i18nRaw from "../lib/i18n.tsx?raw";

const mig = migRaw.toLowerCase();

const row = (over: Partial<WaQueueRow>): WaQueueRow => ({
  id: "q1",
  template_kind: "retailer_due",
  lang: "bn",
  recipient_type: "retailer",
  recipient_name: "Shop",
  recipient_phone_raw: "01712345678",
  phone_normalized: "8801712345678",
  retailer_id: "r1",
  customer_id: null,
  branch_id: null,
  sr_user_id: null,
  source_type: "retailer_assignment",
  source_ref: "TECNO",
  message_body: "hello",
  status: "approved",
  scheduled_for: "2026-12-28T00:00:00Z",
  approved_at: null,
  manual_sent_at: null,
  provider_message_id: null,
  failure_reason: null,
  attempts: 0,
  created_at: "2026-12-28T00:00:00Z",
  can_approve: true,
  wa_link: "https://wa.me/8801712345678?text=hello",
  ...over,
});

describe("0122 BD phone normalisation", () => {
  it("normalises every BD format to 8801…", () => {
    for (const raw of [
      "01712345678",
      "+8801712345678",
      "8801712345678",
      "1712345678",
      "+880 1712-345678",
      "008801712345678",
    ]) {
      expect(normalizeBdPhone(raw)).toBe("8801712345678");
      expect(isValidBdPhone(raw)).toBe(true);
    }
  });

  it("rejects invalid numbers", () => {
    for (const raw of ["12345", "01212345678", "0171234567", "", null, "880212345678"]) {
      expect(normalizeBdPhone(raw)).toBeNull();
    }
  });

  it("wa.me link uses the normalised number and encodes text", () => {
    expect(waMeLink("01712345678", "বকেয়া ৳100")).toBe(
      `https://wa.me/8801712345678?text=${encodeURIComponent("বকেয়া ৳100")}`,
    );
    expect(waMeLink("123", "hi")).toBeNull();
  });
});

describe("0122 templates", () => {
  it("renders variables and keeps missing ones visible", () => {
    expect(
      renderWaTemplate("Hi {{name}}, due {{amount}} by {{due_date}}", {
        name: "Shop",
        amount: "100",
      }),
    ).toBe("Hi Shop, due 100 by {{due_date}}");
    expect(missingWaVariables("{{name}} {{amount}} {{name}}")).toEqual(["name", "amount"]);
  });

  it("seeds all 8 kinds in Bangla and English", () => {
    expect(WA_KINDS).toHaveLength(8);
    for (const kind of WA_KINDS) {
      expect(mig).toContain(`('${kind}','bn'`);
      expect(mig).toContain(`('${kind}','en'`);
    }
    expect(mig).toContain("on conflict (kind, lang) do nothing");
  });
});

describe("0122 permissions", () => {
  it("managers manage, SR/branch/sales use, others nothing", () => {
    for (const r of ["super_admin", "dealer_admin", "dealer_manager"]) {
      expect(canManageWhatsapp([r])).toBe(true);
      expect(canUseWhatsapp([r])).toBe(true);
    }
    for (const r of ["sr", "branch_manager", "sales"]) {
      expect(canManageWhatsapp([r])).toBe(false);
      expect(canUseWhatsapp([r])).toBe(true);
    }
    for (const r of ["accountant", "auditor", "owner"]) {
      expect(canUseWhatsapp([r])).toBe(false);
    }
    expect(isWhatsappLimited(["sales"])).toBe(true);
    expect(isWhatsappLimited(["sr"])).toBe(false);
  });

  it("menu is role-gated, never extra_menus", () => {
    const me = (roles: string[], menuGrants: string[] = []) => ({
      roles,
      canWriteHq: roles.includes("super_admin"),
      menuGrants,
    });
    expect(canAccessMenu("whatsapp", me(["dealer_manager"]))).toBe(true);
    expect(canAccessMenu("whatsapp", me(["sr"]))).toBe(true);
    expect(canAccessMenu("whatsapp", me(["branch_manager"]))).toBe(true);
    expect(canAccessMenu("whatsapp", me(["sales"]))).toBe(true);
    expect(canAccessMenu("whatsapp", me(["accountant"], ["whatsapp"]))).toBe(false);
    expect(canAccessMenu("whatsapp", me(["owner"]))).toBe(false);
    expect(menuKeyForPath("/whatsapp")).toBe("whatsapp");
  });

  it("SQL scopes SR own retailers, branch own branch, sales limited", () => {
    expect(mig).toContain("wa_row_visible");
    expect(mig).toContain("retailer_sr_assignments");
    expect(mig).toContain("wa_can_approve");
    expect(mig).toContain("only dealer approvers or the own-branch manager can approve");
  });
});

describe("0122 no fake sent", () => {
  it("generation queues only; approval never marks sent", () => {
    expect(mig).toContain("'queued'");
    expect(mig).not.toMatch(/insert into public\.whatsapp_queue[^;]*'manual_sent'/s);
    expect(mig).not.toMatch(/insert into public\.whatsapp_queue[^;]*'api_sent'/s);
  });

  it("manual_sent needs approved + schedule reached + confirm", () => {
    expect(mig).toContain("confirm that you actually sent this message in whatsapp");
    expect(mig).toContain("only an approved message can be marked manually sent");
    expect(mig).toContain("this message is scheduled for later");
    expect(pageRaw).toContain("I sent it — mark manually sent");
    expect(pageRaw).toContain("confirm: true");
  });

  it("api_sent is impossible without a provider message id", () => {
    expect(mig).toContain("status <> 'api_sent'");
    expect(mig).toContain("provider message id is required");
    expect(mig).toContain(
      "revoke all on function public.wa_record_api_result(\n  uuid, uuid, boolean, text, text)\n  from public, anon, authenticated",
    );
    expect(mig).toContain("to service_role");
  });

  it("provider is disabled without env credentials", async () => {
    expect(whatsappProviderConfig({}).configured).toBe(false);
    expect(whatsappProviderConfig({}).missing).toEqual([
      "WHATSAPP_ACCESS_TOKEN",
      "WHATSAPP_PHONE_NUMBER_ID",
    ]);
    const res = await sendWhatsAppApiMessage({
      toPhoneNormalized: "8801712345678",
      body: "hi",
      env: {},
    });
    expect(res).toMatchObject({ success: false, configured: false });
    expect(routeRaw).toContain("configured: false");
    expect(routeRaw).toContain("status: 503");
  });

  it("provider success needs Meta messages[0].id", async () => {
    const env = {
      WHATSAPP_ACCESS_TOKEN: "test-token",
      WHATSAPP_PHONE_NUMBER_ID: "123456",
    };
    const ok = await sendWhatsAppApiMessage({
      toPhoneNormalized: "8801712345678",
      body: "hi",
      env,
      fetchFn: async () =>
        new Response(JSON.stringify({ messages: [{ id: "wamid.1" }] }), {
          status: 200,
        }),
    });
    expect(ok).toEqual({ success: true, providerMessageId: "wamid.1" });
    const noId = await sendWhatsAppApiMessage({
      toPhoneNormalized: "8801712345678",
      body: "hi",
      env,
      fetchFn: async () => new Response(JSON.stringify({ messages: [] }), { status: 200 }),
    });
    expect(noId.success).toBe(false);
  });

  it("no credential is stored in DB/code settings", () => {
    expect(WA_PROVIDER_ENV_VARS).toContain("WHATSAPP_ACCESS_TOKEN");
    expect(mig).toContain("credentials are never stored here");
    expect(mig).not.toContain("access_token text");
    expect(pageRaw).not.toContain("access_token");
    expect(mig).toContain("whatsapp_api_enabled\n    boolean not null default false");
  });
});

describe("0122 queue guards", () => {
  it("opt-out, duplicate and throttle guards exist", () => {
    expect(mig).toContain("whatsapp_opt_outs");
    expect(mig).toContain("opted_out");
    expect(mig).toContain("uq_whatsapp_queue_open_dedupe");
    expect(mig).toContain("throttled_daily_cap");
    expect(mig).toContain("throttled_phone_cap");
    expect(mig).toContain("duplicate_window");
  });

  it("preview inserts nothing; generate queues candidates", () => {
    const preview = mig.slice(
      mig.indexOf("function public.wa_preview_generate"),
      mig.indexOf("function public.wa_generate"),
    );
    expect(preview).not.toContain("insert into public.whatsapp_queue");
    expect(mig).toContain("wa_candidates");
    for (const src of [
      "retailer_ledger",
      "customer_credit",
      "installments",
      "device_claims",
      "policy_accruals",
      "sales_orders",
      "device_warranties",
      "retailer_collections",
    ]) {
      expect(mig).toContain(src);
    }
  });

  it("ready-to-send is approved + scheduled only", () => {
    const now = new Date("2026-12-28T12:00:00Z");
    expect(
      waReadyToSend(
        [
          row({ id: "a" }),
          row({ id: "b", status: "queued" }),
          row({ id: "c", scheduled_for: "2027-01-01T00:00:00Z" }),
          row({ id: "d", status: "manual_sent" }),
        ],
        now,
      ).map((r) => r.id),
    ).toEqual(["a"]);
    expect(waSummaryLine({ queued: 2, approved: 1 })).toContain("Queued");
    expect(waSummaryLine({})).toBe("Queue is empty");
  });

  it("centre shaping + Excel sheets", () => {
    const centre = shapeWaCentre({
      queue: [row({})],
      summary: { approved: 1 },
      opt_outs: [],
    });
    expect(centre.settings.api_enabled).toBe(false);
    expect(centre.provider_env_vars).toContain("WHATSAPP_PHONE_NUMBER_ID");
    const sheets = waExcelSheets(centre);
    expect(sheets[0]!.rows).toHaveLength(2);
    expect(sheets[1]!.name).toBe("Opt-outs");
  });
});

describe("0122 migration wiring", () => {
  it("is journal idx 122 after 0121", () => {
    const journal = JSON.parse(journalRaw) as {
      entries: { idx: number; tag: string }[];
    };
    const at = journal.entries.findIndex((e) => e.idx === 122);
    expect(journal.entries[at]).toMatchObject({
      idx: 122,
      tag: "0122_whatsapp_queue_360",
    });
    expect(journal.entries[at - 1]).toMatchObject({ idx: 121 });
  });

  it("backup grows to 124 tables, schema 122, reset scopes wired", () => {
    expect(BACKUP_SCHEMA_VERSION).toBe(124);
    expect(BACKUP_TABLES).toHaveLength(138);
    for (const t of ["whatsapp_templates", "whatsapp_opt_outs", "whatsapp_queue"]) {
      expect(BACKUP_TABLES).toContain(t);
      expect(BACKUP_TABLE_SINCE[t]).toBe(122);
      expect(mig).toContain(`'${t}'`);
    }
    expect(RESET_SCOPE_TABLES.operational).toContain("whatsapp_queue");
    expect(RESET_SCOPE_TABLES.operational).toContain("whatsapp_opt_outs");
    expect(RESET_SCOPE_TABLES.operational).not.toContain("whatsapp_templates");
    expect(RESET_SCOPE_TABLES.master).toContain("whatsapp_templates");
    expect(RESET_SCOPE_TABLES.factory).toContain("whatsapp_templates");
    expect(mig).toContain("whatsapp_api_enabled = false");
  });

  it("audit-logged actions and Bangla dictionary", () => {
    for (const a of [
      "whatsapp_queue_create",
      "whatsapp_generate",
      "whatsapp_template_upsert",
      "whatsapp_opt_out_add",
      "whatsapp_settings",
      "whatsapp_api_sent",
    ]) {
      expect(mig).toContain(a);
    }
    expect(i18nRaw).toContain("WhatsApp সেন্টার");
    expect(i18nRaw).toContain("অনুমোদনের জন্য কিউতে দিন");
  });

  it("Accounts page is byte-identical to the 0121 state", () => {
    const accounts = readFileSync(join(process.cwd(), "src/routes/_authenticated/accounts.tsx"));
    expect(createHash("sha256").update(accounts).digest("hex")).toBe(
      "ba7e95d4f28ecf414f9201825ba5d3f59fd89fc52f5eb5b5e63c7cbfa5b2fb76",
    );
    expect(mig).not.toContain("daily_cash_records set");
    expect(mig).not.toContain("create or replace function public.create_sale");
  });
});
