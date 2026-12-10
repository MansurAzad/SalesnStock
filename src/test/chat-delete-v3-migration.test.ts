// Pins for the chat deletion v3 migration (0070): the RPC and the
// storage DELETE policies the delete features rely on. Same kind of
// guards as the v2 pins — they catch a regression that edits a
// migration file after it was verified on a fresh database.
import { describe, expect, it } from "vitest";
import mig0070Raw from "../../drizzle/migrations/0070_chat_delete_and_clear_history.sql?raw";

// The SQL file uses uppercase keywords; normalise once so the pins
// do not depend on keyword case.
const mig0070 = mig0070Raw.toLowerCase();

describe("chat deletion v3 migration (0070)", () => {
  it("adds a Super Admin-only clear_chat_history RPC that audits the clear", () => {
    expect(mig0070).toContain("create or replace function public.clear_chat_history");
    expect(mig0070).toContain("security definer");
    expect(mig0070).toContain("has_role");
    expect(mig0070).toContain("'super_admin'");
    expect(mig0070).toContain("insert into public.audit_logs");
    expect(mig0070).toContain("'clear_chat_history'");
    expect(mig0070).toContain("grant execute on function public.clear_chat_history");
    // The RPC soft-deletes (never hard-deletes) and clears every file
    // reference, so replies keep working after a clear.
    expect(mig0070).toContain("deleted_at = now()");
    expect(mig0070).toContain("file_url = null");
    expect(mig0070).toContain("voice_url = null");
    // No hard delete of message rows anywhere in this migration.
    expect(mig0070).not.toContain("delete from public.chat_messages");
    // Already-deleted rows that still hold a file reference (orphaned
    // by pre-fix deletes) get their stale references cleared too.
    expect(mig0070).toContain("deleted_at is not null");
  });

  it("adds storage DELETE policies for both chat buckets via the helpers", () => {
    expect(mig0070).toContain("chat-voice delete for participants");
    expect(mig0070).toContain("chat-media delete for participants");
    expect(mig0070).toContain("bucket_id = 'chat-voice'");
    expect(mig0070).toContain("bucket_id = 'chat-media'");
    expect(mig0070).toContain("is_chat_participant(");
    // Storage policies must not read chat_participants directly.
    expect(mig0070).not.toContain("from public.chat_participants");
  });

  it("also owns the chat-voice read/upload policies — a DELETE cannot touch a row the SELECT policies hide", () => {
    expect(mig0070).toContain("chat-voice read for participants");
    expect(mig0070).toContain("chat-voice upload for participants");
  });

  it("is second-run safe and fails loudly if a piece did not land", () => {
    expect(mig0070).toMatch(/or replace|if not exists|do \$\$/i);
    expect(mig0070).toContain("0070 not applied");
  });

  it("touches no money, stock, sales or transfer table or function", () => {
    for (const name of [
      "public.sales",
      "public.transactions",
      "public.inventory_items",
      "public.purchases",
      "public.customers",
      "public.stock_transfers",
      "public.installments",
      "create_sale",
      "create_transfer",
      "settle_finance",
      "partner_payment",
    ]) {
      expect(mig0070).not.toContain(name);
    }
  });
});
