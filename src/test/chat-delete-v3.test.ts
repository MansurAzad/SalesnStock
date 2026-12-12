// Chat deletion v3 (0070): delete-for-everyone removes the stored file
// for every message kind, and Super Admin clear-chat-history returns
// the cleared count plus the objects to remove.
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  row: null as {
    id: string;
    kind: string;
    voice_url: string | null;
    file_url: string | null;
  } | null,
  updateError: null as { message: string } | null,
  updates: [] as Array<Record<string, unknown>>,
  rpcResult: null as { cleared: number; objects: Array<{ bucket: string; path: string }> } | null,
  rpcError: null as { message: string } | null,
  rpcCalls: [] as Array<{ name: string; args: unknown }>,
  removeCalls: [] as Array<{ bucket: string; paths: string[] }>,
  removeThrows: false,
  removeError: null as { message: string } | null,
}));

vi.mock("@/integrations/supabase/client", () => {
  class FakeQuery {
    private isUpdate = false;
    select() {
      return this;
    }
    update(values: Record<string, unknown>) {
      this.isUpdate = true;
      state.updates.push(values);
      return this;
    }
    eq() {
      return this;
    }
    maybeSingle() {
      return Promise.resolve({ data: state.row, error: null });
    }
    then<TResult1 = { data: unknown; error: { message: string } | null }, TResult2 = never>(
      onfulfilled?: (value: {
        data: unknown;
        error: { message: string } | null;
      }) => TResult1 | PromiseLike<TResult1>,
      onrejected?: (reason: unknown) => TResult2 | PromiseLike<TResult2>,
    ) {
      const result = this.isUpdate
        ? { data: null, error: state.updateError }
        : { data: state.row, error: null };
      return Promise.resolve(result).then(onfulfilled, onrejected);
    }
  }
  return {
    supabase: {
      auth: {
        getUser: async () => ({ data: { user: { id: "me" } }, error: null }),
      },
      from: () => new FakeQuery(),
      rpc: async (name: string, args: unknown) => {
        state.rpcCalls.push({ name, args });
        return { data: state.rpcResult, error: state.rpcError };
      },
      storage: {
        from: (bucket: string) => ({
          remove: async (paths: string[]) => {
            state.removeCalls.push({ bucket, paths });
            if (state.removeThrows) throw new Error("storage down");
            // Storage remove() RESOLVES with { error } (H7).
            return { data: [], error: state.removeError };
          },
        }),
      },
    },
  };
});

import {
  ChatStorageCleanupError,
  chatObjectForMessage,
  clearChatHistory,
  deleteMessageForEveryone,
  type ChatMessage,
} from "@/lib/chat";

const msg = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: "m1",
  conversation_id: "c1",
  sender_id: "me",
  kind: "text",
  body: "Hello",
  voice_url: null,
  voice_seconds: null,
  file_url: null,
  file_name: null,
  file_size: null,
  reply_to: null,
  created_at: "2026-12-10T10:00:00+06:00",
  edited_at: null,
  deleted_at: null,
  ...over,
});

function resetState() {
  state.row = null;
  state.updateError = null;
  state.updates = [];
  state.rpcResult = null;
  state.rpcError = null;
  state.rpcCalls = [];
  state.removeCalls = [];
  state.removeThrows = false;
  state.removeError = null;
}

describe("chatObjectForMessage", () => {
  it("returns null for a text message", () => {
    expect(chatObjectForMessage(msg({ kind: "text" }))).toBeNull();
  });

  it("returns the chat-voice path for a voice message", () => {
    expect(chatObjectForMessage(msg({ kind: "voice", voice_url: "c1/abc.webm" }))).toEqual({
      bucket: "chat-voice",
      path: "c1/abc.webm",
    });
  });

  it("returns null for a voice message with no stored path", () => {
    expect(chatObjectForMessage(msg({ kind: "voice", voice_url: null }))).toBeNull();
  });

  it("returns the chat-media path for image and file messages", () => {
    expect(chatObjectForMessage(msg({ kind: "image", file_url: "c1/pic.png" }))).toEqual({
      bucket: "chat-media",
      path: "c1/pic.png",
    });
    expect(chatObjectForMessage(msg({ kind: "file", file_url: "c1/doc.pdf" }))).toEqual({
      bucket: "chat-media",
      path: "c1/doc.pdf",
    });
  });

  it("returns null for an image message with no stored path", () => {
    expect(chatObjectForMessage(msg({ kind: "image", file_url: null }))).toBeNull();
  });
});

