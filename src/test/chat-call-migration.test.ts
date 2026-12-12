// Pins for the audio-call migration (0082): the RPC-only state
// machine, own-call RLS, private signaling channel authorization and
// the call-log message kind. Same guard style as the chat v2/v3 pins —
// they catch a regression that edits the migration after it was
// verified on a local PostgreSQL (fresh stub + double-apply + RLS
// scenarios).
import { describe, expect, it } from "vitest";
import mig0082Raw from "../../drizzle/migrations/0082_chat_calls.sql?raw";
import journalRaw from "../../drizzle/migrations/meta/_journal.json?raw";
import viteConfigRaw from "../../vite.config.ts?raw";

const mig0082 = mig0082Raw.toLowerCase();

describe("audio calls migration (0082)", () => {
  it("creates chat_calls with the full status set and party check", () => {
    expect(mig0082).toContain("create table if not exists public.chat_calls");
    for (const status of [
      "ringing",
      "accepted",
      "declined",
      "ended",
      "missed",
      "cancelled",
      "busy",
    ]) {
      expect(mig0082).toContain(`'${status}'`);
    }
    expect(mig0082).toContain("caller_id <> callee_id");
    expect(mig0082).toContain("references public.chat_conversations");
  });

  it("state changes only via SECURITY DEFINER RPCs; clients get SELECT-own only", () => {
    for (const fn of [
      "create_chat_call",
      "accept_chat_call",
      "decline_chat_call",
      "cancel_chat_call",
      "miss_chat_call",
      "end_chat_call",
    ]) {
      expect(mig0082).toContain(`create or replace function public.${fn}`);
      expect(mig0082).toContain(`grant execute on function public.${fn}(uuid) to authenticated`);
    }
    expect(mig0082).toContain("security definer");
    expect(mig0082).toContain("grant select on public.chat_calls to authenticated");
    expect(mig0082).toContain("revoke insert, update, delete on public.chat_calls");
    expect(mig0082).toContain('"chat calls select own"');
    // Internal helpers are not callable by clients.
    expect(mig0082).toContain(
      "revoke all on function public.chat_call_transition(uuid, text) from public, anon, authenticated",
    );
    expect(mig0082).toContain(
      "revoke all on function public.insert_chat_call_log(uuid) from public, anon, authenticated",
    );
  });

  it("create validates direct chat + participant; busy and glare handled", () => {
    expect(mig0082).toContain("'direct'");
    expect(mig0082).toContain("audio calls are only for one-to-one chats");
    expect(mig0082).toContain("pg_advisory_xact_lock");
    expect(mig0082).toContain("'busy'");
    expect(mig0082).toContain("expire_stale_chat_calls");
  });

  it("call-log kind 'call' joins the message kind check", () => {
    expect(mig0082).toContain("check (kind in ('text', 'voice', 'image', 'file', 'call'))");
    expect(mig0082).toContain("insert into public.chat_messages");
    expect(mig0082).toContain("মিসড অডিও কল");
  });

  it("private signaling channel: realtime.messages policies for the two parties", () => {
    expect(mig0082).toContain("can_use_chat_call_channel");
    expect(mig0082).toContain("realtime.messages");
    expect(mig0082).toContain("realtime.topic()");
    expect(mig0082).toContain("'call:%'");
  });

  it("realtime publication add is guarded; second run is a no-op; guard fails loudly", () => {
    expect(mig0082).toContain("supabase_realtime");
    expect(mig0082).toContain("pg_publication_tables");
    expect(mig0082).toContain("0082 not applied");
    expect(mig0082).toMatch(/drop policy if exists/);
  });

  it("journal carries idx 82 and the SW import is bumped to v4", () => {
    const journal = JSON.parse(journalRaw) as {
      entries: { idx: number; tag: string }[];
    };
    expect(journal.entries.find((e) => e.idx === 82)?.tag).toBe("0082_chat_calls");
    expect(viteConfigRaw).toContain('importScripts: ["push-sw-v5.js", "widget-sw-v1.js"]');
  });

  it("touches no money, stock, sales or transfer table or function", () => {
    for (const name of [
      "public.sales",
      "public.transactions",
      "public.inventory_items",
      "public.customers",
      "public.stock_transfers",
      "create_sale",
      "create_transfer",
      "settle_finance",
      "partner_payment",
    ]) {
      expect(mig0082).not.toContain(name);
    }
  });
});
