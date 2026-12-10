import { describe, expect, it } from "vitest";
import migration0061 from "../../drizzle/migrations/0061_chat_messenger.sql?raw";

/**
 * Static pins for migration 0061 (chat messenger). The live apply is
 * verified separately; these pin the text so a later edit cannot
 * silently drop a table, a policy, the trigger or the Realtime add —
 * the same pattern as l1-l9-server.test.ts.
 */
describe("0061 — chat tables, RLS, trigger and Realtime are present", () => {
  it("creates exactly the three chat tables, idempotently", () => {
    for (const table of ["chat_conversations", "chat_participants", "chat_messages"]) {
      expect(migration0061).toContain(`CREATE TABLE IF NOT EXISTS public.${table} (`);
      expect(migration0061).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
    }
  });

  it("constrains kinds and roles to the documented values", () => {
    expect(migration0061).toContain("CHECK (kind IN ('direct', 'group'))");
    expect(migration0061).toContain("CHECK (kind IN ('text', 'voice'))");
    expect(migration0061).toContain("CHECK (role IN ('member', 'admin'))");
  });

  it("indexes messages by conversation+time and participants by user, with a partial unique direct_key", () => {
    expect(migration0061).toContain(
      "CREATE INDEX IF NOT EXISTS chat_messages_conversation_created_idx",
    );
    expect(migration0061).toContain("ON public.chat_messages (conversation_id, created_at)");
    expect(migration0061).toContain("CREATE INDEX IF NOT EXISTS chat_participants_user_idx");
    expect(migration0061).toContain(
      "CREATE UNIQUE INDEX IF NOT EXISTS chat_conversations_direct_key_unique",
    );
    expect(migration0061).toContain("WHERE kind = 'direct' AND direct_key IS NOT NULL");
  });

  it("has the last-message trigger with qualified column references", () => {
    expect(migration0061).toContain(
      "CREATE OR REPLACE FUNCTION public.chat_touch_conversation_on_message()",
    );
    expect(migration0061).toContain("WHERE public.chat_conversations.id = NEW.conversation_id");
    expect(migration0061).toContain(
      "DROP TRIGGER IF EXISTS chat_messages_touch_conversation ON public.chat_messages;",
    );
    expect(migration0061).toContain("AFTER INSERT ON public.chat_messages");
  });

  it("has all ten policies, each guarded by DROP POLICY IF EXISTS", () => {
    const policies = [
      "chat conversations select",
      "chat conversations insert",
      "chat conversations update",
      "chat participants select",
      "chat participants insert",
      "chat participants update",
      "chat participants delete",
      "chat messages select",
      "chat messages insert",
      "chat messages update",
    ];
    for (const name of policies) {
      expect(migration0061).toContain(`DROP POLICY IF EXISTS "${name}"`);
      expect(migration0061).toContain(`CREATE POLICY "${name}"`);
    }
    // No hard deletes anywhere in v1: no DELETE policy on conversations
    // or messages (participants DELETE is the leave/remove path only).
    expect(migration0061).not.toContain("ON public.chat_conversations\n  FOR DELETE");
    expect(migration0061).not.toContain("ON public.chat_messages\n  FOR DELETE");
  });

  it("adds both tables to the supabase_realtime publication", () => {
    expect(migration0061).toContain("supabase_realtime");
    expect(migration0061).toContain("tablename = 'chat_messages'");
    expect(migration0061).toContain("tablename = 'chat_conversations'");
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
      expect(migration0061).not.toContain(name);
    }
    // And it creates no storage bucket in SQL (dashboard step instead).
    // The check runs on the executable SQL only: the header documents
    // the two storage policies as a `--` comment for the dashboard step,
    // which must not trip this pin.
    const executable = migration0061
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
    expect(executable).not.toContain("storage.buckets");
    expect(executable).not.toContain("storage.objects");
  });

  it("fails loudly if a piece did not land", () => {
    expect(migration0061).toContain("0061 NOT APPLIED");
  });
});
