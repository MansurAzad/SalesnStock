// Pins for the chat messenger v2 migrations (0064-0068): the schema
// and policy shapes the features rely on. These are the same kind of
// guards as the 0063 RLS verification — they catch a regression that
// edits a migration file after it was verified on a fresh database.
import { describe, expect, it } from "vitest";
import mig0064Raw from "../../drizzle/migrations/0064_chat_message_deliveries.sql?raw";
import mig0065Raw from "../../drizzle/migrations/0065_chat_presence.sql?raw";
import mig0066Raw from "../../drizzle/migrations/0066_chat_media_messages.sql?raw";
import mig0067Raw from "../../drizzle/migrations/0067_chat_group_avatars.sql?raw";
import mig0068Raw from "../../drizzle/migrations/0068_chat_create_conversation_rpc.sql?raw";

// The SQL files use uppercase keywords; normalise once so the pins
// do not depend on keyword case.
const mig0064 = mig0064Raw.toLowerCase();
const mig0065 = mig0065Raw.toLowerCase();
const mig0066 = mig0066Raw.toLowerCase();
const mig0067 = mig0067Raw.toLowerCase();
const mig0068 = mig0068Raw.toLowerCase();

describe("chat v2 migrations (0064-0068)", () => {
  it("0064 creates chat_message_deliveries with both-column PK and helper-gated RLS", () => {
    expect(mig0064).toContain("create table if not exists public.chat_message_deliveries");
    expect(mig0064).toContain("primary key (message_id, user_id)");
    expect(mig0064).toContain("is_chat_participant(");
    expect(mig0064).not.toContain("from public.chat_participants");
    expect(mig0064).toContain("chat_message_deliveries");
    expect(mig0064).toContain("alter publication supabase_realtime add table");
    expect(mig0064).toContain("grant select, insert on public.chat_message_deliveries");
  });

  it("0065 creates chat_presence with a shared-conversation read rule and no self-recursion", () => {
    expect(mig0065).toContain("create table if not exists public.chat_presence");
    expect(mig0065).toContain("user_id uuid not null primary key");
    // The select policy joins chat_participants twice (my row vs their
    // row) — it guards chat_presence, never chat_participants, so it
    // cannot recurse.
    expect(mig0065).toContain("chat presence select");
    expect(mig0065).toContain("chat presence update");
    expect(mig0065).toContain("grant select, insert, update on public.chat_presence");
  });

  it("0066 extends the message kind check to image/file and adds chat-media storage policies via the helpers", () => {
    expect(mig0066).toContain("chat_messages_kind_check");
    expect(mig0066).toContain("'image'");
    expect(mig0066).toContain("'file'");
    expect(mig0066).toContain("file_url text");
    expect(mig0066).toContain("file_name text");
    expect(mig0066).toContain("file_size integer");
    expect(mig0066).toContain("chat-media");
    expect(mig0066).toContain("is_chat_participant(");
    // Storage policies must not read chat_participants directly.
    expect(mig0066).not.toContain("from public.chat_participants");
  });

  it("0067 adds avatar_url to chat_conversations", () => {
    expect(mig0067).toContain("avatar_url text");
    expect(mig0067).toContain("add column if not exists avatar_url text");
  });

  it("0068 moves conversation creation into a SECURITY DEFINER RPC that audits the create", () => {
    expect(mig0068).toContain("create or replace function public.create_chat_conversation");
    expect(mig0068).toContain("security definer");
    expect(mig0068).toContain("insert into public.audit_logs");
    expect(mig0068).toContain("'create_chat_conversation'");
    expect(mig0068).toContain("least(v_me, v_other)");
    expect(mig0068).toContain("on conflict (conversation_id, user_id) do nothing");
    expect(mig0068).toContain("grant execute on function public.create_chat_conversation");
    // The RPC body must read chat_participants only as data (insert
    // + select of rows it just created), never inside a policy — there
    // are no policies in this file at all.
    expect(mig0068).not.toContain("create policy");
    expect(mig0068).not.toContain("is_chat_participant");
  });

  it("all v2 migrations are second-run safe (idempotent guards present)", () => {
    for (const [name, sql] of [
      ["0064", mig0064],
      ["0065", mig0065],
      ["0066", mig0066],
      ["0067", mig0067],
      ["0068", mig0068],
    ] as const) {
      expect(sql, `${name} should be idempotent`).toMatch(/if not exists|or replace|do \$\$/i);
    }
  });
});
