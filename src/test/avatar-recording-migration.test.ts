// Pins for migrations 0084 (profile avatars) and 0085 (call
// recordings): private buckets, own-folder / own-call storage
// policies, own-only avatar RPC + owner trigger, Super-Admin-only
// recording access with RPC-only metadata writes, idempotent shape.
import { describe, expect, it } from "vitest";
import mig0084Raw from "../../drizzle/migrations/0084_profile_avatars.sql?raw";
import mig0085Raw from "../../drizzle/migrations/0085_call_recordings.sql?raw";
import journalRaw from "../../drizzle/migrations/meta/_journal.json?raw";

const mig0084 = mig0084Raw.toLowerCase();
const mig0085 = mig0085Raw.toLowerCase();

describe("profile avatars migration (0084)", () => {
  it("adds profiles.avatar_url idempotently", () => {
    expect(mig0084).toContain("alter table public.profiles");
    expect(mig0084).toContain("add column if not exists avatar_url text");
  });

  it("creates the private avatars bucket in SQL with limits", () => {
    expect(mig0084).toContain("insert into storage.buckets");
    expect(mig0084).toContain("'avatars', 'avatars', false");
    expect(mig0084).toContain("on conflict (id) do update");
  });

  it("storage: staff read, own-folder write only", () => {
    for (const policy of [
      "avatars read for staff",
      "avatars insert own folder",
      "avatars update own folder",
      "avatars delete own folder",
    ]) {
      expect(mig0084).toContain(`drop policy if exists "${policy}"`);
      expect(mig0084).toContain(`create policy "${policy}"`);
    }
    expect(mig0084).toContain("(storage.foldername(name))[1] = (select auth.uid())::text");
  });

  it("set_my_avatar is own-only and path-validating", () => {
    expect(mig0084).toContain("create or replace function public.set_my_avatar(_path text)");
    expect(mig0084).toContain("security definer");
    expect(mig0084).toContain("update public.profiles set avatar_url = _path where id = v_me");
    expect(mig0084).toContain(
      "grant execute on function public.set_my_avatar(text) to authenticated",
    );
    expect(mig0084).toContain(
      "revoke all on function public.set_my_avatar(text) from public, anon",
    );
  });

  it("trigger blocks changing another person's photo via HQ update", () => {
    expect(mig0084).toContain("profiles_avatar_owner_guard");
    expect(mig0084).toContain("before update of avatar_url on public.profiles");
    expect(mig0084).toContain("only the owner can change their profile photo");
  });

  it("has a guard block", () => {
    expect(mig0084).toContain("0084 not applied");
  });
});

describe("call recordings migration (0085)", () => {
  it("creates call_recordings with one row per side per call", () => {
    expect(mig0085).toContain("create table if not exists public.call_recordings");
    expect(mig0085).toContain("references public.chat_calls (id) on delete cascade");
    expect(mig0085).toContain("unique (call_id, recorded_by)");
    expect(mig0085).toContain("alter table public.call_recordings enable row level security");
  });

  it("RLS: super admin select/delete, no direct insert/update", () => {
    expect(mig0085).toContain('"call recordings select super admin"');
    expect(mig0085).toContain('"call recordings delete super admin"');
    expect(mig0085).toContain("has_role((select auth.uid()), 'super_admin')");
    expect(mig0085).toContain("revoke insert, update on public.call_recordings");
    expect(mig0085).not.toContain("for insert to authenticated\n  with check (true)");
  });

  it("creates the private call-recordings bucket in SQL with limits", () => {
    expect(mig0085).toContain("insert into storage.buckets");
    expect(mig0085).toContain("'call-recordings', 'call-recordings', false");
  });

  it("storage: own-call upload, super-admin read/delete", () => {
    for (const policy of [
      "call recordings upload own call",
      "call recordings overwrite own call",
      "call recordings read super admin",
      "call recordings delete super admin",
    ]) {
      expect(mig0085).toContain(`drop policy if exists "${policy}"`);
      expect(mig0085).toContain(`create policy "${policy}"`);
    }
    expect(mig0085).toContain("public.can_upload_call_recording(name)");
  });

  it("record_call_recording validates participant + own path, upserts", () => {
    expect(mig0085).toContain("create or replace function public.record_call_recording(");
    expect(mig0085).toContain("this is not your call");
    expect(mig0085).toContain("on conflict (call_id, recorded_by) do update");
    expect(mig0085).toContain("to authenticated");
  });

  it("list/delete RPCs re-check super admin inside", () => {
    expect(mig0085).toContain("create or replace function public.list_call_recordings(");
    expect(mig0085).toContain("create or replace function public.delete_call_recording(_id uuid)");
    expect(mig0085).toContain("only super admin can see call recordings");
    expect(mig0085).toContain("only super admin can delete call recordings");
  });

  it("has a guard block", () => {
    expect(mig0085).toContain("0085 not applied");
  });
});

describe("migration journal", () => {
  it("registers 0084 and 0085 after 0083", () => {
    const journal = JSON.parse(journalRaw) as {
      entries: { idx: number; tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags.indexOf("0084_profile_avatars")).toBe(
      tags.indexOf("0083_save_push_subscription_rpc") + 1,
    );
    expect(tags.indexOf("0085_call_recordings")).toBe(tags.indexOf("0084_profile_avatars") + 1);
  });
});
