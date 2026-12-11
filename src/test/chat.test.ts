import { describe, expect, it } from "vitest";
import {
  directKey,
  formatChatTime,
  formatVoiceSeconds,
  groupDirectoryUsers,
  messagePreview,
  sortConversations,
  type ChatMessage,
  type ChatUser,
} from "@/lib/chat";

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

describe("directKey", () => {
  it("is order-independent and stable", () => {
    expect(directKey("user-a", "user-b")).toBe(directKey("user-b", "user-a"));
    expect(directKey("user-a", "user-b")).toBe("user-a:user-b");
    expect(directKey("user-a", "user-b")).toBe(directKey("user-a", "user-b"));
  });

  it("sorts lexicographically, so the smaller id always comes first", () => {
    expect(directKey("zz", "aa")).toBe("aa:zz");
  });

  it("differs for different pairs", () => {
    expect(directKey("a", "b")).not.toBe(directKey("a", "c"));
  });
});

describe("formatVoiceSeconds", () => {
  it.each<[number, string]>([
    [0, "0:00"],
    [5, "0:05"],
    [42, "0:42"],
    [60, "1:00"],
    [65, "1:05"],
    [300, "5:00"],
    [3599, "59:59"],
  ])("%s seconds -> %s", (seconds, expected) => {
    expect(formatVoiceSeconds(seconds)).toBe(expected);
  });

  it("treats null, undefined and negatives as zero", () => {
    expect(formatVoiceSeconds(null)).toBe("0:00");
    expect(formatVoiceSeconds(undefined)).toBe("0:00");
    expect(formatVoiceSeconds(-7)).toBe("0:00");
  });
});

describe("formatChatTime", () => {
  it("returns a non-empty string for a fixed date", () => {
    expect(formatChatTime("2026-12-01T10:30:00+06:00")).not.toBe("");
    expect(formatChatTime("2026-12-01T10:30:00+06:00", "bn")).not.toBe("");
  });

  it("returns '' for an invalid date", () => {
    expect(formatChatTime("not-a-date")).toBe("");
  });

  it("differs for today vs another day (time only today, date+time otherwise)", () => {
    const now = new Date();
    const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
    const today = formatChatTime(now.toISOString());
    const other = formatChatTime(threeDaysAgo.toISOString());
    expect(today).not.toBe("");
    expect(other).not.toBe("");
    expect(today).not.toBe(other);
    // Date+time is longer than time alone.
    expect(other.length).toBeGreaterThan(today.length);
  });
});

describe("sortConversations", () => {
  const conv = (id: string, last: string | null, created: string) => ({
    id,
    last_message_at: last,
    created_at: created,
  });

  it("orders by last_message_at desc, nulls last", () => {
    const list = [
      conv("a", null, "2026-12-09T10:00:00+06:00"),
      conv("b", "2026-12-10T09:00:00+06:00", "2026-12-08T10:00:00+06:00"),
      conv("c", "2026-12-10T11:00:00+06:00", "2026-12-07T10:00:00+06:00"),
    ];
    expect(sortConversations(list).map((x) => x.id)).toEqual(["c", "b", "a"]);
  });

  it("falls back to created_at desc when neither has a message", () => {
    const list = [
      conv("a", null, "2026-12-09T10:00:00+06:00"),
      conv("b", null, "2026-12-10T10:00:00+06:00"),
    ];
    expect(sortConversations(list).map((x) => x.id)).toEqual(["b", "a"]);
  });

  it("does not mutate the input", () => {
    const list = [
      conv("a", null, "2026-12-09T10:00:00+06:00"),
      conv("b", "2026-12-10T09:00:00+06:00", "2026-12-08T10:00:00+06:00"),
    ];
    const copy = [...list];
    sortConversations(list);
    expect(list).toEqual(copy);
  });
});

describe("messagePreview", () => {
  it("returns the body for a short text message", () => {
    expect(messagePreview(msg({ body: "Hello there" }))).toBe("Hello there");
  });

  it("truncates a long body to about 80 chars with an ellipsis", () => {
    const long = "x".repeat(200);
    const preview = messagePreview(msg({ body: long }));
    expect(preview.length).toBe(81);
    expect(preview.endsWith("…")).toBe(true);
  });

  it("shows the voice length for a voice message", () => {
    expect(messagePreview(msg({ kind: "voice", body: "", voice_seconds: 42 }))).toBe(
      "Voice message • 0:42",
    );
    expect(messagePreview(msg({ kind: "voice", body: "", voice_seconds: null }))).toBe(
      "Voice message • 0:00",
    );
  });

  it("a deleted message shows the deleted label, never its body", () => {
    expect(messagePreview(msg({ body: "secret", deleted_at: "2026-12-10T10:05:00+06:00" }))).toBe(
      "This message was deleted",
    );
    expect(
      messagePreview(
        msg({ kind: "voice", voice_seconds: 42, deleted_at: "2026-12-10T10:05:00+06:00" }),
      ),
    ).toBe("This message was deleted");
  });
});

describe("groupDirectoryUsers", () => {
  const user = (over: Partial<ChatUser> & { id: string }): ChatUser => ({
    name: "Unnamed",
    email: null,
    branchName: null,
    roles: [],
    avatarUrl: null,
    ...over,
  });

  it("groups by role, then by branch, users alphabetical", () => {
    const users = [
      user({ id: "2", name: "Zara", roles: ["sales"], branchName: "Vivo Mouchak" }),
      user({ id: "1", name: "Arif", roles: ["sales"], branchName: "Vivo Mouchak" }),
      user({ id: "3", name: "Bela", roles: ["sales"], branchName: "Samsung Mouchak" }),
      user({ id: "4", name: "Hasan", roles: ["accountant"], branchName: null }),
    ];
    const groups = groupDirectoryUsers(users);
    expect(groups.map((g) => g.role)).toEqual(["accountant", "sales"]);
    const sales = groups.find((g) => g.role === "sales")!;
    expect(sales.branches.map((b) => b.branchName)).toEqual(["Samsung Mouchak", "Vivo Mouchak"]);
    expect(sales.branches[1]!.users.map((u) => u.name)).toEqual(["Arif", "Zara"]);
    expect(groups.find((g) => g.role === "accountant")!.branches[0]!.branchName).toBe("No branch");
  });

  it("a user with several roles appears under each role; no-role users are unassigned", () => {
    const users = [
      user({ id: "1", name: "Boss", roles: ["super_admin", "owner"], branchName: null }),
      user({ id: "2", name: "Nobody", roles: [], branchName: null }),
    ];
    const groups = groupDirectoryUsers(users);
    expect(groups.map((g) => g.role)).toEqual(["super_admin", "owner", "unassigned"]);
    expect(groups[0]!.branches[0]!.users[0]!.name).toBe("Boss");
    expect(groups[1]!.branches[0]!.users[0]!.name).toBe("Boss");
    expect(groups[2]!.branches[0]!.users[0]!.name).toBe("Nobody");
  });

  it("returns an empty list for no users", () => {
    expect(groupDirectoryUsers([])).toEqual([]);
  });
});
