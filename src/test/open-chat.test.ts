import { describe, expect, it } from "vitest";
import {
  OPEN_CHAT_TTL_MS,
  consumeOpenChat,
  isOpenChatFresh,
  parseOpenChatMessage,
  parseOpenChatSearch,
  queueOpenChat,
} from "@/lib/open-chat";

function fakeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

describe("open-chat deep link parsing", () => {
  it("parses ?chat= and reply=1", () => {
    expect(parseOpenChatSearch("?chat=conv-1", 1000)).toEqual({
      conversationId: "conv-1",
      reply: false,
      at: 1000,
    });
    expect(parseOpenChatSearch("chat=conv-1&reply=1", 1000)?.reply).toBe(true);
    expect(parseOpenChatSearch("?reply=1", 1000)).toBeNull();
    expect(parseOpenChatSearch("", 1000)).toBeNull();
    expect(parseOpenChatSearch("?chat=%20", 1000)).toBeNull();
  });

  it("parses SW open-chat messages and rejects others", () => {
    expect(
      parseOpenChatMessage({ type: "open-chat", conversationId: "c1", reply: true }, 5),
    ).toEqual({ conversationId: "c1", reply: true, at: 5 });
    expect(parseOpenChatMessage({ type: "open-chat", conversationId: null })).toBeNull();
    expect(parseOpenChatMessage({ type: "other", conversationId: "c1" })).toBeNull();
    expect(parseOpenChatMessage(null)).toBeNull();
    expect(parseOpenChatMessage("open-chat")).toBeNull();
  });
});

describe("open-chat queue", () => {
  it("round-trips and consumes exactly once", () => {
    const storage = fakeStorage();
    queueOpenChat({ conversationId: "c1", reply: true, at: 1000 }, storage);
    expect(consumeOpenChat(storage, 2000)).toEqual({
      conversationId: "c1",
      reply: true,
      at: 1000,
    });
    expect(consumeOpenChat(storage, 2000)).toBeNull();
  });

  it("drops expired entries so a stale tap never hijacks a later open", () => {
    const storage = fakeStorage();
    queueOpenChat({ conversationId: "c1", reply: false, at: 0 }, storage);
    expect(consumeOpenChat(storage, OPEN_CHAT_TTL_MS + 1)).toBeNull();
    expect(isOpenChatFresh({ conversationId: "c", reply: false, at: 0 }, OPEN_CHAT_TTL_MS)).toBe(
      true,
    );
  });

  it("tolerates corrupt storage and missing storage", () => {
    const storage = fakeStorage();
    storage.setItem("chat:pending-open", "{not json");
    expect(consumeOpenChat(storage)).toBeNull();
    expect(consumeOpenChat(null)).toBeNull();
    expect(() => queueOpenChat({ conversationId: "c", reply: false, at: 1 }, null)).not.toThrow();
  });
});