describe("deleteMessageForEveryone", () => {
  it("clears the file fields and removes the voice object from chat-voice", async () => {
    resetState();
    state.row = { id: "m1", kind: "voice", voice_url: "c1/abc.webm", file_url: null };
    await deleteMessageForEveryone("m1");
    expect(state.updates).toHaveLength(1);
    const update = state.updates[0]!;
    expect(update["body"]).toBe("");
    expect(update["voice_url"]).toBeNull();
    expect(update["file_url"]).toBeNull();
    expect(update["file_name"]).toBeNull();
    expect(update["file_size"]).toBeNull();
    expect(update["deleted_at"]).toBeTruthy();
    expect(state.removeCalls).toEqual([{ bucket: "chat-voice", paths: ["c1/abc.webm"] }]);
  });

  it("clears the file fields and removes the media object from chat-media", async () => {
    resetState();
    state.row = { id: "m2", kind: "image", voice_url: null, file_url: "c1/pic.png" };
    await deleteMessageForEveryone("m2");
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0]!["file_url"]).toBeNull();
    expect(state.removeCalls).toEqual([{ bucket: "chat-media", paths: ["c1/pic.png"] }]);
  });

  it("removes nothing from storage for a text message", async () => {
    resetState();
    state.row = { id: "m3", kind: "text", voice_url: null, file_url: null };
    await deleteMessageForEveryone("m3");
    expect(state.updates).toHaveLength(1);
    expect(state.removeCalls).toEqual([]);
  });

  it("refuses a message that is not mine and touches nothing", async () => {
    resetState();
    state.row = null;
    await expect(deleteMessageForEveryone("m9")).rejects.toThrow(
      "Message not found, or it is not yours to delete",
    );
    expect(state.updates).toEqual([]);
    expect(state.removeCalls).toEqual([]);
  });

  it("surfaces an update failure and does not touch storage", async () => {
    resetState();
    state.row = { id: "m1", kind: "voice", voice_url: "c1/abc.webm", file_url: null };
    state.updateError = { message: "boom" };
    await expect(deleteMessageForEveryone("m1")).rejects.toThrow("boom");
    expect(state.removeCalls).toEqual([]);
  });

  it("surfaces a storage removal failure after unlinking (H7)", async () => {
    resetState();
    state.row = { id: "m1", kind: "voice", voice_url: "c1/abc.webm", file_url: null };
    state.removeThrows = true;
    await expect(deleteMessageForEveryone("m1")).rejects.toBeInstanceOf(ChatStorageCleanupError);
    // The row was still unlinked first.
    expect(state.updates).toHaveLength(1);
    expect(state.removeCalls).toEqual([{ bucket: "chat-voice", paths: ["c1/abc.webm"] }]);
  });

  it("checks the resolved { error } from storage remove() (H7)", async () => {
    resetState();
    state.row = { id: "m1", kind: "image", voice_url: null, file_url: "c1/pic.png" };
    state.removeError = { message: "permission denied" };
    const failure = await deleteMessageForEveryone("m1").catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ChatStorageCleanupError);
    expect((failure as ChatStorageCleanupError).failures).toEqual([
      { bucket: "chat-media", path: "c1/pic.png", error: "permission denied" },
    ]);
  });
});

describe("clearChatHistory", () => {
  it("calls the RPC, removes the returned objects per bucket, and returns the count", async () => {
    resetState();
    state.rpcResult = {
      cleared: 3,
      objects: [
        { bucket: "chat-voice", path: "c1/a.webm" },
        { bucket: "chat-media", path: "c1/b.png" },
        { bucket: "chat-media", path: "c1/c.pdf" },
      ],
    };
    const cleared = await clearChatHistory("c1");
    expect(cleared).toBe(3);
    expect(state.rpcCalls).toEqual([{ name: "clear_chat_history", args: { _conversation: "c1" } }]);
    expect(state.removeCalls).toEqual([
      { bucket: "chat-voice", paths: ["c1/a.webm"] },
      { bucket: "chat-media", paths: ["c1/b.png", "c1/c.pdf"] },
    ]);
  });

  it("returns 0 and removes nothing when the RPC returns no objects", async () => {
    resetState();
    state.rpcResult = { cleared: 0, objects: [] };
    await expect(clearChatHistory("c1")).resolves.toBe(0);
    expect(state.removeCalls).toEqual([]);
  });

  it("surfaces storage failures with the cleared count (H7)", async () => {
    resetState();
    state.rpcResult = {
      cleared: 2,
      objects: [{ bucket: "chat-media", path: "c1/b.png" }],
    };
    state.removeError = { message: "storage down" };
    const failure = await clearChatHistory("c1").catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ChatStorageCleanupError);
    expect((failure as ChatStorageCleanupError).cleared).toBe(2);
  });

  it("surfaces an RPC failure (for example a non-Super-Admin refusal)", async () => {
    resetState();
    state.rpcError = { message: "Only a Super Admin can clear a chat history" };
    await expect(clearChatHistory("c1")).rejects.toThrow(
      "Only a Super Admin can clear a chat history",
    );
    expect(state.removeCalls).toEqual([]);
  });
});
