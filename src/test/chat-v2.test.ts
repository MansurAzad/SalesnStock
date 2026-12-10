import { describe, expect, it } from "vitest";
import {
  formatFileSize,
  formatLastSeen,
  isLastSeenFresh,
  listPreview,
  messagePreview,
  messageTick,
  ONLINE_FRESH_MS,
  totalUnread,
  type ChatConversation,
  type ChatMessage,
  type ChatParticipant,
} from "@/lib/chat";

const t = (s: string) => s;

const msg = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: "m1",
  conversation_id: "c1",
  sender_id: "u1",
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

const participant = (over: Partial<ChatParticipant> = {}): ChatParticipant => ({
  conversation_id: "c1",
  user_id: "u2",
  role: "member",
  joined_at: "2026-12-10T09:00:00+06:00",
  last_read_at: null,
  muted: false,
  ...over,
});

const conv = (over: Partial<ChatConversation> = {}): ChatConversation => ({
  id: "c1",
  kind: "direct",
  title: null,
  avatar_url: null,
  direct_key: "me:u2",
  created_by: "u2",
  created_at: "2026-12-10T09:00:00+06:00",
  updated_at: "2026-12-10T10:00:00+06:00",
  last_message_at: "2026-12-10T10:00:00+06:00",
  participants: [],
  unreadCount: 0,
  ...over,
});

describe("messageTick (v2 feature 1)", () => {
  const me = "me";
  const others = [
    participant({ user_id: "u2", last_read_at: null }),
    participant({ user_id: "u3", last_read_at: null }),
  ];
  const noDeliveries = new Map<string, Set<string>>();

  it("is sent with no deliveries and no reads", () => {
    expect(messageTick(msg(), me, others, noDeliveries)).toBe("sent");
  });

  it("is delivered when any other participant received it", () => {
    const deliveries = new Map([["m1", new Set(["u2"])]]);
    expect(messageTick(msg(), me, others, deliveries)).toBe("delivered");
  });

  it("is read only when EVERY other participant read it (group rule)", () => {
    const deliveries = new Map([["m1", new Set(["u2", "u3"])]]);
    const oneRead = [
      participant({ user_id: "u2", last_read_at: "2026-12-10T10:01:00+06:00" }),
      participant({ user_id: "u3", last_read_at: null }),
    ];
    expect(messageTick(msg(), me, oneRead, deliveries)).toBe("delivered");
    const allRead = [
      participant({ user_id: "u2", last_read_at: "2026-12-10T10:01:00+06:00" }),
      participant({ user_id: "u3", last_read_at: "2026-12-10T10:02:00+06:00" }),
    ];
    expect(messageTick(msg(), me, allRead, deliveries)).toBe("read");
  });

  it("a read before the message time does not count", () => {
    const stale = [participant({ user_id: "u2", last_read_at: "2026-12-10T09:59:00+06:00" })];
    expect(messageTick(msg(), me, stale, noDeliveries)).toBe("sent");
  });

  it("a read counts even with no delivery row (reader implies receipt)", () => {
    const read = [participant({ user_id: "u2", last_read_at: "2026-12-10T10:05:00+06:00" })];
    expect(messageTick(msg(), me, read, noDeliveries)).toBe("read");
  });

  it("ignores my own last_read_at and delivery rows", () => {
    const mine = [
      participant({ user_id: "me", last_read_at: "2026-12-10T10:05:00+06:00" }),
      participant({ user_id: "u2", last_read_at: null }),
    ];
    const deliveries = new Map([["m1", new Set(["me"])]]);
    expect(messageTick(msg(), me, mine, deliveries)).toBe("sent");
  });

  it("is sent when I am the only participant", () => {
    expect(messageTick(msg(), me, [], noDeliveries)).toBe("sent");
  });
});

