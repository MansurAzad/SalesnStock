// Pins for migration 0087 (E2E audit DB/security fixes): finance-case
// uniqueness, chat column grants + immutable triggers + insert window,
// Super-Admin-only backup/restore/reset/delete/adjust wrappers,
// bootstrap-on-empty-user_roles, any-role read policies, offline
// backdate cap, recording answered/recent + first-write-final, avatar
// staff-role read, push host allowlist, reserved manual-income
// categories. Static assertions only — the migration itself carries a
// guard DO block that verifies the live objects after apply.
import { describe, expect, it } from "vitest";
import migRaw from "../../drizzle/migrations/0087_e2e_audit_fixes.sql?raw";
import journalRaw from "../../drizzle/migrations/meta/_journal.json?raw";

const mig = migRaw.toLowerCase();

describe("0087 journal", () => {
  it("is registered as idx 87 after 0086", () => {
    const journal = JSON.parse(journalRaw) as {
      entries: { idx: number; tag: string }[];
    };
    const last = journal.entries[journal.entries.length - 1];
    expect(last).toMatchObject({ idx: 87, tag: "0087_e2e_audit_fixes" });
    expect(journal.entries[journal.entries.length - 2]).toMatchObject({
      idx: 86,
      tag: "0086_nightly_reports",
    });
  });
});

describe("0087 item 1 — one active finance case per sale", () => {
  it("partial unique index excludes cancelled/reversed", () => {
    expect(mig).toContain("create unique index if not exists finance_cases_one_active_per_sale");
    expect(mig).toContain("on public.finance_cases (sale_id)");
    expect(mig).toContain("status not in ('cancelled', 'reversed')");
  });

  it("skips only the index (with a warning) if duplicates already exist", () => {
    expect(mig).toContain("group by sale_id having count(*) > 1");
    expect(mig).toContain("raise warning '0087: duplicate active finance_cases");
  });

  it("insert policy keeps the 0051 checks and adds no-second-active-case", () => {
    expect(mig).toContain('drop policy if exists "insert cases" on public.finance_cases');
    expect(mig).toContain("not public.has_active_finance_case(sale_id)");
    expect(mig).toContain("finance_cases.amount = s.total - s.paid");
    expect(mig).toContain("s.status <> 'returned'");
  });
});

describe("0087 item 2 — chat column grants, triggers, insert window", () => {
  it("revokes table UPDATE and grants only the client-updated columns", () => {
    expect(mig).toContain("revoke update on public.chat_participants from authenticated");
    expect(mig).toContain("revoke update on public.chat_messages from authenticated");
    expect(mig).toContain(
      "grant update (last_read_at, muted) on public.chat_participants to authenticated",
    );
    expect(mig).toContain(
      "grant update (body, edited_at, deleted_at, voice_url, file_url, file_name, file_size)",
    );
    expect(mig).toContain("grant update (title, avatar_url) on public.chat_conversations");
    // Identity columns are never in an UPDATE grant.
    expect(mig).not.toMatch(/grant update \([^)]*(sender_id|conversation_id|kind|created_at)/);
    expect(mig).not.toMatch(/grant update \([^)]*(role|user_id|joined_at)/);
  });

  it("anon/public lose all chat table privileges", () => {
    expect(mig).toContain("revoke all on public.chat_participants from public, anon");
    expect(mig).toContain("revoke all on public.chat_messages from public, anon");
  });

  it("immutable triggers lock message and participant identity", () => {
    expect(mig).toContain("create trigger chat_messages_immutable_guard");
    expect(mig).toContain("new.conversation_id is distinct from old.conversation_id");
    expect(mig).toContain("new.sender_id is distinct from old.sender_id");
    expect(mig).toContain("new.kind is distinct from old.kind");
    expect(mig).toContain("new.created_at is distinct from old.created_at");
    expect(mig).toContain("create trigger chat_participants_immutable_guard");
    expect(mig).toContain("new.role is distinct from old.role");
  });

  it("participants insert: creator only within 5 minutes, admin rows self-only", () => {
    expect(mig).toContain('drop policy if exists "chat participants insert"');
    expect(mig).toContain("c.created_at > now() - interval '5 minutes'");
    expect(mig).toContain("public.is_chat_admin(conversation_id)");
    expect(mig).toContain("role = 'member'");
  });
});

describe("0087 rename-protect wrappers (items 3, 6, 7, 11)", () => {
  it("renames each current function to its _0087_inner exactly once", () => {
    for (const inner of [
      "reset_admin_data_0087_inner",
      "restore_admin_payload_0087_inner",
      "restore_admin_backup_0087_inner",
      "create_admin_backup_0087_inner",
      "delete_sale_0087_inner",
      "delete_purchase_0087_inner",
      "delete_product_0087_inner",
      "delete_inventory_item_0087_inner",
      "adjust_inventory_0087_inner",
      "apply_offline_op_0087_inner",
      "add_manual_income_0087_inner",
      "update_manual_income_0087_inner",
    ]) {
      expect(mig).toContain(inner);
    }
    // Guarded rename: inner exists = re-run, skip (never rename wrapper).
    expect(mig).toContain("to_regprocedure('public.' || v_inner_sig) is not null");
    expect(mig).toContain("alter function public.%s rename to %i");
  });

  it("inners are not executable by authenticated/anon/public", () => {
    expect(mig).toContain(
      "revoke all on function public.delete_sale_0087_inner(uuid, text, boolean)",
    );
    expect(mig).toContain("from public, anon, authenticated");
  });
});