describe("totalUnread (v2 feature 3)", () => {
  it("sums unread, excluding muted conversations", () => {
    const list = [
      conv({ id: "a", unreadCount: 3, participants: [participant({ user_id: "me" })] }),
      conv({
        id: "b",
        unreadCount: 5,
        participants: [participant({ user_id: "me", muted: true })],
      }),
      conv({ id: "c", unreadCount: 0, participants: [participant({ user_id: "me" })] }),
    ];
    expect(totalUnread(list, "me")).toBe(3);
  });

  it("treats a missing participant row as unmuted", () => {
    expect(totalUnread([conv({ unreadCount: 2, participants: [] })], "me")).toBe(2);
  });
});

describe("isLastSeenFresh (v2 feature 2)", () => {
  const now = new Date("2026-12-10T12:00:00+06:00").getTime();

  it("is fresh within the 2-minute window", () => {
    expect(isLastSeenFresh("2026-12-10T11:59:00+06:00", now)).toBe(true);
    expect(isLastSeenFresh(new Date(now - ONLINE_FRESH_MS).toISOString(), now)).toBe(true);
  });

  it("is stale past the window, and null/invalid is never fresh", () => {
    expect(isLastSeenFresh("2026-12-10T11:57:00+06:00", now)).toBe(false);
    expect(isLastSeenFresh(null, now)).toBe(false);
    expect(isLastSeenFresh(undefined, now)).toBe(false);
    expect(isLastSeenFresh("not-a-date", now)).toBe(false);
  });
});

describe("formatLastSeen (v2 feature 2)", () => {
  const now = new Date("2026-12-10T12:00:00+06:00");

  it("says 'today at HH:MM' for today", () => {
    const label = formatLastSeen("2026-12-10T11:30:00+06:00", "en", now);
    expect(label).not.toBeNull();
    expect(label!.startsWith("today at ")).toBe(true);
    expect(label).toContain("11:30");
  });

  it("gives date+time for another day", () => {
    const label = formatLastSeen("2026-12-07T09:15:00+06:00", "en", now);
    expect(label).not.toBeNull();
    expect(label).toContain("7 Dec 2026");
  });

  it("returns null for no stamp or an invalid date", () => {
    expect(formatLastSeen(null, "en", now)).toBeNull();
    expect(formatLastSeen("not-a-date", "en", now)).toBeNull();
  });
});

describe("formatFileSize (v2 feature 6)", () => {
  it.each<[number | null | undefined, string]>([
    [null, ""],
    [undefined, ""],
    [0, ""],
    [500, "500 B"],
    [1024, "1 KB"],
    [1536, "2 KB"],
    [12 * 1024, "12 KB"],
    [1024 * 1024, "1.0 MB"],
    [Math.round(3.4 * 1024 * 1024), "3.4 MB"],
    [25 * 1024 * 1024, "25 MB"],
  ])("%s -> %s", (bytes, expected) => {
    expect(formatFileSize(bytes)).toBe(expected);
  });
});

describe("messagePreview / listPreview for media (v2 feature 6)", () => {
  it("shows Photo for an image message", () => {
    expect(messagePreview(msg({ kind: "image", body: "" }))).toBe("Photo");
    expect(listPreview(msg({ kind: "image", body: "" }), t)).toBe("Photo");
  });

  it("shows the file name for a file message, File when unnamed", () => {
    expect(messagePreview(msg({ kind: "file", body: "", file_name: "bill.pdf" }))).toBe("bill.pdf");
    expect(messagePreview(msg({ kind: "file", body: "", file_name: null }))).toBe("File");
    expect(listPreview(msg({ kind: "file", body: "", file_name: "bill.pdf" }), t)).toBe("bill.pdf");
  });

  it("a deleted media message never shows its name", () => {
    expect(
      messagePreview(
        msg({ kind: "file", file_name: "secret.pdf", deleted_at: "2026-12-10T10:05:00+06:00" }),
      ),
    ).toBe("This message was deleted");
  });
});