describe("0087 item 3 — backup/restore/reset Super Admin only", () => {
  it("wrappers gate on super_admin before calling the inner", () => {
    for (const [fn, inner] of [
      ["reset_admin_data(_scope text, _confirmation text)", "reset_admin_data_0087_inner"],
      [
        "restore_admin_payload(_payload jsonb, _confirmation text)",
        "restore_admin_payload_0087_inner",
      ],
      [
        "restore_admin_backup(_backup_id uuid, _confirmation text)",
        "restore_admin_backup_0087_inner",
      ],
      [
        "create_admin_backup(_label text default 'application data backup')",
        "create_admin_backup_0087_inner",
      ],
    ]) {
      const at = mig.indexOf(`create or replace function public.${fn}`);
      expect(at, fn).toBeGreaterThan(-1);
      const body = mig.slice(at, at + 600);
      expect(body).toContain("has_role(auth.uid(), 'super_admin')");
      expect(body).toContain(inner!);
      expect(body.indexOf("super_admin")).toBeLessThan(body.indexOf(inner!));
    }
  });

  it("admin_backups read/delete policies are super_admin, not can_write_hq", () => {
    expect(mig).toContain('create policy "hq read admin backups"');
    expect(mig).toContain('create policy "hq delete admin backups"');
    const section = mig.slice(mig.indexOf('"hq read admin backups"'));
    expect(section.slice(0, 700)).toContain("has_role((select auth.uid()), 'super_admin')");
    expect(section.slice(0, 700)).not.toContain("can_write_hq");
  });
});

describe("0087 item 4 — bootstrap only when user_roles is empty", () => {
  it("handle_new_user no longer bootstraps on missing super_admin", () => {
    const at = mig.indexOf("create or replace function public.handle_new_user()");
    const body = mig.slice(at, at + 700);
    expect(body).toContain("if not exists (select 1 from public.user_roles) then");
    expect(body).not.toContain("where role = 'super_admin'");
    expect(body).toContain("pg_advisory_xact_lock");
  });
});

describe("0087 item 5 — any-role read policies", () => {
  it("partners/suppliers/settings/products require has_any_role", () => {
    expect(mig).toContain('alter policy "read partners" on public.finance_partners');
    expect(mig).toContain('alter policy "read suppliers" on public.suppliers');
    expect(mig).toContain('alter policy "read settings" on public.app_settings');
    expect(mig).toContain('alter policy "read products" on public.products');
    // Products keeps its 0033 branch gate.
    expect(mig).toContain("public.can_access_product((select auth.uid()), id)");
    expect(mig).not.toMatch(/create policy[^;]*using \(true\)/);
  });
});

describe("0087 item 6 — destructive RPCs Super Admin only", () => {
  it.each([
    [
      "delete_sale(_sale uuid, _reason text, _force_paid boolean default false)",
      "delete_sale_0087_inner",
    ],
    [
      "delete_purchase(_purchase uuid, _reason text, _force_paid boolean default false)",
      "delete_purchase_0087_inner",
    ],
    ["delete_product(_product uuid, _reason text)", "delete_product_0087_inner"],
    ["delete_inventory_item(_item uuid, _reason text)", "delete_inventory_item_0087_inner"],
    ["adjust_inventory(_item uuid, _direction text, _reason text)", "adjust_inventory_0087_inner"],
  ])("%s gates before delegating", (fn, inner) => {
    const at = mig.indexOf(`create or replace function public.${fn}`);
    expect(at, fn).toBeGreaterThan(-1);
    const body = mig.slice(at, at + 600);
    expect(body).toContain("has_role(auth.uid(), 'super_admin')");
    expect(body.indexOf("super_admin")).toBeLessThan(body.indexOf(inner!));
  });
});

describe("0087 item 7 — offline backdate cap", () => {
  it("rejects queued_at older than 30 days or future-dated", () => {
    expect(mig).toContain("_queued_at < now() - interval '30 days'");
    expect(mig).toContain("_queued_at > now() + interval '1 day'");
    expect(mig).toContain("more than 30 days old");
  });

  it("already-recorded client_ref still delegates (idempotent replay)", () => {
    expect(mig).toContain(
      "if not exists (select 1 from public.offline_ops where client_ref = _client_ref)",
    );
    expect(mig).toContain("return public.apply_offline_op_0087_inner(");
  });
});

describe("0087 item 8 — call recordings answered/recent, first write final", () => {
  it("can_upload requires answered + ended/accepted within 7 days", () => {
    const at = mig.indexOf("create or replace function public.can_upload_call_recording");
    const body = mig.slice(
      at,
      mig.indexOf("create or replace function public.record_call_recording"),
    );
    expect(body).toContain("answered_at is not null");
    expect(body).toContain("status = 'ended'");
    expect(body).toContain("ended_at >= now() - interval '7 days'");
    expect(body).toContain("status = 'accepted'");
    // A different existing path blocks upload (first write final).
    expect(body).toContain("storage_path <> _path");
  });

  it("record RPC: same window, ON CONFLICT DO NOTHING, different path refused", () => {
    const at = mig.indexOf("create or replace function public.record_call_recording");
    const body = mig.slice(at, at + 4200);
    expect(body).toContain("answered_at is not null");
    expect(body).toContain("on conflict (call_id, recorded_by) do nothing");
    expect(body).not.toContain("on conflict (call_id, recorded_by) do update");
    expect(body).toContain("already exists and cannot be replaced");
    expect(body).toContain("v_row.storage_path <> _storage_path");
  });
});

describe("0087 item 9 — avatar SELECT requires staff role", () => {
  it("avatars read policy adds has_any_role, guarded for local DBs", () => {
    expect(mig).toContain('drop policy if exists "avatars read for staff" on storage.objects');
    expect(mig).toContain("bucket_id = 'avatars'");
    expect(mig).toContain("public.has_any_role((select auth.uid()))");
    expect(mig).toContain("to_regclass('storage.objects') is null");
  });
});

describe("0087 item 10 — push endpoint host allowlist", () => {
  it("allowlist covers FCM, Apple, Mozilla and Windows hosts only", () => {
    expect(mig).toContain("create or replace function public.is_allowed_push_endpoint");
    expect(mig).toContain("fcm\\.googleapis\\.com");
    expect(mig).toContain("[a-z0-9-]+\\.push\\.apple\\.com");
    expect(mig).toContain("updates\\.push\\.services\\.mozilla\\.com");
    expect(mig).toContain("[a-z0-9-]+\\.notify\\.windows\\.com");
  });

  it("save_push_subscription uses the allowlist, not bare https", () => {
    const at = mig.indexOf("create or replace function public.save_push_subscription");
    const body = mig.slice(at, at + 1600);
    expect(body).toContain("not public.is_allowed_push_endpoint(_endpoint)");
    expect(body).not.toContain("not like 'https://%'");
  });

  it("table trigger stops the direct-upsert fallback bypassing the RPC", () => {
    expect(mig).toContain("create trigger push_subscriptions_endpoint_allowlist");
    expect(mig).toContain("before insert or update of endpoint on public.push_subscriptions");
  });

  it("guard self-tests good and lookalike hosts", () => {
    expect(mig).toContain("is_allowed_push_endpoint('https://fcm.googleapis.com/fcm/send/abc')");
    expect(mig).toContain("is_allowed_push_endpoint('https://push.example/abc')");
    expect(mig).toContain("fcm.googleapis.com.evil.example");
  });
});

describe("0087 item 11 — reserved manual-income categories", () => {
  it("blocklist carries the exact system category strings", () => {
    for (const cat of [
      "'sales'",
      "'sale'",
      "'down payment'",
      "'sale refund'",
      "'finance_settlement'",
      "'finance_settlement_reversal'",
      "'installment'",
      "'hq deposit'",
      "'purchase payment'",
      "'supplier refund'",
      "'finance partner receipt'",
      "'finance partner payment'",
      "'reversal'",
    ]) {
      expect(mig).toContain(cat);
    }
    // Normalised comparison: case/whitespace tricks cannot slip past.
    expect(mig).toContain("lower(regexp_replace(trim(coalesce(_category, '')), '\\s+', ' ', 'g'))");
  });

  it("add and update wrappers refuse reserved categories", () => {
    const add = mig.indexOf("create or replace function public.add_manual_income(");
    expect(mig.slice(add, add + 700)).toContain("is_reserved_manual_income_category(_category)");
    expect(mig.slice(add, add + 700)).toContain("add_manual_income_0087_inner");
    const upd = mig.indexOf("create or replace function public.update_manual_income(");
    expect(mig.slice(upd, upd + 1200)).toContain("is_reserved_manual_income_category(_category)");
    expect(mig.slice(upd, upd + 1200)).toContain("update_manual_income_0087_inner");
  });
});

describe("0087 guard block + idempotency shape", () => {
  it("fails loudly if pieces did not land", () => {
    expect(mig).toContain("0087 not applied");
    expect(mig).toContain(
      "has_column_privilege('authenticated', 'public.chat_messages', 'sender_id', 'update')",
    );
    expect(mig).toContain("raise notice '0087 guard:");
  });

  it("no destructive DDL on data tables", () => {
    expect(mig).not.toMatch(/drop table/);
    expect(mig).not.toMatch(/truncate/);
    expect(mig).not.toMatch(/delete from public\./);
  });
});
